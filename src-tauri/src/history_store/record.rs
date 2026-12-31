//! Writing `conversation.jsonl` without copying it whole on every save.
//!
//! The format is unchanged: the first line is the header, every later line a
//! turn or a segment boundary. A full write leaves spaces after the header
//! JSON (readers parse the line as JSON, so trailing whitespace is allowed),
//! and later saves overwrite the header inside that room and append their new
//! lines. Only a header that has outgrown its room makes the next save write
//! the whole file again, with room to spare.
//!
//! An in-place save is not one atomic rename, so it goes through a redo file:
//! the new header and the new lines are first written to [`REDO`] (synced,
//! renamed into place — its presence is the commit point), then applied to the
//! record. Applying is idempotent: truncate to the old length, append, rewrite
//! the header. Whoever takes the write lock next finds a leftover redo file and
//! applies it again, so a crash at any point leaves either the old record or
//! the new one.
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use super::alignment::History;
use super::files::sync_directory;
use super::{invalid, open_record, read_header, Entry, Saved, TimestampSource, RECORD};
use crate::models::AgentType;

/// The pending in-place save of a record (see the module comment).
pub(super) const REDO: &str = ".record.redo";

/// Room left after the header on a full write: half its size, at least this.
const MIN_SPARE: usize = 512;

/// Records whose stored turns' fingerprints are kept between saves.
const CACHE_ENTRIES: usize = 64;

/// Identifies one state of a record file; any write changes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
    inode: Option<u64>,
}

impl Stamp {
    fn of(meta: &fs::Metadata) -> Self {
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            inode: inode(meta),
        }
    }
}

fn inode(meta: &fs::Metadata) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(meta.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// The record as a save finds it.
pub(super) struct Loaded {
    pub(super) saved: Saved,
    /// Bytes of the first line, trailing spaces included, newline excluded.
    header_len: u64,
    /// The header JSON without its trailing spaces.
    header: Vec<u8>,
    len: u64,
    ends_with_newline: bool,
}

impl Loaded {
    /// The header JSON as it is stored, trailing spaces left out.
    pub(super) fn header(&self) -> &[u8] {
        &self.header
    }
}

struct Cached {
    stamp: Stamp,
    history: History,
}

/// Stored-turn fingerprints by record path and timestamp mode. Checked
/// against the file's stamp, so a record written by anyone else is read again.
static CACHE: LazyLock<Mutex<HashMap<(PathBuf, bool), Cached>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cache_key(path: &Path, timestamps: TimestampSource) -> (PathBuf, bool) {
    (
        path.to_path_buf(),
        matches!(timestamps, TimestampSource::Synthesized),
    )
}

fn cached(path: &Path, timestamps: TimestampSource, stamp: &Stamp) -> Option<History> {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    // Taken out: a save that fails before putting it back leaves no stale entry.
    let entry = cache.remove(&cache_key(path, timestamps))?;
    (entry.stamp == *stamp).then_some(entry.history)
}

fn remember(path: &Path, timestamps: TimestampSource, history: History) -> io::Result<()> {
    let stamp = Stamp::of(&fs::symlink_metadata(path)?);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= CACHE_ENTRIES {
        cache.clear();
    }
    cache.insert(cache_key(path, timestamps), Cached { stamp, history });
    Ok(())
}

#[cfg(test)]
pub(super) fn forget_cache() {
    CACHE.lock().unwrap().clear();
}

/// Reads the record at `path` for a save: the header, and the stored turns'
/// fingerprints (from the cache while the file is as the last save left it).
pub(super) fn load(
    path: &Path,
    agent: AgentType,
    id: &str,
    timestamps: TimestampSource,
) -> io::Result<Option<(Loaded, History)>> {
    let mut file = match open_record(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    let stamp = Stamp::of(&meta);
    let ends_with_newline = meta.len() > 0 && {
        let mut last = [0u8];
        file.seek(SeekFrom::End(-1))?;
        file.read_exact(&mut last)?;
        file.seek(SeekFrom::Start(0))?;
        last[0] == b'\n'
    };
    let mut reader = BufReader::new(file);
    let mut first = Vec::new();
    reader.read_until(b'\n', &mut first)?;
    let header_len = first.strip_suffix(b"\n").unwrap_or(&first).len() as u64;
    let (_, saved) = read_header(&mut first.as_slice(), agent, id)?;
    first.truncate(header_len as usize);
    let trimmed = first.trim_ascii_end().len();
    first.truncate(trimmed);
    let history = match cached(path, timestamps, &stamp) {
        Some(history) => history,
        None => {
            let mut history = History::new(timestamps);
            for line in reader.lines() {
                if let Entry::Turn(turn) = serde_json::from_str(&line?)? {
                    history.record(&turn)?;
                }
            }
            history
        }
    };
    let loaded = Loaded {
        saved,
        header_len,
        header: first,
        len: meta.len(),
        ends_with_newline,
    };
    Ok(Some((loaded, history)))
}

/// What one record write did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RecordWrite {
    /// Bytes written to the record (redo file not counted).
    pub(crate) bytes: u64,
    /// The whole file was written again.
    pub(crate) rewritten: bool,
}

/// Writes `header` and the `appended` lines: in place when the header fits
/// its room, the whole file otherwise; nothing when nothing changed. Then
/// remembers `history` (the stored turns after this save) for the next save.
pub(super) fn write(
    dir: &Path,
    old: Option<&Loaded>,
    header: &[u8],
    appended: &[u8],
    timestamps: TimestampSource,
    history: History,
) -> io::Result<RecordWrite> {
    let path = dir.join(RECORD);
    let written = match old {
        Some(old) if appended.is_empty() && old.header == header => RecordWrite::default(),
        Some(old) if old.ends_with_newline && header.len() as u64 <= old.header_len => {
            in_place(dir, &path, old, header, appended)?
        }
        _ => rewrite(dir, &path, old, header, appended)?,
    };
    remember(&path, timestamps, history)?;
    Ok(written)
}

fn padded(header: &[u8]) -> Vec<u8> {
    let spare = (header.len() / 2).max(MIN_SPARE);
    let mut line = Vec::with_capacity(header.len() + spare + 1);
    line.extend_from_slice(header);
    line.resize(header.len() + spare, b' ');
    line
}

fn rewrite(
    dir: &Path,
    path: &Path,
    old: Option<&Loaded>,
    header: &[u8],
    appended: &[u8],
) -> io::Result<RecordWrite> {
    let mut staged = NamedTempFile::new_in(dir)?;
    let mut bytes = 0;
    {
        let mut writer = BufWriter::new(staged.as_file_mut());
        let line = padded(header);
        writer.write_all(&line)?;
        writer.write_all(b"\n")?;
        bytes += line.len() as u64 + 1;
        if let Some(old) = old {
            // The stored lines are copied as bytes; nothing is parsed again.
            let body = old.header_len + 1;
            if old.len > body {
                let mut file = open_record(path)?;
                file.seek(SeekFrom::Start(body))?;
                bytes += io::copy(&mut file.take(old.len - body), &mut writer)?;
                if !old.ends_with_newline {
                    writer.write_all(b"\n")?;
                    bytes += 1;
                }
            }
        }
        writer.write_all(appended)?;
        bytes += appended.len() as u64;
        writer.flush()?;
    }
    staged.as_file().sync_all()?;
    staged.persist(path)?;
    sync_directory(dir)?;
    Ok(RecordWrite {
        bytes,
        rewritten: true,
    })
}

#[derive(Serialize, Deserialize)]
struct RedoMeta {
    /// Record length before the save; the new lines start here.
    base_len: u64,
    /// Bytes of the header room; the redo's header fills it exactly.
    header_len: u64,
    appended_len: u64,
    /// The record file the redo was written for (where the system has one).
    #[serde(default)]
    inode: Option<u64>,
}

struct Redo {
    meta: RedoMeta,
    header: Vec<u8>,
    appended: Vec<u8>,
}

impl Redo {
    fn encode(&self) -> io::Result<Vec<u8>> {
        let mut bytes = serde_json::to_vec(&self.meta)?;
        bytes.push(b'\n');
        bytes.extend_from_slice(&self.header);
        bytes.extend_from_slice(&self.appended);
        Ok(bytes)
    }

    fn decode(bytes: &[u8]) -> io::Result<Self> {
        let split = bytes
            .iter()
            .position(|&b| b == b'\n')
            .ok_or_else(|| invalid("damaged history redo file"))?;
        let meta: RedoMeta = serde_json::from_slice(&bytes[..split])?;
        let rest = &bytes[split + 1..];
        let header_len = usize::try_from(meta.header_len).map_err(io::Error::other)?;
        if rest.len() as u64 != meta.header_len.saturating_add(meta.appended_len) {
            return Err(invalid("damaged history redo file"));
        }
        let (header, appended) = rest.split_at(header_len);
        Ok(Self {
            header: header.to_vec(),
            appended: appended.to_vec(),
            meta,
        })
    }

    /// Brings the record to the state this redo describes. `InvalidData`
    /// when the record is not the file the redo was written for.
    fn apply(&self, path: &Path) -> io::Result<()> {
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_file()
            || meta.len() < self.meta.base_len
            || self.meta.base_len <= self.meta.header_len
            || self.meta.inode.is_some_and(|ino| inode(&meta) != Some(ino))
        {
            return Err(invalid("history redo does not match the record"));
        }
        let mut file = OpenOptions::new().read(true).write(true).open(path)?;
        let mut newline = [0u8];
        file.seek(SeekFrom::Start(self.meta.header_len))?;
        file.read_exact(&mut newline)?;
        if newline[0] != b'\n' {
            return Err(invalid("history redo does not match the record"));
        }
        file.set_len(self.meta.base_len)?;
        file.seek(SeekFrom::Start(self.meta.base_len))?;
        if let Err(error) = file.write_all(&self.appended) {
            // Back to the old record: the header is not touched yet.
            let _ = file.set_len(self.meta.base_len);
            return Err(error);
        }
        file.seek(SeekFrom::Start(0))?;
        file.write_all(&self.header)?;
        file.sync_all()
    }
}

fn in_place(
    dir: &Path,
    path: &Path,
    old: &Loaded,
    header: &[u8],
    appended: &[u8],
) -> io::Result<RecordWrite> {
    let mut line = header.to_vec();
    line.resize(old.header_len as usize, b' ');
    let redo = Redo {
        meta: RedoMeta {
            base_len: old.len,
            header_len: old.header_len,
            appended_len: appended.len() as u64,
            inode: inode(&fs::symlink_metadata(path)?),
        },
        header: line,
        appended: appended.to_vec(),
    };
    let mut staged = NamedTempFile::new_in(dir)?;
    staged.write_all(&redo.encode()?)?;
    staged.as_file().sync_all()?;
    staged.persist(dir.join(REDO))?;
    sync_directory(dir)?;
    // From here the save is committed; a failure below is finished by the
    // next save or reader (`recover`).
    if let Err(error) = redo.apply(path) {
        if still_old(path, old).unwrap_or(false) {
            // Appending failed (a full disk) and `apply` put the old record
            // back before touching the header: nothing left to finish.
            let _ = fs::remove_file(dir.join(REDO));
        }
        return Err(error);
    }
    fs::remove_file(dir.join(REDO))?;
    Ok(RecordWrite {
        bytes: redo.meta.header_len + redo.meta.appended_len,
        rewritten: false,
    })
}

/// Whether the record at `path` is still exactly as `old` found it.
fn still_old(path: &Path, old: &Loaded) -> io::Result<bool> {
    let mut file = open_record(path)?;
    if file.metadata()?.len() != old.len {
        return Ok(false);
    }
    let mut line = vec![0; old.header_len as usize];
    file.read_exact(&mut line)?;
    Ok(line.trim_ascii_end() == old.header.as_slice())
}

/// Whether an in-place save was cut short and still has to be applied.
pub(super) fn pending(dir: &Path) -> bool {
    fs::symlink_metadata(dir.join(REDO)).is_ok()
}

/// Finishes an in-place save that was cut short. The caller holds the write
/// lock exclusively.
pub(super) fn recover(dir: &Path) -> io::Result<()> {
    let redo_path = dir.join(REDO);
    let bytes = match fs::read(&redo_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    match Redo::decode(&bytes).and_then(|redo| redo.apply(&dir.join(RECORD))) {
        Ok(()) => tracing::info!("history: finished a save that was cut short"),
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            // Written for a record that has since been replaced (an older
            // version saving meanwhile); applying it would damage this one.
            tracing::warn!(%error, "history: dropping a stale redo file");
        }
        Err(error) => return Err(error),
    }
    fs::remove_file(&redo_path)?;
    sync_directory(dir)
}

/// The shared lock readers hold while reading a record, after finishing an
/// in-place save that was cut short. `None` for a folder no save has locked
/// (an imported or copied one).
pub(super) fn lock_for_reading(dir: &Path) -> io::Result<Option<File>> {
    let lock = match open_record(&dir.join(super::LOCK)) {
        Ok(lock) => lock,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    // Checked again under the shared lock: a save that failed while this
    // reader waited leaves its redo behind.
    loop {
        lock.lock_shared()?;
        if !pending(dir) {
            break;
        }
        lock.unlock()?;
        lock.lock()?;
        let finished = recover(dir);
        lock.unlock()?;
        if let Err(error) = finished {
            tracing::warn!(%error, "history: finishing a cut-short save failed");
            lock.lock_shared()?;
            break; // read what is there rather than retry forever
        }
    }
    Ok(Some(lock))
}

#[cfg(test)]
pub(super) fn redo_for_test(
    dir: &Path,
    old_len: u64,
    header_len: u64,
    header: &[u8],
    appended: &[u8],
) -> io::Result<()> {
    let mut line = header.to_vec();
    line.resize(header_len as usize, b' ');
    let redo = Redo {
        meta: RedoMeta {
            base_len: old_len,
            header_len,
            appended_len: appended.len() as u64,
            inode: inode(&fs::symlink_metadata(dir.join(RECORD))?),
        },
        header: line,
        appended: appended.to_vec(),
    };
    fs::write(dir.join(REDO), redo.encode()?)
}
