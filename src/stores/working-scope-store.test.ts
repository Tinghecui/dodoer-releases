import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  addManualWorking,
  ensureWorkingScopeHydrated,
  removeManualWorking,
  useWorkingScopeStore,
} from "./working-scope-store"

vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
}))

const KEY = "cowork:working-scope:v1:local"
const T0 = Date.parse("2026-12-23T10:00:00Z")

describe("working-scope-store", () => {
  beforeEach(() => {
    localStorage.clear()
    useWorkingScopeStore.setState({ scope: null, enabledAt: 0, manual: {} })
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => vi.useRealTimers())

  it("stamps the first run and stores it", () => {
    ensureWorkingScopeHydrated()
    expect(useWorkingScopeStore.getState().enabledAt).toBe(T0)
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({
      enabledAt: T0,
      manual: {},
    })
  })

  it("reads the stored stamp back on a later run", () => {
    localStorage.setItem(KEY, JSON.stringify({ enabledAt: T0 - 86_400_000 }))
    ensureWorkingScopeHydrated()
    expect(useWorkingScopeStore.getState().enabledAt).toBe(T0 - 86_400_000)
    // Hydrating again (a re-render) leaves it alone.
    vi.setSystemTime(T0 + 5000)
    ensureWorkingScopeHydrated()
    expect(useWorkingScopeStore.getState().enabledAt).toBe(T0 - 86_400_000)
  })

  it("starts over from now when the stored value is unreadable", () => {
    localStorage.setItem(KEY, "{broken")
    ensureWorkingScopeHydrated()
    expect(useWorkingScopeStore.getState().enabledAt).toBe(T0)
  })

  describe("sessions put there by hand", () => {
    const stored = () => JSON.parse(localStorage.getItem(KEY)!)

    it("keeps a session the user put there, on this browser", () => {
      ensureWorkingScopeHydrated()
      vi.setSystemTime(T0 + 60_000)
      addManualWorking(5)
      expect(useWorkingScopeStore.getState().manual).toEqual({
        "5": T0 + 60_000,
      })
      expect(stored()).toEqual({
        enabledAt: T0,
        manual: { "5": T0 + 60_000 },
      })
      // Putting it there again does not move its date.
      vi.setSystemTime(T0 + 120_000)
      addManualWorking(5)
      expect(stored().manual).toEqual({ "5": T0 + 60_000 })
    })

    it("lets it go when the user takes it out", () => {
      ensureWorkingScopeHydrated()
      addManualWorking(5)
      addManualWorking(6)
      removeManualWorking(5)
      expect(useWorkingScopeStore.getState().manual).toEqual({ "6": T0 })
      expect(stored().manual).toEqual({ "6": T0 })
    })

    it("reads them back on a later run, and a record from before them as none", () => {
      localStorage.setItem(
        KEY,
        JSON.stringify({ enabledAt: T0 - 1000, manual: { "9": T0 - 500 } })
      )
      ensureWorkingScopeHydrated()
      expect(useWorkingScopeStore.getState().manual).toEqual({
        "9": T0 - 500,
      })

      useWorkingScopeStore.setState({ scope: null, enabledAt: 0, manual: {} })
      localStorage.setItem(KEY, JSON.stringify({ enabledAt: T0 - 1000 }))
      ensureWorkingScopeHydrated()
      expect(useWorkingScopeStore.getState()).toMatchObject({
        enabledAt: T0 - 1000,
        manual: {},
      })
    })

    it("does not write over what another tab put there meanwhile", () => {
      ensureWorkingScopeHydrated()
      addManualWorking(5)
      // Another tab of the same backend adds 6; this tab has not heard yet.
      localStorage.setItem(
        KEY,
        JSON.stringify({ enabledAt: T0, manual: { "5": T0, "6": T0 + 1 } })
      )
      addManualWorking(7)
      expect(stored().manual).toEqual({ "5": T0, "6": T0 + 1, "7": T0 })
      expect(useWorkingScopeStore.getState().manual).toEqual({
        "5": T0,
        "6": T0 + 1,
        "7": T0,
      })
    })

    it("picks up another tab's change when the browser reports it", () => {
      ensureWorkingScopeHydrated()
      const next = JSON.stringify({ enabledAt: T0, manual: { "8": T0 + 2 } })
      localStorage.setItem(KEY, next)
      window.dispatchEvent(
        new StorageEvent("storage", { key: KEY, newValue: next })
      )
      expect(useWorkingScopeStore.getState().manual).toEqual({ "8": T0 + 2 })
    })

    it("drops the oldest once there are more than it keeps", () => {
      ensureWorkingScopeHydrated()
      for (let id = 1; id <= 501; id++) {
        vi.setSystemTime(T0 + id)
        addManualWorking(id)
      }
      const manual = useWorkingScopeStore.getState().manual
      expect(Object.keys(manual)).toHaveLength(500)
      expect(manual["1"]).toBeUndefined()
      expect(manual["501"]).toBe(T0 + 501)
    })

    // Storage full: the session is held for this page load only. The next
    // change must not go back to what storage holds and lose it.
    it("keeps a session whose write failed through the next change", () => {
      ensureWorkingScopeHydrated()
      const setItem = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError")
        })
      addManualWorking(2)
      addManualWorking(3)
      expect(Object.keys(useWorkingScopeStore.getState().manual)).toEqual([
        "2",
        "3",
      ])
      // Room again: the next write carries everything held meanwhile.
      setItem.mockRestore()
      addManualWorking(4)
      expect(Object.keys(stored().manual)).toEqual(["2", "3", "4"])
    })

    it("keeps a session whose write failed when another tab writes", () => {
      ensureWorkingScopeHydrated()
      const setItem = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError")
        })
      addManualWorking(2)
      setItem.mockRestore()
      const next = JSON.stringify({ enabledAt: T0, manual: { "8": T0 + 2 } })
      localStorage.setItem(KEY, next)
      window.dispatchEvent(
        new StorageEvent("storage", { key: KEY, newValue: next })
      )
      expect(Object.keys(useWorkingScopeStore.getState().manual)).toEqual([
        "2",
        "8",
      ])
    })

    it("forgets a failed write once another tab has stored the session", () => {
      ensureWorkingScopeHydrated()
      const setItem = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError")
        })
      addManualWorking(7)
      setItem.mockRestore()

      const foreign = (manual: Record<string, number>) => {
        const next = JSON.stringify({ enabledAt: T0, manual })
        localStorage.setItem(KEY, next)
        window.dispatchEvent(
          new StorageEvent("storage", { key: KEY, newValue: next })
        )
      }
      // The other tab puts 7 there itself, then takes it out: it stays out.
      foreign({ "7": T0 + 1 })
      foreign({})
      expect(useWorkingScopeStore.getState().manual).toEqual({})
      addManualWorking(8)
      expect(stored().manual).toEqual({ "8": T0 })
    })

    it("still takes out a session whose write failed", () => {
      ensureWorkingScopeHydrated()
      const setItem = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError")
        })
      addManualWorking(2)
      removeManualWorking(2)
      addManualWorking(3)
      setItem.mockRestore()
      expect(Object.keys(useWorkingScopeStore.getState().manual)).toEqual(["3"])
    })

    // A deleted session's id is dead weight: it goes before any session the
    // user can still see, however old that one is.
    it("drops sessions that no longer exist before the oldest", () => {
      ensureWorkingScopeHydrated()
      for (let id = 1; id <= 500; id++) {
        vi.setSystemTime(T0 + id)
        addManualWorking(id)
      }
      vi.setSystemTime(T0 + 501)
      addManualWorking(501, (id) => id !== 300)
      const manual = useWorkingScopeStore.getState().manual
      expect(Object.keys(manual)).toHaveLength(500)
      expect(manual["300"]).toBeUndefined()
      expect(manual["1"]).toBe(T0 + 1)
      expect(manual["501"]).toBe(T0 + 501)
    })
  })
})
