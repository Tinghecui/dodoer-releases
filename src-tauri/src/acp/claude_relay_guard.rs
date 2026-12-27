//! Refuses a Claude Code launch that would hand the relay sign-in directory to
//! any Claude CLI other than the relay launcher.
//!
//! claude-agent-acp runs `CLAUDE_CODE_EXECUTABLE` when it is set and falls
//! back to the CLI bundled with its SDK otherwise. On a CoTeam server the
//! Claude Code row carries `CLAUDE_CODE_EXECUTABLE=<home>/.claude-relay/bin/ccr`
//! and `CLAUDE_CONFIG_DIR=<home>/.claudr`. If the executable entry is lost,
//! blanked or pointed somewhere else while the config dir stays, the official
//! CLI would read `.claudr` and refresh the relay token against the official
//! service, which breaks every relay session's sign-in. So a launch whose
//! config dir is `.claudr` must name the `ccr` launcher, and the launcher must
//! exist; anything else is refused before the adapter starts.
//!
//! Same idea as dodoer #2061 (a switch that requires an executable), keyed on
//! the config dir instead of a switch so it needs no setup to protect a server.

use std::path::Path;

use crate::acp::error::AcpError;
use crate::models::agent::AgentType;

const EXECUTABLE_KEY: &str = "CLAUDE_CODE_EXECUTABLE";
const CONFIG_DIR_KEY: &str = "CLAUDE_CONFIG_DIR";
/// The config dir name the relay sign-in lives in.
const RELAY_CONFIG_DIR_NAME: &str = ".claudr";
/// The relay launcher's file stem (`ccr`, `ccr.cmd`, `ccr.exe`).
const RELAY_LAUNCHER_STEM: &str = "ccr";

/// The error shown in the conversation when a launch is refused.
pub(crate) const REFUSED_MESSAGE: &str = "Claude Code was not started: \
     its config directory (CLAUDE_CONFIG_DIR) is the relay sign-in directory .claudr, \
     but CLAUDE_CODE_EXECUTABLE does not point to an existing ccr launcher. \
     Starting another Claude CLI on that directory would break the relay sign-in. \
     Check CLAUDE_CODE_EXECUTABLE in Claude Code's agent settings.";

/// [`launch_refusal`] as the error a spawn returns: the adapter is never
/// started, and the message shows in the conversation.
pub(crate) fn check_launch(
    agent_type: AgentType,
    launch_env: &[(String, String)],
) -> Result<(), AcpError> {
    match launch_refusal(agent_type, launch_env) {
        Some(message) => Err(AcpError::SpawnFailed(message.to_string())),
        None => Ok(()),
    }
}

/// Why a launch of `agent_type` with `launch_env` (the merged environment the
/// adapter gets on top of codeg's own) must not start, if it must not.
pub(crate) fn launch_refusal(
    agent_type: AgentType,
    launch_env: &[(String, String)],
) -> Option<&'static str> {
    if agent_type != AgentType::ClaudeCode {
        return None;
    }
    let own_dir = std::env::var(CONFIG_DIR_KEY).ok();
    let own_exe = std::env::var(EXECUTABLE_KEY).ok();
    refusal(launch_env, own_dir.as_deref(), own_exe.as_deref())
}

/// `own_dir` / `own_exe` are codeg's own values, which the child inherits
/// unless `launch_env` sets the key (an empty value there still overrides).
fn refusal(
    launch_env: &[(String, String)],
    own_dir: Option<&str>,
    own_exe: Option<&str>,
) -> Option<&'static str> {
    let dir = effective(launch_env, CONFIG_DIR_KEY, own_dir);
    if !dir.is_some_and(is_relay_config_dir) {
        return None;
    }
    let exe = effective(launch_env, EXECUTABLE_KEY, own_exe);
    if exe.is_some_and(is_relay_launcher) {
        None
    } else {
        Some(REFUSED_MESSAGE)
    }
}

/// The value the child sees for `key`: the last entry in `launch_env` wins,
/// otherwise codeg's own.
fn effective<'a>(
    launch_env: &'a [(String, String)],
    key: &str,
    own: Option<&'a str>,
) -> Option<&'a str> {
    launch_env
        .iter()
        .rev()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
        .or(own)
}

pub(crate) fn is_relay_config_dir(dir: &str) -> bool {
    let dir = dir.trim();
    if dir.is_empty() {
        return false;
    }
    Path::new(dir)
        .file_name()
        .is_some_and(|name| name == RELAY_CONFIG_DIR_NAME)
}

fn is_relay_launcher(exe: &str) -> bool {
    let exe = exe.trim();
    if exe.is_empty() {
        return false;
    }
    let path = Path::new(exe);
    let named_ccr = path
        .file_stem()
        .is_some_and(|stem| stem == RELAY_LAUNCHER_STEM);
    // A missing launcher must not count: what the adapter does with a path
    // that is not there is its business, and it is not ours to bet on it
    // failing instead of falling back. A bare name is left to PATH lookup.
    named_ccr && (!path.is_absolute() || path.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    /// A real `ccr` file under a temp `.claude-relay/bin`, and the matching
    /// `.claudr` path (which need not exist).
    fn relay_home() -> (tempfile::TempDir, String, String) {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".claude-relay").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let ccr = bin.join("ccr");
        std::fs::write(&ccr, "#!/bin/sh\n").unwrap();
        let dir = home.path().join(".claudr");
        (
            home,
            ccr.to_string_lossy().into_owned(),
            dir.to_string_lossy().into_owned(),
        )
    }

    #[test]
    fn relay_dir_with_the_ccr_launcher_starts() {
        let (_home, ccr, dir) = relay_home();
        let launch = env(&[
            (CONFIG_DIR_KEY, dir.as_str()),
            (EXECUTABLE_KEY, ccr.as_str()),
        ]);
        assert_eq!(refusal(&launch, None, None), None);
    }

    #[test]
    fn relay_dir_without_an_executable_is_refused() {
        let (_home, _ccr, dir) = relay_home();
        let launch = env(&[(CONFIG_DIR_KEY, dir.as_str())]);
        assert_eq!(refusal(&launch, None, None), Some(REFUSED_MESSAGE));
        let blank = env(&[(CONFIG_DIR_KEY, dir.as_str()), (EXECUTABLE_KEY, "  ")]);
        assert!(refusal(&blank, None, None).is_some());
    }

    #[test]
    fn relay_dir_with_another_cli_is_refused() {
        let (home, _ccr, dir) = relay_home();
        let claude = home.path().join("claude");
        std::fs::write(&claude, "#!/bin/sh\n").unwrap();
        let claude = claude.to_string_lossy().into_owned();
        let launch = env(&[
            (CONFIG_DIR_KEY, dir.as_str()),
            (EXECUTABLE_KEY, claude.as_str()),
        ]);
        assert!(refusal(&launch, None, None).is_some());
    }

    #[test]
    fn relay_dir_with_a_missing_launcher_is_refused() {
        let (home, _ccr, dir) = relay_home();
        let gone = home.path().join("gone").join("ccr");
        let gone = gone.to_string_lossy().into_owned();
        let launch = env(&[
            (CONFIG_DIR_KEY, dir.as_str()),
            (EXECUTABLE_KEY, gone.as_str()),
        ]);
        assert!(refusal(&launch, None, None).is_some());
    }

    #[test]
    fn a_trailing_slash_still_names_the_relay_dir() {
        let (_home, _ccr, dir) = relay_home();
        let slashed = format!("{dir}/");
        let launch = env(&[(CONFIG_DIR_KEY, slashed.as_str())]);
        assert!(refusal(&launch, None, None).is_some());
    }

    #[test]
    fn codegs_own_env_counts_when_the_launch_env_is_silent() {
        let (_home, ccr, dir) = relay_home();
        assert!(refusal(&[], Some(dir.as_str()), None).is_some());
        assert_eq!(refusal(&[], Some(dir.as_str()), Some(ccr.as_str())), None);
    }

    #[test]
    fn an_empty_launch_value_overrides_codegs_own() {
        let (_home, ccr, dir) = relay_home();
        let launch = env(&[(EXECUTABLE_KEY, "")]);
        let refused = refusal(&launch, Some(dir.as_str()), Some(ccr.as_str()));
        assert!(refused.is_some());
    }

    #[test]
    fn the_last_launch_entry_wins() {
        let (_home, ccr, dir) = relay_home();
        let launch = env(&[
            (CONFIG_DIR_KEY, dir.as_str()),
            (EXECUTABLE_KEY, ""),
            (EXECUTABLE_KEY, ccr.as_str()),
        ]);
        assert_eq!(refusal(&launch, None, None), None);
    }

    #[test]
    fn other_config_dirs_are_left_alone() {
        assert_eq!(refusal(&[], None, None), None);
        let launch = env(&[(CONFIG_DIR_KEY, "/srv/claude")]);
        assert_eq!(refusal(&launch, None, None), None);
        let claude = env(&[(CONFIG_DIR_KEY, "/home/a/.claude")]);
        assert_eq!(refusal(&claude, None, None), None);
    }

    #[test]
    fn other_agents_are_never_refused() {
        assert_eq!(launch_refusal(AgentType::Codex, &[]), None);
    }
}
