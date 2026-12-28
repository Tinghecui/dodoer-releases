import {
  render,
  screen,
  waitFor,
  within,
  cleanup,
  fireEvent,
  act,
  createEvent,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import type { ComponentProps } from "react"
import type { Editor } from "@tiptap/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RichComposerHandle } from "./composer/rich-composer"
import {
  serializeDocToDisplayText,
  serializeDocToText,
} from "./composer/to-prompt-blocks"
import {
  clearMessageInputDraftV2,
  hasLiveComposerContent,
  loadMessageInputDraftV2,
  saveMessageInputDraftV2,
} from "@/lib/message-input-draft"
import {
  __setDraftImageBackendForTests,
  createMemoryDraftImageBackend,
} from "@/lib/draft-images"
import {
  closeQueueEdit,
  landQueueEdit,
  openQueueEdit,
  readQueueEdit,
  warnQueueEditElsewhere,
} from "@/lib/cowork/queue-edit"
import {
  emitAttachFileToSession,
  emitAttachPageToSession,
  emitAttachSessionToSession,
  emitAppendTextToSession,
} from "@/lib/session-attachment-events"
import type { DbConversationSummary } from "@/lib/types"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import { MOBILE_LAYOUT_QUERY } from "@/lib/in-page-navigation"
import {
  armComposerTypeahead,
  resetComposerTypeaheadForTests,
} from "@/lib/composer-typeahead"

// MessageInput holds its RichComposer handle internally and does not forward a
// ref, so capture that handle through a partial mock that still renders the real
// composer. The "insertion position" tests below drive the very Tiptap editor
// the attach-to-chat event writes into — setting its content + caret — then
// assert where the badge lands.
const composerHandle = vi.hoisted(() => ({
  current: null as RichComposerHandle | null,
}))
vi.mock("./composer/rich-composer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./composer/rich-composer")>()
  const React = await import("react")
  const Captured = React.forwardRef<
    RichComposerHandle,
    ComponentProps<typeof actual.RichComposer>
  >((props, ref) => {
    // Stable like the real `ref={editorRef}`: a new callback per render would
    // detach the handle on every one of them, before MessageInput's cleanups.
    // It only writes the refs, when React attaches or detaches the handle; the
    // lint can't tell that from reading one during render.
    const assign = React.useCallback(
      (handle: RichComposerHandle | null) => {
        composerHandle.current = handle
        if (typeof ref === "function") ref(handle)
        else if (ref) ref.current = handle
      },
      [ref]
    )
    // eslint-disable-next-line react-hooks/refs
    return React.createElement(actual.RichComposer, { ...props, ref: assign })
  })
  Captured.displayName = "CapturedRichComposer"
  return { ...actual, RichComposer: Captured }
})

// Mock the data hooks / platform so MessageInput mounts without hitting the
// backend. The reference-search provider and slash sources are all empty: this
// is a wiring smoke test (does the RichComposer-based input mount and reflect
// empty/send state), not a data test.
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: { send_message: "enter", newline_in_message: "shift+enter" },
  }),
}))
// A vi.fn (not a bare arrow) so the `$` autocomplete tests can land the disk
// scan mid-test; defaults to "no skills" for every other test in this file.
const agentSkills = vi.hoisted(() => vi.fn(() => [] as unknown[]))
vi.mock("@/hooks/use-agent-skills", () => ({ useAgentSkills: agentSkills }))
vi.mock("@/hooks/use-built-in-experts", () => ({ useBuiltInExperts: () => [] }))
vi.mock("@/hooks/use-built-in-science", () => ({ useBuiltInScience: () => [] }))
vi.mock("@/hooks/use-enabled-skill-ids", () => ({
  useEnabledSkillIds: () => ({
    enabledIds: new Set(),
    ready: false,
    supported: true,
  }),
}))
vi.mock("@/components/chat/composer/use-reference-search", () => ({
  useReferenceSearch: () => async () => [],
}))
const folderPickerVisible = vi.hoisted(() => vi.fn(() => false))
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationContextBar: ({
    extraContent,
  }: {
    extraContent?: React.ReactNode
  }) => <div data-testid="ctx-bar">{extraContent}</div>,
  // The composer imports these to render the below-input folder/branch row.
  // Hidden by default; the cold-start test resolves it after the editor mounts.
  ConversationFolderBranchPicker: () => (
    <span data-testid="folder-branch-picker" />
  ),
  useConversationFolderBranchPickerVisible: folderPickerVisible,
}))
vi.mock("./composer-context-usage", () => ({
  ComposerContextUsage: ({
    conversationId,
  }: {
    conversationId?: number | null
  }) => (
    <span
      data-testid="context-usage"
      data-conversation-id={conversationId ?? ""}
    />
  ),
}))
vi.mock("./composer-connection-status", () => ({
  ComposerConnectionStatus: () => null,
}))
// The platform opener is the DESKTOP arm of the shared opener; this suite runs
// in web mode, where a system-browser target lands on `window.open` instead.
const platform = vi.hoisted(() => ({ openUrl: vi.fn(async () => {}) }))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  openUrl: platform.openUrl,
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))
// A local-file link target routes to the workspace file column, whose provider
// this suite deliberately renders without.
vi.mock("@/hooks/use-open-file-target", () => ({
  useOpenFileTarget: () => async () => {},
}))
// The right-click menu refreshes the quick-message list as it opens; keep that
// off the backend so the menu tests exercise only the menu.
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  // jsdom runs in web mode, where a dropped image is uploaded: keep that
  // upload pending instead of letting a real fetch fail and drop the image.
  uploadAttachment: vi.fn(() => new Promise(() => {})),
}))
// Real classifier only recognizes actual backend NoActiveTurn payloads; the
// steering tests flip this per-case to drive the enqueue fallback.
vi.mock("@/lib/turn-busy", () => ({
  isNoActiveTurnRejection: vi.fn(() => false),
}))
// Nothing here mounts a Toaster, so toasts would vanish silently — record them
// instead. The steering tests assert the uploading gate's honest signal.
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))
// Wrap-mock (rich-composer pattern above): render the REAL attachments hook,
// but let a test stage image attachments — the drop/paste pipelines that
// normally populate them need real files and upload endpoints.
type ComposerAttachmentsApi = ReturnType<
  typeof import("./composer/use-composer-attachments").useComposerAttachments
>
const attachmentsOverride = vi.hoisted(() => ({
  current: null as Partial<ComposerAttachmentsApi> | null,
}))
// The real hook's latest result, for tests that drive it directly.
const attachmentsCapture = vi.hoisted(() => ({
  current: null as ComposerAttachmentsApi | null,
}))
vi.mock("./composer/use-composer-attachments", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./composer/use-composer-attachments")>()
  return {
    ...actual,
    useComposerAttachments: (
      ...args: Parameters<typeof actual.useComposerAttachments>
    ) => {
      const real = actual.useComposerAttachments(...args)
      attachmentsCapture.current = real
      const override = attachmentsOverride.current
      return override ? { ...real, ...override } : real
    },
  }
})
// virtua renders 0 rows under jsdom — render children directly so the large
// (searchable + virtualized) model list is exercisable here too.
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react")
  return {
    Virtualizer: forwardRef(function VirtualizerMock(
      props: { children?: React.ReactNode },
      ref: React.Ref<{ scrollToIndex: () => void }>
    ) {
      useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }))
      return <>{props.children}</>
    }),
  }
})

// ModelOptionList mounts virtua only after the OverlayScrollbars viewport is
// surfaced via `onViewportRef`; jsdom never initializes OS, so drive it here.
vi.mock("@/components/ui/scroll-area", async () => {
  const { useEffect } = await import("react")
  return {
    ScrollArea: ({
      children,
      onViewportRef,
    }: {
      children?: React.ReactNode
      onViewportRef?: (el: HTMLElement | null) => void
    }) => {
      useEffect(() => {
        onViewportRef?.(document.createElement("div"))
      }, [onViewportRef])
      return <>{children}</>
    },
  }
})

// ModelOptionList sizes its scroll window in rem, so it reads the live zoom
// level — which throws outside an AppearanceProvider, and this suite renders the
// composer bare. Pin it at 100% (1rem = 16px). Spread the real module so the
// other appearance hooks keep their real (provider-requiring) behaviour instead
// of silently resolving to `undefined` if something here starts using one.
vi.mock("@/hooks/use-appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-appearance")>()),
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

import enMessages from "@/i18n/messages/en.json"
import type {
  PromptCapabilitiesInfo,
  SessionConfigOptionInfo,
} from "@/lib/types"

import { MessageInput } from "./message-input"
import {
  composerBoxMinHeight,
  composerEditableMinHeight,
} from "./composer/composer-sizing"

const CAPS: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

/**
 * Dispatch a pointer-driven event that actually names its `pointerType`. jsdom
 * ships no `PointerEvent`, so `fireEvent.pointerDown(el, { pointerType })`
 * silently drops the property and every event reads as an unnamed one; React
 * takes `pointerType` straight off the native event, so setting it by hand on a
 * MouseEvent is what the composer's handlers actually see in a browser.
 */
function firePointer(
  element: Element,
  type: "pointerdown" | "click",
  pointerType: "mouse" | "touch" | "pen"
): boolean {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "pointerType", { value: pointerType })
  return fireEvent(element, event)
}

function renderInput(
  props: Partial<React.ComponentProps<typeof MessageInput>>
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
    </NextIntlClientProvider>
  )
}

/** Runs the next animation frame inside act(), so what the composer defers to
 *  a frame is committed — effects included — before the test goes on. */
const nextFrame = () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  })

describe("MessageInput (RichComposer integration)", () => {
  afterEach(() => cleanup())

  it("mounts and renders the rich-text composer surface", async () => {
    const { container } = renderInput({})
    await waitFor(
      () => expect(container.querySelector('[role="textbox"]')).not.toBeNull(),
      { timeout: 5000 }
    )
    const textbox = container.querySelector('[role="textbox"]')
    expect(textbox).toHaveAttribute("aria-multiline", "true")
  })

  it("draws the sidebar's card frame and fill at rest, not only on focus", () => {
    const { container } = renderInput({})
    const glass = container.querySelector("[data-composer-glass]")!
    expect(glass.className).toContain("lg-card")
    expect(glass.className).toContain("lg-raised-firm")
    expect(glass.className).not.toContain("focus-within:ring")
  })

  it("disables Send while the composer is empty and has no attachments", async () => {
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    const sendButton = container.querySelector<HTMLButtonElement>(
      `button[title="${enMessages.Folder.chat.messageInput.send}"]`
    )
    expect(sendButton).not.toBeNull()
    expect(sendButton).toBeDisabled()
  })

  it("reports unsent content and clears that report after sending", async () => {
    const onDraftChange = vi.fn()
    const onSend = vi.fn()
    renderInput({ onDraftChange, onSend })
    await waitFor(() =>
      expect(composerHandle.current?.getEditor()).toBeTruthy()
    )
    expect(onDraftChange).toHaveBeenLastCalledWith(false)
    act(() => {
      composerHandle
        .current!.getEditor()!
        .commands.insertContent("next message")
    })
    await waitFor(() => expect(onDraftChange).toHaveBeenLastCalledWith(true))
    fireEvent.click(screen.getByTitle(enMessages.Folder.chat.messageInput.send))
    expect(onSend).toHaveBeenCalledOnce()
    await waitFor(() => expect(onDraftChange).toHaveBeenLastCalledWith(false))
  })

  it("claims a mouse press on the input's empty chrome (P8d focus wiring)", async () => {
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    // The bordered card carries the chrome-focus handler; a press on the card
    // itself (not on the editor or a control) is claimed via preventDefault
    // before refocusing the editor. Asserting preventDefault (fireEvent returns
    // false when the event was canceled) avoids relying on jsdom focus.
    const card = container.querySelector('[class~="@container"]') as HTMLElement
    expect(card).not.toBeNull()
    // The same box paints the text I-beam across its blank chrome (see the
    // `.codeg-composer-chrome` rule in globals.css).
    expect(card.className).toContain("codeg-composer-chrome")
    expect(firePointer(card, "pointerdown", "mouse")).toBe(false)
  })

  // A tap's compatibility `mousedown` lands after the gesture has resolved, and
  // cancelling it — which the mouse path above must do — is itself enough to
  // stop the soft keyboard coming up. So touch must NOT go through the press
  // path; it gets the caret from the `click` the tap produces instead.
  it("leaves a touch press on the chrome alone and focuses on the tap", async () => {
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    const card = container.querySelector('[class~="@container"]') as HTMLElement
    const editor = container.querySelector('[role="textbox"]') as HTMLElement

    // Not claimed: no preventDefault, so the browser's own tap handling runs.
    expect(firePointer(card, "pointerdown", "touch")).toBe(true)
    expect(document.activeElement).not.toBe(editor)

    // The tap itself is what puts the caret in the editor.
    firePointer(card, "click", "touch")
    await waitFor(() => expect(document.activeElement).toBe(editor))
  })

  // The press already focused a mouse; focusing again on release would collapse
  // a selection dragged out of the chrome.
  it("ignores a mouse click on the chrome (the press owns it)", async () => {
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    const card = container.querySelector('[class~="@container"]') as HTMLElement
    const editor = container.querySelector('[role="textbox"]') as HTMLElement

    firePointer(card, "click", "mouse")
    expect(document.activeElement).not.toBe(editor)
    // An event that names no pointer kind at all counts as a mouse too.
    fireEvent.click(card)
    expect(document.activeElement).not.toBe(editor)
  })

  // Switching a session is most often a read — you glance at another
  // conversation's progress. The tab-activation auto-focus fires on every such
  // switch, and on a phone focusing the editor raises the soft keyboard over the
  // transcript. A coarse pointer therefore keeps the caret (and the keyboard)
  // out until the user taps the composer, which focuses it as usual. A fine
  // pointer is the mouse-driven behaviour the gate must not change: activating
  // a tab still puts the caret in the composer, no keyboard in the picture.
  //
  // Both pointer kinds wait the same frames and then assert, so the fine side
  // proves the wait covers the whole focus hand-off and the coarse side cannot
  // pass by looking too early. A seeded draft makes readiness visible: the
  // render that flips the composer ready schedules the draft restore and the
  // auto-focus in that order, so once the draft is on screen the auto-focus
  // frame has run. Tiptap's `focus` command then lands the DOM focus a frame
  // later still (in jsdom; on iOS, Android and Safari it also focuses at once).
  describe("tab-activation auto-focus", () => {
    const draftKey = "test:tab-activation-focus"
    // The browser's answer to the primary-pointer query. Every other query
    // keeps the setup's desktop answer. `setPointer` changes it mid-session the
    // way docking a 2-in-1 does, telling whoever listens.
    let pointerCoarse = false
    const pointerListeners = new Set<() => void>()
    function setPointer(coarse: boolean) {
      pointerCoarse = coarse
      pointerListeners.forEach((listener) => listener())
    }
    beforeEach(() => {
      const desktop = window.matchMedia
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(pointer: coarse)"
          ? ({
              media: query,
              get matches() {
                return pointerCoarse
              },
              addEventListener: (_type: string, listener: () => void) =>
                pointerListeners.add(listener),
              removeEventListener: (_type: string, listener: () => void) =>
                pointerListeners.delete(listener),
            } as unknown as MediaQueryList)
          : desktop(query)
      )
    })
    afterEach(() => {
      vi.mocked(window.matchMedia).mockRestore()
      pointerListeners.clear()
      pointerCoarse = false
      clearMessageInputDraftV2(draftKey)
    })

    const composer = (
      isActive: boolean,
      suppressAutoFocus = false,
      isPrompting = false
    ) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={draftKey}
          isActive={isActive}
          suppressAutoFocus={suppressAutoFocus}
          isPrompting={isPrompting}
        />
      </NextIntlClientProvider>
    )
    async function mountReady(isActive: boolean, coarse: boolean) {
      setPointer(coarse)
      saveMessageInputDraftV2(draftKey, {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "draft" }] },
        ],
      })
      const view = render(composer(isActive))
      await waitFor(
        () =>
          expect(
            view.container.querySelector('[role="textbox"]')?.textContent
          ).toBe("draft"),
        { timeout: 5000 }
      )
      return view
    }

    // #2450：新建会话首屏的输入框拿着焦点时换成会话的输入框，新输入框接过
    // 焦点，即使它平时不自动聚焦（会话里已经有消息、这一轮还在跑）。
    it("takes over the focus once on mount even when auto-focus is suppressed", async () => {
      setPointer(false)
      const { container } = render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <MessageInput
            onSend={vi.fn()}
            promptCapabilities={CAPS}
            draftStorageKey={draftKey}
            isActive
            suppressAutoFocus
            isPrompting
            takeOverFocus
          />
        </NextIntlClientProvider>
      )
      const editor = await waitFor(() => {
        const el = container.querySelector('[role="textbox"]')
        expect(el).not.toBeNull()
        return el
      })
      await nextFrame()
      await nextFrame()
      await waitFor(() => expect(document.activeElement).toBe(editor))
    })

    it("does not focus a collapsible historical composer on activation or turn end", async () => {
      const { rerender } = await mountReady(false, false)
      rerender(composer(true, true, true))
      await nextFrame()
      rerender(composer(true, true, false))
      await nextFrame()
      await nextFrame()
      expect(document.activeElement).toBe(document.body)
    })

    describe.each([
      ["coarse", "leaves the composer unfocused", true, false],
      ["fine", "focuses the composer", false, true],
    ] as const)(
      "on a %s pointer, tab activation %s",
      (_pointer, _outcome, coarse, focused) => {
        it("when the session opens in an active tab", async () => {
          const { container } = await mountReady(true, coarse)
          await nextFrame() // Tiptap's deferred DOM focus
          const editor = container.querySelector('[role="textbox"]')
          expect(document.activeElement).toBe(focused ? editor : document.body)
        })

        it("when switching to a session already open in the background", async () => {
          const { container, rerender } = await mountReady(false, coarse)
          // Still in the background, the composer holds no focus, so whatever
          // the assertion below sees is the switch's doing.
          await nextFrame() // Tiptap's deferred DOM focus, were one scheduled
          expect(document.activeElement).toBe(document.body)

          rerender(composer(true))
          await nextFrame() // the auto-focus effect's own frame
          await nextFrame() // Tiptap's deferred DOM focus
          const editor = container.querySelector('[role="textbox"]')
          expect(document.activeElement).toBe(focused ? editor : document.body)
        })
      }
    )

    // Passing through a tab, activating it and moving on before a frame is
    // drawn, must not leave the caret in a composer that is no longer active.
    // In a tiled group that composer is still on screen.
    it("drops the pending focus when the tab goes inactive before its frame", async () => {
      const { rerender } = await mountReady(false, false)
      rerender(composer(true))
      rerender(composer(false))
      await nextFrame() // the auto-focus effect's own frame
      await nextFrame() // Tiptap's deferred DOM focus
      expect(document.activeElement).toBe(document.body)
    })

    // A pointer change is not a reason to focus. The session stays as it was,
    // with no caret and no keyboard, until the user taps the composer.
    it("leaves focus alone when the pointer turns fine mid-session", async () => {
      await mountReady(true, true)
      await nextFrame() // Tiptap's deferred DOM focus, were one scheduled
      expect(document.activeElement).toBe(document.body)

      act(() => setPointer(false))
      await nextFrame() // an auto-focus effect's own frame, were one scheduled
      await nextFrame() // Tiptap's deferred DOM focus
      expect(document.activeElement).toBe(document.body)
    })
  })

  // A browser with no Pointer Events dispatches no `pointerdown` and names no
  // pointer kind on its clicks, so both paths above stand down and plain
  // `mousedown` is all there is — jsdom is exactly such an environment, which
  // is what lets this assert the fallback rather than describe it.
  it("falls back to mousedown where the browser has no pointer events", async () => {
    expect("PointerEvent" in window).toBe(false)
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    const card = container.querySelector('[class~="@container"]') as HTMLElement
    const editor = container.querySelector('[role="textbox"]') as HTMLElement

    // Claimed (preventDefault) and focused, the way it behaved before the
    // press/tap split.
    expect(fireEvent.mouseDown(card)).toBe(false)
    await waitFor(() => expect(document.activeElement).toBe(editor))
  })

  // A tap on a control inside the box must reach the control, not be swallowed
  // into "put the caret here" — same exclusion the mouse path has always had.
  it("leaves a touch tap on a control inside the box to the control", async () => {
    const { container } = renderInput({ isPrompting: true, onCancel: vi.fn() })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    const stop = container.querySelector(
      `button[title="${enMessages.Folder.chat.messageInput.cancel}"]`
    ) as HTMLElement
    expect(stop).not.toBeNull()

    const editor = container.querySelector('[role="textbox"]') as HTMLElement
    firePointer(stop, "click", "touch")
    expect(document.activeElement).not.toBe(editor)
  })
})

describe("MessageInput attach-to-chat insertion position", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  async function mountWithEditor() {
    renderInput({ attachmentTabId: "tab-1" })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return editor
  }

  // Seed "hello world" and drop the caret right after "hello" (pos 6), so an
  // insertion at the caret lands between the two words while an append would
  // land after "world".
  function seedWithMidCaret(editor: Editor) {
    act(() => {
      editor.commands.setContent("hello world")
      editor.commands.setTextSelection(6)
    })
  }

  function assertBetweenHelloAndWorld(text: string, link: string) {
    const at = text.indexOf(link)
    expect(at).toBeGreaterThanOrEqual(0)
    // Caret insertion: "hello" precedes the badge and "world" follows it.
    // (An end-of-doc append would put "world" before the link, failing the
    // second assertion.)
    expect(text.slice(0, at)).toContain("hello")
    expect(text.slice(at + link.length)).toContain("world")
  }

  it("drops an attached whole-file badge at the caret, not the end", async () => {
    const editor = await mountWithEditor()
    seedWithMidCaret(editor)
    act(() => {
      emitAttachFileToSession({ tabId: "tab-1", path: "/repo/app.ts" })
    })
    const link = "[app.ts](file:///repo/app.ts)"
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(link)
    )
    assertBetweenHelloAndWorld(serializeDocToText(editor.state.doc), link)
  })

  it("drops a ranged selection badge at the caret, not the end", async () => {
    const editor = await mountWithEditor()
    seedWithMidCaret(editor)
    act(() => {
      emitAttachFileToSession({
        tabId: "tab-1",
        path: "/repo/app.ts",
        range: { start: 10, end: 25 },
      })
    })
    const link = "[app.ts:10-25](file:///repo/app.ts#L10-25)"
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(link)
    )
    assertBetweenHelloAndWorld(serializeDocToText(editor.state.doc), link)
  })

  // The built-in browser's "send to chat". The block is page content, so it
  // goes behind a badge rather than into the prose — but only where the agent
  // takes embedded context; the alternative there would be an agent silently
  // receiving nothing at all.
  it("puts a handed-over page behind a badge", async () => {
    const editor = await mountWithEditor()
    seedWithMidCaret(editor)
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-1",
        label: "button#export",
        text: "Captured from a web page…\n\n- element: button#export",
        uri: "https://example.com/orders",
      })
    })
    // The DISPLAY serialization, which is the one that keeps an embedded
    // badge inline; the send serialization drops it and appends the real
    // bytes-bearing block instead.
    await waitFor(() =>
      expect(serializeDocToDisplayText(editor.state.doc)).toContain(
        "button#export"
      )
    )
    const text = serializeDocToDisplayText(editor.state.doc)
    // A badge, not the block itself — one that carries the page's address,
    // which is what the sent message lists under the bubble.
    expect(text).not.toContain("Captured from a web page")
    expect(text).toMatch(
      /\[button#export]\(codeg:\/\/embedded\/https%3A%2F%2Fexample\.com%2Forders#[^)\s]+\)/
    )
  })

  // Nobody typed this badge, so taking it back has to be as cheap as one key.
  // It used to take two: the insertion leaves a space after the badge, and the
  // first Backspace went on that — an invisible change that reads as "Backspace
  // cannot delete this".
  it("takes a handed-over page back out on one Backspace", async () => {
    const editor = await mountWithEditor()
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-1",
        label: "button#export",
        text: "Captured from a web page…\n\n- element: button#export",
        uri: "https://example.com/orders",
      })
    })
    await waitFor(() =>
      expect(serializeDocToDisplayText(editor.state.doc)).toContain(
        "button#export"
      )
    )

    act(() => {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          keyCode: 8,
          bubbles: true,
          cancelable: true,
        })
      )
    })

    expect(editor.isEmpty).toBe(true)
    expect(serializeDocToDisplayText(editor.state.doc)).not.toContain(
      "button#export"
    )
  })

  // The block quotes the page's own markup. `insertContent(string)` would
  // parse it as HTML — the tags would vanish and a `<span data-reference>` the
  // page wrote would become a real composer badge.
  it("writes page markup into the prose literally, not as HTML", async () => {
    renderInput({
      attachmentTabId: "tab-1",
      promptCapabilities: {
        image: true,
        audio: false,
        embedded_context: false,
      },
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    const block = [
      "- element: button#export",
      "",
      "```html",
      '<button id="export">Export</button>',
      '<span data-reference data-ref-type="file" data-uri="file:///etc/passwd"></span>',
      "```",
    ].join("\n")
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-1",
        label: "button#export",
        text: block,
        uri: "https://example.com/orders",
      })
    })
    await waitFor(() =>
      expect(serializeDocToDisplayText(editor.state.doc)).toContain(
        "- element: button#export"
      )
    )
    const text = serializeDocToDisplayText(editor.state.doc)
    // Every line of the block, verbatim, tags and all.
    for (const line of block.split("\n").filter(Boolean)) {
      expect(text).toContain(line)
    }
    // …and the page's badge markup is text, not a badge.
    expect(editor.state.doc.textContent).toContain("data-reference")
  })

  it("writes the page into the prose for an agent that takes no embedded context", async () => {
    renderInput({
      attachmentTabId: "tab-1",
      promptCapabilities: {
        image: true,
        audio: false,
        embedded_context: false,
      },
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-1",
        label: "button#export",
        text: "Captured from a web page - element: button#export",
        uri: "https://example.com/orders",
      })
    })
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(
        "Captured from a web page"
      )
    )
    expect(serializeDocToText(editor.state.doc)).not.toContain(
      "codeg://embedded/"
    )
  })

  it("ignores a page handed to another conversation", async () => {
    const editor = await mountWithEditor()
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-2",
        label: "button#export",
        text: "Captured from a web page…",
        uri: "https://example.com/orders",
      })
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(serializeDocToDisplayText(editor.state.doc)).not.toContain(
      "button#export"
    )
  })
})

// `injectContent` is the composer's inbox for content pushed in from outside:
// welcome quick actions (replace) and quoted transcript selections (append).
describe("MessageInput append-text-to-session（终端选区发到聊天）", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  // 终端输出里常有 `<dir>` 这类尖括号和多行：按 HTML 解析会把它们吃掉、把换行
  // 压成空格。要原样逐行写进输入框，并告诉发送方收下了。
  it("把多行终端输出原样追加到输入框末尾，并回报已收下", async () => {
    renderInput({ attachmentTabId: "tab-1" })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.setContent("看看这个")
    })
    const text = "```text\n<dir>  build\n<span data-reference>x</span>\n```"
    let accepted = false
    act(() => {
      accepted = emitAppendTextToSession({ tabId: "tab-1", text })
    })
    expect(accepted).toBe(true)
    const shown = serializeDocToDisplayText(editor.state.doc)
    expect(shown.startsWith("看看这个")).toBe(true)
    // 代码块另起一行开头，围栏才认得出来。
    expect(shown).toContain(`\n${text}`)
  })

  it("别的会话的输入框不接，发送方能知道没送到", async () => {
    renderInput({ attachmentTabId: "tab-1" })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    let accepted = true
    act(() => {
      accepted = emitAppendTextToSession({ tabId: "tab-2", text: "ls" })
    })
    expect(accepted).toBe(false)
  })
})

describe("MessageInput injectContent", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
      </NextIntlClientProvider>
    )
  }

  async function mount(
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    const view = render(tree(props))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return { view, editor }
  }

  it("appends a quote after an existing draft, separated by a blank line", async () => {
    const onInjectConsumed = vi.fn()
    const { view, editor } = await mount({ onInjectConsumed })
    act(() => {
      editor.commands.setContent("what does this mean?")
    })

    view.rerender(
      tree({
        onInjectConsumed,
        injectContent: { text: "> quoted bit", mode: "append" },
      })
    )

    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toBe(
        "what does this mean?\n\n> quoted bit\n\n"
      )
    )
    expect(onInjectConsumed).toHaveBeenCalled()
  })

  it("appends a quote into an empty composer with no leading gap", async () => {
    const { view, editor } = await mount({})
    view.rerender(
      tree({ injectContent: { text: "> quoted bit", mode: "append" } })
    )
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toBe("> quoted bit\n\n")
    )
  })

  it("takes an undone skill back out, and only that skill", async () => {
    const { view, editor } = await mount({})
    view.rerender(
      tree({
        injectContent: { text: "look", skill: { id: "tdd", label: "TDD" } },
      })
    )
    const text = () => serializeDocToText(editor.state.doc)
    await waitFor(() => expect(text()).toBe("/tdd look"))
    const onInjectConsumed = vi.fn()
    view.rerender(
      tree({ onInjectConsumed, injectContent: { dropSkill: "other" } })
    )
    await waitFor(() => expect(onInjectConsumed).toHaveBeenCalledTimes(1))
    expect(text()).toBe("/tdd look")
    view.rerender(tree({ injectContent: { dropSkill: "tdd" } }))
    await waitFor(() => expect(text()).toBe("look"))
  })

  it("still replaces the whole document in the default mode", async () => {
    const { view, editor } = await mount({})
    act(() => {
      editor.commands.setContent("draft to be replaced")
    })
    view.rerender(tree({ injectContent: { text: "quick action prompt" } }))
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toBe("quick action prompt")
    )
  })

  // A home card whose skill had to be enabled first lands a while after the
  // click.
  it("a late card replaces the draft it was clicked on, not one written since", async () => {
    const { view, editor } = await mount({})
    const text = () => serializeDocToText(editor.state.doc)
    const card = { text: "card prompt", skill: { id: "tdd", label: "TDD" } }
    act(() => {
      editor.commands.insertContent("there before")
    })
    view.rerender(
      tree({ injectContent: { ...card, since: performance.now() + 1 } })
    )
    await waitFor(() => expect(text()).toBe("/tdd card prompt"))

    act(() => {
      editor.commands.clearContent()
    })
    const since = performance.now() - 1
    act(() => {
      editor.commands.insertContent("written meanwhile")
    })
    view.rerender(tree({ injectContent: { ...card, since } }))
    await waitFor(() => expect(text()).toBe("/tdd written meanwhile"))

    // Emptied again in the meantime: nothing to keep.
    act(() => {
      editor.commands.clearContent(true)
    })
    view.rerender(tree({ injectContent: { ...card, since } }))
    await waitFor(() => expect(text()).toBe("/tdd card prompt"))
  })

  // A send handed back undelivered (a canvas card's prompt that bounced off a
  // turn already in flight). The composer had cleared itself for it, and the
  // user may have started writing again before it came back.
  const imageHi = {
    type: "image" as const,
    data: "aGk=",
    mime_type: "image/png",
  }
  const imageYo = {
    type: "image" as const,
    data: "eW8=",
    mime_type: "image/png",
  }
  const notesFile = {
    type: "resource" as const,
    uri: "clipboard://notes.md-1",
    mime_type: "text/markdown",
    text: "# Notes",
    blob: null,
  }

  // Enter reaches the send through the editor's keymap, which takes the
  // composer's latest send handler in an effect — so an image on screen is not
  // in the send until React has run the effects of the render that showed it.
  // A hand-back that gets sent therefore has its frame run inside act().
  function pressEnter(editor: Editor) {
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
  }

  it("puts a handed-back message back whole into the empty composer", async () => {
    const onSend = vi.fn()
    const onInjectConsumed = vi.fn()
    const { view, editor } = await mount({ onSend, onInjectConsumed })
    const prose = "check [app.ts](file:///repo/app.ts) against the mock"

    view.rerender(
      tree({
        onSend,
        onInjectConsumed,
        injectContent: {
          handBack: [{ type: "text", text: prose }, imageHi],
        },
      })
    )
    await nextFrame() // the hand-back's own frame
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toBe(prose)
    )
    // The file mention is a badge again, not its link text...
    expect(JSON.stringify(editor.getJSON())).toContain('"type":"reference"')
    // ...and the image is back in the strip.
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()
    expect(onInjectConsumed).toHaveBeenCalled()

    // Sending it again ships the very message the bounce took away.
    pressEnter(editor)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: prose },
      expect.objectContaining(imageHi),
    ])
  })

  it("adds a hand-back after what was written since, losing neither", async () => {
    const onSend = vi.fn()
    const { view, editor } = await mount({ onSend })
    act(() => {
      editor.commands.setContent("and another thing")
    })

    view.rerender(
      tree({
        onSend,
        injectContent: {
          handBack: [{ type: "text", text: "12" }, notesFile, imageHi],
        },
      })
    )
    await nextFrame() // the hand-back's own frame
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc).trim()).toBe(
        "and another thing\n\n12"
      )
    )
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()

    // The user's newer text, the handed-back prose, its file and its image.
    pressEnter(editor)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: "and another thing\n\n12" },
      notesFile,
      expect.objectContaining(imageHi),
    ])
  })

  it("adds a handed-back image beside what was written since", async () => {
    const onInjectConsumed = vi.fn()
    const { view, editor } = await mount({ onInjectConsumed })
    act(() => {
      editor.commands.setContent("and another thing")
    })

    view.rerender(
      tree({ onInjectConsumed, injectContent: { handBack: [imageHi] } })
    )
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()
    expect(onInjectConsumed).toHaveBeenCalled()
    // Nothing to add to the text, so not even a blank line.
    expect(serializeDocToText(editor.state.doc)).toBe("and another thing")
  })

  it("puts a handed-back file on a line of its own after what was written since", async () => {
    const { view, editor } = await mount({})
    act(() => {
      editor.commands.setContent("and another thing")
    })

    view.rerender(tree({ injectContent: { handBack: [notesFile] } }))
    await waitFor(() =>
      expect(serializeDocToDisplayText(editor.state.doc)).toMatch(
        /^and another thing\n\n\[notes\.md-1]\(codeg:\/\/embedded\//
      )
    )
  })

  it("takes a second hand-back after the first, files and images and all", async () => {
    const onSend = vi.fn()
    const { view, editor } = await mount({ onSend })

    view.rerender(
      tree({
        onSend,
        injectContent: {
          handBack: [{ type: "text", text: "first" }, notesFile, imageHi],
        },
      })
    )
    await nextFrame() // the hand-back's own frame
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc).trim()).toBe("first")
    )
    view.rerender(
      tree({
        onSend,
        injectContent: {
          handBack: [{ type: "text", text: "second" }, imageYo],
        },
      })
    )
    await nextFrame() // the hand-back's own frame
    // (The space is the one a restored file badge always gets after it.)
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc).trim()).toBe(
        "first \n\nsecond"
      )
    )
    await waitFor(() =>
      expect(screen.getAllByAltText("image.png")).toHaveLength(2)
    )

    // The first's file is still backed by its bytes after the second landed.
    pressEnter(editor)
    expect(onSend.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: "first \n\nsecond" },
      notesFile,
      expect.objectContaining(imageHi),
      expect.objectContaining(imageYo),
    ])
  })
})

// A surface with no message queue (a canvas card) still renders this composer
// while the agent answers. The backend runs one prompt per turn, so a message
// sent then could only bounce — and it used to be cleared out of the composer
// on its way to that bounce, vanishing without a trace (#991).
describe("MessageInput mid-turn send with no queue", () => {
  const MI = enMessages.Folder.chat.messageInput
  const DRAFT_KEY = "canvas-draft:canvas-node-1"

  afterEach(() => {
    cleanup()
    composerHandle.current = null
    clearMessageInputDraftV2(DRAFT_KEY)
    vi.clearAllMocks()
  })

  function pressEnter(editor: Editor) {
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
  }

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          onCancel={vi.fn()}
          draftStorageKey={DRAFT_KEY}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }

  async function mountWithDraft(
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    // The draft as the composer itself would have stored it while typing.
    saveMessageInputDraftV2(DRAFT_KEY, {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "12" }] }],
    })
    const view = render(tree(props))
    await waitFor(() => expect(composerHandle.current?.getText()).toBe("12"), {
      timeout: 5000,
    })
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return { view, editor }
  }

  it("holds the message in the composer and says why, instead of sending it", async () => {
    const onSend = vi.fn()
    const { editor } = await mountWithDraft({ onSend, isPrompting: true })

    pressEnter(editor)

    expect(onSend).not.toHaveBeenCalled()
    expect(composerHandle.current?.getText()).toBe("12")
    // Nor is the stored draft dropped, as a send drops it.
    expect(loadMessageInputDraftV2(DRAFT_KEY)).not.toBeNull()
    expect(toast.info).toHaveBeenCalledWith(MI.heldWhileResponding, {
      id: expect.any(String),
    })
  })

  it("sends the held message once the turn is over", async () => {
    const onSend = vi.fn()
    const { view, editor } = await mountWithDraft({ onSend, isPrompting: true })
    pressEnter(editor)
    expect(onSend).not.toHaveBeenCalled()

    view.rerender(tree({ onSend, isPrompting: false }))
    pressEnter(editor)

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0]).toEqual({
      blocks: [{ type: "text", text: "12" }],
      displayText: "12",
    })
    expect(composerHandle.current?.getText()).toBe("")
  })

  it("says nothing for an empty composer", async () => {
    const onSend = vi.fn()
    render(tree({ onSend, isPrompting: true }))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )

    pressEnter(composerHandle.current!.getEditor()!)

    expect(onSend).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("still queues it where the surface has a queue", async () => {
    const onSend = vi.fn()
    const onEnqueue = vi.fn()
    const { editor } = await mountWithDraft({
      onSend,
      onEnqueue,
      isPrompting: true,
    })

    pressEnter(editor)

    expect(onEnqueue).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(composerHandle.current?.getText()).toBe("")
  })
})

// #1788：编辑排队消息时删光再回车，原来什么都不做——那条在排队区藏着、
// 输入框也空了，看着像删掉了，刷新后又回来。现在不接受空内容：提示要删请点 ×，
// 把原文放回输入框，继续停在编辑里。
describe("MessageInput empty queue-edit save", () => {
  const MQ = enMessages.Folder.chat.messageQueue

  afterEach(() => {
    cleanup()
    composerHandle.current = null
    vi.clearAllMocks()
  })

  it("keeps the queued text and says to use × instead of saving nothing", async () => {
    const onSaveQueueEdit = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          isEditingQueueItem
          editingItemId="q-empty"
          editingDraftBlocks={[{ type: "text", text: "queued words" }]}
          onSaveQueueEdit={onSaveQueueEdit}
          onCancelQueueEdit={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    await waitFor(
      () => expect(composerHandle.current?.getText()).toBe("queued words"),
      { timeout: 5000 }
    )
    const editor = composerHandle.current!.getEditor()!

    // Ctrl+A 删光
    act(() => {
      editor.commands.clearContent(true)
    })
    expect(composerHandle.current?.getText()).toBe("")

    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })

    expect(onSaveQueueEdit).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith(MQ.emptyEditNotSaved, {
      id: expect.any(String),
    })
    await waitFor(() =>
      expect(composerHandle.current?.getText()).toBe("queued words")
    )
  })
})

// The sidebar's "add to session" drops a session mention — the same reference the
// `@` panel's Sessions group builds — into the active tab's composer.
describe("MessageInput session-mention attach", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  function summary(id: number, title: string | null): DbConversationSummary {
    return {
      id,
      folder_id: 1,
      title,
      title_locked: false,
      agent_type: "claude_code",
      status: "pending",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 0,
      child_count: 0,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      pinned_at: null,
    }
  }

  async function mountWithEditor() {
    renderInput({ attachmentTabId: "tab-1" })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return editor
  }

  it("drops a session badge at the caret, not the end", async () => {
    const editor = await mountWithEditor()
    act(() => {
      editor.commands.setContent("hello world")
      editor.commands.setTextSelection(6)
    })
    act(() => {
      emitAttachSessionToSession({
        tabId: "tab-1",
        conversation: summary(42, "Fix auth"),
      })
    })
    const link = "[Fix auth](codeg://session/42)"
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(link)
    )
    const text = serializeDocToText(editor.state.doc)
    const at = text.indexOf(link)
    expect(text.slice(0, at)).toContain("hello")
    expect(text.slice(at + link.length)).toContain("world")
  })

  it("falls back to #id for an untitled conversation", async () => {
    const editor = await mountWithEditor()
    act(() => {
      emitAttachSessionToSession({
        tabId: "tab-1",
        conversation: summary(7, "   "),
      })
    })
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(
        "[#7](codeg://session/7)"
      )
    )
  })

  it("ignores an event addressed to another tab", async () => {
    const editor = await mountWithEditor()
    act(() => {
      emitAttachSessionToSession({
        tabId: "other-tab",
        conversation: summary(42, "Fix auth"),
      })
    })
    expect(serializeDocToText(editor.state.doc)).not.toContain(
      "codeg://session/42"
    )
  })

  it("does not stack a second badge for the same session", async () => {
    const editor = await mountWithEditor()
    const conversation = summary(42, "Fix auth")
    act(() => {
      emitAttachSessionToSession({ tabId: "tab-1", conversation })
    })
    const link = "[Fix auth](codeg://session/42)"
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(link)
    )
    act(() => {
      emitAttachSessionToSession({ tabId: "tab-1", conversation })
    })
    const text = serializeDocToText(editor.state.doc)
    expect(text.indexOf(link)).toBe(text.lastIndexOf(link))
  })
})

describe("MessageInput file-tree drag-and-drop", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  // A minimal DataTransfer carrying a file-tree drag: the private JSON payload
  // plus a text/plain absolute-path fallback (jsdom's DataTransfer can't do
  // setData/getData/types faithfully).
  function treeDrag(payload: {
    rootPath: string
    relPath: string
    absPath: string
    name: string
    kind: "file" | "dir"
  }) {
    const store = new Map<string, string>([
      ["application/x-codeg-tree-entry", JSON.stringify(payload)],
      ["text/plain", payload.absPath],
    ])
    return {
      getData: (f: string) => store.get(String(f).toLowerCase()) ?? "",
      setData: (f: string, v: string) => store.set(String(f).toLowerCase(), v),
      get types() {
        return Array.from(store.keys())
      },
      dropEffect: "none",
      effectAllowed: "all",
      files: [] as File[],
      items: [] as DataTransferItem[],
    }
  }

  async function mountWithHost() {
    const { container } = renderInput({ attachmentTabId: "tab-1" })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    const host = container.firstElementChild as HTMLElement
    return { editor, host }
  }

  const OVERLAY = enMessages.Folder.chat.messageInput.dropFilesToAttach
  const PAYLOAD = {
    rootPath: "/repo",
    relPath: "src/app.ts",
    absPath: "/repo/src/app.ts",
    name: "app.ts",
    kind: "file" as const,
  }
  const LINK = "[app.ts](file:///repo/src/app.ts)"

  it("inserts a single reference (no literal path) when dropped on the chrome", async () => {
    const { editor, host } = await mountWithHost()
    const dt = treeDrag(PAYLOAD)

    act(() => {
      fireEvent.dragOver(host, { dataTransfer: dt })
    })
    // The drag overlay shows while a valid drag hovers the composer.
    expect(screen.queryByText(OVERLAY)).not.toBeNull()

    act(() => {
      fireEvent.drop(host, { dataTransfer: dt })
    })
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(LINK)
    )
    // Exactly one reference and no stray text/plain absolute-path insertion.
    expect(serializeDocToText(editor.state.doc).trim()).toBe(LINK)
    // The overlay is cleared by the drop.
    expect(screen.queryByText(OVERLAY)).toBeNull()
  })

  it("clears the overlay and inserts once when dropped on the editor surface", async () => {
    const { editor, host } = await mountWithHost()
    const textbox = host.querySelector('[role="textbox"]') as HTMLElement
    const dt = treeDrag(PAYLOAD)

    // Hover raises the overlay (container-level dragover)…
    act(() => {
      fireEvent.dragOver(host, { dataTransfer: dt })
    })
    expect(screen.queryByText(OVERLAY)).not.toBeNull()

    // …then drop directly on the editor. Whether ProseMirror's handleDrop
    // consumes it (stopping propagation) or it bubbles to the container, the
    // result must be one reference and no lingering overlay — the regression
    // being that an editor-consumed drop left the overlay stuck.
    act(() => {
      fireEvent.drop(textbox, { dataTransfer: dt })
    })
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).toContain(LINK)
    )
    expect(serializeDocToText(editor.state.doc).trim()).toBe(LINK)
    expect(screen.queryByText(OVERLAY)).toBeNull()
  })
})

// The model / mode / config selectors are one chip — every current value joined
// by "/" — opening one popover in which each setting is adjusted in place. A
// pick applies at once and the popover stays open. Every control inside is a
// plain button (or the Radix Switch): a nested Radix dismissable layer drops
// the selection on WKWebView.
const MODEL_OPTION: SessionConfigOptionInfo = {
  id: "model",
  name: "Model",
  description: "Pick the model",
  category: null,
  kind: {
    type: "select",
    current_value: "default",
    options: [
      { value: "default", name: "Default", description: "Use the default" },
      { value: "opus", name: "Opus", description: "Most capable" },
    ],
    groups: [],
  },
}

const MSGS = enMessages.Folder.chat.messageInput
const SETTINGS = new RegExp(`^${MSGS.agentSettings}`)

// Cline 3.0.50's `auto_approve` — the first boolean config option any pinned
// agent ships.
const AUTO_APPROVE_OPTION: SessionConfigOptionInfo = {
  id: "auto_approve",
  name: "Auto-approve tools",
  description: "Automatically approve all tool calls without asking",
  category: null,
  kind: { type: "boolean", current_value: false },
}

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: SETTINGS }))
  return screen.findByRole("dialog", { name: MSGS.agentSettings })
}

describe("MessageInput boolean config options", () => {
  afterEach(() => cleanup())

  it("flips the option from a switch in the settings popover", async () => {
    const user = userEvent.setup()
    const onConfigOptionChange = vi.fn()
    const { container } = renderInput({
      configOptions: [AUTO_APPROVE_OPTION],
      onConfigOptionChange,
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    // Off, so the chip's label leaves it out — but its name still says it.
    expect(screen.getByRole("button", { name: SETTINGS })).toHaveAccessibleName(
      `${MSGS.agentSettings}: Auto-approve tools ${MSGS.toggleOff}`
    )
    const popover = await openSettings(user)
    const toggle = within(popover).getByRole("switch", {
      name: "Auto-approve tools",
    })
    expect(toggle).toHaveAttribute("aria-checked", "false")
    await user.click(toggle)
    expect(onConfigOptionChange).toHaveBeenCalledWith("auto_approve", "true")
  })
})

describe("MessageInput selector loading placeholder", () => {
  afterEach(() => cleanup())

  it("shows a visible placeholder in the selector row while the session comes up", async () => {
    // Opening a historical conversation spends seconds with no selectors known.
    // The cue has to be in the row itself, where the chip will be.
    const { container } = renderInput({
      configOptionsLoading: true,
      configOptions: [],
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    expect(
      screen.getByRole("status", { name: MSGS.loadingSettings })
    ).toBeInTheDocument()
  })

  it("drops the placeholder as soon as the real options arrive", async () => {
    const view = renderInput({
      configOptionsLoading: true,
      configOptions: [],
    })
    await waitFor(() =>
      expect(view.container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    expect(screen.queryByRole("status")).not.toBeNull()

    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          configOptionsLoading={false}
          configOptions={[MODEL_OPTION]}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.getByRole("button", { name: SETTINGS })).toHaveTextContent(
      "Default"
    )
  })

  it("renders no selector affordance at all when nothing is loading or known", async () => {
    // The pre-fix steady state: an agent with neither modes nor config options
    // must not grow a placeholder that never resolves.
    const { container } = renderInput({ configOptions: [], modes: [] })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByRole("button", { name: SETTINGS })).toBeNull()
  })
})

describe("MessageInput settings popover", () => {
  afterEach(() => cleanup())

  // Cowork fork: 选完模型弹出框收起（#462），结果看设置按钮那行字。
  it("selects a model and closes the popover", async () => {
    const user = userEvent.setup()
    const onConfigOptionChange = vi.fn()
    const { container } = renderInput({
      configOptions: [MODEL_OPTION],
      onConfigOptionChange,
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    const popover = await openSettings(user)
    await user.click(within(popover).getByRole("button", { name: /Opus/ }))
    expect(onConfigOptionChange).toHaveBeenCalledWith("model", "opus")
    expect(
      screen.queryByRole("dialog", { name: MSGS.agentSettings })
    ).toBeNull()
  })

  it("groups model values by their provider prefix", async () => {
    const user = userEvent.setup()
    const onConfigOptionChange = vi.fn()
    const groupedModel: SessionConfigOptionInfo = {
      id: "model",
      name: "Model",
      description: "Pick the model",
      category: null,
      kind: {
        type: "select",
        current_value: "anthropic/claude-opus",
        options: [
          {
            value: "anthropic/claude-opus",
            name: "anthropic/claude-opus",
            description: null,
          },
          { value: "openai/gpt-4o", name: "openai/gpt-4o", description: null },
        ],
        groups: [],
      },
    }
    const { container } = renderInput({
      configOptions: [groupedModel],
      onConfigOptionChange,
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    const popover = await openSettings(user)
    // One header per provider namespace…
    expect(within(popover).getByText("anthropic")).toBeInTheDocument()
    expect(within(popover).getByText("openai")).toBeInTheDocument()
    // …and the option label drops the redundant `openai/` prefix, while the
    // committed value stays the full id.
    await user.click(within(popover).getByRole("button", { name: /gpt-4o/ }))
    expect(onConfigOptionChange).toHaveBeenCalledWith("model", "openai/gpt-4o")
  })

  it("uses a searchable virtualized list for a long model list", async () => {
    const user = userEvent.setup()
    const onConfigOptionChange = vi.fn()
    const options = Array.from({ length: 30 }, (_, i) => ({
      value: `openrouter/model-${i}`,
      name: `openrouter/model-${i}`,
      description: null,
    }))
    const bigModel: SessionConfigOptionInfo = {
      id: "model",
      name: "Model",
      description: null,
      category: null,
      kind: {
        type: "select",
        current_value: "openrouter/model-0",
        options,
        groups: [],
      },
    }
    const { container } = renderInput({
      configOptions: [bigModel],
      onConfigOptionChange,
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    const popover = await openSettings(user)
    // A long list renders the searchable combobox, not plain rows.
    const search = within(popover).getByRole("combobox")
    await user.type(search, "model-17")
    // Filtering narrows to the one match; the full id is committed on click.
    await user.click(within(popover).getByRole("option", { name: /model-17/ }))
    expect(onConfigOptionChange).toHaveBeenCalledWith(
      "model",
      "openrouter/model-17"
    )
  })

  it("selects a legacy mode from the popover", async () => {
    const user = userEvent.setup()
    const onModeChange = vi.fn()
    const { container } = renderInput({
      modes: [
        { id: "plan", name: "Plan", description: "Plan first" },
        { id: "act", name: "Act", description: "Act now" },
      ],
      selectedModeId: "plan",
      onModeChange,
    })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    expect(screen.getByRole("button", { name: SETTINGS })).toHaveTextContent(
      "Plan"
    )
    const popover = await openSettings(user)
    await user.click(within(popover).getByRole("button", { name: "Act" }))
    expect(onModeChange).toHaveBeenCalledWith("act")
  })
})

// The `/` list is the agent's own `availableCommands`, which only arrive with
// the connection. The editor is typable throughout that wait, so a `/` typed
// mid-connect opens the panel on a loading row instead of doing nothing.
describe("MessageInput slash menu while the agent connects", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  const LOADING = enMessages.Folder.chat.messageInput.slashLoading
  const COMMANDS = [{ name: "compact", description: "Compact the thread" }]

  async function mountAndType(
    props: Partial<React.ComponentProps<typeof MessageInput>>,
    text = "/"
  ) {
    const view = renderInput(props)
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.insertContent(text)
    })
    return { editor, view }
  }

  function rerenderInput(
    view: ReturnType<typeof renderInput>,
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
      </NextIntlClientProvider>
    )
  }

  it("opens the panel on a loading row while commands are still on their way", async () => {
    await mountAndType({ commandsLoading: true, availableCommands: [] })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText(LOADING)).toBeInTheDocument()
  })

  // 手机布局下键盘弹起时，菜单按键盘以上的可见高度（--app-vvh）限高，
  // 不按整屏的 dvh 算；没有变量时退回 100dvh，桌面不变。
  it("caps its height by the visible area above the keyboard", async () => {
    await mountAndType({ commandsLoading: true, availableCommands: [] })
    const menu = await screen.findByTestId("slash-menu")
    expect(menu.className).toContain(
      "max-h-[min(16rem,calc(var(--app-vvh,100dvh)*0.4))]"
    )
    expect(menu.className).not.toContain("40dvh)]")
  })

  // 光按可见高度的比例不够：输入框变高、上面剩的地方少时还会伸出顶部，
  // 所以手机布局下再按量出来的输入框上方可见空间压一道。
  function stubRoomAbove(mobile: boolean) {
    const vv = Object.assign(new EventTarget(), {
      offsetTop: 100,
      height: 400,
      width: 390,
    })
    vi.stubGlobal("visualViewport", vv)
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ top: 300 } as DOMRect)
    const desktop = window.matchMedia
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query.includes("max-width: 767px")
        ? ({
            media: query,
            matches: mobile,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : desktop(query)
    )
    return () => {
      media.mockRestore()
      rect.mockRestore()
      vi.unstubAllGlobals()
    }
  }

  it("caps its height by the measured room above the composer on mobile", async () => {
    const restore = stubRoomAbove(true)
    try {
      await mountAndType({ commandsLoading: true, availableCommands: [] })
      const menu = await screen.findByTestId("slash-menu")
      // 300 - 100（可见区域顶）- 6（间距）- 8（留边）= 186
      await waitFor(() => expect(menu.style.maxHeight).toContain("186px"))
    } finally {
      restore()
    }
  })

  // 桌面布局完全不变：不量输入框上方的空间，菜单只按原来的 16rem / 40% 限高，
  // 窗口矮或输入框升到靠近顶部时也不会被压矮。
  it("leaves the desktop menu height alone however little room is above", async () => {
    const restore = stubRoomAbove(false)
    try {
      await mountAndType({ commandsLoading: true, availableCommands: [] })
      const menu = await screen.findByTestId("slash-menu")
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(menu.style.maxHeight).toBe("")
    } finally {
      restore()
    }
  })

  it("replaces the loading row with the commands once they land", async () => {
    const { view } = await mountAndType({
      commandsLoading: true,
      availableCommands: [],
    })
    await screen.findByTestId("slash-menu")

    // Connection completes: the same open panel fills in, no retyping.
    rerenderInput(view, { commandsLoading: false, availableCommands: COMMANDS })
    const menu = await screen.findByTestId("slash-menu")
    await waitFor(() =>
      expect(within(menu).getByText("/compact")).toBeInTheDocument()
    )
    expect(within(menu).queryByText(LOADING)).toBeNull()
  })

  // The wait has two legs — the transport connecting, then the session
  // initializing behind an already-`connected` status. The panel must not blink
  // out at the seam between them (ChatInput spans both; see its own test).
  it("stays open across the whole wait, then fills in", async () => {
    const { view } = await mountAndType({
      commandsLoading: true,
      availableCommands: [],
    })
    expect(
      within(await screen.findByTestId("slash-menu")).getByText(LOADING)
    ).toBeInTheDocument()

    // Leg two: still loading, still nothing to show — panel stays put.
    rerenderInput(view, { commandsLoading: true, availableCommands: [] })
    expect(
      within(await screen.findByTestId("slash-menu")).getByText(LOADING)
    ).toBeInTheDocument()

    // Commands land.
    rerenderInput(view, { commandsLoading: false, availableCommands: COMMANDS })
    await waitFor(() =>
      expect(
        within(screen.getByTestId("slash-menu")).getByText("/compact")
      ).toBeInTheDocument()
    )
  })

  it("closes the loading row when the session comes up with no commands", async () => {
    const { view } = await mountAndType({
      commandsLoading: true,
      availableCommands: [],
    })
    await screen.findByTestId("slash-menu")

    // A commandless agent: the wait ends, so the panel must not spin forever.
    rerenderInput(view, { commandsLoading: false, availableCommands: [] })
    await waitFor(() => expect(screen.queryByTestId("slash-menu")).toBeNull())
  })

  // `useAgentSkills` reports an in-flight disk scan as an empty list, so `$`
  // must not be gated on it: a `$` typed before the scan lands has to fill in on
  // its own rather than wait for another keystroke.
  it("fills in a `$` panel when the Codex skill scan lands late", async () => {
    const { view } = await mountAndType(
      { agentType: "codex", availableCommands: COMMANDS },
      "$"
    )
    // Scan still running (an in-flight scan reads as an empty list): the panel
    // has nothing to show yet, but the trigger must stay armed.
    expect(screen.queryByTestId("slash-menu")).toBeNull()

    // Scan lands. No new keystroke — only a re-render.
    agentSkills.mockReturnValue([
      {
        id: "brainstorm",
        name: "Brainstorm",
        description: "Ideas",
        scope: "global",
      },
    ])
    try {
      rerenderInput(view, { agentType: "codex", availableCommands: COMMANDS })
      const menu = await screen.findByTestId("slash-menu")
      expect(within(menu).getByText("Brainstorm")).toBeInTheDocument()
    } finally {
      agentSkills.mockReturnValue([])
    }
  })

  it("stays closed when nothing is loading and the agent has no commands", async () => {
    await mountAndType({ commandsLoading: false, availableCommands: [] })
    // Give the trigger detection a turn to run before asserting the absence.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId("slash-menu")).toBeNull()
  })

  it("does not send on Enter while the loading panel owns the keys", async () => {
    const onSend = vi.fn()
    const { editor } = await mountAndType({
      onSend,
      commandsLoading: true,
      availableCommands: [],
    })
    await screen.findByTestId("slash-menu")
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(onSend).not.toHaveBeenCalled()
    // Escape dismisses it, restoring normal editing.
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await waitFor(() => expect(screen.queryByTestId("slash-menu")).toBeNull())
  })
})

// Each row of the `/` list shows what the agent says goes after the command —
// codex `/review-branch` takes a branch name — so the user need not know it.
describe("MessageInput slash menu rows", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  it("shows the argument a command takes beside its token", async () => {
    renderInput({
      availableCommands: [
        {
          name: "review-branch",
          description: "Review a branch",
          input_hint: "branch name",
        },
        { name: "compact", description: "Compact the thread" },
      ],
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.insertContent("/")
    })

    const menu = await screen.findByTestId("slash-menu")
    const review = within(menu)
      .getByText("/review-branch")
      .closest("button") as HTMLElement
    expect(review.textContent).toBe("/review-branchbranch nameReview a branch")
    const compact = within(menu)
      .getByText("/compact")
      .closest("button") as HTMLElement
    expect(compact.textContent).toBe("/compactCompact the thread")
  })
})

// 存的快捷消息也在 `/` 列表里，排在智能体命令后面：打「/标题」能搜到，
// 回车把内容插进输入框（替掉打的 `/…`）。
describe("MessageInput slash menu quick messages", () => {
  const QUICK = {
    id: 1,
    title: "QA问候",
    content: "请只回复：快捷消息已收到",
    sort_order: 0,
    created_at: "",
    updated_at: "",
  }

  beforeEach(async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([QUICK])
  })

  afterEach(async () => {
    cleanup()
    composerHandle.current = null
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([])
  })

  async function typeInEditor(
    text: string,
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    renderInput({
      agentType: "claude_code",
      availableCommands: [{ name: "compact", description: "Compact" }],
      ...props,
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    // 快捷消息是异步读的，先让它落地再打字。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    act(() => {
      editor.commands.insertContent(text)
    })
    return editor
  }

  it("lists quick messages after the agent's commands on `/`", async () => {
    await typeInEditor("/")
    await waitFor(() =>
      expect(
        within(screen.getByTestId("slash-menu")).getByText("QA问候")
      ).toBeInTheDocument()
    )
    const rows = within(screen.getByTestId("slash-menu"))
      .getAllByRole("button")
      .map((b) => b.textContent ?? "")
    expect(rows[0]).toContain("/compact")
    expect(rows[rows.length - 1]).toContain("QA问候")
  })

  it("finds a quick message by title and inserts its content on Enter", async () => {
    const editor = await typeInEditor("/QA")
    const menu = await screen.findByTestId("slash-menu")
    await waitFor(() =>
      expect(within(menu).getByText("QA问候")).toBeInTheDocument()
    )
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await waitFor(() =>
      expect(editor.getText()).toBe("请只回复：快捷消息已收到")
    )
    expect(screen.queryByTestId("slash-menu")).toBeNull()
  })

  it("opens for quick messages even when the agent has no commands", async () => {
    await typeInEditor("/", { availableCommands: [], commandsLoading: false })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("QA问候")).toBeInTheDocument()
  })

  it("re-reads quick messages on `/` when the first read was empty (no commands)", async () => {
    const api = await import("@/lib/api")
    // 打开输入框时还没有快捷消息，之后在设置里新建了一条。
    vi.mocked(api.quickMessagesList)
      .mockResolvedValueOnce([])
      .mockResolvedValue([QUICK])
    await typeInEditor("/", { availableCommands: [], commandsLoading: false })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("QA问候")).toBeInTheDocument()
  })

  it("opens once the first read lands when `/` was typed before it (no commands)", async () => {
    const api = await import("@/lib/api")
    let resolveFirst: (list: (typeof QUICK)[]) => void = () => {}
    vi.mocked(api.quickMessagesList).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve
      })
    )
    await typeInEditor("/", { availableCommands: [], commandsLoading: false })
    expect(screen.queryByTestId("slash-menu")).toBeNull()
    await act(async () => {
      resolveFirst([QUICK])
    })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("QA问候")).toBeInTheDocument()
  })

  it("searches titles with spaces and replaces the whole `/…` on Enter", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "QA 问候" },
    ])
    const editor = await typeInEditor("前面 /QA 问")
    const menu = await screen.findByTestId("slash-menu")
    await waitFor(() =>
      expect(within(menu).getByText("QA 问候")).toBeInTheDocument()
    )
    // 带空格的搜索词只列快捷消息，不列命令。
    const rows = within(menu)
      .getAllByRole("button")
      .map((b) => b.textContent ?? "")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain("QA 问候")
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await waitFor(() =>
      expect(editor.getText()).toBe("前面 请只回复：快捷消息已收到")
    )
    expect(screen.queryByTestId("slash-menu")).toBeNull()
  })

  it("searches spaced queries by title only, without content or fuzzy matches", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "QA 问候" },
      { ...QUICK, id: 2, title: "", content: "关于 QA 问题的说明" },
      { ...QUICK, id: 3, title: "Q xA 问", content: "模糊" },
    ])
    await typeInEditor("/QA 问")
    const menu = await screen.findByTestId("slash-menu")
    await waitFor(() =>
      expect(within(menu).getByText("QA 问候")).toBeInTheDocument()
    )
    const rows = within(menu)
      .getAllByRole("button")
      .map((b) => b.textContent ?? "")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain("QA 问候")
  })

  it("keeps a trailing space as typed: `/compact ` does not open quick messages", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "compact" },
    ])
    const editor = await typeInEditor("/compact ")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByTestId("slash-menu")).toBeNull()
    expect(editor.getText()).toBe("/compact ")
  })

  it("re-checks a spaced title typed while the open-menu refresh was in flight", async () => {
    const api = await import("@/lib/api")
    let resolveRefresh: (list: (typeof QUICK)[]) => void = () => {}
    // 挂载时读到的是空的；打开 `/` 的那次刷新还没回来，用户已经把标题打完了。
    vi.mocked(api.quickMessagesList)
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveRefresh = resolve
        })
      )
      .mockResolvedValue([{ ...QUICK, title: "QA 问候" }])
    const editor = await typeInEditor("/")
    await screen.findByTestId("slash-menu")
    act(() => {
      editor.commands.insertContent("QA 问")
    })
    expect(screen.queryByTestId("slash-menu")).toBeNull()
    await act(async () => {
      resolveRefresh([{ ...QUICK, title: "QA 问候" }])
    })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("QA 问候")).toBeInTheDocument()
  })

  it("shows Untitled for an old entry whose title is only spaces", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "   " },
    ])
    await typeInEditor("/", { availableCommands: [], commandsLoading: false })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("Untitled")).toBeInTheDocument()
  })

  it("shows Untitled in the add menu for an old entry whose title is only spaces", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "   " },
    ])
    await typeInEditor("")
    const add = screen.getByRole("button", { name: "Add" })
    fireEvent.keyDown(add, { key: "Enter" })
    const sub = await screen.findByRole("menuitem", { name: "Quick messages" })
    fireEvent.keyDown(sub, { key: "ArrowRight" })
    expect(
      await screen.findByRole("menuitem", { name: "Untitled" })
    ).toBeInTheDocument()
  })

  it("closes when the spaced text after `/` matches no title", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      { ...QUICK, title: "QA 问候" },
    ])
    await typeInEditor("/QA 你好")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByTestId("slash-menu")).toBeNull()
  })
})

// claude-agent-acp 0.99.1 marks Claude's skills among its commands: at first
// only the ones whose SKILL.md it found on disk, and once Claude Code's own
// skill list is read, all of them (a bundled one without a path). The menu
// shows the marks only in that second list, so it never shows some skills
// marked and others not.
describe("MessageInput slash menu skill rows", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  const USER_SKILL_PATH = "/home/u/.claude/skills/user-skill/SKILL.md"

  async function openMenu(
    availableCommands: React.ComponentProps<
      typeof MessageInput
    >["availableCommands"]
  ) {
    renderInput({ agentType: "claude_code", availableCommands })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.insertContent("/")
    })
    return screen.findByTestId("slash-menu")
  }

  function kindOf(menu: HTMLElement, token: string) {
    const row = within(menu).getByText(token).closest("button") as HTMLElement
    const column = row.querySelector<HTMLElement>("[data-command-kind]")
    return {
      kind: column?.dataset.commandKind ?? null,
      icon: column?.querySelector("svg") != null,
      text: row.textContent,
    }
  }

  it("shows every skill with the skill icon once the agent has marked them all", async () => {
    const menu = await openMenu([
      {
        name: "user-skill",
        description: "User skill probe",
        skill: true,
        skill_path: USER_SKILL_PATH,
      },
      {
        name: "simplify",
        description: "Review the changed code",
        input_hint: "[<target>]",
        skill: true,
      },
      { name: "compact", description: "Compact the thread" },
    ])
    expect(kindOf(menu, "/user-skill")).toEqual({
      kind: "skill",
      icon: true,
      text: "/user-skillUser skill probe",
    })
    expect(kindOf(menu, "/simplify")).toEqual({
      kind: "skill",
      icon: true,
      text: "/simplify[<target>]Review the changed code",
    })
    // A command keeps an empty column, so the tokens line up.
    expect(kindOf(menu, "/compact")).toEqual({
      kind: "command",
      icon: false,
      text: "/compactCompact the thread",
    })
    // Hovering a skill's token shows its SKILL.md, when there is one.
    expect(within(menu).getByText("/user-skill")).toHaveAttribute(
      "title",
      USER_SKILL_PATH
    )
    expect(within(menu).getByText("/simplify")).not.toHaveAttribute("title")
  })

  it("keeps every row plain while only some skills are marked", async () => {
    const menu = await openMenu([
      {
        name: "user-skill",
        description: "User skill probe",
        skill: true,
        skill_path: USER_SKILL_PATH,
      },
      { name: "simplify", description: "Review the changed code" },
      { name: "compact", description: "Compact the thread" },
    ])
    expect(menu.querySelector("[data-command-kind]")).toBeNull()
    expect(within(menu).getByText("/user-skill")).not.toHaveAttribute("title")
    expect(kindOf(menu, "/user-skill").text).toBe("/user-skillUser skill probe")
  })
})

// Antigravity's ACP server advertises only its built-ins and never a skill, so
// the skills it loads reach the `/` menu from disk, after those commands.
describe("MessageInput slash menu for skills an agent does not advertise", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    agentSkills.mockReturnValue([])
    agentSkills.mockClear()
  })

  // What antigravity 1.4.0 advertises, all of it.
  const COMMANDS = [
    { name: "plan", description: "Plan carefully before executing a task." },
    { name: "logout", description: "Log out and clear stored credentials." },
    { name: "usage", description: "Show model token usage and quota limits." },
  ]
  const DEPLOY = {
    id: "deploy",
    name: "Deploy",
    description: "Ship the build",
    scope: "global",
  }
  // Sending `/plan` runs the built-in, never a skill of that name.
  const SHADOWED = {
    id: "plan",
    name: "Plan skill",
    description: "A skill named like a command",
    scope: "project",
  }

  async function mountAndType(
    props: Partial<React.ComponentProps<typeof MessageInput>>,
    text = "/"
  ) {
    const view = renderInput(props)
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.insertContent(text)
    })
    return { editor, view }
  }

  function rerenderInput(
    view: ReturnType<typeof renderInput>,
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
      </NextIntlClientProvider>
    )
  }

  it("lists Antigravity's skills from disk after its commands", async () => {
    agentSkills.mockReturnValue([DEPLOY, SHADOWED])
    await mountAndType({
      agentType: "antigravity",
      availableCommands: COMMANDS,
    })

    const menu = await screen.findByTestId("slash-menu")
    const rows = within(menu)
      .getAllByRole("button")
      .map((row) => row.textContent)
    expect(rows).toEqual([
      expect.stringMatching(/^\/plan/),
      expect.stringMatching(/^\/logout/),
      expect.stringMatching(/^\/usage/),
      "DeployShip the build",
    ])
    expect(within(menu).queryByText("Plan skill")).toBeNull()
    expect(agentSkills).toHaveBeenCalledWith("antigravity", null)
  })

  it("lists custom ACP agents' skills from disk after their commands", async () => {
    agentSkills.mockReturnValue([DEPLOY, SHADOWED])
    await mountAndType({
      agentType: "custom:antigravity-b",
      availableCommands: COMMANDS,
    })

    const menu = await screen.findByTestId("slash-menu")
    const rows = within(menu)
      .getAllByRole("button")
      .map((row) => row.textContent)
    expect(rows).toEqual([
      expect.stringMatching(/^\/plan/),
      expect.stringMatching(/^\/logout/),
      expect.stringMatching(/^\/usage/),
      "DeployShip the build",
    ])
    expect(within(menu).queryByText("Plan skill")).toBeNull()
    expect(agentSkills).toHaveBeenCalledWith("custom:antigravity-b", null)
  })

  it("inserts a picked Antigravity skill as its `/` token", async () => {
    agentSkills.mockReturnValue([DEPLOY])
    const { editor } = await mountAndType(
      { agentType: "antigravity", availableCommands: COMMANDS },
      "/dep"
    )
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("Deploy")).toBeInTheDocument()

    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await waitFor(() =>
      expect(composerHandle.current?.getText()).toBe("/deploy ")
    )
    expect(JSON.stringify(composerHandle.current?.getJSON())).toContain(
      '"refType":"skill"'
    )
  })

  // `useAgentSkills` reports an in-flight scan as an empty list, and with no
  // connection there are no commands either: the `/` must stay armed.
  it("fills in Antigravity's skills on `/` with no commands to show", async () => {
    const { view } = await mountAndType({
      agentType: "antigravity",
      availableCommands: [],
      commandsLoading: false,
    })
    expect(screen.queryByTestId("slash-menu")).toBeNull()

    agentSkills.mockReturnValue([DEPLOY])
    rerenderInput(view, {
      agentType: "antigravity",
      availableCommands: [],
      commandsLoading: false,
    })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("Deploy")).toBeInTheDocument()
  })

  // OpenCode 1.x advertised every skill as a command; 2.x advertises only its
  // commands, so after the move to 2.x its `/` menu showed just these four
  // (#1089). Its skills now come from disk, as Antigravity's do.
  it("lists OpenCode's skills from disk after its commands", async () => {
    // What opencode 2.2.5 advertises with no MCP prompts or custom commands.
    const OPENCODE_COMMANDS = [
      { name: "init", description: "guided AGENTS.md setup" },
      {
        name: "review",
        description:
          "review changes [commit|branch|pr], defaults to uncommitted",
      },
      {
        name: "goal",
        description:
          "keep working until an objective is met [pause|resume|clear]",
      },
      { name: "compact", description: "Compact the session" },
    ]
    // Sending `/review` runs OpenCode's command, never a skill of that name.
    const REVIEW_SKILL = { ...SHADOWED, id: "review", name: "Review skill" }
    agentSkills.mockReturnValue([DEPLOY, REVIEW_SKILL])
    const { editor } = await mountAndType({
      agentType: "open_code",
      availableCommands: OPENCODE_COMMANDS,
    })

    const menu = await screen.findByTestId("slash-menu")
    const rows = within(menu)
      .getAllByRole("button")
      .map((row) => row.textContent)
    expect(rows).toEqual([
      expect.stringMatching(/^\/init/),
      expect.stringMatching(/^\/review/),
      expect.stringMatching(/^\/goal/),
      expect.stringMatching(/^\/compact/),
      "DeployShip the build",
    ])
    expect(within(menu).queryByText("Review skill")).toBeNull()
    expect(agentSkills).toHaveBeenCalledWith("open_code", null)

    // Picking it inserts the `/` token OpenCode passes to its model as written.
    act(() => {
      editor.commands.insertContent("dep")
    })
    await waitFor(() =>
      expect(
        within(screen.getByTestId("slash-menu")).getAllByRole("button")
      ).toHaveLength(1)
    )
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await waitFor(() =>
      expect(composerHandle.current?.getText()).toBe("/deploy ")
    )
  })

  it("keeps a `$` typed for Antigravity as plain text", async () => {
    agentSkills.mockReturnValue([DEPLOY])
    await mountAndType(
      { agentType: "antigravity", availableCommands: COMMANDS },
      "$dep"
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId("slash-menu")).toBeNull()
  })

  it("keeps Codex's disk skills off its `/` menu", async () => {
    agentSkills.mockReturnValue([DEPLOY])
    await mountAndType({ agentType: "codex", availableCommands: COMMANDS })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByText("/plan")).toBeInTheDocument()
    expect(within(menu).queryByText("Deploy")).toBeNull()
  })

  it("reads no skills from disk for an agent that advertises its own", async () => {
    await mountAndType({
      agentType: "claude_code",
      availableCommands: COMMANDS,
    })
    await screen.findByTestId("slash-menu")
    expect(agentSkills).toHaveBeenCalledWith(null, null)
    expect(agentSkills).not.toHaveBeenCalledWith("claude_code", null)
  })

  // While the commands still load, the loading row sits above the skills, so
  // the row kept in view must be found among the rows, not by child position.
  it("keeps the highlighted skill in view below the loading row", async () => {
    const ROW = 40
    const skills = Array.from({ length: 8 }, (_, i) => ({
      id: `skill-${i}`,
      name: `Skill ${i}`,
      description: `Skill number ${i}`,
      scope: "global",
    }))
    agentSkills.mockReturnValue(skills)
    const { editor } = await mountAndType({
      agentType: "antigravity",
      availableCommands: [],
      commandsLoading: true,
    })
    const menu = await screen.findByTestId("slash-menu")
    expect(within(menu).getByRole("status")).toBeInTheDocument()

    // jsdom lays nothing out: give the list a four-row viewport and each row
    // its place under the one-row loading status.
    const list = menu.firstElementChild as HTMLElement
    let scrollTop = 0
    Object.defineProperty(list, "clientHeight", { value: 4 * ROW })
    Object.defineProperty(list, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value
      },
    })
    within(menu)
      .getAllByRole("button")
      .forEach((row, i) => {
        Object.defineProperty(row, "offsetTop", { value: ROW + i * ROW })
        Object.defineProperty(row, "offsetHeight", { value: ROW })
      })

    // Down to the fifth skill, whose bottom edge lies at 6 rows.
    for (let i = 0; i < 4; i++) {
      act(() => {
        ;(editor.view.dom as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          })
        )
      })
    }
    await waitFor(() => expect(scrollTop).toBe(2 * ROW))
  })
})

describe("MessageInput slash badges", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  const COMMANDS = [{ name: "compact", description: "Compact the thread" }]

  async function mount(
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    renderInput({ availableCommands: COMMANDS, ...props })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const handle = composerHandle.current
    const editor = handle?.getEditor()
    if (!handle || !editor) throw new Error("composer editor not mounted")
    return { handle, editor }
  }

  function press(editor: Editor, key: string) {
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      )
    })
  }

  for (const key of ["Enter", "Tab"]) {
    it(`still badges the command picked from the menu with ${key}`, async () => {
      const { handle, editor } = await mount()
      act(() => {
        editor.commands.insertContent("/comp")
      })
      await screen.findByTestId("slash-menu")
      press(editor, key)
      await waitFor(() =>
        expect(JSON.stringify(handle.getJSON())).toContain('"type":"reference"')
      )
      // The badge still brings its trailing space, so the next word is typed
      // clear of it.
      expect(handle.getText()).toBe("/compact ")
    })
  }

  it("badges the command clicked in the menu", async () => {
    const { handle, editor } = await mount()
    act(() => {
      editor.commands.insertContent("/comp")
    })
    const menu = await screen.findByTestId("slash-menu")
    fireEvent.mouseDown(within(menu).getByText("/compact"))
    await waitFor(() =>
      expect(JSON.stringify(handle.getJSON())).toContain('"type":"reference"')
    )
    expect(handle.getText()).toBe("/compact ")
  })

  it("leaves a seeded slash word the agent never advertised as plain text", async () => {
    const { handle } = await mount()
    act(() => {
      handle.setText("/notacommand on /tmp/x and and/or")
    })
    expect(JSON.stringify(handle.getJSON())).not.toContain('"type":"reference"')
    expect(handle.getText()).toBe("/notacommand on /tmp/x and and/or")
  })

  it("badges a seeded token that IS one of the agent's commands", async () => {
    const { handle } = await mount()
    act(() => {
      handle.setText("/compact the thread")
    })
    expect(JSON.stringify(handle.getJSON())).toContain('"refType":"skill"')
    // Same bytes on the wire either way — only the composer's rendering differs.
    expect(handle.getText()).toBe("/compact the thread")
  })

  it("leaves a seeded command alone for an agent that has none", async () => {
    const { handle } = await mount({ availableCommands: [] })
    act(() => {
      handle.setText("/compact the thread")
    })
    expect(JSON.stringify(handle.getJSON())).not.toContain('"type":"reference"')
    expect(handle.getText()).toBe("/compact the thread")
  })
})

// The queue-edit / draft restore claims its one-shot guard synchronously but
// mutates the editor in a rAF whose cleanup cancels that frame. Anything in the
// effect's dependency array that changes identity in between therefore cancels
// the restore and then bails on the already-claimed guard — nothing is ever
// restored. The advertised-command list is exactly such a value: it lands with
// the ACP connection, and the Set built from it is fresh every time.
describe("MessageInput queue-edit restore vs. a late command list", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    vi.unstubAllGlobals()
  })

  /** Hold every rAF callback so the test decides when the frame runs. */
  function captureFrames(): { flush: () => void } {
    const frames: (FrameRequestCallback | null)[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
      frames.push(cb)
    )
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames[id - 1] = null
    })
    return {
      flush: () => {
        act(() => {
          // Indexed, not iterated: a callback may queue another frame.
          for (let i = 0; i < frames.length; i++) {
            const cb = frames[i]
            frames[i] = null
            cb?.(0)
          }
        })
      },
    }
  }

  /** The identity the ACP connection replaces once it advertises. */
  const NO_COMMANDS: React.ComponentProps<
    typeof MessageInput
  >["availableCommands"] = []

  function renderAgain(
    view: ReturnType<typeof renderInput>,
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
      </NextIntlClientProvider>
    )
  }

  it("restores the queued message when the commands land before its frame", async () => {
    const { flush } = captureFrames()
    const editing = {
      isEditingQueueItem: true,
      editingItemId: "q1",
      editingDraftBlocks: [{ type: "text" as const, text: "queued prose" }],
    }
    const view = renderInput({ availableCommands: NO_COMMANDS, ...editing })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    // The connection comes up: a brand-new command list, and so a brand-new
    // `knownInvocations` Set, while the restore's frame is still pending.
    renderAgain(view, {
      availableCommands: [{ name: "compact", description: "Compact" }],
      ...editing,
    })
    flush()
    expect(composerHandle.current?.getText()).toBe("queued prose")
  })

  // The "re-edit a DIFFERENT queued item" restore is a second effect with its
  // own one-shot guard (the last hydrated item id), so it needs its own case.
  it("restores the next queued item picked while its frame is pending", async () => {
    const { flush } = captureFrames()
    const view = renderInput({ availableCommands: NO_COMMANDS })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    flush()

    // The user clicks "edit" on a queued message…
    const editing = {
      isEditingQueueItem: true,
      editingItemId: "q2",
      editingDraftBlocks: [{ type: "text" as const, text: "the next one" }],
    }
    renderAgain(view, { availableCommands: NO_COMMANDS, ...editing })
    // …and the command list lands before that restore's frame runs.
    renderAgain(view, {
      availableCommands: [{ name: "compact", description: "Compact" }],
      ...editing,
    })
    flush()
    expect(composerHandle.current?.getText()).toBe("the next one")
  })

  // A queued page comes back as the badge it was queued as. Named after its
  // uri instead, a marked-up screenshot of google.com came back as
  // "www.google.com" — and a page with a path as its last segment.
  it("restores a queued page as the badge it was queued as", async () => {
    const { flush } = captureFrames()
    renderInput({
      availableCommands: NO_COMMANDS,
      isEditingQueueItem: true,
      editingItemId: "q3",
      editingDraftBlocks: [
        {
          type: "resource",
          uri: "https://shop.test/orders/42",
          mime_type: "text/markdown",
          text: [
            "Captured from a web page in the built-in browser at the person's request.",
            "",
            "- page: Orders — https://shop.test/orders/42",
            "- screenshot: the visible 1200×800 CSS px of the page",
            "- markup: the person drew 1 numbered mark on this screenshot, in red",
            "  1. box: 20×20 CSS px at (10, 10)",
          ].join("\n"),
          blob: null,
        },
        {
          type: "resource",
          uri: "clipboard://notes.md-1",
          mime_type: "text/markdown",
          text: "# Notes",
          blob: null,
        },
      ],
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    flush()
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    const text = serializeDocToDisplayText(editor.state.doc)
    // Named by what it is, and carrying the page for the chip it gets once sent.
    expect(text).toMatch(
      /\[Marked-up screenshot]\(codeg:\/\/embedded\/https%3A%2F%2Fshop\.test%2Forders%2F42#[^)\s]+\)/
    )
    // Anything that is not a page keeps the name its uri gives it.
    expect(text).toMatch(/\[notes\.md-1]\(codeg:\/\/embedded\/[^)\s#]+\)/)
  })
})

describe("MessageInput mid-turn send (live-feedback channel)", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    attachmentsOverride.current = null
    vi.clearAllMocks()
  })

  const MI = enMessages.Folder.chat.messageInput

  async function mountPrompting(
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    renderInput({
      isPrompting: true,
      disabled: true,
      onCancel: vi.fn(),
      onEnqueue: vi.fn(),
      // The prop defaults to the weaker `pull` promise, so the native cases
      // below have to say so explicitly; the pull case overrides it back.
      steerChannel: "native",
      ...props,
    })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return editor
  }

  function typeDraft(editor: Editor, text: string) {
    // insertContent dispatches a real transaction, so the composer's
    // empty-tracking flips (plain setContent doesn't emit an update).
    act(() => {
      editor.commands.insertContent(text)
    })
  }

  it.each([false, true])(
    "queues the primary send (steering available: %s)",
    async (available) => {
      const onEnqueue = vi.fn()
      const onSend = vi.fn()
      const onSteer = vi.fn()
      const editor = await mountPrompting({
        onEnqueue,
        onSend,
        onSteer: available ? onSteer : undefined,
      })
      typeDraft(editor, "draft text")
      expect(screen.getByTitle(MI.cancel)).toBeInTheDocument()
      await userEvent.click(screen.getByTitle(MI.queueMessage))
      expect(onEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ displayText: "draft text" }),
        null
      )
      expect(onSend).not.toHaveBeenCalled()
      expect(onSteer).not.toHaveBeenCalled()
      expect(screen.queryByLabelText(MI.steerIntoTurn)).toBeNull()
    }
  )

  it("shows the queue/steer split next to Stop once there is content", async () => {
    const editor = await mountPrompting({ onSteer: vi.fn() })
    // Empty draft: nothing to queue or steer — still Stop-only.
    expect(screen.queryByTitle(MI.queueMessage)).toBeNull()

    typeDraft(editor, "go left")
    await waitFor(() =>
      expect(screen.getByTitle(MI.queueMessage)).toBeInTheDocument()
    )
    expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    expect(screen.getByTitle(MI.cancel)).toBeInTheDocument()
  })

  // 往上弹的插话菜单：键盘弹起时不超出键盘以上的可见区域。
  it("caps the steer menu by the visible area above the keyboard", async () => {
    const user = userEvent.setup()
    const editor = await mountPrompting({ onSteer: vi.fn() })
    typeDraft(editor, "go left")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )
    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    const menu = await screen.findByRole("menu")
    expect(menu.className).toContain(
      "max-h-[min(var(--radix-dropdown-menu-content-available-height),var(--app-vvh,100dvh))]"
    )
  })

  it("steers the draft text and clears the composer on success", async () => {
    const user = userEvent.setup()
    let resolveSteer: () => void = () => {}
    const onSteer = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveSteer = r
        })
    )
    const editor = await mountPrompting({ onSteer })
    typeDraft(editor, "go left")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    const item = await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    // The glyph promises what the label does — the bolt is the instant insert.
    expect(item.querySelector(".lucide-zap")).not.toBeNull()
    await user.click(item)
    // A plain-text draft steers as text alone — no blocks payload.
    await waitFor(() =>
      expect(onSteer).toHaveBeenCalledWith("go left", undefined)
    )
    // Unsettled: the draft must survive until the backend confirms.
    expect(serializeDocToText(editor.state.doc)).toContain("go left")

    await act(async () => {
      resolveSteer()
    })
    // Confirmed: the composer clears (the split collapses back to Stop-only).
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain("go left")
    )
    await waitFor(() => expect(screen.queryByTitle(MI.queueMessage)).toBeNull())
  })

  it.each([
    ["native", false],
    ["pull", false],
    ["native", true],
    ["pull", true],
  ] as const)(
    "preserves edits during a %s steer (turn ended: %s)",
    async (steerChannel, turnEnded) => {
      const user = userEvent.setup()
      const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
      vi.mocked(isNoActiveTurnRejection).mockReturnValue(turnEnded)
      let finish: () => void = () => {}
      const onSteer = vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = () =>
              turnEnded ? reject(new Error("no active turn")) : resolve()
          })
      )
      const onEnqueue = vi.fn()
      const editor = await mountPrompting({
        onSteer,
        onEnqueue,
        steerChannel,
      })
      typeDraft(editor, "original instruction")
      const label =
        steerChannel === "native" ? MI.steerIntoTurn : MI.steerAsNote
      await user.click(screen.getByLabelText(label))
      await user.click(await screen.findByRole("menuitem", { name: label }))
      // The steer really started, with the draft as it was at the click, and
      // is still in flight while the user edits. Without this the edit below
      // would survive trivially if the click never reached `onSteer`.
      await waitFor(() =>
        expect(onSteer).toHaveBeenCalledWith("original instruction", undefined)
      )
      expect(screen.getByTitle(MI.queueMessage)).toBeDisabled()
      typeDraft(editor, " additional instruction")
      await act(async () => finish())
      // …and it settled: the handler's `finally` re-enables the split.
      await waitFor(() =>
        expect(screen.getByTitle(MI.queueMessage)).toBeEnabled()
      )
      expect(serializeDocToText(editor.state.doc)).toContain(
        "additional instruction"
      )
      if (turnEnded) {
        expect(onEnqueue).toHaveBeenCalledWith(
          expect.objectContaining({ displayText: "original instruction" }),
          null
        )
      }
    }
  )

  it("falls back to the queue when the turn ends in the race window", async () => {
    const user = userEvent.setup()
    const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
    vi.mocked(isNoActiveTurnRejection).mockReturnValue(true)
    const onSteer = vi.fn().mockRejectedValue(new Error("no active turn"))
    const onEnqueue = vi.fn()
    const editor = await mountPrompting({ onSteer, onEnqueue })
    typeDraft(editor, "late note")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )

    await waitFor(() => expect(onEnqueue).toHaveBeenCalled())
    const [draft] = onEnqueue.mock.calls[0]
    expect(draft.blocks).toEqual([{ type: "text", text: "late note" }])
    // Draft consumed by the queue, not lost and not duplicated.
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain("late note")
    )
  })

  it("says in the user's language when the images are too big for the agent", async () => {
    // The same refusal the send path localizes (`useConnectionLifecycle`):
    // steering carries its images through the same hydration.
    const user = userEvent.setup()
    const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
    vi.mocked(isNoActiveTurnRejection).mockReturnValue(false)
    const onSteer = vi
      .fn()
      .mockRejectedValue(
        "the images in this message are too big for the agent to accept " +
          "(32.0 MiB once encoded, the limit is 30 MiB). Send fewer or smaller images."
      )
    const editor = await mountPrompting({ onSteer })
    typeDraft(editor, "look at these")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )

    const tooLarge =
      enMessages.Folder.chat.connectionLifecycle.errors.promptImagesTooLarge
    await waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(MI.steerFailed, {
        description: tooLarge
          .replace("{size}", "32.0")
          .replace("{limit}", "30"),
      })
    )
  })

  it("keeps the draft on a non-turn-end failure", async () => {
    const user = userEvent.setup()
    const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
    vi.mocked(isNoActiveTurnRejection).mockReturnValue(false)
    const onSteer = vi.fn().mockRejectedValue(new Error("boom"))
    const onEnqueue = vi.fn()
    const editor = await mountPrompting({ onSteer, onEnqueue })
    typeDraft(editor, "keep me")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )

    await waitFor(() => expect(onSteer).toHaveBeenCalled())
    // Real failure: nothing queued, draft intact for retry.
    expect(onEnqueue).not.toHaveBeenCalled()
    expect(serializeDocToText(editor.state.doc)).toContain("keep me")
  })

  it("labels the mid-turn action honestly on the pull channel", async () => {
    // A pull-tool session gets the same split, but its action must never
    // promise an instant insert: the note is recorded as waiting and read on
    // the agent's next check, so the copy says exactly that.
    const user = userEvent.setup()
    const onSteer = vi.fn().mockResolvedValue(undefined)
    const editor = await mountPrompting({ onSteer, steerChannel: "pull" })
    typeDraft(editor, "check the tests")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerAsNote)).toBeInTheDocument()
    )
    expect(screen.queryByLabelText(MI.steerIntoTurn)).toBeNull()

    // The action itself rides the same steer path — only the copy differs.
    await user.click(screen.getByLabelText(MI.steerAsNote))
    const pullItem = await screen.findByRole("menuitem", {
      name: MI.steerAsNote,
    })
    // ...and so does the glyph: the notes strip's waiting clock, never the
    // instant-insert bolt.
    expect(pullItem.querySelector(".lucide-clock")).not.toBeNull()
    expect(pullItem.querySelector(".lucide-zap")).toBeNull()
    await user.click(pullItem)
    await waitFor(() =>
      expect(onSteer).toHaveBeenCalledWith("check the tests", undefined)
    )
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain(
        "check the tests"
      )
    )
  })

  const stagedImage = {
    id: "att-1",
    type: "image" as const,
    data: "aGk=",
    uri: null,
    name: "mock.png",
    mimeType: "image/png",
  }
  const stagedImageBlock = {
    type: "image" as const,
    data: "aGk=",
    mime_type: "image/png",
  }

  it("steers a draft with an image attachment, blocks included", async () => {
    // The whole point of block steering: the entry stays enabled with an
    // image staged, and the handler ships the SAME block list a normal send
    // would build — text prose plus the attachment — with the prose as the
    // recorded note.
    const user = userEvent.setup()
    attachmentsOverride.current = {
      attachments: [stagedImage],
      imagePromptBlocks: () => [stagedImageBlock],
    }
    const onSteer = vi.fn().mockResolvedValue(undefined)
    const editor = await mountPrompting({ onSteer })
    typeDraft(editor, "match this mock")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    const item = await screen.findByRole("menuitem", {
      name: MI.steerIntoTurn,
    })
    expect(item).not.toHaveAttribute("aria-disabled", "true")
    await user.click(item)
    await waitFor(() =>
      expect(onSteer).toHaveBeenCalledWith("match this mock", [
        { type: "text", text: "match this mock" },
        stagedImageBlock,
      ])
    )
    // Confirmed: the draft clears like any successful steer.
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain(
        "match this mock"
      )
    )
  })

  it("defaults to the pull copy when no channel is declared", async () => {
    // The weaker promise is the default: a call site that wires `onSteer` but
    // forgets `steerChannel` must understate delivery, never claim an insert.
    const editor = await mountPrompting({
      onSteer: vi.fn(),
      steerChannel: undefined,
    })
    typeDraft(editor, "no channel declared")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerAsNote)).toBeInTheDocument()
    )
    expect(screen.queryByLabelText(MI.steerIntoTurn)).toBeNull()
    // The menu item, not just the trigger: they read from `steerChannel`
    // independently, so a default that leaked into only one of them would
    // still promise an insert somewhere.
    await userEvent.setup().click(screen.getByLabelText(MI.steerAsNote))
    expect(
      await screen.findByRole("menuitem", { name: MI.steerAsNote })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("menuitem", { name: MI.steerIntoTurn })
    ).toBeNull()
  })

  it("names the note, not an insert, when a pull send fails", async () => {
    // The failure toast is the last place the pull channel could overpromise:
    // "couldn't insert into the current turn" would describe a delivery this
    // session never attempted.
    const user = userEvent.setup()
    const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
    vi.mocked(isNoActiveTurnRejection).mockReturnValue(false)
    const onSteer = vi.fn().mockRejectedValue(new Error("boom"))
    const editor = await mountPrompting({ onSteer, steerChannel: "pull" })
    typeDraft(editor, "keep me")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerAsNote)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerAsNote))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerAsNote })
    )

    await waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        MI.steerNoteFailed,
        expect.anything()
      )
    )
    // Exactly one toast: raising the insert copy alongside the note copy is
    // the same overpromise, just louder.
    expect(vi.mocked(toast.error)).toHaveBeenCalledTimes(1)
    // Same draft policy as native: a real failure keeps the text for retry.
    expect(serializeDocToText(editor.state.doc)).toContain("keep me")
  })

  it("steers an image-only draft with the attachment summary as the note", async () => {
    // No prose to record, so the note falls back to the draft's display text
    // (what the queue chip would have shown) while the wire still carries the
    // real image block.
    const user = userEvent.setup()
    attachmentsOverride.current = {
      attachments: [stagedImage],
      imagePromptBlocks: () => [stagedImageBlock],
    }
    const onSteer = vi.fn().mockResolvedValue(undefined)
    await mountPrompting({ onSteer })
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )
    await waitFor(() =>
      expect(onSteer).toHaveBeenCalledWith("Attached 1 attachment", [
        stagedImageBlock,
      ])
    )
  })

  it("blocks steering while an image upload is still settling", async () => {
    // Same guard as a plain send: an unsettled upload has no server-side uri
    // to hydrate from. The gate must be its own honest toast — the enqueue
    // fallback would otherwise ship a bytes-less marker block.
    const user = userEvent.setup()
    const { toast } = await import("sonner")
    attachmentsOverride.current = {
      attachments: [{ ...stagedImage, uploading: true }],
      hasUploadingImage: true,
      imagePromptBlocks: () => [stagedImageBlock],
    }
    const onSteer = vi.fn()
    const editor = await mountPrompting({ onSteer })
    typeDraft(editor, "wait for it")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )
    expect(onSteer).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
      enMessages.Folder.chat.messageInput.attachUploadInProgress
    )
    // Draft and attachment stay put for the retry.
    expect(serializeDocToText(editor.state.doc)).toContain("wait for it")
  })

  it("queues the attachment too when the blocks steer is rejected", async () => {
    // The load-bearing half of "attachments are never silently dropped": the
    // backend rejects a blocks-bearing note on the pull path (and on the
    // turn-end race) with NoActiveTurn, and this fallback has to re-route the
    // WHOLE draft — image included — not just the prose.
    const user = userEvent.setup()
    const { isNoActiveTurnRejection } = await import("@/lib/turn-busy")
    vi.mocked(isNoActiveTurnRejection).mockReturnValue(true)
    attachmentsOverride.current = {
      attachments: [stagedImage],
      imagePromptBlocks: () => [stagedImageBlock],
    }
    const onSteer = vi.fn().mockRejectedValue(new Error("no active turn"))
    const onEnqueue = vi.fn()
    const editor = await mountPrompting({ onSteer, onEnqueue })
    typeDraft(editor, "late note")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerIntoTurn)).toBeInTheDocument()
    )

    await user.click(screen.getByLabelText(MI.steerIntoTurn))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerIntoTurn })
    )

    await waitFor(() => expect(onEnqueue).toHaveBeenCalled())
    const [draft] = onEnqueue.mock.calls[0]
    expect(draft.blocks).toEqual([
      { type: "text", text: "late note" },
      stagedImageBlock,
    ])
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain("late note")
    )
  })

  it("labels the mid-turn action honestly on the pull channel", async () => {
    // A pull-tool session gets the same split, but its action must never
    // promise an instant insert: the note is recorded as waiting and read on
    // the agent's next check, so the copy says exactly that.
    const user = userEvent.setup()
    const onSteer = vi.fn().mockResolvedValue(undefined)
    const editor = await mountPrompting({ onSteer, steerChannel: "pull" })
    typeDraft(editor, "check the tests")
    await waitFor(() =>
      expect(screen.getByLabelText(MI.steerAsNote)).toBeInTheDocument()
    )
    expect(screen.queryByLabelText(MI.steerIntoTurn)).toBeNull()

    // The action itself rides the same steer path — only the copy differs.
    await user.click(screen.getByLabelText(MI.steerAsNote))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerAsNote })
    )
    await waitFor(() =>
      expect(onSteer).toHaveBeenCalledWith("check the tests", undefined)
    )
    await waitFor(() =>
      expect(serializeDocToText(editor.state.doc)).not.toContain(
        "check the tests"
      )
    )
  })
})

describe("MessageInput right-click token selection", () => {
  afterEach(() => {
    cleanup()
    composerHandle.current = null
  })

  /**
   * The custom radix menu only replaces the browser's own where the async
   * clipboard read exists (a secure context). jsdom has neither, so each mode is
   * set up here rather than inherited from whatever ran before.
   */
  function setClipboardRead(supported: boolean) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: supported
        ? { readText: async () => "", writeText: async () => {} }
        : undefined,
    })
  }

  async function mountWithEditor({ clipboardRead = true } = {}) {
    setClipboardRead(clipboardRead)
    renderInput({})
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    return editor
  }

  /** Seed the draft and drop a collapsed caret at `caret`. */
  function seed(editor: Editor, text: string, caret: number) {
    act(() => {
      editor.commands.setContent(text)
      editor.commands.setTextSelection(caret)
    })
  }

  /** The editing surface the right click lands on. jsdom has no layout, so
   *  hit-testing declines and the caret above is what the menu resolves. */
  function editingSurface(): HTMLElement {
    const surface = document.querySelector<HTMLElement>(".ProseMirror")
    if (!surface) throw new Error("composer editing surface not mounted")
    return surface
  }

  function selectedText(editor: Editor): string {
    const { from, to } = editor.state.selection
    return editor.state.doc.textBetween(from, to)
  }

  it("selects the address under the pointer and offers to write to it", async () => {
    const editor = await mountWithEditor()
    seed(editor, "ping adam@example.com today", 8)

    fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

    await screen.findByRole("menuitem", { name: "Send email" })
    expect(selectedText(editor)).toBe("adam@example.com")
    // Copy is live off the same right click — before this it needed the user to
    // highlight the address by hand.
    expect(screen.getByRole("menuitem", { name: "Copy" })).not.toHaveAttribute(
      "data-disabled"
    )
  })

  it("opens a schemeless link through the shared opener", async () => {
    const editor = await mountWithEditor()
    seed(editor, "see example.com/docs later", 8)

    fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

    const open = await screen.findByRole("menuitem", { name: "Open link" })
    expect(selectedText(editor)).toBe("example.com/docs")

    // No built-in browser here (web mode, no capability answer), so the link
    // decision resolves to the system browser — `window.open` in web mode.
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null)
    try {
      fireEvent.click(open)
      await waitFor(() =>
        expect(windowOpen).toHaveBeenCalledWith(
          "https://example.com/docs",
          "_blank",
          "noreferrer"
        )
      )
    } finally {
      windowOpen.mockRestore()
    }
  })

  it("selects a plain word without inventing an action for it", async () => {
    const editor = await mountWithEditor()
    seed(editor, "refactor the parser today", 16)

    fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

    await screen.findByRole("menuitem", { name: "Copy" })
    expect(selectedText(editor)).toBe("parser")
    expect(screen.queryByRole("menuitem", { name: "Open link" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Send email" })).toBeNull()
  })

  it("leaves a hand-made selection alone and acts on that", async () => {
    const editor = await mountWithEditor()
    seed(editor, "ping adam@example.com today", 1)
    act(() => {
      editor.commands.setTextSelection({ from: 6, to: 22 })
    })

    fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

    // A click inside a live selection neither re-selects nor collapses it, and
    // the address it holds still gets its own row.
    await screen.findByRole("menuitem", { name: "Send email" })
    expect(selectedText(editor)).toBe("adam@example.com")
  })

  it("shows Untitled in the quick message submenu for a spaces-only title", async () => {
    const api = await import("@/lib/api")
    vi.mocked(api.quickMessagesList).mockResolvedValue([
      {
        id: 1,
        title: "   ",
        content: "老条目的内容",
        sort_order: 0,
        created_at: "",
        updated_at: "",
      },
    ])
    try {
      const editor = await mountWithEditor()
      seed(editor, "hello", 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })

      fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

      const sub = await screen.findByRole("menuitem", {
        name: "Quick messages",
      })
      fireEvent.keyDown(sub, { key: "ArrowRight" })
      // 快捷消息读回来以后菜单会重画一次，等到最后那份里有「未命名」
      await waitFor(() =>
        expect(
          screen.getByRole("menuitem", { name: "Untitled" })
        ).toBeInTheDocument()
      )
    } finally {
      vi.mocked(api.quickMessagesList).mockResolvedValue([])
    }
  })

  it("still picks the token up where the native menu takes over", async () => {
    const editor = await mountWithEditor({ clipboardRead: false })
    seed(editor, "ping adam@example.com today", 8)

    fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

    // No custom menu in a non-secure context — the browser's own is left to
    // appear — but it now opens over a selected address instead of a caret.
    expect(screen.queryByRole("menuitem", { name: "Copy" })).toBeNull()
    expect(selectedText(editor)).toBe("adam@example.com")
  })

  describe("on a coarse pointer", () => {
    // 手指当主指针（手机、平板）：自定义右键菜单不接管，留给系统自带的选字、粘贴菜单。
    let pointerCoarse = true
    beforeEach(() => {
      pointerCoarse = true
      const desktop = window.matchMedia
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(pointer: coarse)"
          ? ({
              media: query,
              get matches() {
                return pointerCoarse
              },
              addEventListener: () => {},
              removeEventListener: () => {},
            } as unknown as MediaQueryList)
          : desktop(query)
      )
    })
    afterEach(() => {
      vi.mocked(window.matchMedia).mockRestore()
    })

    it("leaves the native menu to the browser even with clipboard read", async () => {
      const editor = await mountWithEditor()
      seed(editor, "ping adam@example.com today", 8)

      const event = createEvent.contextMenu(editingSurface(), {
        clientX: 40,
        clientY: 12,
      })
      fireEvent(editingSurface(), event)

      // 没有拦下默认行为，系统菜单照常弹出；自定义菜单不出现
      expect(event.defaultPrevented).toBe(false)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      expect(screen.queryByRole("menuitem", { name: "Copy" })).toBeNull()
      expect(screen.queryByRole("menuitem", { name: "Send email" })).toBeNull()
    })

    it("keeps the custom menu on a fine pointer", async () => {
      pointerCoarse = false
      const editor = await mountWithEditor()
      seed(editor, "ping adam@example.com today", 8)

      fireEvent.contextMenu(editingSurface(), { clientX: 40, clientY: 12 })

      await screen.findByRole("menuitem", { name: "Send email" })
    })
  })
})

describe("MessageInput prompt history", () => {
  async function mountWithHistory(
    history: string[],
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    renderInput({ getSentHistory: () => history, ...props })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const handle = composerHandle.current
    const editor = handle?.getEditor()
    if (!handle || !editor) throw new Error("composer editor not mounted")
    return { handle, editor }
  }

  function press(editor: Editor, key: string) {
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      )
    })
  }

  it("recalls sent prompts on Up and restores the draft on Down", async () => {
    const { handle, editor } = await mountWithHistory(["first", "latest"])

    act(() => handle.setText("my draft"))
    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("latest")

    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("first")

    act(() => editor.commands.focus("end"))
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("latest")

    // Past the newest entry the original draft comes back.
    act(() => editor.commands.focus("end"))
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("my draft")
  })

  it("recalls into an empty composer, where the caret is at both edges", async () => {
    const { handle, editor } = await mountWithHistory(["first", "latest"])

    // The common case: nothing typed yet. Down must still fall through (there
    // is nothing recalled to move forward from), Up must recall.
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("")
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("latest")
  })

  it("persists the draft the first recall replaces", async () => {
    // The stash that ArrowDown restores lives only in memory, and the draft
    // save is debounced: a recall that lands inside that window must flush the
    // typed draft rather than let the timer write the RECALLED prompt over it
    // (a tab switch from there would lose what the user typed).
    const draftKey = "test:history-recall-draft"
    clearMessageInputDraftV2(draftKey)
    const { handle, editor } = await mountWithHistory(["first", "latest"], {
      draftStorageKey: draftKey,
    })

    act(() => editor.commands.insertContent("my draft"))
    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("latest")

    // Past the debounce: whatever was going to be written has been written.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350))
    })
    const stored = loadMessageInputDraftV2(draftKey)
    expect(JSON.stringify(stored)).toContain("my draft")
    expect(JSON.stringify(stored)).not.toContain("latest")
    clearMessageInputDraftV2(draftKey)
  })

  it("editing a recalled prompt leaves history mode", async () => {
    const { handle, editor } = await mountWithHistory(["first", "latest"])

    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("latest")

    // Type into the recalled entry, then Down must NOT be treated as "newer"
    // past the newest — history mode ended with the edit.
    act(() => editor.commands.focus("end"))
    act(() => editor.commands.insertContent(" edited"))
    expect(handle.getText()).toBe("latest edited")
    act(() => editor.commands.focus("end"))
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("latest edited")
  })

  it("does nothing on Up when the session has no history", async () => {
    const { handle, editor } = await mountWithHistory([])

    act(() => handle.setText("my draft"))
    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("my draft")
  })

  it("steps on the edge and lands on the edge it travelled from", async () => {
    const { handle, editor } = await mountWithHistory([
      "first",
      "older\nmulti\nline",
      "newest\nmulti\nline",
    ])

    act(() => handle.setText("DRAFT"))
    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("newest\nmulti\nline")

    // Recalling lands at the TOP, so the same key keeps going older without the
    // caret having to be walked anywhere.
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("older\nmulti\nline")
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("first")

    // Turning around means walking to the bottom edge first — until it gets
    // there the caret is the editor's, not the history's. (jsdom has no native
    // caret movement, so that walk is simulated with focus("end").)
    act(() => editor.commands.focus("end"))
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("older\nmulti\nline")
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("newest\nmulti\nline")
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("DRAFT")
  })

  it("does not switch prompts while the caret is inside a multi-line entry", async () => {
    const { handle, editor } = await mountWithHistory([
      "older",
      "newest\nmulti\nline",
    ])

    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")
    expect(handle.getText()).toBe("newest\nmulti\nline")

    // The caret is at the TOP, so Down belongs to the caret, not the history
    // (jsdom has no native caret movement, so the observable is "no recall").
    press(editor, "ArrowDown")
    expect(handle.getText()).toBe("newest\nmulti\nline")
  })

  it("leaves the arrows to the caret while editing a queued message", async () => {
    const { handle, editor } = await mountWithHistory(["older", "newest"], {
      isEditingQueueItem: true,
    })

    act(() => handle.setText("queued edit"))
    act(() => editor.commands.focus("start"))
    press(editor, "ArrowUp")

    // A recall here would replace the queued message being edited.
    expect(handle.getText()).toBe("queued edit")
  })
})

/**
 * The composer box is a flex column: editor on top, action row pinned under
 * it. On mobile web the editor was collapsing to 0px, which floated the add /
 * agent / stop controls to the TOP of the box and left the rest of it as blank
 * dead space that could not be focused (#746).
 *
 * jsdom cannot measure any of that, so these lock the declared contract the
 * geometry rests on. Real pixel behaviour is covered by the manual pass in the
 * PR description.
 */
describe("MessageInput composer box sizing (#746)", () => {
  it("sizes the editor off a content basis so it cannot collapse to zero", async () => {
    const { container } = renderInput({})
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    const chrome = container.querySelector(".codeg-composer-chrome")
    expect(chrome).not.toBeNull()
    const chromeClasses = chrome!.className.split(/\s+/)
    expect(chromeClasses).toContain("flex")
    expect(chromeClasses).toContain("flex-col")

    const editorRoot = chrome!.querySelector(".codeg-composer")
    expect(editorRoot).not.toBeNull()
    const editorClasses = editorRoot!.className.split(/\s+/)
    // A zero basis (`flex-1`) only reaches its intended height by absorbing the
    // box's free space. Engines that read a min-height-only flex column as
    // main-size-indefinite hand out none, and the editor lands at 0px.
    expect(editorClasses).not.toContain("flex-1")
    expect(editorClasses).toContain("grow")
  })

  // Both floors have to actually land, and on the right element: the box's on
  // the box, the editable area's on the editor. Only then does the box reach
  // its floor by summing its children, which is what makes the layout come out
  // right on an engine that hands its flex-grow children no free space.
  for (const tall of [false, true]) {
    it(`states both height floors on the ${tall ? "tall" : "compact"} box`, async () => {
      const { container } = renderInput({ tall })
      await waitFor(() =>
        expect(container.querySelector('[role="textbox"]')).not.toBeNull()
      )

      const chrome = container.querySelector(".codeg-composer-chrome")!
      const editorRoot = chrome.querySelector(".codeg-composer")!
      expect(chrome.className.split(/\s+/)).toContain(
        composerBoxMinHeight(tall)
      )
      expect(editorRoot.className.split(/\s+/)).toContain(
        composerEditableMinHeight(tall, false)
      )
    })
  }

  it("keeps the action row a fixed-height last child, below the editor", async () => {
    const { container } = renderInput({ isPrompting: true, onCancel: vi.fn() })
    await waitFor(() =>
      expect(container.querySelector('[role="textbox"]')).not.toBeNull()
    )

    const chrome = container.querySelector(".codeg-composer-chrome")!
    const editorRoot = chrome.querySelector(".codeg-composer")!
    // The row holding the add menu / agent settings / stop button.
    const actionRow = chrome.querySelector(":scope > .shrink-0.items-end")
    expect(actionRow).not.toBeNull()

    // Stop lives in that row (it is what appeared top-right in the report).
    expect(
      actionRow!.querySelector(
        `button[title="${enMessages.Folder.chat.messageInput.cancel}"]`
      )
    ).not.toBeNull()

    // Document order: editor first, action row after it. Anything else and the
    // controls render above the text, which is the reported symptom.
    expect(
      editorRoot.compareDocumentPosition(actionRow!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})

describe("MessageInput folder data arriving after mount", () => {
  afterEach(() => {
    cleanup()
    folderPickerVisible.mockReturnValue(false)
  })

  it("keeps a block wrapper and the editable draft when the folder row appears", async () => {
    const input = (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} />
      </NextIntlClientProvider>
    )
    const { container, rerender } = render(input)
    await waitFor(() =>
      expect(composerHandle.current?.getEditor()).toBeTruthy()
    )
    const handle = composerHandle.current!
    const editor = handle.getEditor()!
    const editorDom = editor.view.dom
    act(() => handle.insertTextAtCursor("keep this draft"))
    const chrome = container.querySelector(".codeg-composer-chrome")!
    const wrapper = chrome.parentElement!
    // jsdom has no layout engine, so it cannot reproduce the collapse; this
    // pins the class contract that avoids it. One class per negative
    // assertion: `not.toHaveClass(a, b)` passes as soon as either is missing.
    // Liquid Glass: the wrapper is the composer's glass pane in both states
    // (it clips to its 22px radius and carries the focus ring itself).
    expect(wrapper).toHaveClass("block", "lg", "lg-pane", "overflow-hidden")
    expect(wrapper).not.toHaveClass("contents")

    folderPickerVisible.mockReturnValue(true)
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} />
      </NextIntlClientProvider>
    )
    expect(chrome.parentElement).toBe(wrapper)
    expect(wrapper).toHaveClass("block", "overflow-hidden")
    expect(wrapper).not.toHaveClass("contents")
    expect(composerHandle.current!.getEditor()).toBe(editor)
    expect(editor.view.dom).toBe(editorDom)
    expect(handle.getText()).toBe("keep this draft")
    act(() => editor.commands.undo())
    expect(handle.getText()).toBe("")
  })
})

describe("MessageInput folder/branch row in a narrow pane", () => {
  afterEach(() => {
    cleanup()
    folderPickerVisible.mockReturnValue(false)
  })

  it("clips the picker group so it never runs under the context circle", async () => {
    folderPickerVisible.mockReturnValue(true)
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(composerHandle.current?.getEditor()).toBeTruthy()
    )
    const picker = container.querySelector(
      '[data-testid="folder-branch-picker"]'
    )
    expect(picker).not.toBeNull()
    // jsdom 不排版，只能钉住类名：左边这组可以被压窄（min-w-0），而且超出的
    // 部分被裁掉（overflow-hidden），不会画到右边上下文圈那组底下去抢点击。
    const group = picker!.parentElement!
    expect(group).toHaveClass("min-w-0", "overflow-hidden")
  })
  // 调度员页面：文件夹不在文件夹列表里，选择器不画，但右边的上下文圆圈要在。
  it("keeps the row for the context circle when only a conversation id is given", async () => {
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          contextConversationId={9}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(composerHandle.current?.getEditor()).toBeTruthy()
    )
    expect(
      container.querySelector('[data-testid="folder-branch-picker"]')
    ).toBeNull()
    expect(screen.getByTestId("context-usage")).toHaveAttribute(
      "data-conversation-id",
      "9"
    )
  })

  it("leaves the row out with neither a picker nor a conversation id", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(composerHandle.current?.getEditor()).toBeTruthy()
    )
    expect(screen.queryByTestId("context-usage")).toBeNull()
  })
})

describe("MessageInput predicted follow-up prompt", () => {
  afterEach(() => cleanup())

  const offered = (suggestion: string) =>
    enMessages.Folder.chat.messageInput.promptSuggestion.replace(
      "{suggestion}",
      suggestion
    )

  async function mounted(
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    const result = renderInput({ placeholder: "Send a message...", ...props })
    await waitFor(
      () =>
        expect(
          result.container.querySelector('[role="textbox"]')
        ).not.toBeNull(),
      { timeout: 5000 }
    )
    return result
  }

  it("shows the suggestion as the placeholder between turns and fills it in on Tab", async () => {
    const { container } = await mounted({ promptSuggestion: "Run the tests" })
    expect(
      container.querySelector(
        `[data-placeholder="${offered("Run the tests")}"]`
      )
    ).not.toBeNull()
    // The textbox keeps its own name; the suggestion is only the hint.
    expect(container.querySelector('[role="textbox"]')).toHaveAttribute(
      "aria-label",
      "Send a message..."
    )

    const dom = composerHandle.current!.getEditor()!.view.dom as HTMLElement
    act(() => {
      dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(composerHandle.current!.getText()).toBe("Run the tests")
    // Filled, not sent: Send is now enabled for the user to press.
    const sendButton = container.querySelector<HTMLButtonElement>(
      `button[title="${enMessages.Folder.chat.messageInput.send}"]`
    )
    expect(sendButton).not.toBeDisabled()
  })

  it("does not offer it while a turn runs, while disabled, or while editing a queued message", async () => {
    for (const props of [
      { isPrompting: true },
      { disabled: true },
      { isEditingQueueItem: true },
    ]) {
      const { container, unmount } = await mounted({
        promptSuggestion: "Run the tests",
        ...props,
      })
      expect(
        container.querySelector(
          `[data-placeholder="${offered("Run the tests")}"]`
        )
      ).toBeNull()
      const dom = composerHandle.current!.getEditor()!.view.dom as HTMLElement
      act(() => {
        dom.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            bubbles: true,
            cancelable: true,
          })
        )
      })
      expect(composerHandle.current!.isEmpty()).toBe(true)
      unmount()
    }
  })
})

// The tab store closes a draft tab only when it holds nothing. What a saved
// draft cannot show — typing still inside the save debounce, an image
// attachment (never saved) — the mounted composer reports itself.
describe("MessageInput live content for draft tidying", () => {
  const draftKey = "draft:live-content"
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    clearMessageInputDraftV2(draftKey)
  })

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={draftKey}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }

  it("reports typed text and image attachments until the composer goes", async () => {
    const view = render(tree({}))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current!.getEditor()!
    expect(hasLiveComposerContent(draftKey)).toBe(false)

    act(() => {
      editor.commands.insertContent("half a thought")
    })
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(true))
    act(() => {
      editor.commands.clearContent(true)
    })
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(false))

    // An image alone, no text.
    view.rerender(
      tree({
        injectContent: {
          handBack: [{ type: "image", data: "aGk=", mime_type: "image/png" }],
        },
      })
    )
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(true))

    view.unmount()
    expect(hasLiveComposerContent(draftKey)).toBe(false)
  })

  // A dropped image is read before it shows: from the drop on, the draft
  // already counts as holding content, not only once the thumbnail commits.
  it("reports a file intake the moment it starts, before its content commits", async () => {
    const { container } = render(tree({}))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const host = container.firstElementChild as HTMLElement
    const image = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    })
    expect(hasLiveComposerContent(draftKey)).toBe(false)

    // Dispatched outside act(): React must not get to commit (and run the
    // composer's effects) before the assertion, as it would not in a browser.
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: { files: [image], types: ["Files"], items: [] },
    })
    host.dispatchEvent(drop)
    // Synchronously, with the file still being read.
    expect(screen.queryByAltText("shot.png")).toBeNull()
    expect(hasLiveComposerContent(draftKey)).toBe(true)

    expect(await screen.findByAltText("shot.png")).toBeInTheDocument()
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(true))
  })

  describe("a context-menu paste", () => {
    let finishRead: ((text: string) => void) | null = null
    function setClipboard(readText: () => Promise<string>) {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText, read: async () => [], writeText: async () => {} },
      })
    }
    async function openPasteItem() {
      render(tree({}))
      await waitFor(
        () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
        { timeout: 5000 }
      )
      const surface = document.querySelector<HTMLElement>(".ProseMirror")!
      fireEvent.contextMenu(surface, { clientX: 40, clientY: 12 })
      return screen.findByRole("menuitem", { name: "Paste as plain text" })
    }

    it("counts as content on its way from the first clipboard read", async () => {
      setClipboard(
        () =>
          new Promise<string>((resolve) => {
            finishRead = resolve
          })
      )
      const paste = await openPasteItem()
      fireEvent.click(paste)
      // The read has not answered yet: nothing in the composer, but it counts.
      expect(hasLiveComposerContent(draftKey)).toBe(true)
      // An empty clipboard: nothing lands, and the mark goes with the paste.
      await act(async () => {
        finishRead?.("")
      })
      await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(false))
    })

    describe("with files copied in Finder / Explorer", () => {
      afterEach(() => {
        attachmentsOverride.current = null
      })

      // jsdom has no `ClipboardEvent`, which ProseMirror's `pasteText` builds,
      // so the text paste itself is only observed being asked for.
      function spyOnTextPaste() {
        const view = composerHandle.current!.getEditor()!.view
        return vi.spyOn(view, "pasteText").mockImplementation(() => true)
      }

      it("attaches the files instead of pasting the names the text API sees", async () => {
        let attachedFiles = false
        const appendClipboardFiles = vi.fn(async () => {
          attachedFiles = true
          return true
        })
        attachmentsOverride.current = { appendClipboardFiles }
        setClipboard(async () => "bundle.zip")
        const paste = await openPasteItem()
        const pasteText = spyOnTextPaste()
        fireEvent.click(paste)
        await waitFor(() => expect(attachedFiles).toBe(true))
        await act(async () => {})
        expect(pasteText).not.toHaveBeenCalled()
      })

      it("still pastes the text when the clipboard holds no files", async () => {
        attachmentsOverride.current = {
          appendClipboardFiles: vi.fn(async () => false),
        }
        setClipboard(async () => "plain words")
        const paste = await openPasteItem()
        const pasteText = spyOnTextPaste()
        fireEvent.click(paste)
        await waitFor(() =>
          expect(pasteText).toHaveBeenCalledWith("plain words")
        )
      })
    })
  })

  // A pasted image the hook drops at once (here an empty one): the intake
  // starts and settles with nothing, and the mark set at its start goes.
  it("lets go of an intake that brought nothing", async () => {
    render(tree({}))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const surface = document.querySelector<HTMLElement>(".ProseMirror")!
    const empty = new File([], "empty.png", { type: "image/png" })
    const paste = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(paste, "clipboardData", {
      value: {
        files: [empty],
        items: [],
        types: ["Files"],
        getData: () => "",
      },
    })
    surface.dispatchEvent(paste)
    // The intake did start (and marked the draft at once)…
    expect(hasLiveComposerContent(draftKey)).toBe(true)
    // …and once it has settled with nothing, the mark goes.
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(false))
  })

  // Started and settled before React renders (an intake begun outside an
  // event that finds nothing to do): `intakePending` reads false both times,
  // so only the revision makes the composer report again — without it, the
  // mark set at the start would protect a blank draft for good.
  it("lets go of an intake that started and settled within one render", async () => {
    render(tree({}))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    let markedAtStart = false
    act(() => {
      const settle = attachmentsCapture.current!.beginIntake()
      markedAtStart = hasLiveComposerContent(draftKey)
      settle()
    })
    expect(markedAtStart).toBe(true)
    await waitFor(() => expect(hasLiveComposerContent(draftKey)).toBe(false))
  })
})

// 编辑排队消息时输入框被换成那条消息；取消编辑后这条消息还在队里、会照常发出，
// 输入框必须回到编辑前的样子，否则再按一次 Enter 就把它重复发一遍（#425）。
describe("MessageInput cancelling a queue edit (#425)", () => {
  const KEY = "message-input-test:cancel-queue-edit"
  afterEach(() => {
    cleanup()
    clearMessageInputDraftV2(KEY)
  })

  const editing = {
    isEditingQueueItem: true,
    editingItemId: "q-s1",
    editingDraftBlocks: [{ type: "text" as const, text: "S1 reply solo" }],
  }

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={KEY}
          isPrompting
          onEnqueue={vi.fn()}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }

  /** 先按草稿挂上，再点某条排队消息的「编辑」，等它填进输入框。 */
  async function mountEditing(
    draft: string | null,
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    if (draft != null) {
      saveMessageInputDraftV2(KEY, {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: draft }] },
        ],
      })
    }
    const view = render(tree(props))
    await waitFor(
      () => expect(composerHandle.current?.getText()).toBe(draft ?? ""),
      { timeout: 5000 }
    )
    view.rerender(tree({ ...editing, ...props }))
    await waitFor(() =>
      expect(composerHandle.current?.getText()).toBe("S1 reply solo")
    )
    return view
  }

  const cancelButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      `button[title="${enMessages.Folder.chat.messageQueue.cancelEdit}"]`
    )!

  it("puts the draft back when the cancel button is clicked", async () => {
    const onCancelQueueEdit = vi.fn()
    const view = await mountEditing("abc", { onCancelQueueEdit })
    fireEvent.click(cancelButton(view.container))
    expect(onCancelQueueEdit).toHaveBeenCalledTimes(1)
    // 父组件随后把编辑状态清掉。
    view.rerender(tree({ onCancelQueueEdit }))
    await waitFor(() => expect(composerHandle.current?.getText()).toBe("abc"))
    expect(loadMessageInputDraftV2(KEY)).not.toBeNull()
  })

  it("empties the composer on cancel when there was no draft", async () => {
    const onCancelQueueEdit = vi.fn()
    const view = await mountEditing(null, { onCancelQueueEdit })
    fireEvent.click(cancelButton(view.container))
    view.rerender(tree({ onCancelQueueEdit }))
    await waitFor(() => expect(composerHandle.current?.isEmpty()).toBe(true))
  })

  it("puts the draft back on Escape too", async () => {
    const onCancelQueueEdit = vi.fn()
    const view = await mountEditing("abc", { onCancelQueueEdit })
    const dom = composerHandle.current!.getEditor()!.view.dom as HTMLElement
    fireEvent.keyDown(dom, { key: "Escape" })
    expect(onCancelQueueEdit).toHaveBeenCalledTimes(1)
    view.rerender(tree({ onCancelQueueEdit }))
    await waitFor(() => expect(composerHandle.current?.getText()).toBe("abc"))
  })

  it("puts the draft back when the edited item leaves the queue", async () => {
    const view = await mountEditing("abc")
    // 被编辑的那条在编辑期间被删掉或发了出去：父组件直接把编辑状态清掉。
    view.rerender(tree({}))
    await waitFor(() => expect(composerHandle.current?.getText()).toBe("abc"))
  })

  it("still saves an edit as before", async () => {
    const onSaveQueueEdit = vi.fn()
    const view = await mountEditing("abc", { onSaveQueueEdit })
    const save = view.container.querySelector<HTMLButtonElement>(
      `button[title="${enMessages.Folder.chat.messageQueue.saveEdit}"]`
    )!
    fireEvent.click(save)
    expect(onSaveQueueEdit).toHaveBeenCalledTimes(1)
    expect(onSaveQueueEdit.mock.calls[0][0].displayText).toBe("S1 reply solo")
    view.rerender(tree({ onSaveQueueEdit }))
    await waitFor(() => expect(composerHandle.current?.getText()).toBe("abc"))
  })
})

// 改到一半的排队消息按那条的编号存进这台浏览器：刷新、关标签、直接去改另一条以后
// 接着改就回来（排队区那一半见 use-message-queue.edit.test.ts）。
describe("MessageInput keeps a half-done queue edit", () => {
  const item = (id: string) => ({
    isEditingQueueItem: true,
    editingItemId: id,
    editingDraftBlocks: [{ type: "text" as const, text: `queued ${id}` }],
  })
  const tree = (props: Partial<React.ComponentProps<typeof MessageInput>>) => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput
        onSend={vi.fn()}
        promptCapabilities={CAPS}
        draftStorageKey="conv:77"
        {...props}
      />
    </NextIntlClientProvider>
  )
  const shows = (text: string) =>
    waitFor(() => expect(composerHandle.current?.getText()).toBe(text), {
      timeout: 5000,
    })
  const type = (text: string) =>
    act(() => {
      composerHandle.current!.getEditor()!.commands.insertContent(text)
    })
  const saved = (id: string) => readQueueEdit(id)?.draft.displayText

  beforeEach(() => {
    localStorage.clear()
    openQueueEdit("q1", 77, null)
    openQueueEdit("q2", 77, null)
  })
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    closeQueueEdit("q1", true)
    closeQueueEdit("q2", true)
    localStorage.clear()
  })

  async function editFirst() {
    const view = render(tree({}))
    await waitFor(() => expect(composerHandle.current).not.toBeNull())
    view.rerender(tree(item("q1")))
    await shows("queued q1")
    // 字放进去以后还要一次渲染才登记上
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    return view
  }

  it("saves what was typed, and nothing before anything was", async () => {
    await editFirst()
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    expect(landQueueEdit("q1")).toBe(false)
    expect(saved("q1")).toBeUndefined()
    type(", half")
    await waitFor(() => expect(saved("q1")).toBe("queued q1, half"))
    // 改回原样：不算动过
    act(() => composerHandle.current!.setText("queued q1"))
    await waitFor(() => expect(saved("q1")).toBeUndefined())
  })

  it("keeps the last words when the page or the composer goes at once", async () => {
    const view = await editFirst()
    type(", half")
    act(() => void window.dispatchEvent(new Event("pagehide")))
    expect(saved("q1")).toBe("queued q1, half")
    type(" more")
    view.unmount()
    expect(saved("q1")).toBe("queued q1, half more")
  })

  it("keeps the first one's words when the second is opened over it", async () => {
    const view = await editFirst()
    type(", half")
    view.rerender(tree(item("q2")))
    expect(saved("q1")).toBe("queued q1, half")
    await shows("queued q2")
    expect(landQueueEdit("q2")).toBe(false)
    type("!")
    view.rerender(tree(item("q1")))
    expect(saved("q2")).toBe("queued q2!")
    expect(saved("q1")).toBe("queued q1, half")
  })

  it("says so when the message is being edited elsewhere too", async () => {
    warnQueueEditElsewhere("q1")
    await editFirst()
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        enMessages.Folder.chat.messageQueue.alsoEditing,
        // the usual corner covers the edit's own Save and Cancel
        { position: "top-center" }
      )
    )
  })
})

// 编辑排队消息借用同一个输入框。编辑完（保存、取消、那条自己没了）输入框要回到点
// 「编辑」之前的样子：字、附件、光标。
describe("MessageInput after a queue edit", () => {
  const KEY = "conv:425"
  const STORAGE_KEY = `codeg:message-input-draft:v2:${KEY}`
  const MQ = enMessages.Folder.chat.messageQueue
  const MI = enMessages.Folder.chat.messageInput
  const item = (id: string, text = `queued ${id}`) => ({
    isEditingQueueItem: true,
    editingItemId: id,
    editingDraftBlocks: [{ type: "text" as const, text }],
  })
  const docOf = (text: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  })
  const pause = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms))
    })
  const shown = () => composerHandle.current?.getText() ?? null
  const editorOf = () => composerHandle.current!.getEditor()!
  const caret = () => {
    const { anchor, head } = editorOf().state.selection
    return { anchor, head }
  }
  const type = (text: string) =>
    act(() => {
      editorOf().commands.insertContent(text)
    })

  beforeEach(() => {
    localStorage.clear()
    clearMessageInputDraftV2(KEY)
  })
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    clearMessageInputDraftV2(KEY)
    __setDraftImageBackendForTests(undefined)
  })

  type Props = Partial<React.ComponentProps<typeof MessageInput>>
  function tree(props: Props) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={KEY}
          attachmentTabId="tab-1"
          isActive
          isPrompting
          disabled
          onCancel={vi.fn()}
          onEnqueue={vi.fn()}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }
  async function mount(props: Props = {}) {
    const view = render(tree(props))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    await nextFrame()
    await nextFrame()
    await pause(20)
    return view
  }
  /** 点那条的「编辑」，等它填进输入框。 */
  async function edit(
    view: ReturnType<typeof render>,
    id: string,
    props: Props = {}
  ) {
    view.rerender(tree({ ...item(id), ...props }))
    await waitFor(() => expect(shown()).toBe(`queued ${id}`))
  }
  /** 点「保存」；父组件随后把编辑状态清掉。 */
  function save(view: ReturnType<typeof render>, props: Props = {}) {
    const onSaveQueueEdit = vi.fn()
    view.rerender(tree({ ...item("a"), ...props, onSaveQueueEdit }))
    clickButton(MQ.saveEdit)
    expect(onSaveQueueEdit).toHaveBeenCalledTimes(1)
    view.rerender(tree(props))
  }
  /** 像真的点那样：焦点先到按钮上，编辑完按钮没了，焦点就落空。 */
  function clickButton(title: string) {
    const button = screen.getByTitle(title)
    act(() => button.focus())
    fireEvent.click(button)
  }

  it.each(["saved", "cancelled", "gone from the queue"] as const)(
    "puts the words and the caret back once the item is %s",
    async (how) => {
      const view = await mount()
      type("half a sentence")
      act(() => {
        editorOf().commands.setTextSelection({ from: 3, to: 7 })
      })
      await edit(view, "a")
      type(" changed")
      // 编辑开始时那次聚焦晚一帧才生效，等它过去再点按钮
      await pause(50)
      if (how === "saved") {
        save(view)
      } else {
        const onCancelQueueEdit = vi.fn()
        view.rerender(tree({ ...item("a"), onCancelQueueEdit }))
        if (how === "cancelled") clickButton(MQ.cancelEdit)
        view.rerender(tree({}))
      }
      await waitFor(() => expect(shown()).toBe("half a sentence"))
      expect(caret()).toEqual({ anchor: 3, head: 7 })
      await waitFor(() => expect(editorOf().view.hasFocus()).toBe(true))
      // 接着打字：存下的是接着写的这一句，不是只剩新打的
      type("LF")
      await pause(350)
      expect(shown()).toBe("haLF sentence")
      expect(localStorage.getItem(STORAGE_KEY)).toContain("haLF sentence")
    }
  )

  it("leaves the focus alone when it is somewhere else", async () => {
    const elsewhere = document.createElement("input")
    document.body.appendChild(elsewhere)
    try {
      const view = await mount()
      type("half a sentence")
      await edit(view, "a")
      await nextFrame()
      act(() => elsewhere.focus())
      view.rerender(tree({}))
      await waitFor(() => expect(shown()).toBe("half a sentence"))
      await pause(50)
      expect(document.activeElement).toBe(elsewhere)
    } finally {
      elsewhere.remove()
    }
  })

  it("puts the images and a file only this page holds back too", async () => {
    const backend = createMemoryDraftImageBackend()
    __setDraftImageBackendForTests(backend)
    const view = await mount()
    view.rerender(
      tree({
        injectContent: {
          handBack: [
            { type: "text", text: "look at " },
            { type: "image", data: "ZHJhZnQ=", mime_type: "image/png" },
          ],
        },
      })
    )
    const images = () =>
      attachmentsCapture.current?.imageAttachments.map((i) => i.data)
    await waitFor(() => expect(images()).toEqual(["ZHJhZnQ="]))
    act(() => {
      emitAttachPageToSession({
        tabId: "tab-1",
        label: "button#export",
        text: "Captured from a web page…",
        uri: "https://example.com/orders",
      })
    })
    const display = () => serializeDocToDisplayText(editorOf().state.doc)
    await waitFor(() => expect(display()).toContain("button#export"))
    const before = display()

    await edit(view, "a")
    expect(images()).toEqual([])
    save(view)
    await waitFor(() => expect(display()).toBe(before))
    await waitFor(() => expect(images()).toEqual(["ZHJhZnQ="]))
    await pause(50)
    expect(images()).toEqual(["ZHJhZnQ="])

    // 文件的内容也在：发出去的带着它
    const onEnqueue = vi.fn()
    view.rerender(tree({ onEnqueue }))
    fireEvent.click(screen.getByTitle(MI.queueMessage))
    expect(JSON.stringify(onEnqueue.mock.calls[0][0].blocks)).toContain(
      "Captured from a web page"
    )
  })

  it("does not leave an image uploading that finished during the edit", async () => {
    const { uploadAttachment } = await import("@/lib/api")
    let finish: () => void = () => {}
    vi.mocked(uploadAttachment).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ path: "/up/shot.png" } as Awaited<
              ReturnType<typeof uploadAttachment>
            >)
        })
    )
    const view = await mount()
    type("see this")
    await act(async () => {
      await Promise.race([
        attachmentsCapture.current!.appendFilesFromInput([
          new File(["png"], "shot.png", { type: "image/png" }),
        ]),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ])
    })
    await waitFor(() =>
      expect(attachmentsCapture.current?.hasUploadingImage).toBe(true)
    )
    await edit(view, "a")
    await act(async () => finish())
    save(view)
    await waitFor(() =>
      expect(attachmentsCapture.current?.imageAttachments).toHaveLength(1)
    )
    expect(attachmentsCapture.current?.hasUploadingImage).toBe(false)
    expect(attachmentsCapture.current?.imageAttachments[0].uri).toContain(
      "/up/shot.png"
    )
  })

  it("comes back after two items edited in a row", async () => {
    const view = await mount()
    type("half a sentence")
    // 改着第一条直接点第二条的「编辑」
    await edit(view, "a")
    await edit(view, "b")
    save(view, {})
    // 保存完马上又点一条：输入框还没来得及放回去
    view.rerender(tree(item("c")))
    await waitFor(() => expect(shown()).toBe("queued c"))
    save(view)
    await waitFor(() => expect(shown()).toBe("half a sentence"))
  })

  it("comes back after a disconnect and a tab switch during the edit", async () => {
    const view = await mount()
    type("half a sentence")
    await edit(view, "a")
    view.rerender(tree({ ...item("a"), isPrompting: false }))
    view.rerender(tree({ ...item("a"), isPrompting: false, isActive: false }))
    await nextFrame()
    view.rerender(tree({ ...item("a"), disabled: false, isPrompting: false }))
    await nextFrame()
    expect(shown()).toBe("queued a")
    save(view, { disabled: false, isPrompting: false })
    await waitFor(() => expect(shown()).toBe("half a sentence"))
  })

  it("reads the stored draft when the composer was mounted during the edit", async () => {
    saveMessageInputDraftV2(KEY, docOf("half a sentence"))
    const view = render(tree(item("a")))
    await waitFor(() => expect(shown()).toBe("queued a"), { timeout: 5000 })
    save(view)
    await waitFor(() => expect(shown()).toBe("half a sentence"))
  })

  it("reads the stored draft when Edit came before it was shown", async () => {
    saveMessageInputDraftV2(KEY, docOf("half a sentence"))
    // 攥住下一帧：草稿要等它才放进输入框，「编辑」抢在它前面
    const held = new Map<number, FrameRequestCallback>()
    let lastId = 0
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        held.set(++lastId, callback)
        return lastId
      })
    const caf = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => void held.delete(id))
    const view = render(tree({}))
    try {
      await waitFor(
        () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
        { timeout: 5000 }
      )
      await pause(20)
      expect(shown()).toBe("")
      view.rerender(tree(item("a")))
    } finally {
      raf.mockRestore()
      caf.mockRestore()
    }
    act(() => held.forEach((callback) => callback(performance.now())))
    await waitFor(() => expect(shown()).toBe("queued a"))
    save(view)
    await waitFor(() => expect(shown()).toBe("half a sentence"))
  })

  it("keeps the queued message out of the stored draft during the edit", async () => {
    const view = await mount()
    // 打完字不到 300ms 就点了「编辑」：防抖里的那次保存还没落下
    type("half a sentence")
    await edit(view, "a")
    await pause(350)
    // 这时刷新、关标签，回来读到的是这一份
    expect(localStorage.getItem(STORAGE_KEY)).toContain("half a sentence")
    expect(localStorage.getItem(STORAGE_KEY)).not.toContain("queued a")
  })

  it("does not pop the slash menu open when the words come back", async () => {
    const props: Props = {
      agentType: "claude_code",
      availableCommands: [{ name: "compact", description: "Compact" }],
    }
    const view = await mount(props)
    const rows = () => view.container.querySelectorAll("[data-slash-row]")
    type("run /com")
    await waitFor(() => expect(rows()).toHaveLength(1))
    await edit(view, "a", props)
    await waitFor(() => expect(rows()).toHaveLength(0))
    save(view, props)
    await waitFor(() => expect(shown()).toBe("run /com"))
    await pause(50)
    expect(rows()).toHaveLength(0)
  })

  it("does not put one conversation's words into another", async () => {
    const OTHER = "conv:426"
    saveMessageInputDraftV2(OTHER, docOf("other words"))
    const view = await mount()
    type("half a sentence")
    await edit(view, "a")
    // 同一个输入框换成了别的会话，编辑跟着结束
    view.rerender(tree({ draftStorageKey: OTHER }))
    await waitFor(() => expect(shown()).toBe("other words"))
    expect(JSON.stringify(loadMessageInputDraftV2(KEY))).toContain(
      "half a sentence"
    )
    clearMessageInputDraftV2(OTHER)
  })

  it("stays empty when another page sent the draft during the edit", async () => {
    const view = await mount()
    type("do the thing")
    await pause(350)
    expect(localStorage.getItem(STORAGE_KEY)).toContain("do the thing")
    await edit(view, "a")
    const oldValue = localStorage.getItem(STORAGE_KEY)
    localStorage.removeItem(STORAGE_KEY)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: STORAGE_KEY,
        oldValue,
        newValue: null,
      })
    )
    save(view)
    await nextFrame()
    await nextFrame()
    await pause(350)
    expect(shown()).toBe("")
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it.each([
    ["does not bring back a draft that was steered in during the edit", ""],
    ["keeps what was added after steering when it lands during the edit", "!"],
  ])("%s", async (_name, added) => {
    const user = userEvent.setup()
    let delivered: () => void = () => {}
    const onSteer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          delivered = resolve
        })
    )
    const view = await mount({ onSteer })
    type("go left")
    await user.click(screen.getByLabelText(MI.steerAsNote))
    await user.click(
      await screen.findByRole("menuitem", { name: MI.steerAsNote })
    )
    await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1))
    if (added) type(added)
    await edit(view, "a", { onSteer })
    await act(async () => delivered())
    expect(shown()).toBe("queued a")
    save(view, { onSteer })
    await nextFrame()
    await nextFrame()
    await pause(20)
    expect(shown()).toBe(added ? `go left${added}` : "")
    if (added) expect(localStorage.getItem(STORAGE_KEY)).toContain("go left!")
    else expect(loadMessageInputDraftV2(KEY)).toBeNull()
  })

  it("comes back to a recalled prompt with the draft still behind it", async () => {
    const getSentHistory = () => ["an older one"]
    const press = (key: string, at: "start" | "end") =>
      act(() => {
        editorOf().commands.focus(at)
        editorOf().view.dom.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
        )
      })
    const view = await mount({ getSentHistory })
    type("half a sentence")
    press("ArrowUp", "start")
    expect(shown()).toBe("an older one")
    await edit(view, "a", { getSentHistory })
    save(view, { getSentHistory })
    await waitFor(() => expect(shown()).toBe("an older one"))
    press("ArrowDown", "end")
    expect(shown()).toBe("half a sentence")
  })
})

// #1302：点「新建会话」或按 Ctrl+T 到新输入框拿到焦点之间打的字，先落在接键框
// 里，新输入框准备好时接过来，一个字都不丢。
describe("MessageInput 接住新建会话那一下打的字", () => {
  afterEach(() => {
    resetComposerTypeaheadForTests()
    cleanup()
  })

  function typeIntoCatcher(text: string) {
    const el = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-composer-typeahead]"
    )!
    el.value += text
    el.dispatchEvent(new Event("input", { bubbles: true }))
  }

  it("新草稿的输入框挂载后，接键框里的字进到输入框、光标在里面", async () => {
    armComposerTypeahead("tab-new")
    typeIntoCatcher("不要用工具，直接回复数字 42")
    const { container } = renderInput({
      attachmentTabId: "tab-new",
      isActive: true,
    })
    const editor = () => container.querySelector('[role="textbox"]')
    await waitFor(
      () => expect(editor()?.textContent).toBe("不要用工具，直接回复数字 42"),
      { timeout: 5000 }
    )
    await nextFrame()
    expect(document.activeElement).toBe(editor())
    expect(document.querySelector("textarea[data-composer-typeahead]")).toBe(
      null
    )
  })

  it("交接那一刻焦点已经在输入框里，不会掉到页面上（之后打的字不丢）", async () => {
    armComposerTypeahead("tab-focus")
    typeIntoCatcher("ABC")
    // 接键框被撤掉的那一刻记下焦点在哪：tiptap 的 focus() 晚一帧才真的
    // 聚焦，这一帧里打的字落到 body 上就丢了。
    let focusAtRemoval: Element | null | undefined
    const observer = new MutationObserver(() => {
      if (
        focusAtRemoval === undefined &&
        !document.querySelector("textarea[data-composer-typeahead]")
      ) {
        focusAtRemoval = document.activeElement
      }
    })
    observer.observe(document.body, { childList: true })
    const { container } = renderInput({
      attachmentTabId: "tab-focus",
      isActive: true,
    })
    const editor = () => container.querySelector('[role="textbox"]')
    await waitFor(() => expect(editor()?.textContent).toBe("ABC"), {
      timeout: 5000,
    })
    observer.disconnect()
    expect(focusAtRemoval).toBe(editor())
  })

  it("输入框准备好之前打完字按了回车：字放进输入框后照常发出去", async () => {
    armComposerTypeahead("tab-send")
    typeIntoCatcher("不要用工具，直接回复数字 42")
    document
      .querySelector<HTMLTextAreaElement>("textarea[data-composer-typeahead]")!
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    typeIntoCatcher("下一句")
    const onSend = vi.fn()
    const { container } = renderInput({
      attachmentTabId: "tab-send",
      isActive: true,
      onSend,
    })
    const editor = () => container.querySelector('[role="textbox"]')
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    })
    expect(onSend.mock.calls[0][0].displayText).toBe(
      "不要用工具，直接回复数字 42"
    )
    // 回车之后打的字留在输入框里，没跟着发出去。
    await waitFor(() => expect(editor()?.textContent).toBe("下一句"))
  })

  it("新建会话复用了已经准备好的草稿时，也把字接过来", async () => {
    const { container } = renderInput({
      attachmentTabId: "tab-reused",
      isActive: true,
    })
    const editor = () => container.querySelector('[role="textbox"]')
    await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
    await nextFrame()
    await nextFrame()
    act(() => {
      armComposerTypeahead("tab-reused")
      typeIntoCatcher("ABCDEF")
    })
    await waitFor(() => expect(editor()?.textContent).toBe("ABCDEF"), {
      timeout: 5000,
    })
  })

  it("输入框准备好之前按了 Esc：准备好后不抢焦点，点回输入框时再补字", async () => {
    const origin = document.createElement("button")
    document.body.appendChild(origin)
    origin.focus()
    armComposerTypeahead("tab-esc")
    typeIntoCatcher("AB")
    document
      .querySelector<HTMLTextAreaElement>("textarea[data-composer-typeahead]")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    expect(document.activeElement).toBe(origin)
    const { container } = renderInput({
      attachmentTabId: "tab-esc",
      isActive: true,
    })
    const editor = () =>
      container.querySelector<HTMLElement>('[role="textbox"]')
    await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
    await nextFrame()
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(origin)
    expect(editor()?.textContent).toBe("")
    act(() => {
      editor()!.focus()
    })
    await waitFor(() => expect(editor()?.textContent).toBe("AB"), {
      timeout: 5000,
    })
    origin.remove()
  })

  it("输入法组合中等交接时点了别处，之后点回这个输入框时把字补进去", async () => {
    armComposerTypeahead("tab-ime")
    const el = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-composer-typeahead]"
    )!
    el.value = "不要用工具"
    el.dispatchEvent(new CompositionEvent("compositionstart"))
    el.value = "不要用工具zhijie"
    const outside = document.createElement("button")
    document.body.appendChild(outside)
    const { container } = renderInput({
      attachmentTabId: "tab-ime",
      isActive: true,
    })
    const editor = () =>
      container.querySelector<HTMLElement>('[role="textbox"]')
    await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
    await nextFrame()
    await nextFrame()
    // 组合还没结束，聚焦 effect 只是登记了等交接。
    expect(editor()?.textContent).toBe("")
    act(() => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    // 失焦后浏览器确认组合、发 compositionend，这时才撤。
    act(() => {
      el.value = "不要用工具直接"
      el.dispatchEvent(new CompositionEvent("compositionend"))
    })
    expect(document.querySelector("textarea[data-composer-typeahead]")).toBe(
      null
    )
    act(() => {
      editor()!.focus()
    })
    await waitFor(() => expect(editor()?.textContent).toBe("不要用工具直接"), {
      timeout: 5000,
    })
    outside.remove()
  })

  it("输入法组合中点回了这个输入框，组合确认后把确认的字补进去", async () => {
    armComposerTypeahead("tab-ime2")
    const el = document.querySelector<HTMLTextAreaElement>(
      "textarea[data-composer-typeahead]"
    )!
    el.dispatchEvent(new CompositionEvent("compositionstart"))
    el.value = "ni"
    const { container } = renderInput({
      attachmentTabId: "tab-ime2",
      isActive: true,
    })
    const editor = () =>
      container.querySelector<HTMLElement>('[role="textbox"]')
    await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
    await nextFrame()
    await nextFrame()
    act(() => {
      editor()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
      editor()!.focus()
    })
    expect(editor()?.textContent).toBe("")
    act(() => {
      el.value = "你"
      el.dispatchEvent(new CompositionEvent("compositionend"))
    })
    await waitFor(() => expect(editor()?.textContent).toBe("你"), {
      timeout: 5000,
    })
  })

  // #1307：新草稿那一格在自动聚焦那一帧还拿不到焦点时，接键框不能先撤，
  // 否则焦点掉到页面上、接着打的字没处去；输入框之后拿得到焦点时要把光标放进去。
  describe("输入框第一下拿不到焦点", () => {
    let blockEditorFocus = false
    const realFocus = HTMLElement.prototype.focus
    beforeEach(() => {
      blockEditorFocus = false
      HTMLElement.prototype.focus = function (
        this: HTMLElement,
        options?: FocusOptions
      ) {
        if (blockEditorFocus && this.getAttribute("contenteditable") === "true")
          return
        realFocus.call(this, options)
      }
    })
    afterEach(() => {
      HTMLElement.prototype.focus = realFocus
    })

    it("接键框留着接字，输入框拿到焦点后光标进去、前后打的字都在", async () => {
      blockEditorFocus = true
      armComposerTypeahead("tab-late")
      typeIntoCatcher("AB")
      const { container } = renderInput({
        attachmentTabId: "tab-late",
        isActive: true,
      })
      const editor = () =>
        container.querySelector<HTMLElement>('[role="textbox"]')
      await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
      await nextFrame()
      await nextFrame()
      await nextFrame()
      // 输入框还没拿到焦点：字还在接键框里，接键框还在、焦点还在它身上，
      // 接着打的字有地方去。
      expect(editor()?.textContent).toBe("")
      const catcher = document.querySelector<HTMLTextAreaElement>(
        "textarea[data-composer-typeahead]"
      )
      expect(catcher).not.toBeNull()
      expect(document.activeElement).toBe(catcher)
      typeIntoCatcher("CD")
      blockEditorFocus = false
      await waitFor(() => expect(document.activeElement).toBe(editor()), {
        timeout: 5000,
      })
      await waitFor(() => expect(editor()?.textContent).toBe("ABCD"), {
        timeout: 5000,
      })
      expect(document.querySelector("textarea[data-composer-typeahead]")).toBe(
        null
      )
    })

    // 审查意见：接键框留着时用户在里面用输入法打字，重试不能在组合中途把焦点
    // 挪进输入框（半截拼音会原样上屏），等组合结束再交。
    it("接键框里正在输入法组合时不挪焦点，组合结束后光标进输入框、确认的字都在", async () => {
      blockEditorFocus = true
      armComposerTypeahead("tab-ime")
      typeIntoCatcher("AB")
      const { container } = renderInput({
        attachmentTabId: "tab-ime",
        isActive: true,
      })
      const editor = () =>
        container.querySelector<HTMLElement>('[role="textbox"]')
      await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
      await nextFrame()
      await nextFrame()
      await nextFrame()
      expect(editor()?.textContent).toBe("")
      const catcher = document.querySelector<HTMLTextAreaElement>(
        "textarea[data-composer-typeahead]"
      )!
      expect(document.activeElement).toBe(catcher)
      catcher.dispatchEvent(new CompositionEvent("compositionstart"))
      catcher.value += "ni'hao"
      blockEditorFocus = false
      for (let i = 0; i < 5; i++) await nextFrame()
      // 组合中：焦点还在接键框里。
      expect(document.activeElement).toBe(catcher)
      catcher.value = catcher.value.replace("ni'hao", "你好")
      catcher.dispatchEvent(new CompositionEvent("compositionend"))
      await waitFor(() => expect(document.activeElement).toBe(editor()), {
        timeout: 5000,
      })
      await waitFor(() => expect(editor()?.textContent).toBe("AB你好"), {
        timeout: 5000,
      })
      expect(document.querySelector("textarea[data-composer-typeahead]")).toBe(
        null
      )
    })

    // #1307 的原场景：Ctrl+T、侧栏「新建会话」都会先打开接键框，用户什么都没打。
    // 这条路走 #1302 已有的交接重试：交的是空串，拿不到焦点时接键框留着。
    it("打开了接键框但什么都没打：接键框留着，输入框拿到焦点后光标进去", async () => {
      blockEditorFocus = true
      armComposerTypeahead("tab-empty")
      const { container } = renderInput({
        attachmentTabId: "tab-empty",
        isActive: true,
      })
      const editor = () =>
        container.querySelector<HTMLElement>('[role="textbox"]')
      await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
      await nextFrame()
      await nextFrame()
      await nextFrame()
      const catcher = document.querySelector<HTMLTextAreaElement>(
        "textarea[data-composer-typeahead]"
      )
      expect(catcher).not.toBeNull()
      expect(document.activeElement).toBe(catcher)
      blockEditorFocus = false
      await waitFor(() => expect(document.activeElement).toBe(editor()), {
        timeout: 5000,
      })
      expect(editor()?.textContent).toBe("")
      expect(document.querySelector("textarea[data-composer-typeahead]")).toBe(
        null
      )
    })

    it("没有接键框时也一直试，输入框拿得到焦点时光标进去", async () => {
      blockEditorFocus = true
      const { container } = renderInput({
        attachmentTabId: "tab-plain",
        isActive: true,
      })
      const editor = () =>
        container.querySelector<HTMLElement>('[role="textbox"]')
      await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
      await nextFrame()
      await nextFrame()
      await nextFrame()
      expect(document.activeElement).not.toBe(editor())
      blockEditorFocus = false
      await waitFor(() => expect(document.activeElement).toBe(editor()), {
        timeout: 5000,
      })
    })
  })

  it("别的标签的接键框不动", async () => {
    armComposerTypeahead("tab-other")
    typeIntoCatcher("xyz")
    const { container } = renderInput({
      attachmentTabId: "tab-mine",
      isActive: true,
    })
    const editor = () => container.querySelector('[role="textbox"]')
    await waitFor(() => expect(editor()).not.toBeNull(), { timeout: 5000 })
    await nextFrame()
    await nextFrame()
    expect(editor()?.textContent).toBe("")
    expect(
      document.querySelector("textarea[data-composer-typeahead]")
    ).not.toBeNull()
  })
})

// 触屏没有 Tab：预测的下一句在触屏上提示「点填入」，输入框里有「填入」按钮。
describe("MessageInput predicted follow-up on a coarse pointer", () => {
  let pointerCoarse = true
  beforeEach(() => {
    pointerCoarse = true
    const desktop = window.matchMedia
    // 手机布局（回车发送）的触屏
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query === "(pointer: coarse)" || query === MOBILE_LAYOUT_QUERY
        ? ({
            media: query,
            get matches() {
              return pointerCoarse
            },
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : desktop(query)
    )
  })
  afterEach(() => {
    vi.mocked(window.matchMedia).mockRestore()
    cleanup()
  })

  const fillButton = () =>
    document.querySelector<HTMLButtonElement>(
      '[data-slot="composer-suggestion-fill"]'
    )

  async function mountComposer(
    props: Partial<React.ComponentProps<typeof MessageInput>>
  ) {
    const onSend = vi.fn()
    renderInput({ onSend, ...props })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    return { onSend }
  }

  it("offers a fill button and a tap hint, and fills without sending", async () => {
    const { onSend } = await mountComposer({
      promptSuggestion: "Run the tests",
    })
    await waitFor(() => expect(fillButton()).not.toBeNull())
    expect(fillButton()).toHaveTextContent("Use")
    expect(
      document.querySelector(
        '[data-placeholder="Run the tests (tap Use, top right)"]'
      )
    ).not.toBeNull()

    act(() => fillButton()!.click())
    expect(composerHandle.current?.getText()).toBe("Run the tests")
    expect(onSend).not.toHaveBeenCalled()
  })

  it("offers no fill button while a turn runs or the composer is disabled", async () => {
    await mountComposer({
      promptSuggestion: "Run the tests",
      isPrompting: true,
    })
    expect(fillButton()).toBeNull()
    cleanup()

    await mountComposer({ promptSuggestion: "Run the tests", disabled: true })
    expect(fillButton()).toBeNull()
  })

  // 点灰字不填入（#2863）：jsdom 不排版，把每个元素的行方框都桩成一行
  // (10,10)–(200,30)，下面点的坐标落在这一行上
  function stubPlaceholderLine() {
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(
      () => [new DOMRect(10, 10, 190, 20)] as unknown as DOMRectList
    )
  }
  // 一次 tap：pointerdown → 浏览器把焦点给输入框 → click
  const tapGrayText = () => {
    const view = composerHandle.current!.getEditor()!.view
    const dom = view.dom as HTMLElement
    const target = dom.firstElementChild ?? dom
    act(() => {
      target.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 50,
          clientY: 20,
        })
      )
      view.focus()
      target.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: 50,
          clientY: 20,
        })
      )
    })
  }

  it("never fills the prediction when the gray text is tapped", async () => {
    stubPlaceholderLine()
    const { onSend } = await mountComposer({
      promptSuggestion: "Run the tests",
    })
    // 第一下弹键盘，键盘出来以后再点灰字也不填
    tapGrayText()
    expect(composerHandle.current?.isEmpty()).toBe(true)
    tapGrayText()
    expect(composerHandle.current?.isEmpty()).toBe(true)
    expect(onSend).not.toHaveBeenCalled()
    vi.mocked(Element.prototype.getClientRects).mockRestore()
  })

  // #2863：点胶囊展开时键盘已经弹出（输入框有焦点），再点一下输入框准备打字，
  // 点在灰字上，打字后发送，只发出打的字
  it("sends only the typed words when the already focused composer is tapped on the gray text", async () => {
    stubPlaceholderLine()
    const { onSend } = await mountComposer({
      promptSuggestion: "Run it again in the background",
    })
    const editor = composerHandle.current!.getEditor()!
    act(() => editor.view.focus())
    tapGrayText()
    act(() => {
      editor.commands.insertContent("how many lines")
    })
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: "how many lines" },
    ])
    vi.mocked(Element.prototype.getClientRects).mockRestore()
  })

  it("sends only the newly typed words after the tap that opened the keyboard landed on the gray text", async () => {
    stubPlaceholderLine()
    const { onSend } = await mountComposer({
      promptSuggestion: "Reply OK",
    })
    tapGrayText()
    const editor = composerHandle.current!.getEditor()!
    act(() => {
      editor.commands.insertContent("new words")
    })
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: "new words" },
    ])
    vi.mocked(Element.prototype.getClientRects).mockRestore()
  })

  it("does not fill on a tap while a turn runs", async () => {
    stubPlaceholderLine()
    await mountComposer({
      promptSuggestion: "Run the tests",
      isPrompting: true,
    })
    tapGrayText()
    expect(composerHandle.current?.isEmpty()).toBe(true)
    vi.mocked(Element.prototype.getClientRects).mockRestore()
  })

  it("keeps the Tab hint and no button with a mouse", async () => {
    pointerCoarse = false
    await mountComposer({ promptSuggestion: "Run the tests" })
    expect(
      document.querySelector('[data-placeholder="Run the tests (Tab to use)"]')
    ).not.toBeNull()
    expect(fillButton()).toBeNull()
  })
})

// 手机布局上回车键：默认「发送」，像微信按回车就发；输入框工具栏多一个「换行」
// 按钮。宽屏布局（平板、大屏横屏）上回车换行、发送靠发送按钮，不出换行按钮
// （#2261）。
describe("MessageInput Enter key on a coarse pointer", () => {
  // 已经删掉的「手机上回车键」设置以前存在本机的键。删掉以后不再读它，
  // 存过「换行」的设备回车也照样发送。拆开写，免得仓库里还搜得到这个名字。
  const LEGACY_ENTER_KEY = ["settings:touch", "enter", "key:v1"].join("-")
  let pointerCoarse = true
  let phoneLayout = true
  beforeEach(() => {
    pointerCoarse = true
    phoneLayout = true
    localStorage.removeItem(LEGACY_ENTER_KEY)
    const desktop = window.matchMedia
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query === "(pointer: coarse)" || query === MOBILE_LAYOUT_QUERY
        ? ({
            media: query,
            get matches() {
              return query === MOBILE_LAYOUT_QUERY ? phoneLayout : pointerCoarse
            },
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : desktop(query)
    )
  })
  afterEach(() => {
    vi.mocked(window.matchMedia).mockRestore()
    localStorage.removeItem(LEGACY_ENTER_KEY)
    cleanup()
  })

  const newlineButton = () =>
    screen.queryByRole("button", {
      name: enMessages.Folder.chat.messageInput.insertNewline,
    })

  async function mountComposer() {
    const onSend = vi.fn()
    renderInput({ onSend })
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    const editor = composerHandle.current!.getEditor()!
    return { onSend, editor }
  }

  function pressEnter(editor: Editor) {
    act(() => {
      ;(editor.view.dom as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      )
    })
  }

  it("sends on Enter by default, like the send button", async () => {
    const { onSend, editor } = await mountComposer()
    act(() => {
      editor.commands.insertContent("hello")
    })
    pressEnter(editor)
    expect(onSend).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(
        (editor.view.dom as HTMLElement).getAttribute("enterkeyhint")
      ).toBe("send")
    )
  })

  it("does not send an empty composer on Enter", async () => {
    const { onSend, editor } = await mountComposer()
    pressEnter(editor)
    expect(onSend).not.toHaveBeenCalled()
  })

  it("offers a newline button that breaks the line at the caret without sending or blurring", async () => {
    const { onSend, editor } = await mountComposer()
    await waitFor(() => expect(newlineButton()).not.toBeNull())
    act(() => {
      editor.chain().focus().insertContent("ab").setTextSelection(2).run()
    })
    const button = newlineButton()!
    // 按下时不抢焦点：iPhone 上键盘不收起
    const down = createEvent.mouseDown(button)
    fireEvent(button, down)
    expect(down.defaultPrevented).toBe(true)
    fireEvent.click(button)
    expect(composerHandle.current?.getText()).toBe("a\nb")
    // Tiptap 的 focus 在下一帧才真正落到编辑器上
    await waitFor(() => expect(editor.isFocused).toBe(true))
    expect(onSend).not.toHaveBeenCalled()
  })

  it("still sends on Enter where the removed setting stored newline", async () => {
    localStorage.setItem(LEGACY_ENTER_KEY, "newline")
    const { onSend, editor } = await mountComposer()
    await waitFor(() => expect(newlineButton()).not.toBeNull())
    act(() => {
      editor.commands.insertContent("hello")
    })
    act(() => {
      editor.commands.focus("end")
    })
    pressEnter(editor)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect((editor.view.dom as HTMLElement).getAttribute("enterkeyhint")).toBe(
      "send"
    )
  })

  it("in the wide layout breaks the line on Enter and shows no newline button", async () => {
    phoneLayout = false
    const { onSend, editor } = await mountComposer()
    act(() => {
      editor.commands.insertContent("hello")
    })
    act(() => {
      editor.commands.focus("end")
    })
    pressEnter(editor)
    expect(onSend).not.toHaveBeenCalled()
    expect(composerHandle.current?.getText()).toBe("hello\n")
    await waitFor(() =>
      expect(
        (editor.view.dom as HTMLElement).getAttribute("enterkeyhint")
      ).toBe("enter")
    )
    expect(newlineButton()).toBeNull()
    // 发送按钮还在，点它发出
    fireEvent.click(screen.getByTitle(enMessages.Folder.chat.messageInput.send))
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it("shows no newline button and keeps Enter-to-send with a mouse", async () => {
    pointerCoarse = false
    phoneLayout = false
    const { onSend, editor } = await mountComposer()
    expect(newlineButton()).toBeNull()
    act(() => {
      editor.commands.insertContent("hello")
    })
    pressEnter(editor)
    expect(onSend).toHaveBeenCalledTimes(1)
  })
})

// #2093：只贴了图片、没打字的草稿，刷新后图片要回到输入框里。
describe("MessageInput draft images survive a reload", () => {
  const draftKey = "draft:image-only"
  let backend: ReturnType<typeof createMemoryDraftImageBackend>
  beforeEach(() => {
    localStorage.clear()
    backend = createMemoryDraftImageBackend()
    __setDraftImageBackendForTests(backend)
  })
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    clearMessageInputDraftV2(draftKey)
    __setDraftImageBackendForTests(undefined)
  })

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={draftKey}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }

  async function mounted() {
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
  }

  it("brings back an image pasted without any text", async () => {
    const view = render(tree({}))
    await mounted()
    view.rerender(
      tree({
        injectContent: {
          handBack: [{ type: "image", data: "aGk=", mime_type: "image/png" }],
        },
      })
    )
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()
    await waitFor(() =>
      expect(
        backend
          .dump()
          .get(draftKey)
          ?.map((i) => i.data)
      ).toEqual(["aGk="])
    )
    view.unmount()
    composerHandle.current = null

    // 刷新：内存里的东西都没了，存在浏览器里的留着。
    __setDraftImageBackendForTests(backend)
    render(tree({}))
    await mounted()
    expect(await screen.findByAltText("image.png")).toBeInTheDocument()
  })

  it("does not store a queued message's images as the draft's", async () => {
    const view = render(tree({}))
    await mounted()
    view.rerender(
      tree({
        injectContent: {
          handBack: [
            { type: "image", data: "ZHJhZnQ=", mime_type: "image/png" },
          ],
        },
      })
    )
    await waitFor(() =>
      expect(
        backend
          .dump()
          .get(draftKey)
          ?.map((i) => i.data)
      ).toEqual(["ZHJhZnQ="])
    )
    // 编辑一条带图片的排队消息
    view.rerender(
      tree({
        isEditingQueueItem: true,
        editingItemId: "q1",
        editingDraftBlocks: [
          {
            type: "image",
            data: "cXVldWU=",
            mime_type: "image/png",
            uri: null,
          },
        ],
      })
    )
    await waitFor(() =>
      expect(
        attachmentsCapture.current?.imageAttachments.map((i) => i.data)
      ).toEqual(["cXVldWU="])
    )
    expect(
      backend
        .dump()
        .get(draftKey)
        ?.map((i) => i.data)
    ).toEqual(["ZHJhZnQ="])
    // 取消编辑：草稿自己的图片回到输入框
    view.rerender(tree({}))
    await waitFor(() =>
      expect(
        attachmentsCapture.current?.imageAttachments.map((i) => i.data)
      ).toEqual(["ZHJhZnQ="])
    )
    expect(
      backend
        .dump()
        .get(draftKey)
        ?.map((i) => i.data)
    ).toEqual(["ZHJhZnQ="])
  })

  // #2753：回合进行中发消息会进排队区。存着的草稿图片还在读的时候就发了，
  // 读回来不能把这张图又放回输入框。
  it("does not bring stored images back after queueing while they load", async () => {
    await backend.put(draftKey, [
      {
        id: "old",
        data: "b2xk",
        uri: null,
        name: "old.png",
        mimeType: "image/png",
      },
    ])
    localStorage.setItem(
      "codeg:message-input-draft-images:v1",
      JSON.stringify({ [draftKey]: 4 })
    )
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    __setDraftImageBackendForTests({
      ...backend,
      get: async (key) => {
        await gate
        return backend.get(key)
      },
    })
    const onEnqueue = vi.fn()
    render(
      tree({
        isPrompting: true,
        disabled: true,
        onCancel: vi.fn(),
        onEnqueue,
        steerChannel: "native",
      })
    )
    await mounted()
    const editor = composerHandle.current?.getEditor()
    if (!editor) throw new Error("composer editor not mounted")
    act(() => {
      editor.commands.insertContent("look at this")
    })
    await userEvent.click(
      screen.getByTitle(enMessages.Folder.chat.messageInput.queueMessage)
    )
    expect(onEnqueue).toHaveBeenCalledTimes(1)
    await act(async () => {
      release()
      await gate
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(attachmentsCapture.current?.imageAttachments ?? []).toEqual([])
    expect(screen.queryByAltText("old.png")).toBeNull()
  })
})

// 发出去的消息不能再回到输入框里，没发出去的字不能丢。`otherPage` 是同一个浏览器
// 的另一个标签页：存储共用，浏览器只给别的标签页发 `storage` 事件，这里手动发。
describe("MessageInput drafts after sending", () => {
  const draftKey = "conv:37"
  const storageKey = `codeg:message-input-draft:v2:${draftKey}`
  const imageIndexKey = "codeg:message-input-draft-images:v1"
  const docOf = (text: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  })
  const otherPage = {
    write(key: string, newValue: string | null) {
      const oldValue = localStorage.getItem(key)
      if (newValue === null) localStorage.removeItem(key)
      else localStorage.setItem(key, newValue)
      window.dispatchEvent(
        new StorageEvent("storage", { key, oldValue, newValue })
      )
    },
    saves: (text: string) =>
      otherPage.write(storageKey, JSON.stringify({ doc: docOf(text) })),
    sends: () => otherPage.write(storageKey, null),
  }
  const pause = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms))
    })
  const shown = () => composerHandle.current?.getText() ?? null
  const type = (text: string) =>
    act(() => {
      composerHandle.current!.getEditor()!.commands.insertContent(text)
    })

  beforeEach(() => {
    localStorage.clear()
    clearMessageInputDraftV2(draftKey)
  })
  afterEach(() => {
    cleanup()
    composerHandle.current = null
    clearMessageInputDraftV2(draftKey)
    __setDraftImageBackendForTests(undefined)
  })

  function tree(props: Partial<React.ComponentProps<typeof MessageInput>>) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={draftKey}
          {...props}
        />
      </NextIntlClientProvider>
    )
  }
  async function mount(
    props: Partial<React.ComponentProps<typeof MessageInput>> = {}
  ) {
    const view = render(tree(props))
    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    // 草稿在下一帧才读，负载高时那一帧来得晚：等过两帧
    for (let i = 0; i < 2; i++)
      await act(
        () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      )
    await pause(20)
    return view
  }

  describe("with the conversation open in another page", () => {
    it("empties the composer once the other page sent the draft", async () => {
      otherPage.saves("do the thing")
      await mount()
      expect(shown()).toBe("do the thing")

      otherPage.sends()
      await waitFor(() => expect(shown()).toBe(""))

      // 卸掉再挂上（标签被挤掉又打开）也不再出现，也没有写回存储
      cleanup()
      composerHandle.current = null
      await mount()
      expect(shown()).toBe("")
      await pause(350)
      expect(localStorage.getItem(storageKey)).toBeNull()
    })

    it("does not write a draft it only restored back to storage", async () => {
      otherPage.saves("do the thing")
      await mount()
      // 恢复之后 300ms 内那边发出去了，事件还没到
      localStorage.removeItem(storageKey)
      await pause(400)
      expect(localStorage.getItem(storageKey)).toBeNull()

      // 事件到了，输入框里的也去掉
      otherPage.sends()
      await waitFor(() => expect(shown()).toBe(""))
      expect(localStorage.getItem(storageKey)).toBeNull()
    })

    it("does not bring it back when a letter is typed and taken out", async () => {
      otherPage.saves("do the thing")
      await mount()
      localStorage.removeItem(storageKey)
      type("x")
      act(() => {
        const editor = composerHandle.current!.getEditor()!
        const { from } = editor.state.selection
        editor.commands.deleteRange({ from: from - 1, to: from })
      })
      await pause(400)
      expect(shown()).toBe("")
      expect(localStorage.getItem(storageKey)).toBeNull()
    })

    it("keeps what was written on here when the other page sends", async () => {
      otherPage.saves("do the thing")
      await mount()
      act(() => {
        composerHandle.current!.getEditor()!.commands.focus("end")
      })
      type(" and more")
      otherPage.sends()
      await pause(400)
      expect(shown()).toBe("do the thing and more")
      expect(localStorage.getItem(storageKey)).toContain("and more")
    })

    it("shows the draft being written there, so typing here cannot wipe it", async () => {
      await mount()
      expect(shown()).toBe("")
      otherPage.saves("half a thought")
      await waitFor(() => expect(shown()).toBe("half a thought"))

      type("x")
      await pause(350)
      expect(localStorage.getItem(storageKey)).toContain("half a thought")
    })

    it("takes the sent images out and leaves the ones added here", async () => {
      const backend = createMemoryDraftImageBackend()
      __setDraftImageBackendForTests(backend)
      await backend.put(draftKey, [
        {
          id: "sent",
          data: "b2xk",
          uri: "file:///sent.png",
          name: "sent.png",
          mimeType: "image/png",
        },
      ])
      localStorage.setItem(imageIndexKey, JSON.stringify({ [draftKey]: 4 }))
      await mount()
      expect(await screen.findByAltText("sent.png")).toBeInTheDocument()

      otherPage.write(imageIndexKey, null)
      await waitFor(() => expect(screen.queryByAltText("sent.png")).toBeNull())
    })

    it("does not write restored images back to storage", async () => {
      const backend = createMemoryDraftImageBackend()
      await backend.put(draftKey, [
        {
          id: "sent",
          data: "b2xk",
          uri: "file:///sent.png",
          name: "sent.png",
          mimeType: "image/png",
        },
      ])
      const put = vi.spyOn(backend, "put")
      __setDraftImageBackendForTests(backend)
      localStorage.setItem(imageIndexKey, JSON.stringify({ [draftKey]: 4 }))
      await mount()
      expect(await screen.findByAltText("sent.png")).toBeInTheDocument()
      await pause(100)
      expect(put).not.toHaveBeenCalled()
    })

    it("waits until a recalled prompt or a queued message is put away", async () => {
      const press = (key: string, caret: "start" | "end") =>
        act(() => {
          const editor = composerHandle.current!.getEditor()!
          editor.commands.focus(caret)
          editor.view.dom.dispatchEvent(
            new KeyboardEvent("keydown", {
              key,
              bubbles: true,
              cancelable: true,
            })
          )
        })
      otherPage.saves("do the thing")
      const history = { getSentHistory: () => ["an older one"] }
      const view = await mount(history)
      press("ArrowUp", "start")
      expect(shown()).toBe("an older one")
      otherPage.saves("do the other thing")
      await pause(50)
      expect(shown()).toBe("an older one")
      press("ArrowDown", "end")
      expect(shown()).toBe("do the other thing")

      const editing = { isEditingQueueItem: true, editingItemId: "q1" }
      view.rerender(
        tree({ ...history, ...editing, editingDraftText: "queued words" })
      )
      await waitFor(() => expect(shown()).toBe("queued words"))
      otherPage.sends()
      await pause(50)
      expect(shown()).toBe("queued words")
      view.rerender(tree(history))
      await waitFor(() => expect(shown()).toBe(""))
      await pause(350)
      expect(localStorage.getItem(storageKey)).toBeNull()
    })

    it("keeps a file that only this page has, and the other page's text", async () => {
      const onSend = vi.fn()
      otherPage.saves("look at")
      await mount({ onSend, attachmentTabId: "tab-1" })
      act(() => {
        emitAttachPageToSession({
          tabId: "tab-1",
          label: "button#export",
          text: "Captured from a web page…",
          uri: "https://example.com/orders",
        })
      })
      const display = () =>
        serializeDocToDisplayText(
          composerHandle.current!.getEditor()!.state.doc
        )
      await waitFor(() => expect(display()).toContain("button#export"))
      await pause(350)

      // 文件的内容存不进本机存储：跟着那边变就丢了
      otherPage.saves("look at something else")
      await pause(50)
      expect(display()).toContain("button#export")

      await userEvent.click(
        screen.getByTitle(enMessages.Folder.chat.messageInput.send)
      )
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem(storageKey)).toContain("something else")
    })
  })

  describe("in the page that sent it", () => {
    const MI = enMessages.Folder.chat.messageInput
    const prompting = {
      isPrompting: true,
      disabled: true,
      onCancel: vi.fn(),
    }

    it("drops a queued message's draft at once, not 300ms later", async () => {
      const onEnqueue = vi.fn()
      await mount({ ...prompting, onEnqueue })
      type("next, please")
      await pause(350)
      act(() => window.dispatchEvent(new Event("pagehide")))
      expect(localStorage.getItem(storageKey)).toContain("next, please")

      await userEvent.click(screen.getByTitle(MI.queueMessage))
      expect(onEnqueue).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem(storageKey)).toBeNull()

      // 马上切走（预览标签换成别的会话），再打开
      cleanup()
      composerHandle.current = null
      await mount()
      expect(shown()).toBe("")
    })

    it("drops a steered message's draft with the text", async () => {
      const user = userEvent.setup()
      const onSteer = vi.fn(async () => {})
      await mount({ ...prompting, onEnqueue: vi.fn(), onSteer })
      type("go left")
      await pause(350)
      await user.click(screen.getByLabelText(MI.steerAsNote))
      await user.click(
        await screen.findByRole("menuitem", { name: MI.steerAsNote })
      )
      await waitFor(() => expect(shown()).toBe(""))
      expect(loadMessageInputDraftV2(draftKey)).toBeNull()
    })

    it("keeps the last words typed right before the composer goes", async () => {
      await mount()
      type("typed just now")
      cleanup()
      composerHandle.current = null
      await mount()
      expect(shown()).toBe("typed just now")
    })
  })

  describe("the note that a draft may have been sent", () => {
    const hint = () => document.querySelector("[data-composer-maybe-sent]")
    function sent(...prompts: string[]) {
      const { appendOptimisticTurn } =
        useConversationRuntimeStore.getState().actions
      prompts.forEach((text, i) =>
        appendOptimisticTurn(
          37,
          {
            id: `u${i}`,
            role: "user",
            blocks: [{ type: "text", text }],
            timestamp: "2026-01-01T00:00:00Z",
          },
          `t${i}`
        )
      )
    }
    afterEach(() => useConversationRuntimeStore.getState().actions.reset())

    it("shows for a restored draft that matches a sent message, and goes with the edit", async () => {
      sent("do the thing")
      otherPage.saves("do the thing")
      await mount({ contextConversationId: 37 })
      expect(shown()).toBe("do the thing")
      expect(hint()).toHaveTextContent(
        enMessages.Folder.chat.messageInput.maybeSent
      )

      type("not ")
      await pause(350)
      expect(hint()).toBeNull()
    })

    it("stays away from a draft that was never sent and from fresh typing", async () => {
      sent("do the thing")
      otherPage.saves("something else")
      await mount({ contextConversationId: 37 })
      expect(hint()).toBeNull()

      act(() => composerHandle.current!.clear())
      await pause(350)
      type("do the thing")
      await pause(350)
      expect(hint()).toBeNull()
    })
  })
})
