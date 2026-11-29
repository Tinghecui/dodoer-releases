import { act, renderHook } from "@testing-library/react"
import type { JSONContent } from "@tiptap/core"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  consumeContinuePrompt,
  continueSessionRef,
  discardContinuePrompts,
  forgetContinuePromptsInMemoryForTests,
  isUntouchedContinueDraft,
  moveContinuePrompts,
  parkContinuePrompt,
  resetContinuePromptsForTests,
  sweepOrphanContinuePrompts,
  useContinuePromptDrain,
} from "./continue-handoff"

afterEach(() => {
  resetContinuePromptsForTests()
})

describe("continue handoff", () => {
  it("writes the session reference as login/id", () => {
    expect(continueSessionRef("member-a", "42")).toBe("member-a/42")
  })

  it("hands the prompt only to the tab and identity it was parked for, once", () => {
    parkContinuePrompt("tab-1", {
      prompt: "hello",
      agentType: "claude_code",
      folderId: 7,
    })
    // 别的标签拿不到。
    expect(
      consumeContinuePrompt("tab-2", { agentType: "claude_code", folderId: 7 })
    ).toBeNull()
    // 改挂还没落地（项目或智能体还是旧的）时不取。
    expect(
      consumeContinuePrompt("tab-1", { agentType: "claude_code", folderId: 3 })
    ).toBeNull()
    expect(
      consumeContinuePrompt("tab-1", { agentType: "codex", folderId: 7 })
    ).toBeNull()
    expect(
      consumeContinuePrompt("tab-1", { agentType: "claude_code", folderId: 7 })
    ).toBe("hello")
    expect(
      consumeContinuePrompt("tab-1", { agentType: "claude_code", folderId: 7 })
    ).toBeNull()
  })

  it("keeps only the last prompt parked for the same draft", () => {
    const id = { agentType: "claude_code" as const, folderId: 7 }
    parkContinuePrompt("tab-1", { prompt: "first", ...id })
    parkContinuePrompt("tab-1", { prompt: "second", ...id })
    expect(consumeContinuePrompt("tab-1", id)).toBe("second")
    expect(consumeContinuePrompt("tab-1", id)).toBeNull()
  })

  it("drains on mount, on the parked event, and when the retarget lands", () => {
    const onPrompt = vi.fn()
    // 挂上之前就存好的（新开的草稿）。
    parkContinuePrompt("tab-1", {
      prompt: "before mount",
      agentType: "claude_code",
      folderId: 7,
    })
    const { rerender } = renderHook(
      ({ folderId }: { folderId: number }) =>
        useContinuePromptDrain(
          "tab-1",
          { agentType: "claude_code", folderId },
          onPrompt
        ),
      { initialProps: { folderId: 7 } }
    )
    expect(onPrompt).toHaveBeenCalledTimes(1)
    expect(onPrompt).toHaveBeenLastCalledWith("before mount")

    // 已经挂着的草稿：靠事件来取；给别的标签的不理。
    act(() => {
      parkContinuePrompt("tab-9", {
        prompt: "other tab",
        agentType: "claude_code",
        folderId: 7,
      })
    })
    expect(onPrompt).toHaveBeenCalledTimes(1)
    act(() => {
      parkContinuePrompt("tab-1", {
        prompt: "while mounted",
        agentType: "claude_code",
        folderId: 7,
      })
    })
    expect(onPrompt).toHaveBeenCalledTimes(2)
    expect(onPrompt).toHaveBeenLastCalledWith("while mounted")

    // 复用的草稿要换到项目 8：换完之前不取，换完再取。
    act(() => {
      parkContinuePrompt("tab-1", {
        prompt: "after retarget",
        agentType: "claude_code",
        folderId: 8,
      })
    })
    expect(onPrompt).toHaveBeenCalledTimes(2)
    rerender({ folderId: 8 })
    expect(onPrompt).toHaveBeenCalledTimes(3)
    expect(onPrompt).toHaveBeenLastCalledWith("after retarget")
  })
})

// #1677：认出只装着原样预填句的草稿。
describe("isUntouchedContinueDraft", () => {
  const seed = (prompt: string) => {
    parkContinuePrompt("tab-1", { prompt, agentType: "codex", folderId: 1 })
    consumeContinuePrompt("tab-1", { agentType: "codex", folderId: 1 })
  }
  const doc = (...content: JSONContent[]) => ({
    kind: "doc" as const,
    doc: { type: "doc", content: [{ type: "paragraph", content }] },
  })

  it("matches the prompt as placed, ignoring whitespace layout", () => {
    seed("第一行\n第二行")
    expect(
      isUntouchedContinueDraft(
        "tab-1",
        doc(
          { type: "text", text: "第一行" },
          { type: "hardBreak" },
          { type: "text", text: "第二行" }
        )
      )
    ).toBe(true)
  })

  it("is false once the user added text or an attachment, or nothing was seeded", () => {
    seed("接着做：")
    expect(
      isUntouchedContinueDraft(
        "tab-1",
        doc({ type: "text", text: "接着做：回复 1" })
      )
    ).toBe(false)
    expect(
      isUntouchedContinueDraft(
        "tab-1",
        doc({ type: "text", text: "接着做：" }, { type: "fileBadge" })
      )
    ).toBe(false)
    expect(isUntouchedContinueDraft("tab-1", null)).toBe(false)
    expect(
      isUntouchedContinueDraft("tab-2", doc({ type: "text", text: "接着做：" }))
    ).toBe(false)
    discardContinuePrompts("tab-1")
    expect(
      isUntouchedContinueDraft("tab-1", doc({ type: "text", text: "接着做：" }))
    ).toBe(false)
  })

  it("remembers the seeded prompt across a reload, follows a handover and is swept", () => {
    const placed = doc({ type: "text", text: "接着做：" })
    seed("接着做：")
    forgetContinuePromptsInMemoryForTests()
    expect(isUntouchedContinueDraft("tab-1", placed)).toBe(true)
    moveContinuePrompts("tab-1", "tab-2")
    forgetContinuePromptsInMemoryForTests()
    expect(isUntouchedContinueDraft("tab-1", placed)).toBe(false)
    expect(isUntouchedContinueDraft("tab-2", placed)).toBe(true)
    // 标签还在：不扫
    sweepOrphanContinuePrompts(() => new Set(["tab-2"]))
    forgetContinuePromptsInMemoryForTests()
    expect(isUntouchedContinueDraft("tab-2", placed)).toBe(true)
    // 标签没了：连存储里的一起扫掉
    sweepOrphanContinuePrompts(() => new Set())
    forgetContinuePromptsInMemoryForTests()
    expect(isUntouchedContinueDraft("tab-2", placed)).toBe(false)
  })
})

describe("pre-upgrade prefilled drafts", () => {
  const doc = (text: string) => ({
    kind: "doc" as const,
    doc: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    } as JSONContent,
  })
  const SHARED_EN =
    "First use cowork-context shared-read to read Member X's session member-x/1, work out how far they got and what's left, then continue here with me:"
  const LEADER_FR =
    "Utilise d'abord cowork-context team-read pour lire la session member-x/1 de Membre X, comprends où elle en est et ce qui reste, puis continue ici avec moi :"

  it("recognizes the prefilled prompt by its text when no record was kept", () => {
    expect(isUntouchedContinueDraft("legacy", doc(SHARED_EN))).toBe(true)
    expect(isUntouchedContinueDraft("legacy", doc(LEADER_FR))).toBe(true)
  })

  it("does not take a draft the user typed after, or ordinary text, as prefilled", () => {
    expect(isUntouchedContinueDraft("legacy", doc(SHARED_EN + " step 3"))).toBe(
      false
    )
    expect(isUntouchedContinueDraft("legacy", doc("note: "))).toBe(false)
    expect(
      isUntouchedContinueDraft("legacy", doc("run cowork-context team-read"))
    ).toBe(false)
  })

  it("a kept record wins over the text pattern", () => {
    const id = { agentType: "claude_code" as const, folderId: 7 }
    parkContinuePrompt("tab-1", { prompt: "other prompt", ...id })
    consumeContinuePrompt("tab-1", id)
    expect(isUntouchedContinueDraft("tab-1", doc(SHARED_EN))).toBe(false)
  })
})
