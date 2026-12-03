import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

/**
 * 触屏上回车发送只在一个地方接进输入框（MessageInput 的 RichComposer，
 * 带发送函数），所以每个用这个输入框的地方行为都一样：普通会话、画布卡片、
 * 调度员页面、头脑风暴打开的会话。这里按源码确认这几处走的是同一条链：
 * 调度员 / 头脑风暴 / 画布 → CanvasConversationSurface → ConversationShell，
 * 会话标签页 → ConversationDetailPanel → ConversationShell，
 * ConversationShell → ChatInput → MessageInput → RichComposer（带 onSubmit 和
 * sendOnTouchEnter）。别的输入框（工作任务、自动化编辑器）不打开 sendOnTouchEnter，
 * 触屏上回车换行。
 */
function readSource(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8")
}

/** 源码里 import 了这个组件、并且把它当 JSX 用了。 */
function rendersComponent(source: string, name: string): boolean {
  const imported = new RegExp(`import[^;]*\\b${name}\\b[^;]*from`).test(source)
  return imported && source.includes(`<${name}`)
}

describe("touch Enter key reaches every composer host", () => {
  it.each([
    ["dispatcher page", "src/components/dispatcher/dispatcher-page.tsx"],
    ["brainstorm page", "src/components/brainstorm/brainstorm-page.tsx"],
    [
      "canvas card drawer",
      "src/components/canvas/canvas-conversation-drawer.tsx",
    ],
  ])("the %s uses the canvas conversation surface", (_n, path) => {
    expect(
      rendersComponent(readSource(path), "CanvasConversationSurface")
    ).toBe(true)
  })

  it.each([
    ["canvas surface", "src/components/canvas/canvas-conversation-surface.tsx"],
    [
      "conversation tab",
      "src/components/conversations/conversation-detail-panel.tsx",
    ],
  ])("the %s uses the shared conversation shell", (_n, path) => {
    expect(rendersComponent(readSource(path), "ConversationShell")).toBe(true)
  })

  it("the shell renders ChatInput, which renders MessageInput", () => {
    expect(
      rendersComponent(
        readSource("src/components/chat/conversation-shell.tsx"),
        "ChatInput"
      )
    ).toBe(true)
    expect(
      rendersComponent(
        readSource("src/components/chat/chat-input.tsx"),
        "MessageInput"
      )
    ).toBe(true)
  })

  it("MessageInput renders a RichComposer that can send", () => {
    const source = readSource("src/components/chat/message-input.tsx")
    expect(rendersComponent(source, "RichComposer")).toBe(true)
    expect(source).toMatch(/<RichComposer[\s\S]*?onSubmit=/)
    expect(source).toMatch(/<RichComposer[\s\S]*?sendOnTouchEnter\b/)
  })
})
