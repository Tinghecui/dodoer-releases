//! Every key and address here is made up, in a home directory of its own.

use super::*;
use crate::acp::codex_catalog_commit::tests::Env as CodexHome;
use crate::commands::acp::{
    acp_update_agent_config_core, acp_update_agent_env_core, acp_update_agent_preferences_core,
    build_session_runtime_env,
};
use crate::db::service::agent_setting_service;
use crate::db::test_helpers::fresh_in_memory_db;
use crate::db::AppDatabase;
use crate::web::event_bridge::EventEmitter;
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;

const THEIRS: &str = "https://gateway.example/v1";
const THEIR_KEY: &str = "made-up-provider-key";
const MINE: &str = "https://mine.example/v1";
const MY_KEY: &str = "made-up-own-key";
const BELONGS: &str = "belongs to the model provider \"Gateway\"";

struct Lab {
    home: PathBuf,
    db: AppDatabase,
}

async fn lab<F: Future<Output = ()>>(test: impl FnOnce(Lab) -> F) {
    let codex = CodexHome::new();
    let tmp = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(tmp.path()).unwrap();
    let vars = [
        ("HOME", Some(home.clone().into_os_string())),
        ("GEMINI_CLI_HOME", Some(home.clone().into_os_string())),
        ("CODEX_HOME", Some(codex.home().into_os_string())),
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
    async fn provider(&self, agent: &str, url: &str, key: &str, model: Option<&str>) -> i32 {
        crate::db::service::model_provider_service::create(
            &self.db.conn,
            "Gateway".into(),
            url.into(),
            key.into(),
            agent.into(),
            model.map(str::to_string),
        )
        .await
        .unwrap()
        .id
    }

    async fn save_env(
        &self,
        agent: AgentType,
        env: &Env,
        provider: Option<i32>,
    ) -> Result<(), String> {
        let (env, emitter) = (env.clone(), EventEmitter::Noop);
        acp_update_agent_env_core(agent, true, env, provider, &self.db, &emitter)
            .await
            .map_err(|e| e.to_string())
    }

    async fn save_config(&self, agent: AgentType, config: Value) -> Result<(), String> {
        let config = Some(config.to_string());
        let emitter = EventEmitter::Noop;
        acp_update_agent_config_core(
            agent, config, None, None, None, None, None, None, None, None, None, None, None,
            &self.db, &emitter,
        )
        .await
        .map_err(|e| e.to_string())
    }

    async fn save_codex(&self, toml: &str, baseline: &str, auth: Value) -> Result<(), String> {
        let (toml, baseline) = (Some(toml.to_string()), Some(baseline.to_string()));
        let (auth, list) = (Some(auth.to_string()), Some(String::new()));
        let emitter = EventEmitter::Noop;
        acp_update_agent_config_core(
            AgentType::Codex,
            None,
            None,
            None,
            auth,
            toml,
            baseline,
            list,
            None,
            None,
            None,
            None,
            None,
            &self.db,
            &emitter,
        )
        .await
        .map_err(|e| e.to_string())
    }

    async fn bound(&self, agent: AgentType) -> Option<i32> {
        agent_setting_service::get_by_agent_type(&self.db.conn, agent)
            .await
            .unwrap()
            .and_then(|row| row.model_provider_id)
    }

    async fn row(&self, agent: AgentType) -> Env {
        let row = agent_setting_service::get_by_agent_type(&self.db.conn, agent)
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(row.env_json.as_deref().unwrap_or("{}")).unwrap()
    }

    /// The address and the first key a session of `agent` starts with.
    async fn launch(&self, agent: AgentType) -> (Option<String>, Option<String>) {
        let env = build_session_runtime_env(&self.db, agent, None, &self.home.join("data"))
            .await
            .unwrap();
        let (addresses, keys) = endpoint_names(agent);
        let first = |names: Vec<&str>| {
            names
                .iter()
                .find_map(|name| env.get(*name).filter(|value| !value.is_empty()).cloned())
        };
        (first(addresses), first(keys))
    }

    fn codex_file(&self, name: &str) -> PathBuf {
        PathBuf::from(std::env::var_os("CODEX_HOME").unwrap()).join(name)
    }

    fn read_codex(&self, name: &str) -> String {
        std::fs::read_to_string(self.codex_file(name)).unwrap_or_default()
    }

    fn gemini_file(&self) -> PathBuf {
        crate::parsers::gemini::resolve_gemini_base_dir().join("settings.json")
    }

    fn write(&self, path: &std::path::Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

fn mine() -> (Option<String>, Option<String>) {
    (Some(MINE.to_string()), Some(MY_KEY.to_string()))
}

fn table(name: &str, url: &str, rest: &str) -> String {
    format!("[model_providers.{name}]\nname = \"{name}\"\nbase_url = \"{url}\"\n{rest}")
}

/// Codex as someone with an endpoint of their own has it.
fn own_codex_toml() -> String {
    format!(
        "model = \"my-model\"\nmodel_provider = \"codeg\"\n\n{}",
        table("codeg", MINE, "requires_openai_auth = true\n")
    )
}

async fn own_codex(lab: &Lab) {
    lab.write(&lab.codex_file("config.toml"), &own_codex_toml());
    let auth = json!({ "OPENAI_API_KEY": MY_KEY }).to_string();
    lab.write(&lab.codex_file("auth.json"), &auth);
}

// ─── Codex ──────────────────────────────────────────────────────────────

/// A page from before this check: it leaves the provider's address in the
/// variables and in config.toml, and auth.json has the user's key.
#[tokio::test]
async fn a_codex_unbind_that_keeps_the_providers_address_is_refused_whole() {
    lab(|lab| async move {
        own_codex(&lab).await;
        let id = lab.provider("codex", THEIRS, THEIR_KEY, None).await;
        let theirs = env(&[("OPENAI_BASE_URL", THEIRS), ("OPENAI_API_KEY", THEIR_KEY)]);
        lab.save_env(AgentType::Codex, &theirs, Some(id))
            .await
            .unwrap();
        let bound = lab.read_codex("config.toml");
        assert!(bound.contains(THEIRS), "{bound}");

        for key in [Some(MY_KEY), Some(THEIR_KEY), None] {
            let mut sent = env(&[("OPENAI_BASE_URL", THEIRS)]);
            sent.extend(key.map(|key| ("OPENAI_API_KEY".to_string(), key.to_string())));
            let error = lab
                .save_env(AgentType::Codex, &sent, None)
                .await
                .expect_err("refused");
            assert!(error.contains(BELONGS), "{error}");
        }
        assert_eq!(lab.bound(AgentType::Codex).await, Some(id));
        assert_eq!(lab.read_codex("config.toml"), bound);
    })
    .await;
}

#[tokio::test]
async fn a_codex_unbind_goes_back_to_the_users_address_and_key() {
    lab(|lab| async move {
        own_codex(&lab).await;
        let id = lab
            .provider("codex", THEIRS, THEIR_KEY, Some("their-model"))
            .await;
        lab.save_env(AgentType::Codex, &env(&[]), Some(id))
            .await
            .unwrap();
        let bound = lab.read_codex("config.toml");
        let own = own_endpoint(&lab.db.conn, AgentType::Codex)
            .await
            .expect("kept");
        assert_eq!(
            own.env,
            env(&[("OPENAI_BASE_URL", MINE), ("OPENAI_MODEL", "my-model")])
        );
        assert_eq!(own.codex_provider.as_deref(), Some("codeg"));

        let back = env(&[("OPENAI_BASE_URL", MINE), ("OPENAI_API_KEY", MY_KEY)]);
        lab.save_env(AgentType::Codex, &back, None).await.unwrap();
        let auth = json!({ "OPENAI_API_KEY": MY_KEY });
        lab.save_codex(&own_codex_toml(), &bound, auth)
            .await
            .unwrap();
        assert_eq!(lab.launch(AgentType::Codex).await, mine());
        let saved = lab.read_codex("config.toml");
        assert!(!saved.contains(THEIRS), "{saved}");
        assert!(!saved.contains(THEIR_KEY), "{saved}");
        assert!(saved.contains("my-model"), "{saved}");
    })
    .await;
}

/// Every table counts, the one in use or not, and however its key gets there.
#[tokio::test]
async fn a_codex_config_with_the_users_key_at_a_providers_address_is_refused() {
    lab(|lab| async move {
        own_codex(&lab).await;
        lab.provider("codex", THEIRS, THEIR_KEY, None).await;
        let disk = lab.read_codex("config.toml");
        let token = |key: &str| format!("experimental_bearer_token = \"{key}\"\n");
        let auth = json!({ "OPENAI_API_KEY": MY_KEY });
        let login = json!({ "tokens": { "access_token": "made-up-login" } });
        let in_use = |table: String| format!("model_provider = \"codeg\"\n\n{table}");
        let beside = |table: String| format!("{}\n{table}", own_codex_toml());
        let asks = "requires_openai_auth = true\n";
        let refused = [
            (in_use(table("codeg", THEIRS, asks)), &auth),
            (in_use(table("codeg", THEIRS, asks)), &login),
            (in_use(table("codeg", THEIRS, "")), &auth),
            (in_use(table("codeg", THEIRS, &token(MY_KEY))), &auth),
            (beside(table("other", THEIRS, &token(MY_KEY))), &auth),
            (beside(table("other", THEIRS, asks)), &auth),
            (beside(table("other", &format!("{THEIRS}/"), asks)), &auth),
        ];
        for (toml, auth) in refused {
            let error = lab
                .save_codex(&toml, &disk, auth.clone())
                .await
                .expect_err(&toml);
            assert!(error.contains(BELONGS), "{error}");
            assert_eq!(lab.read_codex("config.toml"), disk);
        }
        let fine = [
            in_use(table("codeg", MINE, asks)),
            beside(table("other", THEIRS, &token(THEIR_KEY))),
            beside(table("other", THEIRS, "")),
        ];
        for toml in fine {
            lab.save_codex(&toml, &disk, auth.clone()).await.unwrap();
        }
    })
    .await;
}

/// What is stored already does not hold up a save of something else.
#[tokio::test]
async fn a_pair_that_is_there_already_does_not_block_other_changes() {
    lab(|lab| async move {
        lab.provider("codex", THEIRS, THEIR_KEY, None).await;
        let toml = format!(
            "model_provider = \"codeg\"\n\n{}",
            table("codeg", THEIRS, "requires_openai_auth = true\n")
        );
        lab.write(&lab.codex_file("config.toml"), &toml);
        let auth = json!({ "OPENAI_API_KEY": MY_KEY });
        lab.write(&lab.codex_file("auth.json"), &auth.to_string());
        let same = env(&[
            ("OPENAI_BASE_URL", THEIRS),
            ("OPENAI_API_KEY", MY_KEY),
            ("OTHER", "1"),
        ]);
        lab.save_env(AgentType::Codex, &same, None).await.unwrap();
        let edited = format!("model = \"another\"\n{toml}");
        lab.save_codex(&edited, &toml, auth).await.unwrap();
        assert!(lab.read_codex("config.toml").contains("another"));

        let typed = json!({ "OPENAI_API_KEY": "made-up-second-own-key" });
        let error = lab.save_codex(&edited, &edited, typed).await.unwrap_err();
        assert!(error.contains(BELONGS), "{error}");
    })
    .await;
}

/// Codex with no provider in use talks to OpenAI: the address of a table it
/// does not use is not handed to the session with the user's key.
#[tokio::test]
async fn an_unused_table_gives_a_session_no_address() {
    lab(|lab| async move {
        let toml = table("codeg", THEIRS, "");
        lab.write(&lab.codex_file("config.toml"), &toml);
        let auth = json!({ "OPENAI_API_KEY": MY_KEY }).to_string();
        lab.write(&lab.codex_file("auth.json"), &auth);
        lab.save_env(AgentType::Codex, &env(&[("A", "1")]), None)
            .await
            .unwrap();
        assert_eq!(
            lab.launch(AgentType::Codex).await,
            (None, Some(MY_KEY.to_string()))
        );
    })
    .await;
}

// ─── Gemini ─────────────────────────────────────────────────────────────

const GEMINI_URL: &str = "GOOGLE_GEMINI_BASE_URL";
const GEMINI_KEY: &str = "GEMINI_API_KEY";

#[tokio::test]
async fn geminis_variables_and_file_do_not_pair_the_users_key_with_a_provider() {
    lab(|lab| async move {
        let id = lab.provider("gemini", THEIRS, THEIR_KEY, None).await;
        let theirs = env(&[(GEMINI_URL, THEIRS), (GEMINI_KEY, THEIR_KEY)]);
        let mixed = env(&[(GEMINI_URL, THEIRS), (GEMINI_KEY, MY_KEY)]);
        lab.save_env(AgentType::Gemini, &theirs, Some(id))
            .await
            .unwrap();
        let config = json!({ "env": theirs });
        lab.save_config(AgentType::Gemini, config).await.unwrap();

        let error = lab
            .save_env(AgentType::Gemini, &mixed, None)
            .await
            .expect_err("refused");
        assert!(error.contains(BELONGS), "{error}");
        assert_eq!(lab.bound(AgentType::Gemini).await, Some(id));

        // Unbound, the file still has the provider's address: a key alone
        // would end up next to it.
        let key = env(&[(GEMINI_KEY, MY_KEY)]);
        lab.save_env(AgentType::Gemini, &key, None).await.unwrap();
        let before = std::fs::read_to_string(lab.gemini_file()).unwrap();
        let error = lab
            .save_config(AgentType::Gemini, json!({ "env": key }))
            .await
            .expect_err("refused");
        assert!(error.contains(BELONGS), "{error}");
        assert_eq!(std::fs::read_to_string(lab.gemini_file()).unwrap(), before);

        let own = json!({ "env": { GEMINI_URL: MINE, GEMINI_KEY: MY_KEY } });
        lab.save_config(AgentType::Gemini, own).await.unwrap();
        assert_eq!(lab.launch(AgentType::Gemini).await, mine());

        let saved = acp_update_agent_preferences_core(
            AgentType::Gemini,
            true,
            mixed,
            None,
            None,
            None,
            &lab.db,
            &EventEmitter::Noop,
        )
        .await;
        let error = saved.expect_err("refused").to_string();
        assert!(error.contains(BELONGS), "{error}");
        assert_eq!(lab.launch(AgentType::Gemini).await, mine());
    })
    .await;
}

/// The first binding keeps what was there, a change of provider does not
/// replace it, and an address that is a provider's by now is not offered.
#[tokio::test]
async fn what_was_there_before_the_first_binding_is_kept() {
    lab(|lab| async move {
        let own = json!({ "env": {
            GEMINI_URL: MINE, GEMINI_KEY: MY_KEY, "GEMINI_MODEL": "my-model",
        }});
        lab.write(&lab.gemini_file(), &own.to_string());
        let first = lab.provider("gemini", THEIRS, THEIR_KEY, None).await;
        let second = lab
            .provider("gemini", "https://second.example", "made-up-2", Some("m2"))
            .await;
        assert_eq!(own_endpoint(&lab.db.conn, AgentType::Gemini).await, None);
        for (id, url, key) in [
            (first, THEIRS, THEIR_KEY),
            (second, "https://second.example", "made-up-2"),
        ] {
            let sent = env(&[(GEMINI_URL, url), (GEMINI_KEY, key)]);
            lab.save_env(AgentType::Gemini, &sent, Some(id))
                .await
                .unwrap();
            let config = json!({ "env": sent });
            lab.save_config(AgentType::Gemini, config).await.unwrap();
            let kept = own_endpoint(&lab.db.conn, AgentType::Gemini).await;
            let kept = kept.expect("kept").env;
            assert_eq!(
                kept,
                env(&[(GEMINI_URL, MINE), ("GEMINI_MODEL", "my-model")])
            );
        }
        lab.provider("codex", &format!("{MINE}/"), "made-up-3", None)
            .await;
        let kept = own_endpoint(&lab.db.conn, AgentType::Gemini).await;
        assert_eq!(
            kept.expect("kept").env,
            env(&[("GEMINI_MODEL", "my-model")])
        );
    })
    .await;
}

/// A provider saved without a key: the user's is not left next to its address.
#[tokio::test]
async fn a_provider_without_a_key_does_not_get_the_users() {
    lab(|lab| async move {
        let id = lab.provider("gemini", THEIRS, "", None).await;
        let sent = env(&[(GEMINI_URL, MINE), (GEMINI_KEY, MY_KEY)]);
        lab.save_env(AgentType::Gemini, &sent, Some(id))
            .await
            .unwrap();
        assert_eq!(
            lab.row(AgentType::Gemini).await,
            env(&[(GEMINI_URL, THEIRS)])
        );
        assert_eq!(
            lab.launch(AgentType::Gemini).await,
            (Some(THEIRS.to_string()), None)
        );
    })
    .await;

    lab(|lab| async move {
        own_codex(&lab).await;
        let id = lab.provider("codex", THEIRS, "", None).await;
        lab.save_env(AgentType::Codex, &env(&[]), Some(id))
            .await
            .unwrap();
        assert_eq!(
            lab.launch(AgentType::Codex).await,
            (Some(THEIRS.to_string()), None)
        );
        assert!(lab.read_codex("auth.json").contains(MY_KEY));
    })
    .await;
}

// ─── Whose address, whose key ───────────────────────────────────────────

#[tokio::test]
async fn an_address_is_the_same_however_it_is_written() {
    lab(|lab| async move {
        lab.provider("codex", THEIRS, THEIR_KEY, None).await;
        lab.provider("gemini", THEIRS, "made-up-other-key", None)
            .await;
        lab.provider("codex", "https://api.openai.com/v1", "made-up-saved", None)
            .await;
        let addresses = Addresses::load(&lab.db.conn).await.unwrap();
        let check = |url: &str, key: &str| {
            let pair = Pair::new(Some(url), Some(key)).unwrap();
            addresses.check(&[], std::slice::from_ref(&pair))
        };
        for url in [
            THEIRS,
            " https://gateway.example/v1/ ",
            "HTTPS://Gateway.Example:443/v1",
            "https://user@gateway.example/v1#x",
        ] {
            assert!(check(url, MY_KEY).unwrap_err().contains(BELONGS), "{url}");
            assert!(addresses.has(url), "{url}");
            // Any key saved for this address may go there.
            check(url, THEIR_KEY).unwrap();
            check(url, " made-up-other-key ").unwrap();
        }
        for url in [
            MINE,
            "https://gateway.example/v2",
            "https://gateway.example:8443/v1",
            "not an address",
            // The maker's own service is not a provider's.
            "https://api.openai.com/v1",
        ] {
            check(url, MY_KEY).unwrap();
            assert!(!addresses.has(url), "{url}");
        }
        assert_eq!(Pair::new(Some(THEIRS), Some(" ")), None);
        assert_eq!(Pair::new(None, Some(MY_KEY)), None);
    })
    .await;
}
