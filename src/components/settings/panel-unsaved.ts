"use client"

// 「智能体」详情里有些面板的字由面板自己管（Kiro、Pi、Cursor……），页面不知道。
// 它们用 `usePanelUnsaved` 报一声有没有没保存的，页面离开前、换看另一个智能体前
// 一起问（`acp-agent-settings.tsx`）。

import { createContext, useContext, useEffect, useId, useState } from "react"

type Report = (panel: string, dirty: boolean) => void

const PanelUnsavedContext = createContext<Report | null>(null)
export const PanelUnsavedProvider = PanelUnsavedContext.Provider

/** 面板里有没有没保存的改动；改回原样的不算 */
export function usePanelUnsaved(dirty: boolean): void {
  const report = useContext(PanelUnsavedContext)
  const panel = useId()
  useEffect(() => {
    if (!dirty || !report) return
    report(panel, true)
    return () => report(panel, false)
  }, [dirty, panel, report])
}

const PanelRereadContext = createContext(0)
export const PanelRereadProvider = PanelRereadContext.Provider

/**
 * 从别的标签回来过几次。自己读文件的面板（Pi、DeepSeek 的模型路由……）把它写进
 * 读文件的那个 effect 的依赖里，回来就重读一遍。手上有没保存的字时先不变，等存
 * 好了或者改回去了再读。
 */
export function usePanelReread(dirty: boolean): number {
  const round = useContext(PanelRereadContext)
  const [seen, setSeen] = useState(round)
  if (!dirty && seen !== round) setSeen(round)
  return seen
}

/**
 * 两份环境变量是不是一样。面板拿「框里现在的」和「存着的」各拼一份来比：拼的时候
 * 去空格、去掉末尾的斜杠，两边一样，存好了就不会还算没保存。
 */
export function sameEnv(
  a: Record<string, string>,
  b: Record<string, string>
): boolean {
  const names = Object.keys(a)
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name] === b[name])
  )
}
