// coteam iOS 壳的启动页，样子照桌面版的开始页：列出已保存的服务器（名字 + 地址 + 「打开」），
// 「添加或管理服务器」里新建、改名字和地址、删除。
//
// 列表存在哪见 store.js。2026-12-01 起的 Swift 壳把列表存在应用里，启动时自己直接打开上次那台，
// 启动页只在第一次用、打开的服务器连不上（地址带 ?unreachable=）、从网页回来换服务器时出现；
// 升级后第一次到这里时把 localStorage 里的旧列表交给应用，再打开上次那台（和升级前一样）。
// 旧壳没有这个接口：照旧存 localStorage，应用每次启动后第一次到启动页时直接打开上次的服务器。

import { serverToAutoOpen } from "./servers.js"
import {
  bridgeStore,
  localStore,
  migrateToBridge,
  shellBridge,
} from "./store.js"

/** @type {Record<string, string>} */
const ERRORS = {
  invalid: "地址不对，请输入服务器地址，例如 team.example.com",
  duplicate: "列表里已经有这个地址了",
  notFound: "这台服务器已经不在列表里了",
  current: "正在用的服务器不能删除",
}

/**
 * 列表里显示的名字：起了名字用名字，没起的用主机名（带端口）。
 * @param {import("./store.js").Server | undefined} server
 * @param {string} url
 */
export function displayName(server, url) {
  if (server && server.name.trim() !== "") return server.name
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/**
 * 在启动页上挂好界面。返回自动打开了的服务器地址，没打开返回 null。
 * @param {Window} win
 * @returns {Promise<string | null>}
 */
export async function start(win) {
  const doc = win.document
  const bridge = shellBridge(win)
  const store = bridge ? bridgeStore(bridge) : localStore(win)
  /** @param {string} id */
  const el = (id) => /** @type {HTMLElement} */ (doc.getElementById(id))

  const opening = el("opening")
  const picker = el("picker")
  const manager = el("manager")
  const unreachable = el("unreachable")
  const list = /** @type {HTMLUListElement} */ (el("servers"))
  const empty = el("empty")
  const manageList = /** @type {HTMLUListElement} */ (el("manage-list"))
  const form = /** @type {HTMLFormElement} */ (el("server-form"))
  const nameInput = /** @type {HTMLInputElement} */ (el("server-name"))
  const addressInput = /** @type {HTMLInputElement} */ (el("address"))
  const error = el("error")
  const deleteButton = el("delete-server")

  /** 最近一次读到的列表 */
  let state = /** @type {import("./store.js").Snapshot} */ ({
    servers: [],
    last: null,
  })
  /** 表单在改哪一个；null 是新建 */
  let editing = /** @type {string | null} */ (null)

  /** @param {string} url */
  const nameOf = (url) =>
    displayName(
      state.servers.find((s) => s.url === url),
      url
    )

  async function refresh() {
    state = await store.list()
  }

  /** @param {"opening" | "picker" | "manager"} view */
  function show(view) {
    opening.hidden = view !== "opening"
    picker.hidden = view !== "picker"
    manager.hidden = view !== "manager"
  }

  /** @param {string} url */
  async function open(url) {
    const result = await store.open(url)
    // 打开不了（列表在别处被改过）：留在启动页，重新列一遍
    if (!result.ok) await showPicker()
  }

  /**
   * 一行：名字（上次打开的带标记）和地址，右边一个按钮。
   * @param {string} url
   * @param {string} label
   * @param {string} className
   * @param {() => void} onClick
   */
  function row(url, label, className, onClick) {
    const item = doc.createElement("li")
    const info = doc.createElement("div")
    info.className = "info"
    const name = doc.createElement("div")
    name.className = "name"
    name.textContent = nameOf(url)
    if (url === state.last) {
      const badge = doc.createElement("span")
      badge.className = "badge"
      badge.textContent = "上次打开"
      name.append(badge)
    }
    // 显示完整地址（带协议）：同一主机的 http 和 https 是两个服务器，要分得清
    const address = doc.createElement("div")
    address.className = "url"
    address.textContent = url
    info.append(name, address)
    const button = doc.createElement("button")
    button.type = "button"
    button.className = `btn ${className}`
    button.dataset.url = url
    button.textContent = label
    button.setAttribute("aria-label", `${label} ${nameOf(url)}`)
    button.addEventListener("click", onClick)
    item.append(info, button)
    return item
  }

  function renderPicker() {
    const urls = state.servers.map((s) => s.url)
    empty.hidden = urls.length > 0
    list.hidden = urls.length === 0
    list.replaceChildren(
      ...urls.map((url) => row(url, "打开", "open", () => void open(url)))
    )
  }

  function renderManager() {
    const urls = state.servers.map((s) => s.url)
    manageList.hidden = urls.length === 0
    manageList.replaceChildren(
      ...urls.map((url) => row(url, "编辑", "edit", () => edit(url)))
    )
  }

  /** @param {string | null} url 要改的服务器；null 是新建 */
  function edit(url) {
    editing = url
    nameInput.value =
      url === null ? "" : (state.servers.find((s) => s.url === url)?.name ?? "")
    addressInput.value = url ?? ""
    error.hidden = true
    deleteButton.hidden = url === null
    form.hidden = false
    ;(url === null ? addressInput : nameInput).focus()
  }

  function closeForm() {
    editing = null
    form.hidden = true
    error.hidden = true
  }

  /** @param {string} code */
  function showError(code) {
    error.textContent = ERRORS[code] ?? "没有保存成功，请再试一次"
    error.hidden = false
  }

  async function showPicker() {
    closeForm()
    await refresh()
    renderPicker()
    show("picker")
  }

  async function showManager() {
    await refresh()
    renderManager()
    show("manager")
    // 还没有服务器时直接给出新建的表单
    if (state.servers.length === 0) edit(null)
  }

  el("manage").addEventListener("click", () => void showManager())
  el("manage-done").addEventListener("click", () => {
    unreachable.hidden = true
    void showPicker()
  })
  el("new-server").addEventListener("click", () => edit(null))
  el("cancel-edit").addEventListener("click", closeForm)
  el("choose-other").addEventListener("click", () => void showPicker())

  deleteButton.addEventListener("click", async () => {
    if (editing === null) return
    const url = editing
    if (
      !win.confirm(
        `删除「${nameOf(url)}」？只是从这台手机上去掉，服务器本身不受影响。`
      )
    ) {
      return
    }
    const result = await store.remove(url)
    if (!result.ok) return showError(result.error)
    closeForm()
    await refresh()
    renderManager()
  })

  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    const result =
      editing === null
        ? await store.add(addressInput.value, nameInput.value)
        : await store.update(editing, addressInput.value, nameInput.value)
    if (!result.ok) return showError(result.error)
    closeForm()
    await refresh()
    renderManager()
  })

  /** @param {string} url */
  async function autoOpen(url) {
    // 服务器的网页加载出来之前一直停在这页：只写「正在打开」。
    // 服务器连不上时网页视图停在这里，留一个按钮回到选服务器的界面
    el("opening-text").textContent = `正在打开 ${nameOf(url)}…`
    show("opening")
    await open(url)
    return url
  }

  if (bridge) {
    // 壳打开的那台连不上，被送回这里
    const failed = new URLSearchParams(win.location.search ?? "").get(
      "unreachable"
    )
    const migrated = await migrateToBridge(bridge, win.localStorage)
    await refresh()
    if (failed !== null) {
      unreachable.textContent = failed
        ? `连不上 ${nameOf(failed)}。检查网络和地址，或者换一台服务器。`
        : "连不上服务器。检查网络和地址，或者换一台服务器。"
      unreachable.hidden = false
    } else if (migrated && state.last !== null) {
      return autoOpen(state.last)
    }
  } else {
    const auto = serverToAutoOpen(win.localStorage, win.sessionStorage)
    if (auto !== null) {
      await refresh()
      return autoOpen(auto)
    }
  }
  await showPicker()
  return null
}
