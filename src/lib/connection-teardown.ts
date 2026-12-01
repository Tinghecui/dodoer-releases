/**
 * Shared gate for the ACP connection teardowns that fire on their own — no
 * user asked for them — so they can't drift apart:
 *
 *   * the tab-unmount cleanup (`shouldDisconnectOnUnmount`)
 *   * the preview-tab release (`disconnectIfIdle`), fired when the next
 *     single-click in the sidebar takes the preview slot
 *   * the provider's own unmount cleanup
 *   * the frontend idle sweep, alongside guards this predicate can't express
 *     (`connecting`, viewers, delegation children, the idle timer)
 *
 * The reconnect popover reads it too, to warn before a reconnect destroys the
 * same work.
 *
 * #2101 第 3 行：网页模式下这几条拆除都只解除这个窗口自己的订阅，不再关进程
 * （`systemTeardownDetachesOnly`）。上面这道「忙」的关只决定这个窗口的条目
 * 什么时候放下：忙着的留着，好让这一轮结束时照样提醒。
 */

import { extractAppCommandError, toErrorMessage } from "@/lib/app-error"
import { isAsyncTaskTerminal } from "@/lib/async-tasks"
import { isDesktop } from "@/lib/platform"
import type { AsyncTaskRecord, RemoteControlInfo } from "@/lib/types"

/**
 * Everything the gate weighs. Every field is required on purpose: a caller
 * that builds this from a subset of the connection fails to compile instead
 * of quietly skipping a kind of work — which is how the AIR half once went
 * missing here while the idle sweep already checked it.
 */
export interface ConnectionWork {
  status: string | null
  backgroundOutstanding: number
  asyncTasks: readonly AsyncTaskRecord[]
  remoteControl: RemoteControlInfo | null
  /** Child connection ids of the codeg delegations still running. */
  delegatedChildren: readonly string[]
  /** Cowork 加的（#2105）：后端说目标在跑（没暂停、没完成、没清除）。 */
  goalActive: boolean
}

/**
 * Work that an `acpDisconnect` would DESTROY rather than merely detach from.
 * The backend tears a connection down unconditionally, so the agent CLI dies
 * with everything running inside it:
 *
 *   * an in-flight turn, which agents record in their own transcript as an
 *     interrupted request;
 *   * launched-but-unresolved background work (async sub-agent / background
 *     shell), as the transcript watcher counts it (`backgroundOutstanding`).
 *     The watcher settles or expires the count and reports 0;
 *   * the same kind of work as the AIR async-task channel reports it. The
 *     watcher only sees work that leaves a Claude transcript trace: a codex
 *     background terminal, a Claude Monitor or workflow task, or a Grok
 *     workflow is announced here and nowhere else. ORed with the count, never
 *     summed, like the backend's `has_active_background_work`;
 *   * Claude Code's Remote Control, which runs in the agent CLI: the user
 *     handed the session to claude.ai/code or a phone. It stays until they
 *     turn it off (the backend sweep spares it too);
 *   * a codeg delegation (`delegate_to_agent`) still running. It outlives the
 *     turn that started it, and the backend cancels every sub-agent a parent
 *     has in flight when the parent goes (the backend sweep spares it too,
 *     while the child is alive);
 *   * Cowork 加的（#2105）：a Codex goal still running. Between its turns, or
 *     while a long command runs, nothing else above is set, yet disconnecting
 *     ends the goal. Paused, complete or cleared, it no longer counts (the
 *     backend sweep spares a running goal too, up to its own time limit).
 *
 * Only OWNERS need this gate: a viewer's teardown detaches and never kills
 * anything, and the sweeps skip viewers, so one left attached leaks its
 * subscription. An explicit `disconnect` ignores it by design — that path
 * carries user intent (agent switch, restart-to-apply, an explicit close).
 */
export function isConnectionBusy(conn: ConnectionWork): boolean {
  return (
    conn.status === "prompting" ||
    conn.backgroundOutstanding > 0 ||
    conn.asyncTasks.some((task) => !isAsyncTaskTerminal(task)) ||
    conn.remoteControl != null ||
    conn.delegatedChildren.length > 0 ||
    conn.goalActive
  )
}

/**
 * #2101 第 3 行：没人要求的拆除（关标签、预览被替换、界面自己的空闲清理、整个
 * 连接管理层卸载）能不能关进程。
 *
 * 网页模式下不能：同一个人别的窗口、刷新后的页面、手机可能还开着这个会话，
 * 关掉、刷新哪个窗口都只断开它自己，进程什么时候回收只由服务器的空闲回收决定
 * （打开着的窗口每 30 秒续命一次，全关了几分钟内回收）。返回 true 时这些路径
 * 只解除订阅、放下本地条目。
 *
 * 桌面 App 保持原样：只有一个主窗口，没有刷新丢身份的问题，关会话标签时空闲就
 * 断开；退出 App 时后端关掉本机全部进程。
 *
 * 用户明确要求的（重启、换智能体、删除会话、重新应用配置）走 `disconnect` 或
 * 后端的重启接口，不看这里，照旧关进程。
 */
export function systemTeardownDetachesOnly(): boolean {
  return !isDesktop()
}

// Must mirror `AcpError::ConnectionNotFound`'s code in
// src-tauri/src/acp/error.rs. If the backend enum ever renames, both sides
// must change together.
export const CONNECTION_NOT_FOUND_CODE = "connection_not_found"

/**
 * A teardown that failed because the connection was ALREADY gone — another
 * window reaped it, the agent process died, or the backend restarted. For
 * every purpose that counts as a successful teardown: the backend is holding
 * nothing, and the local entry is simply stale.
 *
 * Worth telling apart because every OTHER failure (a transport blip, a backend
 * that never processed the request) may leave the agent process ALIVE, and a
 * caller that reports "restarted, config applied" on one of those is lying —
 * the next connect can re-attach to the very process it believed it replaced.
 *
 * The message fallback mirrors the variant's `#[error("connection not found:
 * {0}")]` text: a synchronous Tauri command rejection flattens to a bare
 * message string and does not expose the error `code` (the same reason
 * `connect()` matches on the literal "is not installed").
 */
export function isConnectionGoneError(error: unknown): boolean {
  const appError = extractAppCommandError(error)
  if (appError?.code === CONNECTION_NOT_FOUND_CODE) return true
  return toErrorMessage(error).toLowerCase().includes("connection not found")
}
