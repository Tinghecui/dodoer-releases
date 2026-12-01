// 启动页读写服务器列表的两种方式，接口一样（都返回 Promise）：
// - bridgeStore：2026-12-01 起的 Swift 壳，列表存在应用里，经 window.webkit.messageHandlers.coteamShell 读写
//   （格式见 cowork-codeg#1986「已定的决定」第 3 条；服务器网页设置里的「服务器」一节用的是同一个接口）；
// - localStore：没有这个接口时（旧壳），照旧存启动页自己的 localStorage。

import {
  addServer,
  customServerName,
  lastServer,
  loadServers,
  normalizeServerUrl,
  rememberServer,
  removeServer,
  updateServer,
} from "./servers.js"

/** 旧列表已经搬进应用里了（存 localStorage，只搬一次） */
export const MIGRATED_KEY = "coteam.serversMigrated"

/**
 * @typedef {{ url: string, name: string }} Server
 * @typedef {{ servers: Server[], last: string | null }} Snapshot
 * @typedef {{ ok: true, url?: string } | { ok: false, error: string }} Result
 * @typedef {{
 *   list(): Promise<Snapshot>,
 *   add(input: string, name: string): Promise<Result>,
 *   update(url: string, input: string, name: string): Promise<Result>,
 *   remove(url: string): Promise<Result>,
 *   open(url: string): Promise<Result>,
 * }} Store
 */

/**
 * 壳的接口；不在有这个接口的壳里时返回 null。
 * @param {Window} win
 * @returns {{ postMessage(message: object): Promise<any> } | null}
 */
export function shellBridge(win) {
  const w = /** @type {any} */ (win)
  if (w.__CODEG_SHELL_SERVERS__ !== 1) return null
  return w.webkit?.messageHandlers?.coteamShell ?? null
}

/**
 * @param {{ postMessage(message: object): Promise<any> }} bridge
 * @returns {Store}
 */
export function bridgeStore(bridge) {
  return {
    async list() {
      const reply = await bridge.postMessage({ op: "list" })
      return { servers: reply.servers ?? [], last: reply.last ?? null }
    },
    add: (input, name) => bridge.postMessage({ op: "add", url: input, name }),
    update: (url, input, name) =>
      bridge.postMessage({ op: "update", url, newUrl: input, name }),
    remove: (url) => bridge.postMessage({ op: "remove", url }),
    // 壳收到以后记下这台、把整个页面切过去
    open: (url) => bridge.postMessage({ op: "open", url }),
  }
}

/**
 * 升级到存在应用里的列表以后第一次打开启动页：把 localStorage 里旧的列表交给应用，只做一次。
 * 返回有没有搬（搬了的话启动页接着打开上次那台，和升级前一样）。
 * @param {{ postMessage(message: object): Promise<any> }} bridge
 * @param {Storage} storage
 */
export async function migrateToBridge(bridge, storage) {
  if (storage.getItem(MIGRATED_KEY) !== null) return false
  const servers = loadServers(storage)
  if (servers.length > 0) {
    /** @type {Record<string, string>} */
    const names = {}
    for (const url of servers) {
      const name = customServerName(storage, url)
      if (name !== null) names[url] = name
    }
    await bridge.postMessage({
      op: "import",
      servers,
      names,
      last: lastServer(storage),
    })
  }
  storage.setItem(MIGRATED_KEY, "1")
  return servers.length > 0
}

/**
 * @param {Window} win
 * @returns {Store}
 */
export function localStore(win) {
  const storage = win.localStorage
  return {
    async list() {
      return {
        servers: loadServers(storage).map((url) => ({
          url,
          name: customServerName(storage, url) ?? "",
        })),
        last: lastServer(storage),
      }
    },
    async add(input, name) {
      const url = normalizeServerUrl(input)
      if (url === null) return { ok: false, error: "invalid" }
      if (loadServers(storage).includes(url)) {
        return { ok: false, error: "duplicate" }
      }
      addServer(storage, url, name)
      return { ok: true, url }
    },
    async update(url, input, name) {
      const result = updateServer(storage, url, input, name)
      return "error" in result
        ? { ok: false, error: result.error }
        : { ok: true, url: result.url }
    },
    async remove(url) {
      removeServer(storage, url)
      return { ok: true }
    },
    async open(url) {
      rememberServer(storage, url)
      win.location.assign(url)
      return { ok: true }
    },
  }
}
