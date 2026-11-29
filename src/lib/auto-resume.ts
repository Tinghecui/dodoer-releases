// Auto-resume waits (#1192), as the conversation shows them.
//
// When a turn ends on a temporary service failure, the backend
// (`src-tauri/src/auto_resume`) waits and then sends a "continue" message in
// the same conversation. Every change of a wait comes on `acp://auto-resume`;
// a window that just opened (or got its connection back) asks
// `auto_resume_pending` for the waits still running. This store keeps the one
// running wait per connection so the composer dock can count it down and
// offer "cancel auto-continue".
//
// The backend owns the decision: a message the user sends, a stop, a
// disconnect or a cap ends the wait there, and the window only hears about it
// (`cleared` / `sent` / `exhausted`). Cancelling asks the backend and drops
// the row at once, so the button never looks ignored.

import { useEffect, useSyncExternalStore } from "react"

import { getTransport } from "@/lib/transport"
import {
  onTransportReconnect,
  subscribe as subscribeEvent,
} from "@/lib/platform"

export const AUTO_RESUME_EVENT = "acp://auto-resume"

export type AutoResumeClearReason =
  | "cancelled"
  | "user_message"
  | "busy"
  | "refusal"
  | "disconnected"
  | "send_failed"
  | "disabled"
  | "events_missed"

/** One update from the backend (`AutoResumeUpdate`). */
export type AutoResumeUpdate = {
  connection_id: string
  conversation_id: number | null
} & (
  | {
      state: "scheduled"
      attempt: number
      max_attempts: number
      delay_ms: number
      due_at_ms: number
      failure_title: string
    }
  | { state: "sent"; attempt: number }
  | { state: "cleared"; reason: AutoResumeClearReason }
  | { state: "exhausted"; attempts: number }
)

/** A wait still running on a connection. */
export interface AutoResumeWait {
  attempt: number
  maxAttempts: number
  /** When the "continue" goes out, in this window's clock (epoch ms). */
  dueAtMs: number
  failureTitle: string
}

let waits = new Map<string, AutoResumeWait>()
const listeners = new Set<() => void>()
/** Connections an event arrived for since the running sync started: the
 *  event is newer than whatever the pending list says about them. */
let touchedSinceSync: Set<string> | null = null

function notify(): void {
  for (const listener of listeners) listener()
}

function setWaits(next: Map<string, AutoResumeWait>): void {
  waits = next
  notify()
}

/** The due time in this window's clock. The backend's clock may differ (a
 *  server on another machine), so the wait never counts down from longer
 *  than the delay it was scheduled with. */
function localDueAt(dueAtMs: number, delayMs: number, now: number): number {
  return Math.min(dueAtMs, now + Math.max(0, delayMs))
}

/** Apply one backend update. */
export function applyAutoResumeUpdate(
  update: AutoResumeUpdate,
  now: number = Date.now()
): void {
  const conn = update.connection_id
  if (!conn) return
  touchedSinceSync?.add(conn)
  if (update.state === "scheduled") {
    const next = new Map(waits)
    next.set(conn, {
      attempt: update.attempt,
      maxAttempts: update.max_attempts,
      dueAtMs: localDueAt(update.due_at_ms, update.delay_ms, now),
      failureTitle: update.failure_title,
    })
    setWaits(next)
    return
  }
  // Sent, cleared or exhausted: nothing is waiting any more. A cap reached is
  // reported by the turn's own failure, as before.
  if (!waits.has(conn)) return
  const next = new Map(waits)
  next.delete(conn)
  setWaits(next)
}

/** Replace the waits with the backend's list, keeping what events newer
 *  than the list already said. */
function applyPending(pending: AutoResumeUpdate[], touched: Set<string>): void {
  const now = Date.now()
  const next = new Map<string, AutoResumeWait>()
  for (const [conn, wait] of waits) {
    if (touched.has(conn)) next.set(conn, wait)
  }
  for (const update of pending) {
    if (update.state !== "scheduled" || touched.has(update.connection_id)) {
      continue
    }
    next.set(update.connection_id, {
      attempt: update.attempt,
      maxAttempts: update.max_attempts,
      dueAtMs: localDueAt(update.due_at_ms, update.delay_ms, now),
      failureTitle: update.failure_title,
    })
  }
  setWaits(next)
}

async function syncPending(): Promise<void> {
  const touched = new Set<string>()
  touchedSinceSync = touched
  try {
    const pending = await getTransport().call<AutoResumeUpdate[]>(
      "auto_resume_pending"
    )
    if (touchedSinceSync === touched) applyPending(pending ?? [], touched)
  } catch {
    // An older backend without the command, or offline: events still arrive.
  } finally {
    if (touchedSinceSync === touched) touchedSinceSync = null
  }
}

/** Ask the backend to stop the wait on `connectionId`. When the request
 *  fails the wait may still be running, so the list is read again. */
export async function cancelAutoResume(connectionId: string): Promise<void> {
  if (waits.has(connectionId)) {
    const next = new Map(waits)
    next.delete(connectionId)
    setWaits(next)
  }
  touchedSinceSync?.add(connectionId)
  try {
    await getTransport().call<boolean>("auto_resume_cancel", { connectionId })
  } catch {
    await syncPending()
  }
}

export function getAutoResumeWait(
  connectionId: string | null | undefined
): AutoResumeWait | null {
  return connectionId ? (waits.get(connectionId) ?? null) : null
}

// One event listener for the whole window, held while any conversation shows
// the strip.
let holders = 0
let stopListening: (() => void) | null = null

function startListening(): () => void {
  let stopped = false
  let unlisten: (() => void) | null = null
  void subscribeEvent<AutoResumeUpdate>(AUTO_RESUME_EVENT, (update) => {
    if (!stopped) applyAutoResumeUpdate(update)
  }).then((dispose) => {
    if (stopped) dispose()
    else unlisten = dispose
    // Asked after the listener is in place, so no change falls between.
    if (!stopped) void syncPending()
  })
  const offReconnect = onTransportReconnect(() => void syncPending())
  return () => {
    stopped = true
    unlisten?.()
    offReconnect?.()
  }
}

function hold(): () => void {
  holders += 1
  if (holders === 1) stopListening = startListening()
  return () => {
    if (holders === 0) return
    holders -= 1
    if (holders === 0) {
      stopListening?.()
      stopListening = null
    }
  }
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The running wait on `connectionId`, or `null`. Keeps the window listening
 *  while mounted. */
export function useAutoResumeWait(
  connectionId: string | null | undefined
): AutoResumeWait | null {
  const listening = !!connectionId
  useEffect(() => (listening ? hold() : undefined), [listening])
  return useSyncExternalStore(
    subscribeStore,
    () => getAutoResumeWait(connectionId),
    () => null
  )
}

export function resetAutoResumeForTest(): void {
  waits = new Map()
  touchedSinceSync = null
  listeners.clear()
  stopListening?.()
  stopListening = null
  holders = 0
}
