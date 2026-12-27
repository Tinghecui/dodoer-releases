"use client"

// Cowork fork: which machine a settings window edits — the hook the shell and
// the pages share. See `src/lib/settings-scope.ts`; what a page shows about who
// a setting reaches is `scope-mark.tsx`.

import { useTranslations } from "next-intl"

import { useRemoteConnection } from "@/contexts/remote-connection-context"
import { detectEnvironment } from "@/lib/transport/detect"
import { localDaemonInfo } from "@/lib/transport/local-daemon"
import { settingsTargetFor, type SettingsTarget } from "@/lib/settings-scope"

export function useSettingsTarget(): SettingsTarget {
  const remote = useRemoteConnection()?.connection ?? null
  return settingsTargetFor(detectEnvironment(), localDaemonInfo(), remote)
}

/** The daemon's name as the settings window shows it. */
export function useServerLabel(target: SettingsTarget): string {
  const t = useTranslations("SettingsShell.scope")
  switch (target.kind) {
    case "remote":
      return target.serverName ?? t("server")
    case "web":
      return t("server")
    default:
      return t("localServer")
  }
}
