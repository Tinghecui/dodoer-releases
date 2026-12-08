//! 用户排队消息（#2745）：智能体在忙时用户排着的消息，存在数据库
//! （`message_queue_item` 表），由服务端保存；前端只显示、编辑、删除、排序。
//!
//! 这里是存储和接口：列出、入队、删除、排序、重试，按条目 id 去重，上限，桌面端
//! 内联图片写成文件，删除条目 / 删除会话时一起删文件，队列一有变化就广播
//! [`MESSAGE_QUEUE_CHANGED_EVENT`]。回合结束时把队首发出去的那部分在后面另做。
//!
//! 条目 id 是客户端生成的 UUID，全局唯一：同一个 id 只有一行，入队对它是幂等的
//! （已有就返回现有那条）；已经发出去的行（`sent`）留 [`SENT_RETENTION_DAYS`] 天，
//! 这期间同一个 id 再入队不会再排、也不会再发。
//!
//! 和调度员的排队（`dispatch_send.rs` 的 `QueueBook`）是两个队列，互不相干。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::{DateTime, Duration, Utc};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, Set,
};
use serde::{Deserialize, Serialize};

use crate::acp::prompt_hydration::{file_uri_to_path, PROMPT_IMAGES_MAX_ENCODED_BYTES};
use crate::acp::types::PromptInputBlock;
use crate::app_error::AppCommandError;
use crate::db::entities::conversation;
use crate::db::entities::message_queue_item::{self, MessageQueueStatus};
use crate::web::event_bridge::{emit_event, EventEmitter};
use crate::web::handlers::files::UPLOAD_MAX_BYTES;

/// 一个会话的排队消息变了。带 [`MessageQueueChange`]：会话 id 和这个会话现在的
/// 队列（排队中、正在发、失败的，按顺序）。
pub const MESSAGE_QUEUE_CHANGED_EVENT: &str = "message-queue://changed";

/// 每个会话排队中加失败（加正在发）的最多条数，和前端原来存 sessionStorage 时一样。
pub const MAX_ITEMS_PER_CONVERSATION: usize = 50;
/// 一条消息的文字合计最多多少字符，和前端原来的存储上限一样。
pub const MAX_TEXT_CHARS: usize = 512 * 1024;
/// 单个附件最多多少字节，和上传接口的上限一样。
pub const MAX_ATTACHMENT_BYTES: u64 = UPLOAD_MAX_BYTES;
/// 一个会话队列里的附件合计最多多少字节。
pub const MAX_CONVERSATION_ATTACHMENT_BYTES: u64 = 200 * 1024 * 1024;
/// 网页端入队路由的请求体上限。网页端的图片照旧先走 `/upload_attachment`、只带
/// 文件引用，不内联，所以 4 MiB 够放 512K 字符的文字和 JSON。
pub const ENQUEUE_BODY_LIMIT_BYTES: usize = 4 * 1024 * 1024;
/// 已发的行留多少天给去重用，服务启动时清掉更早的。
pub const SENT_RETENTION_DAYS: i64 = 7;
/// 上传目录下放排队图片的子目录：`<uploads_root>/message-queue/<会话 id>/<条目 id>/`。
pub const QUEUE_UPLOADS_DIR: &str = "message-queue";
/// 服务重启时「正在发」的那条读回来标成失败用的种类和原因。
pub const RESTART_FAILURE_KIND: &str = "send_failed";
pub const RESTART_FAILURE_MESSAGE: &str =
    "服务重启时这条正在发出，不确定智能体收到没有，请确认后再点重试。";

/// 改队列（入队、删除、排序、重试）的操作一个一个来：条数上限、位置都是先读再写，
/// 两个请求同时来会一起越过上限或拿到同一个位置。
static QUEUE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 列表和事件里的一条排队消息。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedUserMessage {
    pub id: String,
    pub conversation_id: i32,
    pub blocks: Vec<PromptInputBlock>,
    pub mode_id: Option<String>,
    pub status: MessageQueueStatus,
    pub failure_kind: Option<String>,
    pub failure_message: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// [`MESSAGE_QUEUE_CHANGED_EVENT`] 带的内容。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageQueueChange {
    pub conversation_id: i32,
    pub items: Vec<QueuedUserMessage>,
}

/// 新的一条放在哪：队尾（平常），还是队首（编辑队首后放回去）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnqueuePlacement {
    #[default]
    Tail,
    Head,
}

/// 入队的参数。网页端路由和桌面端命令共用。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueMessageParams {
    pub conversation_id: i32,
    /// 客户端生成的条目 id（UUID）。
    pub id: String,
    pub blocks: Vec<PromptInputBlock>,
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub placement: EnqueuePlacement,
}

fn db_err(e: sea_orm::DbErr) -> AppCommandError {
    AppCommandError::database_error("排队消息读写数据库失败").with_detail(e.to_string())
}

fn to_message(row: message_queue_item::Model) -> QueuedUserMessage {
    let blocks = serde_json::from_str(&row.content).unwrap_or_else(|e| {
        tracing::warn!("[message-queue] item {} content unreadable: {e}", row.id);
        Vec::new()
    });
    QueuedUserMessage {
        id: row.id,
        conversation_id: row.conversation_id,
        blocks,
        mode_id: row.mode_id,
        status: row.status,
        failure_kind: row.failure_kind,
        failure_message: row.failure_message,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}

/// 一个会话所有还在的行（不含已发），按顺序。
async fn active_rows(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Vec<message_queue_item::Model>, AppCommandError> {
    message_queue_item::Entity::find()
        .filter(message_queue_item::Column::ConversationId.eq(conversation_id))
        .filter(message_queue_item::Column::Status.ne(MessageQueueStatus::Sent))
        .order_by_asc(message_queue_item::Column::Position)
        .order_by_asc(message_queue_item::Column::CreatedAt)
        .all(conn)
        .await
        .map_err(db_err)
}

/// 列出：一个会话排队中、正在发、失败的条目，按顺序。
pub async fn list_message_queue_core(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Vec<QueuedUserMessage>, AppCommandError> {
    Ok(active_rows(conn, conversation_id)
        .await?
        .into_iter()
        .map(to_message)
        .collect())
}

/// 告诉所有窗口：这个会话的队列现在是这样。
pub async fn announce_message_queue(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    conversation_id: i32,
) {
    match list_message_queue_core(conn, conversation_id).await {
        Ok(items) => emit_event(
            emitter,
            MESSAGE_QUEUE_CHANGED_EVENT,
            MessageQueueChange {
                conversation_id,
                items,
            },
        ),
        Err(e) => tracing::warn!(
            "[message-queue] could not list conversation {conversation_id} for broadcast: {e}"
        ),
    }
}

/// 条目 id 会拿来当目录名，只收 UUID 这类字符。
fn validate_item_id(id: &str) -> Result<(), AppCommandError> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(AppCommandError::invalid_input(
            "排队消息的 id 不对：只能是 1 到 64 个字母、数字、横线或下划线。",
        ))
    }
}

fn conversation_queue_dir(uploads_root: &Path, conversation_id: i32) -> PathBuf {
    uploads_root
        .join(QUEUE_UPLOADS_DIR)
        .join(conversation_id.to_string())
}

fn item_dir(uploads_root: &Path, conversation_id: i32, item_id: &str) -> PathBuf {
    conversation_queue_dir(uploads_root, conversation_id).join(item_id)
}

/// 删掉一条排队消息的图片目录（桌面端内联图片写成的文件）。没有就算了。
pub async fn remove_item_files(uploads_root: &Path, conversation_id: i32, item_id: &str) {
    if validate_item_id(item_id).is_err() {
        return;
    }
    let dir = item_dir(uploads_root, conversation_id, item_id);
    if let Err(e) = tokio::fs::remove_dir_all(&dir).await {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!("[message-queue] could not remove {}: {e}", dir.display());
        }
    }
}

/// 本地路径转成 `prompt_hydration` 认的 `file://` 引用（和前端 `buildFileUri` 同样的形状）。
fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    // Windows 规范化路径的 `\\?\` 前缀不是路径的一部分。
    let raw = raw.strip_prefix("//?/").unwrap_or(&raw);
    let encoded: Vec<String> = raw
        .split('/')
        .map(|seg| {
            let bytes = seg.as_bytes();
            let is_drive = bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
            if is_drive {
                seg.to_string()
            } else {
                urlencoding::encode(seg).into_owned()
            }
        })
        .collect();
    let joined = encoded.join("/");
    if joined.starts_with('/') {
        format!("file://{joined}")
    } else {
        format!("file:///{joined}")
    }
}

fn base64_len(n: u64) -> u64 {
    n.div_ceil(3) * 4
}

/// 内联的 base64 解码后大约多少字节（不解码，只按长度算）。
fn decoded_len(b64: &str) -> u64 {
    let len = b64.len() as u64;
    let pad = b64.bytes().rev().take_while(|b| *b == b'=').count() as u64;
    (len / 4 * 3).saturating_sub(pad)
}

/// 一个块里的附件：已经是文件引用的给出路径，内联的给出 base64 原文。
enum Attachment<'a> {
    File(PathBuf),
    Inline(&'a str),
}

fn block_attachment(block: &PromptInputBlock) -> Option<(Attachment<'_>, bool)> {
    match block {
        PromptInputBlock::Image { data, uri, .. } => {
            if data.is_empty() {
                let path = uri.as_deref().and_then(file_uri_to_path)?;
                Some((Attachment::File(path), true))
            } else {
                Some((Attachment::Inline(data), true))
            }
        }
        PromptInputBlock::Resource {
            uri,
            mime_type,
            blob: Some(blob),
            ..
        } => {
            let is_image = mime_type
                .as_deref()
                .is_some_and(|m| m.starts_with("image/"));
            if blob.is_empty() {
                if !is_image {
                    return None;
                }
                let path = file_uri_to_path(uri)?;
                Some((Attachment::File(path), true))
            } else {
                Some((Attachment::Inline(blob), is_image))
            }
        }
        _ => None,
    }
}

/// 一条消息的附件占多少字节（原始字节，不是 base64）。引用的文件找不到算 0：
/// 发送时会以「附件文件找不到」失败，入队时不拦。
async fn attachment_bytes(blocks: &[PromptInputBlock]) -> u64 {
    let mut total = 0u64;
    for block in blocks {
        match block_attachment(block) {
            Some((Attachment::File(path), _)) => {
                if let Ok(meta) = tokio::fs::metadata(&path).await {
                    total = total.saturating_add(meta.len());
                }
            }
            Some((Attachment::Inline(b64), _)) => total = total.saturating_add(decoded_len(b64)),
            None => {}
        }
    }
    total
}

fn text_chars(blocks: &[PromptInputBlock]) -> usize {
    blocks
        .iter()
        .map(|block| match block {
            PromptInputBlock::Text { text } => text.chars().count(),
            PromptInputBlock::Resource {
                text: Some(text), ..
            } => text.chars().count(),
            _ => 0,
        })
        .sum()
}

fn mib(bytes: u64) -> u64 {
    bytes / (1024 * 1024)
}

/// 查一条新消息有没有越过上限（不含会话合计），返回它的附件字节数。
async fn check_item_limits(blocks: &[PromptInputBlock]) -> Result<u64, AppCommandError> {
    if blocks.is_empty() {
        return Err(AppCommandError::invalid_input("排队消息是空的。"));
    }
    let chars = text_chars(blocks);
    if chars > MAX_TEXT_CHARS {
        return Err(AppCommandError::invalid_input(format!(
            "这条消息的文字太长（{chars} 个字符），排队消息最多 {MAX_TEXT_CHARS} 个字符。"
        )));
    }
    let mut image_encoded = 0u64;
    let mut total = 0u64;
    for block in blocks {
        let Some((attachment, is_image)) = block_attachment(block) else {
            continue;
        };
        let size = match attachment {
            Attachment::File(path) => match tokio::fs::metadata(&path).await {
                Ok(meta) => meta.len(),
                Err(_) => 0,
            },
            Attachment::Inline(b64) => decoded_len(b64),
        };
        if size > MAX_ATTACHMENT_BYTES {
            return Err(AppCommandError::invalid_input(format!(
                "有一个附件太大（{} MiB），排队消息的单个附件最多 {} MiB。",
                mib(size),
                mib(MAX_ATTACHMENT_BYTES)
            )));
        }
        if is_image {
            image_encoded = image_encoded.saturating_add(base64_len(size));
        }
        total = total.saturating_add(size);
    }
    if image_encoded > PROMPT_IMAGES_MAX_ENCODED_BYTES {
        return Err(AppCommandError::invalid_input(format!(
            "这条消息的图片合计太大（编码后 {} MiB），一条消息的图片最多 {} MiB。",
            mib(image_encoded),
            mib(PROMPT_IMAGES_MAX_ENCODED_BYTES)
        )));
    }
    Ok(total)
}

fn image_extension(mime: Option<&str>) -> &'static str {
    match mime {
        Some("image/png") => "png",
        Some("image/jpeg") | Some("image/jpg") => "jpg",
        Some("image/gif") => "gif",
        Some("image/webp") => "webp",
        _ => "bin",
    }
}

/// 把内联的图片字节写成文件，块里换成空的数据加 `file://` 引用（发送时由
/// `prompt_hydration` 读回）。文件名用序号，不用客户端给的名字；写过文件返回 true。
async fn externalize_inline_images(
    blocks: &mut [PromptInputBlock],
    dir: &Path,
) -> Result<bool, AppCommandError> {
    let mut wrote = false;
    for (index, block) in blocks.iter_mut().enumerate() {
        let (payload, mime) = match block {
            PromptInputBlock::Image {
                data, mime_type, ..
            } if !data.is_empty() => (data, Some(mime_type.as_str())),
            PromptInputBlock::Resource {
                blob: Some(blob),
                mime_type: Some(mime),
                ..
            } if !blob.is_empty() && mime.starts_with("image/") => (blob, Some(mime.as_str())),
            _ => continue,
        };
        let bytes = BASE64.decode(payload.as_bytes()).map_err(|_| {
            AppCommandError::invalid_input("这条消息里的图片数据不完整，没法排队。")
        })?;
        if !wrote {
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(AppCommandError::io)?;
            wrote = true;
        }
        let path = dir.join(format!("{index}.{}", image_extension(mime)));
        tokio::fs::write(&path, &bytes)
            .await
            .map_err(AppCommandError::io)?;
        let uri = path_to_file_uri(&path);
        match block {
            PromptInputBlock::Image { data, uri: u, .. } => {
                data.clear();
                *u = Some(uri);
            }
            PromptInputBlock::Resource { blob, uri: u, .. } => {
                *blob = Some(String::new());
                *u = uri;
            }
            _ => unreachable!("only image blocks reach here"),
        }
    }
    Ok(wrote)
}

/// 入队：同一个 id 已经有了（排着、失败、甚至已经发过）就原样返回那条，不再排、
/// 不再发、不报错。超过任何一项上限返回带中文原因的错误，队列不变。
pub async fn enqueue_message_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    uploads_root: &Path,
    params: EnqueueMessageParams,
) -> Result<QueuedUserMessage, AppCommandError> {
    validate_item_id(&params.id)?;
    let _guard = QUEUE_LOCK.lock().await;

    if let Some(existing) = message_queue_item::Entity::find_by_id(params.id.clone())
        .one(conn)
        .await
        .map_err(db_err)?
    {
        return Ok(to_message(existing));
    }

    let conversation_id = params.conversation_id;
    let alive = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await
        .map_err(db_err)?
        .is_some_and(|c| c.deleted_at.is_none());
    if !alive {
        return Err(AppCommandError::not_found(
            "这个会话不存在或已经删除，消息没法排队。",
        ));
    }

    let rows = active_rows(conn, conversation_id).await?;
    if rows.len() >= MAX_ITEMS_PER_CONVERSATION {
        return Err(AppCommandError::invalid_input(format!(
            "这个会话已经排了 {} 条消息，最多 {MAX_ITEMS_PER_CONVERSATION} 条，等前面的发出去再排。",
            rows.len()
        )));
    }

    let mut blocks = params.blocks;
    let new_bytes = check_item_limits(&blocks).await?;
    let mut queued_bytes = 0u64;
    for row in &rows {
        let existing: Vec<PromptInputBlock> =
            serde_json::from_str(&row.content).unwrap_or_default();
        queued_bytes = queued_bytes.saturating_add(attachment_bytes(&existing).await);
    }
    if queued_bytes.saturating_add(new_bytes) > MAX_CONVERSATION_ATTACHMENT_BYTES {
        return Err(AppCommandError::invalid_input(format!(
            "这个会话排队消息的附件合计会超过 {} MiB（已经排了 {} MiB），等前面的发出去再排。",
            mib(MAX_CONVERSATION_ATTACHMENT_BYTES),
            mib(queued_bytes)
        )));
    }

    let dir = item_dir(uploads_root, conversation_id, &params.id);
    let wrote_files = match externalize_inline_images(&mut blocks, &dir).await {
        Ok(wrote) => wrote,
        Err(e) => {
            remove_item_files(uploads_root, conversation_id, &params.id).await;
            return Err(e);
        }
    };
    let content = serde_json::to_string(&blocks)
        .map_err(|e| AppCommandError::invalid_input(format!("排队消息的内容写不进去：{e}")))?;

    let position = match params.placement {
        EnqueuePlacement::Tail => rows.iter().map(|r| r.position).max().map_or(0, |p| p + 1),
        EnqueuePlacement::Head => rows.iter().map(|r| r.position).min().map_or(0, |p| p - 1),
    };
    let now = Utc::now();
    let inserted = message_queue_item::ActiveModel {
        id: Set(params.id.clone()),
        conversation_id: Set(conversation_id),
        position: Set(position),
        content: Set(content),
        mode_id: Set(params.mode_id),
        status: Set(MessageQueueStatus::Queued),
        failure_kind: Set(None),
        failure_message: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
    }
    .insert(conn)
    .await;
    let row = match inserted {
        Ok(row) => row,
        Err(e) => {
            if wrote_files {
                remove_item_files(uploads_root, conversation_id, &params.id).await;
            }
            return Err(db_err(e));
        }
    };
    drop(_guard);
    announce_message_queue(conn, emitter, conversation_id).await;
    Ok(to_message(row))
}

/// 删除一条排队中或失败的消息（连同它的图片文件）。正在发、已经发出、不认识的
/// 返回 `false`。
pub async fn delete_message_queue_item_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    uploads_root: &Path,
    id: &str,
) -> Result<bool, AppCommandError> {
    let guard = QUEUE_LOCK.lock().await;
    let Some(row) = message_queue_item::Entity::find_by_id(id.to_string())
        .one(conn)
        .await
        .map_err(db_err)?
    else {
        return Ok(false);
    };
    if !matches!(
        row.status,
        MessageQueueStatus::Queued | MessageQueueStatus::Failed
    ) {
        return Ok(false);
    }
    message_queue_item::Entity::delete_by_id(row.id.clone())
        .exec(conn)
        .await
        .map_err(db_err)?;
    // 图片目录在持锁时删：编辑队首是「删除 + 同一个 id 放回」，放锁后再删的话，
    // 可能把放回时刚写进同一个目录的图片删掉。
    remove_item_files(uploads_root, row.conversation_id, &row.id).await;
    drop(guard);
    announce_message_queue(conn, emitter, row.conversation_id).await;
    Ok(true)
}

/// 排序：按 `ids` 给的顺序重排这个会话的队列。不在这个会话队列里的 id 不管；
/// 队列里有、`ids` 里没给的，按原来的先后接在后面。返回排好的队列。
pub async fn reorder_message_queue_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    conversation_id: i32,
    ids: Vec<String>,
) -> Result<Vec<QueuedUserMessage>, AppCommandError> {
    let guard = QUEUE_LOCK.lock().await;
    let rows = active_rows(conn, conversation_id).await?;
    let rank: HashMap<&str, usize> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();
    let mut ordered: Vec<(usize, usize, message_queue_item::Model)> = rows
        .into_iter()
        .enumerate()
        .map(|(old, row)| {
            let key = rank.get(row.id.as_str()).copied().unwrap_or(usize::MAX);
            (key, old, row)
        })
        .collect();
    ordered.sort_by_key(|(key, old, _)| (*key, *old));
    let mut changed = false;
    for (position, (_, _, row)) in ordered.into_iter().enumerate() {
        let position = position as i32;
        if row.position == position {
            continue;
        }
        changed = true;
        let mut active: message_queue_item::ActiveModel = row.into();
        active.position = Set(position);
        active.updated_at = Set(Utc::now());
        active.update(conn).await.map_err(db_err)?;
    }
    drop(guard);
    if changed {
        announce_message_queue(conn, emitter, conversation_id).await;
    }
    list_message_queue_core(conn, conversation_id).await
}

/// 重试：失败的那条改回排队中（清掉失败原因）。不是失败状态的返回 `false`。
pub async fn retry_message_queue_item_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    id: &str,
) -> Result<bool, AppCommandError> {
    let guard = QUEUE_LOCK.lock().await;
    let Some(row) = message_queue_item::Entity::find_by_id(id.to_string())
        .one(conn)
        .await
        .map_err(db_err)?
    else {
        return Ok(false);
    };
    if row.status != MessageQueueStatus::Failed {
        return Ok(false);
    }
    let conversation_id = row.conversation_id;
    let mut active: message_queue_item::ActiveModel = row.into();
    active.status = Set(MessageQueueStatus::Queued);
    active.failure_kind = Set(None);
    active.failure_message = Set(None);
    active.updated_at = Set(Utc::now());
    active.update(conn).await.map_err(db_err)?;
    drop(guard);
    announce_message_queue(conn, emitter, conversation_id).await;
    Ok(true)
}

/// 会话删除时调：这个会话的排队消息（含已发的去重记录）和图片文件一起删掉。
/// 尽力而为，失败只记日志。
pub async fn forget_conversation_queue(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    uploads_root: &Path,
    conversation_id: i32,
) {
    // 和删除条目一样，图片目录在持锁时删，免得删掉并发入队刚写进去的文件。
    let deleted = {
        let _guard = QUEUE_LOCK.lock().await;
        let deleted = message_queue_item::Entity::delete_many()
            .filter(message_queue_item::Column::ConversationId.eq(conversation_id))
            .exec(conn)
            .await;
        let dir = conversation_queue_dir(uploads_root, conversation_id);
        if let Err(e) = tokio::fs::remove_dir_all(&dir).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("[message-queue] could not remove {}: {e}", dir.display());
            }
        }
        deleted
    };
    match deleted {
        Ok(res) if res.rows_affected > 0 => {
            announce_message_queue(conn, emitter, conversation_id).await
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(
            "[message-queue] could not clear queue of deleted conversation {conversation_id}: {e}"
        ),
    }
}

/// 服务启动时调：上次没来得及发完的「正在发」读回来标成失败（不知道智能体收到
/// 没有，不自动重发，等用户看一眼再点重试）；清掉 [`SENT_RETENTION_DAYS`] 天前
/// 已发的行。返回 (标成失败的条数, 清掉的条数)。
pub async fn recover_message_queue_on_startup(
    conn: &DatabaseConnection,
    uploads_root: &Path,
) -> Result<(u64, u64), AppCommandError> {
    let _guard = QUEUE_LOCK.lock().await;
    let interrupted = message_queue_item::Entity::find()
        .filter(message_queue_item::Column::Status.eq(MessageQueueStatus::Sending))
        .all(conn)
        .await
        .map_err(db_err)?;
    let now = Utc::now();
    let failed = interrupted.len() as u64;
    for row in interrupted {
        let mut active: message_queue_item::ActiveModel = row.into();
        active.status = Set(MessageQueueStatus::Failed);
        active.failure_kind = Set(Some(RESTART_FAILURE_KIND.to_string()));
        active.failure_message = Set(Some(RESTART_FAILURE_MESSAGE.to_string()));
        active.updated_at = Set(now);
        active.update(conn).await.map_err(db_err)?;
    }

    let expired = message_queue_item::Entity::find()
        .filter(message_queue_item::Column::Status.eq(MessageQueueStatus::Sent))
        .filter(message_queue_item::Column::UpdatedAt.lt(now - Duration::days(SENT_RETENTION_DAYS)))
        .all(conn)
        .await
        .map_err(db_err)?;
    let purged = expired.len() as u64;
    for row in expired {
        message_queue_item::Entity::delete_by_id(row.id.clone())
            .exec(conn)
            .await
            .map_err(db_err)?;
        remove_item_files(uploads_root, row.conversation_id, &row.id).await;
    }
    Ok((failed, purged))
}

// -------- 桌面端 Tauri 命令 --------------------------------------------------

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_message_queue(
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: i32,
) -> Result<Vec<QueuedUserMessage>, AppCommandError> {
    list_message_queue_core(&db.conn, conversation_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn enqueue_message_queue_item(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: i32,
    id: String,
    blocks: Vec<PromptInputBlock>,
    mode_id: Option<String>,
    placement: Option<EnqueuePlacement>,
) -> Result<QueuedUserMessage, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    enqueue_message_core(
        &db.conn,
        &emitter,
        &crate::paths::codeg_uploads_root(),
        EnqueueMessageParams {
            conversation_id,
            id,
            blocks,
            mode_id,
            placement: placement.unwrap_or_default(),
        },
    )
    .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn delete_message_queue_item(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    id: String,
) -> Result<bool, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    delete_message_queue_item_core(&db.conn, &emitter, &crate::paths::codeg_uploads_root(), &id)
        .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn reorder_message_queue(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: i32,
    ids: Vec<String>,
) -> Result<Vec<QueuedUserMessage>, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    reorder_message_queue_core(&db.conn, &emitter, conversation_id, ids).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn retry_message_queue_item(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    id: String,
) -> Result<bool, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    retry_message_queue_item_core(&db.conn, &emitter, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{
        fresh_disk_db, fresh_in_memory_db, seed_conversation, seed_folder,
    };
    use crate::db::AppDatabase;
    use crate::models::agent::AgentType;
    use crate::web::event_bridge::WebEventBroadcaster;
    use std::sync::Arc;

    async fn setup(db: &AppDatabase) -> i32 {
        let folder = seed_folder(db, "/tmp/codeg-message-queue-test").await;
        seed_conversation(db, folder, AgentType::Codex).await
    }

    fn text(t: &str) -> Vec<PromptInputBlock> {
        vec![PromptInputBlock::Text {
            text: t.to_string(),
        }]
    }

    fn params(
        conversation_id: i32,
        id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> EnqueueMessageParams {
        EnqueueMessageParams {
            conversation_id,
            id: id.to_string(),
            blocks,
            mode_id: None,
            placement: EnqueuePlacement::Tail,
        }
    }

    fn ids(items: &[QueuedUserMessage]) -> Vec<&str> {
        items.iter().map(|i| i.id.as_str()).collect()
    }

    fn inline_image(raw_len: usize) -> PromptInputBlock {
        PromptInputBlock::Image {
            data: BASE64.encode(vec![7u8; raw_len]),
            mime_type: "image/png".to_string(),
            uri: Some("clipboard://shot-1".to_string()),
        }
    }

    /// 已有一条的 id 再入队：不报错、返回原来那条，队列里还是一条。
    #[tokio::test]
    async fn enqueue_same_id_twice_keeps_one_item() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let first = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "item-1", text("first")),
        )
        .await
        .expect("first enqueue");
        let again = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "item-1", text("changed")),
        )
        .await
        .expect("same id again is not an error");
        assert_eq!(again, first, "the existing item comes back unchanged");
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["item-1"]);
        assert_eq!(list[0].blocks, text("first"));
        assert_eq!(list[0].status, MessageQueueStatus::Queued);
    }

    /// 已经发出去的 id 再入队：不再排（列表里没有它），返回的是已发的那条。
    #[tokio::test]
    async fn enqueue_already_sent_id_is_not_queued_again() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "sent-1", text("hello")),
        )
        .await
        .unwrap();
        let row = message_queue_item::Entity::find_by_id("sent-1".to_string())
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut active: message_queue_item::ActiveModel = row.into();
        active.status = Set(MessageQueueStatus::Sent);
        active.update(&db.conn).await.unwrap();

        let again = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "sent-1", text("hello")),
        )
        .await
        .expect("re-enqueue of a sent id is not an error");
        assert_eq!(again.status, MessageQueueStatus::Sent);
        assert!(list_message_queue_core(&db.conn, conv)
            .await
            .unwrap()
            .is_empty());
    }

    /// 队尾、队首、排序、删除、重试都按说的那样改队列。
    #[tokio::test]
    async fn placement_reorder_delete_and_retry() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let e = EventEmitter::Noop;
        for id in ["a", "b", "c"] {
            enqueue_message_core(&db.conn, &e, root.path(), params(conv, id, text(id)))
                .await
                .unwrap();
        }
        let mut head = params(conv, "h", text("edited head"));
        head.placement = EnqueuePlacement::Head;
        head.mode_id = Some("plan".to_string());
        enqueue_message_core(&db.conn, &e, root.path(), head)
            .await
            .unwrap();
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["h", "a", "b", "c"]);
        assert_eq!(list[0].mode_id.as_deref(), Some("plan"));

        let list = reorder_message_queue_core(&db.conn, &e, conv, vec!["c".into(), "a".into()])
            .await
            .unwrap();
        assert_eq!(
            ids(&list),
            ["c", "a", "h", "b"],
            "unlisted items keep their order after"
        );

        assert!(
            delete_message_queue_item_core(&db.conn, &e, root.path(), "a")
                .await
                .unwrap()
        );
        assert!(
            !delete_message_queue_item_core(&db.conn, &e, root.path(), "nope")
                .await
                .unwrap()
        );
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["c", "h", "b"]);

        // 只有失败的能重试。
        assert!(!retry_message_queue_item_core(&db.conn, &e, "c")
            .await
            .unwrap());
        let row = message_queue_item::Entity::find_by_id("c".to_string())
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut active: message_queue_item::ActiveModel = row.into();
        active.status = Set(MessageQueueStatus::Failed);
        active.failure_kind = Set(Some("auth".into()));
        active.failure_message = Set(Some("没有登录".into()));
        active.update(&db.conn).await.unwrap();
        assert!(retry_message_queue_item_core(&db.conn, &e, "c")
            .await
            .unwrap());
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(list[0].status, MessageQueueStatus::Queued);
        assert_eq!(list[0].failure_kind, None);
        assert_eq!(list[0].failure_message, None);
    }

    /// 第 51 条：返回中文原因，队列不变。
    #[tokio::test]
    async fn enqueue_over_item_cap_is_refused() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        for n in 0..MAX_ITEMS_PER_CONVERSATION {
            enqueue_message_core(
                &db.conn,
                &EventEmitter::Noop,
                root.path(),
                params(conv, &format!("i{n}"), text("x")),
            )
            .await
            .unwrap();
        }
        let err = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "one-too-many", text("x")),
        )
        .await
        .expect_err("the 51st item is refused");
        assert!(err.message.contains("最多 50 条"), "{}", err.message);
        assert_eq!(
            list_message_queue_core(&db.conn, conv).await.unwrap().len(),
            MAX_ITEMS_PER_CONVERSATION
        );
    }

    /// 文字太长、单个附件太大、一条的图片合计太大：都拒绝，队列不变、没留下文件。
    #[tokio::test]
    async fn enqueue_over_size_caps_is_refused() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let e = EventEmitter::Noop;

        let long = "字".repeat(MAX_TEXT_CHARS + 1);
        let err =
            enqueue_message_core(&db.conn, &e, root.path(), params(conv, "long", text(&long)))
                .await
                .expect_err("text over the cap");
        assert!(err.message.contains("文字太长"), "{}", err.message);

        let big = vec![inline_image(MAX_ATTACHMENT_BYTES as usize + 1)];
        let err = enqueue_message_core(&db.conn, &e, root.path(), params(conv, "big", big))
            .await
            .expect_err("attachment over the cap");
        assert!(err.message.contains("附件太大"), "{}", err.message);

        // 两张 12 MiB：单个没超，编码后合计 32 MiB 超过 30 MiB。
        let two = vec![
            inline_image(12 * 1024 * 1024),
            inline_image(12 * 1024 * 1024),
        ];
        let err = enqueue_message_core(&db.conn, &e, root.path(), params(conv, "two", two))
            .await
            .expect_err("images over the per-message cap");
        assert!(err.message.contains("图片合计太大"), "{}", err.message);

        assert!(list_message_queue_core(&db.conn, conv)
            .await
            .unwrap()
            .is_empty());
        assert!(
            !root.path().join(QUEUE_UPLOADS_DIR).exists(),
            "no files left"
        );
    }

    /// 一个会话队列里的附件合计不能超过 200 MiB。
    #[tokio::test]
    async fn enqueue_over_conversation_attachment_cap_is_refused() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        // 引用上传目录里的文件（网页端的形状）：10 个 20 MiB 的文件 = 200 MiB。
        let uploads = root.path().join("u");
        std::fs::create_dir_all(&uploads).unwrap();
        let file = std::fs::File::create(uploads.join("big.png")).unwrap();
        file.set_len(MAX_ATTACHMENT_BYTES).unwrap();
        let marker = || PromptInputBlock::Image {
            data: String::new(),
            mime_type: "image/png".into(),
            uri: Some(path_to_file_uri(&uploads.join("big.png"))),
        };
        for n in 0..10 {
            enqueue_message_core(
                &db.conn,
                &EventEmitter::Noop,
                root.path(),
                params(conv, &format!("f{n}"), vec![marker()]),
            )
            .await
            .expect("up to 200 MiB is fine");
        }
        let err = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "f10", vec![marker()]),
        )
        .await
        .expect_err("over 200 MiB for the conversation");
        assert!(err.message.contains("200 MiB"), "{}", err.message);
        assert_eq!(
            list_message_queue_core(&db.conn, conv).await.unwrap().len(),
            10
        );
    }

    /// 桌面端内联的图片：写成上传目录下的文件，队列里只存 `file://` 引用，发送时
    /// `prompt_hydration` 能原样读回；删掉这条时文件跟着删。
    #[tokio::test]
    async fn inline_image_is_stored_as_file_and_removed_on_delete() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let original = inline_image(1000);
        let blocks = vec![
            PromptInputBlock::Text {
                text: "看图".into(),
            },
            original.clone(),
        ];
        let item = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "img-1", blocks),
        )
        .await
        .unwrap();
        let PromptInputBlock::Image { data, uri, .. } = &item.blocks[1] else {
            panic!("image block expected");
        };
        assert!(data.is_empty(), "bytes are not kept in the queue");
        let uri = uri.clone().expect("file reference");
        assert!(uri.starts_with("file://"), "{uri}");
        let dir = item_dir(root.path(), conv, "img-1");
        assert!(dir.is_dir());

        let stored = message_queue_item::Entity::find_by_id("img-1".to_string())
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert!(!stored.content.contains(&BASE64.encode(vec![7u8; 1000])));

        let mut hydrated = item.blocks.clone();
        crate::acp::prompt_hydration::hydrate_prompt_blocks(&mut hydrated, root.path())
            .await
            .expect("hydration reads the file back");
        let (PromptInputBlock::Image { data: got, .. }, PromptInputBlock::Image { data: want, .. }) =
            (&hydrated[1], &original)
        else {
            panic!("image blocks expected");
        };
        assert_eq!(got, want);

        assert!(delete_message_queue_item_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            "img-1"
        )
        .await
        .unwrap());
        assert!(!dir.exists(), "files go with the item");
    }

    /// 会话删除：这个会话的队列和图片文件一起删掉，别的会话不动。
    #[tokio::test]
    async fn forgetting_conversation_removes_queue_and_files() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-message-queue-forget").await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        let other = seed_conversation(&db, folder, AgentType::Codex).await;
        let root = tempfile::tempdir().unwrap();
        let e = EventEmitter::Noop;
        enqueue_message_core(
            &db.conn,
            &e,
            root.path(),
            params(conv, "x1", vec![inline_image(10)]),
        )
        .await
        .unwrap();
        enqueue_message_core(
            &db.conn,
            &e,
            root.path(),
            params(other, "y1", vec![inline_image(10)]),
        )
        .await
        .unwrap();

        forget_conversation_queue(&db.conn, &e, root.path(), conv).await;

        assert!(list_message_queue_core(&db.conn, conv)
            .await
            .unwrap()
            .is_empty());
        assert!(!conversation_queue_dir(root.path(), conv).exists());
        assert_eq!(
            ids(&list_message_queue_core(&db.conn, other).await.unwrap()),
            ["y1"]
        );
        assert!(item_dir(root.path(), other, "y1").is_dir());
    }

    /// 删除会话的总入口也清掉这个会话的队列。
    #[tokio::test]
    async fn deleting_conversation_clears_its_queue() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "q1", text("hi")),
        )
        .await
        .unwrap();
        let manager = crate::acp::manager::ConnectionManager::new();
        crate::commands::conversations::delete_conversation_with_cleanup_core(
            &EventEmitter::Noop,
            &db.conn,
            &manager,
            conv,
        )
        .await
        .expect("delete");
        let left = message_queue_item::Entity::find()
            .filter(message_queue_item::Column::ConversationId.eq(conv))
            .all(&db.conn)
            .await
            .unwrap();
        assert!(left.is_empty(), "queue rows go with the conversation");
    }

    /// 已删除的会话不能排。
    #[tokio::test]
    async fn enqueue_on_deleted_conversation_is_refused() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        crate::commands::conversations::delete_conversation_core(&db.conn, conv)
            .await
            .unwrap();
        let err = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "late", text("hi")),
        )
        .await
        .expect_err("deleted conversation");
        assert!(err.message.contains("不存在或已经删除"), "{}", err.message);
    }

    /// id 会当目录名，路径分隔符之类一律拒绝。
    #[tokio::test]
    async fn enqueue_rejects_unsafe_ids() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        for bad in ["", "../x", "a/b", "a b", &"x".repeat(65)] {
            let err = enqueue_message_core(
                &db.conn,
                &EventEmitter::Noop,
                root.path(),
                params(conv, bad, text("hi")),
            )
            .await
            .expect_err("unsafe id");
            assert!(err.message.contains("id 不对"), "{bad}: {}", err.message);
        }
    }

    /// 队列每次变化都广播这个会话现在的队列。
    #[tokio::test]
    async fn every_change_broadcasts_the_current_queue() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let e = EventEmitter::test_web_only(broadcaster.clone());

        let mut next = || {
            let evt = rx.try_recv().expect("a change event");
            assert_eq!(evt.channel, MESSAGE_QUEUE_CHANGED_EVENT);
            assert_eq!(evt.payload["conversationId"], conv);
            evt.payload["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| i["id"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };

        enqueue_message_core(&db.conn, &e, root.path(), params(conv, "a", text("a")))
            .await
            .unwrap();
        assert_eq!(next(), ["a"]);
        enqueue_message_core(&db.conn, &e, root.path(), params(conv, "b", text("b")))
            .await
            .unwrap();
        assert_eq!(next(), ["a", "b"]);
        reorder_message_queue_core(&db.conn, &e, conv, vec!["b".into(), "a".into()])
            .await
            .unwrap();
        assert_eq!(next(), ["b", "a"]);
        let row = message_queue_item::Entity::find_by_id("a".to_string())
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut active: message_queue_item::ActiveModel = row.into();
        active.status = Set(MessageQueueStatus::Failed);
        active.update(&db.conn).await.unwrap();
        retry_message_queue_item_core(&db.conn, &e, "a")
            .await
            .unwrap();
        assert_eq!(next(), ["b", "a"]);
        delete_message_queue_item_core(&db.conn, &e, root.path(), "b")
            .await
            .unwrap();
        assert_eq!(next(), ["a"]);
        forget_conversation_queue(&db.conn, &e, root.path(), conv).await;
        assert!(next().is_empty());
    }

    /// 重启：同一个库重新打开，队列按顺序读回；「正在发」的那条读回是失败、写明
    /// 原因；7 天前已发的行被清掉，新近已发的留着去重。
    #[tokio::test]
    async fn queue_survives_restart_and_sending_reads_back_failed() {
        let dir = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let conv;
        {
            let db = fresh_disk_db(dir.path()).await;
            conv = setup(&db).await;
            for id in ["first", "second", "in-flight", "old-sent", "new-sent"] {
                enqueue_message_core(
                    &db.conn,
                    &EventEmitter::Noop,
                    root.path(),
                    params(conv, id, text(id)),
                )
                .await
                .unwrap();
            }
            for (id, status, age_days) in [
                ("in-flight", MessageQueueStatus::Sending, 0),
                (
                    "old-sent",
                    MessageQueueStatus::Sent,
                    SENT_RETENTION_DAYS + 1,
                ),
                ("new-sent", MessageQueueStatus::Sent, 1),
            ] {
                let row = message_queue_item::Entity::find_by_id(id.to_string())
                    .one(&db.conn)
                    .await
                    .unwrap()
                    .unwrap();
                let mut active: message_queue_item::ActiveModel = row.into();
                active.status = Set(status);
                active.updated_at = Set(Utc::now() - Duration::days(age_days));
                active.update(&db.conn).await.unwrap();
            }
            db.conn.close().await.unwrap();
        }

        let db = fresh_disk_db(dir.path()).await;
        let (failed, purged) = recover_message_queue_on_startup(&db.conn, root.path())
            .await
            .unwrap();
        assert_eq!((failed, purged), (1, 1));
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["first", "second", "in-flight"]);
        assert_eq!(list[0].status, MessageQueueStatus::Queued);
        assert_eq!(list[1].status, MessageQueueStatus::Queued);
        assert_eq!(list[2].status, MessageQueueStatus::Failed);
        assert_eq!(
            list[2].failure_message.as_deref(),
            Some(RESTART_FAILURE_MESSAGE)
        );
        assert!(
            message_queue_item::Entity::find_by_id("old-sent".to_string())
                .one(&db.conn)
                .await
                .unwrap()
                .is_none()
        );
        let kept = enqueue_message_core(
            &db.conn,
            &EventEmitter::Noop,
            root.path(),
            params(conv, "new-sent", text("again")),
        )
        .await
        .unwrap();
        assert_eq!(
            kept.status,
            MessageQueueStatus::Sent,
            "still deduped after restart"
        );
    }

    #[test]
    fn file_uri_round_trips_through_hydration_decoder() {
        let path = Path::new("/tmp/codeg uploads/message-queue/7/abc#1/0.png");
        let uri = path_to_file_uri(path);
        assert_eq!(file_uri_to_path(&uri).as_deref(), Some(path));
    }
}
