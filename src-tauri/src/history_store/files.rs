//! Private byte copies accompanying a conversation. The turn keeps its original
//! image fields (including URI); no attachment lookup is needed to read a turn.
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose, Engine as _};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::models::{ContentBlock, ConversationDetail};

/// Raw revisions written for one save. They are content-addressed new files,
/// so nothing points at them until the record that names them is committed.
pub(super) struct Staged {
    revisions: Vec<Revision>,
}

struct Revision {
    versions: PathBuf,
    key: String,
    digest: String,
}

impl Staged {
    /// Points every source key at its revision from this save.
    pub(super) fn record(&self, raw: &mut BTreeMap<String, String>) {
        for revision in &self.revisions {
            raw.insert(revision.key.clone(), revision.digest.clone());
        }
    }

    /// Runs after the record is committed, under the write lock: every other
    /// revision of the key that the current one extends is removed, a
    /// rewritten or longer one stays. The whole directory is checked, so a
    /// cleanup that failed before is redone by the next save.
    pub(super) fn prune(self) -> io::Result<()> {
        for revision in self.revisions {
            let current = revision.versions.join(&revision.digest);
            let current_len = super::open_record(&current)?.metadata()?.len();
            let mut removed = false;
            for entry in fs::read_dir(&revision.versions)? {
                let entry = entry?;
                let name = entry.file_name();
                if !name
                    .to_str()
                    .is_some_and(|name| super::is_digest(name) && name != revision.digest)
                {
                    continue;
                }
                let meta = entry.metadata()?;
                if !meta.is_file() || meta.len() > current_len {
                    continue;
                }
                let mut old_file = super::open_record(&entry.path())?;
                let mut new_file = super::open_record(&current)?;
                if matches_prefix(&mut old_file, &mut new_file, meta.len())? {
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

/// Saves attachments and raw revisions, all content-addressed.
pub(super) fn stage(
    dir: &Path,
    detail: &ConversationDetail,
    raw: &[PathBuf],
) -> io::Result<Staged> {
    let attachments = dir.join("attachments");
    let originals = dir.join("raw");
    private_directory(&attachments)?;
    private_directory(&originals)?;

    for block in detail.turns.iter().flat_map(|turn| &turn.blocks) {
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
        let digest = save_bytes(&versions, super::open_record(&path)?)?;
        sync_directory(&versions)?;
        revisions.push(Revision {
            versions,
            key,
            digest,
        });
    }
    sync_directory(&originals)?;
    Ok(Staged { revisions })
}

/// Makes entries published into `path` durable before the save reports success.
pub(super) fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn matches_prefix(old: &mut File, next: &mut File, mut len: u64) -> io::Result<bool> {
    let mut left = [0; 32768];
    let mut right = [0; 32768];
    while len > 0 {
        let n = len.min(left.len() as u64) as usize;
        old.read_exact(&mut left[..n])?;
        next.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
        len -= n as u64;
    }
    Ok(true)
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

/// Returns the digest naming the saved bytes.
fn save_bytes(dir: &Path, source: impl Read) -> io::Result<String> {
    // Hash exactly the bytes staged for publication, even if the source changes.
    let mut staged = NamedTempFile::new_in(dir)?;
    let digest = copy_digest(source, staged.as_file_mut())?;
    let target = dir.join(&digest);
    staged.as_file().sync_all()?;
    match staged.persist_noclobber(&target) {
        Ok(_) => Ok(digest),
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
            // An existing copy is reused only if its bytes still match its name;
            // a damaged one is replaced by the bytes just staged.
            if copy_digest(super::open_record(&target)?, io::sink())? != digest {
                err.file.persist(&target).map_err(|err| err.error)?;
            }
            Ok(digest)
        }
        Err(err) => Err(err.error),
    }
}

/// Copies `source` into `sink` and returns the SHA-256 of the copied bytes.
fn copy_digest(mut source: impl Read, mut sink: impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 32768];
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
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_detail() -> ConversationDetail {
        serde_json::from_value(serde_json::json!({
            "summary": {
                "id": "s", "agent_type": "claude_code", "title": null,
                "folder_path": null, "started_at": "2025-01-01T00:00:00Z",
                "ended_at": null, "message_count": 0, "model": null, "git_branch": null
            },
            "turns": []
        }))
        .unwrap()
    }

    /// One save as the record sees it: stage, commit the new map, prune.
    fn save_raw(
        dir: &Path,
        source: &Path,
        raw: &mut BTreeMap<String, String>,
    ) -> io::Result<String> {
        let staged = stage(dir, &empty_detail(), &[source.to_owned()])?;
        staged.record(raw);
        staged.prune()?;
        Ok(raw.values().next().unwrap().clone())
    }

    #[test]
    fn raw_growth_rewrite_truncation_and_attachment_preserve_bytes() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let attachments = tmp.path().join("attachments");
        let source = tmp.path().join("session.jsonl");
        let mut raw = BTreeMap::new();
        fs::write(&source, b"\xff\x00")?;
        save_raw(tmp.path(), &source, &mut raw)?;
        let versions = fs::read_dir(tmp.path().join("raw"))?
            .next()
            .unwrap()?
            .path();
        let grown = b"\xff\x00\r\n";
        fs::write(&source, grown)?;
        save_raw(tmp.path(), &source, &mut raw)?;
        let digest = save_raw(tmp.path(), &source, &mut raw)?;
        assert_eq!(fs::read(versions.join(digest))?, grown);
        assert_eq!(fs::read_dir(&versions)?.count(), 1);

        let rewritten = b"\xfe\x00\r\n";
        for bytes in [rewritten.as_slice(), &rewritten[..1]] {
            fs::write(&source, bytes)?;
            save_raw(tmp.path(), &source, &mut raw)?;
            let digest = save_raw(tmp.path(), &source, &mut raw)?;
            assert_eq!(fs::read(versions.join(digest))?, bytes);
        }
        for bytes in [grown, rewritten] {
            let digest = Sha256::digest(bytes);
            assert_eq!(fs::read(versions.join(format!("{digest:x}")))?, bytes);
        }
        assert_eq!(fs::read_dir(&versions)?.count(), 3);

        let encoded = general_purpose::STANDARD.encode(grown);
        save_image(&attachments, &encoded)?;
        save_image(&attachments, &encoded)?;
        let digest = Sha256::digest(grown);
        assert_eq!(fs::read(attachments.join(format!("{digest:x}")))?, grown);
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
        let staged = stage(tmp.path(), &empty_detail(), &raw)?;
        staged.record(&mut map);
        staged.prune()?;
        let before = map.clone();
        fs::write(&first, b"one, two")?;
        fs::remove_file(&second)?;
        assert!(stage(tmp.path(), &empty_detail(), &raw).is_err());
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
        let digest = save_raw(tmp.path(), &source, &mut raw)?;
        let key = raw.keys().next().unwrap().clone();
        let revision = tmp.path().join("raw").join(key).join(&digest);
        fs::write(&revision, b"whole")?;
        assert_eq!(save_raw(tmp.path(), &source, &mut raw)?, digest);
        assert_eq!(fs::read(&revision)?, b"whole source");

        let encoded = general_purpose::STANDARD.encode(b"image bytes");
        save_image(&attachments, &encoded)?;
        let image = attachments.join(format!("{:x}", Sha256::digest(b"image bytes")));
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
            &empty_detail(),
            &[source.clone(), alias, source],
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
        fs::write(&source, b"one")?;
        let mut raw = BTreeMap::new();
        save_raw(tmp.path(), &source, &mut raw)?;
        let versions = tmp.path().join("raw").join(raw.keys().next().unwrap());
        fs::write(&source, b"one, two")?;
        let staged = stage(tmp.path(), &empty_detail(), std::slice::from_ref(&source))?;
        staged.record(&mut raw);
        fs::set_permissions(&versions, fs::Permissions::from_mode(0o500))?;
        let failed = staged.prune();
        fs::set_permissions(&versions, fs::Permissions::from_mode(0o700))?;
        assert!(failed.is_err());
        assert_eq!(fs::read_dir(&versions)?.count(), 2);
        // The same input again: the record already names the new revision.
        let digest = save_raw(tmp.path(), &source, &mut raw)?;
        let left: Vec<_> = fs::read_dir(&versions)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<_>>()?;
        assert_eq!(left, [std::ffi::OsString::from(digest)]);
        Ok(())
    }
}
