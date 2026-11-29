//! History archive export → download → upload → import over the real Axum
//! router, between two servers with separate data dirs, as when moving every
//! conversation to another machine.

use std::sync::Arc;

use axum_test::multipart::{MultipartForm, Part};
use axum_test::TestServer;
use codeg_lib::app_state::AppState;
use codeg_lib::db::test_helpers::fresh_disk_db;
use codeg_lib::models::{AgentType, ConversationDetail};
use codeg_lib::web::router::build_router;
use codeg_lib::web::shutdown::ShutdownSignal;
use serde_json::{json, Value};

const TEST_TOKEN: &str = "history-test-token";

fn auth() -> (&'static str, String) {
    ("authorization", format!("Bearer {TEST_TOKEN}"))
}

async fn build_server() -> (TestServer, tempfile::TempDir, tempfile::TempDir) {
    let data_dir = tempfile::tempdir().expect("data dir");
    let static_dir = tempfile::tempdir().expect("static dir");
    let db = fresh_disk_db(data_dir.path()).await;
    let state = Arc::new(AppState::new_for_test(db, data_dir.path().to_path_buf()));
    let router = build_router(
        state,
        TEST_TOKEN.to_string(),
        static_dir.path().to_path_buf(),
        Arc::new(ShutdownSignal::new()),
    );
    let server = TestServer::new(router).expect("test server");
    (server, data_dir, static_dir)
}

fn sample() -> ConversationDetail {
    serde_json::from_value(json!({
        "summary": {
            "id": "moving-session",
            "agent_type": "claude_code",
            "folder_path": "/tmp/project",
            "folder_name": "project",
            "title": "moving",
            "started_at": "2026-11-20T10:00:00Z",
            "ended_at": null,
            "message_count": 2,
            "model": null,
            "git_branch": null,
        },
        "turns": [
            {"id": "u", "role": "user", "blocks": [{"type": "text", "text": "hello"}],
             "timestamp": "2026-11-20T10:00:00Z"},
            {"id": "a", "role": "assistant", "blocks": [{"type": "text", "text": "hi"}],
             "timestamp": "2026-11-20T10:00:01Z"},
        ],
    }))
    .expect("detail")
}

async fn upload(server: &TestServer, bytes: Vec<u8>) -> String {
    let (k, v) = auth();
    let form =
        MultipartForm::new().add_part("file", Part::bytes(bytes).file_name("coteam-history.zip"));
    let up = server
        .post("/api/backup_upload")
        .add_header(k, &v)
        .multipart(form)
        .await;
    assert_eq!(up.status_code(), 200, "upload: {:?}", up.text());
    up.json::<Value>()["uploadId"].as_str().unwrap().to_string()
}

async fn import(server: &TestServer, upload_id: &str) -> Value {
    let (k, v) = auth();
    let resp = server
        .post("/api/history_import")
        .add_header(k, &v)
        .json(&json!({ "uploadId": upload_id }))
        .await;
    assert_eq!(resp.status_code(), 200, "import: {:?}", resp.text());
    resp.json()
}

#[tokio::test]
async fn export_on_one_server_imports_once_on_another() {
    let (source, source_dir, _s1) = build_server().await;
    let detail = sample();
    let root = source_dir.path().join("history");
    codeg_lib::history_store::save(&root, &detail, &[]).expect("seed history");

    let (k, v) = auth();
    let resp = source
        .post("/api/history_export_ticket")
        .add_header(k, &v)
        .json(&json!({}))
        .await;
    assert_eq!(resp.status_code(), 200, "export: {:?}", resp.text());
    let ticket: Value = resp.json();
    assert_eq!(ticket["summary"]["conversations"], json!(1));
    let url = ticket["url"].as_str().expect("url");
    let bytes = source.get(url).await.as_bytes().to_vec();
    assert_eq!(&bytes[..2], b"PK");

    let (target, target_dir, _s2) = build_server().await;
    let id = upload(&target, bytes.clone()).await;
    assert_eq!(
        import(&target, &id).await,
        json!({ "imported": 1, "skipped": 0, "invalid": 0 })
    );
    let read = codeg_lib::history_store::read(
        &target_dir.path().join("history"),
        AgentType::ClaudeCode,
        "moving-session",
    )
    .expect("imported record");
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        serde_json::to_value(
            codeg_lib::history_store::read(&root, AgentType::ClaudeCode, "moving-session").unwrap()
        )
        .unwrap()
    );

    let again = upload(&target, bytes).await;
    assert_eq!(
        import(&target, &again).await,
        json!({ "imported": 0, "skipped": 1, "invalid": 0 })
    );
}

#[tokio::test]
async fn import_rejects_an_invalid_upload_id() {
    let (server, _data, _static) = build_server().await;
    let (k, v) = auth();
    let resp = server
        .post("/api/history_import")
        .add_header(k, &v)
        .json(&json!({ "uploadId": "../../etc/passwd" }))
        .await;
    assert_eq!(resp.status_code(), 400);
}
