//! Portable, versioned local history. The caller supplies the history directory.
mod alignment;
mod files;
#[cfg(test)]
mod tests;

use crate::models::{AgentType, ConversationDetail, MessageTurn};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

const VERSION: u32 = 1;
/// The history directory's name under the application data directory.
pub const DIR: &str = "history";
const RECORD: &str = "conversation.jsonl";
const LOCK: &str = ".write.lock";

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// The readable prefix is lowercased and the digest covers the exact agent
/// type, so custom agents differing only in case stay apart on
/// case-insensitive volumes.
fn directory(root: &Path, agent: AgentType, id: &str) -> PathBuf {
    let wire = agent.as_wire();
    let mut digest = Sha256::new();
    digest.update(wire.as_bytes());
    digest.update([0u8]);
    digest.update(id.as_bytes());
    let prefix = wire.replace(':', "_").to_ascii_lowercase();
    root.join(format!("{prefix}-{:x}", digest.finalize()))
}

fn check_dir(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.is_dir() {
        Ok(())
    } else {
        Err(invalid("history path must be a directory"))
    }
}

fn open_record(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid("history record must be a regular file"));
    }
    File::open(path)
}

#[derive(Deserialize)]
struct Header {
    version: u32,
    conversation: Value,
    /// Stored position of each turn of the last saved source, in source order.
    #[serde(default)]
    source_order: Option<Vec<usize>>,
    /// Revision digest under `raw/<key>/` for each raw source key.
    #[serde(default)]
    raw: BTreeMap<String, String>,
}

/// What a save carries over from the stored header.
#[derive(Default)]
struct Saved {
    source_order: Option<Vec<usize>>,
    raw: BTreeMap<String, String>,
}

fn is_digest(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Deserialize, Serialize)]
struct Segment {
    reason: String,
    time: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Entry {
    Boundary { segment: Segment },
    Turn(Box<MessageTurn>),
}

fn read_header(
    reader: &mut impl BufRead,
    agent: AgentType,
    id: &str,
) -> io::Result<(ConversationDetail, Saved)> {
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut header: Header = serde_json::from_str(&line)?;
    if header.version != VERSION {
        return Err(invalid("unsupported history version"));
    }
    let meta = header
        .conversation
        .as_object_mut()
        .ok_or_else(|| invalid("invalid history header"))?;
    meta.insert("turns".into(), Value::Array(Vec::new()));
    let detail: ConversationDetail = serde_json::from_value(header.conversation)?;
    if detail.summary.agent_type != agent || detail.summary.id != id {
        return Err(invalid("history identity mismatch"));
    }
    // Keys and digests become path components.
    if !header
        .raw
        .iter()
        .all(|(key, digest)| is_digest(key) && is_digest(digest))
    {
        return Err(invalid("invalid raw revision in history header"));
    }
    let saved = Saved {
        source_order: header.source_order,
        raw: header.raw,
    };
    Ok((detail, saved))
}

/// Whether `root` holds a saved record for this conversation.
pub fn contains(root: &Path, agent: AgentType, id: &str) -> bool {
    fs::symlink_metadata(directory(root, agent, id).join(RECORD)).is_ok_and(|m| m.is_file())
}

pub fn read(root: &Path, agent: AgentType, id: &str) -> io::Result<ConversationDetail> {
    check_dir(root)?;
    let dir = directory(root, agent, id);
    check_dir(&dir)?;
    let mut reader = BufReader::new(open_record(&dir.join(RECORD))?);
    let (mut detail, _) = read_header(&mut reader, agent, id)?;
    for line in reader.lines() {
        match serde_json::from_str(&line?)? {
            Entry::Turn(turn) => detail.turns.push(*turn),
            Entry::Boundary { segment } => drop(segment),
        }
    }
    Ok(detail)
}

/// The stored position of each turn of the last saved source, from the first
/// line only; `None` for a record written before the order was kept.
pub fn source_order(root: &Path, agent: AgentType, id: &str) -> io::Result<Option<Vec<usize>>> {
    check_dir(root)?;
    let dir = directory(root, agent, id);
    check_dir(&dir)?;
    let mut reader = BufReader::new(open_record(&dir.join(RECORD))?);
    Ok(read_header(&mut reader, agent, id)?.1.source_order)
}

/// The saved conversation followed by the turns of `source` that a save now
/// would append, without writing anything, and how many turns were saved.
/// Matching leaves timestamps out, as for a parser that has none.
pub fn read_merged(
    root: &Path,
    agent: AgentType,
    id: &str,
    source: &[MessageTurn],
) -> io::Result<(ConversationDetail, usize)> {
    check_dir(root)?;
    let dir = directory(root, agent, id);
    check_dir(&dir)?;
    let mut reader = BufReader::new(open_record(&dir.join(RECORD))?);
    let (mut detail, saved) = read_header(&mut reader, agent, id)?;
    let mut alignment = alignment::History::new(TimestampSource::Synthesized);
    for line in reader.lines() {
        if let Entry::Turn(turn) = serde_json::from_str(&line?)? {
            alignment.record(&turn)?;
            detail.turns.push(*turn);
        }
    }
    let saved_turns = detail.turns.len();
    let mut added = Vec::new();
    alignment.append(&mut added, source, saved.source_order.as_deref())?;
    for line in added.split(|&b| b == b'\n').filter(|line| !line.is_empty()) {
        if let Entry::Turn(turn) = serde_json::from_slice(line)? {
            detail.turns.push(*turn);
        }
    }
    Ok((detail, saved_turns))
}

/// The turns of the last saved source in its own order (`source_order`), and
/// nothing else: the other versions of a turn the record keeps are skipped
/// without being read. `None` for a record written before the order was kept.
/// Opening a long transcript takes the turns before its last compaction from
/// here (`history_capture::fallback::open_detail`).
pub fn read_saved_source(
    root: &Path,
    agent: AgentType,
    id: &str,
) -> io::Result<Option<Vec<MessageTurn>>> {
    check_dir(root)?;
    let dir = directory(root, agent, id);
    check_dir(&dir)?;
    let mut reader = BufReader::new(open_record(&dir.join(RECORD))?);
    let (_, saved) = read_header(&mut reader, agent, id)?;
    let Some(order) = saved.source_order else {
        return Ok(None);
    };
    let mut wanted = std::collections::HashMap::with_capacity(order.len());
    for (position, &stored) in order.iter().enumerate() {
        if wanted.insert(stored, position).is_some() {
            return Err(invalid("source order repeats a stored turn"));
        }
    }
    let mut slots: Vec<Option<MessageTurn>> = (0..order.len()).map(|_| None).collect();
    let mut stored = 0usize;
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        // Segment markers are not stored turns. Every other line is a turn;
        // only the wanted ones are deserialized, straight into a turn (the
        // untagged `Entry` buffers each line first).
        if line.starts_with(b"{\"segment\"") {
            continue;
        }
        if let Some(&position) = wanted.get(&stored) {
            slots[position] = Some(serde_json::from_slice(&line)?);
        }
        stored += 1;
    }
    slots
        .into_iter()
        .collect::<Option<Vec<_>>>()
        .map(Some)
        .ok_or_else(|| invalid("source order points past the stored turns"))
}

/// Whether two turns are the same by the rule a save matches them with
/// (every field but the positional `id`, recorded timestamps included).
pub fn same_turn(a: &MessageTurn, b: &MessageTurn) -> io::Result<bool> {
    Ok(alignment::fingerprint(a, TimestampSource::Recorded)?
        == alignment::fingerprint(b, TimestampSource::Recorded)?)
}

/// Checks that `root/<name>` holds a readable record whose identity hashes to
/// `name`, so a copied folder can be published under that name as is.
pub fn verify(root: &Path, name: &str) -> io::Result<()> {
    let mut line = String::new();
    BufReader::new(open_record(&root.join(name).join(RECORD))?).read_line(&mut line)?;
    let header: Value = serde_json::from_str(&line)?;
    let summary = &header["conversation"]["summary"];
    let agent: AgentType = serde_json::from_value(summary["agent_type"].clone())?;
    let id = summary["id"]
        .as_str()
        .ok_or_else(|| invalid("invalid history header"))?;
    if directory(root, agent, id) != root.join(name) {
        return Err(invalid("history folder name does not match its record"));
    }
    read(root, agent, id).map(drop)
}

/// Opens the raw revisions the record names, keyed by source key. A shared
/// lock on the save lock keeps a save from removing a named revision between
/// reading the header and opening it; other readers take the same `flock`.
pub fn open_raw(root: &Path, agent: AgentType, id: &str) -> io::Result<BTreeMap<String, File>> {
    check_dir(root)?;
    let dir = directory(root, agent, id);
    check_dir(&dir)?;
    let lock = open_record(&dir.join(LOCK))?;
    lock.lock_shared()?;
    let mut reader = BufReader::new(open_record(&dir.join(RECORD))?);
    let (_, saved) = read_header(&mut reader, agent, id)?;
    let raw = dir.join("raw");
    if !saved.raw.is_empty() {
        check_dir(&raw)?;
    }
    saved
        .raw
        .into_iter()
        .map(|(key, digest)| {
            // Like the save, refuse a symlinked directory on the way down.
            let versions = raw.join(&key);
            check_dir(&versions)?;
            let file = open_record(&versions.join(&digest))?;
            Ok((key, file))
        })
        .collect()
}

/// 写的时候用的历史目录。Windows 上换成 `\\?\` 开头的完整路径：
/// 原始记录的副本放在 `<历史目录>\<智能体>-<64 位摘要>\raw\<64 位>\<64 位>`，
/// 加上数据目录很容易超过 260 个字符；std 自己的文件操作会处理长路径，
/// 但 `tempfile` 改名（`persist`）直接把路径交给 `MoveFileExW`，
/// 超长就报「找不到路径」，整次保存失败。别的系统原样用。
fn long_path_root(root: &Path) -> io::Result<PathBuf> {
    #[cfg(windows)]
    {
        fs::canonicalize(root)
    }
    #[cfg(not(windows))]
    {
        Ok(root.to_path_buf())
    }
}

fn write_line(writer: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")
}

pub fn save(root: &Path, detail: &ConversationDetail, raw: &[PathBuf]) -> io::Result<()> {
    save_with_timestamp_source(root, detail, raw, TimestampSource::Recorded)
}

/// Controls alignment only. Stored turns retain the parser's timestamps.
#[derive(Clone, Copy)]
pub enum TimestampSource {
    Recorded,
    Synthesized,
}

pub fn save_with_timestamp_source(
    root: &Path,
    detail: &ConversationDetail,
    raw: &[PathBuf],
    timestamps: TimestampSource,
) -> io::Result<()> {
    files::private_directory(root)?;
    let root = &long_path_root(root)?;
    let agent = detail.summary.agent_type;
    let id = &detail.summary.id;
    let dir = directory(root, agent, id);
    files::private_directory(&dir)?;
    // Keep a stable lock inode across atomic replacements of the data file.
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let lock = opts.open(dir.join(LOCK))?;
    lock.lock()?;
    let path = dir.join(RECORD);
    let mut alignment = alignment::History::new(timestamps);
    let mut stored = Vec::new();
    let mut saved = Saved::default();
    match open_record(&path) {
        Ok(file) => {
            let mut reader = BufReader::new(file);
            saved = read_header(&mut reader, agent, id)?.1;
            for line in reader.lines() {
                let line = line?;
                if let Entry::Turn(turn) = serde_json::from_str(&line)? {
                    alignment.record(&turn)?;
                }
                stored.push(line);
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut added = Vec::new();
    let appended = alignment.append(&mut added, &detail.turns, saved.source_order.as_deref())?;
    // The source may have lost turns the archive keeps; count those that are
    // messages by the parsers' own rule too.
    let mut summary = detail.summary.clone();
    let kept = u32::try_from(appended.kept_messages).unwrap_or(u32::MAX);
    summary.message_count = summary.message_count.saturating_add(kept);
    // Attachments and raw revisions are new content-addressed files; the
    // record names the revisions, so persisting it is the one commit point.
    let revisions = files::stage(&dir, detail, raw)?;
    revisions.record(&mut saved.raw);
    let mut staged = NamedTempFile::new_in(&dir)?;
    {
        let mut writer = BufWriter::new(staged.as_file_mut());
        let mut meta = json!({"summary": summary});
        if let Some(stats) = &detail.session_stats {
            meta["session_stats"] = serde_json::to_value(stats)?;
        }
        if let Some(bytes) = detail.transcript_watermark {
            meta["transcript_watermark"] = bytes.into();
        }
        write_line(
            &mut writer,
            &json!({
                "version": VERSION,
                "conversation": meta,
                "source_order": appended.order,
                "raw": saved.raw,
            }),
        )?;
        for line in &stored {
            writeln!(writer, "{line}")?;
        }
        writer.write_all(&added)?;
        writer.flush()?;
    }
    staged.as_file().sync_all()?;
    staged.persist(path)?;
    files::sync_directory(&dir)?;
    files::sync_directory(root)?;
    // The save is committed; a cleanup that fails here is redone by the next save.
    if let Err(error) = revisions.prune() {
        tracing::warn!(%error, "history: removing superseded raw revisions failed");
    }
    Ok(())
}
