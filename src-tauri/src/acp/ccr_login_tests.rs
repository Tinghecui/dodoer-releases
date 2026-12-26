//! `acp::ccr_login` 的测试：临时家目录加一个假的 ccr 脚本，不碰真的
//! `~/.claude`、`~/.claudr`、`~/.claude-relay`。
//!
//! 方案 7.4 的每条规矩、7.6 那张表的每一行各有一个测试（名字里写了是哪条）。

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::sync::Mutex;

use super::*;

const RELAY: &str = "https://relay.example.test";
/// 给页面的链接。假 ccr 印的是同一条的 http 版（真的 ccr 2.1.354 在 https 的中继上就这样）。
const LINK: &str =
    "https://relay.example.test/oauth/authorize?z-LINK-ONE-abcdefghijklmnopqrstuvwxyz0123456";
const CODE: &str = "PASTED-CODE-abcdef0123456789#STATE-ONE-1234567890";
/// 假 ccr 写进登录文件、也混在 `auth status` 输出里的「令牌」。哪里都不该再出现。
const TOKEN: &str = "TOKEN-MARKER-9F3A-do-not-leak";
const EMAIL: &str = "tester@example.test";

/// 假的 ccr：照 `$HOME/.fake-mode` 演。登录成功才写登录文件。`slow` 等到 `.fake-link` 才给
/// 链接，`gate` 收到授权码以后等到 `.fake-go` 才接着做：测试要它停在哪一步就停在哪一步，
/// 不靠掐时间。
///
/// 输出的样子和原话是离线跑真的 ccr 2.1.354 抄下来的（哪一路、换行、退出码也是）：链接是
/// http 的、自己占一行；授权码用 `#` 切开，前两段有一段空的它不退出，说一句接着等；没成的那句开头是
/// `Couldn't log in: `，在标准错误上，退出码 1。真的没见过、只为防着留的样子，在那一行注明。
const FAKE_CCR: &str = r#"#!/bin/sh
mode=$(cat "$HOME/.fake-mode" 2>/dev/null)
echo "$0 $* cfg=$CLAUDE_CONFIG_DIR" >> "$HOME/.fake-calls"
echo "BROWSER=$BROWSER" >> "$HOME/.fake-env"
cred="$CLAUDE_CONFIG_DIR/.credentials.json"
path='/oauth/authorize?z-LINK-ONE-abcdefghijklmnopqrstuvwxyz0123456'
link="http://relay.example.test$path"
if [ "$1 $2" = "auth status" ]; then
  if [ "$mode" = "status-broken" ]; then echo "not json at all"; exit 0; fi
  if [ -f "$cred" ]; then
    printf '{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "email": "tester@example.test",\n  "orgName": "Test Org",\n  "subscriptionType": "max",\n  "accessToken": "TOKEN-MARKER-9F3A-do-not-leak"\n}\n'
    exit 0
  fi
  printf '{\n  "loggedIn": false,\n  "authMethod": "none"\n}\n'
  exit 1
fi
if [ "$1 $2" = "auth logout" ]; then
  if [ "$mode" = "logout-fails" ]; then exit 3; fi
  rm -f "$cred"
  exit 0
fi
if [ "$1 $2" != "auth login" ]; then exit 64; fi
visit() { printf "If the browser didn't open, visit:\n%s\n" "$1"; }
failed() { echo "Couldn't log in: $1" >&2; exit 1; }
echo $$ > "$HOME/.fake-pid"
echo "Opening browser to sign in…"
case "$mode" in
  exit-early) echo "cannot start" >&2; exit 7 ;;
  no-link) read code; exit 0 ;;
  https-link) visit "https://relay.example.test$path" ;;
  wrong-host) visit "http://evil.example.test$path" ;;
  http-port) visit "http://relay.example.test:8080$path" ;;
  flood) head -c 300000 /dev/zero | tr '\0' 'x'; echo; visit "$link" ;;
  control) printf 'If the browser did not open, visit: \033[4m%s\033[0m\n' "$link" ;;
  stderr-link) visit "$link" >&2 ;;
  tree|gate) sleep 300 & echo $! > "$HOME/.fake-child"; visit "$link" ;;
  tree-far) sleep 300 & echo $! > "$HOME/.fake-child"; setsid sleep 300 & echo $! > "$HOME/.fake-far"; ( sleep 300 & echo $! > "$HOME/.fake-orphan" ); visit "$link" ;;
  slow) while [ ! -f "$HOME/.fake-link" ]; do sleep 0.05; done; visit "$link" ;;
  userinfo) visit "http://someone@relay.example.test$path" ;;
  userinfo-pw) visit "http://:pw@relay.example.test$path" ;;
  *) visit "$link" ;;
esac
printf 'Paste code here if prompted > '
while :; do
  if ! read code; then
    # 真的 ccr 有时说这一句就退出，有时标准输入断了也接着等
    if [ "$mode" = "eof-ignored" ]; then echo eof > "$HOME/.fake-eof"; sleep 300; fi
    failed "Input ended before a code was pasted. Sign in again and paste the code shown."
  fi
  # 用 # 切开，前两段都不空才收
  first=${code%%#*}; rest=${code#"$first"}; second=${rest#?}; second=${second%%#*}
  if [ -n "$first" ] && [ -n "$second" ]; then break; fi
  echo "That doesn't look like the full code. Copy all of it, including the # in the middle." >&2
done
echo got > "$HOME/.fake-got"
case "$mode" in
  gate) while [ ! -f "$HOME/.fake-go" ]; do sleep 0.05; done; kill $(cat "$HOME/.fake-child") ;;
  hang) sleep 300 ;;
  reject) failed "Request failed with status code 400" ;;
  grant) failed "That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code." ;;
  rate) failed "Request failed with status code 429" ;;
  server) failed "Request failed with status code 503" ;;
  offline) failed "getaddrinfo ENOTFOUND relay.example.test" ;;
  dns) failed "getaddrinfo EAI_AGAIN relay.example.test" ;;
  reset) failed "socket hang up" ;;
  timeout) failed "timeout of 30000ms exceeded" ;;
  refused) failed "connect ECONNREFUSED relay.example.test:443" ;;
  cert) failed "self signed certificate
SSL certificate error (DEPTH_ZERO_SELF_SIGNED_CERT). If you are behind a corporate proxy or TLS-intercepting firewall, set NODE_EXTRA_CA_CERTS to your CA bundle path, or ask IT to allowlist the relay. Run \`claude doctor\` for details." ;;
  # 下面几种没在真的 ccr 上见过
  reject-echo) failed "Request failed with status code 400 ($code)" ;;
  weird) echo "something else happened to $code"; exit 2 ;;
  grant-timeout) failed "invalid_grant: authorization code expired (timeout)" ;;
  unable) failed "Unable to connect to the relay" ;;
  both-codes) echo "retrying after status code 502" >&2; failed "Request failed with status code 400" ;;
  network-word) failed "could not save network settings" ;;
esac
mkdir -p "$CLAUDE_CONFIG_DIR"
printf '{"token":"TOKEN-MARKER-9F3A-do-not-leak"}\n' > "$cred"
printf '%s' "$code" > "$HOME/.fake-code"
echo "Login successful."
exit 0
"#;

struct Fixture {
    dir: tempfile::TempDir,
    home: CcrHome,
}

impl Fixture {
    fn new(mode: &str) -> Self {
        let fixture = Self::bare();
        fixture.install_ccr();
        fixture.set_mode(mode);
        std::fs::write(
            fixture.path(".claude-relay/.relay_url"),
            format!("{RELAY}\n"),
        )
        .unwrap();
        fixture
    }

    /// 只有家目录，什么都没装。
    fn bare() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = CcrHome::at(dir.path().to_path_buf());
        Self { dir, home }
    }

    fn path(&self, relative: &str) -> PathBuf {
        self.dir.path().join(relative)
    }

    fn install_ccr(&self) {
        std::fs::create_dir_all(self.path(".claude-relay/bin")).unwrap();
        // 让 `cp` 去写要执行的那个文件：这个进程自己开着它写的话，别的测试线程正好在起子进程
        // 会把写的句柄带过去，执行时报「文件正忙」
        let source = self.path(".claude-relay/ccr.source");
        std::fs::write(&source, FAKE_CCR).unwrap();
        std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o755)).unwrap();
        let copied = std::process::Command::new("cp")
            .arg(&source)
            .arg(self.path(".claude-relay/bin/ccr"))
            .status()
            .unwrap();
        assert!(copied.success());
    }

    /// 让停在某一步的假 ccr 接着走。
    fn allow(&self, relative: &str) {
        std::fs::write(self.path(relative), "go").unwrap();
    }

    /// 等假 ccr 走到写这个文件的那一步。
    async fn reached(&self, relative: &str) {
        until(relative, || {
            self.read(relative).is_some_and(|text| text.ends_with('\n'))
        })
        .await;
    }

    fn set_mode(&self, mode: &str) {
        std::fs::write(self.path(".fake-mode"), mode).unwrap();
    }

    fn read(&self, relative: &str) -> Option<String> {
        std::fs::read_to_string(self.path(relative)).ok()
    }

    fn pid(&self, relative: &str) -> u32 {
        self.read(relative)
            .and_then(|text| text.trim().parse().ok())
            .unwrap_or_else(|| panic!("{relative} has no pid"))
    }

    fn credentials(&self) -> Option<String> {
        self.read(".claudr/.credentials.json")
    }

    /// 像已经登录过那样放一个登录文件（内容是假 ccr 的格式）。
    fn sign_in_as_old(&self) {
        std::fs::create_dir_all(self.path(".claudr")).unwrap();
        std::fs::write(self.path(".claudr/.credentials.json"), "{\"old\":true}\n").unwrap();
    }
}

/// 机器再忙也等得到的上限。等的都是一定会发生的事，平时几毫秒就到。
const PATIENCE: Duration = Duration::from_secs(120);

/// 等一件一定会发生的事，不掐时间。
async fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !ready() {
        assert!(Instant::now() < deadline, "still waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 期限都放得很宽：机器忙的时候起一个脚本要好几秒，不是测超时的用例不该撞上它。测超时的
/// 用 `login.clock.advance` 把钟往前拨，不真等。只有 `prompt_wait` 短：拿不到的锁一定会等满。
fn roomy() -> Limits {
    Limits {
        link_wait: Duration::from_secs(90),
        ttl: Duration::from_secs(300),
        finish_wait: Duration::from_secs(90),
        status_wait: Duration::from_secs(90),
        logout_wait: Duration::from_secs(90),
        drain_wait: Duration::from_secs(60),
        prompt_wait: Duration::from_millis(500),
    }
}

fn login() -> CcrLogin {
    CcrLogin::new(roomy())
}

// 闸门的三个入口要的几样，大多数测试都一样：没有自动续跑的服务，确认的只有空闲的。

fn bench<'a>(manager: &'a ConnectionManager, db: &'a sea_orm::DatabaseConnection) -> Workbench<'a> {
    Workbench {
        manager,
        db,
        resume: None,
    }
}

fn idle_only(idle: bool) -> CcrConfirmed {
    CcrConfirmed {
        idle,
        resuming: false,
    }
}

async fn start_with(
    login: &CcrLogin,
    home: &CcrHome,
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    confirmed: bool,
    attempt: Option<&str>,
) -> CcrLoginReply {
    super::start_with(
        login,
        home,
        &bench(manager, db),
        idle_only(confirmed),
        attempt,
    )
    .await
}

async fn finish_with(
    login: &CcrLogin,
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    handle: &str,
    code: &str,
    confirmed: bool,
) -> CcrLoginReply {
    super::finish_with(
        login,
        &bench(manager, db),
        handle,
        code,
        idle_only(confirmed),
    )
    .await
}

async fn sign_out_with(
    login: &CcrLogin,
    home: &CcrHome,
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    confirmed: bool,
) -> CcrLoginReply {
    super::sign_out_with(login, home, &bench(manager, db), idle_only(confirmed)).await
}

/// 进程还在不在（僵尸不算在）。
fn alive(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Err(_) => false,
        Ok(stat) => stat
            .rsplit_once(") ")
            .and_then(|(_, rest)| rest.chars().next())
            .is_some_and(|state| state != 'Z' && state != 'X'),
    }
}

async fn gone(pid: u32) -> bool {
    let deadline = Instant::now() + PATIENCE;
    while alive(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    true
}

fn json(reply: &impl Serialize) -> String {
    serde_json::to_string(reply).unwrap()
}

async fn started(login: &CcrLogin, fixture: &Fixture) -> String {
    let reply = login.start(&fixture.home).await;
    assert!(reply.ok, "start failed: {reply:?}");
    reply.handle.expect("handle")
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn capture_logs() -> (Captured, tracing::subscriber::DefaultGuard) {
    let log = Captured::default();
    let sink = log.clone();
    let guard = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || sink.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .finish(),
    );
    (log, guard)
}

// ───────────── 走通：开始 → 链接 → 授权码 → 账户 ─────────────

#[tokio::test]
async fn start_gives_the_relay_link_and_finish_hands_the_code_to_ccr_over_stdin() {
    let fixture = Fixture::new("ok");
    let login = login();

    let reply = login.start(&fixture.home).await;
    assert!(reply.ok, "{reply:?}");
    assert_eq!(reply.auth_url.as_deref(), Some(LINK));
    assert_eq!(reply.expires_in_secs, Some(300));
    assert!(
        fixture.credentials().is_none(),
        "nothing is written before the code"
    );

    let done = login
        .finish(reply.handle.as_deref().unwrap(), CODE, ())
        .await;
    assert!(done.ok, "{done:?}");
    // 授权码到了子进程的标准输入，一个字不差
    assert_eq!(fixture.read(".fake-code").as_deref(), Some(CODE));
    let account = done.account.expect("account");
    assert!(account.logged_in && account.account_known);
    assert_eq!(account.email.as_deref(), Some(EMAIL));
    assert_eq!(account.org_name.as_deref(), Some("Test Org"));
    assert_eq!(account.subscription_type.as_deref(), Some("max"));
    assert!(gone(fixture.pid(".fake-pid")).await);
}

/// 7.4 第 1 条：令牌不回浏览器。假 ccr 把「令牌」写进登录文件、还混在
/// `auth status` 的输出里；出这个模块的东西里都没有它。
#[tokio::test]
async fn rule1_the_token_never_leaves_the_module() {
    let fixture = Fixture::new("ok");
    let login = login();
    let start = login.start(&fixture.home).await;
    let done = login
        .finish(start.handle.as_deref().unwrap(), CODE, ())
        .await;
    assert!(fixture.credentials().unwrap().contains(TOKEN));

    let status = login.account(&fixture.home).await;
    for text in [json(&start), json(&done), json(&status)] {
        assert!(!text.contains(TOKEN), "token leaked: {text}");
        assert!(!text.contains("accessToken") && !text.contains("authMethod"));
    }
}

/// 7.4 第 1、8 条：这个模块的代码里没有登录文件的名字——不读、不写、不备份。
#[test]
fn rule1_rule8_the_module_never_names_the_login_file() {
    let source = include_str!("ccr_login.rs");
    for needle in [".credentials", "credentials.json"] {
        assert!(!source.contains(needle), "ccr_login.rs mentions {needle}");
    }
}

/// 7.4 第 8 条：成功以后家目录里没有多出登录文件的副本。
#[tokio::test]
async fn rule8_switching_accounts_leaves_no_copy_of_the_old_login_file() {
    let fixture = Fixture::new("ok");
    fixture.sign_in_as_old();
    let login = login();
    let handle = started(&login, &fixture).await;
    assert!(login.finish(&handle, CODE, ()).await.ok);

    let mut holding_login = Vec::new();
    let mut stack = vec![fixture.dir.path().to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.ends_with(".claude-relay") {
                // 假 ccr 脚本自己（里面写着它要印的内容）
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if std::fs::read_to_string(&path)
                .is_ok_and(|text| text.contains("\"old\"") || text.contains("\"token\""))
            {
                holding_login.push(path);
            }
        }
    }
    assert_eq!(
        holding_login,
        vec![fixture.path(".claudr/.credentials.json")]
    );
}

// ───────────── 7.4 第 2 条：授权码 ─────────────

#[test]
fn rule2_code_shape() {
    assert!(valid_code(CODE));
    assert!(valid_code("  abcDEF12-_.~#+/=%  "));
    // 第二个 `#` ccr 也收
    assert!(valid_code("PASTED-CODE#STATE#ONE"));
    // 前面几条都带着 `#`：只因为自己那一处不对才被拒
    for bad in [
        "",
        "a#short",
        "has space#inside 1234",
        "new\nline#1234567890",
        "semi;colon#1234567890",
        "quote\"#1234567890",
        "$(touch#1234567890)",
        "中文授权码#中文授权码",
        // 少了 `#` 或者它的一边是空的：ccr 说「不像完整的授权码」，接着等
        "PASTED-CODE-abcdef0123456789",
        "PASTED-CODE-abcdef0123456789#",
        "#STATE-ONE-1234567890",
        "PASTED-CODE##STATE-ONE",
    ] {
        assert!(!valid_code(bad), "{bad:?} passed");
    }
    let long = |len: usize| format!("a#{}", "b".repeat(len - 2));
    assert!(valid_code(&long(CODE_MIN)) && valid_code(&long(CODE_MAX)));
    assert!(!valid_code(&long(CODE_MIN - 1)) && !valid_code(&long(CODE_MAX + 1)));
}

/// 7.4 第 2 条、7.6「授权码格式不对」：不消耗这次登录，子进程没收到任何东西。
#[tokio::test]
async fn rule2_a_malformed_code_does_not_use_up_the_attempt() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;

    let bad = "not#a code; rm -rf";
    let reply = login.finish(&handle, bad, ()).await;
    assert_eq!(reply.error, Some(CcrLoginError::BadCode));
    assert!(reply.expires_in_secs.is_some());
    assert!(!json(&reply).contains("rm -rf"), "the code is not echoed");
    assert_eq!(
        login.check_finish(&handle, bad).and_then(|r| r.error),
        Some(CcrLoginError::BadCode)
    );
    assert!(
        alive(fixture.pid(".fake-pid")),
        "the helper is still waiting"
    );
    assert!(fixture.read(".fake-code").is_none());

    // 同一次登录接着用对的授权码完成
    assert!(login.finish(&handle, CODE, ()).await.ok);
}

/// 假 ccr 收哪些授权码要和真的一样：不然「真的不收、假的收」的那几种，测试看不出我们交错了。
/// 收不收是离线跑真的 ccr 2.1.354 试出来的。
#[test]
fn the_fake_ccr_takes_the_same_codes_as_the_real_one() {
    for (code, takes) in [
        ("CODE#STATE", true),
        ("CODE#STATE#extra", true),
        ("CODE#x", true),
        ("a#b#", true),
        ("CODE", false),
        ("CODE#", false),
        ("#STATE", false),
        ("CODE##STATE", false),
        ("a##", false),
        ("#a#b", false),
        ("CODE%23STATE", false),
        ("", false),
    ] {
        let fixture = Fixture::new("ok");
        let mut helper = std::process::Command::new(fixture.path(".claude-relay/bin/ccr"))
            .args(["auth", "login", "--claudeai"])
            .env("HOME", fixture.path(""))
            .env("CLAUDE_CONFIG_DIR", fixture.path(".claudr"))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // 只贴这一条就断开：不收的那几种会读到头，自己退出
        let mut stdin = helper.stdin.take().unwrap();
        stdin.write_all(format!("{code}\n").as_bytes()).unwrap();
        drop(stdin);
        let done = helper.wait_with_output().unwrap();
        assert_eq!(done.status.success(), takes, "{code:?}");
        let said = String::from_utf8_lossy(&done.stderr);
        assert_eq!(
            said.contains("doesn't look like the full code"),
            !takes,
            "{code:?}: {said}"
        );
    }
}

/// 授权码只复制了一半（少了 `#` 那一半）：真的 ccr 不退出，说一句接着等。交过去就要干等到
/// 超时，还会说成「连不上中继」。所以不交，说授权码不对，这次登录留着。
#[tokio::test]
async fn half_a_code_is_refused_without_reaching_ccr() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    let (first, second) = CODE.split_once('#').unwrap();
    for half in [
        first.to_string(),
        format!("{first}#"),
        format!("#{second}"),
        format!("{first}##{second}"),
    ] {
        assert_eq!(
            login.check_finish(&handle, &half).and_then(|r| r.error),
            Some(CcrLoginError::BadCode),
            "{half:?}"
        );
        // 不拨钟：交给假 ccr 的话，这里要等满 `finish_wait`
        let reply = tokio::time::timeout(PATIENCE, login.finish(&handle, &half, ()))
            .await
            .unwrap_or_else(|_| panic!("{half:?} was handed to ccr"));
        assert_eq!(reply.error, Some(CcrLoginError::BadCode), "{half:?}");
    }
    assert!(alive(fixture.pid(".fake-pid")));
    assert!(login.finish(&handle, CODE, ()).await.ok);
}

/// 7.4 第 2、5、7 条：授权码、链接、令牌、子进程的原话、邮箱都不进日志，
/// 日志里只有开始 / 成功 / 失败（分类）。
#[tokio::test]
async fn rule2_rule5_rule7_logs_carry_only_start_and_outcome() {
    let (log, _guard) = capture_logs();
    let login = login();
    let fixture = Fixture::new("reject-echo");

    // 跑两遍，只看第二遍的日志。tracing 在只有一个订阅者时，日志点第一次被碰到是问
    // 「碰它的那个线程」要不要；并行的别的测试线程没有订阅者，先碰到就把「没人要」记下了。
    // 第一遍把这几个日志点都碰过，重算一次，第二遍就一定记得到。
    for round in 0..2 {
        tracing::callsite::rebuild_interest_cache();
        log.0.lock().unwrap().clear();

        fixture.set_mode("reject-echo");
        let handle = started(&login, &fixture).await;
        let rejected = login.finish(&handle, CODE, ()).await;
        assert_eq!(rejected.error, Some(CcrLoginError::Rejected), "{round}");
        // 假 ccr 把授权码写进了它的报错里；应答里没有
        assert!(!json(&rejected).contains("PASTED-CODE"));
        assert!(!json(&rejected).contains("status code"));

        fixture.set_mode("ok");
        let handle = started(&login, &fixture).await;
        assert!(login.finish(&handle, CODE, ()).await.ok);
    }

    let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(text.contains("[ccr-login] login started"), "{text}");
    assert!(
        text.contains("[ccr-login] login failed (rejected)"),
        "{text}"
    );
    assert!(text.contains("[ccr-login] login succeeded"), "{text}");
    for secret in [
        "PASTED-CODE",
        "STATE-ONE",
        "oauth/authorize",
        "LINK-ONE",
        "http://",
        TOKEN,
        EMAIL,
        "status code 400",
        "Paste code",
    ] {
        assert!(!text.contains(secret), "{secret:?} in the log: {text}");
    }
}

// ───────────── 7.4 第 3 条：链接 ─────────────

fn relay_at(port: u16) -> RelayOrigin {
    RelayOrigin {
        host: "relay.example.test".into(),
        port,
    }
}

/// 中继自己的 https 链接原样给；http 的只把开头换成 https，别的一个字不改。
#[test]
fn rule3_a_relay_link_reaches_the_page_as_https_and_otherwise_untouched() {
    for same in [
        LINK,
        "https://RELAY.example.test/x",
        "https://relay.example.test:443/x",
    ] {
        assert_eq!(page_link(same, &relay_at(443)).as_deref(), Some(same));
    }
    // 参数顺序、编码、大小写、空参数、片段都原样
    let rest =
        "/oauth/authorize?b=2&a=%2f%2F+x&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb&&z=#F%41";
    assert_eq!(
        page_link(&format!("http://relay.example.test{rest}"), &relay_at(443)),
        Some(format!("https://relay.example.test{rest}"))
    );
    assert_eq!(
        page_link("http://Relay.example.test?q", &relay_at(443)).as_deref(),
        Some("https://Relay.example.test?q")
    );
    // 写明了 80 的：那三个字要去掉，不然成了去 80 端口找 https
    assert_eq!(
        page_link("http://relay.example.test:80/x:80", &relay_at(443)).as_deref(),
        Some("https://relay.example.test/x:80")
    );
    // 中继在别的端口上：https 的照旧要对上端口
    let odd = "https://relay.example.test:8443/x";
    assert_eq!(page_link(odd, &relay_at(8443)).as_deref(), Some(odd));
    let v6 = RelayOrigin {
        host: "[::1]".into(),
        port: 443,
    };
    for same in ["https://[::1]/x", "https://[::1]:443/x"] {
        assert_eq!(page_link(same, &v6).as_deref(), Some(same));
    }
}

#[test]
fn rule3_any_other_link_is_refused() {
    for bad in [
        // 别的主机
        "http://evil.example.test/oauth/authorize",
        "https://evil.example.test/oauth/authorize",
        "http://relay.example.test.evil.test/x",
        "https://relay.example.test.evil.test/x",
        "http://evil.test/?next=http://relay.example.test/",
        "https://evil.test/?next=https://relay.example.test/",
        "http://relay.example.test@evil.test/x",
        "https://relay.example.test@evil.test/x",
        // 带账号密码；只有用户名、只有密码的也不行（两个条件各自都要有）
        "http://user:pw@relay.example.test/x",
        "http://user@relay.example.test/x",
        "http://:pw@relay.example.test/x",
        "http://@relay.example.test/x",
        "https://user:pw@relay.example.test/x",
        "https://user@relay.example.test/x",
        "https://:pw@relay.example.test/x",
        // 端口不对
        "http://relay.example.test:8080/x",
        "http://relay.example.test:443/x",
        "http://relay.example.test:/x",
        "https://relay.example.test:8443/x",
        "https://relay.example.test:80/x",
        // 别的协议、怪字符
        "ftp://relay.example.test/x",
        "javascript:alert(1)//relay.example.test",
        "http://relay.example.test\\@evil.test/x",
        "http://relay.example.test/a b",
        "https://relay.example.test/a b",
    ] {
        assert_eq!(page_link(bad, &relay_at(443)), None, "{bad:?} passed");
    }
    // 解析器会替人改成中继、原文却不是「协议 + 中继主机」的：两种协议都不给
    for rest in [
        "relay.example.test\\@evil.test/x",
        "/relay.example.test/x",
        "\\relay.example.test/x",
        "relay%2eexample.test/x",
        "@relay.example.test/x",
        ":@relay.example.test/x",
        "relay.example.test:/x",
        "relay.example.test:0443/x",
        "relay.example.test:080/x",
    ] {
        for scheme in ["https", "http"] {
            let bad = format!("{scheme}://{rest}");
            assert_eq!(page_link(&bad, &relay_at(443)), None, "{bad:?} passed");
        }
    }
    for (relay, bad) in [
        ("127.0.0.1", "https://2130706433/x"),
        ("127.0.0.1", "https://127.1/x"),
        ("[::1]", "https://[0:0:0:0:0:0:0:1]/x"),
    ] {
        let relay = RelayOrigin {
            host: relay.into(),
            port: 443,
        };
        assert_eq!(page_link(bad, &relay), None, "{bad:?} passed");
    }
    // 中继在别的端口上：http 的不知道该换到哪个端口
    for bad in [
        "http://relay.example.test/x",
        "http://relay.example.test:80/x",
        "http://relay.example.test:8443/x",
        "https://relay.example.test/x",
    ] {
        assert_eq!(page_link(bad, &relay_at(8443)), None, "{bad:?} passed");
    }
}

/// 长度上限算的是给页面的那一条（换成 https 会长一个字），页面那边是同一个上限。
#[test]
fn rule3_the_length_limit_counts_the_link_the_page_gets() {
    for scheme in ["http", "https"] {
        let base = "://relay.example.test/";
        let fits = LINK_MAX - "https".len() - base.len();
        let link = |fill: usize| format!("{scheme}{base}{}", "a".repeat(fill));
        assert_eq!(
            page_link(&link(fits), &relay_at(443)).map(|page| page.len()),
            Some(LINK_MAX)
        );
        assert_eq!(page_link(&link(fits + 1), &relay_at(443)), None);
    }
}

#[test]
fn rule3_relay_origin_comes_only_from_an_https_relay_url_file() {
    let fixture = Fixture::bare();
    assert_eq!(fixture.home.relay_origin(), None);
    std::fs::create_dir_all(fixture.path(".claude-relay")).unwrap();
    for (content, expected) in [
        (
            "https://relay.example.test\n",
            Some(("relay.example.test", 443)),
        ),
        (
            "https://Relay.Example.test:8443/base",
            Some(("relay.example.test", 8443)),
        ),
        ("http://relay.example.test", None),
        ("relay.example.test", None),
        ("", None),
    ] {
        std::fs::write(fixture.path(".claude-relay/.relay_url"), content).unwrap();
        assert_eq!(
            fixture.home.relay_origin(),
            expected.map(|(host, port)| RelayOrigin {
                host: host.to_string(),
                port,
            }),
            "{content:?}"
        );
    }
}

/// 真的 ccr 在 https 的中继上印的是 http 链接：页面拿到的是同一条的 https 版，应答里哪儿都
/// 没有 http 的那个。本来就印 https 的，一样。
#[tokio::test]
async fn rule3_the_page_never_sees_the_http_form_of_the_link() {
    for mode in ["ok", "https-link"] {
        let fixture = Fixture::new(mode);
        let login = login();
        let reply = login.start(&fixture.home).await;
        assert_eq!(reply.auth_url.as_deref(), Some(LINK), "{mode}: {reply:?}");
        assert!(!json(&reply).contains("http://"), "{mode}");
        // 接着走完：后面的应答和账户里也没有
        let done = login.finish(&reply.handle.unwrap(), CODE, ()).await;
        assert!(done.ok, "{mode}: {done:?}");
        assert!(!json(&done).contains("http://"), "{mode}");
    }
}

/// 中继在别的端口上时，http 的链接不知道该换到哪儿：照旧作废。
#[tokio::test]
async fn rule3_an_http_link_from_a_relay_on_another_port_voids_the_attempt() {
    let fixture = Fixture::new("ok");
    std::fs::write(
        fixture.path(".claude-relay/.relay_url"),
        format!("{RELAY}:8443\n"),
    )
    .unwrap();
    let reply = login().start(&fixture.home).await;
    assert_eq!(reply.error, Some(CcrLoginError::BadHost));
    assert_eq!(reply.auth_url, None);
    assert!(!json(&reply).contains("http://"));
    assert!(gone(fixture.pid(".fake-pid")).await);
}

/// 7.4 第 3 条、7.6「链接的主机不是中继」：不给链接，整次作废，子进程收掉。
#[tokio::test]
async fn rule3_a_link_on_another_host_voids_the_attempt() {
    for mode in ["wrong-host", "http-port"] {
        let fixture = Fixture::new(mode);
        let login = login();
        let reply = login.start(&fixture.home).await;
        assert_eq!(reply.error, Some(CcrLoginError::BadHost), "{mode}");
        assert_eq!(reply.auth_url, None);
        assert!(!json(&reply).contains("example.test"), "{mode}");
        assert!(gone(fixture.pid(".fake-pid")).await);
        // 位置还回去了：可以再来
        fixture.set_mode("ok");
        assert!(login.start(&fixture.home).await.ok);
        login.cancel(CancelTarget::Current).await;
    }
}

/// 中继地址读不出来，或者中继自己就是 http 的：不起子进程。
#[tokio::test]
async fn rule3_without_an_https_relay_url_nothing_is_started() {
    let fixture = Fixture::new("ok");
    let relay_url = fixture.path(".claude-relay/.relay_url");
    std::fs::remove_file(&relay_url).unwrap();
    for content in [None, Some("http://relay.example.test\n")] {
        if let Some(content) = content {
            std::fs::write(&relay_url, content).unwrap();
        }
        let reply = login().start(&fixture.home).await;
        assert_eq!(
            reply.error,
            Some(CcrLoginError::RelayUnknown),
            "{content:?}"
        );
        assert!(fixture.read(".fake-calls").is_none(), "{content:?}");
    }
}

// ───────────── 7.4 第 4 条：只有一个；过期；收子进程树 ─────────────

/// 7.6「已经有一个登录在进行」：看得到还剩多久，也能取消那一次。
#[tokio::test]
async fn rule4_a_second_start_sees_the_time_left_and_can_cancel_the_first() {
    let fixture = Fixture::new("ok");
    let login = login();
    let first = started(&login, &fixture).await;
    let first_pid = fixture.pid(".fake-pid");

    let second = login.start(&fixture.home).await;
    assert_eq!(second.error, Some(CcrLoginError::Busy));
    let left = second.expires_in_secs.expect("time left");
    assert!((1..=300).contains(&left), "{left}");
    assert_eq!(
        second.handle, None,
        "the other window's handle stays private"
    );
    assert_eq!(second.auth_url, None);
    assert!(login.account(&fixture.home).await.pending_secs.is_some());
    assert!(alive(first_pid), "the first attempt is untouched");

    // 另一个窗口不知道句柄也能取消
    assert!(login.cancel(CancelTarget::Current).await);
    assert!(gone(first_pid).await);
    assert_eq!(
        login.finish(&first, CODE, ()).await.error,
        Some(CcrLoginError::NotPending)
    );
    assert!(login.start(&fixture.home).await.ok);
    login.cancel(CancelTarget::Current).await;
}

#[tokio::test]
async fn rule4_cancel_with_someone_elses_handle_does_nothing() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    assert!(!login.cancel(CancelTarget::Handle("not-the-handle")).await);
    assert!(alive(fixture.pid(".fake-pid")));
    assert!(login.cancel(CancelTarget::Handle(&handle)).await);
    assert!(!login.cancel(CancelTarget::Handle(&handle)).await);
}

/// 7.4 第 4 条：取消把整棵树收掉——假 ccr 自己又起了一个子进程。
#[tokio::test]
async fn rule4_cancel_ends_the_whole_process_tree() {
    let fixture = Fixture::new("tree");
    let login = login();
    let handle = started(&login, &fixture).await;
    let (parent, child) = (fixture.pid(".fake-pid"), fixture.pid(".fake-child"));
    assert!(alive(parent) && alive(child));

    assert!(login.cancel(CancelTarget::Handle(&handle)).await);
    assert!(gone(parent).await, "launcher still running");
    assert!(gone(child).await, "its child still running");
    assert!(fixture.credentials().is_none());
}

/// 标准输入断了，真的 ccr 不一定退出：取消要靠后面的 TERM 把它停掉。
#[tokio::test]
async fn rule4_cancel_ends_a_helper_that_ignores_its_closed_input() {
    let fixture = Fixture::new("eof-ignored");
    let login = login();
    let handle = started(&login, &fixture).await;
    assert!(login.cancel(CancelTarget::Handle(&handle)).await);
    assert!(gone(fixture.pid(".fake-pid")).await);
    assert!(fixture.read(".fake-eof").is_some(), "it did see the end");
}

/// 7.4 第 4 条、7.6「5 分钟没贴授权码」：到时间自己作废，树收掉，再贴就说过期。
#[tokio::test]
async fn rule4_an_unanswered_attempt_expires_and_its_tree_is_ended() {
    let fixture = Fixture::new("tree");
    let login = login();
    let handle = started(&login, &fixture).await;
    let (parent, child) = (fixture.pid(".fake-pid"), fixture.pid(".fake-child"));

    // 还没到时间：留着，剩下的时间照钟走
    login.clock.advance(roomy().ttl / 2);
    let left = login.busy_secs().expect("still waiting");
    assert!((1..=150).contains(&left), "{left}");
    assert!(alive(parent) && alive(child));

    login.clock.advance(roomy().ttl / 2);
    assert!(gone(parent).await && gone(child).await);
    let reply = login.finish(&handle, CODE, ()).await;
    assert_eq!(reply.error, Some(CcrLoginError::Expired));
    assert!(fixture.credentials().is_none());
    assert_eq!(login.account(&fixture.home).await.pending_secs, None);
    // 过期以后可以重新开始
    assert!(login.start(&fixture.home).await.ok);
    login.cancel(CancelTarget::Current).await;
}

/// 7.4 第 4 条：停服务。
#[tokio::test]
async fn rule4_shutdown_ends_the_tree() {
    let fixture = Fixture::new("tree");
    let login = login();
    started(&login, &fixture).await;
    let (parent, child) = (fixture.pid(".fake-pid"), fixture.pid(".fake-child"));
    login.shutdown().await;
    assert!(gone(parent).await && gone(child).await);
}

/// 7.4 第 4 条：关页面——请求断了，等链接的 future 被丢掉；子进程收掉，位置还回去。
#[tokio::test]
async fn rule4_a_dropped_start_ends_the_helper_and_frees_the_slot() {
    let fixture = Fixture::new("no-link");
    let login = login();
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        tokio::spawn(async move { login.start(&home).await })
    };
    fixture.reached(".fake-pid").await;
    starting.abort();
    assert!(starting.await.unwrap_err().is_cancelled());
    assert!(gone(fixture.pid(".fake-pid")).await);

    fixture.set_mode("ok");
    let again = login.start(&fixture.home).await;
    assert!(again.ok, "the slot was not released: {again:?}");
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 7.4 第 5 条：输出只在内存里，有上限 ─────────────

/// 吐超长输出：不留超过上限的部分，不等它吐完，不给链接。
#[tokio::test]
async fn rule5_a_flood_of_output_is_capped_and_voids_the_attempt() {
    let fixture = Fixture::new("flood");
    let login = login();
    let reply = login.start(&fixture.home).await;
    assert_eq!(reply.error, Some(CcrLoginError::NoLink));
    assert!(json(&reply).len() < 400);
    assert!(gone(fixture.pid(".fake-pid")).await);

    let capture = Capture::default();
    capture.push(0, &vec![b'x'; OUTPUT_MAX - 10]);
    capture.push(1, &[b'y'; 100]);
    assert!(capture.overflowed());
    assert_eq!(capture.marks(), [OUTPUT_MAX - 10, 10]);
}

/// 吐控制字符：转义序列去掉以后链接照样认得出，而且是干净的。
#[tokio::test]
async fn rule5_terminal_escapes_are_stripped_before_the_link_is_read() {
    let fixture = Fixture::new("control");
    let login = login();
    let reply = login.start(&fixture.home).await;
    assert_eq!(reply.auth_url.as_deref(), Some(LINK), "{reply:?}");
    login.cancel(CancelTarget::Current).await;
}

#[test]
fn rule5_control_characters_never_glue_two_pieces_into_a_link() {
    assert_eq!(strip_controls("a\u{1b}[31mb\u{1b}[0mc"), "abc");
    assert_eq!(strip_controls("a\u{1b}]0;title\u{07}b"), "ab");
    assert_eq!(strip_controls("a\u{0}b\u{8}c\td"), "a b c d");
    assert_eq!(strip_controls("a\r\nb"), "a\n\nb");
    // 中间夹了控制字符的地址断成两截，前一截的主机不对
    for scheme in ["http", "https"] {
        let text = strip_controls(&format!("visit:\n{scheme}://relay.exam\u{0}ple.test/x \n"));
        let link = first_url(&text).unwrap();
        assert_eq!(page_link(link, &relay_at(443)), None);
        // 还没写完的地址不算（后面没有空白）
        let half = format!("visit:\n{scheme}://relay.example.test/oau");
        assert_eq!(first_url(&half), None);
    }
}

/// 链接印在标准错误上也认。
#[tokio::test]
async fn the_link_is_found_on_either_stream() {
    let fixture = Fixture::new("stderr-link");
    let login = login();
    let reply = login.start(&fixture.home).await;
    assert_eq!(reply.auth_url.as_deref(), Some(LINK));
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 7.4 第 6 条：只起 ccr，带对的配置目录 ─────────────

#[tokio::test]
async fn rule6_only_the_relay_launcher_runs_and_always_with_the_relay_config_dir() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    assert!(login.finish(&handle, CODE, ()).await.ok);
    assert!(login.sign_out(&fixture.home).await.ok);

    let calls = fixture.read(".fake-calls").unwrap();
    let launcher = fixture.path(".claude-relay/bin/ccr");
    let config_dir = fixture.path(".claudr");
    let mut seen = Vec::new();
    for line in calls.lines() {
        let (program, rest) = line.split_once(' ').unwrap();
        assert_eq!(program, launcher.to_string_lossy());
        let (args, cfg) = rest.rsplit_once(" cfg=").unwrap();
        assert_eq!(cfg, config_dir.to_string_lossy(), "{line}");
        seen.push(args.to_string());
    }
    assert_eq!(seen[0], "auth login --claudeai");
    assert!(seen.iter().all(|args| matches!(
        args.as_str(),
        "auth login --claudeai" | "auth status --json" | "auth logout"
    )));
    assert!(seen.contains(&"auth logout".to_string()));
}

/// 7.6「ccr 没装」，也是第 6 条的另一半：那个位置上不是能跑的 ccr 就什么都不起——
/// 不去 PATH 里找别的 Claude 命令。
#[tokio::test]
async fn rule6_without_the_launcher_nothing_runs() {
    let fixture = Fixture::bare();
    let login = login();
    assert_eq!(
        login.start(&fixture.home).await.error,
        Some(CcrLoginError::NotInstalled)
    );
    assert_eq!(
        login.sign_out(&fixture.home).await.error,
        Some(CcrLoginError::NotInstalled)
    );
    let account = login.account(&fixture.home).await;
    assert!(account.supported && !account.installed && !account.logged_in);

    // 文件在但没有执行位：一样
    std::fs::create_dir_all(fixture.path(".claude-relay/bin")).unwrap();
    std::fs::write(fixture.path(".claude-relay/bin/ccr"), FAKE_CCR).unwrap();
    std::fs::write(fixture.path(".claude-relay/.relay_url"), RELAY).unwrap();
    assert_eq!(
        login.start(&fixture.home).await.error,
        Some(CcrLoginError::NotInstalled)
    );
    assert!(fixture.read(".fake-calls").is_none());
}

#[test]
fn the_switch_turns_the_feature_off() {
    assert!(enabled_from(None));
    assert!(enabled_from(Some("1")));
    for off in ["0", "off", "false", " OFF "] {
        assert!(!enabled_from(Some(off)), "{off:?}");
    }
}

// ───────────── 7.6 剩下的几行 ─────────────

/// 7.6「起不来、规定时间内没给出链接」：卡住不动的收掉；自己退出的带上退出码。
#[tokio::test]
async fn row_no_link_when_the_helper_hangs_or_exits() {
    let fixture = Fixture::new("no-link");
    let login = login();
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        tokio::spawn(async move { login.start(&home).await })
    };
    fixture.reached(".fake-pid").await;
    login.clock.advance(roomy().link_wait);
    let reply = starting.await.unwrap();
    assert_eq!(reply.error, Some(CcrLoginError::NoLink));
    assert_eq!(reply.exit_code, None);
    assert!(gone(fixture.pid(".fake-pid")).await);

    fixture.set_mode("exit-early");
    let reply = login.start(&fixture.home).await;
    assert_eq!(reply.error, Some(CcrLoginError::NoLink));
    assert_eq!(reply.exit_code, Some(7));
    assert!(!json(&reply).contains("cannot start"), "no raw output");
}

/// 7.6「中继拒绝」「连不上中继」和分不出来的：固定分类，原来的登录不动。
#[tokio::test]
async fn row_a_failed_exchange_is_classified_and_leaves_the_old_login_alone() {
    for (mode, expected) in [
        ("reject", CcrLoginError::Rejected),
        // 授权码过期、用过了：这句话里没有状态码，也没有 invalid_grant
        ("grant", CcrLoginError::Rejected),
        // 429 不是「授权码不对」
        ("rate", CcrLoginError::RateLimited),
        ("server", CcrLoginError::Unreachable),
        ("offline", CcrLoginError::Unreachable),
        ("dns", CcrLoginError::Unreachable),
        ("reset", CcrLoginError::Unreachable),
        ("timeout", CcrLoginError::Unreachable),
        ("cert", CcrLoginError::Unreachable),
        ("refused", CcrLoginError::Unreachable),
        ("unable", CcrLoginError::Unreachable),
        // 说授权码不行的话里带着 timeout：是被拒绝，不是连不上
        ("grant-timeout", CcrLoginError::Rejected),
        // 先 5xx、重试以后被明确拒绝
        ("both-codes", CcrLoginError::Rejected),
        ("weird", CcrLoginError::Failed),
        // 输出里碰巧有 network 这个词：不算连不上
        ("network-word", CcrLoginError::Failed),
    ] {
        let fixture = Fixture::new(mode);
        fixture.sign_in_as_old();
        let login = login();
        let handle = started(&login, &fixture).await;
        let reply = login.finish(&handle, CODE, ()).await;
        assert_eq!(reply.error, Some(expected), "{mode}");
        assert_eq!(reply.account, None);
        let text = json(&reply);
        assert!(
            !text.contains("PASTED-CODE") && !text.contains("ENOTFOUND"),
            "{text}"
        );
        assert_eq!(fixture.credentials().as_deref(), Some("{\"old\":true}\n"));
        assert!(gone(fixture.pid(".fake-pid")).await);
        // 用过的句柄不能再用
        assert_eq!(
            login.finish(&handle, CODE, ()).await.error,
            Some(CcrLoginError::NotPending)
        );
    }
}

/// 贴了授权码以后子进程卡住：到时间收掉，算没成。
#[tokio::test]
async fn row_a_helper_that_hangs_after_the_code_is_ended() {
    let fixture = Fixture::new("hang");
    let login = login();
    let handle = started(&login, &fixture).await;
    let finishing = {
        let login = login.clone();
        tokio::spawn(async move { login.finish(&handle, CODE, ()).await })
    };
    fixture.reached(".fake-got").await;
    login.clock.advance(roomy().finish_wait);
    let reply = finishing.await.unwrap();
    // 等中继等到超时：算连不上
    assert_eq!(reply.error, Some(CcrLoginError::Unreachable));
    assert!(gone(fixture.pid(".fake-pid")).await);
    assert!(fixture.credentials().is_none());
}

/// 7.6「登录成功但 auth status 取不到账户」：不当成失败。
#[tokio::test]
async fn row_success_without_account_details_is_still_success() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    fixture.set_mode("status-broken");
    let reply = login.finish(&handle, CODE, ()).await;
    assert!(reply.ok, "{reply:?}");
    let account = reply.account.unwrap();
    assert!(!account.account_known);
    assert_eq!(account.email, None);
}

#[tokio::test]
async fn status_reports_signed_out_and_signed_in() {
    let fixture = Fixture::new("ok");
    let login = login();
    let before = login.account(&fixture.home).await;
    assert!(before.installed && before.account_known && !before.logged_in);
    assert_eq!(before.email, None);

    fixture.sign_in_as_old();
    let after = login.account(&fixture.home).await;
    assert!(after.logged_in);
    assert_eq!(after.email.as_deref(), Some(EMAIL));
}

#[tokio::test]
async fn sign_out_runs_ccr_logout_and_reports_the_result() {
    let fixture = Fixture::new("ok");
    fixture.sign_in_as_old();
    let login = login();
    let reply = login.sign_out(&fixture.home).await;
    assert!(reply.ok);
    assert_eq!(reply.account.map(|a| a.logged_in), Some(false));
    assert!(fixture.credentials().is_none());

    fixture.sign_in_as_old();
    fixture.set_mode("logout-fails");
    let reply = login.sign_out(&fixture.home).await;
    assert_eq!(reply.error, Some(CcrLoginError::Failed));
    assert!(fixture.credentials().is_some(), "the login is still there");
}

// ───────────── 7.5 / 7.6「有正在回复的会话」 ─────────────

fn load(status: ConnectionStatus, conversation_id: Option<i32>) -> AgentConnectionLoad {
    AgentConnectionLoad {
        connection_id: "conn".to_string(),
        status,
        conversation_id,
        external_id: None,
        working_dir: None,
        connected_at: chrono::Utc::now(),
        awaiting_user: false,
        running: false,
        blocker: None,
        background: false,
    }
}

fn blocked(by: ConnectionBusy, conversation_id: i32) -> AgentConnectionLoad {
    AgentConnectionLoad {
        blocker: Some(by),
        ..load(ConnectionStatus::Connected, Some(conversation_id))
    }
}

/// 闸门对这几条连接的判断：名单里换成对话号，好读。
#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Clear,
    Busy(Vec<(Option<i32>, CcrSessionState)>),
    NeedsConfirm(Vec<(Option<i32>, CcrSessionState)>),
}

fn judge(seen: &[Seen], confirmed: CcrConfirmed) -> Verdict {
    let named = |listed: Vec<(usize, CcrSessionState)>| {
        listed
            .into_iter()
            .map(|(index, state)| (seen[index].load.conversation_id, state))
            .collect()
    };
    match session_gate(seen, confirmed) {
        SessionGate::Clear => Verdict::Clear,
        SessionGate::Busy(listed) => Verdict::Busy(named(listed)),
        SessionGate::NeedsConfirm(listed) => Verdict::NeedsConfirm(named(listed)),
    }
}

/// 锁都拿到了、没有在等自动续跑的那种。
fn verdict(loads: &[AgentConnectionLoad], idle: bool) -> Verdict {
    let seen: Vec<Seen> = loads.iter().cloned().map(quiet).collect();
    judge(&seen, idle_only(idle))
}

fn quiet(load: AgentConnectionLoad) -> Seen {
    Seen {
        load,
        accepting: false,
        resuming: false,
    }
}

/// 第二轮复核第 1 条：闸门直接用 `teardown_blocker` 的结果。它说的每一种都不能断，
/// 确认了也不行；等批准归「在等你」，会自己跑完的归「后台」，不会自己结束的归「先停掉」。
#[test]
fn every_teardown_blocker_keeps_the_session_and_says_why() {
    use ConnectionBusy::*;
    let cases = [
        (Turn, CcrSessionState::Replying),
        (PendingPermission, CcrSessionState::Awaiting),
        (BackgroundWork, CcrSessionState::Background),
        (DelegatedChild, CcrSessionState::Background),
        (RemoteControl, CcrSessionState::Ongoing),
        (Goal, CcrSessionState::Ongoing),
        (Scheduled, CcrSessionState::Ongoing),
    ];
    for (blocker, expected) in cases {
        for confirmed in [false, true] {
            assert_eq!(
                verdict(
                    &[
                        blocked(blocker, 1),
                        load(ConnectionStatus::Connected, Some(2))
                    ],
                    confirmed
                ),
                Verdict::Busy(vec![(Some(1), expected)]),
                "{blocker:?} confirmed={confirmed}"
            );
        }
    }
    assert!(json(&CcrSessionState::Ongoing).contains("ongoing"));
}

#[test]
fn sessions_replying_block_and_idle_ones_need_a_confirmation() {
    use ConnectionStatus::*;
    assert_eq!(verdict(&[], false), Verdict::Clear);
    assert_eq!(verdict(&[load(Error, None)], false), Verdict::Clear);
    assert_eq!(
        verdict(&[load(Connected, Some(1)), load(Connected, None)], false),
        Verdict::NeedsConfirm(vec![
            (Some(1), CcrSessionState::Idle),
            (None, CcrSessionState::Idle)
        ])
    );
    assert_eq!(verdict(&[load(Connected, Some(1))], true), Verdict::Clear);
    // 有一个在回复：确认了也不行，只列不能断的
    for confirmed in [false, true] {
        assert_eq!(
            verdict(
                &[
                    load(Connected, Some(1)),
                    load(Prompting, Some(2)),
                    load(Connecting, Some(3))
                ],
                confirmed
            ),
            Verdict::Busy(vec![
                (Some(2), CcrSessionState::Replying),
                (Some(3), CcrSessionState::Replying)
            ])
        );
    }
}

/// 复核第 1 条：三档。等用户的、有后台任务的都不能断，确认了也不行；
/// 等批准不一定伴随 `Prompting`，「已连接」的也算。
#[test]
fn sessions_awaiting_the_user_or_running_background_work_block_even_when_confirmed() {
    use ConnectionStatus::*;
    let awaiting = AgentConnectionLoad {
        awaiting_user: true,
        ..load(Connected, Some(1))
    };
    let awaiting_mid_turn = AgentConnectionLoad {
        awaiting_user: true,
        running: true,
        ..load(Prompting, Some(2))
    };
    // 侧栏还算着后台任务，但一小时没动静、`teardown_blocker` 已经不拦的：照样不能断
    let background = AgentConnectionLoad {
        background: true,
        ..load(Connected, Some(3))
    };
    // 智能体自己发起的一轮：状态是「已连接」，其实在跑
    let own_turn = AgentConnectionLoad {
        running: true,
        ..load(Connected, None)
    };
    // 出了错但后台任务还在
    let errored = AgentConnectionLoad {
        blocker: Some(ConnectionBusy::BackgroundWork),
        ..load(Error, Some(5))
    };
    let idle = load(Connected, Some(6));
    for confirmed in [false, true] {
        assert_eq!(
            verdict(
                &[
                    awaiting.clone(),
                    awaiting_mid_turn.clone(),
                    background.clone(),
                    own_turn.clone(),
                    errored.clone(),
                    idle.clone()
                ],
                confirmed
            ),
            Verdict::Busy(vec![
                (Some(1), CcrSessionState::Awaiting),
                (Some(2), CcrSessionState::Awaiting),
                (Some(3), CcrSessionState::Background),
                (None, CcrSessionState::Background),
                (Some(5), CcrSessionState::Background),
            ]),
            "confirmed={confirmed}"
        );
    }
}

/// 第三轮复核第 1、2 条：正在收消息的算「正在回复」；在等自动续跑的单独一档，名单里有它
/// 的时候要单独确认，只确认了空闲的不行。
#[test]
fn accepting_and_resuming_sessions_are_told_apart_from_idle_ones() {
    use ConnectionStatus::*;
    let conn = |id: i32| quiet(load(Connected, Some(id)));
    let accepting = |id: i32| Seen {
        accepting: true,
        ..conn(id)
    };
    let resuming = |id: i32| Seen {
        resuming: true,
        ..conn(id)
    };
    let confirmed = |idle: bool, resuming: bool| CcrConfirmed { idle, resuming };
    let all = [(false, false), (true, false), (false, true), (true, true)];
    for (idle, resume) in all {
        assert_eq!(
            judge(
                &[accepting(1), conn(2), resuming(3)],
                confirmed(idle, resume)
            ),
            Verdict::Busy(vec![(Some(1), CcrSessionState::Replying)]),
            "{idle} {resume}"
        );
        // 只有等续跑的：看有没有确认过它
        assert_eq!(
            judge(&[resuming(3)], confirmed(idle, resume)),
            if resume {
                Verdict::Clear
            } else {
                Verdict::NeedsConfirm(vec![(Some(3), CcrSessionState::Resuming)])
            },
            "{idle} {resume}"
        );
        // 两种都有：两样都确认过才行，没确认全就把两种都列出来
        assert_eq!(
            judge(&[conn(2), resuming(3)], confirmed(idle, resume)),
            if idle && resume {
                Verdict::Clear
            } else {
                Verdict::NeedsConfirm(vec![
                    (Some(2), CcrSessionState::Idle),
                    (Some(3), CcrSessionState::Resuming),
                ])
            },
            "{idle} {resume}"
        );
    }
    // 等续跑的会话还有别的事：按那件事算，都确认过也不能断。只有闸门自己看得出的（到点以后
    // 只剩记号的后台任务、智能体自己发起的一轮）和 `teardown_blocker` 拦的一样（X06）
    let connected = || load(Connected, Some(4));
    let background = AgentConnectionLoad {
        background: true,
        ..connected()
    };
    let own_turn = AgentConnectionLoad {
        running: true,
        ..connected()
    };
    let awaiting = AgentConnectionLoad {
        awaiting_user: true,
        ..connected()
    };
    for (load, expected) in [
        (
            blocked(ConnectionBusy::BackgroundWork, 4),
            CcrSessionState::Background,
        ),
        (background, CcrSessionState::Background),
        (own_turn, CcrSessionState::Background),
        (awaiting, CcrSessionState::Awaiting),
    ] {
        let seen = Seen {
            resuming: true,
            ..quiet(load)
        };
        assert_eq!(
            judge(&[seen], confirmed(true, true)),
            Verdict::Busy(vec![(Some(4), expected)])
        );
    }
    assert!(json(&CcrSessionState::Resuming).contains("resuming"));
}

async fn manager_with_idle_claude() -> (ConnectionManager, crate::db::AppDatabase) {
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-idle", AgentType::ClaudeCode, None, emitter.clone())
        .await;
    manager
        .insert_test_connection("codex-idle", AgentType::Codex, None, emitter)
        .await;
    (manager, db)
}

/// 只有空闲的 Claude 会话：没确认不断、不起子进程；确认了才断，别的智能体不动。
#[tokio::test]
async fn idle_claude_sessions_are_ended_only_after_the_confirmation() {
    let fixture = Fixture::new("ok");
    let login = login();
    let (manager, db) = manager_with_idle_claude().await;

    let asked = start_with(&login, &fixture.home, &manager, &db.conn, false, None).await;
    assert_eq!(asked.error, Some(CcrLoginError::SessionsIdle));
    assert_eq!(asked.sessions.len(), 1);
    assert_eq!(asked.sessions[0].state, CcrSessionState::Idle);
    assert_eq!(manager.list_connections().await.len(), 2);
    assert!(fixture.read(".fake-calls").is_none(), "nothing was started");

    let reply = start_with(&login, &fixture.home, &manager, &db.conn, true, None).await;
    assert!(reply.ok, "{reply:?}");
    let left = manager.list_connections().await;
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].agent_type, AgentType::Codex);

    // 等授权码的时候又开了一个空闲的 Claude 会话：这一个没确认过，先问，登录留着
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-late", AgentType::ClaudeCode, None, emitter)
        .await;
    let handle = reply.handle.as_deref().unwrap();
    let asked = finish_with(&login, &manager, &db.conn, handle, CODE, false).await;
    assert_eq!(asked.error, Some(CcrLoginError::SessionsIdle));
    assert_eq!(asked.handle.as_deref(), Some(handle));
    assert!(asked.expires_in_secs.is_some());
    assert_eq!(manager.list_connections().await.len(), 2);
    assert!(
        fixture.read(".fake-code").is_none(),
        "the code was not sent"
    );
    assert!(alive(fixture.pid(".fake-pid")));

    let done = finish_with(&login, &manager, &db.conn, handle, CODE, true).await;
    assert!(done.ok, "{done:?}");
    assert_eq!(manager.list_connections().await.len(), 1);
}

/// 退出登录走同一道：没确认不动登录文件。
#[tokio::test]
async fn sign_out_asks_before_ending_idle_claude_sessions() {
    let fixture = Fixture::new("ok");
    fixture.sign_in_as_old();
    let login = login();
    let (manager, db) = manager_with_idle_claude().await;

    let asked = sign_out_with(&login, &fixture.home, &manager, &db.conn, false).await;
    assert_eq!(asked.error, Some(CcrLoginError::SessionsIdle));
    assert!(fixture.credentials().is_some());
    assert_eq!(manager.list_connections().await.len(), 2);

    let reply = sign_out_with(&login, &fixture.home, &manager, &db.conn, true).await;
    assert!(reply.ok);
    assert!(fixture.credentials().is_none());
    assert_eq!(manager.list_connections().await.len(), 1);
}

/// 授权码格式不对时不去断会话。
#[tokio::test]
async fn a_malformed_code_does_not_end_any_session() {
    let fixture = Fixture::new("ok");
    let login = login();
    let (manager, db) = manager_with_idle_claude().await;
    let reply = start_with(&login, &fixture.home, &manager, &db.conn, true, None).await;
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-late", AgentType::ClaudeCode, None, emitter)
        .await;
    let bad = finish_with(
        &login,
        &manager,
        &db.conn,
        reply.handle.as_deref().unwrap(),
        "x y",
        true,
    )
    .await;
    assert_eq!(bad.error, Some(CcrLoginError::BadCode));
    assert_eq!(manager.list_connections().await.len(), 2);
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 复核第 1 条：有后台任务、在等用户的会话 ─────────────

async fn edit_state(
    manager: &ConnectionManager,
    id: &str,
    edit: impl FnOnce(&mut crate::acp::SessionState),
) {
    let state = manager.get_state(id).await.expect("connection");
    edit(&mut *state.write().await);
}

fn permission() -> crate::acp::session_state::PendingPermissionState {
    crate::acp::session_state::PendingPermissionState {
        request_id: "req-1".into(),
        tool_call_id: "tc-1".into(),
        tool_call: serde_json::json!({ "title": "run something" }),
        options: vec![],
        created_at: chrono::Utc::now(),
        queued: 0,
    }
}

/// 这一轮说完了、后台任务还在跑的会话：不是空闲。确认了也不断，列出来说在等后台任务；
/// 没绑对话的连接（自动化、委派的子会话）一样算。
#[tokio::test]
async fn a_session_with_background_work_is_never_disconnected() {
    let fixture = Fixture::new("ok");
    fixture.sign_in_as_old();
    let login = login();
    let (manager, db) = manager_with_idle_claude().await;
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-unbound", AgentType::ClaudeCode, None, emitter)
        .await;
    edit_state(&manager, "claude-unbound", |s| s.background_outstanding = 2).await;

    for confirmed in [false, true] {
        let start = start_with(&login, &fixture.home, &manager, &db.conn, confirmed, None).await;
        assert_eq!(start.error, Some(CcrLoginError::SessionsBusy), "{start:?}");
        // 只列不能断的那一个，不把空闲的混进去
        assert_eq!(start.sessions.len(), 1);
        assert_eq!(start.sessions[0].state, CcrSessionState::Background);
        let out = sign_out_with(&login, &fixture.home, &manager, &db.conn, confirmed).await;
        assert_eq!(out.error, Some(CcrLoginError::SessionsBusy));
        assert_eq!(out.sessions[0].state, CcrSessionState::Background);
    }
    assert_eq!(manager.list_connections().await.len(), 3, "nothing ended");
    assert!(fixture.read(".fake-calls").is_none(), "nothing was started");
    assert!(fixture.credentials().is_some());
    assert!(json(&CcrSessionState::Background).contains("background"));
}

/// 停在等批准上的会话，状态是「已连接」也不能断。
#[tokio::test]
async fn a_session_waiting_for_the_users_answer_is_never_disconnected() {
    let fixture = Fixture::new("ok");
    let login = login();
    let (manager, db) = manager_with_idle_claude().await;
    edit_state(&manager, "claude-idle", |s| {
        s.pending_permission = Some(permission())
    })
    .await;
    let start = start_with(&login, &fixture.home, &manager, &db.conn, true, None).await;
    assert_eq!(start.error, Some(CcrLoginError::SessionsBusy));
    assert_eq!(start.sessions[0].state, CcrSessionState::Awaiting);
    assert_eq!(manager.list_connections().await.len(), 2);
    assert!(fixture.read(".fake-calls").is_none());
}

/// 等授权码期间新开了带后台任务的会话：完成时不交授权码、不断它，列出来，这次登录留着；
/// 任务跑完以后同一个句柄还能完成。
#[tokio::test]
async fn finish_holds_the_code_when_a_new_session_has_background_work() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let start = start_with(&login, &fixture.home, &manager, &db.conn, false, None).await;
    assert!(start.ok, "{start:?}");
    let handle = start.handle.as_deref().unwrap();

    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-late", AgentType::ClaudeCode, None, emitter)
        .await;
    edit_state(&manager, "claude-late", |s| s.background_outstanding = 3).await;

    // 确认过断开空闲的也不行
    for confirmed in [false, true] {
        let held = finish_with(&login, &manager, &db.conn, handle, CODE, confirmed).await;
        assert_eq!(held.error, Some(CcrLoginError::SessionsBusy), "{held:?}");
        assert_eq!(held.sessions.len(), 1);
        assert_eq!(held.sessions[0].state, CcrSessionState::Background);
        assert_eq!(held.handle.as_deref(), Some(handle));
        assert!(held.expires_in_secs.is_some());
        assert!(!json(&held).contains("PASTED-CODE"));
    }
    assert_eq!(manager.list_connections().await.len(), 1, "still connected");
    assert!(
        fixture.read(".fake-code").is_none(),
        "the code was not sent"
    );
    assert!(alive(fixture.pid(".fake-pid")), "the attempt is kept");

    edit_state(&manager, "claude-late", |s| s.background_outstanding = 0).await;
    let done = finish_with(&login, &manager, &db.conn, handle, CODE, true).await;
    assert!(done.ok, "{done:?}");
    assert!(manager.list_connections().await.is_empty());
}

// ───────────── 第二轮复核第 1 条：远程控制、委派的子会话、目标 ─────────────

/// 交给了 claude.ai/code 或手机的、有委派的子会话在跑的、目标循环在跑的：状态都是
/// 「已连接」，断开就毁了。确认了也不断，换账户、退出登录都一样。
#[tokio::test]
async fn sessions_the_manager_says_must_not_be_torn_down_are_never_disconnected() {
    type Edit = fn(&mut crate::acp::SessionState);
    let cases: [(&str, Edit, CcrSessionState); 3] = [
        (
            "remote control",
            |s| s.remote_control = Some(crate::acp::types::RemoteControlInfo { session_url: None }),
            CcrSessionState::Ongoing,
        ),
        (
            // 子会话就是表里那条 codex 连接
            "delegated child",
            |s| {
                s.delegated_children.insert("codex-idle".to_string());
            },
            CcrSessionState::Background,
        ),
        ("goal", |s| s.goal_active = true, CcrSessionState::Ongoing),
    ];
    for (name, edit, expected) in cases {
        let fixture = Fixture::new("ok");
        fixture.sign_in_as_old();
        let login = login();
        let (manager, db) = manager_with_idle_claude().await;
        edit_state(&manager, "claude-idle", edit).await;
        for confirmed in [false, true] {
            let start =
                start_with(&login, &fixture.home, &manager, &db.conn, confirmed, None).await;
            assert_eq!(
                start.error,
                Some(CcrLoginError::SessionsBusy),
                "{name}: {start:?}"
            );
            assert_eq!(start.sessions.len(), 1, "{name}");
            assert_eq!(start.sessions[0].state, expected, "{name}");
            let out = sign_out_with(&login, &fixture.home, &manager, &db.conn, confirmed).await;
            assert_eq!(out.error, Some(CcrLoginError::SessionsBusy), "{name}");
            assert_eq!(out.sessions[0].state, expected, "{name}");
        }
        assert_eq!(
            manager.list_connections().await.len(),
            2,
            "{name}: nothing ended"
        );
        assert!(
            fixture.read(".fake-calls").is_none(),
            "{name}: nothing was started"
        );
        assert!(fixture.credentials().is_some(), "{name}");
    }
}

/// 等授权码期间把会话交给了手机：完成时不交授权码、不断它，这次登录留着。
#[tokio::test]
async fn finish_holds_the_code_when_a_session_was_handed_to_remote_control() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let start = start_with(&login, &fixture.home, &manager, &db.conn, false, None).await;
    let handle = start.handle.as_deref().expect("started");
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-late", AgentType::ClaudeCode, None, emitter)
        .await;
    edit_state(&manager, "claude-late", |s| {
        s.remote_control = Some(crate::acp::types::RemoteControlInfo { session_url: None })
    })
    .await;
    let held = finish_with(&login, &manager, &db.conn, handle, CODE, true).await;
    assert_eq!(held.error, Some(CcrLoginError::SessionsBusy), "{held:?}");
    assert_eq!(held.sessions[0].state, CcrSessionState::Ongoing);
    assert_eq!(manager.list_connections().await.len(), 1);
    assert!(
        fixture.read(".fake-code").is_none(),
        "the code was not sent"
    );
    assert!(alive(fixture.pid(".fake-pid")), "the attempt is kept");
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 第二轮复核第 2 条：取消只认自己开的那一次 ─────────────

const ATTEMPT_A: &str = "attempt-aaaaaaaa-1111";
const ATTEMPT_B: &str = "attempt-bbbbbbbb-2222";

/// 页面在关、开始的应答还没回来时发的取消带着页面自己的编号：对不上就不取消
/// （那是别的窗口开的）；对得上，正在起的也收得掉。
#[tokio::test]
async fn a_cancel_by_attempt_only_ends_the_attempt_that_page_started() {
    let fixture = Fixture::new("slow");
    let login = login();
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        tokio::spawn(async move { login.start_as(&home, Some(ATTEMPT_A)).await })
    };
    fixture.reached(".fake-pid").await;
    // 别的窗口的页面在关
    assert!(!login.cancel(CancelTarget::Attempt(ATTEMPT_B)).await);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        alive(fixture.pid(".fake-pid")),
        "someone else's attempt is left alone"
    );
    // 自己的页面在关
    assert!(login.cancel(CancelTarget::Attempt(ATTEMPT_A)).await);
    let reply = starting.await.unwrap();
    assert_eq!(reply.error, Some(CcrLoginError::Cancelled), "{reply:?}");
    assert!(gone(fixture.pid(".fake-pid")).await);

    // 已经给出链接的（开始的应答在路上丢了）：一样只认编号
    fixture.set_mode("ok");
    let reply = login.start_as(&fixture.home, Some(ATTEMPT_A)).await;
    assert!(reply.ok, "{reply:?}");
    let pid = fixture.pid(".fake-pid");
    assert!(!login.cancel(CancelTarget::Attempt(ATTEMPT_B)).await);
    assert!(alive(pid));
    assert!(login.cancel(CancelTarget::Attempt(ATTEMPT_A)).await);
    assert!(gone(pid).await);

    // 没带编号开的那一次：带编号的取消谁也对不上；用户点「取消那一次」照旧能取消
    let reply = login.start(&fixture.home).await;
    assert!(reply.ok, "{reply:?}");
    let pid = fixture.pid(".fake-pid");
    assert!(!login.cancel(CancelTarget::Attempt(ATTEMPT_A)).await);
    assert!(!login.cancel(CancelTarget::Attempt("")).await);
    assert!(alive(pid));
    assert!(login.cancel(CancelTarget::Current).await);
    assert!(gone(pid).await);
}

/// 编号的形状不对（太短、太长、有别的字符）当没带；接口上带了编号就不会退回成
/// 「取消现在这一次」。
#[tokio::test]
async fn a_malformed_attempt_id_never_matches_anything() {
    assert!(valid_attempt(ATTEMPT_A));
    for bad in [
        "",
        "short",
        "has space-12345",
        "quote\"-12345678",
        &"a".repeat(ATTEMPT_MAX + 1),
    ] {
        assert!(!valid_attempt(bad), "{bad:?}");
    }
    // 恰好给一个才算数。什么都没给不是「取消现在这一次」，那个要明说
    let fields = CancelTarget::from_fields;
    assert_eq!(fields(None, None, Some(true)), Some(CancelTarget::Current));
    assert_eq!(
        fields(Some("h"), None, None),
        Some(CancelTarget::Handle("h"))
    );
    assert_eq!(
        fields(None, Some(""), None),
        Some(CancelTarget::Attempt(""))
    );
    for (handle, attempt, current) in [
        (None, None, None),
        (None, None, Some(false)),
        (Some("h"), Some("a"), None),
        (Some("h"), None, Some(true)),
        (None, Some("a"), Some(true)),
        (None, Some("a"), Some(false)),
    ] {
        assert_eq!(
            fields(handle, attempt, current),
            None,
            "{handle:?} {attempt:?} {current:?}"
        );
    }

    let fixture = Fixture::new("ok");
    let login = login();
    let reply = login.start_as(&fixture.home, Some("has space-12345")).await;
    assert!(reply.ok, "{reply:?}");
    assert!(!login.cancel(CancelTarget::Attempt("has space-12345")).await);
    assert!(alive(fixture.pid(".fake-pid")));
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 复核第 2 条：只拦 Claude 的新连接 ─────────────

/// 开始登录时：有一条 Claude 连接正在建，就等它建完再看（不会漏看它）。
#[tokio::test]
async fn start_waits_for_a_claude_connection_that_is_being_established() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let establishing = manager.claude_launch_in_progress_for_test().await;

    let waiting = tokio::time::timeout(
        Duration::from_millis(400),
        start_with(&login, &fixture.home, &manager, &db.conn, false, None),
    )
    .await;
    assert!(waiting.is_err(), "start went ahead: {waiting:?}");
    assert!(fixture.read(".fake-calls").is_none(), "nothing was started");

    drop(establishing);
    let reply = start_with(&login, &fixture.home, &manager, &db.conn, false, None).await;
    assert!(reply.ok, "{reply:?}");
    login.cancel(CancelTarget::Current).await;
}

/// 完成、退出登录时也一样（第三轮复核 R49）：有一条 Claude 连接正在建，就等它建完再看。
/// 不等的话，它建好以后拿的是旧账户，还会把旧账户写回去。
#[tokio::test]
async fn finish_and_sign_out_wait_for_a_claude_connection_that_is_being_established() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let handle = started(&login, &fixture).await;
    let establishing = manager.claude_launch_in_progress_for_test().await;

    let short = Duration::from_millis(400);
    let finishing = finish_with(&login, &manager, &db.conn, &handle, CODE, true);
    assert!(tokio::time::timeout(short, finishing).await.is_err());
    assert!(fixture.read(".fake-got").is_none(), "the code was not sent");

    fixture.sign_in_as_old();
    let leaving = sign_out_with(&login, &fixture.home, &manager, &db.conn, true);
    assert!(tokio::time::timeout(short, leaving).await.is_err());
    assert!(fixture.credentials().is_some());
    let calls = fixture.read(".fake-calls").unwrap();
    assert!(!calls.contains("auth logout"), "{calls}");

    // 等着的时候那条连接建好了、开始回复：完成和退出都看得到它
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection("claude-new", AgentType::ClaudeCode, None, emitter)
        .await;
    edit_state(&manager, "claude-new", |s| s.turn_in_flight = true).await;
    drop(establishing);
    let held = finish_with(&login, &manager, &db.conn, &handle, CODE, true).await;
    assert_eq!(held.error, Some(CcrLoginError::SessionsBusy), "{held:?}");
    let held = sign_out_with(&login, &fixture.home, &manager, &db.conn, true).await;
    assert_eq!(held.error, Some(CcrLoginError::SessionsBusy), "{held:?}");
    login.cancel(CancelTarget::Current).await;
}

/// 完成登录在等一条正在建的 Claude 连接，这时候那一次登录被取消了：换不成账户了，开着的会话
/// 就不该白白断掉。
#[tokio::test]
async fn a_finish_that_lost_its_login_while_waiting_ends_no_session() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let handle = started(&login, &fixture).await;
    let _commands = live_claude(&manager, "claude-idle").await;
    let establishing = manager.claude_launch_in_progress_for_test().await;
    let finishing = finish_in_background(&login, &manager, &db.conn, &handle);
    // 单线程的运行时：让出几次，它就过了第一次检查、停在等那条连接上
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert!(login.cancel(CancelTarget::Current).await);
    drop(establishing);

    let reply = finishing.await.unwrap();
    assert_eq!(reply.error, Some(CcrLoginError::NotPending), "{reply:?}");
    assert!(manager.get_state("claude-idle").await.is_some());
}

/// 完成登录等子进程的那段时间：Claude 的新连接等着，别的智能体照常建。请求断了也一样，
/// 一直拦到那个任务做完。
#[tokio::test]
async fn finishing_keeps_out_new_claude_connections_but_not_other_agents() {
    let fixture = Fixture::new("gate");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let start = start_with(&login, &fixture.home, &manager, &db.conn, false, None).await;
    let handle = start.handle.clone().unwrap();
    assert!(!manager.new_connections_locked_out(AgentType::ClaudeCode));

    let finishing = finish_in_background(&login, &manager, &db.conn, &handle);
    fixture.reached(".fake-got").await;
    let locked = |agent| manager.new_connections_locked_out(agent);
    for round in ["while the request waits", "after it went away"] {
        assert!(locked(AgentType::ClaudeCode), "{round}");
        assert!(!locked(AgentType::Codex), "{round}");
        assert!(!locked(AgentType::Gemini), "{round}");
        finishing.abort();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    fixture.allow(".fake-go");
    until("the lockout to end", || !locked(AgentType::ClaudeCode)).await;
    assert!(fixture.credentials().is_some());
}

/// 像一个 HTTP 请求那样跑「完成登录」：`abort` 就是请求断了（处理它的 future 被丢掉）。
fn finish_in_background(
    login: &CcrLogin,
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
    handle: &str,
) -> tokio::task::JoinHandle<CcrLoginReply> {
    let (login, manager, db) = (login.clone(), manager.clone_ref(), db.clone());
    let handle = handle.to_string();
    tokio::spawn(async move { finish_with(&login, &manager, &db, &handle, CODE, true).await })
}

// ───────────── 第三轮复核第 6 条：授权码交出去以后，请求断了照样做完 ─────────────

/// 请求断了：子进程不收，做完写好登录文件，状态里从「正在完成」变成「这一次成了」，中间
/// 没有两样都看不到的时候。页面重新打开靠这个接着看、补记审计。
#[tokio::test]
async fn a_finish_whose_request_went_away_is_carried_through() {
    let fixture = Fixture::new("gate");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let handle = started(&login, &fixture).await;
    let pid = fixture.pid(".fake-pid");
    let finishing = finish_in_background(&login, &manager, &db.conn, &handle);
    fixture.reached(".fake-got").await;
    finishing.abort();
    assert!(finishing.await.unwrap_err().is_cancelled());

    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(alive(pid), "the helper goes on without the request");
    let seen = login.account(&fixture.home).await;
    assert!(seen.finishing && seen.pending_secs.is_some(), "{seen:?}");
    assert_eq!(seen.recent, vec![]);
    // 这时候别的窗口不能再开一个
    let second = login.start(&fixture.home).await;
    assert_eq!(second.error, Some(CcrLoginError::Busy));

    fixture.allow(".fake-go");
    until("the result", || {
        let slot = lock(&login.slot);
        let finishing = matches!(slot.state, SlotState::Finishing { .. });
        assert!(finishing || !slot.recent.is_empty(), "neither of the two");
        !finishing
    })
    .await;
    assert!(fixture.credentials().is_some());
    assert_eq!(fixture.read(".fake-code").as_deref(), Some(CODE));
    assert!(gone(pid).await);
    let seen = login.account(&fixture.home).await;
    assert!(!seen.finishing && seen.pending_secs.is_none());
    assert!(seen.logged_in);
    assert_eq!(
        seen.recent,
        vec![CcrAttempt {
            handle,
            error: None
        }]
    );
}

/// 请求断了以后，超时和停服务照旧把整棵子进程树收掉，结果记成没成。
#[tokio::test]
async fn an_abandoned_finish_still_ends_its_tree_on_timeout_and_shutdown() {
    for by_shutdown in [false, true] {
        let fixture = Fixture::new("gate");
        let login = login();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let handle = started(&login, &fixture).await;
        let (parent, child) = (fixture.pid(".fake-pid"), fixture.pid(".fake-child"));
        let finishing = finish_in_background(&login, &manager, &db.conn, &handle);
        fixture.reached(".fake-got").await;
        finishing.abort();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(alive(parent) && alive(child), "shutdown={by_shutdown}");

        if by_shutdown {
            login.shutdown().await;
        } else {
            login.clock.advance(roomy().finish_wait);
        }
        assert!(gone(parent).await && gone(child).await);
        until("the slot", || login.busy_secs().is_none()).await;
        assert!(fixture.credentials().is_none());
        assert!(!manager.new_connections_locked_out(AgentType::ClaudeCode));
        let error = login.account(&fixture.home).await.recent[0].error;
        assert_eq!(
            error,
            Some(if by_shutdown {
                CcrLoginError::Failed
            } else {
                CcrLoginError::Unreachable
            })
        );
    }
}

/// 授权码交出去以后收不回来（第三轮复核 R33、R50、R51）：三种取消都说没取消成，子进程
/// 还在，那一次照样做完。
#[tokio::test]
async fn a_login_being_finished_cannot_be_cancelled() {
    let fixture = Fixture::new("gate");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let reply = login.start_as(&fixture.home, Some(ATTEMPT_A)).await;
    let handle = reply.handle.expect("started");
    let pid = fixture.pid(".fake-pid");
    let finishing = finish_in_background(&login, &manager, &db.conn, &handle);
    fixture.reached(".fake-got").await;
    for target in [
        CancelTarget::Current,
        CancelTarget::Handle(&handle),
        CancelTarget::Attempt(ATTEMPT_A),
    ] {
        assert!(!login.cancel(target).await, "{target:?}");
        assert!(alive(pid), "{target:?}");
        assert!(login.busy_secs().is_some(), "{target:?}");
    }
    fixture.allow(".fake-go");
    let done = finishing.await.unwrap();
    assert!(done.ok, "{done:?}");
    assert!(fixture.credentials().is_some());
}

// ───────────── 复核第 3 条：正在起的时候取消 ─────────────

/// 链接还没出来，另一个窗口点了「取消那一次」：登记下来（回 true），起好就立刻收掉，
/// 开始的那个请求得到「被取消了」，位置还回去。
#[tokio::test]
async fn cancel_while_starting_is_recorded_and_the_helper_is_ended_at_once() {
    let fixture = Fixture::new("slow");
    let login = login();
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        tokio::spawn(async move { login.start(&home).await })
    };
    fixture.reached(".fake-pid").await;
    let seen = login.account(&fixture.home).await;
    assert!(seen.pending_secs.is_some(), "another window sees it");
    assert!(!seen.finishing);
    // 带句柄的认不出它（句柄还没有）
    assert!(!login.cancel(CancelTarget::Handle("not-yet")).await);
    assert!(
        login.cancel(CancelTarget::Current).await,
        "the cancel is recorded"
    );

    let reply = starting.await.unwrap();
    assert_eq!(reply.error, Some(CcrLoginError::Cancelled), "{reply:?}");
    assert_eq!(reply.handle, None);
    assert_eq!(reply.auth_url, None);
    assert!(gone(fixture.pid(".fake-pid")).await);
    assert_eq!(login.account(&fixture.home).await.pending_secs, None);

    fixture.set_mode("ok");
    assert!(
        login.start(&fixture.home).await.ok,
        "the slot is free again"
    );
    login.cancel(CancelTarget::Current).await;
}

/// 开始和取消同时来，谁先谁后都行，但不能有「取消说成了、子进程还在等」。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_racing_a_start_never_leaves_a_helper_behind() {
    for round in 0..12u64 {
        let fixture = Fixture::new("ok");
        let login = login();
        let starting = {
            let (login, home) = (login.clone(), fixture.home.clone());
            tokio::spawn(async move { login.start(&home).await })
        };
        tokio::time::sleep(Duration::from_millis(round * 9)).await;
        let cancelled = login.cancel(CancelTarget::Current).await;
        let reply = starting.await.unwrap();
        if cancelled {
            // 取消赢了：要么没起成，要么起成了又被收掉
            if let Some(handle) = reply.handle.as_deref() {
                assert_eq!(
                    login.finish(handle, CODE, ()).await.error,
                    Some(CcrLoginError::NotPending),
                    "round {round}"
                );
            } else {
                assert_eq!(reply.error, Some(CcrLoginError::Cancelled), "round {round}");
            }
            assert_eq!(login.busy_secs(), None, "round {round}");
            if fixture.read(".fake-pid").is_some() {
                assert!(gone(fixture.pid(".fake-pid")).await, "round {round}");
            }
        } else {
            // 取消来得太早（还没开始）：这次登录照常
            assert!(reply.ok, "round {round}: {reply:?}");
            assert!(login.cancel(CancelTarget::Current).await);
            assert!(gone(fixture.pid(".fake-pid")).await);
        }
    }
}

// ───────────── 复核第 4 条：停服务收三种 ─────────────

/// 正在起的：收掉，不会起好以后又冒出一个等授权码的；之后也不再起新的。
#[tokio::test]
async fn shutdown_ends_an_attempt_that_is_still_starting() {
    let fixture = Fixture::new("slow");
    let login = login();
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        tokio::spawn(async move { login.start(&home).await })
    };
    fixture.reached(".fake-pid").await;
    let pid = fixture.pid(".fake-pid");
    login.shutdown().await;
    assert!(gone(pid).await);
    let reply = starting.await.unwrap();
    assert!(!reply.ok && reply.auth_url.is_none(), "{reply:?}");
    assert_eq!(login.busy_secs(), None);

    // 停了以后不再起
    fixture.set_mode("ok");
    let calls = fixture.read(".fake-calls").unwrap();
    let again = login.start(&fixture.home).await;
    assert_eq!(again.error, Some(CcrLoginError::Disabled));
    assert_eq!(fixture.read(".fake-calls").unwrap(), calls);
}

/// 正在完成的：收掉，登录文件没写。
#[tokio::test]
async fn shutdown_ends_an_attempt_that_is_finishing() {
    let fixture = Fixture::new("hang");
    // 期限远在等得起的时间以外：回来了就说明不是等到超时
    let login = CcrLogin::new(Limits {
        finish_wait: PATIENCE * 100,
        ..roomy()
    });
    let handle = started(&login, &fixture).await;
    let pid = fixture.pid(".fake-pid");
    let finishing = {
        let login = login.clone();
        tokio::spawn(async move { login.finish(&handle, CODE, ()).await })
    };
    fixture.reached(".fake-got").await;
    assert!(alive(pid));
    login.shutdown().await;
    assert!(gone(pid).await);
    let reply = tokio::time::timeout(PATIENCE, finishing)
        .await
        .expect("did not wait for the timeout")
        .unwrap();
    assert!(!reply.ok, "{reply:?}");
    assert!(fixture.credentials().is_none());
    assert_eq!(login.busy_secs(), None);
}

// ───────────── 复核「要补的测试」 ─────────────

/// 链接里带用户名、密码（主机是中继也不行）：整次作废。
#[tokio::test]
async fn a_link_with_a_user_name_voids_the_attempt() {
    // 只带用户名、只带密码各走一遍：两个条件少查哪一个都会红
    for mode in ["userinfo", "userinfo-pw"] {
        let fixture = Fixture::new(mode);
        let login = login();
        let reply = login.start(&fixture.home).await;
        assert_eq!(reply.error, Some(CcrLoginError::BadHost), "{mode}");
        assert_eq!(reply.auth_url, None, "{mode}");
        let text = json(&reply);
        assert!(!text.contains("someone") && !text.contains("pw@"), "{text}");
        assert!(gone(fixture.pid(".fake-pid")).await, "{mode}");
    }
}

/// 失败分类的先后：授权码被拒（invalid_grant）最先认，哪怕那句话里有 timeout；
/// 4xx 和 5xx 同时出现算被拒；只有 5xx、连不上的各种说法算连不上。
#[test]
fn failure_classes_are_picked_in_a_fixed_order() {
    let class =
        |stdout: &str, stderr: &str| classify_failure(&[stdout.to_string(), stderr.to_string()]);
    use CcrLoginError::*;
    let mut wrong = Vec::new();
    for (stdout, stderr, expected) in [
        ("", "invalid_grant: code expired, timeout", Rejected),
        ("", "INVALID_GRANT after request timed out", Rejected),
        ("invalid_grant", "status code 429", Rejected),
        (
            "",
            "status code 503\nCouldn't log in: That code wasn't accepted.",
            Rejected,
        ),
        (
            "Couldn't log in: That code wasn't accepted.",
            "too many requests",
            Rejected,
        ),
        (
            "",
            "Couldn't log in: That code wasn't accepted. It may be incomplete, expired.",
            Rejected,
        ),
        ("", "Request failed with status code 429", RateLimited),
        ("status code 503", "Too Many Requests", RateLimited),
        ("", "status code 502 then status code 400", Rejected),
        ("status code 500", "status code 403", Rejected),
        ("", "Request failed with status code 502", Unreachable),
        (
            "",
            "Unable to connect. Is the computer able to access the url?",
            Unreachable,
        ),
        ("", "timeout of 30000ms exceeded", Unreachable),
        ("", "could not save network settings", Failed),
        ("", "", Failed),
    ] {
        let got = class(stdout, stderr);
        if got != expected {
            wrong.push(format!(
                "{stdout:?} / {stderr:?}: {got:?}, expected {expected:?}"
            ));
        }
    }
    // 一次把分错的都列出来
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// 授权码两头带空格、换行：去掉以后原样交给子进程；中间有换行的不收。
#[tokio::test]
async fn a_code_pasted_with_surrounding_whitespace_reaches_ccr_trimmed() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;

    let two_lines = format!("{}\n{}", &CODE[..20], &CODE[20..]);
    let bad = login.finish(&handle, &two_lines, ()).await;
    assert_eq!(bad.error, Some(CcrLoginError::BadCode));
    assert!(fixture.read(".fake-code").is_none());

    let padded = format!(" \t{CODE} \r\n");
    let done = login.finish(&handle, &padded, ()).await;
    assert!(done.ok, "{done:?}");
    assert_eq!(fixture.read(".fake-code").as_deref(), Some(CODE));
}

/// 没有运行时的时候（进程在退出）丢掉等着的登录：整棵树当场收掉，离开了进程组的也算。
#[test]
fn dropping_a_pending_attempt_without_a_runtime_ends_the_whole_tree() {
    let fixture = Fixture::new("tree-far");
    let login = login();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let reply = runtime.block_on(login.start(&fixture.home));
    assert!(reply.ok, "{reply:?}");
    // 领头的、它的孩子、离开了进程组的（只有照树收才收得到）、父进程已经没了还留在组里的
    // （只有对整组发信号才收得到）。两种收法少一种，就有一个留下来
    let names = [".fake-pid", ".fake-child", ".fake-far", ".fake-orphan"];
    let pids = names.map(|name| fixture.pid(name));
    assert!(pids.iter().all(|pid| alive(*pid)));
    // 运行时先没了（到点作废的那个任务跟着没了），再丢登录
    drop(runtime);
    assert!(tokio::runtime::Handle::try_current().is_err());
    drop(login);
    let deadline = Instant::now() + PATIENCE;
    while pids.iter().any(|pid| alive(*pid)) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let survivors: Vec<_> = names
        .iter()
        .zip(pids)
        .filter(|(_, pid)| alive(*pid))
        .map(|(name, _)| *name)
        .collect();
    assert!(survivors.is_empty(), "survived: {survivors:?}");
}

/// 子进程自己不开浏览器：`BROWSER` 指向一个什么都不做的程序。
#[tokio::test]
async fn the_helper_is_told_not_to_open_a_browser() {
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    assert!(login.finish(&handle, CODE, ()).await.ok);
    let env = fixture.read(".fake-env").unwrap();
    assert!(env.lines().count() >= 2);
    for line in env.lines() {
        assert!(
            matches!(line, "BROWSER=/usr/bin/true" | "BROWSER=/bin/true"),
            "{line}"
        );
    }
}

/// 完成过的每一次在状态里都有结果：成了的、没成的（带分类）。请求断了的页面拿自己的句柄来
/// 认：下一次登录的结果不会把它顶掉。只留最近几次。
#[tokio::test]
async fn status_keeps_the_results_of_the_latest_attempts() {
    let fixture = Fixture::new("reject");
    let login = login();
    let failed = started(&login, &fixture).await;
    assert_eq!(login.account(&fixture.home).await.recent, vec![]);
    assert!(!login.finish(&failed, CODE, ()).await.ok);

    fixture.set_mode("ok");
    let handle = started(&login, &fixture).await;
    let done = login.finish(&handle, CODE, ()).await;
    let expected = vec![
        CcrAttempt {
            handle: failed,
            error: Some(CcrLoginError::Rejected),
        },
        CcrAttempt {
            handle,
            error: None,
        },
    ];
    assert_eq!(done.account.unwrap().recent, expected);
    // 没交过授权码的（取消的、过期的）不算
    started(&login, &fixture).await;
    login.cancel(CancelTarget::Current).await;
    assert_eq!(login.account(&fixture.home).await.recent, expected);

    let claim = |n: u64| {
        let mut slot = lock(&login.slot);
        slot.generation += 1;
        let claim = Claim {
            slot: Arc::clone(&login.slot),
            generation: slot.generation,
        };
        drop(slot);
        claim.settle(format!("later-{n}"), None);
    };
    (0..RECENT_MAX as u64).for_each(claim);
    let recent = login.account(&fixture.home).await.recent;
    assert_eq!(recent.len(), RECENT_MAX);
    assert_eq!(recent[0].handle, "later-0", "the oldest ones go first");
}

// ───────────── 第三轮复核第 1 条：从看到断，中间收不进消息 ─────────────

fn hello() -> Vec<crate::acp::types::PromptInputBlock> {
    vec![crate::acp::types::PromptInputBlock::Text {
        text: "hello".to_string(),
    }]
}

async fn live_claude(
    manager: &ConnectionManager,
    id: &str,
) -> tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand> {
    let emitter = crate::web::event_bridge::EventEmitter::Noop;
    manager
        .insert_test_connection_live(id, AgentType::ClaudeCode, None, emitter)
        .await
}

fn send_hello(
    manager: &ConnectionManager,
    id: &'static str,
) -> tokio::task::JoinHandle<Result<(), crate::acp::error::AcpError>> {
    let manager = manager.clone_ref();
    tokio::spawn(async move { manager.send_prompt(id, hello()).await })
}

/// 用户的消息收了一半：真的 `send_prompt` 停在等命令通道有空位上，状态里还是「已连接、没有
/// 在回复」。闸门只看状态的话会当它空闲，把连接断掉，那条消息就没了。开始、完成、退出三处都
/// 要算它正在回复：不断、不往下做；通道一空，消息照常送到。
///
/// 不靠掐时间：消息停在那里，直到测试把通道放开。
#[tokio::test]
async fn a_message_being_accepted_keeps_its_session_in_all_three_places() {
    for place in ["start", "finish", "sign out"] {
        let fixture = Fixture::new("ok");
        fixture.sign_in_as_old();
        let old = fixture.credentials();
        let login = login();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let handle = match place {
            "finish" => Some(started(&login, &fixture).await),
            _ => None,
        };
        let mut commands = live_claude(&manager, "claude-a").await;
        manager.fill_command_channel_for_test("claude-a").await;
        let sending = send_hello(&manager, "claude-a");
        let prompt_lock = manager.prompt_lock_for_test("claude-a").await;
        until("the message to be half way in", || {
            prompt_lock.try_lock().is_err()
        })
        .await;
        let state = manager.get_state("claude-a").await.unwrap();
        assert!(!state.read().await.turn_in_flight, "nothing to see yet");

        let conn = &db.conn;
        let reply = match &handle {
            Some(handle) => finish_with(&login, &manager, conn, handle, CODE, true).await,
            None if place == "start" => {
                start_with(&login, &fixture.home, &manager, conn, true, None).await
            }
            None => sign_out_with(&login, &fixture.home, &manager, conn, true).await,
        };
        assert_eq!(
            reply.error,
            Some(CcrLoginError::SessionsBusy),
            "{place}: {reply:?}"
        );
        assert_eq!(reply.sessions.len(), 1, "{place}");
        assert_eq!(reply.sessions[0].state, CcrSessionState::Replying);
        assert_eq!(manager.list_connections().await.len(), 1, "{place}");
        assert_eq!(fixture.credentials(), old, "{place}");
        assert!(fixture.read(".fake-got").is_none(), "{place}");

        // 通道空了：消息送到，这一轮开始
        let arrives = async {
            while let Some(command) = commands.recv().await {
                if matches!(
                    command,
                    crate::acp::connection::ConnectionCommand::Prompt { .. }
                ) {
                    return true;
                }
            }
            false
        };
        let arrived = tokio::time::timeout(PATIENCE, arrives).await;
        assert_eq!(arrived, Ok(true), "{place}: the message was dropped");
        sending.await.unwrap().expect("the message was accepted");
        assert!(state.read().await.turn_in_flight, "{place}");
        login.cancel(CancelTarget::Current).await;
    }
}

/// 复核报告里的 P1：闸门正在一条一条看的时候，另一个会话里来了一条消息。谁先谁后都行，
/// 只有一条不能破：消息说收下了，它的连接就不能被断掉；被断掉的，发消息的人要得到报错。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_racing_the_gate_is_either_kept_or_refused() {
    for round in 0..20 {
        let fixture = Fixture::new("ok");
        let login = login();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let _a = live_claude(&manager, "claude-a").await;
        let _b = live_claude(&manager, "claude-b").await;
        // 应用一个事件的时候就会这样写着状态：闸门看到这一条要停一下
        let state_b = manager.get_state("claude-b").await.unwrap();
        let writing_b = state_b.write().await;
        let starting = {
            let (login, home) = (login.clone(), fixture.home.clone());
            let (manager, conn) = (manager.clone_ref(), db.conn.clone());
            tokio::spawn(
                async move { start_with(&login, &home, &manager, &conn, true, None).await },
            )
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        let mut sending = send_hello(&manager, "claude-a");
        let early = tokio::time::timeout(Duration::from_millis(100), &mut sending).await;
        drop(writing_b);
        let sent = match early {
            Ok(done) => done.unwrap(),
            Err(_) => sending.await.unwrap(),
        };
        let reply = starting.await.unwrap();
        let kept = manager.get_state("claude-a").await.is_some();
        assert_eq!(sent.is_ok(), kept, "round {round}: {sent:?} {reply:?}");
        assert_eq!(reply.ok, !kept, "round {round}: {reply:?}");
        login.cancel(CancelTarget::Current).await;
    }
}

/// 看完、判成可以断以后，锁要一直拿到连接真的摘掉：这中间放开的话，等着锁的那条消息会被
/// 收下，再跟着连接一起没了。让闸门停在「判完了、正要摘」上看锁还在不在它手里。
#[tokio::test]
async fn the_prompt_locks_are_held_until_the_connections_are_gone() {
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let _commands = live_claude(&manager, "claude-a").await;
    let prompt_lock = manager.prompt_lock_for_test("claude-a").await;
    let state = manager.get_state("claude-a").await.unwrap();

    // 先停在看状态那一步（锁已经拿到、连接表已经放开）
    let writing = state.write().await;
    let starting = {
        let (login, home) = (login.clone(), fixture.home.clone());
        let (manager, conn) = (manager.clone_ref(), db.conn.clone());
        tokio::spawn(async move { start_with(&login, &home, &manager, &conn, true, None).await })
    };
    until("the gate to take the lock", || {
        prompt_lock.try_lock().is_err()
    })
    .await;
    // 占住连接表：闸门看完、判完，停在摘连接上
    let connections = manager.connections.lock().await;
    drop(writing);
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(
            prompt_lock.try_lock().is_err(),
            "let go before the connection was gone"
        );
    }
    assert!(connections.contains_key("claude-a"));
    drop(connections);

    assert!(starting.await.unwrap().ok);
    assert!(manager.get_state("claude-a").await.is_none());
    assert!(prompt_lock.try_lock().is_ok());
    login.cancel(CancelTarget::Current).await;
}

// ───────────── 第三轮复核第 2 条：等着自动续跑的会话 ─────────────

/// 一个绑了对话的 Claude 会话，上一轮因为服务暂时不可用断了，在等自动续跑。
async fn waiting_to_resume(
    manager: &ConnectionManager,
    db: &crate::db::AppDatabase,
    folder: &Path,
) -> Arc<AutoResume> {
    use crate::acp::types::{AcpEvent, EventEnvelope, SessionFailureRecord};
    use crate::db::test_helpers::{seed_conversation, seed_folder};
    let service = Arc::new(AutoResume::new(
        manager.clone_ref(),
        crate::db::AppDatabase {
            conn: db.conn.clone(),
        },
        crate::web::event_bridge::EventEmitter::Noop,
    ));
    let folder_id = seed_folder(db, folder.to_str().unwrap()).await;
    let conversation_id = seed_conversation(db, folder_id, AgentType::ClaudeCode).await;
    let _commands = live_claude(manager, "claude-waiting").await;
    edit_state(manager, "claude-waiting", |s| {
        s.conversation_id = Some(conversation_id);
        s.folder_id = Some(folder_id);
    })
    .await;
    let failure = AcpEvent::SessionFailure {
        record: SessionFailureRecord {
            id: "turn-1:error".into(),
            revision: 1,
            category: "service".into(),
            severity: "error".into(),
            title: "API Error: 503 upstream unavailable".into(),
            details: None,
            actions: vec!["retry".into()],
            resolved: false,
        },
    };
    let ended = AcpEvent::TurnComplete {
        session_id: "s".into(),
        stop_reason: "end_turn".into(),
        agent_type: "ClaudeCode".into(),
    };
    for payload in [failure, ended] {
        service
            .on_event(&EventEnvelope {
                seq: 1,
                connection_id: "claude-waiting".into(),
                payload,
            })
            .await;
    }
    assert!(service.is_waiting("claude-waiting").await);
    service
}

/// 在等自动续跑的会话不叫「空闲」：只确认了断开空闲的，开始、完成、退出都不断它，列出来是
/// 单独一档；看着这一档确认了才断。断开以后那条「继续」不会再发。
#[tokio::test]
async fn a_session_waiting_to_resume_needs_its_own_confirmation() {
    let fixture = Fixture::new("ok");
    fixture.sign_in_as_old();
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let handle = started(&login, &fixture).await;
    let service = waiting_to_resume(&manager, &db, &fixture.path("project-x")).await;
    let bench = Workbench {
        manager: &manager,
        db: &db.conn,
        resume: Some(Arc::clone(&service)),
    };
    let another = login.clone();
    let fresh = CcrLogin::new(roomy());
    for confirmed in [idle_only(false), idle_only(true)] {
        for reply in [
            super::start_with(&fresh, &fixture.home, &bench, confirmed, None).await,
            super::finish_with(&another, &bench, &handle, CODE, confirmed).await,
            super::sign_out_with(&another, &fixture.home, &bench, confirmed).await,
        ] {
            assert_eq!(reply.error, Some(CcrLoginError::SessionsIdle), "{reply:?}");
            assert_eq!(reply.sessions.len(), 1);
            assert_eq!(reply.sessions[0].state, CcrSessionState::Resuming);
        }
    }
    assert!(service.is_waiting("claude-waiting").await);
    assert_eq!(manager.list_connections().await.len(), 1);
    assert!(fixture.read(".fake-got").is_none());

    let agreed = CcrConfirmed {
        idle: false,
        resuming: true,
    };
    let done = super::finish_with(&login, &bench, &handle, CODE, agreed).await;
    assert!(done.ok, "{done:?}");
    assert!(manager.list_connections().await.is_empty());
    service.fire_due(u64::MAX).await;
    assert!(!service.is_waiting("claude-waiting").await, "it gave up");
}

// ───────────── 第三轮复核第 3 条：跑满一小时、计数已经清掉的后台任务 ─────────────

/// 两小时前起的后台命令，只有 watcher 看得见。watcher 到点把计数清成 0（侧栏不再显示），
/// 闸门照样算它「有后台任务」，中间没有一刻两边都没有；用户在会话里停掉它，记号才去掉。
#[tokio::test]
async fn a_background_task_past_the_keepalive_still_blocks_until_it_is_seen_to_end() {
    use crate::acp::background_watch::{spawn_if_claude, PromptLedger};
    use crate::acp::types::{BackgroundOutstandingTask, BackgroundTaskKind};
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let _commands = live_claude(&manager, "claude-long").await;
    edit_state(&manager, "claude-long", |s| {
        s.external_id = Some("s-long".into());
        s.background_outstanding = 1;
        s.background_outstanding_tasks = vec![BackgroundOutstandingTask {
            task_id: "bash1".into(),
            kind: BackgroundTaskKind::Shell,
            tool_use_id: Some("toolu_1".into()),
            description: None,
            started_at_ms: chrono::Utc::now().timestamp_millis() - 2 * 3600 * 1000,
        }];
    })
    .await;
    let transcript = fixture.path("projects/-tmp-project/s-long.jsonl");
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    std::fs::write(&transcript, "").unwrap();
    let state = manager.get_state("claude-long").await.unwrap();
    let _watch = spawn_if_claude(
        "claude-long",
        AgentType::ClaudeCode,
        Arc::clone(&state),
        crate::web::event_bridge::EventEmitter::Noop,
        "/tmp".into(),
        PromptLedger::shared(),
        fixture.path("projects"),
    )
    .expect("a Claude connection gets a watcher");

    let marked = || {
        let s = state.try_read().ok()?;
        assert!(
            s.background_outstanding > 0 || !s.background_expired_tasks.is_empty(),
            "neither counted nor marked"
        );
        (s.background_outstanding == 0).then(|| s.background_pending())
    };
    let mut pending = None;
    until("the count to be dropped", || {
        pending = marked();
        pending.is_some()
    })
    .await;
    assert_eq!(
        pending.unwrap().0,
        0,
        "the sidebar shows nothing, as before"
    );

    let start = |confirmed| start_with(&login, &fixture.home, &manager, &db.conn, confirmed, None);
    let held = start(true).await;
    assert_eq!(held.error, Some(CcrLoginError::SessionsBusy), "{held:?}");
    assert_eq!(held.sessions[0].state, CcrSessionState::Background);

    // 用户叫 Claude 停掉它
    let kill = serde_json::json!({
        "type": "assistant", "uuid": "a-kill", "timestamp": "2026-12-24T03:00:00.000Z",
        "message": { "role": "assistant", "content": [
            { "type": "tool_use", "id": "toolu_k", "name": "KillShell",
              "input": { "shell_id": "bash1" } }
        ] }
    });
    std::fs::write(&transcript, format!("{kill}\n")).unwrap();
    until("the mark to go", || {
        state
            .try_read()
            .is_ok_and(|s| s.background_expired_tasks.is_empty())
    })
    .await;
    let asked = start(false).await;
    assert_eq!(asked.sessions[0].state, CcrSessionState::Idle, "{asked:?}");
}

// ───────────── 第三轮复核第 5 条：被拦住的列表 ─────────────

/// 每个会话说得出在哪个文件夹、什么时候开的、点哪里能过去。委派的子会话指向最上面那个
/// 会话；没绑对话的按智能体自己的会话号找；没有对话记录的说目录名和连接建立的时间。
#[tokio::test]
async fn blocked_sessions_say_where_they_are_and_how_to_get_there() {
    use crate::acp::delegation::spawner::DelegationLink;
    use crate::db::service::{conversation_service, folder_service};
    use crate::db::test_helpers::{seed_conversation, seed_folder};
    let fixture = Fixture::new("ok");
    let login = login();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let conn = &db.conn;
    let manager = ConnectionManager::new();
    let project = seed_folder(&db, fixture.path("project-x").to_str().unwrap()).await;
    let nicknamed = seed_folder(&db, fixture.path("project-y").to_str().unwrap()).await;
    folder_service::update_folder_alias(conn, nicknamed, Some("我的项目".into()))
        .await
        .unwrap();
    let created_at = |id: i32| async move {
        let found = conversation_service::get_by_id(conn, id).await.unwrap();
        found.created_at.timestamp_millis()
    };
    let claude = AgentType::ClaudeCode;

    // 普通的，有标题
    let titled = seed_conversation(&db, project, claude).await;
    conversation_service::update_title(conn, titled, "修登录".into())
        .await
        .unwrap();
    // Codex 会话委派的 Claude 子会话，没有标题
    let parent = seed_conversation(&db, nicknamed, AgentType::Codex).await;
    let link = DelegationLink {
        parent_conversation_id: parent,
        parent_tool_use_id: "toolu_p".into(),
        delegation_call_id: "call-1".into(),
        assistant: None,
    };
    let child =
        conversation_service::create_with_delegation(conn, project, claude, None, None, Some(link))
            .await
            .unwrap()
            .id;
    // 从历史里打开、还没发过消息的：连接上只有智能体的会话号。同一个号还有一条别的智能体的
    let history = seed_conversation(&db, nicknamed, claude).await;
    let other_agent = seed_conversation(&db, project, AgentType::Codex).await;
    for id in [history, other_agent] {
        conversation_service::bind_external_id(conn, id, "session-from-history", &[])
            .await
            .unwrap();
    }
    // 调度员的会话：不在会话列表里，从地址打不开
    let hidden = folder_service::ensure_dispatcher_folder(
        conn,
        fixture.path("dispatcher").to_str().unwrap(),
    )
    .await
    .unwrap();
    let dispatcher = seed_conversation(&db, hidden.id, claude).await;

    let mut commands = Vec::new();
    for id in ["1-titled", "2-child", "3-history", "4-dispatcher", "5-bare"] {
        commands.push(live_claude(&manager, id).await);
        edit_state(&manager, id, |s| {
            s.turn_in_flight = true;
            s.working_dir = Some(fixture.path("scratch-z"));
            s.conversation_id = match id {
                "1-titled" => Some(titled),
                "2-child" => Some(child),
                "4-dispatcher" => Some(dispatcher),
                _ => None,
            };
            s.external_id = (id == "3-history").then(|| "session-from-history".to_string());
        })
        .await;
    }
    let bare = manager.get_state("5-bare").await.unwrap();
    let bare_since = bare.read().await.connected_at.timestamp_millis();

    let reply = start_with(&login, &fixture.home, &manager, conn, true, None).await;
    assert_eq!(reply.error, Some(CcrLoginError::SessionsBusy));
    assert_eq!(reply.sessions.len(), 5);
    let find = |id: Option<i32>| {
        let found = reply.sessions.iter().find(|s| s.conversation_id == id);
        found.unwrap_or_else(|| panic!("{id:?} is not listed: {reply:?}"))
    };
    let link = |folder_id, conversation_id, agent_type| {
        Some(CcrSessionLink {
            folder_id,
            conversation_id,
            agent_type,
        })
    };

    let row = find(Some(titled));
    assert_eq!(row.title.as_deref(), Some("修登录"));
    assert_eq!(row.folder.as_deref(), Some("project-x"));
    assert_eq!(row.opened_at, created_at(titled).await);
    assert_eq!(row.link, link(project, titled, claude));

    let row = find(Some(child));
    assert_eq!(row.title, None);
    assert_eq!(row.folder.as_deref(), Some("project-x"));
    assert_eq!(row.opened_at, created_at(child).await);
    assert_eq!(row.link, link(nicknamed, parent, AgentType::Codex));

    let row = find(Some(history));
    assert_eq!(row.folder.as_deref(), Some("我的项目"));
    assert_eq!(row.link, link(nicknamed, history, claude));

    let row = find(Some(dispatcher));
    assert_eq!((row.folder.as_deref(), &row.link), (None, &None));

    let row = find(None);
    assert_eq!(row.folder.as_deref(), Some("scratch-z"));
    assert_eq!(row.opened_at, bare_since);
    assert_eq!(row.link, None);

    // 只有文件夹的名字，不带路径
    assert!(!json(&reply).contains(fixture.dir.path().to_str().unwrap()));
}

// ───────────── 从 HTTP 这层走一遍（真的 JSON） ─────────────

const HTTP_TOKEN: &str = "ccr-login-http-test-token";

/// 接口用的是进程里唯一的那一个登录：这几条测试一条一条跑。
static HTTP_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 让接口走临时家目录；丢掉时换回去。
struct HttpTarget;

impl HttpTarget {
    fn point_at(fixture: &Fixture) -> Self {
        Self::with(fixture, login(), None)
    }

    fn with(fixture: &Fixture, login: CcrLogin, resume: Option<Arc<AutoResume>>) -> Self {
        *test_target().lock().unwrap() = Some(Target {
            login,
            home: fixture.home.clone(),
            resume,
        });
        Self
    }
}

impl Drop for HttpTarget {
    fn drop(&mut self) {
        *test_target().lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

async fn http_server() -> (
    axum_test::TestServer,
    Arc<crate::app_state::AppState>,
    tempfile::TempDir,
) {
    let data_dir = tempfile::tempdir().unwrap();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let state = Arc::new(crate::app_state::AppState::new_for_test(
        db,
        data_dir.path().to_path_buf(),
    ));
    let router = crate::web::router::build_router(
        Arc::clone(&state),
        HTTP_TOKEN.to_string(),
        data_dir.path().join("static"),
        Arc::new(crate::web::shutdown::ShutdownSignal::new()),
    );
    (axum_test::TestServer::new(router).unwrap(), state, data_dir)
}

async fn post(
    server: &axum_test::TestServer,
    command: &str,
    body: serde_json::Value,
) -> serde_json::Value {
    let response = server
        .post(&format!("/api/{command}"))
        .authorization_bearer(HTTP_TOKEN)
        .json(&body)
        .await;
    assert_eq!(
        response.status_code(),
        200,
        "{command}: {}",
        response.text()
    );
    let text = response.text();
    for secret in [TOKEN, "PASTED-CODE", "accessToken"] {
        assert!(!text.contains(secret), "{command} leaked {secret}: {text}");
    }
    serde_json::from_str(&text).unwrap()
}

async fn add_idle_claude(state: &crate::app_state::AppState, id: &str) {
    state
        .connection_manager
        .insert_test_connection(
            id,
            AgentType::ClaudeCode,
            None,
            crate::web::event_bridge::EventEmitter::Noop,
        )
        .await;
}

/// 页面发的就是这些 JSON：开始 → 确认断开 → 完成（又问一次）→ 状态 → 退出登录。
/// 字段名对不上（比如接口不认 `disconnectIdle`）用户会永远卡在确认框，这里会红。
#[tokio::test]
async fn http_the_whole_flow_with_the_json_the_page_sends() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("ok");
    let _target = HttpTarget::point_at(&fixture);
    let (server, state, _dir) = http_server().await;
    add_idle_claude(&state, "claude-idle").await;

    let status = post(&server, "ccr_account_status", j!({})).await;
    assert_eq!(status["supported"], true);
    assert_eq!(status["installed"], true);
    assert_eq!(status["loggedIn"], false);

    // 没确认：问
    let asked = post(&server, "ccr_login_start", j!({})).await;
    assert_eq!(asked["error"], "sessions_idle");
    assert_eq!(asked["sessions"][0]["state"], "idle");
    assert!(asked["sessions"][0].get("conversationId").is_some());
    // 字段名写成别的不算确认
    let wrong = post(&server, "ccr_login_start", j!({ "disconnect_idle": true })).await;
    assert_eq!(wrong["error"], "sessions_idle");
    assert_eq!(state.connection_manager.list_connections().await.len(), 1);

    let started = post(&server, "ccr_login_start", j!({ "disconnectIdle": true })).await;
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(started["authUrl"], LINK);
    assert_eq!(started["expiresInSecs"], 300);
    let handle = started["handle"].as_str().unwrap().to_string();
    assert!(state.connection_manager.list_connections().await.is_empty());

    // 别的窗口这时候看到有一个在进行
    let status = post(&server, "ccr_account_status", j!({})).await;
    assert!(status["pendingSecs"].as_u64().unwrap() >= 1);
    let second = post(&server, "ccr_login_start", j!({})).await;
    assert_eq!(second["error"], "busy");
    assert!(second["handle"].is_null());

    // 等授权码期间又开了一个空闲的会话：完成时先问，授权码没交出去
    add_idle_claude(&state, "claude-late").await;
    let body = j!({ "handle": handle, "code": format!(" {CODE}\n") });
    let held = post(&server, "ccr_login_finish", body).await;
    assert_eq!(held["error"], "sessions_idle");
    assert_eq!(held["handle"], handle.as_str());
    assert!(fixture.read(".fake-code").is_none());

    let bad = post(
        &server,
        "ccr_login_finish",
        j!({ "handle": handle, "code": "x y", "disconnectIdle": true }),
    )
    .await;
    assert_eq!(bad["error"], "bad_code");

    let done = post(
        &server,
        "ccr_login_finish",
        j!({ "handle": handle, "code": format!(" {CODE}\n"), "disconnectIdle": true }),
    )
    .await;
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["account"]["email"], EMAIL);
    assert_eq!(done["account"]["orgName"], "Test Org");
    assert_eq!(done["account"]["subscriptionType"], "max");
    assert_eq!(fixture.read(".fake-code").as_deref(), Some(CODE));
    assert!(state.connection_manager.list_connections().await.is_empty());

    let status = post(&server, "ccr_account_status", j!({})).await;
    assert_eq!(status["loggedIn"], true);
    assert_eq!(status["finishing"], false);
    assert_eq!(status["recent"], j!([{ "handle": handle, "error": null }]));
    assert!(status["pendingSecs"].is_null());

    // 退出登录：有空闲的会话先问
    add_idle_claude(&state, "claude-again").await;
    let asked = post(&server, "ccr_sign_out", j!({})).await;
    assert_eq!(asked["error"], "sessions_idle");
    assert!(fixture.credentials().is_some());
    let out = post(&server, "ccr_sign_out", j!({ "disconnectIdle": true })).await;
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(out["account"]["loggedIn"], false);
    assert!(fixture.credentials().is_none());
}

/// 取消：带句柄、不带句柄、句柄不对，页面按 `ok` 显示。
#[tokio::test]
async fn http_cancel_says_whether_anything_was_cancelled() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("ok");
    let _target = HttpTarget::point_at(&fixture);
    let (server, _state, _dir) = http_server().await;

    let current = j!({ "current": true });
    let nothing = post(&server, "ccr_login_cancel", current.clone()).await;
    assert_eq!(nothing["ok"], false);
    let started = post(&server, "ccr_login_start", j!({})).await;
    let handle = started["handle"].as_str().unwrap().to_string();
    let pid = fixture.pid(".fake-pid");
    let wrong = post(
        &server,
        "ccr_login_cancel",
        j!({ "handle": "someone-else" }),
    )
    .await;
    assert_eq!(wrong["ok"], false);
    assert!(alive(pid));
    let hit = post(&server, "ccr_login_cancel", j!({ "handle": handle })).await;
    assert_eq!(hit["ok"], true);
    assert!(gone(pid).await);
    let late = post(
        &server,
        "ccr_login_finish",
        j!({ "handle": handle, "code": CODE }),
    )
    .await;
    assert_eq!(late["error"], "not_pending");

    // 页面开始时带自己的编号；别的窗口的页面在关时带的是它自己的编号，对不上，不取消
    let started = post(&server, "ccr_login_start", j!({ "attempt": ATTEMPT_A })).await;
    assert_eq!(started["ok"], true, "{started}");
    let pid = fixture.pid(".fake-pid");
    for other in [j!({ "attempt": ATTEMPT_B }), j!({ "attempt": "" })] {
        assert_eq!(post(&server, "ccr_login_cancel", other).await["ok"], false);
    }
    assert!(alive(pid));
    let mine = post(&server, "ccr_login_cancel", j!({ "attempt": ATTEMPT_A })).await;
    assert_eq!(mine["ok"], true);
    assert!(gone(pid).await);

    // 另一个窗口里用户点「取消那一次」：明说是现在这一次，取消得掉
    post(&server, "ccr_login_start", j!({ "attempt": ATTEMPT_A })).await;
    let hit = post(&server, "ccr_login_cancel", current).await;
    assert_eq!(hit["ok"], true);
    assert!(gone(fixture.pid(".fake-pid")).await);
}

/// 第三轮复核第 10 条：没说清楚是哪一次的取消一律 400，等着的那一次不动。少写一个字段、
/// 写错一个键名都不会变成「取消现在这一次」。
#[tokio::test]
async fn http_a_cancel_that_does_not_say_which_is_refused() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("ok");
    let _target = HttpTarget::point_at(&fixture);
    let (server, _state, _dir) = http_server().await;
    let started = post(&server, "ccr_login_start", j!({ "attempt": ATTEMPT_A })).await;
    let handle = started["handle"].as_str().unwrap().to_string();
    let pid = fixture.pid(".fake-pid");

    let cancel = || {
        server
            .post("/api/ccr_login_cancel")
            .authorization_bearer(HTTP_TOKEN)
    };
    for body in [
        j!({}),
        j!({ "attempt": null }),
        j!({ "handle": null, "attempt": null }),
        j!({ "attempt": 12345678 }),
        j!({ "attempt": [ATTEMPT_A] }),
        j!({ "Attempt": ATTEMPT_A }),
        j!({ "attemptId": ATTEMPT_A }),
        j!({ "attempt_id": ATTEMPT_A }),
        j!({ "current": false }),
        j!({ "current": "true" }),
        j!({ "current": 1 }),
        j!({ "current": true, "attempt": ATTEMPT_B }),
        j!({ "current": true, "extra": 1 }),
        j!({ "handle": handle, "attempt": ATTEMPT_A }),
        j!([null, null, true]),
        j!([]),
        j!("current"),
        j!(null),
        j!(true),
    ] {
        let response = cancel().json(&body).await;
        assert_eq!(response.status_code(), 400, "{body}");
    }
    assert_eq!(cancel().await.status_code(), 400, "no body");
    let torn = cancel()
        .content_type("application/json")
        .text("{\"current\": tr")
        .await;
    assert_eq!(torn.status_code(), 400);
    assert!(alive(pid), "nobody was cancelled");

    let hit = post(&server, "ccr_login_cancel", j!({ "attempt": ATTEMPT_A })).await;
    assert_eq!(hit["ok"], true);
    assert!(gone(pid).await);
}

/// 测试里接口绝不碰真的家目录：没有指到临时目录时，什么都当没装。
#[tokio::test]
async fn http_handlers_never_touch_the_real_home_under_test() {
    let _serial = HTTP_TESTS.lock().await;
    let (server, _state, _dir) = http_server().await;
    let status = post(&server, "ccr_account_status", serde_json::json!({})).await;
    assert_eq!(status["installed"], false);
    assert_eq!(status["loggedIn"], false);
    let start = post(&server, "ccr_login_start", serde_json::json!({})).await;
    assert_eq!(start["error"], "not_installed");
    let out = post(&server, "ccr_sign_out", serde_json::json!({})).await;
    assert_eq!(out["error"], "not_installed");
}

/// 页面发的确认里两样分开：只带 `disconnectIdle` 断不掉在等自动续跑的会话。
#[tokio::test]
async fn http_a_waiting_session_is_ended_only_with_its_own_field() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("ok");
    let (server, state, _dir) = http_server().await;
    let folder = fixture.path("project-x");
    let service = waiting_to_resume(&state.connection_manager, &state.db, &folder).await;
    let _target = HttpTarget::with(&fixture, login(), Some(service));

    let asked = post(&server, "ccr_login_start", j!({ "disconnectIdle": true })).await;
    assert_eq!(asked["error"], "sessions_idle");
    let row = &asked["sessions"][0];
    assert_eq!(row["state"], "resuming");
    assert_eq!(row["folder"], "project-x");
    assert!(row["openedAt"].as_i64().unwrap() > 0);
    assert_eq!(row["link"]["conversationId"], row["conversationId"]);
    assert!(row["link"]["folderId"].is_i64());
    assert_eq!(row["link"]["agentType"], "claude_code");

    let both = j!({ "disconnectIdle": true, "disconnectResuming": true });
    let out = post(&server, "ccr_sign_out", both.clone()).await;
    assert_eq!(out["ok"], true, "{out}");
    assert!(state.connection_manager.list_connections().await.is_empty());
}

/// 完成登录时也一样：等着自动续跑的要用它自己的字段确认，不然用户怎么点都过不去（X21）。
#[tokio::test]
async fn http_finish_ends_a_waiting_session_with_its_own_field() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("ok");
    let login = login();
    let handle = started(&login, &fixture).await;
    let (server, state, _dir) = http_server().await;
    let folder = fixture.path("project-x");
    let service = waiting_to_resume(&state.connection_manager, &state.db, &folder).await;
    let _target = HttpTarget::with(&fixture, login, Some(service));

    let mut body = j!({ "handle": handle, "code": CODE, "disconnectIdle": true });
    let asked = post(&server, "ccr_login_finish", body.clone()).await;
    assert_eq!(asked["error"], "sessions_idle", "{asked}");
    assert_eq!(asked["sessions"][0]["state"], "resuming");
    assert!(fixture.read(".fake-code").is_none());

    body["disconnectResuming"] = j!(true);
    let done = post(&server, "ccr_login_finish", body).await;
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(fixture.read(".fake-code").as_deref(), Some(CODE));
    assert!(state.connection_manager.list_connections().await.is_empty());
}

/// 一条自己的 TCP 连接发一个请求：想什么时候断就什么时候断。
async fn raw_post(port: u16, command: &str, body: &serde_json::Value) -> tokio::net::TcpStream {
    let body = body.to_string();
    let request = format!(
        "POST /api/{command} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {HTTP_TOKEN}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let address = (std::net::Ipv4Addr::LOCALHOST, port);
    let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    stream
}

/// 第三轮复核 P9：真的 HTTP 服务，页面在完成的途中断了线。登录照样做完；重新打开页面，状态
/// 接口先说「正在完成」，做完以后说得出那一次成了。
#[tokio::test]
async fn http_hanging_up_during_finish_does_not_undo_the_login() {
    use serde_json::json as j;
    let _serial = HTTP_TESTS.lock().await;
    let fixture = Fixture::new("gate");
    let _target = HttpTarget::point_at(&fixture);
    let (server, state, data_dir) = http_server().await;
    let started = post(&server, "ccr_login_start", j!({})).await;
    let handle = started["handle"].as_str().unwrap().to_string();
    let pid = fixture.pid(".fake-pid");

    // 同一个 AppState 再开一个真的监听：测试客户端断不了线
    let router = crate::web::router::build_router(
        Arc::clone(&state),
        HTTP_TOKEN.to_string(),
        data_dir.path().join("static"),
        Arc::new(crate::web::shutdown::ShutdownSignal::new()),
    );
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let serving = tokio::spawn(async move { axum::serve(listener, router).await });
    let body = j!({ "handle": handle, "code": CODE });
    let request = raw_post(port, "ccr_login_finish", &body).await;
    fixture.reached(".fake-got").await;
    drop(request);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(alive(pid), "the helper goes on");
    let status = post(&server, "ccr_account_status", j!({})).await;
    assert_eq!(status["finishing"], true, "{status}");
    assert_eq!(status["recent"], j!([]));

    fixture.allow(".fake-go");
    until("the login file", || fixture.credentials().is_some()).await;
    assert!(gone(pid).await);
    let login = active().login;
    until("the slot", || login.busy_secs().is_none()).await;
    let status = post(&server, "ccr_account_status", j!({})).await;
    assert_eq!(status["finishing"], false);
    assert_eq!(status["loggedIn"], true);
    assert_eq!(status["recent"], j!([{ "handle": handle, "error": null }]));
    serving.abort();
}
