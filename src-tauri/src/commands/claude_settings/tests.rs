//! Every test runs in a home directory of its own with made-up files; none
//! starts Claude Code or `ccr`.

use super::*;
use crate::commands::acp::{build_session_runtime_env, fingerprint_config};
use crate::db::test_helpers::fresh_in_memory_db;
use serde_json::json;
use std::future::Future;

const RELAY_EXE: &str = ".claude-relay/bin/ccr";

struct Lab {
    home: PathBuf,
    db: AppDatabase,
}

/// Runs `test` with `HOME` at an empty directory and nothing else in the
/// environment that picks a directory.
async fn lab<F: Future<Output = ()>>(test: impl FnOnce(Lab) -> F) {
    let tmp = tempfile::tempdir().unwrap();
    // As the paths codeg shows them: macOS puts temp directories behind a link.
    let home = std::fs::canonicalize(tmp.path()).unwrap();
    let vars = [
        ("HOME", Some(home.clone().into_os_string())),
        ("CODEG_HOME", None),
        ("CLAUDE_CONFIG_DIR", None),
        ("CLAUDE_CODE_EXECUTABLE", None),
    ];
    let lab = Lab {
        home,
        db: fresh_in_memory_db().await,
    };
    temp_env::async_with_vars(vars, test(lab)).await;
}

fn env(pairs: &[(&str, &str)]) -> Env {
    pairs
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

impl Lab {
    fn write(&self, path: &str, text: &str) {
        let path = self.home.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn official(&self, doc: Value) {
        self.write(".claude/settings.json", &format!("{doc:#}\n"));
    }

    fn relay_file(&self, doc: Value) {
        self.write(".claudr/settings.json", &format!("{doc:#}\n"));
    }

    fn read(&self, path: &str) -> Value {
        serde_json::from_str(&std::fs::read_to_string(self.home.join(path)).unwrap()).unwrap()
    }

    /// CoTeam's record: what it writes for the account in use, and every name
    /// it wrote so far.
    fn record(&self, now: &[&str], ever: &[&str]) {
        self.write(
            ".cowork/codeg-env.json",
            &json!({
                "version": 1,
                "agents": { "claude_code": now },
                "owned": { "claude_code": ever },
            })
            .to_string(),
        );
    }

    fn relay(&self) -> Env {
        env(&[
            (
                "CLAUDE_CODE_EXECUTABLE",
                self.home.join(RELAY_EXE).to_str().unwrap(),
            ),
            (
                "CLAUDE_CONFIG_DIR",
                self.home.join(".claudr").to_str().unwrap(),
            ),
        ])
    }

    fn relay_with(&self, pairs: &[(&str, &str)]) -> Env {
        let mut all = self.relay();
        all.extend(env(pairs));
        all
    }

    async fn store(&self, env: &Env) {
        ensure_row(&self.db.conn).await.unwrap();
        let row = read_row(&self.db.conn).await.unwrap().unwrap();
        assert!(write_row_env(&self.db.conn, &row, env).await.unwrap());
    }

    async fn stored(&self) -> Env {
        let row = read_row(&self.db.conn).await.unwrap().unwrap();
        row_env(&row).unwrap()
    }

    async fn launch(&self) -> Env {
        build_session_runtime_env(
            &self.db,
            AgentType::ClaudeCode,
            None,
            &self.home.join("data"),
        )
        .await
        .unwrap()
    }

    async fn view(&self) -> ClaudeSettingsView {
        claude_settings_view_core(&self.db).await.unwrap()
    }

    async fn save(&self, save: ClaudeSettingsSave) -> Result<(), AppCommandError> {
        let config_file = Some(self.view().await.config_file.unwrap());
        claude_settings_save_core(
            &self.db,
            ClaudeSettingsSave {
                config_file,
                ..save
            },
        )
        .await
    }

    async fn change(&self, change: ClaudeEnvChange) -> Result<(), AppCommandError> {
        self.save(ClaudeSettingsSave {
            env: vec![change],
            ..Default::default()
        })
        .await
    }

    async fn patch(&self, patch: Value) -> Result<(), AppCommandError> {
        self.save(ClaudeSettingsSave {
            config_json: Some(patch.to_string()),
            ..Default::default()
        })
        .await
    }

    async fn notes(&self) -> Notes {
        read_notes(&self.db.conn).await.unwrap().unwrap()
    }

    /// The server's state on this lab's database, for its endpoints.
    fn server(&self) -> axum::Extension<std::sync::Arc<crate::app_state::AppState>> {
        let db = AppDatabase {
            conn: self.db.conn.clone(),
        };
        let state = crate::app_state::AppState::new_for_test(db, self.home.join("data"));
        axum::Extension(std::sync::Arc::new(state))
    }

    /// Runs `test` while nothing can be created in the folder `path`. `false`
    /// when the user running the tests can all the same (root).
    #[cfg(unix)]
    async fn read_only<F: Future<Output = ()>>(&self, path: &str, test: F) -> bool {
        use std::os::unix::fs::PermissionsExt;
        let path = self.home.join(path);
        let mode = |mode| std::fs::Permissions::from_mode(mode);
        std::fs::set_permissions(&path, mode(0o500)).unwrap();
        let refused = tempfile::NamedTempFile::new_in(&path).is_err();
        if refused {
            test.await;
        }
        std::fs::set_permissions(&path, mode(0o700)).unwrap();
        refused
    }

    fn backups(&self) -> Vec<PathBuf> {
        let Ok(dir) = std::fs::read_dir(self.home.join(".codeg/backups")) else {
            return Vec::new();
        };
        dir.map(|entry| entry.unwrap().path()).collect()
    }
}

fn set(name: &str, value: &str) -> ClaudeEnvChange {
    ClaudeEnvChange::Set {
        name: name.to_string(),
        value: value.to_string(),
    }
}

fn remove(name: &str) -> ClaudeEnvChange {
    ClaudeEnvChange::Remove {
        name: name.to_string(),
    }
}

fn row<'a>(view: &'a ClaudeSettingsView, name: &str) -> Option<&'a ClaudeEnvRow> {
    view.env.iter().find(|row| row.name == name)
}

/// Sorted: the view lists them as the file has them, and whether serde_json
/// keeps that order depends on the features of the build.
fn unused_paths(view: &ClaudeSettingsView) -> Vec<&str> {
    let mut paths: Vec<&str> = view.unused.iter().map(|u| u.path.as_str()).collect();
    paths.sort_unstable();
    paths
}

/// Where the listed `path` is wrong, and the kinds that would do; `None` when
/// it can be brought over.
fn problem_of(view: &ClaudeSettingsView, path: &str) -> Option<(String, Vec<ClaudeExpectedKind>)> {
    let unused = view.unused.iter().find(|unused| unused.path == path);
    let problem = unused.expect(path).problem.as_ref()?;
    let kinds = problem.expected.iter().map(|one| one.kind).collect();
    Some((problem.at.clone(), kinds))
}

/// `ccr-merge-shared-config.js`, as the launcher runs it before Claude Code:
/// the official file's hooks not yet in the relay's file (by command) are
/// appended in groups of their own, and its status line replaces the relay's.
fn ccr_start(lab: &Lab) {
    let read = |path: &str| -> Doc { read_doc(&lab.home.join(path)).unwrap().unwrap_or_default() };
    let (mut ours, official) = (read(".claudr/settings.json"), read(".claude/settings.json"));
    let events: Vec<String> = official
        .get("hooks")
        .and_then(Value::as_object)
        .map(|hooks| hooks.keys().cloned().collect())
        .unwrap_or_default();
    for event in events {
        let mut known: Vec<String> = hooks_of(&ours, &event)
            .iter()
            .filter_map(|(_, hook)| hook_command(hook).map(str::to_string))
            .collect();
        let groups = |doc: &Doc| -> Vec<Value> {
            let groups = doc.get("hooks").and_then(|hooks| hooks.get(&event));
            groups
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let mut merged = groups(&ours);
        for mut group in groups(&official) {
            let hooks = group["hooks"].as_array_mut().unwrap();
            hooks.retain(|hook| {
                hook_command(hook).is_some_and(|command| !known.iter().any(|k| k == command))
            });
            if hooks.is_empty() {
                continue;
            }
            known.extend(hooks.iter().filter_map(hook_command).map(str::to_string));
            merged.push(group);
        }
        let all = ours.entry("hooks").or_insert_with(|| json!({}));
        all[&event] = Value::Array(merged);
    }
    if let Some(line) = official.get("statusLine") {
        ours.insert("statusLine".into(), line.clone());
    }
    lab.relay_file(Value::Object(ours));
}

fn command_hook(command: &str) -> Value {
    json!({ "hooks": [{ "type": "command", "command": command }] })
}

// ─── Moving over ────────────────────────────────────────────────────────

#[tokio::test]
async fn a_relay_launch_keeps_its_values_when_the_official_env_moves_into_the_row() {
    lab(|lab| async move {
        lab.official(json!({
            "env": {
                "BOTH": "file", "SAME": "same", "FILE_ONLY": " padded ", "EMPTY": "",
                "ANTHROPIC_MODEL": "gateway-model",
                "ANTHROPIC_BASE_URL": "https://gateway.example",
                "ANTHROPIC_AUTH_TOKEN": "gateway-key",
                "CLAUDE_CONFIG_DIR": "/elsewhere",
            },
            "language": "Esperanto",
        }));
        let official = std::fs::read(lab.home.join(".claude/settings.json")).unwrap();
        lab.store(&lab.relay_with(&[
            ("BOTH", "row"),
            ("SAME", "same"),
            ("ROW_ONLY", "row"),
            ("EMPTY", "row"),
        ]))
        .await;

        let expected = lab.relay_with(&[
            ("BOTH", "file"),
            ("SAME", "same"),
            ("FILE_ONLY", "padded"),
            ("ROW_ONLY", "row"),
            ("EMPTY", "row"),
            ("ANTHROPIC_MODEL", "gateway-model"),
        ]);
        assert_eq!(lab.launch().await, expected);
        assert_eq!(lab.stored().await, expected);
        assert_eq!(
            std::fs::read(lab.home.join(".claude/settings.json")).unwrap(),
            official,
            "the official file is the terminal's"
        );

        // Moved once: what is written there later is not the relay's.
        lab.official(json!({ "env": { "BOTH": "later", "LATER": "x" } }));
        assert_eq!(lab.launch().await, expected);
        assert_eq!(lab.backups().len(), 1);
    })
    .await;
}

#[tokio::test]
async fn the_row_is_backed_up_for_its_owner_only_before_it_changes() {
    lab(|lab| async move {
        lab.official(json!({ "env": { "BOTH": "file" } }));
        let before = lab.relay_with(&[("BOTH", "row"), ("MY_API_KEY", "secret")]);
        lab.store(&before).await;
        lab.launch().await;

        let backups = lab.backups();
        assert_eq!(backups.len(), 1);
        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&backups[0]).unwrap()).unwrap();
        let env: Env = serde_json::from_str(saved["env_json"].as_str().unwrap()).unwrap();
        assert_eq!(env, before);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&backups[0]).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    })
    .await;
}

#[tokio::test]
async fn a_launch_gets_the_merged_env_even_when_nothing_could_be_backed_up() {
    lab(|lab| async move {
        lab.official(json!({ "env": { "FILE_ONLY": "file" } }));
        lab.store(&lab.relay()).await;
        // `backups` cannot be created.
        lab.write(".codeg/backups", "in the way");

        assert_eq!(lab.launch().await, lab.relay_with(&[("FILE_ONLY", "file")]));
        assert_eq!(
            lab.stored().await,
            lab.relay(),
            "nothing changed without a copy"
        );

        std::fs::remove_file(lab.home.join(".codeg/backups")).unwrap();
        lab.launch().await;
        assert_eq!(lab.stored().await, lab.relay_with(&[("FILE_ONLY", "file")]));
    })
    .await;
}

/// Claude Code applies the relay file's `env` itself. `ccr` and the adapter
/// are started before it does, and may not start with what is in there.
#[tokio::test]
async fn a_relay_launch_is_not_started_with_the_env_of_the_relays_file() {
    lab(|lab| async move {
        let names = json!({
            "ANTHROPIC_MODEL": "file-model",
            "CLAUDE_CODE_EXECUTABLE": "/bin/false",
            "CLAUDE_CONFIG_DIR": "/elsewhere",
            "HOME": "/elsewhere",
            "NODE_OPTIONS": "--no-such-flag",
            "PATH": "/opt/x/bin:$PATH",
            "in-file": "1",
        });
        let stored = [("PATH", "/row/bin"), ("ROW_ONLY", "row")];
        lab.relay_file(json!({ "env": names, "language": "x" }));
        lab.store(&lab.relay_with(&stored)).await;
        let mut expected = lab.relay_with(&stored);
        expected.insert("ANTHROPIC_MODEL".into(), "file-model".into());
        assert_eq!(lab.launch().await, expected);
        // In effect all the same, and the page says so.
        let view = lab.view().await;
        assert_eq!(
            row(&view, "PATH").unwrap().source,
            ClaudeEnvSource::ConfigFile
        );

        // The official file goes on feeding the launches that use it.
        lab.official(json!({ "env": { "PATH": "/official/bin", "OTHER": "x" } }));
        lab.store(&Env::new()).await;
        assert_eq!(
            lab.launch().await,
            env(&[("OTHER", "x"), ("PATH", "/official/bin")])
        );
    })
    .await;
}

#[tokio::test]
async fn an_official_launch_still_reads_its_own_file_and_nothing_moves() {
    lab(|lab| async move {
        lab.official(json!({ "env": { "BOTH": "file" }, "apiBaseUrl": "https://gw.example" }));
        lab.store(&env(&[("BOTH", "row"), ("ROW_ONLY", "row")]))
            .await;
        let expected = env(&[
            ("ANTHROPIC_BASE_URL", "https://gw.example"),
            ("BOTH", "file"),
            ("ROW_ONLY", "row"),
        ]);
        assert_eq!(lab.launch().await, expected);
        assert_eq!(
            lab.stored().await,
            env(&[("BOTH", "row"), ("ROW_ONLY", "row")])
        );
        assert!(lab.backups().is_empty());

        lab.official(json!({ "env": { "BOTH": "later" } }));
        assert_eq!(lab.launch().await["BOTH"], "later");
    })
    .await;
}

#[tokio::test]
async fn another_config_dir_keeps_the_address_and_key_it_got_from_the_official_file() {
    lab(|lab| async move {
        let dir = lab.home.join("work-claude");
        lab.official(json!({
            "env": { "ANTHROPIC_MODEL": "m" },
            "apiBaseUrl": "https://gw.example",
            "apiKey": "k",
        }));
        lab.store(&env(&[("CLAUDE_CONFIG_DIR", dir.to_str().unwrap())]))
            .await;
        let expected = env(&[
            ("ANTHROPIC_AUTH_TOKEN", "k"),
            ("ANTHROPIC_BASE_URL", "https://gw.example"),
            ("ANTHROPIC_MODEL", "m"),
            ("CLAUDE_CONFIG_DIR", dir.to_str().unwrap()),
        ]);
        assert_eq!(lab.launch().await, expected);
        assert_eq!(lab.stored().await, expected);
        let view = lab.view().await;
        assert!(!view.relay);
        assert_eq!(
            view.config_file.as_deref(),
            dir.join("settings.json").to_str()
        );
    })
    .await;
}

#[tokio::test]
async fn what_coteam_writes_now_is_not_replaced_by_the_official_file() {
    lab(|lab| async move {
        lab.record(
            &["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR", "FROM_COTEAM"],
            &[],
        );
        lab.official(json!({ "env": { "FROM_COTEAM": "stale", "MINE": "mine" } }));
        lab.store(&lab.relay_with(&[("FROM_COTEAM", "now")])).await;
        assert_eq!(
            lab.launch().await,
            lab.relay_with(&[("FROM_COTEAM", "now"), ("MINE", "mine")])
        );
    })
    .await;
}

/// The official file is there and cannot be read at the first start: written
/// halfway, or behind a link to a disk that is not mounted.
#[cfg(unix)]
#[tokio::test]
async fn the_move_waits_until_the_official_file_can_be_read() {
    use std::os::unix::fs::symlink;
    for unreadable in ["half", "a dead link", "a dead link to the folder"] {
        lab(|lab| async move {
            let whole = json!({ "env": {
                "FILE_ONLY": "file", "BOTH": "file", "CHANGED": "file", "GONE": "file",
            }})
            .to_string();
            let disk = lab.home.join("disk");
            match unreadable {
                "half" => lab.write(".claude/settings.json", &whole[..whole.len() / 2]),
                "a dead link" => {
                    std::fs::create_dir(lab.home.join(".claude")).unwrap();
                    symlink(
                        disk.join("settings.json"),
                        lab.home.join(".claude/settings.json"),
                    )
                    .unwrap();
                }
                _ => symlink(&disk, lab.home.join(".claude")).unwrap(),
            }
            let row = [("BOTH", "row"), ("CHANGED", "row"), ("GONE", "row")];
            lab.store(&lab.relay_with(&row)).await;

            move_over_at_startup(lab.db.conn.clone()).await;
            assert_eq!(lab.launch().await, lab.relay_with(&row), "{unreadable}");
            assert_eq!(lab.stored().await, lab.relay_with(&row));
            assert!(lab.backups().is_empty());
            lab.save(ClaudeSettingsSave {
                env: vec![set("CHANGED", "page"), remove("GONE")],
                dismiss: vec!["language".into()],
                ..Default::default()
            })
            .await
            .unwrap();

            match unreadable {
                "half" => lab.write(".claude/settings.json", &whole),
                _ => lab.write("disk/settings.json", &whole),
            }
            let moved =
                lab.relay_with(&[("BOTH", "file"), ("CHANGED", "page"), ("FILE_ONLY", "file")]);
            assert_eq!(lab.launch().await, moved, "{unreadable}");
            assert_eq!(lab.stored().await, moved);
            assert_eq!(lab.backups().len(), 1);
            let notes = lab.notes().await;
            assert_eq!(notes.waiting, None);
            assert!(notes.dismissed.contains("language"));

            lab.write(".claude/settings.json", r#"{"env":{"LATER":"x"}}"#);
            assert_eq!(lab.launch().await, moved, "moved once");
        })
        .await;
    }
}

#[tokio::test]
async fn a_kept_model_stays_kept_through_a_late_move() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        let whole = lab.read(".claude/settings.json");
        lab.write(".claude/settings.json", "{");
        lab.store(&lab.relay_with(&[("ANTHROPIC_MODEL", "earlier")]))
            .await;
        assert!(row(&lab.view().await, "ANTHROPIC_MODEL").unwrap().leftover);
        lab.change(ClaudeEnvChange::Keep {
            name: "ANTHROPIC_MODEL".into(),
        })
        .await
        .unwrap();
        lab.official(whole);
        let view = lab.view().await;
        let model = row(&view, "ANTHROPIC_MODEL").unwrap();
        assert_eq!((&*model.value, model.leftover), ("earlier", false));
        let haiku = row(&view, "ANTHROPIC_DEFAULT_HAIKU_MODEL").unwrap();
        assert_eq!((&*haiku.value, haiku.leftover), ("gateway-haiku", true));
    })
    .await;
}

/// A byte order mark or a field of another type made launches skip the whole
/// file. What it sets does not start to count with the move; it is listed.
#[tokio::test]
async fn a_file_launches_skipped_whole_is_listed_and_not_moved() {
    for text in [
        "\u{feff}{\"env\":{\"FILE_ONLY\":\"file\"}}",
        r#"{"env":{"FILE_ONLY":"file"},"apiBaseUrl":1}"#,
        r#"{"env":{"FILE_ONLY":"file"},"model":["opus"]}"#,
    ] {
        lab(|lab| async move {
            lab.write(".claude/settings.json", text);
            lab.store(&lab.relay()).await;
            assert_eq!(lab.launch().await, lab.relay(), "{text}");
            assert_eq!(lab.stored().await, lab.relay());
            assert_eq!(lab.notes().await.waiting, None);
            assert!(unused_paths(&lab.view().await).contains(&"env.FILE_ONLY"));
        })
        .await;
    }
}

/// A session cannot be started with these: moved, they would go on failing it
/// after the user had taken them out of the official file.
#[tokio::test]
async fn a_name_no_process_can_have_is_not_moved_and_can_be_removed() {
    lab(|lab| async move {
        let bad = BAD_NAMES.map(|name| (name, "x"));
        let mut official = env(&bad);
        official.extend(env(&[("VALUE", "a\u{0}b"), ("OK", "1"), ("_ok_2", "2")]));
        lab.official(json!({ "env": official }));
        lab.store(&lab.relay()).await;
        let good = lab.relay_with(&[("OK", "1"), ("_ok_2", "2")]);
        assert_eq!(lab.launch().await, good);

        // The names are no use to anyone; the value may be meant for one that is.
        let view = lab.view().await;
        assert_eq!(unused_paths(&view), ["env.VALUE"]);
        assert_eq!(
            problem_of(&view, "env.VALUE"),
            Some((String::new(), vec![ClaudeExpectedKind::TextWithoutNul]))
        );

        // Moved by an earlier version, or typed into the relay's own file.
        lab.store(&lab.relay_with(&[&bad[..], &[("OK", "1"), ("_ok_2", "2")]].concat()))
            .await;
        lab.relay_file(json!({ "env": { "IN FILE": "x" }, "language": "x" }));
        let view = lab.view().await;
        for name in BAD_NAMES.into_iter().chain(["IN FILE"]) {
            assert!(row(&view, name).expect(name).bad_name, "{name:?}");
            let error = lab.change(set(name, "y")).await.unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.badName"));
            lab.change(remove(name)).await.unwrap();
        }
        assert_eq!(lab.stored().await, good);
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "language": "x" })
        );
        let view = lab.view().await;
        assert!(view.env.iter().all(|row| !row.bad_name));
        assert_eq!(unused_paths(&view), ["env.VALUE"]);
    })
    .await;
}

/// What the launch takes for the command it is to run, not for a variable.
const BAD_NAMES: [&str; 11] = [
    "",
    "A=B",
    " PADDED ",
    "NUL\u{0}",
    "WITH SPACE",
    "WITH-DASH",
    "WITH\tTAB",
    "WITH.DOT",
    "1ST",
    "变量",
    "É",
];

/// The switch to another account can come before the move could be made. What
/// the user typed for relay sessions stays theirs.
#[tokio::test]
async fn a_model_typed_for_the_relay_while_waiting_does_not_reach_the_next_gateway() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        lab.write(".claude/settings.json", "{");
        lab.launch().await;
        lab.change(set("ANTHROPIC_DEFAULT_HAIKU_MODEL", "typed"))
            .await
            .unwrap();
        assert!(lab.notes().await.relay_only["ANTHROPIC_DEFAULT_HAIKU_MODEL"]);
        let typed = lab.stored().await;

        // The file can be read again; before anything looks, ccr is off.
        lab.record(
            &["ANTHROPIC_BASE_URL"],
            &[&GATEWAY[..], &LAUNCHER[..]].concat(),
        );
        let second = [("ANTHROPIC_BASE_URL", "https://second.example")];
        lab.official(json!({ "env": env(&second) }));
        let mut now = typed.clone();
        now.retain(|name, _| !LAUNCHER.contains(&name.as_str()));
        now.extend(env(&second));
        lab.store(&now).await;
        assert_eq!(lab.launch().await, env(&second));
        assert_eq!(lab.notes().await.waiting, None);
        assert!(row(&lab.view().await, "ANTHROPIC_DEFAULT_HAIKU_MODEL").is_none());

        lab.record(&LAUNCHER, &GATEWAY);
        lab.store(&typed).await;
        let launch = lab.launch().await;
        assert_eq!(launch["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "typed");
    })
    .await;
}

/// The file stays unreadable through any number of launches, looks and saves:
/// each of them tries again, and none forgets what the user changed.
#[tokio::test]
async fn every_change_made_while_waiting_stands() {
    lab(|lab| async move {
        lab.write(".claude/settings.json", "{");
        lab.store(&lab.relay_with(&[("FIRST", "row"), ("SECOND", "row"), ("OTHER", "row")]))
            .await;
        for change in [set("FIRST", "page"), remove("SECOND")] {
            lab.change(change).await.unwrap();
            for _ in 0..2 {
                lab.launch().await;
                lab.view().await;
                move_over_at_startup(lab.db.conn.clone()).await;
            }
        }
        let waiting = BTreeSet::from(["FIRST".to_string(), "SECOND".to_string()]);
        assert_eq!(lab.notes().await.waiting, Some(waiting));

        lab.official(json!({ "env": { "FIRST": "file", "SECOND": "file", "OTHER": "file" } }));
        let moved = lab.relay_with(&[("FIRST", "page"), ("OTHER", "file")]);
        assert_eq!(lab.launch().await, moved);
        assert_eq!(lab.stored().await, moved);
    })
    .await;
}

/// Trying again costs a read, not a write and a line in the log each time.
#[tokio::test]
async fn waiting_writes_its_notes_once() {
    use crate::db::entities::app_metadata;
    use sea_orm::EntityTrait;
    lab(|lab| async move {
        lab.write(".claude/settings.json", "{");
        lab.store(&lab.relay_with(&[("A", "1")])).await;
        let written = || async {
            let all = app_metadata::Entity::find()
                .all(&lab.db.conn)
                .await
                .unwrap();
            let notes = all.into_iter().find(|entry| entry.key == NOTES_KEY);
            notes.unwrap().updated_at
        };
        lab.launch().await;
        let first = written().await;
        for _ in 0..3 {
            lab.launch().await;
            lab.view().await;
        }
        assert_eq!(written().await, first);
        lab.change(set("A", "2")).await.unwrap();
        assert_ne!(written().await, first);
    })
    .await;
}

/// The merge a launch falls back on goes by the same rules as the move.
#[tokio::test]
async fn a_launch_without_a_backup_still_gets_what_the_user_changed_while_waiting() {
    lab(|lab| async move {
        lab.write(".claude/settings.json", "{");
        lab.store(&lab.relay_with(&[("CHANGED", "row"), ("GONE", "row"), ("BOTH", "row")]))
            .await;
        lab.save(ClaudeSettingsSave {
            env: vec![set("CHANGED", "page"), remove("GONE")],
            ..Default::default()
        })
        .await
        .unwrap();
        let before = lab.stored().await;

        // `backups` cannot be created.
        lab.write(".codeg/backups", "in the way");
        lab.official(json!({ "env": { "CHANGED": "file", "GONE": "file", "BOTH": "file" } }));
        let merged = lab.relay_with(&[("CHANGED", "page"), ("BOTH", "file")]);
        assert_eq!(lab.launch().await, merged);
        assert_eq!(lab.stored().await, before, "nothing changed without a copy");

        std::fs::remove_file(lab.home.join(".codeg/backups")).unwrap();
        assert_eq!(lab.launch().await, merged);
        assert_eq!(lab.stored().await, merged);
    })
    .await;
}

/// `scripts/claude-settings-rollback.mjs` undoes the move from this copy.
#[tokio::test]
async fn the_notes_name_the_copy_from_before_the_move() {
    use sea_orm::ConnectionTrait;
    let name_of = |path: &PathBuf| path.file_name().unwrap().to_str().unwrap().to_string();
    lab(|lab| async move {
        lab.official(json!({ "env": { "FILE_ONLY": "file" } }));
        lab.store(&lab.relay()).await;
        // Cut short between the copy and the row.
        let run = |sql: &'static str| lab.db.conn.execute_unprepared(sql);
        run(
            "CREATE TRIGGER cut BEFORE UPDATE OF env_json ON agent_setting \
             BEGIN SELECT RAISE(ABORT, 'cut short'); END",
        )
        .await
        .unwrap();
        assert!(claude_settings_view_core(&lab.db).await.is_err());
        let first = name_of(&lab.backups()[0]);
        let notes = lab.notes().await;
        assert_eq!(notes.backup.as_ref(), Some(&first));
        assert!(notes.waiting.is_some(), "not done yet");
        assert_eq!(lab.stored().await, lab.relay());

        run("DROP TRIGGER cut").await.unwrap();
        lab.launch().await;
        assert_eq!(lab.stored().await, lab.relay_with(&[("FILE_ONLY", "file")]));
        assert_eq!(lab.backups().len(), 2);
        let notes = lab.notes().await;
        assert_eq!((notes.backup, notes.waiting), (Some(first), None));
    })
    .await;

    // Nothing to move is said, not left out.
    lab(|lab| async move {
        lab.store(&lab.relay()).await;
        lab.launch().await;
        let raw = app_metadata_service::get_value(&lab.db.conn, NOTES_KEY).await;
        let raw: Value = serde_json::from_str(&raw.unwrap().unwrap()).unwrap();
        assert_eq!(raw.get("backup"), Some(&Value::Null));
        assert!(lab.backups().is_empty());
    })
    .await;
}

/// A codeg killed in a save leaves the whole text of the file beside it.
#[cfg(unix)]
#[tokio::test]
async fn what_killed_saves_left_is_cleared_at_startup() {
    lab(|lab| async move {
        lab.store(&lab.relay()).await;
        let left = ".settings.json.codeg-2147483647-0123-abc";
        for dir in [".claude", ".claudr"] {
            lab.write(&format!("{dir}/settings.json"), "{}");
            lab.write(&format!("{dir}/{left}"), "{}");
            lab.write(&format!("{dir}/.tmpAbCdEf"), "someone else's");
        }
        move_over_at_startup(lab.db.conn.clone()).await;
        for dir in [".claude", ".claudr"] {
            assert!(!lab.home.join(dir).join(left).exists(), "{dir}");
            assert!(lab.home.join(dir).join(".tmpAbCdEf").exists(), "{dir}");
            assert!(lab.home.join(dir).join("settings.json").exists(), "{dir}");
        }
    })
    .await;
}

// ─── An earlier account's values ────────────────────────────────────────

const LAUNCHER: [&str; 2] = ["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR"];
const GATEWAY: [&str; 5] = [
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_EXECUTABLE",
];

/// A CoTeam user who had a gateway account and switched ccr on.
async fn gateway_then_relay(lab: &Lab) {
    lab.record(&LAUNCHER, &GATEWAY);
    lab.official(json!({ "env": {
        "ANTHROPIC_AUTH_TOKEN": "gateway-key",
        "ANTHROPIC_BASE_URL": "https://gateway.example",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "gateway-haiku",
        "ANTHROPIC_MODEL": "gateway-model",
        "HTTPS_PROXY": "http://proxy.example:8080",
    }}));
    lab.store(&lab.relay()).await;
}

#[tokio::test]
async fn an_earlier_accounts_models_stay_until_they_are_dropped() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        let view = lab.view().await;
        assert!(view.relay);
        let model = row(&view, "ANTHROPIC_MODEL").unwrap();
        assert_eq!(model.value, "gateway-model");
        assert_eq!(model.source, ClaudeEnvSource::Workbench);
        assert!(model.leftover && !model.managed);
        assert!(!row(&view, "HTTPS_PROXY").unwrap().leftover);
        assert!(row(&view, "ANTHROPIC_BASE_URL").is_none());
        assert!(row(&view, "CLAUDE_CONFIG_DIR").unwrap().managed);
        assert_eq!(unused_paths(&view), Vec::<&str>::new());
        assert_eq!(lab.launch().await["ANTHROPIC_MODEL"], "gateway-model");

        lab.change(remove("ANTHROPIC_MODEL")).await.unwrap();
        lab.change(ClaudeEnvChange::Keep {
            name: "ANTHROPIC_DEFAULT_HAIKU_MODEL".into(),
        })
        .await
        .unwrap();
        let view = lab.view().await;
        assert!(row(&view, "ANTHROPIC_MODEL").is_none());
        let haiku = row(&view, "ANTHROPIC_DEFAULT_HAIKU_MODEL").unwrap();
        assert!(!haiku.leftover);
        assert_eq!(unused_paths(&view), Vec::<&str>::new());
        let launch = lab.launch().await;
        assert!(!launch.contains_key("ANTHROPIC_MODEL"));
        assert_eq!(launch["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "gateway-haiku");
    })
    .await;
}

#[tokio::test]
async fn models_kept_for_the_relay_do_not_reach_the_next_gateway() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        lab.launch().await;
        lab.change(set("ANTHROPIC_DEFAULT_HAIKU_MODEL", "relay-haiku"))
            .await
            .unwrap();
        let kept = lab.stored().await;

        // CoTeam switches ccr off for another gateway, which sets no Haiku
        // model: it drops its launcher names and writes the new account.
        lab.record(
            &["ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"],
            &[&GATEWAY[..], &LAUNCHER[..]].concat(),
        );
        lab.official(json!({ "env": {
            "ANTHROPIC_BASE_URL": "https://second.example",
            "ANTHROPIC_MODEL": "second-model",
        }}));
        let mut row_now = kept.clone();
        row_now.retain(|name, _| !LAUNCHER.contains(&name.as_str()));
        row_now.extend(env(&[
            ("ANTHROPIC_BASE_URL", "https://second.example"),
            ("ANTHROPIC_MODEL", "second-model"),
        ]));
        lab.store(&row_now).await;
        assert_eq!(
            lab.launch().await,
            env(&[
                ("ANTHROPIC_BASE_URL", "https://second.example"),
                ("ANTHROPIC_MODEL", "second-model"),
                ("HTTPS_PROXY", "http://proxy.example:8080"),
            ])
        );
        let view = lab.view().await;
        assert!(row(&view, "ANTHROPIC_DEFAULT_HAIKU_MODEL").is_none());
        let error = lab
            .change(set("ANTHROPIC_DEFAULT_HAIKU_MODEL", "x"))
            .await
            .unwrap_err();
        assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.managed"));
        // What the new account writes under a name kept for the relay is its
        // own value, also when the row alone has it.
        lab.official(json!({}));
        assert_eq!(lab.launch().await["ANTHROPIC_MODEL"], "second-model");

        // Back on the relay the user's own choice is there again.
        lab.record(&LAUNCHER, &GATEWAY);
        lab.store(&kept).await;
        assert_eq!(
            lab.launch().await["ANTHROPIC_DEFAULT_HAIKU_MODEL"],
            "relay-haiku"
        );
        let view = lab.view().await;
        assert!(
            !row(&view, "ANTHROPIC_DEFAULT_HAIKU_MODEL")
                .unwrap()
                .leftover
        );
    })
    .await;
}

#[tokio::test]
async fn an_unreadable_record_moves_nothing_and_changes_no_launch() {
    lab(|lab| async move {
        lab.official(json!({ "env": { "FILE_ONLY": "file" } }));
        lab.write(".cowork/codeg-env.json", "{");
        lab.store(&lab.relay()).await;
        assert_eq!(lab.launch().await, lab.relay_with(&[("FILE_ONLY", "file")]));
        assert_eq!(lab.stored().await, lab.relay());
        assert!(claude_settings_view_core(&lab.db).await.is_err());
    })
    .await;
}

// ─── Rows ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_value_in_effect_is_shown_with_the_one_it_hides() {
    lab(|lab| async move {
        lab.relay_file(json!({ "env": { "TIMEOUT": "60000", "FILE_ONLY": "f", "ODD": 3 } }));
        lab.store(&lab.relay_with(&[("TIMEOUT", "30000"), ("ROW_ONLY", "r")]))
            .await;
        let view = lab.view().await;
        assert_eq!(
            view.config_file.as_deref(),
            lab.home.join(".claudr/settings.json").to_str()
        );
        let timeout = row(&view, "TIMEOUT").unwrap();
        assert_eq!(timeout.value, "60000");
        assert_eq!(timeout.source, ClaudeEnvSource::ConfigFile);
        assert_eq!(timeout.hidden.as_deref(), Some("30000"));
        assert_eq!(row(&view, "FILE_ONLY").unwrap().hidden, None);
        assert_eq!(
            row(&view, "ROW_ONLY").unwrap().source,
            ClaudeEnvSource::Workbench
        );
        assert_eq!(
            view.config_json.as_deref(),
            Some("{}"),
            "env has its own rows"
        );
        // Claude Code puts the file's own values over what it is started with.
        let mut session = lab.launch().await;
        session.extend(doc_env(
            lab.read(".claudr/settings.json").as_object().unwrap(),
        ));
        for name in ["TIMEOUT", "FILE_ONLY", "ROW_ONLY"] {
            assert_eq!(
                Some(&row(&view, name).unwrap().value),
                session.get(name),
                "{name}: the page and the session agree"
            );
        }

        lab.change(ClaudeEnvChange::UseStored {
            name: "TIMEOUT".into(),
        })
        .await
        .unwrap();
        let view = lab.view().await;
        let timeout = row(&view, "TIMEOUT").unwrap();
        assert_eq!((timeout.value.as_str(), &timeout.hidden), ("30000", &None));
        assert_eq!(lab.read(".claudr/settings.json")["env"]["TIMEOUT"], "30000");
    })
    .await;
}

#[tokio::test]
async fn a_changed_row_takes_effect_wherever_the_old_value_was() {
    lab(|lab| async move {
        lab.relay_file(json!({ "env": { "IN_FILE": "old" }, "model": "opus" }));
        lab.store(&lab.relay_with(&[("ROW_ONLY", "old")])).await;
        for name in ["IN_FILE", "ROW_ONLY", "NEW"] {
            lab.change(set(name, "new")).await.unwrap();
            assert_eq!(lab.launch().await[name], "new", "{name}");
        }
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "env": { "IN_FILE": "new" }, "model": "opus" }),
            "only a name that was in the file is written there"
        );
        for name in ["IN_FILE", "ROW_ONLY", "NEW"] {
            lab.change(remove(name)).await.unwrap();
        }
        assert_eq!(lab.launch().await, lab.relay());
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "model": "opus" })
        );
        assert!(!lab.home.join(".claude").exists());
    })
    .await;
}

#[tokio::test]
async fn changing_the_address_also_changes_it_at_the_top_of_the_file() {
    lab(|lab| async move {
        lab.official(json!({ "apiBaseUrl": "https://old.example", "apiKey": "old" }));
        lab.store(&Env::new()).await;
        assert_eq!(
            row(&lab.view().await, "ANTHROPIC_BASE_URL").unwrap().source,
            ClaudeEnvSource::ConfigFile
        );
        lab.change(set("ANTHROPIC_BASE_URL", "https://new.example"))
            .await
            .unwrap();
        lab.change(remove("ANTHROPIC_AUTH_TOKEN")).await.unwrap();
        assert_eq!(
            lab.launch().await,
            env(&[("ANTHROPIC_BASE_URL", "https://new.example")])
        );
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({ "apiBaseUrl": "https://new.example" })
        );
    })
    .await;
}

#[tokio::test]
async fn rows_that_cannot_work_are_refused_and_nothing_is_stored() {
    lab(|lab| async move {
        lab.record(&LAUNCHER, &[]);
        lab.store(&lab.relay()).await;
        for (change, key) in [
            (set("CLAUDE_CONFIG_DIR", "/typed"), "managed"),
            (remove("CLAUDE_CODE_EXECUTABLE"), "managed"),
            (set("ANTHROPIC_BASE_URL", "https://x.example"), "noEffect"),
            (
                set("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
                "noEffect",
            ),
            (set("", "x"), "badName"),
            (set("A=B", "x"), "badName"),
            (set(" A", "x"), "badName"),
            (set("A", "x\0y"), "badValue"),
            (
                ClaudeEnvChange::UseStored { name: "A".into() },
                "nothingStored",
            ),
        ] {
            // Beside a change that is fine: the save is one thing.
            let error = lab
                .save(ClaudeSettingsSave {
                    env: vec![set("FINE", "x"), change.clone()],
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert_eq!(
                error.i18n_key.as_deref(),
                Some(format!("claudeSettings.{key}").as_str()),
                "{change:?}"
            );
        }
        assert_eq!(lab.stored().await, lab.relay());
    })
    .await;
}

// ─── The config file ────────────────────────────────────────────────────

/// Every file a save writes is worked out and put beside its target before
/// anything is stored.
#[cfg(unix)]
#[tokio::test]
async fn a_save_that_cannot_write_one_of_its_files_stores_nothing() {
    let hook = |command: &str| json!({ "hooks": { "Stop": [command_hook(command)] } });
    let save = |patch: Value| ClaudeSettingsSave {
        env: vec![set("A", "new"), set("IN_FILE", "new")],
        config_json: Some(patch.to_string()),
        ..Default::default()
    };
    lab(|lab| async move {
        lab.official(hook("x"));
        let mut ours = hook("x");
        ours["env"] = json!({ "IN_FILE": "old" });
        lab.relay_file(ours);
        let stored = lab.relay_with(&[("A", "old"), ("IN_FILE", "old")]);
        lab.store(&stored).await;
        lab.launch().await;
        let files = || {
            [".claude/settings.json", ".claudr/settings.json"]
                .map(|path| std::fs::read(lab.home.join(path)).unwrap())
        };
        let before = files();
        let unchanged = || async {
            assert_eq!(lab.stored().await, stored);
            assert_eq!(files(), before);
        };
        for folder in [".claudr", ".claude"] {
            let could_not = lab
                .read_only(folder, async {
                    assert!(lab.save(save(hook("y"))).await.is_err(), "{folder}");
                    unchanged().await;
                })
                .await;
            if !could_not {
                return;
            }
        }
        // The official file is not needed for this one.
        lab.read_only(".claude", async {
            lab.save(save(json!({ "language": "x" }))).await.unwrap();
        })
        .await;
        assert_eq!(lab.stored().await["A"], "new");
        assert_eq!(lab.read(".claudr/settings.json")["env"]["IN_FILE"], "new");
        assert_eq!(files()[0], before[0]);
    })
    .await;
    lab(|lab| async move {
        lab.write(".claude/settings.json", "{");
        lab.store(&lab.relay_with(&[("A", "old")])).await;
        assert!(lab.save(save(hook("y"))).await.is_err());
        assert_eq!(lab.stored().await["A"], "old");
        assert!(!lab.home.join(".claudr/settings.json").exists());
        assert_eq!(lab.notes().await.waiting, Some(BTreeSet::new()));
    })
    .await;
}

/// `ccr` or a terminal writes the file between the save's two halves.
#[tokio::test]
async fn a_file_changed_in_the_meantime_gets_the_save_on_top() {
    lab(|lab| async move {
        let prompt = json!({ "hooks": [{ "type": "prompt", "prompt": "p" }] });
        lab.official(json!({ "language": "official" }));
        lab.relay_file(json!({ "language": "old" }));
        let files = ClaudeFiles::for_row(&lab.relay());
        let edit = FileEdit {
            patch: Some(json!({ "model": "opus", "hooks": { "Stop": [prompt] } })),
            ..Default::default()
        };
        let staged = stage_in_use(&files, &mut |doc| edit.apply(doc)).unwrap();
        assert_eq!(staged.len(), 2);
        lab.relay_file(json!({ "language": "new" }));
        put_in_place(&files, staged, &edit).unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "language": "new", "model": "opus", "hooks": { "Stop": [prompt] } })
        );
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({ "language": "official", "hooks": { "Stop": [prompt] } }),
            "written by the first try already, not added again"
        );
        for folder in [".claude", ".claudr"] {
            let left = std::fs::read_dir(lab.home.join(folder)).unwrap().count();
            assert_eq!(left, 1, "no temp file stays in {folder}");
        }
    })
    .await;
}

#[tokio::test]
async fn keys_ccr_removes_from_its_file_are_refused_for_it() {
    lab(|lab| async move {
        lab.store(&lab.relay()).await;
        lab.relay_file(json!({ "apiKeyHelper": "old", "language": "x" }));
        for key in RELAY_DROPS_AT_TOP {
            let error = lab.patch(json!({ key: "x" })).await.unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.noEffect"));
        }
        lab.patch(json!({ "apiKeyHelper": null })).await.unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "language": "x" })
        );

        lab.store(&Env::new()).await;
        lab.patch(json!({ "apiKeyHelper": "mine" })).await.unwrap();
        assert_eq!(lab.read(".claude/settings.json")["apiKeyHelper"], "mine");
    })
    .await;
}

#[tokio::test]
async fn names_ccr_drops_are_not_in_the_table() {
    lab(|lab| async move {
        let mut all = lab.relay_with(&[("A", "1")]);
        all.extend(RELAY_DROPS.map(|name| (name.to_string(), "x".to_string())));
        lab.store(&all).await;
        let view = lab.view().await;
        assert!(row(&view, "A").is_some());
        for name in RELAY_DROPS {
            assert!(row(&view, name).is_none(), "{name}");
        }
    })
    .await;
}

/// Claude Code reads a settings file that starts with a byte order mark.
#[tokio::test]
async fn a_file_with_a_byte_order_mark_is_read_and_changed() {
    lab(|lab| async move {
        lab.write(
            ".claudr/settings.json",
            "\u{feff}{\"language\":\"x\",\"env\":{\"A\":\"file\"}}",
        );
        lab.store(&lab.relay()).await;
        let view = lab.view().await;
        assert_eq!(view.config_file_problem, None);
        assert_eq!(row(&view, "A").unwrap().value, "file");
        lab.patch(json!({ "language": "y" })).await.unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "language": "y", "env": { "A": "file" } })
        );
    })
    .await;
}

#[tokio::test]
async fn a_config_change_goes_to_the_file_in_use_only() {
    lab(|lab| async move {
        lab.official(json!({ "language": "official", "permissions": { "deny": ["Bash"] } }));
        lab.relay_file(json!({ "model": "opus", "language": "relay" }));
        lab.store(&lab.relay()).await;
        let official = lab.read(".claude/settings.json");
        lab.patch(json!({ "permissions": { "deny": ["WebFetch"] }, "language": null }))
            .await
            .unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "model": "opus", "permissions": { "deny": ["WebFetch"] } })
        );
        assert_eq!(lab.read(".claude/settings.json"), official);
    })
    .await;
}

#[tokio::test]
async fn a_save_that_changes_nothing_leaves_the_file_as_the_user_wrote_it() {
    lab(|lab| async move {
        let text = "{\"model\":\"opus\",   \"language\": \"relay\"}";
        lab.write(".claudr/settings.json", text);
        lab.store(&lab.relay()).await;
        lab.patch(json!({ "model": "opus", "outputStyle": null }))
            .await
            .unwrap();
        let after = std::fs::read_to_string(lab.home.join(".claudr/settings.json")).unwrap();
        assert_eq!(after, text);
    })
    .await;
}

#[tokio::test]
async fn a_hook_removed_on_the_page_does_not_come_back_with_the_next_start() {
    lab(|lab| async move {
        lab.official(json!({
            "hooks": { "Stop": [command_hook("both"), command_hook("shared")] },
            "statusLine": { "type": "command", "command": "line" },
            "language": "official",
        }));
        lab.relay_file(json!({ "hooks": { "Stop": [command_hook("relay-only")] } }));
        lab.store(&lab.relay()).await;
        ccr_start(&lab);
        assert_eq!(
            hooks_of(
                &read_doc(&lab.home.join(".claudr/settings.json"))
                    .unwrap()
                    .unwrap(),
                "Stop"
            )
            .len(),
            3
        );

        lab.patch(json!({
            "hooks": {
                "Stop": [command_hook("relay-only"), command_hook("both")],
                "SessionStart": [{ "matcher": "startup", "hooks": [
                    { "type": "command", "command": "new" }
                ] }],
            },
            "statusLine": null,
        }))
        .await
        .unwrap();
        let after = lab.read(".claudr/settings.json");
        ccr_start(&lab);
        assert_eq!(
            lab.read(".claudr/settings.json"),
            after,
            "the next start changes nothing"
        );
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({
                "hooks": {
                    "SessionStart": [{ "matcher": "startup", "hooks": [
                        { "type": "command", "command": "new" }
                    ] }],
                    "Stop": [command_hook("both")],
                },
                "language": "official",
            }),
            "the same change in the official file, without the relay's own hook"
        );

        lab.patch(json!({ "hooks": null })).await.unwrap();
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({ "language": "official" })
        );
    })
    .await;
}

#[tokio::test]
async fn one_of_two_uses_of_a_command_can_be_removed_or_changed() {
    let on = |matcher: &str, timeout: u32| {
        json!({ "matcher": matcher, "hooks": [
            { "type": "command", "command": "check", "timeout": timeout }
        ] })
    };
    lab(|lab| async move {
        let both = json!({ "hooks": { "PreToolUse": [on("Edit", 5), on("Write", 5)] } });
        lab.official(both.clone());
        lab.relay_file(both);
        lab.store(&lab.relay()).await;
        let left = json!({ "hooks": { "PreToolUse": [on("Edit", 9)] } });
        lab.patch(left.clone()).await.unwrap();
        assert_eq!(lab.read(".claudr/settings.json"), left);
        assert_eq!(lab.read(".claude/settings.json"), left);
    })
    .await;
}

/// The official file has the same command with other options: `ccr` goes by
/// the command alone, so the page's change does too.
#[tokio::test]
async fn a_hook_the_official_file_has_with_other_options_is_changed_there_too() {
    let on = |matcher: &str, timeout: u32| {
        json!({ "matcher": matcher, "hooks": [
            { "type": "command", "command": "check", "timeout": timeout }
        ] })
    };
    lab(|lab| async move {
        let other = command_hook("other");
        lab.official(json!({ "hooks": { "PreToolUse": [on("Edit", 7), other.clone()] } }));
        lab.relay_file(json!({ "hooks": { "PreToolUse": [on("Edit", 5)] } }));
        lab.store(&lab.relay()).await;
        lab.patch(json!({ "hooks": { "PreToolUse": [on("Edit", 9)] } }))
            .await
            .unwrap();
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({ "hooks": { "PreToolUse": [on("Edit", 9), other.clone()] } }),
            "in its place, not added a second time"
        );

        lab.official(json!({ "hooks": { "PreToolUse": [on("Write", 7), other.clone()] } }));
        lab.patch(json!({ "hooks": null })).await.unwrap();
        assert_eq!(
            lab.read(".claude/settings.json"),
            json!({ "hooks": { "PreToolUse": [other] } })
        );
        ccr_start(&lab);
        let commands: Vec<Value> = hooks_of(
            lab.read(".claudr/settings.json").as_object().unwrap(),
            "PreToolUse",
        )
        .into_iter()
        .map(|(_, hook)| hook["command"].clone())
        .collect();
        assert_eq!(commands, ["other"], "not back with the next start");
    })
    .await;
}

#[tokio::test]
async fn a_file_that_is_not_json_is_left_alone() {
    lab(|lab| async move {
        lab.write(".claudr/settings.json", "{ \"model\": ");
        lab.store(&lab.relay_with(&[("A", "1")])).await;
        let view = lab.view().await;
        assert!(view.config_file_problem.is_some());
        assert_eq!(view.config_json, None);
        assert_eq!(row(&view, "A").unwrap().value, "1");
        assert!(lab.patch(json!({ "language": "x" })).await.is_err());
        let old_endpoint = save_config_patch(
            &AgentEnv::from_overrides(lab.relay()),
            r#"{"language":"x"}"#,
        );
        assert!(old_endpoint.is_err());
        // A row is not in that file, so it can still be changed.
        lab.change(set("A", "2")).await.unwrap();
        assert_eq!(lab.launch().await["A"], "2");
        assert_eq!(
            std::fs::read_to_string(lab.home.join(".claudr/settings.json")).unwrap(),
            "{ \"model\": "
        );
    })
    .await;
}

#[tokio::test]
async fn a_page_that_showed_another_file_cannot_save_its_text() {
    lab(|lab| async move {
        let (official, relay) = (
            lab.home.join(".claude/settings.json"),
            lab.home.join(".claudr/settings.json"),
        );
        let (official, relay) = (official.to_str().unwrap(), relay.to_str().unwrap());
        lab.store(&lab.relay()).await;
        let conn = &lab.db.conn;
        assert!(check_page_file(conn, Some(relay)).await.is_ok());
        // Loaded before ccr was switched on, or by a page from before the
        // relay's file was shown at all.
        for shown in [Some(official), None] {
            let error = check_page_file(conn, shown).await.unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.otherFile"));
            let error = claude_settings_save_core(
                &lab.db,
                ClaudeSettingsSave {
                    config_file: shown.map(str::to_string),
                    env: vec![set("A", "x")],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.otherFile"));
        }

        lab.store(&Env::new()).await;
        assert!(check_page_file(conn, Some(official)).await.is_ok());
        assert!(
            check_page_file(conn, None).await.is_ok(),
            "nothing changed for it"
        );
        assert!(check_page_file(conn, Some(relay)).await.is_err());
        assert_eq!(lab.stored().await, Env::new());
    })
    .await;
}

#[tokio::test]
async fn variables_in_the_config_text_are_refused() {
    lab(|lab| async move {
        lab.store(&lab.relay()).await;
        let error = lab.patch(json!({ "env": { "A": "1" } })).await.unwrap_err();
        assert_eq!(
            error.i18n_key.as_deref(),
            Some("claudeSettings.envInConfig")
        );
        assert!(!lab.home.join(".claudr/settings.json").exists());
    })
    .await;
}

#[tokio::test]
async fn a_config_dir_that_is_no_directory_of_its_own_has_no_file_to_change() {
    lab(|lab| async move {
        lab.official(json!({ "env": { "FILE_ONLY": "file" } }));
        lab.store(&env(&[("CLAUDE_CONFIG_DIR", "conf")])).await;
        assert_eq!(lab.launch().await["FILE_ONLY"], "file");
        let view = lab.view().await;
        assert_eq!(view.config_file, None);
        assert!(view.config_file_problem.unwrap().contains("conf"));
        let relative = AgentEnv::with_overrides(&[("CLAUDE_CONFIG_DIR", "conf")]);
        assert!(save_config_patch(&relative, r#"{"language":"x"}"#).is_err());
        // The old page sends an empty patch along with the variables.
        assert!(save_config_patch(&relative, "{}").is_ok());
    })
    .await;
}

#[tokio::test]
async fn a_provider_never_writes_into_the_relays_file() {
    lab(|lab| async move {
        let patch = r#"{"env":{"ANTHROPIC_BASE_URL":"https://gw.example","ANTHROPIC_MODEL":null}}"#;
        save_provider_patch(&AgentEnv::from_overrides(lab.relay()), patch).unwrap();
        assert!(!lab.home.join(".claudr").exists());
        let wrote = json!({ "env": { "ANTHROPIC_BASE_URL": "https://gw.example" } });
        assert_eq!(lab.read(".claude/settings.json"), wrote);

        let other = lab.home.join("work-claude");
        let env = env(&[("CLAUDE_CONFIG_DIR", other.to_str().unwrap())]);
        save_provider_patch(&AgentEnv::from_overrides(env), patch).unwrap();
        assert_eq!(lab.read("work-claude/settings.json"), wrote);
    })
    .await;
}

/// The page's switch: the old endpoint takes the whole environment with it,
/// and the page only has the values in effect.
#[tokio::test]
async fn the_switch_is_flipped_without_storing_what_the_file_sets() {
    lab(|lab| async move {
        lab.relay_file(json!({ "env": { "A": "file", "B": "file" } }));
        let stored = lab.relay_with(&[("A", "row"), ("ANTHROPIC_BASE_URL", "https://gw.example")]);
        lab.store(&stored).await;
        for enabled in [false, true] {
            // No page to compare with: nothing it showed is saved.
            let save = serde_json::from_value(json!({ "enabled": enabled })).unwrap();
            claude_settings_save_core(&lab.db, save).await.unwrap();
            let row = read_row(&lab.db.conn).await.unwrap().unwrap();
            assert_eq!(row.enabled, enabled);
            assert_eq!(lab.stored().await, stored);
        }
        lab.change(set("C", "1")).await.unwrap();
        let row = read_row(&lab.db.conn).await.unwrap().unwrap();
        assert!(row.enabled, "a save without the switch leaves it");
    })
    .await;
}

#[tokio::test]
async fn an_agent_switched_off_stays_off() {
    use crate::web::event_bridge::EventEmitter;
    lab(|lab| async move {
        lab.official(json!({ "env": { "A": "official" } }));
        lab.store(&lab.relay()).await;
        let row = read_row(&lab.db.conn).await.unwrap().unwrap();
        let off = write_row(&lab.db.conn, &row, &lab.relay(), false).await;
        assert!(off.unwrap());
        let enabled = || async {
            let row = read_row(&lab.db.conn).await.unwrap().unwrap();
            row.enabled
        };

        lab.view().await;
        assert_eq!(lab.stored().await, lab.relay_with(&[("A", "official")]));
        assert!(!enabled().await, "after the move");
        lab.change(set("C", "1")).await.unwrap();
        assert_eq!(lab.stored().await["C"], "1");
        assert!(!enabled().await, "after a save without the switch");
        let nothing = ClaudeSettingsSave::default();
        bind_provider(&lab.db, None, &nothing, &EventEmitter::Noop)
            .await
            .unwrap();
        assert!(!enabled().await, "after a provider was picked");
    })
    .await;
}

#[tokio::test]
async fn a_provider_is_bound_with_the_rows_own_variables() {
    use crate::web::event_bridge::EventEmitter;
    lab(|lab| async move {
        lab.official(json!({ "env": { "A": "file", "ONLY_IN_FILE": "file" } }));
        lab.store(&env(&[("A", "row"), ("ANTHROPIC_MODEL", "mine")]))
            .await;
        let provider = crate::db::service::model_provider_service::create(
            &lab.db.conn,
            "Gateway".into(),
            "https://gw.example".into(),
            "gw-key".into(),
            "claude_code".into(),
            Some(json!({ "main": "gw-model" }).to_string()),
        )
        .await
        .unwrap();
        let bind = |provider: Value| {
            let save: ClaudeSettingsSave =
                serde_json::from_value(json!({ "modelProviderId": provider })).unwrap();
            let db = &lab.db;
            async move {
                let provider = save.model_provider_id.expect("sent, so not \"left alone\"");
                bind_provider(db, provider, &save, &EventEmitter::Noop).await
            }
        };
        let bound = || async {
            let row = read_row(&lab.db.conn).await.unwrap().unwrap();
            row.model_provider_id
        };

        assert!(bind(json!(provider.id + 1)).await.is_err());
        assert_eq!(bound().await, None);
        assert_eq!(lab.stored().await["ANTHROPIC_MODEL"], "mine");

        bind(json!(provider.id)).await.unwrap();
        assert_eq!(bound().await, Some(provider.id));
        assert_eq!(
            lab.stored().await,
            env(&[("A", "row"), ("ANTHROPIC_MODEL", "gw-model")])
        );
        let view = lab.view().await;
        assert_eq!(
            row(&view, "ANTHROPIC_BASE_URL").unwrap().value,
            "https://gw.example"
        );

        bind(Value::Null).await.unwrap();
        assert_eq!(bound().await, None);
        assert_eq!(lab.stored().await["A"], "row");
        let nothing: ClaudeSettingsSave = serde_json::from_value(json!({})).unwrap();
        assert_eq!(nothing.model_provider_id, None);
    })
    .await;
}

/// The whole save as the page's button sends it: the binding, then the rest.
async fn save_page(lab: &Lab, save: ClaudeSettingsSave) -> Result<(), AppCommandError> {
    use crate::web::event_bridge::EventEmitter;
    let save = ClaudeSettingsSave {
        config_file: lab.view().await.config_file,
        ..save
    };
    if let Some(provider) = save.model_provider_id {
        bind_provider(&lab.db, provider, &save, &EventEmitter::Noop).await?;
    }
    claude_settings_save_core(&lab.db, save).await
}

/// The variables a request is addressed and signed with, that are set.
fn route(launch: &Env) -> Env {
    let names = [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
    ];
    names
        .into_iter()
        .filter_map(|name| Some((name.to_string(), launch.get(name)?.clone())))
        .filter(|(_, value)| !value.is_empty())
        .collect()
}

async fn gateway(lab: &Lab) -> i32 {
    crate::db::service::model_provider_service::create(
        &lab.db.conn,
        "Gateway".into(),
        "https://gw.example".into(),
        "gw-key".into(),
        "claude_code".into(),
        Some(json!({ "main": "gw-model" }).to_string()),
    )
    .await
    .unwrap()
    .id
}

/// The user's own keys are not in what a bound session gets, wherever they
/// were, and the unbind gives them back with the address they belong to.
#[tokio::test]
async fn an_unbind_gives_back_the_users_address_keys_and_models() {
    let own_token = [
        ("ANTHROPIC_BASE_URL", "https://mine.example"),
        ("ANTHROPIC_AUTH_TOKEN", "own-key"),
    ];
    let own_api_key = [
        ("ANTHROPIC_BASE_URL", "https://mine.example"),
        ("ANTHROPIC_API_KEY", "own-key"),
    ];
    for (own, in_file) in [
        (own_token, true),
        (own_token, false),
        (own_api_key, true),
        (own_api_key, false),
    ] {
        lab(|lab| async move {
            let mut mine = env(&own);
            mine.insert("ANTHROPIC_MODEL".into(), "my-model".into());
            if in_file {
                lab.official(json!({ "env": mine }));
                lab.store(&Env::new()).await;
            } else {
                lab.store(&mine).await;
            }
            let id = gateway(&lab).await;
            let bind = |provider| ClaudeSettingsSave {
                model_provider_id: Some(provider),
                ..Default::default()
            };
            save_page(&lab, bind(Some(id))).await.unwrap();
            let launch = lab.launch().await;
            assert_eq!(
                route(&launch),
                env(&[
                    ("ANTHROPIC_BASE_URL", "https://gw.example"),
                    ("ANTHROPIC_AUTH_TOKEN", "gw-key"),
                ])
            );
            assert_eq!(launch["ANTHROPIC_MODEL"], "gw-model");
            // Claude Code applies this file itself, over what it is given.
            let file = lab.read(".claude/settings.json");
            assert!(!file.to_string().contains("own-key"), "{file}");

            save_page(&lab, bind(None)).await.unwrap();
            let launch = lab.launch().await;
            assert_eq!(route(&launch), env(&own));
            assert_eq!(launch["ANTHROPIC_MODEL"], "my-model");
            let file = lab.read(".claude/settings.json");
            assert!(!file.to_string().contains("gw"), "{file}");
        })
        .await;
    }
}

/// A page that leaves the provider's address in its field when the provider
/// is unbound, or has it typed in: the user's key does not go next to it, and
/// nothing of the save is kept.
#[tokio::test]
async fn the_users_key_is_not_saved_with_a_providers_address() {
    lab(|lab| async move {
        let id = gateway(&lab).await;
        lab.store(&Env::new()).await;
        let belongs = |error: AppCommandError| {
            assert!(
                error
                    .message
                    .contains("belongs to the model provider \"Gateway\""),
                "{}",
                error.message
            );
        };
        let bind = || ClaudeSettingsSave {
            model_provider_id: Some(Some(id)),
            ..Default::default()
        };
        save_page(&lab, bind()).await.unwrap();
        for name in ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] {
            let save = ClaudeSettingsSave {
                env: vec![
                    set("ANTHROPIC_BASE_URL", "https://gw.example"),
                    set(name, "own-key"),
                ],
                model_provider_id: Some(None),
                ..Default::default()
            };
            belongs(save_page(&lab, save).await.unwrap_err());
            let row = read_row(&lab.db.conn).await.unwrap().unwrap();
            assert_eq!(row.model_provider_id, Some(id));
            assert!(!lab.stored().await.contains_key(name));
        }

        // A page that names no address: the provider's goes with the binding.
        let key_alone = ClaudeSettingsSave {
            env: vec![set("ANTHROPIC_AUTH_TOKEN", "own-key")],
            model_provider_id: Some(None),
            ..Default::default()
        };
        save_page(&lab, key_alone).await.unwrap();
        assert_eq!(
            route(&lab.launch().await),
            env(&[("ANTHROPIC_AUTH_TOKEN", "own-key")])
        );

        save_page(&lab, bind()).await.unwrap();
        let own = ClaudeSettingsSave {
            env: vec![
                set("ANTHROPIC_BASE_URL", "https://mine.example"),
                set("ANTHROPIC_AUTH_TOKEN", "own-key"),
            ],
            model_provider_id: Some(None),
            ..Default::default()
        };
        save_page(&lab, own).await.unwrap();
        let mine = env(&[
            ("ANTHROPIC_BASE_URL", "https://mine.example"),
            ("ANTHROPIC_AUTH_TOKEN", "own-key"),
        ]);
        assert_eq!(route(&lab.launch().await), mine);

        belongs(
            lab.change(set("ANTHROPIC_BASE_URL", "https://gw.example/"))
                .await
                .unwrap_err(),
        );
        assert_eq!(route(&lab.launch().await), mine);
        // The relay drops both: nothing is sent to the provider.
        lab.store(&lab.relay_with(&[("ANTHROPIC_AUTH_TOKEN", "own-key")]))
            .await;
        lab.change(set("OTHER", "1")).await.unwrap();
    })
    .await;
}

/// The page was open while ccr was switched: nothing of the save is kept.
#[tokio::test]
async fn a_provider_is_not_bound_by_a_page_that_showed_another_file() {
    use crate::web::event_bridge::EventEmitter;
    lab(|lab| async move {
        lab.store(&lab.relay()).await;
        let save = ClaudeSettingsSave {
            config_file: Some("/elsewhere/settings.json".into()),
            env: vec![set("A", "1")],
            model_provider_id: Some(Some(1)),
            ..Default::default()
        };
        let error = bind_provider(&lab.db, Some(1), &save, &EventEmitter::Noop)
            .await
            .unwrap_err();
        assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.otherFile"));
    })
    .await;
}

/// Nor by a save the rest of which is refused, and the other pages hear about
/// a save that failed: what is stored by then counts.
#[tokio::test]
async fn a_refused_save_binds_no_provider() {
    use crate::web::handlers::claude_settings::{claude_settings_save, ClaudeSettingsSaveParams};
    lab(|lab| async move {
        let provider = crate::db::service::model_provider_service::create(
            &lab.db.conn,
            "Gateway".into(),
            "https://gw.example".into(),
            "gw-key".into(),
            "claude_code".into(),
            None,
        )
        .await
        .unwrap();
        lab.store(&Env::new()).await;
        let axum::Extension(state) = lab.server();
        let mut heard = state.event_broadcaster.subscribe();
        let save = ClaudeSettingsSave {
            config_file: lab.view().await.config_file,
            env: vec![set("A=B", "1")],
            model_provider_id: Some(Some(provider.id)),
            ..Default::default()
        };
        let params = axum::Json(ClaudeSettingsSaveParams { save });
        let error = claude_settings_save(axum::Extension(state), params)
            .await
            .unwrap_err();
        assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.badName"));
        let row = read_row(&lab.db.conn).await.unwrap().unwrap();
        assert_eq!(row.model_provider_id, None);
        let told = std::iter::from_fn(|| heard.try_recv().ok())
            .any(|event| event.channel == "app://acp-agents-updated");
        assert!(told);
    })
    .await;
}

// ─── What the relay does not get ────────────────────────────────────────

#[tokio::test]
async fn official_settings_the_relay_ignores_are_listed_and_brought_over_on_request() {
    lab(|lab| async move {
        lab.official(json!({
            "permissions": {
                "deny": ["Bash(rm:*)", "WebFetch"], "allow": ["Read"], "defaultMode": "plan"
            },
            "language": "中文", "model": "opus", "outputStyle": "Explanatory",
            "hooks": { "Stop": [command_hook("x")] },
            "statusLine": { "type": "command", "command": "x" },
            "apiKeyHelper": "print-key", "apiBaseUrl": "https://gw.example",
            "cleanupPeriodDays": 9,
            "enabledPlugins": { "figma@local": true, "tool@market": true },
        }));
        lab.relay_file(json!({
            "model": "sonnet",
            "permissions": { "deny": ["WebFetch"], "allow": ["Read"] },
        }));
        lab.store(&lab.relay()).await;
        let view = lab.view().await;
        assert_eq!(
            unused_paths(&view),
            [
                "enabledPlugins",
                "language",
                "outputStyle",
                "permissions.defaultMode",
                "permissions.deny",
            ]
        );
        let value = |path: &str| {
            let found = view.unused.iter().find(|unused| unused.path == path);
            found.unwrap().value.clone()
        };
        assert_eq!(value("permissions.deny"), json!(["Bash(rm:*)"]));
        assert_eq!(value("enabledPlugins"), json!({ "tool@market": true }));

        lab.save(ClaudeSettingsSave {
            take: vec!["permissions.deny".into(), "language".into()],
            dismiss: vec!["outputStyle".into()],
            ..Default::default()
        })
        .await
        .unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({
                "language": "中文",
                "model": "sonnet",
                "permissions": { "deny": ["WebFetch", "Bash(rm:*)"], "allow": ["Read"] },
            })
        );
        assert_eq!(
            unused_paths(&lab.view().await),
            ["enabledPlugins", "permissions.defaultMode"]
        );
        let again = lab
            .save(ClaudeSettingsSave {
                take: vec!["language".into()],
                ..Default::default()
            })
            .await;
        assert!(again.is_err());
    })
    .await;
}

#[tokio::test]
async fn a_variable_added_to_the_official_file_later_is_offered_and_a_removed_one_is_not() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        lab.launch().await;
        lab.change(remove("HTTPS_PROXY")).await.unwrap();
        assert_eq!(unused_paths(&lab.view().await), Vec::<&str>::new());

        lab.official(json!({ "env": {
            "HTTPS_PROXY": "http://proxy.example:8080",
            "LATER": "x",
            // Written by CoTeam, for one account or another.
            "ANTHROPIC_DEFAULT_HAIKU_MODEL": "next-account",
            // By the user, though CoTeam has the like of it.
            "ANTHROPIC_SMALL_FAST_MODEL": "mine",
            "ANTHROPIC_API_KEY": "k",
        }}));
        lab.change(remove("ANTHROPIC_DEFAULT_HAIKU_MODEL"))
            .await
            .unwrap();
        assert_eq!(
            unused_paths(&lab.view().await),
            ["env.ANTHROPIC_SMALL_FAST_MODEL", "env.LATER"]
        );
        lab.save(ClaudeSettingsSave {
            take: vec!["env.LATER".into(), "env.ANTHROPIC_SMALL_FAST_MODEL".into()],
            ..Default::default()
        })
        .await
        .unwrap();
        let launch = lab.launch().await;
        assert_eq!(launch["LATER"], "x");
        assert_eq!(launch["ANTHROPIC_SMALL_FAST_MODEL"], "mine");
        assert!(!lab.home.join(".claudr/settings.json").exists());
    })
    .await;
}

/// One of these in the relay's file and Claude Code reads none of it: the
/// user's language, hooks and rules would be gone from every session.
#[tokio::test]
async fn a_broken_value_is_listed_with_the_reason_and_never_brought_over() {
    use ClaudeExpectedKind::{Boolean, List, Object, String as Text};
    lab(|lab| async move {
        lab.official(json!({
            "model": 5,
            "language": "中文",
            "enabledPlugins": "tool@market",
            "alwaysThinkingEnabled": "yes",
            "sandbox": { "network": { "allowedDomains": ["a.example", 1] } },
            "permissions": { "allow": "Bash", "deny": ["WebFetch", 5], "ask": ["Read"] },
            "somethingNew": 5,
            "env": { "PORT": 8080, "ON": true, "NOTHING": null, "EMPTY": "" },
        }));
        let relay_file = json!({ "outputStyle": "Explanatory", "permissions": { "ask": [] } });
        lab.relay_file(relay_file.clone());
        lab.store(&lab.relay()).await;
        let view = lab.view().await;
        let whole = |kinds: &[ClaudeExpectedKind]| Some((String::new(), kinds.to_vec()));
        let broken = [
            ("model", whole(&[Text])),
            ("enabledPlugins", whole(&[Object])),
            ("alwaysThinkingEnabled", whole(&[Boolean])),
            (
                "sandbox",
                Some(("network.allowedDomains[1]".to_string(), vec![Text])),
            ),
            ("permissions.allow", whole(&[List])),
            ("permissions.deny", Some(("[1]".to_string(), vec![Text]))),
            ("env.PORT", whole(&[Text])),
            ("env.ON", whole(&[Text])),
        ];
        for (path, expected) in &broken {
            assert_eq!(problem_of(&view, path), *expected, "{path}");
        }
        let good = ["language", "permissions.ask", "somethingNew"];
        for path in good {
            assert_eq!(problem_of(&view, path), None, "{path}");
        }
        assert_eq!(view.unused.len(), broken.len() + good.len());

        // Asked for all the same: the page may have shown an earlier value.
        for (path, _) in &broken {
            let error = lab
                .save(ClaudeSettingsSave {
                    env: vec![set("FINE", "x")],
                    take: vec!["language".into(), path.to_string()],
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert_eq!(
                error.i18n_key.as_deref(),
                Some("claudeSettings.brokenValue"),
                "{path}"
            );
        }
        assert_eq!(lab.read(".claudr/settings.json"), relay_file);
        assert_eq!(lab.stored().await, lab.relay());

        lab.save(ClaudeSettingsSave {
            take: good.map(String::from).to_vec(),
            dismiss: vec!["model".into()],
            ..Default::default()
        })
        .await
        .unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({
                "outputStyle": "Explanatory",
                "permissions": { "ask": ["Read"] },
                "language": "中文",
                "somethingNew": 5,
            })
        );
        assert!(!unused_paths(&lab.view().await).contains(&"model"));
    })
    .await;
}

#[tokio::test]
async fn whole_sections_of_the_wrong_type_are_listed_too() {
    lab(|lab| async move {
        lab.official(json!({ "permissions": "Bash", "env": ["A=1"] }));
        lab.relay_file(json!({ "permissions": { "allow": ["Read"] } }));
        lab.store(&lab.relay()).await;
        let view = lab.view().await;
        assert_eq!(unused_paths(&view), ["env", "permissions"]);
        for path in ["env", "permissions"] {
            let object = vec![ClaudeExpectedKind::Object];
            assert_eq!(problem_of(&view, path), Some((String::new(), object)));
            let take = vec![path.to_string()];
            let error = lab
                .save(ClaudeSettingsSave {
                    take,
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert_eq!(
                error.i18n_key.as_deref(),
                Some("claudeSettings.brokenValue")
            );
        }
    })
    .await;
}

#[tokio::test]
async fn nothing_is_offered_while_the_official_file_is_in_use() {
    lab(|lab| async move {
        lab.official(json!({ "language": "x", "permissions": { "deny": ["Bash"] } }));
        lab.store(&Env::new()).await;
        let view = lab.view().await;
        assert!(!view.relay);
        assert!(view.unused.is_empty());
        assert!(view.config_json.unwrap().contains("Bash"));
    })
    .await;
}

// ─── Secrets ────────────────────────────────────────────────────────────

#[tokio::test]
async fn behind_the_portal_secrets_are_masked_and_a_mask_is_not_saved() {
    lab(|lab| async move {
        lab.official(json!({ "env": {}, "language": "x" }));
        lab.relay_file(json!({
            "env": { "MY_TOKEN": "file-secret" },
            "mcp": { "apiKey": "nested-secret" },
        }));
        lab.store(&lab.relay_with(&[("MY_TOKEN", "row-secret"), ("OTHER_KEY", "other-secret")]))
            .await;
        lab.launch().await;
        // Written after the move, so it is only listed.
        lab.official(json!({
            "env": { "LATER_SECRET": "later-secret" },
            "thing": { "password": "thing-secret" },
        }));
        let _portal = crate::cowork::test_portal::managing(AgentType::ClaudeCode, &[]);
        let view = lab.view().await;
        let sent = serde_json::to_string(&view).unwrap();
        assert!(!sent.contains("-secret"), "{sent}");
        assert_eq!(unused_paths(&view), ["env.LATER_SECRET", "thing"]);
        let token = row(&view, "MY_TOKEN").unwrap();
        assert_eq!(token.value, crate::cowork::REDACTED);
        assert_eq!(token.hidden.as_deref(), Some(crate::cowork::REDACTED));

        // Broken values are listed, and are no less secret for that.
        for official in [
            json!({ "env": { "LATER_SECRET": ["later-secret"] } }),
            json!({ "env": ["LATER_KEY=later-secret"] }),
            json!({ "env": "LATER_KEY=later-secret" }),
        ] {
            lab.official(official);
            let view = lab.view().await;
            assert_eq!(view.unused.len(), 1);
            let sent = serde_json::to_string(&view).unwrap();
            assert!(!sent.contains("-secret"), "{sent}");
        }
        lab.official(json!({}));

        let error = lab
            .change(set("OTHER_KEY", crate::cowork::REDACTED))
            .await
            .unwrap_err();
        assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.badValue"));
        // The masked one can be used without ever leaving the server.
        lab.change(ClaudeEnvChange::UseStored {
            name: "MY_TOKEN".into(),
        })
        .await
        .unwrap();
        assert_eq!(
            lab.read(".claudr/settings.json")["env"]["MY_TOKEN"],
            "row-secret"
        );
    })
    .await;
}

/// `GITHUB_PAT`, `DB_PASS`, `ANTHROPIC_CUSTOM_HEADERS`: secrets by the word
/// their name ends in.
#[tokio::test]
async fn behind_the_portal_a_secret_named_by_its_last_word_is_masked_and_kept() {
    lab(|lab| async move {
        let headers = "Authorization: Bearer header-secret";
        lab.official(json!({
            "env": {
                "GITHUB_PAT": "pat-secret",
                "ANTHROPIC_CUSTOM_HEADERS": headers,
                "ANTHROPIC_BASE_URL": "https://gateway.test",
            },
        }));
        lab.store(&env(&[("DB_PASS", "pass-secret"), ("MY_PLAIN", "shown")]))
            .await;
        let secrets = ["GITHUB_PAT", "ANTHROPIC_CUSTOM_HEADERS", "DB_PASS"];
        let _portal = crate::cowork::test_portal::managing(AgentType::ClaudeCode, &[]);
        let view = lab.view().await;
        let sent = serde_json::to_string(&view).unwrap();
        assert!(!sent.contains("-secret"), "{sent}");
        for name in secrets {
            let shown = &row(&view, name).unwrap().value;
            assert_eq!(shown, crate::cowork::REDACTED, "{name}");
        }
        let address = row(&view, "ANTHROPIC_BASE_URL").unwrap();
        assert_eq!(address.value, "https://gateway.test");
        assert_eq!(row(&view, "MY_PLAIN").unwrap().value, "shown");

        // What the page was shown in their place is not a value to save.
        for name in secrets {
            let error = lab
                .change(set(name, crate::cowork::REDACTED))
                .await
                .unwrap_err();
            let key = error.i18n_key.as_deref();
            assert_eq!(key, Some("claudeSettings.badValue"), "{name}");
        }
        // Another row is changed, another key of the text: they stay.
        lab.change(set("MY_PLAIN", "changed")).await.unwrap();
        lab.patch(json!({ "language": "x" })).await.unwrap();
        let file = lab.read(".claude/settings.json");
        assert_eq!(file["language"], "x");
        assert_eq!(file["env"]["GITHUB_PAT"], "pat-secret");
        assert_eq!(file["env"]["ANTHROPIC_CUSTOM_HEADERS"], headers);
        let stored = lab.stored().await;
        assert_eq!(stored["DB_PASS"], "pass-secret");
        assert_eq!(stored["MY_PLAIN"], "changed");
    })
    .await;
}

#[tokio::test]
async fn the_endpoint_puts_masked_secrets_of_the_config_text_back() {
    use crate::web::handlers::claude_settings::{claude_settings_save, ClaudeSettingsSaveParams};
    lab(|lab| async move {
        lab.relay_file(json!({ "mcp": { "apiKey": "nested-secret" } }));
        lab.store(&lab.relay()).await;
        let _portal = crate::cowork::test_portal::managing(AgentType::ClaudeCode, &[]);
        let save = ClaudeSettingsSave {
            config_file: lab.view().await.config_file,
            config_json: Some(
                json!({ "mcp": { "apiKey": crate::cowork::REDACTED, "url": "x" } }).to_string(),
            ),
            ..Default::default()
        };
        let params = axum::Json(ClaudeSettingsSaveParams { save });
        let answer = claude_settings_save(lab.server(), params).await.unwrap();
        let sent = serde_json::to_string(&answer.0).unwrap();
        assert!(!sent.contains("nested-secret"), "{sent}");
        assert_eq!(
            lab.read(".claudr/settings.json"),
            json!({ "mcp": { "apiKey": "nested-secret", "url": "x" } })
        );
    })
    .await;
}

/// Both endpoints that save the config text: an array item keeps its own
/// secret, and one that cannot be told leaves the file as it was.
#[tokio::test]
async fn masked_secrets_in_an_array_go_back_to_their_own_item_or_nothing_is_saved() {
    use crate::web::handlers::acp::{acp_update_agent_config, AcpUpdateAgentConfigParams};
    use crate::web::handlers::claude_settings::{claude_settings_save, ClaudeSettingsSaveParams};
    lab(|lab| async move {
        lab.store(&Env::new()).await;
        let path = ".claude/settings.json";
        let item = |name: &str, secret: &str| json!({ "name": name, "db_pass": secret });
        let before = json!({ "servers": [item("first", "secret-1"), item("second", "secret-2")] });
        let _portal = crate::cowork::test_portal::managing(AgentType::ClaudeCode, &[]);
        let save = |old_page: bool, servers: Value| {
            let lab = &lab;
            async move {
                let config = json!({ "servers": servers }).to_string();
                if old_page {
                    let params: AcpUpdateAgentConfigParams = serde_json::from_value(json!({
                        "agentType": "claude_code",
                        "configJson": config,
                        "configFilePath": lab.home.join(path),
                    }))
                    .unwrap();
                    let saved = acp_update_agent_config(lab.server(), axum::Json(params)).await;
                    return saved.map(|_| ());
                }
                let save = ClaudeSettingsSave {
                    config_file: lab.view().await.config_file,
                    config_json: Some(config),
                    ..Default::default()
                };
                let params = axum::Json(ClaudeSettingsSaveParams { save });
                claude_settings_save(lab.server(), params).await.map(|_| ())
            }
        };
        let hidden = crate::cowork::REDACTED;
        for old_page in [false, true] {
            lab.official(before.clone());
            save(old_page, json!([item("second", hidden)]))
                .await
                .unwrap();
            assert_eq!(
                lab.read(path),
                json!({ "servers": [item("second", "secret-2")] }),
                "{old_page}"
            );

            lab.official(before.clone());
            let bytes = std::fs::read(lab.home.join(path)).unwrap();
            let sent = json!([item("first", hidden), item("renamed", hidden)]);
            let error = save(old_page, sent).await.unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("cowork.maskedItemUnknown"));
            assert_eq!(
                error.i18n_params.unwrap()["places"],
                "servers #2 (renamed) db_pass"
            );
            assert_eq!(
                std::fs::read(lab.home.join(path)).unwrap(),
                bytes,
                "{old_page}"
            );
        }
    })
    .await;
}

/// The endpoint pages from before this one save the config text with.
#[tokio::test]
async fn the_old_endpoint_refuses_a_page_that_showed_another_file() {
    use crate::web::handlers::acp::{acp_update_agent_config, AcpUpdateAgentConfigParams};
    lab(|lab| async move {
        lab.official(json!({ "language": "official" }));
        lab.relay_file(json!({ "language": "relay" }));
        lab.store(&lab.relay()).await;
        let save = |shown: Option<&str>| {
            let params: AcpUpdateAgentConfigParams = serde_json::from_value(json!({
                "agentType": "claude_code",
                "configJson": json!({ "language": "new" }).to_string(),
                "configFilePath": shown.map(|path| lab.home.join(path)),
            }))
            .unwrap();
            acp_update_agent_config(lab.server(), axum::Json(params))
        };
        for shown in [None, Some(".claude/settings.json")] {
            let error = save(shown).await.unwrap_err();
            assert_eq!(error.i18n_key.as_deref(), Some("claudeSettings.otherFile"));
        }
        assert_eq!(lab.read(".claude/settings.json")["language"], "official");
        assert_eq!(lab.read(".claudr/settings.json")["language"], "relay");
        let _ = save(Some(".claudr/settings.json")).await.unwrap();
        assert_eq!(lab.read(".claude/settings.json")["language"], "official");
        assert_eq!(lab.read(".claudr/settings.json")["language"], "new");
    })
    .await;
}

// ─── "Runs on older settings" ───────────────────────────────────────────

#[tokio::test]
async fn only_settings_a_relay_session_reads_make_it_outdated() {
    lab(|lab| async move {
        let print = |env: &Env| fingerprint_config(AgentType::ClaudeCode, env);
        lab.official(json!({ "hooks": { "Stop": [command_hook("x")] }, "language": "a" }));
        lab.relay_file(json!({ "model": "opus", "hooks": { "Stop": [command_hook("own")] } }));
        let env = lab.relay_with(&[("A", "1")]);
        let started = print(&env);

        ccr_start(&lab);
        assert_eq!(print(&env), started, "ccr's own copying is not a change");
        lab.official(json!({ "hooks": { "Stop": [command_hook("x")] }, "language": "b" }));
        assert_eq!(print(&env), started, "the relay does not read that");
        // As a session taken over from the previous codeg carries them.
        let mut old = env.clone();
        for name in RELAY_DROPS {
            old.insert(name.to_string(), "x".into());
        }
        old.insert(
            crate::acp::claude_model_picker::LAUNCH_KEY.to_string(),
            r#"["m"]"#.into(),
        );
        assert_eq!(print(&old), started, "ccr drops these");

        assert_ne!(print(&lab.relay_with(&[("A", "2")])), started);
        lab.official(json!({ "hooks": { "Stop": [command_hook("x"), command_hook("y")] } }));
        assert_ne!(print(&env), started, "ccr copies this one");
        lab.official(json!({ "hooks": { "Stop": [command_hook("x")] } }));
        assert_eq!(print(&env), started);
        let mut ours = lab.read(".claudr/settings.json");
        ours["language"] = json!("c");
        lab.relay_file(ours);
        assert_ne!(print(&env), started);
    })
    .await;
}

/// `ccr` copies a hook by its command: one without, or one whose command its
/// file has under another matcher, never gets there.
#[tokio::test]
async fn a_relay_session_is_outdated_by_what_ccr_copies_and_nothing_else() {
    lab(|lab| async move {
        let print = |env: &Env| fingerprint_config(AgentType::ClaudeCode, env);
        let official = |stop: Value, line: &str| {
            lab.official(json!({
                "hooks": { "Stop": stop },
                "statusLine": { "type": "command", "command": line },
            }))
        };
        let shared = json!({ "matcher": "a", "hooks": [{ "type": "command", "command": "x" }] });
        let other = json!({ "matcher": "b", "hooks": [{ "type": "command", "command": "x" }] });
        let prompt = json!({ "hooks": [{ "type": "prompt", "prompt": "p" }] });
        let env = lab.relay();
        official(json!([shared]), "line");
        let started = print(&env);
        ccr_start(&lab);
        assert_eq!(print(&env), started, "ccr's own copying is not a change");
        for stop in [
            json!([shared, prompt]),
            json!([other]),
            json!([shared, other]),
            json!([]),
        ] {
            official(stop.clone(), "line");
            assert_eq!(print(&env), started, "{stop}");
        }

        official(json!([shared, command_hook("y")]), "line");
        assert_ne!(print(&env), started);
        official(json!([shared]), "another line");
        assert_ne!(print(&env), started);
    })
    .await;
}

#[tokio::test]
async fn a_relay_session_is_not_outdated_by_who_passes_on_the_files_own_env() {
    lab(|lab| async move {
        let print = |env: &Env| fingerprint_config(AgentType::ClaudeCode, env);
        let (a, b) = ("ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL");
        lab.official(json!({ "env": { b: "official", "C": "official" } }));
        lab.relay_file(json!({ "env": { a: "file", b: "file" } }));
        lab.store(&lab.relay()).await;
        let now = lab.launch().await;
        assert_eq!([&now[a], &now[b], &now["C"]], ["file", "file", "official"]);
        // The previous codeg passed on the official file's env instead; Claude
        // Code applied the relay's file over it all the same.
        let mut old = now.clone();
        old.remove(a);
        old.insert(b.into(), "official".into());
        let started = print(&now);
        assert_eq!(print(&old), started);

        lab.relay_file(json!({ "env": { a: "changed", b: "file" } }));
        assert_ne!(print(&old), started);
    })
    .await;
}

#[tokio::test]
async fn an_official_session_is_outdated_by_its_address() {
    lab(|lab| async move {
        let print = |env: &Env| fingerprint_config(AgentType::ClaudeCode, env);
        lab.official(json!({ "language": "a" }));
        let a = env(&[("ANTHROPIC_BASE_URL", "https://a.example")]);
        let b = env(&[("ANTHROPIC_BASE_URL", "https://b.example")]);
        assert_ne!(print(&a), print(&b));
        let before = print(&a);
        lab.official(json!({ "language": "b" }));
        assert_ne!(print(&a), before);
    })
    .await;
}

#[tokio::test]
async fn a_gateways_extra_models_are_not_offered_on_the_relay() {
    use crate::acp::claude_model_picker as picker;
    lab(|lab| async move {
        app_metadata_service::upsert_value(
            &lab.db.conn,
            picker::METADATA_KEY,
            &picker::encode(&["gateway-extra".to_string()]).unwrap(),
        )
        .await
        .unwrap();
        lab.store(&env(&[("ANTHROPIC_BASE_URL", "https://gw.example")]))
            .await;
        assert!(lab.launch().await.contains_key(picker::LAUNCH_KEY));
        lab.store(&lab.relay_with(&[("ANTHROPIC_BASE_URL", "https://gw.example")]))
            .await;
        assert!(!lab.launch().await.contains_key(picker::LAUNCH_KEY));
    })
    .await;
}

/// Two saves at once: neither loses the other's row or note.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn saves_made_at_the_same_time_all_land() {
    lab(|lab| async move {
        gateway_then_relay(&lab).await;
        let file = lab.view().await.config_file;
        let one = |env: Vec<ClaudeEnvChange>, dismiss: Vec<String>| {
            claude_settings_save_core(
                &lab.db,
                ClaudeSettingsSave {
                    config_file: file.clone(),
                    env,
                    dismiss,
                    ..Default::default()
                },
            )
        };
        let (a, b, c) = tokio::join!(
            one(vec![set("A", "1")], vec!["x".into()]),
            one(vec![set("B", "2")], vec!["y".into()]),
            one(vec![set("ANTHROPIC_MODEL", "mine")], Vec::new()),
        );
        a.unwrap();
        b.unwrap();
        c.unwrap();
        let launch = lab.launch().await;
        assert_eq!(
            (&*launch["A"], &*launch["B"], &*launch["ANTHROPIC_MODEL"]),
            ("1", "2", "mine")
        );
        let notes = read_notes(&lab.db.conn).await.unwrap().unwrap();
        assert_eq!(notes.dismissed, BTreeSet::from(["x".into(), "y".into()]));
        assert_eq!(notes.relay_only.get("ANTHROPIC_MODEL"), Some(&true));
    })
    .await;
}

/// What `ccr` replaces with its own is where a session connects and how it
/// signs in: all of it is in [`ROUTE_NAMES`], the switch it also drops is not.
#[test]
fn the_route_names_cover_what_the_relay_replaces() {
    for name in RELAY_DROPS {
        let routes = name != "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
        assert_eq!(ROUTE_NAMES.contains(&name), routes, "{name}");
    }
    for name in LAUNCH_NAMES {
        assert!(ROUTE_NAMES.contains(&name), "{name}");
    }
}

/// Without the relay, a launch that would be started without its address, its
/// key, its config dir or its executable is refused, and told which one and
/// where it is set.
#[tokio::test]
async fn a_launch_that_would_lose_where_it_connects_is_refused() {
    lab(|_lab| async move {
        let good = env(&[
            ("ANTHROPIC_AUTH_TOKEN", "key"),
            ("ANTHROPIC_BASE_URL", "https://gw.example"),
        ]);
        assert_eq!(launch_refusal(&good), None);
        assert_eq!(launch_refusal(&Env::new()), None);

        for name in ROUTE_NAMES {
            let mut bad = good.clone();
            bad.insert(name.to_string(), "https://gw.example/\0".to_string());
            let refused = launch_refusal(&bad).unwrap_or_else(|| panic!("{name} starts"));
            assert!(
                refused.starts_with("Claude Code was not started: "),
                "{refused}"
            );
            assert!(
                refused.contains(&format!("{name} has a NUL character")),
                "{refused}"
            );
            assert!(
                refused.contains("Settings > Agents > Claude Code"),
                "{refused}"
            );
            assert!(
                !refused.contains('\0') && !refused.contains("gw.example"),
                "{refused}"
            );
        }

        // An entry over the system's limit is left out of a launch the same way.
        if cfg!(target_os = "linux") {
            let mut long = good.clone();
            long.insert("ANTHROPIC_CUSTOM_HEADERS".into(), "x".repeat(128 * 1024));
            let refused = launch_refusal(&long).expect("too long to be passed on");
            assert!(
                refused.contains("ANTHROPIC_CUSTOM_HEADERS is too long"),
                "{refused}"
            );
        }
    })
    .await;
}

/// The message names the settings file when that is where the value is set.
#[tokio::test]
async fn a_refused_launch_is_told_which_file_sets_the_variable() {
    lab(|lab| async move {
        let file = lab.home.join(".claude/settings.json");
        lab.official(json!({ "env": {
            "ANTHROPIC_AUTH_TOKEN": "key",
            "ANTHROPIC_BASE_URL": "https://gw.example/\0",
        } }));
        let refused = launch_refusal(&lab.launch().await).expect("no address");
        assert!(
            refused.contains("ANTHROPIC_BASE_URL has a NUL character"),
            "{refused}"
        );
        assert!(
            refused.contains(&format!("Fix it in {}. ", file.display())),
            "{refused}"
        );

        lab.official(json!({ "apiKey": "key\0", "apiBaseUrl": "https://gw.example" }));
        let refused = launch_refusal(&lab.launch().await).expect("no key");
        assert!(
            refused.contains("ANTHROPIC_AUTH_TOKEN has a NUL character"),
            "{refused}"
        );
        assert!(
            refused.contains(&format!("Fix it in {}. ", file.display())),
            "{refused}"
        );

        // Set in the row while the file says something else about it.
        lab.official(json!({ "env": { "ANTHROPIC_MODEL": "m" } }));
        lab.store(&env(&[("ANTHROPIC_BASE_URL", "https://gw.example/\0")]))
            .await;
        let refused = launch_refusal(&lab.launch().await).expect("no address");
        assert!(
            refused.contains("Settings > Agents > Claude Code"),
            "{refused}"
        );
        assert!(!refused.contains(&file.display().to_string()), "{refused}");
    })
    .await;
}

/// The page shows six lines of the message, about 180 characters with what it
/// puts before it, and for some seconds: where to fix it has to be in them.
#[tokio::test]
async fn a_refused_launch_says_where_to_fix_it_first() {
    lab(|lab| async move {
        for name in ROUTE_NAMES {
            let bad = env(&[(name, "https://gw.example/\0")]);
            let refused = launch_refusal(&bad).unwrap_or_else(|| panic!("{name} starts"));
            let place = "Settings > Agents > Claude Code";
            let end = refused.find(place).expect("where to fix it") + place.len();
            assert!(end <= 140, "{end}: {refused}");
        }

        let file = lab.home.join(".claude/settings.json").display().to_string();
        lab.official(json!({ "env": { "ANTHROPIC_BASE_URL": "https://gw.example/\0" } }));
        let refused = launch_refusal(&lab.launch().await).expect("no address");
        let start = refused.find(&file).expect("which file");
        assert!(start <= 100, "{start}: {refused}");
    })
    .await;
}

/// What started before still starts: any other variable is only left out, a
/// value that fits is not looked at, and the relay sets these itself.
#[tokio::test]
async fn only_a_lost_route_refuses_a_launch() {
    lab(|lab| async move {
        let others = env(&[
            ("", "1"),
            (
                "ANTHROPIC_BASE_URL",
                "not a url, yet a value a process can have",
            ),
            ("ANTHROPIC_MODEL", "m\0"),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1\0"),
            ("HTTPS_PROXY", "http://127.0.0.1:1/\0"),
            ("MY_VAR", "a\0b"),
            ("in-file", "1"),
        ]);
        assert_eq!(launch_refusal(&others), None);

        // The relay: the row, and the relay's own file, with every route
        // name set to what no process can have.
        let broken: Vec<(&str, &str)> = ROUTE_NAMES
            .into_iter()
            .filter(|name| !LAUNCH_NAMES.contains(name))
            .map(|name| (name, "x\0"))
            .collect();
        lab.relay_file(json!({ "env": broken.iter().copied().collect::<BTreeMap<_, _>>() }));
        lab.store(&lab.relay_with(&broken)).await;
        assert_eq!(launch_refusal(&lab.launch().await), None);
        assert_eq!(launch_refusal(&lab.relay_with(&broken)), None);
    })
    .await;
}
