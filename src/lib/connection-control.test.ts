import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { canControlConnection } from "@/lib/connection-control"

// #2101：权限按人不按标签页。恢复按钮、停后台任务、目标控制、关远程控制，本人的
// 任何界面（刷新后、另一个标签页、手机、同一窗口里的画布卡片）都能用；只有委托
// 子会话（代理管它的生命）不行。
describe("canControlConnection", () => {
  it("lets the surface that spawned the agent control it", () => {
    expect(
      canControlConnection({
        connectionId: "conn-1",
        isViewer: false,
        isDelegationChild: false,
      })
    ).toBe(true)
  })

  it("lets a surface that attached to another window's process control it too", () => {
    expect(
      canControlConnection({
        connectionId: "conn-1",
        isViewer: true,
        isDelegationChild: false,
      })
    ).toBe(true)
  })

  it("keeps a delegation child read-only", () => {
    expect(
      canControlConnection({
        connectionId: "child-1",
        isViewer: true,
        isDelegationChild: true,
      })
    ).toBe(false)
  })

  it("has nothing to control without a connection", () => {
    expect(
      canControlConnection({
        connectionId: null,
        isViewer: false,
        isDelegationChild: false,
      })
    ).toBe(false)
  })
})

// The panels' gates are wired through the rule above, not through `isViewer`.
// Rendering the whole conversation panel takes most of the app, so these read
// the source, like the panel's other wiring guards.
describe("conversation surfaces gate their controls on the person, not the tab", () => {
  const panel = readFileSync(
    join(
      __dirname,
      "..",
      "components",
      "conversations",
      "conversation-detail-panel.tsx"
    ),
    "utf8"
  )
  const canvas = readFileSync(
    join(
      __dirname,
      "..",
      "components",
      "canvas",
      "canvas-conversation-surface.tsx"
    ),
    "utf8"
  )

  it("offers recovery, stopping background work and goal control to any surface of this user", () => {
    expect(panel).toContain(
      "const canRecoverSession = canControlConnection(conn)"
    )
    expect(panel).toContain(
      "const canStopAsyncTask = canControlConnection(conn)"
    )
    expect(panel).toContain(
      "const goalControlAllowed = canControlConnection(conn)"
    )
    const at = panel.indexOf("const goalControlValue = useMemo")
    const goal = panel.slice(at, panel.indexOf("}, [", at))
    expect(goal).toContain("goalControlAllowed &&")
    expect(goal).not.toContain("isViewer")
  })

  it("lets any surface of this user turn Remote Control off", () => {
    for (const source of [panel, canvas]) {
      const at = source.indexOf("onRemoteControlOff={")
      expect(at).toBeGreaterThan(-1)
      const block = source.slice(at, at + 200)
      expect(block).toContain("canControlConnection(conn)")
      expect(block).not.toContain("isViewer")
    }
  })

  it("shows the queue's retry notice in any surface of this user", () => {
    const at = panel.indexOf("sessionLostNeedsNotice(sessionLost, autoResend)")
    expect(at).toBeGreaterThan(-1)
    expect(panel.slice(at, at + 120)).not.toContain("isViewerRef")
  })
})
