"use client"

import { createContext, useContext } from "react"

/** 设置外壳告诉里面的页：菜单里现在有哪些地址，怎么换过去。 */
export interface SettingsNav {
  hrefs: ReadonlySet<string>
  go: (href: string) => void
}

export const SettingsNavContext = createContext<SettingsNav | null>(null)

/** 不在设置外壳里是 null。 */
export function useSettingsNav(): SettingsNav | null {
  return useContext(SettingsNavContext)
}
