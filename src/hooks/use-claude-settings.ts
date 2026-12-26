"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import {
  CLAUDE_SETTINGS_FEATURE,
  getClaudeSettings,
  type ClaudeSettingsView,
} from "@/lib/claude-settings-api"
import { toErrorMessage } from "@/lib/app-error"
import { serverHasFeature } from "@/lib/cowork/compat"
import { subscribe } from "@/lib/platform"
import { getTransport } from "@/lib/transport"

const ACP_AGENTS_UPDATED_EVENT = "app://acp-agents-updated"
/** A server from before the handshake never says what it can do. */
const SERVER_INFO_WAIT_MS = 3000

function transportOrNull(): ReturnType<typeof getTransport> | null {
  try {
    return getTransport()
  } catch {
    // None to ask: nothing says the server has them.
    return null
  }
}

/** Whether this window's server has the two settings endpoints; `null` until
 *  it said so. The desktop app is its own server and says nothing. */
export function useClaudeSettingsSupported(): boolean | null {
  const [supported, setSupported] = useState<boolean | null>(() => {
    const transport = transportOrNull()
    return transport?.onServerInfo ? null : transport?.isDesktop?.() === true
  })
  useEffect(() => {
    const transport = transportOrNull()
    if (!transport?.onServerInfo) return
    const timer = setTimeout(
      () => setSupported((known) => known ?? false),
      SERVER_INFO_WAIT_MS
    )
    const unsubscribe = transport.onServerInfo((info) =>
      setSupported(serverHasFeature(info, CLAUDE_SETTINGS_FEATURE))
    )
    return () => {
      clearTimeout(timer)
      unsubscribe()
    }
  }, [])
  return supported
}

/** The settings as the server has them, read again when they may have changed:
 *  another window or CoTeam wrote them (`refreshKey` for what sends no event). */
export function useClaudeSettingsView(refreshKey: unknown): {
  view: ClaudeSettingsView | null
  error: string | null
  reload: () => void
  /** Takes the view a save answered with; reads under way are out of date. */
  adopt: (view: ClaudeSettingsView) => void
} {
  const [view, setView] = useState<ClaudeSettingsView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)

  const reload = useCallback(() => {
    const mine = ++seq.current
    getClaudeSettings()
      .then((next) => {
        if (mine !== seq.current) return
        setView(next)
        setError(null)
      })
      .catch((err) => {
        if (mine !== seq.current) return
        console.error("[Settings] read Claude settings failed:", err)
        setError(toErrorMessage(err))
      })
  }, [])

  const adopt = useCallback((next: ClaudeSettingsView) => {
    seq.current += 1
    setView(next)
    setError(null)
  }, [])

  useEffect(() => {
    reload()
  }, [reload, refreshKey])

  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | null = null
    subscribe<unknown>(ACP_AGENTS_UPDATED_EVENT, reload)
      .then((dispose) => {
        if (disposed) dispose()
        else unsubscribe = dispose
      })
      .catch(() => {
        // No events here: a save and opening the page still read it.
      })
    return () => {
      disposed = true
      // A read still under way has nobody to answer.
      seq.current += 1
      unsubscribe?.()
    }
  }, [reload])

  return { view, error, reload, adopt }
}
