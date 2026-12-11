import type { useTranslations } from "next-intl"
import { extractAppCommandError, toErrorMessage } from "@/lib/app-error"
import { isRequestTimedOut } from "@/lib/cowork/uncertain-send"

type ProjectBootT = ReturnType<typeof useTranslations<"ProjectBoot">>

/**
 * 「创建项目」失败时给用户看的说明（shadcn 和 HyperFrames 两个入口共用）。
 * 后端的错误码翻成当前语言；认不出来的错误码才退回后端的英文原文。
 */
export function projectCreateErrorMessage(
  err: unknown,
  t: ProjectBootT
): string {
  // 网页请求等超时放弃了，后台可能还在建或已经建好（#2092），不能说成失败。
  if (isRequestTimedOut(err)) return t("errors.createTimedOut")
  const appErr = extractAppCommandError(err)
  // 桌面远端窗口经 app 转发，等超时报的是 network_error，原因在 detail 里
  // （reqwest 的「operation timed out」），同样不能说成失败。
  if (
    appErr?.code === "network_error" &&
    /timed out/i.test(appErr.detail ?? "")
  ) {
    return t("errors.createTimedOut")
  }
  switch (appErr?.code) {
    case "already_exists":
      return t("errors.directoryExists")
    case "not_found":
      // 后端在启动脚手架命令前先查保存目录，不存在时报 not_found。
      return t("errors.saveDirectoryMissing")
    case "permission_denied":
      // 保存目录存在但读不了（上级目录没权限），不能说成「不存在」。
      return t("errors.saveDirectoryNoPermission")
    case "dependency_missing":
      return t("errors.toolMissing")
    case "external_command_failed":
      return t("errors.commandFailed")
    default:
      return toErrorMessage(err)
  }
}
