//! `codeg-cli sessions slim`：把一个很长的 Claude Code 会话记录（`<会话>.jsonl`）
//! 裁到「倒数第 K 次压缩的保留段之前那条真实提问」起，原文件完整备份。
//!
//! 为什么能裁：Claude 恢复会话只用最后一次压缩之后的部分；codeg 显示早期轮次靠
//! 自己的存档（`history_store`），源文件丢了开头时 `history_capture::fallback` 改用
//! 存档（#3491 的护栏测试固定了这一点）。人工方案和取舍见
//! `.cowork/journal/2026-12-30-sessions-slim-command.md`。
//!
//! 正式裁剪的步骤，任何一步失败都不动原文件（已经做的备份删掉）：
//!
//! 1. 拿住会话（[`ConnectionManager::begin_maintenance`]：不开新连接、不开始新一轮），
//!    拿连接的提示锁；在跑一轮、等用户回答、有后台任务 / 定时任务 / 目标 / 远程控制
//!    时拒绝；断开空闲连接，等到没有进程打开这个文件、命令行里也没有这个会话 id。
//! 2. 保存一次 history，再核对存档里有源文件的全部轮次。
//! 3. 完整备份（zstd + sha256，解压核对）。
//! 4. 在原文件旁边写裁剪后的文件，自检（[`plan::check`]），再用 codeg 自己的解析
//!    和存档兜底打开一遍裁剪后的副本：看到的轮次要和裁剪前一模一样，保存也不会往
//!    存档里加东西。
//! 5. 拿存档的 `.write.lock`，再查一遍没有进程、文件和备份时一样，原子改名替换。
//! 6. 清解析缓存，放掉会话。
pub mod backup;
pub mod plan;
pub mod procs;
#[cfg(test)]
mod tests;

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::acp::manager::{ConnectionBusy, ConnectionManager, RelocatingConversation};
use crate::history_capture::{self, fallback, Saved};
use crate::history_store;
use crate::models::{AgentType, MessageTurn};
use crate::parsers::AgentParser;

pub use plan::{Check, Plan};

/// 默认从倒数第几次压缩开始留。
pub const DEFAULT_KEEP_COMPACTIONS: usize = 2;
/// 断开以后最多等这么久，等进程退出。
pub const DEFAULT_SETTLE: Duration = Duration::from_secs(20);

/// 造解析器：`None` 读真的记录目录，`Some(dir)` 从 `dir` 找记录（解析裁剪后的副本）。
pub type ParserAt = Arc<dyn Fn(Option<&Path>) -> Box<dyn AgentParser> + Send + Sync>;

/// 一次裁剪 / 恢复用到的东西。
pub struct Ctx {
    pub manager: ConnectionManager,
    pub paths: Paths,
    pub settle: Duration,
}

/// 存档和备份放在哪。
#[derive(Clone, Debug)]
pub struct Paths {
    pub history_root: PathBuf,
    pub backups_root: PathBuf,
}

impl Paths {
    /// 数据目录 `data_dir` 下的存档和备份。
    pub fn of(data_dir: &Path) -> Self {
        Self {
            history_root: history_capture::root(data_dir),
            backups_root: backup::root(data_dir),
        }
    }
}

/// 要裁的会话。
#[derive(Clone)]
pub struct Session {
    pub conversation_id: i32,
    pub session_id: String,
    pub transcript: PathBuf,
    pub parser_at: ParserAt,
}

/// 失败：稳定的 `code`、给人看的 `message`；`usage` 为真时是调用方的问题（400）。
#[derive(Debug, Clone)]
pub struct SlimError {
    pub code: &'static str,
    pub message: String,
    pub usage: bool,
}

impl SlimError {
    fn exec(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            usage: false,
        }
    }

    fn usage(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            usage: true,
        }
    }

    fn io(code: &'static str, what: &str, error: io::Error) -> Self {
        Self::exec(code, format!("{what}: {error}"))
    }
}

impl std::fmt::Display for SlimError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// `codeg-cli sessions slim` 的结果。
#[derive(Debug, Clone, Serialize)]
pub struct SlimReport {
    pub conversation_id: i32,
    pub session_id: String,
    pub transcript: PathBuf,
    pub dry_run: bool,
    /// 原文件：字节数、行数、压缩次数。
    pub size: u64,
    pub lines: usize,
    pub compactions: usize,
    pub plan: Plan,
    pub checks: Vec<Check>,
    /// 断开了几条空闲连接。
    pub disconnected: usize,
    /// 查没查进程：`checked`、`unavailable`（不是 Linux）、`skipped`（试跑）。
    pub process_check: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slim_sha256: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pruned_backups: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

/// `codeg-cli sessions slim --restore` 的结果。
#[derive(Debug, Clone, Serialize)]
pub struct RestoreReport {
    pub conversation_id: i32,
    pub session_id: String,
    pub transcript: PathBuf,
    pub dry_run: bool,
    pub backup: PathBuf,
    /// 备份里原文件的大小。
    pub size: u64,
    /// 恢复之前当时的文件另做的备份（文件不在时没有）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_restore_backup: Option<PathBuf>,
    pub disconnected: usize,
    pub process_check: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

static RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 正在做的那一次；放掉就可以开始下一次。
struct OneAtATime;

impl Drop for OneAtATime {
    fn drop(&mut self) {
        RUNNING.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// 一个进程里同时只做一次裁剪或恢复：每次都要整份解析大文件，内存峰值不叠加。
fn one_at_a_time() -> Result<OneAtATime, SlimError> {
    use std::sync::atomic::Ordering;
    RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map(|_| OneAtATime)
        .map_err(|_| {
            SlimError::exec(
                "slim_in_progress",
                "another slim or restore is running in this codeg; try again when it is done",
            )
        })
}

fn busy_text(reason: ConnectionBusy) -> &'static str {
    match reason {
        ConnectionBusy::Turn => "a turn is running",
        ConnectionBusy::PendingPermission => "a permission request is waiting for an answer",
        ConnectionBusy::BackgroundWork => "background work (a sub-agent or shell) is running",
        ConnectionBusy::RemoteControl => "it is under Remote Control",
        ConnectionBusy::DelegatedChild => "a delegated agent it started is still running",
        ConnectionBusy::Goal => "a goal loop is open",
        ConnectionBusy::Scheduled => "it has a schedule (cron job or /loop wakeup) still to fire",
    }
}

/// 拿住的会话：放掉就结束维护。
struct Held {
    _guard: crate::acp::manager::MaintenanceGuard,
    disconnected: usize,
    process_check: &'static str,
}

/// 第 1 步：拿住会话、确认空闲、断开、等进程退出。
async fn hold(
    ctx: &Ctx,
    conversation_id: i32,
    session_id: &str,
    transcript: &Path,
) -> Result<Held, SlimError> {
    let guard = ctx
        .manager
        .begin_maintenance(conversation_id, AgentType::ClaudeCode, session_id)
        .ok_or_else(|| {
            SlimError::exec(
                "slim_in_progress",
                format!("conversation {conversation_id} is already being slimmed or restored"),
            )
        })?;
    let rows = [RelocatingConversation {
        id: conversation_id,
        agent_type: AgentType::ClaudeCode,
        external_id: Some(session_id.to_owned()),
    }];
    let lock = ctx.manager.lock_conversation_connections(&rows).await;
    if let Some(reason) = ctx.manager.busy_reason(&lock).await {
        return Err(SlimError::exec(
            "session_busy",
            format!(
                "conversation {conversation_id} is busy: {}; try again when it is idle",
                busy_text(reason)
            ),
        ));
    }
    if ctx
        .manager
        .awaiting_by_conversation()
        .await
        .contains_key(&conversation_id)
    {
        return Err(SlimError::exec(
            "session_busy",
            format!(
                "conversation {conversation_id} is waiting for the user (a permission, question \
                 or plan approval); answer it first"
            ),
        ));
    }
    let disconnected = ctx.manager.disconnect_locked(lock).await;
    let process_check = settle(ctx, conversation_id, session_id, transcript).await?;
    Ok(Held {
        _guard: guard,
        disconnected,
        process_check,
    })
}

/// 等到没有连接、没有进程用着这个会话。
async fn settle(
    ctx: &Ctx,
    conversation_id: i32,
    session_id: &str,
    transcript: &Path,
) -> Result<&'static str, SlimError> {
    let deadline = tokio::time::Instant::now() + ctx.settle;
    loop {
        let connection = match ctx
            .manager
            .find_connection_by_conversation_id(conversation_id)
            .await
        {
            Some(id) => Some(id),
            None => {
                ctx.manager
                    .find_connection_by_external_id(session_id, AgentType::ClaudeCode)
                    .await
            }
        };
        let holders = procs::holders(transcript, session_id, Some(std::process::id()));
        let busy = connection.is_some() || holders.as_ref().is_some_and(|h| !h.is_empty());
        if !busy {
            return Ok(if holders.is_some() {
                "checked"
            } else {
                "unavailable"
            });
        }
        if tokio::time::Instant::now() >= deadline {
            let mut what = Vec::new();
            if let Some(id) = connection {
                what.push(format!("connection {id}"));
            }
            for h in holders.unwrap_or_default() {
                what.push(format!("process {} ({})", h.pid, h.how));
            }
            return Err(SlimError::exec(
                "process_still_running",
                format!(
                    "after {}s, still in use by {}; nothing was changed",
                    ctx.settle.as_secs(),
                    what.join(", ")
                ),
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// 这个会话的记录现在还有没有人在用（第 5 步换文件之前再查一次）。
async fn still_quiet(
    ctx: &Ctx,
    conversation_id: i32,
    session_id: &str,
    transcript: &Path,
) -> Result<(), SlimError> {
    let connection = ctx
        .manager
        .find_connection_by_conversation_id(conversation_id)
        .await
        .is_some()
        || ctx
            .manager
            .find_connection_by_external_id(session_id, AgentType::ClaudeCode)
            .await
            .is_some();
    let holders =
        procs::holders(transcript, session_id, Some(std::process::id())).unwrap_or_default();
    if connection || !holders.is_empty() {
        return Err(SlimError::exec(
            "process_still_running",
            "the session was picked up again while it was being slimmed; nothing was changed",
        ));
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, SlimError> + Send + 'static,
) -> Result<T, SlimError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| SlimError::exec("slim_failed", e.to_string()))?
}

/// 原文件旁边的临时文件：没交出去就删掉。
struct TempFile(Option<PathBuf>);

impl TempFile {
    fn beside(target: &Path, what: &str) -> io::Result<(Self, File)> {
        let name = target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let path = target.with_file_name(format!(".{name}.{what}-{}", std::process::id()));
        let _ = fs::remove_file(&path);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&path)?;
        Ok((Self(Some(path)), file))
    }

    fn path(&self) -> &Path {
        self.0.as_deref().expect("temp file kept")
    }

    /// 原子地换掉 `target`（同目录改名），带上它原来的权限。
    fn replace(mut self, target: &Path) -> io::Result<()> {
        let path = self.0.take().expect("temp file kept");
        if let Ok(meta) = fs::metadata(target) {
            let _ = fs::set_permissions(&path, meta.permissions());
        }
        if let Err(e) = fs::rename(&path, target) {
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        if let Some(dir) = target.parent() {
            // 目录项落盘；失败不影响结果。
            let _ = File::open(dir).and_then(|d| d.sync_all());
        }
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// 失败时删掉这次的备份（原文件没动，备份没用）。
struct BackupDir(Option<PathBuf>);

impl Drop for BackupDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn forget_caches(transcript: &Path) {
    crate::parsers::transcript_cache::forget(transcript);
    crate::parsers::claude_tail::forget(transcript);
}

/// 轮次去掉按位置编的 id 以后的样子（和 #3491 的护栏测试同一个比法）。
fn content(turns: &[MessageTurn]) -> Vec<serde_json::Value> {
    turns
        .iter()
        .map(|turn| {
            let mut value = serde_json::to_value(turn).unwrap_or_default();
            if let Some(map) = value.as_object_mut() {
                map.remove("id");
            }
            value
        })
        .collect()
}

/// 打开会话时看到的轮次：源文件丢了轮次时是存档加新轮次，否则是解析结果。
fn shown(root: &Path, session_id: &str, parsed: Vec<MessageTurn>) -> Vec<MessageTurn> {
    match fallback::stored_instead(root, AgentType::ClaudeCode, session_id, &parsed) {
        Some(detail) => detail.turns,
        None => parsed,
    }
}

/// 保存现在会往存档里追加几轮（不写）。
fn would_append(root: &Path, session_id: &str, source: &[MessageTurn]) -> io::Result<usize> {
    let (merged, saved) =
        history_store::read_merged(root, AgentType::ClaudeCode, session_id, source)?;
    Ok(merged.turns.len().saturating_sub(saved))
}

fn scan_and_choose(
    transcript: &Path,
    keep: usize,
    real: bool,
) -> Result<(plan::Scan, Plan), SlimError> {
    let scan = plan::scan(transcript).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            SlimError::exec(
                "transcript_not_found",
                format!("{}: {e}", transcript.display()),
            )
        } else {
            SlimError::io("slim_failed", "reading the transcript", e)
        }
    })?;
    if real && scan.partial_tail > 0 {
        return Err(SlimError::exec(
            "transcript_being_written",
            "the transcript ends in a half-written line: something is still writing it",
        ));
    }
    let plan = plan::choose(&scan, keep).map_err(|e| match e {
        plan::PlanError::BadLines(_) => SlimError::exec("transcript_damaged", e.to_string()),
        _ => SlimError::usage("nothing_to_slim", e.to_string()),
    })?;
    Ok((scan, plan))
}

/// 试跑：选点、写到临时文件、自检，删掉临时文件。不拿会话、不断开、不备份。
pub async fn dry_run(ctx: &Ctx, session: Session, keep: usize) -> Result<SlimReport, SlimError> {
    let _one = one_at_a_time()?;
    let backups_root = ctx.paths.backups_root.clone();
    blocking(move || {
        let (scan, plan) = scan_and_choose(&session.transcript, keep, false)?;
        let mut notes = Vec::new();
        if scan.partial_tail > 0 {
            notes.push(format!(
                "the last {} byte(s) are a line still being written; a real run waits for it",
                scan.partial_tail
            ));
        }
        fs::create_dir_all(&backups_root)
            .map_err(|e| SlimError::io("slim_failed", "creating the backup directory", e))?;
        let mut out = tempfile::NamedTempFile::new_in(&backups_root)
            .map_err(|e| SlimError::io("slim_failed", "creating a scratch file", e))?;
        plan::write(
            &scan,
            &plan,
            &session.transcript,
            &mut io::BufWriter::new(out.as_file_mut()),
        )
        .map_err(|e| SlimError::io("slim_failed", "writing the slimmed copy", e))?;
        let checks = plan::check(&scan, &plan, &session.transcript, out.path())
            .map_err(|e| SlimError::io("slim_failed", "checking the slimmed copy", e))?;
        Ok(SlimReport {
            conversation_id: session.conversation_id,
            session_id: session.session_id,
            transcript: session.transcript,
            dry_run: true,
            size: scan.size + scan.partial_tail,
            lines: scan.lines(),
            compactions: scan.compactions(),
            plan,
            checks,
            disconnected: 0,
            process_check: "skipped",
            backup: None,
            slim_sha256: None,
            pruned_backups: Vec::new(),
            notes,
        })
    })
    .await
}

/// 正式裁剪（步骤见模块说明）。
pub async fn slim(ctx: &Ctx, session: Session, keep: usize) -> Result<SlimReport, SlimError> {
    let _one = one_at_a_time()?;
    // 选不出切点（压缩不够、文件坏了）就别去断开会话：先看一眼。
    {
        let transcript = session.transcript.clone();
        blocking(move || scan_and_choose(&transcript, keep, false).map(drop)).await?;
    }
    let held = hold(
        ctx,
        session.conversation_id,
        &session.session_id,
        &session.transcript,
    )
    .await?;

    // 第 2–4 步。
    let prepared = {
        let paths = ctx.paths.clone();
        let session = session.clone();
        blocking(move || prepare(&paths, &session, keep)).await?
    };
    still_quiet(
        ctx,
        session.conversation_id,
        &session.session_id,
        &session.transcript,
    )
    .await?;

    // 第 5–6 步。
    let paths = ctx.paths.clone();
    let session2 = session.clone();
    let mut report = blocking(move || commit(&paths, &session2, prepared)).await?;
    report.disconnected = held.disconnected;
    report.process_check = held.process_check;
    drop(held);
    tracing::info!(
        conversation_id = session.conversation_id,
        removed = report.plan.removed_bytes,
        "[slim] transcript slimmed"
    );
    Ok(report)
}

/// 准备好、还没换的。
struct Prepared {
    scan: plan::Scan,
    plan: Plan,
    checks: Vec<Check>,
    backup: backup::Backup,
    backup_dir: BackupDir,
    temp: TempFile,
    slim_sha256: String,
}

fn prepare(paths: &Paths, session: &Session, keep: usize) -> Result<Prepared, SlimError> {
    let root = &paths.history_root;
    let id = session.session_id.as_str();
    let parser = (session.parser_at)(None);

    // 先看选得出切点，选不出就什么都不做。
    let (scan, plan) = scan_and_choose(&session.transcript, keep, true)?;

    // 第 2 步：保存一次，核对存档里有全部轮次。
    match history_capture::save_unless_unchanged(parser.as_ref(), root, id, true, None) {
        Ok(Some((Saved::Saved(_), _))) => {}
        Ok(_) => {
            return Err(SlimError::exec(
                "transcript_not_found",
                "the history save could not read the transcript",
            ))
        }
        Err(e) => {
            return Err(SlimError::io(
                "history_save_failed",
                "saving the history",
                e,
            ))
        }
    }
    let parsed = parser
        .get_conversation(id)
        .map_err(|e| SlimError::exec("slim_failed", format!("parsing the transcript: {e}")))?
        .turns;
    let (merged, saved) = history_store::read_merged(root, AgentType::ClaudeCode, id, &parsed)
        .map_err(|e| SlimError::io("history_incomplete", "reading the saved history", e))?;
    let missing = merged.turns.len().saturating_sub(saved);
    if missing > 0 {
        return Err(SlimError::exec(
            "history_incomplete",
            format!("the saved history still lacks {missing} turn(s) of the transcript; nothing was changed"),
        ));
    }
    // 裁剪后打开会话走存档兜底，看到的是存档里的全部轮次（包括同一轮以前存下的旧版本，
    // 那是 #1294 原有的取舍）。拿它和裁剪后打开看到的比，不拿现在的解析结果比。
    let before = Before {
        shown: content(&merged.turns),
        parsed: parsed.len(),
    };
    drop((merged, parsed));
    history_capture::release_heap();

    // 第 3 步：备份。
    let made = backup::create(
        &paths.backups_root,
        &backup::Source {
            kind: backup::BackupKind::Slim,
            conversation_id: session.conversation_id,
            session_id: id,
            transcript: &session.transcript,
        },
    )
    .map_err(|e| SlimError::io("backup_failed", "backing up the transcript", e))?;
    let backup_dir = BackupDir(Some(made.dir.clone()));
    if made.manifest.size != scan.size {
        return Err(SlimError::exec(
            "transcript_changed",
            "the transcript changed while it was being read; nothing was changed",
        ));
    }

    // 第 4 步：写裁剪后的文件，自检。
    let (temp, file) = TempFile::beside(&session.transcript, "slim")
        .map_err(|e| SlimError::io("slim_failed", "creating the slimmed file", e))?;
    let slim_sha256 = {
        let mut out = io::BufWriter::new(&file);
        plan::write(&scan, &plan, &session.transcript, &mut out)
            .map_err(|e| SlimError::io("slim_failed", "writing the slimmed file", e))?
    };
    file.sync_all()
        .map_err(|e| SlimError::io("slim_failed", "writing the slimmed file", e))?;
    drop(file);
    let mut checks = plan::check(&scan, &plan, &session.transcript, temp.path())
        .map_err(|e| SlimError::io("slim_failed", "checking the slimmed file", e))?;
    if plan::passed(&checks) {
        checks.extend(codeg_checks(
            session,
            root,
            &made.dir,
            temp.path(),
            &before,
        )?);
    }
    if !plan::passed(&checks) {
        let failed: Vec<String> = checks
            .iter()
            .filter(|c| !c.ok)
            .map(|c| format!("{} ({})", c.name, c.detail))
            .collect();
        return Err(SlimError::exec(
            "slim_check_failed",
            format!(
                "the slimmed file failed its checks: {}; nothing was changed",
                failed.join("; ")
            ),
        ));
    }
    Ok(Prepared {
        scan,
        plan,
        checks,
        backup: made,
        backup_dir,
        temp,
        slim_sha256,
    })
}

/// 让 `to` 看到 `from` 目录里的东西：Unix 上建符号链接，别的系统整个复制过去
/// （Windows 建符号链接要权限）。
fn link_or_copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(from, to)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let target = to.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                link_or_copy_dir(&entry.path(), &target)?;
            } else {
                fs::copy(entry.path(), target)?;
            }
        }
        Ok(())
    }
}

/// 用 codeg 自己的解析和存档兜底打开裁剪后的副本：看到的和裁剪前一样，保存也不会
/// 往存档里加东西。副本放在备份目录下的 `check/<项目目录名>/` 里解析，查完删掉。
/// 裁剪前：存档兜底会显示的轮次，和源文件解析出几轮。
struct Before {
    shown: Vec<serde_json::Value>,
    parsed: usize,
}

fn codeg_checks(
    session: &Session,
    root: &Path,
    backup_dir: &Path,
    slim: &Path,
    before: &Before,
) -> Result<Vec<Check>, SlimError> {
    let id = session.session_id.as_str();
    let check_base = backup_dir.join("check");
    let project = session
        .transcript
        .parent()
        .and_then(Path::file_name)
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "project".into());
    let dir = check_base.join(&project);
    let copy = dir.join(format!("{id}.jsonl"));
    let made = (|| -> io::Result<()> {
        fs::create_dir_all(&dir)?;
        if fs::hard_link(slim, &copy).is_err() {
            fs::copy(slim, &copy)?;
        }
        // 子智能体的记录（`<会话>/subagents/`）也要能读到。
        let sibling = session.transcript.with_extension("");
        if sibling.is_dir() {
            link_or_copy_dir(&sibling, &dir.join(id))?;
        }
        Ok(())
    })();
    let result = made
        .map_err(|e| SlimError::io("slim_failed", "preparing the check copy", e))
        .and_then(|()| {
            let parser = (session.parser_at)(Some(&check_base));
            let parsed = parser
                .get_conversation(id)
                .map_err(|e| {
                    SlimError::exec(
                        "slim_check_failed",
                        format!("codeg cannot parse the slimmed file: {e}"),
                    )
                })?
                .turns;
            let appended = would_append(root, id, &parsed)
                .map_err(|e| SlimError::io("slim_failed", "reading the saved history", e))?;
            let after = content(&shown(root, id, parsed));
            let same = after == before.shown;
            let versions = before.shown.len().saturating_sub(before.parsed);
            Ok(vec![
                Check {
                    name: "codeg_shows_same_history",
                    ok: same,
                    detail: format!(
                        "opening it shows {} turn(s), the saved history has {}{}{}",
                        after.len(),
                        before.shown.len(),
                        if versions > 0 {
                            format!(
                                " ({versions} of them older versions of a turn, shown once a \
                                 transcript has lost its start)"
                            )
                        } else {
                            String::new()
                        },
                        if same { "" } else { "; not the same turns" }
                    ),
                },
                Check {
                    name: "codeg_saves_nothing_new",
                    ok: appended == 0,
                    detail: format!("a history save would append {appended} turn(s)"),
                },
            ])
        });
    forget_caches(&copy);
    let _ = fs::remove_dir_all(&check_base);
    history_capture::release_heap();
    result
}

fn commit(paths: &Paths, session: &Session, prepared: Prepared) -> Result<SlimReport, SlimError> {
    let Prepared {
        scan,
        plan,
        checks,
        mut backup,
        mut backup_dir,
        temp,
        slim_sha256,
    } = prepared;
    let id = session.session_id.as_str();
    // 第 5 步：拿存档的写锁，再核对一次，换。
    let lock = history_store::hold_write_lock(&paths.history_root, AgentType::ClaudeCode, id)
        .map_err(|e| SlimError::io("slim_failed", "locking the saved history", e))?;
    let (now, _) = backup::sha256_file(&session.transcript)
        .map_err(|e| SlimError::io("slim_failed", "reading the transcript", e))?;
    if now != backup.manifest.sha256 {
        return Err(SlimError::exec(
            "transcript_changed",
            "the transcript changed while it was being slimmed; nothing was changed",
        ));
    }
    if let Some(holders) = procs::holders(&session.transcript, id, Some(std::process::id())) {
        if !holders.is_empty() {
            return Err(SlimError::exec(
                "process_still_running",
                "a process opened the transcript while it was being slimmed; nothing was changed",
            ));
        }
    }
    temp.replace(&session.transcript)
        .map_err(|e| SlimError::io("slim_failed", "replacing the transcript", e))?;
    drop(lock);
    // 换好了：备份留着。
    backup_dir.0 = None;

    // 第 6 步。
    forget_caches(&session.transcript);
    history_capture::release_heap();
    let mut notes = Vec::new();
    backup.manifest.slim = Some(backup::SlimSummary {
        keep_compactions: plan.keep_compactions,
        cut_line: plan.cut_line,
        size: plan.kept_bytes,
        sha256: slim_sha256.clone(),
    });
    if let Err(e) = backup::write_manifest(&backup) {
        notes.push(format!(
            "the backup's manifest could not record the slim: {e}"
        ));
    }
    let pruned = match backup::prune(
        &paths.backups_root,
        session.conversation_id,
        chrono::Utc::now(),
    ) {
        Ok(pruned) => pruned,
        Err(e) => {
            notes.push(format!("removing old backups failed: {e}"));
            Vec::new()
        }
    };
    Ok(SlimReport {
        conversation_id: session.conversation_id,
        session_id: session.session_id.clone(),
        transcript: session.transcript.clone(),
        dry_run: false,
        size: scan.size,
        lines: scan.lines(),
        compactions: scan.compactions(),
        plan,
        checks,
        disconnected: 0,
        process_check: "checked",
        backup: Some(backup.dir.clone()),
        slim_sha256: Some(slim_sha256),
        pruned_backups: pruned,
        notes,
    })
}

/// 从备份恢复会话的记录文件（`codeg-cli sessions slim --restore`）。当时的文件先
/// 另做一份备份；和裁剪一样要拿住会话、断开、等进程退出。
pub async fn restore(
    ctx: &Ctx,
    session: Session,
    from: backup::Backup,
    dry_run: bool,
) -> Result<RestoreReport, SlimError> {
    let _one = one_at_a_time()?;
    let report = RestoreReport {
        conversation_id: session.conversation_id,
        session_id: session.session_id.clone(),
        transcript: session.transcript.clone(),
        dry_run,
        backup: from.dir.clone(),
        size: from.manifest.size,
        before_restore_backup: None,
        disconnected: 0,
        process_check: "skipped",
        notes: Vec::new(),
    };
    if dry_run {
        let from = from.clone();
        blocking(move || {
            backup::extract(&from, &mut io::sink())
                .map_err(|e| SlimError::io("bad_backup", "checking the backup", e))
        })
        .await?;
        return Ok(report);
    }
    let held = hold(
        ctx,
        session.conversation_id,
        &session.session_id,
        &session.transcript,
    )
    .await?;
    let paths = ctx.paths.clone();
    let session2 = session.clone();
    let (before_restore, notes) =
        blocking(move || restore_blocking(&paths, &session2, &from)).await?;
    let report = RestoreReport {
        before_restore_backup: before_restore,
        notes,
        disconnected: held.disconnected,
        process_check: held.process_check,
        ..report
    };
    drop(held);
    tracing::info!(
        conversation_id = session.conversation_id,
        "[slim] transcript restored from a backup"
    );
    Ok(report)
}

fn restore_blocking(
    paths: &Paths,
    session: &Session,
    from: &backup::Backup,
) -> Result<(Option<PathBuf>, Vec<String>), SlimError> {
    let id = session.session_id.as_str();
    let exists = session.transcript.is_file();
    let mut current = None;
    if exists {
        // 裁剪之后新写的轮次先存进存档，再给当时的文件做一份备份。
        let parser = (session.parser_at)(None);
        if let Err(e) = history_capture::save_unless_unchanged(
            parser.as_ref(),
            &paths.history_root,
            id,
            true,
            None,
        ) {
            return Err(SlimError::io(
                "history_save_failed",
                "saving the history",
                e,
            ));
        }
        drop(parser);
        history_capture::release_heap();
        current = Some(
            backup::create(
                &paths.backups_root,
                &backup::Source {
                    kind: backup::BackupKind::BeforeRestore,
                    conversation_id: session.conversation_id,
                    session_id: id,
                    transcript: &session.transcript,
                },
            )
            .map_err(|e| SlimError::io("backup_failed", "backing up the current transcript", e))?,
        );
    }
    // 恢复没成的话，这份「恢复之前」的备份也没用，删掉。
    let mut current_dir = BackupDir(current.as_ref().map(|b| b.dir.clone()));
    let (temp, file) = TempFile::beside(&session.transcript, "restore")
        .map_err(|e| SlimError::io("restore_failed", "creating the restored file", e))?;
    {
        let mut out = io::BufWriter::new(&file);
        backup::extract(from, &mut out)
            .map_err(|e| SlimError::io("bad_backup", "extracting the backup", e))?;
    }
    file.sync_all()
        .map_err(|e| SlimError::io("restore_failed", "writing the restored file", e))?;
    drop(file);
    let lock = history_store::hold_write_lock(&paths.history_root, AgentType::ClaudeCode, id)
        .map_err(|e| SlimError::io("restore_failed", "locking the saved history", e))?;
    if let Some(current) = &current {
        let (now, _) = backup::sha256_file(&session.transcript)
            .map_err(|e| SlimError::io("restore_failed", "reading the transcript", e))?;
        if now != current.manifest.sha256 {
            return Err(SlimError::exec(
                "transcript_changed",
                "the transcript changed while it was being restored; nothing was changed",
            ));
        }
    }
    if let Some(holders) = procs::holders(&session.transcript, id, Some(std::process::id())) {
        if !holders.is_empty() {
            return Err(SlimError::exec(
                "process_still_running",
                "a process opened the transcript while it was being restored; nothing was changed",
            ));
        }
    }
    temp.replace(&session.transcript)
        .map_err(|e| SlimError::io("restore_failed", "replacing the transcript", e))?;
    drop(lock);
    current_dir.0 = None;
    forget_caches(&session.transcript);
    // 存档里的对齐只对着裁剪后的短文件；换回原文件后按全部存着的轮次重新对齐，
    // 不然换回来的早期轮次会被当成新的再追加一遍。
    let mut notes = Vec::new();
    if let Err(e) =
        history_store::reset_source_order(&paths.history_root, AgentType::ClaudeCode, id)
    {
        notes.push(format!(
            "the saved history could not be told the transcript was restored ({e}); \
             its next save may repeat early turns"
        ));
    }
    Ok((current.map(|b| b.dir), notes))
}
