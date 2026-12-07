import { render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const router = vi.hoisted(() => ({ replace: vi.fn() }))
vi.mock("next/navigation", () => ({ useRouter: () => router }))
vi.mock("@/lib/platform", () => ({ isDesktop: () => false }))

import Page from "./page"
import { PROBE_TIMEOUT_MS } from "@/lib/transport/web-auth"

const reply = (status: number, challenge?: string) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(challenge ? { "WWW-Authenticate": challenge } : {}),
})

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  router.replace.mockClear()
  localStorage.setItem("codeg_token", "tok")
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe("root page token check", () => {
  it("asks a proxy for a 401 instead of a redirect", async () => {
    fetchMock.mockResolvedValue(reply(200))
    render(<Page />)
    await waitFor(() => expect(router.replace).toHaveBeenCalled())
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("clears the token and goes to /login when Codeg rejects it", async () => {
    fetchMock.mockResolvedValue(reply(401, 'Bearer realm="codeg"'))
    render(<Page />)
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"))
    expect(localStorage.getItem("codeg_token")).toBeNull()
  })

  it("keeps the token when the 401 came from a proxy in front of Codeg", async () => {
    fetchMock.mockResolvedValue(
      reply(401, 'Cloudflare-Access resource_metadata="https://x.test/m"')
    )
    render(<Page />)
    // The workspace's connection guard offers the reload from there.
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace")
    )
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })
})

describe("root page without a token", () => {
  beforeEach(() => localStorage.removeItem("codeg_token"))

  it("enters the workspace when a proxy in front of Codeg admits the browser", async () => {
    fetchMock.mockResolvedValue(reply(200))
    render(<Page />)
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace")
    )
    expect(localStorage.getItem("codeg_proxy_auth")).toBe("1")
  })

  it("asks for the token when the server wants one", async () => {
    fetchMock.mockResolvedValue(reply(401, 'Bearer realm="codeg"'))
    render(<Page />)
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"))
  })
})

describe("root page while the token check is pending", () => {
  it("shows the boot loading screen until it navigates", () => {
    // 服务器收了请求却一直不回
    fetchMock.mockReturnValue(new Promise(() => {}))
    const { container } = render(<Page />)
    expect(
      container.querySelector('[data-codeg-boot="loading"]')
    ).not.toBeNull()
  })

  it("gives up after PROBE_TIMEOUT_MS, keeps the token and enters the workspace", async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            signal = init.signal ?? undefined
            signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError"))
            )
          })
      )
      render(<Page />)
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1)
      expect(router.replace).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      expect(router.replace).toHaveBeenCalledWith("/workspace")
      expect(localStorage.getItem("codeg_token")).toBe("tok")
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the token and enters the workspace when the network fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))
    render(<Page />)
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace")
    )
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })

  it("keeps the token and enters the workspace on a 5xx", async () => {
    fetchMock.mockResolvedValue(reply(502))
    render(<Page />)
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace")
    )
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })

  it("enters the workspace right away on 200", async () => {
    fetchMock.mockResolvedValue(reply(200))
    render(<Page />)
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace")
    )
    expect(router.replace).toHaveBeenCalledTimes(1)
  })
})
