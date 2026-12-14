import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { ContentPartsRenderer } from "../../content-parts-renderer"

function renderParts(parts: AdaptedToolCallPart[]) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ContentPartsRenderer parts={parts} role="assistant" />
    </NextIntlClientProvider>
  )
}

function bash(
  id: string,
  command: string,
  over: Partial<AdaptedToolCallPart> = {}
): AdaptedToolCallPart {
  return {
    type: "tool-call",
    toolCallId: id,
    toolName: "Bash",
    input: JSON.stringify({ command }),
    output: "ok",
    state: "output-available",
    ...over,
  }
}

describe("command group trailing", () => {
  it("says all passed when every command succeeded", () => {
    renderParts([bash("c1", "ls"), bash("c2", "pwd")])
    expect(screen.getByText("all passed")).toBeInTheDocument()
  })

  // #1454：智能体被杀后刷新，被打断的命令没有结果、被标成中断，不能写「全部通过」。
  it("does not say all passed when a command was cut off", () => {
    renderParts([
      bash("c1", "sleep 600"),
      bash("c2", "dd if=/dev/zero bs=1M count=200000 | sha256sum", {
        output: undefined,
        toolStatus: "cancelled",
      }),
    ])
    expect(screen.queryByText("all passed")).toBeNull()
    // 被打断是终态：这组命令不能一直显示还在跑。
    expect(screen.queryByLabelText(/running/i)).toBeNull()
  })

  // #1502：ls 一个不存在的目录（退出码 2）单条算「未找到」，
  // 但汇总不能写「全部通过」，要写出有几条未找到。
  it("counts not-found answers instead of saying all passed", () => {
    renderParts([
      bash("c1", "ls /nonexistent-dir-xyz", {
        output:
          "Exit code 2\nls: cannot access '/nonexistent-dir-xyz': No such file or directory",
        state: "output-error",
      }),
      bash("c2", "echo ok"),
    ])
    expect(screen.queryByText("all passed")).toBeNull()
    expect(screen.getByText("1 not found")).toBeInTheDocument()
  })
})

// #2940：命令跑到一半点了停止。展开后看到停止前已经输出的行和停止说明，
// 不显示 Claude 写给模型的英文拒绝原文。
describe("a command the user stopped mid-run", () => {
  const declined =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."

  function openRow() {
    fireEvent.click(screen.getByRole("button", { name: /command/i }))
  }

  it("shows the lines it printed and the stop note", () => {
    renderParts([
      bash("c1", "for i in $(seq 1 40); do echo C4-$i; sleep 1; done", {
        output: "C4-1\nC4-2\n",
        toolStatus: "cancelled",
      }),
    ])
    openRow()
    expect(screen.getByText(/C4-1\s+C4-2/)).toBeInTheDocument()
    expect(
      screen.getByText(enMessages.Folder.chat.activity.detail.stoppedHere)
    ).toBeInTheDocument()
  })

  it("hides Claude's decline sentence when nothing else was kept", () => {
    renderParts([
      bash("c1", "for i in $(seq 1 40); do echo C4-$i; sleep 1; done", {
        output: undefined,
        errorText: declined,
        state: "output-error",
        toolStatus: "cancelled",
      }),
    ])
    openRow()
    expect(screen.queryByText(/doesn't want to proceed/)).toBeNull()
    expect(screen.queryByText("1 line")).toBeNull()
    expect(
      screen.getByText(enMessages.Folder.chat.activity.detail.stoppedHere)
    ).toBeInTheDocument()
  })
})
