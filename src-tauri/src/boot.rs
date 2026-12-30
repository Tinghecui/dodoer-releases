//! The daemon's startup, shared by both runtimes that host one: the desktop
//! app (`lib.rs`, the Tauri `setup` hook) and `codeg-server`
//! (`bin/codeg_server.rs`).
//!
//! Before this module each of the two carried its own copy of the same steps,
//! kept in step by "mirrors lib.rs setup" comments. Everything a daemon does
//! whatever hosts it lives here now; what stays with the hosts is what only
//! one of them has:
//!
//! * the desktop app: the tray, windows, deep links, the updater, the close
//!   behavior, the pet panel, native browser tabs, computer use on the screen
//!   it runs on, the optional embedded web server;
//! * `codeg-server`: binding the HTTP listener, the access token, proxy-JWT,
//!   signals and graceful shutdown, computer use only when asked for.
//!
//! The steps are in the order a host calls them:
//!
//! 1. [`spawn_startup_housekeeping`]: background cleanups and installs.
//! 2. [`DelegationStack::build`]: the broker and the per-tool runtime configs.
//! 3. [`apply_persisted_settings`]: stored settings into those live configs
//!    (and the terminal's), before anything can start an agent.
//! 4. The host's computer-use service, if any (it reads the configs from 3).
//! 5. [`start_delegation_service`]: the broker's socket for companions.
//! 6. [`start_chat_channels`]: chat-channel background tasks and auto-connect.
//! 7. [`spawn_daemon_services`]: the long-lived background services; the
//!    returned [`DaemonServices`] stops what has to be stopped at exit.
//!
//! Nothing here touches Tauri: events go out through [`EventEmitter`], which
//! the desktop app builds over its `AppHandle` and the server over its web
//! broadcaster. Every function that spawns must be called inside a tokio
//! runtime context (the server's `#[tokio::main]`-style runtime, or the
//! desktop's `tauri::async_runtime::block_on`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use sea_orm::DatabaseConnection;

use crate::acp::browser_tools::{BrowserToolAccess, BrowserToolsRuntimeConfig};
use crate::acp::chat_authoring::ChatAuthoringRuntimeConfig;
use crate::acp::computer_tools::{ComputerToolAccess, ComputerToolsRuntimeConfig};
use crate::acp::delegation::broker::DelegationBroker;
use crate::acp::delegation::listener::TokenRegistry;
use crate::acp::feedback::FeedbackRuntimeConfig;
use crate::acp::manager::ConnectionManager;
use crate::acp::question::QuestionRuntimeConfig;
use crate::acp::session_info::SessionInfoRuntimeConfig;
use crate::acp::InternalEventBus;
use crate::chat_channel::manager::ChatChannelManager;
use crate::db::AppDatabase;
use crate::pet_state_mapper::PetStateHandle;
use crate::web::event_bridge::{EventEmitter, WebEventBroadcaster};

/// The pieces of a running daemon both hosts own, borrowed from wherever the
/// host keeps them (Tauri managed state, or the server's `AppState`).
pub struct Daemon<'a> {
    pub conn: &'a DatabaseConnection,
    pub data_dir: &'a Path,
    pub connection_manager: &'a ConnectionManager,
    pub chat_channels: &'a ChatChannelManager,
    pub broadcaster: &'a Arc<WebEventBroadcaster>,
    pub bus: &'a Arc<InternalEventBus>,
    pub emitter: &'a EventEmitter,
    pub pet_state: &'a PetStateHandle,
    pub delegation: &'a DelegationStack,
}

impl Daemon<'_> {
    fn db(&self) -> AppDatabase {
        AppDatabase {
            conn: self.conn.clone(),
        }
    }
}

/// Step 1. Background cleanups and installs that need nothing else running:
/// stale ACP binary-cache trash and scratch directories, the bundled expert
/// and science skills, orphaned chat scratch directories, and branch labels
/// for worktree folders registered before those were seeded. All detached;
/// failures are logged and never fatal.
pub fn spawn_startup_housekeeping(
    conn: &DatabaseConnection,
    data_dir: &Path,
    emitter: &EventEmitter,
) {
    // Detached OS thread: cannot block startup, panics are caught and
    // dropped, errors are silenced, no subprocesses spawned. Anything still
    // locked is left for next startup.
    std::thread::spawn(|| {
        let _ = std::panic::catch_unwind(|| {
            crate::acp::binary_cache::migrate_legacy_root();
            crate::sweep_acp_binary_trash();
            crate::sweep_acp_scratch_dirs();
        });
    });

    // Reclaim scratch directories this process loses track of mid-session.
    // Its own timer on purpose: the ACP idle sweep is not spawned at all when
    // `CODEG_ACP_IDLE_TIMEOUT_SECS=0`, and turning off idle disconnects must
    // not also turn off disk reclamation.
    tokio::spawn(crate::scratch_sweep_task());

    // 调度员（#1730）：记下调度员文件夹的路径（codeg-mcp 注入时要用），目录已经
    // 在就重写内置规矩。在任何 agent 启动之前，同步做：只写一个小文件。
    crate::commands::dispatcher::on_startup(conn, data_dir);
    // 头脑风暴（#2067）：目录已经在就重写内置规矩，同样只写一个小文件。
    crate::commands::brainstorm::on_startup(conn, data_dir);

    // Bundled expert skills into the central store (`~/.codeg/skills/`).
    tokio::spawn(async move {
        let report = crate::commands::experts::ensure_central_experts_installed().await;
        if !report.errors.is_empty() {
            tracing::error!(
                "[Experts] install finished with {} error(s): {:?}",
                report.errors.len(),
                report.errors
            );
        } else {
            tracing::info!(
                "[Experts] install ok: installed={} updated={} pending_review={}",
                report.installed_count,
                report.updated_count,
                report.pending_user_review.len()
            );
        }
    });

    // Bundled scientific-research skills into the same central store.
    tokio::spawn(async move {
        let report = crate::commands::science::ensure_central_science_installed().await;
        if !report.errors.is_empty() {
            tracing::error!(
                "[Science] install finished with {} error(s): {:?}",
                report.errors.len(),
                report.errors
            );
        } else {
            tracing::info!(
                "[Science] install ok: installed={} updated={} pending_review={}",
                report.installed_count,
                report.updated_count,
                report.pending_user_review.len()
            );
        }
    });

    // Orphaned chat scratch dirs: pre-send drafts that never bound to a
    // conversation, plus dirs left behind by deleted chat conversations.
    // Anything still in use is left for next startup.
    {
        let conn = conn.clone();
        let data_dir = data_dir.to_path_buf();
        tokio::spawn(async move {
            match crate::commands::conversations::gc_orphan_chat_dirs_core(&conn, &data_dir).await {
                Ok(n) if n > 0 => tracing::info!(
                    "[conversations] chat-dir GC: reclaimed {n} orphan scratch dir(s)"
                ),
                Ok(_) => {}
                Err(err) => tracing::error!("[conversations] chat-dir GC failed: {err}"),
            }
        });
    }

    // Worktree folders registered before aliases were seeded at creation get
    // the branch they have checked out, so the sidebar names them by branch
    // rather than by their (long, derived) directory. Changed folders are
    // broadcast, so a client that already fetched its folder list still picks
    // them up.
    {
        let db = AppDatabase { conn: conn.clone() };
        let emitter = emitter.clone();
        tokio::spawn(async move {
            let n = crate::commands::folders::backfill_worktree_folder_aliases(&emitter, &db).await;
            if n > 0 {
                tracing::info!("[folders] labeled {n} worktree folder(s) by branch");
            }
        });
    }
}

/// Step 2. The delegation broker, its token registry and socket path, and the
/// live runtime config of every tool group a companion can be offered. The
/// broker's listener is started later ([`start_delegation_service`]), once
/// the host holds what it borrows.
#[derive(Clone)]
pub struct DelegationStack {
    pub broker: Arc<DelegationBroker>,
    pub tokens: Arc<TokenRegistry>,
    pub socket_path: PathBuf,
    pub feedback: FeedbackRuntimeConfig,
    pub question: QuestionRuntimeConfig,
    pub session_info: SessionInfoRuntimeConfig,
    pub chat_authoring: ChatAuthoringRuntimeConfig,
    pub browser_tools: BrowserToolsRuntimeConfig,
    pub computer_tools: ComputerToolsRuntimeConfig,
}

impl DelegationStack {
    pub fn build(
        connection_manager: &ConnectionManager,
        conn: &DatabaseConnection,
        data_dir: &Path,
    ) -> Self {
        let (
            broker,
            tokens,
            socket_path,
            feedback,
            question,
            session_info,
            chat_authoring,
            browser_tools,
            computer_tools,
        ) = crate::app_state::build_delegation_stack(
            connection_manager,
            conn.clone(),
            data_dir.to_path_buf(),
        );
        Self {
            broker,
            tokens,
            socket_path,
            feedback,
            question,
            session_info,
            chat_authoring,
            browser_tools,
            computer_tools,
        }
    }
}

/// Step 3. Stored settings into their live runtimes, before anything can
/// start an agent: the default shell and command-color flag every launch env
/// is built from, then the delegation depth/enable flags and each tool
/// group's switches (so even the first companion sees the configured
/// behavior), then the generative-UI skill's central copy (before any command
/// runs, so its one-time move from 0.35.0's `json-render` can never undo a
/// change made on the settings page).
pub async fn apply_persisted_settings(
    conn: &DatabaseConnection,
    connection_manager: &ConnectionManager,
    delegation: &DelegationStack,
) {
    crate::commands::system_settings::apply_persisted_terminal_settings(
        conn,
        &connection_manager.terminal_shell_config(),
    )
    .await;
    crate::commands::delegation::apply_persisted_config(conn, &delegation.broker).await;
    crate::commands::feedback::apply_persisted_feedback_config(conn, &delegation.feedback).await;
    crate::commands::question::apply_persisted_question_config(conn, &delegation.question).await;
    crate::commands::session_info::apply_persisted_session_info_config(
        conn,
        &delegation.session_info,
    )
    .await;
    crate::commands::chat_authoring::apply_persisted_chat_authoring_config(
        conn,
        &delegation.chat_authoring,
    )
    .await;
    crate::commands::browser_tools::apply_persisted_browser_tools_config(
        conn,
        &delegation.browser_tools,
    )
    .await;
    crate::commands::computer_tools::apply_persisted_computer_tools_config(
        conn,
        &delegation.computer_tools,
    )
    .await;
    crate::commands::generative_ui::install_generative_ui_skill(conn).await;
}

/// Step 5. Bind the delegation broker's socket so companion processes can
/// round-trip through it. `browser` and `computer` are the host's: native
/// browser tabs and the screen exist only where it has them.
///
/// Bound through the service handle rather than a bare `listener.run` spawn:
/// it keeps the bind error and the accept-loop handle around, so the
/// workspace status indicator can report why the broker socket is down and
/// rebind it without a restart.
pub fn start_delegation_service(
    daemon: &Daemon<'_>,
    browser: Arc<dyn BrowserToolAccess>,
    computer: Arc<dyn ComputerToolAccess>,
) {
    use crate::acp::manager::{
        ConnectionManagerFeedbackLookup, ConnectionManagerParentLookup,
        ConnectionManagerQuestionLookup,
    };

    let manager = || Arc::new(daemon.connection_manager.clone_ref());
    let listener = crate::acp::delegation::listener::DelegationListener::new(
        daemon.delegation.broker.clone(),
        daemon.delegation.tokens.clone(),
        Arc::new(ConnectionManagerParentLookup { manager: manager() }),
        Arc::new(ConnectionManagerFeedbackLookup { manager: manager() }),
        Arc::new(ConnectionManagerQuestionLookup { manager: manager() }),
        Arc::new(
            crate::commands::session_info::DbSessionInfoLookup::new(Arc::new(daemon.db()))
                .with_live(Arc::new(
                    crate::commands::session_info::ConnectionManagerLiveSessions {
                        manager: manager(),
                    },
                )),
        ),
        Arc::new(crate::work_task::EngineWorkTaskTools),
        Arc::new(crate::commands::chat_authoring::DbChatAuthoring::new(
            Arc::new(daemon.db()),
            daemon.emitter.clone(),
            daemon.delegation.chat_authoring.clone(),
        )),
        browser,
        computer,
        Arc::new(crate::acp::result_tool::ConnectionManagerResultLookup { manager: manager() }),
    );
    // Cowork fork: `continue_in_worktree` / `adopt_project`, in every host
    // that runs agents. Before any agent starts: its tools are decided at
    // launch.
    let relocate = crate::commands::relocate::RelocateTools::new(
        daemon.db(),
        daemon.emitter.clone(),
        daemon.connection_manager.clone_ref(),
        Arc::new(ConnectionManagerQuestionLookup { manager: manager() }),
    );
    crate::commands::relocate::install(Arc::new(relocate));
    // `send_to_session` / `wait_sessions` 和后端排队：连接事件从进程内的
    // 事件总线来，订阅一次。巡检（#1910）也用这一份。
    let dispatch_sessions = Arc::new(crate::commands::dispatch_send::DispatchSessions::new(
        daemon.db(),
        daemon.emitter.clone(),
        Arc::new(crate::commands::dispatch_send::ManagerDriver::new(
            daemon.db(),
            daemon.emitter.clone(),
            daemon.connection_manager.clone_ref(),
            daemon.data_dir.to_path_buf(),
            daemon.bus,
        )),
    ));
    // 调度员（#1730）：`start_session`、`get_project_memory` 这些。调用者身份由
    // listener 在调用时查，这里只接上实现。
    let dispatch = crate::commands::dispatch_tools::DispatchTools::new(
        daemon.db(),
        daemon.emitter.clone(),
        Arc::new(crate::commands::dispatch_tools::ManagerLauncher {
            db: daemon.db(),
            emitter: daemon.emitter.clone(),
            manager: daemon.connection_manager.clone_ref(),
            data_dir: daemon.data_dir.to_path_buf(),
        }),
        dispatch_sessions.clone(),
    );
    // 调度员巡检（#1910）：盯着「调度」标签里的会话，有事或到了汇总的时候往调度员
    // 当前对话里发一条「〔巡检〕」消息。名单在标签里，待发的只在内存。
    let dispatch_watch = Arc::new(crate::commands::dispatch_watch::DispatchWatch::new(
        daemon.db(),
        daemon.data_dir.to_path_buf(),
        Arc::new(crate::commands::dispatch_watch::ManagerWatchEyes {
            db: daemon.db(),
            manager: daemon.connection_manager.clone_ref(),
        }),
        dispatch_sessions.clone(),
        Arc::new(crate::commands::dispatch_watch::SystemClock),
    ));
    dispatch_watch
        .clone()
        .spawn(crate::commands::dispatch_watch::WATCH_TICK);
    // 定时消息：到点照 `send_to_session` 的路发，没发出去的经巡检告诉调度员；空闲回收
    // 停掉还挂着后台任务的连接时，名单里的会话也经巡检报。这里只接上（工具马上能用），
    // 到点发送的任务在 `spawn_daemon_services` 里、生命周期订阅之后才起。
    crate::commands::dispatch_schedule::install(Arc::new(
        crate::commands::dispatch_schedule::DispatchScheduler::new(
            daemon.db(),
            Arc::new(crate::commands::dispatch_schedule::SessionsSender(
                dispatch_sessions,
            )),
            dispatch_watch.clone(),
        ),
    ));
    crate::commands::dispatch_schedule::spawn_reap_reporter(daemon.db(), dispatch_watch);
    // `get_pending_prompt` / `answer_session_prompt`：回答走界面按钮的同一组方法。
    let dispatch = dispatch.with_answers(Arc::new(
        crate::commands::dispatch_answer::DispatchAnswers::new(
            daemon.db(),
            daemon.emitter.clone(),
            Arc::new(crate::commands::dispatch_answer::ManagerPromptDriver {
                manager: daemon.connection_manager.clone_ref(),
            }),
        ),
    ));
    crate::commands::dispatch_tools::install(Arc::new(dispatch));
    // 头脑风暴（#2067）：`brainstorm_result`。调用者身份同样由 listener 在调用时查。
    crate::commands::brainstorm::install(Arc::new(
        crate::commands::brainstorm::BrainstormTools::new(daemon.db(), daemon.emitter.clone()),
    ));
    let service = crate::acp::delegation::service::DelegationService::new(
        listener,
        daemon.delegation.socket_path.clone(),
    );
    crate::acp::delegation::service::install(service.clone());
    tokio::spawn(async move {
        if let Err(e) = service.start().await {
            tracing::error!("[delegation] listener failed to start: {e}");
        }
    });
}

/// Step 6. Chat channels: hand the manager to the connection manager, then
/// start the event subscribers, command dispatcher, daily-report scheduler,
/// and auto-connect every enabled channel. The hand-over comes first: a
/// `/new` that landed before it would write its live ACP title against an
/// `install_chat_channel` that hasn't happened yet, and skip the topic rename
/// for good.
///
/// Resolves once auto-connect has been attempted for every channel. The
/// desktop app spawns it (no window waits on a network round-trip); the
/// server awaits it before it binds.
pub fn start_chat_channels(
    daemon: &Daemon<'_>,
) -> impl std::future::Future<Output = ()> + Send + 'static {
    daemon
        .connection_manager
        .install_chat_channel(daemon.chat_channels.clone_ref());
    let channels = daemon.chat_channels.clone_ref();
    let broadcaster = daemon.broadcaster.clone();
    let bus = daemon.bus.clone();
    let conn = daemon.conn.clone();
    let data_dir = daemon.data_dir.to_path_buf();
    let manager = daemon.connection_manager.clone_ref();
    let emitter = daemon.emitter.clone();
    async move {
        channels
            .start_background(broadcaster, bus, conn, data_dir, manager, emitter)
            .await;
    }
}

/// What [`spawn_daemon_services`] may leave out on a given host.
pub struct DaemonOptions {
    /// The config-sync uploader (WebDAV). Off where uploading the stored
    /// configuration — API keys included — is not the user's to decide.
    pub config_sync: bool,
}

/// Step 7. The long-lived background services:
///
/// * the LifecycleSubscriber (cross-connection DB writes off the emit hot
///   path; resolves a delegation child's pending `delegate_to_agent` with the
///   broker, which is why it comes after [`DelegationStack::build`]);
/// * the pet state mapper (`pet://state` / `pet://oneshot`, to a webview or a
///   `/pet` browser alike);
/// * the ACP idle sweep and the office-watch preview sweep;
/// * the Apps page (`auto` services started, health watched);
/// * the automation engine; the work-task engine and, only beside it, the
///   repository panel's auto-processing (it mints tasks unattended). One of
///   each per process;
/// * the config-sync uploader, unless [`DaemonOptions::config_sync`] is off.
pub fn spawn_daemon_services(daemon: &Daemon<'_>, options: &DaemonOptions) -> DaemonServices {
    // `subscribe()` runs synchronously inside the task constructor, before
    // the future is returned, so subscribe-before-spawn holds.
    tokio::spawn(crate::acp::lifecycle_subscriber_task(
        daemon.conn.clone(),
        daemon.connection_manager.clone_ref(),
        daemon.bus.clone(),
        Some(daemon.delegation.broker.clone()),
    ));

    // 用户排队消息（#2745）的自动发送。放在生命周期订阅之后：续发出去的那一轮要有人
    // 写库；服务端在这之前已经认领完热升级交过来的连接（`handoff::adopt`），不会因为
    // 看不到那些连接又另起一个进程。启动时先把上次停下时「正在发」的那条标成失败
    // （不自动重发）、清掉 7 天前已发的去重记录，做完才开始发，然后给每个有排队消息
    // 的会话起任务。
    tokio::spawn(
        Arc::new(crate::commands::message_queue::UserQueuePump::new(
            daemon.conn.clone(),
            daemon.emitter.clone(),
            crate::paths::codeg_uploads_root(),
            Arc::new(crate::commands::message_queue::QueueSessionDriver::new(
                crate::commands::dispatch_send::ManagerDriver::new(
                    daemon.db(),
                    daemon.emitter.clone(),
                    daemon.connection_manager.clone_ref(),
                    daemon.data_dir.to_path_buf(),
                    daemon.bus,
                ),
                daemon.bus.clone(),
            )),
        ))
        .start(),
    );

    // 调度员的定时消息（`commands::dispatch_schedule`）：和上面的用户排队一样放在生命周期
    // 订阅之后、热升级交过来的连接认领完以后，重启后补发的那几条才不会另起一个进程、
    // 也不会漏掉这一轮的事件。没接上（`start_delegation_service` 没跑）就不起。
    if let Some(schedule) = crate::commands::dispatch_schedule::installed() {
        Arc::clone(schedule).spawn(crate::commands::dispatch_schedule::SCHEDULE_TICK);
    }

    // Cowork fork (dodoer #1294): a finished turn re-saves its conversation
    // into the local history (`history_store`), and the first start saves the
    // existing ones in the background, throttled. Subscribes before it
    // returns, like the subscriber above.
    tokio::spawn(crate::history_capture::history_capture_task(
        daemon.conn.clone(),
        daemon.connection_manager.clone_ref(),
        daemon.bus.clone(),
        daemon.data_dir.to_path_buf(),
    ));

    // ACP events come through the typed bus; folder/app side-channels stay on
    // the JSON broadcaster.
    tokio::spawn(crate::pet_state_mapper::pet_state_subscriber_task(
        daemon.bus.clone(),
        daemon.broadcaster.clone(),
        daemon.emitter.clone(),
        daemon.pet_state.clone(),
    ));

    // Connections abandoned without an explicit disconnect (window or tab
    // closed without teardown, panic survivors) are reaped. Override the
    // 60-second default via `CODEG_ACP_IDLE_TIMEOUT_SECS` (`0` disables).
    if let Some(idle_timeout) = crate::acp::idle_timeout_from_env() {
        tokio::spawn(crate::acp::idle_sweep_task(
            daemon.connection_manager.clone_ref(),
            idle_timeout,
            std::time::Duration::from_secs(crate::acp::SWEEP_INTERVAL_SECS),
        ));
    }

    // Office watch preview servers: reap dead children + ref0 stragglers
    // (live previews are never swept). Override via
    // `CODEG_OFFICE_WATCH_IDLE_TIMEOUT_SECS` (`0` disables).
    if let Some(idle_timeout) = crate::office_watch::idle_timeout_from_env() {
        tokio::spawn(crate::office_watch::office_watch_idle_sweep_task(
            idle_timeout,
            std::time::Duration::from_secs(crate::office_watch::SWEEP_INTERVAL_SECS),
        ));
    }

    // Keeps the Codex model list codeg published current (a provider list
    // past its age, a codex upgraded outside codeg) and clears what a release
    // left behind. One per process: upstream spawns it from the desktop setup
    // and from `codeg-server` separately; both come through here.
    if let Some(scheduler) = crate::acp::codex_catalog_refresh::build(daemon.emitter.clone()) {
        tokio::spawn(crate::acp::codex_catalog_refresh::run(scheduler));
    }
    // A Codex unbind the last run left half done: its files are put back in
    // line with the settings row (upstream #1282).
    {
        let db = daemon.db();
        tokio::spawn(async move {
            crate::commands::codex_catalog::settle_interrupted_unbind(&db).await;
        });
    }

    tokio::spawn(crate::workbench_apps::boot(
        daemon.db(),
        daemon.emitter.clone(),
    ));

    if let Some(engine) = crate::automation::build_engine(
        daemon.db(),
        daemon.connection_manager.clone_ref(),
        daemon.emitter.clone(),
        daemon.bus.clone(),
        daemon.data_dir.to_path_buf(),
    ) {
        tokio::spawn(crate::automation::run_automation_engine(engine));
    }

    if let Some(engine) = crate::work_task::build_task_engine(
        daemon.db(),
        daemon.connection_manager.clone_ref(),
        daemon.emitter.clone(),
        daemon.bus.clone(),
        daemon.data_dir.to_path_buf(),
    ) {
        tokio::spawn(crate::work_task::run_task_engine(engine));
        if let Some(processor) = crate::forge::auto::build(daemon.db(), daemon.emitter.clone()) {
            tokio::spawn(crate::forge::auto::run(processor));
        }
    }

    // Auto-resume after temporary API failures (#1192): a turn that ended on
    // a 5xx, an overload or a rate limit is continued in the same
    // conversation after a backoff. One per process.
    if let Some(task) = crate::auto_resume::start(
        daemon.connection_manager.clone_ref(),
        daemon.db(),
        daemon.emitter.clone(),
        daemon.bus.clone(),
    ) {
        tokio::spawn(task);
    }

    // Sleeps a minute, then compares the configuration's hash every interval
    // and uploads only when it changed; reads its settings every tick, so
    // toggling sync takes effect without a restart. Does nothing at all until
    // a WebDAV endpoint is configured.
    if options.config_sync {
        let conn = daemon.conn.clone();
        let emitter = Arc::new(daemon.emitter.clone());
        tokio::spawn(async move {
            crate::commands::config_sync::auto_sync::run_auto_sync_loop(
                conn,
                emitter,
                crate::commands::config_sync::APP_VERSION.to_string(),
            )
            .await;
        });
    }

    spawn_fork_services(daemon);

    DaemonServices { _private: () }
}

/// jenny fork: services that exist only in this fork, kept to this one place
/// so the rest of the module stays upstream's. One sidebar row per folder with
/// Jenny Loops.
fn spawn_fork_services(daemon: &Daemon<'_>) {
    tokio::spawn(crate::commands::jenny_loop::loop_conversation_sync_task(
        daemon.conn.clone(),
        daemon.emitter.clone(),
    ));
}

/// Handle on what [`spawn_daemon_services`] started that outlives a dropped
/// task: child processes in process groups of their own, which no signal to
/// this process reaches.
#[must_use = "call `stop` at exit, or the Apps page's services outlive the daemon"]
#[derive(Clone)]
pub struct DaemonServices {
    _private: (),
}

impl DaemonServices {
    /// Release the office-watch preview servers (`kill_on_drop` is the
    /// backstop, but this frees their ports promptly) and stop the Apps
    /// page's services this daemon started. Idempotent.
    pub fn stop(&self) {
        crate::office_watch::stop_all_office_watches();
        crate::workbench_apps::stop_all();
    }
}
