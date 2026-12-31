//! 选切点、写裁剪后的文件、自检。只读原文件，不改它。
//!
//! 规则照人工方案（`reports/dispatcher-slimming-plan-2026-12-30.md` 第 2、4 节）：
//!
//! * 切点：倒数第 K 次 `compact_boundary`；它带保留段（`preservedSegment` /
//!   `preservedMessages`）时从保留段最早的那条开始；再往前退到一条真实提问
//!   （判断和 `parsers::claude_tail` 一样，codeg 打开会话时的切点也是这么找的）。
//! * 切点之前要带上的：取最后一条的元数据（标题、模式……，CLI 的 last-wins 类）、
//!   全留的元数据（`content-replacement` 这类 accumulate 类），以及切点之后的
//!   `api-request` 引用到、但只在切点之前出现过的 `api-request-shape` / `api-request-blob`。
//!   带上的行原样放在文件头，顺序不变，后面接切点起的原样内容。
//! * 自检（[`check`]）重新读一遍写出来的文件，不信任写的过程。
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::parsers::claude_tail::{is_compact_boundary, starts_a_turn};

/// 只留最后一条的元数据（CLI `readTranscriptForLoad` 的 last-wins 类）。
const CARRY_LAST: &[&str] = &[
    "ai-title",
    "custom-title",
    "summary",
    "tag",
    "pr-link",
    "agent-name",
    "agent-color",
    "agent-setting",
    "mode",
    "permission-mode",
    "atis-latch",
    "cost-state",
    "worktree-state",
    "memory-mode",
    "attribution-snapshot",
    "last-prompt",
    "isolation-latch",
    "dev-mods",
    "bridge-session",
    "history-suppression",
    "relocated",
    "ended-by-model",
    "artifact-autoreact-ledger",
];

/// 全部留下的元数据（accumulate 类）。
const CARRY_ALL: &[&str] = &[
    "content-replacement",
    "fork-context-ref",
    "frame-link",
    "artifact-comment-monitor",
    "observer-ref",
];

const SHAPE: &str = "api-request-shape";
const BLOB: &str = "api-request-blob";
const REQUEST: &str = "api-request";

/// 一行是什么（只记选点和自检要用的）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Kind {
    Boundary {
        preserved: Vec<String>,
    },
    Prompt,
    CarryLast(String),
    CarryAll,
    Shape(String),
    Blob(String),
    /// `api-request`：引用到的哈希（记录里所有像哈希的字符串，宁多勿少）。
    Request(Vec<String>),
    Other,
    /// 解析不了的行。
    Bad,
}

#[derive(Debug, Clone)]
struct Line {
    start: u64,
    len: u64,
    kind: Kind,
    uuid: Option<String>,
    parent: Option<String>,
    timestamp: Option<String>,
}

/// 原文件读一遍的结果。
#[derive(Debug)]
pub struct Scan {
    lines: Vec<Line>,
    /// 读到的字节数（到最后一个换行为止）。
    pub size: u64,
    /// 文件末尾没有换行的那段（CLI 正在写的半行）的字节数。正式裁剪要求是 0。
    pub partial_tail: u64,
    boundaries: Vec<usize>,
}

impl Scan {
    pub fn lines(&self) -> usize {
        self.lines.len()
    }

    pub fn compactions(&self) -> usize {
        self.boundaries.len()
    }

    pub fn bad_lines(&self) -> usize {
        self.lines.iter().filter(|l| l.kind == Kind::Bad).count()
    }
}

/// 记录里像哈希的字符串（16–64 位小写十六进制）。
fn hashes_in(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s)
            if (16..=64).contains(&s.len())
                && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
        {
            out.push(s.clone())
        }
        Value::Array(items) => items.iter().for_each(|v| hashes_in(v, out)),
        Value::Object(map) => map.values().for_each(|v| hashes_in(v, out)),
        _ => {}
    }
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// 压缩边界的保留段里点到的 uuid（`claude_tail` 找切点时看的同一批字段）。
fn preserved_ids(value: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let Some(meta) = value.get("compactMetadata") else {
        return ids;
    };
    for key in ["headUuid", "anchorUuid", "tailUuid"] {
        if let Some(id) = meta
            .pointer(&format!("/preservedSegment/{key}"))
            .and_then(Value::as_str)
        {
            ids.push(id.to_owned());
        }
    }
    for key in ["uuids", "allUuids"] {
        if let Some(list) = meta
            .get("preservedMessages")
            .and_then(|p| p.get(key))
            .and_then(Value::as_array)
        {
            ids.extend(list.iter().filter_map(Value::as_str).map(str::to_owned));
        }
    }
    ids
}

fn classify(value: &Value) -> Kind {
    let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
    if is_compact_boundary(value) {
        return Kind::Boundary {
            preserved: preserved_ids(value),
        };
    }
    if starts_a_turn(value) {
        return Kind::Prompt;
    }
    match kind {
        SHAPE => str_field(value, "shapeHash").map_or(Kind::Other, Kind::Shape),
        BLOB => str_field(value, "hash").map_or(Kind::Other, Kind::Blob),
        REQUEST => {
            let mut refs = Vec::new();
            hashes_in(value, &mut refs);
            Kind::Request(refs)
        }
        k if CARRY_LAST.contains(&k) => Kind::CarryLast(k.to_owned()),
        k if CARRY_ALL.contains(&k) => Kind::CarryAll,
        _ => Kind::Other,
    }
}

fn read_line(value: Option<Value>, start: u64, len: u64) -> Line {
    match value {
        Some(value) if value.is_object() => Line {
            start,
            len,
            kind: classify(&value),
            uuid: str_field(&value, "uuid"),
            parent: str_field(&value, "parentUuid"),
            timestamp: str_field(&value, "timestamp"),
        },
        _ => Line {
            start,
            len,
            kind: Kind::Bad,
            uuid: None,
            parent: None,
            timestamp: None,
        },
    }
}

/// 读一遍原文件。一次只解析一行，内存里只留每行的位置和几个短字段。
pub fn scan(path: &Path) -> io::Result<Scan> {
    let mut reader = BufReader::with_capacity(1 << 20, File::open(path)?);
    let mut lines = Vec::new();
    let mut boundaries = Vec::new();
    let mut buf = Vec::new();
    let mut at = 0u64;
    let mut partial_tail = 0u64;
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)? as u64;
        if n == 0 {
            break;
        }
        if buf.last() != Some(&b'\n') {
            partial_tail = n;
            break;
        }
        let body = &buf[..buf.len() - 1];
        if body.iter().all(u8::is_ascii_whitespace) {
            // 空行：原样留着位置，不算记录。
            lines.push(read_line(Some(Value::Object(Default::default())), at, n));
        } else {
            let line = read_line(serde_json::from_slice(body).ok(), at, n);
            if matches!(line.kind, Kind::Boundary { .. }) {
                boundaries.push(lines.len());
            }
            lines.push(line);
        }
        at += n;
    }
    Ok(Scan {
        lines,
        size: at,
        partial_tail,
        boundaries,
    })
}

/// 选点的结果。
#[derive(Debug, Clone, Serialize)]
pub struct Plan {
    /// 倒数第几次压缩。
    pub keep_compactions: usize,
    /// 选中的压缩是第几次（从 1 数）。
    pub boundary_ordinal: usize,
    /// 选中的压缩边界在原文件第几行（从 1 数）。
    pub boundary_line: usize,
    pub boundary_time: Option<String>,
    /// 切点（新文件正文第一行）在原文件第几行（从 1 数）。
    pub cut_line: usize,
    pub cut_time: Option<String>,
    pub cut_offset: u64,
    /// 切点之前带上的行：元数据几条、shape 几条、blob 几条。
    pub carried_meta: usize,
    pub carried_shapes: usize,
    pub carried_blobs: usize,
    /// 新文件的行数和字节数。
    pub kept_lines: usize,
    pub kept_bytes: u64,
    pub removed_bytes: u64,
    #[serde(skip)]
    head: Vec<usize>,
    #[serde(skip)]
    cut: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    /// 压缩次数不到 K 次。
    TooFewCompactions { have: usize, want: usize },
    /// 切点退到了文件头：没有可去掉的。
    NothingToRemove,
    /// 切点之后有解析不了的行。
    BadLines(usize),
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooFewCompactions { have, want } => write!(
                f,
                "the transcript has {have} compaction(s); keeping from the {want}th last needs at least {want}"
            ),
            Self::NothingToRemove => write!(
                f,
                "the cut point falls at the start of the transcript: there is nothing to remove"
            ),
            Self::BadLines(n) => write!(
                f,
                "{n} line(s) after the cut point are not JSON; refusing to slim a damaged transcript"
            ),
        }
    }
}

/// 从倒数第 `keep` 次压缩选切点。
pub fn choose(scan: &Scan, keep: usize) -> Result<Plan, PlanError> {
    let have = scan.boundaries.len();
    if keep == 0 || have < keep {
        return Err(PlanError::TooFewCompactions { have, want: keep });
    }
    let boundary = scan.boundaries[have - keep];
    let Kind::Boundary { preserved } = &scan.lines[boundary].kind else {
        unreachable!("boundaries index boundary lines");
    };
    // 保留段里的每条，取它在边界之前最近的一份（resume 重放会写同一 uuid 的副本）。
    let wanted: HashSet<&str> = preserved.iter().map(String::as_str).collect();
    let mut from = boundary;
    if !wanted.is_empty() {
        let mut found: HashSet<&str> = HashSet::new();
        for i in (0..boundary).rev() {
            if let Some(uuid) = scan.lines[i].uuid.as_deref() {
                if wanted.contains(uuid) && found.insert(uuid) {
                    from = i;
                }
            }
            if found.len() == wanted.len() {
                break;
            }
        }
    }
    let mut cut = from;
    while cut > 0 && scan.lines[cut].kind != Kind::Prompt {
        cut -= 1;
    }
    if cut == 0 {
        return Err(PlanError::NothingToRemove);
    }
    let bad = scan.lines[cut..]
        .iter()
        .filter(|l| l.kind == Kind::Bad)
        .count();
    if bad > 0 {
        return Err(PlanError::BadLines(bad));
    }

    // 切点之前要带上的。
    let mut last: HashMap<&str, usize> = HashMap::new();
    let mut head = Vec::new();
    let mut carried_meta = 0;
    for (i, line) in scan.lines[..cut].iter().enumerate() {
        match &line.kind {
            Kind::CarryLast(kind) => {
                last.insert(kind.as_str(), i);
            }
            Kind::CarryAll => {
                head.push(i);
                carried_meta += 1;
            }
            _ => {}
        }
    }
    carried_meta += last.len();
    head.extend(last.values().copied());
    let mut defined_after: HashSet<&str> = HashSet::new();
    let mut needed: HashSet<&str> = HashSet::new();
    for line in &scan.lines[cut..] {
        match &line.kind {
            Kind::Shape(h) | Kind::Blob(h) => {
                defined_after.insert(h);
            }
            Kind::Request(refs) => needed.extend(refs.iter().map(String::as_str)),
            _ => {}
        }
    }
    let (mut carried_shapes, mut carried_blobs) = (0, 0);
    // 同一个哈希在切点之前出现多次时只带最后一份。
    let mut picked: HashMap<&str, usize> = HashMap::new();
    for (i, line) in scan.lines[..cut].iter().enumerate() {
        if let Kind::Shape(h) | Kind::Blob(h) = &line.kind {
            if needed.contains(h.as_str()) && !defined_after.contains(h.as_str()) {
                picked.insert(h, i);
            }
        }
    }
    for &i in picked.values() {
        match scan.lines[i].kind {
            Kind::Shape(_) => carried_shapes += 1,
            _ => carried_blobs += 1,
        }
        head.push(i);
    }
    head.sort_unstable();
    head.dedup();

    let kept_bytes =
        head.iter().map(|&i| scan.lines[i].len).sum::<u64>() + (scan.size - scan.lines[cut].start);
    Ok(Plan {
        keep_compactions: keep,
        boundary_ordinal: have - keep + 1,
        boundary_line: boundary + 1,
        boundary_time: scan.lines[boundary].timestamp.clone(),
        cut_line: cut + 1,
        cut_time: scan.lines[cut].timestamp.clone(),
        cut_offset: scan.lines[cut].start,
        carried_meta,
        carried_shapes,
        carried_blobs,
        kept_lines: head.len() + scan.lines.len() - cut,
        kept_bytes,
        removed_bytes: scan.size - kept_bytes,
        head,
        cut,
    })
}

fn copy_range(src: &mut File, start: u64, len: u64, out: &mut impl Write) -> io::Result<()> {
    src.seek(SeekFrom::Start(start))?;
    let copied = io::copy(&mut src.take(len), out)?;
    if copied != len {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "the transcript got shorter while it was copied",
        ));
    }
    Ok(())
}

/// 按 `plan` 把原文件 `src` 裁剪后写进 `out`（调用方负责 fsync）。返回写出内容的 sha256。
pub fn write(scan: &Scan, plan: &Plan, src: &Path, out: &mut impl Write) -> io::Result<String> {
    let mut file = File::open(src)?;
    let mut hashing = HashingWriter {
        inner: out,
        hash: Sha256::new(),
    };
    for &i in &plan.head {
        let line = &scan.lines[i];
        copy_range(&mut file, line.start, line.len, &mut hashing)?;
    }
    let start = scan.lines[plan.cut].start;
    copy_range(&mut file, start, scan.size - start, &mut hashing)?;
    hashing.inner.flush()?;
    Ok(format!("{:x}", hashing.hash.finalize()))
}

struct HashingWriter<'a, W: Write> {
    inner: &'a mut W,
    hash: Sha256,
}

impl<W: Write> Write for HashingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hash.update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// 一项自检。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Check {
    pub name: &'static str,
    pub ok: bool,
    pub detail: String,
}

impl Check {
    fn new(name: &'static str, ok: bool, detail: impl Into<String>) -> Self {
        Self {
            name,
            ok,
            detail: detail.into(),
        }
    }
}

/// 都过了没有。
pub fn passed(checks: &[Check]) -> bool {
    checks.iter().all(|c| c.ok)
}

/// 读回裁剪后的文件 `slim`，和原文件 `original`（以及读原文件时的 `scan`）对照：
///
/// 1. 每行都是 JSON 对象，文件以换行结尾；
/// 2. 选中的那次和之后的每个压缩边界都在，它们保留段里点到的消息也都在；
/// 3. 最后一行和原文件最后一行字节相同；
/// 4. 除了切点那条，没有因为裁剪才断开的父指针（原文件里本来就指向不存在的不算）；
/// 5. 切点之后的 `api-request` 引用到的 shape / blob，原文件里有的，新文件里也有；
/// 6. 内容和选点算出来的一致（行数、字节数）。
pub fn check(scan: &Scan, plan: &Plan, original: &Path, slim: &Path) -> io::Result<Vec<Check>> {
    let mut checks = Vec::new();
    let mut reader = BufReader::with_capacity(1 << 20, File::open(slim)?);
    let mut buf = Vec::new();
    let mut parsed: Vec<Line> = Vec::new();
    let mut bad = 0usize;
    let mut ends_with_newline = true;
    let mut size = 0u64;
    let mut last_line: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ends_with_newline = buf.last() == Some(&b'\n');
        let body = if ends_with_newline {
            &buf[..n - 1]
        } else {
            &buf[..]
        };
        let line = if body.iter().all(u8::is_ascii_whitespace) {
            read_line(Some(Value::Object(Default::default())), 0, n as u64)
        } else {
            read_line(serde_json::from_slice(body).ok(), 0, n as u64)
        };
        if line.kind == Kind::Bad {
            bad += 1;
        }
        parsed.push(line);
        last_line.clear();
        last_line.extend_from_slice(&buf);
    }
    checks.push(Check::new(
        "lines_parse",
        bad == 0 && ends_with_newline && !parsed.is_empty(),
        format!(
            "{} line(s), {bad} not JSON{}",
            parsed.len(),
            if ends_with_newline {
                ""
            } else {
                ", no newline at the end"
            }
        ),
    ));

    let slim_uuids: HashSet<&str> = parsed.iter().filter_map(|l| l.uuid.as_deref()).collect();
    // 2. 边界和保留段。
    let mut missing_boundaries = 0;
    let mut missing_preserved = 0;
    let first_boundary = scan.boundaries.len() - plan.keep_compactions;
    for &b in &scan.boundaries[first_boundary..] {
        let line = &scan.lines[b];
        if line
            .uuid
            .as_deref()
            .is_some_and(|u| !slim_uuids.contains(u))
        {
            missing_boundaries += 1;
        }
        if let Kind::Boundary { preserved } = &line.kind {
            let before: HashSet<&str> = scan.lines[..b]
                .iter()
                .filter_map(|l| l.uuid.as_deref())
                .collect();
            missing_preserved += preserved
                .iter()
                .filter(|id| before.contains(id.as_str()) && !slim_uuids.contains(id.as_str()))
                .count();
        }
    }
    let slim_boundaries = parsed
        .iter()
        .filter(|l| matches!(l.kind, Kind::Boundary { .. }))
        .count();
    checks.push(Check::new(
        "boundaries_kept",
        missing_boundaries == 0 && slim_boundaries >= plan.keep_compactions,
        format!(
            "{slim_boundaries} compaction boundar{} kept, {missing_boundaries} of the last {} missing",
            if slim_boundaries == 1 { "y" } else { "ies" },
            plan.keep_compactions
        ),
    ));
    checks.push(Check::new(
        "preserved_segments_kept",
        missing_preserved == 0,
        format!("{missing_preserved} preserved message(s) missing"),
    ));

    // 3. 最后一行。
    let original_last = match scan.lines.last() {
        Some(line) => {
            let mut file = File::open(original)?;
            let mut bytes = Vec::new();
            file.seek(SeekFrom::Start(line.start))?;
            (&mut file).take(line.len).read_to_end(&mut bytes)?;
            bytes
        }
        None => Vec::new(),
    };
    checks.push(Check::new(
        "last_line_same",
        !original_last.is_empty() && original_last == last_line,
        if original_last == last_line {
            "the last line is byte for byte the original's".to_string()
        } else {
            "the last line differs from the original's".to_string()
        },
    ));

    // 4. 父指针：只算原文件里接得上、裁剪后接不上的。正文第一行（切点）除外。
    let original_uuids: HashSet<&str> = scan
        .lines
        .iter()
        .filter_map(|l| l.uuid.as_deref())
        .collect();
    let body_from = plan.head.len().min(parsed.len());
    let mut broken = 0usize;
    for (i, line) in parsed.iter().enumerate().skip(body_from) {
        let Some(parent) = line.parent.as_deref() else {
            continue;
        };
        if !slim_uuids.contains(parent) && original_uuids.contains(parent) && i != body_from {
            broken += 1;
        }
    }
    checks.push(Check::new(
        "parents_linked",
        broken == 0,
        format!("{broken} parent link(s) broken besides the cut point's"),
    ));

    // 5. api-request 引用。
    let defined_original: HashSet<&str> = scan
        .lines
        .iter()
        .filter_map(|l| match &l.kind {
            Kind::Shape(h) | Kind::Blob(h) => Some(h.as_str()),
            _ => None,
        })
        .collect();
    let defined_slim: HashSet<&str> = parsed
        .iter()
        .filter_map(|l| match &l.kind {
            Kind::Shape(h) | Kind::Blob(h) => Some(h.as_str()),
            _ => None,
        })
        .collect();
    let unresolved = parsed
        .iter()
        .filter_map(|l| match &l.kind {
            Kind::Request(refs) => Some(refs),
            _ => None,
        })
        .flatten()
        .filter(|h| defined_original.contains(h.as_str()) && !defined_slim.contains(h.as_str()))
        .collect::<HashSet<_>>()
        .len();
    checks.push(Check::new(
        "api_request_refs",
        unresolved == 0,
        format!("{unresolved} referenced shape/blob record(s) missing"),
    ));

    // 6. 和选点一致。
    checks.push(Check::new(
        "matches_plan",
        parsed.len() == plan.kept_lines && size == plan.kept_bytes,
        format!(
            "{} line(s), {size} bytes (plan: {} line(s), {} bytes)",
            parsed.len(),
            plan.kept_lines,
            plan.kept_bytes
        ),
    ));
    Ok(checks)
}
