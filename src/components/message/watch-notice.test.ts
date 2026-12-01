import { describe, expect, it } from "vitest"

import { watchNoticeBody } from "./watch-notice"

describe("watchNoticeBody", () => {
  it("strips the 〔巡检〕 header line and keeps the reminder body", () => {
    const body = watchNoticeBody([
      {
        type: "text",
        text: "〔巡检〕codeg 后端自动发的提醒，不是用户说的话。\n会话 12 已 20 分钟没有动静。",
      },
    ])
    expect(body).toEqual([
      { type: "text", text: "会话 12 已 20 分钟没有动静。" },
    ])
  })

  it("leaves ordinary user messages alone", () => {
    expect(watchNoticeBody([{ type: "text", text: "帮我看看巡检" }])).toBeNull()
    expect(watchNoticeBody([])).toBeNull()
  })
})
