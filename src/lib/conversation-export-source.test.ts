import { describe, expect, it, vi } from "vitest"

import {
  canExportConversationTab,
  exportStatusText,
  loadConversationExportDetail,
  loadUnsentMessages,
  type ExportRuntimeSession,
} from "@/lib/conversation-export-source"
import type { ExportLabels } from "@/lib/export-conversation"
import type {
  DbConversationDetail,
  DbConversationSummary,
  ServerQueuedMessage,
} from "@/lib/types"

const DB_ID = 42
const VIRTUAL_KEY = -7

function makeDetail(title: string): DbConversationDetail {
  return {
    summary: { id: DB_ID, title } as DbConversationDetail["summary"],
    turns: [],
    session_stats: null,
  } as unknown as DbConversationDetail
}

describe("canExportConversationTab", () => {
  it("草稿新建的会话落库后（标签挂在虚拟 key 下）可以导出", () => {
    expect(
      canExportConversationTab({
        conversationId: DB_ID,
        runtimeConversationId: VIRTUAL_KEY,
      })
    ).toBe(true)
  })

  it("还没落库的草稿不能导出", () => {
    expect(
      canExportConversationTab({ runtimeConversationId: VIRTUAL_KEY })
    ).toBe(false)
    expect(canExportConversationTab(null)).toBe(false)
  })
})

describe("loadConversationExportDetail", () => {
  it("虚拟 key 的会话从服务端按正式会话号整份取", async () => {
    const sessions = new Map<number, ExportRuntimeSession>([
      [VIRTUAL_KEY, { detail: makeDetail("stale"), dbConversationId: DB_ID }],
    ])
    const full = makeDetail("full")
    const fetchDetail = vi.fn().mockResolvedValue(full)
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID, runtimeConversationId: VIRTUAL_KEY },
      (key) => sessions.get(key),
      fetchDetail
    )
    expect(fetchDetail).toHaveBeenCalledWith(DB_ID, { imagesByRef: false })
    expect(result).toBe(full)
  })

  it("运行时没有 detail 时也去服务端取，不返回空", async () => {
    const full = makeDetail("full")
    const fetchDetail = vi.fn().mockResolvedValue(full)
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      () => null,
      fetchDetail
    )
    expect(fetchDetail).toHaveBeenCalledWith(DB_ID, { imagesByRef: false })
    expect(result).toBe(full)
  })

  it("按正式会话号挂着完整 detail 时直接用本地那份", async () => {
    const local = makeDetail("local")
    const fetchDetail = vi.fn()
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      (key) => (key === DB_ID ? { detail: local } : null),
      fetchDetail
    )
    expect(fetchDetail).not.toHaveBeenCalled()
    expect(result).toBe(local)
  })

  it("本地是中间开始的窗口时整份重取", async () => {
    const windowed = {
      ...makeDetail("window"),
      turns_offset: 10,
      turns_total: 20,
      prefix_hash: "abc",
    } as unknown as DbConversationDetail
    const full = makeDetail("full")
    const fetchDetail = vi.fn().mockResolvedValue(full)
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      () => ({ detail: windowed }),
      fetchDetail
    )
    expect(fetchDetail).toHaveBeenCalledWith(DB_ID, { imagesByRef: false })
    expect(result).toBe(full)
  })
})

describe("loadConversationExportDetail：打开会话后又聊过", () => {
  it("本地 detail 完整但这次打开后有新完成的轮次时，从服务端整份取", async () => {
    const local = makeDetail("local")
    const full = makeDetail("full")
    const fetchDetail = vi.fn().mockResolvedValue(full)
    const session = {
      detail: local,
      localTurns: [{ id: "t-new" }],
      backgroundTurns: [],
    } as unknown as ExportRuntimeSession
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      (key) => (key === DB_ID ? session : null),
      fetchDetail
    )
    expect(fetchDetail).toHaveBeenCalledWith(DB_ID, { imagesByRef: false })
    expect(result).toBe(full)
  })

  it("后台活动叠加层里有新轮次时，也从服务端整份取", async () => {
    const local = makeDetail("local")
    const full = makeDetail("full")
    const fetchDetail = vi.fn().mockResolvedValue(full)
    const session = {
      detail: local,
      localTurns: [],
      backgroundTurns: [{ turn: { id: "bg-1" } }],
    } as unknown as ExportRuntimeSession
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      () => session,
      fetchDetail
    )
    expect(fetchDetail).toHaveBeenCalledWith(DB_ID, { imagesByRef: false })
    expect(result).toBe(full)
  })

  it("没有新轮次时仍用本地那份", async () => {
    const local = makeDetail("local")
    const fetchDetail = vi.fn()
    const result = await loadConversationExportDetail(
      { conversationId: DB_ID },
      () => ({ detail: local, localTurns: [], backgroundTurns: [] }),
      fetchDetail
    )
    expect(fetchDetail).not.toHaveBeenCalled()
    expect(result).toBe(local)
  })
})

// 第一句没发出去的会话（#3212）：导出的状态照侧栏写，排队区里没发出的话要带上。
describe("exportStatusText", () => {
  const labels = {
    statusLabels: { cancelled: "已取消", completed: "已完成" },
    sidebarStatusLabels: {
      statusCancelledBadge: "本轮未完成",
      statusInterruptedBadge: "被打断",
      statusTaskDeletedBadge: "任务已删除",
    },
  } as unknown as ExportLabels

  function summary(
    patch: Partial<DbConversationSummary>
  ): DbConversationSummary {
    return {
      id: DB_ID,
      status: "cancelled",
      interrupted_at: null,
      task_canceled: false,
      task_deleted: false,
      ...patch,
    } as DbConversationSummary
  }

  it("没被打断、也不是取消了的任务的 cancelled 写「本轮未完成」", () => {
    expect(exportStatusText(summary({}), labels, false)).toBe("本轮未完成")
  })

  it("被打断的写「被打断」，取消了的任务写「已取消」", () => {
    expect(
      exportStatusText(
        summary({ interrupted_at: "2026-12-01T00:00:00Z" }),
        labels,
        false
      )
    ).toBe("被打断")
    expect(exportStatusText(summary({}), labels, true)).toBe("已取消")
  })

  it("别的状态照旧用状态标签", () => {
    expect(
      exportStatusText(summary({ status: "completed" }), labels, false)
    ).toBe("已完成")
  })
})

describe("loadUnsentMessages", () => {
  function item(patch: Partial<ServerQueuedMessage>): ServerQueuedMessage {
    return {
      id: "q1",
      conversationId: DB_ID,
      blocks: [{ type: "text", text: "第一句：请只回复 OK" }],
      modeId: null,
      status: "failed",
      failureKind: "send_failed",
      failureMessage: "不确定发出去没有",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      ...patch,
    }
  }

  it("发送失败的和还在排队的都带上，已发出的不带", async () => {
    const listQueue = vi.fn().mockResolvedValue([
      item({}),
      item({
        id: "q2",
        status: "queued",
        failureKind: null,
        failureMessage: null,
        blocks: [{ type: "text", text: "第二句" }],
      }),
      item({ id: "q3", status: "sent", failureMessage: null }),
    ])
    const result = await loadUnsentMessages(DB_ID, listQueue)
    expect(listQueue).toHaveBeenCalledWith(DB_ID)
    expect(result).toEqual([
      { text: "第一句：请只回复 OK", failureMessage: "不确定发出去没有" },
      { text: "第二句", failureMessage: null },
    ])
  })

  it("排队区取不到时返回空，不让导出失败", async () => {
    const listQueue = vi.fn().mockRejectedValue(new Error("offline"))
    await expect(loadUnsentMessages(DB_ID, listQueue)).resolves.toEqual([])
  })
})
