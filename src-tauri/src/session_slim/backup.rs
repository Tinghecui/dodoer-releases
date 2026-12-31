//! 原文件的完整备份：`<数据目录>/backups/slim/<会话 id>/<时间>/`。
//!
//! 里面三样：`<session>.jsonl.zst`（zstd 压缩的原文件）、`manifest.json`（是谁、
//! 原路径、大小、sha256、裁成了什么样）、`SHA256SUMS`（压缩包的 sha256，
//! 在备份目录里能直接 `sha256sum -c SHA256SUMS`）。写完先解压一遍核对 sha256 才算备份好了。
//!
//! 保留期（`.cowork/journal/2026-12-30-sessions-slim-command.md`）：同一个会话的备份
//! 留 30 天，且不管多旧至少留最新的 2 份；每次裁剪成功后只清这个会话自己的。
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 备份放在数据目录下的这个子目录。
pub const DIR: &[&str] = &["backups", "slim"];
pub const MANIFEST: &str = "manifest.json";
pub const SUMS: &str = "SHA256SUMS";
/// 压缩级别：175 MB 的记录几秒压完（`-19` 要一两分钟，这期间会话一直被拿着）。
const LEVEL: i32 = 10;
/// 保留期。
pub const KEEP_FOR: Duration = Duration::from_secs(30 * 24 * 3600);
/// 不管多旧，每个会话至少留这么多份。
pub const KEEP_AT_LEAST: usize = 2;

pub fn root(data_dir: &Path) -> PathBuf {
    DIR.iter()
        .fold(data_dir.to_path_buf(), |p, part| p.join(part))
}

/// 这份备份是在什么时候做的。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BackupKind {
    /// 裁剪之前的原文件。
    Slim,
    /// 从备份恢复之前，当时的文件（裁剪后又写了新内容的那份）。
    BeforeRestore,
}

/// 裁成了什么样（`kind = slim` 时有）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SlimSummary {
    pub keep_compactions: usize,
    pub cut_line: usize,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Manifest {
    pub version: u32,
    pub kind: BackupKind,
    pub conversation_id: i32,
    pub agent: String,
    pub session_id: String,
    /// 原文件的路径（恢复时写回这里）。
    pub transcript: PathBuf,
    pub size: u64,
    pub sha256: String,
    pub archive: String,
    pub archive_sha256: String,
    pub created_at: DateTime<Utc>,
    pub codeg_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slim: Option<SlimSummary>,
}

/// 做好的一份备份。
#[derive(Debug, Clone)]
pub struct Backup {
    pub dir: PathBuf,
    pub manifest: Manifest,
}

impl Backup {
    pub fn archive(&self) -> PathBuf {
        self.dir.join(&self.manifest.archive)
    }
}

fn private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn private_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

/// 整个文件的 sha256 和大小。
pub fn sha256_file(path: &Path) -> io::Result<(String, u64)> {
    let mut reader = BufReader::with_capacity(1 << 20, File::open(path)?);
    sha256_reader(&mut reader)
}

fn sha256_reader(reader: &mut impl Read) -> io::Result<(String, u64)> {
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        total += n as u64;
    }
    Ok((format!("{:x}", hash.finalize()), total))
}

/// 读的同时算 sha256。
struct HashingReader<R> {
    inner: R,
    hash: Sha256,
    total: u64,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hash.update(&buf[..n]);
        self.total += n as u64;
        Ok(n)
    }
}

/// 这次备份的目录名：UTC 时间，同一秒里撞上了就加序号。
fn fresh_dir(conversation_dir: &Path, now: DateTime<Utc>) -> io::Result<PathBuf> {
    private_dir(conversation_dir)?;
    let stamp = now.format("%Y%m%dT%H%M%SZ").to_string();
    for n in 0..100 {
        let name = if n == 0 {
            stamp.clone()
        } else {
            format!("{stamp}-{n}")
        };
        let dir = conversation_dir.join(name);
        match fs::create_dir(&dir) {
            Ok(()) => {
                private_dir(&dir)?;
                return Ok(dir);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::other("too many backups in the same second"))
}

/// 要备份的是什么。
pub struct Source<'a> {
    pub kind: BackupKind,
    pub conversation_id: i32,
    pub session_id: &'a str,
    pub transcript: &'a Path,
}

/// 备份 `source.transcript`：压缩、解压核对、写清单。出错时把半成品目录删掉。
pub fn create(backups_root: &Path, source: &Source<'_>) -> io::Result<Backup> {
    let dir = fresh_dir(
        &backups_root.join(source.conversation_id.to_string()),
        Utc::now(),
    )?;
    match create_in(&dir, source) {
        Ok(backup) => Ok(backup),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            Err(e)
        }
    }
}

fn create_in(dir: &Path, source: &Source<'_>) -> io::Result<Backup> {
    let archive_name = format!("{}.jsonl.zst", source.session_id);
    let archive = dir.join(&archive_name);
    let (sha256, size) = {
        let mut input = HashingReader {
            inner: BufReader::with_capacity(1 << 20, File::open(source.transcript)?),
            hash: Sha256::new(),
            total: 0,
        };
        let out = private_file(&archive)?;
        let mut encoder = zstd::stream::write::Encoder::new(out, LEVEL)?;
        io::copy(&mut input, &mut encoder)?;
        let out = encoder.finish()?;
        out.sync_all()?;
        (format!("{:x}", input.hash.finalize()), input.total)
    };
    // 解压一遍核对。
    let (check, check_size) = {
        let mut decoder = zstd::stream::read::Decoder::new(File::open(&archive)?)?;
        sha256_reader(&mut decoder)?
    };
    if check != sha256 || check_size != size {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the backup does not decompress to the original",
        ));
    }
    let (archive_sha256, _) = sha256_file(&archive)?;
    let manifest = Manifest {
        version: 1,
        kind: source.kind,
        conversation_id: source.conversation_id,
        agent: "claude_code".to_string(),
        session_id: source.session_id.to_string(),
        transcript: source.transcript.to_path_buf(),
        size,
        sha256,
        archive: archive_name,
        archive_sha256,
        created_at: Utc::now(),
        codeg_version: env!("CARGO_PKG_VERSION").to_string(),
        slim: None,
    };
    let backup = Backup {
        dir: dir.to_path_buf(),
        manifest,
    };
    write_manifest(&backup)?;
    let mut sums = private_file(&dir.join(SUMS))?;
    // 只写压缩包：`sha256sum -c SHA256SUMS` 在备份目录里直接能跑。
    // 原文件（解压后）的 sha256 在清单里。
    writeln!(
        sums,
        "{}  {}",
        backup.manifest.archive_sha256, backup.manifest.archive
    )?;
    sums.sync_all()?;
    Ok(backup)
}

/// 写（或改写）清单：先写临时文件再改名。
pub fn write_manifest(backup: &Backup) -> io::Result<()> {
    let text = serde_json::to_vec_pretty(&backup.manifest)?;
    let tmp = backup.dir.join(format!(".{MANIFEST}.tmp"));
    let _ = fs::remove_file(&tmp);
    let mut file = private_file(&tmp)?;
    file.write_all(&text)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    fs::rename(&tmp, backup.dir.join(MANIFEST))
}

/// 读一份备份的清单。`path` 是备份目录，或者目录里的清单、压缩包。
pub fn open(path: &Path) -> io::Result<Backup> {
    let dir = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no such backup"))?
    };
    let text = fs::read(dir.join(MANIFEST))?;
    let manifest: Manifest =
        serde_json::from_slice(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if manifest.version != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported backup version",
        ));
    }
    if manifest.archive.contains(['/', '\\']) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the manifest names an archive outside its directory",
        ));
    }
    Ok(Backup { dir, manifest })
}

/// 把备份解压到 `out`，核对 sha256 和大小。
pub fn extract(backup: &Backup, out: &mut impl Write) -> io::Result<()> {
    let (archive_sha, _) = sha256_file(&backup.archive())?;
    if archive_sha != backup.manifest.archive_sha256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the archive's sha256 does not match its manifest",
        ));
    }
    let mut decoder = HashingReader {
        inner: zstd::stream::read::Decoder::new(File::open(backup.archive())?)?,
        hash: Sha256::new(),
        total: 0,
    };
    io::copy(&mut decoder, out)?;
    out.flush()?;
    if format!("{:x}", decoder.hash.finalize()) != backup.manifest.sha256
        || decoder.total != backup.manifest.size
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the archive does not decompress to the transcript its manifest names",
        ));
    }
    Ok(())
}

/// 清掉会话 `conversation_id` 过了保留期的备份（至少留最新的 [`KEEP_AT_LEAST`] 份）。
/// 返回删掉的目录。只认带清单的目录，别的不碰。
pub fn prune(
    backups_root: &Path,
    conversation_id: i32,
    now: DateTime<Utc>,
) -> io::Result<Vec<PathBuf>> {
    let dir = backups_root.join(conversation_id.to_string());
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut backups: Vec<Backup> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| open(&e.path()).ok())
        .filter(|b| b.manifest.conversation_id == conversation_id)
        .collect();
    backups.sort_by_key(|b| std::cmp::Reverse(b.manifest.created_at));
    let keep_for = chrono::Duration::from_std(KEEP_FOR).unwrap_or(chrono::Duration::MAX);
    let mut removed = Vec::new();
    for backup in backups.into_iter().skip(KEEP_AT_LEAST) {
        if now - backup.manifest.created_at > keep_for {
            fs::remove_dir_all(&backup.dir)?;
            removed.push(backup.dir);
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source<'a>(path: &'a Path) -> Source<'a> {
        Source {
            kind: BackupKind::Slim,
            conversation_id: 7,
            session_id: "sess-1",
            transcript: path,
        }
    }

    #[test]
    fn a_backup_round_trips_and_carries_its_checksums() {
        let tmp = tempfile::tempdir().unwrap();
        let transcript = tmp.path().join("sess-1.jsonl");
        let body = "{\"type\":\"user\"}\n".repeat(500);
        fs::write(&transcript, &body).unwrap();
        let backup = create(&tmp.path().join("backups"), &source(&transcript)).unwrap();
        assert!(backup.archive().is_file());
        let (sha, size) = sha256_file(&transcript).unwrap();
        assert_eq!(backup.manifest.sha256, sha);
        assert_eq!(backup.manifest.size, size);
        let sums = fs::read_to_string(backup.dir.join(SUMS)).unwrap();
        assert!(sums.contains(&backup.manifest.archive_sha256));
        assert_eq!(
            sums,
            format!("{}  sess-1.jsonl.zst\n", backup.manifest.archive_sha256)
        );

        let reopened = open(&backup.archive()).unwrap();
        assert_eq!(reopened.manifest, backup.manifest);
        let mut out = Vec::new();
        extract(&reopened, &mut out).unwrap();
        assert_eq!(out, body.as_bytes());
    }

    #[test]
    fn a_damaged_archive_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let transcript = tmp.path().join("sess-1.jsonl");
        fs::write(&transcript, "{\"a\":1}\n".repeat(100)).unwrap();
        let backup = create(&tmp.path().join("backups"), &source(&transcript)).unwrap();
        let mut bytes = fs::read(backup.archive()).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(backup.archive(), bytes).unwrap();
        assert!(extract(&backup, &mut Vec::new()).is_err());
    }

    #[test]
    fn pruning_keeps_the_newest_two_and_anything_young() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("backups");
        let transcript = tmp.path().join("sess-1.jsonl");
        fs::write(&transcript, "{}\n").unwrap();
        let now = Utc::now();
        let mut dirs = Vec::new();
        for age_days in [90, 60, 45, 10] {
            let mut backup = create(&root, &source(&transcript)).unwrap();
            backup.manifest.created_at = now - chrono::Duration::days(age_days);
            write_manifest(&backup).unwrap();
            dirs.push(backup.dir);
        }
        let removed = prune(&root, 7, now).unwrap();
        // 最新的两份（10 天、45 天）留着；60、90 天的删掉。
        assert_eq!(removed.len(), 2);
        assert!(!dirs[0].exists() && !dirs[1].exists());
        assert!(dirs[2].exists() && dirs[3].exists());
        // 别的会话的目录不碰。
        assert!(prune(&root, 8, now).unwrap().is_empty());
    }
}
