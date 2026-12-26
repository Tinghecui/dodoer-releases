//! A Claude Code session on disk and the parser dodoer reads it with.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::models::AgentType;
use crate::parsers::{build_agent_parser, AgentEnv, AgentParser};

pub(crate) struct Session {
    pub(crate) id: String,
    pub(crate) transcript: PathBuf,
    pub(crate) config_dir: tempfile::TempDir,
}

/// A session with `texts` as its messages, the user's first.
pub(crate) fn write_session(texts: &[&str]) -> Session {
    let config_dir = tempfile::tempdir().unwrap();
    let project = config_dir.path().join("projects").join("-tmp-demo");
    fs::create_dir_all(&project).unwrap();
    let id = "5d0c9a3e-7f21-4b86-9c4d-1e2f3a4b5c6d".to_string();
    let session = Session {
        transcript: project.join(format!("{id}.jsonl")),
        id,
        config_dir,
    };
    for text in texts {
        session.append(text);
    }
    session
}

pub(crate) fn parser(session: &Session) -> Box<dyn AgentParser> {
    build_agent_parser(AgentType::ClaudeCode, &session.env())
}

impl Session {
    /// The agent's settings as they are stored.
    pub(crate) fn env_json(&self) -> String {
        json!({ "CLAUDE_CONFIG_DIR": self.config_dir.path() }).to_string()
    }

    fn env(&self) -> AgentEnv {
        AgentEnv::from_env_json(Some(&self.env_json()))
    }

    pub(crate) fn size(&self) -> u64 {
        fs::metadata(&self.transcript).unwrap().len()
    }

    fn rows(&self) -> usize {
        fs::read_to_string(&self.transcript).map_or(0, |text| text.lines().count())
    }

    /// The next message, user and assistant taking turns.
    pub(crate) fn append(&self, text: &str) {
        let content = json!([{ "type": "text", "text": text }]);
        if self.rows().is_multiple_of(2) {
            self.push("user", json!({ "role": "user", "content": content }));
        } else {
            self.push("assistant", reply(self.rows(), content));
        }
    }

    /// One tool call with the lines Claude Code writes around it: the
    /// thinking, the call, a line on its start, the output (twice, once as
    /// the tool gave it), a copy of the request and the closing words.
    pub(crate) fn append_tool_call(&self, output: &str) {
        let n = self.rows();
        let call = format!("toolu_{n}");
        let input = json!({ "command": format!("echo step {n}"), "description": "step" });
        let result = json!([{ "type": "tool_result", "tool_use_id": call, "content": output }]);
        self.push(
            "assistant",
            reply(
                n,
                json!([{ "type": "thinking", "thinking": format!("then step {n}"), "signature": "x" }]),
            ),
        );
        self.push(
            "assistant",
            reply(
                n,
                json!([{ "type": "tool_use", "id": call, "name": "Bash", "input": input }]),
            ),
        );
        self.write(&json!({
            "type": "call-started", "sessionId": self.id, "toolUseId": call, "input": input
        }));
        self.push("user", json!({ "role": "user", "content": result }));
        self.write(&json!({
            "type": "api-request-blob", "sessionId": self.id,
            "message": { "role": "user", "content": result }
        }));
        self.push(
            "assistant",
            reply(
                n + 1,
                json!([{ "type": "text", "text": format!("step {n} is done") }]),
            ),
        );
    }

    fn push(&self, kind: &str, message: Value) {
        let n = self.rows();
        self.write(&json!({
            "type": kind, "isSidechain": false, "sessionId": self.id, "cwd": "/tmp/demo",
            "uuid": format!("row-{n}"), "parentUuid": n.checked_sub(1).map(|n| format!("row-{n}")),
            "timestamp": format!("2026-12-01T{:02}:{:02}:{:02}.000Z", n / 3600, n / 60 % 60, n % 60),
            "message": message
        }));
    }

    fn write(&self, row: &Value) {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.transcript)
            .unwrap();
        writeln!(file, "{row}").unwrap();
    }

    /// `name` in the directory the session's sub-agents write to.
    pub(crate) fn write_subagent(&self, name: &str, content: &str) -> PathBuf {
        let dir = self.transcript.with_extension("").join("subagents");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, content).unwrap();
        path
    }
}

fn reply(n: usize, content: Value) -> Value {
    json!({
        "id": format!("msg_{n}"), "type": "message", "role": "assistant",
        "model": "claude-opus-5-6", "content": content,
        "usage": { "input_tokens": 10, "output_tokens": 5 }
    })
}
