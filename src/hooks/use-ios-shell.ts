import { useSyncExternalStore } from "react"

import { isIosShell } from "@/lib/transport/detect"

// 壳的标记在页面脚本运行前就注入了，之后不会变，不用订阅。
const subscribe = () => () => {}

/**
 * 是不是跑在 iOS 壳里，给渲染用。静态导出时预渲染的 HTML 里没有壳的标记，
 * 服务端快照固定为 false，水合以后再按真实值渲染，不会出现水合对不上。
 */
export function useIsIosShell(): boolean {
  return useSyncExternalStore(subscribe, isIosShell, () => false)
}
