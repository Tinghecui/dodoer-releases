// 页面上有没保存的改动时，要离开的那一下先问一声。设置的左侧菜单、标签、手机上的
// 返回、浏览器的后退、关网页窗口都从这里过。编辑器开着的时候还能再开「新建」，所以
// 同时挂着的可能不止一个：从后挂的问起，答应了再问前一个。

export interface LeaveGuard {
  /** 此刻还有没有没保存的 */
  unsaved: () => boolean
  /** 去问；该走的时候自己调 `proceed` */
  ask: (proceed: () => void) => void
}

const guards: LeaveGuard[] = []
const anyUnsaved = () => guards.some((guard) => guard.unsaved())

/** 挂上；返回的函数取下来 */
export function guardLeave(guard: LeaveGuard): () => void {
  if (guards.length === 0) stopListening = listen()
  guards.push(guard)
  return () => {
    const at = guards.indexOf(guard)
    if (at < 0) return
    guards.splice(at, 1)
    if (guards.length === 0) stopListening()
  }
}

/** 没有东西要保存就直接走 */
export function leaveWithGuard(proceed: () => void): void {
  guards
    .filter((guard) => guard.unsaved())
    .reduce((next, guard) => () => guard.ask(next), proceed)()
}

// 只写用到的几样：TypeScript 自带的 DOM 类型里还没有
interface TraverseEvent extends Event {
  navigationType: string
  destination: { key: string }
}
interface NavigationApi extends EventTarget {
  traverseTo: (key: string) => unknown
}

let stopListening = () => {}

function listen(): () => void {
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (anyUnsaved()) event.preventDefault()
  }
  window.addEventListener("beforeunload", onBeforeUnload)

  // 浏览器的后退、前进：先拦下来问，答应了再去原来要去的那一条。要浏览器有
  // Navigation API；没有的（老一些的 Safari、Firefox）拦不了，照旧直接走。
  const { navigation } = window as Window & { navigation?: NavigationApi }
  const onNavigate = (event: Event) => {
    const { navigationType, destination } = event as TraverseEvent
    if (navigationType !== "traverse" || !event.cancelable) return
    if (!anyUnsaved()) return
    event.preventDefault()
    leaveWithGuard(() => navigation?.traverseTo(destination.key))
  }
  navigation?.addEventListener("navigate", onNavigate)
  return () => {
    window.removeEventListener("beforeunload", onBeforeUnload)
    navigation?.removeEventListener("navigate", onNavigate)
  }
}
