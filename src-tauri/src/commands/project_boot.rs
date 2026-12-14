use serde::Serialize;
use std::path::{Component, Path, PathBuf};

use crate::acp::types::AgentSkillScope;
use crate::app_error::AppCommandError;
use crate::commands::acp::{list_skills_from_dir, scoped_skill_dirs, skill_storage_spec};
use crate::models::agent::AgentType;

// ---------------------------------------------------------------------------
// Package manager detection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PackageManagerInfo {
    pub name: String,
    pub installed: bool,
    pub version: Option<String>,
}

async fn detect_one(name: &str) -> PackageManagerInfo {
    let program = match name {
        "bun" => "bun",
        "pnpm" => "pnpm",
        "yarn" => "yarn",
        _ => "npm",
    };

    let result = crate::process::tokio_command(program)
        .arg("--version")
        .output()
        .await;

    match result {
        Ok(output) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            PackageManagerInfo {
                name: name.to_string(),
                installed: true,
                version: Some(version),
            }
        }
        _ => PackageManagerInfo {
            name: name.to_string(),
            installed: false,
            version: None,
        },
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn detect_package_manager(name: String) -> PackageManagerInfo {
    detect_one(&name).await
}

// ---------------------------------------------------------------------------
// npm 的包运行器
// ---------------------------------------------------------------------------

/// 选 npm 这一路用哪个命令去「下载并运行」一个包。
///
/// 有的服务器只把 npm 链进了 PATH、没链 npx（npm 显示已安装，一建项目却报
/// 找不到命令行工具）。npm 7 起 `npx` 就是 `npm exec` 的别名，所以 npx 找不到
/// 但 npm 在时退回 `npm exec --yes --`；两个都没有才报 dependency_missing。
/// `npx_prefix` 是走 npx 时原来就带的参数（比如 `--yes`），保持原来的行为。
fn npm_runner(
    npx_found: bool,
    npm_found: bool,
    npx_prefix: &[&'static str],
) -> Result<(&'static str, Vec<&'static str>), AppCommandError> {
    if npx_found {
        return Ok(("npx", npx_prefix.to_vec()));
    }
    if npm_found {
        return Ok(("npm", vec!["exec", "--yes", "--"]));
    }
    Err(AppCommandError::dependency_missing(
        "npx is not installed. Please install Node.js first.",
    ))
}

/// 按当前进程的 PATH（和 spawn 时用的是同一个）查 npx、npm，再交给 [`npm_runner`]。
fn resolve_npm_runner(
    npx_prefix: &[&'static str],
) -> Result<(&'static str, Vec<&'static str>), AppCommandError> {
    npm_runner(
        which::which("npx").is_ok(),
        which::which("npm").is_ok(),
        npx_prefix,
    )
}

// ---------------------------------------------------------------------------
// Project creation
// ---------------------------------------------------------------------------

/// Validate a user-supplied project name. It becomes a directory name handed
/// straight to the scaffolding CLI (`shadcn -n <name>` / `hyperframes init
/// <name>`), which runs with `cwd = target_dir`. So it MUST be a single, safe
/// path segment: a `..`, a nested `a/b`, or an absolute path would make the CLI
/// write OUTSIDE the chosen save directory and bypass the `target_dir` boundary
/// (also reachable via the server HTTP API, not just the desktop picker).
fn validate_project_name(name: &str) -> Result<(), AppCommandError> {
    if name.is_empty() {
        return Err(AppCommandError::invalid_input("Project name is required"));
    }
    // A leading '-' makes the name look like a CLI option to the scaffolding CLI:
    // `hyperframes init <name>` parses a positional starting with '-' as a flag,
    // and `shadcn -n <name>` likewise. So "-x"/"--help" would make the CLI ignore
    // the name (scaffold its default elsewhere, or just print help) and exit 0,
    // while we'd still return `target_dir/<name>`. Reject it — no real folder
    // needs a leading dash, and `--` isn't reliably honored across every runner
    // (npx/dlx/bunx) + CLI to safely end option parsing.
    if name.starts_with('-') {
        return Err(AppCommandError::invalid_input(
            "Project name must not start with '-'",
        ));
    }
    let mut components = Path::new(name).components();
    let single_segment = matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    );
    // On Unix '\\' is a legal filename char, so the component scan won't flag
    // "..\\x" as traversal — reject separators explicitly since codeg ships on
    // Windows too.
    if !single_segment || name.contains('/') || name.contains('\\') {
        return Err(AppCommandError::invalid_input(
            "Project name must be a single folder name (no path separators, '..', or absolute paths)",
        ));
    }
    Ok(())
}

/// 保存目录必须是已经存在的目录。不存在时直接报 not_found，不替用户建目录
/// （手误打错的路径不该在服务器上留下一串空目录）；也不能放到 spawn 时再失败：
/// 切不进工作目录同样是 io NotFound，会被误报成「没装 npx」。
fn ensure_save_dir_exists(target_dir: &str) -> Result<(), AppCommandError> {
    // 不用 is_dir()：它把「读不了目录信息」（比如上级目录没有权限）也当成 false，
    // 会把权限问题误报成「保存目录不存在」。
    match std::fs::metadata(target_dir) {
        // 目录信息读得到不代表进得去：目录本身权限是 000 时 metadata 照样成功，
        // 要等 spawn 切工作目录才失败，被报成普通的命令失败。启动命令只要能进目录
        // （搜索权限），不要求能列内容，所以不用 read_dir（0300 这种能进能写、
        // 不能列的目录会被误拦），改成读一次「目录/.」：解析它要进得去这个目录。
        Ok(meta) if meta.is_dir() => match std::fs::metadata(Path::new(target_dir).join(".")) {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Err(
                AppCommandError::permission_denied("No permission to access the save directory")
                    .with_detail(e.to_string()),
            ),
            Err(e) => Err(AppCommandError::io(e)),
        },
        // 存在但是个文件，对用户来说就是没有这个目录。
        Ok(_) => Err(AppCommandError::not_found("Save directory does not exist")),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Err(AppCommandError::not_found("Save directory does not exist"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Err(
            AppCommandError::permission_denied("No permission to access the save directory")
                .with_detail(e.to_string()),
        ),
        Err(e) => Err(AppCommandError::io(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::{npm_runner, validate_project_name};

    #[test]
    fn npm_runner_prefers_npx_when_present() {
        let (program, prefix) = npm_runner(true, true, &["--yes"]).unwrap();
        assert_eq!(program, "npx");
        assert_eq!(prefix, vec!["--yes"]);
        let (program, prefix) = npm_runner(true, false, &[]).unwrap();
        assert_eq!(program, "npx");
        assert!(prefix.is_empty());
    }

    // 只有 npm、没有 npx 的服务器：退回 npm exec，argv 和 npx 等价。
    #[test]
    fn npm_runner_falls_back_to_npm_exec_without_npx() {
        let (program, prefix) = npm_runner(false, true, &[]).unwrap();
        let mut argv = vec![program];
        argv.extend(prefix);
        argv.extend(["shadcn@latest", "init", "-n", "demo", "-y"]);
        assert_eq!(
            argv,
            vec![
                "npm",
                "exec",
                "--yes",
                "--",
                "shadcn@latest",
                "init",
                "-n",
                "demo",
                "-y"
            ]
        );
        // npx 原来带的 --yes 不能重复塞进 npm exec 的参数里。
        let (program, prefix) = npm_runner(false, true, &["--yes"]).unwrap();
        assert_eq!(program, "npm");
        assert_eq!(prefix, vec!["exec", "--yes", "--"]);
    }

    #[test]
    fn npm_runner_reports_dependency_missing_without_npx_and_npm() {
        let err = npm_runner(false, false, &["--yes"]).unwrap_err();
        assert_eq!(err.code, crate::app_error::AppErrorCode::DependencyMissing);
    }

    #[test]
    fn accepts_plain_folder_names() {
        for ok in ["my-video", "my_app", "proj.2", "v1"] {
            assert!(validate_project_name(ok).is_ok(), "should accept {ok:?}");
        }
    }

    #[test]
    fn rejects_traversal_separators_and_absolute() {
        for bad in [
            "",
            ".",
            "..",
            "../escape",
            "a/b",
            "/abs",
            "sub/../x",
            "foo\\bar",
            "..\\win",
        ] {
            assert!(validate_project_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn rejects_leading_dash_option_injection() {
        // A leading '-' would be parsed as a flag by the scaffolding CLI.
        for bad in ["-x", "--help", "-", "--example", "-rf"] {
            assert!(validate_project_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    // 保存目录不存在时要报 not_found，不能被当成「没装 npx」，也不能替用户建目录。
    #[tokio::test]
    async fn shadcn_missing_save_dir_reports_not_found() {
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("nope").join("deeper");
        let err = super::create_shadcn_project(
            "demo-app".into(),
            "next".into(),
            "".into(),
            "npm".into(),
            missing.to_string_lossy().to_string(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code,
            crate::app_error::AppErrorCode::NotFound,
            "{err:?}"
        );
        assert!(!missing.exists(), "不应自动创建保存目录");
    }

    #[tokio::test]
    async fn hyperframes_missing_save_dir_reports_not_found() {
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("nope").join("deeper");
        let err = super::create_hyperframes_project(
            "demo-video".into(),
            "".into(),
            "".into(),
            "npm".into(),
            missing.to_string_lossy().to_string(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code,
            crate::app_error::AppErrorCode::NotFound,
            "{err:?}"
        );
        assert!(!missing.exists(), "不应自动创建保存目录");
    }

    // 保存目录是个文件（不是目录）时同样报 not_found。
    #[tokio::test]
    async fn shadcn_save_dir_is_file_reports_not_found() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("plain.txt");
        std::fs::write(&file, b"x").unwrap();
        let err = super::create_shadcn_project(
            "demo-app".into(),
            "next".into(),
            "".into(),
            "npm".into(),
            file.to_string_lossy().to_string(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code,
            crate::app_error::AppErrorCode::NotFound,
            "{err:?}"
        );
    }

    // 保存目录存在、但读不了它的信息（上级目录没有权限）时，要报没有权限，
    // 不能说成「保存目录不存在」。
    #[cfg(unix)]
    #[tokio::test]
    async fn shadcn_save_dir_unreadable_reports_permission_denied() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let locked = tmp.path().join("locked");
        let target = locked.join("projects");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root 不受权限限制，这种环境下测不了，直接跳过。
        if std::fs::metadata(&target).is_ok() {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        let result = super::create_shadcn_project(
            "demo-app".into(),
            "next".into(),
            "".into(),
            "npm".into(),
            target.to_string_lossy().to_string(),
        )
        .await;
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
        let err = result.unwrap_err();
        assert_eq!(
            err.code,
            crate::app_error::AppErrorCode::PermissionDenied,
            "{err:?}"
        );
    }

    // 保存目录本身没有权限（上级目录能进，目录信息读得到）时，同样要报没有权限，
    // 不能等到启动命令切不进工作目录再报成普通的命令失败。
    #[cfg(unix)]
    #[tokio::test]
    async fn save_dir_itself_locked_reports_permission_denied() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("projects");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root 不受权限限制，这种环境下测不了，直接跳过。
        if std::fs::read_dir(&target).is_ok() {
            std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        let dir = target.to_string_lossy().to_string();
        let shadcn = super::create_shadcn_project(
            "demo-app".into(),
            "next".into(),
            "".into(),
            "npm".into(),
            dir.clone(),
        )
        .await;
        let hyperframes = super::create_hyperframes_project(
            "demo-video".into(),
            "".into(),
            "".into(),
            "npm".into(),
            dir,
        )
        .await;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        for err in [shadcn.unwrap_err(), hyperframes.unwrap_err()] {
            assert_eq!(
                err.code,
                crate::app_error::AppErrorCode::PermissionDenied,
                "{err:?}"
            );
        }
    }

    // 保存目录能进、能写、但不能列内容（0300）时，创建项目是可以的，预检不能挡住它。
    #[cfg(unix)]
    #[test]
    fn save_dir_without_list_permission_passes_check() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("projects");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o300)).unwrap();
        let result = super::ensure_save_dir_exists(&target.to_string_lossy());
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.is_ok(), "{result:?}");
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_shadcn_project(
    project_name: String,
    template: String,
    preset_code: String,
    package_manager: String,
    target_dir: String,
) -> Result<String, AppCommandError> {
    let project_name = project_name.trim().to_string();
    let template = template.trim().to_string();
    let preset_code = preset_code.trim().to_string();
    let package_manager = package_manager.trim().to_string();
    let target_dir = target_dir.trim().to_string();

    validate_project_name(&project_name)?;
    if template.is_empty() {
        return Err(AppCommandError::invalid_input("Template is required"));
    }
    if target_dir.is_empty() {
        return Err(AppCommandError::invalid_input(
            "Target directory is required",
        ));
    }
    ensure_save_dir_exists(&target_dir)?;

    let full_path = PathBuf::from(&target_dir).join(&project_name);
    let full_path_str = full_path.to_string_lossy().to_string();

    // Check if directory already exists and is non-empty
    if full_path.exists() {
        let is_empty = full_path
            .read_dir()
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            return Err(AppCommandError::already_exists(
                "Target directory already exists and is not empty",
            ));
        }
    }

    // Determine the command based on package manager
    let (program, prefix_args): (&str, Vec<&str>) = match package_manager.as_str() {
        "pnpm" => ("pnpm", vec!["dlx"]),
        "yarn" => ("yarn", vec!["dlx"]),
        "bun" => ("bunx", vec![]),
        _ => resolve_npm_runner(&[])?,
    };

    let mut cmd = crate::process::tokio_command(program);
    cmd.args(&prefix_args);
    cmd.args([
        "shadcn@latest",
        "init",
        "-n",
        &project_name,
        "-t",
        &template,
        "-p",
        &preset_code,
        "-y",
    ]);
    cmd.current_dir(&target_dir);

    // Log the full command for debugging
    let cmd_display = format!(
        "{} {} shadcn@latest init -n {} -t {} -p {} -y (cwd={})",
        program,
        prefix_args.join(" "),
        project_name,
        template,
        preset_code,
        target_dir
    );
    tracing::info!("[ProjectBoot] executing: {cmd_display}");

    let output = cmd.output().await.map_err(|e| {
        tracing::error!("[ProjectBoot] spawn error: {e}");
        if e.kind() == std::io::ErrorKind::NotFound {
            AppCommandError::dependency_missing(format!(
                "{program} is not installed. Please install Node.js first."
            ))
        } else {
            AppCommandError::external_command(
                "Failed to execute project creation command",
                e.to_string(),
            )
        }
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    tracing::info!(
        "[ProjectBoot] exit={} stdout_len={} stderr_len={}",
        output.status,
        stdout.len(),
        stderr.len()
    );
    if !stdout.is_empty() {
        tracing::debug!("[ProjectBoot] stdout: {stdout}");
    }
    if !stderr.is_empty() {
        tracing::debug!("[ProjectBoot] stderr: {stderr}");
    }

    if !output.status.success() {
        let mut detail = String::new();
        if !stderr.is_empty() {
            detail.push_str(&stderr);
        }
        if !stdout.is_empty() {
            if !detail.is_empty() {
                detail.push('\n');
            }
            detail.push_str(&stdout);
        }
        if detail.is_empty() {
            detail = format!("Command exited with status: {}", output.status);
        }
        return Err(AppCommandError::external_command(
            "Project creation command failed",
            detail,
        ));
    }

    Ok(full_path_str)
}

// ---------------------------------------------------------------------------
// HyperFrames (HTML-to-video) launcher
// ---------------------------------------------------------------------------

/// codeg's six supported agents, mapped to the `skills` CLI's `--agent` ids.
/// The launcher only ever targets these agents (never the CLI's full 55+ agent
/// universe via `--all`/`--agent '*'`), so installs stay scoped to tools codeg
/// can actually orchestrate. Also the allowlist that validates incoming ids.
const HYPERFRAMES_SKILL_AGENTS: [&str; 6] = [
    "claude-code",
    "codex",
    "opencode",
    "gemini-cli",
    "openclaw",
    "cline",
];

/// Per-agent install status of the HyperFrames skills.
#[derive(Debug, Clone, Serialize)]
pub struct HyperframesSkillAgent {
    pub agent: String,
    pub installed: bool,
}

/// Marker prefix for the HyperFrames skill family. The launcher installs the
/// whole repo (`--skill '*'`), whose skill set changes over time — observed ids
/// include `hyperframes`, `hyperframes-cli`, `hyperframes-media` and
/// `hyperframes-registry`. The `skills` CLI also installs only a *variable
/// subset* per run: it skips skills already present in the shared
/// `~/.agents/skills` store and won't re-symlink them into an agent, so no
/// single id (not even `hyperframes`) is guaranteed to land in a given agent's
/// dir. We therefore treat the family as installed when ANY skill whose id
/// starts with this prefix is present in the agent's global skill dirs.
const HYPERFRAMES_SKILL_PREFIX: &str = "hyperframes";

/// Map a `skills` CLI `--agent` id (what the install command and the frontend
/// speak) to codeg's internal `AgentType`, which drives skill-dir resolution.
fn agent_type_for_skill_id(skill_agent: &str) -> Option<AgentType> {
    Some(match skill_agent {
        "claude-code" => AgentType::ClaudeCode,
        "codex" => AgentType::Codex,
        "opencode" => AgentType::OpenCode,
        "gemini-cli" => AgentType::Gemini,
        "openclaw" => AgentType::OpenClaw,
        "cline" => AgentType::Cline,
        "hermes" => AgentType::Hermes,
        _ => return None,
    })
}

/// Whether any HyperFrames-family skill is present in the agent's GLOBAL skill
/// directories. Reuses codeg's own skill-dir resolution + enumeration
/// (`acp.rs`), so it matches what Settings → Skills lists by construction —
/// including the shared `~/.agents/skills` store that the `skills` CLI's
/// "universal" agents (codex, opencode, cline, …) read from. See
/// [`HYPERFRAMES_SKILL_PREFIX`] for why a prefix, not a single id, is the
/// reliable marker.
fn hyperframes_skill_installed(skill_agent: &str) -> bool {
    let Some(agent_type) = agent_type_for_skill_id(skill_agent) else {
        return false;
    };
    let Some(spec) = skill_storage_spec(agent_type) else {
        return false;
    };
    let Ok(dirs) = scoped_skill_dirs(agent_type, AgentSkillScope::Global, None) else {
        return false;
    };
    dirs.iter().any(|dir| {
        list_skills_from_dir(AgentSkillScope::Global, dir, spec.kind)
            .map(|skills| {
                skills
                    .iter()
                    .any(|skill| skill.id.starts_with(HYPERFRAMES_SKILL_PREFIX))
            })
            .unwrap_or(false)
    })
}

/// Detect, per agent, whether the HyperFrames skill is already installed
/// globally. Backs the launcher's "Installed" badges; consistent with the
/// Settings → Skills view by construction (same resolution path).
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn detect_hyperframes_skills() -> Vec<HyperframesSkillAgent> {
    HYPERFRAMES_SKILL_AGENTS
        .iter()
        .map(|&agent| HyperframesSkillAgent {
            agent: agent.to_string(),
            installed: hyperframes_skill_installed(agent),
        })
        .collect()
}

/// Install the HyperFrames agent skills globally (symlinked) for the given
/// agents via `npx skills add`, ONE AGENT PER INVOCATION.
///
/// Why per-agent and not a single `--agent a b c …` call: the `skills` CLI
/// filters `--skill '*'` to the INTERSECTION of skills compatible with every
/// `--agent` passed in one invocation. Batching all agents therefore installs
/// only the small common subset and leaves each agent under-provisioned
/// (observed: 4 skills instead of the 7–15 a solo install gives). Looping gives
/// each agent its full compatible set, which also guarantees `hyperframes*`
/// core skills land — keeping the prefix-based detection reliable.
///
/// Flags: `--skill '*'` = all (compatible) skills; symlink is the CLI default
/// (we omit `--copy`); `-g` = user-global; the trailing `-y` skips the CLI's
/// own prompts. Re-running is idempotent, so this doubles as an "update".
///
/// After the per-agent commands run, each one that exited 0 is re-checked with
/// [`hyperframes_skill_installed`]: the CLI can return success yet provision no
/// HyperFrames skill (a flaky/partial clone was observed installing only an
/// unrelated skill), and that is reported as a failure rather than left as a
/// silent "installed-but-empty" badge.
///
/// `npx --yes skills@latest` pins the package spec: a bare `npx skills` would
/// instead execute a `node_modules/.bin/skills` shim from the process CWD if
/// one exists. `--yes` also keeps npx non-interactive when it isn't cached.
///
/// `agents` is validated against the fixed allowlist above.
/// `GIT_CLONE_PROTECTION_ACTIVE=0` mirrors the upstream `hyperframes skills`
/// wrapper: the `skills` CLI shells out to `git clone`, and Git's clone-hook
/// protection can otherwise abort it when a global `git lfs` post-checkout hook
/// is registered. The source repo is hardcoded, so opting out is safe here.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn install_hyperframes_skills(agents: Vec<String>) -> Result<(), AppCommandError> {
    let selected: Vec<&str> = agents
        .iter()
        .map(|a| a.trim())
        .filter(|a| !a.is_empty())
        .collect();
    if selected.is_empty() {
        return Err(AppCommandError::invalid_input("No agents selected"));
    }
    for a in &selected {
        if !HYPERFRAMES_SKILL_AGENTS.contains(a) {
            return Err(AppCommandError::invalid_input(format!(
                "Unsupported agent: {a}"
            )));
        }
    }

    // Install agents one at a time (see doc comment for the intersection-filter
    // rationale). Collect per-agent failures so one bad agent doesn't mask the
    // others; agents that succeed stay installed and re-detection reflects that.
    let mut failures: Vec<String> = Vec::new();
    let mut ran_ok: Vec<&str> = Vec::new();
    // 没有 npx、只有 npm 时退回 npm exec（见 npm_runner）。
    let (runner, runner_prefix) = resolve_npm_runner(&["--yes"])?;
    for &agent in &selected {
        let mut cmd = crate::process::tokio_command(runner);
        cmd.args(&runner_prefix);
        cmd.args([
            "skills@latest",
            "add",
            "heygen-com/hyperframes",
            "--skill",
            "*",
            "-g",
            "-y",
            "--agent",
            agent,
        ]);
        cmd.env("GIT_CLONE_PROTECTION_ACTIVE", "0");

        tracing::info!(
            "[ProjectBoot] executing: {runner} {} skills@latest add heygen-com/hyperframes --skill * -g -y --agent {agent}",
            runner_prefix.join(" ")
        );

        let output = cmd.output().await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppCommandError::dependency_missing(format!(
                    "{runner} is not installed. Please install Node.js first."
                ))
            } else {
                AppCommandError::external_command("Failed to run skills install", e.to_string())
            }
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                format!("exited with status: {}", output.status)
            };
            tracing::error!("[ProjectBoot] skills install failed for {agent}: {detail}");
            failures.push(format!("{agent}: {detail}"));
        } else {
            ran_ok.push(agent);
        }
    }

    // Post-install verification. `skills add` can exit 0 yet leave an agent with
    // no HyperFrames skill (a flaky/partial clone was observed installing only an
    // unrelated skill while still returning success). Without this the launcher
    // would show that agent's badge silently "not installed" after a "successful"
    // install. Reuse the same detection the badges use — drift-proof: it checks
    // for ANY `hyperframes*` skill, not a hardcoded id. Universal agents share
    // `~/.agents/skills`, so one satisfied install covers all that read it.
    for &agent in &ran_ok {
        if !hyperframes_skill_installed(agent) {
            tracing::info!("[ProjectBoot] {agent}: install exited 0 but no HyperFrames skill detected");
            failures.push(format!(
                "{agent}: install reported success but no HyperFrames skill was detected"
            ));
        }
    }

    if !failures.is_empty() {
        return Err(AppCommandError::external_command(
            "Failed to install HyperFrames skills",
            failures.join("\n"),
        ));
    }

    Ok(())
}

/// Scaffold a new HyperFrames composition project via the `hyperframes` CLI.
/// Mirrors `create_shadcn_project`: shells out to the chosen package runner,
/// runs in `target_dir`, and returns the created project directory.
///
/// Note on skills: in `--non-interactive` mode the CLI does NOT install the
/// agent coding skills — it only prints a `npx skills add heygen-com/hyperframes`
/// hint and returns. So `--skip-skills` would be a no-op here and is left off;
/// authoring skills, if wanted, must be installed as a separate step.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_hyperframes_project(
    project_name: String,
    example: String,
    resolution: String,
    package_manager: String,
    target_dir: String,
) -> Result<String, AppCommandError> {
    let project_name = project_name.trim().to_string();
    let example = example.trim().to_string();
    let resolution = resolution.trim().to_string();
    let package_manager = package_manager.trim().to_string();
    let target_dir = target_dir.trim().to_string();

    validate_project_name(&project_name)?;
    if target_dir.is_empty() {
        return Err(AppCommandError::invalid_input(
            "Target directory is required",
        ));
    }
    ensure_save_dir_exists(&target_dir)?;

    let full_path = PathBuf::from(&target_dir).join(&project_name);
    let full_path_str = full_path.to_string_lossy().to_string();

    // Check if directory already exists and is non-empty
    if full_path.exists() {
        let is_empty = full_path
            .read_dir()
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            return Err(AppCommandError::already_exists(
                "Target directory already exists and is not empty",
            ));
        }
    }

    // Determine the runner based on package manager (same mapping as shadcn).
    // npx gets `--yes` so it stays non-interactive when `hyperframes` isn't
    // cached; `dlx`/`bunx` already fetch-and-run by spec.
    let (program, prefix_args): (&str, Vec<&str>) = match package_manager.as_str() {
        "pnpm" => ("pnpm", vec!["dlx"]),
        "yarn" => ("yarn", vec!["dlx"]),
        "bun" => ("bunx", vec![]),
        _ => resolve_npm_runner(&["--yes"])?,
    };

    // `--example` defaults to "blank" (works offline). `--non-interactive`
    // forces the flag-driven path (a piped, non-TTY stdout already disables
    // prompts, so this is belt-and-suspenders). Skills are NOT auto-installed
    // in this mode, so there is nothing for `--skip-skills` to suppress.
    let example_arg = if example.is_empty() {
        "blank"
    } else {
        example.as_str()
    };
    // Pin the package spec (`hyperframes@latest`): a bare `hyperframes` lets npx
    // (and dlx/bunx) run a `node_modules/.bin/hyperframes` shim from the target
    // dir if one is present. Mirrors the sibling `shadcn@latest`.
    let mut args: Vec<&str> = vec![
        "hyperframes@latest",
        "init",
        project_name.as_str(),
        "--example",
        example_arg,
    ];
    if !resolution.is_empty() {
        args.push("--resolution");
        args.push(resolution.as_str());
    }
    args.push("--non-interactive");

    let mut cmd = crate::process::tokio_command(program);
    cmd.args(&prefix_args);
    cmd.args(&args);
    cmd.current_dir(&target_dir);

    let cmd_display = format!(
        "{} {} {} (cwd={})",
        program,
        prefix_args.join(" "),
        args.join(" "),
        target_dir
    );
    tracing::info!("[ProjectBoot] executing: {cmd_display}");

    let output = cmd.output().await.map_err(|e| {
        tracing::error!("[ProjectBoot] spawn error: {e}");
        if e.kind() == std::io::ErrorKind::NotFound {
            AppCommandError::dependency_missing(format!(
                "{program} is not installed. Please install Node.js first."
            ))
        } else {
            AppCommandError::external_command(
                "Failed to execute project creation command",
                e.to_string(),
            )
        }
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    tracing::info!(
        "[ProjectBoot] exit={} stdout_len={} stderr_len={}",
        output.status,
        stdout.len(),
        stderr.len()
    );
    if !stdout.is_empty() {
        tracing::debug!("[ProjectBoot] stdout: {stdout}");
    }
    if !stderr.is_empty() {
        tracing::debug!("[ProjectBoot] stderr: {stderr}");
    }

    if !output.status.success() {
        let mut detail = String::new();
        if !stderr.is_empty() {
            detail.push_str(&stderr);
        }
        if !stdout.is_empty() {
            if !detail.is_empty() {
                detail.push('\n');
            }
            detail.push_str(&stdout);
        }
        if detail.is_empty() {
            detail = format!("Command exited with status: {}", output.status);
        }
        return Err(AppCommandError::external_command(
            "Project creation command failed",
            detail,
        ));
    }

    Ok(full_path_str)
}
