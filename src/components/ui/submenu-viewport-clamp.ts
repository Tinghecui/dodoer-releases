"use client"

import { useCallback, type Ref } from "react"

import { attachRef } from "@/lib/attach-ref"

/** 菜单和窗口左右边之间至少留的像素。 */
export const SUBMENU_VIEWPORT_PADDING = 8

/**
 * 菜单要水平挪多少才能整块留在窗口里。
 *
 * Radix 的子菜单只会左右翻边，两边都放不下时就挂在窗口外；右键主菜单离窗口边
 * 太近时也一样。比窗口还宽（加上两边留白）的菜单贴左边留白放，至少开头能看到。
 * 放得下时返回 0。
 */
export function submenuClampOffset(
  left: number,
  right: number,
  viewportWidth: number,
  padding: number = SUBMENU_VIEWPORT_PADDING
): number {
  const width = right - left
  if (width + 2 * padding >= viewportWidth || left < padding) {
    return padding - left
  }
  if (right > viewportWidth - padding) {
    return viewportWidth - padding - right
  }
  return 0
}

/**
 * 给菜单内容挂的回调 ref：量 Radix 的定位外层（`node.parentElement`），越界时
 * 用 `translate` 把整块挪回窗口里，放得下时不设任何样式。外层的位置变了
 * （Radix 改它的 style）、尺寸变了、窗口大小变了都重算。
 */
export function useSubmenuViewportClamp<T extends HTMLElement>(
  ref: Ref<T> | undefined
) {
  return useCallback(
    (node: T | null) => {
      const detach = attachRef(ref, node)
      if (!node) return detach

      const measure = () => {
        const wrapper = node.parentElement
        if (!wrapper) return
        const rect = wrapper.getBoundingClientRect()
        const viewportWidth =
          document.documentElement.clientWidth || window.innerWidth
        const offset = submenuClampOffset(rect.left, rect.right, viewportWidth)
        const next = offset === 0 ? "" : `${offset}px 0`
        if (node.style.translate !== next) node.style.translate = next
      }

      measure()

      const wrapper = node.parentElement
      const mutationObserver =
        wrapper && typeof MutationObserver !== "undefined"
          ? new MutationObserver(measure)
          : null
      if (wrapper && mutationObserver) {
        mutationObserver.observe(wrapper, {
          attributes: true,
          attributeFilter: ["style"],
        })
      }
      const resizeObserver =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver(measure)
          : null
      if (resizeObserver) {
        if (wrapper) resizeObserver.observe(wrapper)
        resizeObserver.observe(node)
      }
      window.addEventListener("resize", measure)

      return () => {
        mutationObserver?.disconnect()
        resizeObserver?.disconnect()
        window.removeEventListener("resize", measure)
        node.style.translate = ""
        detach()
      }
    },
    [ref]
  )
}
