"use client"

import { useEffect, useRef, useState } from "react"
import { Copy, ExternalLink, Loader2, RotateCw } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { BrowserWorkspaceTab } from "@/contexts/workspace-context"
import {
  toErrorMessage,
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"
import {
  bridgeClose,
  bridgeEntryUrl,
  bridgeOpen,
  bridgeOrigin,
  fragmentOf,
  probeBridge,
  type BridgeGrant,
} from "@/lib/browser/browser-bridge"
import { browserTabBackendId } from "@/lib/file-tab-id"
import { openExternalTab } from "@/lib/link-open"
import { copyTextToClipboard, randomUUID } from "@/lib/utils"

import { BrowserDeviceMenu } from "./browser-device-menu"
import { useBrowserTabCustomSize } from "./browser-device-size"
import { BrowserDeviceStage } from "./browser-device-stage"
// The desktop toolbar's own button shape: this row stands in the same place,
// under the same tab strip.
import { ICON_BTN } from "./browser-toolbar-buttons"
import { WorkbenchStripPortal } from "@/components/workbench/workbench-strip-slot"

/** The frame keeps its origin (this target's own, shared with nothing) and
 *  never navigates the workbench. */
export const BRIDGE_FRAME_SANDBOX =
  "allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"

type Phase =
  | { kind: "opening" }
  | { kind: "ready"; grant: BridgeGrant; src: string }
  | { kind: "unreachable"; grant: BridgeGrant; origin: string; src: string }
  | { kind: "error"; error: unknown }

/**
 * The web-mode body of a browser tab: a dev server on the codeg host shown
 * through the port bridge in an iframe. Each attempt (a mount, a reload, a
 * new address) takes a fresh grant under a hold id of its own and releases
 * exactly that hold when it is over — after the open has settled, so an
 * unmount during the round trip cannot leave a hold behind or take a later
 * attempt's away. The bridge origin is probed from this browser before the
 * frame shows, so one it cannot reach is explained instead of left blank.
 * "Open in a new tab" stays available throughout: whatever the frame cannot
 * show, a top-level tab on the same bridge origin can.
 */
export function BrowserBridgeView({
  tab,
  onOpenError,
}: {
  tab: BrowserWorkspaceTab
  /** 拿授权被服务器拒绝时告诉外面（「应用」页据此换成自己的说明卡片）。 */
  onOpenError?: (error: unknown) => void
}) {
  const t = useTranslations("Browser.bridge")
  const tRoot = useTranslations()
  // 回调放进 ref：换了新函数不该让 effect 重跑、重新拿授权。
  const onOpenErrorRef = useRef(onOpenError)
  useEffect(() => {
    onOpenErrorRef.current = onOpenError
  })
  const url = tab.browser.initialUrl
  const tabId = browserTabBackendId(tab.id) ?? tab.id
  const setCustomSize = useBrowserTabCustomSize(tab.id)
  const [attempt, setAttempt] = useState(0)
  // The outcome is stamped with the attempt it belongs to; a new attempt
  // (a reload, another address) reads as "opening" until its own outcome
  // lands, without a synchronous reset in the effect.
  const [outcome, setOutcome] = useState<{
    attempt: number
    url: string
    phase: Phase
  } | null>(null)
  const phase: Phase =
    outcome && outcome.attempt === attempt && outcome.url === url
      ? outcome.phase
      : { kind: "opening" }

  useEffect(() => {
    let cancelled = false
    const settle = (phase: Phase) => {
      if (!cancelled) setOutcome({ attempt, url, phase })
    }
    // `randomUUID` from utils: `crypto.randomUUID` is missing in a
    // non-secure context, which is where web mode over a LAN address runs.
    const holdId = `${tabId}:${randomUUID()}`
    const opening = bridgeOpen(url, holdId)
    void (async () => {
      let grant: BridgeGrant
      try {
        grant = await opening
      } catch (error) {
        if (!cancelled) onOpenErrorRef.current?.(error)
        settle({ kind: "error", error })
        return
      }
      const page = window.location
      const origin = bridgeOrigin(grant, page)
      const src = bridgeEntryUrl(grant, page, fragmentOf(url))
      const reachable = await probeBridge(origin)
      settle(
        reachable
          ? { kind: "ready", grant, src }
          : { kind: "unreachable", grant, origin, src }
      )
    })()
    return () => {
      cancelled = true
      // Release this attempt's hold once its open has settled — on
      // rejection too: a lost response or a timeout does not say whether
      // the server recorded the hold, and releasing an unknown id is a
      // no-op there. The listener closes a minute later unless another
      // tab uses it; coming back mints a new grant and reloads.
      const release = () => bridgeClose(holdId).catch(() => {})
      void opening.then(release, release)
    }
  }, [url, tabId, attempt])

  const src =
    phase.kind === "ready" || phase.kind === "unreachable" ? phase.src : null

  const copyAddress = async () => {
    const ok = await copyTextToClipboard(url)
    if (ok) toast.success(t("copied"))
  }

  return (
    // Marked for the device menu, as the desktop view is.
    <div data-browser-tab-view="" className="flex h-full min-h-0 flex-col">
      {/* Same shape as the desktop toolbar's row, and for the same reason:
          a browser tab has no title header above it, so this is the file
          column's top row (see `file-workspace-header.tsx`). */}
      {/* On the Apps page it sits in the window's top strip instead. */}
      <WorkbenchStripPortal>
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border/50 px-2 text-xs">
          <span
            className="min-w-0 flex-1 truncate px-1 text-muted-foreground"
            title={url}
          >
            {url}
          </span>
          <BrowserDeviceMenu tab={tab} />
          <button
            type="button"
            className={ICON_BTN}
            onClick={() => setAttempt((n) => n + 1)}
            title={t("reload")}
            aria-label={t("reload")}
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className={ICON_BTN}
            disabled={src === null}
            onClick={() => {
              if (src) openExternalTab(src)
            }}
            title={t("openExternal")}
            aria-label={t("openExternal")}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className={ICON_BTN}
            onClick={() => void copyAddress()}
            title={t("copyAddress")}
            aria-label={t("copyAddress")}
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        </div>
      </WorkbenchStripPortal>
      <div className="relative min-h-0 flex-1">
        {phase.kind === "opening" ? (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("opening")}
          </div>
        ) : null}
        {phase.kind === "ready" ? (
          <BrowserDeviceStage
            device={tab.browser.device ?? "desktop"}
            onCustomSize={setCustomSize}
            // Scaled by a transform, which goes as small as it has to: the
            // page is at the device's own size however small the frame.
            minZoom={0}
          >
            {({ viewport, frame }) => (
              <iframe
                key={phase.src}
                title={t("frameTitle")}
                src={phase.src}
                sandbox={BRIDGE_FRAME_SANDBOX}
                referrerPolicy="no-referrer"
                className="absolute top-0 left-0 h-full w-full border-0 bg-white"
                // A device's page is laid out in the device's viewport — a
                // frame element's own size — and shrunk whole to the frame
                // around it: a transform scales what is drawn, not the
                // viewport the document inside sees.
                style={
                  viewport && frame
                    ? {
                        width: viewport.width,
                        height: viewport.height,
                        transform: `scale(${frame.width / viewport.width}, ${frame.height / viewport.height})`,
                        transformOrigin: "0 0",
                      }
                    : undefined
                }
              />
            )}
          </BrowserDeviceStage>
        ) : null}
        {phase.kind === "unreachable" ? (
          <Notice
            title={t("unreachableTitle")}
            // Two ways of reaching the bridge, two things to check: a port
            // the deployment has to publish, or a hostname its DNS and its
            // proxy have to carry.
            body={t(
              phase.grant.bridgeHost
                ? "unreachableHostHint"
                : "unreachableHint",
              { origin: phase.origin }
            )}
            action={{
              label: t("openExternal"),
              onClick: () => openExternalTab(phase.src),
            }}
          />
        ) : null}
        {phase.kind === "error" ? (
          <ErrorNotice
            title={t("errorTitle")}
            error={phase.error}
            fallbackBody={t("errorHint")}
            translate={tRoot as unknown as AppErrorTranslator}
          />
        ) : null}
      </div>
    </div>
  )
}

/** 服务器的拒绝：带本地化键的用用户的语言说，没有的给一句通用说明；
 *  服务器的原话放在下面一行。 */
function ErrorNotice({
  title,
  error,
  fallbackBody,
  translate,
}: {
  title: string
  error: unknown
  fallbackBody: string
  translate: AppErrorTranslator
}) {
  const raw = toErrorMessage(error)
  const localized = toLocalizedErrorMessage(error, translate)
  const body = localized !== raw ? localized : fallbackBody
  return (
    <div
      role="status"
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="max-w-md text-xs text-muted-foreground">{body}</p>
      <p
        className="max-w-md font-mono text-[0.6875rem] break-all text-muted-foreground/80"
        data-bridge-error-raw=""
      >
        {raw}
      </p>
    </div>
  )
}

function Notice({
  title,
  body,
  action,
}: {
  title: string
  body: string
  action?: { label: string; onClick: () => void }
}) {
  return (
    <div
      role="status"
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="max-w-md text-xs text-muted-foreground">{body}</p>
      {action ? (
        <button
          type="button"
          className="mt-1 inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-foreground hover:bg-primary/8"
          onClick={action.onClick}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {action.label}
        </button>
      ) : null}
    </div>
  )
}
