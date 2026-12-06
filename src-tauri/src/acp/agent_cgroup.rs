//! Linux 上每个智能体一个 cgroup（v2）：智能体和它起的所有命令都在里面。
//!
//! 命令清掉了环境里的标记、`setsid` 离开了进程组、又在两次记树之间起来，
//! 智能体一死它就被过继给 1 号进程，按标记、按进程组、按记下的树都找不到
//! （#1598 第 1 条）。cgroup 不随这些改变：子进程一律继承父进程的 cgroup，
//! 只有往 `cgroup.procs` 里写才挪得走。所以起智能体时（`pre_exec` 里）把它
//! 挪进一个新建的 `codeg-agent-<标记>`，收尾时这个目录里剩下的就是要收的。
//!
//! 智能体下面每个直接子进程（claude-agent-acp 下面的 Claude CLI）记树时
//! 再各挪进一个子目录：CLI 死了，它的子目录里剩下的就是它起的命令，
//! 不用再靠「跑的程序不一样」去猜（#1598 第 5、6 条）。
//!
//! 只在 codeg 自己所在的 cgroup 可写时才有（systemd 用户会话里的桌面端一般
//! 可写；Docker、没委派的系统服务一般不可写）。建不了就什么都不做，照旧
//! 只靠进程组、标记和记下的树。别的系统没有 cgroup，一律建不了。

use std::path::PathBuf;

/// 一个智能体（或它下面一个 CLI）的 cgroup 目录，只会是 codeg 自己建的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentCgroup {
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    dir: PathBuf,
}

/// 智能体 cgroup 目录名的前缀。
#[cfg(target_os = "linux")]
const AGENT_DIR_PREFIX: &str = "codeg-agent-";

/// cgroup v2 挂在哪。
#[cfg(target_os = "linux")]
const CGROUP2_ROOT: &str = "/sys/fs/cgroup";

/// `/proc/<pid>/cgroup` 里 cgroup v2 那一行（`0::<路径>`）的路径。
/// 纯 v1 的系统没有这一行。
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn parse_v2_path(proc_cgroup: &str) -> Option<&str> {
    proc_cgroup
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(str::trim_end)
        .filter(|path| path.starts_with('/'))
}

impl AgentCgroup {
    /// 给一个要起的智能体建 cgroup：codeg 自己所在的 cgroup 下面新建
    /// `codeg-agent-<name>`，返回它和打开的 `cgroup.procs`，调用方在子进程的
    /// `pre_exec` 里用 [`join_in_child`] 往里写。codeg 自己的 cgroup 不可写、
    /// 系统没有 cgroup v2 时返回 `None`。
    #[cfg(target_os = "linux")]
    pub(crate) fn create_for_agent(name: &str) -> Option<(Self, std::fs::File)> {
        let dir = agent_dir(name)?;
        std::fs::create_dir(&dir).ok()?;
        let cgroup = Self { dir };
        // std 打开文件都带 O_CLOEXEC：子进程 exec 时自己关掉，智能体拿不到它。
        match std::fs::OpenOptions::new()
            .write(true)
            .open(cgroup.dir.join("cgroup.procs"))
        {
            Ok(procs) => Some((cgroup, procs)),
            Err(_) => {
                cgroup.remove();
                None
            }
        }
    }

    /// 认领交过来的智能体（#1982）时调：上一代按同一个标记建的 cgroup 还在、
    /// `pid` 还在里面，就接着用它（换程序不换 cgroup，目录还是 codeg 自己的
    /// cgroup 下面那一个）。没有、或者 `pid` 不在里面时返回 `None`。
    #[cfg(target_os = "linux")]
    pub(crate) fn find_for_agent(name: &str, pid: u32) -> Option<Self> {
        let cgroup = Self {
            dir: agent_dir(name)?,
        };
        (cgroup.exists() && cgroup.contains(pid)).then_some(cgroup)
    }

    #[cfg(not(target_os = "linux"))]
    #[allow(dead_code)]
    pub(crate) fn create_for_agent(_name: &str) -> Option<(Self, std::fs::File)> {
        None
    }

    /// 在这个 cgroup 下面建一个子目录 `name`，把 `pid`（只挪它自己，它已经起的
    /// 子进程不动）挪进去。之后它起的进程都在子目录里。建不了、挪不了返回 `None`。
    #[cfg(target_os = "linux")]
    pub(crate) fn adopt_into_child(&self, name: &str, pid: u32) -> Option<Self> {
        let child = Self {
            dir: self.dir.join(name),
        };
        std::fs::create_dir(&child.dir).ok()?;
        if std::fs::write(child.dir.join("cgroup.procs"), pid.to_string()).is_err() {
            child.remove();
            return None;
        }
        Some(child)
    }

    /// `pid` 正好在这个目录里（不在它的子目录里）。
    #[cfg(target_os = "linux")]
    pub(crate) fn directly_holds(&self, pid: u32) -> bool {
        self.path_of(pid).is_some_and(|path| path == self.dir)
    }

    /// `pid` 在这个目录或它的子目录里。只有 Unix 上收尾时用。
    #[cfg(unix)]
    pub(crate) fn contains(&self, pid: u32) -> bool {
        #[cfg(target_os = "linux")]
        {
            self.path_of(pid)
                .is_some_and(|path| path.starts_with(&self.dir))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = pid;
            false
        }
    }

    #[cfg(target_os = "linux")]
    fn path_of(&self, pid: u32) -> Option<PathBuf> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
        let path = parse_v2_path(&text)?;
        Some(PathBuf::from(CGROUP2_ROOT).join(path.trim_start_matches('/')))
    }

    /// 这个目录和所有子目录里的进程（不含 codeg 自己）。
    pub(crate) fn members(&self) -> Vec<u32> {
        #[cfg(target_os = "linux")]
        {
            let me = std::process::id();
            let mut pids = Vec::new();
            let mut dirs = vec![self.dir.clone()];
            while let Some(dir) = dirs.pop() {
                if let Ok(procs) = std::fs::read_to_string(dir.join("cgroup.procs")) {
                    for pid in procs
                        .lines()
                        .filter_map(|line| line.trim().parse::<u32>().ok())
                    {
                        if pid != me && !pids.contains(&pid) {
                            pids.push(pid);
                        }
                    }
                }
                dirs.extend(sub_dirs(&dir));
            }
            pids
        }
        #[cfg(not(target_os = "linux"))]
        {
            Vec::new()
        }
    }

    /// 一次把目录和子目录里的进程全部 SIGKILL（`cgroup.kill`，5.14 起才有）。
    /// 内核逐个发，不按号找进程，号被复用也打不到别人。返回写成功了没有；
    /// 写不了时调用方逐个按 pidfd 收。只有 Unix 上收尾时用。
    #[cfg(unix)]
    pub(crate) fn kill_all(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            std::fs::write(self.dir.join("cgroup.kill"), "1").is_ok()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    /// 删掉这个目录（先删子目录）。里面还有进程时删不掉，留着也无害。
    pub(crate) fn remove(&self) {
        #[cfg(target_os = "linux")]
        {
            fn remove_tree(dir: &std::path::Path) {
                for sub in sub_dirs(dir) {
                    remove_tree(&sub);
                }
                let _ = std::fs::remove_dir(dir);
            }
            remove_tree(&self.dir);
        }
    }

    /// 目录还在（收尾时核对删掉了没有）。
    pub(crate) fn exists(&self) -> bool {
        self.dir.is_dir()
    }
}

/// 标记 `name` 的智能体的 cgroup 目录：codeg 自己所在的 cgroup 下面的
/// `codeg-agent-<name>`。codeg 自己的 cgroup 不可写、系统没有 cgroup v2 时返回 `None`。
#[cfg(target_os = "linux")]
fn agent_dir(name: &str) -> Option<PathBuf> {
    let own = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    let own = parse_v2_path(&own)?;
    let parent = PathBuf::from(CGROUP2_ROOT).join(own.trim_start_matches('/'));
    if !parent.join("cgroup.procs").is_file() {
        return None;
    }
    Some(parent.join(format!("{AGENT_DIR_PREFIX}{name}")))
}

/// 子进程里、`pre_exec` 时调：把自己挪进 `procs`（[`AgentCgroup::create_for_agent`]
/// 打开的 `cgroup.procs`）。往里写 `0` 就是挪写的这个进程。挪不进去不影响启动，
/// 只是这个智能体没有 cgroup 可用。
///
/// 只用一个 `write` 系统调用，不分配内存、不碰锁，可以在 fork 之后、exec 之前调。
#[cfg(target_os = "linux")]
pub(crate) fn join_in_child(procs: std::os::fd::RawFd) {
    // SAFETY: 写的是栈上的常量字节，fd 是父进程打开、fork 时继承下来的。
    let _ = unsafe { libc::write(procs, b"0".as_ptr().cast(), 1) };
}

#[cfg(target_os = "linux")]
fn sub_dirs(dir: &std::path::Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok())
                .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
                .map(|entry| entry.path())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_v2_line_of_proc_cgroup() {
        assert_eq!(
            parse_v2_path("0::/user.slice/app.slice/demo.scope\n"),
            Some("/user.slice/app.slice/demo.scope")
        );
        // v1 和 v2 混挂：只认 `0::` 那一行。
        assert_eq!(
            parse_v2_path("12:pids:/user.slice\n1:name=systemd:/x\n0::/a/b\n"),
            Some("/a/b")
        );
        assert_eq!(parse_v2_path("0::/\n"), Some("/"));
        // 纯 v1：没有 cgroup v2 可用。
        assert_eq!(parse_v2_path("12:pids:/user.slice\n"), None);
    }
}
