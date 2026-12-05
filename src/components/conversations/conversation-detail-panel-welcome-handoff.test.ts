import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// #2450：新建会话首屏打一句回车、紧接着接着打字，会话建好时首屏的输入框
// 换成会话里的输入框。刚打的字要跟过去（草稿交给会话的 key），焦点也要跟
// 过去。交接本身由 message-input-draft.test.ts（handOverNewConversationDraft）
// 和 message-input.test.tsx（takeOverFocus）跑；这里守着面板的接线。
const source = readFileSync(
  join(__dirname, "conversation-detail-panel.tsx"),
  "utf8"
)
const shell = readFileSync(
  join(__dirname, "..", "chat", "conversation-shell.tsx"),
  "utf8"
)
const chatInput = readFileSync(
  join(__dirname, "..", "chat", "chat-input.tsx"),
  "utf8"
)

describe("welcome composer → conversation composer hand-off (#2450)", () => {
  it("hands the draft tab's text to the conversation instead of dropping it", () => {
    expect(source).not.toContain(
      "clearMessageInputDraft(buildNewConversationDraftStorageKey(tabId))"
    )
    // 先发后建（没连上）、连上直接建、刷新后找回，三条路都交接。
    expect(
      source.match(/handOverNewConversationDraft\(tabId, /g)?.length ?? 0
    ).toBe(3)
  })

  it("passes the focus hand-off from the welcome composer to the shell composer", () => {
    expect(source).toMatch(/ref=\{welcomeComposerRef\}/)
    expect(source).toMatch(/takeOverComposerFocus=\{composerFocusHandoff\}/)
    expect(shell).toMatch(/takeOverFocus=\{takeOverComposerFocus\}/)
    expect(chatInput).toMatch(/takeOverFocus=\{takeOverFocus\}/)
  })
})
