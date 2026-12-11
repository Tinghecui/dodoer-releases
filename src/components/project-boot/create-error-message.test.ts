import { describe, expect, it } from "vitest"
import { createTranslator } from "next-intl"
import zhMessages from "@/i18n/messages/zh-CN.json"
import { projectCreateErrorMessage } from "./create-error-message"

const t = createTranslator({
  locale: "zh-CN",
  messages: zhMessages,
  namespace: "ProjectBoot",
}) as unknown as Parameters<typeof projectCreateErrorMessage>[1]

describe("projectCreateErrorMessage", () => {
  it("保存目录不存在时显示中文说明，不显示「npx 没装」", () => {
    const msg = projectCreateErrorMessage(
      { code: "not_found", message: "Save directory does not exist" },
      t
    )
    expect(msg).toBe("保存目录不存在，请换一个已有的目录")
  })

  it("保存目录没有权限时显示中文说明，不说成「不存在」", () => {
    const msg = projectCreateErrorMessage(
      {
        code: "permission_denied",
        message: "No permission to access the save directory",
      },
      t
    )
    expect(msg).toBe("没有权限访问保存目录，请检查目录权限或换一个目录")
  })

  it("命令行工具缺失时显示中文说明", () => {
    const msg = projectCreateErrorMessage(
      {
        code: "dependency_missing",
        message: "npx is not installed. Please install Node.js first.",
      },
      t
    )
    expect(msg).not.toContain("is not installed")
    expect(msg).toContain("Node.js")
  })

  it("原有的错误码照旧翻译", () => {
    expect(
      projectCreateErrorMessage({ code: "already_exists", message: "x" }, t)
    ).toBe("目标目录已存在")
    expect(
      projectCreateErrorMessage(
        { code: "external_command_failed", message: "x" },
        t
      )
    ).toBe("项目创建命令执行失败。")
  })

  it("网页请求等超时时说明项目可能已经建好，不显示英文原文", () => {
    const msg = projectCreateErrorMessage(new Error("Request timed out"), t)
    expect(msg).not.toContain("Request timed out")
    expect(msg).toContain("侧栏")
  })

  it("桌面远端窗口转发超时（network_error + timed out）也说明项目可能已经建好", () => {
    const msg = projectCreateErrorMessage(
      {
        code: "network_error",
        message: "Remote HTTP request failed",
        detail:
          "error sending request for url (http://127.0.0.1:1/api/create_shadcn_project): operation timed out",
      },
      t
    )
    expect(msg).toBe(
      projectCreateErrorMessage(new Error("Request timed out"), t)
    )
  })

  it("别的网络错误不说成超时", () => {
    const msg = projectCreateErrorMessage(
      {
        code: "network_error",
        message: "Remote HTTP request failed",
        detail: "tcp connect error: Connection refused",
      },
      t
    )
    expect(msg).not.toContain("侧栏")
  })
})
