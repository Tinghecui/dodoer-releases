use std::path::{Path, PathBuf};

use sea_orm::DatabaseConnection;

use crate::db::service::app_metadata_service;
use crate::models::system::{GitHubAccount, GitHubAccountsSettings};

const GITHUB_ACCOUNTS_KEY: &str = "github_accounts";

/// Wrap a value as a POSIX-sh single-quoted literal so it survives shell
/// evaluation regardless of which characters it contains. Internal `'`
/// is closed, escaped, and reopened (`'\''`). Used both inside the
/// generated helper script and inside `GIT_CONFIG_VALUE_0` (which git
/// hands to `sh -c`).
pub(crate) fn sh_single_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Wrap a value as a Windows-batch double-quoted literal. Inside batch
/// files, `%VAR%` is expanded even within double quotes, so we must
/// escape `%` to `%%` (which the batch parser rewrites back to a literal
/// `%`). Internal `"` is doubled to `""` so the value can't terminate the
/// quoted string. Compiled on Windows (where it's used by the helper
/// script generator) and under `cfg(test)` (so tests can exercise the
/// escape rules from any host).
#[cfg(any(windows, test))]
pub(crate) fn bat_double_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\"\""),
            '%' => out.push_str("%%"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// Make a path absolute without requiring it to exist on disk. Falls back
/// to the original path if the current directory is unreadable.
pub fn absolutize(p: &Path) -> PathBuf {
    if p.is_absolute() {
        return p.to_path_buf();
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(p))
        .unwrap_or_else(|_| p.to_path_buf())
}

/// Replace an executable script in one step (a staging file, then a rename),
/// so a git command running it never reads half of it.
fn write_script(path: &Path, content: &str) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let staging = path.with_file_name(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple()));
    let written = std::fs::write(&staging, content);
    #[cfg(unix)]
    let written = written.and_then(|()| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755))
    });
    // Windows 上 rename 会替换已有的文件。
    let written = written.and_then(|()| std::fs::rename(&staging, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&staging);
    }
    written
}

/// Create a credential helper that calls the app binary directly with
/// `--credential-helper` flag. The app binary opens the DB, looks up
/// the matching account, and outputs credentials to stdout.
///
/// The script embeds the absolute `--data-dir` path so that server-mode
/// deployments (which don't share the desktop's Tauri identifier-derived
/// data dir) point the helper at the correct database. `run_credential_helper`
/// falls back to a hardcoded resolution if the flag is missing for back-compat
/// with stale scripts on disk.
///
/// Paths are absolutized and shell-quoted before being substituted into the
/// script body so a quirky data dir (`CODEG_DATA_DIR=$HOME/x`, paths with
/// spaces, single quotes, or `"`) cannot break — or escape — the script.
pub fn create_credential_helper_script(
    app_data_dir: &Path,
    app_binary_path: &Path,
) -> std::io::Result<PathBuf> {
    let app_data_dir = absolutize(app_data_dir);
    let app_binary_path = absolutize(app_binary_path);
    let binary_str = app_binary_path.to_string_lossy();
    let data_dir_str = app_data_dir.to_string_lossy();

    #[cfg(unix)]
    {
        let script_path = app_data_dir.join("git-credential-codeg.sh");
        let content = format!(
            r#"#!/bin/sh
# Codeg credential helper — calls the app binary to look up credentials.
# Only responds to "get" action; ignores "store" and "erase".
[ "$1" != "get" ] && exit 0
exec {binary} --credential-helper --data-dir {data_dir} < /dev/stdin
"#,
            binary = sh_single_quote(&binary_str),
            data_dir = sh_single_quote(&data_dir_str),
        );
        // Other terminals' git may be running it right now.
        write_script(&script_path, &content)?;
        Ok(script_path)
    }

    #[cfg(windows)]
    {
        let script_path = app_data_dir.join("git-credential-codeg.bat");
        let content = format!(
            r#"@echo off
if not "%~1"=="get" exit /b 0
{binary} --credential-helper --data-dir {data_dir}
"#,
            binary = bat_double_quote(&binary_str),
            data_dir = bat_double_quote(&data_dir_str),
        );
        std::fs::write(&script_path, content)?;
        Ok(script_path)
    }
}

/// Run the credential helper mode (called from main when `--credential-helper` is detected).
///
/// Reads git's credential protocol from stdin (host=xxx, protocol=xxx),
/// opens the DB, finds the matching account, and outputs username/password
/// to stdout. Exits immediately — does NOT start the Tauri GUI.
pub fn run_credential_helper() {
    // Parse the optional `--data-dir <path>` arg. Helper scripts written by
    // recent codeg versions embed this so server deployments and custom
    // CODEG_DATA_DIR setups land on the right database.
    let explicit_data_dir = parse_data_dir_arg(std::env::args());

    // Pin CODEG_DATA_DIR for downstream lookups (notably the file-based
    // `keyring_store::tokens_file_path` in server mode). The DB path comes
    // from `--data-dir`, but the token file path comes from the env var,
    // and they must match — otherwise the helper finds the account row but
    // returns no token. set_var is safe here because run_credential_helper
    // is invoked from main() before any tokio runtime is built.
    if let Some(dir) = &explicit_data_dir {
        std::env::set_var("CODEG_DATA_DIR", dir);
    }

    // git's credential protocol expects this helper to be silent on a
    // miss so the caller (and any subsequent helper in the chain) can
    // proceed cleanly. `Ok(None)` outcomes — empty stdin, missing DB,
    // unmatched host, no token — return without writing to stderr; only
    // genuine errors (DB connection failure, runtime build failure) are
    // surfaced. This avoids polluting the agent's terminal output and
    // leaking the local data-dir path on every GitLab/enterprise URL.
    let host = read_host_from_stdin();
    if host.is_empty() {
        return;
    }

    // Prefer the path passed by the helper script; only fall back to the
    // hardcoded Tauri-style location for stale scripts written before the
    // `--data-dir` flag existed.
    let app_data_dir = match explicit_data_dir.or_else(resolve_app_data_dir) {
        Some(d) => d,
        None => return,
    };

    // Use a minimal tokio runtime just for the DB query
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            tracing::error!("[codeg credential-helper] tokio runtime build failed: {e}");
            return;
        }
    };

    match rt.block_on(lookup_credential(&app_data_dir, &host)) {
        Ok(Some((username, token))) => {
            println!("username={username}");
            println!("password={token}");
        }
        Ok(None) => {
            // Silent — git falls through to the next helper. See block
            // comment above for why we don't log here.
        }
        Err(e) => tracing::error!("[codeg credential-helper] lookup failed: {e}"),
    }
}

/// Read `protocol://host` from git's credential protocol on stdin (`https`
/// when no protocol is given). Returns an empty string on EOF or if no
/// `host=` line was provided.
fn read_host_from_stdin() -> String {
    use std::io::BufRead;
    let mut host = String::new();
    let mut protocol = String::from("https");
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.is_empty() {
            break;
        }
        if let Some(value) = line.strip_prefix("host=") {
            host = value.to_string();
        } else if let Some(value) = line.strip_prefix("protocol=") {
            protocol = value.to_string();
        }
    }
    if host.is_empty() {
        return host;
    }
    format!("{protocol}://{host}")
}

/// Look up a (username, token) pair for the given host using the codeg
/// database in `app_data_dir` plus whichever token store is active for this
/// build (OS keyring on desktop, `tokens.json` on server).
///
/// Returns:
///   - `Ok(Some((u, p)))` when a matching account + token are found.
///   - `Ok(None)` for normal misses — DB doesn't exist yet, no GitHub
///     accounts configured, no account matches `host`, token absent
///     from the store. All miss paths are silent so the helper doesn't
///     pollute agent/terminal output or leak the local data-dir path
///     when the user hits an unconfigured GitLab/enterprise host.
///   - `Err(_)` for I/O / DB / driver errors that the caller should
///     surface verbatim.
///
/// Extracted from `run_credential_helper` so tests can exercise the
/// lookup path without spawning a subprocess.
pub(crate) async fn lookup_credential(
    app_data_dir: &Path,
    host: &str,
) -> Result<Option<(String, String)>, String> {
    let db_path = app_data_dir.join(crate::db::database_file_name());
    if !db_path.exists() {
        return Ok(None);
    }

    let db_url = format!(
        "sqlite:{}?mode=ro",
        urlencoding::encode(&db_path.to_string_lossy())
    );
    let mut opts = sea_orm::ConnectOptions::new(db_url);
    // Match every other `ConnectOptions` in the tree: sqlx logs each statement,
    // with its SQL text, at INFO. Here that lands on the helper's **stderr**,
    // which git splices into the agent's / terminal's output — the one thing the
    // contract above ("all miss paths are silent") exists to prevent.
    opts.sqlx_logging(false);
    let conn = sea_orm::Database::connect(opts)
        .await
        .map_err(|e| format!("open db: {e}"))?;

    let settings = match load_github_accounts(&conn).await {
        Some(s) => s,
        None => return Ok(None),
    };

    // `host` is `protocol://host` from the helper; a bare host is https.
    let remote_url = if host.contains("://") {
        host.to_string()
    } else {
        format!("https://{host}")
    };
    let account = match find_matching_account(&settings.accounts, &remote_url) {
        Some(a) => a,
        None => return Ok(None),
    };

    match crate::keyring_store::get_token(&account.id) {
        Some(token) => Ok(Some((git_username_for(account).to_string(), token))),
        None => Ok(None),
    }
}

/// Extract `--data-dir <path>` (or `--data-dir=<path>`) from the given args,
/// or `None` if absent. Generic over any String iterator so tests can
/// supply a vec without touching the real process args.
fn parse_data_dir_arg<I: IntoIterator<Item = String>>(args: I) -> Option<std::path::PathBuf> {
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        if arg == "--data-dir" {
            return iter.next().map(std::path::PathBuf::from);
        }
        if let Some(value) = arg.strip_prefix("--data-dir=") {
            return Some(std::path::PathBuf::from(value));
        }
    }
    None
}

/// Resolve the app data directory (same path Tauri uses).
fn resolve_app_data_dir() -> Option<std::path::PathBuf> {
    // On macOS: ~/Library/Application Support/app.codeg
    // On Linux: ~/.local/share/app.codeg
    // On Windows: %APPDATA%/app.codeg
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir().map(|d| d.join("app.codeg"))
    }
    #[cfg(target_os = "linux")]
    {
        dirs::data_dir().map(|d| d.join("app.codeg"))
    }
    #[cfg(target_os = "windows")]
    {
        dirs::data_dir().map(|d| d.join("app.codeg"))
    }
}

/// Ensure the GIT_ASKPASS helper script exists in the app data directory.
/// Returns the path to the script.
pub fn ensure_askpass_script(app_data_dir: &Path) -> std::io::Result<PathBuf> {
    #[cfg(unix)]
    {
        fn is_executable(path: &Path) -> bool {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o100 != 0)
        }
        let script_path = app_data_dir.join("git-askpass.sh");
        // git asks "Password for 'https://user@host': ", the host as the
        // remote spells it. With CODEG_GIT_ORIGIN set (lower case, no default
        // port), only that scheme and host get an answer: `fetch --all`, another
        // upstream or a submodule asking for a password must not be handed a
        // token stored for the first remote's host.
        let content = r#"#!/bin/sh
if [ -n "$CODEG_GIT_ORIGIN" ]; then
  url=${1#*\'}; url=${url%\'*}
  scheme=${url%%://*}; rest=${url#*://}; rest=${rest%%/*}
  case "$rest" in *@*) rest=${rest##*@} ;; esac
  asked=$(printf '%s://%s' "$scheme" "$rest" | tr 'A-Z' 'a-z')
  case "$asked" in https://*:443) asked=${asked%:443} ;; http://*:80) asked=${asked%:80} ;; esac
  [ "$asked" = "$CODEG_GIT_ORIGIN" ] || exit 0
fi
case "$1" in
*[Uu]sername*) echo "$CODEG_GIT_USERNAME" ;;
*[Pp]assword*) echo "$CODEG_GIT_PASSWORD" ;;
esac
"#;
        // Rewritten when it differs, so an older script (or one a crash left
        // empty or not executable) is replaced; in one step, as other git
        // commands may be running it.
        if std::fs::read_to_string(&script_path).ok().as_deref() != Some(content)
            || !is_executable(&script_path)
        {
            write_script(&script_path, content)?;
        }
        Ok(script_path)
    }

    #[cfg(windows)]
    {
        let script_path = app_data_dir.join("git-askpass.bat");
        // 和上面 git-askpass.sh 一样：设了 CODEG_GIT_ORIGIN 时，只有提问里的
        // scheme 和主机（去掉 user@、默认端口，比较不分大小写）等于它才回答。
        // 提问先在不开延迟展开时存进变量，之后都用 !var! 取值：用户名、口令里的
        // & % ^ ! 不会被 cmd 再解释一遍。echo( 在值为空时也只输出空行。
        // 拆 URL 不用 for /f：它默认跳过 ; 开头的行、跳过开头的分隔符，在开着
        // 延迟展开时还会把值里成对的 ! 当变量展开掉，构造的地址（https://;x@evil/@host、
        // https:///@host、https://host!@evil/!）能让拆出来的主机不是 git 真正连的
        // 那台。这里一个字符一个字符地取：scheme 是第一个 :// 之前的，主机是它之后到
        // 第一个 / 或 ' 之前的；没有 :// 、主机为空都不回答。
        let content = r#"@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ask=%~1"
setlocal EnableDelayedExpansion
if not defined ask exit /b 0
if not defined CODEG_GIT_ORIGIN goto codeg_answer
set "url=!ask:*'=!"
if "!url!"=="!ask!" exit /b 0
if not defined url exit /b 0
set "rest=!url:*://=!"
if "!rest!"=="!url!" exit /b 0
set "scheme="
set "s=!url!"
:codeg_scheme
if "!s:~0,3!"=="://" goto codeg_host_start
set "scheme=!scheme!!s:~0,1!"
set "s=!s:~1!"
goto codeg_scheme
:codeg_host_start
set "rest="
set "s=!url:*://=!"
:codeg_host
if not defined s goto codeg_user
set "c=!s:~0,1!"
if "!c!"=="/" goto codeg_user
if "!c!"=="'" goto codeg_user
set "rest=!rest!!c!"
set "s=!s:~1!"
goto codeg_host
:codeg_user
if not defined rest exit /b 0
if not "!rest:*@=!"=="!rest!" (
  set "rest=!rest:*@=!"
  goto codeg_user
)
if /i "!scheme!"=="https" if "!rest:~-4!"==":443" set "rest=!rest:~0,-4!"
if /i "!scheme!"=="http" if "!rest:~-3!"==":80" set "rest=!rest:~0,-3!"
if /i not "!scheme!://!rest!"=="!CODEG_GIT_ORIGIN!" exit /b 0
:codeg_answer
if /i not "!ask:username=!"=="!ask!" (
  echo(!CODEG_GIT_USERNAME!
  exit /b 0
)
if /i not "!ask:password=!"=="!ask!" (
  echo(!CODEG_GIT_PASSWORD!
  exit /b 0
)
exit /b 0
"#
        .replace('\n', "\r\n");
        // 批处理用 CRLF：只有 LF 时 cmd 找 goto 的标签可能找错。
        // 内容和现在的不一样（旧版本写的、崩溃留下的空文件）就整个换掉。
        if std::fs::read_to_string(&script_path).ok().as_deref() != Some(content.as_str()) {
            write_script(&script_path, &content)?;
        }
        Ok(script_path)
    }
}

/// Every token handed to git by this process. git passes its environment to
/// the repository's hooks, and a hook that prints it (a failing `pre-push`
/// test dumping `process.env`) puts the token in git's output, which goes to
/// the log and, as the error's detail, to the client that asked.
fn handed_tokens() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static TOKENS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    TOKENS.get_or_init(Default::default)
}

/// `text` (git's output) with every token handed to git masked.
pub fn without_handed_tokens(text: &str) -> String {
    let tokens = handed_tokens()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    tokens.iter().fold(text.to_string(), |text, token| {
        text.replace(token.as_str(), "***")
    })
}

/// Inject GitHub credentials into a git command via GIT_ASKPASS.
pub fn inject_credentials(
    cmd: &mut tokio::process::Command,
    username: &str,
    token: &str,
    askpass_path: &Path,
) {
    cmd.env_remove("CODEG_GIT_ORIGIN");
    // Short ones would mask ordinary words; no real token is that short.
    if token.len() >= 8 {
        handed_tokens()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(token.to_string());
    }

    // Clear all system credential helpers (e.g. macOS Keychain `osxkeychain`)
    // so git falls through to GIT_ASKPASS. Without this, a system credential
    // helper may return stale/wrong credentials and GIT_ASKPASS is never called.
    // Per git docs, setting credential.helper="" resets the helper list.
    cmd.env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "credential.helper")
        .env("GIT_CONFIG_VALUE_0", "")
        .env("GIT_ASKPASS", askpass_path)
        .env("CODEG_GIT_USERNAME", username)
        .env("CODEG_GIT_PASSWORD", token)
        .env("GIT_TERMINAL_PROMPT", "0");
}

/// Like [`inject_credentials`], for a token stored for `url`'s host: git gets
/// it only when that scheme and host ask (see [`ensure_askpass_script`]).
pub fn inject_credentials_for(
    cmd: &mut tokio::process::Command,
    url: &str,
    username: &str,
    token: &str,
    askpass_path: &Path,
) {
    inject_credentials(cmd, username, token, askpass_path);
    // An address that doesn't parse limits the token to no host at all,
    // rather than leaving it to any host that asks.
    cmd.env(
        "CODEG_GIT_ORIGIN",
        origin_of(url).unwrap_or_else(|| "invalid://".to_string()),
    );
}

/// `scheme://host[:port]` of a URL, as git names it in its prompt.
fn origin_of(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let host = parsed.host_str()?;
    Some(match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    })
}

/// The username git should send for a stored account.
///
/// Usually the account's own login. CNB is the exception: its git server
/// takes a FIXED username, `cnb`, with the access token as the password, and
/// documents that value as the only one to send — the account's login is not
/// a username it authenticates by.
pub fn git_username_for(account: &GitHubAccount) -> &str {
    let is_cnb = account
        .provider
        .as_deref()
        .is_some_and(|p| p.trim().eq_ignore_ascii_case("cnb"));
    if is_cnb {
        CNB_GIT_USERNAME
    } else {
        &account.username
    }
}

/// See [`git_username_for`].
pub const CNB_GIT_USERNAME: &str = "cnb";

/// Get the remote URL for the "origin" remote of a repository.
pub async fn get_remote_url(repo_path: &str) -> Option<String> {
    get_remote_url_by_name(repo_path, "origin").await
}

/// Get the remote URL for a specific named remote.
pub async fn get_remote_url_by_name(repo_path: &str, remote_name: &str) -> Option<String> {
    let output = crate::process::tokio_command("git")
        .args(["remote", "get-url", remote_name])
        .current_dir(repo_path)
        .output()
        .await
        .ok()?;

    if !output.status.success() {
        return None;
    }

    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if url.is_empty() {
        None
    } else {
        Some(url)
    }
}

/// Extract the hostname from a git remote URL.
///
/// Handles both HTTPS and SSH URLs:
/// - `https://github.com/user/repo.git` → `github.com`
/// - `git@github.com:user/repo.git` → `github.com`
fn extract_host(remote_url: &str) -> Option<String> {
    let url = remote_url.trim();

    // HTTPS: https://github.com/...
    if url.starts_with("https://") || url.starts_with("http://") {
        // A backslash is a path separator to the URL standard but part of
        // the user name to git: the two would name different hosts.
        if url.contains('\\') {
            return None;
        }
        // Parsed, not cut at the first `@`: in
        // `https://evil.test/@github.com/r.git` the `@` is in the path and
        // the host git connects to is evil.test, not github.com.
        let parsed = reqwest::Url::parse(url).ok()?;
        let host = parsed.host_str()?.to_lowercase();
        return Some(match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host,
        });
    }

    // SSH: git@github.com:user/repo.git
    if let Some(at_pos) = url.find('@') {
        let after_at = &url[at_pos + 1..];
        return after_at.split(':').next().map(|h| h.to_lowercase());
    }

    None
}

/// Find the best matching account for a given remote URL.
///
/// Only returns an account whose server_url hostname matches the remote URL host.
/// When multiple accounts match the same hostname, prefers the one marked `is_default`.
/// Does NOT fall back to unrelated accounts — if no hostname matches, returns None
/// so the caller can fall back to git config defaults.
pub fn find_matching_account<'a>(
    accounts: &'a [GitHubAccount],
    remote_url: &str,
) -> Option<&'a GitHubAccount> {
    if accounts.is_empty() {
        return None;
    }

    let remote_host = extract_host(remote_url)?;
    // A token for an https server is never sent over plain http, where anyone
    // on the way reads it: an `http://` remote, or a 401 on the way to the
    // redirect, would otherwise get it.
    let plain = |url: &str| url.trim().to_ascii_lowercase().starts_with("http://");
    let remote_plain = plain(remote_url);

    let matching: Vec<&GitHubAccount> = accounts
        .iter()
        .filter(|a| {
            let account_host = extract_host(&a.server_url)
                .unwrap_or_else(|| a.server_url.trim().trim_end_matches('/').to_lowercase());
            account_host == remote_host && (!remote_plain || plain(&a.server_url))
        })
        .collect();

    // Prefer the default account among matches, otherwise take the first
    matching
        .iter()
        .find(|a| a.is_default)
        .or(matching.first())
        .copied()
}

/// Load GitHub accounts from the database.
pub async fn load_github_accounts(conn: &DatabaseConnection) -> Option<GitHubAccountsSettings> {
    let raw = app_metadata_service::get_value(conn, GITHUB_ACCOUNTS_KEY)
        .await
        .ok()??;

    serde_json::from_str::<GitHubAccountsSettings>(&raw).ok()
}

/// Resolve the commit author (name + email) from the matching account for a repo.
///
/// Returns `Some((name, email))` if a matching account is found.
/// Uses GitHub's noreply email format: `username@users.noreply.github.com`.
pub async fn resolve_commit_author(
    repo_path: &str,
    conn: &DatabaseConnection,
) -> Option<(String, String)> {
    let settings = load_github_accounts(conn).await?;
    if settings.accounts.is_empty() {
        return None;
    }

    let remote_url = get_remote_url(repo_path).await?;
    let account = find_matching_account(&settings.accounts, &remote_url)?;

    let host = extract_host(&remote_url).unwrap_or_default();
    let email = if host == "github.com" {
        format!("{}@users.noreply.github.com", account.username)
    } else {
        // For non-GitHub hosts, use username@host as a reasonable fallback
        format!("{}@{}", account.username, host)
    };

    Some((account.username.clone(), email))
}

/// A remote URL as it may appear in the log: without the `user:token@` a
/// remote can be added with.
fn shown(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(mut parsed) if !parsed.username().is_empty() || parsed.password().is_some() => {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.to_string()
        }
        _ => url.to_string(),
    }
}

/// Resolve credentials for a git repository and inject them into the command.
///
/// This is the main entry point: given a repo path and a git command,
/// it finds the matching GitHub account and injects credentials.
/// When `remote_name` is provided, uses that remote's URL for credential matching;
/// otherwise defaults to "origin".
/// Returns `true` if credentials were injected.
pub async fn try_inject_for_repo(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    conn: &DatabaseConnection,
    app_data_dir: &Path,
) -> bool {
    try_inject_for_repo_remote(cmd, repo_path, None, conn, app_data_dir).await
}

/// Same as `try_inject_for_repo` but allows specifying the remote name.
pub async fn try_inject_for_repo_remote(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    remote_name: Option<&str>,
    conn: &DatabaseConnection,
    app_data_dir: &Path,
) -> bool {
    let settings = match load_github_accounts(conn).await {
        Some(s) if !s.accounts.is_empty() => s,
        _ => {
            tracing::info!("[GIT_CRED] no accounts configured");
            return false;
        }
    };

    let target_remote = remote_name.unwrap_or("origin");
    let remote_url = match get_remote_url_by_name(repo_path, target_remote).await {
        Some(url) => url,
        None => {
            tracing::info!(
                "[GIT_CRED] no remote URL found for {} (remote: {})",
                repo_path, target_remote
            );
            return false;
        }
    };

    // Only inject for HTTPS URLs (SSH uses keys, not tokens)
    if !remote_url.starts_with("https://") && !remote_url.starts_with("http://") {
        tracing::warn!("[GIT_CRED] skipping non-HTTPS URL: {}", shown(&remote_url));
        return false;
    }

    let account = match find_matching_account(&settings.accounts, &remote_url) {
        Some(a) => a,
        None => {
            tracing::info!(
                "[GIT_CRED] no matching account for remote {}. Available hosts: {}",
                shown(&remote_url),
                settings
                    .accounts
                    .iter()
                    .map(|a| a.server_url.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            return false;
        }
    };

    let askpass = match ensure_askpass_script(app_data_dir) {
        Ok(p) => p,
        Err(e) => {
            tracing::error!("[GIT_CRED] failed to create askpass script: {}", e);
            return false;
        }
    };

    let token = match crate::keyring_store::get_token(&account.id) {
        Some(t) => t,
        None => {
            tracing::info!("[GIT_CRED] no token in keyring for account {}", account.id);
            return false;
        }
    };

    tracing::info!(
        "[GIT_CRED] injecting credentials for {} (user: {})",
        shown(&remote_url),
        account.username
    );
    inject_credentials_for(
        cmd,
        &remote_url,
        git_username_for(account),
        &token,
        &askpass,
    );
    true
}

/// Same as `try_inject_for_repo` but for clone operations where
/// we don't have a repo path yet — just a URL.
pub async fn try_inject_for_url(
    cmd: &mut tokio::process::Command,
    clone_url: &str,
    conn: &DatabaseConnection,
    app_data_dir: &Path,
) -> bool {
    if !clone_url.starts_with("https://") && !clone_url.starts_with("http://") {
        return false;
    }

    let settings = match load_github_accounts(conn).await {
        Some(s) if !s.accounts.is_empty() => s,
        _ => return false,
    };

    let account = match find_matching_account(&settings.accounts, clone_url) {
        Some(a) => a,
        None => return false,
    };

    let token = match crate::keyring_store::get_token(&account.id) {
        Some(t) => t,
        None => {
            tracing::info!("[GIT_CRED] no token in keyring for account {}", account.id);
            return false;
        }
    };

    let askpass = match ensure_askpass_script(app_data_dir) {
        Ok(p) => p,
        Err(e) => {
            tracing::error!("[GIT_CRED] failed to create askpass script: {}", e);
            return false;
        }
    };

    inject_credentials_for(cmd, clone_url, git_username_for(account), &token, &askpass);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    // A stored token goes only to the host it was stored for: `fetch --all`,
    // another upstream or a submodule asking for a password gets nothing.
    // An older script already on disk is replaced.
    #[cfg(unix)]
    #[test]
    fn the_askpass_script_answers_only_the_token_host() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("git-askpass.sh"),
            "#!/bin/sh\necho \"$CODEG_GIT_PASSWORD\"\n",
        )
        .unwrap();
        let script = ensure_askpass_script(dir.path()).unwrap();
        let ask = |prompt: &str| {
            let out = std::process::Command::new("/bin/sh")
                .arg(&script)
                .arg(prompt)
                .env("CODEG_GIT_ORIGIN", "https://github.com")
                .env("CODEG_GIT_USERNAME", "alice")
                .env("CODEG_GIT_PASSWORD", "ghp_STORED")
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        assert_eq!(
            ask("Password for 'https://alice@github.com': "),
            "ghp_STORED"
        );
        assert_eq!(ask("Username for 'https://github.com': "), "alice");
        assert_eq!(ask("Password for 'https://alice@gitlab.example': "), "");
        assert_eq!(ask("Password for 'http://alice@github.com': "), "");
        assert_eq!(ask("Password for 'https://github.com.evil.test': "), "");
    }

    // git names the host as the remote spells it: capitals, a written-out
    // default port. That is still the token's host.
    #[cfg(unix)]
    #[test]
    fn the_askpass_script_matches_the_host_however_it_is_spelled() {
        let dir = tempfile::tempdir().unwrap();
        let script = ensure_askpass_script(dir.path()).unwrap();
        let ask = |origin: &str, prompt: &str| {
            let out = std::process::Command::new("/bin/sh")
                .arg(&script)
                .arg(prompt)
                .env("CODEG_GIT_ORIGIN", origin)
                .env("CODEG_GIT_PASSWORD", "ghp_STORED")
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let github = origin_of("https://GitHub.com/o/r").unwrap();
        assert_eq!(
            ask(&github, "Password for 'https://alice@GitHub.com': "),
            "ghp_STORED"
        );
        let port = origin_of("https://github.com:443/o/r").unwrap();
        assert_eq!(
            ask(&port, "Password for 'https://github.com:443': "),
            "ghp_STORED"
        );
        let plain = origin_of("http://LocalHost:8080/r").unwrap();
        assert_eq!(
            ask(&plain, "Password for 'http://LocalHost:8080': "),
            "ghp_STORED"
        );
    }

    // A git user name may itself hold an `@` (`alice@corp.com`): the host is
    // what follows the last `@` before the path.
    #[cfg(unix)]
    #[test]
    fn the_askpass_script_answers_a_user_name_with_an_at_sign() {
        let dir = tempfile::tempdir().unwrap();
        let script = ensure_askpass_script(dir.path()).unwrap();
        let out = std::process::Command::new("/bin/sh")
            .arg(&script)
            .arg("Password for 'https://alice@corp.com@git.corp.test': ")
            .env("CODEG_GIT_ORIGIN", "https://git.corp.test")
            .env("CODEG_GIT_PASSWORD", "ghp_STORED")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "ghp_STORED");
    }

    // Windows 的 git-askpass.bat：设了 CODEG_GIT_ORIGIN 时只回答那台主机的提问
    // （主机大小写不同、写出默认端口也算同一台），别的主机什么都不输出；没设时
    // 照旧回答。旧版本留下的脚本会被换掉。
    #[cfg(windows)]
    fn ask_windows_askpass(origin: Option<&str>, prompt: &str) -> String {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("git-askpass.bat"),
            "@echo off\r\necho %CODEG_GIT_PASSWORD%\r\n",
        )
        .unwrap();
        let script = ensure_askpass_script(dir.path()).unwrap();
        let mut cmd = std::process::Command::new(&script);
        cmd.arg(prompt)
            .env("CODEG_GIT_USERNAME", "alice")
            .env("CODEG_GIT_PASSWORD", "ghp_STORED&x%y^z");
        match origin {
            Some(origin) => cmd.env("CODEG_GIT_ORIGIN", origin),
            None => cmd.env_remove("CODEG_GIT_ORIGIN"),
        };
        let out = cmd.output().unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    #[cfg(windows)]
    #[test]
    fn the_windows_askpass_script_answers_only_the_token_host() {
        let github = Some("https://github.com");
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://alice@github.com': "),
            "ghp_STORED&x%y^z"
        );
        assert_eq!(
            ask_windows_askpass(github, "Username for 'https://github.com': "),
            "alice"
        );
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://alice@gitlab.example': "),
            ""
        );
        assert_eq!(
            ask_windows_askpass(github, "Password for 'http://alice@github.com': "),
            ""
        );
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://github.com.evil.test': "),
            ""
        );
    }

    // 构造的地址不能让脚本拆出 git 并不连的主机：; 开头的用户名、路径里的 @、
    // 没有 // 、主机为空、成对的 !（开着延迟展开时会被当变量吃掉）。
    #[cfg(windows)]
    #[test]
    fn the_windows_askpass_script_is_not_fooled_by_a_crafted_address() {
        let github = Some("https://github.com");
        for prompt in [
            "Password for 'https://;x@evil.test/@github.com': ",
            "Password for 'https://evil.test/@github.com': ",
            "Password for 'https:@github.com': ",
            "Password for 'https:///@github.com': ",
            "Password for 'https://github.com!@evil.test/!': ",
        ] {
            assert_eq!(ask_windows_askpass(github, prompt), "", "{prompt}");
        }
        // 用户名带 ! 的同一台主机照旧回答
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://a!b@github.com/x/y.git': "),
            "ghp_STORED&x%y^z"
        );
    }

    #[cfg(windows)]
    #[test]
    fn the_windows_askpass_script_matches_the_host_however_it_is_spelled() {
        let github = Some("https://github.com");
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://alice@GitHub.com': "),
            "ghp_STORED&x%y^z"
        );
        assert_eq!(
            ask_windows_askpass(github, "Password for 'https://github.com:443': "),
            "ghp_STORED&x%y^z"
        );
        assert_eq!(
            ask_windows_askpass(
                Some("https://git.corp.test"),
                "Password for 'https://alice@corp.com@git.corp.test': "
            ),
            "ghp_STORED&x%y^z"
        );
    }

    #[cfg(windows)]
    #[test]
    fn the_windows_askpass_script_answers_without_a_host_limit() {
        assert_eq!(
            ask_windows_askpass(None, "Password for 'https://alice@gitlab.example': "),
            "ghp_STORED&x%y^z"
        );
        assert_eq!(
            ask_windows_askpass(None, "Username for 'https://gitlab.example': "),
            "alice"
        );
    }

    // 内容和代码里的不一样就重写（Windows 上原来只在文件不存在时写）。
    #[test]
    fn the_askpass_script_replaces_an_older_one() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let name = "git-askpass.sh";
        #[cfg(windows)]
        let name = "git-askpass.bat";
        std::fs::write(dir.path().join(name), "old").unwrap();
        let script = ensure_askpass_script(dir.path()).unwrap();
        let content = std::fs::read_to_string(&script).unwrap();
        assert!(content.contains("CODEG_GIT_ORIGIN"), "{content}");
        assert_eq!(ensure_askpass_script(dir.path()).unwrap(), script);
    }

    // A forge address that doesn't parse must not leave the token to any
    // host that asks.
    #[test]
    fn an_unparsable_address_limits_the_token_to_no_host() {
        let mut cmd = tokio::process::Command::new("git");
        inject_credentials_for(&mut cmd, "https://", "u", "t", Path::new("/x"));
        let origin = cmd
            .as_std()
            .get_envs()
            .find(|(k, _)| *k == "CODEG_GIT_ORIGIN")
            .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()));
        assert!(origin.is_some_and(|o| !o.is_empty()), "no host limit set");
    }

    // An `@` in the path is not a user name: the host git connects to is the
    // one before the path, and a token stored for github.com is not for it.
    #[test]
    fn an_at_sign_in_the_path_does_not_change_the_host() {
        let account = GitHubAccount {
            id: "1".into(),
            server_url: "https://github.com".into(),
            username: "alice".into(),
            scopes: vec![],
            avatar_url: None,
            is_default: true,
            created_at: String::new(),
            provider: None,
        };
        let accounts = [account];
        for remote in [
            "https://evil.test/@github.com/r.git",
            "https://user@evil.test/x/@github.com/r.git",
        ] {
            assert!(
                find_matching_account(&accounts, remote).is_none(),
                "{remote}"
            );
        }
        assert!(find_matching_account(&accounts, "https://alice@github.com/o/r.git").is_some());
        // git reads user `github.com\` at evil.test here.
        assert!(find_matching_account(&accounts, "https://github.com\\@evil.test/r").is_none());
        assert_eq!(
            extract_host("https://git.corp:8443/r").as_deref(),
            Some("git.corp:8443")
        );
    }

    // A token saved for an https server never goes to the same host over
    // plain http; an account saved for an http server still works there.
    #[test]
    fn an_https_token_is_not_sent_over_plain_http() {
        let account = |url: &str| GitHubAccount {
            id: "1".into(),
            server_url: url.into(),
            username: "alice".into(),
            scopes: vec![],
            avatar_url: None,
            is_default: true,
            created_at: String::new(),
            provider: None,
        };
        let https = [account("https://github.com")];
        assert!(find_matching_account(&https, "http://github.com/o/r.git").is_none());
        assert!(find_matching_account(&https, "https://github.com/o/r.git").is_some());
        let plain = [account("http://git.local")];
        assert!(find_matching_account(&plain, "http://git.local/o/r.git").is_some());
    }

    #[test]
    fn the_token_host_is_named_as_git_names_it() {
        assert_eq!(
            origin_of("https://u:p@github.com/o/r.git").as_deref(),
            Some("https://github.com")
        );
        assert_eq!(
            origin_of("http://h.test:8080/r").as_deref(),
            Some("http://h.test:8080")
        );
    }

    #[derive(Clone, Default)]
    struct Captured(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for Captured {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    // A remote added as `https://user:token@host/...` keeps the token in
    // `.git/config`; the log (shown in the app, readable over the web API,
    // attached to bug reports) must not repeat it.
    #[tokio::test]
    async fn a_token_in_a_remote_url_is_not_logged() {
        let repo = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(args)
                .current_dir(repo.path())
                .status()
                .unwrap()
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q"]);
        git(&[
            "remote",
            "add",
            "origin",
            "https://alice:ghp_LOGSECRET0123456789@git.example.test/o/r.git",
        ]);
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let accounts = GitHubAccountsSettings {
            accounts: vec![GitHubAccount {
                id: "1".into(),
                server_url: "https://github.com".into(),
                username: "alice".into(),
                scopes: vec![],
                avatar_url: None,
                is_default: true,
                created_at: String::new(),
                provider: None,
            }],
        };
        app_metadata_service::upsert_value(
            &db.conn,
            GITHUB_ACCOUNTS_KEY,
            &serde_json::to_string(&accounts).unwrap(),
        )
        .await
        .unwrap();

        let log = Captured::default();
        let sink = log.clone();
        let _guard = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_writer(move || sink.clone())
                .with_ansi(false)
                .finish(),
        );
        let mut cmd = tokio::process::Command::new("git");
        let path = repo.path().to_string_lossy().to_string();
        assert!(!try_inject_for_repo(&mut cmd, &path, &db.conn, repo.path()).await);

        let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        assert!(text.contains("git.example.test"), "{text}");
        assert!(!text.contains("ghp_LOGSECRET"), "{text}");
    }

    #[test]
    fn test_extract_host_https() {
        assert_eq!(
            extract_host("https://github.com/user/repo.git"),
            Some("github.com".to_string())
        );
        assert_eq!(
            extract_host("https://user@github.com/user/repo.git"),
            Some("github.com".to_string())
        );
        assert_eq!(
            extract_host("https://gitlab.example.com/org/repo"),
            Some("gitlab.example.com".to_string())
        );
    }

    #[test]
    fn test_extract_host_ssh() {
        assert_eq!(
            extract_host("git@github.com:user/repo.git"),
            Some("github.com".to_string())
        );
    }

    #[test]
    fn a_cnb_account_sends_the_fixed_git_username() {
        let account = |provider: Option<&str>| GitHubAccount {
            id: "1".into(),
            server_url: "https://cnb.cool".into(),
            username: "alice".into(),
            scopes: vec![],
            avatar_url: None,
            is_default: true,
            created_at: String::new(),
            provider: provider.map(str::to_string),
        };
        assert_eq!(git_username_for(&account(Some("cnb"))), "cnb");
        // Every other forge authenticates by the account's own login.
        assert_eq!(git_username_for(&account(Some("gitea"))), "alice");
        assert_eq!(git_username_for(&account(None)), "alice");
    }

    #[test]
    fn test_find_matching_account() {
        let accounts = vec![
            GitHubAccount {
                id: "1".into(),
                server_url: "https://github.com".into(),
                username: "user1".into(),
                scopes: vec![],
                avatar_url: None,
                is_default: false,
                created_at: String::new(),
                provider: None,
            },
            GitHubAccount {
                id: "2".into(),
                server_url: "https://gitlab.example.com".into(),
                username: "user2".into(),
                scopes: vec![],
                avatar_url: None,
                is_default: true,
                created_at: String::new(),
                provider: None,
            },
        ];

        let matched = find_matching_account(&accounts, "https://github.com/org/repo.git");
        assert_eq!(matched.unwrap().username, "user1");

        let matched = find_matching_account(&accounts, "https://gitlab.example.com/org/repo");
        assert_eq!(matched.unwrap().username, "user2");

        // Unknown host returns None — no fallback to unrelated accounts
        let matched = find_matching_account(&accounts, "https://unknown.com/repo");
        assert!(matched.is_none());
    }

    #[test]
    fn test_find_matching_account_prefers_default() {
        let accounts = vec![
            GitHubAccount {
                id: "1".into(),
                server_url: "https://github.com".into(),
                username: "personal".into(),
                scopes: vec![],
                avatar_url: None,
                is_default: false,
                created_at: String::new(),
                provider: None,
            },
            GitHubAccount {
                id: "2".into(),
                server_url: "https://github.com".into(),
                username: "work".into(),
                scopes: vec![],
                avatar_url: None,
                is_default: true,
                created_at: String::new(),
                provider: None,
            },
        ];

        // Should pick the default account when multiple match the same host
        let matched = find_matching_account(&accounts, "https://github.com/org/repo.git");
        assert_eq!(matched.unwrap().username, "work");
    }

    #[test]
    fn test_parse_data_dir_arg_space_separated() {
        let args = vec![
            "codeg".to_string(),
            "--credential-helper".to_string(),
            "--data-dir".to_string(),
            "/tmp/codeg-data".to_string(),
        ];
        assert_eq!(
            parse_data_dir_arg(args),
            Some(std::path::PathBuf::from("/tmp/codeg-data"))
        );
    }

    #[test]
    fn test_parse_data_dir_arg_equals_form() {
        let args = vec![
            "codeg".to_string(),
            "--data-dir=/tmp/codeg-data".to_string(),
            "--credential-helper".to_string(),
        ];
        assert_eq!(
            parse_data_dir_arg(args),
            Some(std::path::PathBuf::from("/tmp/codeg-data"))
        );
    }

    #[test]
    fn test_parse_data_dir_arg_absent() {
        let args = vec!["codeg".to_string(), "--credential-helper".to_string()];
        assert_eq!(parse_data_dir_arg(args), None);
    }

    #[test]
    fn test_parse_data_dir_arg_missing_value_treated_as_absent() {
        // `--data-dir` at the very end with no following token: do not crash.
        let args = vec!["codeg".to_string(), "--data-dir".to_string()];
        assert_eq!(parse_data_dir_arg(args), None);
    }

    #[cfg(unix)]
    #[test]
    fn test_helper_script_embeds_data_dir() {
        let tmp = std::env::temp_dir().join(format!("codeg-cred-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create tmp dir");
        let binary = std::path::PathBuf::from("/usr/local/bin/codeg-server");

        let script_path = create_credential_helper_script(&tmp, &binary)
            .expect("script generation should succeed");
        let content = std::fs::read_to_string(&script_path).expect("read script");

        // Must invoke the embedded binary with both flags so server-mode
        // deployments don't fall back to the hardcoded `app.codeg` path.
        // Paths are sh-single-quoted so spaces / `$` / backticks survive.
        assert!(content.contains("/usr/local/bin/codeg-server"));
        assert!(content.contains("--credential-helper"));
        assert!(
            content.contains(&format!("--data-dir '{}'", tmp.display())),
            "script should embed sh-quoted --data-dir; got:\n{content}"
        );

        // Sanity: the script must be executable, otherwise git's exec fails
        // silently and we'd never reach the helper at all.
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&script_path)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o111, 0o111, "script should be executable");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_sh_single_quote_basic() {
        assert_eq!(sh_single_quote("plain"), "'plain'");
        assert_eq!(sh_single_quote("with space"), "'with space'");
        assert_eq!(sh_single_quote(""), "''");
    }

    #[test]
    fn test_sh_single_quote_special_chars_inert() {
        // Inside single quotes sh treats `$`, backtick, `\`, `"` as literal,
        // so no extra escaping needed beyond the wrap.
        assert_eq!(sh_single_quote("$HOME"), "'$HOME'");
        assert_eq!(sh_single_quote("`whoami`"), "'`whoami`'");
        assert_eq!(sh_single_quote(r#"with"quote"#), r#"'with"quote'"#);
        assert_eq!(sh_single_quote(r"back\slash"), r"'back\slash'");
    }

    #[test]
    fn test_sh_single_quote_internal_apostrophe() {
        // The one character that needs escaping: a literal `'` ends the
        // quoted segment; we close, escape with `\'`, and reopen.
        assert_eq!(sh_single_quote("a'b"), "'a'\\''b'");
        assert_eq!(sh_single_quote("'leading"), "''\\''leading'");
        assert_eq!(sh_single_quote("trailing'"), "'trailing'\\'''");
    }

    // `std::env::set_current_dir` and `std::env::set_var` are both
    // process-global; parallel tests that either mutate or read them must
    // serialize via this mutex to avoid flakes (e.g. `current_dir()` /
    // `var()` returning whatever the racing test happened to set).
    // `lock().unwrap_or_else(PoisonError::into_inner)` keeps a panic in
    // one test from poisoning every later case.
    static STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn test_absolutize_already_absolute() {
        let abs = std::env::current_dir().expect("cwd");
        assert_eq!(absolutize(&abs), abs);
    }

    #[test]
    fn test_absolutize_relative_joins_cwd() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let cwd = std::env::current_dir().expect("cwd");
        let rel = std::path::PathBuf::from("relative/path");
        assert_eq!(absolutize(&rel), cwd.join("relative/path"));
    }

    #[cfg(unix)]
    #[test]
    fn test_helper_script_absolutizes_relative_data_dir() {
        // Regression: a relative `CODEG_DATA_DIR=data` previously produced
        // a script that git couldn't find when invoked from the user's
        // repo working dir. The script must always reference an absolute
        // path so it resolves identically regardless of git's CWD.
        let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let unique = format!("codeg-rel-test-{}", uuid::Uuid::new_v4());
        let tmp_root = std::env::temp_dir().join(&unique);
        std::fs::create_dir_all(&tmp_root).expect("create tmp root");
        let prev_cwd = std::env::current_dir().expect("cwd");
        std::env::set_current_dir(&tmp_root).expect("chdir");

        let rel = std::path::PathBuf::from("data");
        std::fs::create_dir_all(&rel).expect("create rel dir");
        let binary = std::path::PathBuf::from("./codeg-server");

        let script_path = create_credential_helper_script(&rel, &binary)
            .expect("script generation should succeed");

        assert!(
            script_path.is_absolute(),
            "returned script path must be absolute"
        );
        let content = std::fs::read_to_string(&script_path).expect("read script");

        // The invariant we care about: neither the binary nor the data-dir
        // appears in the script as a bare relative segment. Anything quoted
        // in the script must start with `/` so git resolves it the same
        // regardless of which repo it's invoked from.
        assert!(
            !content.contains("'data'"),
            "relative data-dir leaked into script:\n{content}"
        );
        assert!(
            !content.contains("'./codeg-server'"),
            "relative binary path leaked into script:\n{content}"
        );
        // Positive check: an absolute path segment for the data dir must be
        // present (its filename is `data`, prefixed by some absolute path).
        assert!(
            content.contains("--data-dir '/"),
            "data-dir is not embedded as an absolute path:\n{content}"
        );
        assert!(
            content.contains("exec '/"),
            "binary is not embedded as an absolute path:\n{content}"
        );

        std::env::set_current_dir(&prev_cwd).expect("restore cwd");
        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_bat_double_quote_basic() {
        assert_eq!(bat_double_quote("plain"), "\"plain\"");
        assert_eq!(bat_double_quote("with space"), "\"with space\"");
        assert_eq!(bat_double_quote(""), "\"\"");
    }

    #[test]
    fn test_bat_double_quote_escapes_quote() {
        // A literal `"` inside a batch double-quoted string would close
        // it; doubling lets us embed one without breaking out.
        assert_eq!(bat_double_quote(r#"a"b"#), r#""a""b""#);
    }

    #[test]
    fn test_bat_double_quote_escapes_percent() {
        // Inside a .bat file, `%FOO%` expands even within `"..."`. The
        // batch parser collapses `%%` to a literal `%`, so doubling the
        // sign is enough to disable expansion of any `%word%` segments
        // that happen to be present in a path.
        assert_eq!(bat_double_quote("%FOO%"), "\"%%FOO%%\"");
        assert_eq!(
            bat_double_quote(r"C:\Users\%USERNAME%\codeg"),
            "\"C:\\Users\\%%USERNAME%%\\codeg\""
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_helper_script_escapes_apostrophe_in_path() {
        // Regression: a path with a `'` previously closed the sh quoted
        // string and could allow command substitution. With proper escaping
        // the literal apostrophe survives as data, never as syntax.
        let tmp = std::env::temp_dir().join(format!("codeg-apos-test-{}", uuid::Uuid::new_v4()));
        let with_apos = tmp.join("o'brien");
        std::fs::create_dir_all(&with_apos).expect("create tmp dir");
        let binary = std::path::PathBuf::from("/bin/echo");

        let script_path = create_credential_helper_script(&with_apos, &binary)
            .expect("script generation should succeed");
        let content = std::fs::read_to_string(&script_path).expect("read script");

        // The path is split into two single-quoted segments around the `'`,
        // joined by `\'` — this is the standard sh-quote-an-apostrophe trick.
        // We check for the embedded sequence, not the full path, because the
        // surrounding tmp-root prefix varies per run.
        assert!(
            content.contains(r"o'\''brien"),
            "expected sh-quoted apostrophe sequence; got:\n{content}"
        );
        // Sanity: the old broken form (double-quoted, with the apostrophe
        // sitting raw inside the quotes) must not appear.
        assert!(
            !content.contains("\"o'brien\""),
            "double-quoted form leaked through:\n{content}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// End-to-end check of the server-mode credential helper lookup path.
    /// Sets up a real on-disk SQLite DB, seeds a GitHub account row, writes
    /// a token to the file-based store, then exercises `lookup_credential`
    /// the same way `run_credential_helper` does. Compiled only in
    /// server-mode builds (`cargo test --no-default-features`) because the
    /// Tauri-mode token store hits the OS keyring, which we can't safely
    /// mutate from a test.
    #[cfg(all(unix, not(feature = "tauri-runtime")))]
    #[test]
    fn test_credential_helper_e2e_server_mode() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let data_dir =
            std::env::temp_dir().join(format!("codeg-helper-e2e-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data_dir).expect("create data dir");

        let username = "octocat";
        let token = "ghp_test_token_value";
        let account_id = "acct-1";

        // Override CODEG_DATA_DIR for the duration of this test — server-mode
        // `keyring_store` resolves `tokens.json` from this var.
        //
        // Through `temp_env`, NOT a bare `set_var` + manual restore. `STATE_LOCK`
        // is private to this module, so it serializes this test against its two
        // neighbours here and against nothing else; `forge::auth`'s
        // `resolution_prefers_pinned_id_then_default_and_redacts_debug` guards the
        // same variable with `temp_env::async_with_vars` and never learns of it.
        // `keyring_store::tokens_file_path` re-reads the variable on every call
        // and caches nothing, so with two locks that don't know about each other,
        // one test's `set_token` writes under this data dir while the other's
        // reader looks under its own — surfacing as `no stored token for account
        // …` on whichever side loses. Both `temp_env` entry points take the one
        // `SERIAL_TEST` mutex, so routing through it is what actually makes the
        // two mutually exclusive.
        //
        // Order is always STATE_LOCK then SERIAL_TEST: nothing holding
        // SERIAL_TEST can reach STATE_LOCK, so the pair can't invert.
        temp_env::with_vars([("CODEG_DATA_DIR", Some(&data_dir))], || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio rt");

            rt.block_on(async {
                // Seed: real on-disk DB with migrations + one github_accounts entry.
                let db = crate::db::init_database(&data_dir, "test")
                    .await
                    .expect("init db");

                let settings = GitHubAccountsSettings {
                    accounts: vec![
                        GitHubAccount {
                            id: account_id.into(),
                            server_url: "https://github.com".into(),
                            username: username.into(),
                            scopes: vec![],
                            avatar_url: None,
                            is_default: true,
                            created_at: String::new(),
                            provider: None,
                        },
                        // CNB 的账号：git 那边只认固定用户名 `cnb`，不是登录名。
                        GitHubAccount {
                            id: "acct-cnb".into(),
                            server_url: "https://cnb.cool".into(),
                            username: "sample-cnb-login".into(),
                            scopes: vec![],
                            avatar_url: None,
                            is_default: false,
                            created_at: String::new(),
                            provider: Some("cnb".into()),
                        },
                    ],
                };
                let json = serde_json::to_string(&settings).expect("serialize settings");
                crate::db::service::app_metadata_service::upsert_value(
                    &db.conn,
                    GITHUB_ACCOUNTS_KEY,
                    &json,
                )
                .await
                .expect("seed accounts");

                // Drop the writer connection so the read-only re-open inside
                // `lookup_credential` doesn't race against an open WAL writer.
                drop(db);

                // Seed the file token store. Uses CODEG_DATA_DIR via
                // `tokens_file_path`, which is exactly what we're validating.
                crate::keyring_store::set_token(account_id, token).expect("set token");
                crate::keyring_store::set_token("acct-cnb", "cnb_test_token_value")
                    .expect("set cnb token");

                // Lookup must round-trip the seeded credentials. Pass an absolute
                // data_dir to mirror the production helper invocation.
                let result = lookup_credential(&data_dir, "github.com")
                    .await
                    .expect("lookup should not error");
                assert_eq!(
                    result,
                    Some((username.to_string(), token.to_string())),
                    "lookup_credential should resolve seeded github.com account"
                );

                // CNB 账号返回 `git_username_for` 的结果，不是登录名。
                let cnb = lookup_credential(&data_dir, "https://cnb.cool")
                    .await
                    .expect("cnb lookup should not error");
                assert_eq!(
                    cnb,
                    Some((
                        CNB_GIT_USERNAME.to_string(),
                        "cnb_test_token_value".to_string()
                    )),
                    "a CNB account authenticates as `cnb`"
                );

                // Negative case: an unseeded host must return Ok(None), never
                // fall back to a default account or a hard error.
                let miss = lookup_credential(&data_dir, "gitlab.example.com")
                    .await
                    .expect("miss should be Ok(None), not Err");
                assert!(miss.is_none(), "unrelated host must not match");
            });
        });

        let _ = std::fs::remove_dir_all(&data_dir);
    }
}
