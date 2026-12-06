//! 原地换程序这一步本身（#1982 第 6 行）：换成谁、带哪些 fd 过去、换之前把日志刷掉。
//!
//! - 换成谁：daemon 启动时的 `argv[0]`（要是绝对路径），不是 `current_exe()`。服务器上
//!   `argv[0]` 是一个软链，升级就是把软链切到新版本的目录；`current_exe()` 解析的是软链
//!   指向的旧目录。也不接受调用方传路径。
//! - 带哪些 fd：只有交接清单里列的（agent 的三个管道）去掉 close-on-exec，其余 3 号以上的
//!   一律补上 close-on-exec，`execve` 以后一个都不多留。`execve` 失败时改过的都改回去。
//! - `execve` 不跑析构：日志的 guard 在这之前手动丢掉（丢掉就是把缓冲的日志写完）。
//! - 启动时读走的密钥（令牌、遥测配置）：写进一根新管道，读端也带过去，fd 号放在换上去的
//!   程序的环境里（[`exec_handing_secrets`]，第 8 行）；新程序在 `cowork::init_process_env`
//!   一开头读完、关掉。

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use crate::logging::init::LogGuard;

/// 启动时的命令行（`argv[0]` 在内），[`record_argv`] 记下。
static ARGV: OnceLock<Vec<OsString>> = OnceLock::new();

/// `codeg-server` 一启动就调：记下命令行，交接时原样带给新程序、`argv[0]` 当换上去的目标。
pub fn record_argv() {
    let _ = ARGV.set(std::env::args_os().collect());
}

/// 记下的命令行；没记过（测试、桌面版）时现读一遍。
pub fn recorded_argv() -> Vec<OsString> {
    ARGV.get()
        .cloned()
        .unwrap_or_else(|| std::env::args_os().collect())
}

/// 换上去的目标：`argv[0]`，要是绝对路径，原样用（软链不解析）。
pub fn exec_target_from(argv0: Option<&OsStr>) -> Result<PathBuf, String> {
    let argv0 = argv0.ok_or_else(|| "the server was started without argv[0]".to_string())?;
    let path = PathBuf::from(argv0);
    if !path.is_absolute() {
        return Err(format!(
            "argv[0] ({}) is not an absolute path; start the server by its full path to use handoff",
            path.display()
        ));
    }
    Ok(path)
}

/// 这个进程的 [`exec_target_from`]。
pub fn exec_target() -> Result<PathBuf, String> {
    let argv = recorded_argv();
    exec_target_from(argv.first().map(OsString::as_os_str))
}

// ---- 日志的 guard ----

/// `main` 拿着的日志 guard 放在这里，交接时（[`take_log_guard`]）能在 `execve` 之前丢掉。
static LOG_GUARD: Mutex<Option<LogGuard>> = Mutex::new(None);

/// `main` 里代替直接拿着 [`LogGuard`]：丢掉它（`main` 返回）时照旧把日志写完。
#[must_use = "hold it for the whole process so buffered logs flush on exit"]
pub struct HeldLogGuard(());

impl HeldLogGuard {
    pub fn hold(guard: LogGuard) -> Self {
        *LOG_GUARD
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(guard);
        Self(())
    }
}

impl Drop for HeldLogGuard {
    fn drop(&mut self) {
        drop(take_log_guard());
    }
}

/// 拿走日志 guard。丢掉它就是把缓冲的日志写完、停掉写日志文件的线程；之后的日志只到 stderr。
pub fn take_log_guard() -> Option<LogGuard> {
    LOG_GUARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
}

// ---- fd 和 execve ----

/// 这个进程现在开着的 fd（读 `/proc/self/fd`，读目录本身用的那个不算）。
#[cfg(target_os = "linux")]
pub fn open_fds() -> std::io::Result<Vec<std::os::fd::RawFd>> {
    // 先把名字全读出来、目录关掉，再看哪些还开着：读目录用的那个 fd 这时已经关了。
    let listed: Vec<std::os::fd::RawFd> = std::fs::read_dir("/proc/self/fd")?
        .filter_map(|entry| entry.ok()?.file_name().to_string_lossy().parse().ok())
        .collect();
    let mut fds: Vec<std::os::fd::RawFd> = listed
        .into_iter()
        // SAFETY: F_GETFD 只查标志，不改任何东西。
        .filter(|&fd| unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0)
        .collect();
    fds.sort_unstable();
    Ok(fds)
}

/// 改过 close-on-exec 的 fd 和原来的标志，`execve` 失败时改回去。
#[cfg(target_os = "linux")]
struct FdFlags(Vec<(std::os::fd::RawFd, libc::c_int)>);

#[cfg(target_os = "linux")]
impl FdFlags {
    fn set(&mut self, fd: std::os::fd::RawFd, cloexec: bool) -> std::io::Result<()> {
        // SAFETY: 只读写 fd 的标志；fd 不在时返回错误，不碰内存。
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let wanted = if cloexec {
            flags | libc::FD_CLOEXEC
        } else {
            flags & !libc::FD_CLOEXEC
        };
        if wanted == flags {
            return Ok(());
        }
        // SAFETY: 同上。
        if unsafe { libc::fcntl(fd, libc::F_SETFD, wanted) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        self.0.push((fd, flags));
        Ok(())
    }

    fn restore(self) {
        for (fd, flags) in self.0.into_iter().rev() {
            // SAFETY: 同上。
            unsafe { libc::fcntl(fd, libc::F_SETFD, flags) };
        }
    }
}

/// 让 `keep` 里的 fd 带过 `execve`、别的 3 号以上的 fd 都不带。
#[cfg(target_os = "linux")]
fn prepare_fds(keep: &[std::os::fd::RawFd]) -> std::io::Result<FdFlags> {
    let mut changed = FdFlags(Vec::new());
    let result = (|| {
        for fd in open_fds()? {
            if fd > 2 && !keep.contains(&fd) {
                match changed.set(fd, true) {
                    // 列出来以后被别的线程关掉了：本来也带不过去。
                    Err(e) if e.raw_os_error() == Some(libc::EBADF) => {}
                    other => other?,
                }
            }
        }
        for &fd in keep {
            changed.set(fd, false)?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => Ok(changed),
        Err(e) => {
            changed.restore();
            Err(e)
        }
    }
}

/// 原地换成 `target`，命令行用 `argv`（`argv[0]` 原样），环境用现在的。只有 `keep` 里的
/// fd 带过去。成功就不返回；返回的一定是错误，这时 fd 的标志已经改回去了。
///
/// 日志的 guard 在 `execve` 之前丢掉（[`take_log_guard`]）：失败时文件日志也已经停了，
/// 之后的日志只到 stderr。
#[cfg(target_os = "linux")]
pub fn exec_keeping(
    target: &std::path::Path,
    argv: &[OsString],
    keep: &[std::os::fd::RawFd],
) -> std::io::Error {
    exec_keeping_with_env(target, argv, keep, &[])
}

/// [`exec_keeping`]，换上去的程序的环境在现在的基础上再加上 `env`（本进程的环境不改）。
#[cfg(target_os = "linux")]
fn exec_keeping_with_env(
    target: &std::path::Path,
    argv: &[OsString],
    keep: &[std::os::fd::RawFd],
    env: &[(&str, &str)],
) -> std::io::Error {
    use std::os::unix::process::CommandExt;

    let changed = match prepare_fds(keep) {
        Ok(changed) => changed,
        Err(e) => return e,
    };
    tracing::info!(
        "[handoff] replacing this program with {} (keeping {} fd(s))",
        target.display(),
        keep.len()
    );
    drop(take_log_guard());
    let mut command = std::process::Command::new(target);
    if let Some((argv0, rest)) = argv.split_first() {
        command.arg0(argv0).args(rest);
    }
    command.envs(env.iter().copied());
    let err = command.exec();
    changed.restore();
    tracing::error!("[handoff] execve {} failed: {err}", target.display());
    err
}

/// 交接时真正用的换法：[`exec_keeping`]，另外把启动时读走的密钥（令牌、遥测配置，
/// [`crate::cowork::handoff_secrets`]）写进一根新管道，读端也带过去，fd 号放在
/// [`crate::cowork::HANDOFF_SECRETS_FD_ENV`] 里（只在换上去的程序的环境里，不改本进程的）。
/// 密钥不落盘、不进环境变量、不出现在命令行。返回的一定是错误，这时管道已经关掉。
#[cfg(target_os = "linux")]
pub fn exec_handing_secrets(
    target: &std::path::Path,
    argv: &[OsString],
    keep: &[std::os::fd::RawFd],
) -> std::io::Error {
    use std::os::fd::AsRawFd;

    let secrets = match crate::cowork::secrets_pipe(&crate::cowork::handoff_secrets()) {
        Ok(read_end) => read_end,
        Err(e) => return e,
    };
    let mut keep = keep.to_vec();
    keep.push(secrets.as_raw_fd());
    let fd = secrets.as_raw_fd().to_string();
    exec_keeping_with_env(
        target,
        argv,
        &keep,
        &[(crate::cowork::HANDOFF_SECRETS_FD_ENV, fd.as_str())],
    )
    // 失败：`secrets` 在这里丢掉，管道关掉。
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_target_is_argv0_as_given() {
        // Windows 上没有盘符的 `/opt/...` 不算绝对路径，换一个带盘符的。
        #[cfg(windows)]
        let absolute = r"C:\codeg\current\codeg-server.exe";
        #[cfg(not(windows))]
        let absolute = "/opt/codeg/current/codeg-server";
        assert_eq!(
            exec_target_from(Some(OsStr::new(absolute))).unwrap(),
            PathBuf::from(absolute)
        );
        // 相对路径、没有 argv[0]：不猜，拒绝。
        assert!(exec_target_from(Some(OsStr::new("codeg-server"))).is_err());
        assert!(exec_target_from(Some(OsStr::new("./codeg-server"))).is_err());
        assert!(exec_target_from(None).is_err());
    }

    /// `argv[0]` 是一个指向别处的软链：取到的是软链本身，不是它指向的文件。
    #[cfg(unix)]
    #[test]
    fn a_symlinked_argv0_is_not_resolved() {
        let dir = tempfile::tempdir().unwrap();
        let real_dir = dir.path().join("v1");
        std::fs::create_dir(&real_dir).unwrap();
        let real = real_dir.join("codeg-server");
        std::fs::write(&real, b"").unwrap();
        let link = dir.path().join("current");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(exec_target_from(Some(link.as_os_str())).unwrap(), link);
    }

    /// `execve` 本身失败（文件不在）：返回错误，改过的 close-on-exec 标志全部改回去。
    #[cfg(target_os = "linux")]
    #[test]
    fn a_failed_exec_puts_the_fd_flags_back() {
        use std::os::fd::AsRawFd;
        let (keep_r, keep_w) = std::io::pipe().unwrap();
        let cloexec = |fd: std::os::fd::RawFd| unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC != 0;
        assert!(cloexec(keep_r.as_raw_fd()));
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("no-such-server");
        let err = exec_keeping(
            &missing,
            &[missing.clone().into_os_string()],
            &[keep_r.as_raw_fd(), keep_w.as_raw_fd()],
        );
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound, "{err}");
        assert!(
            cloexec(keep_r.as_raw_fd()),
            "失败以后要改回带 close-on-exec"
        );
        assert!(cloexec(keep_w.as_raw_fd()));
    }

    /// 真的 `execve`：测试进程自己不换，另起一个本测试二进制的进程（只跑
    /// `exec_helper_process`），经一个指向本测试二进制的软链起它。它记下命令行、开几个 fd，
    /// 按 [`exec_target`] 取目标、用 [`exec_keeping`] 换成自己（第二阶段），只带两个 fd。
    /// 第二阶段列出自己开着的 fd。对比一个直接起来、什么都不做的进程（基线）。
    #[cfg(target_os = "linux")]
    mod real_exec {
        use super::super::*;
        use std::os::fd::{AsRawFd, RawFd};
        use std::path::Path;
        use std::process::{Command, Stdio};

        const STAGE: &str = "CODEG_HANDOFF_EXEC_STAGE";
        const KEEP: &str = "CODEG_HANDOFF_EXEC_KEEP";

        fn helper_test_name() -> String {
            let path = module_path!();
            let (_crate, rest) = path.split_once("::").unwrap();
            format!("{rest}::exec_helper_process")
        }

        fn helper_args() -> Vec<String> {
            vec![
                "--exact".into(),
                helper_test_name(),
                "--nocapture".into(),
                "--test-threads=1".into(),
            ]
        }

        fn fd_list(fds: &[RawFd]) -> String {
            fds.iter()
                .map(|fd| fd.to_string())
                .collect::<Vec<_>>()
                .join(",")
        }

        fn stage_one() {
            record_argv();
            let target = exec_target().expect("argv[0] 是绝对路径");
            println!(
                "HANDOFF-EXEC stage=1 self={} target={}",
                std::process::id(),
                target.display()
            );
            // 带过去的两个（一对管道），和不带过去的：另一对管道、一个文件，
            // 外加一个故意去掉了 close-on-exec 的（不在清单里，也不能带过去）。
            let (keep_r, keep_w) = std::io::pipe().unwrap();
            let (_drop_r, _drop_w) = std::io::pipe().unwrap();
            let _file = std::fs::File::open("/proc/self/status").unwrap();
            let (leaky_r, _leaky_w) = std::io::pipe().unwrap();
            unsafe {
                let flags = libc::fcntl(leaky_r.as_raw_fd(), libc::F_GETFD);
                libc::fcntl(
                    leaky_r.as_raw_fd(),
                    libc::F_SETFD,
                    flags & !libc::FD_CLOEXEC,
                );
            }
            let keep = [keep_r.as_raw_fd(), keep_w.as_raw_fd()];
            std::env::set_var(STAGE, "2");
            std::env::set_var(KEEP, fd_list(&keep));
            let err = exec_keeping(&target, &recorded_argv(), &keep);
            panic!("execve 失败：{err}");
        }

        fn stage_fds(stage: &str) {
            let fds = open_fds().unwrap();
            println!(
                "HANDOFF-EXEC stage={stage} self={} fds={} keep={}",
                std::process::id(),
                fd_list(&fds),
                std::env::var(KEEP).unwrap_or_default()
            );
        }

        /// 只在被下面的测试带着环境变量起来时干活，平时直接通过。
        #[test]
        fn exec_helper_process() {
            match std::env::var(STAGE).as_deref() {
                Ok("1") => stage_one(),
                Ok("2") => stage_fds("2"),
                Ok("base") => stage_fds("base"),
                _ => {}
            }
        }

        fn run_helper(program: &Path, stage: &str) -> String {
            let output = Command::new(program)
                .args(helper_args())
                .env(STAGE, stage)
                .env_remove(KEEP)
                .stdin(Stdio::null())
                .output()
                .expect("run helper");
            let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
            assert!(
                output.status.success(),
                "helper failed: {}\n{stdout}\n{}",
                output.status,
                String::from_utf8_lossy(&output.stderr)
            );
            stdout
        }

        fn line(stdout: &str, stage: &str) -> String {
            stdout
                .lines()
                .find_map(|l| {
                    let at = l.find(&format!("HANDOFF-EXEC stage={stage} "))?;
                    Some(l[at..].to_string())
                })
                .unwrap_or_else(|| panic!("没有第 {stage} 阶段的输出：\n{stdout}"))
        }

        fn field<'a>(line: &'a str, key: &str) -> &'a str {
            line.split(' ')
                .find_map(|part| part.strip_prefix(key)?.strip_prefix('='))
                .unwrap_or_else(|| panic!("{line} 里没有 {key}"))
        }

        fn fd_set(list: &str) -> std::collections::BTreeSet<RawFd> {
            list.split(',')
                .filter(|s| !s.is_empty())
                .map(|s| s.parse().unwrap())
                .collect()
        }

        #[test]
        fn exec_goes_to_the_symlinked_argv0_and_keeps_only_the_listed_fds() {
            let exe = std::env::current_exe().unwrap();
            let dir = tempfile::tempdir().unwrap();
            let link = dir.path().join("current-test-binary");
            std::os::unix::fs::symlink(&exe, &link).unwrap();

            let base = run_helper(&exe, "base");
            let stdout = run_helper(&link, "1");
            let (one, two) = (line(&stdout, "1"), line(&stdout, "2"));

            // 换成的是软链本身，pid 不变。
            assert_eq!(Path::new(field(&one, "target")), link.as_path());
            assert_eq!(
                field(&one, "self"),
                field(&two, "self"),
                "execve 前后 pid 不变"
            );

            // 换上来的进程比什么都不做的进程只多出带过去的那两个 fd。基线里可能有从测试进程
            // 继承来的、没带 close-on-exec 的 fd（CI 的机器上就有），这些 `execve` 时本来就
            // 不该带过去，换上来的进程里少了它们是对的，所以只比「多出来的」。
            let base_fds = fd_set(field(&line(&base, "base"), "fds"));
            let after = fd_set(field(&two, "fds"));
            let extra: std::collections::BTreeSet<RawFd> =
                after.difference(&base_fds).copied().collect();
            let kept = fd_set(field(&two, "keep"));
            assert_eq!(kept.len(), 2);
            assert_eq!(
                extra, kept,
                "只多出清单里的那两个（基线 {base_fds:?}，换上来 {after:?}）"
            );
            // 0、1、2 照常带着。
            assert!((0..=2).all(|fd| after.contains(&fd)), "{after:?}");
        }
    }
}
