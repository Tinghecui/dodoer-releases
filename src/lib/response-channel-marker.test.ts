import { describe, expect, it } from "vitest"
import { stripLeadingResponseChannelMarker } from "@/lib/response-channel-marker"

describe("stripLeadingResponseChannelMarker", () => {
  it("去掉正文开头完整的通道标记", () => {
    expect(
      stripLeadingResponseChannelMarker("<response_channel>final_output>你好")
    ).toBe("你好")
    expect(
      stripLeadingResponseChannelMarker(
        "\n <response_channel>final_output>你好"
      )
    ).toBe("你好")
  })

  it("流式分两段送来时，拼起来以后标记被去掉", () => {
    let text = stripLeadingResponseChannelMarker("<response_chan")
    text = stripLeadingResponseChannelMarker(text + "nel>final_output>你好")
    expect(text).toBe("你好")
  })

  it("正文中间出现的、形态不完整的不动", () => {
    const mid = "说明：<response_channel>final_output> 是标记"
    expect(stripLeadingResponseChannelMarker(mid)).toBe(mid)
    expect(stripLeadingResponseChannelMarker("<response_channel>你好")).toBe(
      "<response_channel>你好"
    )
    expect(stripLeadingResponseChannelMarker("普通回复")).toBe("普通回复")
  })

  it("只去开头一次", () => {
    expect(
      stripLeadingResponseChannelMarker(
        "<response_channel>final_output><response_channel>final_output>x"
      )
    ).toBe("<response_channel>final_output>x")
  })
})
