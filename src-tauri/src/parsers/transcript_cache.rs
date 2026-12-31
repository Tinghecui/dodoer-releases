//! Claude Code 对话详情的解析缓存（进程内全局一份）。
//!
//! 打开对话、往上翻页、目录、重连补读都会走 `ClaudeParser::get_conversation`，
//! 以前每次都把整份记录文件从头解析一遍，长对话（上千条消息）一次就是几百毫秒。
//! 这里按「主记录文件 + `<session>/subagents/` 目录里每个文件」的
//! （修改时间，大小）做指纹，文件没变就直接返回上次解析的结果（克隆一份）。
//!
//! 和 `summary_cache` 一样的规矩：
//! - 解析在锁外做；锁里只做查找、插入和淘汰。条目用 `Arc` 存，深拷贝也在锁外。
//! - 解析前后指纹一致才放进缓存：边写边读（正在跑的会话）的结果不缓存，
//!   下次照常重新解析。解析失败不缓存。
//!
//! 内存：按条目实际解析的源文件字节数记预算（解析后的结构大约是源文件的两到三倍）：
//! 整份解析记主记录文件加 subagents；只解析最后一次压缩之后的部分时
//! （`parsers::claude_tail`），主记录文件只记切点之后那段，所以几百 MB 的长会话
//! 也能进缓存。超过预算或条目数上限时先淘汰最久没用的；单个条目比整个预算还大就
//! 不缓存；闲置超过期限的条目在下一次访问时清掉。
//! `CODEG_TRANSCRIPT_CACHE_MAX_BYTES` 调预算，`0` 为完全不走缓存。
//!
//! 缓存里的那份永远不被改：调用方拿到的是克隆，后处理（委托信息注入、
//! 会话 id 改写、标题、模型、水位线）都在克隆上做。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use super::ParseError;
use crate::models::ConversationDetail;

/// 默认预算：32 MiB 源文件字节。
pub(crate) const DEFAULT_MAX_BYTES: u64 = 32 * 1024 * 1024;
/// 最多缓存几个会话。
pub(crate) const DEFAULT_MAX_ENTRIES: usize = 8;
/// 闲置多久清掉。
pub(crate) const DEFAULT_IDLE_TTL: Duration = Duration::from_secs(10 * 60);
/// 调预算的环境变量，`0` 为关。
pub(crate) const MAX_BYTES_ENV: &str = "CODEG_TRANSCRIPT_CACHE_MAX_BYTES";

/// 一个文件的（修改时间，大小）。
type FileToken = (Option<SystemTime>, u64);

/// 主记录文件加 subagents 目录（文件名集合和每个文件的指纹）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Fingerprint {
    primary: FileToken,
    /// 按文件名排好序；目录不存在时为空。
    subagents: Vec<(std::ffi::OsString, FileToken)>,
}

impl Fingerprint {
    /// 这个条目对应的源文件总字节数，用来记预算。
    fn source_bytes(&self) -> u64 {
        self.subagents
            .iter()
            .fold(self.primary.1, |sum, (_, (_, len))| {
                sum.saturating_add(*len)
            })
    }
}

fn file_token(path: &Path) -> Option<FileToken> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

/// 主记录文件读不到状态时返回 `None`（不走缓存）。
pub(crate) fn fingerprint(session_path: &Path) -> Option<Fingerprint> {
    let primary = file_token(session_path)?;
    let subagent_dir = session_path.with_extension("").join("subagents");
    let mut subagents: Vec<(std::ffi::OsString, FileToken)> = match std::fs::read_dir(&subagent_dir)
    {
        Ok(entries) => entries
            .flatten()
            .map(|e| {
                // 读不到状态的文件也记下名字，大小记 0：名字集合本身就是指纹的一部分。
                let token = file_token(&e.path()).unwrap_or((None, 0));
                (e.file_name(), token)
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    subagents.sort_by(|a, b| a.0.cmp(&b.0));
    Some(Fingerprint { primary, subagents })
}

/// 缓存键：记录文件路径，加上会影响解析结果的那几样
/// （请求的会话 id 写进 `summary.id`，上下文窗口上限写进统计，从哪个字节开始解析）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct CacheKey {
    pub path: PathBuf,
    pub conversation_id: String,
    pub context_window_cap: Option<u64>,
    /// 从主记录文件的这个字节开始解析；0 为整份。
    pub start: u64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    pub max_bytes: u64,
    pub max_entries: usize,
    pub idle_ttl: Duration,
}

impl Limits {
    fn from_env() -> Self {
        Self::from_env_value(std::env::var(MAX_BYTES_ENV).ok().as_deref())
    }

    /// 环境变量的值 → 限额；没设或写错了用默认预算。
    fn from_env_value(value: Option<&str>) -> Self {
        let max_bytes = value
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_MAX_BYTES);
        Self {
            max_bytes,
            max_entries: DEFAULT_MAX_ENTRIES,
            idle_ttl: DEFAULT_IDLE_TTL,
        }
    }

    fn enabled(&self) -> bool {
        self.max_bytes > 0 && self.max_entries > 0
    }
}

struct Entry {
    fingerprint: Fingerprint,
    bytes: u64,
    last_used: Instant,
    detail: Arc<ConversationDetail>,
}

pub(crate) struct TranscriptCache {
    limits: Limits,
    entries: HashMap<CacheKey, Entry>,
    total_bytes: u64,
}

impl TranscriptCache {
    pub(crate) fn new(limits: Limits) -> Self {
        Self {
            limits,
            entries: HashMap::new(),
            total_bytes: 0,
        }
    }

    /// 清掉闲置超过期限的条目。
    fn purge_idle(&mut self, now: Instant) {
        let ttl = self.limits.idle_ttl;
        let mut freed = 0u64;
        self.entries.retain(|_, e| {
            let keep = now.saturating_duration_since(e.last_used) < ttl;
            if !keep {
                freed += e.bytes;
            }
            keep
        });
        self.total_bytes = self.total_bytes.saturating_sub(freed);
    }

    /// 指纹对得上就返回缓存的那份并刷新使用时间；对不上的旧条目顺手删掉。
    pub(crate) fn get(
        &mut self,
        key: &CacheKey,
        fp: &Fingerprint,
        now: Instant,
    ) -> Option<Arc<ConversationDetail>> {
        self.purge_idle(now);
        let entry = self.entries.get_mut(key)?;
        if entry.fingerprint == *fp {
            entry.last_used = now;
            return Some(entry.detail.clone());
        }
        if let Some(stale) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(stale.bytes);
        }
        None
    }

    /// 放进缓存；单个条目实际解析的字节数（主记录文件从 `key.start` 起，加 subagents）
    /// 超过预算时不放。超过预算或条目数时先淘汰最久没用的。
    pub(crate) fn insert(
        &mut self,
        key: CacheKey,
        fp: Fingerprint,
        detail: Arc<ConversationDetail>,
        now: Instant,
    ) {
        if !self.limits.enabled() {
            return;
        }
        self.purge_idle(now);
        let bytes = fp.source_bytes().saturating_sub(key.start);
        if bytes > self.limits.max_bytes {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        while !self.entries.is_empty()
            && (self.total_bytes.saturating_add(bytes) > self.limits.max_bytes
                || self.entries.len() >= self.limits.max_entries)
        {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(
            key,
            Entry {
                fingerprint: fp,
                bytes,
                last_used: now,
                detail,
            },
        );
    }

    fn forget(&mut self, path: &Path) {
        let mut freed = 0u64;
        self.entries.retain(|key, entry| {
            let keep = key.path != path;
            if !keep {
                freed += entry.bytes;
            }
            keep
        });
        self.total_bytes = self.total_bytes.saturating_sub(freed);
    }

    #[cfg(test)]
    fn contains(&self, key: &CacheKey) -> bool {
        self.entries.contains_key(key)
    }

    #[cfg(test)]
    fn total_bytes(&self) -> u64 {
        self.total_bytes
    }
}

fn global() -> &'static Mutex<TranscriptCache> {
    static CACHE: OnceLock<Mutex<TranscriptCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(TranscriptCache::new(Limits::from_env())))
}

/// 去掉全局缓存里记录文件 `path` 的所有条目（`codeg-cli sessions slim` 换了文件以后）。
/// 指纹本来也对不上了，这里是马上把内存还回去。
pub(crate) fn forget(path: &Path) {
    if let Ok(mut cache) = global().lock() {
        cache.forget(path);
    }
}

/// 用进程内全局的缓存：指纹没变就返回缓存的克隆，否则调 `parse`。
pub(crate) fn get_or_parse<F>(key: CacheKey, parse: F) -> Result<ConversationDetail, ParseError>
where
    F: FnOnce() -> Result<ConversationDetail, ParseError>,
{
    #[cfg(test)]
    if let Some(cache) = THREAD_CACHE.with(|c| *c.borrow()) {
        return get_or_parse_in(cache, key, parse);
    }
    get_or_parse_in(global(), key, parse)
}

#[cfg(test)]
thread_local! {
    static THREAD_CACHE: std::cell::RefCell<Option<&'static Mutex<TranscriptCache>>> =
        const { std::cell::RefCell::new(None) };
}

/// 测试用：这个线程上的解析改用自己的一份缓存（默认限额），不和并行跑的别的测试
/// 抢全局那份的条目数。
#[cfg(test)]
pub(crate) fn use_thread_cache() {
    let cache: &'static Mutex<TranscriptCache> = Box::leak(Box::new(Mutex::new(
        TranscriptCache::new(Limits::from_env_value(None)),
    )));
    THREAD_CACHE.with(|c| *c.borrow_mut() = Some(cache));
}

/// [`get_or_parse`] 的本体，缓存可以换成测试自己的那份。
pub(crate) fn get_or_parse_in<F>(
    cache: &Mutex<TranscriptCache>,
    key: CacheKey,
    parse: F,
) -> Result<ConversationDetail, ParseError>
where
    F: FnOnce() -> Result<ConversationDetail, ParseError>,
{
    let enabled = cache.lock().map(|c| c.limits.enabled()).unwrap_or(false);
    if !enabled {
        return parse();
    }
    // 主记录文件读不到状态：不走缓存，交给解析器自己报错。
    let Some(fp_before) = fingerprint(&key.path) else {
        return parse();
    };

    let hit = cache
        .lock()
        .ok()
        .and_then(|mut c| c.get(&key, &fp_before, Instant::now()));
    if let Some(detail) = hit {
        // 深拷贝在锁外做；缓存里的那份不给调用方改。
        return Ok((*detail).clone());
    }

    // 没命中：锁外解析。失败直接返回，不缓存。
    let detail = parse()?;

    // 解析期间文件变了（边写边读）：结果照常返回，但不缓存。
    if fingerprint(&key.path).as_ref() == Some(&fp_before) {
        let shared = Arc::new(detail.clone());
        if let Ok(mut c) = cache.lock() {
            c.insert(key, fp_before, shared, Instant::now());
        }
    }
    Ok(detail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AgentType, ConversationSummary};
    use chrono::Utc;
    use std::cell::Cell;
    use std::io::Write;

    fn detail(id: &str) -> ConversationDetail {
        ConversationDetail {
            summary: ConversationSummary {
                id: id.to_string(),
                agent_type: AgentType::ClaudeCode,
                folder_path: None,
                folder_name: None,
                title: None,
                started_at: Utc::now(),
                ended_at: None,
                message_count: 0,
                model: None,
                git_branch: None,
                parent_id: None,
                parent_tool_use_id: None,
                delegation_call_id: None,
            },
            turns: Vec::new(),
            session_stats: None,
            transcript_watermark: None,
        }
    }

    fn limits(max_bytes: u64) -> Limits {
        Limits {
            max_bytes,
            max_entries: DEFAULT_MAX_ENTRIES,
            idle_ttl: DEFAULT_IDLE_TTL,
        }
    }

    fn key(path: &Path) -> CacheKey {
        CacheKey {
            path: path.to_path_buf(),
            conversation_id: "sess".to_string(),
            context_window_cap: None,
            start: 0,
        }
    }

    fn write(path: &Path, bytes: &[u8]) {
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
    }

    fn append(path: &Path, bytes: &[u8]) {
        let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
    }

    /// 用计数的解析函数读一次，返回读到的 `summary.id`。
    fn read(cache: &Mutex<TranscriptCache>, path: &Path, calls: &Cell<u32>, id: &str) -> String {
        get_or_parse_in(cache, key(path), || {
            calls.set(calls.get() + 1);
            Ok(detail(id))
        })
        .unwrap()
        .summary
        .id
    }

    #[test]
    fn unchanged_file_is_parsed_once_and_appends_reparse() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sess.jsonl");
        write(&path, b"{\"a\":1}\n");
        let cache = Mutex::new(TranscriptCache::new(limits(DEFAULT_MAX_BYTES)));
        let calls = Cell::new(0);

        assert_eq!(read(&cache, &path, &calls, "v1"), "v1");
        assert_eq!(read(&cache, &path, &calls, "v2"), "v1");
        assert_eq!(calls.get(), 1, "文件没变，第二次不该解析");

        append(&path, b"{\"b\":2}\n");
        assert_eq!(read(&cache, &path, &calls, "v3"), "v3");
        assert_eq!(calls.get(), 2, "主记录文件追加一行后要重新解析");
    }

    #[test]
    fn subagent_files_added_or_changed_invalidate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sess.jsonl");
        write(&path, b"{\"a\":1}\n");
        let cache = Mutex::new(TranscriptCache::new(limits(DEFAULT_MAX_BYTES)));
        let calls = Cell::new(0);

        read(&cache, &path, &calls, "v1");
        let sub_dir = dir.path().join("sess").join("subagents");
        std::fs::create_dir_all(&sub_dir).unwrap();
        let child = sub_dir.join("agent-x.jsonl");
        write(&child, b"{}\n");
        assert_eq!(
            read(&cache, &path, &calls, "v2"),
            "v2",
            "新加 subagent 文件"
        );
        assert_eq!(read(&cache, &path, &calls, "v3"), "v2");

        append(&child, b"{\"more\":true}\n");
        assert_eq!(
            read(&cache, &path, &calls, "v4"),
            "v4",
            "改了 subagent 文件"
        );
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn parse_error_is_not_cached() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sess.jsonl");
        write(&path, b"x\n");
        let cache = Mutex::new(TranscriptCache::new(limits(DEFAULT_MAX_BYTES)));
        let calls = Cell::new(0);
        let failed = get_or_parse_in(&cache, key(&path), || {
            calls.set(calls.get() + 1);
            Err(ParseError::InvalidData("boom".into()))
        });
        assert!(failed.is_err());
        assert_eq!(read(&cache, &path, &calls, "ok"), "ok");
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn file_changed_during_parse_is_not_cached() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sess.jsonl");
        write(&path, b"x\n");
        let cache = Mutex::new(TranscriptCache::new(limits(DEFAULT_MAX_BYTES)));
        let calls = Cell::new(0);
        let got = get_or_parse_in(&cache, key(&path), || {
            calls.set(calls.get() + 1);
            // 边写边读：解析期间记录又长了一行。
            append(&path, b"y\n");
            Ok(detail("torn"))
        })
        .unwrap();
        assert_eq!(got.summary.id, "torn");
        assert!(!cache.lock().unwrap().contains(&key(&path)));
        assert_eq!(read(&cache, &path, &calls, "settled"), "settled");
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn zero_budget_disables_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sess.jsonl");
        write(&path, b"x\n");
        let cache = Mutex::new(TranscriptCache::new(limits(0)));
        let calls = Cell::new(0);
        read(&cache, &path, &calls, "a");
        read(&cache, &path, &calls, "b");
        assert_eq!(calls.get(), 2);
        assert!(!cache.lock().unwrap().contains(&key(&path)));
    }

    #[test]
    fn env_var_sets_budget_and_zero_turns_it_off() {
        // 测试并行跑，不改进程环境：直接测环境变量值的解析。
        let off = Limits::from_env_value(Some("0"));
        let small = Limits::from_env_value(Some("1024"));
        let default = Limits::from_env_value(None);
        let garbage = Limits::from_env_value(Some("lots"));
        assert!(!off.enabled());
        assert!(small.enabled());
        assert_eq!(small.max_bytes, 1024);
        assert_eq!(default.max_bytes, DEFAULT_MAX_BYTES);
        assert_eq!(garbage.max_bytes, DEFAULT_MAX_BYTES);
    }

    fn fp_of(len: u64) -> Fingerprint {
        Fingerprint {
            primary: (None, len),
            subagents: Vec::new(),
        }
    }

    fn k(name: &str) -> CacheKey {
        CacheKey {
            path: PathBuf::from(name),
            conversation_id: name.to_string(),
            context_window_cap: None,
            start: 0,
        }
    }

    #[test]
    fn over_budget_evicts_least_recently_used_first() {
        let mut cache = TranscriptCache::new(limits(100));
        let t0 = Instant::now();
        cache.insert(k("a"), fp_of(40), Arc::new(detail("a")), t0);
        cache.insert(
            k("b"),
            fp_of(40),
            Arc::new(detail("b")),
            t0 + Duration::from_secs(1),
        );
        // 用一下 a，b 就成了最久没用的。
        assert!(cache
            .get(&k("a"), &fp_of(40), t0 + Duration::from_secs(2))
            .is_some());
        cache.insert(
            k("c"),
            fp_of(40),
            Arc::new(detail("c")),
            t0 + Duration::from_secs(3),
        );
        assert!(cache.contains(&k("a")));
        assert!(!cache.contains(&k("b")), "超预算时先淘汰最久没用的");
        assert!(cache.contains(&k("c")));
        assert_eq!(cache.total_bytes(), 80);
    }

    #[test]
    fn entry_count_limit_evicts_least_recently_used() {
        let mut cache = TranscriptCache::new(Limits {
            max_bytes: DEFAULT_MAX_BYTES,
            max_entries: 2,
            idle_ttl: DEFAULT_IDLE_TTL,
        });
        let t0 = Instant::now();
        cache.insert(k("a"), fp_of(1), Arc::new(detail("a")), t0);
        cache.insert(
            k("b"),
            fp_of(1),
            Arc::new(detail("b")),
            t0 + Duration::from_secs(1),
        );
        cache.insert(
            k("c"),
            fp_of(1),
            Arc::new(detail("c")),
            t0 + Duration::from_secs(2),
        );
        assert!(!cache.contains(&k("a")));
        assert!(cache.contains(&k("b")) && cache.contains(&k("c")));
    }

    #[test]
    fn single_session_larger_than_budget_is_not_cached() {
        let mut cache = TranscriptCache::new(limits(100));
        let t0 = Instant::now();
        cache.insert(k("small"), fp_of(10), Arc::new(detail("s")), t0);
        let big = Fingerprint {
            primary: (None, 60),
            subagents: vec![("agent-1.jsonl".into(), (None, 50))],
        };
        cache.insert(k("big"), big, Arc::new(detail("big")), t0);
        assert!(
            !cache.contains(&k("big")),
            "主文件加 subagents 一共 110 字节，超过预算"
        );
        assert!(cache.contains(&k("small")), "不缓存大的，也不为它淘汰别的");
        assert_eq!(cache.total_bytes(), 10);
    }

    #[test]
    fn a_parse_from_the_last_compaction_counts_only_the_bytes_it_read() {
        let mut cache = TranscriptCache::new(limits(150));
        let t0 = Instant::now();
        // 主记录文件 1000 字节，只解析了最后 60 字节：记 60，放得进 150 的预算。
        let tail = CacheKey {
            start: 940,
            ..k("long")
        };
        cache.insert(tail.clone(), fp_of(1000), Arc::new(detail("tail")), t0);
        assert!(cache.contains(&tail));
        assert_eq!(cache.total_bytes(), 60);
        assert!(cache.get(&tail, &fp_of(1000), t0).is_some());
        // 同一个文件整份解析是另一个条目，记整份，放不进。
        cache.insert(k("long"), fp_of(1000), Arc::new(detail("whole")), t0);
        assert!(!cache.contains(&k("long")));
        // subagents 也是实际解析的，照记。
        let with_sub = Fingerprint {
            primary: (None, 1000),
            subagents: vec![("agent-1.jsonl".into(), (None, 50))],
        };
        cache.insert(tail.clone(), with_sub, Arc::new(detail("tail2")), t0);
        assert!(cache.contains(&tail));
        assert_eq!(
            cache.total_bytes(),
            110,
            "换成新的那份：切点之后 60 加 subagents 50"
        );
    }

    #[test]
    fn idle_entries_expire() {
        let mut cache = TranscriptCache::new(limits(DEFAULT_MAX_BYTES));
        let t0 = Instant::now();
        cache.insert(k("a"), fp_of(10), Arc::new(detail("a")), t0);
        assert!(cache
            .get(
                &k("a"),
                &fp_of(10),
                t0 + DEFAULT_IDLE_TTL - Duration::from_secs(1)
            )
            .is_some());
        // 上一次使用刷新了时间，再闲置满期限才清掉。
        let later = t0 + DEFAULT_IDLE_TTL - Duration::from_secs(1) + DEFAULT_IDLE_TTL;
        assert!(cache.get(&k("a"), &fp_of(10), later).is_none());
        assert!(!cache.contains(&k("a")));
        assert_eq!(cache.total_bytes(), 0);
    }

    #[test]
    fn stale_fingerprint_drops_the_entry() {
        let mut cache = TranscriptCache::new(limits(DEFAULT_MAX_BYTES));
        let t0 = Instant::now();
        cache.insert(k("a"), fp_of(10), Arc::new(detail("a")), t0);
        assert!(cache.get(&k("a"), &fp_of(11), t0).is_none());
        assert_eq!(cache.total_bytes(), 0);
    }
}
