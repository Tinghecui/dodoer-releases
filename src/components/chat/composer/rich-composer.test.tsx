import { act, render, waitFor } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { MOBILE_LAYOUT_QUERY } from "@/lib/in-page-navigation"

import { PLACEHOLDER_PROBE_ATTR } from "./placeholder-hit"
import { RichComposer, type RichComposerHandle } from "./rich-composer"

/** Wait until the editor has mounted (immediatelyRender:false makes it async). */
async function mount(props: React.ComponentProps<typeof RichComposer> = {}) {
  const ref = createRef<RichComposerHandle>()
  const result = render(<RichComposer ref={ref} {...props} />)
  // Generous timeout: editor construction (ProseMirror + React node view) can
  // be slow under parallel worker CPU contention.
  await waitFor(() => expect(ref.current?.getEditor()).not.toBeNull(), {
    timeout: 5000,
  })
  return { ref, ...result }
}

describe("RichComposer", () => {
  it("mounts and reports an empty document via the handle", async () => {
    const { ref } = await mount()
    expect(ref.current?.isEmpty()).toBe(true)
    expect(ref.current?.getText()).toBe("")
  })

  it("paints the placeholder on the empty document", async () => {
    const { ref, container } = await mount({ placeholder: "Ask anything" })
    expect(ref.current).not.toBeNull()
    expect(
      container.querySelector('[data-placeholder="Ask anything"]')
    ).not.toBeNull()
  })

  it("exposes an accessible multiline textbox", async () => {
    const { container } = await mount({ ariaLabel: "Message" })
    const textbox = container.querySelector('[role="textbox"]')
    expect(textbox).not.toBeNull()
    expect(textbox).toHaveAttribute("aria-multiline", "true")
    expect(textbox).toHaveAttribute("aria-label", "Message")
  })

  // Cowork: a host whose hint changes with its state (connecting, the agent
  // responding) keeps the textbox's name fixed; the hint goes to
  // aria-placeholder, and only while it says something the name does not.
  it("keeps its name while the hint changes, exposing the hint as aria-placeholder", async () => {
    const { ref, container, rerender } = await mount({
      ariaLabel: "Send a message...",
      placeholder: "Connecting...",
    })
    const textbox = container.querySelector('[role="textbox"]')
    expect(textbox).toHaveAttribute("aria-label", "Send a message...")
    expect(textbox).toHaveAttribute("aria-placeholder", "Connecting...")

    rerender(
      <RichComposer
        ref={ref}
        ariaLabel="Send a message..."
        placeholder="Send a message..."
      />
    )
    await waitFor(() => expect(textbox).not.toHaveAttribute("aria-placeholder"))
    expect(textbox).toHaveAttribute("aria-label", "Send a message...")

    rerender(
      <RichComposer
        ref={ref}
        ariaLabel="Send a message..."
        placeholder="Claude Code is responding..."
      />
    )
    await waitFor(() =>
      expect(textbox).toHaveAttribute(
        "aria-placeholder",
        "Claude Code is responding..."
      )
    )
    expect(textbox).toHaveAttribute("aria-label", "Send a message...")
  })

  it("round-trips text through the handle and notifies onChange", async () => {
    const onChange = vi.fn()
    const { ref } = await mount({ onChange })

    act(() => {
      ref.current?.setText("hello **world**")
    })

    // Plain text: the markdown-looking syntax is preserved literally.
    expect(ref.current?.getText()).toContain("**world**")
    expect(ref.current?.isEmpty()).toBe(false)
    expect(onChange).toHaveBeenCalled()
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1]
    expect(lastCall?.[0]).toContain("**world**")

    act(() => {
      ref.current?.clear()
    })
    expect(ref.current?.isEmpty()).toBe(true)
  })

  it("preserves CJK content through the handle", async () => {
    const { ref } = await mount()
    act(() => {
      ref.current?.setText("发送给智能体的消息")
    })
    expect(ref.current?.getText()).toContain("发送给智能体的消息")
  })

  it("initializes from defaultText without firing onChange", async () => {
    const onChange = vi.fn()
    const { ref } = await mount({
      defaultText: "# Heading",
      onChange,
    })
    // Inserted as literal text (no heading formatting).
    expect(ref.current?.getText().trim()).toBe("# Heading")
    // onCreate sets content with emitUpdate:false → no spurious change events.
    expect(onChange).not.toHaveBeenCalled()
  })

  it("hydrates serialized references in setText into badges", async () => {
    // Restored draft / queued message / injected template: seeded wire-format
    // text shows badges and re-serializes to exactly what was seeded.
    const { ref } = await mount()
    const text = "续 [排查登录](codeg://session/42) 的问题"
    act(() => {
      ref.current?.setText(text)
    })
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"reference"'
    )
    expect(ref.current?.getText()).toBe(text)
  })

  it("round-trips an angle-wrapped destination through setText verbatim", async () => {
    // A uri containing `\`, `<` or `>` is angle-wrapped and backslash-escaped on
    // the wire. Seeding it must reproduce the SAME text on send — otherwise the
    // escapes compound (and the badge points at a `C:\\repo` path that doesn't
    // exist) every time a draft/queued message/automation is reopened.
    const { ref } = await mount()
    // Wire form: `\`/`<`/`>` escaped inside the `<…>` destination, and (for the
    // second link) inside the label too — what referenceToMarkdown emits.
    const text =
      "[app.ts](<file:///C:\\\\repo\\\\app.ts>) and [a\\<b\\>.ts](<file:///x/a\\<b\\>.ts>)"
    act(() => {
      ref.current?.setText(text)
    })
    expect(
      JSON.stringify(ref.current?.getJSON()).match(/"type":"reference"/g)
    ).toHaveLength(2)
    expect(ref.current?.getText()).toBe(text)
    // Re-seeding the serialized result is a fixed point (no escape growth).
    act(() => {
      ref.current?.setText(ref.current.getText())
    })
    expect(ref.current?.getText()).toBe(text)
  })

  it("hydrates serialized references in defaultText into badges", async () => {
    // A saved automation's prompt is seeded via defaultText. Badge node views
    // mount inside the editor's onCreate, so also assert React logged no
    // warning (@tiptap/react defers that first render to a microtask instead of
    // flushSync — see ReactRenderer — but keep the guard in place).
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const text = "run /review on [app.ts](file:///repo/app.ts)"
      const { ref } = await mount({ defaultText: text })
      await waitFor(() =>
        expect(JSON.stringify(ref.current?.getJSON())).toContain(
          '"type":"reference"'
        )
      )
      expect(ref.current?.getText()).toBe(text)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})

function dispatchKey(
  ref: React.RefObject<RichComposerHandle | null>,
  init: KeyboardEventInit
) {
  const dom = ref.current?.getEditor()?.view.dom as HTMLElement
  act(() => {
    dom.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    )
  })
}

describe("RichComposer imperative inserts", () => {
  it("inserts text at the cursor (markdown syntax stays literal)", async () => {
    const { ref } = await mount()
    act(() => ref.current?.insertTextAtCursor("hello **world**"))
    expect(ref.current?.getText()).toContain("**world**")
  })

  it("hydrates serialized references in inserted text into badges", async () => {
    // The quick-message fill path: stored wire-format text must show badges at
    // insert time, and re-serialize to exactly what was inserted.
    const { ref } = await mount()
    const content = "review [app.ts](file:///repo/app.ts) now"
    act(() => ref.current?.insertTextAtCursor(content))
    const doc = JSON.stringify(ref.current?.getJSON())
    expect(doc).toContain('"type":"reference"')
    expect(doc).toContain("file:///repo/app.ts")
    expect(ref.current?.getText()).toBe(content)
  })

  it("inserts a reference badge and exposes it via getJSON", async () => {
    const { ref } = await mount()
    act(() =>
      ref.current?.insertReference({
        refType: "file",
        id: "a.ts",
        label: "a.ts",
        uri: "file:///a.ts",
        meta: null,
      })
    )
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"reference"'
    )
  })

  it("hydrates the document from a Tiptap JSON doc via setDoc", async () => {
    const { ref } = await mount()
    act(() =>
      ref.current?.setDoc({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "from json" }] },
        ],
      })
    )
    expect(ref.current?.getText()).toContain("from json")
    expect(ref.current?.isEmpty()).toBe(false)
  })

  it("preserves a reference badge through a getJSON → setDoc round-trip", async () => {
    const { ref } = await mount()
    act(() =>
      ref.current?.insertReference({
        refType: "file",
        id: "a.ts",
        label: "a.ts",
        uri: "file:///a.ts",
        meta: null,
      })
    )
    const doc = ref.current!.getJSON()
    act(() => ref.current?.clear())
    expect(ref.current?.isEmpty()).toBe(true)
    act(() => ref.current?.setDoc(doc))
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"reference"'
    )
  })
})

describe("RichComposer configurable submit / newline", () => {
  it("submits on a plain Enter by default", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit })
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("treats Enter as a newline when submitShortcut is mod+enter", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, submitShortcut: "mod+enter" })
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    dispatchKey(ref, { key: "Enter", metaKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("inserts a hard break on Shift+Enter without submitting", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit })
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter", shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("does not submit while an external menu is open", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, isExternalMenuOpen: true })
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("submits on a custom non-Enter binding (Tab)", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, submitShortcut: "tab" })
    dispatchKey(ref, { key: "Tab" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("breaks on a custom newline binding (Shift+Tab) without submitting", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, newlineShortcut: "shift+tab" })
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Tab", shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("does not swallow Enter when no onSubmit handler is provided", async () => {
    const { ref } = await mount()
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    // Enter fell through to the editor default (paragraph split), not swallowed.
    expect(ref.current?.getJSON().content?.length).toBeGreaterThanOrEqual(2)
  })
})

/**
 * Dispatch a keydown and return the event so the caller can inspect
 * `defaultPrevented` — i.e. whether the composer consumed the key. (Returning
 * true from ProseMirror's handleKeyDown calls preventDefault.)
 */
function pressKey(dom: HTMLElement, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  act(() => {
    dom.dispatchEvent(event)
  })
  return event
}

describe("RichComposer paste without formatting (Ctrl/⌘+Shift+V)", () => {
  it("routes Ctrl+Shift+V to onPlainPaste and consumes the key when handled", async () => {
    const onPlainPaste = vi.fn(() => true)
    const { ref } = await mount({ onPlainPaste })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    const event = pressKey(dom, { key: "V", ctrlKey: true, shiftKey: true })
    expect(onPlainPaste).toHaveBeenCalledTimes(1)
    // Consumed → the browser's native rich paste is suppressed.
    expect(event.defaultPrevented).toBe(true)
  })

  it("routes ⌘+Shift+V (metaKey) to onPlainPaste as well", async () => {
    const onPlainPaste = vi.fn(() => true)
    const { ref } = await mount({ onPlainPaste })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    const event = pressKey(dom, { key: "V", metaKey: true, shiftKey: true })
    expect(onPlainPaste).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it("does not consume the key when onPlainPaste declines (returns false)", async () => {
    const onPlainPaste = vi.fn(() => false)
    const { ref } = await mount({ onPlainPaste })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    const event = pressKey(dom, { key: "V", ctrlKey: true, shiftKey: true })
    expect(onPlainPaste).toHaveBeenCalledTimes(1)
    // Declined → the browser's native "paste and match style" proceeds.
    expect(event.defaultPrevented).toBe(false)
  })

  it("ignores a plain Ctrl+V so the native rich paste stays in effect", async () => {
    const onPlainPaste = vi.fn(() => true)
    const { ref } = await mount({ onPlainPaste })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    const event = pressKey(dom, { key: "v", ctrlKey: true })
    expect(onPlainPaste).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })
})

/** Dispatch a `paste` carrying the given clipboard flavors at the editor. */
function dispatchPaste(
  dom: HTMLElement,
  flavors: { html?: string; text?: string }
): void {
  const html = flavors.html ?? ""
  const text = flavors.text ?? ""
  const clipboardData = {
    getData: (type: string) =>
      type === "text/html" ? html : type === "text/plain" ? text : "",
    setData: () => {},
    clearData: () => {},
    types: [html && "text/html", text && "text/plain"].filter(Boolean),
    files: [] as unknown as FileList,
    items: [] as unknown,
  }
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", { value: clipboardData })
  act(() => {
    dom.dispatchEvent(event)
  })
}

describe("RichComposer text paste (plain-text schema)", () => {
  it("pastes a URL as text/plain, not the browser's title-bearing <a> fragment", async () => {
    const { ref } = await mount()
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    // Exactly what a browser writes when a URL is copied from the address bar:
    // the anchor text is the page <title>, so the default HTML parse (no Link
    // mark) would keep the title. We must insert the URL instead.
    dispatchPaste(dom, {
      html: '<a href="https://github.com/">GitHub · Change is constant. GitHub keeps you ahead. · GitHub</a>',
      text: "https://github.com/",
    })
    expect(ref.current?.getText()).toBe("https://github.com/")
  })

  it("preserves structure for content copied from within the editor (data-pm-slice), without blank lines", async () => {
    const { ref } = await mount()
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    // A native ProseMirror copy of two paragraphs: HTML tagged with data-pm-slice,
    // and text/plain "one\n\ntwo" (block separator is "\n\n"). We must defer to
    // the native HTML paste — forcing text/plain would serialize back to
    // "one\n\ntwo", introducing a blank line the composer never had.
    dispatchPaste(dom, {
      html: '<p data-pm-slice="0 0 []">one</p><p>two</p>',
      text: "one\n\ntwo",
    })
    expect(ref.current?.getText()).toBe("one\ntwo")
  })

  it("reconstructs a reference badge pasted from within the composer", async () => {
    const { ref } = await mount()
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    // A real composer copy carries both the slice wrapper and the badge span;
    // defer to ProseMirror so the badge round-trips instead of collapsing to its
    // plain-text token.
    dispatchPaste(dom, {
      html: '<p data-pm-slice="0 0 []"><span data-reference data-ref-type="file" data-ref-id="a.ts" data-label="a.ts" data-uri="file:///a.ts">a.ts</span></p>',
      text: "a.ts",
    })
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"reference"'
    )
  })

  it("hydrates serialized references in a plain-text paste into badges", async () => {
    const { ref } = await mount({ knownInvocations: new Set(["$deploy"]) })
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    // The wire form of a sent message (file link + Codex `$` skill token): the
    // composer must preview the same badges the transcript renders, not the
    // literal serialized text.
    const wire = "see [app.ts](file:///repo/app.ts) and $deploy"
    dispatchPaste(dom, { text: wire })
    const json = JSON.stringify(ref.current?.getJSON())
    expect(json).toContain('"refType":"file"')
    expect(json).toContain('"refType":"skill"')
    // Round-trip: the hydrated badges re-serialize to exactly the pasted text
    // (the `$` trigger survives — never downgraded to `/deploy`).
    expect(ref.current?.getText()).toBe(wire)
  })

  it("pastes a slash word the agent does not advertise as editable text", async () => {
    const { ref } = await mount({ knownInvocations: new Set(["/review"]) })
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    dispatchPaste(dom, { text: "try /notacommand on /tmp/x" })
    expect(JSON.stringify(ref.current?.getJSON())).not.toContain(
      '"type":"reference"'
    )
    expect(ref.current?.getText()).toBe("try /notacommand on /tmp/x")
  })

  it("seeds a slash word as text until the agent's list says it is a command", async () => {
    // The list arrives with the connection, so a composer that seeds before it
    // lands must not guess — and must honor it once it is there.
    const { ref, rerender } = await mount()
    act(() => ref.current?.setText("/review it"))
    expect(JSON.stringify(ref.current?.getJSON())).not.toContain(
      '"type":"reference"'
    )
    expect(ref.current?.getText()).toBe("/review it")

    rerender(<RichComposer ref={ref} knownInvocations={new Set(["/review"])} />)
    act(() => ref.current?.setText("/review it"))
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"refType":"skill"'
    )
    expect(ref.current?.getText()).toBe("/review it")
  })

  it("does not insert text when the host consumes the paste as files", async () => {
    const onPasteFiles = vi.fn(() => true)
    const { ref } = await mount({ onPasteFiles })
    act(() => ref.current?.focus())
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    dispatchPaste(dom, { html: "<a href='x'>x</a>", text: "some text" })
    expect(onPasteFiles).toHaveBeenCalledTimes(1)
    expect(ref.current?.getText()).toBe("")
  })
})

describe("RichComposer prompt-history Arrow routing", () => {
  it("routes ArrowUp to onHistoryKeyDown at the document start and consumes it", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowUp" })

    expect(onHistoryKeyDown).toHaveBeenCalledWith("older", expect.anything())
    expect(event.defaultPrevented).toBe(true)
  })

  it("routes ArrowDown to onHistoryKeyDown at the document end", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("end"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowDown" })

    expect(onHistoryKeyDown).toHaveBeenCalledWith("newer", expect.anything())
    expect(event.defaultPrevented).toBe(true)
  })

  it("leaves the Arrow keys to the caret away from the edge", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    // Caret at the END: ArrowUp is not "older" here, so it stays a caret move
    // and the host is never asked.
    act(() => ref.current?.getEditor()?.commands.focus("end"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowUp" })

    expect(onHistoryKeyDown).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it("keeps the Arrow keys to the caret between paragraphs of one document", async () => {
    // A native paste can leave the box holding SEVERAL paragraphs. The start of
    // the second one is the start of its block but not of the document, so it
    // is a plain "move up a line" — recalling there would swap the whole draft
    // out from under the caret.
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() =>
      ref.current?.setDoc({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "one" }] },
          { type: "paragraph", content: [{ type: "text", text: "two" }] },
        ],
      })
    )
    const editor = ref.current?.getEditor()
    const dom = editor?.view.dom as HTMLElement

    // Start of paragraph two.
    act(() => editor?.commands.setTextSelection(6))
    expect(pressKey(dom, { key: "ArrowUp" }).defaultPrevented).toBe(false)
    // End of paragraph one.
    act(() => editor?.commands.setTextSelection(4))
    expect(pressKey(dom, { key: "ArrowDown" }).defaultPrevented).toBe(false)

    expect(onHistoryKeyDown).not.toHaveBeenCalled()

    // The document's own edges still route: start of the first paragraph,
    // end of the last.
    act(() => editor?.commands.setTextSelection(1))
    pressKey(dom, { key: "ArrowUp" })
    expect(onHistoryKeyDown).toHaveBeenLastCalledWith(
      "older",
      expect.anything()
    )
    act(() => editor?.commands.setTextSelection(9))
    pressKey(dom, { key: "ArrowDown" })
    expect(onHistoryKeyDown).toHaveBeenLastCalledWith(
      "newer",
      expect.anything()
    )
  })

  it("keeps Arrow keys for the IME while a composition is in flight", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("ni"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowUp", isComposing: true })

    expect(onHistoryKeyDown).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it("defers to an open menu before history", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      onHistoryKeyDown,
      onExternalMenuKeyDown,
      isExternalMenuOpen: true,
    })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    pressKey(dom, { key: "ArrowUp" })

    expect(onExternalMenuKeyDown).toHaveBeenCalled()
    expect(onHistoryKeyDown).not.toHaveBeenCalled()
  })

  it("does not consume the key when the host declines", async () => {
    const onHistoryKeyDown = vi.fn(() => false)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowUp" })

    expect(onHistoryKeyDown).toHaveBeenCalledWith("older", expect.anything())
    expect(event.defaultPrevented).toBe(false)
  })

  it("keeps Shift+Arrow for selection instead of history", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    const event = pressKey(dom, { key: "ArrowUp", shiftKey: true })

    expect(onHistoryKeyDown).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it("keeps Ctrl/Alt+Arrow for word and line jumps", async () => {
    const onHistoryKeyDown = vi.fn(() => true)
    const { ref } = await mount({ onHistoryKeyDown })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.getEditor()?.commands.focus("start"))
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement

    expect(
      pressKey(dom, { key: "ArrowUp", ctrlKey: true }).defaultPrevented
    ).toBe(false)
    expect(
      pressKey(dom, { key: "ArrowUp", altKey: true }).defaultPrevented
    ).toBe(false)
    expect(onHistoryKeyDown).not.toHaveBeenCalled()
  })
})

/**
 * Guards the sizing contract the mobile-web composer regressed on (#746).
 *
 * jsdom has no layout engine, so these assert the declared box model rather
 * than measured pixels — the real geometry is covered by the manual pass
 * described in the PR. What they do catch is the exact edit that broke it:
 * swapping a content flex basis back to a zero one, which lets an engine that
 * distributes no free space in a min-height-only flex column collapse the
 * editable area to 0px.
 */
describe("RichComposer editable-area sizing (#746)", () => {
  it("grows the editable area off a content basis, never a zero basis", async () => {
    const { container } = await mount()
    const scroll = container.querySelector(".codeg-composer-scroll")
    expect(scroll).not.toBeNull()

    const classes = scroll!.className.split(/\s+/)
    // `flex-1` is `flex: 1 1 0%`. With nothing to grow into, that zero basis is
    // the collapsed, untappable composer from #746.
    expect(classes).not.toContain("flex-1")
    expect(classes).toContain("grow")
    // Still free to shrink and scroll when the composer hits its max height.
    expect(classes).toContain("min-h-0")
    expect(classes).toContain("overflow-y-auto")
  })

  it("lets the contenteditable fill the editable area so taps land on it", async () => {
    const { container } = await mount()
    const scroll = container.querySelector(".codeg-composer-scroll")
    const editable = container.querySelector('[contenteditable="true"]')
    expect(editable).not.toBeNull()

    // The scroll area is the column the editable node grows inside of.
    const scrollClasses = scroll!.className.split(/\s+/)
    expect(scrollClasses).toContain("flex")
    expect(scrollClasses).toContain("flex-col")
    // …and the editable node is the child that takes the leftover, so the
    // blank space under a short draft is still the contenteditable and a tap
    // there focuses it natively (touch has no chrome-mousedown fallback).
    expect(editable!.className.split(/\s+/)).toContain("grow")
    expect(scroll!.contains(editable)).toBe(true)
  })
})

describe("RichComposer predicted follow-up prompt (Tab)", () => {
  it("fills the empty document with the suggestion on a bare Tab, sending nothing", async () => {
    const onSubmit = vi.fn()
    const onChange = vi.fn()
    const { ref } = await mount({
      onSubmit,
      onChange,
      promptSuggestion: "Run the tests",
    })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    const event = pressKey(dom, { key: "Tab" })
    expect(event.defaultPrevented).toBe(true)
    expect(ref.current?.getText()).toBe("Run the tests")
    expect(onSubmit).not.toHaveBeenCalled()
    // An ordinary edit: the host's draft hears about it.
    expect(onChange).toHaveBeenLastCalledWith("Run the tests")
    // The caret lands after the text, ready to send or keep typing.
    const { selection, doc } = ref.current!.getEditor()!.state
    expect(selection.empty).toBe(true)
    expect(selection.to).toBe(doc.content.size - 1)
  })

  it("takes precedence over a submit binding on Tab while the document is empty", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({
      onSubmit,
      submitShortcut: "tab",
      promptSuggestion: "commit this",
    })
    dispatchKey(ref, { key: "Tab" })
    expect(ref.current?.getText()).toBe("commit this")
    expect(onSubmit).not.toHaveBeenCalled()
    // Once there is text, Tab is the binding again.
    dispatchKey(ref, { key: "Tab" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("leaves Tab alone when the document has content, there is no suggestion, or a modifier is held", async () => {
    const typed = await mount({ promptSuggestion: "Run the tests" })
    act(() => typed.ref.current?.setText("my own words"))
    const typedDom = typed.ref.current?.getEditor()?.view.dom as HTMLElement
    expect(pressKey(typedDom, { key: "Tab" }).defaultPrevented).toBe(false)
    expect(typed.ref.current?.getText()).toBe("my own words")
    typed.unmount()

    const none = await mount({ promptSuggestion: null })
    const noneDom = none.ref.current?.getEditor()?.view.dom as HTMLElement
    expect(pressKey(noneDom, { key: "Tab" }).defaultPrevented).toBe(false)
    expect(none.ref.current?.isEmpty()).toBe(true)
    none.unmount()

    const blank = await mount({ promptSuggestion: "   " })
    const blankDom = blank.ref.current?.getEditor()?.view.dom as HTMLElement
    expect(pressKey(blankDom, { key: "Tab" }).defaultPrevented).toBe(false)
    expect(blank.ref.current?.isEmpty()).toBe(true)
    blank.unmount()

    const shifted = await mount({ promptSuggestion: "Run the tests" })
    const shiftedDom = shifted.ref.current?.getEditor()?.view.dom as HTMLElement
    expect(
      pressKey(shiftedDom, { key: "Tab", shiftKey: true }).defaultPrevented
    ).toBe(false)
    expect(shifted.ref.current?.isEmpty()).toBe(true)
  })

  it("reads the newest suggestion at key time, without rebuilding the editor", async () => {
    const { ref, rerender } = await mount({ promptSuggestion: "first guess" })
    const editor = ref.current?.getEditor()
    rerender(<RichComposer ref={ref} promptSuggestion="second guess" />)
    expect(ref.current?.getEditor()).toBe(editor)
    dispatchKey(ref, { key: "Tab" })
    expect(ref.current?.getText()).toBe("second guess")
  })

  it("lets an open external menu keep its Tab", async () => {
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      promptSuggestion: "Run the tests",
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    dispatchKey(ref, { key: "Tab" })
    expect(onExternalMenuKeyDown).toHaveBeenCalledTimes(1)
    expect(ref.current?.isEmpty()).toBe(true)
  })
})

/** 屏幕上是不是手机布局（`MOBILE_LAYOUT_QUERY`），测试里可以中途改。 */
let phoneLayout = false
let layoutListeners = new Set<() => void>()

/**
 * 让 `(pointer: coarse)` 命中（手机、平板）；`phone` 为 true 时手机布局的
 * 查询也命中（默认宽屏布局），其余媒体查询不命中。
 */
function stubCoarsePointer({ phone = false }: { phone?: boolean } = {}) {
  phoneLayout = phone
  layoutListeners = new Set()
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        get matches() {
          if (query === MOBILE_LAYOUT_QUERY) return phoneLayout
          return query === "(pointer: coarse)"
        },
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: () => void) => {
          if (query === MOBILE_LAYOUT_QUERY) layoutListeners.add(listener)
        },
        removeEventListener: (_type: string, listener: () => void) => {
          layoutListeners.delete(listener)
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList
  )
}

/** 横竖屏切换：手机布局 / 宽屏布局互换，通知订阅了布局查询的组件。 */
function setPhoneLayout(phone: boolean) {
  phoneLayout = phone
  act(() => {
    for (const listener of layoutListeners) listener()
  })
}

/**
 * 接了实体键盘：软键盘没弹出来，可见高度和窗口一样高。jsdom 默认没有
 * visualViewport，没有时输入框当作软键盘。
 */
function stubPhysicalKeyboard() {
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: {
      height: window.innerHeight,
      offsetTop: 0,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  })
}

function clearVisualViewport() {
  Reflect.deleteProperty(window, "visualViewport")
}

// 没有发送函数的输入框（自动化编辑器、工作任务）：触屏上回车照旧换行，
// 菜单开着也一样。
describe("RichComposer on a touch device without a send handler", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("inserts a line break on Enter", async () => {
    stubCoarsePointer()
    const { ref } = await mount({})
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("hints the soft keyboard that Enter starts a new line", async () => {
    stubCoarsePointer()
    const { ref } = await mount({})
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))
  })

  it("inserts a line break instead of handing Enter to an open external menu", async () => {
    stubCoarsePointer()
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    act(() => ref.current?.setText("/he"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onExternalMenuKeyDown).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("still routes Arrow keys to the open external menu", async () => {
    stubCoarsePointer()
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    dispatchKey(ref, { key: "ArrowDown" })
    expect(onExternalMenuKeyDown).toHaveBeenCalledTimes(1)
  })
})

describe("RichComposer with a mouse", () => {
  it("keeps Enter-to-send, and no keyboard hint", async () => {
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit })
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    expect(dom.hasAttribute("enterkeyhint")).toBe(false)
  })

  it("keeps Enter for the open external menu", async () => {
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    dispatchKey(ref, { key: "Enter" })
    expect(onExternalMenuKeyDown).toHaveBeenCalledTimes(1)
  })
})

// 手机布局 + 软键盘：回车发送，像微信；Shift+回车、换行按钮换行。
describe("RichComposer on a touch device with a send handler (phone layout)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("sends on Enter through the same onSubmit as the send button", async () => {
    stubCoarsePointer({ phone: true })
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(ref.current?.getJSON())).not.toContain(
      '"type":"hardBreak"'
    )
  })

  it("keeps Shift+Enter a line break (an external keyboard)", async () => {
    stubCoarsePointer({ phone: true })
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter", shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it.each([
    ["isComposing", { key: "Enter", isComposing: true }, false],
    ["keyCode 229", { key: "Enter", keyCode: 229 }, false],
    ["view.composing", { key: "Enter" }, true],
  ] as const)(
    "does not send while an input method is composing (%s)",
    async (_n, init, viewComposing) => {
      stubCoarsePointer({ phone: true })
      const onSubmit = vi.fn()
      const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
      act(() => ref.current?.setText("ni"))
      const view = ref.current!.getEditor()!.view
      if (viewComposing) {
        vi.spyOn(view, "composing", "get").mockReturnValue(true)
      }
      dispatchKey(ref, init)
      expect(onSubmit).not.toHaveBeenCalled()
    }
  )

  it("hints the soft keyboard that Enter sends", async () => {
    stubCoarsePointer({ phone: true })
    const { ref } = await mount({ onSubmit: vi.fn(), sendOnTouchEnter: true })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("send"))
  })

  it("moves the keyboard hint on an open editor when sending becomes possible", async () => {
    stubCoarsePointer({ phone: true })
    const { ref, rerender } = await mount({ sendOnTouchEnter: true })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))
    const onSubmit = vi.fn()
    rerender(<RichComposer ref={ref} onSubmit={onSubmit} sendOnTouchEnter />)
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("send"))
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("neither sends nor picks an item while the / menu is open", async () => {
    stubCoarsePointer({ phone: true })
    const onSubmit = vi.fn()
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      onSubmit,
      sendOnTouchEnter: true,
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    act(() => ref.current?.setText("/he"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onExternalMenuKeyDown).not.toHaveBeenCalled()
    expect(ref.current?.getText()).toBe("/he")
    // 方向键照旧交给菜单
    dispatchKey(ref, { key: "ArrowDown" })
    expect(onExternalMenuKeyDown).toHaveBeenCalledTimes(1)
  })

  it("inserts a line break at the caret through the handle, keeping focus", async () => {
    stubCoarsePointer({ phone: true })
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
    act(() => ref.current?.setText("ab"))
    const editor = ref.current!.getEditor()!
    act(() => {
      editor.chain().focus().setTextSelection(2).run()
    })
    act(() => ref.current?.insertNewline())
    expect(ref.current?.getText()).toBe("a\nb")
    // Tiptap 的 focus 在下一帧才真正落到编辑器上
    await waitFor(() => expect(editor.isFocused).toBe(true))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

// 宽屏布局（平板、大屏横屏）+ 软键盘：回车（含输入法单独的「换行」键）一律
// 换行、不发送，键盘上的键显示换行；发送靠发送按钮（#2261）。
describe("RichComposer on a touch device with a send handler (wide layout)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("inserts a line break on Enter without sending", async () => {
    stubCoarsePointer()
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("inserts a line break instead of handing Enter to an open external menu", async () => {
    stubCoarsePointer()
    const onSubmit = vi.fn()
    const onExternalMenuKeyDown = vi.fn(() => true)
    const { ref } = await mount({
      onSubmit,
      sendOnTouchEnter: true,
      isExternalMenuOpen: true,
      onExternalMenuKeyDown,
    })
    act(() => ref.current?.setText("/he"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onExternalMenuKeyDown).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it.each([
    ["isComposing", { key: "Enter", isComposing: true }, false],
    ["keyCode 229", { key: "Enter", keyCode: 229 }, false],
    ["view.composing", { key: "Enter" }, true],
  ] as const)(
    "does nothing while an input method is composing (%s)",
    async (_n, init, viewComposing) => {
      stubCoarsePointer()
      const onSubmit = vi.fn()
      const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
      act(() => ref.current?.setText("ni"))
      const view = ref.current!.getEditor()!.view
      if (viewComposing) {
        vi.spyOn(view, "composing", "get").mockReturnValue(true)
      }
      dispatchKey(ref, init)
      expect(onSubmit).not.toHaveBeenCalled()
      expect(JSON.stringify(ref.current?.getJSON())).not.toContain(
        '"type":"hardBreak"'
      )
    }
  )

  it("hints the soft keyboard that Enter starts a new line", async () => {
    stubCoarsePointer()
    const { ref } = await mount({ onSubmit: vi.fn(), sendOnTouchEnter: true })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))
  })

  it("follows a rotation between the wide and the phone layout", async () => {
    stubCoarsePointer()
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))

    // 转成竖屏（手机布局）：键盘上的字变成发送，回车发送
    setPhoneLayout(true)
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("send"))
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // 再转回横屏（宽屏布局）：回车换行
    setPhoneLayout(false)
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })
})

// 触屏接了实体键盘（软键盘没弹出来）：和电脑一样，回车发送、Shift+回车换行，
// 不分宽屏还是手机布局（#2261）。
describe.each([
  ["wide", false],
  ["phone", true],
] as const)(
  "RichComposer on a touch device with a hardware keyboard (%s layout)",
  (_layout, phone) => {
    afterEach(() => {
      clearVisualViewport()
      vi.restoreAllMocks()
    })

    it("sends on Enter and breaks on Shift+Enter", async () => {
      stubCoarsePointer({ phone })
      stubPhysicalKeyboard()
      const onSubmit = vi.fn()
      const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
      act(() => ref.current?.setText("hello"))
      act(() => ref.current?.focus())
      dispatchKey(ref, { key: "Enter", shiftKey: true })
      expect(onSubmit).not.toHaveBeenCalled()
      expect(JSON.stringify(ref.current?.getJSON())).toContain(
        '"type":"hardBreak"'
      )
      dispatchKey(ref, { key: "Enter" })
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })

    it("honours the desktop bindings (mod+enter sends, Enter breaks)", async () => {
      stubCoarsePointer({ phone })
      stubPhysicalKeyboard()
      const onSubmit = vi.fn()
      const { ref } = await mount({
        onSubmit,
        sendOnTouchEnter: true,
        submitShortcut: "mod+enter",
        newlineShortcut: "enter",
      })
      act(() => ref.current?.setText("hello"))
      act(() => ref.current?.focus())
      dispatchKey(ref, { key: "Enter" })
      expect(onSubmit).not.toHaveBeenCalled()
      expect(JSON.stringify(ref.current?.getJSON())).toContain(
        '"type":"hardBreak"'
      )
      dispatchKey(ref, { key: "Enter", metaKey: true })
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })

    it("hands Enter to an open external menu, like a desktop", async () => {
      stubCoarsePointer({ phone })
      stubPhysicalKeyboard()
      const onSubmit = vi.fn()
      const onExternalMenuKeyDown = vi.fn(() => true)
      const { ref } = await mount({
        onSubmit,
        sendOnTouchEnter: true,
        isExternalMenuOpen: true,
        onExternalMenuKeyDown,
      })
      act(() => ref.current?.setText("/he"))
      act(() => ref.current?.focus())
      dispatchKey(ref, { key: "Enter" })
      expect(onExternalMenuKeyDown).toHaveBeenCalledTimes(1)
      expect(onSubmit).not.toHaveBeenCalled()
    })

    it("does not send while an input method is composing", async () => {
      stubCoarsePointer({ phone })
      stubPhysicalKeyboard()
      const onSubmit = vi.fn()
      const { ref } = await mount({ onSubmit, sendOnTouchEnter: true })
      act(() => ref.current?.setText("ni"))
      dispatchKey(ref, { key: "Enter", isComposing: true })
      dispatchKey(ref, { key: "Enter", keyCode: 229 })
      expect(onSubmit).not.toHaveBeenCalled()
    })
  }
)

// 带发送函数、但没打开 sendOnTouchEnter 的输入框（工作任务的追问、追加指令、
// 重启）：触屏上回车照旧换行，键盘回车键也显示换行。它们没有换行按钮，回车
// 发送就没法换行了。
describe("RichComposer on a touch device with a send handler but no Enter-to-send", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("inserts a line break on Enter without sending", async () => {
    stubCoarsePointer()
    const onSubmit = vi.fn()
    const { ref } = await mount({ onSubmit })
    act(() => ref.current?.setText("hello"))
    act(() => ref.current?.focus())
    dispatchKey(ref, { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(JSON.stringify(ref.current?.getJSON())).toContain(
      '"type":"hardBreak"'
    )
  })

  it("hints the soft keyboard that Enter starts a new line", async () => {
    stubCoarsePointer()
    const { ref } = await mount({ onSubmit: vi.fn() })
    const dom = ref.current?.getEditor()?.view.dom as HTMLElement
    await waitFor(() => expect(dom.getAttribute("enterkeyhint")).toBe("enter"))
  })
})

// 触屏没有 Tab 键：输入框为空、有预测的下一句时，输入框里出现「填入」按钮，
// 点一下和按 Tab 一样。
describe("RichComposer fill button for the predicted follow-up (touch)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const fillButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-slot="composer-suggestion-fill"]'
    )

  it("shows the button on a coarse pointer while the composer is empty and a suggestion is offered", async () => {
    stubCoarsePointer()
    const { container } = await mount({
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    await waitFor(() => expect(fillButton(container)).not.toBeNull())
    expect(fillButton(container)).toHaveTextContent("Use")
  })

  it("hides the button once the composer has text, with no suggestion, or while disabled", async () => {
    stubCoarsePointer()
    const typed = await mount({
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    await waitFor(() => expect(fillButton(typed.container)).not.toBeNull())
    act(() => typed.ref.current?.setText("my own words"))
    await waitFor(() => expect(fillButton(typed.container)).toBeNull())
    // 删空了，按钮回来
    act(() => typed.ref.current?.clear())
    await waitFor(() => expect(fillButton(typed.container)).not.toBeNull())
    typed.unmount()

    const none = await mount({
      promptSuggestion: null,
      promptSuggestionFillLabel: "Use",
    })
    expect(fillButton(none.container)).toBeNull()
    none.unmount()

    const blank = await mount({
      promptSuggestion: "   ",
      promptSuggestionFillLabel: "Use",
    })
    expect(fillButton(blank.container)).toBeNull()
    blank.unmount()

    const disabled = await mount({
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
      disabled: true,
    })
    expect(fillButton(disabled.container)).toBeNull()
  })

  it("never shows the button with a mouse", async () => {
    const { container, ref } = await mount({
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    expect(fillButton(container)).toBeNull()
    // Tab 照旧能填入
    dispatchKey(ref, { key: "Tab" })
    expect(ref.current?.getText()).toBe("Run the tests")
  })

  it("fills the suggestion like Tab on tap, caret at the end, sending nothing", async () => {
    stubCoarsePointer()
    const onSubmit = vi.fn()
    const onChange = vi.fn()
    const { container, ref } = await mount({
      onSubmit,
      onChange,
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    await waitFor(() => expect(fillButton(container)).not.toBeNull())
    const button = fillButton(container)!
    act(() => button.click())
    expect(ref.current?.getText()).toBe("Run the tests")
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenLastCalledWith("Run the tests")
    const { selection, doc } = ref.current!.getEditor()!.state
    expect(selection.empty).toBe(true)
    expect(selection.to).toBe(doc.content.size - 1)
    // 填进去了，输入框不再为空，按钮消失
    await waitFor(() => expect(fillButton(container)).toBeNull())
  })

  it("keeps focus in the composer when the button is pressed", async () => {
    stubCoarsePointer()
    const { container } = await mount({
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    await waitFor(() => expect(fillButton(container)).not.toBeNull())
    const button = fillButton(container)!
    // 按下时不抢焦点：软键盘不先收起再弹起
    const pointerDown = new Event("pointerdown", {
      bubbles: true,
      cancelable: true,
    })
    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      button.dispatchEvent(pointerDown)
      button.dispatchEvent(mouseDown)
    })
    expect(pointerDown.defaultPrevented).toBe(true)
    expect(mouseDown.defaultPrevented).toBe(true)
  })
})

// 触屏上点在灰色的预测文字上，和按 Tab 一样填入；灰字以外的空白不算。
// jsdom 不排版：把量占位文字用的探针每一行的方框桩成固定的一行
// （left 10、top 10、right 200、bottom 30）。
describe("RichComposer tap on the predicted follow-up (touch)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function stubPlaceholderLine() {
    const original = Element.prototype.getClientRects
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
      this: Element
    ) {
      if (this.hasAttribute(PLACEHOLDER_PROBE_ATTR)) {
        return [new DOMRect(10, 10, 190, 20)] as unknown as DOMRectList
      }
      return original.call(this)
    })
  }

  const tap = (
    ref: React.RefObject<RichComposerHandle | null>,
    clientX: number,
    clientY: number,
    target?: Element | null
  ) => {
    const dom = ref.current!.getEditor()!.view.dom as HTMLElement
    const el = target ?? dom.firstElementChild ?? dom
    act(() => {
      // 真机上一次 tap 是 pointerdown → (聚焦) → click
      el.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
        })
      )
      el.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
        })
      )
    })
  }

  it("fills the suggestion like Tab when the tap lands on the gray text, sending nothing", async () => {
    stubCoarsePointer()
    stubPlaceholderLine()
    const onSubmit = vi.fn()
    const onChange = vi.fn()
    const { ref } = await mount({
      onSubmit,
      onChange,
      placeholder: "Run the tests (tap to use)",
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    // 键盘已经弹出来（输入框有焦点）以后再点灰字
    act(() => ref.current?.getEditor()?.view.focus())
    tap(ref, 50, 20)
    expect(ref.current?.getText()).toBe("Run the tests")
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenLastCalledWith("Run the tests")
    const { selection, doc } = ref.current!.getEditor()!.state
    expect(selection.empty).toBe(true)
    expect(selection.to).toBe(doc.content.size - 1)
  })

  // 为了弹出键盘点的第一下（按下时输入框还没焦点）落在灰字上，只聚焦、不填入；
  // 不然猜的那句会和接着打的字一起发出去。
  it("does not fill on the first tap that only focuses the composer; the next tap does", async () => {
    stubCoarsePointer()
    stubPlaceholderLine()
    const { ref } = await mount({
      placeholder: "Run the tests (tap to use)",
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    const view = ref.current!.getEditor()!.view
    expect(view.hasFocus()).toBe(false)
    const paragraph = view.dom.firstElementChild!
    act(() => {
      paragraph.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 50,
          clientY: 20,
        })
      )
      // 浏览器在按下之后把焦点给输入框，click 来的时候已经聚焦
      view.focus()
      paragraph.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: 50,
          clientY: 20,
        })
      )
    })
    expect(ref.current?.isEmpty()).toBe(true)
    // 键盘出来以后再点灰字，才填入
    tap(ref, 50, 20)
    expect(ref.current?.getText()).toBe("Run the tests")
  })

  it("does not fill when the tap lands beside or below the gray text", async () => {
    stubCoarsePointer()
    stubPlaceholderLine()
    const { ref } = await mount({
      placeholder: "Run the tests (tap to use)",
      promptSuggestion: "Run the tests",
      promptSuggestionFillLabel: "Use",
    })
    // 同一行，字的右边（空段落还占着这块宽度）
    tap(ref, 300, 20)
    // 字下面的空白
    tap(ref, 50, 80)
    // 点在编辑器本身（段落以外的空白）
    tap(ref, 300, 80, ref.current!.getEditor()!.view.dom)
    expect(ref.current?.isEmpty()).toBe(true)
  })

  it("does not fill with no suggestion, with text typed, or while disabled", async () => {
    stubCoarsePointer()
    stubPlaceholderLine()
    const none = await mount({
      placeholder: "Ask anything",
      promptSuggestion: null,
    })
    tap(none.ref, 50, 20)
    expect(none.ref.current?.isEmpty()).toBe(true)
    none.unmount()

    const typed = await mount({
      placeholder: "Run the tests (tap to use)",
      promptSuggestion: "Run the tests",
    })
    act(() => typed.ref.current?.setText("mine"))
    tap(typed.ref, 50, 20)
    expect(typed.ref.current?.getText()).toBe("mine")
    typed.unmount()

    const disabled = await mount({
      placeholder: "Run the tests (tap to use)",
      promptSuggestion: "Run the tests",
      disabled: true,
    })
    tap(disabled.ref, 50, 20)
    expect(disabled.ref.current?.isEmpty()).toBe(true)
  })

  it("does not fill on a mouse click over the gray text; Tab still does", async () => {
    stubPlaceholderLine()
    const { ref } = await mount({
      placeholder: "Run the tests (Tab to use)",
      promptSuggestion: "Run the tests",
    })
    tap(ref, 50, 20)
    expect(ref.current?.isEmpty()).toBe(true)
    dispatchKey(ref, { key: "Tab" })
    expect(ref.current?.getText()).toBe("Run the tests")
  })
})
