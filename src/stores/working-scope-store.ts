import { create } from "zustand"
import { getActiveRemoteConnectionId } from "@/lib/transport"

// Cowork: what the sidebar's "Working" scope keeps on this browser — like the
// unread marks (`conversation-seen-store`), one record per backend, nothing in
// the database.
//
// `enabledAt` is when the scope first ran here. Sessions that ended before it
// are not taken in, so years of unread do not flood the list the day the
// feature arrives.
//
// `manual` is the sessions the user put in the scope by hand (the row menu's
// "Move to Working", or a drop on the tab), by conversation id, with when.
// They stay until the user takes them out.

const STORAGE_PREFIX = "cowork:working-scope:v1"
/** Above this hand-put sessions go — first the ones that no longer exist,
 *  then the oldest: the record must stay small enough to rewrite on every
 *  change, and ids of deleted sessions pile up. */
const MAX_MANUAL = 500

interface PersistedWorkingScope {
  enabledAt: number
  manual: Record<string, number>
}

interface WorkingScopeState extends PersistedWorkingScope {
  /** Storage scope the data below belongs to (one per backend connection). */
  scope: string | null
}

export const useWorkingScopeStore = create<WorkingScopeState>(() => ({
  scope: null,
  // Until hydrated nothing that already ended is taken in.
  enabledAt: Date.now(),
  manual: {},
}))

function currentScope(): string {
  const remoteId = getActiveRemoteConnectionId()
  return `${STORAGE_PREFIX}:${remoteId == null ? "local" : `remote-${remoteId}`}`
}

function parseManual(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== "object") return out
  for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof at === "number" && Number.isFinite(at)) out[id] = at
  }
  return out
}

function parsePersisted(raw: string | null): PersistedWorkingScope | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWorkingScope>
    if (
      typeof parsed.enabledAt !== "number" ||
      !Number.isFinite(parsed.enabledAt)
    ) {
      return null
    }
    return { enabledAt: parsed.enabledAt, manual: parseManual(parsed.manual) }
  } catch {
    return null
  }
}

function readPersisted(scope: string): PersistedWorkingScope | null {
  try {
    return parsePersisted(localStorage.getItem(scope))
  } catch {
    return null
  }
}

function writePersisted(scope: string, record: PersistedWorkingScope): boolean {
  try {
    localStorage.setItem(scope, JSON.stringify(record))
    return true
  } catch {
    // Storage full or unavailable: the record holds for this page load.
    return false
  }
}

// Hand-put sessions storage does not have: their write failed (storage full).
// Storage is what the tabs agree on, but it never heard of these — so they
// are carried over whatever is read back from it, until a write lands or
// another tab has stored the session itself: from then on storage decides.
const unsaved = new Set<string>()

function withUnsaved(
  manual: Record<string, number>,
  memory: Readonly<Record<string, number>>
): Record<string, number> {
  if (unsaved.size === 0) return manual
  const out = { ...manual }
  for (const id of unsaved) {
    if (out[id] != null) unsaved.delete(id)
    else if (memory[id] != null) out[id] = memory[id]
  }
  return out
}

// Another tab of this backend changed the record (the browser tells every
// tab but the writer): take it, so both show the same sessions.
function reloadOnForeignWrite(event: StorageEvent): void {
  const scope = useWorkingScopeStore.getState().scope
  if (scope == null || event.key !== scope) return
  const stored = parsePersisted(event.newValue)
  if (!stored) return
  const memory = useWorkingScopeStore.getState().manual
  useWorkingScopeStore.setState({
    enabledAt: stored.enabledAt,
    manual: withUnsaved(stored.manual, memory),
  })
}

let listening = false

/** Load the record for the active backend once (and again if the backend
 *  changes); the first run stamps and stores "now". Safe to call often. */
export function ensureWorkingScopeHydrated(): void {
  if (typeof window === "undefined") return
  if (!listening) {
    listening = true
    window.addEventListener("storage", reloadOnForeignWrite)
  }
  const scope = currentScope()
  if (useWorkingScopeStore.getState().scope === scope) return
  // Another backend's record: nothing unsaved carries over to it.
  unsaved.clear()
  const stored = readPersisted(scope)
  if (stored) {
    useWorkingScopeStore.setState({ scope, ...stored })
    return
  }
  const fresh: PersistedWorkingScope = { enabledAt: Date.now(), manual: {} }
  writePersisted(scope, fresh)
  useWorkingScopeStore.setState({ scope, ...fresh })
}

// One change to the hand-put sessions, made on what storage holds now rather
// than on this tab's copy (a second tab may have written since) — plus what
// this tab holds that storage never took. `touched` is the session changed.
function updateManual(
  touched: string,
  change: (manual: Record<string, number>) => Record<string, number> | null
): void {
  ensureWorkingScopeHydrated()
  const state = useWorkingScopeStore.getState()
  const scope = state.scope
  const stored = scope != null ? readPersisted(scope) : null
  const base = stored
    ? {
        enabledAt: stored.enabledAt,
        manual: withUnsaved(stored.manual, state.manual),
      }
    : { enabledAt: state.enabledAt, manual: state.manual }
  const manual = change(base.manual)
  if (!manual) return
  const next: PersistedWorkingScope = { enabledAt: base.enabledAt, manual }
  if (scope != null && writePersisted(scope, next)) {
    unsaved.clear()
  } else if (manual[touched] != null) {
    unsaved.add(touched)
  } else {
    unsaved.delete(touched)
  }
  useWorkingScopeStore.setState(next)
}

/**
 * Put a session in the Working scope by hand; it stays until taken out.
 * `exists` says whether a conversation id is still in the list: over the
 * limit, the ids of sessions that are gone make room first.
 */
export function addManualWorking(
  conversationId: number,
  exists?: (conversationId: number) => boolean
): void {
  const key = String(conversationId)
  updateManual(key, (manual) => {
    if (manual[key] != null) return null
    const next = { ...manual, [key]: Date.now() }
    const ids = Object.keys(next)
    if (ids.length > MAX_MANUAL) {
      const gone = (id: string) =>
        exists != null && id !== key && !exists(Number(id)) ? 0 : 1
      ids.sort((a, b) => gone(a) - gone(b) || next[a] - next[b])
      for (const id of ids.slice(0, ids.length - MAX_MANUAL)) delete next[id]
    }
    return next
  })
}

/** Take a hand-put session out again. */
export function removeManualWorking(conversationId: number): void {
  const key = String(conversationId)
  updateManual(key, (manual) => {
    if (manual[key] == null) return null
    const next = { ...manual }
    delete next[key]
    return next
  })
}

/** Whether the user put this session in the Working scope by hand. */
export function useIsManualWorking(conversationId: number): boolean {
  return useWorkingScopeStore((s) => s.manual[String(conversationId)] != null)
}
