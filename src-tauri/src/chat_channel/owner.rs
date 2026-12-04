//! Each chat channel answers to one person, its owner.
//!
//! A bot token or a QR login only proves which bot is ours, not who is talking
//! to it: anyone who can reach the bot (a Telegram group member, someone who
//! found the bot's name) gets the same commands as the user. So the first
//! person to send `<prefix>bind <code>` with a code made in settings becomes
//! the channel's owner, and from then on the dispatcher only acts on that
//! sender's messages and button presses. Everyone else is dropped before the
//! message is logged or dispatched.
//!
//! The owner is the backend's own sender id (Telegram user id, Lark `open_id`,
//! WeChat user id), kept in `app_metadata` under `chat_channel_owner:<id>`.
//! A channel with no owner (new, or from before owners existed) acts on
//! nothing and answers commands with how to bind; nobody is trusted
//! implicitly, because no channel config names the person.

use rand::Rng;
use sea_orm::DatabaseConnection;
use sha2::{Digest, Sha256};

use super::i18n::{self, Lang};
use super::types::RichMessage;
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;

const OWNER_KEY_PREFIX: &str = "chat_channel_owner:";
const BIND_CODE_KEY_PREFIX: &str = "chat_channel_bind_code:";

/// How long a bind code from settings stays usable.
pub const BIND_CODE_TTL_SECS: i64 = 600;
/// Wrong codes tried against one bind code before it is thrown away.
const BIND_CODE_MAX_FAILURES: u32 = 5;
const BIND_CODE_LEN: usize = 8;
/// No 0/O or 1/I, so a code read off the screen is typed right.
const BIND_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

fn owner_key(channel_id: i32) -> String {
    format!("{OWNER_KEY_PREFIX}{channel_id}")
}

fn bind_code_key(channel_id: i32) -> String {
    format!("{BIND_CODE_KEY_PREFIX}{channel_id}")
}

pub async fn get_owner(
    db: &DatabaseConnection,
    channel_id: i32,
) -> Result<Option<String>, DbError> {
    app_metadata_service::get_value(db, &owner_key(channel_id)).await
}

/// Forget the owner and any unused bind code.
pub async fn clear_owner(db: &DatabaseConnection, channel_id: i32) -> Result<(), DbError> {
    app_metadata_service::delete_value(db, &bind_code_key(channel_id)).await?;
    app_metadata_service::delete_value(db, &owner_key(channel_id)).await
}

/// A fresh bind code for the channel, replacing any earlier one. Returns the
/// code and when it stops working (unix seconds). Only its hash is stored.
pub async fn create_bind_code(
    db: &DatabaseConnection,
    channel_id: i32,
) -> Result<(String, i64), DbError> {
    let code = random_code();
    let expires_at = chrono::Utc::now().timestamp() + BIND_CODE_TTL_SECS;
    let stored = StoredCode {
        hash: hash_code(&code),
        expires_at,
        failures: 0,
    };
    app_metadata_service::upsert_value(db, &bind_code_key(channel_id), &stored.encode()).await?;
    Ok((code, expires_at))
}

fn random_code() -> String {
    let mut rng = rand::thread_rng();
    (0..BIND_CODE_LEN)
        .map(|_| BIND_CODE_ALPHABET[rng.gen_range(0..BIND_CODE_ALPHABET.len())] as char)
        .collect()
}

/// Upper-case, and drop the spaces and dashes people add when retyping.
fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn hash_code(code: &str) -> String {
    format!("{:x}", Sha256::digest(normalize_code(code).as_bytes()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct StoredCode {
    hash: String,
    expires_at: i64,
    failures: u32,
}

impl StoredCode {
    fn encode(&self) -> String {
        format!("{}:{}:{}", self.hash, self.expires_at, self.failures)
    }

    fn decode(value: &str) -> Option<Self> {
        let mut parts = value.split(':');
        let hash = parts.next()?.to_string();
        let expires_at = parts.next()?.parse().ok()?;
        let failures = parts.next()?.parse().ok()?;
        Some(Self {
            hash,
            expires_at,
            failures,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum BindOutcome {
    Bound,
    /// Wrong, expired, used up, or never made.
    Rejected,
    /// The code was right but someone else got there first.
    AlreadyBound,
}

/// Make `sender_id` the owner if `code` is the channel's current bind code.
/// A matching code is used up whatever happens next; a wrong one counts
/// against it.
pub async fn try_bind(
    db: &DatabaseConnection,
    channel_id: i32,
    sender_id: &str,
    code: &str,
) -> Result<BindOutcome, DbError> {
    let key = bind_code_key(channel_id);
    let Some(stored) = app_metadata_service::get_value(db, &key)
        .await?
        .as_deref()
        .and_then(StoredCode::decode)
    else {
        return Ok(BindOutcome::Rejected);
    };

    if stored.expires_at <= chrono::Utc::now().timestamp() {
        app_metadata_service::delete_value(db, &key).await?;
        return Ok(BindOutcome::Rejected);
    }

    if !constant_time_eq(hash_code(code).as_bytes(), stored.hash.as_bytes()) {
        let failures = stored.failures + 1;
        if failures >= BIND_CODE_MAX_FAILURES {
            app_metadata_service::delete_value(db, &key).await?;
        } else {
            let updated = StoredCode { failures, ..stored };
            app_metadata_service::upsert_value(db, &key, &updated.encode()).await?;
        }
        return Ok(BindOutcome::Rejected);
    }

    app_metadata_service::delete_value(db, &key).await?;
    let inserted =
        app_metadata_service::insert_if_absent(db, &owner_key(channel_id), sender_id).await?;
    Ok(if inserted {
        BindOutcome::Bound
    } else {
        BindOutcome::AlreadyBound
    })
}

/// What the dispatcher does with one incoming message.
#[derive(Debug)]
pub enum Gate {
    /// From the owner: log and dispatch as usual.
    Allow,
    /// Not acted on, not logged, no reply.
    Drop,
    /// Not acted on; send this reply instead.
    Reply(RichMessage),
}

/// `<prefix>bind <code>`, with Telegram's `@botname` suffix allowed on the
/// command word. Returns the code, which may be empty.
fn parse_bind_command<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(prefix)?;
    let (word, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let word = word.split('@').next().unwrap_or(word);
    word.eq_ignore_ascii_case("bind").then_some(args.trim())
}

/// Decide whether a message from `sender_id` may be acted on. Fails closed: a
/// database error drops the message.
pub async fn check_sender(
    db: &DatabaseConnection,
    channel_id: i32,
    sender_id: &str,
    text: &str,
    is_callback: bool,
    prefix: &str,
    lang: Lang,
) -> Gate {
    if sender_id.is_empty() {
        tracing::warn!("[ChatChannel] dropped message without sender on channel={channel_id}");
        return Gate::Drop;
    }

    let owner = match get_owner(db, channel_id).await {
        Ok(owner) => owner,
        Err(e) => {
            tracing::warn!("[ChatChannel] owner lookup failed on channel={channel_id}: {e}");
            return Gate::Drop;
        }
    };

    if let Some(owner) = owner {
        if owner == sender_id {
            return Gate::Allow;
        }
        tracing::warn!(
            "[ChatChannel] dropped non-owner message channel={channel_id} sender={sender_id}"
        );
        return Gate::Drop;
    }

    if is_callback {
        tracing::warn!("[ChatChannel] dropped button press on channel={channel_id} with no owner");
        return Gate::Drop;
    }

    if let Some(code) = parse_bind_command(text, prefix) {
        if code.is_empty() {
            return Gate::Reply(not_bound_message(lang, prefix));
        }
        return match try_bind(db, channel_id, sender_id, code).await {
            Ok(BindOutcome::Bound) => {
                tracing::info!(
                    "[ChatChannel] channel={channel_id} bound to owner sender={sender_id}"
                );
                Gate::Reply(
                    RichMessage::info(i18n::owner_bound_body(lang, prefix))
                        .with_title(i18n::owner_bound_title(lang)),
                )
            }
            Ok(BindOutcome::AlreadyBound) => Gate::Drop,
            Ok(BindOutcome::Rejected) => {
                tracing::warn!(
                    "[ChatChannel] rejected bind code on channel={channel_id} sender={sender_id}"
                );
                Gate::Reply(RichMessage::error(i18n::bind_code_rejected(lang)))
            }
            Err(e) => {
                tracing::warn!("[ChatChannel] bind failed on channel={channel_id}: {e}");
                Gate::Drop
            }
        };
    }

    if text.starts_with(prefix) {
        tracing::info!("[ChatChannel] ignored command on channel={channel_id} with no owner");
        return Gate::Reply(not_bound_message(lang, prefix));
    }
    Gate::Drop
}

fn not_bound_message(lang: Lang, prefix: &str) -> RichMessage {
    RichMessage::info(i18n::owner_not_bound_body(lang, prefix))
        .with_title(i18n::owner_not_bound_title(lang))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;

    async fn gate(db: &DatabaseConnection, sender: &str, text: &str) -> Gate {
        check_sender(db, 7, sender, text, false, "/", Lang::En).await
    }

    #[test]
    fn bind_command_parsing() {
        assert_eq!(parse_bind_command("/bind ABCD2345", "/"), Some("ABCD2345"));
        assert_eq!(
            parse_bind_command("/BIND  abcd2345 ", "/"),
            Some("abcd2345")
        );
        assert_eq!(
            parse_bind_command("/bind@my_bot ABCD2345", "/"),
            Some("ABCD2345")
        );
        assert_eq!(parse_bind_command("/bind", "/"), Some(""));
        assert_eq!(parse_bind_command("/binder x", "/"), None);
        assert_eq!(parse_bind_command("bind ABCD2345", "/"), None);
        assert_eq!(parse_bind_command("!bind ABCD2345", "!"), Some("ABCD2345"));
    }

    #[test]
    fn codes_use_the_unambiguous_alphabet() {
        let code = random_code();
        assert_eq!(code.len(), BIND_CODE_LEN);
        assert!(code.bytes().all(|b| BIND_CODE_ALPHABET.contains(&b)));
        assert_eq!(hash_code(&code.to_lowercase()), hash_code(&code));
    }

    #[tokio::test]
    async fn unbound_channel_acts_on_nothing() {
        let db = fresh_in_memory_db().await;

        let command = gate(&db.conn, "u1", "/task hi").await;
        assert!(matches!(command, Gate::Reply(_)));
        assert!(matches!(gate(&db.conn, "u1", "hello").await, Gate::Drop));
        let pressed = check_sender(&db.conn, 7, "u1", "", true, "/", Lang::En).await;
        assert!(matches!(pressed, Gate::Drop));
        assert!(matches!(gate(&db.conn, "", "/task hi").await, Gate::Drop));
    }

    #[tokio::test]
    async fn right_code_binds_and_others_are_dropped() {
        let db = fresh_in_memory_db().await;
        let (code, _) = create_bind_code(&db.conn, 7).await.unwrap();

        let bind = format!("/bind {}", code.to_lowercase());
        assert!(matches!(
            gate(&db.conn, "owner", &bind).await,
            Gate::Reply(_)
        ));
        let owner = get_owner(&db.conn, 7).await.unwrap();
        assert_eq!(owner.as_deref(), Some("owner"));

        assert!(matches!(
            gate(&db.conn, "owner", "/task hi").await,
            Gate::Allow
        ));
        for text in ["/task hi", "/approve always", "/folder /", "hello"] {
            let decision = gate(&db.conn, "intruder", text).await;
            assert!(matches!(decision, Gate::Drop), "{text}");
        }
        let pressed = check_sender(&db.conn, 7, "intruder", "", true, "/", Lang::En).await;
        assert!(matches!(pressed, Gate::Drop));

        // Used up: the same code cannot rebind the channel.
        assert!(matches!(
            gate(&db.conn, "intruder", &bind).await,
            Gate::Drop
        ));
        let owner = get_owner(&db.conn, 7).await.unwrap();
        assert_eq!(owner.as_deref(), Some("owner"));
    }

    #[tokio::test]
    async fn wrong_codes_use_up_the_code() {
        let db = fresh_in_memory_db().await;
        let (code, _) = create_bind_code(&db.conn, 7).await.unwrap();

        for _ in 0..BIND_CODE_MAX_FAILURES {
            let outcome = try_bind(&db.conn, 7, "intruder", "WRONG000").await.unwrap();
            assert_eq!(outcome, BindOutcome::Rejected);
        }
        let outcome = try_bind(&db.conn, 7, "owner", &code).await.unwrap();
        assert_eq!(outcome, BindOutcome::Rejected);
        assert_eq!(get_owner(&db.conn, 7).await.unwrap(), None);
    }

    #[tokio::test]
    async fn expired_code_is_rejected() {
        let db = fresh_in_memory_db().await;
        let stored = StoredCode {
            hash: hash_code("ABCD2345"),
            expires_at: chrono::Utc::now().timestamp() - 1,
            failures: 0,
        };
        app_metadata_service::upsert_value(&db.conn, &bind_code_key(7), &stored.encode())
            .await
            .unwrap();

        let outcome = try_bind(&db.conn, 7, "owner", "ABCD2345").await.unwrap();
        assert_eq!(outcome, BindOutcome::Rejected);
        assert_eq!(get_owner(&db.conn, 7).await.unwrap(), None);
    }

    #[tokio::test]
    async fn clearing_lets_a_new_code_bind_someone_else() {
        let db = fresh_in_memory_db().await;
        let (code, _) = create_bind_code(&db.conn, 7).await.unwrap();
        try_bind(&db.conn, 7, "old", &code).await.unwrap();

        clear_owner(&db.conn, 7).await.unwrap();
        assert_eq!(get_owner(&db.conn, 7).await.unwrap(), None);

        let (code, _) = create_bind_code(&db.conn, 7).await.unwrap();
        let outcome = try_bind(&db.conn, 7, "new", &code).await.unwrap();
        assert_eq!(outcome, BindOutcome::Bound);
        assert_eq!(
            get_owner(&db.conn, 7).await.unwrap().as_deref(),
            Some("new")
        );
    }
}
