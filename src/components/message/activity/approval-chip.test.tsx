import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import { ApprovalChip } from "./approval-chip"
import type { ToolApproval } from "@/lib/activity/approval"
import zhCNMessages from "@/i18n/messages/zh-CN.json"

function renderZh(approval: ToolApproval) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
      <ApprovalChip approval={approval} />
    </NextIntlClientProvider>
  )
}

const base: ToolApproval = {
  decision: "allowOnce",
  optionName: "Allow",
  origin: "user",
  decidedAt: null,
}

describe("ApprovalChip", () => {
  // #1730：调度员代答的权限请求，行上就写明，不只放在悬停说明里。
  it("marks a permission the dispatcher answered", () => {
    const { container } = renderZh({ ...base, origin: "dispatcher" })
    expect(screen.getByText(/调度员代答/)).toBeInTheDocument()
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain(
      "由调度员代答"
    )
  })

  it("does not mark one the user answered", () => {
    const { container } = renderZh(base)
    expect(screen.queryByText(/调度员/)).not.toBeInTheDocument()
    expect(container.querySelector("[data-approval-dispatcher]")).toBeNull()
  })

  it("still renders an origin it does not know", () => {
    renderZh({ ...base, origin: "something_new" })
    expect(screen.getByText("已批准一次")).toBeInTheDocument()
  })
})
