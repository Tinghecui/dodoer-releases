import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { AuxPanelProvider, useAuxPanelContext } from "./aux-panel-context"

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolderId: 1 }),
}))

function wrapper({ children }: { children: ReactNode }) {
  return <AuxPanelProvider>{children}</AuxPanelProvider>
}

// #3163：用户自己关上的辅助面板，搜索里打开文件时不能被顺手打开。
describe("revealInFileTree", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("keeps a closed panel closed when asked not to open it, remembering the path", () => {
    const { result } = renderHook(() => useAuxPanelContext(), { wrapper })
    act(() => result.current.setOpen(false))

    act(() => result.current.revealInFileTree("src", { open: false }))

    expect(result.current.isOpen).toBe(false)
    expect(result.current.pendingRevealPath).toBe("src")
    expect(result.current.activeTab).toBe("file_tree")
  })

  it("leaves an open panel open when asked not to open it", () => {
    const { result } = renderHook(() => useAuxPanelContext(), { wrapper })
    act(() => result.current.setOpen(true))

    act(() => result.current.revealInFileTree("src", { open: false }))

    expect(result.current.isOpen).toBe(true)
    expect(result.current.pendingRevealPath).toBe("src")
  })

  it("opens the panel by default", () => {
    const { result } = renderHook(() => useAuxPanelContext(), { wrapper })
    act(() => result.current.setOpen(false))

    act(() => result.current.revealInFileTree("src"))

    expect(result.current.isOpen).toBe(true)
    expect(result.current.pendingRevealPath).toBe("src")
  })
})
