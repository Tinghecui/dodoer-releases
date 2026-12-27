import { cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it } from "vitest"

import type { ModelSwitchInfo } from "@/lib/types"
import { ModelSwitchLines } from "./model-switch-lines"

afterEach(() => cleanup())

const APPLIED: ModelSwitchInfo = {
  id: "s1",
  config_id: "model",
  phase: "applied",
  from_value: "opus",
  from_name: "Opus",
  to_value: "fable",
  to_name: "Fable",
  at: "2026-11-15T06:30:00Z",
}

function renderLines(switches: ModelSwitchInfo[]) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <ModelSwitchLines switches={switches} />
    </NextIntlClientProvider>
  )
}

describe("ModelSwitchLines", () => {
  it("reads each switch with its time, a failure in the error color", () => {
    const failed: ModelSwitchInfo = {
      ...APPLIED,
      id: "s2",
      phase: "failed",
      failure: "no_answer",
    }
    renderLines([APPLIED, failed])
    const [applied, failure] = screen.getAllByRole("note")
    expect(applied).toHaveTextContent(
      /^已切换模型：Opus → Fable（从下一条消息起）· \d{2}:\d{2}$/
    )
    expect(applied).toHaveAttribute("data-phase", "applied")
    expect(failure).toHaveTextContent(
      "切换到 Fable 失败：智能体 10 秒内没有回应，仍在用 Opus"
    )
    expect(failure.querySelector(".text-destructive")).not.toBeNull()
  })

  it("says in amber which model answered instead of the selected one", () => {
    renderLines([
      {
        ...APPLIED,
        phase: "answered_by_other",
        from_name: "Opus 5.6",
        to_name: "Fable 5.2",
      },
    ])
    const line = screen.getByRole("note")
    expect(line).toHaveTextContent(
      /^这条是 Fable 5\.2 答的，选的是 Opus 5\.6· \d{2}:\d{2}$/
    )
    expect(line.querySelector(".text-amber-800")).not.toBeNull()
    expect(line.querySelector("svg")).toBeNull()
    // Cut short on a phone it would lose the selected model, half of the point.
    expect(screen.getByText(/^这条是/)).not.toHaveClass("truncate")
  })

  it("draws nothing without a switch", () => {
    const { container } = renderLines([])
    expect(container).toBeEmptyDOMElement()
  })
})
