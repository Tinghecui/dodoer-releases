pub mod acp;
#[cfg(feature = "tauri-runtime")]
pub mod app_update;
pub mod assistants;
/// Auto-resume after temporary API failures (both runtimes, #1192).
pub mod auto_resume;
pub mod automation;
pub mod background;
pub mod backup;
pub mod brainstorm;
#[cfg(feature = "tauri-runtime")]
pub mod browser;
/// The connection to the person's own Chrome, as the settings page drives it.
#[cfg(feature = "tauri-runtime")]
pub mod browser_chrome;
/// The browser tool group's on/off switch. Unlike `browser` itself this is not
/// desktop-only: the shared codeg-mcp plumbing reads it in both runtimes.
pub mod browser_tools;
pub mod canvas;
pub mod chat_authoring;
pub mod chat_channel;
/// How long Claude Code keeps its transcripts (Backup panel notice).
pub mod claude_retention;
pub mod claude_settings;
/// The `codeg-cli` access switch (desktop; the server's is a web handler).
#[cfg(feature = "tauri-runtime")]
pub mod cli_access;
/// Files-onto-the-OS-clipboard. Only the command itself is desktop-gated; the
/// path validation and URI encoding stay compiled in every mode so their tests
/// run without the tauri stack.
pub mod clipboard;
/// Codex's model list: user saves through the commit coordinator, and the
/// provider-list commands (both runtimes).
pub mod codex_catalog;
/// The ✨ commit message generator (both runtimes).
pub mod commit_message;
/// Computer use: sharing windows, the helper, the agent reads — the desktop
/// app's, and codeg-server's where it is let share the screen it runs on.
pub mod computer;
/// The computer-use switches. Like `browser_tools`, compiled in both runtimes:
/// the shared codeg-mcp plumbing reads them.
pub mod computer_tools;
pub mod config_sync;
/// Cowork 加的（#1815）：会话里的图片按需加载（出口去掉大图、按编号取图）。
pub mod conversation_images;
pub mod conversation_sync;
pub mod conversation_tags;
pub mod conversation_taxonomy;
pub mod conversations;
/// "New folder" in the directory browser (both runtimes).
pub mod create_directory;
pub mod custom_agents;
pub mod custom_skills;
pub mod deepseek_settings;
pub mod delegation;
pub mod dispatch_answer;
pub mod dispatch_board;
pub mod dispatch_send;
pub mod dispatch_tools;
pub mod dispatch_watch;
pub mod dispatcher;
pub mod experts;
pub mod feedback;
#[cfg(feature = "tauri-runtime")]
pub mod file_io;
pub mod folder_commands;
pub mod folder_links;
pub mod folders;
pub mod forge;
/// The `ui-render` skill and the agents it is enabled for (Skill Packs > UI).
pub mod generative_ui;
/// Cowork fork: the windows' side of lending this computer's shell to a
/// remote workspace (`docs/host-ssh.md`).
#[cfg(feature = "tauri-runtime")]
pub mod host_ssh;
/// Folder commands set to run on the desktop's own machine ("Run on this
/// computer"), even from a remote-desktop window. Desktop-only by design.
#[cfg(feature = "tauri-runtime")]
pub mod local_command;
/// Cowork fork: the windows' side of the app's child daemon.
#[cfg(feature = "tauri-runtime")]
pub mod local_daemon;
pub mod logging;
pub mod mcp;
pub mod mcp_service;
pub mod message_queue;
pub mod model_provider;
#[cfg(feature = "tauri-runtime")]
pub mod notification;
pub mod notify_sights;
pub mod office_tools;
pub mod open_in;
/// OpenCode 2's provider credentials, through OpenCode's own API (both
/// runtimes).
pub mod opencode_credentials;
pub mod pet;
pub mod project_boot;
/// Cowork fork: a model provider's address is not stored with the user's own
/// key, and what an agent had before a binding is kept for the unbind.
pub mod provider_address;
pub mod question;
pub mod quick_messages;
/// Cowork fork: an agent moves its own conversation to a new worktree or
/// project (`continue_in_worktree` / `adopt_project`).
pub mod relocate;
#[cfg(feature = "tauri-runtime")]
pub mod remote_proxy;
#[cfg(feature = "tauri-runtime")]
pub mod remote_workspace;
pub mod science;
pub mod session_info;
pub mod system_settings;
pub mod terminal;
pub mod token_usage;
pub mod turn_window;
pub mod version_control;
#[cfg(feature = "tauri-runtime")]
pub mod windows;
pub mod work_task;
pub mod jenny_loop;
pub mod jenny_progress;
pub mod workbench_apps;
pub mod workspace_file_search;
pub mod workspace_state;
#[cfg(feature = "tauri-runtime")]
pub mod workspace_windows;
/// What a removed worktree does to the workspace — shared by the branch
/// selector's delete and the to-do task engine's cleanup.
pub mod worktree_convergence;
