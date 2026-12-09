//! Cowork：codeg-server 不自己 bind，接一个别人开好的监听 socket（cowork-codeg #2765）。
//!
//! 员工的 daemon 以前听 `127.0.0.1:<端口>`：防火墙只管得了谁能连、管不了谁能 bind，daemon 停着
//! 或者重启的空档里，别的员工先占住这个端口，就能收到 nginx 替员工填好令牌转过来的请求。现在：
//!
//! - systemd 的 socket 激活：`codeg@<员工>.socket`（control/deploy/server/codeg@.socket）以 root
//!   建好 `/run/coworkd/<员工>/daemon.sock`（目录 root 的，socket 属主员工、属组 nginx、0660），
//!   起服务时当 fd 3 交过来（`LISTEN_FDS=1`、`LISTEN_PID=<我们的 pid>`）。socket 一直在 systemd
//!   手里，daemon 停着、重启的空档里连接排着队，别人也建不了这个名字。
//! - 交接（#1982）：原地换程序时这个 fd 跟着带过去，交接清单里记 `listener_fd`
//!   （`handoff::HandoffManifest`），换上来的程序接着用，一刻都不空着。
//!
//! [`REQUIRED_ENV`]（`CODEG_LISTEN_INHERITED=1`）：只用接来的 socket，接不到就退出（systemd 过
//! 5 秒再起一次时会再交一次），不退回去自己 bind `CODEG_HOST:CODEG_PORT`。
//!
//! 接来的 fd 可以是 unix socket，也可以是 TCP 的（`ListenStream=127.0.0.1:…`），按 socket 本身的
//! 地址族分。

use std::io;
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

/// 只用接来的监听 socket，接不到就退出。
pub const REQUIRED_ENV: &str = "CODEG_LISTEN_INHERITED";

/// systemd 交 fd 时设的变量（sd_listen_fds(3)）。读完就从环境里去掉，子进程不会以为是给它的。
#[cfg(unix)]
const SYSTEMD_VARS: [&str; 3] = ["LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"];

/// systemd 交过来的第一个 fd 的号（`SD_LISTEN_FDS_START`）。
pub const SYSTEMD_FIRST_FD: i32 = 3;

/// 按 `LISTEN_PID` / `LISTEN_FDS` 的值看 systemd 有没有交给我们监听 socket，有的话是哪个 fd。
/// `LISTEN_PID` 不是我们（从别的进程那里继承来的变量）就当没有；交了不止一个算配错。
pub fn systemd_fd(
    listen_pid: Option<&str>,
    listen_fds: Option<&str>,
    our_pid: u32,
) -> Result<Option<i32>, String> {
    let Some(pid) = listen_pid.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if pid.parse::<u32>().ok() != Some(our_pid) {
        return Ok(None);
    }
    let count = listen_fds
        .map(str::trim)
        .unwrap_or("")
        .parse::<u32>()
        .map_err(|_| format!("LISTEN_FDS is not a number: {listen_fds:?}"))?;
    match count {
        0 => Ok(None),
        1 => Ok(Some(SYSTEMD_FIRST_FD)),
        n => Err(format!(
            "systemd passed {n} sockets (LISTEN_FDS); codeg-server serves on exactly one"
        )),
    }
}

/// `CODEG_LISTEN_INHERITED` 开着没有。
pub fn required_by(value: Option<&str>) -> bool {
    matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

/// 这个进程的 [`required_by`]。
pub fn required() -> bool {
    required_by(std::env::var(REQUIRED_ENV).ok().as_deref())
}

/// `main` 里调（还是单线程）：看 systemd 有没有交 socket，`LISTEN_*` 从环境里去掉。
/// 交了的 fd 补上 close-on-exec（systemd 交过来时没有），之后起的子进程不会带走它。
#[cfg(unix)]
pub fn take_systemd() -> Result<Option<OwnedFd>, String> {
    let pid = std::env::var("LISTEN_PID").ok();
    let fds = std::env::var("LISTEN_FDS").ok();
    for name in SYSTEMD_VARS {
        std::env::remove_var(name);
    }
    let Some(fd) = systemd_fd(pid.as_deref(), fds.as_deref(), std::process::id())? else {
        return Ok(None);
    };
    adopt(fd).map(Some)
}

/// 收下一个接来的 fd：查它是不是一个在听的流式 socket，补上 close-on-exec，交给 `OwnedFd` 管。
/// 不是的话不收（fd 原样留着），返回原因。
#[cfg(unix)]
pub fn adopt(fd: RawFd) -> Result<OwnedFd, String> {
    check_listening(fd)?;
    // SAFETY: 只改 fd 的标志。
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags != -1 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
    // SAFETY: 上面查过它开着、是 socket；接来的 fd 只收一次（systemd 的变量读完就去掉，
    // 交接清单先改名存档再读），这个进程里别的地方不会拿着它。
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// 接来的 fd 得是一个在听（`listen()` 过）的流式 socket。
#[cfg(unix)]
fn check_listening(fd: RawFd) -> Result<(), String> {
    let int_opt = |name: libc::c_int| -> io::Result<libc::c_int> {
        let mut value: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        // SAFETY: 往一个本地 c_int 里读一个 int 型的 socket 选项。
        let r = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                name,
                (&mut value as *mut libc::c_int).cast(),
                &mut len,
            )
        };
        if r < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(value)
        }
    };
    let kind = int_opt(libc::SO_TYPE).map_err(|e| format!("fd {fd} is not a socket: {e}"))?;
    if kind != libc::SOCK_STREAM {
        return Err(format!("fd {fd} is not a stream socket"));
    }
    // macOS 没有 SO_ACCEPTCONN 以外的办法；Linux 和 macOS 都有它。
    let listening =
        int_opt(libc::SO_ACCEPTCONN).map_err(|e| format!("fd {fd}: SO_ACCEPTCONN: {e}"))?;
    if listening == 0 {
        return Err(format!("fd {fd} is a socket nobody listen()ed on"));
    }
    Ok(())
}

/// 这个 socket 的地址族。
#[cfg(unix)]
fn family(fd: RawFd) -> io::Result<libc::sa_family_t> {
    // SAFETY: sockaddr_storage 全零是合法值，getsockname 最多写 len 个字节。
    let mut addr: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    let r = unsafe {
        libc::getsockname(
            fd,
            (&mut addr as *mut libc::sockaddr_storage).cast(),
            &mut len,
        )
    };
    if r < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(addr.ss_family)
}

/// codeg-server 在听的 socket：自己 bind 的 TCP，或者接来的（TCP 或 unix）。
pub enum ServerListener {
    Tcp(tokio::net::TcpListener),
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
}

impl ServerListener {
    /// 接来的 fd 按地址族包成对应的 listener。要在 tokio 运行时里调。
    #[cfg(unix)]
    pub fn from_inherited(fd: OwnedFd) -> io::Result<Self> {
        let family = family(fd.as_raw_fd())?;
        if family == libc::AF_UNIX as libc::sa_family_t {
            let std = std::os::unix::net::UnixListener::from(fd);
            std.set_nonblocking(true)?;
            Ok(Self::Unix(tokio::net::UnixListener::from_std(std)?))
        } else {
            let std = std::net::TcpListener::from(fd);
            std.set_nonblocking(true)?;
            Ok(Self::Tcp(tokio::net::TcpListener::from_std(std)?))
        }
    }

    /// 底下的 fd 号（交接时带过去）。
    #[cfg(unix)]
    pub fn raw_fd(&self) -> RawFd {
        match self {
            Self::Tcp(l) => l.as_raw_fd(),
            Self::Unix(l) => l.as_raw_fd(),
        }
    }

    /// 是不是 unix socket。
    pub fn is_unix(&self) -> bool {
        match self {
            Self::Tcp(_) => false,
            #[cfg(unix)]
            Self::Unix(_) => true,
        }
    }

    /// TCP 的本机地址；unix socket 没有。
    pub fn local_addr(&self) -> Option<std::net::SocketAddr> {
        match self {
            Self::Tcp(l) => l.local_addr().ok(),
            #[cfg(unix)]
            Self::Unix(_) => None,
        }
    }

    /// unix socket 的路径；TCP 的、没有名字的没有。
    pub fn unix_path(&self) -> Option<std::path::PathBuf> {
        match self {
            Self::Tcp(_) => None,
            #[cfg(unix)]
            Self::Unix(l) => l
                .local_addr()
                .ok()
                .and_then(|a| a.as_pathname().map(std::path::Path::to_path_buf)),
        }
    }
}

// ---- 交接时带过去的那个 fd ----

/// 接来的监听 socket 的 fd 号（只有接来的才记：自己 bind 的照旧随 `execve` 关掉、新程序自己 bind，
/// 和以前一样）。交接时带过去、记进清单。
#[cfg(unix)]
static HANDED_LISTENER: std::sync::OnceLock<RawFd> = std::sync::OnceLock::new();

/// 记下接来的监听 socket，交接时带过去。
#[cfg(unix)]
pub fn remember_inherited(fd: RawFd) {
    let _ = HANDED_LISTENER.set(fd);
}

/// 交接时要带过去的监听 socket。
#[cfg(unix)]
pub fn inherited() -> Option<RawFd> {
    HANDED_LISTENER.get().copied()
}

// ---- 换程序前停止 accept ----

/// 停止 / 恢复 accept 的开关。
static ACCEPT_PAUSED: std::sync::LazyLock<tokio::sync::watch::Sender<bool>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(false).0);

/// 交接换程序之前停止 accept（`execve` 失败时恢复）：已经 accept 的连接要么在换之前
/// 回完、要么跟着 `execve` 断掉，没 accept 的留在 socket 的队列里，换上来的程序接着收。
pub fn pause_accepting(paused: bool) {
    ACCEPT_PAUSED.send_replace(paused);
}

/// 给 `axum::serve` 的 listener 套一层：[`pause_accepting`] 停着时不 accept。
pub struct Pausable<L>(pub L);

impl<L: axum::serve::Listener> axum::serve::Listener for Pausable<L> {
    type Io = L::Io;
    type Addr = L::Addr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let mut paused = ACCEPT_PAUSED.subscribe();
        loop {
            if *paused.borrow_and_update() {
                let _ = paused.wait_for(|p| !*p).await;
                continue;
            }
            // 等连接的时候停下来：不再拿新的（tokio 的 accept 可以中途放弃，连接还在队列里）。
            tokio::select! {
                biased;
                _ = paused.wait_for(|p| *p) => continue,
                conn = self.0.accept() => return conn,
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.0.local_addr()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_fds_are_ours_only_when_listen_pid_is_us() {
        assert_eq!(systemd_fd(None, None, 42), Ok(None));
        assert_eq!(systemd_fd(Some(""), Some("1"), 42), Ok(None));
        // 从父进程继承来的变量，不是给我们的
        assert_eq!(systemd_fd(Some("41"), Some("1"), 42), Ok(None));
        assert_eq!(systemd_fd(Some("42"), Some("1"), 42), Ok(Some(3)));
        assert_eq!(systemd_fd(Some(" 42 "), Some("1\n"), 42), Ok(Some(3)));
        assert_eq!(systemd_fd(Some("42"), Some("0"), 42), Ok(None));
        assert!(systemd_fd(Some("42"), Some("2"), 42)
            .unwrap_err()
            .contains("exactly one"));
        assert!(systemd_fd(Some("42"), None, 42).is_err());
        assert!(systemd_fd(Some("42"), Some("x"), 42).is_err());
    }

    #[test]
    fn required_reads_the_usual_truthy_values() {
        for v in ["1", "true", "YES", " on "] {
            assert!(required_by(Some(v)), "{v}");
        }
        for v in ["", "0", "off", "no", "2"] {
            assert!(!required_by(Some(v)), "{v}");
        }
        assert!(!required_by(None));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_inherited_unix_socket_serves_as_unix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.sock");
        let std = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let fd = OwnedFd::from(std);
        let raw = fd.as_raw_fd();
        // 先去掉 close-on-exec，看收下以后是不是补上了
        unsafe { libc::fcntl(raw, libc::F_SETFD, 0) };
        let fd = adopt(std::os::fd::IntoRawFd::into_raw_fd(fd)).unwrap();
        assert_ne!(
            unsafe { libc::fcntl(raw, libc::F_GETFD) } & libc::FD_CLOEXEC,
            0
        );
        let listener = ServerListener::from_inherited(fd).unwrap();
        assert!(matches!(listener, ServerListener::Unix(_)));
        assert_eq!(listener.unix_path().as_deref(), Some(path.as_path()));
        assert!(listener.local_addr().is_none());
        // 真的能连上、能 accept
        let ServerListener::Unix(l) = listener else {
            unreachable!()
        };
        let client = tokio::net::UnixStream::connect(&path);
        let (accepted, connected) = tokio::join!(l.accept(), client);
        accepted.unwrap();
        connected.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_inherited_tcp_socket_serves_as_tcp() {
        let std = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = std.local_addr().unwrap();
        let raw = std::os::fd::IntoRawFd::into_raw_fd(std);
        let listener = ServerListener::from_inherited(adopt(raw).unwrap()).unwrap();
        assert!(matches!(listener, ServerListener::Tcp(_)));
        assert_eq!(listener.local_addr(), Some(addr));
        assert!(listener.unix_path().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn not_a_listening_socket_is_refused() {
        // 普通文件
        let file = tempfile::tempfile().unwrap();
        let raw = file.as_raw_fd();
        assert!(adopt(raw).unwrap_err().contains("not a socket"));
        // 还没 listen 的 socket
        let (a, _b) = std::os::unix::net::UnixStream::pair().unwrap();
        assert!(adopt(a.as_raw_fd()).unwrap_err().contains("listen"));
        // 没开着的 fd
        assert!(adopt(987_654).is_err());
    }

    /// 停着时连接排在队列里不被拿走，恢复以后接着拿（交接换程序前停、`execve` 失败时恢复）。
    #[cfg(unix)]
    #[tokio::test]
    async fn a_paused_listener_leaves_connections_queued() {
        use axum::serve::Listener as _;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.sock");
        let mut listener = Pausable(tokio::net::UnixListener::bind(&path).unwrap());

        pause_accepting(true);
        let _queued = tokio::net::UnixStream::connect(&path).await.unwrap();
        let early = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
        assert!(early.is_err(), "停着时不 accept");

        pause_accepting(false);
        let late = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await;
        assert!(late.is_ok(), "恢复以后拿到排着的那条");

        // 正在等连接的时候停下：不再拿新的。
        let accepting = tokio::spawn(async move {
            let got = tokio::time::timeout(Duration::from_millis(300), listener.accept()).await;
            got.is_ok()
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        pause_accepting(true);
        let _second = tokio::net::UnixStream::connect(&path).await.unwrap();
        assert!(!accepting.await.unwrap(), "等着的时候停下也不拿");
        pause_accepting(false);
    }
}
