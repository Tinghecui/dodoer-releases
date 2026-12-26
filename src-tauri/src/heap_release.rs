//! Cowork fork: gives the memory a large transcript parse leaves behind back
//! to the system.
//!
//! Parsing a session file fills several times its size with small allocations
//! and frees them again, but glibc keeps what it freed for the next
//! allocation. After a few parses of a 117 MB transcript codeg-server stayed
//! at about 350 MB with some 25 MB in use, and it never went down on its own.
//! `malloc_trim` hands the unused pages back.
//!
//! It runs on a thread of its own, a little after the last large parse:
//! whoever asked for the parse has dropped the result by then, and parses
//! close together share one run. While it works through an arena, a thread
//! allocating from that same arena waits for it.
//!
//! Only for Linux with glibc's allocator. Everywhere else [`after_parse`]
//! does nothing.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use crate::models::ConversationDetail;
use crate::parsers::AgentParser;

pub(crate) const SUPPORTED: bool = cfg!(all(target_os = "linux", target_env = "gnu"));

/// Session files below this leave too little behind to be worth a run. The
/// sidebar's goal lookup reads a page of conversations of a few megabytes
/// each, so it is not only about the very long ones.
const LARGE: u64 = 4 * 1024 * 1024;

/// How long after the last large parse the memory is given back: long enough
/// for the caller to shape its answer and drop the parsed conversation.
const QUIET: Duration = Duration::from_secs(3);

/// Parses that keep coming put it off no longer than this.
const LONGEST_WAIT: Duration = Duration::from_secs(15);

static RELEASER: Releaser = Releaser::new(QUIET, LONGEST_WAIT, release);

/// Call once `parser` has read `detail`; returns at once.
pub(crate) fn after_parse(parser: &dyn AgentParser, detail: &ConversationDetail) {
    if !SUPPORTED {
        return;
    }
    // The bytes the parse read where the parser counts them, else the size of
    // the session's files. An agent without either is never large.
    let bytes = detail.transcript_watermark.unwrap_or_else(|| {
        parser
            .transcript_files(&detail.summary.id)
            .iter()
            .filter_map(|path| std::fs::metadata(path).ok())
            .map(|meta| meta.len())
            .sum()
    });
    #[cfg(test)]
    tests::NOTED.lock().unwrap().push(bytes);
    RELEASER.parsed(bytes);
}

struct Releaser {
    /// The first and the latest large parse the coming run is for; `None`
    /// while no run is due.
    due_for: Mutex<Option<(Instant, Instant)>>,
    quiet: Duration,
    longest_wait: Duration,
    release: fn(),
}

impl Releaser {
    const fn new(quiet: Duration, longest_wait: Duration, release: fn()) -> Self {
        Self {
            due_for: Mutex::new(None),
            quiet,
            longest_wait,
            release,
        }
    }

    fn parsed(&'static self, bytes: u64) {
        if bytes < LARGE {
            return;
        }
        let now = Instant::now();
        let mut due_for = self.due_for.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, latest)) = due_for.as_mut() {
            *latest = now;
            return;
        }
        let thread = std::thread::Builder::new().name("heap-release".into());
        match thread.spawn(move || self.run()) {
            Ok(_) => *due_for = Some((now, now)),
            // The next large parse tries again.
            Err(error) => {
                *due_for = Some((now, now));
                tracing::warn!(%error, "[heap] no thread to give memory back on")
            }
        }
    }

    fn run(&self) {
        loop {
            let mut due_for = self.due_for.lock().unwrap_or_else(PoisonError::into_inner);
            let Some((first, latest)) = *due_for else {
                return;
            };
            let due = (latest + self.quiet).min(first + self.longest_wait);
            let wait = due.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                // A parse from here on gets a run of its own.
                *due_for = None;
                break;
            }
            drop(due_for);
            std::thread::sleep(wait);
        }
        (self.release)();
    }
}

fn release() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        let started = Instant::now();
        // SAFETY: `malloc_trim` takes no pointers and may be called from any
        // thread at any time.
        let released = unsafe { libc::malloc_trim(0) } != 0;
        tracing::debug!(
            released,
            micros = started.elapsed().as_micros() as u64,
            "[heap] gave unused memory back"
        );
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread::ThreadId;

    /// Sizes passed to [`after_parse`] in this test process. Tests run side
    /// by side, so look for a size of your own.
    pub(crate) static NOTED: Mutex<Vec<u64>> = Mutex::new(Vec::new());

    pub(crate) fn noted(bytes: u64) -> usize {
        let noted = NOTED.lock().unwrap();
        noted.iter().filter(|&&size| size == bytes).count()
    }

    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(started.elapsed() < Duration::from_secs(20), "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn parses_close_together_share_one_run_on_a_thread_of_its_own() {
        static RUNS: Mutex<Vec<ThreadId>> = Mutex::new(Vec::new());
        static RELEASER: Releaser =
            Releaser::new(Duration::from_millis(300), Duration::from_secs(60), || {
                RUNS.lock().unwrap().push(std::thread::current().id());
            });
        for _ in 0..5 {
            RELEASER.parsed(LARGE);
        }
        assert!(
            RUNS.lock().unwrap().is_empty(),
            "not while the parse is used"
        );
        wait_for("a large parse is followed by a run", || {
            !RUNS.lock().unwrap().is_empty()
        });
        std::thread::sleep(Duration::from_millis(400));
        let runs = RUNS.lock().unwrap().clone();
        assert_eq!(runs.len(), 1, "one run for all five");
        assert_ne!(runs[0], std::thread::current().id());

        // The next one starts over.
        RELEASER.parsed(LARGE);
        wait_for("a later parse gets a run of its own", || {
            RUNS.lock().unwrap().len() == 2
        });
    }

    #[test]
    fn a_small_parse_is_not_followed_by_a_run() {
        static RUNS: AtomicUsize = AtomicUsize::new(0);
        static RELEASER: Releaser = Releaser::new(Duration::ZERO, Duration::ZERO, || {
            RUNS.fetch_add(1, Ordering::SeqCst);
        });
        RELEASER.parsed(LARGE - 1);
        assert!(RELEASER.due_for.lock().unwrap().is_none());
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(RUNS.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn parses_that_keep_coming_do_not_put_it_off_forever() {
        static RUNS: AtomicUsize = AtomicUsize::new(0);
        static RELEASER: Releaser =
            Releaser::new(Duration::from_secs(60), Duration::from_millis(200), || {
                RUNS.fetch_add(1, Ordering::SeqCst);
            });
        wait_for("a run in spite of a parse every few milliseconds", || {
            RELEASER.parsed(LARGE);
            RUNS.load(Ordering::SeqCst) > 0
        });
    }

    /// The real thing: pages glibc keeps after a free are gone afterwards.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    fn freed_memory_goes_back_to_the_system() {
        // Small blocks with every 512th kept, so the heap can shrink from
        // neither end on its own.
        let mut blocks: Vec<Option<Box<[u8; 1024]>>> = (0..64 * 1024)
            .map(|_| Some(Box::new([1u8; 1024])))
            .collect();
        let freed: Vec<usize> = blocks
            .iter_mut()
            .enumerate()
            .filter(|(index, _)| !index.is_multiple_of(512))
            .map(|(_, block)| {
                let block = block.take().unwrap();
                block.as_ptr() as usize
            })
            .collect();
        // SAFETY: a query without arguments to get wrong.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        let resident = || {
            freed
                .iter()
                .filter(|&&address| {
                    let mut state = 0u8;
                    let start = (address & !(page - 1)) as *mut libc::c_void;
                    // SAFETY: `mincore` only reports on the page and writes
                    // one byte to `state`; an unmapped page is an error.
                    let rc = unsafe { libc::mincore(start, page, &mut state) };
                    rc == 0 && state & 1 == 1
                })
                .count()
        };
        let before = resident();
        assert!(before > freed.len() / 2, "glibc kept the pages: {before}");
        release();
        let after = resident();
        assert!(after < before / 4, "still there: {after} of {before}");
        drop(blocks);
    }
}
