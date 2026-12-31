//! 还有没有进程在用这个会话：打开着记录文件的（`/proc/*/fd`），或者命令行里带着
//! 会话 id 的（`claude --resume <id>`；CLI 写记录是一下一下追加，不一直开着文件）。
//! 只有 Linux 查得了；别的系统返回 `None`（调用方说明「没查」）。
use std::path::Path;

/// 一个还在用的进程。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Holder {
    pub pid: u32,
    /// `open_file` 或 `command_line`。
    pub how: &'static str,
}

/// 除了 `except` 这个进程以外，还在用 `transcript` 或会话 `session_id` 的进程。
#[cfg(target_os = "linux")]
pub fn holders(transcript: &Path, session_id: &str, except: Option<u32>) -> Option<Vec<Holder>> {
    let target = std::fs::canonicalize(transcript).unwrap_or_else(|_| transcript.to_path_buf());
    let mut found = Vec::new();
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if Some(pid) == except {
            continue;
        }
        let proc_dir = entry.path();
        // 别的用户的进程读不了，跳过（智能体是以同一个用户跑的）。
        if let Ok(fds) = std::fs::read_dir(proc_dir.join("fd")) {
            if fds
                .flatten()
                .any(|fd| std::fs::read_link(fd.path()).is_ok_and(|link| link == target))
            {
                found.push(Holder {
                    pid,
                    how: "open_file",
                });
                continue;
            }
        }
        if let Ok(cmdline) = std::fs::read(proc_dir.join("cmdline")) {
            if cmdline
                .split(|b| *b == 0)
                .any(|arg| arg == session_id.as_bytes())
            {
                found.push(Holder {
                    pid,
                    how: "command_line",
                });
            }
        }
    }
    Some(found)
}

#[cfg(not(target_os = "linux"))]
pub fn holders(_transcript: &Path, _session_id: &str, _except: Option<u32>) -> Option<Vec<Holder>> {
    None
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn an_open_file_is_seen_and_this_process_can_be_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("s.jsonl");
        std::fs::write(&path, "{}\n").unwrap();
        let _open = std::fs::File::open(&path).unwrap();
        let me = std::process::id();
        let found = holders(&path, "no-such-session-id-0000", None).unwrap();
        assert!(found.contains(&Holder {
            pid: me,
            how: "open_file"
        }));
        let found = holders(&path, "no-such-session-id-0000", Some(me)).unwrap();
        assert!(!found.iter().any(|h| h.pid == me));
    }

    #[test]
    fn a_process_naming_the_session_on_its_command_line_is_seen() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("s.jsonl");
        std::fs::write(&path, "{}\n").unwrap();
        let session = "slim-test-5d1c0f3e-0000-4000-8000-00000000abcd";
        // `sh -c 'sleep 5' <会话 id>`：会话 id 是这个进程的一个参数。
        let mut child = std::process::Command::new("sh")
            .args(["-c", "sleep 5", session])
            .spawn()
            .unwrap();
        let pid = child.id();
        let seen = (0..50).any(|_| {
            let hit = holders(&path, session, None)
                .unwrap()
                .iter()
                .any(|h| h.pid == pid && h.how == "command_line");
            if !hit {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            hit
        });
        let _ = child.kill();
        let _ = child.wait();
        assert!(seen);
    }
}
