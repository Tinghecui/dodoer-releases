"use client"

import type { ReactNode } from "react"
import { createPortal } from "react-dom"
import { create } from "zustand"

import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"

/**
 * jenny fork: a place inside the top-right corner capsule for the shown
 * conversation's own buttons (its "more actions" menu, maximize/restore), so
 * the corner reads as one container instead of a row of separate pills.
 *
 * `RightEdgeChrome` renders the one `RightChromeSlot`; the conversation header
 * wraps its buttons in `RightChromePortal`, which moves them there when asked
 * and the slot exists, and leaves them in place otherwise (aux panel open,
 * phone, tests).
 */
const useSlotStore = create<{
  slot: HTMLElement | null
  setSlot: (slot: HTMLElement | null) => void
}>((set) => ({
  slot: null,
  setSlot: (slot) => set({ slot }),
}))

/** The capsule's slot. Empty, it takes no room; filled, a hairline sets it
 *  apart from the window buttons after it. */
export function RightChromeSlot() {
  const setSlot = useSlotStore((s) => s.setSlot)
  return (
    <div
      ref={setSlot}
      data-right-chrome-slot=""
      className="flex items-center gap-0.5 empty:hidden after:mx-1 after:h-4 after:w-px after:bg-[var(--g-sep2)] after:content-['']"
    />
  )
}

/** `children` in the corner capsule when `enabled` and the slot exists, else
 *  `fallback` where it is.
 *
 *  宿主被藏起来但还挂着时（只读视图盖住自己的会话、整页功能盖住工作区等，
 *  见 `overlay-host-hidden.tsx`）也画 `fallback`：胶囊不在被藏的子树里，挂过去
 *  的按钮会照样显示、照样能点，点的却是底下看不见的那个会话（#2596）。
 *  `fallback` 留在被藏的子树里，看不见也点不到，宿主恢复后自动回到胶囊。 */
export function RightChromePortal({
  enabled,
  children,
  fallback,
}: {
  enabled: boolean
  children: ReactNode
  fallback: ReactNode
}) {
  const slot = useSlotStore((s) => s.slot)
  const hostHidden = useOverlayHostHidden()
  return enabled && slot && !hostHidden ? (
    createPortal(children, slot)
  ) : (
    <>{fallback}</>
  )
}
