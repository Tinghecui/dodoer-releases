//! Cowork fork: `codeg-cli sessions slim` 的服务端入口（`cli_session_slim`、
//! `cli_session_slim_restore`）。找会话、选解析器，然后交给 `crate::session_slim`。
//!
//! 在自己的任务里跑：客户端走掉（超时、Ctrl-C）不会把一次裁剪丢在半路上。
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::acp::manager::ConnectionManager;
use crate::db::entities::conversation::ConversationKind;
use crate::db::service::{agent_setting_service, conversation_service};
use crate::db::AppDatabase;
use crate::models::AgentType;
use crate::parsers::claude::ClaudeParser;
use crate::parsers::{AgentEnv, AgentParser};
use crate::session_slim::{self, backup, Ctx, Paths, RestoreReport, SlimError, SlimReport};

use super::service::CliError;
use super::wire::{SessionSlimRequest, SessionSlimRestoreRequest};

/// `--keep-compactions` 的上限（再大就和不裁差不多了）。
const MAX_KEEP: u32 = 1000;

fn cli_error(e: SlimError) -> CliError {
    if e.usage {
        CliError::usage(e.code, e.message)
    } else {
        CliError::execution(e.code, e.message)
    }
}

fn parser_at(env: AgentEnv) -> session_slim::ParserAt {
    Arc::new(move |base: Option<&Path>| -> Box<dyn AgentParser> {
        // 和保存、打开会话用的同一种包装（去掉内部路由帧），不然和存档对不上。
        match base {
            None => crate::parsers::build_agent_parser(AgentType::ClaudeCode, &env),
            Some(dir) => {
                crate::parsers::sanitized(ClaudeParser::for_env_at(&env, dir.to_path_buf()))
            }
        }
    })
}

/// 会话 `conversation_id` 的 Claude 会话 id 和解析器环境；别的智能体报不支持。
async fn claude_session(
    db: &AppDatabase,
    conversation_id: i32,
) -> Result<(String, AgentEnv), CliError> {
    let row = conversation_service::get_by_id(&db.conn, conversation_id)
        .await
        .map_err(|_| {
            CliError::usage(
                "session_not_found",
                format!("no conversation {conversation_id}"),
            )
        })?;
    if row.agent_type != AgentType::ClaudeCode {
        return Err(CliError::usage(
            "slim_unsupported_agent",
            format!(
                "conversation {conversation_id} is a {} conversation; only Claude Code \
                 transcripts can be slimmed",
                row.agent_type.as_wire()
            ),
        ));
    }
    let session = row
        .external_id
        .clone()
        .filter(|_| row.kind != ConversationKind::Loop)
        .ok_or_else(|| {
            CliError::usage(
                "nothing_to_slim",
                format!("conversation {conversation_id} has no Claude session yet"),
            )
        })?;
    let env = agent_setting_service::load_agent_env(&db.conn, AgentType::ClaudeCode).await;
    Ok((session, env))
}

fn ctx(manager: &ConnectionManager, data_dir: &Path) -> Ctx {
    Ctx {
        manager: manager.clone_ref(),
        paths: Paths::of(data_dir),
        settle: session_slim::DEFAULT_SETTLE,
    }
}

pub async fn slim(
    db: &AppDatabase,
    manager: &ConnectionManager,
    data_dir: &Path,
    req: &SessionSlimRequest,
) -> Result<SlimReport, CliError> {
    let keep = req
        .keep_compactions
        .unwrap_or(session_slim::DEFAULT_KEEP_COMPACTIONS as u32);
    if keep == 0 || keep > MAX_KEEP {
        return Err(CliError::usage(
            "invalid_value",
            format!("--keep-compactions must be 1–{MAX_KEEP}"),
        ));
    }
    let (session_id, env) = claude_session(db, req.conversation_id).await?;
    let transcript = ClaudeParser::for_env(&env)
        .transcript_files(&session_id)
        .into_iter()
        .next()
        .ok_or_else(|| {
            CliError::execution(
                "transcript_not_found",
                format!("the Claude transcript of session {session_id} is not on this machine"),
            )
        })?;
    let session = session_slim::Session {
        conversation_id: req.conversation_id,
        session_id,
        transcript,
        parser_at: parser_at(env),
    };
    let ctx = ctx(manager, data_dir);
    let dry_run = req.dry_run;
    let keep = keep as usize;
    tokio::spawn(async move {
        if dry_run {
            session_slim::dry_run(&ctx, session, keep).await
        } else {
            session_slim::slim(&ctx, session, keep).await
        }
    })
    .await
    .map_err(|e| CliError::execution("slim_failed", e.to_string()))?
    .map_err(cli_error)
}

pub async fn restore(
    db: &AppDatabase,
    manager: &ConnectionManager,
    data_dir: &Path,
    req: &SessionSlimRestoreRequest,
) -> Result<RestoreReport, CliError> {
    let path = PathBuf::from(&req.backup);
    if !path.is_absolute() {
        return Err(CliError::usage(
            "bad_backup",
            "the backup must be an absolute path on the machine codeg runs on",
        ));
    }
    let from = backup::open(&path).map_err(|e| {
        CliError::usage(
            "bad_backup",
            format!("{} is not a slim backup: {e}", path.display()),
        )
    })?;
    let manifest = &from.manifest;
    if manifest.agent != "claude_code" {
        return Err(CliError::usage(
            "bad_backup",
            "the backup is not of a Claude Code transcript",
        ));
    }
    let (session_id, env) = claude_session(db, manifest.conversation_id).await?;
    if session_id != manifest.session_id {
        return Err(CliError::usage(
            "bad_backup",
            format!(
                "conversation {} has moved on to another Claude session since this backup; \
                 restoring it would not be read",
                manifest.conversation_id
            ),
        ));
    }
    let found = ClaudeParser::for_env(&env)
        .transcript_files(&session_id)
        .into_iter()
        .next();
    match &found {
        Some(path) if *path != manifest.transcript => {
            return Err(CliError::usage(
                "bad_backup",
                format!(
                    "the session's transcript is now at {}, not {} as when it was backed up",
                    path.display(),
                    manifest.transcript.display()
                ),
            ))
        }
        None if !manifest.transcript.parent().is_some_and(Path::is_dir) => {
            return Err(CliError::usage(
                "bad_backup",
                format!("the directory of {} is gone", manifest.transcript.display()),
            ))
        }
        _ => {}
    }
    let session = session_slim::Session {
        conversation_id: manifest.conversation_id,
        session_id,
        transcript: manifest.transcript.clone(),
        parser_at: parser_at(env),
    };
    let ctx = ctx(manager, data_dir);
    let dry_run = req.dry_run;
    tokio::spawn(async move { session_slim::restore(&ctx, session, from, dry_run).await })
        .await
        .map_err(|e| CliError::execution("restore_failed", e.to_string()))?
        .map_err(cli_error)
}
