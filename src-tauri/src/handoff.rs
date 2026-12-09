//! 交接清单（#1982 第 5 行）：服务端原地换程序（`execve`）之前，把交出来的每条 agent
//! 连接写进数据目录的一个文件；换上来的程序读它，把连接一条条认领回来。
//!
//! 这里只管清单本身：格式和版本号、写、读、校验，加上 `codeg-server --handoff-check`。
//! 谁来写（交接编排）、谁来读（启动认领）是后面两行的事。
//!
//! ## 格式怎么演进
//!
//! - 清单最外层有 `version`。读的一方只认 [`SUPPORTED_VERSIONS`] 里的号，别的一律拒绝。
//! - 加一个字段、老程序忽略它也不会接错：不升版本，新字段带 `serde(default)`，
//!   老清单读进来是默认值。不认识的字段读的时候忽略。
//! - 改字段的意思、删必填字段、老程序照读会接错：升版本。新程序要能读的老版本留在
//!   [`SUPPORTED_VERSIONS`] 里。
//! - 预检用的是将要换上去的那个程序跑 `--handoff-check`，所以「新程序认不认旧程序写的
//!   清单」在换之前就知道；不认就不换。
//! - 老程序照着读不报错、但接过去会出事的改动，也要升版本：老程序的预检只认老号，
//!   见到新号就拒绝，于是不换、照旧走普通重启。
//! - 版本 2 的内容和 1 一样，升号只为了让 #2088 到 #2157 之间发的版本（v0.6.284 到
//!   v0.6.293）预检失败：它们认 `--handoff-check`，却不会从继承的管道接访问令牌，换上来会
//!   另生成一个令牌，整个工作区谁都登不进。
//! - 版本 3 多一个 `listener_fd`：daemon 听的是接来的 socket（systemd 交的 unix socket，
//!   `web::listen_fd`，#2765）时，这个 fd 也带过去，换上来的程序接着用。老程序不认这个字段，
//!   换上来会忽略它、自己去 bind，所以只在带了它的时候写 3，老程序的预检拒绝、照旧普通重启
//!   （systemd 重新起服务时会再交一次 socket）。没有它的照旧写 2。
//! - 新程序读 1、2、3。

use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::acp::connection_handoff::ConnectionSeed;

// 原地换程序这一步本身：目标、带过去的 fd、日志 guard（第 6 行）。
pub mod exec;
// 交接编排：`POST /api/handoff` 背后的流程（第 6 行）。第 1 阶段只在 Linux 上做。
#[cfg(target_os = "linux")]
pub mod orchestrate;
// 启动认领：换上来的程序读清单、把连接一条条认领回来（第 7 行）。
#[cfg(target_os = "linux")]
pub mod adopt;
// 端到端：真的另起一个进程交接、`execve`、认领（第 8 行）。交出槽只有 `codeg-server` 才配。
#[cfg(all(test, target_os = "linux", not(feature = "tauri-runtime")))]
mod e2e_tests;

/// 这里能不能交接：只有 Linux 上的 `codeg-server`（不是桌面版），而且不是「stdin 断开即退出」
/// 起的（桌面 app 起的本地 daemon、`codeg-cli --standalone`）。`exit_on_stdin_eof` 是
/// `CODEG_EXIT_ON_STDIN_EOF` 的值。能交接时回 `None`。
pub fn unsupported_reason(exit_on_stdin_eof: Option<&str>) -> Option<&'static str> {
    if !cfg!(all(target_os = "linux", not(feature = "tauri-runtime"))) {
        return Some("only the Linux codeg-server can hand off");
    }
    if exit_on_stdin_eof == Some("1") {
        return Some("this server exits when its stdin closes (a desktop app's own daemon)");
    }
    None
}

/// 数据目录里清单的文件名。
pub const MANIFEST_FILE: &str = "handoff-manifest.json";

/// 这个程序写出来的清单版本（不带监听 socket 的）。
pub const MANIFEST_VERSION: u32 = 2;

/// 带了监听 socket（`listener_fd`）的清单版本，见模块说明。
pub const LISTENER_MANIFEST_VERSION: u32 = 3;

/// 这个程序读得懂的清单版本。版本 1 和 2 内容一样，3 多一个 `listener_fd`，见模块说明。
pub const SUPPORTED_VERSIONS: &[u32] = &[1, 2, 3];

/// 预检用的命令行开关：`codeg-server --handoff-check <清单文件>`。
pub const CHECK_FLAG: &str = "--handoff-check";

/// 预检的退出码：清单不行。
pub const CHECK_REJECTED: u8 = 1;
/// 预检的退出码：命令行没给文件。
pub const CHECK_USAGE: u8 = 2;

/// 交接清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandoffManifest {
    /// 格式版本号，见模块说明。
    pub version: u32,
    pub written_at: DateTime<Utc>,
    /// 写清单的 daemon 的 pid。原地换程序 pid 不变，认领方拿它核对是不是自己的清单。
    pub daemon_pid: u32,
    pub connections: Vec<ManifestConnection>,
    /// daemon 听的那个接来的 socket 的 fd 号（`web::listen_fd`）：`execve` 前去掉 close-on-exec，
    /// 换上来的程序接着在它上面听。自己 bind 的不带（新程序自己 bind），这时没有这一项。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_fd: Option<i32>,
}

/// 清单里的一条连接。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestConnection {
    /// agent 的 pid。
    pub pid: u32,
    /// 三个管道在 daemon 里的 fd 号：`execve` 前去掉 close-on-exec，换上来的程序里还是这几个号。
    pub stdin_fd: i32,
    pub stdout_fd: i32,
    pub stderr_fd: i32,
    /// 读上来还没切成整行的字节（base64），认领后排在 stdout 前面读。
    #[serde(with = "base64_bytes")]
    pub leftover: Vec<u8>,
    /// 起 agent 时打的运行标记（`CODEG_AGENT_RUN`），断开时按它收离组的命令。
    pub run_marker: Option<String>,
    /// 交接前在跑、到点被取消的回合（名单）：认领后向同一条连接发一条自动消息接着做。
    pub interrupted: bool,
    /// agent 的临时目录名，认领时登记回注册表。
    pub scratch_dir: Option<String>,
    /// 交出时处理过的行数，只用来对账、排查。
    #[serde(default)]
    pub lines_processed: usize,
    /// 交出时代答「已取消」的 agent 请求的方法名，只用来排查。
    #[serde(default)]
    pub cancelled_requests: Vec<String>,
    /// 连接种子：连接号、会话 id、握手结果、快照、委派令牌。
    pub seed: ConnectionSeed,
}

impl ManifestConnection {
    /// 一条交出来的连接写进清单的样子。fd 号取交出来的那几份 `dup`：
    /// 交接编排在 `execve` 前去掉它们的 close-on-exec，换上来的程序里还是这几个号。
    #[cfg(unix)]
    pub fn from_handed_over(
        handed: &crate::acp::connection_handoff::HandedOverConnection,
        interrupted: bool,
        scratch_dir: Option<String>,
    ) -> Self {
        use std::os::fd::AsRawFd;
        Self {
            pid: handed.pid,
            stdin_fd: handed.stdin.as_raw_fd(),
            stdout_fd: handed.stdout.as_raw_fd(),
            stderr_fd: handed.stderr.as_raw_fd(),
            leftover: handed.leftover.clone(),
            run_marker: handed.run_marker.clone(),
            interrupted,
            scratch_dir,
            lines_processed: handed.lines_processed,
            cancelled_requests: handed.cancelled_requests.clone(),
            seed: handed.seed.clone(),
        }
    }
}

/// 清单读不了、或者读出来不能用。
#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error("cannot read the handoff manifest: {0}")]
    Io(#[from] std::io::Error),
    #[error("the handoff manifest is not valid JSON: {0}")]
    Corrupt(String),
    #[error("the handoff manifest has no format version")]
    MissingVersion,
    #[error("unsupported handoff manifest version {found} (this binary reads {supported:?})")]
    UnsupportedVersion {
        found: u64,
        supported: &'static [u32],
    },
    #[error("the handoff manifest is incomplete: {0}")]
    Incomplete(String),
    #[error("connection #{index} in the handoff manifest: {reason}")]
    Connection { index: usize, reason: String },
}

/// 数据目录里清单的路径。
pub fn manifest_path(data_dir: &Path) -> PathBuf {
    data_dir.join(MANIFEST_FILE)
}

impl HandoffManifest {
    /// 用这个程序的格式版本建一份清单。
    pub fn new(daemon_pid: u32, connections: Vec<ManifestConnection>) -> Self {
        Self {
            version: MANIFEST_VERSION,
            written_at: Utc::now(),
            daemon_pid,
            connections,
            listener_fd: None,
        }
    }

    /// 带上监听 socket 的 fd：版本升到 [`LISTENER_MANIFEST_VERSION`]，不认它的老程序预检会拒绝。
    pub fn with_listener(mut self, fd: Option<i32>) -> Self {
        if let Some(fd) = fd {
            self.listener_fd = Some(fd);
            self.version = LISTENER_MANIFEST_VERSION;
        }
        self
    }

    /// 每条连接的字段是不是都能用。
    ///
    /// 只看清单本身：fd 号是不是开着、pid 是不是还活着，认领的时候才看。
    pub fn validate(&self) -> Result<(), ManifestError> {
        self.validate_supporting(SUPPORTED_VERSIONS)
    }

    /// 同 [`HandoffManifest::validate`]，只是认哪些版本由 `supported` 给。测试里用它模拟老程序。
    fn validate_supporting(&self, supported: &'static [u32]) -> Result<(), ManifestError> {
        if !supported.contains(&self.version) {
            return Err(ManifestError::UnsupportedVersion {
                found: u64::from(self.version),
                supported,
            });
        }
        if self.daemon_pid == 0 {
            return Err(ManifestError::Incomplete("daemon_pid is 0".to_string()));
        }
        let mut connection_ids = std::collections::HashSet::new();
        let mut fds = std::collections::HashSet::new();
        if let Some(fd) = self.listener_fd {
            if fd < 3 {
                return Err(ManifestError::Incomplete(format!(
                    "listener_fd {fd} is not a socket fd handed over by the daemon"
                )));
            }
            fds.insert(fd);
        }
        for (index, conn) in self.connections.iter().enumerate() {
            let fail = |reason: String| ManifestError::Connection { index, reason };
            if conn.pid == 0 {
                return Err(fail("pid is 0".to_string()));
            }
            if conn.pid == self.daemon_pid {
                return Err(fail(format!(
                    "agent pid {} is the daemon's own pid",
                    conn.pid
                )));
            }
            for (name, fd) in [
                ("stdin_fd", conn.stdin_fd),
                ("stdout_fd", conn.stdout_fd),
                ("stderr_fd", conn.stderr_fd),
            ] {
                // 0、1、2 是 daemon 自己的标准输入输出，不会是 agent 的管道。
                if fd < 3 {
                    return Err(fail(format!(
                        "{name} {fd} is not a pipe fd handed over by the daemon"
                    )));
                }
                if !fds.insert(fd) {
                    return Err(fail(format!(
                        "{name} {fd} is listed more than once (or is the listener_fd)"
                    )));
                }
            }
            let seed = &conn.seed;
            if seed.connection_id.is_empty() {
                return Err(fail("seed.connection_id is empty".to_string()));
            }
            if !connection_ids.insert(seed.connection_id.as_str()) {
                return Err(fail(format!(
                    "connection_id {} is listed more than once",
                    seed.connection_id
                )));
            }
            if seed.snapshot.connection_id != seed.connection_id {
                return Err(fail(format!(
                    "seed.snapshot.connection_id {} does not match connection_id {}",
                    seed.snapshot.connection_id, seed.connection_id
                )));
            }
            if seed.session_id.is_empty() {
                return Err(fail("seed.session_id is empty".to_string()));
            }
        }
        Ok(())
    }
}

/// 最外层：版本号单独先认，连接一条条读，好说清是哪一条缺了什么。
#[derive(Deserialize)]
struct RawManifest {
    version: u32,
    written_at: DateTime<Utc>,
    daemon_pid: u32,
    connections: Vec<serde_json::Value>,
    #[serde(default)]
    listener_fd: Option<i32>,
}

/// 从字节解析清单：先认版本号，再一条条读连接，最后校验。
pub fn parse(bytes: &[u8]) -> Result<HandoffManifest, ManifestError> {
    parse_supporting(bytes, SUPPORTED_VERSIONS)
}

/// 同 [`parse`]，只是认哪些版本由 `supported` 给。测试里用它模拟只认老版本号的已发布程序。
pub(crate) fn parse_supporting(
    bytes: &[u8],
    supported: &'static [u32],
) -> Result<HandoffManifest, ManifestError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| ManifestError::Corrupt(e.to_string()))?;
    let Some(object) = value.as_object() else {
        return Err(ManifestError::Incomplete("not a JSON object".to_string()));
    };
    let version = match object.get("version") {
        None => return Err(ManifestError::MissingVersion),
        Some(v) => v
            .as_u64()
            .ok_or_else(|| ManifestError::Incomplete(format!("version is not a number: {v}")))?,
    };
    if !supported.iter().any(|known| u64::from(*known) == version) {
        return Err(ManifestError::UnsupportedVersion {
            found: version,
            supported,
        });
    }
    let raw: RawManifest =
        serde_json::from_value(value).map_err(|e| ManifestError::Incomplete(e.to_string()))?;
    let connections = raw
        .connections
        .into_iter()
        .enumerate()
        .map(|(index, conn)| {
            serde_json::from_value::<ManifestConnection>(conn).map_err(|e| {
                ManifestError::Connection {
                    index,
                    reason: e.to_string(),
                }
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let manifest = HandoffManifest {
        version: raw.version,
        written_at: raw.written_at,
        daemon_pid: raw.daemon_pid,
        connections,
        listener_fd: raw.listener_fd,
    };
    manifest.validate_supporting(supported)?;
    Ok(manifest)
}

/// 读清单文件并校验。
pub fn read(path: &Path) -> Result<HandoffManifest, ManifestError> {
    let bytes = std::fs::read(path)?;
    parse(&bytes)
}

/// 同 [`read`]，只是认哪些版本由 `supported` 给。测试里用它模拟只认老版本号的已发布程序。
#[cfg(test)]
pub(crate) fn read_supporting(
    path: &Path,
    supported: &'static [u32],
) -> Result<HandoffManifest, ManifestError> {
    let bytes = std::fs::read(path)?;
    parse_supporting(&bytes, supported)
}

/// 写清单。
///
/// 先写同目录下的临时文件、落盘，再改名盖上去：读的一方要么看到旧的、要么看到完整的新的。
/// 清单里有委派令牌，文件只给自己读写（0600）。`execve` 不跑析构，所以这里写完就落盘。
pub fn write(path: &Path, manifest: &HandoffManifest) -> std::io::Result<()> {
    use std::io::Write;

    let body = serde_json::to_vec_pretty(manifest).map_err(std::io::Error::other)?;
    let file_name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("handoff manifest path has no file name"))?;
    let mut tmp_name = std::ffi::OsString::from(".");
    tmp_name.push(file_name);
    tmp_name.push(".tmp");
    let tmp = path.with_file_name(tmp_name);
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = (|| {
        let mut file = options.open(&tmp)?;
        file.write_all(&body)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written?;
    // 改名本身也落盘：目录打不开（比如没有权限）不算失败，文件内容已经落盘了。
    #[cfg(unix)]
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        if let Ok(dir) = std::fs::File::open(dir) {
            let _ = dir.sync_all();
        }
    }
    Ok(())
}

/// `--handoff-check <文件>` 的结果：退出码和要打印的一行。
/// 只读这个文件：不碰数据库，也不碰清单里列的 fd。
pub fn check_outcome(path: &Path) -> (u8, String) {
    match read(path) {
        Ok(manifest) => (
            0,
            format!(
                "handoff manifest ok: version {}, {} connection(s)",
                manifest.version,
                manifest.connections.len()
            ),
        ),
        Err(e) => (CHECK_REJECTED, format!("handoff manifest rejected: {e}")),
    }
}

/// `codeg-server` 一启动就调：命令行里有 [`CHECK_FLAG`] 时跑预检，返回退出码；没有返回 `None`。
///
/// 要在读令牌（会动 fd 0）、开日志、开库之前调。成功的一行打到 stdout，失败的打到 stderr。
pub fn run_check_flag(args: &[String]) -> Option<u8> {
    let at = args.iter().position(|a| a == CHECK_FLAG)?;
    let Some(path) = args.get(at + 1) else {
        eprintln!("usage: codeg-server {CHECK_FLAG} <manifest file>");
        return Some(CHECK_USAGE);
    };
    let (code, line) = check_outcome(Path::new(path));
    if code == 0 {
        println!("{line}");
    } else {
        eprintln!("{line}");
    }
    Some(code)
}

/// `leftover` 在清单里写成 base64 字符串。
mod base64_bytes {
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let raw = String::deserialize(deserializer)?;
        base64::engine::general_purpose::STANDARD
            .decode(raw.as_bytes())
            .map_err(|e| serde::de::Error::custom(format!("leftover is not base64: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::session_state::SessionState;
    use crate::models::agent::AgentType;

    fn seed(connection_id: &str) -> ConnectionSeed {
        let mut state = SessionState::new(
            connection_id.to_string(),
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/demo-project")),
            "main".to_string(),
            Some(3),
        );
        state.conversation_id = Some(42);
        state.event_seq = 17;
        ConnectionSeed {
            connection_id: connection_id.to_string(),
            agent_type: AgentType::ClaudeCode,
            working_dir: Some("/tmp/demo-project".to_string()),
            owner_window_label: "main".to_string(),
            session_id: format!("sess-{connection_id}"),
            initialize: Some(serde_json::json!({"protocolVersion": 1})),
            delegation_token: Some("token-for-tests".to_string()),
            snapshot: state.to_snapshot(),
            mcp_servers: Vec::new(),
            delegation_enabled: true,
            result_tool_available: false,
            background_activity_at: None,
            async_task_activity_at: None,
        }
    }

    fn connection(connection_id: &str, pid: u32, first_fd: i32) -> ManifestConnection {
        ManifestConnection {
            pid,
            stdin_fd: first_fd,
            stdout_fd: first_fd + 1,
            stderr_fd: first_fd + 2,
            // 一个多字节字符被切在中间、再加一个不是 UTF-8 的字节。
            leftover: vec![b'{', b'"', 0xE4, 0xB8, 0xFF],
            run_marker: Some(format!("run-{connection_id}")),
            interrupted: connection_id == "conn-b",
            scratch_dir: Some(format!("codeg-scratch-{pid}")),
            lines_processed: 12,
            cancelled_requests: vec!["fs/read_text_file".to_string()],
            seed: seed(connection_id),
        }
    }

    fn manifest() -> HandoffManifest {
        HandoffManifest::new(
            4242,
            vec![
                connection("conn-a", 5001, 900),
                connection("conn-b", 5002, 910),
            ],
        )
    }

    fn manifest_json() -> serde_json::Value {
        serde_json::to_value(manifest()).unwrap()
    }

    fn bytes(value: &serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(value).unwrap()
    }

    fn rejection(value: &serde_json::Value) -> String {
        parse(&bytes(value)).expect_err("应该拒绝").to_string()
    }

    #[test]
    fn manifest_round_trips_through_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        let written = manifest();
        write(&path, &written).unwrap();

        let back = read(&path).expect("写出来的清单读得回来");
        assert_eq!(back.version, MANIFEST_VERSION);
        assert_eq!(back.daemon_pid, 4242);
        assert_eq!(back.connections.len(), 2);
        let a = &back.connections[0];
        assert_eq!(a.pid, 5001);
        assert_eq!((a.stdin_fd, a.stdout_fd, a.stderr_fd), (900, 901, 902));
        assert_eq!(a.leftover, vec![b'{', b'"', 0xE4, 0xB8, 0xFF]);
        assert_eq!(a.run_marker.as_deref(), Some("run-conn-a"));
        assert!(!a.interrupted);
        assert!(back.connections[1].interrupted);
        assert_eq!(a.scratch_dir.as_deref(), Some("codeg-scratch-5001"));
        assert_eq!(a.seed.connection_id, "conn-a");
        assert_eq!(a.seed.session_id, "sess-conn-a");
        assert_eq!(a.seed.delegation_token.as_deref(), Some("token-for-tests"));
        assert_eq!(a.seed.snapshot.event_seq, 17);
        assert_eq!(a.seed.snapshot.conversation_id, Some(42));
    }

    #[cfg(unix)]
    #[test]
    fn written_manifest_is_private_and_leaves_no_temp_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        // 旧的清单在：整个换掉。
        std::fs::write(&path, b"old").unwrap();
        write(&path, &manifest()).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "清单里有委派令牌，只有自己能读");
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, vec![MANIFEST_FILE.to_string()]);
        assert!(read(&path).is_ok());
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let mut value = manifest_json();
        value["added_later"] = serde_json::json!(true);
        value["connections"][0]["added_later"] = serde_json::json!({"x": 1});
        assert!(parse(&bytes(&value)).is_ok());
    }

    #[test]
    fn missing_or_unknown_version_is_rejected() {
        let mut value = manifest_json();
        value.as_object_mut().unwrap().remove("version");
        assert!(rejection(&value).contains("no format version"));

        let mut value = manifest_json();
        value["version"] = serde_json::json!(99);
        let reason = rejection(&value);
        assert!(reason.contains("unsupported"), "{reason}");
        assert!(reason.contains("99"), "{reason}");

        let mut value = manifest_json();
        value["version"] = serde_json::json!("1");
        assert!(rejection(&value).contains("version"));
    }

    #[test]
    fn corrupt_file_is_rejected() {
        let mut raw = bytes(&manifest_json());
        raw.truncate(raw.len() / 2);
        assert!(matches!(parse(&raw), Err(ManifestError::Corrupt(_))));
        assert!(matches!(parse(b""), Err(ManifestError::Corrupt(_))));
        assert!(matches!(parse(b"[1,2]"), Err(ManifestError::Incomplete(_))));
    }

    #[test]
    fn missing_connection_fields_are_rejected_with_the_field_name() {
        for field in [
            "pid",
            "stdin_fd",
            "stdout_fd",
            "stderr_fd",
            "leftover",
            "interrupted",
            "seed",
        ] {
            let mut value = manifest_json();
            value["connections"][1]
                .as_object_mut()
                .unwrap()
                .remove(field);
            let reason = rejection(&value);
            assert!(reason.contains("connection #1"), "{field}: {reason}");
            assert!(reason.contains(field), "{field}: {reason}");
        }
        for field in ["connection_id", "session_id", "agent_type", "snapshot"] {
            let mut value = manifest_json();
            value["connections"][0]["seed"]
                .as_object_mut()
                .unwrap()
                .remove(field);
            let reason = rejection(&value);
            assert!(reason.contains("connection #0"), "{field}: {reason}");
            assert!(reason.contains(field), "{field}: {reason}");
        }
        for field in ["daemon_pid", "connections", "written_at"] {
            let mut value = manifest_json();
            value.as_object_mut().unwrap().remove(field);
            let reason = rejection(&value);
            assert!(reason.contains(field), "{field}: {reason}");
        }
    }

    /// 拒绝理由里要出现的字，和怎么把一份好清单改坏。
    type BadCase = (&'static str, Box<dyn Fn(&mut serde_json::Value)>);

    #[test]
    fn unusable_connection_values_are_rejected() {
        let cases: Vec<BadCase> = vec![
            ("pid", Box::new(|v| v["connections"][0]["pid"] = 0.into())),
            (
                "fd",
                Box::new(|v| v["connections"][0]["stdin_fd"] = 1.into()),
            ),
            (
                "fd",
                Box::new(|v| v["connections"][0]["stderr_fd"] = 900.into()),
            ),
            (
                "fd",
                Box::new(|v| v["connections"][1]["stdout_fd"] = 901.into()),
            ),
            (
                "connection_id",
                Box::new(|v| v["connections"][0]["seed"]["connection_id"] = "".into()),
            ),
            (
                "connection_id",
                Box::new(|v| v["connections"][1]["seed"]["connection_id"] = "conn-a".into()),
            ),
            (
                "connection_id",
                Box::new(|v| {
                    v["connections"][0]["seed"]["snapshot"]["connection_id"] = "other".into()
                }),
            ),
            (
                "session_id",
                Box::new(|v| v["connections"][0]["seed"]["session_id"] = "".into()),
            ),
            (
                "agent type",
                Box::new(|v| v["connections"][0]["seed"]["agent_type"] = "no-such-agent".into()),
            ),
            (
                "leftover",
                Box::new(|v| v["connections"][0]["leftover"] = "not base64!".into()),
            ),
            ("daemon_pid", Box::new(|v| v["daemon_pid"] = 0.into())),
            (
                "agent pid",
                Box::new(|v| v["connections"][0]["pid"] = 4242.into()),
            ),
        ];
        for (needle, mutate) in cases {
            let mut value = manifest_json();
            mutate(&mut value);
            let reason = rejection(&value);
            assert!(reason.contains(needle), "{needle}: {reason}");
        }
    }

    /// 第 1 阶段只有 Linux 上的 `codeg-server` 能交接；桌面版、别的平台、桌面 app 起的
    /// 本地 daemon（stdin 断开即退出）都回「不支持」。
    #[test]
    fn only_a_linux_server_not_tied_to_its_stdin_can_hand_off() {
        let supported = cfg!(all(target_os = "linux", not(feature = "tauri-runtime")));
        assert_eq!(unsupported_reason(None).is_none(), supported);
        assert_eq!(unsupported_reason(Some("0")).is_none(), supported);
        assert!(unsupported_reason(Some("1")).is_some());
    }

    #[test]
    fn an_empty_manifest_is_fine() {
        let empty = HandoffManifest::new(4242, Vec::new());
        assert!(parse(&serde_json::to_vec(&empty).unwrap()).is_ok());
    }

    #[test]
    fn check_passes_without_opening_the_listed_fds() {
        // 清单里的 fd（900 起）在这个进程里根本没开：预检只看清单，不碰 fd。
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        write(&path, &manifest()).unwrap();
        let (code, line) = check_outcome(&path);
        assert_eq!(code, 0, "{line}");
        assert!(line.contains("version 2"), "{line}");
        assert!(line.contains("2 connection"), "{line}");
    }

    #[test]
    fn check_passes_for_version_1_2_and_3_manifests() {
        let dir = tempfile::tempdir().unwrap();
        for version in [1, 2, 3] {
            let path = dir.path().join(format!("v{version}.json"));
            let mut value = manifest_json();
            value["version"] = serde_json::json!(version);
            std::fs::write(&path, bytes(&value)).unwrap();
            let (code, line) = check_outcome(&path);
            assert_eq!(code, 0, "version {version}: {line}");
            assert!(line.contains(&format!("version {version}")), "{line}");
        }
    }

    #[test]
    fn this_binary_writes_version_2_and_reads_1_to_3() {
        assert_eq!(MANIFEST_VERSION, 2);
        assert_eq!(SUPPORTED_VERSIONS, &[1, 2, 3]);
        assert_eq!(manifest().version, 2);
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        write(&path, &manifest()).unwrap();
        assert_eq!(read_json_version(&path), 2);

        for version in [1, 2, 3] {
            let mut value = manifest_json();
            value["version"] = serde_json::json!(version);
            let parsed = parse(&bytes(&value)).unwrap();
            assert_eq!(parsed.version, version);
            parsed.validate().unwrap();
        }
        let mut value = manifest_json();
        value["version"] = serde_json::json!(4);
        assert!(matches!(
            parse(&bytes(&value)),
            Err(ManifestError::UnsupportedVersion { found: 4, .. })
        ));
        let mut future = manifest();
        future.version = 4;
        assert!(matches!(
            future.validate(),
            Err(ManifestError::UnsupportedVersion { found: 4, .. })
        ));
    }

    /// 带监听 socket 的清单写 3、带着 `listener_fd`；不认 3 的老程序（只认 1、2 的）预检拒绝，
    /// 不会被换上来以后忽略这个 socket、自己去 bind（#2765）。不带的照旧写 2、没有这一项。
    #[test]
    fn a_handed_over_listener_writes_version_3_that_older_programs_refuse() {
        const UP_TO_2: &[u32] = &[1, 2];
        let plain = serde_json::to_value(manifest().with_listener(None)).unwrap();
        assert_eq!(plain["version"], 2);
        assert!(plain.get("listener_fd").is_none());

        let with = manifest().with_listener(Some(3));
        assert_eq!(with.version, LISTENER_MANIFEST_VERSION);
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        write(&path, &with).unwrap();
        assert_eq!(read_json_version(&path), 3);
        let back = read(&path).unwrap();
        assert_eq!(back.listener_fd, Some(3));
        assert!(matches!(
            read_supporting(&path, UP_TO_2),
            Err(ManifestError::UnsupportedVersion { found: 3, .. })
        ));
    }

    #[test]
    fn the_listener_fd_must_be_a_handed_over_fd_of_its_own() {
        let mut low = manifest().with_listener(Some(2));
        assert!(low
            .validate()
            .unwrap_err()
            .to_string()
            .contains("listener_fd"));
        // 和某条连接的管道撞号
        low.listener_fd = Some(910);
        assert!(low
            .validate()
            .unwrap_err()
            .to_string()
            .contains("listener_fd"));
        low.listener_fd = Some(3);
        low.validate().unwrap();
    }

    fn read_json_version(path: &Path) -> u64 {
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        value["version"].as_u64().unwrap()
    }

    /// 已发布的 v0.6.284 到 v0.6.293（#2088 合并之后、#2157 合并之前发的）认 `--handoff-check`，
    /// 但只认版本 1 的清单，也不会从继承的管道接访问令牌：要是被换上来，会另生成一个令牌，
    /// 整个工作区谁都登不进。它们已经发出去了改不了，唯一能让它们自己拒绝交接的就是清单版本号。
    /// 这条测试守着「本程序写的清单，那些版本的预检一定不认」，不能删；以后再升号也要留着。
    #[test]
    fn releases_that_cannot_take_the_secret_pipe_reject_this_manifest() {
        const ONLY_VERSION_1: &[u32] = &[1];
        let written = serde_json::to_vec(&manifest()).unwrap();
        assert!(matches!(
            parse_supporting(&written, ONLY_VERSION_1),
            Err(ManifestError::UnsupportedVersion { found: 2, .. })
        ));
        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        write(&path, &HandoffManifest::new(4242, Vec::new())).unwrap();
        assert!(matches!(
            read_supporting(&path, ONLY_VERSION_1),
            Err(ManifestError::UnsupportedVersion { found: 2, .. })
        ));
    }

    #[test]
    fn check_fails_with_a_reason() {
        let dir = tempfile::tempdir().unwrap();

        let missing = dir.path().join("absent.json");
        let (code, line) = check_outcome(&missing);
        assert_eq!(code, CHECK_REJECTED);
        assert!(line.contains("cannot read"), "{line}");

        let broken = dir.path().join("broken.json");
        std::fs::write(&broken, b"{\"version\": 1, \"connec").unwrap();
        let (code, line) = check_outcome(&broken);
        assert_eq!(code, CHECK_REJECTED);
        assert!(line.contains("not valid JSON"), "{line}");

        let future = dir.path().join("future.json");
        let mut value = manifest_json();
        value["version"] = serde_json::json!(4);
        std::fs::write(&future, bytes(&value)).unwrap();
        let (code, line) = check_outcome(&future);
        assert_eq!(code, CHECK_REJECTED);
        assert!(line.contains("unsupported"), "{line}");
    }

    #[test]
    fn check_flag_is_read_from_the_command_line() {
        let args = |rest: &[&str]| -> Vec<String> {
            std::iter::once("codeg-server")
                .chain(rest.iter().copied())
                .map(String::from)
                .collect()
        };
        assert_eq!(run_check_flag(&args(&[])), None);
        assert_eq!(run_check_flag(&args(&["--version"])), None);
        assert_eq!(run_check_flag(&args(&[CHECK_FLAG])), Some(CHECK_USAGE));

        let dir = tempfile::tempdir().unwrap();
        let path = manifest_path(dir.path());
        write(&path, &manifest()).unwrap();
        let good = path.to_string_lossy().into_owned();
        assert_eq!(run_check_flag(&args(&[CHECK_FLAG, &good])), Some(0));
        let bad = dir.path().join("absent.json");
        assert_eq!(
            run_check_flag(&args(&[CHECK_FLAG, &bad.to_string_lossy()])),
            Some(CHECK_REJECTED)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_handed_over_connection_becomes_a_manifest_entry() {
        use crate::acp::connection_handoff::HandedOverConnection;
        use std::os::fd::AsRawFd;

        let (r1, w1) = std::io::pipe().unwrap();
        let (r2, _w2) = std::io::pipe().unwrap();
        let handed = HandedOverConnection {
            pid: 5003,
            stdin: w1.into(),
            stdout: r1.into(),
            stderr: r2.into(),
            leftover: b"partial".to_vec(),
            run_marker: Some("run-x".to_string()),
            lines_processed: 3,
            cancelled_requests: vec!["session/request_permission".to_string()],
            seed: seed("conn-x"),
        };
        let entry = ManifestConnection::from_handed_over(
            &handed,
            true,
            Some("codeg-scratch-5003".to_string()),
        );
        assert_eq!(entry.pid, 5003);
        assert_eq!(entry.stdin_fd, handed.stdin.as_raw_fd());
        assert_eq!(entry.stdout_fd, handed.stdout.as_raw_fd());
        assert_eq!(entry.stderr_fd, handed.stderr.as_raw_fd());
        assert_eq!(entry.leftover, b"partial");
        assert_eq!(entry.run_marker.as_deref(), Some("run-x"));
        assert!(entry.interrupted);
        assert_eq!(entry.scratch_dir.as_deref(), Some("codeg-scratch-5003"));
        assert_eq!(entry.lines_processed, 3);
        assert_eq!(entry.seed.connection_id, "conn-x");
        let manifest = HandoffManifest::new(4242, vec![entry]);
        assert!(manifest.validate().is_ok());
    }
}
