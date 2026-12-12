import type { ReactElement } from "react"
import { cleanup, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it } from "vitest"

import { ConversationActivityBadge } from "./conversation-activity-badge"
import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"

afterEach(cleanup)

function renderBadge(
  ui: ReactElement,
  locale: "en" | "zh-CN" = "en"
): HTMLElement {
  const { container } = render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhCNMessages}
    >
      {ui}
    </NextIntlClientProvider>
  )
  return container.querySelector("[data-turn-unfinished]")!
}

// #817：回合没跑完就被杀、手上还有后台任务：红叉的悬停多一行写出没跑完的后台任务。
describe("ConversationActivityBadge cancelled cross", () => {
  it("lists the background tasks that did not finish under the cross's title", () => {
    const cross = renderBadge(
      <ConversationActivityBadge
        running={false}
        cancelled
        unread
        abandonedTasks={["Watch CI", "sleep 600"]}
      />,
      "zh-CN"
    )
    expect(cross).not.toBeNull()
    expect(cross.getAttribute("title")).toBe(
      "本轮未完成，尚未查看\n后台任务没有跑完：Watch CI, sleep 600"
    )
  })

  it("keeps the plain title without abandoned tasks", () => {
    const cross = renderBadge(
      <ConversationActivityBadge
        running={false}
        cancelled
        abandonedTasks={[]}
      />
    )
    expect(cross.getAttribute("title")).toBe(
      enMessages.Folder.sidebar.statusCancelledBadge
    )
  })
})

// #2179：任务已经删掉的会话，红叉的悬停写「任务已删除」，不写本轮未完成。
describe("ConversationActivityBadge deleted task", () => {
  it("says the task was deleted under the cross's title", () => {
    const cross = renderBadge(
      <ConversationActivityBadge running={false} cancelled taskDeleted />,
      "zh-CN"
    )
    expect(cross.getAttribute("title")).toBe("任务已删除")
  })

  // #2357：跑完的会话（没有红叉）任务删掉后，时间旁边也要有灰色小标记。
  function renderFinished(taskDeleted: boolean, timeLabel?: string) {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <ConversationActivityBadge
          running={false}
          cancelled={false}
          taskDeleted={taskDeleted}
          timeLabel={timeLabel}
        />
      </NextIntlClientProvider>
    )
    return container
  }

  it("marks a finished conversation's time when its task was deleted", () => {
    const container = renderFinished(true, "3分钟")
    const mark = container.querySelector("[data-task-deleted]")
    expect(mark).not.toBeNull()
    expect(mark!.getAttribute("title")).toBe("任务已删除")
    expect(mark!.querySelector("svg")).not.toBeNull()
    expect(container.textContent).toContain("3分钟")
  })

  it("still marks it without a time label", () => {
    const container = renderFinished(true)
    const mark = container.querySelector("[data-task-deleted]")
    expect(mark).not.toBeNull()
    expect(mark!.getAttribute("title")).toBe("任务已删除")
  })

  it("leaves a finished conversation's time alone while its task exists", () => {
    const container = renderFinished(false, "3分钟")
    expect(container.querySelector("[data-task-deleted]")).toBeNull()
    expect(container.textContent).toBe("3分钟")
  })
})

// upstream #1176：只剩会话自己设的定时任务时，沙漏换成日历和下次时间。
describe("ConversationActivityBadge schedule watch", () => {
  function renderWatch(ui: ReactElement): HTMLElement | null {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        {ui}
      </NextIntlClientProvider>
    )
    return container.querySelector("[data-schedule-watch]")
  }

  it("says it is on schedule and when it fires next, naming the timers", () => {
    const next = new Date()
    next.setHours(23, 45, 0, 0)
    const mark = renderWatch(
      <ConversationActivityBadge
        running={false}
        cancelled={false}
        waiting={{ count: 1, names: ["patrol"] }}
        scheduled={{ nextFireAt: next }}
      />
    )
    expect(mark).not.toBeNull()
    expect(mark!.getAttribute("title")).toBe("定时守候中 · 下次 23:45\npatrol")
    expect(mark!.textContent).toContain("23:45")
  })

  it("says it is on schedule without a time, and keeps the hourglass otherwise", () => {
    const mark = renderWatch(
      <ConversationActivityBadge
        running={false}
        cancelled={false}
        waiting={{ count: 1, names: [] }}
        scheduled={{ nextFireAt: null }}
      />
    )
    expect(mark!.getAttribute("title")).toBe("定时守候中")
    cleanup()
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <ConversationActivityBadge
          running={false}
          cancelled={false}
          waiting={{ count: 1, names: [] }}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-schedule-watch]")).toBeNull()
    expect(container.querySelector("[data-background-pending]")).not.toBeNull()
  })
})

// #1747：定时任务到点、智能体正在跑那一轮：仍是日历图标，写「定时任务执行中」，不画沙漏。
describe("ConversationActivityBadge schedule firing (#1747)", () => {
  it("says the timer is firing and when it fires next, without the hourglass", () => {
    const next = new Date()
    next.setHours(23, 45, 0, 0)
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <ConversationActivityBadge
          running={false}
          cancelled={false}
          waiting={{ count: 2, names: ["回复当前时间"] }}
          scheduled={{ nextFireAt: next, firing: true }}
        />
      </NextIntlClientProvider>
    )
    const mark = container.querySelector("[data-schedule-watch]")
    expect(mark).not.toBeNull()
    expect(mark!.getAttribute("title")).toBe(
      "定时任务执行中 · 下次 23:45\n回复当前时间"
    )
    expect(mark!.hasAttribute("data-schedule-firing")).toBe(true)
    expect(container.querySelector("[data-background-pending]")).toBeNull()
  })

  it("says the timer is firing without a time", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <ConversationActivityBadge
          running={false}
          cancelled={false}
          waiting={{ count: 2, names: [] }}
          scheduled={{ nextFireAt: null, firing: true }}
        />
      </NextIntlClientProvider>
    )
    expect(
      container.querySelector("[data-schedule-watch]")!.getAttribute("title")
    ).toBe("定时任务执行中")
  })
})

// #1681：服务重启后放回来的「?」，悬停多一句「服务重启过，后台任务已停止」，任务名还在。
describe("ConversationActivityBadge uncertain after a server restart", () => {
  it("says the server restarted and the background tasks stopped", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <ConversationActivityBadge
          running={false}
          cancelled={false}
          uncertain={{ reason: "server_restarted", names: ["sleep 600"] }}
        />
      </NextIntlClientProvider>
    )
    const mark = container.querySelector("[data-background-uncertain]")!
    expect(mark.getAttribute("data-background-uncertain")).toBe(
      "server_restarted"
    )
    expect(mark.getAttribute("title")).toBe(
      "状态存疑：没有活着的进程在推进这个会话\n服务重启过，后台任务已停止\n任务：sleep 600"
    )
  })
})

// #2045：最后一条消息没发出去、还在排队区：红叉的悬停写明消息没发出去
describe("ConversationActivityBadge undelivered message", () => {
  it("says the last message was not sent under the cross's title", () => {
    const cross = renderBadge(
      <ConversationActivityBadge
        running={false}
        cancelled
        unread
        undelivered
      />,
      "zh-CN"
    )
    expect(cross.getAttribute("title")).toBe(
      "本轮未完成，尚未查看\n最后一条消息没发出去，可在排队区重试或删除"
    )
  })

  it("leaves the title alone when nothing is left undelivered", () => {
    const cross = renderBadge(
      <ConversationActivityBadge running={false} cancelled unread />,
      "zh-CN"
    )
    expect(cross.getAttribute("title")).toBe("本轮未完成，尚未查看")
  })
})
