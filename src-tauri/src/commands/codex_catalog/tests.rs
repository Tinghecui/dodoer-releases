use super::*;
use crate::acp::codex_catalog_commit::tests::{native_body, serve, Env, AUTH, NATIVE_INTENT};
use crate::acp::codex_catalog_commit::{AUTH_REL, CONFIG_REL};
use crate::db::test_helpers::fresh_in_memory_db;
use serde_json::json;

#[tokio::test]
async fn broken_auth_refuses_a_binding_without_replacing_any_file() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    for broken in ["{\"tokens\": {", "[1,2]", "not json", "  ", ""] {
        env.write(AUTH_REL, broken);
        env.write(CONFIG_REL, "# keep original\n");
        let error = commit_user_change_at(
            &db,
            &env.home(),
            &env.cache,
            &CodexUserChange::reapply(FetchPolicy::IfNeeded),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "invalid_config");
        assert!(error.message.contains("invalid codex auth.json"));
        assert_eq!(env.read(AUTH_REL).as_deref(), Some(broken));
        assert_eq!(env.read(CONFIG_REL).as_deref(), Some("# keep original\n"));
    }
}

/// An unbind publishes the official login while the binding is still
/// recorded. The provider's key goes from the table the binding record names
/// and from auth.json's `OPENAI_API_KEY` (an earlier build's copy); a table
/// the user switched to keeps its key, even one with the same value.
#[tokio::test]
async fn unbinding_commits_the_official_provider_without_a_panel_save() {
    let db = codex_db().await;
    let env = Env::new();
    let login = r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#;
    env.write(AUTH_REL, login);
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &CodexUserChange::reapply(FetchPolicy::IfNeeded),
    )
    .await
    .unwrap();
    assert_eq!(
        commit::bearer_token(&env.read(CONFIG_REL).unwrap()).as_deref(),
        Some("sk-third")
    );
    env.write(
        AUTH_REL,
        r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-third","tokens":{"access_token":"fake-login"}}"#,
    );
    env.write(
        CONFIG_REL,
        "model_provider = \"mine\"\n\n[model_providers.codeg]\nname = \"codeg\"\nbase_url = \"https://example.invalid/v1\"\nexperimental_bearer_token = \"sk-third\"\n\n[model_providers.mine]\nname = \"mine\"\nbase_url = \"https://mine.example/v1\"\nexperimental_bearer_token = \"sk-mine\"\n\n[model_providers.same]\nname = \"same\"\nbase_url = \"https://same.example/v1\"\nexperimental_bearer_token = \"sk-third\"\n",
    );
    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let config = env.read(CONFIG_REL).unwrap();
    assert!(!config.contains("model_provider ="), "{config}");
    assert!(!config.contains("[model_providers.codeg]"), "{config}");
    assert!(config.contains("sk-mine"), "{config}");
    // The user's own table with the same key is not the one dodoer wrote.
    assert!(
        config.contains("[model_providers.same]") && config.contains("sk-third"),
        "{config}"
    );
    let auth: Value = serde_json::from_str(&env.read(AUTH_REL).unwrap()).unwrap();
    assert_eq!(auth["OPENAI_API_KEY"], Value::Null);
    assert_eq!(auth["tokens"]["access_token"], "fake-login");
}

/// An earlier build's binding left its key in auth.json; the provider's key
/// was then replaced in the database before the files were rewritten. The
/// old key the edit passes on still goes from auth.json and from the copy of
/// the official login.
#[tokio::test]
async fn a_rotated_key_from_an_earlier_build_leaves_auth_json() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-new", None).await;
    bind(&db, Some(id)).await;
    env.write(
        CONFIG_REL,
        "model_provider = \"codeg\"\n\n[model_providers.codeg]\nname = \"codeg\"\nbase_url = \"https://example.invalid/v1\"\nrequires_openai_auth = true\n",
    );
    env.write(
        AUTH_REL,
        r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-old","tokens":{"access_token":"fake-login"}}"#,
    );
    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.retired_keys = vec!["sk-old".into()];
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let auth = env.read(AUTH_REL).unwrap();
    assert!(!auth.contains("sk-old"), "{auth}");
    assert!(auth.contains("fake-login"), "{auth}");
    let backup = env.read("codeg-codex-official-auth.json").unwrap();
    assert!(!backup.contains("sk-old"), "{backup}");
    assert!(backup.contains("fake-login"), "{backup}");
}

/// A binding onto the user's own table replaces how it authenticates; the
/// unbind gives the table its token, `env_key` and OpenAI auth back.
#[tokio::test]
async fn unbinding_gives_the_users_table_its_own_authentication_back() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(
        AUTH_REL,
        r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#,
    );
    env.write(
        CONFIG_REL,
        "model_provider = \"mine\"\n\n[model_providers.mine]\nname = \"mine\"\nbase_url = \"https://mine.example/v1\"\nexperimental_bearer_token = \"sk-mine\"\nenv_key = \"MINE_KEY\"\nenv_key_instructions = \"set MINE_KEY\"\nrequires_openai_auth = true\n",
    );
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    // A second commit while bound keeps what the first one recorded.
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let bound: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &bound["model_providers"]["mine"];
    assert_eq!(mine["experimental_bearer_token"].as_str(), Some("sk-third"));
    assert!(mine.get("env_key").is_none() && mine.get("requires_openai_auth").is_none());

    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &config["model_providers"]["mine"];
    // The address goes back with the credentials that belong to it.
    assert_eq!(mine["base_url"].as_str(), Some("https://mine.example/v1"));
    assert_eq!(mine["experimental_bearer_token"].as_str(), Some("sk-mine"));
    assert_eq!(mine["env_key"].as_str(), Some("MINE_KEY"));
    assert_eq!(mine["env_key_instructions"].as_str(), Some("set MINE_KEY"));
    assert_eq!(mine["requires_openai_auth"].as_bool(), Some(true));
    assert!(env.read("codeg-codex-bound-key.json").is_none());
}

const MINE: &str = "model_provider = \"mine\"\n\n[model_providers.mine]\nname = \"mine\"\nbase_url = \"https://mine.example/v1\"\nexperimental_bearer_token = \"sk-mine\"\nrequires_openai_auth = true\n";

/// An address the user set on their table while it was bound is theirs and
/// stays; the table's old credentials belong to its old address and are not
/// put back next to the new one.
#[tokio::test]
async fn an_address_changed_while_bound_keeps_the_old_credentials_away() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(CONFIG_REL, MINE);
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let edited = env
        .read(CONFIG_REL)
        .unwrap()
        .replace("https://example.invalid/v1", "https://typed.example/v1");
    env.write(CONFIG_REL, &edited);
    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &config["model_providers"]["mine"];
    assert_eq!(mine["base_url"].as_str(), Some("https://typed.example/v1"));
    assert!(mine.get("experimental_bearer_token").is_none(), "{config}");
    assert!(mine.get("requires_openai_auth").is_none(), "{config}");
}

/// A provider with no remote model list may have no key. Binding it onto the
/// user's table still replaces the table's address and authentication, so it
/// is recorded the same way: also when a bound key is changed to none.
#[tokio::test]
async fn a_binding_with_no_key_gives_the_users_table_back_too() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(CONFIG_REL, MINE);
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    let keyed = add_provider(&db, "https://keyed.example/v1", "sk-third", None).await;
    bind(&db, Some(keyed)).await;
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let keyless = add_provider(&db, "https://keyless.example/v1", "", None).await;
    bind(&db, Some(keyless)).await;
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let bound: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &bound["model_providers"]["mine"];
    assert_eq!(
        mine["base_url"].as_str(),
        Some("https://keyless.example/v1")
    );
    assert!(mine.get("experimental_bearer_token").is_none(), "{bound}");
    assert!(env.read("codeg-codex-bound-key.json").is_some());

    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &config["model_providers"]["mine"];
    assert_eq!(mine["base_url"].as_str(), Some("https://mine.example/v1"));
    assert_eq!(mine["experimental_bearer_token"].as_str(), Some("sk-mine"));
    assert_eq!(mine["requires_openai_auth"].as_bool(), Some(true));
    assert!(env.read("codeg-codex-bound-key.json").is_none());
}

/// The first binding onto the user's table is one with no key: the table's
/// `env_key` goes too, or codex would send that variable's key to the bound
/// provider's address. The unbind puts it back.
#[tokio::test]
async fn a_first_binding_with_no_key_drops_the_tables_env_key() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(
        CONFIG_REL,
        "model_provider = \"mine\"\n\n[model_providers.mine]\nname = \"mine\"\nbase_url = \"https://mine.example/v1\"\nenv_key = \"MINE_KEY\"\nenv_key_instructions = \"set MINE_KEY\"\n",
    );
    let keyless = add_provider(&db, "https://keyless.example/v1", "", None).await;
    bind(&db, Some(keyless)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let bound: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &bound["model_providers"]["mine"];
    assert_eq!(
        mine["base_url"].as_str(),
        Some("https://keyless.example/v1")
    );
    assert!(mine.get("env_key").is_none(), "{bound}");
    assert!(mine.get("env_key_instructions").is_none(), "{bound}");

    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    let mine = &config["model_providers"]["mine"];
    assert_eq!(mine["base_url"].as_str(), Some("https://mine.example/v1"));
    assert_eq!(mine["env_key"].as_str(), Some("MINE_KEY"));
    assert_eq!(mine["env_key_instructions"].as_str(), Some("set MINE_KEY"));
}

/// The files go official before the binding is cleared, so an unbind that
/// fails leaves the binding recorded and the next try finishes it.
#[tokio::test]
async fn failed_official_restore_keeps_unbinding_retryable() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &CodexUserChange::reapply(FetchPolicy::IfNeeded),
    )
    .await
    .unwrap();
    env.write("codeg-codex-official-auth.json", "{broken");
    let mut change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    change.return_to_official = true;
    assert!(commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .is_err());
    assert_eq!(bound_provider(&db).await.unwrap(), Some(id));
    assert!(env.read(CONFIG_REL).unwrap().contains("sk-third"));
    env.write(
        "codeg-codex-official-auth.json",
        r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#,
    );
    commit_user_change_at(&db, &env.home(), &env.cache, &change)
        .await
        .unwrap();
    assert!(!env.read(CONFIG_REL).unwrap().contains("sk-third"));
    assert!(env.read(AUTH_REL).unwrap().contains("fake-login"));
}

const CUSTOMS: &str = r#"{"customs":[{"slug":"gw/x","base":"gpt-5.6-sol"}],"default":"gw/x"}"#;

#[tokio::test]
async fn panel_preview_uses_the_same_credential_as_the_active_provider() {
    let db = codex_db().await;
    let env = Env::new();
    let config = |key: &str| {
        format!("model_provider = \"codeg\"\n[model_providers.codeg]\nbase_url = \"https://example.invalid/v1\"\nexperimental_bearer_token = \"{key}\"\n")
    };
    env.write(CONFIG_REL, &config("disk-token"));
    for (draft, auth, expected) in [
        (
            Some(config("draft-token")),
            r#"{"OPENAI_API_KEY":"old-key"}"#,
            "draft-token",
        ),
        (None, "{}", "disk-token"),
        (
            Some(String::new()),
            r#"{"OPENAI_API_KEY":"old-key"}"#,
            "old-key",
        ),
    ] {
        env.write(AUTH_REL, auth);
        // Loaded from disk: a draft key that differs was typed.
        let params = CodexCatalogRequestParams {
            key_source: KeySource::CodexAuth,
            config_toml: draft,
            config_toml_baseline: Some(config("disk-token")),
            ..inline("https://example.invalid/v1", "")
        };
        let request = draft_request(&db, &env.published(), &params).await.unwrap();
        let expected_request = draft_request(
            &db,
            &env.published(),
            &inline("https://example.invalid/v1", expected),
        )
        .await
        .unwrap();
        assert_eq!(request.key_digest(), expected_request.key_digest());
    }
}

/// A panel opened before an unbind still carries the provider's key in its
/// draft. Fetching with it sends neither that key — also once the provider
/// is deleted, so no stored key matches — nor the published one to an
/// address the published files do not use. A draft that brings no baseline
/// cannot show where its key came from and is refused too.
#[tokio::test]
async fn a_panel_left_open_after_an_unbind_does_not_send_the_providers_key() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(AUTH_REL, r#"{"OPENAI_API_KEY":"panel-key"}"#);
    env.write(CONFIG_REL, "model = \"gpt-5.5\"\n");
    let loaded =
        "model_provider = \"codeg\"\n[model_providers.codeg]\nexperimental_bearer_token = \"sk-provider\"\n";
    let params = CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        config_toml: Some(loaded.into()),
        config_toml_baseline: Some(loaded.into()),
        ..inline("https://other.test/v1", "")
    };
    let e = draft_request(&db, &env.published(), &params)
        .await
        .unwrap_err();
    assert_eq!(e.code, "key_source_unconfirmed");

    let unconfirmed = CodexCatalogRequestParams {
        config_toml_baseline: None,
        ..params
    };
    let e = draft_request(&db, &env.published(), &unconfirmed)
        .await
        .unwrap_err();
    assert_eq!(e.code, "key_source_unconfirmed");
}

/// Two panels on two providers: the older one, loaded with provider X, asks
/// for X's list after the other published provider Y. Y's key goes only to
/// Y's address; for X's address the request is refused.
#[tokio::test]
async fn an_older_panel_never_sends_the_newer_providers_key_to_its_address() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(AUTH_REL, "{}");
    let config = |url: &str, key: &str| {
        format!("model_provider = \"codeg\"\n[model_providers.codeg]\nbase_url = \"{url}\"\nexperimental_bearer_token = \"{key}\"\n")
    };
    env.write(CONFIG_REL, &config("https://y.test/v1", "sk-y"));
    let loaded = config("https://x.test/v1", "sk-x");
    let params = |url: &str| CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        config_toml: Some(loaded.clone()),
        config_toml_baseline: Some(loaded.clone()),
        ..inline(url, "")
    };
    let e = draft_request(&db, &env.published(), &params("https://x.test/v1"))
        .await
        .unwrap_err();
    assert_eq!(e.code, "key_source_unconfirmed");

    let request = draft_request(&db, &env.published(), &params("https://y.test/v1/"))
        .await
        .unwrap();
    let expected = draft_request(&db, &env.published(), &inline("https://y.test/v1", "sk-y"))
        .await
        .unwrap();
    assert_eq!(request.key_digest(), expected.key_digest());
}

/// The draft makes active another table the baseline already has, with its
/// own key: that key was carried over, not typed, and goes only to the list
/// URL the published files fetch from.
#[tokio::test]
async fn switching_to_another_loaded_table_does_not_make_its_key_typed() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(AUTH_REL, "{}");
    let tables = "[model_providers.a]\nbase_url = \"https://a.test/v1\"\nexperimental_bearer_token = \"sk-a\"\n[model_providers.b]\nbase_url = \"https://b.test/v1\"\nexperimental_bearer_token = \"sk-b\"\n";
    let loaded = format!("model_provider = \"a\"\n{tables}");
    env.write(CONFIG_REL, &loaded);
    let params = CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        config_toml: Some(format!("model_provider = \"b\"\n{tables}")),
        config_toml_baseline: Some(loaded.clone()),
        ..inline("https://b.test/v1", "")
    };
    let e = draft_request(&db, &env.published(), &params)
        .await
        .unwrap_err();
    assert_eq!(e.code, "key_source_unconfirmed");
}

/// A key the draft did not type — the published one included — goes only
/// to the list URL the published files fetch from: not to an address the
/// draft changed, nor to another list URL for the published address.
#[tokio::test]
async fn an_untyped_key_goes_only_to_the_published_list_url() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(AUTH_REL, "{}");
    let config = "model_provider = \"codeg\"\n[model_providers.codeg]\nbase_url = \"https://y.test/v1\"\nexperimental_bearer_token = \"sk-y\"\n";
    env.write(CONFIG_REL, config);
    let params = |url: &str, catalog_url: Option<&str>| CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        catalog_url: catalog_url.map(str::to_string),
        config_toml: Some(config.replace("https://y.test/v1", url)),
        config_toml_baseline: Some(config.into()),
        ..inline(url, "")
    };
    for (url, catalog_url) in [
        ("https://x.test/v1", None),
        ("https://y.test/v1", Some("https://x.test/models")),
    ] {
        let e = draft_request(&db, &env.published(), &params(url, catalog_url))
            .await
            .unwrap_err();
        assert_eq!(e.code, "key_source_unconfirmed", "{url} {catalog_url:?}");
    }
    let request = draft_request(&db, &env.published(), &params("https://y.test/v1", None))
        .await
        .unwrap();
    let expected = draft_request(&db, &env.published(), &inline("https://y.test/v1", "sk-y"))
        .await
        .unwrap();
    assert_eq!(request.key_digest(), expected.key_digest());
}

async fn codex_db() -> AppDatabase {
    let db = fresh_in_memory_db().await;
    agent_setting_service::ensure_defaults(
        &db.conn,
        &[agent_setting_service::AgentDefaultInput {
            agent_type: AgentType::Codex,
            registry_id: crate::acp::registry::registry_id_for(AgentType::Codex).to_string(),
            default_sort_order: 0,
        }],
    )
    .await
    .unwrap();
    db
}

async fn add_provider(db: &AppDatabase, url: &str, key: &str, model: Option<&str>) -> i32 {
    model_provider_service::create(
        &db.conn,
        "relay".into(),
        url.into(),
        key.into(),
        "codex".into(),
        model.map(str::to_string),
    )
    .await
    .unwrap()
    .id
}

async fn bind(db: &AppDatabase, provider: Option<i32>) {
    agent_setting_service::update(
        &db.conn,
        AgentType::Codex,
        agent_setting_service::AgentSettingsUpdate {
            enabled: true,
            env_json: None,
            model_provider_id: provider,
        },
    )
    .await
    .unwrap();
}

async fn set_provider_model(db: &AppDatabase, id: i32, model: &str) {
    use sea_orm::{ActiveModelTrait, IntoActiveModel, Set};
    let row = model_provider_service::get_by_id(&db.conn, id)
        .await
        .unwrap()
        .unwrap();
    let mut active = row.into_active_model();
    active.model = Set(Some(model.to_string()));
    active.update(&db.conn).await.unwrap();
}

fn panel_save(intent: &str, toml: &str, baseline: &str) -> CodexUserChange {
    CodexUserChange {
        return_to_official: false,
        panel_intent: Some(intent.into()),
        toml_base: Some(toml.into()),
        toml_baseline: Some(baseline.into()),
        sandbox: None,
        auth_text: Some(AUTH.into()),
        fetch: FetchPolicy::IfNeeded,
        retired_keys: Vec::new(),
        provider_table: None,
    }
}

fn inline(base: &str, key: &str) -> CodexCatalogRequestParams {
    CodexCatalogRequestParams {
        base_url: base.into(),
        catalog_url: None,
        key_source: KeySource::Inline {
            api_key: key.into(),
        },
        config_toml: None,
        config_toml_baseline: None,
        format: None,
    }
}

#[test]
fn key_sources_arrive_tagged_with_camel_case_fields() {
    let parse = |v: Value| serde_json::from_value::<KeySource>(v).unwrap();
    assert!(matches!(
        parse(json!({"kind": "inline", "apiKey": "sk"})),
        KeySource::Inline { api_key } if api_key == "sk"
    ));
    assert!(matches!(
        parse(json!({"kind": "provider", "providerId": 4})),
        KeySource::Provider {
            provider_id: 4,
            api_key: None
        }
    ));
    assert!(matches!(
        parse(json!({"kind": "codexAuth"})),
        KeySource::CodexAuth
    ));
    let params: CodexCatalogRequestParams = serde_json::from_value(json!({
        "baseUrl": "https://r/v1",
        "keySource": {"kind": "codexAuth"},
        "format": "openai_list",
    }))
    .unwrap();
    assert_eq!(params.format, Some(CatalogFormat::OpenaiList));
}

#[test]
fn catalog_errors_carry_their_code_through_the_save_commands() {
    let e = err("no_usable_models", "nothing usable").with_param("n", "0");
    let text = to_acp_error(e).to_string();
    let (message, tag) = text.rsplit_once(endpoint::ERROR_MARKER).unwrap();
    assert!(message.contains("nothing usable"));
    let tag: Value = serde_json::from_str(tag).unwrap();
    assert_eq!(
        tag,
        json!({"code": "no_usable_models", "params": {"n": "0"}})
    );
}

#[tokio::test]
async fn a_bound_providers_endpoint_key_and_list_reach_codex() {
    let env = Env::new();
    let db = codex_db().await;
    let (base, _hits) = serve(vec![(200, native_body(&["r1", "r2"]))]).await;
    env.write(
        CONFIG_REL,
        "# mine\nmodel_provider = \"codeg\"\n\n[model_providers.codeg]\nrequires_openai_auth = false\n\n[model_providers.codeg.http_headers]\nx-openai-actor-authorization = \"ext\"\n",
    );
    let id = add_provider(&db, &base, "sk-p", Some(NATIVE_INTENT)).await;
    bind(&db, Some(id)).await;

    let done = commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &CodexUserChange::reapply(FetchPolicy::IfNeeded),
    )
    .await
    .unwrap();
    assert!(done.fetch_error.is_none());
    let config = env.read(CONFIG_REL).unwrap();
    assert!(config.starts_with("# mine\n"), "{config}");
    let parts = commit::codeg_provider_parts(&config).unwrap();
    assert_eq!(parts.base_url, base);
    // The user's own choices on the provider survive a bind.
    assert!(config.contains("requires_openai_auth = false"));
    assert!(config.contains("x-openai-actor-authorization = \"ext\""));
    assert_eq!(commit::bearer_token(&config).as_deref(), Some("sk-p"));
    assert!(env.read(AUTH_REL).is_none());
    assert_eq!(env.catalog_slugs(), ["r1", "r2"]);
    let meta = env.meta();
    assert_eq!(meta.binding(), Binding::Provider(id));
    assert_eq!(env.read(catalog::SOURCE_REL).unwrap(), NATIVE_INTENT);

    // Nothing left to apply; the provider changing its list in the database
    // (config-sync, say) is.
    let status = status_at(&db, &env.home()).await.unwrap();
    assert!(!status.pending_local_changes);
    assert!(status.publishes_catalog);
    set_provider_model(&db, id, CUSTOMS).await;
    assert!(
        status_at(&db, &env.home())
            .await
            .unwrap()
            .pending_local_changes
    );
}

/// A bound provider without a key of its own must not have the key already
/// in auth.json (the user's, for another endpoint) sent to its `/models`.
#[tokio::test]
async fn a_keyless_bound_provider_never_borrows_the_panels_key() {
    let env = Env::new();
    let db = codex_db().await;
    let (base, hits) = serve(vec![(200, native_body(&["r1"]))]).await;
    let personal = r#"{"OPENAI_API_KEY":"sk-personal","tokens":{"keep":"me"}}"#;
    env.write(AUTH_REL, personal);
    env.write(CONFIG_REL, "model_provider = \"codeg\"\n");
    let id = add_provider(&db, &base, "  ", Some(NATIVE_INTENT)).await;
    bind(&db, Some(id)).await;

    for fetch in [FetchPolicy::IfNeeded, FetchPolicy::Force] {
        let e = commit_user_change_at(
            &db,
            &env.home(),
            &env.cache,
            &CodexUserChange::reapply(fetch),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, "missing_api_key");
    }
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(env.read(AUTH_REL).unwrap(), personal);
    assert_eq!(
        env.read(CONFIG_REL).unwrap(),
        "model_provider = \"codeg\"\n"
    );

    // Without a provider source there is nothing to fetch: the bind goes on.
    set_provider_model(&db, id, CUSTOMS).await;
    commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &CodexUserChange::reapply(FetchPolicy::IfNeeded),
    )
    .await
    .unwrap();
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_bound_providers_model_decides_the_root_model() {
    let env = Env::new();
    let db = codex_db().await;
    env.write(CONFIG_REL, "model = \"old\"\n");
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    // No model at all: codex's own list, and its own default.
    let id = add_provider(&db, "https://relay.test/v1", "sk-p", None).await;
    bind(&db, Some(id)).await;
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    assert!(config.get("model").is_none());
    assert!(config.get("model_catalog_json").is_none());
    assert_eq!(config["model_provider"].as_str(), Some("codeg"));

    // A legacy plain slug is a custom model of its own, and the default.
    set_provider_model(&db, id, "gw/legacy").await;
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    assert_eq!(config["model"].as_str(), Some("gw/legacy"));
    assert_eq!(
        config["model_catalog_json"].as_str(),
        Some(catalog::CATALOG_REL)
    );
    assert_eq!(env.catalog_slugs()[0], "gw/legacy");
}

#[tokio::test]
async fn a_panel_save_publishes_its_intent_and_refuses_hand_edits_of_managed_keys() {
    let env = Env::new();
    let db = codex_db().await;
    let toml = "model_provider = \"codeg\"\n\n[model_providers.codeg]\nbase_url = \"https://relay.test/v1\"\n";
    env.write(CONFIG_REL, toml);
    commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &panel_save(CUSTOMS, toml, toml),
    )
    .await
    .unwrap();
    let written = env.read(CONFIG_REL).unwrap();
    assert!(written.contains("model_catalog_json = \"codeg-model-catalog.json\""));
    assert!(written.contains("model = \"gw/x\""));
    assert_eq!(env.read(catalog::SOURCE_REL).unwrap(), CUSTOMS);

    // The raw editor changed root `model` while codeg manages it.
    let edited = written.replace("model = \"gw/x\"", "model = \"other\"");
    let e = commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &panel_save(CUSTOMS, &edited, &written),
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, "managed_key_edited");
    assert_eq!(env.read(CONFIG_REL).unwrap(), written);

    // Cleared: codex's own list again, the user's model choice is theirs.
    let mine = written.replace("model = \"gw/x\"", "model = \"mine\"");
    commit_user_change_at(&db, &env.home(), &env.cache, &panel_save("", &mine, &mine))
        .await
        .unwrap();
    let released = env.read(CONFIG_REL).unwrap();
    assert!(!released.contains("model_catalog_json"), "{released}");
    assert!(released.contains("model = \"mine\""));
    assert!(env.read(catalog::SOURCE_REL).is_none());
}

/// The preview says what a save would set codeg's keys to, and writes
/// nothing — nor asks the provider or codex.
#[tokio::test]
async fn a_preview_shows_the_managed_keys_a_save_would_set_and_writes_nothing() {
    let env = Env::new();
    let toml = "model = \"mine\"\nmodel_provider = \"codeg\"\n\n[model_providers.codeg]\nbase_url = \"https://relay.test/v1\"\n";
    env.write(CONFIG_REL, toml);
    let params = |model_list: &str, config: &str| CodexPlanPreviewParams {
        config_toml: config.to_string(),
        auth_json: Some(AUTH.to_string()),
        model_list: Some(model_list.to_string()),
    };
    let preview = plan_preview_at(&env.home(), &env.cache, &params(CUSTOMS, toml))
        .await
        .unwrap();
    assert!(preview.manages_catalog);
    assert_eq!(preview.default_model.as_deref(), Some("gw/x"));
    assert!(preview
        .final_toml
        .contains("model_catalog_json = \"codeg-model-catalog.json\""));
    assert!(preview.final_toml.contains("model = \"gw/x\""));
    // Nothing on disk moved.
    assert_eq!(env.read(CONFIG_REL).unwrap(), toml);
    assert!(env.read(catalog::CATALOG_REL).is_none());

    // Codex's own list: codeg's reference goes, the user's model stays.
    let published = toml.replace(
        "model = \"mine\"",
        "model = \"mine\"\nmodel_catalog_json = \"codeg-model-catalog.json\"",
    );
    let preview = plan_preview_at(&env.home(), &env.cache, &params("", &published))
        .await
        .unwrap();
    assert!(!preview.manages_catalog);
    assert!(
        !preview.final_toml.contains("model_catalog_json"),
        "{}",
        preview.final_toml
    );
    assert!(preview.final_toml.contains("model = \"mine\""));

    // A provider source with no list anywhere: the stand-in a save would
    // build, and it says so.
    let source = r#"{"customs":[],"default":"glm-5.2","catalog":{"format":"native"}}"#;
    let preview = plan_preview_at(&env.home(), &env.cache, &params(source, toml))
        .await
        .unwrap();
    assert!(preview.manages_catalog);
    assert_eq!(preview.default_model.as_deref(), Some("glm-5.2"));
    assert_eq!(preview.warnings, ["no_provider_list"]);
}

#[tokio::test]
async fn the_panels_key_cannot_fetch_a_bound_providers_list() {
    let env = Env::new();
    let db = codex_db().await;
    let id = add_provider(&db, "https://relay.test/v1", "sk-p", None).await;
    bind(&db, Some(id)).await;
    let params = CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        ..inline("https://relay.test/v1", "")
    };
    let e = fetch_at(&db, &env.home(), &env.cache, &params)
        .await
        .unwrap_err();
    assert_eq!(e.code, "key_source_not_allowed");
    // Without a key nothing is sent at all.
    bind(&db, None).await;
    let e = fetch_at(&db, &env.home(), &env.cache, &params)
        .await
        .unwrap_err();
    assert_eq!(e.code, "missing_api_key");
}

#[tokio::test]
async fn a_fetched_list_is_cached_for_its_request_and_published_by_the_save() {
    let env = Env::new();
    let db = codex_db().await;
    let (base, hits) = serve(vec![(200, native_body(&["r1", "r2"]))]).await;
    let view = fetch_at(&db, &env.home(), &env.cache, &inline(&base, "sk-test"))
        .await
        .unwrap();
    assert_eq!(view.format, CatalogFormat::Native);
    assert_eq!(view.counts.total, 2);
    assert_eq!(view.host, "127.0.0.1");

    let cached = cached_at(&db, &env.home(), &env.cache, &inline(&base, "sk-test"))
        .await
        .unwrap();
    assert_eq!(cached.catalog.unwrap().request_seq, view.request_seq);
    // Another key is another request.
    let other = cached_at(&db, &env.home(), &env.cache, &inline(&base, "sk-other"))
        .await
        .unwrap();
    assert_eq!(other.mismatch, Some("none"));
    let nothing = published_at(&db, &env.home(), &inline(&base, "sk-test"))
        .await
        .unwrap();
    assert_eq!(nothing.mismatch, Some("none"));

    // The save right after uses the fetch instead of asking again.
    let toml =
        format!("model_provider = \"codeg\"\n\n[model_providers.codeg]\nbase_url = \"{base}\"\n");
    env.write(CONFIG_REL, &toml);
    commit_user_change_at(
        &db,
        &env.home(),
        &env.cache,
        &panel_save(NATIVE_INTENT, &toml, &toml),
    )
    .await
    .unwrap();
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(env.catalog_slugs(), ["r1", "r2"]);
    let params = CodexCatalogRequestParams {
        key_source: KeySource::CodexAuth,
        ..inline(&base, "")
    };
    let published = published_at(&db, &env.home(), &params).await.unwrap();
    assert_eq!(published.catalog.unwrap().counts.total, 2);
    let other_shape = CodexCatalogRequestParams {
        format: Some(CatalogFormat::OpenaiList),
        ..params
    };
    assert_eq!(
        published_at(&db, &env.home(), &other_shape)
            .await
            .unwrap()
            .mismatch,
        Some("format")
    );
}

#[tokio::test]
async fn an_openai_list_says_which_template_each_id_would_use() {
    let env = Env::new();
    let db = codex_db().await;
    let body = json!({"object": "list", "data": [
        {"id": "gpt-5.5"},
        {"id": "gpt-5.5-mini-preview"},
        {"id": "glm-5.2", "context_length": 200000},
    ]})
    .to_string();
    let (base, _hits) = serve(vec![(200, body)]).await;
    let view = fetch_at(&db, &env.home(), &env.cache, &inline(&base, "sk-test"))
        .await
        .unwrap();
    assert_eq!(view.format, CatalogFormat::OpenaiList);
    let ids = view.ids.unwrap();
    let kind = |i: usize| serde_json::to_value(&ids[i].template).unwrap()["kind"].clone();
    assert_eq!(kind(0), "official");
    assert_eq!(kind(1), "prefix");
    assert_eq!(kind(2), "compat");
    assert_eq!(ids[2].context_window, Some(200000));
}

/// Saving preferences (enabled, env, native files) keeps a bound provider
/// bound, and its row keeps deciding codex's endpoint and key.
#[tokio::test]
async fn saving_preferences_keeps_the_provider_bound() {
    let env = Env::new();
    let db = codex_db().await;
    let id = add_provider(&db, "https://relay.test/v1", "sk-p", Some(CUSTOMS)).await;
    bind(&db, Some(id)).await;
    // The coordinator writes the configured CODEX_HOME; point it here.
    temp_env::async_with_vars([("CODEX_HOME", Some(env.home()))], async {
        crate::commands::acp::acp_update_agent_preferences_core(
            AgentType::Codex,
            true,
            std::collections::BTreeMap::new(),
            None,
            None,
            Some("model_provider = \"codeg\"\n".into()),
            &db,
            &crate::web::event_bridge::EventEmitter::Noop,
        )
        .await
        .unwrap();
    })
    .await;
    let setting = agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(setting.model_provider_id, Some(id));
    assert!(setting.enabled);
    let config = env.read(CONFIG_REL).unwrap();
    assert_eq!(
        commit::codeg_provider_parts(&config).unwrap().base_url,
        "https://relay.test/v1"
    );
    assert_eq!(commit::bearer_token(&config).as_deref(), Some("sk-p"));
}

/// The preferences write is one UPDATE without the provider column, so it
/// can never put back a binding a bind replaced.
#[tokio::test]
async fn a_preferences_write_never_touches_the_binding() {
    let db = codex_db().await;
    let a = add_provider(&db, "https://a.test/v1", "sk-a", None).await;
    let b = add_provider(&db, "https://b.test/v1", "sk-b", None).await;
    for bound in [Some(a), Some(b), None] {
        bind(&db, bound).await;
        agent_setting_service::update_preferences(
            &db.conn,
            AgentType::Codex,
            false,
            Some("{}".into()),
        )
        .await
        .unwrap();
        let now = agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(now.model_provider_id, bound);
        assert!(!now.enabled);
        assert_eq!(now.env_json.as_deref(), Some("{}"));
    }
}

/// Codex binds and unbinds take turns, so an unbind's rollback cannot land on
/// top of a bind that ran in between; other agents do not wait for it.
#[tokio::test]
async fn codex_bind_and_unbind_take_turns() {
    let held = binding_lock(AgentType::Codex).await;
    assert!(held.is_some());
    assert!(BINDING.try_lock().is_err());
    assert!(binding_lock(AgentType::Gemini).await.is_none());
}

/// A panel save or provider edit waits while a bind or unbind holds the
/// binding, so it never reads the binding between an unbind's files and its
/// write. The wait comes before anything is read or written.
#[tokio::test]
async fn other_commits_wait_for_a_binding_change() {
    let db = codex_db().await;
    let held = binding_lock(AgentType::Codex).await;
    let change = CodexUserChange::reapply(FetchPolicy::Never);
    let waited = tokio::time::timeout(
        std::time::Duration::from_millis(50),
        commit_user_change(&db, &change),
    )
    .await;
    assert!(waited.is_err());
    drop(held);
}

/// A bound provider whose key was emptied, with the old key still on disk,
/// lags behind: the settings page must not show it as in sync.
#[test]
fn an_emptied_provider_key_lags_behind_the_old_bearer_token() {
    let env = Env::new();
    env.write(
        CONFIG_REL,
        "model_provider = \"codeg\"\n[model_providers.codeg]\nname = \"codeg\"\nbase_url = \"https://example.invalid/v1\"\nwire_api = \"responses\"\nexperimental_bearer_token = \"sk-old\"\n",
    );
    let published = Published::read(&env.home()).unwrap();
    let owner = |key: &str| Owner::Provider {
        id: 1,
        api_url: "https://example.invalid/v1".into(),
        api_key: key.into(),
        model: None,
    };
    assert!(!lags_behind(&owner("sk-old"), &published));
    assert!(lags_behind(&owner(""), &published));
}

/// A bind whose files cannot be published puts the settings row back, so the
/// settings never point at a provider codex is not using.
#[tokio::test]
async fn a_bind_that_cannot_be_published_puts_the_binding_back() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    env.write(AUTH_REL, "{broken");
    env.write(CONFIG_REL, "# keep original\n");
    let guard = binding_lock(AgentType::Codex).await.unwrap();
    let change = BindingChange {
        _guard: guard,
        binds: true,
        unbinds: false,
        before: agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
            .await
            .unwrap(),
    };
    bind(&db, Some(id)).await;
    let result =
        finish_binding_change_at(&db, &env.home(), &env.cache, Some(change), &bound(id)).await;
    assert!(result.is_err());
    assert_eq!(bound_provider(&db).await.unwrap(), None);
    assert_eq!(env.read(CONFIG_REL).as_deref(), Some("# keep original\n"));
}

/// A Codex binding to provider `id`, published.
async fn bound_and_published(db: &AppDatabase, env: &Env) -> i32 {
    env.write(
        AUTH_REL,
        r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#,
    );
    let id = add_provider(db, "https://example.invalid/v1", "sk-third", None).await;
    bind(db, Some(id)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    id
}

/// An unbind publishes the official files under a journal, removed once the
/// row is written.
#[tokio::test]
async fn a_finished_unbind_closes_its_journal() {
    let db = codex_db().await;
    let env = Env::new();
    bound_and_published(&db, &env).await;
    let change = begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, None)
        .await
        .unwrap();
    assert!(env.read(unbind_journal::JOURNAL).is_some());
    assert!(!env.read(CONFIG_REL).unwrap().contains("sk-third"));
    let row = bound(0);
    let unbound = agent_setting_service::AgentSettingsUpdate {
        model_provider_id: None,
        ..row
    };
    agent_setting_service::update(&db.conn, AgentType::Codex, unbound.clone())
        .await
        .unwrap();
    finish_binding_change_at(&db, &env.home(), &env.cache, change, &unbound)
        .await
        .unwrap();
    assert!(env.read(unbind_journal::JOURNAL).is_none());
    assert!(!env.read(CONFIG_REL).unwrap().contains("sk-third"));
}

/// The row could not be written after the files went official: the files
/// follow the binding the row still records, and the journal goes.
#[tokio::test]
async fn an_unbind_whose_row_is_not_written_puts_the_binding_back_in_the_files() {
    let db = codex_db().await;
    let env = Env::new();
    let id = bound_and_published(&db, &env).await;
    let change = begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, None)
        .await
        .unwrap();
    assert!(!env.read(CONFIG_REL).unwrap().contains("sk-third"));
    abort_binding_change_at(&db, &env.home(), &env.cache, change).await;
    assert_eq!(bound_provider(&db).await.unwrap(), Some(id));
    assert!(env.read(CONFIG_REL).unwrap().contains("sk-third"));
    assert!(env.read(unbind_journal::JOURNAL).is_none());
}

/// The process quit between the official files and the row: on the next
/// start (or the next bind or unbind) the journal brings the files back in
/// line with the row.
#[tokio::test]
async fn an_unbind_cut_short_is_settled_on_the_next_start() {
    let db = codex_db().await;
    let env = Env::new();
    let id = bound_and_published(&db, &env).await;
    let change = begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, None)
        .await
        .unwrap();
    drop(change);
    assert!(env.read(unbind_journal::JOURNAL).is_some());
    let _binding = BINDING.lock().await;
    assert!(unbind_journal::settle(&db, &env.home(), &env.cache)
        .await
        .unwrap());
    assert_eq!(bound_provider(&db).await.unwrap(), Some(id));
    assert!(env.read(CONFIG_REL).unwrap().contains("sk-third"));
    assert!(env.read(unbind_journal::JOURNAL).is_none());
}

/// A binding on the user's own table, its unbind cut short: the binding goes
/// back onto that table, with its headers, not into codeg's.
#[tokio::test]
async fn an_unbind_cut_short_goes_back_onto_the_users_table() {
    let db = codex_db().await;
    let env = Env::new();
    env.write(
        AUTH_REL,
        r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#,
    );
    env.write(
        CONFIG_REL,
        &format!("{MINE}\n[model_providers.mine.http_headers]\nx-team = \"blue\"\n"),
    );
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let change = begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, None)
        .await
        .unwrap();
    let official: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    assert!(official.get("model_provider").is_none(), "{official}");
    abort_binding_change_at(&db, &env.home(), &env.cache, change).await;
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    assert_eq!(config["model_provider"].as_str(), Some("mine"));
    let mine = &config["model_providers"]["mine"];
    assert_eq!(
        mine["base_url"].as_str(),
        Some("https://example.invalid/v1")
    );
    assert_eq!(mine["experimental_bearer_token"].as_str(), Some("sk-third"));
    assert_eq!(mine["http_headers"]["x-team"].as_str(), Some("blue"));
    assert!(config["model_providers"].get("codeg").is_none(), "{config}");
    assert!(env.read(unbind_journal::JOURNAL).is_none());
}

/// An earlier unbind that cannot be settled stops the next change: its
/// journal, naming the user's table, is not written over by a second unbind
/// made while the files are already official, and settling later still puts
/// the binding back onto that table.
#[tokio::test]
async fn an_unsettled_unbind_keeps_its_journal_and_stops_the_next_change() {
    let db = codex_db().await;
    let env = Env::new();
    let login = r#"{"auth_mode":"chatgpt","tokens":{"access_token":"fake-login"}}"#;
    env.write(AUTH_REL, login);
    env.write(CONFIG_REL, MINE);
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    bind(&db, Some(id)).await;
    let reapply = CodexUserChange::reapply(FetchPolicy::IfNeeded);
    commit_user_change_at(&db, &env.home(), &env.cache, &reapply)
        .await
        .unwrap();
    let change = begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, None)
        .await
        .unwrap();
    drop(change);
    let journal = env.read(unbind_journal::JOURNAL).unwrap();
    assert!(journal.contains("mine"), "{journal}");

    env.write(AUTH_REL, "{broken");
    for target in [None, Some(id)] {
        let result =
            begin_binding_change_at(&db, &env.home(), &env.cache, AgentType::Codex, target).await;
        assert!(result.is_err());
        assert_eq!(
            env.read(unbind_journal::JOURNAL).as_deref(),
            Some(journal.as_str())
        );
    }

    env.write(AUTH_REL, login);
    let _binding = BINDING.lock().await;
    assert!(unbind_journal::settle(&db, &env.home(), &env.cache)
        .await
        .unwrap());
    let config: toml::Table = env.read(CONFIG_REL).unwrap().parse().unwrap();
    assert_eq!(config["model_provider"].as_str(), Some("mine"));
    assert!(config["model_providers"].get("codeg").is_none(), "{config}");
}

/// The row `bind` writes for provider `id`.
fn bound(id: i32) -> agent_setting_service::AgentSettingsUpdate {
    agent_setting_service::AgentSettingsUpdate {
        enabled: true,
        env_json: None,
        model_provider_id: Some(id),
    }
}

/// A rollback compares the row with what this bind wrote, not with a read
/// taken after it: a preference saved from another window before that read
/// stays, and only the binding goes back.
/// A save between the rollback's read and its write misses the conditional
/// write: the rollback reads again and still takes the binding back.
#[tokio::test]
async fn a_save_during_the_rollback_does_not_leave_the_failed_binding() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    env.write(AUTH_REL, "{broken");
    let guard = binding_lock(AgentType::Codex).await.unwrap();
    let change = BindingChange {
        _guard: guard,
        binds: true,
        unbinds: false,
        before: agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
            .await
            .unwrap(),
    };
    bind(&db, Some(id)).await;
    SAVE_BEFORE_ROLLBACK.with(|s| s.set(Some("{\"MODEL\":\"saved-during\"}".into())));
    let result =
        finish_binding_change_at(&db, &env.home(), &env.cache, Some(change), &bound(id)).await;
    assert!(result.is_err());
    let now = agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(now.model_provider_id, None);
    assert_eq!(
        now.env_json.as_deref(),
        Some("{\"MODEL\":\"saved-during\"}")
    );
}

#[tokio::test]
async fn a_rollback_never_undoes_a_save_made_meanwhile() {
    let db = codex_db().await;
    let env = Env::new();
    let id = add_provider(&db, "https://example.invalid/v1", "sk-third", None).await;
    env.write(AUTH_REL, "{broken");
    let guard = binding_lock(AgentType::Codex).await.unwrap();
    let change = BindingChange {
        _guard: guard,
        binds: true,
        unbinds: false,
        before: agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
            .await
            .unwrap(),
    };
    bind(&db, Some(id)).await;
    agent_setting_service::update_preferences(
        &db.conn,
        AgentType::Codex,
        true,
        Some("{\"MODEL\":\"saved-meanwhile\"}".into()),
    )
    .await
    .unwrap();
    let result =
        finish_binding_change_at(&db, &env.home(), &env.cache, Some(change), &bound(id)).await;
    assert!(result.is_err());
    let now = agent_setting_service::get_by_agent_type(&db.conn, AgentType::Codex)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        now.env_json.as_deref(),
        Some("{\"MODEL\":\"saved-meanwhile\"}")
    );
    assert_eq!(now.model_provider_id, None);
}

/// 已保存服务商的密钥只发往它保存的地址（只比协议、主机、端口）：
/// 换了地址或列表地址又没重新输入密钥的，一个请求都不发。
#[tokio::test]
async fn a_saved_providers_key_goes_only_to_its_own_address() {
    let env = Env::new();
    let db = codex_db().await;
    let (elsewhere, hits) = serve(vec![(200, native_body(&["r1"]))]).await;
    let id = add_provider(&db, "https://relay.test/v1", "sk-p", None).await;
    let stored = |base: &str, catalog_url: Option<&str>| CodexCatalogRequestParams {
        catalog_url: catalog_url.map(str::to_string),
        key_source: KeySource::Provider {
            provider_id: id,
            api_key: None,
        },
        ..inline(base, "")
    };
    for (base, catalog_url) in [
        (elsewhere.as_str(), None),
        ("https://relay.test/v1", Some(format!("{elsewhere}/models"))),
        ("http://relay.test/v1", None),
    ] {
        let e = fetch_at(
            &db,
            &env.home(),
            &env.cache,
            &stored(base, catalog_url.as_deref()),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, "key_host_mismatch", "{base} {catalog_url:?}");
        assert!(!e.message.contains("sk-p"));
    }
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    // 路径不比。
    let same = draft_request(&db, &env.published(), &stored("https://relay.test/", None))
        .await
        .unwrap();
    let expected = draft_request(
        &db,
        &env.published(),
        &inline("https://relay.test/", "sk-p"),
    )
    .await
    .unwrap();
    assert_eq!(same.key_digest(), expected.key_digest());
    // 自己输入的密钥去哪都行。
    let typed = CodexCatalogRequestParams {
        key_source: KeySource::Provider {
            provider_id: id,
            api_key: Some("sk-typed".into()),
        },
        ..inline(&elsewhere, "")
    };
    fetch_at(&db, &env.home(), &env.cache, &typed)
        .await
        .unwrap();
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
}
