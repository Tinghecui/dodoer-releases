import { describe, expect, it } from "vitest"

import {
  parseChatEventFilter,
  serializeChatEventFilter,
} from "./chat-event-filter"

const DEFAULTS = [
  "turn_complete",
  "error",
  "permission_request",
  "question_request",
]

describe("机器人推送哪些事件：读和存", () => {
  it("没存过：默认那四个开，「你发出消息」关", () => {
    expect([...parseChatEventFilter(null)].sort()).toEqual([...DEFAULTS].sort())
  })

  it("存过空列表：一个都不开，不当成没存过", () => {
    expect(parseChatEventFilter([]).size).toBe(0)
    expect(serializeChatEventFilter(new Set())).toEqual([])
  })

  it("正好是默认那四个时存 null，和顺序无关", () => {
    expect(serializeChatEventFilter(new Set(DEFAULTS))).toBeNull()
    expect(
      serializeChatEventFilter(new Set([...DEFAULTS].reverse()))
    ).toBeNull()
  })

  it("多开、少开都存成明确的列表，不认识的名字原样留着", () => {
    expect(
      serializeChatEventFilter(new Set([...DEFAULTS, "user_prompt_sent"]))
    ).toEqual([...DEFAULTS, "user_prompt_sent"])
    expect(serializeChatEventFilter(new Set(["error"]))).toEqual(["error"])
    expect(
      serializeChatEventFilter(parseChatEventFilter([...DEFAULTS, "later"]))
    ).toEqual([...DEFAULTS, "later"])
  })
})
