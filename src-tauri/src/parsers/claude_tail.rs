//! 长的 Claude 会话打开时只解析最后一次压缩之后的部分。
//!
//! Claude Code 的记录（`<会话>.jsonl`）只追加不缩小，压缩（`compact_boundary`）
//! 之前的内容模型早就不用了，但 codeg 打开会话、翻页、`get_session_info` 以前
//! 每次都整份读、整份解析（调度员会话 175 MB、37 次压缩，一次两三秒）。
//! 这里找出「从哪开始解析」：最后一个压缩边界，带上它的保留段，再往前退到一条
//! 真实提问；之前的轮次由 `history_capture::fallback` 从 codeg 自己的存档里拿。
//!
//! 只管找切点和切点之前的元数据，不管拼接：
//!
//! * [`locate`]：从文件尾部按窗口往前读（4 MiB 起，翻倍，最多 64 MiB），在窗口里
//!   倒着找最后一条 `compact_boundary`，再往前找保留段的第一条，再往前退到一条
//!   真实提问。整份文件不进内存；窗口里找不到就不切，照旧整份解析。
//! * [`head_meta`]：切点之前那段里，整份解析会带到结果里的元数据。规则照整份解析的
//!   累加器（也是 CLI `readTranscriptForLoad` 的 last-wins 那一类）：
//!   - 取第一个的（目录、开始时间、按第一条提问起的标题、模型）：从文件头喂累加器，
//!     几条记录就齐了；8 MiB 里还没齐就放弃（照旧整份解析）。
//!   - 取最后一个的（`custom-title`、`ai-title`、`gitBranch`）：流式扫一遍切点之前的
//!     字节，只解析含这几个键的行。CLI 的 accumulate 类（`content-replacement`、
//!     `fork-context-ref`）和 boundary-cleared 类（`api-request*`、`last-prompt`、
//!     `file-history-*`）codeg 的解析本来就不读，不用带。
//!
//! * 切点之前出现过的 uuid：整份解析会跳过 resume 重放写的副本（同一个 uuid 第二次
//!   出现），从切点读起也要跳过，所以扫的时候一起记下（只记哈希）。
//!
//! 切点之前的元数据按（路径、切点、切点前 4 KiB 的内容）缓存：文件只往后长时
//! 切点之前不变，一次压缩只扫一次。
use std::collections::HashMap;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use chrono::{DateTime, Utc};
use regex::bytes::Regex;

use super::claude::{is_interrupt_marker, is_meta_message, ClaudeRecordAccumulator};

/// 切点之前至少要有这么多字节才切：小文件整份解析也快，还能整份进缓存。
pub(crate) const DEFAULT_MIN_SKIP_BYTES: u64 = 8 * 1024 * 1024;
/// 调门槛的环境变量：字节数，`off` 为不切（全部整份解析）。
pub(crate) const MIN_SKIP_ENV: &str = "CODEG_TRANSCRIPT_TAIL_MIN_BYTES";

/// 从尾部读的第一个窗口。
const FIRST_WINDOW: u64 = 4 * 1024 * 1024;
/// 窗口最大到这么大还找不到边界（或者找不到边界之前的真实提问）就不切。
const MAX_WINDOW: u64 = 64 * 1024 * 1024;
/// 从边界往前找保留段最多看这么多行。保留段只影响从哪开始，不影响结果对不对：
/// 切点之前的轮次都从存档拿。
const PRESERVED_SCAN_LINES: usize = 4096;
/// 取第一个的元数据最多从文件头读这么多。
const PREFIX_CAP: u64 = 8 * 1024 * 1024;

/// 环境变量的值 → 门槛；没设或写错了用默认值。
pub(crate) fn min_skip_from_env_value(value: Option<&str>) -> u64 {
    match value.map(str::trim) {
        Some(v) if v.eq_ignore_ascii_case("off") => u64::MAX,
        Some(v) => v.parse().unwrap_or(DEFAULT_MIN_SKIP_BYTES),
        None => DEFAULT_MIN_SKIP_BYTES,
    }
}

/// 现在的门槛（每次打开读一次环境变量，改了不用重启）。
pub(crate) fn min_skip() -> u64 {
    #[cfg(test)]
    if let Some(bytes) = TEST_MIN_SKIP.with(|v| v.get()) {
        return bytes;
    }
    min_skip_from_env_value(std::env::var(MIN_SKIP_ENV).ok().as_deref())
}

#[cfg(test)]
thread_local! {
    /// 测试用：这个线程上的门槛（编造的记录都很小）。
    static TEST_MIN_SKIP: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_min_skip(bytes: Option<u64>) {
    TEST_MIN_SKIP.with(|v| v.set(bytes));
}

#[cfg(test)]
thread_local! {
    /// 这个线程上 Claude 解析器从主记录文件读进来解析的字节数（测试并行跑，按线程计数）。
    pub(crate) static PARSED_BYTES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn parsed_bytes() -> u64 {
    PARSED_BYTES.with(|n| n.get())
}

/// 从哪个字节开始解析；`None` 为不切（没有压缩边界、切点前不到 `min_skip` 字节、
/// 窗口里找不到合适的切点）。
pub(crate) fn locate(path: &Path, min_skip: u64) -> io::Result<Option<u64>> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    if min_skip == u64::MAX || len <= min_skip {
        return Ok(None);
    }
    // 窗口往前扩时只读新的那段，接在已经读到的前面。
    let mut buf: Vec<u8> = Vec::new();
    let mut base = len;
    let mut window = FIRST_WINDOW.min(len);
    loop {
        let from = len - window;
        file.seek(SeekFrom::Start(from))?;
        let mut more = Vec::with_capacity((window as usize).min(MAX_WINDOW as usize));
        (&mut file).take(base - from).read_to_end(&mut more)?;
        more.extend_from_slice(&buf);
        buf = more;
        base = from;
        match cut_in(&buf, base) {
            Found::Cut(cut) => return Ok((cut > 0 && cut >= min_skip).then_some(cut)),
            Found::NoBoundary | Found::NeedMore => {}
        }
        if base == 0 || window >= MAX_WINDOW {
            return Ok(None);
        }
        window = (window * 2).min(len).min(MAX_WINDOW);
    }
}

enum Found {
    Cut(u64),
    NoBoundary,
    /// 边界找到了，但它之前的真实提问不在窗口里。
    NeedMore,
}

/// `buf` 是文件 `[base, base + buf.len())` 那段；`base > 0` 时第一行不完整，不算。
fn cut_in(buf: &[u8], base: u64) -> Found {
    let mut starts = Vec::new();
    let mut at = 0usize;
    if base > 0 {
        match buf.iter().position(|b| *b == b'\n') {
            Some(i) => at = i + 1,
            None => return Found::NoBoundary,
        }
    }
    while at < buf.len() {
        starts.push(at);
        at = match buf[at..].iter().position(|b| *b == b'\n') {
            Some(i) => at + i + 1,
            None => buf.len(),
        };
    }
    let line = |i: usize| -> &[u8] {
        let end = starts.get(i + 1).copied().unwrap_or(buf.len());
        &buf[starts[i]..end]
    };
    let parse = |i: usize| serde_json::from_slice::<serde_json::Value>(line(i)).ok();

    let Some((boundary, record)) = (0..starts.len()).rev().find_map(|i| {
        if !boundary_regex().is_match(line(i)) {
            return None;
        }
        let value = parse(i)?;
        is_compact_boundary(&value).then_some((i, value))
    }) else {
        return Found::NoBoundary;
    };

    // 保留段：边界前还留在模型上下文里的那几条。取能找到的最早一条；
    // 找到 `headUuid`（保留段的第一条）就不用再往前看。
    let meta = record.get("compactMetadata");
    let head_uuid = meta
        .and_then(|m| m.pointer("/preservedSegment/headUuid"))
        .and_then(|v| v.as_str());
    let mut preserved: Vec<&str> = Vec::new();
    if let Some(m) = meta {
        for key in ["headUuid", "anchorUuid", "tailUuid"] {
            if let Some(id) = m.pointer(&format!("/preservedSegment/{key}")) {
                preserved.extend(id.as_str());
            }
        }
        for key in ["uuids", "allUuids"] {
            if let Some(ids) = m
                .get("preservedMessages")
                .and_then(|p| p.get(key))
                .and_then(|v| v.as_array())
            {
                preserved.extend(ids.iter().filter_map(|v| v.as_str()));
            }
        }
    }
    let mut from = boundary;
    // 只解析含这些 uuid 的行。
    let pattern = preserved
        .iter()
        .map(|id| regex::escape(id))
        .collect::<Vec<_>>()
        .join("|");
    if let Some(candidates) = (!preserved.is_empty())
        .then(|| Regex::new(&pattern).ok())
        .flatten()
    {
        for i in (0..boundary).rev().take(PRESERVED_SCAN_LINES) {
            if !candidates.is_match(line(i)) {
                continue;
            }
            let Some(value) = parse(i) else { continue };
            let Some(uuid) = value.get("uuid").and_then(|u| u.as_str()) else {
                continue;
            };
            if preserved.contains(&uuid) {
                from = i;
                if Some(uuid) == head_uuid {
                    break;
                }
            }
        }
    }

    // 再往前退到一条真实提问：从那里开始，分轮和整份解析一样。
    let prompt = (0..=from).rev().find(|&i| {
        user_record_regex().is_match(line(i)) && parse(i).is_some_and(|v| starts_a_turn(&v))
    });
    match prompt {
        Some(i) => Found::Cut(base + starts[i] as u64),
        None => Found::NeedMore,
    }
}

fn boundary_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new("compact_boundary").unwrap())
}

fn user_record_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""type"\s*:\s*"user""#).unwrap())
}

pub(crate) fn is_compact_boundary(value: &serde_json::Value) -> bool {
    value.get("type").and_then(|t| t.as_str()) == Some("system")
        && value.get("subtype").and_then(|t| t.as_str()) == Some("compact_boundary")
}

/// 用户自己打的一条提问：不是工具结果、不是压缩摘要、不是 CLI 注入的说明、
/// 不是后台任务的通知、不是中断标记，也不在子智能体的分支里。
pub(crate) fn starts_a_turn(value: &serde_json::Value) -> bool {
    if value.get("type").and_then(|t| t.as_str()) != Some("user")
        || value
            .get("uuid")
            .and_then(|u| u.as_str())
            .is_none_or(str::is_empty)
        || is_meta_message(value)
        || is_interrupt_marker(value)
        || value.get("toolUseResult").is_some()
    {
        return false;
    }
    let flag = |key: &str| value.get(key).and_then(|v| v.as_bool()).unwrap_or(false);
    if flag("isCompactSummary") || flag("isSidechain") || flag("isVisibleInTranscriptOnly") {
        return false;
    }
    // 以标签开头的是 CLI 写的（斜杠命令 `<command-name>`、它的输出
    // `<local-command-stdout>`、后台任务通知……），不算。真实提问偶尔也以 `<` 开头，
    // 那就再往前找一条，不影响结果。
    let tagged = |text: &str| text.trim_start().starts_with('<');
    match value.pointer("/message/content") {
        Some(serde_json::Value::String(text)) => !tagged(text),
        Some(serde_json::Value::Array(blocks)) => {
            !blocks
                .iter()
                .any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_result"))
                && !blocks
                    .first()
                    .and_then(|b| b.get("text"))
                    .and_then(|t| t.as_str())
                    .is_some_and(tagged)
        }
        _ => false,
    }
}

/// 切点之前那段带到结果里的元数据（规则见模块说明）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct HeadMeta {
    pub cwd: Option<String>,
    pub first_timestamp: Option<DateTime<Utc>>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub ai_title: Option<String>,
    pub custom_title: Option<String>,
    pub git_branch: Option<String>,
    /// `git_branch` 是不是确定的。不确定时（候选行解析出来不是顶层的分支），
    /// 切点之后也没有分支的话就不切。
    pub git_branch_known: bool,
    /// 切点之前出现过的 uuid（[`uuid_print`]）。按 `"uuid":"…"` 找，嵌在别的字段里的
    /// 也会记进来；那样切点之后同 uuid 的记录会被跳过，和存档核对不上，改用整份解析。
    pub uuids: Arc<std::collections::HashSet<u64>>,
}

/// 记 uuid 用的哈希（进程里固定）。
pub(crate) fn uuid_print(uuid: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    uuid.hash(&mut hasher);
    hasher.finish()
}

impl HeadMeta {
    /// 让累加器从切点接着读，结果和从头读一样。
    pub(crate) fn seed(&self, acc: &mut ClaudeRecordAccumulator) {
        acc.cwd = self.cwd.clone();
        acc.first_timestamp = self.first_timestamp;
        acc.title = self.title.clone();
        acc.model = self.model.clone();
        acc.ai_title = self.ai_title.clone();
        acc.custom_title = self.custom_title.clone();
        acc.git_branch = self.git_branch.clone().filter(|_| self.git_branch_known);
        acc.seen_before_start = Some(self.uuids.clone());
    }
}

fn title_record_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""type"\s*:\s*"(?:custom-title|ai-title)""#).unwrap())
}

fn uuid_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""uuid"\s*:\s*"([^"\\]+)""#).unwrap())
}

fn git_branch_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""gitBranch"\s*:\s*"[^"]"#).unwrap())
}

type HeadKey = (PathBuf, u64);

fn head_cache() -> &'static Mutex<HashMap<HeadKey, (u64, HeadMeta)>> {
    static CACHE: OnceLock<Mutex<HashMap<HeadKey, (u64, HeadMeta)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 去掉记录文件 `path` 切点之前元数据的缓存（`codeg-cli sessions slim` 换了文件以后）。
pub(crate) fn forget(path: &Path) {
    if let Ok(mut cache) = head_cache().lock() {
        cache.retain(|(cached, _), _| cached != path);
    }
}

/// 最多记这么多个（每个是几个短字符串，加每条记录 8 字节的 uuid 哈希）。
const HEAD_CACHE_ENTRIES: usize = 16;

/// 切点前 4 KiB 的指纹：文件被换掉或改写时，同一个切点上的内容一般就不一样了。
fn before_cut_print(file: &mut File, cut: u64) -> io::Result<u64> {
    let from = cut.saturating_sub(4096);
    file.seek(SeekFrom::Start(from))?;
    let mut buf = Vec::with_capacity((cut - from) as usize);
    (&mut *file).take(cut - from).read_to_end(&mut buf)?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    buf.hash(&mut hasher);
    Ok(hasher.finish())
}

/// `[0, cut)` 那段的元数据；`None` 为放弃（取第一个的那几样 8 MiB 里没齐）。
pub(crate) fn head_meta(path: &Path, cut: u64) -> io::Result<Option<HeadMeta>> {
    let mut file = File::open(path)?;
    let print = before_cut_print(&mut file, cut)?;
    let key = (path.to_path_buf(), cut);
    if let Some((cached, meta)) = head_cache().lock().ok().and_then(|c| c.get(&key).cloned()) {
        if cached == print {
            return Ok(Some(meta));
        }
    }
    file.seek(SeekFrom::Start(0))?;
    let Some(meta) = scan_head(file, cut, path)? else {
        return Ok(None);
    };
    if let Ok(mut cache) = head_cache().lock() {
        if cache.len() >= HEAD_CACHE_ENTRIES && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(key, (print, meta.clone()));
    }
    Ok(Some(meta))
}

fn scan_head(file: File, cut: u64, path: &Path) -> io::Result<Option<HeadMeta>> {
    let mut reader = BufReader::with_capacity(1 << 20, file.take(cut));
    let mut acc = ClaudeRecordAccumulator::new(path.to_path_buf());
    let mut line = Vec::new();
    let mut read = 0u64;
    let mut prefix_done = false;
    let mut branch_line: Vec<u8> = Vec::new();
    let mut uuids = std::collections::HashSet::new();
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        read += n as u64;
        for found in uuid_regex().captures_iter(&line) {
            if let Ok(uuid) = std::str::from_utf8(&found[1]) {
                uuids.insert(uuid_print(uuid));
            }
        }
        if !prefix_done {
            if let Ok(text) = std::str::from_utf8(&line) {
                acc.feed_line(text.trim_end_matches(['\n', '\r']));
            }
            prefix_done = acc.cwd.is_some()
                && acc.first_timestamp.is_some()
                && acc.title.is_some()
                && acc.model.is_some();
            if !prefix_done && read >= PREFIX_CAP {
                return Ok(None);
            }
            // 喂进累加器的行里的标题、分支它自己记着。
            continue;
        }
        if title_record_regex().is_match(&line) {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&line) {
                let kind = value.get("type").and_then(|t| t.as_str()).unwrap_or("");
                super::claude::capture_title_record(
                    &value,
                    kind,
                    &mut acc.custom_title,
                    &mut acc.ai_title,
                );
            }
        }
        if git_branch_regex().is_match(&line) {
            std::mem::swap(&mut branch_line, &mut line);
        }
    }
    let mut meta = HeadMeta {
        cwd: acc.cwd.take(),
        first_timestamp: acc.first_timestamp,
        title: acc.title.take(),
        model: acc.model.take(),
        ai_title: acc.ai_title.take(),
        custom_title: acc.custom_title.take(),
        git_branch: acc.git_branch.take(),
        git_branch_known: true,
        uuids: Arc::new(uuids),
    };
    if !branch_line.is_empty() {
        match serde_json::from_slice::<serde_json::Value>(&branch_line)
            .ok()
            .as_ref()
            .and_then(|v| v.get("gitBranch"))
            .and_then(|b| b.as_str())
            .filter(|b| !b.is_empty())
        {
            Some(branch) => meta.git_branch = Some(branch.to_string()),
            None => meta.git_branch_known = false,
        }
    }
    Ok(Some(meta))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_lines(path: &Path, lines: &[serde_json::Value]) -> Vec<u64> {
        let mut text = String::new();
        let mut offsets = Vec::new();
        for line in lines {
            offsets.push(text.len() as u64);
            text.push_str(&serde_json::to_string(line).unwrap());
            text.push('\n');
        }
        std::fs::write(path, text).unwrap();
        offsets
    }

    fn user(uuid: &str, text: &str) -> serde_json::Value {
        json!({"type": "user", "uuid": uuid, "timestamp": "2026-01-01T00:00:00Z",
               "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
    }

    fn boundary(uuid: &str, head: Option<&str>) -> serde_json::Value {
        let mut meta = json!({"trigger": "auto"});
        if let Some(head) = head {
            meta["preservedSegment"] =
                json!({"headUuid": head, "anchorUuid": "x", "tailUuid": "y"});
        }
        json!({"type": "system", "subtype": "compact_boundary", "uuid": uuid,
               "timestamp": "2026-01-01T00:00:00Z", "compactMetadata": meta})
    }

    #[test]
    fn cut_is_the_prompt_before_the_preserved_segment_of_the_last_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let lines = vec![
            user("u0", "first"),
            boundary("b1", None),
            user("u1", "second"),
            json!({"type": "assistant", "uuid": "a1", "message": {"role": "assistant", "content": []}}),
            user("u2", "kept"),
            // 斜杠命令记录不算真实提问：切点不能落在这里。
            json!({"type": "user", "uuid": "c2", "timestamp": "2026-01-01T00:00:00Z",
                   "message": {"role": "user", "content": "<command-name>/model</command-name>"}}),
            // 保留段从工具结果开始：要再往前退到 u2。
            json!({"type": "user", "uuid": "r2", "toolUseResult": {},
                   "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t"}]}}),
            user("u3", "third"),
            boundary("b2", Some("r2")),
            json!({"type": "user", "uuid": "s2", "isCompactSummary": true,
                   "message": {"role": "user", "content": "summary"}}),
            user("u4", "after"),
        ];
        let offsets = write_lines(&path, &lines);
        assert_eq!(locate(&path, 0).unwrap(), Some(offsets[4]));
        // 切点之前不够门槛就不切。
        assert_eq!(locate(&path, offsets[4] + 1).unwrap(), None);
        assert_eq!(locate(&path, u64::MAX).unwrap(), None);
    }

    #[test]
    fn without_a_boundary_or_a_prompt_before_it_nothing_is_cut() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        write_lines(&path, &[user("u0", "a"), user("u1", "b")]);
        assert_eq!(locate(&path, 0).unwrap(), None);
        // 提到 compact_boundary 的普通提问不算边界。
        write_lines(
            &path,
            &[
                user("u0", "a"),
                user("u1", "\"subtype\":\"compact_boundary\""),
            ],
        );
        assert_eq!(locate(&path, 0).unwrap(), None);
        // 边界就在第一条提问上：切点是 0，等于不切。
        write_lines(
            &path,
            &[user("u0", "a"), boundary("b", None), user("u1", "b")],
        );
        assert_eq!(locate(&path, 0).unwrap(), None);
    }

    #[test]
    fn min_skip_env_value() {
        assert_eq!(min_skip_from_env_value(None), DEFAULT_MIN_SKIP_BYTES);
        assert_eq!(min_skip_from_env_value(Some("off")), u64::MAX);
        assert_eq!(min_skip_from_env_value(Some(" 1024 ")), 1024);
        assert_eq!(
            min_skip_from_env_value(Some("lots")),
            DEFAULT_MIN_SKIP_BYTES
        );
    }
}
