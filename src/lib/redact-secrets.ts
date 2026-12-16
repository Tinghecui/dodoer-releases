// 导出会话前遮掉密钥（#2581）：内部令牌（`CODEG_MCP_TOKEN`、`--token`）和常见的
// 密码、密钥写法（password=…、api_key: …、Bearer …、JWT）都换成 <redacted>。
// 和遥测的 scrubText 不同，这里只遮密钥本身，路径、网址、邮箱照常保留。
// 宁可多遮一点：偶尔把只是长得像的文字也遮掉，可以接受。

import { AUTH_SCHEME_RE, JWT_RE, REDACTED } from "@/lib/telemetry/scrub"

const SECRET_WORDS =
  "token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization"

// 值：到空白、引号、反斜杠（JSON 里转义的引号）、分隔符或已经遮过的 `<` 为止。
const VALUE = String.raw`[^\s"'\\&,;<]+`

/** `--token <值>`、`--token=<值>`、`--api-key …`、`--token-file …` 这类命令行参数。
 *  值外面可以带引号（`--token "…"`、`--password '…'`），JSON 里转义过的 `\"` 也认。 */
const SECRET_FLAG_RE = new RegExp(
  String.raw`(--(?:[a-z0-9]+-)*(?:token|secret|password|passwd|api-?key|access-?key)(?:-file)?)((?:\s+|=)\\?["']?)(${VALUE})`,
  "gi"
)

/** `CODEG_MCP_TOKEN=…`、`"CODEG_MCP_TOKEN":"…"`、`password: …`、`api_key=…`：
 *  名字以这些词结尾、紧跟 `=` 或 `:` 的值。JSON 字符串里转义过的引号也认。
 *  值是 `Bearer`/`Basic` 时留给 {@link AUTH_SCHEME_RE} 处理。 */
const SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`\b([A-Za-z0-9_.-]*?(?:${SECRET_WORDS}))(\\?["']?\s*[:=]\s*\\?["']?)(?!(?:bearer|basic)\s)(${VALUE})`,
  "gi"
)

/** 遮掉一段文字里的密钥，其余原样保留。 */
export function redactSecrets(text: string): string {
  return text
    .replace(JWT_RE, REDACTED)
    .replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`)
    .replace(SECRET_FLAG_RE, `$1$2${REDACTED}`)
    .replace(SECRET_ASSIGNMENT_RE, `$1$2${REDACTED}`)
}
