import { describe, expect, it } from "vitest"

import { webServerStartErrorMessage } from "./start-error"

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

describe("webServerStartErrorMessage", () => {
  it("maps a backend bind key to its localized text, with the port", () => {
    expect(
      webServerStartErrorMessage({ message: "web_server.port_in_use" }, t, 3080)
    ).toBe('errors.portInUse:{"port":3080}')
  })

  it("passes an unknown message through, and falls back when there is none", () => {
    expect(webServerStartErrorMessage({ message: "boom" }, t, 1)).toBe("boom")
    expect(webServerStartErrorMessage(new Error(""), t, 1)).toBe("startFailed")
    expect(webServerStartErrorMessage(null, t, 1)).toBe("startFailed")
  })

  // #2936：守护进程跑在子进程时，后端回的是固定 key，不能把英文原句给用户看
  it("maps the in-process daemon requirement to its localized text", () => {
    expect(
      webServerStartErrorMessage(
        { message: "web_server.needs_in_process_daemon" },
        t,
        3080
      )
    ).toBe('errors.needsInProcessDaemon:{"port":3080}')
  })
})
