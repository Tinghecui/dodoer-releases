import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { WatchNoticeCapsule } from "./watch-notice-capsule"

const copy = enMessages.Folder.chat.messageList

describe("WatchNoticeCapsule", () => {
  it("shows a folded capsule with the first line, the full text on click", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WatchNoticeCapsule
          parts={[
            {
              type: "text",
              text: "会话 12 已 20 分钟没有动静。\n请看一下是否卡住。",
            },
          ]}
        />
      </NextIntlClientProvider>
    )

    const capsule = screen.getByRole("button")
    expect(capsule).toHaveTextContent(copy.watchNotice)
    expect(capsule).toHaveTextContent("会话 12 已 20 分钟没有动静。")
    expect(capsule).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText(/请看一下是否卡住/)).not.toBeInTheDocument()

    fireEvent.click(capsule)
    expect(capsule).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText(/请看一下是否卡住/)).toBeInTheDocument()
    expect(screen.getAllByText(copy.watchNoticeHint).length).toBeGreaterThan(0)
  })
})
