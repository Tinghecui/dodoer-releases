//! Cowork fork：在设置页里登录、换账户、退出 ccr（中转版 Claude Code）。
//!
//! # 做法
//!
//! 照 [`crate::acp::antigravity_login`]：后端起一个只用来登录的子进程
//! `~/.claude-relay/bin/ccr auth login --claudeai`（管道，不是伪终端），从它的输出里
//! 找出授权链接给页面；用户在自己的浏览器里登录中继、拿到授权码贴回来，后端把授权码
//! 写进子进程的标准输入；子进程自己向中继换令牌、自己写登录文件。
//!
//! # 守的规矩（方案 7.4；每条在下面的测试里有对应）
//!
//! 1. **令牌不经过这里。** 这个模块不读、不写、不备份登录文件，回给页面的只有
//!    `ccr auth status --json` 里的邮箱、组织、套餐三个字段。
//! 2. **授权码只进子进程的标准输入。** 先校验长度和字符（不合格不消耗这次登录），
//!    不进返回值、报错、日志。
//! 3. **给页面的链接一定是 https，主机必须等于 `~/.claude-relay/.relay_url` 里的中继。**
//!    不是就整次作废，链接不给页面。ccr 自己印的是 http，怎么换见 [`page_link`]。
//! 4. **同时只有一个登录**，过期自动作废；取消、过期、停服务都把整棵子进程树收掉。
//!    还没给出链接时请求断了也收掉。授权码交给子进程以后不一样：等它结束的那一段是独立的
//!    任务，请求断了照样做完（[`CcrLogin::finish`]），结果留在状态里（[`CcrAttempt`]）。
//! 5. **子进程的输出只在内存里**（有上限），不写日志、不存盘、不原样回页面；失败只回
//!    固定的分类。
//! 6. **只起 `~/.claude-relay/bin/ccr`**，带 `CLAUDE_CONFIG_DIR=~/.claudr`，并过
//!    [`crate::acp::claude_relay_guard`] 那道检查：别的 Claude 命令碰不到 `.claudr`。
//! 7. 日志只记「开始 / 成功 / 失败（分类）」。
//!
//! # 换账户和开着的会话
//!
//! 开着的 Claude 进程内存里拿着旧账户的令牌，刷新时会把旧账户写回登录文件（没有实测，
//! 照会发生来防；Antigravity 实测如此）。所以开始登录、完成登录、退出登录之前都先看
//! Claude 的连接（[`session_gate`]），分四档：
//!
//! - 正在回复的、停在等用户批准或回答上的：不做，列出来；
//! - 有后台任务在跑的（这一轮说完了、任务还没完）：也不做，列出来。断开会把任务杀掉，
//!   所以不做成「确认后终止」。跑满一小时、侧栏已经不再计数的也算
//!   （`SessionState::background_expired_tasks`）；
//! - 在等自动续跑的（`auto_resume`）：断开以后那条「继续」不会再发，要用户看到这一句再确认；
//! - 真空闲的：调用方确认以后才断开。
//!
//! 谁开的连接都算（自动化、待办任务、委派的子会话）。看和断的那一段只拦 Claude 的新连接
//! （[`ConnectionManager::lock_out_new_claude_connections`]），别的智能体不受影响；同时拿着
//! 每条 Claude 连接的 `prompt_lock`，从看到断之间收不进新消息（[`clear_claude_sessions`]）。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::acp::manager::{AgentConnectionLoad, ConnectionBusy, ConnectionManager};
use crate::acp::types::ConnectionStatus;
use crate::auto_resume::AutoResume;
use crate::models::agent::AgentType;

/// 关掉这个功能的环境变量：`0` / `off` / `false`（出问题时不用回退版本）。
const DISABLE_ENV: &str = "CODEG_CCR_LOGIN";
/// 子进程的输出最多留这么多字节；超过就不再留（照样读走，免得它卡在写上）。
const OUTPUT_MAX: usize = 64 * 1024;
/// 授权链接的长度上限。
const LINK_MAX: usize = 2048;
/// 授权码的长度范围。
const CODE_MIN: usize = 8;
const CODE_MAX: usize = 2048;
/// 页面给自己那一次登录起的编号的长度上限。
const ATTEMPT_MAX: usize = 100;
/// 账户字段的长度上限（邮箱、组织、套餐）。
const FIELD_MAX: usize = 200;
/// `.relay_url` 最多读这么多字节。
const RELAY_FILE_MAX: u64 = 4096;
/// 轮询子进程输出的间隔。
const POLL: Duration = Duration::from_millis(50);
/// 记着最近几次完成登录的结果。
const RECENT_MAX: usize = 8;

/// 各段等多久。
#[derive(Debug, Clone)]
pub struct Limits {
    /// 起来以后多久要给出链接。
    pub link_wait: Duration,
    /// 给出链接以后多久不贴授权码就作废。
    pub ttl: Duration,
    /// 贴了授权码以后等子进程多久。
    pub finish_wait: Duration,
    /// `auth status` 最多等多久。
    pub status_wait: Duration,
    /// `auth logout` 最多等多久。
    pub logout_wait: Duration,
    /// 子进程退出以后，它最后几行输出最多等多久读完（孙进程还占着管道时才会等满）。
    pub drain_wait: Duration,
    /// 断会话之前拿每条连接的 `prompt_lock`，全部加起来最多等多久。
    pub prompt_wait: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            link_wait: Duration::from_secs(10),
            ttl: Duration::from_secs(300),
            finish_wait: Duration::from_secs(60),
            status_wait: Duration::from_secs(15),
            logout_wait: Duration::from_secs(30),
            drain_wait: Duration::from_secs(2),
            prompt_wait: Duration::from_secs(2),
        }
    }
}

/// 链接、授权码、等子进程这几段的期限看的钟。生产上就是真的时间；测试里可以往前拨
/// （`advance`），期限到没到不靠真等。
#[derive(Clone)]
struct Clock {
    #[cfg(test)]
    ahead: Arc<tokio::sync::watch::Sender<Duration>>,
}

#[cfg(not(test))]
impl Clock {
    fn new() -> Self {
        Self {}
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    async fn sleep_until(&self, deadline: Instant) {
        tokio::time::sleep_until(deadline.into()).await;
    }
}

#[cfg(test)]
impl Clock {
    fn new() -> Self {
        Self {
            ahead: Arc::new(tokio::sync::watch::Sender::new(Duration::ZERO)),
        }
    }

    fn now(&self) -> Instant {
        Instant::now() + *self.ahead.borrow()
    }

    #[cfg(all(test, target_os = "linux"))]
    fn advance(&self, by: Duration) {
        self.ahead.send_modify(|ahead| *ahead += by);
    }

    async fn sleep_until(&self, deadline: Instant) {
        let mut ahead = self.ahead.subscribe();
        loop {
            let left = deadline.saturating_duration_since(self.now());
            if left.is_zero() {
                return;
            }
            tokio::select! {
                _ = tokio::time::sleep(left) => {}
                _ = ahead.changed() => {}
            }
        }
    }
}

impl Clock {
    /// `None`：到时间了，`work` 还没完。
    async fn timeout<T>(
        &self,
        wait: Duration,
        work: impl std::future::Future<Output = T>,
    ) -> Option<T> {
        let deadline = self.now() + wait;
        tokio::select! {
            biased;
            done = work => Some(done),
            _ = self.sleep_until(deadline) => None,
        }
    }
}

/// 为什么没成。页面按这个分类写固定的句子，不显示子进程的原话。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CcrLoginError {
    /// 用环境变量关掉了。
    Disabled,
    /// ccr 没装（或者那个文件不是能跑的 ccr）。
    NotInstalled,
    /// 读不出中继地址（`.relay_url` 没有或不是 https 地址）。
    RelayUnknown,
    /// 起不来，或者规定时间内没给出链接。
    NoLink,
    /// 给的链接不是中继的（主机、端口、带了账号密码）。
    BadHost,
    /// 已经有一个登录在进行。
    Busy,
    /// 这次登录过期了。
    Expired,
    /// 没有这次登录（句柄对不上）。
    NotPending,
    /// 授权码的长度或字符不对，或者少了 `#` 那一半；这次登录还在。
    BadCode,
    /// 中继拒绝了（授权码错、过期、账户停用、设备数满）。
    Rejected,
    /// 中继说太频繁了（429）。
    RateLimited,
    /// 连不上中继。
    Unreachable,
    /// 别的原因没成。
    Failed,
    /// 还没给出链接就被取消了（别的窗口点的，或者服务在停）。
    Cancelled,
    /// 有不能断的 Claude 会话：正在回复、在等用户、有后台任务在跑、开着不会自己结束的活。
    SessionsBusy,
    /// 只有空闲的、在等自动续跑的 Claude 会话，要确认以后断开。
    SessionsIdle,
}

impl CcrLoginError {
    fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::NotInstalled => "not_installed",
            Self::RelayUnknown => "relay_unknown",
            Self::NoLink => "no_link",
            Self::BadHost => "bad_host",
            Self::Busy => "busy",
            Self::Expired => "expired",
            Self::NotPending => "not_pending",
            Self::BadCode => "bad_code",
            Self::Rejected => "rejected",
            Self::RateLimited => "rate_limited",
            Self::Cancelled => "cancelled",
            Self::Unreachable => "unreachable",
            Self::Failed => "failed",
            Self::SessionsBusy => "sessions_busy",
            Self::SessionsIdle => "sessions_idle",
        }
    }
}

/// 现在登录的是哪个账户。只有这几个字段出这个模块。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrAccount {
    /// 后端有这个功能，而且没被环境变量关掉。页面看它决定画不画按钮。
    pub supported: bool,
    pub installed: bool,
    pub logged_in: bool,
    /// `auth status` 读出来了。登录成功但读不出时是 `false`，页面写「账户信息暂时取不到」。
    pub account_known: bool,
    pub email: Option<String>,
    pub org_name: Option<String>,
    pub subscription_type: Option<String>,
    /// 有一个登录在进行时（正在起、等授权码、正在完成；别的窗口开的也算），还剩多少秒。
    pub pending_secs: Option<u64>,
    /// 那一个已经把授权码交给子进程了：在等它做完，取消不了。
    pub finishing: bool,
    /// 最近几次完成登录的结果，新的在后。完成的请求断了的页面拿自己的句柄来认。
    pub recent: Vec<CcrAttempt>,
}

/// 一次完成登录的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrAttempt {
    pub handle: String,
    /// 没有：成了。
    pub error: Option<CcrLoginError>,
}

/// 一个 Claude 会话为什么挡着（或者只是空闲）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CcrSessionState {
    /// 正在回复（或正在连接）。
    Replying,
    /// 停在等用户批准、回答、审批计划上。
    Awaiting,
    /// 这一轮说完了，还有会自己跑完的活：后台任务、委派的子会话、智能体自己发起的一轮。
    Background,
    /// 开着不会自己结束的活：远程控制、目标循环、定时任务。要用户自己去停。
    Ongoing,
    /// 上一轮因为服务暂时不可用断了，在等自动续跑（`auto_resume`）。确认以后可以断开，
    /// 断开以后不会自己继续。
    Resuming,
    /// 空闲：确认以后可以断开。
    Idle,
}

/// 挡住这次操作的一个 Claude 会话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrSession {
    pub conversation_id: Option<i32>,
    pub title: Option<String>,
    pub state: CcrSessionState,
    /// 在哪个文件夹里（只有名字，不是路径）。
    pub folder: Option<String>,
    /// 什么时候开的，毫秒。
    pub opened_at: i64,
    /// 点哪里能过去。没有对话记录的（比如自动化刚起的连接）没有。
    pub link: Option<CcrSessionLink>,
}

/// 工作台里打开这个会话要的三样。委派的子会话指向最上面那个会话：侧栏里它在那下面。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrSessionLink {
    pub folder_id: i32,
    pub conversation_id: i32,
    pub agent_type: AgentType,
}

/// 用户在页面上看着名单确认过断开哪几种会话。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CcrConfirmed {
    /// 空闲的。
    pub idle: bool,
    /// 在等自动续跑的。单独一样：名单里没有它的时候点的确认，不算同意断开它。
    pub resuming: bool,
}

/// 开始 / 完成 / 取消 / 退出登录共用的应答。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrLoginReply {
    pub ok: bool,
    pub error: Option<CcrLoginError>,
    /// 这次登录的句柄（完成、取消时带回来）。
    pub handle: Option<String>,
    /// 校验过的授权链接。
    pub auth_url: Option<String>,
    /// 这次（或挡住我们的那次）登录还剩多少秒。
    pub expires_in_secs: Option<u64>,
    /// 子进程没给链接就退出时的退出码（诊断用；不带输出原文）。
    pub exit_code: Option<i32>,
    /// 挡住这次操作的会话。
    pub sessions: Vec<CcrSession>,
    /// 成功以后的账户。
    pub account: Option<CcrAccount>,
}

impl CcrLoginReply {
    fn err(error: CcrLoginError) -> Self {
        Self {
            error: Some(error),
            ..Self::default()
        }
    }
}

/// ccr 在哪个家目录里。生产上是当前用户的家目录，测试里是临时目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CcrHome {
    home: PathBuf,
}

/// 中继的主机和端口（从 `.relay_url` 读）。
#[derive(Debug, Clone, PartialEq, Eq)]
struct RelayOrigin {
    host: String,
    port: u16,
}

impl CcrHome {
    pub fn current() -> Self {
        Self::at(dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
    }

    pub fn at(home: PathBuf) -> Self {
        Self { home }
    }

    /// 唯一会被这个模块启动的程序。
    fn launcher(&self) -> PathBuf {
        self.home.join(".claude-relay").join("bin").join("ccr")
    }

    fn config_dir(&self) -> PathBuf {
        self.home.join(".claudr")
    }

    fn installed(&self) -> bool {
        is_executable_file(&self.launcher())
    }

    /// 同一道防误用检查：配置目录是 `.claudr` 时，程序必须是存在的 ccr。
    fn launch_allowed(&self) -> bool {
        let env = vec![
            (
                "CLAUDE_CODE_EXECUTABLE".to_string(),
                self.launcher().to_string_lossy().to_string(),
            ),
            (
                "CLAUDE_CONFIG_DIR".to_string(),
                self.config_dir().to_string_lossy().to_string(),
            ),
        ];
        self.installed()
            && crate::acp::claude_relay_guard::launch_refusal(AgentType::ClaudeCode, &env).is_none()
    }

    fn relay_origin(&self) -> Option<RelayOrigin> {
        use std::io::Read;
        let file = std::fs::File::open(self.home.join(".claude-relay").join(".relay_url")).ok()?;
        let mut text = String::new();
        file.take(RELAY_FILE_MAX).read_to_string(&mut text).ok()?;
        let url = url::Url::parse(text.trim()).ok()?;
        if url.scheme() != "https" {
            return None;
        }
        Some(RelayOrigin {
            host: url.host_str()?.to_ascii_lowercase(),
            port: url.port_or_known_default()?,
        })
    }

    /// `ccr <args>`：程序和环境只在这里定。
    fn command(&self, args: &[&str]) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(self.launcher());
        cmd.args(args)
            .env("HOME", &self.home)
            .env("CLAUDE_CONFIG_DIR", self.config_dir())
            .kill_on_drop(true);
        // 服务器上没有浏览器；有的话也由页面上的「打开」来开，不让子进程自己开
        if let Some(noop) = noop_browser() {
            cmd.env("BROWSER", noop);
        }
        // 自成一个进程组：收的时候连孤儿一起收
        #[cfg(unix)]
        cmd.process_group(0);
        cmd
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

fn noop_browser() -> Option<&'static str> {
    #[cfg(unix)]
    {
        ["/usr/bin/true", "/bin/true"]
            .into_iter()
            .find(|candidate| Path::new(candidate).exists())
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn enabled_from(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "off" | "false")
    )
}

fn enabled() -> bool {
    enabled_from(std::env::var(DISABLE_ENV).ok().as_deref())
}

// ───────────────────────── 子进程的输出 ─────────────────────────

/// 子进程两路输出的内存副本，有总上限。只在这个模块里看。
#[derive(Default)]
struct Capture {
    inner: StdMutex<CaptureBuf>,
}

#[derive(Default)]
struct CaptureBuf {
    streams: [Vec<u8>; 2],
    overflow: bool,
}

impl Capture {
    fn push(&self, stream: usize, bytes: &[u8]) {
        let mut buf = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let used = buf.streams[0].len() + buf.streams[1].len();
        let room = OUTPUT_MAX.saturating_sub(used);
        if bytes.len() > room {
            buf.overflow = true;
        }
        let keep = bytes.len().min(room);
        buf.streams[stream].extend_from_slice(&bytes[..keep]);
    }

    fn overflowed(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .overflow
    }

    /// 每一路现在有多少字节（完成登录时记下来，之后只看新出来的）。
    fn marks(&self) -> [usize; 2] {
        let buf = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        [buf.streams[0].len(), buf.streams[1].len()]
    }

    /// 去掉控制字符以后的文字，每一路从 `from` 往后。
    fn text_after(&self, from: [usize; 2]) -> [String; 2] {
        let buf = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        [0, 1].map(|i| {
            let start = from[i].min(buf.streams[i].len());
            strip_controls(&String::from_utf8_lossy(&buf.streams[i][start..]))
        })
    }
}

/// 一直读到对方关掉。超过上限的不留，但照样读走。
async fn pump<R: AsyncRead + Unpin>(mut reader: R, stream: usize, capture: Arc<Capture>) {
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(n) => capture.push(stream, &chunk[..n]),
        }
    }
}

/// 读子进程两路输出的任务。
struct Readers([tokio::task::JoinHandle<()>; 2]);

impl Readers {
    /// 子进程退出以后等它们读完：最后几行里有为什么没成。孙进程还占着管道时读不到头，
    /// 所以有上限。
    async fn drain(&mut self, wait: Duration) {
        let [stdout, stderr] = &mut self.0;
        let _ = tokio::time::timeout(wait, async {
            let _ = stdout.await;
            let _ = stderr.await;
        })
        .await;
    }
}

/// 去掉终端转义序列；别的控制字符换成空格（当分隔，不让两段拼成一个地址）。
fn strip_controls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek().copied() {
                // CSI：到 0x40–0x7e 的结束字节为止
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&next) {
                            break;
                        }
                    }
                }
                // OSC：到 BEL 或 ESC \ 为止
                Some(']') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\u{07}' {
                            break;
                        }
                        if next == '\u{1b}' {
                            if chars.peek() == Some(&'\\') {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else if c == '\n' || c == '\r' {
            out.push('\n');
        } else if c.is_control() {
            out.push(' ');
        } else {
            out.push(c);
        }
    }
    out
}

/// 输出里的第一个地址：已经写完整的（后面跟着空白）才算。
fn first_url(text: &str) -> Option<&str> {
    let start = match (text.find("https://"), text.find("http://")) {
        (Some(a), Some(b)) => a.min(b),
        (a, b) => a.or(b)?,
    };
    let rest = &text[start..];
    let end = rest.find(char::is_whitespace)?;
    Some(&rest[..end])
}

/// ccr 印的链接里能给页面的那一条；`None`：不能给。
///
/// 主机要等于中继，不带用户名密码，长度和字符正常。解析器认过以后按原文再对一遍：协议后面
/// 就是中继主机，再往后只能是这个协议的端口、`/`、`?`、`#` 或者没有了。解析器会替人改的写法
/// （`\@`、三个斜杠、`%2e`、`:0443`）换一个解析器可能读成别的主机，不给。
///
/// 给出去的一定是 https：
/// - 印的就是 https：端口也要等于中继，原样给；
/// - 印的是 http：真的 ccr 在 https 的中继上印的就是它，中继会转到同路径的 https。中继用 https
///   的默认端口、链接没写端口（或写的 80）时把开头换成 https，路径和参数一个字节不改。写明的
///   `:80` 要去掉，不然成了去 80 端口找 https。
fn page_link(link: &str, relay: &RelayOrigin) -> Option<String> {
    if !link.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let url = url::Url::parse(link).ok()?;
    let on_relay = url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case(&relay.host));
    if !on_relay || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let (rest, port, secure) = match url.scheme() {
        "https" if url.port_or_known_default() == Some(relay.port) => {
            (link.strip_prefix("https://")?, relay.port, true)
        }
        "http" if relay.port == 443 => (link.strip_prefix("http://")?, 80, false),
        _ => return None,
    };
    let (origin, path) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let host = origin.strip_suffix(&format!(":{port}")).unwrap_or(origin);
    if !host.eq_ignore_ascii_case(&relay.host) {
        return None;
    }
    let page = if secure {
        link.to_string()
    } else {
        format!("https://{host}{path}")
    };
    (page.len() <= LINK_MAX).then_some(page)
}

enum LinkScan {
    Waiting,
    Found(String),
    Wrong,
}

fn scan_link(capture: &Capture, relay: &RelayOrigin) -> LinkScan {
    for text in capture.text_after([0, 0]) {
        if let Some(link) = first_url(&text) {
            return page_link(link, relay).map_or(LinkScan::Wrong, LinkScan::Found);
        }
    }
    LinkScan::Waiting
}

/// 授权码：长度在范围内，只有字母数字和这几个符号，前两段（用 `#` 分）都不空。
///
/// 最后一条照 ccr 自己的：少了 `#` 那一半它不认，但也不退出，说一句「不像完整的授权码」接着
/// 等，交过去就要等到超时。
fn valid_code(code: &str) -> bool {
    let code = code.trim();
    let mut parts = code.split('#');
    let whole = (0..2).all(|_| parts.next().is_some_and(|part| !part.is_empty()));
    whole
        && (CODE_MIN..=CODE_MAX).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~#+/=%".contains(&b))
}

/// 子进程退出码非 0 时，从它后来的输出里分个类。只做包含判断，输出本身不出这个函数。
fn classify_failure(output: &[String; 2]) -> CcrLoginError {
    let text = format!("{}\n{}", output[0], output[1]).to_ascii_lowercase();
    // 连不上、超时、证书不对。每一条都是一个具体的报错，不拿「network」这样的泛词判断
    const OFFLINE: [&str; 22] = [
        "enotfound",
        "econnrefused",
        "econnreset",
        "econnaborted",
        "etimedout",
        "ehostunreach",
        "enetunreach",
        "eai_again",
        "getaddrinfo",
        "socket hang up",
        "unable to connect",
        "network error",
        "network is unreachable",
        "timed out",
        "timeout",
        "certificate",
        "cert_",
        "self signed",
        "self-signed",
        "unable_to_verify",
        "status code 5",
        "fetch failed",
    ];
    // 顺序有讲究：中继明说授权码不行的排最前（那句话里常带着 timeout、expired 之类的词；
    // ccr 收到 invalid_grant 时印的是自己的一句话，里面没有这个词）；然后是限流；4xx 排在 5xx
    // 和连不上前面（重试几次以后被明确拒绝的，说拒绝）
    if text.contains("invalid_grant") || text.contains("code wasn't accepted") {
        CcrLoginError::Rejected
    } else if text.contains("status code 429") || text.contains("too many requests") {
        CcrLoginError::RateLimited
    } else if text.contains("status code 4") {
        CcrLoginError::Rejected
    } else if OFFLINE.iter().any(|needle| text.contains(needle)) {
        CcrLoginError::Unreachable
    } else {
        CcrLoginError::Failed
    }
}

// ───────────────────────── 子进程的收尾 ─────────────────────────

/// 整棵树一起收的子进程：正常收尾走 [`reap`]，持有它的 future 被丢掉时由 `Drop` 兜底。
#[derive(Debug)]
struct HelperChild {
    child: Option<tokio::process::Child>,
    /// 起来时的 pid，也是它那个进程组的号。
    pid: Option<u32>,
}

impl HelperChild {
    fn new(child: tokio::process::Child) -> Self {
        let pid = child.id();
        Self {
            child: Some(child),
            pid,
        }
    }
}

impl Drop for HelperChild {
    fn drop(&mut self) {
        let Some(child) = self.child.take() else {
            return;
        };
        let Some(pid) = self.pid else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            // 没有运行时（进程在退出）：当场把整棵树收掉。先照树收，领头的还在时才看得到
            // 离开了进程组的子孙；再对整组补一次
            let config = kill_tree::Config {
                signal: "SIGKILL".to_string(),
                ..Default::default()
            };
            let _ = crate::process_tree::blocking::kill_tree_with_config(pid, &config);
            signal_group(pid, true);
            return;
        };
        signal_group(pid, true);
        handle.spawn(async move {
            let mut child = child;
            kill_tree(pid, "SIGKILL").await;
            let _ = child.wait().await;
        });
    }
}

#[cfg(unix)]
fn signal_group(pgid: u32, kill: bool) {
    let signal = if kill { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: `killpg` 只收两个整数。这个组是 `process_group(0)` 给这次启动单开的，
    // 组号是领头进程的 pid；我们还没 wait 它时这个号不会被别人用。
    unsafe {
        libc::killpg(pgid as libc::pid_t, signal);
    }
}

#[cfg(not(unix))]
fn signal_group(_pgid: u32, _kill: bool) {}

async fn kill_tree(pid: u32, signal: &str) {
    let config = kill_tree::Config {
        signal: signal.to_string(),
        ..Default::default()
    };
    let _ = crate::process_tree::tokio::kill_tree_with_config(pid, &config).await;
}

/// 收掉整棵子进程树：先关标准输入，再 TERM，再 KILL，每一步都有上限。
async fn reap(mut helper: HelperChild, stdin: Option<tokio::process::ChildStdin>) {
    drop(stdin);
    let pid = helper.pid;
    if let (Some(child), Some(pid)) = (helper.child.as_mut(), pid) {
        let mut exited = tokio::time::timeout(Duration::from_millis(300), child.wait())
            .await
            .is_ok();
        if !exited {
            signal_group(pid, false);
            kill_tree(pid, "SIGTERM").await;
            exited = tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .is_ok();
        }
        // 领头的走了以后组里还可能有剩下的：再对整组发一次 KILL
        signal_group(pid, true);
        if !exited {
            kill_tree(pid, "SIGKILL").await;
            exited = tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .is_ok();
        }
        if !exited {
            tracing::warn!("[ccr-login] helper did not confirm exit within the kill budget");
        }
    }
    // 最后才解除 Drop 的兜底：上面每一步都能被取消
    drop(helper.child.take());
}

// ───────────────────────── 唯一的那一个登录 ─────────────────────────

struct Pending {
    handle: String,
    /// 开这一次的页面自己起的编号（没带就没有）。
    attempt: Option<String>,
    home: CcrHome,
    child: HelperChild,
    stdin: tokio::process::ChildStdin,
    capture: Arc<Capture>,
    readers: Readers,
    started: Instant,
}

impl Pending {
    fn remaining(&self, now: Instant, ttl: Duration) -> Duration {
        ttl.saturating_sub(now.saturating_duration_since(self.started))
    }

    async fn kill(self) {
        reap(self.child, Some(self.stdin)).await;
    }
}

#[derive(Default)]
enum SlotState {
    #[default]
    Idle,
    /// 正在起子进程、等它给出链接。`pid`：起来以后登记的进程号（也是进程组号），停服务时
    /// 照它收。`cancelled`：这时候有人点了取消，起好就立刻收掉。
    /// `attempt`：开这一次的页面自己起的编号。
    Starting {
        since: Instant,
        pid: Option<u32>,
        cancelled: bool,
        attempt: Option<String>,
    },
    /// 链接给出去了，等授权码。
    Waiting(Box<Pending>),
    /// 授权码交给子进程了，等它写完登录文件。`pid` 同上，子进程退出以后清掉。
    Finishing { since: Instant, pid: Option<u32> },
}

#[derive(Default)]
struct Slot {
    generation: u64,
    state: SlotState,
    /// 最近一次过期作废的句柄：再拿它来完成时说「过期了」而不是「没有这次登录」。
    expired: Option<String>,
    /// 最近几次完成登录的结果。
    recent: VecDeque<CcrAttempt>,
    /// 服务在停：不再起新的。
    closed: bool,
}

type SharedSlot = Arc<StdMutex<Slot>>;

fn lock(slot: &SharedSlot) -> std::sync::MutexGuard<'_, Slot> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}

/// 占着「正在起」或「正在完成」的人。它的 future 被丢掉时把位置还回去，
/// 不然一个断开的请求会把登录永远卡在「另一个窗口正在登录」。
struct Claim {
    slot: SharedSlot,
    generation: u64,
}

impl Claim {
    /// 完成登录有结果了：记下结果和还位置在同一次加锁里，状态里不会有「既没在完成、
    /// 又没有结果」的一刻。
    fn settle(self, handle: String, error: Option<CcrLoginError>) {
        let mut slot = lock(&self.slot);
        slot.recent.push_back(CcrAttempt { handle, error });
        while slot.recent.len() > RECENT_MAX {
            slot.recent.pop_front();
        }
        self.release(&mut slot);
        // 先放锁：`self` 在这个函数结束时丢掉，`Drop` 里还要拿一次
        drop(slot);
    }

    fn release(&self, slot: &mut Slot) {
        if slot.generation == self.generation
            && matches!(
                slot.state,
                SlotState::Starting { .. } | SlotState::Finishing { .. }
            )
        {
            slot.state = SlotState::Idle;
        }
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut slot = lock(&self.slot);
        self.release(&mut slot);
    }
}

/// 取消哪一次。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelTarget<'a> {
    /// 现在这一次，不管是哪个窗口开的（这个服务只有本人能连）：用户点了「取消那一次」，
    /// 退出登录之前也是它。
    Current,
    /// 等着授权码的、句柄是这个的那一次。
    Handle(&'a str),
    /// 页面自己起的编号是这个的那一次（还没给出链接的也算）。别的窗口开的对不上，不动。
    Attempt(&'a str),
}

impl<'a> CancelTarget<'a> {
    /// 接口收到的三个字段：恰好给了一个才算数。一个都没给、给了两个、`current` 不是 `true`
    /// 都回 `None`，接口报错、什么都不取消：少写一个字段不会变成「取消现在这一次」。
    /// 给了但对不上谁的句柄、编号（包括空的、不合规矩的）照样算数，只是谁也不会被取消。
    pub fn from_fields(
        handle: Option<&'a str>,
        attempt: Option<&'a str>,
        current: Option<bool>,
    ) -> Option<Self> {
        match (handle, attempt, current) {
            (Some(handle), None, None) => Some(Self::Handle(handle)),
            (None, Some(attempt), None) => Some(Self::Attempt(attempt)),
            (None, None, Some(true)) => Some(Self::Current),
            _ => None,
        }
    }
}

/// 取消的请求没说清楚是哪一次。
pub(crate) const CANCEL_WHICH: &str =
    "say which login to cancel: exactly one of handle, attempt, or current: true";

/// 页面起的编号：不长、只有字母数字和连字符。
fn valid_attempt(id: &str) -> bool {
    (8..=ATTEMPT_MAX).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 登录的全部状态。生产上只有 [`global`] 那一个；测试各用各的。克隆出来的还是同一个登录。
#[derive(Clone)]
pub struct CcrLogin {
    slot: SharedSlot,
    limits: Limits,
    clock: Clock,
}

/// 这个进程里唯一的那一个。
pub fn global() -> &'static CcrLogin {
    static LOGIN: OnceLock<CcrLogin> = OnceLock::new();
    LOGIN.get_or_init(|| CcrLogin::new(Limits::default()))
}

enum FinishStep {
    Reply(Box<CcrLoginReply>),
    Expired(Box<Pending>),
    Go(Box<Pending>, u64),
}

impl CcrLogin {
    pub fn new(limits: Limits) -> Self {
        Self {
            slot: Arc::new(StdMutex::new(Slot::default())),
            limits,
            clock: Clock::new(),
        }
    }

    /// 占着位置的那一个还剩多少时间；没人占、或者它早该完了，是零。
    fn time_left(&self, state: &SlotState) -> Duration {
        let now = self.clock.now();
        let (since, limit) = match state {
            SlotState::Idle => return Duration::ZERO,
            SlotState::Waiting(pending) => return pending.remaining(now, self.limits.ttl),
            SlotState::Starting { since, .. } => {
                (*since, self.limits.link_wait + Duration::from_secs(5))
            }
            SlotState::Finishing { since, .. } => {
                (*since, self.limits.finish_wait + Duration::from_secs(10))
            }
        };
        limit.saturating_sub(now.saturating_duration_since(since))
    }

    /// 有一个登录在进行时，它还剩多少秒。
    fn busy_secs(&self) -> Option<u64> {
        self.busy_secs_in(&lock(&self.slot))
    }

    fn busy_secs_in(&self, slot: &Slot) -> Option<u64> {
        let left = self.time_left(&slot.state);
        (!left.is_zero()).then(|| left.as_secs().max(1))
    }

    /// 不起子进程就能知道的拒绝理由：关掉了、没装、读不出中继、已经有一个在进行。
    pub fn precheck(&self, home: &CcrHome) -> Option<CcrLoginReply> {
        if !enabled() {
            return Some(CcrLoginReply::err(CcrLoginError::Disabled));
        }
        if !home.launch_allowed() {
            return Some(CcrLoginReply::err(CcrLoginError::NotInstalled));
        }
        if home.relay_origin().is_none() {
            return Some(CcrLoginReply::err(CcrLoginError::RelayUnknown));
        }
        self.busy_secs().map(|secs| CcrLoginReply {
            expires_in_secs: Some(secs),
            ..CcrLoginReply::err(CcrLoginError::Busy)
        })
    }

    /// 起 `ccr auth login`，等它给出链接。
    pub async fn start(&self, home: &CcrHome) -> CcrLoginReply {
        self.start_as(home, None).await
    }

    /// `attempt`：页面给这一次起的编号。页面在关、还没拿到句柄时，凭它取消自己的这一次
    /// （[`CancelTarget::Attempt`]）。形状不对的当没带。
    pub async fn start_as(&self, home: &CcrHome, attempt: Option<&str>) -> CcrLoginReply {
        let attempt = attempt
            .filter(|id| valid_attempt(id))
            .map(|id| id.to_string());
        if let Some(refused) = self.precheck(home) {
            return refused;
        }
        let Some(relay) = home.relay_origin() else {
            return CcrLoginReply::err(CcrLoginError::RelayUnknown);
        };

        // 占位。上面看过没人在用；这里再看一次，两次之间进来的另一个请求让它。
        let (generation, stale) = {
            let mut slot = lock(&self.slot);
            let busy = !self.time_left(&slot.state).is_zero();
            if slot.closed {
                return CcrLoginReply::err(CcrLoginError::Disabled);
            }
            if busy {
                drop(slot);
                return CcrLoginReply {
                    expires_in_secs: self.busy_secs(),
                    ..CcrLoginReply::err(CcrLoginError::Busy)
                };
            }
            slot.generation += 1;
            let old = std::mem::replace(
                &mut slot.state,
                SlotState::Starting {
                    since: self.clock.now(),
                    pid: None,
                    cancelled: false,
                    attempt: attempt.clone(),
                },
            );
            (slot.generation, old)
        };
        let claim = Claim {
            slot: Arc::clone(&self.slot),
            generation,
        };
        if let SlotState::Waiting(old) = stale {
            old.kill().await;
        }

        tracing::info!("[ccr-login] login started");
        let mut command = home.command(&["auth", "login", "--claudeai"]);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => return self.start_failed(CcrLoginError::NoLink, None),
        };
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            reap(HelperChild::new(child), None).await;
            return self.start_failed(CcrLoginError::NoLink, None);
        };
        let mut helper = HelperChild::new(child);
        // 登记进程号。这之前有人取消了、或者服务在停：起好就收掉
        if !self.note_started(generation, helper.pid) {
            reap(helper, Some(stdin)).await;
            return self.start_failed(CcrLoginError::Cancelled, None);
        }
        let capture = Arc::new(Capture::default());
        let mut readers = Readers([
            tokio::spawn(pump(stdout, 0, Arc::clone(&capture))),
            tokio::spawn(pump(stderr, 1, Arc::clone(&capture))),
        ]);

        let deadline = self.clock.now() + self.limits.link_wait;
        let mut exit_code = None;
        let found = loop {
            if self.start_cancelled(generation) {
                break Err(CcrLoginError::Cancelled);
            }
            match scan_link(&capture, &relay) {
                LinkScan::Found(link) => break Ok(link),
                LinkScan::Wrong => break Err(CcrLoginError::BadHost),
                LinkScan::Waiting => {}
            }
            if capture.overflowed() {
                break Err(CcrLoginError::NoLink);
            }
            let exited = helper
                .child
                .as_mut()
                .and_then(|child| child.try_wait().ok().flatten());
            if let Some(status) = exited {
                self.forget_pid(generation);
                // 退出以后管道里可能还有没读完的：读完再看一眼
                readers.drain(self.limits.drain_wait).await;
                break match scan_link(&capture, &relay) {
                    LinkScan::Wrong => Err(CcrLoginError::BadHost),
                    _ => {
                        exit_code = status.code();
                        Err(CcrLoginError::NoLink)
                    }
                };
            }
            if self.clock.now() >= deadline {
                break Err(CcrLoginError::NoLink);
            }
            tokio::time::sleep(POLL).await;
        };

        let link = match found {
            Ok(link) => link,
            Err(kind) => {
                reap(helper, Some(stdin)).await;
                return self.start_failed(kind, exit_code);
            }
        };

        let handle = uuid::Uuid::new_v4().to_string();
        let pending = Box::new(Pending {
            handle: handle.clone(),
            attempt,
            home: home.clone(),
            child: helper,
            stdin,
            capture,
            readers,
            started: self.clock.now(),
        });
        // 交给 Waiting 的那一刻再看一次：上一次轮询以后才来的取消、停服务也算
        let displaced = {
            let mut slot = lock(&self.slot);
            let refused = if slot.generation != generation {
                Some(CcrLoginError::Busy)
            } else if slot.closed
                || !matches!(
                    slot.state,
                    SlotState::Starting {
                        cancelled: false,
                        ..
                    }
                )
            {
                Some(CcrLoginError::Cancelled)
            } else {
                None
            };
            match refused {
                None => {
                    slot.state = SlotState::Waiting(pending);
                    slot.expired = None;
                    None
                }
                Some(kind) => Some((pending, kind)),
            }
        };
        if let Some((pending, kind)) = displaced {
            pending.kill().await;
            // 收完才还位置：这之前别人进不来
            drop(claim);
            if kind == CcrLoginError::Cancelled {
                return self.start_failed(kind, None);
            }
            return CcrLoginReply {
                expires_in_secs: self.busy_secs(),
                ..CcrLoginReply::err(CcrLoginError::Busy)
            };
        }
        // 位置已经交给 Waiting：Claim 的 Drop 不会动它
        drop(claim);
        self.arm_expiry(handle.clone());
        CcrLoginReply {
            ok: true,
            handle: Some(handle),
            auth_url: Some(link),
            expires_in_secs: Some(self.limits.ttl.as_secs()),
            ..CcrLoginReply::default()
        }
    }

    /// 把子进程的号登记到「正在起」上。回 `false`：这一次已经被取消，或者服务在停。
    fn note_started(&self, generation: u64, pid: Option<u32>) -> bool {
        let mut slot = lock(&self.slot);
        if slot.generation != generation || slot.closed {
            return false;
        }
        match &mut slot.state {
            SlotState::Starting {
                pid: cell,
                cancelled,
                ..
            } => {
                *cell = pid;
                !*cancelled
            }
            _ => false,
        }
    }

    /// 「正在起」的这一次是不是被取消了（或者服务在停、位置不是它的了）。
    fn start_cancelled(&self, generation: u64) -> bool {
        let slot = lock(&self.slot);
        slot.closed
            || slot.generation != generation
            || !matches!(
                slot.state,
                SlotState::Starting {
                    cancelled: false,
                    ..
                }
            )
    }

    /// 子进程退出了：把登记的进程号清掉，这个号之后可能是别人的。
    fn forget_pid(&self, generation: u64) {
        let mut slot = lock(&self.slot);
        if slot.generation != generation {
            return;
        }
        if let SlotState::Starting { pid, .. } | SlotState::Finishing { pid, .. } = &mut slot.state
        {
            *pid = None;
        }
    }

    fn start_failed(&self, kind: CcrLoginError, exit_code: Option<i32>) -> CcrLoginReply {
        tracing::info!("[ccr-login] login failed ({})", kind.as_str());
        CcrLoginReply {
            exit_code,
            ..CcrLoginReply::err(kind)
        }
    }

    /// 到时间还没贴授权码：收掉子进程，记下是过期的。
    fn arm_expiry(&self, handle: String) {
        let slot = Arc::clone(&self.slot);
        let clock = self.clock.clone();
        // 现在就定下来：任务可能过一会儿才轮到跑
        let deadline = clock.now() + self.limits.ttl;
        tokio::spawn(async move {
            clock.sleep_until(deadline).await;
            let expired = {
                let mut slot = lock(&slot);
                match &slot.state {
                    SlotState::Waiting(pending) if pending.handle == handle => {
                        slot.expired = Some(handle);
                        match std::mem::take(&mut slot.state) {
                            SlotState::Waiting(pending) => Some(pending),
                            _ => None,
                        }
                    }
                    _ => None,
                }
            };
            if let Some(pending) = expired {
                tracing::info!("[ccr-login] login failed (expired)");
                pending.kill().await;
            }
        });
    }

    /// 不消耗这次登录就能知道的拒绝理由（句柄对不上、过期了、授权码格式不对）。
    pub fn check_finish(&self, handle: &str, code: &str) -> Option<CcrLoginReply> {
        let slot = lock(&self.slot);
        match &slot.state {
            SlotState::Waiting(pending) if pending.handle == handle => {
                let left = pending.remaining(self.clock.now(), self.limits.ttl);
                if left.is_zero() {
                    None
                } else if !valid_code(code) {
                    Some(CcrLoginReply {
                        handle: Some(handle.to_string()),
                        expires_in_secs: Some(left.as_secs().max(1)),
                        ..CcrLoginReply::err(CcrLoginError::BadCode)
                    })
                } else {
                    None
                }
            }
            _ if slot.expired.as_deref() == Some(handle) => {
                Some(CcrLoginReply::err(CcrLoginError::Expired))
            }
            _ => Some(CcrLoginReply::err(CcrLoginError::NotPending)),
        }
    }

    /// 把授权码交给子进程，等它退出。
    ///
    /// 交出去以后收不回来，所以从交出去到它结束是一个独立的任务：页面关了、请求断了（这个
    /// future 被丢掉），任务照样做完，结果记进状态（[`CcrAttempt`]）。到时间、停服务照旧把
    /// 整棵子进程树收掉。`keep`：任务做完才放开的东西（拦着 Claude 新连接的锁）。
    pub async fn finish<K: Send + 'static>(
        &self,
        handle: &str,
        code: &str,
        keep: K,
    ) -> CcrLoginReply {
        let step = {
            let mut slot = lock(&self.slot);
            let (matches, stale) = match &slot.state {
                SlotState::Waiting(pending) if pending.handle == handle => {
                    let left = pending.remaining(self.clock.now(), self.limits.ttl);
                    (true, left.is_zero())
                }
                _ => (false, false),
            };
            if !matches {
                let kind = if slot.expired.as_deref() == Some(handle) {
                    CcrLoginError::Expired
                } else {
                    CcrLoginError::NotPending
                };
                FinishStep::Reply(Box::new(CcrLoginReply::err(kind)))
            } else if stale {
                slot.expired = Some(handle.to_string());
                match std::mem::take(&mut slot.state) {
                    SlotState::Waiting(pending) => FinishStep::Expired(pending),
                    _ => FinishStep::Reply(Box::new(CcrLoginReply::err(CcrLoginError::Expired))),
                }
            } else if !valid_code(code) {
                // 不合格的授权码不消耗这次登录
                let left = match &slot.state {
                    SlotState::Waiting(pending) => {
                        pending.remaining(self.clock.now(), self.limits.ttl)
                    }
                    _ => Duration::ZERO,
                };
                FinishStep::Reply(Box::new(CcrLoginReply {
                    handle: Some(handle.to_string()),
                    expires_in_secs: Some(left.as_secs().max(1)),
                    ..CcrLoginReply::err(CcrLoginError::BadCode)
                }))
            } else {
                let generation = slot.generation;
                let pid = match &slot.state {
                    SlotState::Waiting(pending) => pending.child.pid,
                    _ => None,
                };
                match std::mem::replace(
                    &mut slot.state,
                    SlotState::Finishing {
                        since: self.clock.now(),
                        pid,
                    },
                ) {
                    SlotState::Waiting(pending) => FinishStep::Go(pending, generation),
                    _ => FinishStep::Reply(Box::new(CcrLoginReply::err(CcrLoginError::NotPending))),
                }
            }
        };
        let (pending, generation) = match step {
            FinishStep::Reply(reply) => return *reply,
            FinishStep::Expired(pending) => {
                tracing::info!("[ccr-login] login failed (expired)");
                pending.kill().await;
                return CcrLoginReply::err(CcrLoginError::Expired);
            }
            FinishStep::Go(pending, generation) => (pending, generation),
        };
        let claim = Claim {
            slot: Arc::clone(&self.slot),
            generation,
        };
        // 从改成「正在完成」到这里没有 await：不会有「改了状态、任务却没起来」的时候
        let login = self.clone();
        let code = code.trim().to_string();
        let task = tokio::spawn(async move {
            let reply = login.complete(*pending, claim, &code).await;
            drop(keep);
            reply
        });
        match task.await {
            Ok(reply) => reply,
            // 任务崩了（位置由 `Claim` 还回去，子进程由 `HelperChild` 收）
            Err(_) => CcrLoginReply::err(CcrLoginError::Failed),
        }
    }

    /// 独立任务里做的那一段：写授权码、等子进程退出、收尾、记结果。
    async fn complete(&self, pending: Pending, claim: Claim, code: &str) -> CcrLoginReply {
        let generation = claim.generation;
        let Pending {
            handle,
            home,
            child: mut helper,
            mut stdin,
            capture,
            mut readers,
            ..
        } = pending;

        let marks = capture.marks();
        let wrote = async {
            stdin.write_all(code.as_bytes()).await?;
            stdin.write_all(b"\n").await?;
            stdin.flush().await
        }
        .await;
        // `Err(())`：到时间子进程还没退出
        let status = match (wrote, helper.child.as_mut()) {
            (Ok(()), Some(child)) => {
                match self
                    .clock
                    .timeout(self.limits.finish_wait, child.wait())
                    .await
                {
                    Some(done) => {
                        self.forget_pid(generation);
                        Ok(done.ok())
                    }
                    None => Err(()),
                }
            }
            _ => Ok(None),
        };
        let failure = match status {
            Ok(Some(status)) if status.success() => None,
            Ok(Some(_)) => {
                // 让读输出的任务把最后几行读完
                readers.drain(self.limits.drain_wait).await;
                Some(classify_failure(&capture.text_after(marks)))
            }
            Ok(None) => Some(CcrLoginError::Failed),
            // 等中继等到超时
            Err(()) => Some(CcrLoginError::Unreachable),
        };
        reap(helper, Some(stdin)).await;
        claim.settle(handle, failure);

        match failure {
            Some(kind) => {
                tracing::info!("[ccr-login] login failed ({})", kind.as_str());
                CcrLoginReply::err(kind)
            }
            None => {
                tracing::info!("[ccr-login] login succeeded");
                CcrLoginReply {
                    ok: true,
                    account: Some(self.account(&home).await),
                    ..CcrLoginReply::default()
                }
            }
        }
    }

    /// 取消。等授权码的当场收掉；正在起的登记下来，起好就立刻收掉。已经把授权码交出去的
    /// 收不回来，回 `false`；对不上的（句柄、编号不是现在这一次的）也回 `false`，什么都不动。
    pub async fn cancel(&self, target: CancelTarget<'_>) -> bool {
        let pending = {
            let mut slot = lock(&self.slot);
            let hit = match (&slot.state, target) {
                (SlotState::Waiting(_) | SlotState::Starting { .. }, CancelTarget::Current) => true,
                (SlotState::Waiting(pending), CancelTarget::Handle(handle)) => {
                    pending.handle == handle
                }
                (SlotState::Waiting(pending), CancelTarget::Attempt(id)) => {
                    pending.attempt.as_deref() == Some(id)
                }
                (SlotState::Starting { attempt, .. }, CancelTarget::Attempt(id)) => {
                    attempt.as_deref() == Some(id)
                }
                // 正在起的还没有句柄；正在完成的收不回来
                _ => false,
            };
            if !hit {
                return false;
            }
            if let SlotState::Starting { cancelled, .. } = &mut slot.state {
                *cancelled = true;
                None
            } else {
                match std::mem::take(&mut slot.state) {
                    SlotState::Waiting(pending) => Some(pending),
                    _ => return false,
                }
            }
        };
        tracing::info!("[ccr-login] login cancelled");
        if let Some(pending) = pending {
            pending.kill().await;
        }
        true
    }

    /// 停服务时：不再起新的；等授权码的、正在起的、正在完成的都收掉。
    pub async fn shutdown(&self) {
        let (pending, pid) = {
            let mut slot = lock(&self.slot);
            slot.closed = true;
            let pid = match &mut slot.state {
                SlotState::Starting { pid, cancelled, .. } => {
                    *cancelled = true;
                    *pid
                }
                SlotState::Finishing { pid, .. } => *pid,
                _ => None,
            };
            let pending = if matches!(slot.state, SlotState::Waiting(_)) {
                match std::mem::take(&mut slot.state) {
                    SlotState::Waiting(pending) => Some(pending),
                    _ => None,
                }
            } else {
                None
            };
            (pending, pid)
        };
        if let Some(pending) = pending {
            pending.kill().await;
        }
        if let Some(pid) = pid {
            // 持有子进程的那个请求会自己走完收尾；这里不等它，先把整棵树停掉
            kill_tree(pid, "SIGKILL").await;
            signal_group(pid, true);
        }
    }

    /// 现在的账户：只取邮箱、组织、套餐。
    pub async fn account(&self, home: &CcrHome) -> CcrAccount {
        let mut account = {
            // 在进行的、最近的结果一起读：分开读会漏掉正好在中间完成的那一次
            let slot = lock(&self.slot);
            CcrAccount {
                supported: enabled(),
                installed: home.installed(),
                pending_secs: self.busy_secs_in(&slot),
                finishing: matches!(slot.state, SlotState::Finishing { .. }),
                recent: slot.recent.iter().cloned().collect(),
                ..CcrAccount::default()
            }
        };
        if !account.supported || !home.launch_allowed() {
            return account;
        }
        let Some((_, stdout)) =
            run(home, &["auth", "status", "--json"], self.limits.status_wait).await
        else {
            return account;
        };
        let Ok(serde_json::Value::Object(fields)) = serde_json::from_slice(&stdout) else {
            return account;
        };
        let text = |key: &str| {
            fields
                .get(key)
                .and_then(|value| value.as_str())
                .map(|value| {
                    strip_controls(value)
                        .trim()
                        .chars()
                        .take(FIELD_MAX)
                        .collect::<String>()
                })
                .filter(|value| !value.is_empty())
        };
        account.account_known = true;
        account.logged_in = fields.get("loggedIn").and_then(|v| v.as_bool()) == Some(true);
        if account.logged_in {
            account.email = text("email");
            account.org_name = text("orgName");
            account.subscription_type = text("subscriptionType");
        }
        account
    }

    /// `ccr auth logout`。等授权码的那一次先收掉。
    pub async fn sign_out(&self, home: &CcrHome) -> CcrLoginReply {
        if !enabled() {
            return CcrLoginReply::err(CcrLoginError::Disabled);
        }
        if !home.launch_allowed() {
            return CcrLoginReply::err(CcrLoginError::NotInstalled);
        }
        self.cancel(CancelTarget::Current).await;
        let done = run(home, &["auth", "logout"], self.limits.logout_wait).await;
        match done {
            Some((Some(0), _)) => {
                tracing::info!("[ccr-login] signed out");
                CcrLoginReply {
                    ok: true,
                    account: Some(self.account(home).await),
                    ..CcrLoginReply::default()
                }
            }
            _ => {
                tracing::info!("[ccr-login] sign-out failed");
                CcrLoginReply::err(CcrLoginError::Failed)
            }
        }
    }
}

/// 跑一条不要输入的 `ccr` 命令，拿退出码和标准输出（有上限）。超时就收掉，回 `None`。
async fn run(home: &CcrHome, args: &[&str], wait: Duration) -> Option<(Option<i32>, Vec<u8>)> {
    let mut command = home.command(args);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take();
    let mut helper = HelperChild::new(child);
    let work = async {
        let mut out = Vec::new();
        if let Some(stdout) = stdout {
            let _ = stdout.take(OUTPUT_MAX as u64).read_to_end(&mut out).await;
        }
        let status = match helper.child.as_mut() {
            Some(child) => child.wait().await.ok(),
            None => None,
        };
        (status.and_then(|status| status.code()), out)
    };
    let done = tokio::time::timeout(wait, work).await.ok();
    reap(helper, None).await;
    done
}

// ───────────────────────── 开着的 Claude 会话 ─────────────────────────

/// 闸门看到的一条 Claude 连接。
pub(crate) struct Seen {
    pub(crate) load: AgentConnectionLoad,
    /// 到时间没拿到它的 `prompt_lock`：它正在收一条消息（或在分叉、挪动），状态里还看不出来。
    pub(crate) accepting: bool,
    /// 自动续跑的等待表里有它。
    pub(crate) resuming: bool,
}

/// 对开着的 Claude 连接该怎么办。名单是「第几条、哪一档」。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SessionGate {
    /// 没有活着的，或者名单上的都确认过可以断开。
    Clear,
    /// 有不能断的（正在回复、在等用户、有后台任务）：不做，列出来。
    Busy(Vec<(usize, CcrSessionState)>),
    /// 只有空闲的、在等自动续跑的：要确认。
    NeedsConfirm(Vec<(usize, CcrSessionState)>),
}

/// [`ConnectionManager`] 说「现在断开会毁掉这个活」的每一种，各算哪一档。全列、没有兜底
/// 分支：`ConnectionBusy` 加了新的种类，这里编不过，必须有人决定它归哪一档——在那之前
/// 闸门不会把它当空闲。
fn blocker_state(blocker: ConnectionBusy) -> CcrSessionState {
    match blocker {
        ConnectionBusy::Turn => CcrSessionState::Replying,
        // 用户要做的是去回答它
        ConnectionBusy::PendingPermission => CcrSessionState::Awaiting,
        // 会自己跑完的：等着就行。断开父会话会连带取消还在跑的子会话
        ConnectionBusy::BackgroundWork | ConnectionBusy::DelegatedChild => {
            CcrSessionState::Background
        }
        // 不会自己结束的：交给了 claude.ai/code 或手机、目标循环、会话给自己定的定时任务。
        // 页面上说的是「先停掉」，不是「跑完再换」
        ConnectionBusy::RemoteControl | ConnectionBusy::Goal | ConnectionBusy::Scheduled => {
            CcrSessionState::Ongoing
        }
    }
}

/// 一条连接算哪一档。`None`：出了错停在那里、什么都没在做的，不用问就可以断。
fn session_state(seen: &Seen) -> Option<CcrSessionState> {
    let load = &seen.load;
    // 等回答、等计划审批（`awaiting_user`）和等批准（`PendingPermission`）排在最前面，
    // 正在回复途中停下来问的也算这一档：用户要做的是去回答它
    if load.awaiting_user || load.blocker == Some(ConnectionBusy::PendingPermission) {
        return Some(CcrSessionState::Awaiting);
    }
    if seen.accepting
        || matches!(
            load.status,
            ConnectionStatus::Prompting | ConnectionStatus::Connecting
        )
    {
        return Some(CcrSessionState::Replying);
    }
    if let Some(blocker) = load.blocker {
        return Some(blocker_state(blocker));
    }
    // `teardown_blocker` 不拦、原来就判得出的两种，留着：智能体自己发起的一轮（没有人在
    // 等回复）；侧栏还算着的后台任务（一小时没动静以后 `teardown_blocker` 放行，是为了
    // 回收卡死的连接，可任务也许只是安静，换账户不该替用户赌），还有跑满一小时、侧栏也
    // 不再算的
    if load.running || load.background {
        return Some(CcrSessionState::Background);
    }
    if load.status != ConnectionStatus::Connected {
        return None;
    }
    Some(if seen.resuming {
        CcrSessionState::Resuming
    } else {
        CcrSessionState::Idle
    })
}

/// `connections`：每个没断开的 Claude 连接。
pub(crate) fn session_gate(connections: &[Seen], confirmed: CcrConfirmed) -> SessionGate {
    use CcrSessionState::{Idle, Resuming};
    let (can_end, busy): (Vec<_>, Vec<_>) = connections
        .iter()
        .enumerate()
        .filter_map(|(index, seen)| Some((index, session_state(seen)?)))
        .partition(|(_, state)| matches!(state, Idle | Resuming));
    if !busy.is_empty() {
        return SessionGate::Busy(busy);
    }
    let agreed = can_end.iter().all(|(_, state)| {
        if *state == Resuming {
            confirmed.resuming
        } else {
            confirmed.idle
        }
    });
    if agreed {
        SessionGate::Clear
    } else {
        SessionGate::NeedsConfirm(can_end)
    }
}

/// 看连接、断连接、列会话要用到的几样。
pub(crate) struct Workbench<'a> {
    pub(crate) manager: &'a ConnectionManager,
    pub(crate) db: &'a sea_orm::DatabaseConnection,
    /// 自动续跑的服务。没起来的时候（测试、刚启动）没有会话在等它。
    pub(crate) resume: Option<Arc<AutoResume>>,
}

/// 沿着「谁委派的」往上找最多这么多层。
const PARENTS_MAX: usize = 16;

/// 一个会话在页面上怎么列。
async fn describe_session(
    db: &sea_orm::DatabaseConnection,
    load: &AgentConnectionLoad,
    state: CcrSessionState,
) -> CcrSession {
    use crate::db::entities::folder::FolderKind;
    use crate::db::service::{conversation_service, folder_service};

    let mut id = load.conversation_id;
    if let (None, Some(external_id)) = (id, load.external_id.as_deref()) {
        // 从历史里打开、还没发过消息的会话：连接上没绑对话，按智能体自己的会话号找
        let rows = conversation_service::list_live_by_external_id(db, external_id)
            .await
            .unwrap_or_default();
        for row in rows {
            let is_claude = conversation_service::get_by_id(db, row.id)
                .await
                .is_ok_and(|found| found.agent_type == AgentType::ClaudeCode);
            if is_claude {
                id = Some(row.id);
                break;
            }
        }
    }
    let conversation = match id {
        Some(id) => conversation_service::get_by_id(db, id).await.ok(),
        None => None,
    };

    // 委派的子会话在侧栏里挂在父会话下面：跳到最上面那个
    let mut top = conversation.clone();
    for _ in 0..PARENTS_MAX {
        let Some(parent) = top.as_ref().and_then(|found| found.parent_id) else {
            break;
        };
        top = conversation_service::get_by_id(db, parent).await.ok();
    }
    let top = top.filter(|found| found.parent_id.is_none());

    let folder = match &conversation {
        Some(found) => folder_service::get_folder_by_id(db, found.folder_id)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let link = match top {
        Some(top) => {
            let home = folder_service::get_folder_by_id(db, top.folder_id)
                .await
                .ok()
                .flatten();
            // 调度员、头脑风暴的会话不在会话列表里，从地址打不开
            home.filter(|folder| !folder.kind.is_hidden_special())
                .map(|_| CcrSessionLink {
                    folder_id: top.folder_id,
                    conversation_id: top.id,
                    agent_type: top.agent_type,
                })
        }
        None => None,
    };
    let folder = match folder {
        Some(folder) if folder.kind == FolderKind::Regular => {
            Some(folder.alias.unwrap_or(folder.name))
        }
        // 没选文件夹的对话、调度员这类：目录是程序自己建的，名字对用户没有意义
        Some(_) => None,
        None => load
            .working_dir
            .as_deref()
            .and_then(Path::file_name)
            .map(|name| name.to_string_lossy().into_owned()),
    };
    CcrSession {
        conversation_id: id,
        title: conversation.as_ref().and_then(|found| found.title.clone()),
        state,
        folder,
        opened_at: conversation
            .map_or(load.connected_at, |found| found.created_at)
            .timestamp_millis(),
        link,
    }
}

/// 看一遍 Claude 的连接；可以做就全部断开。调用方要先拿着
/// [`ConnectionManager::lock_out_new_claude_connections`]。
///
/// 和「移动会话」（[`ConnectionManager::lock_conversation_connections`]）一个办法：先把每条
/// 连接的 `prompt_lock` 拿到手，再看，拿着锁断开。从看到断之间没有消息能进来；发到一半的
/// 占着锁，等 `prompt_wait` 还拿不到就算它正在回复。等着锁的消息在断开以后得到「连接没了」，
/// 不会悄悄丢掉。
async fn clear_claude_sessions(
    bench: &Workbench<'_>,
    confirmed: CcrConfirmed,
    prompt_wait: Duration,
) -> Result<(), Box<CcrLoginReply>> {
    let (error, seen, listed) = {
        let locks = bench
            .manager
            .lock_prompts_of_agent_type(AgentType::ClaudeCode, prompt_wait)
            .await;
        let loads = bench
            .manager
            .connection_loads_of_agent_type(AgentType::ClaudeCode)
            .await;
        let mut seen = Vec::with_capacity(loads.len());
        for load in loads {
            let resuming = match &bench.resume {
                Some(resume) => resume.is_waiting(&load.connection_id).await,
                None => false,
            };
            seen.push(Seen {
                accepting: !locks.holds(&load.connection_id),
                resuming,
                load,
            });
        }
        match session_gate(&seen, confirmed) {
            SessionGate::Clear => {
                let disconnected = bench
                    .manager
                    .disconnect_by_agent_type(AgentType::ClaudeCode)
                    .await;
                if disconnected > 0 {
                    tracing::info!("[ccr-login] ended {disconnected} idle Claude connection(s)");
                }
                return Ok(());
            }
            SessionGate::Busy(listed) => (CcrLoginError::SessionsBusy, seen, listed),
            SessionGate::NeedsConfirm(listed) => (CcrLoginError::SessionsIdle, seen, listed),
        }
        // 锁到这里放开：查标题、文件夹的时候不挡着人发消息
    };
    let mut sessions = Vec::with_capacity(listed.len());
    for (index, state) in listed {
        sessions.push(describe_session(bench.db, &seen[index].load, state).await);
    }
    // 连接表没有次序：按开的先后排，页面每次刷新都一样
    sessions.sort_by_key(|session| session.opened_at);
    Err(Box::new(CcrLoginReply {
        sessions,
        ..CcrLoginReply::err(error)
    }))
}

// ───────────────────────── 给接口用的入口 ─────────────────────────

/// 接口用哪一个登录、哪个家目录、哪个自动续跑。
#[derive(Clone)]
pub(crate) struct Target {
    login: CcrLogin,
    home: CcrHome,
    resume: Option<Arc<AutoResume>>,
}

#[cfg(not(test))]
fn active() -> Target {
    Target {
        login: global().clone(),
        home: CcrHome::current(),
        resume: crate::auto_resume::service(),
    }
}

/// 测试里绝不用真的家目录：没有换成临时目录时指向一个不存在的地方，什么都起不来。
#[cfg(test)]
fn active() -> Target {
    test_target()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| Target {
            login: global().clone(),
            home: CcrHome::at(PathBuf::from("/nonexistent/ccr-login-under-test")),
            resume: None,
        })
}

/// 测试用：让接口走临时家目录和自己的那一个登录。
#[cfg(test)]
pub(crate) fn test_target() -> &'static StdMutex<Option<Target>> {
    static TARGET: OnceLock<StdMutex<Option<Target>>> = OnceLock::new();
    TARGET.get_or_init(|| StdMutex::new(None))
}

pub(crate) async fn status_core() -> CcrAccount {
    let target = active();
    target.login.account(&target.home).await
}

/// `confirmed`：用户看着名单确认过断开哪几种会话。`attempt`：页面给这一次起的编号。
pub(crate) async fn start_core(
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    confirmed: CcrConfirmed,
    attempt: Option<&str>,
) -> CcrLoginReply {
    let Target {
        login,
        home,
        resume,
    } = active();
    let bench = Workbench {
        manager,
        db,
        resume,
    };
    start_with(&login, &home, &bench, confirmed, attempt).await
}

pub(crate) async fn start_with(
    login: &CcrLogin,
    home: &CcrHome,
    bench: &Workbench<'_>,
    confirmed: CcrConfirmed,
    attempt: Option<&str>,
) -> CcrLoginReply {
    if let Some(refused) = login.precheck(home) {
        return refused;
    }
    {
        // 只在看连接、断连接的这一小段拦 Claude 的新连接；等授权码的几分钟不拦，完成时
        // 再看一次
        let _lockout = bench.manager.lock_out_new_claude_connections().await;
        if let Err(blocked) =
            clear_claude_sessions(bench, confirmed, login.limits.prompt_wait).await
        {
            return *blocked;
        }
    }
    login.start_as(home, attempt).await
}

pub(crate) async fn finish_core(
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    handle: &str,
    code: &str,
    confirmed: CcrConfirmed,
) -> CcrLoginReply {
    let Target { login, resume, .. } = active();
    let bench = Workbench {
        manager,
        db,
        resume,
    };
    finish_with(&login, &bench, handle, code, confirmed).await
}

/// `confirmed`：等授权码期间又开了空闲的（或在等自动续跑的）Claude 会话，用户确认断开它们。
pub(crate) async fn finish_with(
    login: &CcrLogin,
    bench: &Workbench<'_>,
    handle: &str,
    code: &str,
    confirmed: CcrConfirmed,
) -> CcrLoginReply {
    if let Some(refused) = login.check_finish(handle, code) {
        return refused;
    }
    // 从这里到登录文件写完只拦 Claude 的新连接（别的智能体照常）：这期间新开的 Claude 会话
    // 拿的是旧账户。等授权码的那几分钟里新开的再看一遍：有不能断的、或者有还没确认过的
    // 会话，就先不交授权码，这次登录留着
    let lockout = bench.manager.lock_out_new_claude_connections().await;
    // 等锁的时候这一次可能过期了、被取消了、或者被重复点的另一个请求交出去了：那就别断会话
    if let Some(refused) = login.check_finish(handle, code) {
        return refused;
    }
    if let Err(mut blocked) =
        clear_claude_sessions(bench, confirmed, login.limits.prompt_wait).await
    {
        blocked.handle = Some(handle.to_string());
        blocked.expires_in_secs = login.busy_secs();
        return *blocked;
    }
    // 授权码交出去以后请求断了，那个任务接着做完；拦新连接的锁归它，做完才放
    login.finish(handle, code, lockout).await
}

pub(crate) async fn cancel_core(target: CancelTarget<'_>) -> CcrLoginReply {
    CcrLoginReply {
        ok: active().login.cancel(target).await,
        ..CcrLoginReply::default()
    }
}

pub(crate) async fn sign_out_core(
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    confirmed: CcrConfirmed,
) -> CcrLoginReply {
    let Target {
        login,
        home,
        resume,
    } = active();
    let bench = Workbench {
        manager,
        db,
        resume,
    };
    sign_out_with(&login, &home, &bench, confirmed).await
}

pub(crate) async fn sign_out_with(
    login: &CcrLogin,
    home: &CcrHome,
    bench: &Workbench<'_>,
    confirmed: CcrConfirmed,
) -> CcrLoginReply {
    if !enabled() {
        return CcrLoginReply::err(CcrLoginError::Disabled);
    }
    let _lockout = bench.manager.lock_out_new_claude_connections().await;
    if let Err(blocked) = clear_claude_sessions(bench, confirmed, login.limits.prompt_wait).await {
        return *blocked;
    }
    login.sign_out(home).await
}

/// 停服务时调。
pub async fn shutdown() {
    global().shutdown().await;
}

// ───────────────────────── 桌面版的命令 ─────────────────────────

#[cfg(feature = "tauri-runtime")]
fn confirmed(idle: Option<bool>, resuming: Option<bool>) -> CcrConfirmed {
    CcrConfirmed {
        idle: idle == Some(true),
        resuming: resuming == Some(true),
    }
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn ccr_account_status() -> Result<CcrAccount, crate::acp::error::AcpError> {
    Ok(status_core().await)
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn ccr_login_start(
    db: tauri::State<'_, crate::db::AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    disconnect_idle: Option<bool>,
    disconnect_resuming: Option<bool>,
    attempt: Option<String>,
) -> Result<CcrLoginReply, crate::acp::error::AcpError> {
    Ok(start_core(
        &manager,
        &db.conn,
        confirmed(disconnect_idle, disconnect_resuming),
        attempt.as_deref(),
    )
    .await)
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn ccr_login_finish(
    db: tauri::State<'_, crate::db::AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    handle: String,
    code: String,
    disconnect_idle: Option<bool>,
    disconnect_resuming: Option<bool>,
) -> Result<CcrLoginReply, crate::acp::error::AcpError> {
    Ok(finish_core(
        &manager,
        &db.conn,
        &handle,
        &code,
        confirmed(disconnect_idle, disconnect_resuming),
    )
    .await)
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn ccr_login_cancel(
    handle: Option<String>,
    attempt: Option<String>,
    current: Option<bool>,
) -> Result<CcrLoginReply, crate::acp::error::AcpError> {
    let target = CancelTarget::from_fields(handle.as_deref(), attempt.as_deref(), current)
        .ok_or_else(|| crate::acp::error::AcpError::protocol(CANCEL_WHICH))?;
    Ok(cancel_core(target).await)
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn ccr_sign_out(
    db: tauri::State<'_, crate::db::AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    disconnect_idle: Option<bool>,
    disconnect_resuming: Option<bool>,
) -> Result<CcrLoginReply, crate::acp::error::AcpError> {
    Ok(sign_out_core(
        &manager,
        &db.conn,
        confirmed(disconnect_idle, disconnect_resuming),
    )
    .await)
}

#[cfg(all(test, target_os = "linux"))]
#[path = "ccr_login_tests.rs"]
mod tests;
