import { isIosShell } from "@/lib/transport/detect"
import type { FolderDetail } from "@/lib/types"

/**
 * 手机布局：宽度 767px 以下，或者粗指针（手指）且高度 500px 以下——后一条是
 * iPhone 横屏，宽度够了但屏幕很矮，桌面外壳摆不下。有鼠标的矮窗口、平板横屏
 * 仍走桌面布局。`useIsMobile` 用的也是这一条。
 */
export const MOBILE_LAYOUT_QUERY =
  "(max-width: 767px), (pointer: coarse) and (max-height: 500px)"

/** 回不去的时候回到的地方：工作区 */
export const IN_PAGE_HOME_PATH = "/workspace"

/**
 * 现在是不是手机布局（手机宽度，或者在 iOS 壳里）。不是 hook，给
 * `lib/api.ts` 这类非组件代码在点击时判断用（#1332）。
 */
export function isMobileLayout(): boolean {
  if (isIosShell()) return true
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return false
  return window.matchMedia(MOBILE_LAYOUT_QUERY).matches
}

interface InPageRouter {
  push: (path: string) => void
  /** 替换当前这一条历史（#2740）；没给时退回整页替换 */
  replace?: (path: string) => void
  back: () => void
}

let inPageRouter: InPageRouter | null = null

/**
 * 根布局里的组件把 Next 的路由注册进来；`lib/` 里的代码拿不到 `useRouter`。
 * 返回注销函数。
 */
export function setInPageRouter(router: InPageRouter): () => void {
  inPageRouter = router
  return () => {
    if (inPageRouter === router) inPageRouter = null
  }
}

/**
 * 这个标签页里「在当前页打开」过的页面，记的是路径的第一段（`/settings`、
 * `/commit`），可以有好几个。页面要「关掉自己」时靠它认出自己是在当前页打开的，
 * 不看当时的宽度和 `window.opener`：打开以后把浏览器拉宽，或者工作区标签页本身
 * 是别的页面打开的（带 opener），都还是在当前页里，要返回而不是关掉整个标签页。
 * 只记第一段：在设置里切换分区（`/settings/general` → `/settings/appearance`）
 * 还是同一个页面。
 *
 * 放在 sessionStorage 里，在那一页上刷新以后还在；sessionStorage 用不了时退回
 * 内存。离开那个页面时不清（第 3 次返工）：按返回只退回上一个设置分区、用浏览器
 * 后退再前进回到那一页，都还在当前页打开的历史里。只有回到工作区
 * （{@link navigateInPage} 去 `/workspace`）时整个清空，那时往前的历史也没了；
 * 用户直接打开某一页（整页载入）时也整个清空
 * （{@link forgetInPageRecordIfOpenedDirectly}）。被清掉以后用浏览器后退前进
 * 回到当初在当前页打开的那一条历史，靠记在那条历史上的标记补回来
 * （{@link syncInPageHistoryEntry}）。
 * `window.open` 另开的窗口会复制一份 sessionStorage，所以另开那一下把记录先藏起来
 * （{@link withoutInPageRecord}），新窗口复制到的是空的。
 */
const OPENED_IN_PAGE_KEY = "codeg.inPage.openedRoot"
const PENDING_FOLDER_KEY = "codeg.inPage.pendingFolder"

/**
 * 宽屏下工作区另开的新建项目页（#1633）：地址带 `?popup=1` 打开，载入时记进
 * 这个标签页的 sessionStorage、从地址里去掉；刷新还在，回到工作区时清掉。
 * 只看 `window.opener` 认不出来：打开它的工作区关了、句柄还在，或者另开的
 * 设置页里改地址过来的，都带着 opener。
 */
export const PROJECT_BOOT_PATH = "/project-boot"
export const PROJECT_BOOT_POPUP_URL = `${PROJECT_BOOT_PATH}?popup=1`
/** 另开新建项目页用的窗口名，同名的窗口会被复用 */
export const PROJECT_BOOT_WINDOW_NAME = "project-boot"
const PROJECT_BOOT_POPUP_PARAM = "popup"
const PROJECT_BOOT_POPUP_KEY = "codeg.projectBoot.popup"

const memoryStore = new Map<string, string>()

function readStored(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      const value = window.sessionStorage.getItem(key)
      if (value !== null) return value
    }
  } catch {
    // 用不了就看内存
  }
  return memoryStore.get(key) ?? null
}

function writeStored(key: string, value: string | null): void {
  if (value === null) memoryStore.delete(key)
  else memoryStore.set(key, value)
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return
    if (value === null) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, value)
  } catch {
    // 只留在内存里
  }
}

/** 路径的第一段：`/settings/general?x=1` → `/settings`。 */
function rootOf(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] || "/"
  const first = bare.split("/").filter(Boolean)[0]
  return first ? `/${first}` : "/"
}

function readOpenedRoots(): string[] {
  const raw = readStored(OPENED_IN_PAGE_KEY)
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((r): r is string => typeof r === "string")
      : []
  } catch {
    return []
  }
}

function writeOpenedRoots(roots: string[]): void {
  writeStored(OPENED_IN_PAGE_KEY, roots.length ? JSON.stringify(roots) : null)
}

/**
 * 整页跳过去（{@link navigateInPage} 还没注册路由时）之前记下去的是哪一段：
 * 那一下在新页面看来也是「直接打开」，靠它认出来，不把记录当成过期的清掉。
 */
const ASSIGNING_KEY = "codeg.inPage.assigning"

/** 这个页面是怎么载入的（`navigate` / `reload` / `back_forward`），拿不到就是 null。 */
function documentNavigationType(): string | null {
  try {
    if (typeof performance === "undefined") return null
    const entry = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined
    return entry?.type ?? null
  } catch {
    return null
  }
}

/**
 * 页面整页载入时跑一次（#1354 第 2 次返工）：这一页是用户直接打开的（地址栏
 * 输入、点外面的链接，载入方式是 `navigate`），这个文档里就没有在当前页打开
 * 过的历史，标签页之前留下的记录都是过期的，清掉。不然之前在当前页打开过
 * 提交页、新建项目页，后来离开了，再直接输入它的地址，做完会被当成在当前页
 * 打开的，后退到别的页面甚至外部网站，而不是关掉或回到工作区。刷新
 * （`reload`）、浏览器后退前进（`back_forward`）照旧留着；在当前页里跳转是
 * 客户端路由，不会整页载入，也不经过这里。
 */
export function forgetInPageRecordIfOpenedDirectly(): void {
  if (typeof window === "undefined") return
  const assigning = readStored(ASSIGNING_KEY)
  if (assigning !== null) writeStored(ASSIGNING_KEY, null)
  if (documentNavigationType() !== "navigate") {
    restoreInPageRecordFromHistoryEntry()
    return
  }
  if (assigning !== null && assigning === rootOf(window.location.pathname))
    return
  writeOpenedRoots([])
}

/**
 * 记在这一条浏览器历史上（`history.state` 里）的「这一页是在当前页打开的」
 * （#1354 第 3 次返工）。标签页的记录会被中途某次直接打开清掉；之后用浏览器
 * 后退前进回到这一条历史（整页载入也好、客户端路由也好），靠它把记录补回来，
 * 宽屏下做完照旧返回，不会被当成另开的窗口去关、关不掉又回不去。
 * `history.state` 跟着那一条历史走，直接打开的新历史上没有它。
 */
const HISTORY_ENTRY_KEY = "__codegInPageRoot"

function historyEntryRoot(): string | null {
  try {
    const state: unknown = window.history.state
    if (state && typeof state === "object") {
      const root = (state as Record<string, unknown>)[HISTORY_ENTRY_KEY]
      if (typeof root === "string") return root
    }
  } catch {
    // 读不到就当没有
  }
  return null
}

/** 这一条历史上记着是在当前页打开的、而标签页的记录里没有：补回去。 */
function restoreInPageRecordFromHistoryEntry(): void {
  const root = rootOf(window.location.pathname)
  if (historyEntryRoot() !== root) return
  const roots = readOpenedRoots()
  if (!roots.includes(root)) writeOpenedRoots([...roots, root])
}

/**
 * 页面挂上、路径变了以后跑（`InPageRouterInit`）：先按这一条历史上的标记把
 * 记录补回来；这一页是在当前页打开的，就给这一条历史记上标记。用
 * `replaceState` 只改这一条历史的 state，保留 Next 自己的那几项、不改地址。
 */
export function syncInPageHistoryEntry(): void {
  if (typeof window === "undefined") return
  restoreInPageRecordFromHistoryEntry()
  const root = rootOf(window.location.pathname)
  if (!readOpenedRoots().includes(root)) return
  if (historyEntryRoot() === root) return
  try {
    const state: unknown = window.history.state
    window.history.replaceState(
      {
        ...(state && typeof state === "object" ? state : {}),
        [HISTORY_ENTRY_KEY]: root,
      },
      ""
    )
  } catch {
    // 记不上就只靠标签页的记录
  }
}

/**
 * 页面整页载入时跑一次（#1633）：新建项目页的地址带另开标记，记下来，并用
 * `replaceState` 从地址里去掉（保留这一条历史的 state）；工作区和其他直接打开
 * （`navigate`）的页面把之前留下的标记清掉，比如另开的设置页里改地址到
 * 新建项目页。别的页面刷新、后退前进照旧留着。
 */
export function captureProjectBootPopupMarker(): void {
  if (typeof window === "undefined") return
  const { pathname, search, hash } = window.location
  const params = new URLSearchParams(search)
  if (
    rootOf(pathname) === PROJECT_BOOT_PATH &&
    params.get(PROJECT_BOOT_POPUP_PARAM) === "1"
  ) {
    writeStored(PROJECT_BOOT_POPUP_KEY, "1")
    params.delete(PROJECT_BOOT_POPUP_PARAM)
    const rest = params.toString()
    try {
      window.history.replaceState(
        window.history.state,
        "",
        `${pathname}${rest ? `?${rest}` : ""}${hash}`
      )
    } catch {
      // 去不掉就留在地址里，标记已经记下了
    }
    return
  }
  // 整页载入的工作区（比如另开的新建项目页里直接改地址回去的）也清掉
  if (rootOf(pathname) === IN_PAGE_HOME_PATH) forgetProjectBootPopup()
  else if (documentNavigationType() === "navigate")
    writeStored(PROJECT_BOOT_POPUP_KEY, null)
}

forgetInPageRecordIfOpenedDirectly()
captureProjectBootPopupMarker()

// 浏览器后退前进时可能直接从 bfcache 恢复这一页（#1354 第 4 次返工）：模块不
// 重新载入、组件不重新挂上、路径也没变，上面那一下和 `InPageRouterInit` 都不会
// 再跑，而中间直接打开的页面可能已经把标签页的记录清掉了。只有 `pageshow`
// （`persisted` 为真）告诉我们回来了，这时按这一条历史上的标记补回记录。
if (typeof window !== "undefined") {
  window.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) syncInPageHistoryEntry()
  })
}

/** 现在这一页是不是在当前页里打开的（由 {@link navigateInPage} 打开）。 */
export function wasOpenedInPage(): boolean {
  if (typeof window === "undefined") return false
  return readOpenedRoots().includes(rootOf(window.location.pathname))
}

/** 在当前页里打开 `path`（Next 路由跳转；还没注册路由时整页跳过去）。 */
export function navigateInPage(path: string): void {
  const root = rootOf(path)
  if (root === IN_PAGE_HOME_PATH) {
    writeOpenedRoots([])
    forgetProjectBootPopup()
  } else {
    const roots = readOpenedRoots()
    if (!roots.includes(root)) writeOpenedRoots([...roots, root])
  }
  if (inPageRouter) {
    inPageRouter.push(path)
    return
  }
  writeStored(ASSIGNING_KEY, root)
  window.location.assign(path)
}

/**
 * 和 {@link navigateInPage} 一样在当前页打开 `path`，但替换当前这一条历史、
 * 不新加一条（#2740）：已经在设置里时再打开设置的某个分区，「返回」还是一下
 * 回到打开设置之前的页面。
 */
export function replaceInPage(path: string): void {
  const root = rootOf(path)
  const roots = readOpenedRoots()
  if (root !== IN_PAGE_HOME_PATH && !roots.includes(root))
    writeOpenedRoots([...roots, root])
  if (inPageRouter?.replace) {
    inPageRouter.replace(path)
    return
  }
  writeStored(ASSIGNING_KEY, root)
  window.location.replace(path)
}

/** 离开当前页：有历史记录就后退，没有就回到工作区。 */
export function leaveInPage(): void {
  if (window.history.length > 1) {
    if (inPageRouter) inPageRouter.back()
    else window.history.back()
    return
  }
  navigateInPage(IN_PAGE_HOME_PATH)
}

/**
 * 网页版另开窗口（`window.open`）时包一层：新窗口会复制这个标签页的
 * sessionStorage，复制那一下先把「在当前页打开」的记录拿掉、开完再放回去，
 * 免得新窗口把自己当成在当前页打开的、做完不关窗口。只在 sessionStorage 里
 * 动，内存里的照旧。
 */
export function withoutInPageRecord<T>(fn: () => T): T {
  // 新建项目页另开的标记（#1633）也一样，不让新窗口复制过去
  const keys = [OPENED_IN_PAGE_KEY, PROJECT_BOOT_POPUP_KEY]
  const saved = new Map<string, string>()
  try {
    for (const key of keys) {
      const value = window.sessionStorage.getItem(key)
      if (value === null) continue
      saved.set(key, value)
      window.sessionStorage.removeItem(key)
    }
  } catch {
    // 用不了就照旧
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of saved) {
      try {
        window.sessionStorage.setItem(key, value)
      } catch {
        // 内存里还有
      }
    }
  }
}

/**
 * 网页版的设置、提交这类页面要「关掉自己」时：这一页是在当前页里打开的，
 * 就返回上一页并返回 true；否则返回 false，调用方照旧关窗口。
 *
 * 先看 {@link wasOpenedInPage}（不管现在多宽、有没有 opener）。没有记录
 * （sessionStorage 被清掉这类少见情况）才退回去猜：手机布局、而且不是脚本另开的窗口
 * （没有 opener），就当成在当前页里。
 */
export function leaveIfOpenedInPage(): boolean {
  if (!isInPageContext()) return false
  leaveInPage()
  return true
}

/**
 * 这一页算不算在当前页里：有打开时的记录，或者（没有记录时，比如直接用链接
 * 打开、恢复的页面）手机布局、而且不是脚本另开的窗口。{@link leaveIfOpenedInPage}
 * 和新建项目页记待打开文件夹（#1354）用同一条，离开的方式和交接对得上。
 */
export function isInPageContext(): boolean {
  if (typeof window === "undefined") return false
  if (wasOpenedInPage()) return true
  return isMobileLayout() && !window.opener
}

/**
 * 新建项目页建好项目以后，要不要在这一页里回到工作区、由工作区接着打开新项目
 * （#1354）：从工作区在当前页打开的（有记录），或者手机布局（直接用链接打开、
 * 恢复的、带 opener 的链接另开的都算：手机上没有另一个开着的工作区窗口可指望），
 * 或者宽屏下不是工作区另开的（#1595、#1633）：用户直接打开的标签页关不掉、
 * 往往也没有历史可退，不能指望另一个工作区标签页接着打开。只有工作区另开的
 * （带另开标记，而且打开它的工作区标签页还开着、还停在工作区）才交给那个工作区、
 * 关掉自己；只有 opener 不算（工作区关了句柄还在、另开的设置页里改地址过来的）。
 * 原标签停在设置页这类别的页面，收不到打开新项目的广播，也在这一页回工作区（#1634）。
 * 记待打开文件夹和 {@link leaveProjectBootToWorkspace} 用同一条，交接和离开对得上。
 */
export function isProjectBootInPage(): boolean {
  if (typeof window === "undefined") return false
  if (wasOpenedInPage() || isMobileLayout()) return true
  return !(
    readStored(PROJECT_BOOT_POPUP_KEY) === "1" && openerIsLiveWorkspace()
  )
}

/**
 * 打开这个标签页的窗口还开着、同源、而且在工作区（#1633）。读不到地址
 * （不同源会抛错）、已经关了、跳去别的页面了，都不算：没人接着打开新项目。
 */
export function openerIsLiveWorkspace(): boolean {
  if (typeof window === "undefined") return false
  try {
    const opener: unknown = window.opener
    if (!opener || opener === window) return false
    const win = opener as Window
    if (win.closed) return false
    return rootOf(win.location.pathname) === IN_PAGE_HOME_PATH
  } catch {
    return false
  }
}

/**
 * 回到工作区时清掉另开新建项目页留下的东西（#1633）：另开标记，和另开时起的
 * 窗口名。窗口名不清的话，这个标签页再点「项目启动器」，`window.open` 会找到
 * 同名的自己、在本页重新载入新建项目页，而不是另开一个。
 */
function forgetProjectBootPopup(): void {
  writeStored(PROJECT_BOOT_POPUP_KEY, null)
  try {
    if (window.name === PROJECT_BOOT_WINDOW_NAME) window.name = ""
  } catch {
    // 改不了就算了
  }
}

/**
 * 新建项目页建好以后离开（#1354）：从工作区在当前页打开、有历史可退的，后退
 * 回工作区；其他情况（直接打开的，不管标签页里之前是什么页面）直接去工作区，
 * 不退回别的网站或页面。
 */
export function leaveProjectBootToWorkspace(): void {
  if (wasOpenedInPage() && window.history.length > 1) {
    if (inPageRouter) inPageRouter.back()
    else window.history.back()
    return
  }
  navigateInPage(IN_PAGE_HOME_PATH)
}

/**
 * 宽屏网页版设置页的「返回工作区」（#3244）：工作区另开的、打开它的工作区
 * 标签页还开着、还停在工作区，就切回那个标签页、关掉自己（工作区里没发的
 * 草稿原样在）；浏览器不让关，或者没有活着的工作区（直接用地址打开的、工作区
 * 已经关了或跳去别的页面），就在这一页回到工作区。
 */
export function leaveSettingsToWorkspace(): void {
  if (openerIsLiveWorkspace()) {
    try {
      ;(window.opener as Window).focus()
    } catch {
      // 切不过去也照样关
    }
    try {
      window.close()
    } catch {
      // 关不掉就走下面在当前页回去
    }
    // 浏览器同意关的话这里马上就是 true；不让关（不是脚本开的标签页）还是 false
    if (window.closed) return
  }
  // 在这一页回工作区：清掉另开设置时起的窗口名（`settings-<分区>`）。不清的话
  // 这个标签页变成工作区以后再点「打开设置」，`window.open` 会找到同名的自己、
  // 把工作区整页换成设置，而不是另开一个（和 forgetProjectBootPopup 同理）
  try {
    if (window.name.startsWith("settings-")) window.name = ""
  } catch {
    // 改不了就算了
  }
  navigateInPage(IN_PAGE_HOME_PATH)
}

/**
 * 新建项目页在当前页里打开时，建好项目那一刻工作区没挂着，后端广播的
 * 「在工作区打开这个文件夹」没人收。先把文件夹记下来，工作区回来挂上
 * 监听时取走，照收到广播那样打开（#1332）。和上面的记录一样放在
 * sessionStorage 里：新建项目页上刷新过、回到工作区是整页载入，都还在。
 */
export function setPendingWorkspaceFolder(detail: FolderDetail): void {
  writeStored(PENDING_FOLDER_KEY, JSON.stringify(detail))
}

/** 取走待打开的文件夹（取一次就清空）。 */
export function takePendingWorkspaceFolder(): FolderDetail | null {
  const raw = readStored(PENDING_FOLDER_KEY)
  if (raw === null) return null
  writeStored(PENDING_FOLDER_KEY, null)
  try {
    return JSON.parse(raw) as FolderDetail
  } catch {
    return null
  }
}
