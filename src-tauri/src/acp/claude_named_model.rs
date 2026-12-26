//! Cowork fork: the model the settings name for Claude Code
//! (`ANTHROPIC_MODEL`).
//!
//! Claude Code runs that model, wherever it is set. claude-agent-acp (0.106.0)
//! goes by its own process environment alone. The user's settings file and the
//! agent row are part of the launch environment already
//! (`commands::acp::build_session_runtime_env`), so for those the page shows
//! the model named, and every resume holds claude to it. A project's own files
//! were read by claude only: the page showed the recommended model, and
//! sending that one (`connection::assumed_claude_model`) took the session off
//! the model its project names. Behind a gateway that serves only the latter,
//! no reply came at all.
//!
//! So a launch carries what the project names as well ([`add_to_launch`]), and
//! a resume knows whether anything is named ([`of_launch`]): a model the user
//! picked is put back over it, one the session merely ran on is not
//! (`session_prefs`).
//!
//! Which project files count was measured with Claude Code 2.1.354.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::models::agent::AgentType;
use crate::parsers::AgentEnv;

/// The variable that names the model, in a settings file's `env` and in the
/// environment.
const MODEL_ENV: &str = "ANTHROPIC_MODEL";

/// The model a launch's settings name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NamedModel {
    pub model: String,
    /// The project's own files name it, not the user's settings.
    pub by_project: bool,
}

/// The settings files of the project `cwd` is in, the last one winning:
/// `settings.json` and `settings.local.json` of the folder itself, then the
/// `settings.local.json` at the root of its repository, which for a linked
/// worktree is the main checkout. A folder above that is no repository's root
/// is not looked at, nor is the `settings.json` there.
fn project_files(cwd: &Path) -> Vec<PathBuf> {
    let own = cwd.join(".claude");
    let mut files = vec![own.join("settings.json"), own.join("settings.local.json")];
    let top = cwd
        .ancestors()
        .find(|dir| crate::git_repo::is_git_repo(dir));
    if let Some(top) = top {
        let root = crate::git_repo::main_worktree_root(top).unwrap_or_else(|| top.to_path_buf());
        files.push(root.join(".claude/settings.local.json"));
    }
    files
}

/// What the project's files set the variable to. `Some("")` when they clear
/// the one the user's settings name. A file that cannot be read says nothing.
fn set_by_project(agent_type: AgentType, cwd: &Path) -> Option<String> {
    // Control: nothing reads the project's files, as before the change.
    let known = false;
    if agent_type != AgentType::ClaudeCode || !known {
        return None;
    }
    let value_in = |file: PathBuf| -> Option<String> {
        let bytes = std::fs::read(file).ok()?;
        let text = crate::commands::claude_retention::without_bom(&bytes);
        let settings: serde_json::Value = serde_json::from_slice(text).ok()?;
        let value = settings.get("env")?.get(MODEL_ENV)?.as_str()?;
        Some(value.trim().to_string())
    };
    project_files(cwd).into_iter().filter_map(value_in).next_back()
}

/// The model the project `cwd` is in names, if it names one.
pub(crate) fn of_project(agent_type: AgentType, cwd: &Path) -> Option<String> {
    set_by_project(agent_type, cwd).filter(|model| !model.is_empty())
}

/// The model named for a launch with `runtime_env` in `working_dir`: the
/// project's over the user's, as Claude Code has it.
pub fn of_launch(
    agent_type: AgentType,
    runtime_env: &BTreeMap<String, String>,
    working_dir: Option<&str>,
) -> Option<NamedModel> {
    if agent_type != AgentType::ClaudeCode {
        return None;
    }
    let cwd = crate::acp::connection::resolve_working_dir(working_dir);
    let by_project = set_by_project(agent_type, &cwd);
    let named = NamedModel {
        by_project: by_project.is_some(),
        model: match by_project {
            Some(model) => model,
            None => AgentEnv::from_overrides(runtime_env.clone()).var(MODEL_ENV)?,
        },
    };
    (!named.model.trim().is_empty()).then_some(named)
}

/// Puts what the project names into the environment the agent starts with. Its
/// empty value takes the user's out again.
///
/// Only there, not into the `runtime_env` a connection's fingerprint is taken
/// from: that one is compared with the user's settings, which hold no project.
pub(crate) fn add_to_launch(agent_type: AgentType, cwd: &Path, env: &mut Vec<(String, String)>) {
    let Some(model) = set_by_project(agent_type, cwd) else {
        return;
    };
    env.retain(|(name, _)| name != MODEL_ENV);
    env.push((MODEL_ENV.to_string(), model));
}

/// Whether a prompt is the `/model <name>` command: a pick made by typing it.
pub(crate) fn is_model_command(text: &str) -> bool {
    text.trim_start()
        .strip_prefix("/model")
        .is_some_and(|rest| rest.starts_with(char::is_whitespace) && !rest.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLAUDE: AgentType = AgentType::ClaudeCode;

    fn write(dir: &Path, name: &str, text: &str) {
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::write(dir.join(".claude").join(name), text).unwrap();
    }

    fn names(dir: &Path, name: &str, model: &str) {
        let settings = serde_json::json!({"env": {"ANTHROPIC_MODEL": model}});
        write(dir, name, &settings.to_string());
    }

    fn env(model: &str) -> BTreeMap<String, String> {
        BTreeMap::from([("ANTHROPIC_MODEL".to_string(), model.to_string())])
    }

    fn launch(user: &str, cwd: &Path) -> Option<NamedModel> {
        of_launch(CLAUDE, &env(user), cwd.to_str())
    }

    fn named(model: &str, by_project: bool) -> Option<NamedModel> {
        Some(NamedModel {
            model: model.to_string(),
            by_project,
        })
    }

    #[test]
    fn the_projects_files_win_over_the_users_and_the_local_one_over_the_shared() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path();
        assert_eq!(launch("user-model", cwd), named("user-model", false));
        names(cwd, "settings.json", "shared-model");
        assert_eq!(launch("user-model", cwd), named("shared-model", true));
        names(cwd, "settings.local.json", "local-model");
        assert_eq!(launch("user-model", cwd), named("local-model", true));
        assert_eq!(of_project(CLAUDE, cwd).as_deref(), Some("local-model"));
    }

    #[test]
    fn an_empty_value_takes_the_users_model_back() {
        let dir = tempfile::tempdir().unwrap();
        names(dir.path(), "settings.json", "shared-model");
        names(dir.path(), "settings.local.json", "");
        assert_eq!(launch("user-model", dir.path()), None);
        assert_eq!(of_project(CLAUDE, dir.path()), None);
        let mut started = vec![("ANTHROPIC_MODEL".to_string(), "user-model".to_string())];
        add_to_launch(CLAUDE, dir.path(), &mut started);
        assert_eq!(started, [("ANTHROPIC_MODEL".to_string(), String::new())]);
    }

    /// Claude Code reads the local file of the main checkout from a worktree,
    /// over the worktree's own, and the shared one from the folder alone.
    #[test]
    fn a_worktree_takes_the_local_file_of_the_main_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let (main, worktree) = crate::git_repo::fixture_linked_worktree(dir.path());
        names(&main, "settings.json", "main-shared");
        assert_eq!(of_project(CLAUDE, &worktree), None);
        names(&worktree, "settings.local.json", "worktree-local");
        let model = of_project(CLAUDE, &worktree);
        assert_eq!(model.as_deref(), Some("worktree-local"));
        names(&main, "settings.local.json", "main-local");
        let model = of_project(CLAUDE, &worktree);
        assert_eq!(model.as_deref(), Some("main-local"));
        // So does a folder further down, which has no file of its own.
        let below = worktree.join("src/app");
        std::fs::create_dir_all(&below).unwrap();
        let model = of_project(CLAUDE, &below);
        assert_eq!(model.as_deref(), Some("main-local"));
    }

    #[test]
    fn a_folder_above_counts_only_as_a_repositorys_root() {
        let dir = tempfile::tempdir().unwrap();
        let below = dir.path().join("src");
        std::fs::create_dir_all(&below).unwrap();
        names(dir.path(), "settings.local.json", "root-local");
        assert_eq!(of_project(CLAUDE, &below), None);
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        let model = of_project(CLAUDE, &below);
        assert_eq!(model.as_deref(), Some("root-local"));
    }

    #[test]
    fn a_file_that_names_no_model_leaves_the_one_below_it() {
        let dir = tempfile::tempdir().unwrap();
        names(dir.path(), "settings.json", "shared-model");
        for text in [
            "{ not json",
            "[]",
            r#"{"env":{"OTHER":"x"}}"#,
            r#"{"model":"opus"}"#,
            r#"{"env":{"ANTHROPIC_MODEL":5}}"#,
        ] {
            write(dir.path(), "settings.local.json", text);
            let model = of_project(CLAUDE, dir.path());
            assert_eq!(model.as_deref(), Some("shared-model"), "{text}");
        }
    }

    #[test]
    fn other_agents_are_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        names(dir.path(), "settings.json", "shared-model");
        let codex = AgentType::Codex;
        let cwd = dir.path().to_str();
        assert_eq!(of_launch(codex, &env("user-model"), cwd), None);
        let mut started = Vec::new();
        add_to_launch(codex, dir.path(), &mut started);
        assert!(started.is_empty());
    }

    #[test]
    fn the_model_command_is_told_from_other_prompts() {
        for text in ["/model sonnet", "  /model claude-opus-5-5\n"] {
            assert!(is_model_command(text), "{text}");
        }
        for text in ["/model", "/model  ", "/models x", "say /model sonnet", ""] {
            assert!(!is_model_command(text), "{text}");
        }
    }
}
