import { describe, expect, it } from "vitest"

import {
  hasServerSettings,
  scopeBadgeKind,
  settingsTargetFor,
} from "./settings-scope"

const remote = { name: "Cowork", base_url: "https://ws.example" }

describe("settingsTargetFor", () => {
  it("names the server a remote window is bound to, whatever the app is", () => {
    for (const mode of ["child", "embedded", "client"] as const) {
      expect(settingsTargetFor("tauri", { mode }, remote)).toEqual({
        kind: "remote",
        serverName: "Cowork",
        serverUrl: "https://ws.example",
      })
    }
  })

  it("tells the local daemon setups apart", () => {
    expect(settingsTargetFor("tauri", { mode: "child" }, null).kind).toBe(
      "child"
    )
    expect(settingsTargetFor("tauri", { mode: "client" }, null).kind).toBe(
      "client"
    )
    expect(settingsTargetFor("tauri", { mode: "embedded" }, null).kind).toBe(
      "embedded"
    )
    // An app from before the split announces nothing: it is embedded.
    expect(settingsTargetFor("tauri", null, null).kind).toBe("embedded")
  })

  it("is the page's own server in a browser", () => {
    expect(settingsTargetFor("web", null, null).kind).toBe("web")
  })
})

describe("hasServerSettings", () => {
  it("is false only for the app's own window without a local daemon", () => {
    expect(
      hasServerSettings(settingsTargetFor("tauri", { mode: "client" }, null))
    ).toBe(false)
    expect(
      hasServerSettings(settingsTargetFor("tauri", { mode: "client" }, remote))
    ).toBe(true)
    expect(hasServerSettings(settingsTargetFor("web", null, null))).toBe(true)
  })
})

describe("scopeBadgeKind", () => {
  const remoteTarget = settingsTargetFor("tauri", { mode: "child" }, remote)
  const child = settingsTargetFor("tauri", { mode: "child" }, null)
  const embedded = settingsTargetFor("tauri", { mode: "embedded" }, null)

  it("远端窗口里的界面语言标成本机和远端各存一份", () => {
    expect(scopeBadgeKind(remoteTarget, "app-everywhere")).toBe("app-server")
    expect(scopeBadgeKind(child, "app-everywhere")).toBe("both")
    expect(scopeBadgeKind(embedded, "app-everywhere")).toBe("hidden")
    expect(
      scopeBadgeKind(settingsTargetFor("web", null, null), "app-everywhere")
    ).toBe("server")
  })

  it("代理这类设置在远端窗口里只标服务器", () => {
    expect(scopeBadgeKind(remoteTarget, "both")).toBe("server")
    expect(scopeBadgeKind(child, "both")).toBe("both")
    expect(scopeBadgeKind(remoteTarget, "server")).toBe("server")
    expect(scopeBadgeKind(embedded, "server")).toBe("hidden")
  })
})
