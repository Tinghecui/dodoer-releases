//! Cowork fork: whether a save's second pass would read what the first one
//! read. Then it has nothing to add, and a transcript of a hundred megabytes
//! need not be parsed again for it.
//!
//! Only a certain "yes" skips the pass. Whatever cannot be told (an agent
//! other than Claude Code, a file that cannot be read, a parse that looked at
//! more than the session's own files) means parsing again as before.
use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use chrono::{DateTime, Utc};

use crate::models::{AgentType, ContentBlock, ConversationDetail};
use crate::parsers::AgentParser;

/// The files one parse of a session reads, as they were before it.
#[derive(Debug)]
pub(super) struct Source {
    transcript: PathBuf,
    files: Vec<FileState>,
    /// Over every byte of `files`. Two writes within one tick of the file
    /// system's clock leave the same times behind, and with the same length
    /// nothing in [`FileState`] tells them apart. Not a SHA-256: on a machine
    /// without instructions for it that takes a second per hundred megabytes,
    /// a good part of what the skipped pass saves.
    checksum: u64,
    /// What `checksum` was made with.
    keys: RandomState,
}

#[derive(Debug, PartialEq, Eq)]
struct FileState {
    path: PathBuf,
    len: u64,
    modified: SystemTime,
    /// Device, inode and change time. The change time moves on every write
    /// and cannot be set back, unlike the modification time.
    #[cfg(unix)]
    unix: (u64, u64, i64, i64),
}

impl FileState {
    fn of(path: PathBuf, meta: &Metadata) -> io::Result<Self> {
        if !meta.is_file() {
            return Err(io::Error::other("not a regular file"));
        }
        Ok(Self {
            path,
            len: meta.len(),
            modified: meta.modified()?,
            #[cfg(unix)]
            unix: {
                use std::os::unix::fs::MetadataExt;
                (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
            },
        })
    }
}

impl Source {
    /// Reads the files behind session `id`; call it before the parse. `None`
    /// when a later [`Source::is_unchanged`] could not be trusted.
    pub(super) fn read(agent: AgentType, parser: &dyn AgentParser, id: &str) -> Option<Self> {
        // The files a parse reads are known for Claude Code only.
        if agent != AgentType::ClaudeCode {
            return None;
        }
        let mut transcripts = parser.transcript_files(id);
        let transcript = transcripts.pop().filter(|_| transcripts.is_empty())?;
        let files = states(&transcript).ok()?;
        let keys = RandomState::new();
        let checksum = checksum(&files, &keys).ok()?;
        Some(Self {
            transcript,
            files,
            checksum,
            keys,
        })
    }

    /// Whether the parse that returned `detail`, begun at `started`, read
    /// nothing but these files, and all of them.
    pub(super) fn is_all_of(&self, detail: &ConversationDetail, started: DateTime<Utc>) -> bool {
        // The transcript as long as it was, or it grew before the parse.
        detail.transcript_watermark == self.files.first().map(|file| file.len)
            // Times the transcript does not have are the time of reading.
            && detail.summary.started_at < started
            && detail.turns.iter().all(|turn| turn.timestamp < started)
            // A patch gets its line numbers from the file it changed.
            && !detail
                .turns
                .iter()
                .flat_map(|turn| &turn.blocks)
                .any(names_a_patched_file)
    }

    /// Whether the files still are what [`Source::read`] read.
    pub(super) fn is_unchanged(&self, parser: &dyn AgentParser, id: &str) -> bool {
        parser.transcript_files(id) == [self.transcript.as_path()]
            && states(&self.transcript).is_ok_and(|files| same_states(&files, &self.files))
            && checksum(&self.files, &self.keys).is_ok_and(|sum| sum == self.checksum)
    }
}

/// review7 probe, not part of the patch under review: under a directory
/// named `review7-coarse-…` (tests only) the times are left out, as on a
/// volume whose times cannot tell two writes apart. Everywhere else this is
/// the `files == self.files` of the patch.
fn same_states(now: &[FileState], then: &[FileState]) -> bool {
    #[cfg(all(test, unix))]
    {
        let coarse = then
            .first()
            .is_some_and(|file| file.path.to_string_lossy().contains("review7-coarse-"));
        if coarse {
            return now.len() == then.len()
                && now.iter().zip(then).all(|(a, b)| {
                    a.path == b.path
                        && a.len == b.len
                        && a.unix.0 == b.unix.0
                        && a.unix.1 == b.unix.1
                });
        }
    }
    now == then
}

/// `parsers::resolve_patch_line_numbers` looks the hunks of these patches up
/// in the working tree. It has its own list of tools; any tool counts here.
fn names_a_patched_file(block: &ContentBlock) -> bool {
    let ContentBlock::ToolUse {
        input_preview: Some(input),
        ..
    } = block
    else {
        return false;
    };
    input
        .lines()
        .any(|line| line.starts_with("*** Update File: ") || line.starts_with("*** Add File: "))
}

/// The transcript first, then the sub-agent transcripts beside it in
/// `<session>/subagents/`: Claude Code's parser reads those `.jsonl` files
/// for their tool calls and what they spent, and nothing else.
fn states(transcript: &Path) -> io::Result<Vec<FileState>> {
    let mut files = vec![FileState::of(
        transcript.to_owned(),
        &fs::metadata(transcript)?,
    )?];
    let entries = match fs::read_dir(transcript.with_extension("").join("subagents")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(files),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let path = entry?.path();
        if path.extension() == Some(OsStr::new("jsonl")) {
            let meta = fs::metadata(&path)?;
            files.push(FileState::of(path, &meta)?);
        }
    }
    files[1..].sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// The same for the same `files` and `keys`: the bytes go in piece by piece,
/// and where a piece ends depends on the lengths in `files` alone.
fn checksum(files: &[FileState], keys: &RandomState) -> io::Result<u64> {
    let mut hash = keys.build_hasher();
    let mut buffer = vec![0; 128 * 1024];
    for file in files {
        // Exactly the bytes its state counts; one growing is not that file.
        let mut source = File::open(&file.path)?;
        let mut left = file.len;
        while left > 0 {
            let want = usize::try_from(left)
                .unwrap_or(usize::MAX)
                .min(buffer.len());
            source.read_exact(&mut buffer[..want])?;
            hash.write(&buffer[..want]);
            left -= want as u64;
        }
        if source.read(&mut buffer[..1])? != 0 {
            return Err(io::Error::other("the file grew while it was read"));
        }
    }
    Ok(hash.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history_capture::tests::claude::{parser, write_session, Session};
    use serde_json::json;

    fn source(session: &Session) -> Source {
        Source::read(AgentType::ClaudeCode, &*parser(session), &session.id).expect("a source")
    }

    fn unchanged(source: &Source, session: &Session) -> bool {
        source.is_unchanged(&*parser(session), &session.id)
    }

    /// Writes `to` over the bytes `from`, in place and with the old times.
    fn rewrite_keeping_times(path: &Path, from: &str, to: &str) {
        assert_eq!(from.len(), to.len());
        let modified = fs::metadata(path).unwrap().modified().unwrap();
        let text = fs::read_to_string(path).unwrap();
        assert!(text.contains(from));
        fs::write(path, text.replace(from, to)).unwrap();
        let file = File::options().write(true).open(path).unwrap();
        file.set_modified(modified).unwrap();
    }

    #[test]
    fn untouched_files_are_unchanged() {
        let session = write_session(&["hi", "hello"]);
        let source = source(&session);
        assert!(unchanged(&source, &session));
    }

    #[test]
    fn a_line_more_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let source = source(&session);
        session.append("late");
        assert!(!unchanged(&source, &session));
    }

    #[test]
    fn a_rewrite_with_the_old_length_and_time_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let source = source(&session);
        rewrite_keeping_times(&session.transcript, "hello", "jello");
        assert!(!unchanged(&source, &session));
    }

    /// Two writes in one tick of the clock: every time and number agrees, so
    /// only the bytes tell.
    #[test]
    fn a_rewrite_that_leaves_every_number_alone_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let mut source = source(&session);
        rewrite_keeping_times(&session.transcript, "hello", "jello");
        source.files = states(&session.transcript).unwrap();
        assert!(!unchanged(&source, &session));
    }

    #[test]
    fn a_sub_agent_writing_on_or_starting_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let first = session.write_subagent("agent-a1.jsonl", "{}\n");
        let source_with_one = source(&session);
        assert!(unchanged(&source_with_one, &session));
        fs::write(&first, "{}\n{}\n").unwrap();
        assert!(!unchanged(&source_with_one, &session));

        let source_with_one = source(&session);
        session.write_subagent("agent-a2.jsonl", "{}\n");
        assert!(!unchanged(&source_with_one, &session));

        // The parser does not read these.
        let source_with_two = source(&session);
        session.write_subagent("agent-a2.meta.json", "{}");
        assert!(unchanged(&source_with_two, &session));
    }

    #[test]
    fn a_transcript_gone_or_moved_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let source = source(&session);
        let elsewhere = session.transcript.parent().unwrap().with_file_name("other");
        fs::create_dir_all(&elsewhere).unwrap();
        let name = session.transcript.file_name().unwrap();
        fs::rename(&session.transcript, elsewhere.join(name)).unwrap();
        assert!(!unchanged(&source, &session));
        fs::remove_file(elsewhere.join(name)).unwrap();
        assert!(!unchanged(&source, &session));
    }

    #[test]
    fn only_claude_code_sessions_can_be_told() {
        let session = write_session(&["hi"]);
        for agent in [AgentType::Codex, AgentType::Qoder, AgentType::OpenCode] {
            assert!(Source::read(agent, &*parser(&session), &session.id).is_none());
        }
    }

    /// review7 probes, not part of the patch under review: what the bytes
    /// tell when the numbers do not (a network volume answering a stat out of
    /// what it remembers).
    #[test]
    fn review7_growth_a_stat_does_not_show_is_a_change() {
        let session = write_session(&["hi", "hello"]);
        let mut source = source(&session);
        let then = states(&session.transcript).unwrap();
        session.append("late");
        assert!(
            checksum(&then, &source.keys).is_err(),
            "more bytes than the old length"
        );
        // As if the stat still gave the old numbers.
        let now = states(&session.transcript).unwrap();
        assert_ne!(now, then);
        source.files = then;
        assert!(checksum(&source.files, &source.keys).is_err());
    }

    #[test]
    fn review7_a_cut_a_stat_does_not_show_is_a_change() {
        let session = write_session(&["hi", "hello", "more"]);
        let source = source(&session);
        let file = File::options()
            .write(true)
            .open(&session.transcript)
            .unwrap();
        file.set_len(session.size() - 10).unwrap();
        assert!(
            checksum(&source.files, &source.keys).is_err(),
            "fewer bytes than the old length"
        );
        assert!(!unchanged(&source, &session));
    }

    #[test]
    fn review7_what_is_not_a_plain_file_cannot_be_told() {
        // A directory where a sub-agent's transcript would be.
        let session = write_session(&["hi", "hello"]);
        let dir = session
            .transcript
            .with_extension("")
            .join("subagents")
            .join("agent-a1.jsonl");
        fs::create_dir_all(dir).unwrap();
        assert!(Source::read(AgentType::ClaudeCode, &*parser(&session), &session.id).is_none());

        // `subagents` itself a file.
        let session = write_session(&["hi", "hello"]);
        let beside = session.transcript.with_extension("");
        fs::create_dir_all(&beside).unwrap();
        fs::write(beside.join("subagents"), b"x").unwrap();
        assert!(Source::read(AgentType::ClaudeCode, &*parser(&session), &session.id).is_none());
    }

    /// The checksum reads through a buffer of its own: the same sum for a
    /// file of several buffers, and nothing held but the buffer.
    #[test]
    fn review7_a_file_of_many_buffers_sums_the_same_twice() {
        let long = "z".repeat(3 * 1024 * 1024 + 17);
        let session = write_session(&["hi", &long]);
        let source = source(&session);
        assert!(unchanged(&source, &session));
        assert_eq!(
            checksum(&source.files, &source.keys).unwrap(),
            source.checksum
        );
    }

    #[test]
    fn a_parse_that_read_more_than_the_files_does_not_count() {
        let session = write_session(&["hi", "hello"]);
        let source = source(&session);
        let started = Utc::now();
        let read = || parser(&session).get_conversation(&session.id).unwrap();
        assert!(source.is_all_of(&read(), started));

        let mut grown = read();
        grown.transcript_watermark = grown.transcript_watermark.map(|bytes| bytes + 1);
        assert!(
            !source.is_all_of(&grown, started),
            "it grew before the parse"
        );

        let mut stamped = read();
        stamped.turns[1].timestamp = Utc::now();
        assert!(!source.is_all_of(&stamped, started), "stamped when read");
        let mut stamped = read();
        stamped.summary.started_at = Utc::now();
        assert!(!source.is_all_of(&stamped, started), "stamped when read");

        for (input, own_files_only) in [
            (
                "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n",
                false,
            ),
            ("*** Begin Patch\n*** Add File: a.txt\n+b\n", false),
            // A patch quoted inside JSON is not one the parser resolves.
            ("{\"command\":\"*** Update File: a.txt\\n@@\\n\"}", true),
        ] {
            let mut patched = read();
            patched.turns[1].blocks.push(
                serde_json::from_value(json!({
                    "type": "tool_use", "tool_use_id": "call", "tool_name": "apply_patch",
                    "input_preview": input
                }))
                .unwrap(),
            );
            assert_eq!(
                source.is_all_of(&patched, started),
                own_files_only,
                "{input}"
            );
        }
    }
}
