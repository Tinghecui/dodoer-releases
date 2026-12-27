import { create } from "zustand"

/**
 * Cowork: the drag of a sidebar session row onto the scope switch's "Working"
 * tab. HTML5 drag-and-drop on a private MIME type, like the file tree's
 * (`file-tree-dnd`) — and deliberately nothing else on the drag: no
 * `text/plain`, no file-tree type. The composer, the terminal and the file
 * tree accept by those, so none of them takes a session row for a drop of its
 * own.
 */
export const CONVERSATION_DND_MIME = "application/x-codeg-conversation"

/** The subset of `DataTransfer` used here, so tests can pass a plain mock
 *  (jsdom's does not implement `setData` / `getData` faithfully). */
export interface ConversationDragDataLike {
  setData: (format: string, data: string) => void
  getData: (format: string) => string
  readonly types: ReadonlyArray<string>
}

export function writeConversationDragData(
  dataTransfer: Pick<ConversationDragDataLike, "setData">,
  conversationId: number
): void {
  dataTransfer.setData(CONVERSATION_DND_MIME, String(conversationId))
}

/** Whether a drag carries a session row. Reads `types`, which — unlike
 *  `getData` — is available during `dragover`. */
export function hasConversationDragType(
  dataTransfer: Pick<ConversationDragDataLike, "types"> | null | undefined
): boolean {
  if (!dataTransfer) return false
  return Array.from(dataTransfer.types).includes(CONVERSATION_DND_MIME)
}

/** The dragged conversation's id, read on drop; `null` for any other drag. */
export function readConversationDragId(
  dataTransfer: Pick<ConversationDragDataLike, "getData" | "types">
): number | null {
  if (!hasConversationDragType(dataTransfer)) return null
  const raw = dataTransfer.getData(CONVERSATION_DND_MIME)
  if (!/^[1-9]\d*$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : null
}

/** A session row is being dragged right now: the Working tab shows it can
 *  take it before the pointer gets there. */
export const useConversationDragStore = create<{ active: boolean }>(() => ({
  active: false,
}))

function endConversationDrag(): void {
  setConversationDragActive(false)
}

export function setConversationDragActive(active: boolean): void {
  if (useConversationDragStore.getState().active === active) return
  useConversationDragStore.setState({ active })
  if (typeof window === "undefined") return
  // The row's own `dragend` is the normal end. It never comes when the row is
  // unmounted mid-drag (the list is virtual), so also end on what follows any
  // drag: a drop somewhere, or the pointer moving again — no pointer event
  // fires while a drag is under way.
  const events = ["dragend", "drop", "pointermove"] as const
  for (const type of events) {
    if (active) window.addEventListener(type, endConversationDrag, true)
    else window.removeEventListener(type, endConversationDrag, true)
  }
}
