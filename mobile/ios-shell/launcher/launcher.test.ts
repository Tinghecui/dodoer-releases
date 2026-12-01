import { readFileSync } from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { start } from "./launcher.js"
import { MIGRATED_KEY } from "./store.js"
import {
  AUTO_OPENED_KEY,
  addServer,
  customServerName,
  lastServer,
  loadServers,
  normalizeServerUrl,
  rememberServer,
  removeServer,
  serverName,
  serverToAutoOpen,
  setServerName,
  updateServer,
} from "./servers.js"

const html = readFileSync(path.join(__dirname, "index.html"), "utf8")

describe("地址规则 normalizeServerUrl", () => {
  it("写了协议的原样保留，去掉末尾斜杠", () => {
    expect(normalizeServerUrl("https://team.example.com/")).toBe(
      "https://team.example.com"
    )
    expect(normalizeServerUrl("http://team.example.com")).toBe(
      "http://team.example.com"
    )
    expect(normalizeServerUrl("  HTTPS://Team.Example.com//  ")).toBe(
      "https://team.example.com"
    )
  })

  it("没写协议的域名补 https", () => {
    expect(normalizeServerUrl("team.example.com")).toBe(
      "https://team.example.com"
    )
    expect(normalizeServerUrl("team.example.com:8443")).toBe(
      "https://team.example.com:8443"
    )
  })

  it("没写协议的 IP 补 http", () => {
    expect(normalizeServerUrl("192.0.2.10:3080")).toBe("http://192.0.2.10:3080")
    expect(normalizeServerUrl("192.0.2.10")).toBe("http://192.0.2.10")
    expect(normalizeServerUrl("[2001:db8::1]:3080")).toBe(
      "http://[2001:db8::1]:3080"
    )
  })

  it("没写协议的本地名字补 http", () => {
    expect(normalizeServerUrl("localhost:3080")).toBe("http://localhost:3080")
    expect(normalizeServerUrl("devbox")).toBe("http://devbox")
    expect(normalizeServerUrl("devbox.local:3080/")).toBe(
      "http://devbox.local:3080"
    )
  })

  it("带路径的保留路径，去掉末尾斜杠", () => {
    expect(normalizeServerUrl("team.example.com/coteam/")).toBe(
      "https://team.example.com/coteam"
    )
    expect(normalizeServerUrl("http://192.0.2.10:3080/a/b///")).toBe(
      "http://192.0.2.10:3080/a/b"
    )
  })

  it("空的、别的协议、解析不了的返回 null", () => {
    expect(normalizeServerUrl("")).toBeNull()
    expect(normalizeServerUrl("   ")).toBeNull()
    expect(normalizeServerUrl("ftp://files.example.com")).toBeNull()
    expect(normalizeServerUrl("/only/path")).toBeNull()
    expect(normalizeServerUrl("https://")).toBeNull()
  })
})

describe("服务器列表的存储", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it("添加、去重、删除；删掉上次打开的那个也一起忘掉", () => {
    expect(addServer(localStorage, "team.example.com/")).toBe(
      "https://team.example.com"
    )
    expect(addServer(localStorage, "https://team.example.com")).toBe(
      "https://team.example.com"
    )
    expect(addServer(localStorage, "devbox:3080")).toBe("http://devbox:3080")
    expect(addServer(localStorage, "ftp://x.example.com")).toBeNull()
    expect(loadServers(localStorage)).toEqual([
      "https://team.example.com",
      "http://devbox:3080",
    ])
    rememberServer(localStorage, "http://devbox:3080")
    expect(lastServer(localStorage)).toBe("http://devbox:3080")
    removeServer(localStorage, "http://devbox:3080")
    expect(loadServers(localStorage)).toEqual(["https://team.example.com"])
    expect(lastServer(localStorage)).toBeNull()
  })

  it("存的数据坏了当成空列表", () => {
    localStorage.setItem("coteam.servers", "{not json")
    expect(loadServers(localStorage)).toEqual([])
  })

  it("只在这次启动第一次到启动页时自动打开上次的服务器", () => {
    addServer(localStorage, "team.example.com")
    rememberServer(localStorage, "https://team.example.com")
    expect(serverToAutoOpen(localStorage, sessionStorage)).toBe(
      "https://team.example.com"
    )
    // 切换服务器回到启动页：同一个会话里不再自动打开
    expect(serverToAutoOpen(localStorage, sessionStorage)).toBeNull()
    // 应用重新启动（sessionStorage 清空）又会打开
    sessionStorage.clear()
    expect(serverToAutoOpen(localStorage, sessionStorage)).toBe(
      "https://team.example.com"
    )
  })
})

describe("服务器的名字和修改", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it("没起名字显示主机名（带端口），起了显示名字；删服务器名字也去掉", () => {
    const url = addServer(localStorage, "team.example.com:8443") as string
    expect(serverName(localStorage, url)).toBe("team.example.com:8443")
    expect(customServerName(localStorage, url)).toBeNull()
    setServerName(localStorage, url, "  公司  ")
    expect(serverName(localStorage, url)).toBe("公司")
    setServerName(localStorage, url, "")
    expect(customServerName(localStorage, url)).toBeNull()
    addServer(localStorage, "devbox:3080", "家里")
    expect(serverName(localStorage, "http://devbox:3080")).toBe("家里")
    removeServer(localStorage, "http://devbox:3080")
    expect(customServerName(localStorage, "http://devbox:3080")).toBeNull()
  })

  it("改地址：位置不变，名字和「上次打开」跟着走；重复、不对的地址不改", () => {
    addServer(localStorage, "a.example.com")
    addServer(localStorage, "b.example.com", "B")
    rememberServer(localStorage, "https://b.example.com")
    expect(
      updateServer(localStorage, "https://b.example.com", "c.example.com", "C")
    ).toEqual({ url: "https://c.example.com" })
    expect(loadServers(localStorage)).toEqual([
      "https://a.example.com",
      "https://c.example.com",
    ])
    expect(serverName(localStorage, "https://c.example.com")).toBe("C")
    expect(customServerName(localStorage, "https://b.example.com")).toBeNull()
    expect(lastServer(localStorage)).toBe("https://c.example.com")
    expect(
      updateServer(localStorage, "https://c.example.com", "a.example.com", "")
    ).toEqual({ error: "duplicate" })
    expect(
      updateServer(localStorage, "https://c.example.com", "ftp://x", "")
    ).toEqual({ error: "invalid" })
    // 只改名字
    expect(
      updateServer(localStorage, "https://a.example.com", "a.example.com", "A")
    ).toEqual({ url: "https://a.example.com" })
    expect(serverName(localStorage, "https://a.example.com")).toBe("A")
  })
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const byId = (id: string) => document.getElementById(id) as HTMLElement

function openButtons() {
  return [...byId("servers").querySelectorAll<HTMLButtonElement>("button")]
}

function editButtons() {
  return [...byId("manage-list").querySelectorAll<HTMLButtonElement>("button")]
}

async function submitForm(address: string, name = "") {
  ;(byId("address") as HTMLInputElement).value = address
  ;(byId("server-name") as HTMLInputElement).value = name
  byId("server-form").dispatchEvent(new Event("submit", { cancelable: true }))
  await flush()
}

async function click(id: string | HTMLElement) {
  ;(typeof id === "string" ? byId(id) : id).click()
  await flush()
}

describe("启动页界面（旧壳，列表存 localStorage）", () => {
  async function mount(confirm = () => true) {
    document.documentElement.innerHTML = html
    const assign = vi.fn()
    const win = {
      document,
      localStorage,
      sessionStorage,
      location: { assign, search: "" },
      confirm: vi.fn(confirm),
    } as unknown as Window
    const opened = await start(win)
    return { assign, opened, win }
  }

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it("没有服务器时显示空状态；在管理里新建以后列出来", async () => {
    const { opened } = await mount()
    expect(opened).toBeNull()
    expect(byId("picker").hidden).toBe(false)
    expect(byId("empty").hidden).toBe(false)
    await click("manage")
    expect(byId("manager").hidden).toBe(false)
    // 一个都没有时直接给出新建表单
    expect(byId("server-form").hidden).toBe(false)
    expect(byId("delete-server").hidden).toBe(true)
    await submitForm("team.example.com/", "公司")
    expect(byId("server-form").hidden).toBe(true)
    expect(editButtons().map((b) => b.dataset.url)).toEqual([
      "https://team.example.com",
    ])
    await click("manage-done")
    expect(byId("picker").hidden).toBe(false)
    expect(byId("empty").hidden).toBe(true)
    expect(openButtons().map((b) => b.dataset.url)).toEqual([
      "https://team.example.com",
    ])
    expect(byId("servers").querySelector(".name")?.textContent).toBe("公司")
  })

  it("地址不对或者重复时提示，不加进列表", async () => {
    addServer(localStorage, "team.example.com")
    await mount()
    await click("manage")
    await click("new-server")
    await submitForm("ftp://files.example.com")
    expect(byId("error").hidden).toBe(false)
    expect(byId("error").textContent).not.toBe("")
    await submitForm("https://team.example.com/", "另一个名字")
    expect(byId("error").hidden).toBe(false)
    expect(loadServers(localStorage)).toEqual(["https://team.example.com"])
    expect(
      customServerName(localStorage, "https://team.example.com")
    ).toBeNull()
  })

  it("点「打开」：记住它，并在同一个网页视图里打开它", async () => {
    addServer(localStorage, "team.example.com")
    addServer(localStorage, "devbox:3080")
    const { assign } = await mount()
    await click(openButtons()[1])
    expect(assign).toHaveBeenCalledWith("http://devbox:3080")
    expect(lastServer(localStorage)).toBe("http://devbox:3080")
  })

  it("编辑：改名字和地址；删除要确认，取消确认就不删", async () => {
    addServer(localStorage, "team.example.com")
    addServer(localStorage, "devbox:3080")
    let answer = false
    const { win } = await mount(() => answer)
    await click("manage")
    await click(editButtons()[0])
    expect((byId("address") as HTMLInputElement).value).toBe(
      "https://team.example.com"
    )
    await submitForm("team2.example.com", "公司")
    expect(loadServers(localStorage)).toEqual([
      "https://team2.example.com",
      "http://devbox:3080",
    ])
    await click(editButtons()[1])
    await click("delete-server")
    expect(win.confirm).toHaveBeenCalled()
    expect(loadServers(localStorage)).toHaveLength(2)
    answer = true
    await click("delete-server")
    expect(loadServers(localStorage)).toEqual(["https://team2.example.com"])
    expect(byId("server-form").hidden).toBe(true)
  })

  it("同一主机的 http 和 https 两个服务器在列表里分得清", async () => {
    addServer(localStorage, "http://team.example.com/coteam")
    addServer(localStorage, "https://team.example.com/coteam")
    await mount()
    const urls = [...byId("servers").querySelectorAll(".url")].map(
      (u) => u.textContent
    )
    expect(urls).toEqual([
      "http://team.example.com/coteam",
      "https://team.example.com/coteam",
    ])
    expect(new Set(openButtons().map((b) => b.dataset.url)).size).toBe(2)
  })

  it("应用再次启动时直接打开上次的服务器，网页出来之前只显示「正在打开」", async () => {
    addServer(localStorage, "team.example.com", "公司")
    rememberServer(localStorage, "https://team.example.com")
    const { assign, opened } = await mount()
    expect(opened).toBe("https://team.example.com")
    expect(assign).toHaveBeenCalledWith("https://team.example.com")
    expect(byId("opening").hidden).toBe(false)
    expect(byId("opening-text").textContent).toContain("公司")
    expect(byId("picker").hidden).toBe(true)
    expect(byId("manager").hidden).toBe(true)
  })

  it("自动打开时服务器连不上：点「换一个服务器」回到列表", async () => {
    addServer(localStorage, "team.example.com")
    addServer(localStorage, "second.example.net")
    rememberServer(localStorage, "https://team.example.com")
    const { assign } = await mount()
    await click("choose-other")
    expect(byId("opening").hidden).toBe(true)
    expect(byId("picker").hidden).toBe(false)
    await click(openButtons()[1])
    expect(assign).toHaveBeenLastCalledWith("https://second.example.net")
  })

  it("从服务器回到启动页时留在启动页，上次打开的那个有标记", async () => {
    addServer(localStorage, "team.example.com")
    addServer(localStorage, "second.example.net")
    rememberServer(localStorage, "https://team.example.com")
    sessionStorage.setItem(AUTO_OPENED_KEY, "1")
    const { assign, opened } = await mount()
    expect(opened).toBeNull()
    expect(assign).not.toHaveBeenCalled()
    const rows = [...byId("servers").querySelectorAll("li")]
    expect(rows[0].querySelector(".badge")).not.toBeNull()
    expect(rows[1].querySelector(".badge")).toBeNull()
  })
})

/** 照 Swift 壳 ShellBridge 的行为做的假接口（列表在内存里） */
function fakeShell() {
  const servers: { url: string; name: string }[] = []
  let last: string | null = null
  let current: string | null = null
  const calls: Record<string, unknown>[] = []
  const postMessage = vi.fn(async (msg: Record<string, unknown>) => {
    calls.push(msg)
    const url = String(msg.url ?? "")
    switch (msg.op) {
      case "list":
        return { servers: servers.map((s) => ({ ...s })), current, last }
      case "add": {
        const u = normalizeServerUrl(url)
        if (u === null) return { ok: false, error: "invalid" }
        if (servers.some((s) => s.url === u)) {
          return { ok: false, error: "duplicate" }
        }
        servers.push({ url: u, name: String(msg.name).trim() })
        return { ok: true, url: u }
      }
      case "update": {
        const s = servers.find((x) => x.url === url)
        if (!s) return { ok: false, error: "notFound" }
        const u = normalizeServerUrl(String(msg.newUrl))
        if (u === null) return { ok: false, error: "invalid" }
        s.url = u
        s.name = String(msg.name).trim()
        return { ok: true, url: u }
      }
      case "remove": {
        if (url === current) return { ok: false, error: "current" }
        servers.splice(
          servers.findIndex((s) => s.url === url),
          1
        )
        return { ok: true }
      }
      case "open":
        last = url
        current = url
        return { ok: true }
      case "import": {
        const names = msg.names as Record<string, string>
        for (const u of msg.servers as string[]) {
          servers.push({ url: u, name: names[u] ?? "" })
        }
        last ??= (msg.last as string | null) ?? null
        return { ok: true }
      }
    }
    throw new Error("unknown op")
  })
  return {
    servers,
    calls,
    setCurrent: (url: string | null) => (current = url),
    handler: { postMessage },
  }
}

describe("启动页界面（Swift 壳，列表存在应用里）", () => {
  async function mount(
    shell: ReturnType<typeof fakeShell>,
    search = "",
    confirm = () => true
  ) {
    document.documentElement.innerHTML = html
    const assign = vi.fn()
    const win = {
      document,
      localStorage,
      sessionStorage,
      location: { assign, search },
      confirm: vi.fn(confirm),
      __CODEG_SHELL_SERVERS__: 1,
      webkit: { messageHandlers: { coteamShell: shell.handler } },
    } as unknown as Window
    const opened = await start(win)
    return { assign, opened }
  }

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it("升级后第一次：把 localStorage 里的旧列表交给应用，再打开上次那台；只搬一次", async () => {
    addServer(localStorage, "team.example.com", "公司")
    addServer(localStorage, "devbox:3080")
    rememberServer(localStorage, "http://devbox:3080")
    const shell = fakeShell()
    const { assign, opened } = await mount(shell)
    expect(shell.calls[0]).toEqual({
      op: "import",
      servers: ["https://team.example.com", "http://devbox:3080"],
      names: { "https://team.example.com": "公司" },
      last: "http://devbox:3080",
    })
    expect(opened).toBe("http://devbox:3080")
    expect(shell.calls[shell.calls.length - 1]).toEqual({
      op: "open",
      url: "http://devbox:3080",
    })
    // 页面由壳切过去，启动页不自己跳
    expect(assign).not.toHaveBeenCalled()
    expect(localStorage.getItem(MIGRATED_KEY)).toBe("1")

    // 再到启动页（从网页回来换服务器）：不再搬、不自动打开
    shell.calls.length = 0
    const again = await mount(shell)
    expect(again.opened).toBeNull()
    expect(shell.calls.map((c) => c.op)).toEqual(["list", "list"])
    expect(byId("picker").hidden).toBe(false)
    expect(openButtons().map((b) => b.dataset.url)).toEqual([
      "https://team.example.com",
      "http://devbox:3080",
    ])
  })

  it("第一次用（没有旧列表）：留在启动页，添加以后点「打开」交给壳", async () => {
    const shell = fakeShell()
    const { opened } = await mount(shell)
    expect(opened).toBeNull()
    expect(shell.calls.some((c) => c.op === "import")).toBe(false)
    expect(byId("empty").hidden).toBe(false)
    await click("manage")
    await submitForm("team.example.com", "公司")
    expect(shell.servers).toEqual([
      { url: "https://team.example.com", name: "公司" },
    ])
    await submitForm("ftp://x.example.com")
    // 表单已经关了，再提交是新建
    expect(byId("error").textContent).toContain("地址不对")
    await click("manage-done")
    await click(openButtons()[0])
    expect(shell.calls[shell.calls.length - 1]).toEqual({
      op: "open",
      url: "https://team.example.com",
    })
  })

  it("壳打开的服务器连不上：显示连不上哪台，留在列表上", async () => {
    const shell = fakeShell()
    shell.servers.push({ url: "https://team.example.com", name: "公司" })
    localStorage.setItem(MIGRATED_KEY, "1")
    const { opened } = await mount(
      shell,
      "?unreachable=https%3A%2F%2Fteam.example.com"
    )
    expect(opened).toBeNull()
    expect(byId("unreachable").hidden).toBe(false)
    expect(byId("unreachable").textContent).toContain("连不上 公司")
    expect(byId("picker").hidden).toBe(false)
  })

  it("壳不让删（比如正在用的那台）时显示原因", async () => {
    const shell = fakeShell()
    shell.servers.push({ url: "https://team.example.com", name: "" })
    shell.setCurrent("https://team.example.com")
    localStorage.setItem(MIGRATED_KEY, "1")
    await mount(shell)
    await click("manage")
    await click(editButtons()[0])
    await click("delete-server")
    expect(byId("error").hidden).toBe(false)
    expect(byId("error").textContent).toContain("正在用")
    expect(shell.servers).toHaveLength(1)
  })
})

describe("启动页文件", () => {
  it("页面入口不写内联脚本（CSP 是 default-src 'self'）", () => {
    expect(html).toMatch(/<script type="module" src="main\.js"><\/script>/)
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
  })

  it("输入框字号不小于 16px（小了 iOS 会把整页放大）", () => {
    expect(html).toMatch(/input \{[^}]*font-size: 16px/)
  })
})
