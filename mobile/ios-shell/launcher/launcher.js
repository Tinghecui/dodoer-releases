// coteam iOS 壳的启动页，样子照桌面版的开始页：列出已保存的服务器（名字 + 地址 + 「打开」），
// 「添加或管理服务器」里新建、改名字和地址、删除。点「打开」就在同一个网页视图里打开它，
// 壳的导航规则把它认成「选了这个服务器」。应用每次启动后第一次到启动页时，直接打开上次的服务器。

import {
  addServer,
  customServerName,
  lastServer,
  loadServers,
  normalizeServerUrl,
  rememberServer,
  removeServer,
  serverName,
  serverToAutoOpen,
  updateServer,
} from "./servers.js"

const ERRORS = {
  invalid: "地址不对，请输入服务器地址，例如 team.example.com",
  duplicate: "列表里已经有这个地址了",
}

/**
 * 在启动页上挂好界面。返回打开了的服务器地址（自动打开上次的服务器时），没打开返回 null。
 * @param {Window} win
 * @returns {string | null}
 */
export function start(win) {
  const doc = win.document
  const storage = win.localStorage
  /** @param {string} id */
  const el = (id) => /** @type {HTMLElement} */ (doc.getElementById(id))

  const opening = el("opening")
  const picker = el("picker")
  const manager = el("manager")
  const list = /** @type {HTMLUListElement} */ (el("servers"))
  const empty = el("empty")
  const manageList = /** @type {HTMLUListElement} */ (el("manage-list"))
  const form = /** @type {HTMLFormElement} */ (el("server-form"))
  const nameInput = /** @type {HTMLInputElement} */ (el("server-name"))
  const addressInput = /** @type {HTMLInputElement} */ (el("address"))
  const error = el("error")
  const deleteButton = el("delete-server")

  /** 表单在改哪一个；null 是新建 */
  let editing = /** @type {string | null} */ (null)

  /** @param {"opening" | "picker" | "manager"} view */
  function show(view) {
    opening.hidden = view !== "opening"
    picker.hidden = view !== "picker"
    manager.hidden = view !== "manager"
  }

  /** @param {string} url */
  function open(url) {
    rememberServer(storage, url)
    win.location.assign(url)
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
    name.textContent = serverName(storage, url)
    if (url === lastServer(storage)) {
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
    button.setAttribute("aria-label", `${label} ${serverName(storage, url)}`)
    button.addEventListener("click", onClick)
    item.append(info, button)
    return item
  }

  function renderPicker() {
    const servers = loadServers(storage)
    empty.hidden = servers.length > 0
    list.hidden = servers.length === 0
    list.replaceChildren(
      ...servers.map((url) => row(url, "打开", "open", () => open(url)))
    )
  }

  function renderManager() {
    const servers = loadServers(storage)
    manageList.hidden = servers.length === 0
    manageList.replaceChildren(
      ...servers.map((url) => row(url, "编辑", "edit", () => edit(url)))
    )
  }

  /** @param {string | null} url 要改的服务器；null 是新建 */
  function edit(url) {
    editing = url
    nameInput.value = url === null ? "" : (customServerName(storage, url) ?? "")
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

  function showPicker() {
    closeForm()
    renderPicker()
    show("picker")
  }

  el("manage").addEventListener("click", () => {
    renderManager()
    show("manager")
    // 还没有服务器时直接给出新建的表单
    if (loadServers(storage).length === 0) edit(null)
  })
  el("manage-done").addEventListener("click", showPicker)
  el("new-server").addEventListener("click", () => edit(null))
  el("cancel-edit").addEventListener("click", closeForm)
  el("choose-other").addEventListener("click", showPicker)

  deleteButton.addEventListener("click", () => {
    if (editing === null) return
    const url = editing
    if (
      !win.confirm(
        `删除「${serverName(storage, url)}」？只是从这台手机上去掉，服务器本身不受影响。`
      )
    ) {
      return
    }
    removeServer(storage, url)
    closeForm()
    renderManager()
  })

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    let result
    if (editing === null) {
      const url = normalizeServerUrl(addressInput.value)
      if (url === null) result = { error: /** @type {const} */ ("invalid") }
      else if (loadServers(storage).includes(url)) {
        result = { error: /** @type {const} */ ("duplicate") }
      } else {
        addServer(storage, url, nameInput.value)
        result = { url }
      }
    } else {
      result = updateServer(
        storage,
        editing,
        addressInput.value,
        nameInput.value
      )
    }
    if ("error" in result) {
      error.textContent = ERRORS[result.error]
      error.hidden = false
      return
    }
    closeForm()
    renderManager()
  })

  const auto = serverToAutoOpen(storage, win.sessionStorage)
  if (auto !== null) {
    // 服务器的网页加载出来之前一直停在这页：只写「正在打开」。
    // 服务器连不上时网页视图停在这里，留一个按钮回到选服务器的界面
    el("opening-text").textContent = `正在打开 ${serverName(storage, auto)}…`
    show("opening")
    open(auto)
    return auto
  }
  showPicker()
  return null
}
