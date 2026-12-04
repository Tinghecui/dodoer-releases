// 团队功能（CoTeam）报错时给员工看的那一句（#1390 完成标准 4）：按错误码写
// 人话，不出现服务端写给开发者的原文；原文只用 console.warn 记一行方便排查。

import type { CoworkTeamError } from "@/lib/cowork/team"

/** `CoworkTeam` 命名空间里报错用的几条文案。 */
export type TeamErrorKey =
  | "errorNotFound"
  | "errorForbidden"
  | "errorSharingDisabled"
  | "errorRateLimited"
  | "errorInvalid"
  | "errorGeneric"

const KEYS: Record<string, TeamErrorKey> = {
  not_found: "errorNotFound",
  forbidden: "errorForbidden",
  sharing_disabled: "errorSharingDisabled",
  rate_limited: "errorRateLimited",
}

/**
 * 错误码对应的那句人话；不认识的（`invalid`、`unknown`、网络断了等）一律
 * 「出了点问题，稍后再试」。`t` 是 `CoworkTeam` 命名空间的翻译函数。
 *
 * `input`：这次失败的是发出用户写的内容（发留言、带说明分享）。这时 `invalid`
 * 是内容没过服务端的校验（比如超了字数），再试也不会成功，要说改一下内容
 * （#1466）；读取、删除这类操作的 `invalid` 是请求参数的问题，照旧说通用的那句。
 */
export function teamErrorText(
  code: string,
  t: (key: TeamErrorKey) => string,
  options: { input?: boolean } = {}
): string {
  if (options.input && code === "invalid") return t("errorInvalid")
  return t(KEYS[code] ?? "errorGeneric")
}

/**
 * 把一次失败记一行日志（带服务端原文），返回界面上要存的错误码。`where` 是
 * 出错的地方，只给排查的人看。
 */
export function noteTeamError(where: string, e: CoworkTeamError): string {
  console.warn(`[cowork-team] ${where} failed: ${e.code} ${e.message}`)
  return e.code || "unknown"
}
