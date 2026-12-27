import { NOT_A_GIT_REPO_PATTERNS } from "@/i18n/git-error-patterns"
import type { AppCommandError } from "@/lib/types"
import { coworkText } from "@/lib/cowork/i18n"

type ObjectLike = Record<string, unknown>

function asObject(value: unknown): ObjectLike | null {
  return value !== null && typeof value === "object"
    ? (value as ObjectLike)
    : null
}

function normalizeString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function parseI18nParams(value: unknown): Record<string, string> | null {
  const obj = asObject(value)
  if (!obj) return null
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(obj)) {
    if (typeof raw === "string") {
      out[key] = raw
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      out[key] = String(raw)
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function parseErrorObject(value: unknown): AppCommandError | null {
  const obj = asObject(value)
  if (!obj) return null

  const code = normalizeString(obj.code)
  const message = normalizeString(obj.message)
  const detailRaw = normalizeString(obj.detail)
  const detail = detailRaw ?? null
  const i18nKey = normalizeString(obj.i18n_key)
  const i18nParams = parseI18nParams(obj.i18n_params)

  if (!code || !message) return null

  return {
    code,
    message,
    detail,
    i18n_key: i18nKey,
    i18n_params: i18nParams,
  }
}

export function extractAppCommandError(error: unknown): AppCommandError | null {
  const direct = parseErrorObject(error)
  if (direct) return direct

  const errorObject = asObject(error)
  const message = normalizeString(errorObject?.message)
  if (!message) return null

  try {
    const parsed = JSON.parse(message)
    return parseErrorObject(parsed)
  } catch {
    return null
  }
}

/**
 * Cowork fork (#2227): 服务器没有这个接口（版本比前端旧，`web/router.rs` 的
 * 兜底回 501 `not_implemented`）。网页模式下拿到的就是这个 code；桌面远端窗口
 * 经代理转一道，后端的 `AppErrorCode` 里没有它，解析不了，变成
 * `network_error`，原文放在 `detail` 里。两种都认。
 */
export function isEndpointNotImplementedError(error: unknown): boolean {
  const appError = extractAppCommandError(error)
  if (!appError) return false
  if (appError.code === "not_implemented") return true
  if (appError.code !== "network_error" || !appError.detail) return false
  try {
    return (
      parseErrorObject(JSON.parse(appError.detail))?.code === "not_implemented"
    )
  } catch {
    return false
  }
}

// Must mirror `AppErrorCode::NotAGitRepository` in src-tauri/src/app_error.rs.
// If the backend enum ever renames, both sides must change together.
export const NOT_A_GIT_REPO_CODE = "not_a_git_repository"

export function isNotAGitRepoError(error: unknown): boolean {
  const appError = extractAppCommandError(error)
  if (appError?.code === NOT_A_GIT_REPO_CODE) return true

  const candidates = [appError?.detail, appError?.message]
  return candidates.some(
    (text) =>
      typeof text === "string" &&
      NOT_A_GIT_REPO_PATTERNS.some((pattern) => pattern.test(text))
  )
}

/**
 * Cowork fork: 桌面远程代理在远端回 HTTP 401（窗口口令被拒）时，放在
 * `i18n_params.reason` 里的标记（`remote_proxy.rs` 的 `REMOTE_TOKEN_REJECTED`）。
 * 两边要一起改。
 */
export const REMOTE_TOKEN_REJECTED_REASON = "remote_token_rejected"

/**
 * Cowork fork: 远程服务器（或它前面的 nginx / 门户）拒绝了这个窗口的口令。
 * 命令自己登录失败（git 推送、provider 的 key）也是 `authentication_failed`，
 * 但不带标记，不能当成连接过期。只认标记，不按文字兜底。
 */
export function isRemoteTokenRejected(error: unknown): boolean {
  const appError = extractAppCommandError(error)
  return (
    appError?.code === "authentication_failed" &&
    appError.i18n_params?.reason === REMOTE_TOKEN_REJECTED_REASON
  )
}

/**
 * Cowork fork (#336): 门户限流（HTTP 429），网页模式的 transport 重试用完后抛
 * 这个 code。看到它的地方过几秒自己再请求一次，不用用户手动刷新。
 */
export const RATE_LIMITED_CODE = "rate_limited"

export function isRateLimitedError(error: unknown): boolean {
  return extractAppCommandError(error)?.code === RATE_LIMITED_CODE
}

/** Whether a command failed because the thing it named does not exist —
 *  `AppErrorCode::NotFound` on the backend. */
export function isNotFoundError(error: unknown): boolean {
  return extractAppCommandError(error)?.code === "not_found"
}

/**
 * Cowork fork: whether `fetch` rejected without any response — the server
 * could not be reached at all. Each engine words it differently (Chrome,
 * Firefox, Safari); a response with an error status never lands here.
 */
export function isFetchNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /^(Failed to fetch|NetworkError\b|Load failed)/.test(error.message.trim())
  )
}

/**
 * Cowork fork (#2899): 请求没进服务器——浏览器根本没拿到回应，或者前面的反代
 * （门户的 nginx）连不上后面的服务，回了没有 JSON 体的 502、503（网页传输层
 * 抛成 `{ code: "network_error", message: "HTTP 502" }`）。服务停着的时候发
 * 消息就是这样。504 不算：反代等超时了，请求可能已经送到。
 */
export function isServerUnreachableError(error: unknown): boolean {
  if (isFetchNetworkError(error)) return true
  if (!error || typeof error !== "object") return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  return (
    code === "network_error" &&
    typeof message === "string" &&
    /^HTTP (502|503)$/.test(message)
  )
}

const pageLocale = () =>
  typeof document === "undefined" ? "en" : document.documentElement.lang

/** Cowork fork: a refusal of `restore_json` (src-tauri/src/cowork.rs). Any page
 *  that saves an agent's config text can get it, so it is worded here and not
 *  in the namespace of one of them. */
function maskedItemMessage(error: AppCommandError | null): string | null {
  return error?.i18n_key === "cowork.maskedItemUnknown"
    ? coworkText(pageLocale(), "maskedItemUnknown", error.i18n_params ?? {})
    : null
}

/** Cowork fork: `refusal` in src-tauri/src/commands/provider_address.rs, the
 *  user's own key next to a model provider's address. By its text: every save
 *  command can answer with it, and theirs carry no hint of their own. */
const OWN_KEY_AT_PROVIDER =
  /this address belongs to the model provider "(.*)", but the API key is not that provider's/

function ownKeyRefusal(
  error: unknown,
  appError: AppCommandError | null
): string | null {
  const text =
    appError?.message ??
    (typeof error === "string" ? error : asObject(error)?.message)
  const name =
    typeof text === "string" ? OWN_KEY_AT_PROVIDER.exec(text)?.[1] : undefined
  return name === undefined
    ? null
    : coworkText(pageLocale(), "ownKeyAtProvider", { name })
}

export function toErrorMessage(error: unknown): string {
  const appError = extractAppCommandError(error)
  const ownKey = ownKeyRefusal(error, appError)
  if (ownKey) return ownKey
  if (appError) {
    return (
      maskedItemMessage(appError) || appError.detail?.trim() || appError.message
    )
  }

  // Cowork fork: say what happened instead of the engine's bare "Failed to
  // fetch" (#71). In the language the page is shown in; it is set on <html>
  // by the i18n provider.
  if (isFetchNetworkError(error)) {
    return coworkText(pageLocale(), "networkUnreachable")
  }

  if (error instanceof Error) {
    return error.message.trim()
  }

  if (typeof error === "string") {
    return error.trim()
  }

  // Cowork fork: 网页模式下非 2xx 时 throw 的是解析出来的错误体。门户、代理
  // 回的常是 `{ error: "..." }`，没有 code 的也可能只有 message；取其中的文字，
  // 不把整段 JSON 给用户看。
  // #2466：门户前面的 nginx 回 403 / 429 时是 `{ error: { code, message } }`，
  // message 是给人看的说明，原文照抄。只认 error 是带 message 文字的对象。
  const body = asObject(error)
  const bodyText =
    normalizeString(body?.error) ??
    normalizeString(asObject(body?.error)?.message) ??
    normalizeString(body?.message)
  if (bodyText) return bodyText

  try {
    const serialized = JSON.stringify(error)
    return serialized ? serialized.trim() : String(error)
  } catch {
    return String(error)
  }
}

/** Translator callable shape compatible with next-intl's scoped translator. */
export type AppErrorTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string

/**
 * Like `toErrorMessage`, but prefers the backend-provided i18n hint when
 * present. The translator should be scoped to the namespace whose keys the
 * backend emits (e.g. for MCP errors, a translator scoped to `McpSettings`).
 *
 * Falls back to the English `message` when the key is missing OR the
 * translator throws (e.g. unknown key in a different translator's namespace).
 */
export function toLocalizedErrorMessage(
  error: unknown,
  translate: AppErrorTranslator
): string {
  const appError = extractAppCommandError(error)
  const masked = maskedItemMessage(appError)
  if (masked) return masked
  if (appError?.i18n_key) {
    try {
      const params = appError.i18n_params ?? undefined
      const localized = translate(appError.i18n_key, params)
      const trimmed = localized.trim()
      if (trimmed && trimmed !== appError.i18n_key) {
        return trimmed
      }
    } catch {
      // fall through to non-localized path
    }
  }
  return toErrorMessage(error)
}
