//! Private byte copies accompanying a conversation. The turn keeps its original
//! image fields (including URI); no attachment lookup is needed to read a turn.
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose, Engine as _};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::models::{ContentBlock, MessageTurn};

/// Raw revisions written for one save. They are content-addressed new files,
/// so nothing points at them until the record that names them is committed.
pub(super) struct Staged {
    revisions: Vec<Revision>,
}

struct Revision {
    versions: PathBuf,
    key: String,
    digest: String,
    /// The revision the record named before this save.
    previous: Option<String>,
    /// Bytes this save wrote into the revision.
    written: u64,
}

impl Staged {
    /// Points every source key at its revision from this save.
    pub(super) fn record(&self, raw: &mut BTreeMap<String, String>) {
        for revision in &self.revisions {
            raw.insert(revision.key.clone(), revision.digest.clone());
        }
    }

    /// Bytes written into raw revisions by this save.
    pub(super) fn written(&self) -> u64 {
        self.revisions.iter().map(|revision| revision.written).sum()
    }

    /// Runs after the record is committed, under the write lock: a key whose
    /// revision changed keeps the revision now named and the one named
    /// before (the next save appends to it, see [`save_revision`]); every
    /// other revision and any temporary file a crashed save left is removed.
    /// The whole directory is checked, so a cleanup that failed before is
    /// redone by the next save that changes the key.
    pub(super) fn prune(self) -> io::Result<()> {
        for revision in self.revisions {
            if revision.previous.as_deref() == Some(revision.digest.as_str()) {
                continue; // unchanged: nothing new to make room for
            }
            let mut removed = false;
            for entry in fs::read_dir(&revision.versions)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    continue;
                };
                let kept = name == revision.digest || revision.previous.as_deref() == Some(name);
                let stale = (super::is_digest(name) && !kept) || name.starts_with(".tmp");
                if stale && entry.file_type()?.is_file() {
                    fs::remove_file(entry.path())?;
                    removed = true;
                }
            }
            if removed {
                sync_directory(&revision.versions)?;
            }
        }
        Ok(())
    }
}

/// Saves the images of `turns` and a raw revision of each `raw` source, all
/// content-addressed. `current` is what the record names now, by source key.
pub(super) fn stage<'a>(
    dir: &Path,
    turns: impl IntoIterator<Item = &'a MessageTurn>,
    raw: &[PathBuf],
    current: &BTreeMap<String, String>,
) -> io::Result<Staged> {
    let attachments = dir.join("attachments");
    let originals = dir.join("raw");
    private_directory(&attachments)?;
    private_directory(&originals)?;

    for block in turns.into_iter().flat_map(|turn| &turn.blocks) {
        match block {
            ContentBlock::Image { data, .. } => save_image(&attachments, data)?,
            ContentBlock::ImageGeneration {
                image: Some(image), ..
            } => save_image(&attachments, &image.data)?,
            ContentBlock::ToolResult { images, .. } => {
                for image in images {
                    save_image(&attachments, &image.data)?;
                }
            }
            _ => {}
        }
    }
    sync_directory(&attachments)?;
    let mut revisions = Vec::new();
    for source in raw {
        let path = fs::canonicalize(source)?;
        let key = format!("{:x}", Sha256::digest(path.as_os_str().as_encoded_bytes()));
        // A source listed twice, or under an alias, is copied once: two copies
        // could differ, and pruning by the first would remove the one recorded.
        if revisions
            .iter()
            .any(|revision: &Revision| revision.key == key)
        {
            continue;
        }
        let versions = originals.join(&key);
        private_directory(&versions)?;
        let previous = current.get(&key).cloned();
        let (digest, written) = save_revision(&versions, &path, previous.as_deref())?;
        sync_directory(&versions)?;
        revisions.push(Revision {
            versions,
            key,
            digest,
            previous,
            written,
        });
    }
    sync_directory(&originals)?;
    Ok(Staged { revisions })
}

/// Tail bytes compared before a revision is trusted as a prefix of the source.
const TAIL_CHECK: u64 = 64 * 1024;

/// Brings the revisions in `versions` up to the bytes of `source`; returns the
/// digest naming them and how many bytes were written.
///
/// * Unchanged since `current` (same length, same digest): nothing is written.
/// * The source only grew since a revision the record no longer names (the
///   one kept by [`Staged::prune`]): only the new bytes are appended to it,
///   and it is renamed to its new digest. The record still names `current`,
///   which is not touched, so a crash leaves at worst a revision whose name
///   no longer matches its bytes; the next save finds the mismatch and the
///   next prune removes it.
/// * Otherwise (first save, rewritten or shortened source): a full copy.
///
/// The source is read once either way: the digest names the whole content,
/// and hashing the prefix is also what proves the old revision is a prefix
/// (its name is the digest of exactly that prefix).
fn save_revision(
    versions: &Path,
    source: &Path,
    current: Option<&str>,
) -> io::Result<(String, u64)> {
    let mut file = super::open_record(source)?;
    let len = file.metadata()?.len();
    if let Some(current) = current {
        if fs::symlink_metadata(versions.join(current)).is_ok_and(|m| m.is_file() && m.len() == len)
        {
            if copy_digest(&mut file, io::sink())?.0 == current {
                return Ok((current.to_owned(), 0));
            }
            file.seek(SeekFrom::Start(0))?;
        }
    }
    if let Some(base) = append_base(versions, &mut file, len, current)? {
        if let Some(done) = extend(versions, &base, &mut file)? {
            return Ok(done);
        }
    }
    // The checks above moved the read position.
    file.seek(SeekFrom::Start(0))?;
    save_bytes(versions, file)
}

/// Copies the rest of `source` to `out`, hashing it; returns the count.
fn append_rest(source: &mut File, out: &mut File, hash: &mut Sha256) -> io::Result<u64> {
    let mut buffer = [0; 32768];
    let mut written = 0u64;
    loop {
        let count = match source.read(&mut buffer) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        out.write_all(&buffer[..count])?;
        written += count as u64;
    }
    out.sync_all()?;
    Ok(written)
}

struct Base {
    path: PathBuf,
    name: String,
    len: u64,
}

/// The longest revision other than `current` that can be a prefix of the
/// source: no longer than it and with the same bytes at its end.
fn append_base(
    versions: &Path,
    source: &mut File,
    len: u64,
    current: Option<&str>,
) -> io::Result<Option<Base>> {
    let mut candidates = Vec::new();
    for entry in fs::read_dir(versions)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !super::is_digest(&name) || Some(name.as_str()) == current {
            continue;
        }
        let meta = entry.metadata()?;
        if meta.is_file() && meta.len() <= len {
            candidates.push(Base {
                path: entry.path(),
                name,
                len: meta.len(),
            });
        }
    }
    candidates.sort_by_key(|base| std::cmp::Reverse(base.len));
    for base in candidates {
        let tail = base.len.min(TAIL_CHECK);
        let at = base.len - tail;
        let mut theirs = vec![0; tail as usize];
        let mut ours = vec![0; tail as usize];
        let mut old = super::open_record(&base.path)?;
        old.seek(SeekFrom::Start(at))?;
        old.read_exact(&mut theirs)?;
        source.seek(SeekFrom::Start(at))?;
        source.read_exact(&mut ours)?;
        if theirs == ours {
            return Ok(Some(base));
        }
    }
    Ok(None)
}

/// Appends the source's bytes past `base` to it, if the source's first
/// `base.len` bytes hash to `base`'s name. `None` (nothing written) if not.
fn extend(versions: &Path, base: &Base, source: &mut File) -> io::Result<Option<(String, u64)>> {
    source.seek(SeekFrom::Start(0))?;
    let mut hash = Sha256::new();
    let hashed = io::copy(&mut (&mut *source).take(base.len), &mut hash)?;
    if hashed != base.len || format!("{:x}", hash.clone().finalize()) != base.name {
        return Ok(None);
    }
    let mut out = OpenOptions::new().append(true).open(&base.path)?;
    let written = match append_rest(source, &mut out, &mut hash) {
        Ok(written) => written,
        Err(error) => {
            // Back to the bytes its name stands for.
            let _ = out.set_len(base.len);
            return Err(error);
        }
    };
    drop(out);
    let digest = format!("{:x}", hash.finalize());
    if digest != base.name {
        fs::rename(&base.path, versions.join(&digest))?;
    }
    Ok(Some((digest, written)))
}

/// Makes entries published into `path` durable before the save reports success.
pub(super) fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(super) fn private_directory(path: &Path) -> io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(path)?.is_dir() {
                return Err(err);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        }
        Err(err) => Err(err),
    }
}

fn save_image(dir: &Path, data: &str) -> io::Result<()> {
    if data.is_empty() {
        return Ok(()); // URI-only image
    }
    // Line-wrapped base64 is accepted elsewhere (see `base64_decoded_len`);
    // only this copy drops the whitespace, the turn keeps its field as is.
    let data: Vec<u8> = data.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let decoded = general_purpose::STANDARD
        .decode(&data)
        .or_else(|_| general_purpose::STANDARD_NO_PAD.decode(&data))
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    save_bytes(dir, decoded.as_slice()).map(drop)
}

/// Returns the digest naming the saved bytes and how many were written.
fn save_bytes(dir: &Path, source: impl Read) -> io::Result<(String, u64)> {
    // Hash exactly the bytes staged for publication, even if the source changes.
    let mut staged = NamedTempFile::new_in(dir)?;
    let (digest, written) = copy_digest(source, staged.as_file_mut())?;
    let target = dir.join(&digest);
    staged.as_file().sync_all()?;
    match staged.persist_noclobber(&target) {
        Ok(_) => Ok((digest, written)),
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
            // An existing copy is reused only if its bytes still match its name;
            // a damaged one is replaced by the bytes just staged.
            if copy_digest(super::open_record(&target)?, io::sink())?.0 != digest {
                err.file.persist(&target).map_err(|err| err.error)?;
            }
            Ok((digest, written))
        }
        Err(err) => Err(err.error),
    }
}

/// Copies `source` into `sink` and returns the SHA-256 of the copied bytes
/// and their count.
fn copy_digest(mut source: impl Read, mut sink: impl Write) -> io::Result<(String, u64)> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 32768];
    let mut copied = 0u64;
    loop {
        let count = match source.read(&mut buffer) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        sink.write_all(&buffer[..count])?;
        copied += count as u64;
    }
    Ok((format!("{:x}", hash.finalize()), copied))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One save as the record sees it: stage, commit the new map, prune.
    /// Returns the digest now named and the bytes written.
    fn save_raw(
        dir: &Path,
        source: &Path,
        raw: &mut BTreeMap<String, String>,
    ) -> io::Result<(String, u64)> {
        let staged = stage(dir, [], &[source.to_owned()], raw)?;
        let written = staged.written();
        staged.record(raw);
        staged.prune()?;
        Ok((raw.values().next().unwrap().clone(), written))
    }

    fn names(versions: &Path) -> io::Result<Vec<String>> {
        let mut names: Vec<String> = fs::read_dir(versions)?
            .map(|entry| entry.map(|entry| entry.file_name().into_string().unwrap()))
            .collect::<io::Result<_>>()?;
        names.sort();
        Ok(names)
    }

    fn digest_of(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    fn versions_of(dir: &Path) -> io::Result<PathBuf> {
        Ok(fs::read_dir(dir.join("raw"))?.next().unwrap()?.path())
    }

    #[test]
    fn a_source_that_only_grew_is_appended_not_copied() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        fs::write(&source, b"line one\n")?;
        assert_eq!(save_raw(tmp.path(), &source, &mut raw)?.1, 9);
        let versions = versions_of(tmp.path())?;
        // No revision but the named one yet: the first growth is a copy.
        fs::write(&source, b"line one\nline two\n")?;
        assert_eq!(save_raw(tmp.path(), &source, &mut raw)?.1, 18);
        #[cfg(unix)]
        let first_inode = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(versions.join(digest_of(b"line one\n")))?.ino()
        };
        // From here each growth appends to the revision named one save ago.
        let grown = b"line one\nline two\nline three\n";
        fs::write(&source, grown)?;
        let (digest, written) = save_raw(tmp.path(), &source, &mut raw)?;
        assert_eq!(written, grown.len() as u64 - 9);
        assert_eq!(digest, digest_of(grown));
        assert_eq!(fs::read(versions.join(&digest))?, grown);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(versions.join(&digest))?.ino(), first_inode);
        }
        let mut expected = vec![digest.clone(), digest_of(b"line one\nline two\n")];
        expected.sort();
        assert_eq!(names(&versions)?, expected);

        let more = b"line one\nline two\nline three\nline four\n";
        fs::write(&source, more)?;
        let (digest, written) = save_raw(tmp.path(), &source, &mut raw)?;
        assert_eq!(written, more.len() as u64 - 18);
        assert_eq!(fs::read(versions.join(&digest))?, more);
        assert_eq!(names(&versions)?.len(), 2);
        Ok(())
    }

    #[test]
    fn a_rewritten_or_shortened_source_is_copied_whole() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        for bytes in [b"abc".as_slice(), b"abcd", b"abcde"] {
            fs::write(&source, bytes)?;
            save_raw(tmp.path(), &source, &mut raw)?;
        }
        let versions = versions_of(tmp.path())?;
        // Same length, other bytes: neither the named one nor the kept one fits.
        for bytes in [b"Xbcde".as_slice(), b"Xb", b"\xff\x00\r\n"] {
            fs::write(&source, bytes)?;
            let (digest, written) = save_raw(tmp.path(), &source, &mut raw)?;
            assert_eq!(written, bytes.len() as u64);
            assert_eq!(fs::read(versions.join(digest))?, bytes);
        }
        let mut expected = vec![digest_of(b"Xb"), digest_of(b"\xff\x00\r\n")];
        expected.sort();
        assert_eq!(names(&versions)?, expected);
        Ok(())
    }

    #[test]
    fn an_unchanged_source_writes_nothing_and_keeps_both_revisions() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        for bytes in [b"one".as_slice(), b"one, two"] {
            fs::write(&source, bytes)?;
            save_raw(tmp.path(), &source, &mut raw)?;
        }
        let versions = versions_of(tmp.path())?;
        let before = names(&versions)?;
        assert_eq!(before.len(), 2);
        let (_, written) = save_raw(tmp.path(), &source, &mut raw)?;
        assert_eq!(written, 0);
        assert_eq!(names(&versions)?, before);
        Ok(())
    }

    #[test]
    fn cleanup_keeps_only_the_named_and_the_previous_revision() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        fs::write(&source, b"first")?;
        save_raw(tmp.path(), &source, &mut raw)?;
        let versions = versions_of(tmp.path())?;
        // Leftovers: revisions of an earlier rewrite (not prefixes) and a
        // temporary file of a save that crashed.
        for stale in [b"rewritten long ago".as_slice(), b"and again"] {
            fs::write(versions.join(digest_of(stale)), stale)?;
        }
        fs::write(versions.join(".tmpAbC123"), b"half a copy")?;
        fs::write(&source, b"first, second")?;
        let (digest, _) = save_raw(tmp.path(), &source, &mut raw)?;
        let mut expected = vec![digest, digest_of(b"first")];
        expected.sort();
        assert_eq!(names(&versions)?, expected);
        Ok(())
    }

    #[test]
    fn a_revision_cut_short_while_appending_is_not_trusted() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        for bytes in [b"aa".as_slice(), b"aabb"] {
            fs::write(&source, bytes)?;
            save_raw(tmp.path(), &source, &mut raw)?;
        }
        let versions = versions_of(tmp.path())?;
        // A crash after appending "bbc" to the kept revision, before renaming it.
        let kept = versions.join(digest_of(b"aa"));
        fs::write(&kept, b"aabbc")?;
        fs::write(&source, b"aabbcc")?;
        let (digest, written) = save_raw(tmp.path(), &source, &mut raw)?;
        assert_eq!(written, 6, "the damaged revision is not appended to");
        assert_eq!(fs::read(versions.join(&digest))?, b"aabbcc");
        assert!(!kept.exists());
        Ok(())
    }

    #[test]
    fn attachments_are_content_addressed() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let attachments = tmp.path().join("attachments");
        private_directory(&attachments)?;
        let bytes = b"\xff\x00\r\n";
        let encoded = general_purpose::STANDARD.encode(bytes);
        save_image(&attachments, &encoded)?;
        save_image(&attachments, &encoded)?;
        assert_eq!(fs::read(attachments.join(digest_of(bytes)))?, bytes);
        assert_eq!(fs::read_dir(&attachments)?.count(), 1);

        let (head, tail) = encoded.split_at(2);
        save_image(&attachments, &format!("{head}\r\n{tail}\n"))?;
        assert_eq!(fs::read_dir(&attachments)?.count(), 1);
        Ok(())
    }

    #[test]
    fn a_failed_stage_leaves_the_named_revisions_in_place() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let first = tmp.path().join("a.jsonl");
        let second = tmp.path().join("b.jsonl");
        fs::write(&first, b"one")?;
        fs::write(&second, b"two")?;
        let raw = [first.clone(), second.clone()];
        let mut map = BTreeMap::new();
        let staged = stage(tmp.path(), [], &raw, &map)?;
        staged.record(&mut map);
        staged.prune()?;
        let before = map.clone();
        fs::write(&first, b"one, two")?;
        fs::remove_file(&second)?;
        assert!(stage(tmp.path(), [], &raw, &map).is_err());
        assert_eq!(map, before);
        for (key, digest) in &map {
            assert!(tmp.path().join("raw").join(key).join(digest).is_file());
        }
        Ok(())
    }

    #[test]
    fn a_damaged_copy_is_replaced_on_the_next_save() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let attachments = tmp.path().join("attachments");
        let source = tmp.path().join("session.jsonl");
        fs::write(&source, b"whole source")?;
        let mut raw = BTreeMap::new();
        let (digest, _) = save_raw(tmp.path(), &source, &mut raw)?;
        let key = raw.keys().next().unwrap().clone();
        let revision = tmp.path().join("raw").join(key).join(&digest);
        fs::write(&revision, b"whole")?;
        assert_eq!(save_raw(tmp.path(), &source, &mut raw)?.0, digest);
        assert_eq!(fs::read(&revision)?, b"whole source");

        private_directory(&attachments)?;
        let encoded = general_purpose::STANDARD.encode(b"image bytes");
        save_image(&attachments, &encoded)?;
        let image = attachments.join(digest_of(b"image bytes"));
        fs::write(&image, b"image")?;
        save_image(&attachments, &encoded)?;
        assert_eq!(fs::read(&image)?, b"image bytes");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn a_source_listed_twice_or_under_an_alias_is_copied_once() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let alias = tmp.path().join("alias.jsonl");
        fs::write(&source, b"one")?;
        std::os::unix::fs::symlink(&source, &alias)?;
        let staged = stage(
            tmp.path(),
            [],
            &[source.clone(), alias, source],
            &BTreeMap::new(),
        )?;
        assert_eq!(staged.revisions.len(), 1);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_cleanup_is_redone_by_the_next_save() -> io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir()?;
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        for bytes in [b"one".as_slice(), b"one, two"] {
            fs::write(&source, bytes)?;
            save_raw(tmp.path(), &source, &mut raw)?;
        }
        let versions = tmp.path().join("raw").join(raw.keys().next().unwrap());
        fs::write(&source, b"rewritten")?;
        let staged = stage(tmp.path(), [], std::slice::from_ref(&source), &raw)?;
        staged.record(&mut raw);
        fs::set_permissions(&versions, fs::Permissions::from_mode(0o500))?;
        let failed = staged.prune();
        fs::set_permissions(&versions, fs::Permissions::from_mode(0o700))?;
        assert!(failed.is_err());
        assert_eq!(fs::read_dir(&versions)?.count(), 3);
        // The next save that changes the source cleans up what was left.
        fs::write(&source, b"rewritten, more")?;
        let (digest, _) = save_raw(tmp.path(), &source, &mut raw)?;
        let mut expected = vec![digest, digest_of(b"rewritten")];
        expected.sort();
        assert_eq!(names(&versions)?, expected);
        Ok(())
    }
}
