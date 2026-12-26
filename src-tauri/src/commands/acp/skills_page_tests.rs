//! The Skills page against what is really on disk: a page left open while
//! something else moves the files under it, two windows at once, links that
//! lead nowhere.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier};

use super::*;
use crate::app_error::{AppCommandError, AppErrorCode};
use crate::commands::custom_skills::{
    custom_apply_links, custom_create_skill, custom_delete_skills, custom_save_skill,
};
use crate::commands::experts::{
    central_experts_dir, experts_apply_links, experts_list_all_install_statuses, ExpertLinkState,
    LinkOp, LinkOpResult,
};
use crate::commands::office_tools::officecli_skill_apply_links;
use crate::commands::science::science_apply_links;

const BODY: &str = "---\nname: x\ndescription: d\n---\nbody\n";

/// A throwaway home, with none of the variables that would lead an agent's
/// skill directory out of it.
async fn at_home<F, Fut>(body: F)
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let tmp = tempfile::tempdir().unwrap();
    // The system's temp directory can itself be behind a link.
    let home = fs::canonicalize(tmp.path()).unwrap();
    let run = body(home.clone());
    temp_env::async_with_vars(
        [
            ("HOME", Some(home.as_os_str())),
            ("CLAUDE_CONFIG_DIR", None),
            ("CODEX_HOME", None),
            ("GEMINI_CLI_HOME", None),
        ],
        run,
    )
    .await
}

fn put(dir: &Path, id: &str, content: &str) -> PathBuf {
    let skill = dir.join(id);
    fs::create_dir_all(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), content).unwrap();
    skill
}

fn held(skill: &Path) -> Option<String> {
    fs::read_to_string(skill.join("SKILL.md")).ok()
}

fn is_there(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// What `agent`'s row for the skill at `path` was when the page was loaded.
async fn listed(agent: AgentType, path: &Path) -> AgentSkillItem {
    acp_list_own_skills(Vec::new())
        .await
        .unwrap()
        .into_iter()
        .filter(|place| place.agent_type == agent)
        .flat_map(|place| place.skills)
        .find(|skill| Path::new(&skill.path) == path)
        .expect("listed")
}

fn the_one(item: &AgentSkillItem, content: Option<&str>) -> Option<ExpectedSkill> {
    Some(ExpectedSkill {
        path: item.path.clone(),
        real_path: Some(item.real_path.clone()),
        content: content.map(str::to_string),
        anyway: None,
    })
}

/// The save the page sends once the user was asked and said yes.
fn meant(expect: Option<ExpectedSkill>, anyway: SaveAnyway) -> Option<ExpectedSkill> {
    expect.map(|expect| ExpectedSkill {
        anyway: Some(anyway),
        ..expect
    })
}

const NOTHING: SaveAnyway = SaveAnyway {
    changed: false,
    unreadable: false,
    empty: false,
};
const CHANGED: SaveAnyway = SaveAnyway {
    changed: true,
    ..NOTHING
};
const UNREADABLE: SaveAnyway = SaveAnyway {
    unreadable: true,
    ..CHANGED
};
const EMPTY: SaveAnyway = SaveAnyway {
    empty: true,
    ..NOTHING
};

async fn save(
    agent: AgentType,
    id: &str,
    content: &str,
    expect: Option<ExpectedSkill>,
) -> Result<AgentSkillItem, AcpError> {
    acp_save_agent_skill(
        agent,
        AgentSkillScope::Global,
        id.into(),
        content.into(),
        None,
        Some(AgentSkillLayout::SkillDirectory),
        expect,
    )
    .await
}

async fn delete(agent: AgentType, id: &str, expect: Option<ExpectedSkill>) -> Result<(), AcpError> {
    acp_delete_agent_skill(agent, AgentSkillScope::Global, id.into(), None, expect).await
}

async fn read(
    agent: AgentType,
    id: &str,
    expect: Option<ExpectedSkill>,
) -> Result<AgentSkillContent, AcpError> {
    acp_read_agent_skill(agent, AgentSkillScope::Global, id.into(), None, expect).await
}

fn code_of(err: AcpError) -> AppErrorCode {
    AppCommandError::from(err).code
}

// ─── Two skills of one name ─────────────────────────────────────────────

#[tokio::test]
async fn the_skill_the_page_showed_is_gone_and_its_namesake_is_left_alone() {
    at_home(|home| async move {
        // Gemini reads both directories.
        let mine = put(&home.join(".gemini/skills"), "dup", "gemini's");
        let shared = put(&home.join(".agents/skills"), "dup", "shared");
        let row = listed(AgentType::Gemini, &mine).await;
        fs::remove_dir_all(&mine).unwrap();

        let expect = the_one(&row, Some("gemini's"));
        let refused = save(AgentType::Gemini, "dup", "edited", expect.clone())
            .await
            .expect_err("nothing to save over");
        assert!(matches!(refused, AcpError::SkillGone(_)), "{refused:?}");
        assert_eq!(code_of(refused), AppErrorCode::NotFound);
        let refused = delete(AgentType::Gemini, "dup", expect.clone())
            .await
            .expect_err("nothing to delete");
        assert!(matches!(refused, AcpError::SkillGone(_)), "{refused:?}");
        let refused = read(AgentType::Gemini, "dup", expect)
            .await
            .expect_err("nothing to read");
        assert!(matches!(refused, AcpError::SkillGone(_)), "{refused:?}");

        assert_eq!(held(&shared).as_deref(), Some("shared"));
        assert!(!is_there(&mine), "not made again either");

        // A client that does not say which one it means gets the first of that
        // name, as it always has.
        let first = read(AgentType::Gemini, "dup", None).await.unwrap();
        assert_eq!(first.content, "shared");
        save(AgentType::Gemini, "dup", "from an older client", None)
            .await
            .unwrap();
        assert_eq!(held(&shared).as_deref(), Some("from an older client"));
    })
    .await;
}

#[tokio::test]
async fn a_nearer_namesake_made_since_does_not_take_the_save_or_the_delete() {
    at_home(|home| async move {
        let shared = put(&home.join(".agents/skills"), "dup", "shared");
        let row = listed(AgentType::Codex, &shared).await;
        // Codex looks here first.
        let nearer = put(&home.join(".codex/skills"), "dup", "nearer");

        let expect = the_one(&row, Some("shared"));
        assert_eq!(
            read(AgentType::Codex, "dup", expect.clone())
                .await
                .unwrap()
                .content,
            "shared"
        );
        let saved = save(AgentType::Codex, "dup", "edited", expect)
            .await
            .expect("save");
        assert_eq!(Path::new(&saved.path), shared);
        assert_eq!(held(&shared).as_deref(), Some("edited"));
        assert_eq!(held(&nearer).as_deref(), Some("nearer"));

        delete(AgentType::Codex, "dup", the_one(&row, None))
            .await
            .expect("delete");
        assert!(!is_there(&shared));
        assert_eq!(held(&nearer).as_deref(), Some("nearer"));
    })
    .await;
}

#[tokio::test]
async fn a_link_that_leads_somewhere_else_by_now_is_not_the_one_the_page_showed() {
    at_home(|home| async move {
        let store = home.join("store");
        let (first, second) = (
            put(&store, "first", "first"),
            put(&store, "second", "second"),
        );
        let link = home.join(".claude/skills/linked");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(&first, &link).unwrap();
        let row = listed(AgentType::ClaudeCode, &link).await;
        assert_eq!(Path::new(&row.real_path), first);

        fs::remove_file(&link).unwrap();
        symlink(&second, &link).unwrap();
        let refused = save(AgentType::ClaudeCode, "linked", "x", the_one(&row, None)).await;
        assert!(
            matches!(refused, Err(AcpError::SkillGone(_))),
            "{refused:?}"
        );
        assert_eq!(held(&second).as_deref(), Some("second"));

        // The page said "a link": a real folder put there since is not removed.
        fs::remove_file(&link).unwrap();
        put(link.parent().unwrap(), "linked", "a real one");
        let refused = delete(AgentType::ClaudeCode, "linked", the_one(&row, None)).await;
        assert!(
            matches!(refused, Err(AcpError::SkillGone(_))),
            "{refused:?}"
        );
        assert_eq!(held(&link).as_deref(), Some("a real one"));
    })
    .await;
}

#[tokio::test]
async fn a_path_outside_the_agents_own_directories_is_refused() {
    at_home(|home| async move {
        let mine = put(&home.join(".gemini/skills"), "dup", "gemini's");
        let outside = put(&home.join("elsewhere"), "dup", "not a skill directory");
        let mut row = listed(AgentType::Gemini, &mine).await;
        row.path = outside.to_string_lossy().into_owned();
        row.real_path = row.path.clone();

        let refused = delete(AgentType::Gemini, "dup", the_one(&row, None)).await;
        assert!(
            matches!(refused, Err(AcpError::SkillGone(_))),
            "{refused:?}"
        );
        let refused = save(AgentType::Gemini, "dup", "x", the_one(&row, None)).await;
        assert!(
            matches!(refused, Err(AcpError::SkillGone(_))),
            "{refused:?}"
        );
        assert_eq!(held(&outside).as_deref(), Some("not a skill directory"));
        assert_eq!(held(&mine).as_deref(), Some("gemini's"));

        // In the right directory, but another skill than the one named.
        let other = put(&home.join(".gemini/skills"), "other", "another skill");
        let row = listed(AgentType::Gemini, &other).await;
        let refused = delete(AgentType::Gemini, "dup", the_one(&row, None)).await;
        assert!(
            matches!(refused, Err(AcpError::SkillGone(_))),
            "{refused:?}"
        );
        assert_eq!(held(&other).as_deref(), Some("another skill"));
        assert_eq!(held(&mine).as_deref(), Some("gemini's"));
    })
    .await;
}

#[tokio::test]
async fn a_single_file_skill_is_told_from_a_folder_of_the_same_name() {
    at_home(|home| async move {
        let dir = home.join(".codex/skills");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("flat.md");
        fs::write(&file, "in one file").unwrap();
        let row = listed(AgentType::Codex, &file).await;
        // By name the folder would win from now on.
        let folder = put(&dir, "flat", "a folder");

        save(
            AgentType::Codex,
            "flat",
            "edited",
            the_one(&row, Some("in one file")),
        )
        .await
        .expect("save");
        assert_eq!(fs::read_to_string(&file).unwrap(), "edited");
        delete(AgentType::Codex, "flat", the_one(&row, None))
            .await
            .expect("delete");
        assert!(!is_there(&file));
        assert_eq!(held(&folder).as_deref(), Some("a folder"));
    })
    .await;
}

// ─── Two windows on one skill ───────────────────────────────────────────

#[tokio::test]
async fn a_save_over_someone_elses_save_is_refused_until_it_is_meant() {
    at_home(|home| async move {
        // An agent's own, and one in the central store: the same rules.
        let own = put(&home.join(".claude/skills"), "own", BODY);
        let row = listed(AgentType::ClaudeCode, &own).await;
        custom_create_skill("kept".into(), BODY.into())
            .await
            .unwrap();
        let kept = central_experts_dir().join("kept");
        for skill in [&own, &kept] {
            fs::write(skill.join("SKILL.md"), "the other window's").unwrap();
        }

        let refused = save(
            AgentType::ClaudeCode,
            "own",
            "mine",
            the_one(&row, Some(BODY)),
        )
        .await
        .expect_err("changed since");
        let text = refused.to_string();
        assert!(text.starts_with("this skill was changed since"), "{text}");
        assert_eq!(code_of(refused), AppErrorCode::AlreadyExists);
        let refused = custom_save_skill("kept".into(), "mine".into(), Some(BODY.into()), None)
            .await
            .expect_err("changed since");
        let text = refused.to_string();
        assert!(text.starts_with("this skill was changed since"), "{text}");
        for skill in [&own, &kept] {
            assert_eq!(held(skill).as_deref(), Some("the other window's"));
        }

        // The user was asked, and means it.
        save(
            AgentType::ClaudeCode,
            "own",
            "mine",
            meant(the_one(&row, Some(BODY)), CHANGED),
        )
        .await
        .expect("save anyway");
        custom_save_skill(
            "kept".into(),
            "mine".into(),
            Some(BODY.into()),
            Some(CHANGED),
        )
        .await
        .expect("save anyway");
        for skill in [&own, &kept] {
            assert_eq!(held(skill).as_deref(), Some("mine"));
        }
        // And from there on, what was just saved is what was opened.
        save(
            AgentType::ClaudeCode,
            "own",
            "more",
            the_one(&row, Some("mine")),
        )
        .await
        .expect("nobody else in between");
        custom_save_skill("kept".into(), "more".into(), Some("mine".into()), None)
            .await
            .expect("nobody else in between");
    })
    .await;
}

/// Saved elsewhere as GBK or UTF-16, the skill cannot be shown to the user; what
/// they agree to is to write over that, not over something readable that took
/// its place while they were asked.
#[tokio::test]
async fn a_yes_to_writing_over_an_unreadable_skill_is_only_for_that() {
    at_home(|home| async move {
        let own = put(&home.join(".claude/skills"), "own", BODY);
        let row = listed(AgentType::ClaudeCode, &own).await;
        custom_create_skill("kept".into(), BODY.into())
            .await
            .unwrap();
        let kept = central_experts_dir().join("kept");
        let save_both = |anyway| {
            let expect = meant(the_one(&row, Some(BODY)), anyway);
            async move {
                let own = save(AgentType::ClaudeCode, "own", "mine", expect).await;
                let kept = custom_save_skill(
                    "kept".into(),
                    "mine".into(),
                    Some(BODY.into()),
                    Some(anyway),
                )
                .await;
                (own.map(drop), kept.map(drop))
            }
        };

        let gbk: &[u8] = b"name: x\n\xd6\xd0\xce\xc4\n";
        let utf16: &[u8] = b"\xff\xfen\0a\0m\0e\0";
        for bytes in [gbk, utf16] {
            for skill in [&own, &kept] {
                fs::write(skill.join("SKILL.md"), bytes).unwrap();
            }
            // Not asked yet: a change like any other.
            let (first, second) = save_both(NOTHING).await;
            let first = first.expect_err("changed since").to_string();
            assert!(first.starts_with("this skill was changed since"), "{first}");
            let second = second.expect_err("changed since").to_string();
            assert!(
                second.starts_with("this skill was changed since"),
                "{second}"
            );
            for skill in [&own, &kept] {
                assert_eq!(fs::read(skill.join("SKILL.md")).unwrap(), bytes);
            }

            let (first, second) = save_both(UNREADABLE).await;
            first.expect("save anyway");
            second.expect("save anyway");
            for skill in [&own, &kept] {
                assert_eq!(held(skill).as_deref(), Some("mine"));
            }
        }

        // Put right again while the user was asked: they have not seen this one.
        for skill in [&own, &kept] {
            fs::write(skill.join("SKILL.md"), "the other window's").unwrap();
        }
        let (first, second) = save_both(UNREADABLE).await;
        first.expect_err("changed again");
        second.expect_err("changed again");
        for skill in [&own, &kept] {
            assert_eq!(held(skill).as_deref(), Some("the other window's"));
        }
    })
    .await;
}

#[tokio::test]
async fn a_skill_deleted_in_the_other_window_is_not_made_again_by_a_save() {
    at_home(|home| async move {
        let own = put(&home.join(".claude/skills"), "own", BODY);
        let row = listed(AgentType::ClaudeCode, &own).await;
        custom_create_skill("kept".into(), BODY.into())
            .await
            .unwrap();
        let kept = central_experts_dir().join("kept");
        fs::remove_dir_all(&own).unwrap();
        custom_delete_skills(vec!["kept".into()]).await.unwrap();

        // "Save anyway" does not bring back a deleted skill either, nor does a
        // client that does not say what it opened.
        for (opened, anyway) in [
            (Some(BODY), SaveAnyway::default()),
            (Some(BODY), CHANGED),
            (None, SaveAnyway::default()),
        ] {
            let expect = meant(the_one(&row, opened), anyway);
            let refused = save(AgentType::ClaudeCode, "own", "mine", expect).await;
            assert!(
                matches!(refused, Err(AcpError::SkillGone(_))),
                "{refused:?}"
            );
            let opened = opened.map(str::to_string);
            custom_save_skill("kept".into(), "mine".into(), opened, Some(anyway))
                .await
                .expect_err("gone");
        }
        assert!(!is_there(&own));
        assert!(!is_there(&kept));
    })
    .await;
}

/// An editor that had not read the skill yet once saved the nothing it showed.
#[tokio::test]
async fn a_save_that_leaves_nothing_is_refused_until_it_is_meant() {
    at_home(|home| async move {
        let own = put(&home.join(".claude/skills"), "own", BODY);
        let row = listed(AgentType::ClaudeCode, &own).await;
        custom_create_skill("kept".into(), BODY.into())
            .await
            .unwrap();
        let kept = central_experts_dir().join("kept");
        let save_both = |content: &'static str, opened: Option<&'static str>, anyway| {
            let expect = meant(the_one(&row, opened), anyway);
            async move {
                let own = save(AgentType::ClaudeCode, "own", content, expect).await;
                let opened = opened.map(str::to_string);
                let kept =
                    custom_save_skill("kept".into(), content.into(), opened, Some(anyway)).await;
                (own.map(drop), kept.map(drop))
            }
        };

        // Everything deleted in the editor; an editor that never read the file,
        // even with "save anyway" pressed for another reason.
        for (content, opened, anyway) in [
            ("", BODY, SaveAnyway::default()),
            (" \n", BODY, SaveAnyway::default()),
            ("", "", CHANGED),
        ] {
            let (first, second) = save_both(content, Some(opened), anyway).await;
            let first = first.expect_err("not meant");
            let wording = "this save would leave the skill empty: ";
            assert!(first.to_string().starts_with(wording), "{first}");
            assert_eq!(code_of(first), AppErrorCode::AlreadyExists);
            let second = second.expect_err("not meant");
            assert!(second.to_string().starts_with(wording), "{second}");
            let second = AppCommandError::from(second);
            assert_eq!(second.code, AppErrorCode::AlreadyExists);
            for skill in [&own, &kept] {
                assert_eq!(held(skill).as_deref(), Some(BODY));
            }
        }

        // Asked and meant; still not over what someone else wrote.
        let (first, second) = save_both("", Some("older"), EMPTY).await;
        assert!(matches!(first, Err(AcpError::SkillChanged(_))), "{first:?}");
        assert!(second.is_err());
        let (first, second) = save_both("", Some(BODY), EMPTY).await;
        first.expect("meant");
        second.expect("meant");
        for skill in [&own, &kept] {
            assert_eq!(held(skill).as_deref(), Some(""));
        }
        // Nothing to lose, nothing to ask.
        let (first, second) = save_both("\n", Some(""), SaveAnyway::default()).await;
        first.expect("was empty");
        second.expect("was empty");

        // An older client is not asked anything.
        for skill in [&own, &kept] {
            fs::write(skill.join("SKILL.md"), BODY).unwrap();
        }
        let (first, second) = save_both("", None, SaveAnyway::default()).await;
        first.expect("as before");
        second.expect("as before");
        for skill in [&own, &kept] {
            assert_eq!(held(skill).as_deref(), Some(""));
        }
    })
    .await;
}

#[test]
fn two_windows_making_the_same_skill_never_both_succeed() {
    let folder = tempfile::tempdir().unwrap();
    let workspace = folder.path().to_string_lossy().into_owned();
    // Both forms a new skill can take.
    for (agent, layout) in [
        (AgentType::ClaudeCode, AgentSkillLayout::SkillDirectory),
        (AgentType::Codex, AgentSkillLayout::MarkdownFile),
    ] {
        for round in 0..150 {
            let id = format!("race-{round}");
            let start = Arc::new(Barrier::new(2));
            let made: Vec<_> = ["one", "two"]
                .map(|who| {
                    let (start, id, workspace) = (start.clone(), id.clone(), workspace.clone());
                    std::thread::spawn(move || {
                        let runtime = tokio::runtime::Builder::new_current_thread()
                            .build()
                            .unwrap();
                        start.wait();
                        runtime
                            .block_on(acp_create_agent_skill(
                                agent,
                                AgentSkillScope::Project,
                                id,
                                who.into(),
                                Some(workspace),
                                Some(layout),
                            ))
                            .map(|item| (who, item.path))
                    })
                })
                .into_iter()
                .map(|thread| thread.join().unwrap())
                .collect();
            let won: Vec<_> = made.iter().filter_map(|made| made.as_ref().ok()).collect();
            assert_eq!(won.len(), 1, "{agent:?} {id}: {made:?}");
            let (who, path) = won[0];
            let path = skill_content_path(layout, Path::new(path));
            assert_eq!(&fs::read_to_string(path).unwrap(), who);
        }
    }
}

#[test]
fn two_windows_saving_at_the_same_moment_never_both_succeed() {
    let folder = tempfile::tempdir().unwrap();
    let folder = fs::canonicalize(folder.path()).unwrap();
    let workspace = folder.to_string_lossy().into_owned();
    for round in 0..150 {
        let id = format!("race-{round}");
        let skill = put(&folder.join(".claude/skills"), &id, BODY);
        let expect = ExpectedSkill {
            path: skill.to_string_lossy().into_owned(),
            real_path: None,
            content: Some(BODY.into()),
            anyway: None,
        };
        let start = Arc::new(Barrier::new(2));
        let saved: Vec<_> = ["one", "two"]
            .map(|who| {
                let (start, id) = (start.clone(), id.clone());
                let (workspace, expect) = (workspace.clone(), expect.clone());
                std::thread::spawn(move || {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .build()
                        .unwrap();
                    start.wait();
                    runtime
                        .block_on(acp_save_agent_skill(
                            AgentType::ClaudeCode,
                            AgentSkillScope::Project,
                            id,
                            who.into(),
                            Some(workspace),
                            None,
                            Some(expect),
                        ))
                        .map(|_| who)
                })
            })
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        let won: Vec<_> = saved
            .iter()
            .filter_map(|saved| saved.as_ref().ok())
            .collect();
        assert_eq!(won.len(), 1, "{id}: {saved:?}");
        assert_eq!(held(&skill).as_deref(), Some(*won[0]));
    }
}

#[test]
fn a_file_that_vanished_is_not_written_anew() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("SKILL.md");
    for opened in [Some(BODY), None] {
        let missing = overwrite_skill_file(&file, "mine", opened, SaveAnyway::default())
            .expect_err("nothing there");
        assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
        assert!(!is_there(&file));
    }
}

// ─── One skill seen through several paths ───────────────────────────────

#[tokio::test]
async fn every_way_to_one_skill_says_where_it_really_is() {
    at_home(|home| async move {
        let shared = put(&home.join(".agents/skills"), "one", BODY);
        // OpenClaw's whole directory is the shared one.
        fs::create_dir_all(home.join(".openclaw")).unwrap();
        symlink(home.join(".agents/skills"), home.join(".openclaw/skills")).unwrap();
        // Claude Code has a link to the skill alone.
        fs::create_dir_all(home.join(".claude/skills")).unwrap();
        let link = home.join(".claude/skills/one");
        symlink(&shared, &link).unwrap();

        let through_dir = listed(AgentType::OpenClaw, &home.join(".openclaw/skills/one")).await;
        let direct = listed(AgentType::Gemini, &shared).await;
        let linked = listed(AgentType::ClaudeCode, &link).await;

        for item in [&through_dir, &direct, &linked] {
            assert_eq!(Path::new(&item.real_path), shared, "{item:?}");
        }
        // One entry seen twice, and another entry leading to it.
        assert_eq!(Path::new(&through_dir.entry_path), shared);
        assert_eq!(Path::new(&direct.entry_path), shared);
        assert_eq!(Path::new(&linked.entry_path), link);

        // The page deletes by what it was shown, link in the way or not.
        delete(AgentType::OpenClaw, "one", the_one(&through_dir, None))
            .await
            .expect("delete");
        assert!(!is_there(&shared));
        assert!(is_there(&home.join(".openclaw/skills")));
    })
    .await;
}

// ─── Links that lead nowhere ────────────────────────────────────────────

type Applied = std::pin::Pin<Box<dyn std::future::Future<Output = LinkOpResult>>>;
type Apply = fn(LinkOp) -> Applied;

fn op(id: &str, enable: bool) -> LinkOp {
    LinkOp {
        expert_id: id.into(),
        agent_type: AgentType::ClaudeCode,
        enable,
    }
}

/// Every pack's enable and disable, one op at a time.
fn packs() -> Vec<(&'static str, Apply)> {
    vec![
        ("brainstorming", |op| {
            Box::pin(async { experts_apply_links(vec![op]).await.unwrap().remove(0) })
        }),
        ("scientific-brainstorming", |op| {
            Box::pin(async { science_apply_links(vec![op]).await.unwrap().remove(0) })
        }),
        ("officecli-xlsx", |op| {
            Box::pin(async {
                officecli_skill_apply_links(vec![op])
                    .await
                    .unwrap()
                    .remove(0)
            })
        }),
        ("my-own", |op| {
            Box::pin(async { custom_apply_links(vec![op]).await.unwrap().remove(0) })
        }),
    ]
}

#[tokio::test]
async fn a_dangling_link_of_the_users_own_is_never_replaced_or_removed() {
    at_home(|home| async move {
        let skills = home.join(".claude/skills");
        fs::create_dir_all(&skills).unwrap();
        let away = home.join("a-drive-not-mounted/skill");
        for (id, apply) in packs() {
            put(&central_experts_dir(), id, BODY);
            let link = skills.join(id);
            symlink(&away, &link).unwrap();

            let enabled = apply(op(id, true)).await;
            assert!(!enabled.ok, "{id}: {enabled:?}");
            let why = enabled.error.unwrap();
            assert!(why.contains("a different link already exists"), "{why}");
            apply(op(id, false)).await;
            assert_eq!(fs::read_link(&link).unwrap(), away, "{id}");
        }
        custom_delete_skills(vec!["my-own".into()]).await.unwrap();
        assert_eq!(fs::read_link(skills.join("my-own")).unwrap(), away);

        // The page is told it is somebody else's, not that it is codeg's to fix.
        let rows = experts_list_all_install_statuses().await.unwrap();
        let row = rows
            .iter()
            .find(|r| r.expert_id == "brainstorming" && r.agent_type == AgentType::ClaudeCode)
            .unwrap();
        assert_eq!(row.state, ExpertLinkState::LinkedElsewhere);
    })
    .await;
}

#[tokio::test]
async fn codegs_own_dangling_link_is_put_right_by_enabling_and_cleared_by_disabling() {
    at_home(|home| async move {
        let skills = home.join(".claude/skills");
        fs::create_dir_all(&skills).unwrap();
        for (id, apply) in packs() {
            let central = put(&central_experts_dir(), id, BODY);
            let link = skills.join(id);
            symlink(central_experts_dir().join("renamed-since"), &link).unwrap();

            let enabled = apply(op(id, true)).await;
            assert!(enabled.ok, "{id}: {enabled:?}");
            assert_eq!(fs::read_link(&link).unwrap(), central, "{id}");

            fs::remove_file(&link).unwrap();
            // The same place, written as a relative link.
            symlink("../../.codeg/skills/renamed-since", &link).unwrap();
            let disabled = apply(op(id, false)).await;
            assert!(disabled.ok, "{id}: {disabled:?}");
            assert!(!is_there(&link), "{id}");
        }
    })
    .await;
}

// ─── What the list says ─────────────────────────────────────────────────

#[tokio::test]
async fn an_agents_own_directory_comes_first_and_its_bundled_skills_are_read_only() {
    at_home(|home| async move {
        // Gemini reads both; its row is the one it would load.
        let native = put(&home.join(".gemini/skills"), "both", "gemini's");
        put(&home.join(".agents/skills"), "both", "shared");
        let bundled = put(&home.join(".codex/skills/.system"), "imagegen", BODY);

        let places = acp_list_own_skills(Vec::new()).await.unwrap();
        let skills = |agent| {
            places
                .iter()
                .filter(move |place| place.agent_type == agent)
                .flat_map(|place| &place.skills)
        };
        let gemini: Vec<&Path> = skills(AgentType::Gemini)
            .filter(|skill| skill.id == "both")
            .map(|skill| Path::new(&skill.path))
            .collect();
        assert_eq!(gemini, [native.as_path()]);

        let read_only: Vec<&Path> = skills(AgentType::Codex)
            .filter(|skill| skill.read_only)
            .map(|skill| Path::new(&skill.path))
            .collect();
        assert_eq!(read_only, [bundled.as_path()]);

        // Pointing right at it does not get around that.
        let row = listed(AgentType::Codex, &bundled).await;
        let refused = save(AgentType::Codex, "imagegen", "x", the_one(&row, None)).await;
        assert!(refused.is_err(), "{refused:?}");
        let refused = delete(AgentType::Codex, "imagegen", the_one(&row, None)).await;
        assert!(refused.is_err(), "{refused:?}");
        assert_eq!(held(&bundled).as_deref(), Some(BODY));
    })
    .await;
}

#[tokio::test]
async fn a_loose_file_of_the_new_skills_name_counts_as_taken() {
    at_home(|home| async move {
        // Claude Code does not list `<id>.md`, so only the look at that very
        // place can find it.
        let dir = home.join(".claude/skills");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("notes.md"), "the user's").unwrap();
        let refused = acp_create_agent_skill(
            AgentType::ClaudeCode,
            AgentSkillScope::Global,
            "notes".into(),
            BODY.into(),
            None,
            Some(AgentSkillLayout::SkillDirectory),
        )
        .await
        .expect_err("taken");
        assert!(refused.to_string().contains("already exists"), "{refused}");
        assert!(!is_there(&dir.join("notes")));
        assert_eq!(
            fs::read_to_string(dir.join("notes.md")).unwrap(),
            "the user's"
        );
    })
    .await;
}

/// Over the web too, "create" never turns into "save": the command and its
/// route are separate functions, and only the route's name says which it calls.
#[tokio::test]
async fn creating_over_the_web_never_replaces_the_one_already_there() {
    use crate::web::handlers::acp as web;
    at_home(|home| async move {
        let dir = home.join(".claude/skills");
        put(&dir, "notes", "the user's");
        let create = |id: &str| {
            web::acp_create_agent_skill(axum::Json(web::AcpSaveAgentSkillParams {
                agent_type: AgentType::ClaudeCode,
                scope: AgentSkillScope::Global,
                skill_id: id.into(),
                content: BODY.into(),
                workspace_path: None,
                layout: Some(AgentSkillLayout::SkillDirectory),
                expect: None,
            }))
        };
        assert!(create("notes").await.is_err());
        assert_eq!(held(&dir.join("notes")).as_deref(), Some("the user's"));
        assert!(create("fresh").await.is_ok());
        assert_eq!(held(&dir.join("fresh")).as_deref(), Some(BODY));
    })
    .await;
}

/// What the page says about the skill it means has to get through the web
/// interface: reads, saves and deletes that lose it on the way go back to
/// taking the first one of the name.
#[tokio::test]
async fn the_web_interface_passes_on_which_skill_is_meant() {
    use crate::web::handlers::{acp as web, custom_skills as web_custom};
    use axum::Json;
    use serde_json::{from_value, json};
    at_home(|home| async move {
        // Gemini reads both directories and takes its own first.
        let nearer = put(&home.join(".gemini/skills"), "dup", "gemini's");
        let shared = put(&home.join(".agents/skills"), "dup", "shared");
        let ask = |content: &str, expect: serde_json::Value| {
            json!({
                "agentType": "gemini",
                "scope": "global",
                "skillId": "dup",
                "content": content,
                "expect": expect,
            })
        };
        let read = |expect| web::acp_read_agent_skill(Json(from_value(ask("", expect)).unwrap()));
        let save = |content, expect| {
            web::acp_save_agent_skill(Json(from_value(ask(content, expect)).unwrap()))
        };
        let delete =
            |expect| web::acp_delete_agent_skill(Json(from_value(ask("", expect)).unwrap()));

        let Json(found) = read(json!({ "path": shared })).await.unwrap();
        assert_eq!(found.content, "shared");
        let stale = json!({ "path": shared, "content": "older" });
        let refused = save("mine", stale.clone()).await.expect_err("changed");
        assert_eq!(refused.code, AppErrorCode::AlreadyExists);
        // `null` is the same as leaving it out.
        let opened = json!({ "path": shared, "content": "shared", "anyway": null });
        let refused = save("", opened.clone()).await.expect_err("not meant");
        assert_eq!(refused.code, AppErrorCode::AlreadyExists);
        assert_eq!(held(&shared).as_deref(), Some("shared"));
        let _ = save("mine", opened).await.expect("save");
        assert_eq!(held(&shared).as_deref(), Some("mine"));
        let mut sure = stale;
        sure["anyway"] = json!({ "changed": true, "empty": true });
        let _ = save("", sure).await.expect("asked and meant");
        assert_eq!(held(&shared).as_deref(), Some(""));
        let _ = delete(json!({ "path": shared })).await.expect("delete");
        assert!(!is_there(&shared));
        assert_eq!(held(&nearer).as_deref(), Some("gemini's"));

        let kept = put(&central_experts_dir(), "kept", BODY);
        let save = |body| web_custom::custom_save_skill(Json(from_value(body).unwrap()));
        let refused = save(json!({ "id": "kept", "content": "mine", "opened": "older" })).await;
        assert_eq!(
            refused.expect_err("changed").code,
            AppErrorCode::AlreadyExists
        );
        assert_eq!(held(&kept).as_deref(), Some(BODY));
        let unread = json!({ "changed": true, "unreadable": true });
        let body = json!({ "id": "kept", "content": "mine", "opened": "older", "anyway": unread });
        let _ = save(body).await.expect_err("it can be read");
        assert_eq!(held(&kept).as_deref(), Some(BODY));
        let sure = json!({ "changed": true, "empty": true });
        let _ = save(json!({ "id": "kept", "content": "", "opened": "older", "anyway": sure }))
            .await
            .expect("asked and meant");
        assert_eq!(held(&kept).as_deref(), Some(""));
        // From a client that says neither.
        let _ = save(json!({ "id": "kept", "content": "as before" }))
            .await
            .expect("save");
        assert_eq!(held(&kept).as_deref(), Some("as before"));
    })
    .await;
}
