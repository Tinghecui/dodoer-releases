//! 用户排队消息（#2745）：智能体在忙时用户排着的消息，存在数据库
//! （`message_queue_item` 表），由服务端保存；前端只显示、编辑、删除、排序。
//!
//! 这里是存储和接口：列出、入队、删除、排序、重试，按条目 id 去重，上限，桌面端
//! 内联图片写成文件，删除条目 / 删除会话时一起删文件，队列一有变化就广播
//! [`MESSAGE_QUEUE_CHANGED_EVENT`]；还有自动发送（[`UserQueuePump`]）：会话这一轮
//! 结束、不在等用户时，服务端按顺序把队首发出去。
//!
//! 条目 id 是客户端生成的 UUID，全局唯一：同一个 id 只有一行，入队对它是幂等的
//! （已有就返回现有那条）；已经发出去的行（`sent`）留 [`SENT_RETENTION_DAYS`] 天，
//! 这期间同一个 id 再入队不会再排、也不会再发。
//!
//! 和调度员的排队（`dispatch_send.rs` 的 `QueueBook`）是两个队列，互不相干。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration as StdDuration;

use async_trait::async_trait;
use tokio::sync::broadcast;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::{DateTime, Duration, Utc};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, Set,
};
use serde::{Deserialize, Serialize};

use crate::acp::error::AcpError;
use crate::acp::prompt_hydration::{file_uri_to_path, PROMPT_IMAGES_MAX_ENCODED_BYTES};
use crate::acp::types::PromptInputBlock;
use crate::app_error::AppCommandError;
use crate::commands::dispatch_send::{ManagerDriver, TargetNow};
use crate::db::entities::conversation;
use crate::db::entities::message_queue_item::{self, MessageQueueStatus};
use crate::db::service::conversation_service;
use crate::models::DbConversationSummary;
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
    /// 以失败入队（种类和原文）：升级前存在浏览器里的旧队列交过来时，原来就失败、
    /// 或者当时正在发、不确定发出去没有的那几条。给了就直接是失败，停在原位等用户
    /// 点重试，自动发送不发它。种类只认 `auth` / `turn_failed`，别的都按 `send_failed`。
    #[serde(default)]
    pub failure_kind: Option<String>,
    #[serde(default)]
    pub failure_message: Option<String>,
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
    // 队列变了（入队、重试、排序、删了失败的队首……）：叫醒这个会话的自动发送。
    if let Some(pump) = PUMP.get() {
        pump.kick(conversation_id);
    }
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
    let failure = params.failure_kind.map(|kind| {
        let kind = match kind.as_str() {
            AUTH_FAILURE_KIND | TURN_FAILURE_KIND => kind,
            _ => SEND_FAILURE_KIND.to_string(),
        };
        let message = params
            .failure_message
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| ENQUEUED_FAILED_MESSAGE.to_string());
        (kind, message)
    });
    let now = Utc::now();
    let inserted = message_queue_item::ActiveModel {
        id: Set(params.id.clone()),
        conversation_id: Set(conversation_id),
        position: Set(position),
        content: Set(content),
        mode_id: Set(params.mode_id),
        status: Set(if failure.is_some() {
            MessageQueueStatus::Failed
        } else {
            MessageQueueStatus::Queued
        }),
        failure_kind: Set(failure.as_ref().map(|(k, _)| k.clone())),
        failure_message: Set(failure.map(|(_, m)| m)),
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
    forget_editors(&row.id);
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
/// 没改完停着的那条也是这样「照原样发」。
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
    forget_editors(&row.id);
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

// -------- 编辑中的那条 ---------------------------------------------------------

/// 点「编辑」的那条留在队列里，标成失败、种类写这个：自动发送不发失败的，后面的
/// 也不越过它。原来就失败的写 `editing:<原来的种类>`，取消时好还原。
///
/// 不新加一个状态：旧版读到不认识的状态会报错，换回旧版后整个会话的队列都读不出；
/// 借用「失败」，旧版只是把它显示成一条发送失败，字还在、能重试。
pub const EDITING_FAILURE_KIND: &str = "editing";
const EDITING_FAILED_PREFIX: &str = "editing:";
/// 编辑中那条的原因，给不认识 [`EDITING_FAILURE_KIND`] 的旧页面看。
const EDITING_MESSAGE: &str = "这条还没改完，先不发。点重试会照原样发出去。";
/// 改着的那个页面这么久没人碰（不打字、不动鼠标、不触屏），就算走开了。页面关了、
/// 刷新了、断网了、合上电脑了，都是「没有再报」，一条规则全管住。
const EDIT_AWAY_AFTER: StdDuration = StdDuration::from_secs(120);

/// 谁在改哪条（条目 id、编辑者），到什么时候没有新动静就算走开。
type Editors = BTreeMap<(String, String), tokio::time::Instant>;

/// 只在内存里：服务重启后没有记录，就都算走开，页面还开着的下一次动静会再报。
static EDITORS: StdMutex<Editors> = StdMutex::new(BTreeMap::new());

fn editors() -> std::sync::MutexGuard<'static, Editors> {
    EDITORS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 除了 `except`，还有没有人在改这条。过期的不在这里清（清了，到点的那次就不知道
/// 要不要通知），由 [`announce_when_away`] 清。
fn someone_editing(item_id: &str, except: Option<&str>) -> bool {
    let now = tokio::time::Instant::now();
    editors().iter().any(|((item, editor), until)| {
        item == item_id && Some(editor.as_str()) != except && *until > now
    })
}

/// 这条不用再管谁在改了（保存了、照原样发了、删了）。
fn forget_editors(item_id: &str) {
    editors().retain(|(item, _), _| item != item_id);
}

/// 到 `until` 还没有新动静：这个编辑者算走开了，告诉各窗口重读一遍（侧栏要标上
/// 「等你」）。期间又动过、保存了、取消了的不归这次管。
async fn announce_when_away(
    conn: DatabaseConnection,
    emitter: EventEmitter,
    conversation_id: i32,
    key: (String, String),
    until: tokio::time::Instant,
) {
    tokio::time::sleep_until(until).await;
    let away = {
        let mut editors = editors();
        let away = editors.get(&key) == Some(&until);
        if away {
            editors.remove(&key);
        }
        away
    };
    if away {
        announce_message_queue(&conn, &emitter, conversation_id).await;
    }
}

/// 失败种类是不是「编辑中」。
fn is_editing_kind(kind: Option<&str>) -> bool {
    kind.is_some_and(|k| k == EDITING_FAILURE_KIND || k.starts_with(EDITING_FAILED_PREFIX))
}

fn is_editing(row: &message_queue_item::Model) -> bool {
    row.status == MessageQueueStatus::Failed && is_editing_kind(row.failure_kind.as_deref())
}

/// 内容的指纹：保存时拿它认出别处有没有先改掉。不用 `updated_at`：排序也会动它。
fn content_fingerprint(row: &message_queue_item::Model) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(row.content.as_bytes()))
}

/// 开始编辑的参数。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginMessageEditParams {
    pub id: String,
    /// 哪个标签页在改，它自己编的编号。
    pub editor: String,
    /// 只是报「还在改」：已经不在编辑中的（别处照原样发了、放回去了）不再标回去。
    #[serde(default)]
    pub renew: bool,
}

/// 开始编辑的结果。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageEdit {
    pub item: QueuedUserMessage,
    /// 内容的指纹，保存、取消时带回来。
    pub base: String,
    /// 点开之前就已经停着：别处在改，或者上次没改完。
    pub was_held: bool,
    /// 别处这一会儿也在改。
    pub elsewhere: bool,
}

/// 开始编辑：标成编辑中，先不发。正在发、已经发出、不认识的返回 `None`。
///
/// 和自动发送的竞争：标「正在发」之前会在同一把锁里核对它还是排队中
/// （`transition_head`），所以这里标上以后就不会再发出去。
pub async fn begin_message_queue_edit_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    params: BeginMessageEditParams,
) -> Result<Option<MessageEdit>, AppCommandError> {
    validate_item_id(&params.id)?;
    validate_item_id(&params.editor)?;
    let key = (params.id, params.editor);
    let guard = QUEUE_LOCK.lock().await;
    let row = message_queue_item::Entity::find_by_id(key.0.clone())
        .one(conn)
        .await
        .map_err(db_err)?
        .filter(|row| {
            matches!(
                row.status,
                MessageQueueStatus::Queued | MessageQueueStatus::Failed
            )
        })
        .filter(|row| !params.renew || is_editing(row));
    let Some(row) = row else {
        editors().remove(&key);
        return Ok(None);
    };
    let was_held = is_editing(&row);
    let elsewhere = someone_editing(&key.0, Some(&key.1));
    let was_away = !someone_editing(&key.0, None);
    let row = if was_held {
        row
    } else {
        let failed = row.status == MessageQueueStatus::Failed;
        let kind = if failed {
            let original = row.failure_kind.as_deref().unwrap_or(SEND_FAILURE_KIND);
            format!("{EDITING_FAILED_PREFIX}{original}")
        } else {
            EDITING_FAILURE_KIND.to_string()
        };
        let mut active: message_queue_item::ActiveModel = row.into();
        active.status = Set(MessageQueueStatus::Failed);
        active.failure_kind = Set(Some(kind));
        if !failed {
            active.failure_message = Set(Some(EDITING_MESSAGE.to_string()));
        }
        active.updated_at = Set(Utc::now());
        active.update(conn).await.map_err(db_err)?
    };
    let until = tokio::time::Instant::now() + EDIT_AWAY_AFTER;
    editors().insert(key.clone(), until);
    drop(guard);
    let conversation_id = row.conversation_id;
    tokio::spawn(announce_when_away(
        conn.clone(),
        emitter.clone(),
        conversation_id,
        key,
        until,
    ));
    // 刚停下，或者走开了又回来：队列、侧栏都要跟着变
    if !was_held || was_away {
        announce_message_queue(conn, emitter, conversation_id).await;
    }
    Ok(Some(MessageEdit {
        base: content_fingerprint(&row),
        item: to_message(row),
        was_held,
        elsewhere,
    }))
}

/// 怎么结束编辑。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishEditAction {
    /// 保存：换成改过的内容，回到排队中，位置不变。
    Save,
    /// 取消：放回点开之前的样子（排队中，或者原来的失败）。
    Release,
    /// 走开：还停着，只是这个编辑者不改了。
    Leave,
}

/// 结束编辑的参数。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishMessageEditParams {
    pub id: String,
    pub editor: String,
    /// 开始编辑时给的 [`MessageEdit::base`]。
    pub base: String,
    pub action: FinishEditAction,
    /// 改过的内容，只有保存时有。
    #[serde(default)]
    pub blocks: Option<Vec<PromptInputBlock>>,
}

/// 结束编辑的结果。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedMessageEdit {
    /// 照做了没有。保存时为 `false`：别处先改掉了、发走了或者删了，这次的内容没收。
    pub applied: bool,
    /// 那条现在的样子；已经没有了就是 `None`。
    pub item: Option<QueuedUserMessage>,
}

/// 结束编辑：保存、取消或者走开。
///
/// 两边同时改时先保存的算数：内容和开始编辑时不一样了，后来的保存不收、不覆盖。
/// 别处还在改时取消不放回去，不然那边改到一半就发出去了。
pub async fn finish_message_queue_edit_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    uploads_root: &Path,
    params: FinishMessageEditParams,
) -> Result<FinishedMessageEdit, AppCommandError> {
    validate_item_id(&params.id)?;
    let guard = QUEUE_LOCK.lock().await;
    editors().remove(&(params.id.clone(), params.editor.clone()));
    let Some(row) = message_queue_item::Entity::find_by_id(params.id.clone())
        .one(conn)
        .await
        .map_err(db_err)?
    else {
        return Ok(FinishedMessageEdit {
            applied: false,
            item: None,
        });
    };
    let conversation_id = row.conversation_id;
    let unchanged = content_fingerprint(&row) == params.base;
    let applies = unchanged
        && match params.action {
            FinishEditAction::Save => matches!(
                row.status,
                MessageQueueStatus::Queued | MessageQueueStatus::Failed
            ),
            FinishEditAction::Release => is_editing(&row) && !someone_editing(&row.id, None),
            FinishEditAction::Leave => false,
        };
    let row = if !applies {
        row
    } else if params.action == FinishEditAction::Save {
        let blocks = params.blocks.unwrap_or_default();
        let content = match edited_content(conn, uploads_root, &row, blocks).await {
            Ok(content) => content,
            Err(e) => {
                // 没收：那条还停着，这边也不改了，侧栏要跟着变
                drop(guard);
                announce_message_queue(conn, emitter, conversation_id).await;
                return Err(e);
            }
        };
        forget_editors(&row.id);
        let mut active: message_queue_item::ActiveModel = row.into();
        active.content = Set(content);
        active.status = Set(MessageQueueStatus::Queued);
        active.failure_kind = Set(None);
        active.failure_message = Set(None);
        active.updated_at = Set(Utc::now());
        active.update(conn).await.map_err(db_err)?
    } else {
        let original = row
            .failure_kind
            .as_deref()
            .and_then(|k| k.strip_prefix(EDITING_FAILED_PREFIX))
            .map(String::from);
        let mut active: message_queue_item::ActiveModel = row.into();
        if original.is_none() {
            active.status = Set(MessageQueueStatus::Queued);
            active.failure_message = Set(None);
        }
        active.failure_kind = Set(original);
        active.updated_at = Set(Utc::now());
        active.update(conn).await.map_err(db_err)?
    };
    drop(guard);
    announce_message_queue(conn, emitter, conversation_id).await;
    Ok(FinishedMessageEdit {
        applied: applies || params.action == FinishEditAction::Leave,
        item: (row.status != MessageQueueStatus::Sent).then(|| to_message(row)),
    })
}

/// 保存编辑：查上限（这条原来的附件不算进会话合计），内联图片写成文件，返回要存的
/// 内容。原来的图片可能还在用，所以新图写进单独的子目录，不和它们抢文件名；
/// 不再用的旧图等这条删掉、过期时跟着整个目录清。
async fn edited_content(
    conn: &DatabaseConnection,
    uploads_root: &Path,
    row: &message_queue_item::Model,
    mut blocks: Vec<PromptInputBlock>,
) -> Result<String, AppCommandError> {
    let mut total = check_item_limits(&blocks).await?;
    for other in active_rows(conn, row.conversation_id).await? {
        if other.id != row.id {
            let existing: Vec<PromptInputBlock> =
                serde_json::from_str(&other.content).unwrap_or_default();
            total = total.saturating_add(attachment_bytes(&existing).await);
        }
    }
    if total > MAX_CONVERSATION_ATTACHMENT_BYTES {
        return Err(AppCommandError::invalid_input(format!(
            "这个会话排队消息的附件合计会超过 {} MiB，等前面的发出去再改。",
            mib(MAX_CONVERSATION_ATTACHMENT_BYTES)
        )));
    }
    let dir = item_dir(uploads_root, row.conversation_id, &row.id)
        .join(format!("edit-{}", uuid::Uuid::new_v4()));
    externalize_inline_images(&mut blocks, &dir).await?;
    serde_json::to_string(&blocks)
        .map_err(|e| AppCommandError::invalid_input(format!("排队消息的内容写不进去：{e}")))
}

/// 停在没改完的那条上、等用户回来的会话，补进侧栏「等你」的名单
/// （`acp_list_awaiting_user`）。自动发送没起来（测试里）就不补。
pub async fn append_unfinished_edits(entries: &mut Vec<crate::acp::types::AwaitingUserEntry>) {
    let Some(pump) = PUMP.get() else {
        return;
    };
    for conversation_id in pump.waiting_on_edit().await {
        if entries.iter().any(|e| e.conversation_id == conversation_id) {
            continue;
        }
        entries.push(crate::acp::types::AwaitingUserEntry {
            conversation_id,
            external_id: None,
            kind: crate::acp::types::AwaitingUserKind::Question,
            tool_call: None,
            queue_edit: true,
        });
    }
}

// -------- 自动发送 -------------------------------------------------------------

/// 自动发送起连接时连接的属主。
const PUMP_OWNER_LABEL: &str = "message-queue";
/// 除了连接事件和队列变化，隔这么久也再看一眼（和调度员排队一样的兜底）。
const PUMP_RECHECK: StdDuration = StdDuration::from_secs(15);
/// 切到入队时记下的模式，最多等智能体回这么久。
const SET_MODE_TIMEOUT: StdDuration = StdDuration::from_secs(30);
/// 没登录的失败种类（界面上显示「去登录」）。
pub const AUTH_FAILURE_KIND: &str = "auth";
/// 别的发送失败的种类。
pub const SEND_FAILURE_KIND: &str = "send_failed";
/// 发出去了、但这一轮没回话就失败了（只会由旧浏览器队列以失败交过来）。
pub const TURN_FAILURE_KIND: &str = "turn_failed";
/// #2764：已有的连接等满 [`STUCK_AFTER`] 还没就绪，这个会话的智能体起不来了
/// （界面上给「再连一次」和「在新会话里发出这条」）。
pub const AGENT_STUCK_FAILURE_KIND: &str = "agent_stuck";
/// [`AGENT_STUCK_FAILURE_KIND`] 的原因。
const AGENT_STUCK_MESSAGE: &str =
    "这个会话的智能体一直没有就绪，可能起不来了。可以再连一次，或者在新会话里发出这条。";
/// 以失败入队、没给原文时用的原因。
const ENQUEUED_FAILED_MESSAGE: &str = "这条之前没有发出去，请确认后再点重试。";

/// 一条没发出去的原因：种类（[`AUTH_FAILURE_KIND`] / [`SEND_FAILURE_KIND`]）和原文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueFailure {
    pub kind: &'static str,
    pub message: String,
}

impl QueueFailure {
    fn send(message: impl Into<String>) -> Self {
        Self {
            kind: SEND_FAILURE_KIND,
            message: message.into(),
        }
    }

    /// 连接层的错误：没登录的单独一类，别的都是发送失败，原文前面加一句中文。
    fn from_acp(prefix: &str, e: &AcpError) -> Self {
        match e {
            AcpError::AgentAuthRequired(m) => Self {
                kind: AUTH_FAILURE_KIND,
                message: m.clone(),
            },
            other => Self::send(format!("{prefix}：{other}")),
        }
    }
}

/// [`UserQueueDriver::send`] 没发成。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueSendError {
    /// 这一轮还在跑（`AcpError::TurnInProgress`）：不算失败，等下一次动静。
    Busy,
    Failed(QueueFailure),
}

/// 自动发送碰连接的几步。生产上是 [`QueueSessionDriver`]，测试里换成假的。
#[async_trait]
pub trait UserQueueDriver: Send + Sync {
    /// 会话这一刻的样子（和调度员同一个口径）。
    async fn now(&self, conversation_id: i32) -> TargetNow;
    /// 已有的连接 `conn_id` 的智能体会话起好了没有（还在握手的不能发：消息只会进缓冲，
    /// 握手失败就丢了）。
    async fn ready(&self, conn_id: &str) -> bool;
    /// 会话没有活着的连接：接上原来的 agent 会话，等握手做完，返回连接编号。
    async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, QueueFailure>;
    /// 把连接切到 `mode_id`，等智能体回话。
    async fn set_mode(&self, conn_id: &str, mode_id: &str) -> Result<(), QueueFailure>;
    /// 发一条用户消息，用户消息的 id 用 `client_message_id`。
    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        blocks: Vec<PromptInputBlock>,
        client_message_id: &str,
    ) -> Result<(), QueueSendError>;
    /// 连接上有动静（一轮结束、开始等人、出错……）时收到一个 `()`。
    fn wakes(&self) -> broadcast::Receiver<()>;
}

/// 刚接上的连接等智能体会话就绪，最多等这么久（Gemini 这类光回 initialize 就要十来秒）。
const READY_TIMEOUT: StdDuration = StdDuration::from_secs(120);
/// #2764：已有的连接一直没就绪，最多等这么久（和刚接上的连接等就绪一样长），
/// 再久就把队首标成智能体起不来。
const STUCK_AFTER: StdDuration = READY_TIMEOUT;
/// 等就绪时多久看一眼连接状态。
const READY_POLL: StdDuration = StdDuration::from_millis(100);
/// 智能体说没登录时，连接终止事件带的代码（`AcpError::AgentAuthRequired` 的 `code()`）。
const AUTH_ERROR_CODES: [&str; 2] = ["agent_auth_required", "turn_failed_auth_required"];

/// 连接终止时报的错（`AcpEvent::Error` 或者状态里留下的 `last_error`）换成失败原因：
/// 没登录的单独一类，别的都是「接不上会话」。
fn handshake_failure(code: Option<&str>, message: &str) -> QueueFailure {
    if code.is_some_and(|c| AUTH_ERROR_CODES.contains(&c)) {
        QueueFailure {
            kind: AUTH_FAILURE_KIND,
            message: message.to_string(),
        }
    } else {
        QueueFailure::send(format!("接不上会话：{message}"))
    }
}

/// 这条连接的智能体会话起好了没有：握手做完（`SessionStarted`，`external_id` 有了）、
/// 连接没有出错。`spawn_agent` 在握手做完之前就会返回，状态早早就报 `Connected`，
/// 这时发的消息只是放进缓冲，握手一失败就没了，所以要看 `external_id`。
fn session_is_ready(state: &crate::acp::SessionState) -> bool {
    use crate::acp::types::ConnectionStatus;
    state.external_id.is_some()
        && !matches!(
            state.status,
            ConnectionStatus::Error | ConnectionStatus::Disconnected
        )
}

/// 等刚接上的连接 `conn_id` 把智能体会话起好。
///
/// `events` 要在起连接之前订阅：握手失败时连接很快就从管理器里删掉了，留下的只有
/// 总线上那条终止的 `AcpEvent::Error`（没登录就靠它分出来）。连接没了、出错了、
/// 超时了都算接不上，消息不交出去（交出去也只是进了缓冲，握手失败就悄悄丢了）。
pub(crate) async fn wait_session_ready(
    manager: &crate::acp::manager::ConnectionManager,
    events: &mut broadcast::Receiver<Arc<crate::acp::types::EventEnvelope>>,
    conn_id: &str,
    timeout: StdDuration,
) -> Result<(), QueueFailure> {
    use crate::acp::types::{AcpEvent, ConnectionStatus};
    // 拿住状态：连接收尾时会把自己从管理器里删掉，拿住的这份还读得到 `last_error`。
    let state = manager.get_state(conn_id).await;
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        // 先看总线：终止的错误一定在连接被删掉之前发出。
        loop {
            match events.try_recv() {
                Ok(envelope) if envelope.connection_id == conn_id => {
                    if let AcpEvent::Error {
                        message,
                        code,
                        terminal: true,
                        ..
                    } = &envelope.payload
                    {
                        return Err(handshake_failure(code.as_deref(), message));
                    }
                }
                Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        let Some(state) = state.as_ref() else {
            return Err(QueueFailure::send("接不上会话：连接已经断开"));
        };
        {
            let s = state.read().await;
            if session_is_ready(&s) {
                return Ok(());
            }
            if matches!(
                s.status,
                ConnectionStatus::Error | ConnectionStatus::Disconnected
            ) {
                return Err(match s.last_error.as_ref() {
                    Some(e) => handshake_failure(e.code.as_deref(), &e.message),
                    None => QueueFailure::send("接不上会话：连接在握手时断开"),
                });
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(QueueFailure::send(format!(
                "接不上会话：智能体 {} 秒内没有就绪",
                timeout.as_secs()
            )));
        }
        tokio::time::sleep(READY_POLL).await;
    }
}

/// 生产上的 [`UserQueueDriver`]：调度员的 [`ManagerDriver`]（连接事件、接会话）加上
/// 进程内事件总线（接会话时等握手做完、拿到握手失败的原因）。
pub struct QueueSessionDriver {
    inner: ManagerDriver,
    bus: Arc<crate::acp::InternalEventBus>,
}

impl QueueSessionDriver {
    pub fn new(inner: ManagerDriver, bus: Arc<crate::acp::InternalEventBus>) -> Self {
        Self { inner, bus }
    }

    /// #3188：已经接着这个会话原来的智能体会话、但还没认回会话的活连接。连接要发过
    /// 第一条消息才认回会话（`ConversationLinked`），页面刷新后重新接上的那条在用户
    /// 发消息之前就是这样，[`UserQueueDriver::now`] 看不到它。和页面找连接同一个口径
    /// （`acp_find_connection_for_conversation_core`：先按会话、再按智能体会话 id），
    /// 已经认给别的会话的不算。
    async fn same_session_connection(
        &self,
        conversation: &DbConversationSummary,
    ) -> Option<String> {
        let session_id = conversation
            .external_id
            .as_deref()
            .filter(|sid| !sid.is_empty())?;
        let manager = self.inner.manager();
        let found = crate::commands::acp::acp_find_connection_for_conversation_core(
            manager,
            &self.inner.db().conn,
            conversation.id,
            Some(session_id),
            conversation.agent_type,
        )
        .await
        .ok()
        .flatten()?;
        let state = manager.get_state(&found.connection_id).await?;
        let linked = state.read().await.conversation_id;
        if linked.is_some_and(|id| id != conversation.id) {
            return None;
        }
        Some(found.connection_id)
    }
}

#[async_trait]
impl UserQueueDriver for QueueSessionDriver {
    async fn now(&self, conversation_id: i32) -> TargetNow {
        crate::commands::dispatch_send::SessionDriver::now(&self.inner, conversation_id).await
    }

    async fn ready(&self, conn_id: &str) -> bool {
        match self.inner.manager().get_state(conn_id).await {
            Some(state) => session_is_ready(&*state.read().await),
            None => false,
        }
    }

    async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, QueueFailure> {
        // 起连接之前订阅：握手失败的那条错误事件不能错过。
        let mut events = self.bus.subscribe();
        // #3188：页面自己连着这个智能体会话（刷新后接上、还没发过消息）就发到它上面：
        // 页面收得到这一轮的事件（要批准、停止按钮），也不会同一个会话起两个智能体。
        let conn_id = match self.same_session_connection(conversation).await {
            Some(conn_id) => conn_id,
            None => self
                .inner
                .resume_as(conversation, PUMP_OWNER_LABEL)
                .await
                .map_err(|e| QueueFailure::from_acp("接不上会话", &e))?,
        };
        wait_session_ready(self.inner.manager(), &mut events, &conn_id, READY_TIMEOUT).await?;
        Ok(conn_id)
    }

    async fn set_mode(&self, conn_id: &str, mode_id: &str) -> Result<(), QueueFailure> {
        let prefix = format!("切换到发消息时的模式（{mode_id}）失败");
        match tokio::time::timeout(
            SET_MODE_TIMEOUT,
            self.inner
                .manager()
                .set_mode_and_wait(conn_id, mode_id.to_string()),
        )
        .await
        {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(QueueFailure::from_acp(&prefix, &e)),
            Err(_) => Err(QueueFailure::send(format!(
                "{prefix}：智能体 {} 秒没有回应",
                SET_MODE_TIMEOUT.as_secs()
            ))),
        }
    }

    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        blocks: Vec<PromptInputBlock>,
        client_message_id: &str,
    ) -> Result<(), QueueSendError> {
        self.inner
            .manager()
            .send_prompt_linked_with_message_id(
                self.inner.db(),
                conn_id,
                blocks,
                Some(folder_id),
                Some(conversation_id),
                None,
                Some(client_message_id.to_string()),
            )
            .await
            .map(|_| ())
            .map_err(|e| match e {
                AcpError::TurnInProgress => QueueSendError::Busy,
                other => QueueSendError::Failed(QueueFailure::from_acp("发送失败", &other)),
            })
    }

    fn wakes(&self) -> broadcast::Receiver<()> {
        crate::commands::dispatch_send::SessionDriver::wakes(&self.inner)
    }
}

/// 进程里装好的那一个自动发送（[`announce_message_queue`] 靠它叫醒）。
static PUMP: OnceLock<Arc<UserQueuePump>> = OnceLock::new();

/// 一次发送的结果。
enum Delivery {
    /// 发出去了（或者这条在这期间被删了、改了状态，不归这次管）：接着看下一条。
    Done,
    /// 智能体说这一轮还在跑：留在队首，等下一次动静。
    Busy,
}

/// 用户排队消息的自动发送：每个有排队消息的会话一个任务，会话这一轮结束、不在等
/// 用户（[`TargetNow::busy`]）、队首不是失败时，把队首发出去，一条一条按顺序。
///
/// 不套调度员的「用户插话后丢弃」：用户自己的队列，用户直接说的话不影响排着的。
pub struct UserQueuePump {
    conn: DatabaseConnection,
    emitter: EventEmitter,
    uploads_root: PathBuf,
    driver: Arc<dyn UserQueueDriver>,
    /// 有任务在跑的会话。
    pumping: StdMutex<HashSet<i32>>,
    /// 队列有变化时收到一个 `()`。
    nudges: broadcast::Sender<()>,
    recheck: StdDuration,
    /// #2764：已有的连接一直没就绪，等这么久就把队首标成智能体起不来。
    stuck_after: StdDuration,
    /// #2764：各会话从什么时候起看到连接没就绪，记的是当时的队首。
    not_ready_since: StdMutex<HashMap<i32, (String, tokio::time::Instant)>>,
}

impl UserQueuePump {
    pub fn new(
        conn: DatabaseConnection,
        emitter: EventEmitter,
        uploads_root: PathBuf,
        driver: Arc<dyn UserQueueDriver>,
    ) -> Self {
        Self {
            conn,
            emitter,
            uploads_root,
            driver,
            pumping: StdMutex::new(HashSet::new()),
            nudges: broadcast::channel(64).0,
            recheck: PUMP_RECHECK,
            stuck_after: STUCK_AFTER,
            not_ready_since: StdMutex::new(HashMap::new()),
        }
    }

    /// 测试用：换掉兜底复查的间隔。
    #[cfg(test)]
    fn with_recheck(mut self, recheck: StdDuration) -> Self {
        self.recheck = recheck;
        self
    }

    /// 测试用：换掉「连接一直没就绪」的时限。
    #[cfg(test)]
    fn with_stuck_after(mut self, stuck_after: StdDuration) -> Self {
        self.stuck_after = stuck_after;
        self
    }

    /// 服务启动时调一次：先把上次停下时「正在发」的标成失败、清掉过期的去重记录，
    /// 再装好（之后队列一变就叫醒），最后给每个有排队消息的会话起任务。
    ///
    /// 恢复必须在第一次发送之前做完：不然刚标成「正在发」的那条会被当成上次
    /// 留下的，误标成失败。
    pub async fn start(self: Arc<Self>) {
        match recover_message_queue_on_startup(&self.conn, &self.uploads_root).await {
            Ok((failed, purged)) if failed + purged > 0 => tracing::info!(
                "[message-queue] startup: {failed} interrupted item(s) marked failed, \
                 {purged} expired sent record(s) purged"
            ),
            Ok(_) => {}
            Err(err) => tracing::error!("[message-queue] startup recovery failed: {err}"),
        }
        if PUMP.set(self.clone()).is_err() {
            tracing::warn!("[message-queue] the queue pump was started twice");
            return;
        }
        self.kick_all_queued().await;
    }

    /// 给每个有排队中消息的会话起任务（启动时用）。
    async fn kick_all_queued(self: &Arc<Self>) {
        let rows = message_queue_item::Entity::find()
            .filter(message_queue_item::Column::Status.eq(MessageQueueStatus::Queued))
            .all(&self.conn)
            .await;
        match rows {
            Ok(rows) => {
                let ids: HashSet<i32> = rows.iter().map(|r| r.conversation_id).collect();
                for id in ids {
                    self.kick(id);
                }
            }
            Err(e) => tracing::warn!("[message-queue] could not list queued items: {e}"),
        }
    }

    fn pumping(&self) -> std::sync::MutexGuard<'_, HashSet<i32>> {
        self.pumping
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 这个会话的队列可能有得发了：没有任务就起一个，有就叫醒它。
    pub fn kick(self: &Arc<Self>, conversation_id: i32) {
        let start = self.pumping().insert(conversation_id);
        if start {
            let me = Arc::clone(self);
            tokio::spawn(async move { me.pump(conversation_id).await });
        } else {
            let _ = self.nudges.send(());
        }
    }

    /// 队首：排队中、正在发、失败里最前面那条。
    async fn head(&self, conversation_id: i32) -> Option<message_queue_item::Model> {
        match active_rows(&self.conn, conversation_id).await {
            Ok(rows) => rows.into_iter().next(),
            Err(e) => {
                tracing::warn!("[message-queue] read queue of {conversation_id}: {e}");
                None
            }
        }
    }

    /// 队首停在没改完的那条上、没人正在改、会话又闲着的会话：后面的都在等，要让人
    /// 看得出来（[`append_unfinished_edits`]）。这一轮还在跑、在等批准的不算。
    async fn waiting_on_edit(&self) -> Vec<i32> {
        let held = message_queue_item::Entity::find()
            .filter(message_queue_item::Column::Status.eq(MessageQueueStatus::Failed))
            .filter(message_queue_item::Column::FailureKind.starts_with(EDITING_FAILURE_KIND))
            .all(&self.conn)
            .await;
        let held: BTreeSet<i32> = match held {
            Ok(rows) => rows.iter().map(|r| r.conversation_id).collect(),
            Err(e) => {
                tracing::warn!("[message-queue] could not list items under edit: {e}");
                return Vec::new();
            }
        };
        let mut waiting = Vec::new();
        for conversation_id in held {
            let stopped = self
                .head(conversation_id)
                .await
                .is_some_and(|h| is_editing(&h) && !someone_editing(&h.id, None));
            if stopped && !self.driver.now(conversation_id).await.busy() {
                waiting.push(conversation_id);
            }
        }
        waiting
    }

    /// 一个会话的任务：队首排队中、会话空着就发；队首失败（等用户点重试）或者队列
    /// 空了就退出，之后队列一变再起。
    async fn pump(self: Arc<Self>, conversation_id: i32) {
        let mut wakes = self.driver.wakes();
        let mut nudges = self.nudges.subscribe();
        loop {
            let head = self
                .head(conversation_id)
                .await
                .filter(|h| h.status != MessageQueueStatus::Failed);
            let Some(head) = head else {
                // 先退出登记再看一眼：退出登记前后来的叫醒，要么被这一眼看到，
                // 要么已经起了新任务。
                self.pumping().remove(&conversation_id);
                let again = self
                    .head(conversation_id)
                    .await
                    .is_some_and(|h| h.status == MessageQueueStatus::Queued);
                if again && self.pumping().insert(conversation_id) {
                    continue;
                }
                return;
            };
            if head.status == MessageQueueStatus::Queued {
                let now = self.driver.now(conversation_id).await;
                if !now.busy() {
                    match self.deliver(head, &now).await {
                        Delivery::Done => continue,
                        Delivery::Busy => {}
                    }
                }
            }
            tokio::select! {
                r = wakes.recv() => {
                    if matches!(r, Err(broadcast::error::RecvError::Closed)) {
                        tokio::time::sleep(self.recheck).await;
                    }
                }
                _ = nudges.recv() => {}
                _ = tokio::time::sleep(self.recheck) => {}
            }
        }
    }

    /// 发队首：没有连接先接上（等智能体会话起好），已有的连接还在握手就等下一次
    /// 动静；入队时记了模式就先切过去，然后标「正在发」、交给智能体、马上标「已发」
    /// （重启时不会重发）。
    ///
    /// 接会话、切模式都要等（最长几十秒），这期间不拿锁，用户可能删了、编辑了（撤回再
    /// 放回）、重排了队首：标「正在发」和标失败时都核对它还是队首、内容和模式没变，
    /// 变了就不管这次的结果，回去重新读队首。
    async fn deliver(&self, head: message_queue_item::Model, now: &TargetNow) -> Delivery {
        let conversation_id = head.conversation_id;
        let conversation = match conversation_service::get_by_id(&self.conn, conversation_id).await
        {
            Ok(row) => row,
            Err(e) => {
                return self
                    .fail(&head, QueueFailure::send(format!("找不到这个会话：{e}")))
                    .await
            }
        };
        let conn_id = match now.conn_id.clone() {
            Some(conn_id) => {
                if !self.driver.ready(&conn_id).await {
                    // #2764：一直没就绪就不再干等，标成智能体起不来
                    if self.stuck_too_long(&head) {
                        return self
                            .fail(
                                &head,
                                QueueFailure {
                                    kind: AGENT_STUCK_FAILURE_KIND,
                                    message: AGENT_STUCK_MESSAGE.to_string(),
                                },
                            )
                            .await;
                    }
                    return Delivery::Busy;
                }
                self.forget_not_ready(conversation_id);
                conn_id
            }
            None => match self.driver.resume(&conversation).await {
                Ok(conn_id) => {
                    self.forget_not_ready(conversation_id);
                    conn_id
                }
                Err(failure) => return self.fail(&head, failure).await,
            },
        };
        if let Some(mode_id) = head.mode_id.as_deref() {
            if let Err(failure) = self.driver.set_mode(&conn_id, mode_id).await {
                return self.fail(&head, failure).await;
            }
        }
        let blocks: Vec<PromptInputBlock> = match serde_json::from_str(&head.content) {
            Ok(blocks) => blocks,
            Err(e) => {
                return self
                    .fail(
                        &head,
                        QueueFailure::send(format!("这条排队消息的内容读不出来：{e}")),
                    )
                    .await
            }
        };
        // 这期间队首变了（删了、编辑了、重排了）：不发，回去重新读队首。
        if !self
            .transition_head(&head, MessageQueueStatus::Sending, None)
            .await
        {
            return Delivery::Done;
        }
        let id = head.id;
        match self
            .driver
            .send(
                &conn_id,
                conversation.folder_id,
                conversation_id,
                blocks,
                &id,
            )
            .await
        {
            Ok(()) => {
                self.transition(
                    &id,
                    MessageQueueStatus::Sending,
                    MessageQueueStatus::Sent,
                    None,
                )
                .await;
                // 发出去了，图片已经读进消息里，桌面端内联图片写的文件不再要。
                remove_item_files(&self.uploads_root, conversation_id, &id).await;
                Delivery::Done
            }
            Err(QueueSendError::Busy) => {
                self.transition(
                    &id,
                    MessageQueueStatus::Sending,
                    MessageQueueStatus::Queued,
                    None,
                )
                .await;
                Delivery::Busy
            }
            Err(QueueSendError::Failed(failure)) => {
                self.transition(
                    &id,
                    MessageQueueStatus::Sending,
                    MessageQueueStatus::Failed,
                    Some(failure),
                )
                .await;
                Delivery::Done
            }
        }
    }

    /// #2764：已有的连接没就绪。同一条队首第一次看到时记下时间，之后等满
    /// `stuck_after` 返回 true（记录随之清掉，用户点重试后重新计时）。队首换了
    /// 从头计。
    fn stuck_too_long(&self, head: &message_queue_item::Model) -> bool {
        let now = tokio::time::Instant::now();
        let mut since = self
            .not_ready_since
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match since.get(&head.conversation_id) {
            Some((id, at)) if *id == head.id => {
                if now.duration_since(*at) < self.stuck_after {
                    return false;
                }
                since.remove(&head.conversation_id);
                true
            }
            _ => {
                since.insert(head.conversation_id, (head.id.clone(), now));
                false
            }
        }
    }

    /// 连接就绪了：这个会话的「没就绪」计时作废。
    fn forget_not_ready(&self, conversation_id: i32) {
        self.not_ready_since
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&conversation_id);
    }

    /// 还是队首、还在排队中的这条标成失败（停在队首，等用户点重试）。队首这期间
    /// 变了的不标：这个失败说的是旧内容。
    async fn fail(&self, head: &message_queue_item::Model, failure: QueueFailure) -> Delivery {
        tracing::warn!(
            "[message-queue] item {} failed ({}): {}",
            head.id,
            failure.kind,
            failure.message
        );
        self.transition_head(head, MessageQueueStatus::Failed, Some(failure))
            .await;
        Delivery::Done
    }

    /// `head`（排队中）现在还是这个会话的队首、内容和模式和读到时一样，才改成 `to`，
    /// 改了就广播。和入队、删除、排序同一把锁，核对和改是一步。
    async fn transition_head(
        &self,
        head: &message_queue_item::Model,
        to: MessageQueueStatus,
        failure: Option<QueueFailure>,
    ) -> bool {
        {
            let _guard = QUEUE_LOCK.lock().await;
            let current = match active_rows(&self.conn, head.conversation_id).await {
                Ok(rows) => rows.into_iter().next(),
                Err(e) => {
                    tracing::warn!(
                        "[message-queue] read queue of {}: {e}",
                        head.conversation_id
                    );
                    return false;
                }
            };
            let Some(row) = current else {
                return false;
            };
            if row.id != head.id
                || row.status != MessageQueueStatus::Queued
                || row.content != head.content
                || row.mode_id != head.mode_id
            {
                return false;
            }
            let mut active: message_queue_item::ActiveModel = row.into();
            active.status = Set(to);
            active.failure_kind = Set(failure.as_ref().map(|f| f.kind.to_string()));
            active.failure_message = Set(failure.map(|f| f.message));
            active.updated_at = Set(Utc::now());
            if let Err(e) = active.update(&self.conn).await {
                tracing::warn!("[message-queue] update item {}: {e}", head.id);
                return false;
            }
        }
        announce_message_queue(&self.conn, &self.emitter, head.conversation_id).await;
        true
    }

    /// 这条现在是 `from` 才改成 `to`（失败时记下种类和原文），改了就广播。
    async fn transition(
        &self,
        id: &str,
        from: MessageQueueStatus,
        to: MessageQueueStatus,
        failure: Option<QueueFailure>,
    ) -> bool {
        let conversation_id = {
            let _guard = QUEUE_LOCK.lock().await;
            let row = match message_queue_item::Entity::find_by_id(id.to_string())
                .one(&self.conn)
                .await
            {
                Ok(Some(row)) if row.status == from => row,
                Ok(_) => return false,
                Err(e) => {
                    tracing::warn!("[message-queue] read item {id}: {e}");
                    return false;
                }
            };
            let conversation_id = row.conversation_id;
            let mut active: message_queue_item::ActiveModel = row.into();
            active.status = Set(to);
            active.failure_kind = Set(failure.as_ref().map(|f| f.kind.to_string()));
            active.failure_message = Set(failure.map(|f| f.message));
            active.updated_at = Set(Utc::now());
            if let Err(e) = active.update(&self.conn).await {
                tracing::warn!("[message-queue] update item {id}: {e}");
                return false;
            }
            conversation_id
        };
        announce_message_queue(&self.conn, &self.emitter, conversation_id).await;
        true
    }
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
    failure_kind: Option<String>,
    failure_message: Option<String>,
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
            failure_kind,
            failure_message,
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

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn begin_message_queue_edit(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    id: String,
    editor: String,
    renew: Option<bool>,
) -> Result<Option<MessageEdit>, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    let params = BeginMessageEditParams {
        id,
        editor,
        renew: renew.unwrap_or_default(),
    };
    begin_message_queue_edit_core(&db.conn, &emitter, params).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn finish_message_queue_edit(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    id: String,
    editor: String,
    base: String,
    action: FinishEditAction,
    blocks: Option<Vec<PromptInputBlock>>,
) -> Result<FinishedMessageEdit, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    finish_message_queue_edit_core(
        &db.conn,
        &emitter,
        &crate::paths::codeg_uploads_root(),
        FinishMessageEditParams {
            id,
            editor,
            base,
            action,
            blocks,
        },
    )
    .await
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
            failure_kind: None,
            failure_message: None,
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

    /// 以失败入队（旧浏览器队列交过来的）：直接是失败，种类和原文照给的；
    /// 不认识的种类按 send_failed，没给原文的补一句默认原因。
    #[tokio::test]
    async fn enqueue_as_failed_keeps_kind_and_message() {
        let db = fresh_in_memory_db().await;
        let conv = setup(&db).await;
        let root = tempfile::tempdir().unwrap();
        let mut p = params(conv, "old-1", text("old"));
        p.failure_kind = Some("turn_failed".into());
        p.failure_message = Some("升级前正在发送，不确定发出去没有".into());
        let saved = enqueue_message_core(&db.conn, &EventEmitter::Noop, root.path(), p)
            .await
            .expect("enqueue as failed");
        assert_eq!(saved.status, MessageQueueStatus::Failed);
        let mut q = params(conv, "old-2", text("old2"));
        q.failure_kind = Some("restored".into());
        enqueue_message_core(&db.conn, &EventEmitter::Noop, root.path(), q)
            .await
            .unwrap();
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["old-1", "old-2"]);
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(list[0].failure_kind.as_deref(), Some("turn_failed"));
        assert_eq!(
            list[0].failure_message.as_deref(),
            Some("升级前正在发送，不确定发出去没有")
        );
        assert_eq!(list[1].status, MessageQueueStatus::Failed);
        assert_eq!(list[1].failure_kind.as_deref(), Some(SEND_FAILURE_KIND));
        assert!(list[1].failure_message.is_some());
        // 点重试改回排队中
        assert!(
            retry_message_queue_item_core(&db.conn, &EventEmitter::Noop, "old-1")
                .await
                .unwrap()
        );
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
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

    // -------- 自动发送（假 driver） -------------------------------------------

    /// 假 driver：每个会话的样子由测试摆好；发出去以后会话进入「在跑」，和真的一样。
    /// 发的那一刻顺便记下这条在库里的状态（要先落「正在发」再交给智能体）。
    struct FakeDriver {
        now: StdMutex<HashMap<i32, TargetNow>>,
        calls: StdMutex<Vec<String>>,
        wakes: broadcast::Sender<()>,
        conn: DatabaseConnection,
        /// 下一次发送回 Busy（看的时候空着、发的时候又忙了）。
        busy_once: StdMutex<bool>,
        /// 发送一律失败，回这个。
        send_failure: StdMutex<Option<QueueFailure>>,
        resume_failure: StdMutex<Option<QueueFailure>>,
        mode_failure: StdMutex<Option<QueueFailure>>,
        /// 已有的连接还在握手（`ready` 回 false）。
        not_ready: StdMutex<bool>,
        /// 有的话，切模式停在这里，等测试放行（模拟切模式要等智能体回话）。
        mode_gate: StdMutex<Option<Arc<tokio::sync::Notify>>>,
    }

    impl FakeDriver {
        fn new(conn: DatabaseConnection) -> Self {
            Self {
                now: StdMutex::new(HashMap::new()),
                calls: StdMutex::new(Vec::new()),
                wakes: broadcast::channel(64).0,
                conn,
                busy_once: StdMutex::new(false),
                send_failure: StdMutex::new(None),
                resume_failure: StdMutex::new(None),
                mode_failure: StdMutex::new(None),
                not_ready: StdMutex::new(false),
                mode_gate: StdMutex::new(None),
            }
        }

        fn set(&self, id: i32, edit: impl FnOnce(&mut TargetNow)) {
            edit(self.now.lock().unwrap().entry(id).or_default());
        }

        /// 这一轮结束（不在跑），并发一个动静。
        fn end_turn(&self, id: i32) {
            self.set(id, |n| n.running = false);
            let _ = self.wakes.send(());
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }

        fn sends(&self) -> Vec<String> {
            self.calls()
                .into_iter()
                .filter(|c| c.starts_with("send "))
                .collect()
        }
    }

    #[async_trait]
    impl UserQueueDriver for FakeDriver {
        async fn now(&self, conversation_id: i32) -> TargetNow {
            self.now
                .lock()
                .unwrap()
                .get(&conversation_id)
                .cloned()
                .unwrap_or_default()
        }
        async fn ready(&self, _conn_id: &str) -> bool {
            !*self.not_ready.lock().unwrap()
        }
        async fn resume(
            &self,
            conversation: &DbConversationSummary,
        ) -> Result<String, QueueFailure> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("resume {}", conversation.id));
            if let Some(f) = self.resume_failure.lock().unwrap().clone() {
                return Err(f);
            }
            let conn_id = format!("conn-r{}", conversation.id);
            self.set(conversation.id, |n| n.conn_id = Some(conn_id.clone()));
            Ok(conn_id)
        }
        async fn set_mode(&self, conn_id: &str, mode_id: &str) -> Result<(), QueueFailure> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("mode {conn_id} {mode_id}"));
            let gate = self.mode_gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.notified().await;
            }
            match self.mode_failure.lock().unwrap().clone() {
                Some(f) => Err(f),
                None => Ok(()),
            }
        }
        async fn send(
            &self,
            conn_id: &str,
            _folder_id: i32,
            conversation_id: i32,
            blocks: Vec<PromptInputBlock>,
            client_message_id: &str,
        ) -> Result<(), QueueSendError> {
            let busy_once = std::mem::take(&mut *self.busy_once.lock().unwrap());
            if busy_once || self.now(conversation_id).await.running {
                return Err(QueueSendError::Busy);
            }
            if let Some(f) = self.send_failure.lock().unwrap().clone() {
                return Err(QueueSendError::Failed(f));
            }
            let status = message_queue_item::Entity::find_by_id(client_message_id.to_string())
                .one(&self.conn)
                .await
                .unwrap()
                .map(|r| r.status);
            let PromptInputBlock::Text { text } = &blocks[0] else {
                panic!("text block expected");
            };
            self.calls.lock().unwrap().push(format!(
                "send {conn_id} {conversation_id} {client_message_id} {text} {status:?}"
            ));
            self.set(conversation_id, |n| n.running = true);
            Ok(())
        }
        fn wakes(&self) -> broadcast::Receiver<()> {
            self.wakes.subscribe()
        }
    }

    struct PumpFixture {
        db: AppDatabase,
        driver: Arc<FakeDriver>,
        pump: Arc<UserQueuePump>,
        root: tempfile::TempDir,
        conv: i32,
    }

    /// 兜底复查设得很长：测试里只能靠连接动静和 `kick` 发出去。
    async fn pump_fixture_on(db: AppDatabase) -> PumpFixture {
        let conv = setup(&db).await;
        let driver = Arc::new(FakeDriver::new(db.conn.clone()));
        let root = tempfile::tempdir().unwrap();
        let pump = Arc::new(
            UserQueuePump::new(
                db.conn.clone(),
                EventEmitter::Noop,
                root.path().to_path_buf(),
                driver.clone(),
            )
            .with_recheck(StdDuration::from_secs(3600)),
        );
        PumpFixture {
            db,
            driver,
            pump,
            root,
            conv,
        }
    }

    async fn pump_fixture() -> PumpFixture {
        pump_fixture_on(fresh_in_memory_db().await).await
    }

    impl PumpFixture {
        /// 会话有一条活着的连接 `conn-<id>`，`running` 照给的。
        fn live(&self, running: bool) {
            let id = self.conv;
            self.driver.set(id, |n| {
                n.conn_id = Some(format!("conn-{id}"));
                n.running = running;
            });
        }

        /// 入队（和接口一样），再叫醒自动发送（生产上由 `announce_message_queue` 叫）。
        async fn enqueue(&self, id: &str, mode_id: Option<&str>) {
            let mut p = params(self.conv, id, text(id));
            p.mode_id = mode_id.map(String::from);
            enqueue_message_core(&self.db.conn, &EventEmitter::Noop, self.root.path(), p)
                .await
                .unwrap();
            self.pump.kick(self.conv);
        }

        async fn list(&self) -> Vec<QueuedUserMessage> {
            list_message_queue_core(&self.db.conn, self.conv)
                .await
                .unwrap()
        }

        async fn status(&self, id: &str) -> MessageQueueStatus {
            message_queue_item::Entity::find_by_id(id.to_string())
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap()
                .status
        }
    }

    /// 等一件事发生的上限：只有真的不会发生时才会等满，机器再忙也够。
    const PATIENCE: StdDuration = StdDuration::from_secs(30);

    /// 等条件成立（自动发送在别的任务里跑）。
    async fn eventually(what: &str, cond: impl Fn() -> bool) {
        let deadline = std::time::Instant::now() + PATIENCE;
        while !cond() {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for: {what}"
            );
            tokio::time::sleep(StdDuration::from_millis(5)).await;
        }
    }

    /// 等 `id` 这条在库里变成 `want`：发送、失败以后还要写库，假 driver 上看不出写完没有。
    async fn until_status(conn: &DatabaseConnection, id: &str, want: MessageQueueStatus) {
        let deadline = std::time::Instant::now() + PATIENCE;
        loop {
            let got = message_queue_item::Entity::find_by_id(id.to_string())
                .one(conn)
                .await
                .unwrap()
                .unwrap()
                .status;
            if got == want {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{id} stayed {got:?}, want {want:?}"
            );
            tokio::time::sleep(StdDuration::from_millis(5)).await;
        }
    }

    /// 等一会儿，确认不该发生的没发生（机器慢只会看漏，不会假红）。等一件该发生的事
    /// 用 [`eventually`]、[`until_status`]。
    async fn settle() {
        tokio::time::sleep(StdDuration::from_millis(40)).await;
    }

    /// 完成标准 5：这一轮在跑时排着；结束了发队首，按入队时的模式、用条目 id 当
    /// 消息 id，发之前库里已经是「正在发」，发完是「已发」、从列表里消失；下一条
    /// 等那一轮结束再发。
    #[tokio::test]
    async fn turn_end_sends_head_then_next_in_order() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(true);
        f.enqueue("one", Some("plan")).await;
        f.enqueue("two", None).await;
        let _ = f.driver.wakes.send(());
        settle().await;
        assert!(f.driver.sends().is_empty(), "still running: nothing sent");

        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("first sent", || d.sends().len() == 1).await;
        assert_eq!(
            f.driver.calls(),
            vec![
                format!("mode conn-{c} plan"),
                format!("send conn-{c} {c} one one Some(Sending)"),
            ]
        );
        until_status(&f.db.conn, "one", MessageQueueStatus::Sent).await;
        assert_eq!(ids(&f.list().await), ["two"]);
        settle().await;
        assert_eq!(f.driver.sends().len(), 1, "the second waits for that turn");

        f.driver.end_turn(c);
        eventually("second sent", || d.sends().len() == 2).await;
        assert_eq!(
            f.driver.sends()[1],
            format!("send conn-{c} {c} two two Some(Sending)"),
            "no mode recorded: the mode is left alone"
        );
        until_status(&f.db.conn, "two", MessageQueueStatus::Sent).await;
        assert!(f.list().await.is_empty());
    }

    /// 在等用户（权限、提问、计划）时不发，等不卡着了才发。
    #[tokio::test]
    async fn awaiting_user_holds_the_queue() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        f.driver.set(c, |n| n.awaiting = true);
        f.enqueue("q", None).await;
        settle().await;
        assert!(f.driver.sends().is_empty());
        f.driver.set(c, |n| n.awaiting = false);
        let _ = f.driver.wakes.send(());
        let d = f.driver.clone();
        eventually("sent after the answer", || d.sends().len() == 1).await;
    }

    /// 智能体回「这一轮还在跑」（Busy）：不算失败，留在队首、还是排队中，下一次
    /// 动静再发。
    #[tokio::test]
    async fn busy_reply_keeps_item_queued() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        *f.driver.busy_once.lock().unwrap() = true;
        f.enqueue("b", None).await;
        let d = f.driver.clone();
        eventually("refused as busy", || !*d.busy_once.lock().unwrap()).await;
        until_status(&f.db.conn, "b", MessageQueueStatus::Queued).await;
        assert!(f.driver.sends().is_empty());
        let list = f.list().await;
        assert_eq!(ids(&list), ["b"]);
        assert_eq!(list[0].status, MessageQueueStatus::Queued);
        assert_eq!(list[0].failure_kind, None);

        f.driver.end_turn(c);
        eventually("sent on the next wake", || d.sends().len() == 1).await;
    }

    /// 同一个 id 不发第二次：发过的再入队、再叫醒，都不会再发。
    #[tokio::test]
    async fn sent_id_is_never_sent_again() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        f.enqueue("once", None).await;
        let d = f.driver.clone();
        eventually("sent", || d.sends().len() == 1).await;
        settle().await;
        f.driver.end_turn(c);
        f.enqueue("once", None).await;
        f.pump.kick(c);
        let _ = f.driver.wakes.send(());
        settle().await;
        assert_eq!(f.driver.sends().len(), 1);
        assert!(f.list().await.is_empty());
    }

    /// 完成标准 6：会话没有活着的连接（服务重启后、页面都关着）：先接上再发。
    #[tokio::test]
    async fn no_connection_resumes_then_sends() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.enqueue("r", None).await;
        let d = f.driver.clone();
        eventually("sent", || d.sends().len() == 1).await;
        assert_eq!(
            f.driver.calls(),
            vec![
                format!("resume {c}"),
                format!("send conn-r{c} {c} r r Some(Sending)"),
            ]
        );
    }

    /// 完成标准 7：没登录：标成失败（种类 auth、原文留着），停在队首，后面的不越过
    /// 它；点重试改回排队中，接着按顺序发。
    #[tokio::test]
    async fn auth_failure_stops_at_head_until_retry() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        *f.driver.send_failure.lock().unwrap() = Some(QueueFailure {
            kind: AUTH_FAILURE_KIND,
            message: "Authentication required".into(),
        });
        f.enqueue("a", None).await;
        f.enqueue("b", None).await;
        until_status(&f.db.conn, "a", MessageQueueStatus::Failed).await;
        let list = f.list().await;
        assert_eq!(ids(&list), ["a", "b"]);
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(list[0].failure_kind.as_deref(), Some("auth"));
        assert_eq!(
            list[0].failure_message.as_deref(),
            Some("Authentication required")
        );
        assert_eq!(list[1].status, MessageQueueStatus::Queued);

        *f.driver.send_failure.lock().unwrap() = None;
        f.driver.end_turn(c);
        settle().await;
        assert!(
            f.driver.sends().is_empty(),
            "b does not jump the failed head"
        );

        retry_message_queue_item_core(&f.db.conn, &EventEmitter::Noop, "a")
            .await
            .unwrap();
        f.pump.kick(c);
        let d = f.driver.clone();
        eventually("a sent after retry", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(" a a "));
        f.driver.end_turn(c);
        eventually("then b", || d.sends().len() == 2).await;
        assert!(f.driver.sends()[1].contains(" b b "));
    }

    /// 以失败入队的那条（旧浏览器队列交过来的）：自动发送不发它，后面的也不越过它；
    /// 点重试才发。
    #[tokio::test]
    async fn enqueued_as_failed_is_not_sent_until_retry() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        let mut p = params(c, "old", text("old"));
        p.failure_kind = Some(SEND_FAILURE_KIND.into());
        p.failure_message = Some("升级前正在发送，不确定发出去没有".into());
        enqueue_message_core(&f.db.conn, &EventEmitter::Noop, f.root.path(), p)
            .await
            .unwrap();
        f.pump.kick(c);
        f.enqueue("next", None).await;
        settle().await;
        assert!(
            f.driver.sends().is_empty(),
            "the failed head holds the queue"
        );
        let list = f.list().await;
        assert_eq!(ids(&list), ["old", "next"]);
        assert_eq!(list[0].status, MessageQueueStatus::Failed);

        retry_message_queue_item_core(&f.db.conn, &EventEmitter::Noop, "old")
            .await
            .unwrap();
        f.pump.kick(c);
        let d = f.driver.clone();
        eventually("old sent after retry", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(" old old "));
    }

    /// 接不上会话、模式切不过去：同样标成失败、停在队首，什么都没发。
    #[tokio::test]
    async fn resume_and_mode_failures_mark_failed() {
        let f = pump_fixture().await;
        *f.driver.resume_failure.lock().unwrap() =
            Some(QueueFailure::send("接不上会话：agent exited"));
        f.enqueue("x", None).await;
        until_status(&f.db.conn, "x", MessageQueueStatus::Failed).await;
        let list = f.list().await;
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(list[0].failure_kind.as_deref(), Some("send_failed"));
        assert_eq!(
            list[0].failure_message.as_deref(),
            Some("接不上会话：agent exited")
        );

        let g = pump_fixture().await;
        g.live(false);
        *g.driver.mode_failure.lock().unwrap() = Some(QueueFailure::send("切换模式失败"));
        g.enqueue("y", Some("plan")).await;
        until_status(&g.db.conn, "y", MessageQueueStatus::Failed).await;
        let list = g.list().await;
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(list[0].failure_message.as_deref(), Some("切换模式失败"));
        assert!(g.driver.sends().is_empty());
    }

    /// 已有的连接还在握手（智能体会话没起好）：不发，留在排队中；起好了、有动静
    /// 再发（不然消息只进了缓冲，握手一失败就丢了）。
    #[tokio::test]
    async fn connection_still_handshaking_holds_the_queue() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(false);
        *f.driver.not_ready.lock().unwrap() = true;
        f.enqueue("h", None).await;
        settle().await;
        assert!(f.driver.sends().is_empty(), "not sent while handshaking");
        assert_eq!(f.status("h").await, MessageQueueStatus::Queued);

        *f.driver.not_ready.lock().unwrap() = false;
        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("sent once ready", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(" h h "));
    }

    /// #2764：已有的连接一直没就绪（Claude 进程第一轮就死了、会话一直没初始化完）：
    /// 等满时限就把队首标成「智能体起不来」，不再一直留在排队中；用户点重试后重新
    /// 计时，连接就绪了照常发。
    #[tokio::test]
    async fn connection_never_ready_fails_head_as_agent_stuck() {
        let mut f = pump_fixture().await;
        f.pump = Arc::new(
            UserQueuePump::new(
                f.db.conn.clone(),
                EventEmitter::Noop,
                f.root.path().to_path_buf(),
                f.driver.clone(),
            )
            .with_recheck(StdDuration::from_millis(10))
            .with_stuck_after(StdDuration::from_millis(60)),
        );
        let c = f.conv;
        f.live(false);
        *f.driver.not_ready.lock().unwrap() = true;
        f.enqueue("s", None).await;
        settle().await;
        assert_eq!(f.status("s").await, MessageQueueStatus::Queued);

        for _ in 0..200 {
            if f.status("s").await == MessageQueueStatus::Failed {
                break;
            }
            tokio::time::sleep(StdDuration::from_millis(5)).await;
        }
        let list = f.list().await;
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(
            list[0].failure_kind.as_deref(),
            Some(AGENT_STUCK_FAILURE_KIND)
        );
        assert!(f.driver.sends().is_empty());

        // 重试：连接这回好了，照常发出
        *f.driver.not_ready.lock().unwrap() = false;
        retry_message_queue_item_core(&f.db.conn, &EventEmitter::Noop, "s")
            .await
            .unwrap();
        f.pump.kick(c);
        let d = f.driver.clone();
        eventually("sent after retry", || d.sends().len() == 1).await;
    }

    /// 切模式（要等智能体回话）期间用户编辑了队首（撤回、改了内容用同一个 id 放回
    /// 队首）：发的是改过的内容，不是切模式之前读到的旧内容。
    #[tokio::test]
    async fn head_edited_during_mode_switch_sends_new_content() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(true);
        f.enqueue("a", Some("plan")).await;
        f.enqueue("b", None).await;
        let gate = Arc::new(tokio::sync::Notify::new());
        *f.driver.mode_gate.lock().unwrap() = Some(gate.clone());
        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("mode switch started", || {
            d.calls().iter().any(|x| x.starts_with("mode "))
        })
        .await;

        delete_message_queue_item_core(&f.db.conn, &EventEmitter::Noop, f.root.path(), "a")
            .await
            .unwrap();
        let mut p = params(c, "a", text("a-edited"));
        p.mode_id = Some("plan".into());
        p.placement = EnqueuePlacement::Head;
        enqueue_message_core(&f.db.conn, &EventEmitter::Noop, f.root.path(), p)
            .await
            .unwrap();
        *f.driver.mode_gate.lock().unwrap() = None;
        gate.notify_one();
        f.pump.kick(c);

        eventually("a sent", || d.sends().len() == 1).await;
        let sends = f.driver.sends();
        assert!(
            sends[0].contains(" a a-edited "),
            "the edited content goes out, got {sends:?}"
        );
    }

    /// 切模式期间用户把后面那条排到了前面：先发新的队首，不按切模式之前读到的那条发。
    #[tokio::test]
    async fn reordered_during_mode_switch_sends_new_head_first() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(true);
        f.enqueue("a", Some("plan")).await;
        f.enqueue("b", None).await;
        let gate = Arc::new(tokio::sync::Notify::new());
        *f.driver.mode_gate.lock().unwrap() = Some(gate.clone());
        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("mode switch started", || {
            d.calls().iter().any(|x| x.starts_with("mode "))
        })
        .await;

        reorder_message_queue_core(
            &f.db.conn,
            &EventEmitter::Noop,
            c,
            vec!["b".into(), "a".into()],
        )
        .await
        .unwrap();
        *f.driver.mode_gate.lock().unwrap() = None;
        gate.notify_one();
        f.pump.kick(c);

        eventually("something sent", || !d.sends().is_empty()).await;
        let sends = f.driver.sends();
        assert!(
            sends[0].contains(" b b "),
            "b is the head now, got {sends:?}"
        );
        assert_eq!(f.status("a").await, MessageQueueStatus::Queued);
    }

    fn error_event(
        conn_id: &str,
        code: Option<&str>,
        message: &str,
    ) -> crate::acp::types::EventEnvelope {
        crate::acp::types::EventEnvelope {
            seq: 1,
            connection_id: conn_id.to_string(),
            payload: crate::acp::types::AcpEvent::Error {
                message: message.to_string(),
                agent_type: "codex".to_string(),
                code: code.map(String::from),
                details: None,
                terminal: true,
            },
        }
    }

    /// 真的连接管理器：握手做完（`external_id` 有了）才算接上。
    #[tokio::test]
    async fn wait_session_ready_waits_for_session_started() {
        let manager = crate::acp::manager::ConnectionManager::new();
        manager
            .insert_test_connection("c-ready", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        let state = manager.get_state("c-ready").await.unwrap();
        let (_tx, mut rx) = broadcast::channel(16);
        let started = tokio::spawn(async move {
            tokio::time::sleep(StdDuration::from_millis(150)).await;
            state.write().await.external_id = Some("agent-session-1".into());
        });
        let r = wait_session_ready(&manager, &mut rx, "c-ready", StdDuration::from_secs(5)).await;
        assert_eq!(r, Ok(()));
        assert!(
            started.is_finished(),
            "returned only after the session started"
        );
    }

    /// 握手时智能体说没登录、连接已经收尾删掉了：从总线上那条终止错误分出 auth，
    /// 原文留着（界面据此显示「去登录」）。
    #[tokio::test]
    async fn wait_session_ready_reports_auth_from_the_bus() {
        let manager = crate::acp::manager::ConnectionManager::new();
        let (tx, mut rx) = broadcast::channel(16);
        tx.send(Arc::new(error_event("other", None, "unrelated")))
            .unwrap();
        tx.send(Arc::new(error_event(
            "c-auth",
            Some("agent_auth_required"),
            "Please sign in",
        )))
        .unwrap();
        let r = wait_session_ready(&manager, &mut rx, "c-auth", StdDuration::from_secs(5)).await;
        assert_eq!(
            r,
            Err(QueueFailure {
                kind: AUTH_FAILURE_KIND,
                message: "Please sign in".into(),
            })
        );
    }

    /// 连接出错（还在管理器里）：按留下的 `last_error` 分类；连接没了、也没有错误事件：
    /// 接不上；一直没起好：超时，都不算接上。
    #[tokio::test]
    async fn wait_session_ready_fails_on_error_gone_and_timeout() {
        use crate::acp::session_state::SessionLastError;
        use crate::acp::types::ConnectionStatus;
        let manager = crate::acp::manager::ConnectionManager::new();
        let (_tx, mut rx) = broadcast::channel(16);

        manager
            .insert_test_connection("c-err", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        {
            let state = manager.get_state("c-err").await.unwrap();
            let mut s = state.write().await;
            s.status = ConnectionStatus::Error;
            s.last_error = Some(SessionLastError {
                message: "login needed".into(),
                code: Some("agent_auth_required".into()),
                details: None,
            });
        }
        let r = wait_session_ready(&manager, &mut rx, "c-err", StdDuration::from_secs(5)).await;
        assert_eq!(r.unwrap_err().kind, AUTH_FAILURE_KIND);

        manager
            .insert_test_connection("c-crash", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        {
            let state = manager.get_state("c-crash").await.unwrap();
            let mut s = state.write().await;
            s.status = ConnectionStatus::Error;
            s.last_error = Some(SessionLastError {
                message: "agent exited".into(),
                code: None,
                details: None,
            });
        }
        let r = wait_session_ready(&manager, &mut rx, "c-crash", StdDuration::from_secs(5)).await;
        assert_eq!(r, Err(QueueFailure::send("接不上会话：agent exited")));

        let r = wait_session_ready(&manager, &mut rx, "c-gone", StdDuration::from_secs(5)).await;
        assert_eq!(r, Err(QueueFailure::send("接不上会话：连接已经断开")));

        manager
            .insert_test_connection("c-slow", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        let r =
            wait_session_ready(&manager, &mut rx, "c-slow", StdDuration::from_millis(250)).await;
        let failure = r.unwrap_err();
        assert_eq!(failure.kind, SEND_FAILURE_KIND);
        assert!(failure.message.contains("没有就绪"), "{}", failure.message);
    }

    /// #3188：页面刷新后自己接上了这个会话（同一个智能体会话），还没发过消息，连接
    /// 没认回会话。排队区重试时自动发送要发到这条连接上（页面收得到要批准的事件），
    /// 不能另起一条页面不知道的连接。
    #[tokio::test]
    async fn resume_reuses_the_pages_connection_on_the_same_session() {
        use crate::acp::manager::ConnectionManager;
        use std::path::PathBuf;
        let db = fresh_in_memory_db().await;
        let dir = "/tmp/codeg-message-queue-r3188";
        let folder = seed_folder(&db, dir).await;
        let cid = seed_conversation(&db, folder, AgentType::Codex).await;
        conversation_service::bind_external_id(&db.conn, cid, "sess-r3188", &[])
            .await
            .unwrap();

        let manager = ConnectionManager::new();
        // 别的会话的连接：同一个智能体，不同的智能体会话，不能拿来用。
        manager
            .insert_test_connection(
                "other-conn",
                AgentType::Codex,
                Some(PathBuf::from(dir)),
                EventEmitter::Noop,
            )
            .await;
        manager
            .get_state("other-conn")
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("sess-other".into());
        // 页面那条：智能体会话起好了，没有认回会话（conversation_id 还是空的）。
        manager
            .insert_test_connection(
                "page-conn",
                AgentType::Codex,
                Some(PathBuf::from(dir)),
                EventEmitter::Noop,
            )
            .await;
        manager
            .get_state("page-conn")
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("sess-r3188".into());

        let bus = Arc::new(crate::acp::InternalEventBus::new(Arc::new(
            crate::acp::EventBusMetrics::default(),
        )));
        let driver = QueueSessionDriver::new(
            crate::commands::dispatch_send::ManagerDriver::new(
                AppDatabase {
                    conn: db.conn.clone(),
                },
                EventEmitter::Noop,
                manager.clone_ref(),
                std::env::temp_dir(),
                &bus,
            ),
            bus.clone(),
        );
        let conversation = conversation_service::get_by_id(&db.conn, cid)
            .await
            .unwrap();
        // 自动发送先看会话这一刻的样子：页面那条没认回会话，看不到。
        assert_eq!(driver.now(cid).await.conn_id, None);
        let r = driver.resume(&conversation).await;
        assert_eq!(r, Ok("page-conn".to_string()));
    }

    /// 连接层的错误分类：没登录的是 auth，别的是 send_failed（原文前加中文）。
    #[test]
    fn acp_errors_map_to_failure_kinds() {
        let auth = QueueFailure::from_acp(
            "发送失败",
            &AcpError::AgentAuthRequired("please log in".into()),
        );
        assert_eq!(auth.kind, AUTH_FAILURE_KIND);
        assert_eq!(auth.message, "please log in");
        let other = QueueFailure::from_acp("发送失败", &AcpError::ProcessExited);
        assert_eq!(other.kind, SEND_FAILURE_KIND);
        assert!(other.message.starts_with("发送失败："), "{}", other.message);
    }

    /// 完成标准 9：不套调度员的「用户插话后丢弃」：排队以后用户亲自在会话里说了话，
    /// 排着的照常发；忙的时候用户新说的接到队尾。
    #[tokio::test]
    async fn user_speaking_directly_does_not_drop_queued() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(true);
        f.enqueue("mine", None).await;
        f.driver.set(c, |n| {
            n.direct_user = Some(crate::commands::dispatch_watch::DirectUserRecord {
                at: Utc::now() + Duration::seconds(5),
                excerpt: "我自己说一句".into(),
            })
        });
        f.enqueue("later", None).await;
        assert_eq!(ids(&f.list().await), ["mine", "later"]);
        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("mine sent", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(" mine mine "));
        f.driver.end_turn(c);
        eventually("later sent", || d.sends().len() == 2).await;
        assert!(f.driver.sends()[1].contains(" later later "));
    }

    /// 发出去以后，桌面端内联图片写成的文件删掉。
    #[tokio::test]
    async fn sent_item_files_are_removed() {
        let f = pump_fixture().await;
        let c = f.conv;
        f.live(true);
        let blocks = vec![
            PromptInputBlock::Text { text: "pic".into() },
            inline_image(10),
        ];
        enqueue_message_core(
            &f.db.conn,
            &EventEmitter::Noop,
            f.root.path(),
            params(c, "pic", blocks),
        )
        .await
        .unwrap();
        let dir = item_dir(f.root.path(), c, "pic");
        assert!(dir.is_dir());
        f.pump.kick(c);
        f.driver.end_turn(c);
        let d = f.driver.clone();
        eventually("sent", || d.sends().len() == 1).await;
        eventually("files go once the message is sent", || !dir.exists()).await;
    }

    /// 完成标准 8：写入两条（加一条「正在发」）→ 重建服务（同一个库）→ 两条按顺序
    /// 各发一次；「正在发」的那条读回是失败、写明原因、不自动重发。
    #[tokio::test]
    async fn restart_resumes_queue_and_fails_in_flight() {
        let dir = tempfile::tempdir().unwrap();
        let conv;
        {
            let db = fresh_disk_db(dir.path()).await;
            let f = pump_fixture_on(db).await;
            conv = f.conv;
            for id in ["first", "second", "in-flight"] {
                enqueue_message_core(
                    &f.db.conn,
                    &EventEmitter::Noop,
                    f.root.path(),
                    params(conv, id, text(id)),
                )
                .await
                .unwrap();
            }
            let row = message_queue_item::Entity::find_by_id("in-flight".to_string())
                .one(&f.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut active: message_queue_item::ActiveModel = row.into();
            active.status = Set(MessageQueueStatus::Sending);
            active.update(&f.db.conn).await.unwrap();
            f.db.conn.close().await.unwrap();
        }

        let db = fresh_disk_db(dir.path()).await;
        let driver = Arc::new(FakeDriver::new(db.conn.clone()));
        let root = tempfile::tempdir().unwrap();
        let pump = Arc::new(
            UserQueuePump::new(
                db.conn.clone(),
                EventEmitter::Noop,
                root.path().to_path_buf(),
                driver.clone(),
            )
            .with_recheck(StdDuration::from_secs(3600)),
        );
        // 不装进全局（别的测试会被它叫醒），只做 `start` 里的两步。
        recover_message_queue_on_startup(&db.conn, root.path())
            .await
            .unwrap();
        pump.kick_all_queued().await;

        let d = driver.clone();
        eventually("first sent after restart", || d.sends().len() == 1).await;
        assert!(driver.sends()[0].contains(" first first "));
        driver.end_turn(conv);
        eventually("second sent", || d.sends().len() == 2).await;
        assert!(driver.sends()[1].contains(" second second "));
        until_status(&db.conn, "second", MessageQueueStatus::Sent).await;
        driver.end_turn(conv);
        settle().await;
        assert_eq!(driver.sends().len(), 2, "the in-flight one is not resent");
        let list = list_message_queue_core(&db.conn, conv).await.unwrap();
        assert_eq!(ids(&list), ["in-flight"]);
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(
            list[0].failure_message.as_deref(),
            Some(RESTART_FAILURE_MESSAGE)
        );
    }

    // -------- 编辑中的那条 --------

    /// 谁在改哪条的记录是全进程一份：条目 id 每个测试自己编。
    fn edit_item_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    async fn begin(f: &PumpFixture, id: &str, editor: &str, renew: bool) -> Option<MessageEdit> {
        let edit = begin_message_queue_edit_core(
            &f.db.conn,
            &EventEmitter::Noop,
            BeginMessageEditParams {
                id: id.to_string(),
                editor: editor.to_string(),
                renew,
            },
        )
        .await
        .expect("begin edit");
        f.pump.kick(f.conv);
        edit
    }

    async fn finish(
        f: &PumpFixture,
        id: &str,
        editor: &str,
        base: &str,
        action: FinishEditAction,
        blocks: Option<Vec<PromptInputBlock>>,
    ) -> Result<FinishedMessageEdit, AppCommandError> {
        let done = finish_message_queue_edit_core(
            &f.db.conn,
            &EventEmitter::Noop,
            f.root.path(),
            FinishMessageEditParams {
                id: id.to_string(),
                editor: editor.to_string(),
                base: base.to_string(),
                action,
                blocks,
            },
        )
        .await;
        f.pump.kick(f.conv);
        done
    }

    /// 这个编辑者的两分钟到了。
    fn walk_away(id: &str, editor: &str) {
        let key = (id.to_string(), editor.to_string());
        *editors().get_mut(&key).expect("is editing") = tokio::time::Instant::now();
    }

    /// 编辑中的留在队列里：这一轮结束了也不发，后面的也等着；保存以后发改过的，
    /// 再发后面的。
    #[tokio::test]
    async fn item_under_edit_stays_and_holds_the_queue_until_saved() {
        let f = pump_fixture().await;
        let (c, a, b) = (f.conv, edit_item_id(), edit_item_id());
        f.live(true);
        f.enqueue(&a, None).await;
        f.enqueue(&b, None).await;
        let edit = begin(&f, &a, "tab", false).await.expect("editable");
        assert!(!edit.was_held && !edit.elsewhere, "{edit:?}");
        assert_eq!(edit.item.blocks, text(&a));

        f.driver.end_turn(c);
        settle().await;
        assert!(f.driver.sends().is_empty(), "{:?}", f.driver.sends());
        let list = f.list().await;
        assert_eq!(ids(&list), [a.as_str(), b.as_str()]);
        assert_eq!(list[0].status, MessageQueueStatus::Failed);
        assert_eq!(list[0].failure_kind.as_deref(), Some(EDITING_FAILURE_KIND));

        let saved = finish(
            &f,
            &a,
            "tab",
            &edit.base,
            FinishEditAction::Save,
            Some(text("changed")),
        )
        .await
        .unwrap();
        assert!(saved.applied);
        let d = f.driver.clone();
        eventually("the edited one goes out", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(&format!(" {a} changed ")));
        until_status(&f.db.conn, &a, MessageQueueStatus::Sent).await;
        f.driver.end_turn(c);
        eventually("then the one behind it", || d.sends().len() == 2).await;
        assert!(f.driver.sends()[1].contains(&format!(" {b} {b} ")));
    }

    /// 取消：放回点开之前的样子。排队中的照原样发；原来就失败的还是原来的失败。
    #[tokio::test]
    async fn releasing_an_edit_restores_what_it_was() {
        let f = pump_fixture().await;
        let (a, b) = (edit_item_id(), edit_item_id());
        f.live(true);
        f.enqueue(&a, None).await;
        let mut failed = params(f.conv, &b, text("b"));
        failed.failure_kind = Some("auth".into());
        failed.failure_message = Some("请先登录".into());
        enqueue_message_core(&f.db.conn, &EventEmitter::Noop, f.root.path(), failed)
            .await
            .unwrap();
        for id in [&a, &b] {
            let edit = begin(&f, id, "tab", false).await.expect("editable");
            let done = finish(&f, id, "tab", &edit.base, FinishEditAction::Release, None)
                .await
                .unwrap();
            assert!(done.applied);
        }
        let list = f.list().await;
        assert_eq!(list[0].status, MessageQueueStatus::Queued);
        assert_eq!(list[0].failure_kind, None);
        assert_eq!(list[0].failure_message, None);
        assert_eq!(list[1].status, MessageQueueStatus::Failed);
        assert_eq!(list[1].failure_kind.as_deref(), Some("auth"));
        assert_eq!(list[1].failure_message.as_deref(), Some("请先登录"));
    }

    /// 两边同时改：先保存的算数，后保存的不收、不覆盖；别处还在改时取消不放回去。
    #[tokio::test]
    async fn the_first_save_wins_and_the_later_one_is_refused() {
        let f = pump_fixture().await;
        let a = edit_item_id();
        f.live(true);
        f.enqueue(&a, None).await;
        let one = begin(&f, &a, "one", false).await.expect("editable");
        let two = begin(&f, &a, "two", false).await.expect("editable");
        assert!(two.was_held && two.elsewhere, "{two:?}");
        assert_eq!(one.base, two.base);

        let cancelled = finish(&f, &a, "one", &one.base, FinishEditAction::Release, None)
            .await
            .unwrap();
        assert!(!cancelled.applied, "two is still at it");
        assert!(is_editing_kind(f.list().await[0].failure_kind.as_deref()));

        let one = begin(&f, &a, "one", false).await.expect("editable");
        let first = Some(text("from one"));
        let saved = finish(&f, &a, "one", &one.base, FinishEditAction::Save, first)
            .await
            .unwrap();
        assert!(saved.applied);
        assert_eq!(begin(&f, &a, "two", true).await, None, "no longer held");
        let late = Some(text("from two"));
        let refused = finish(&f, &a, "two", &two.base, FinishEditAction::Save, late)
            .await
            .unwrap();
        assert!(!refused.applied);
        assert_eq!(refused.item.expect("still queued").blocks, text("from one"));
        assert_eq!(f.list().await[0].blocks, text("from one"));
    }

    /// 已经发出去的：开不了编辑，存不回来；不认识的也一样。
    #[tokio::test]
    async fn an_item_already_out_can_not_be_edited() {
        let f = pump_fixture().await;
        let a = edit_item_id();
        f.live(false);
        f.enqueue(&a, None).await;
        until_status(&f.db.conn, &a, MessageQueueStatus::Sent).await;
        assert_eq!(begin(&f, &a, "tab", false).await, None);
        let late = Some(text("late"));
        let done = finish(&f, &a, "tab", "x", FinishEditAction::Save, late)
            .await
            .unwrap();
        assert_eq!((done.applied, done.item), (false, None));
        assert_eq!(begin(&f, &edit_item_id(), "tab", false).await, None);
        assert_eq!(f.driver.sends().len(), 1);
    }

    /// 重启：编辑中的还停着，不自动发、不当成发到一半的；照原样发就发原来的内容。
    #[tokio::test]
    async fn restart_keeps_an_item_under_edit() {
        let f = pump_fixture().await;
        let a = edit_item_id();
        f.live(true);
        f.enqueue(&a, None).await;
        begin(&f, &a, "tab", false).await.expect("editable");
        recover_message_queue_on_startup(&f.db.conn, f.root.path())
            .await
            .unwrap();
        f.driver.end_turn(f.conv);
        f.pump.kick_all_queued().await;
        settle().await;
        assert!(f.driver.sends().is_empty());
        assert_eq!(
            f.list().await[0].failure_kind.as_deref(),
            Some(EDITING_FAILURE_KIND)
        );

        assert!(
            retry_message_queue_item_core(&f.db.conn, &EventEmitter::Noop, &a)
                .await
                .unwrap()
        );
        f.pump.kick(f.conv);
        let d = f.driver.clone();
        eventually("sent as it was", || d.sends().len() == 1).await;
        assert!(f.driver.sends()[0].contains(&format!(" {a} {a} ")));
    }

    /// 侧栏「等你」：停在队首、没人在改、会话闲着才算；正在改的、这一轮还在跑的、
    /// 前面还有别的在等的都不算。
    #[tokio::test]
    async fn a_conversation_stopped_on_an_unfinished_edit_waits_for_the_user() {
        let f = pump_fixture().await;
        let (c, a, b) = (f.conv, edit_item_id(), edit_item_id());
        f.live(true);
        f.enqueue(&a, None).await;
        f.enqueue(&b, None).await;
        begin(&f, &b, "tab", false).await.expect("editable");
        walk_away(&b, "tab");
        // 等自动发送看完这一眼：不然它会赶上下面这一下，把队首发出去
        settle().await;
        f.driver.set(c, |n| n.running = false);
        assert!(f.pump.waiting_on_edit().await.is_empty(), "not the head");

        f.driver.set(c, |n| n.running = true);
        begin(&f, &a, "tab", false).await.expect("editable");
        f.driver.set(c, |n| n.running = false);
        assert!(f.pump.waiting_on_edit().await.is_empty(), "being edited");

        walk_away(&a, "tab");
        assert_eq!(f.pump.waiting_on_edit().await, [c]);
        f.driver.set(c, |n| n.running = true);
        assert!(f.pump.waiting_on_edit().await.is_empty(), "turn running");
        f.driver.set(c, |n| n.running = false);

        // 回来接着动了一下
        begin(&f, &a, "tab", true).await.expect("still held");
        assert!(f.pump.waiting_on_edit().await.is_empty(), "back at it");
        finish(&f, &a, "tab", "", FinishEditAction::Leave, None)
            .await
            .unwrap();
        assert_eq!(f.pump.waiting_on_edit().await, [c], "left it unfinished");
    }

    /// 走开的那一刻要通知各窗口重读；期间又动过的，原来那次到点不通知。
    #[tokio::test]
    async fn walking_away_is_announced_once() {
        let f = pump_fixture().await;
        let a = edit_item_id();
        f.live(true);
        f.enqueue(&a, None).await;
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut events = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster);
        let key = (a.clone(), "tab".to_string());
        let old = tokio::time::Instant::now();
        let newer = old + StdDuration::from_millis(1);
        editors().insert(key.clone(), newer);
        let conn = f.db.conn.clone();
        announce_when_away(conn.clone(), emitter.clone(), f.conv, key.clone(), old).await;
        assert!(events.try_recv().is_err(), "touched since");
        assert!(editors().contains_key(&key));
        announce_when_away(conn, emitter, f.conv, key.clone(), newer).await;
        assert_eq!(
            events.try_recv().unwrap().channel,
            MESSAGE_QUEUE_CHANGED_EVENT
        );
        assert!(!editors().contains_key(&key));
    }

    /// 保存时原来的图片还在用、又贴了一张新的：新图不能盖掉旧图（原来是先删目录
    /// 再写，按序号命名不会撞）。内容不合规的不收，那条原样停着。
    #[tokio::test]
    async fn saving_an_edit_keeps_the_images_it_still_uses() {
        let f = pump_fixture().await;
        let a = edit_item_id();
        f.live(true);
        enqueue_message_core(
            &f.db.conn,
            &EventEmitter::Noop,
            f.root.path(),
            params(f.conv, &a, vec![inline_image(3)]),
        )
        .await
        .unwrap();
        let edit = begin(&f, &a, "tab", false).await.expect("editable");
        let refused = finish(&f, &a, "tab", &edit.base, FinishEditAction::Save, None).await;
        assert!(refused.is_err(), "an empty message is refused");
        assert!(is_editing_kind(f.list().await[0].failure_kind.as_deref()));

        // 新图排在前面，序号正好是旧图的文件名
        let blocks = vec![inline_image(5), edit.item.blocks[0].clone()];
        finish(
            &f,
            &a,
            "tab",
            &edit.base,
            FinishEditAction::Save,
            Some(blocks),
        )
        .await
        .unwrap();
        let sizes: Vec<u64> = f.list().await[0]
            .blocks
            .iter()
            .map(|block| match block_attachment(block) {
                Some((Attachment::File(path), _)) => std::fs::metadata(path).unwrap().len(),
                _ => panic!("saved as a file: {block:?}"),
            })
            .collect();
        assert_eq!(sizes, [5, 3]);
    }

    #[test]
    fn file_uri_round_trips_through_hydration_decoder() {
        let path = Path::new("/tmp/codeg uploads/message-queue/7/abc#1/0.png");
        let uri = path_to_file_uri(path);
        assert_eq!(file_uri_to_path(&uri).as_deref(), Some(path));
    }
}
