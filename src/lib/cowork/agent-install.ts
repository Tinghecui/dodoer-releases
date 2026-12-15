// 智能体装上了但没装完整时的那句提示（#1111）。
//
// 后端认出来的 `agent_install_broken`：比如 codex-acp 拉起的嵌套 Codex 缺了本机
// 平台的程序包，一启动就退出。门户后面的智能体是管理员统一装的，员工在设置里
// 修不好，所以提示指向管理员和门户的 Agent 页；别的部署照旧指向智能体设置。

import { toast } from "sonner"

import { getServerBaseUrl } from "@/lib/transport"
import { copyTextToClipboard } from "@/lib/utils"

import type { CoworkTextKey } from "./i18n"
import { getCachedCoworkInfo, type CoworkInfo } from "./info"

/** 这句提示用哪条文字。`info` 默认读缓存的 Cowork 信息，还没读到算「不在门户后面」。 */
export function agentInstallBrokenTextKey(
  info: CoworkInfo | null = getCachedCoworkInfo()
): CoworkTextKey {
  return info?.portal === true
    ? "agentInstallBrokenPortal"
    : "agentInstallBroken"
}

/** 门户模式：工作区在 CoTeam 门户后面。还没读到算「不在门户后面」。 */
export function isPortalMode(
  info: CoworkInfo | null = getCachedCoworkInfo()
): boolean {
  return info?.portal === true
}

type CoworkT = (key: CoworkTextKey, values?: Record<string, string>) => string

/**
 * 这台服务器的主机名（带端口，管理员靠它认出是哪台）。取 transport 连的服务器：
 * 桌面端连远端门户时页面地址是 localhost / tauri.localhost，不能用。解析不了时
 * 是空字符串。
 */
function currentServer(): string {
  try {
    return new URL(getServerBaseUrl()).host
  } catch {
    return ""
  }
}

/**
 * 交给管理员的那段说明（#2985）：哪台服务器上的哪个智能体要装或重装。
 * `server` 默认取连着的服务器地址。
 */
export function agentInstallAdminNote(
  coworkT: CoworkT,
  agent: string,
  server: string = currentServer()
): string {
  return coworkT("agentInstallAdminNote", {
    agent,
    server: server || coworkT("agentInstallAdminNoteThisServer"),
  })
}

/**
 * 门户模式下智能体没装、装坏时员工侧的按钮（#2985）：命令行和适配器是全机
 * 装一份的，员工在智能体设置里修不好，所以不给打开设置，给「复制给管理员」：
 * 把说明复制到剪贴板，提示已复制（复制不了的提示失败）。
 */
export function copyForAdminAction(
  coworkT: CoworkT,
  agent: string
): { label: string; onClick: () => void } {
  return {
    label: coworkT("agentInstallCopyForAdmin"),
    onClick: () => {
      void copyTextToClipboard(agentInstallAdminNote(coworkT, agent)).then(
        (ok) => {
          if (ok) toast.success(coworkT("agentInstallAdminNoteCopied"))
          else toast.error(coworkT("agentInstallAdminNoteCopyFailed"))
        }
      )
    },
  }
}

/**
 * 智能体用不了时那个按钮做什么（#2985，会话面板的输入框红条和排队区）：门户
 * 模式下没装的，给「复制给管理员」；别的（不在门户后面、已禁用、连不上）照旧
 * 打开智能体设置——已禁用的员工自己能去启用。
 */
export function agentInstallFixAction(opts: {
  portal: boolean
  notInstalled: boolean
  coworkT: CoworkT
  agent: string
  openSettingsLabel: string
  openSettings: () => void
}): { label: string; onClick: () => void } {
  if (opts.portal && opts.notInstalled) {
    return copyForAdminAction(opts.coworkT, opts.agent)
  }
  return { label: opts.openSettingsLabel, onClick: opts.openSettings }
}
