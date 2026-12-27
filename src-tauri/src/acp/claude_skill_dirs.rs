//! Where Claude Code reads its user-level skills, and keeping codeg's links
//! there when that place moves.
//!
//! Claude Code loads user skills from `<config dir>/skills`, and its config
//! dir is `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. On a CoTeam server
//! the relay launch carries `CLAUDE_CONFIG_DIR=<home>/.claudr`
//! (`acp::claude_relay_guard`), set in the agent settings' `env_json`, which
//! the control plane rewrites directly in the database when a user switches
//! between the official CLI and the relay. Linking into `~/.claude/skills`
//! regardless left every enabled skill invisible to a relay session.
//!
//! Two parts:
//! * the launch environment is tracked here ([`refresh`] from the database,
//!   [`on_launch`] from the spawn), and `commands::acp::skill_storage_spec`
//!   asks [`current_skills_dir`];
//! * [`mirror_owned_links`] carries the links codeg itself created in the
//!   other known config dir over to the current one, so a switch needs no
//!   re-enabling, and [`unlink_in_siblings`] removes them there on disable, so
//!   a switch back does not resurrect a disabled skill.
//!
//! Only links that resolve into codeg's central store (`~/.codeg/skills`) are
//! ever created or removed. Anything else in those directories — a real
//! directory, a link to somewhere else, a same-named entry in the way — is
//! left as found; the per-skill install status reports it.
//!
//! A disable and a carry-over never interleave: both hold [`links_guard`], or
//! a pass that had already seen the other side's link would put back the one
//! a disable had just removed.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use sea_orm::DatabaseConnection;

use crate::commands::experts::{
    central_experts_dir, classify_link, create_link_raw, ExpertLinkState,
};
use crate::models::agent::AgentType;
use crate::parsers::AgentEnv;

const SKILLS_SUBDIR: &str = "skills";
const CONFIG_DIR_VAR: &str = "CLAUDE_CONFIG_DIR";
/// The config dir names a Claude launch on this machine can use without an
/// explicit path of the user's own: the official default and the relay's.
const KNOWN_CONFIG_DIR_NAMES: &[&str] = &[".claude", ".claudr"];

/// The skills dir the launch reads, and the other known ones.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClaudeSkillDirs {
    /// `None` when the launch's `CLAUDE_CONFIG_DIR` is not an absolute path
    /// (see [`dirs_for_env`]): there is then no directory codeg may write to,
    /// and `siblings` is empty as well.
    pub current: Option<PathBuf>,
    pub siblings: Vec<PathBuf>,
    /// The `CLAUDE_CONFIG_DIR` that was refused, for the log, the list and
    /// every refusal ([`unusable_config_dir_note`]).
    pub unusable_config_dir: Option<String>,
}

/// What one [`mirror_owned_links`] pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct MirrorReport {
    /// Skill ids linked into the current dir by this pass.
    pub linked: Vec<String>,
    /// Skill ids enabled in a sibling but not carried over, because something
    /// that is not codeg's link already sits at that name in the current dir.
    pub blocked: Vec<String>,
    /// `<id>: <error>` for links that could not be created.
    pub errors: Vec<String>,
}

/// The config dir of the Claude launched with `env`: `Ok(None)` when there is
/// no home directory to default to, `Err` with the value as written when
/// `CLAUDE_CONFIG_DIR` names no one directory.
///
/// Claude Code takes `CLAUDE_CONFIG_DIR` as written — no `~` expansion, no
/// trimming (`(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"))`
/// in claude-agent-sdk 0.3.322) — so a value that is not an absolute path
/// (`~/.claudr`, `conf`, `" "`) names a directory under whatever folder each
/// session happens to run in. There is no one such directory to link into, and
/// resolving it here would create it under codeg's own working directory, so
/// it yields no directory at all. An empty value counts as unset, as it does
/// for the launch ([`AgentEnv::var_os`]).
pub(crate) fn config_dir_for_env(env: &AgentEnv) -> Result<Option<PathBuf>, String> {
    match env.var_os(CONFIG_DIR_VAR).filter(|v| !v.is_empty()) {
        Some(raw) => {
            let path = PathBuf::from(&raw);
            if path.is_absolute() {
                Ok(Some(path))
            } else {
                Err(raw.to_string_lossy().into_owned())
            }
        }
        None => Ok(absolute_home().map(|home| home.join(".claude"))),
    }
}

fn absolute_home() -> Option<PathBuf> {
    dirs::home_dir().filter(|home| home.is_absolute())
}

/// The skill dirs of the Claude launched with `env` (see
/// [`config_dir_for_env`]).
pub(crate) fn dirs_for_env(env: &AgentEnv) -> ClaudeSkillDirs {
    let (config_dir, unusable_config_dir) = match config_dir_for_env(env) {
        Ok(dir) => (dir, None),
        Err(raw) => (None, Some(raw)),
    };
    let Some(config_dir) = config_dir else {
        return ClaudeSkillDirs {
            current: None,
            siblings: Vec::new(),
            unusable_config_dir,
        };
    };
    let home = absolute_home();
    let current = config_dir.join(SKILLS_SUBDIR);
    let siblings = home
        .map(|home| {
            KNOWN_CONFIG_DIR_NAMES
                .iter()
                .map(|name| home.join(name).join(SKILLS_SUBDIR))
                .filter(|dir| !same_dir(dir, &current))
                .collect()
        })
        .unwrap_or_default();
    ClaudeSkillDirs {
        current: Some(current),
        siblings,
        unusable_config_dir: None,
    }
}

/// The same directory (or file), also when one is reached through a link.
pub(crate) fn same_dir(a: &Path, b: &Path) -> bool {
    a == b
        || matches!(
            (fs::canonicalize(a), fs::canonicalize(b)),
            (Ok(a), Ok(b)) if a == b
        )
}

/// Held by every disable of a skill for Claude Code, from before its first
/// removal to after its last, and by every carry-over pass. Never across an
/// `.await`.
pub(crate) fn links_guard() -> MutexGuard<'static, ()> {
    static LINKS: Mutex<()> = Mutex::new(());
    LINKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `<dir>/<id>` is a link codeg made for the skill `<central>/<id>`.
pub(crate) fn is_owned_link(dir: &Path, id: &str, central: &Path) -> bool {
    let central_skill = central.join(id);
    if classify_link(&dir.join(id), &central_skill) != ExpertLinkState::LinkedToCodeg {
        return false;
    }
    // `ui-render` in the central store may be a skill of the user's own
    // (`commands::generative_ui`); a link to that one is theirs too.
    id != crate::commands::generative_ui::SKILL_ID
        || central_skill
            .join(crate::commands::generative_ui::MARKER_FILE)
            .is_file()
}

/// Link into `dirs.current` every skill that codeg has linked in a sibling.
///
/// A link counts as codeg's when it is `<dir>/<id>` resolving to
/// `<central>/<id>` — the only shape the skill packs create. The siblings are
/// only read. In the current dir a link is created only where nothing at all
/// has that name.
pub(crate) fn mirror_owned_links(dirs: &ClaudeSkillDirs, central: &Path) -> MirrorReport {
    let Some(current) = dirs.current.as_deref() else {
        return MirrorReport::default();
    };
    let _links = links_guard();
    let mut found: std::collections::BTreeMap<String, &Path> = std::collections::BTreeMap::new();
    for sibling in &dirs.siblings {
        let Ok(entries) = fs::read_dir(sibling) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if crate::commands::acp::validate_skill_id(&id).is_ok()
                && is_owned_link(sibling, &id, central)
            {
                found.entry(id).or_insert(sibling.as_path());
            }
        }
    }

    let mut report = MirrorReport::default();
    for (id, sibling) in found {
        let central_skill = central.join(&id);
        let link = current.join(&id);
        match classify_link(&link, &central_skill) {
            ExpertLinkState::LinkedToCodeg => {}
            ExpertLinkState::NotLinked => {
                // Looked at again right before writing: the link this pass is
                // about to copy must still be there.
                if !is_owned_link(sibling, &id, central) {
                    continue;
                }
                let made = fs::create_dir_all(current)
                    .and_then(|()| create_link_raw(&central_skill, &link));
                match made {
                    Ok(_) => report.linked.push(id),
                    Err(err) => report.errors.push(format!("{id}: {err}")),
                }
            }
            ExpertLinkState::BlockedByRealDirectory
            | ExpertLinkState::LinkedElsewhere
            | ExpertLinkState::Broken => report.blocked.push(id),
        }
    }
    report
}

/// Remove codeg's own link named `id` from `siblings`. `central_skill` is the
/// central copy the link must resolve to. The caller holds [`links_guard`].
///
/// Unlike the packs' own disable, which reports a foreign link in the agent's
/// directory as an error, this pass is silent about anything that is not
/// codeg's: the other config dir is not the one being managed. A link of
/// codeg's that cannot be removed is an error naming it — every directory is
/// still tried — because left there it comes back on the next carry-over.
pub(crate) fn unlink_owned_in(
    siblings: &[PathBuf],
    id: &str,
    central_skill: &Path,
) -> Result<(), String> {
    let mut failures = Vec::new();
    for dir in siblings {
        let link = dir.join(id);
        if !matches!(
            classify_link(&link, central_skill),
            ExpertLinkState::LinkedToCodeg | ExpertLinkState::Broken
        ) {
            continue;
        }
        if let Err(err) = crate::commands::acp::remove_skill_entry(&link) {
            tracing::warn!(link = %link.display(), %err, "claude skills: could not remove link");
            failures.push(format!("remove link {}: {err}", link.display()));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

// ─── The tracked launch environment ─────────────────────────────────────

/// What the last pass had to say that is worth a log line, kept so a standing
/// condition is logged when it appears or changes, not on every command.
type Noted = (Option<String>, Vec<String>, Vec<String>);

#[derive(Default)]
struct State {
    env: Option<AgentEnv>,
    noted: Option<Noted>,
    conn: Option<DatabaseConnection>,
}

#[cfg(not(test))]
fn with_state<R>(f: impl FnOnce(&mut State) -> R) -> R {
    static STATE: Mutex<Option<State>> = Mutex::new(None);
    let mut guard = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f(guard.get_or_insert_with(State::default))
}

// Tests run in parallel in one process; a shared slot would let one test move
// the skills dir under another.
#[cfg(test)]
fn with_state<R>(f: impl FnOnce(&mut State) -> R) -> R {
    thread_local! {
        static STATE: std::cell::RefCell<State> = std::cell::RefCell::new(State::default());
    }
    STATE.with(|state| f(&mut state.borrow_mut()))
}

fn tracked_env() -> AgentEnv {
    with_state(|state| state.env.clone()).unwrap_or_default()
}

/// `<config dir>/skills` of the Claude launch last seen — codeg's own
/// environment until [`refresh`] or [`on_launch`] has run. `None` when that
/// launch's config dir is not one codeg can use ([`dirs_for_env`]).
pub(crate) fn current_skills_dir() -> Option<PathBuf> {
    dirs_for_env(&tracked_env()).current
}

/// The `CLAUDE_CONFIG_DIR` of the launch last seen, when it is why Claude Code
/// has no skills dir here.
pub(crate) fn unusable_config_dir() -> Option<String> {
    dirs_for_env(&tracked_env()).unusable_config_dir
}

/// [`unusable_config_dir`] as the tail of a message about `agent_type` having
/// no skills dir: `：<why>` for Claude Code while that is the reason, empty for
/// every other agent and every other time. The words are written here and
/// nowhere else — each pack's refusal ends with them and the skills list
/// shows them — so the user who is refused is told what the list would have.
/// By reference, for the packs' `#[error(...)]` attributes.
pub(crate) fn unusable_config_dir_note(agent_type: &AgentType) -> String {
    if *agent_type != AgentType::ClaudeCode {
        return String::new();
    }
    unusable_config_dir()
        .map(|raw| {
            format!("：CLAUDE_CONFIG_DIR ({raw:?}) 不是绝对路径，这里不管理 Claude Code 的全局技能")
        })
        .unwrap_or_default()
}

/// The other config dirs' skills dirs for `agent_type`: where a disable has to
/// look besides the agent's own directories. Empty for any agent but Claude
/// Code.
pub(crate) fn sibling_dirs(agent_type: AgentType) -> Vec<PathBuf> {
    if agent_type != AgentType::ClaudeCode {
        return Vec::new();
    }
    dirs_for_env(&tracked_env()).siblings
}

/// Disable path of every skill pack: drop codeg's link in the other config
/// dirs too. No-op for any agent but Claude Code. The caller holds
/// [`links_guard`]. `Err` names every link that could not be removed.
pub(crate) fn unlink_in_siblings(
    agent_type: AgentType,
    id: &str,
    central_skill: &Path,
) -> Result<(), String> {
    unlink_owned_in(&sibling_dirs(agent_type), id, central_skill)
}

/// Whether this pass says something the last one did not. Always for a link
/// just made; for what stands in the way only when it changed.
fn note_report(dirs: &ClaudeSkillDirs, report: &MirrorReport) -> bool {
    let noted: Noted = (
        dirs.unusable_config_dir.clone(),
        report.blocked.clone(),
        report.errors.clone(),
    );
    let quiet = noted.0.is_none() && noted.1.is_empty() && noted.2.is_empty();
    let changed = with_state(|state| {
        let changed = state.noted.as_ref() != Some(&noted);
        state.noted = Some(noted);
        changed
    });
    !report.linked.is_empty() || (changed && !quiet)
}

/// Record the environment a Claude launch runs with and carry the links over.
fn apply_env(env: AgentEnv) -> MirrorReport {
    let dirs = dirs_for_env(&env);
    with_state(|state| state.env = Some(env));
    let report = mirror_owned_links(&dirs, &central_experts_dir());
    if note_report(&dirs, &report) {
        if let Some(raw) = &dirs.unusable_config_dir {
            tracing::warn!(
                value = %raw,
                "claude skills: CLAUDE_CONFIG_DIR is not an absolute path; \
                 leaving Claude Code's skill links alone"
            );
        } else {
            tracing::info!(
                dir = ?dirs.current,
                linked = ?report.linked,
                blocked = ?report.blocked,
                errors = ?report.errors,
                "claude skills: carried enabled skills over to the launch's config dir"
            );
        }
    }
    report
}

/// Called at startup with the settings database.
pub fn install(conn: DatabaseConnection) {
    with_state(|state| state.conn = Some(conn));
}

/// Re-read Claude Code's launch environment from the agent settings. The
/// control plane edits that row behind codeg's back, so every skills command
/// that lists or changes links calls this first.
pub(crate) async fn refresh() {
    let conn = with_state(|state| state.conn.clone());
    if let Some(conn) = conn {
        refresh_from(&conn).await;
    }
}

/// `None` when the settings could not be read: the directory stays where the
/// last successful read (or launch) put it and nothing is linked. Falling back
/// to codeg's own environment there would flip a relay user to `~/.claude` —
/// and carry their links into it — for as long as the database is busy.
async fn refresh_from(conn: &DatabaseConnection) -> Option<MirrorReport> {
    match crate::db::service::agent_setting_service::get_by_agent_type(conn, AgentType::ClaudeCode)
        .await
    {
        Ok(row) => Some(apply_env(AgentEnv::from_env_json(
            row.as_ref().and_then(|model| model.env_json.as_deref()),
        ))),
        Err(error) => {
            tracing::warn!(
                %error,
                "claude skills: agent settings could not be read; keeping the skills dir as it was"
            );
            None
        }
    }
}

/// Called right before a Claude Code adapter is spawned with `launch_env`.
/// Reads no settings and cannot fail: the launch goes ahead whatever this
/// finds.
pub(crate) fn on_launch(agent_type: AgentType, launch_env: &[(String, String)]) {
    if agent_type != AgentType::ClaudeCode {
        return;
    }
    apply_env(AgentEnv::from_overrides(
        launch_env.iter().cloned().collect(),
    ));
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn env(pairs: &[(&str, &str)]) -> AgentEnv {
        AgentEnv::with_overrides(pairs)
    }

    /// A home with a central store holding `ids`, each a real skill dir.
    fn home_with_central(ids: &[&str]) -> (tempfile::TempDir, PathBuf) {
        let home = tempfile::tempdir().unwrap();
        let central = home.path().join(".codeg").join("skills");
        for id in ids {
            fs::create_dir_all(central.join(id)).unwrap();
            fs::write(central.join(id).join("SKILL.md"), "---\nname: x\n---\n").unwrap();
        }
        (home, central)
    }

    fn dirs_in(home: &Path, current: &str, sibling: &str) -> ClaudeSkillDirs {
        ClaudeSkillDirs {
            current: Some(home.join(current).join("skills")),
            siblings: vec![home.join(sibling).join("skills")],
            unusable_config_dir: None,
        }
    }

    fn link(central: &Path, dir: &Path, id: &str) {
        fs::create_dir_all(dir).unwrap();
        symlink(central.join(id), dir.join(id)).unwrap();
    }

    fn is_link_to(path: &Path, target: &Path) -> bool {
        fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
            && fs::canonicalize(path).ok() == fs::canonicalize(target).ok()
    }

    #[test]
    fn the_relay_launch_reads_skills_from_its_own_config_dir() {
        let home = tempfile::tempdir().unwrap();
        temp_env::with_var("HOME", Some(home.path()), || {
            let relay = home.path().join(".claudr");
            let dirs = dirs_for_env(&env(&[("CLAUDE_CONFIG_DIR", relay.to_str().unwrap())]));
            assert_eq!(dirs.current, Some(relay.join("skills")));
            assert_eq!(dirs.siblings, vec![home.path().join(".claude/skills")]);
        });
    }

    #[test]
    fn the_official_launch_reads_dot_claude_and_knows_the_relay_dir() {
        let home = tempfile::tempdir().unwrap();
        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("CLAUDE_CONFIG_DIR", None),
            ],
            || {
                let dirs = dirs_for_env(&AgentEnv::inherited());
                assert_eq!(dirs.current, Some(home.path().join(".claude/skills")));
                assert_eq!(dirs.siblings, vec![home.path().join(".claudr/skills")]);
            },
        );
    }

    #[test]
    fn a_config_dir_of_the_users_own_has_both_known_dirs_as_siblings() {
        let home = tempfile::tempdir().unwrap();
        temp_env::with_var("HOME", Some(home.path()), || {
            let dirs = dirs_for_env(&env(&[("CLAUDE_CONFIG_DIR", "/srv/claude-x")]));
            assert_eq!(dirs.current, Some(PathBuf::from("/srv/claude-x/skills")));
            assert_eq!(
                dirs.siblings,
                vec![
                    home.path().join(".claude/skills"),
                    home.path().join(".claudr/skills")
                ]
            );
        });
    }

    #[test]
    fn switching_carries_codegs_links_over_and_back() {
        let (home, central) = home_with_central(&["brainstorming", "writing-plans"]);
        let official = home.path().join(".claude/skills");
        let relay = home.path().join(".claudr/skills");
        link(&central, &official, "brainstorming");

        // official → relay
        let report = mirror_owned_links(&dirs_in(home.path(), ".claudr", ".claude"), &central);
        assert_eq!(report.linked, vec!["brainstorming".to_string()]);
        assert!(is_link_to(
            &relay.join("brainstorming"),
            &central.join("brainstorming")
        ));
        assert!(
            is_link_to(
                &official.join("brainstorming"),
                &central.join("brainstorming")
            ),
            "the side switched away from keeps its link"
        );

        // A skill enabled while on the relay shows up after switching back.
        link(&central, &relay, "writing-plans");
        let report = mirror_owned_links(&dirs_in(home.path(), ".claude", ".claudr"), &central);
        assert_eq!(report.linked, vec!["writing-plans".to_string()]);
        assert!(is_link_to(
            &official.join("writing-plans"),
            &central.join("writing-plans")
        ));

        // Nothing left to do: a second pass changes nothing.
        let again = mirror_owned_links(&dirs_in(home.path(), ".claude", ".claudr"), &central);
        assert_eq!(again, MirrorReport::default());
    }

    #[test]
    fn what_is_already_in_the_current_dir_is_never_replaced() {
        let (home, central) = home_with_central(&["brainstorming", "writing-plans", "tdd"]);
        let official = home.path().join(".claude/skills");
        let relay = home.path().join(".claudr/skills");
        for id in ["brainstorming", "writing-plans", "tdd"] {
            link(&central, &official, id);
        }
        // The user's own same-named directory, a link to somewhere else, and a
        // dangling link, all sitting where a mirrored link would go.
        fs::create_dir_all(relay.join("brainstorming")).unwrap();
        fs::write(relay.join("brainstorming/SKILL.md"), "mine").unwrap();
        let elsewhere = home.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        symlink(&elsewhere, relay.join("writing-plans")).unwrap();
        symlink(home.path().join("gone"), relay.join("tdd")).unwrap();

        let report = mirror_owned_links(&dirs_in(home.path(), ".claudr", ".claude"), &central);

        assert!(report.linked.is_empty(), "{report:?}");
        assert_eq!(
            report.blocked,
            vec![
                "brainstorming".to_string(),
                "tdd".to_string(),
                "writing-plans".to_string()
            ]
        );
        assert_eq!(
            fs::read_to_string(relay.join("brainstorming/SKILL.md")).unwrap(),
            "mine"
        );
        assert_eq!(
            fs::read_link(relay.join("writing-plans")).unwrap(),
            elsewhere
        );
        assert_eq!(
            fs::read_link(relay.join("tdd")).unwrap(),
            home.path().join("gone")
        );
    }

    #[test]
    fn only_codegs_own_links_are_carried_over() {
        let (home, central) = home_with_central(&["brainstorming"]);
        let relay = home.path().join(".claudr/skills");
        // What a relay config dir really holds besides codeg's links.
        fs::create_dir_all(relay.join("synced/a_b")).unwrap();
        fs::create_dir_all(relay.join("my-own")).unwrap();
        fs::write(relay.join("my-own/SKILL.md"), "mine").unwrap();
        let elsewhere = home.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        symlink(&elsewhere, relay.join("linked-elsewhere")).unwrap();
        // A link INTO the central store under another name is not one codeg
        // makes (it links `<id>` → `<central>/<id>`), so it is not carried.
        symlink(central.join("brainstorming"), relay.join("alias")).unwrap();
        fs::write(relay.join("note.md"), "x").unwrap();

        let official = home.path().join(".claude/skills");
        let report = mirror_owned_links(&dirs_in(home.path(), ".claude", ".claudr"), &central);

        assert_eq!(report, MirrorReport::default());
        assert!(
            !official.exists(),
            "nothing to carry over must not even create the skills dir"
        );
        // The sibling is read, never written.
        let mut left: Vec<_> = fs::read_dir(&relay)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(
            left,
            vec!["alias", "linked-elsewhere", "my-own", "note.md", "synced"]
        );
    }

    #[test]
    fn a_missing_sibling_dir_is_not_an_error() {
        let (home, central) = home_with_central(&["brainstorming"]);
        let report = mirror_owned_links(&dirs_in(home.path(), ".claudr", ".claude"), &central);
        assert_eq!(report, MirrorReport::default());
        assert!(!home.path().join(".claudr").exists());
    }

    #[test]
    fn disabling_removes_codegs_link_from_the_other_config_dir_only() {
        let (home, central) = home_with_central(&["brainstorming", "writing-plans"]);
        let official = home.path().join(".claude/skills");
        link(&central, &official, "brainstorming");
        // Same name, not codeg's: a real directory and a link elsewhere.
        let relay = home.path().join(".claudr/skills");
        fs::create_dir_all(relay.join("brainstorming")).unwrap();
        let elsewhere = home.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        symlink(&elsewhere, official.join("writing-plans")).unwrap();
        // A dangling link of the user's own under a built-in name.
        let extra = home.path().join("extra/skills");
        fs::create_dir_all(&extra).unwrap();
        symlink(home.path().join("gone"), extra.join("brainstorming")).unwrap();

        let siblings = vec![official.clone(), relay.clone(), extra.clone()];
        unlink_owned_in(&siblings, "brainstorming", &central.join("brainstorming")).unwrap();
        unlink_owned_in(&siblings, "writing-plans", &central.join("writing-plans")).unwrap();

        assert!(
            fs::symlink_metadata(official.join("brainstorming")).is_err(),
            "codeg's link is removed"
        );
        assert!(relay.join("brainstorming").is_dir(), "a real dir stays");
        assert_eq!(
            fs::read_link(official.join("writing-plans")).unwrap(),
            elsewhere,
            "a link elsewhere stays"
        );
        assert!(
            fs::symlink_metadata(extra.join("brainstorming")).is_ok(),
            "a dangling link that never pointed at the central store stays"
        );
        assert!(
            central.join("brainstorming").is_dir(),
            "the central copy stays"
        );
    }

    #[test]
    fn a_dangling_link_into_the_central_store_is_codegs_to_remove() {
        let (home, central) = home_with_central(&[]);
        let official = home.path().join(".claude/skills");
        fs::create_dir_all(&official).unwrap();
        symlink(
            central.join("removed-skill"),
            official.join("removed-skill"),
        )
        .unwrap();

        unlink_owned_in(
            std::slice::from_ref(&official),
            "removed-skill",
            &central.join("removed-skill"),
        )
        .unwrap();

        assert!(fs::symlink_metadata(official.join("removed-skill")).is_err());
    }

    #[test]
    fn a_launch_moves_the_tracked_dir_and_carries_links_over() {
        let (home, central) = home_with_central(&["brainstorming"]);
        link(
            &central,
            &home.path().join(".claude/skills"),
            "brainstorming",
        );
        let relay = home.path().join(".claudr");
        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("CLAUDE_CONFIG_DIR", None),
            ],
            || {
                assert_eq!(
                    current_skills_dir(),
                    Some(home.path().join(".claude/skills"))
                );

                on_launch(
                    AgentType::Codex,
                    &[("CLAUDE_CONFIG_DIR".into(), relay.to_string_lossy().into())],
                );
                assert_eq!(
                    current_skills_dir(),
                    Some(home.path().join(".claude/skills")),
                    "another agent's launch does not move Claude's dir"
                );

                on_launch(
                    AgentType::ClaudeCode,
                    &[("CLAUDE_CONFIG_DIR".into(), relay.to_string_lossy().into())],
                );
                assert_eq!(current_skills_dir(), Some(relay.join("skills")));
                assert!(is_link_to(
                    &relay.join("skills/brainstorming"),
                    &central.join("brainstorming")
                ));

                // Disabling from the relay side reaches the official dir.
                unlink_in_siblings(
                    AgentType::ClaudeCode,
                    "brainstorming",
                    &central.join("brainstorming"),
                )
                .unwrap();
                assert!(
                    fs::symlink_metadata(home.path().join(".claude/skills/brainstorming")).is_err()
                );
            },
        );
    }

    // ─── Through the real commands ──────────────────────────────────────
    //
    // A throwaway `$HOME` holding both config dirs, with the relay's
    // `CLAUDE_CONFIG_DIR` in the process environment — what a launch whose
    // `env_json` carries it resolves to (`AgentEnv`), minus the database.

    use crate::acp::types::{AgentSkillOrigin, AgentSkillScope};
    use crate::commands::acp::acp_list_agent_skills;
    use crate::commands::custom_skills::{custom_apply_links, custom_create_skill};
    use crate::commands::experts::{
        ensure_central_experts_installed, experts_link_to_agent, experts_list_all_install_statuses,
        experts_unlink_from_agent, ExpertsError, LinkOp,
    };

    async fn on_the_relay<F, Fut, R>(home: &Path, body: F) -> R
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = R>,
    {
        let relay = home.join(".claudr");
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.as_os_str())),
                ("CLAUDE_CONFIG_DIR", Some(relay.as_os_str())),
            ],
            body(),
        )
        .await
    }

    #[tokio::test]
    async fn enabling_on_the_relay_links_into_the_relay_config_dir() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let central = central_experts_dir().join("brainstorming");
            assert!(central.starts_with(home.path()) && central.is_dir());

            let status = experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("link");

            let relay_link = home.path().join(".claudr/skills/brainstorming");
            assert_eq!(status.state, ExpertLinkState::LinkedToCodeg);
            assert_eq!(PathBuf::from(&status.link_path), relay_link);
            assert!(is_link_to(&relay_link, &central));
            assert!(
                !home.path().join(".claude/skills").exists(),
                "nothing is written to the config dir the launch does not read"
            );

            let rows = experts_list_all_install_statuses().await.expect("statuses");
            let row = rows
                .iter()
                .find(|r| r.expert_id == "brainstorming" && r.agent_type == AgentType::ClaudeCode)
                .expect("row");
            assert_eq!(row.state, ExpertLinkState::LinkedToCodeg);
        })
        .await;
    }

    #[tokio::test]
    async fn disabling_on_the_relay_also_drops_the_official_link() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let central = central_experts_dir().join("brainstorming");
            // Enabled back when the launch was the official CLI.
            link(
                &central_experts_dir(),
                &home.path().join(".claude/skills"),
                "brainstorming",
            );
            experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("link");
            assert!(is_link_to(
                &home.path().join(".claudr/skills/brainstorming"),
                &central
            ));

            experts_unlink_from_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("unlink");

            for dir in [".claudr/skills", ".claude/skills"] {
                assert!(
                    fs::symlink_metadata(home.path().join(dir).join("brainstorming")).is_err(),
                    "{dir} still has the link"
                );
            }
            assert!(central.is_dir());
            // With both gone, a later pass has nothing to bring back.
            let report = mirror_owned_links(
                &dirs_for_env(&AgentEnv::inherited()),
                &central_experts_dir(),
            );
            assert_eq!(report, MirrorReport::default());
        })
        .await;
    }

    #[tokio::test]
    async fn a_same_named_directory_in_the_relay_dir_is_reported_not_replaced() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let mine = home.path().join(".claudr/skills/brainstorming");
            fs::create_dir_all(&mine).unwrap();
            fs::write(mine.join("SKILL.md"), "mine").unwrap();

            let err = experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect_err("occupied");
            assert!(matches!(err, ExpertsError::NameCollision { .. }), "{err:?}");
            assert_eq!(fs::read_to_string(mine.join("SKILL.md")).unwrap(), "mine");

            let rows = experts_list_all_install_statuses().await.expect("statuses");
            let row = rows
                .iter()
                .find(|r| r.expert_id == "brainstorming" && r.agent_type == AgentType::ClaudeCode)
                .expect("row");
            assert_eq!(row.state, ExpertLinkState::BlockedByRealDirectory);
            assert_eq!(PathBuf::from(&row.link_path), mine);
        })
        .await;
    }

    #[tokio::test]
    async fn the_skills_list_reads_the_relay_dir_and_says_where_each_skill_is_from() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let relay = home.path().join(".claudr/skills");
            // A built-in pack skill, enabled.
            experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("link");
            // A skill of the user's own in codeg's store, enabled.
            custom_create_skill("release-check".into(), "---\nname: r\n---\nbody\n".into())
                .await
                .expect("create");
            let results = custom_apply_links(vec![LinkOp {
                expert_id: "release-check".into(),
                agent_type: AgentType::ClaudeCode,
                enable: true,
            }])
            .await
            .expect("apply");
            assert!(results.iter().all(|r| r.ok), "{results:?}");
            // A skill the user put there by hand, and the relay's own folder.
            fs::create_dir_all(relay.join("my-own")).unwrap();
            fs::write(relay.join("my-own/SKILL.md"), "---\nname: m\n---\n").unwrap();
            fs::create_dir_all(relay.join("synced/a_b")).unwrap();
            // Only in the official dir: the relay launch does not read it.
            let official = home.path().join(".claude/skills/official-only");
            fs::create_dir_all(&official).unwrap();
            fs::write(official.join("SKILL.md"), "---\nname: o\n---\n").unwrap();
            // A project skill.
            let project = home.path().join("proj");
            fs::create_dir_all(project.join(".claude/skills/proj-skill")).unwrap();
            fs::write(
                project.join(".claude/skills/proj-skill/SKILL.md"),
                "---\nname: p\n---\n",
            )
            .unwrap();

            let listed = acp_list_agent_skills(
                AgentType::ClaudeCode,
                Some(project.to_string_lossy().to_string()),
            )
            .await
            .expect("list");

            assert_eq!(PathBuf::from(&listed.locations[0].path), relay);
            let by_id = |id: &str| {
                listed
                    .skills
                    .iter()
                    .find(|s| s.id == id)
                    .unwrap_or_else(|| panic!("{id} missing from {:?}", listed.skills))
            };
            assert!(
                !listed
                    .skills
                    .iter()
                    .any(|s| s.id == "official-only" || s.id == "synced"),
                "{:?}",
                listed.skills
            );

            let builtin = by_id("brainstorming");
            assert_eq!(builtin.origin, AgentSkillOrigin::Builtin);
            assert_eq!(builtin.pack, Some("experts"));
            assert!(builtin.managed);
            assert!(builtin.link_target.is_some());
            assert_eq!(builtin.scope, AgentSkillScope::Global);

            let custom = by_id("release-check");
            assert_eq!(custom.origin, AgentSkillOrigin::Global);
            assert_eq!(custom.pack, None);
            assert!(custom.managed, "lives in codeg's central store");
            assert!(custom.link_target.is_some());

            let own = by_id("my-own");
            assert_eq!(own.origin, AgentSkillOrigin::Global);
            assert!(!own.managed);
            assert_eq!(own.link_target, None);

            let folder = by_id("proj-skill");
            assert_eq!(folder.origin, AgentSkillOrigin::Folder);
            assert_eq!(folder.scope, AgentSkillScope::Project);

            // Old clients read exactly these keys; they must stay as they were.
            let json = serde_json::to_value(own).unwrap();
            for key in [
                "id",
                "name",
                "scope",
                "layout",
                "path",
                "description",
                "read_only",
            ] {
                assert!(json.get(key).is_some(), "missing {key} in {json}");
            }
            assert_eq!(json["scope"], "global");
            assert_eq!(json["read_only"], false);
            assert_eq!(json["origin"], "global");
            assert_eq!(serde_json::to_value(builtin).unwrap()["origin"], "builtin");
        })
        .await;
    }

    #[tokio::test]
    async fn skills_an_agent_ships_itself_are_marked_as_the_agents_own() {
        let home = tempfile::tempdir().unwrap();
        let codex_home = home.path().join(".codex");
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("CODEX_HOME", Some(codex_home.as_os_str())),
            ],
            async {
                let system = codex_home.join("skills/.system/imagegen");
                fs::create_dir_all(&system).unwrap();
                fs::write(system.join("SKILL.md"), "---\nname: i\n---\n").unwrap();

                let listed = acp_list_agent_skills(AgentType::Codex, None)
                    .await
                    .expect("list");
                let item = listed
                    .skills
                    .iter()
                    .find(|s| s.id == "imagegen")
                    .expect("imagegen");
                assert!(item.read_only);
                assert_eq!(item.origin, AgentSkillOrigin::AgentBundled);
                assert_eq!(
                    serde_json::to_value(item).unwrap()["origin"],
                    "agent_bundled"
                );
            },
        )
        .await;
    }

    // ─── The switch the control plane makes ─────────────────────────────

    async fn write_claude_env(conn: &DatabaseConnection, env_json: &str) {
        use sea_orm::{ConnectionTrait, DbBackend, Statement};
        let agent_type = serde_json::to_string(&AgentType::ClaudeCode).unwrap();
        conn.execute(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "DELETE FROM agent_setting WHERE agent_type = ?",
            [agent_type.clone().into()],
        ))
        .await
        .unwrap();
        conn.execute(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "INSERT INTO agent_setting (agent_type, registry_id, enabled, sort_order, \
             installed_version, env_json, model_provider_id, created_at, updated_at) \
             VALUES (?, 'claude-acp', 1, 0, NULL, ?, NULL, '2026-01-01T00:00:00Z', \
             '2026-01-01T00:00:00Z')",
            [agent_type.into(), env_json.into()],
        ))
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_switch_written_straight_into_the_settings_row_is_followed_both_ways() {
        let home = tempfile::tempdir().unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("CLAUDE_CONFIG_DIR", None),
            ],
            async {
                ensure_central_experts_installed().await;
                let central = central_experts_dir();
                let official = home.path().join(".claude/skills");
                let relay = home.path().join(".claudr/skills");

                // On the official CLI: enable one skill.
                write_claude_env(&db.conn, "{}").await;
                refresh_from(&db.conn).await;
                experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                    .await
                    .expect("link");
                assert!(is_link_to(
                    &official.join("brainstorming"),
                    &central.join("brainstorming")
                ));

                // The control plane switches the row to the relay.
                let relay_env = serde_json::json!({
                    "CLAUDE_CONFIG_DIR": home.path().join(".claudr"),
                    "CLAUDE_CODE_EXECUTABLE": home.path().join(".claude-relay/bin/ccr"),
                })
                .to_string();
                write_claude_env(&db.conn, &relay_env).await;
                let report = refresh_from(&db.conn).await.expect("settings read");
                assert_eq!(report.linked, vec!["brainstorming".to_string()]);
                assert_eq!(current_skills_dir(), Some(relay.clone()));
                assert!(is_link_to(
                    &relay.join("brainstorming"),
                    &central.join("brainstorming")
                ));

                // Enable another there, then switch back.
                experts_link_to_agent("writing-plans".into(), AgentType::ClaudeCode)
                    .await
                    .expect("link on relay");
                assert!(is_link_to(
                    &relay.join("writing-plans"),
                    &central.join("writing-plans")
                ));
                write_claude_env(&db.conn, "{}").await;
                let report = refresh_from(&db.conn).await.expect("settings read");
                assert_eq!(report.linked, vec!["writing-plans".to_string()]);
                assert_eq!(current_skills_dir(), Some(official.clone()));
                assert!(is_link_to(
                    &official.join("writing-plans"),
                    &central.join("writing-plans")
                ));
            },
        )
        .await;
    }

    // ─── Round two: what a review found ─────────────────────────────────

    use crate::acp::types::AgentSkillLayout;
    use crate::commands::acp::{
        acp_delete_agent_skill, acp_list_agent_runtime_skills_core, acp_save_agent_skill,
        skill_storage_spec,
    };
    use crate::commands::experts::experts_apply_links;

    const SKILL_BODY: &str = "---\nname: x\ndescription: d\n---\nbody\n";

    fn gone(path: &Path) -> bool {
        fs::symlink_metadata(path).is_err()
    }

    /// A directory nothing can be removed from, for as long as this lives.
    struct ReadOnlyDir(PathBuf);

    impl ReadOnlyDir {
        /// `None` when a read-only `dir` stops nothing, which is what running
        /// as root does to it. `test` is then reported as skipped, with the
        /// reason: returning quietly would have the harness print `ok` for a
        /// test that checked nothing.
        fn lock(dir: &Path, test: &str) -> Option<Self> {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
            let locked = Self(dir.to_path_buf());
            let probe = dir.join(".read-only-probe");
            if fs::write(&probe, "").is_err() {
                return Some(locked);
            }
            fs::remove_file(&probe).unwrap();
            drop(locked);
            skipped(
                test,
                "running as root, and a read-only directory does not stop root \
                 from removing what is in it",
            );
            None
        }
    }

    impl Drop for ReadOnlyDir {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
    }

    /// Says on stderr that `test` did not run. Written to the stream itself:
    /// what `eprintln!` prints from a test that goes on to return is captured
    /// by the harness and never shown.
    fn skipped(test: &str, why: &str) {
        use std::io::Write;
        let _ = writeln!(std::io::stderr(), "test {test} ... SKIPPED: {why}");
    }

    /// codeg's link for `id` in both config dirs of `home`, with a central
    /// copy to point at. Call with `HOME` already pointing at `home`.
    fn linked_on_both_sides(home: &Path, id: &str) -> (PathBuf, PathBuf) {
        let central = central_experts_dir();
        assert!(central.starts_with(home));
        if !central.join(id).join("SKILL.md").exists() {
            fs::create_dir_all(central.join(id)).unwrap();
            fs::write(central.join(id).join("SKILL.md"), SKILL_BODY).unwrap();
        }
        let official = home.join(".claude/skills");
        let relay = home.join(".claudr/skills");
        link(&central, &official, id);
        link(&central, &relay, id);
        (official.join(id), relay.join(id))
    }

    fn launch_with_config_dir(raw: &str) {
        on_launch(
            AgentType::ClaudeCode,
            &[(CONFIG_DIR_VAR.to_string(), raw.to_string())],
        );
    }

    fn disable(id: &str) -> Vec<LinkOp> {
        vec![LinkOp {
            expert_id: id.to_string(),
            agent_type: AgentType::ClaudeCode,
            enable: false,
        }]
    }

    // 1. Deleting on the Skills page.

    #[tokio::test]
    async fn deleting_a_built_in_link_on_the_skills_page_clears_the_other_side_too() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let (official, relay) = linked_on_both_sides(home.path(), "brainstorming");
            // A skill of the user's own, under one name in both dirs.
            for dir in [".claude/skills/my-own", ".claudr/skills/my-own"] {
                fs::create_dir_all(home.path().join(dir)).unwrap();
                fs::write(home.path().join(dir).join("SKILL.md"), SKILL_BODY).unwrap();
            }

            acp_delete_agent_skill(
                AgentType::ClaudeCode,
                AgentSkillScope::Global,
                "brainstorming".into(),
                None,
                None,
            )
            .await
            .expect("delete");

            assert!(gone(&relay), "the link in the dir the launch reads");
            assert!(gone(&official), "the link in the other config dir");
            assert!(central_experts_dir().join("brainstorming").is_dir());
            // So a later pass has nothing to bring back.
            let report = mirror_owned_links(
                &dirs_for_env(&AgentEnv::inherited()),
                &central_experts_dir(),
            );
            assert_eq!(report, MirrorReport::default());
            assert!(gone(&relay));

            // What is not codeg's link goes from the dir being managed only.
            acp_delete_agent_skill(
                AgentType::ClaudeCode,
                AgentSkillScope::Global,
                "my-own".into(),
                None,
                None,
            )
            .await
            .expect("delete own");
            assert!(gone(&home.path().join(".claudr/skills/my-own")));
            assert!(home.path().join(".claude/skills/my-own/SKILL.md").is_file());
        })
        .await;
    }

    // 3. A settings read that fails.

    #[tokio::test]
    async fn a_settings_read_that_fails_keeps_the_dir_and_links_nothing() {
        use sea_orm::{ConnectionTrait, DbBackend, Statement};
        let home = tempfile::tempdir().unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            async {
                let relay_dir = home.path().join(".claudr");
                let relay_env = serde_json::json!({ "CLAUDE_CONFIG_DIR": relay_dir }).to_string();
                write_claude_env(&db.conn, &relay_env).await;
                refresh_from(&db.conn).await.expect("settings read");
                assert_eq!(current_skills_dir(), Some(relay_dir.join("skills")));

                // Enabled on the relay since; the official dir has no link.
                let central = home.path().join(".codeg/skills");
                fs::create_dir_all(central.join("writing-plans")).unwrap();
                link(&central, &relay_dir.join("skills"), "writing-plans");

                db.conn
                    .execute(Statement::from_string(
                        DbBackend::Sqlite,
                        "DROP TABLE agent_setting".to_owned(),
                    ))
                    .await
                    .unwrap();
                assert!(refresh_from(&db.conn).await.is_none());

                assert_eq!(
                    current_skills_dir(),
                    Some(relay_dir.join("skills")),
                    "the dir stays where the last good read put it"
                );
                assert!(
                    !home.path().join(".claude").exists(),
                    "nothing is carried into the official dir"
                );

                // A launch reads no settings; it goes ahead and is followed.
                launch_with_config_dir(relay_dir.to_str().unwrap());
                assert_eq!(current_skills_dir(), Some(relay_dir.join("skills")));
                assert!(!home.path().join(".claude").exists());
            },
        )
        .await;
    }

    // 4. A link that cannot be removed from the other side.

    #[tokio::test]
    async fn a_link_that_cannot_be_removed_from_the_other_side_fails_the_disable_and_names_it() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let (official, relay) = linked_on_both_sides(home.path(), "brainstorming");
            let official_dir = home.path().join(".claude/skills");
            let Some(locked) = ReadOnlyDir::lock(
                &official_dir,
                "a_link_that_cannot_be_removed_from_the_other_side_fails_the_disable_and_names_it",
            ) else {
                return;
            };

            let single =
                experts_unlink_from_agent("brainstorming".into(), AgentType::ClaudeCode).await;
            let batch = experts_apply_links(disable("brainstorming"))
                .await
                .expect("batch");
            drop(locked);

            let message = single
                .expect_err("the disable must not report success")
                .to_string();
            assert!(
                message.contains(official.to_str().unwrap()),
                "names the link it could not remove: {message}"
            );
            assert!(!batch[0].ok, "{batch:?}");
            assert!(batch[0]
                .error
                .as_deref()
                .is_some_and(|error| error.contains(official_dir.to_str().unwrap())));
            // Still enabled on both sides, rather than gone here and carried
            // back by the next command.
            let central = central_experts_dir().join("brainstorming");
            assert!(is_link_to(&official, &central));
            assert!(is_link_to(&relay, &central));
        })
        .await;
    }

    #[test]
    fn every_link_that_cannot_be_removed_is_named_and_the_rest_still_go() {
        let (home, central) = home_with_central(&["brainstorming"]);
        let stuck = home.path().join("stuck/skills");
        let fine = home.path().join("fine/skills");
        link(&central, &stuck, "brainstorming");
        link(&central, &fine, "brainstorming");
        let Some(locked) = ReadOnlyDir::lock(
            &stuck,
            "every_link_that_cannot_be_removed_is_named_and_the_rest_still_go",
        ) else {
            return;
        };

        let result = unlink_owned_in(
            &[stuck.clone(), fine.clone()],
            "brainstorming",
            &central.join("brainstorming"),
        );
        drop(locked);

        let message = result.expect_err("reported");
        assert!(message.contains(stuck.to_str().unwrap()), "{message}");
        assert!(!message.contains(fine.to_str().unwrap()), "{message}");
        assert!(
            gone(&fine.join("brainstorming")),
            "the next dir is still done"
        );
    }

    // 5. A disable and a carry-over at the same moment.

    #[test]
    fn a_carry_over_waits_for_a_disable_in_progress() {
        let (home, central) = home_with_central(&["brainstorming"]);
        let official = home.path().join(".claude/skills");
        link(&central, &official, "brainstorming");
        let dirs = dirs_in(home.path(), ".claudr", ".claude");

        // A disable: holds the lock from before its first removal.
        let disabling = links_guard();
        let pass = std::thread::spawn({
            let central = central.clone();
            move || mirror_owned_links(&dirs, &central)
        });
        std::thread::sleep(std::time::Duration::from_millis(400));
        fs::remove_file(official.join("brainstorming")).unwrap();
        drop(disabling);

        assert_eq!(pass.join().unwrap(), MirrorReport::default());
        assert!(
            gone(&home.path().join(".claudr/skills/brainstorming")),
            "the pass must not put back what the disable was removing"
        );
    }

    // 6. `ui-render`.

    #[tokio::test]
    async fn disabling_ui_render_clears_both_sides() {
        use crate::commands::generative_ui::{generative_ui_apply_links, SKILL_ID};
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let enabled = generative_ui_apply_links(vec![LinkOp {
                expert_id: SKILL_ID.into(),
                agent_type: AgentType::ClaudeCode,
                enable: true,
            }])
            .await
            .expect("enable");
            assert!(enabled[0].ok, "{enabled:?}");
            let central = central_experts_dir();
            let relay = home.path().join(".claudr/skills").join(SKILL_ID);
            assert!(is_link_to(&relay, &central.join(SKILL_ID)));
            // Enabled back when the launch was the official CLI.
            link(&central, &home.path().join(".claude/skills"), SKILL_ID);

            let disabled = generative_ui_apply_links(disable(SKILL_ID))
                .await
                .expect("disable");
            assert!(disabled[0].ok, "{disabled:?}");

            assert!(gone(&relay));
            assert!(gone(&home.path().join(".claude/skills").join(SKILL_ID)));
        })
        .await;
    }

    #[tokio::test]
    async fn a_ui_render_of_the_users_own_keeps_its_links_on_both_sides() {
        use crate::commands::generative_ui::{generative_ui_apply_links, SKILL_ID};
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            // In the central store, without codeg's marker: the user's skill,
            // and so are the links to it.
            let (official, relay) = linked_on_both_sides(home.path(), SKILL_ID);
            let central = central_experts_dir().join(SKILL_ID);

            generative_ui_apply_links(disable(SKILL_ID))
                .await
                .expect("disable");

            assert!(is_link_to(&relay, &central), "the dir the launch reads");
            assert!(is_link_to(&official, &central), "the other config dir");
        })
        .await;
    }

    #[test]
    fn a_link_to_a_ui_render_of_the_users_own_is_not_carried_over() {
        let ui = crate::commands::generative_ui::SKILL_ID;
        let (home, central) = home_with_central(&[ui]);
        link(&central, &home.path().join(".claude/skills"), ui);
        let dirs = dirs_in(home.path(), ".claudr", ".claude");

        assert_eq!(mirror_owned_links(&dirs, &central), MirrorReport::default());
        assert!(!home.path().join(".claudr").exists());

        // With codeg's marker it is codeg's link like any other.
        fs::write(
            central
                .join(ui)
                .join(crate::commands::generative_ui::MARKER_FILE),
            "",
        )
        .unwrap();
        assert_eq!(
            mirror_owned_links(&dirs, &central).linked,
            vec![ui.to_string()]
        );
    }

    // 7. A `CLAUDE_CONFIG_DIR` that is not an absolute path.

    #[tokio::test]
    async fn a_config_dir_that_is_not_an_absolute_path_is_left_alone() {
        let home = tempfile::tempdir().unwrap();
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            async {
                ensure_central_experts_installed().await;
                let central = central_experts_dir();
                let official = home.path().join(".claude/skills");
                link(&central, &official, "brainstorming");
                let cwd = std::env::current_dir().unwrap();

                for raw in ["~/.claudr", "~", "zz-skills-1b-relative/claude", " "] {
                    launch_with_config_dir(raw);
                    let tracked = current_skills_dir();
                    let refused = unusable_config_dir();
                    let global_dirs = skill_storage_spec(AgentType::ClaudeCode)
                        .expect("spec")
                        .global_dirs;
                    let linked =
                        experts_link_to_agent("writing-plans".into(), AgentType::ClaudeCode).await;
                    let unlinked =
                        experts_unlink_from_agent("brainstorming".into(), AgentType::ClaudeCode)
                            .await;
                    let listed = acp_list_agent_skills(AgentType::ClaudeCode, None)
                        .await
                        .expect("list");

                    // Look for what must not have been created, and clear it
                    // away before asserting so a failure leaves nothing behind.
                    let first = Path::new(raw).components().next().unwrap();
                    let stray = cwd.join(first);
                    let made_stray = fs::symlink_metadata(&stray).is_ok();
                    if made_stray {
                        fs::remove_dir_all(&stray).unwrap();
                    }

                    assert!(!made_stray, "{raw:?}: created {}", stray.display());
                    assert_eq!(tracked, None, "{raw:?}");
                    assert_eq!(refused.as_deref(), Some(raw));
                    assert!(global_dirs.is_empty(), "{raw:?}: {global_dirs:?}");
                    assert!(linked.is_err(), "{raw:?}: {linked:?}");
                    assert!(unlinked.is_ok(), "{raw:?}: {unlinked:?}");
                    assert!(
                        is_link_to(
                            &official.join("brainstorming"),
                            &central.join("brainstorming")
                        ),
                        "{raw:?}: the links already there are not touched"
                    );
                    assert!(!home.path().join(".claudr").exists(), "{raw:?}");
                    assert!(listed.supported);
                    assert!(
                        listed.locations.is_empty(),
                        "{raw:?}: {:?}",
                        listed.locations
                    );
                    assert!(
                        listed
                            .message
                            .as_deref()
                            .is_some_and(|m| m.contains("CLAUDE_CONFIG_DIR")),
                        "{raw:?}: {:?}",
                        listed.message
                    );
                }

                // Empty is unset, as it is for the launch.
                launch_with_config_dir("");
                assert_eq!(current_skills_dir(), Some(official.clone()));
                assert_eq!(unusable_config_dir(), None);
                let listed = acp_list_agent_skills(AgentType::ClaudeCode, None)
                    .await
                    .expect("list");
                assert_eq!(listed.message, None);
            },
        )
        .await;
    }

    // 8. The log, and the two answers that had no origin.

    #[test]
    fn what_stands_in_the_way_is_logged_when_it_changes_not_every_time() {
        let dirs = dirs_in(Path::new("/h"), ".claudr", ".claude");
        let blocked = |ids: &[&str]| MirrorReport {
            blocked: ids.iter().map(|id| id.to_string()).collect(),
            ..MirrorReport::default()
        };
        assert!(!note_report(&dirs, &MirrorReport::default()));
        assert!(note_report(&dirs, &blocked(&["a"])), "new");
        assert!(!note_report(&dirs, &blocked(&["a"])), "the same again");
        assert!(!note_report(&dirs, &blocked(&["a"])));
        assert!(note_report(&dirs, &blocked(&["a", "b"])), "changed");
        assert!(!note_report(&dirs, &blocked(&["a", "b"])));
        assert!(!note_report(&dirs, &MirrorReport::default()), "cleared");
        assert!(note_report(&dirs, &blocked(&["a"])), "back again");

        let linked = MirrorReport {
            linked: vec!["c".into()],
            ..blocked(&["a"])
        };
        assert!(note_report(&dirs, &linked), "a link just made always is");
        assert!(note_report(&dirs, &linked));
    }

    #[tokio::test]
    async fn a_saved_skill_comes_back_with_where_it_is_from() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let project = home.path().join("proj");
            fs::create_dir_all(&project).unwrap();
            let save = |scope, id: &str| {
                acp_save_agent_skill(
                    AgentType::ClaudeCode,
                    scope,
                    id.to_string(),
                    SKILL_BODY.to_string(),
                    Some(project.to_string_lossy().to_string()),
                    None::<AgentSkillLayout>,
                    None,
                )
            };

            let folder = save(AgentSkillScope::Project, "proj-new")
                .await
                .expect("save");
            assert_eq!(folder.origin, AgentSkillOrigin::Folder);
            assert!(!folder.managed);

            let global = save(AgentSkillScope::Global, "mine").await.expect("save");
            assert_eq!(global.origin, AgentSkillOrigin::Global);
            assert_eq!(global.link_target, None);

            experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("link");
            let builtin = save(AgentSkillScope::Global, "brainstorming")
                .await
                .expect("save");
            assert_eq!(builtin.origin, AgentSkillOrigin::Builtin);
            assert_eq!(builtin.pack, Some("experts"));
            assert!(builtin.managed);
            assert!(builtin.link_target.is_some());
        })
        .await;
    }

    #[tokio::test]
    async fn opencodes_menu_says_where_each_skill_is_from() {
        let home = tempfile::tempdir().unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let xdg = home.path().join("xdg");
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("XDG_CONFIG_HOME", Some(xdg.as_os_str())),
                ("OPENCODE_CONFIG_DIR", None),
                (CONFIG_DIR_VAR, None),
            ],
            async {
                ensure_central_experts_installed().await;
                link(
                    &central_experts_dir(),
                    &home.path().join(".agents/skills"),
                    "brainstorming",
                );
                let project = home.path().join("proj");
                let own = project.join(".opencode/skills/proj-skill");
                fs::create_dir_all(&own).unwrap();
                fs::write(own.join("SKILL.md"), SKILL_BODY).unwrap();

                let listed = acp_list_agent_runtime_skills_core(
                    AgentType::OpenCode,
                    Some(project.to_string_lossy().to_string()),
                    &db,
                )
                .await
                .expect("list");
                let by_id = |id: &str| {
                    listed
                        .skills
                        .iter()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("{id} missing from {:?}", listed.skills))
                };

                let builtin = by_id("brainstorming");
                assert_eq!(builtin.origin, AgentSkillOrigin::Builtin);
                assert_eq!(builtin.pack, Some("experts"));
                assert!(builtin.managed);
                assert_eq!(by_id("proj-skill").origin, AgentSkillOrigin::Folder);
            },
        )
        .await;
    }

    // ─── Tests the first round lacked ───────────────────────────────────

    #[tokio::test]
    async fn disabling_for_another_agent_leaves_claudes_links_alone() {
        let home = tempfile::tempdir().unwrap();
        let codex_home = home.path().join(".codex");
        let relay_dir = home.path().join(".claudr");
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, Some(relay_dir.as_os_str())),
                ("CODEX_HOME", Some(codex_home.as_os_str())),
            ],
            async {
                ensure_central_experts_installed().await;
                let central = central_experts_dir().join("brainstorming");
                let (official, relay) = linked_on_both_sides(home.path(), "brainstorming");
                let status = experts_link_to_agent("brainstorming".into(), AgentType::Codex)
                    .await
                    .expect("link for codex");
                let codex_link = PathBuf::from(&status.link_path);
                assert!(codex_link.starts_with(&codex_home), "{codex_link:?}");
                assert!(is_link_to(&codex_link, &central));

                experts_unlink_from_agent("brainstorming".into(), AgentType::Codex)
                    .await
                    .expect("unlink for codex");

                assert!(gone(&codex_link));
                assert!(is_link_to(&relay, &central), "Claude's own dir");
                assert!(is_link_to(&official, &central), "Claude's other config dir");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn disabling_a_science_skill_clears_both_sides() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let id = crate::commands::science::bundled_ids().remove(0);
            let (official, relay) = linked_on_both_sides(home.path(), &id);

            crate::commands::science::science_unlink_from_agent(id, AgentType::ClaudeCode)
                .await
                .expect("unlink");

            assert!(gone(&relay));
            assert!(gone(&official));
        })
        .await;
    }

    #[tokio::test]
    async fn disabling_an_office_skill_clears_both_sides() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let id = crate::commands::office_tools::bundled_skill_ids().remove(0);
            let (official, relay) = linked_on_both_sides(home.path(), &id);

            crate::commands::office_tools::officecli_skill_unlink_from_agent(
                id,
                AgentType::ClaudeCode,
            )
            .await
            .expect("unlink");

            assert!(gone(&relay));
            assert!(gone(&official));
        })
        .await;
    }

    #[tokio::test]
    async fn disabling_a_skill_of_the_users_own_clears_both_sides() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            custom_create_skill("release-check".into(), SKILL_BODY.into())
                .await
                .expect("create");
            let (official, relay) = linked_on_both_sides(home.path(), "release-check");

            let results = custom_apply_links(disable("release-check"))
                .await
                .expect("apply");
            assert!(results[0].ok, "{results:?}");

            assert!(gone(&relay));
            assert!(gone(&official));
            assert!(central_experts_dir().join("release-check").is_dir());
        })
        .await;
    }

    #[tokio::test]
    async fn refresh_reads_the_database_handed_over_at_startup() {
        let home = tempfile::tempdir().unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            async {
                let central = home.path().join(".codeg/skills");
                fs::create_dir_all(central.join("brainstorming")).unwrap();
                let official = home.path().join(".claude/skills");
                let relay_dir = home.path().join(".claudr");
                link(&central, &official, "brainstorming");
                let relay_env = serde_json::json!({ "CLAUDE_CONFIG_DIR": relay_dir }).to_string();
                write_claude_env(&db.conn, &relay_env).await;

                // Before startup hands the database over there is nothing to
                // read: codeg's own environment.
                refresh().await;
                assert_eq!(current_skills_dir(), Some(official.clone()));

                install(db.conn.clone());
                refresh().await;
                assert_eq!(current_skills_dir(), Some(relay_dir.join("skills")));
                assert!(is_link_to(
                    &relay_dir.join("skills/brainstorming"),
                    &central.join("brainstorming")
                ));

                // And again when the row changes under it.
                write_claude_env(&db.conn, "{}").await;
                refresh().await;
                assert_eq!(current_skills_dir(), Some(official));
            },
        )
        .await;
    }

    #[tokio::test]
    async fn each_pack_is_named_as_itself_in_the_skills_list() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let science = crate::commands::science::bundled_ids().remove(0);
            let office = crate::commands::office_tools::bundled_skill_ids().remove(0);
            let ui = crate::commands::generative_ui::SKILL_ID.to_string();
            for id in ["brainstorming", &science, &office, &ui] {
                linked_on_both_sides(home.path(), id);
            }
            // `ui-render` is the built-in one only while the copy is codeg's.
            fs::write(
                central_experts_dir()
                    .join(&ui)
                    .join(crate::commands::generative_ui::MARKER_FILE),
                "",
            )
            .unwrap();

            let listed = acp_list_agent_skills(AgentType::ClaudeCode, None)
                .await
                .expect("list");
            let pack_of = |id: &str| {
                let skill = listed
                    .skills
                    .iter()
                    .find(|s| s.id == id)
                    .unwrap_or_else(|| panic!("{id} missing from {:?}", listed.skills));
                assert_eq!(skill.origin, AgentSkillOrigin::Builtin, "{id}");
                skill.pack
            };
            assert_eq!(pack_of("brainstorming"), Some("experts"));
            assert_eq!(pack_of(&science), Some("science"));
            assert_eq!(pack_of(&office), Some("office"));
            assert_eq!(pack_of(&ui), Some("ui"));
        })
        .await;
    }

    #[test]
    fn with_a_config_dir_of_the_users_own_a_disable_clears_every_known_dir() {
        let (home, central) = home_with_central(&["brainstorming"]);
        let official = home.path().join(".claude/skills");
        let relay = home.path().join(".claudr/skills");
        link(&central, &official, "brainstorming");
        link(&central, &relay, "brainstorming");
        let own = home.path().join("own-config");
        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            || {
                launch_with_config_dir(own.to_str().unwrap());
                assert_eq!(
                    sibling_dirs(AgentType::ClaudeCode),
                    vec![official.clone(), relay.clone()]
                );

                let _links = links_guard();
                unlink_in_siblings(
                    AgentType::ClaudeCode,
                    "brainstorming",
                    &central.join("brainstorming"),
                )
                .unwrap();

                assert!(gone(&official.join("brainstorming")));
                assert!(gone(&relay.join("brainstorming")));
            },
        );
    }

    #[test]
    fn a_known_dir_that_does_not_exist_does_not_stop_the_disable() {
        let (home, central) = home_with_central(&["brainstorming"]);
        // `~/.claude` — the first of the two looked at — was never created.
        let relay = home.path().join(".claudr/skills");
        link(&central, &relay, "brainstorming");
        let own = home.path().join("own-config");
        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            || {
                launch_with_config_dir(own.to_str().unwrap());
                assert_eq!(sibling_dirs(AgentType::ClaudeCode).len(), 2);

                let _links = links_guard();
                unlink_in_siblings(
                    AgentType::ClaudeCode,
                    "brainstorming",
                    &central.join("brainstorming"),
                )
                .unwrap();

                assert!(gone(&relay.join("brainstorming")));
                assert!(!home.path().join(".claude").exists());
            },
        );
    }

    /// Every entry of `dir`: its name, and where it points if it is a link.
    fn snapshot(dir: &Path) -> Vec<(String, Option<PathBuf>)> {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name().to_string_lossy().to_string(),
                    fs::read_link(entry.path()).ok(),
                )
            })
            .collect();
        entries.sort();
        entries
    }

    #[test]
    fn a_relay_launch_changes_nothing_in_the_official_dir() {
        let (home, central) = home_with_central(&["brainstorming", "tdd"]);
        let official = home.path().join(".claude/skills");
        let relay_dir = home.path().join(".claudr");
        link(&central, &official, "brainstorming");
        fs::create_dir_all(official.join("my-own")).unwrap();
        fs::write(official.join("my-own/SKILL.md"), "mine").unwrap();
        symlink(home.path().join("gone"), official.join("dangling")).unwrap();
        fs::write(official.join("note.md"), "x").unwrap();
        // Enabled on the relay only: tempting to copy the other way.
        link(&central, &relay_dir.join("skills"), "tdd");
        let before = snapshot(&official);
        assert_eq!(before.len(), 4);

        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            || {
                launch_with_config_dir(relay_dir.to_str().unwrap());
                assert!(is_link_to(
                    &relay_dir.join("skills/brainstorming"),
                    &central.join("brainstorming")
                ));
            },
        );

        assert_eq!(snapshot(&official), before);
        assert_eq!(
            fs::read_to_string(official.join("my-own/SKILL.md")).unwrap(),
            "mine"
        );
    }

    #[test]
    fn a_relay_launch_does_not_create_the_official_dir() {
        let (home, central) = home_with_central(&["tdd"]);
        let relay_dir = home.path().join(".claudr");
        link(&central, &relay_dir.join("skills"), "tdd");
        temp_env::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, None),
            ],
            || launch_with_config_dir(relay_dir.to_str().unwrap()),
        );
        assert!(!home.path().join(".claude").exists());
    }

    // ─── Round three: what the second review asked for ──────────────────

    fn enable(id: &str) -> Vec<LinkOp> {
        vec![LinkOp {
            expert_id: id.to_string(),
            agent_type: AgentType::ClaudeCode,
            enable: true,
        }]
    }

    // 1. A refused enable says why, in the words the list uses.

    #[tokio::test]
    async fn an_enable_refused_for_the_config_dir_says_why_in_the_words_of_the_list() {
        use crate::commands::custom_skills::CustomSkillsError;
        use crate::commands::generative_ui::{generative_ui_apply_links, SKILL_ID};
        use crate::commands::office_tools::{officecli_skill_link_to_agent, OfficeToolsError};
        use crate::commands::science::{
            ensure_central_science_installed, science_link_to_agent, ScienceError,
        };

        let home = tempfile::tempdir().unwrap();
        // In the process environment, not a launch: `ui-render` is applied on
        // a blocking thread, which has this module's test state to itself.
        temp_env::async_with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                (CONFIG_DIR_VAR, Some(std::ffi::OsStr::new("~/.claudr"))),
            ],
            async {
                ensure_central_experts_installed().await;
                ensure_central_science_installed().await;
                let science = crate::commands::science::bundled_ids().remove(0);
                let office = crate::commands::office_tools::bundled_skill_ids().remove(0);
                let central = central_experts_dir();
                assert!(central.starts_with(home.path()));
                fs::create_dir_all(central.join(&office)).unwrap();
                fs::write(central.join(&office).join("SKILL.md"), SKILL_BODY).unwrap();
                custom_create_skill("release-check".into(), SKILL_BODY.into())
                    .await
                    .expect("create");

                let reason = acp_list_agent_skills(AgentType::ClaudeCode, None)
                    .await
                    .expect("list")
                    .message
                    .expect("the list says why");
                assert!(
                    reason.contains("CLAUDE_CONFIG_DIR") && reason.contains("~/.claudr"),
                    "{reason}"
                );
                let refusal = format!("agent does not support skills: ClaudeCode：{reason}");

                // The four packs' own error, as the page gets it.
                let claude = AgentType::ClaudeCode;
                assert_eq!(ExpertsError::UnsupportedAgent(claude).to_string(), refusal);
                assert_eq!(ScienceError::UnsupportedAgent(claude).to_string(), refusal);
                assert_eq!(
                    OfficeToolsError::UnsupportedAgent(claude).to_string(),
                    refusal
                );
                assert_eq!(
                    CustomSkillsError::UnsupportedAgent(claude).to_string(),
                    refusal
                );

                // And through each enable, one at a time and in a batch.
                let first_error = |results: Vec<crate::commands::experts::LinkOpResult>| {
                    assert!(!results[0].ok, "{results:?}");
                    results[0].error.clone().unwrap_or_default()
                };
                let said = [
                    (
                        "experts",
                        experts_link_to_agent("brainstorming".into(), claude)
                            .await
                            .expect_err("experts")
                            .to_string(),
                    ),
                    (
                        "experts, batch",
                        first_error(
                            experts_apply_links(enable("brainstorming"))
                                .await
                                .expect("experts batch"),
                        ),
                    ),
                    (
                        "science",
                        science_link_to_agent(science, claude)
                            .await
                            .expect_err("science")
                            .to_string(),
                    ),
                    (
                        "office",
                        officecli_skill_link_to_agent(office, claude)
                            .await
                            .expect_err("office")
                            .to_string(),
                    ),
                    (
                        "custom",
                        first_error(
                            custom_apply_links(enable("release-check"))
                                .await
                                .expect("custom batch"),
                        ),
                    ),
                    (
                        "ui-render",
                        first_error(
                            generative_ui_apply_links(enable(SKILL_ID))
                                .await
                                .expect("ui batch"),
                        ),
                    ),
                    (
                        "a new skill on the Skills page",
                        acp_save_agent_skill(
                            claude,
                            AgentSkillScope::Global,
                            "my-own".into(),
                            SKILL_BODY.into(),
                            None,
                            None,
                            None,
                        )
                        .await
                        .expect_err("save")
                        .to_string(),
                    ),
                ];
                for (what, message) in &said {
                    assert!(
                        message.ends_with(&format!("：{reason}")),
                        "{what}: {message}"
                    );
                }
                assert!(!home.path().join(".claude").exists());
                assert!(!home.path().join(".claudr").exists());

                // It is about Claude Code's config dir: an agent with no
                // skills at all gets the refusal as it was.
                let other = AgentType::MiniMaxCode;
                let plain = "agent does not support skills: MiniMaxCode";
                assert_eq!(ExpertsError::UnsupportedAgent(other).to_string(), plain);
                assert_eq!(ScienceError::UnsupportedAgent(other).to_string(), plain);
                assert_eq!(OfficeToolsError::UnsupportedAgent(other).to_string(), plain);
                assert_eq!(
                    CustomSkillsError::UnsupportedAgent(other).to_string(),
                    plain
                );
                assert_eq!(
                    experts_link_to_agent("brainstorming".into(), other)
                        .await
                        .expect_err("no skills")
                        .to_string(),
                    plain
                );
            },
        )
        .await;

        // With a config dir codeg can use there is nothing to add.
        temp_env::with_var_unset(CONFIG_DIR_VAR, || {
            assert_eq!(
                ExpertsError::UnsupportedAgent(AgentType::ClaudeCode).to_string(),
                "agent does not support skills: ClaudeCode"
            );
        });
    }

    // 2. The other side first, and only for what is codeg's.

    #[tokio::test]
    async fn disabling_ui_render_clears_the_other_side_before_the_dir_the_launch_reads() {
        use crate::commands::generative_ui::{generative_ui_apply_links, SKILL_ID};
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let enabled = generative_ui_apply_links(enable(SKILL_ID))
                .await
                .expect("enable");
            assert!(enabled[0].ok, "{enabled:?}");
            let central = central_experts_dir().join(SKILL_ID);
            let relay = home.path().join(".claudr/skills").join(SKILL_ID);
            // Enabled back when the launch was the official CLI.
            let official_dir = home.path().join(".claude/skills");
            link(&central_experts_dir(), &official_dir, SKILL_ID);
            let official = official_dir.join(SKILL_ID);
            let Some(locked) = ReadOnlyDir::lock(
                &official_dir,
                "disabling_ui_render_clears_the_other_side_before_the_dir_the_launch_reads",
            ) else {
                return;
            };

            let disabled = generative_ui_apply_links(disable(SKILL_ID))
                .await
                .expect("disable");
            drop(locked);

            assert!(!disabled[0].ok, "{disabled:?}");
            assert!(
                disabled[0]
                    .error
                    .as_deref()
                    .is_some_and(|error| error.contains(official.to_str().unwrap())),
                "names the link it could not remove: {disabled:?}"
            );
            // Still enabled on both sides: had the relay's link gone first,
            // the next carry-over would bring it back from the official dir.
            assert!(is_link_to(&official, &central));
            assert!(is_link_to(&relay, &central));
        })
        .await;
    }

    #[tokio::test]
    async fn deleting_the_users_own_directory_leaves_the_other_side_alone() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let central = central_experts_dir().join("brainstorming");
            // Enabled back on the official CLI; on the relay the same name is
            // a skill the user wrote.
            let official_dir = home.path().join(".claude/skills");
            link(&central_experts_dir(), &official_dir, "brainstorming");
            let own = home.path().join(".claudr/skills/brainstorming");
            fs::create_dir_all(&own).unwrap();
            fs::write(own.join("SKILL.md"), SKILL_BODY).unwrap();

            acp_delete_agent_skill(
                AgentType::ClaudeCode,
                AgentSkillScope::Global,
                "brainstorming".into(),
                None,
                None,
            )
            .await
            .expect("delete");

            assert!(gone(&own), "what was asked for");
            assert!(
                is_link_to(&official_dir.join("brainstorming"), &central),
                "a directory of the user's own is not codeg's link: nothing \
                 follows from deleting it for the other config dir"
            );
        })
        .await;
    }

    // 3. The other side that cannot be cleared is an error everywhere.

    #[tokio::test]
    async fn deleting_on_the_skills_page_fails_when_the_other_side_cannot_be_cleared() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            let (official, relay) = linked_on_both_sides(home.path(), "brainstorming");
            let Some(locked) = ReadOnlyDir::lock(
                &home.path().join(".claude/skills"),
                "deleting_on_the_skills_page_fails_when_the_other_side_cannot_be_cleared",
            ) else {
                return;
            };

            let deleted = acp_delete_agent_skill(
                AgentType::ClaudeCode,
                AgentSkillScope::Global,
                "brainstorming".into(),
                None,
                None,
            )
            .await;
            drop(locked);

            let message = deleted
                .expect_err("the delete must not report success")
                .to_string();
            assert!(
                message.contains(official.to_str().unwrap()),
                "names the link it could not remove: {message}"
            );
            let central = central_experts_dir().join("brainstorming");
            assert!(is_link_to(&official, &central));
            assert!(is_link_to(&relay, &central));
        })
        .await;
    }

    #[tokio::test]
    async fn uninstalling_officecli_fails_when_the_other_side_cannot_be_cleared() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let id = crate::commands::office_tools::bundled_skill_ids().remove(0);
            let (official, _relay) = linked_on_both_sides(home.path(), &id);
            let Some(locked) = ReadOnlyDir::lock(
                &home.path().join(".claude/skills"),
                "uninstalling_officecli_fails_when_the_other_side_cannot_be_cleared",
            ) else {
                return;
            };

            let uninstalled = crate::commands::office_tools::officecli_uninstall().await;
            drop(locked);

            let message = uninstalled
                .expect_err("the uninstall must not report success")
                .to_string();
            assert!(
                message.contains(official.to_str().unwrap()),
                "names the link it could not remove: {message}"
            );
        })
        .await;
    }

    // ─── The "Mine" tab's listing, and making a new skill ───────────────

    use crate::acp::types::AgentOwnSkills;
    use crate::commands::acp::{acp_create_agent_skill, acp_list_own_skills};
    use crate::commands::custom_skills::{
        custom_duplicate_skill, custom_list, custom_read_skill, custom_save_skill,
    };

    fn put_skill(dir: &Path, id: &str) {
        fs::create_dir_all(dir.join(id)).unwrap();
        fs::write(dir.join(id).join("SKILL.md"), SKILL_BODY).unwrap();
    }

    fn ids_of(rows: &[AgentOwnSkills], agent: AgentType, workspace: Option<&str>) -> Vec<String> {
        rows.iter()
            .filter(|r| r.agent_type == agent && r.workspace_path.as_deref() == workspace)
            .flat_map(|r| r.skills.iter().map(|s| s.id.clone()))
            .collect()
    }

    #[tokio::test]
    async fn own_skills_are_the_agents_and_the_folders_and_nothing_of_codegs() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            // codeg's: a built-in and one the user made, both linked in.
            experts_link_to_agent("brainstorming".into(), AgentType::ClaudeCode)
                .await
                .expect("link");
            custom_create_skill("weekly".into(), SKILL_BODY.into())
                .await
                .expect("create");
            custom_apply_links(vec![LinkOp {
                expert_id: "weekly".into(),
                agent_type: AgentType::ClaudeCode,
                enable: true,
            }])
            .await
            .expect("apply");
            // The agent's own, and a folder's.
            put_skill(&home.path().join(".claudr/skills"), "release-notes");
            let folder = home.path().join("repo");
            put_skill(&folder.join(".claude/skills"), "in-repo");
            let empty = home.path().join("empty");
            fs::create_dir_all(&empty).unwrap();
            let (folder, empty) = (
                folder.to_string_lossy().into_owned(),
                empty.to_string_lossy().into_owned(),
            );

            let rows = acp_list_own_skills(vec![folder.clone(), empty.clone(), "  ".into()])
                .await
                .expect("list");

            assert_eq!(
                ids_of(&rows, AgentType::ClaudeCode, None),
                vec!["release-notes".to_string()]
            );
            assert_eq!(
                ids_of(&rows, AgentType::ClaudeCode, Some(&folder)),
                vec!["in-repo".to_string()]
            );
            assert!(
                rows.iter()
                    .all(|r| r.workspace_path.as_deref() != Some(&empty)),
                "a folder with no skills is left out"
            );
            assert!(rows.iter().all(|r| r.error.is_none()), "{rows:?}");
            assert!(rows.iter().flat_map(|r| &r.skills).all(|s| !s.managed));
            let own = rows
                .iter()
                .flat_map(|r| &r.skills)
                .find(|s| s.id == "in-repo")
                .unwrap();
            assert_eq!(own.origin, AgentSkillOrigin::Folder);
        })
        .await;
    }

    #[tokio::test]
    async fn a_place_that_cannot_be_read_says_so_and_leaves_the_rest_listed() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            put_skill(&home.path().join(".claudr/skills"), "release-notes");
            // Not a directory: it exists and cannot be listed, for root too.
            let folder = home.path().join("repo");
            fs::create_dir_all(folder.join(".claude")).unwrap();
            fs::write(folder.join(".claude/skills"), "a file").unwrap();
            let folder = folder.to_string_lossy().into_owned();

            let rows = acp_list_own_skills(vec![folder.clone()])
                .await
                .expect("list");

            assert_eq!(
                ids_of(&rows, AgentType::ClaudeCode, None),
                vec!["release-notes".to_string()]
            );
            let broken = rows
                .iter()
                .find(|r| {
                    r.agent_type == AgentType::ClaudeCode
                        && r.workspace_path.as_deref() == Some(&folder)
                })
                .expect("the unreadable place is reported");
            assert!(broken.skills.is_empty());
            let error = broken.error.as_deref().unwrap();
            assert!(error.contains(".claude/skills"), "{error}");
        })
        .await;
    }

    #[tokio::test]
    async fn a_new_skill_never_writes_over_what_has_its_name() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            let folder = home.path().join("repo");
            let skills = folder.join(".claude/skills");
            put_skill(&skills, "taken");
            fs::create_dir_all(skills.join("just-a-folder")).unwrap();
            let outside = home.path().join("outside");
            std::os::unix::fs::symlink(&outside, skills.join("dangling")).unwrap();
            let workspace = folder.to_string_lossy().into_owned();
            let create = |id: &str| {
                acp_create_agent_skill(
                    AgentType::ClaudeCode,
                    AgentSkillScope::Project,
                    id.into(),
                    "new".into(),
                    Some(workspace.clone()),
                    Some(AgentSkillLayout::SkillDirectory),
                )
            };

            for id in ["taken", "just-a-folder", "dangling"] {
                let refused = create(id).await.expect_err(id).to_string();
                assert!(
                    refused.contains(&format!("a skill with id '{id}' already exists")),
                    "{refused}"
                );
            }
            assert_eq!(
                fs::read_to_string(skills.join("taken/SKILL.md")).unwrap(),
                SKILL_BODY
            );
            assert!(!outside.exists(), "nothing written through the link");
            assert!(!skills.join("just-a-folder/SKILL.md").exists());

            let made = create("fresh").await.expect("create");
            assert_eq!(Path::new(&made.path), skills.join("fresh"));
            assert_eq!(
                fs::read_to_string(skills.join("fresh/SKILL.md")).unwrap(),
                "new"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn a_copy_of_a_built_in_is_the_users_and_outlives_a_restart() {
        let home = tempfile::tempdir().unwrap();
        on_the_relay(home.path(), || async {
            ensure_central_experts_installed().await;
            custom_duplicate_skill("brainstorming".into(), "my-brainstorming".into())
                .await
                .expect("copy a built-in");
            custom_save_skill("my-brainstorming".into(), "changed".into(), None, None)
                .await
                .expect("the copy can be edited");
            // The built-in itself cannot.
            custom_save_skill("brainstorming".into(), "changed".into(), None, None)
                .await
                .expect_err("a built-in is read-only here");
            // One changed behind codeg's back is moved aside at startup.
            fs::write(
                central_experts_dir().join("brainstorming/SKILL.md"),
                "hand edited",
            )
            .unwrap();

            ensure_central_experts_installed().await;

            assert_eq!(
                custom_read_skill("my-brainstorming".into()).await.unwrap(),
                "changed"
            );
            let listed = custom_list().await.unwrap();
            let copy = listed.iter().find(|s| s.id == "my-brainstorming").unwrap();
            assert_eq!(copy.backup_of, None);
            let backup = listed
                .iter()
                .find(|s| s.backup_of.is_some())
                .expect("the moved-aside copy is listed");
            assert_eq!(backup.backup_of.as_deref(), Some("brainstorming"));
            assert_eq!(
                custom_read_skill(backup.id.clone()).await.unwrap(),
                "hand edited"
            );
            assert_eq!(
                serde_json::to_value(backup).unwrap()["backupOf"],
                "brainstorming"
            );
        })
        .await;
    }
}
