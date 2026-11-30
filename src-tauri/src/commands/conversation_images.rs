//! Cowork 加的（#1815）：会话里的图片按需加载。
//!
//! 打开会话（`get_folder_conversation`）、往上翻历史（`get_folder_conversation_turns`）
//! 的请求带 `imagesByRef: true` 时，出口处把大图的 base64 换成空字符串，只留
//! `image_id`（base64 文本 sha256 的前 16 位十六进制）和 `byte_len`（解码后的
//! 字节数）；前端等图片滚到眼前再用 `get_conversation_image` 单独取这一张。
//!
//! 只在返回给前端的出口去掉：`get_folder_conversation_core` 不动，任务引擎、
//! 用量统计、会话信息、会话存档拿到的照旧是完整数据。不带开关的老客户端拿到的
//! 响应和以前逐字节相同（新字段是 `None`，不进 JSON）。
//!
//! 取单张图时用进程内按字节数限额的 LRU（[`ImageRefCache`]）：没命中就解析一次
//! 会话，把这个会话里所有超过门槛的图都放进缓存；同一会话同时来的几个请求只解析
//! 一次（单飞）。

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::app_error::AppCommandError;
use crate::models::message::{ContentBlock, ImageData, MessageTurn};

/// base64 长度不超过这个数的小图照旧内联，省得为小图标多发请求。
pub const INLINE_IMAGE_MAX_B64_LEN: usize = 16 * 1024;

/// 服务端缓存总共能放的字节数（base64 文本 + mime 的长度）。
pub const IMAGE_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;

/// `get_conversation_image` 的返回：和内联时块里的 `data`、`mime_type` 一样。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationImage {
    pub data: String,
    pub mime_type: String,
}

impl ConversationImage {
    fn cost(&self) -> usize {
        self.data.len() + self.mime_type.len()
    }
}

/// 图片编号：base64 文本的 sha256，取前 16 位十六进制。用内容而不是轮次下标：
/// 窗口、翻页、会话文件追加都会让下标变，内容不会。
pub fn image_id_for(data: &str) -> String {
    let digest = Sha256::digest(data.as_bytes());
    digest
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
}

/// base64 解码后的字节数，按长度算，不真的解码（空白不算，`=` 补位扣掉）。
pub fn decoded_byte_len(data: &str) -> u64 {
    let bytes = data.as_bytes();
    let chars = bytes.iter().filter(|b| !b.is_ascii_whitespace()).count() as u64;
    let pad = bytes
        .iter()
        .rev()
        .filter(|b| !b.is_ascii_whitespace())
        .take(2)
        .take_while(|b| **b == b'=')
        .count() as u64;
    (chars * 3 / 4).saturating_sub(pad)
}

fn is_large(data: &str) -> bool {
    data.len() > INLINE_IMAGE_MAX_B64_LEN
}

/// 把一张大图换成「只给编号」：`data` 置空，填上 `image_id`、`byte_len`。
/// 小图、已经换过的图不动。
fn strip_fields(data: &mut String, image_id: &mut Option<String>, byte_len: &mut Option<u64>) {
    if !is_large(data) {
        return;
    }
    *image_id = Some(image_id_for(data));
    *byte_len = Some(decoded_byte_len(data));
    data.clear();
}

fn strip_image_data(img: &mut ImageData) {
    strip_fields(&mut img.data, &mut img.image_id, &mut img.byte_len);
}

/// 出口处去掉大图数据（`ContentBlock::Image`、`ImageGeneration.image`、
/// `ToolResult.images` 三处）。`mime_type`、`uri` 照旧。
pub fn strip_images_by_ref(turns: &mut [MessageTurn]) {
    for turn in turns {
        for block in &mut turn.blocks {
            match block {
                ContentBlock::Image {
                    data,
                    image_id,
                    byte_len,
                    ..
                } => strip_fields(data, image_id, byte_len),
                ContentBlock::ImageGeneration {
                    image: Some(img), ..
                } => strip_image_data(img),
                ContentBlock::ToolResult { images, .. } => {
                    images.iter_mut().for_each(strip_image_data)
                }
                _ => {}
            }
        }
    }
}

/// 会话里所有超过门槛的图，按编号去重：`(image_id, 图)`。
pub fn collect_large_images(turns: &[MessageTurn]) -> Vec<(String, ConversationImage)> {
    let mut out: Vec<(String, ConversationImage)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |data: &str, mime_type: &str| {
        if !is_large(data) {
            return;
        }
        let id = image_id_for(data);
        if seen.insert(id.clone()) {
            out.push((
                id,
                ConversationImage {
                    data: data.to_string(),
                    mime_type: mime_type.to_string(),
                },
            ));
        }
    };
    for turn in turns {
        for block in &turn.blocks {
            match block {
                ContentBlock::Image {
                    data, mime_type, ..
                } => push(data, mime_type),
                ContentBlock::ImageGeneration {
                    image: Some(img), ..
                } => push(&img.data, &img.mime_type),
                ContentBlock::ToolResult { images, .. } => {
                    for img in images {
                        push(&img.data, &img.mime_type);
                    }
                }
                _ => {}
            }
        }
    }
    out
}

type CacheKey = (i32, String);

#[derive(Default)]
struct LruInner {
    entries: HashMap<CacheKey, (Arc<ConversationImage>, u64)>,
    /// 最近使用的序号 → 键；序号越小越久没用。
    order: BTreeMap<u64, CacheKey>,
    tick: u64,
    bytes: usize,
}

impl LruInner {
    fn get(&mut self, key: &CacheKey) -> Option<Arc<ConversationImage>> {
        self.tick += 1;
        let tick = self.tick;
        let (img, used) = self.entries.get_mut(key)?;
        self.order.remove(used);
        *used = tick;
        self.order.insert(tick, key.clone());
        Some(img.clone())
    }

    fn insert(&mut self, key: CacheKey, img: Arc<ConversationImage>, max_bytes: usize) {
        let cost = img.cost();
        if cost > max_bytes {
            return;
        }
        if let Some((old, used)) = self.entries.remove(&key) {
            self.order.remove(&used);
            self.bytes -= old.cost();
        }
        while self.bytes + cost > max_bytes {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            if let Some((old, _)) = self.entries.remove(&oldest) {
                self.bytes -= old.cost();
            }
        }
        self.tick += 1;
        self.order.insert(self.tick, key.clone());
        self.entries.insert(key, (img, self.tick));
        self.bytes += cost;
    }
}

/// 进程内的图片缓存：按字节数限额的 LRU，键是（会话 id，image_id）。
pub struct ImageRefCache {
    max_bytes: usize,
    lru: Mutex<LruInner>,
    /// 单飞：每个会话一把锁，同一会话同时没命中的请求只解析一次。
    loading: Mutex<HashMap<i32, Arc<tokio::sync::Mutex<()>>>>,
}

impl ImageRefCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            lru: Mutex::new(LruInner::default()),
            loading: Mutex::new(HashMap::new()),
        }
    }

    fn lookup(&self, key: &CacheKey) -> Option<Arc<ConversationImage>> {
        self.lru.lock().unwrap_or_else(|e| e.into_inner()).get(key)
    }

    /// 取一张图：缓存里有就直接给；没有就调 `load` 解析一次会话，把会话里所有
    /// 大图放进缓存，再给要的那张。会话里没有这张图时返回 `not_found`。
    pub async fn get_or_load<F, Fut>(
        &self,
        conversation_id: i32,
        image_id: &str,
        load: F,
    ) -> Result<ConversationImage, AppCommandError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<MessageTurn>, AppCommandError>>,
    {
        let key: CacheKey = (conversation_id, image_id.to_string());
        if let Some(img) = self.lookup(&key) {
            return Ok((*img).clone());
        }
        let lock = {
            let mut loading = self.loading.lock().unwrap_or_else(|e| e.into_inner());
            loading.entry(conversation_id).or_default().clone()
        };
        let result = {
            let _guard = lock.lock().await;
            // 排队等锁的时候，前一个请求可能已经把这个会话解析好放进缓存了。
            match self.lookup(&key) {
                Some(img) => Ok((*img).clone()),
                None => self.load_into_cache(conversation_id, image_id, load).await,
            }
        };
        {
            let mut loading = self.loading.lock().unwrap_or_else(|e| e.into_inner());
            // 只剩表里这一份和这里这一份时，没有别人在等了，清掉。
            if Arc::strong_count(&lock) == 2 {
                loading.remove(&conversation_id);
            }
        }
        result
    }

    async fn load_into_cache<F, Fut>(
        &self,
        conversation_id: i32,
        image_id: &str,
        load: F,
    ) -> Result<ConversationImage, AppCommandError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<MessageTurn>, AppCommandError>>,
    {
        let turns = load().await?;
        // 算 sha256 要过一遍所有大图，放到阻塞线程里做。
        let images = tokio::task::spawn_blocking(move || collect_large_images(&turns))
            .await
            .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
        let mut found = None;
        let mut lru = self.lru.lock().unwrap_or_else(|e| e.into_inner());
        for (id, img) in images {
            if id == image_id {
                found = Some(img.clone());
            }
            lru.insert((conversation_id, id), Arc::new(img), self.max_bytes);
        }
        found.ok_or_else(|| {
            AppCommandError::not_found(format!(
                "Image {image_id} not found in conversation {conversation_id}"
            ))
        })
    }
}

static IMAGE_CACHE: LazyLock<ImageRefCache> =
    LazyLock::new(|| ImageRefCache::new(IMAGE_CACHE_MAX_BYTES));

/// `get_conversation_image` 的共用逻辑（Tauri 命令和 web 路由都调它）。
pub async fn get_conversation_image_core(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
    image_id: String,
) -> Result<ConversationImage, AppCommandError> {
    IMAGE_CACHE
        .get_or_load(conversation_id, &image_id, || async move {
            let (detail, _title) =
                crate::commands::conversations::get_folder_conversation_core(conn, conversation_id)
                    .await?;
            Ok(detail.turns)
        })
        .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_conversation_image(
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: i32,
    image_id: String,
) -> Result<ConversationImage, AppCommandError> {
    get_conversation_image_core(&db.conn, conversation_id, image_id).await
}

/// 测试用：`raw_len` 个字节（按 `seed` 变化，保证不同的图内容不同）的 base64。
#[cfg(test)]
pub(crate) fn test_image_b64(raw_len: usize, seed: u8) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = (0..raw_len)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::message::TurnRole;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn turn(blocks: Vec<ContentBlock>) -> MessageTurn {
        MessageTurn {
            id: "turn-0".into(),
            role: TurnRole::User,
            blocks,
            timestamp: chrono::Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
        }
    }

    fn image_block(data: &str) -> ContentBlock {
        ContentBlock::Image {
            data: data.to_string(),
            mime_type: "image/png".into(),
            uri: Some("file:///tmp/shot.png".into()),
            image_id: None,
            byte_len: None,
        }
    }

    fn image_data(data: &str) -> ImageData {
        ImageData {
            data: data.to_string(),
            mime_type: "image/jpeg".into(),
            uri: None,
            image_id: None,
            byte_len: None,
        }
    }

    /// base64 长度正好是 `b64_len`（4 的倍数）的图。
    fn b64_of_len(b64_len: usize, seed: u8) -> String {
        let s = test_image_b64(b64_len / 4 * 3, seed);
        assert_eq!(s.len(), b64_len);
        s
    }

    #[test]
    fn image_id_is_sha256_prefix_of_base64_text() {
        let data = b64_of_len(20_000, 1);
        let full = Sha256::digest(data.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let id = image_id_for(&data);
        assert_eq!(id.len(), 16);
        assert_eq!(id, full[..16]);
    }

    #[test]
    fn decoded_byte_len_matches_real_decode() {
        use base64::Engine;
        for raw in [0usize, 1, 2, 3, 4, 5, 12_288, 12_289, 12_290] {
            let s = test_image_b64(raw, 7);
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(&s)
                .unwrap();
            assert_eq!(decoded_byte_len(&s), decoded.len() as u64, "raw {raw}");
        }
    }

    #[test]
    fn strip_replaces_large_image_block_data_with_ref() {
        let big = b64_of_len(INLINE_IMAGE_MAX_B64_LEN + 4, 3);
        let mut turns = vec![turn(vec![image_block(&big)])];
        strip_images_by_ref(&mut turns);
        match &turns[0].blocks[0] {
            ContentBlock::Image {
                data,
                mime_type,
                uri,
                image_id,
                byte_len,
            } => {
                assert_eq!(data, "");
                assert_eq!(mime_type, "image/png");
                assert_eq!(uri.as_deref(), Some("file:///tmp/shot.png"));
                assert_eq!(image_id.as_deref(), Some(image_id_for(&big).as_str()));
                assert_eq!(
                    *byte_len,
                    Some(((INLINE_IMAGE_MAX_B64_LEN + 4) / 4 * 3) as u64)
                );
            }
            other => panic!("unexpected block {other:?}"),
        }
    }

    #[test]
    fn strip_keeps_image_at_threshold_inline() {
        let small = b64_of_len(INLINE_IMAGE_MAX_B64_LEN, 4);
        let mut turns = vec![turn(vec![
            image_block(&small),
            ContentBlock::ImageGeneration {
                revised_prompt: None,
                image: Some(image_data(&small)),
            },
            ContentBlock::ToolResult {
                tool_use_id: Some("tu-1".into()),
                output_preview: None,
                is_error: false,
                agent_stats: None,
                images: vec![image_data(&small)],
                exit_code: None,
            },
        ])];
        let before = serde_json::to_string(&turns).unwrap();
        strip_images_by_ref(&mut turns);
        assert_eq!(serde_json::to_string(&turns).unwrap(), before);
    }

    #[test]
    fn strip_covers_image_generation_and_tool_result_images() {
        let big_a = b64_of_len(INLINE_IMAGE_MAX_B64_LEN + 4, 5);
        let big_b = b64_of_len(40_000, 6);
        let small = b64_of_len(100, 7);
        let mut turns = vec![turn(vec![
            ContentBlock::ImageGeneration {
                revised_prompt: Some("a cat".into()),
                image: Some(image_data(&big_a)),
            },
            ContentBlock::ToolResult {
                tool_use_id: Some("tu-1".into()),
                output_preview: Some("read".into()),
                is_error: false,
                agent_stats: None,
                images: vec![image_data(&big_b), image_data(&small)],
                exit_code: None,
            },
        ])];
        strip_images_by_ref(&mut turns);
        let ContentBlock::ImageGeneration {
            image: Some(gen), ..
        } = &turns[0].blocks[0]
        else {
            panic!("image generation block expected");
        };
        assert_eq!(gen.data, "");
        assert_eq!(gen.mime_type, "image/jpeg");
        assert_eq!(gen.image_id.as_deref(), Some(image_id_for(&big_a).as_str()));
        assert_eq!(gen.byte_len, Some(decoded_byte_len(&big_a)));
        let ContentBlock::ToolResult { images, .. } = &turns[0].blocks[1] else {
            panic!("tool result block expected");
        };
        assert_eq!(images[0].data, "");
        assert_eq!(
            images[0].image_id.as_deref(),
            Some(image_id_for(&big_b).as_str())
        );
        assert_eq!(images[0].byte_len, Some(30_000));
        // 小图照旧内联，不带新字段。
        assert_eq!(images[1].data, small);
        assert!(images[1].image_id.is_none() && images[1].byte_len.is_none());
        let json = serde_json::to_value(&turns[0].blocks[1]).unwrap();
        assert_eq!(json["images"][0]["data"], "");
        assert_eq!(json["images"][0]["byte_len"], 30_000);
        assert!(json["images"][1].get("image_id").is_none());
    }

    #[test]
    fn ref_fields_absent_from_json_when_none() {
        // 不带开关时新字段不进 JSON：和加字段之前的形状一样。
        let block = image_block("QUJD");
        assert_eq!(
            serde_json::to_string(&block).unwrap(),
            r#"{"type":"image","data":"QUJD","mime_type":"image/png","uri":"file:///tmp/shot.png"}"#
        );
        assert_eq!(
            serde_json::to_string(&image_data("QUJD")).unwrap(),
            r#"{"data":"QUJD","mime_type":"image/jpeg"}"#
        );
    }

    fn seven_screenshots() -> (Vec<MessageTurn>, Vec<String>) {
        let datas: Vec<String> = (0..7u8).map(|i| test_image_b64(500 * 1024, i)).collect();
        let blocks = datas.iter().map(|d| image_block(d)).collect();
        (vec![turn(blocks)], datas)
    }

    #[tokio::test]
    async fn cache_parses_once_then_serves_other_six_from_cache() {
        let (turns, datas) = seven_screenshots();
        let cache = ImageRefCache::new(IMAGE_CACHE_MAX_BYTES);
        let loads = AtomicUsize::new(0);
        for data in &datas {
            let id = image_id_for(data);
            let got = cache
                .get_or_load(42, &id, || async {
                    loads.fetch_add(1, Ordering::SeqCst);
                    Ok(turns.clone())
                })
                .await
                .expect("image");
            assert_eq!(&got.data, data);
            assert_eq!(got.mime_type, "image/png");
        }
        assert_eq!(loads.load(Ordering::SeqCst), 1, "只解析一次会话");
    }

    #[tokio::test]
    async fn concurrent_misses_on_one_conversation_parse_once() {
        let (turns, datas) = seven_screenshots();
        let cache = Arc::new(ImageRefCache::new(IMAGE_CACHE_MAX_BYTES));
        let loads = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for data in datas.clone() {
            let (cache, loads, turns) = (cache.clone(), loads.clone(), turns.clone());
            tasks.push(tokio::spawn(async move {
                let id = image_id_for(&data);
                let got = cache
                    .get_or_load(7, &id, || async move {
                        loads.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        Ok(turns)
                    })
                    .await
                    .expect("image");
                assert_eq!(got.data, data);
            }));
        }
        for t in tasks {
            t.await.unwrap();
        }
        assert_eq!(loads.load(Ordering::SeqCst), 1, "并发的 7 个请求只解析一次");
    }

    #[tokio::test]
    async fn unknown_image_id_is_not_found() {
        let (turns, _) = seven_screenshots();
        let cache = ImageRefCache::new(IMAGE_CACHE_MAX_BYTES);
        let err = cache
            .get_or_load(1, "0123456789abcdef", || async { Ok(turns) })
            .await
            .expect_err("missing image");
        assert_eq!(err.code, crate::app_error::AppErrorCode::NotFound);
    }

    #[tokio::test]
    async fn cache_is_keyed_by_conversation() {
        let (turns, datas) = seven_screenshots();
        let cache = ImageRefCache::new(IMAGE_CACHE_MAX_BYTES);
        let id = image_id_for(&datas[0]);
        cache
            .get_or_load(1, &id, || async { Ok(turns.clone()) })
            .await
            .unwrap();
        // 别的会话里没有这张图：不能从会话 1 的缓存里拿。
        let err = cache
            .get_or_load(2, &id, || async { Ok(Vec::new()) })
            .await
            .expect_err("other conversation");
        assert_eq!(err.code, crate::app_error::AppErrorCode::NotFound);
    }

    #[test]
    fn lru_evicts_least_recently_used_by_bytes() {
        let mut lru = LruInner::default();
        let img = |n: usize| {
            Arc::new(ConversationImage {
                data: "A".repeat(n),
                mime_type: String::new(),
            })
        };
        lru.insert((1, "a".into()), img(40), 100);
        lru.insert((1, "b".into()), img(40), 100);
        // 用一下 a，b 就成了最久没用的。
        assert!(lru.get(&(1, "a".into())).is_some());
        lru.insert((1, "c".into()), img(40), 100);
        assert!(lru.get(&(1, "b".into())).is_none());
        assert!(lru.get(&(1, "a".into())).is_some());
        assert!(lru.get(&(1, "c".into())).is_some());
        assert_eq!(lru.bytes, 80);
        // 比整个限额还大的不放。
        lru.insert((1, "d".into()), img(101), 100);
        assert!(lru.get(&(1, "d".into())).is_none());
        assert_eq!(lru.bytes, 80);
    }
}
