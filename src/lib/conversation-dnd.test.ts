import { beforeEach, describe, expect, it } from "vitest"

import {
  CONVERSATION_DND_MIME,
  hasConversationDragType,
  readConversationDragId,
  setConversationDragActive,
  useConversationDragStore,
  writeConversationDragData,
} from "./conversation-dnd"

function transfer() {
  const data = new Map<string, string>()
  return {
    setData: (format: string, value: string) => void data.set(format, value),
    getData: (format: string) => data.get(format) ?? "",
    get types() {
      return Array.from(data.keys())
    },
  }
}

describe("conversation drag data", () => {
  beforeEach(() => useConversationDragStore.setState({ active: false }))

  it("carries the conversation id on its own type, and nothing else", () => {
    const dt = transfer()
    writeConversationDragData(dt, 42)
    expect(dt.types).toEqual([CONVERSATION_DND_MIME])
    expect(hasConversationDragType(dt)).toBe(true)
    expect(readConversationDragId(dt)).toBe(42)
  })

  // No `text/plain`, no file-tree type: the composer, a terminal and the file
  // tree all go by those, and must not take a session row for one of theirs.
  it("is not mistaken for a file-tree entry or a text drop", () => {
    const dt = transfer()
    writeConversationDragData(dt, 42)
    expect(dt.types).not.toContain("text/plain")
    expect(dt.types).not.toContain("application/x-codeg-tree-entry")
  })

  it("reads nothing from another kind of drag, or a broken payload", () => {
    const foreign = transfer()
    foreign.setData("text/plain", "42")
    expect(hasConversationDragType(foreign)).toBe(false)
    expect(readConversationDragId(foreign)).toBeNull()

    for (const bad of ["", "abc", "-3", "1.5", "0"]) {
      const dt = transfer()
      dt.setData(CONVERSATION_DND_MIME, bad)
      expect(readConversationDragId(dt)).toBeNull()
    }
  })

  it("takes only a plain positive conversation id", () => {
    for (const bad of [
      "007",
      "+7",
      " 7",
      "7 ",
      "7e2",
      "0x7",
      "7,8",
      "９",
      "99999999999999999999",
    ]) {
      const dt = transfer()
      dt.setData(CONVERSATION_DND_MIME, bad)
      expect(readConversationDragId(dt)).toBeNull()
    }
    const dt = transfer()
    dt.setData(CONVERSATION_DND_MIME, "7")
    expect(readConversationDragId(dt)).toBe(7)
  })

  // The row's own `dragend` never comes when the row is unmounted mid-drag
  // (the list is virtual): whatever follows a drag ends it instead.
  it.each(["dragend", "drop", "pointermove"])(
    "ends the drag on a window %s when the row is gone",
    (type) => {
      setConversationDragActive(true)
      expect(useConversationDragStore.getState().active).toBe(true)
      window.dispatchEvent(new Event(type))
      expect(useConversationDragStore.getState().active).toBe(false)
      // And listens no further: a later drag starts clean.
      useConversationDragStore.setState({ active: true })
      window.dispatchEvent(new Event(type))
      expect(useConversationDragStore.getState().active).toBe(true)
    }
  )
})
