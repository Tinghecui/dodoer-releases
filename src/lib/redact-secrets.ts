// 导出会话前遮掉密钥（#2581）：内部令牌（`CODEG_MCP_TOKEN`、`--token`）和常见的
// 密码、密钥写法（password=…、api_key: …、Bearer …、JWT）都换成 <redacted>。
// 带厂商固定前缀、单独出现的密钥（sk-ant-…、ghp_…、AKIA… 这些）也整段遮掉（#3186），
// 前缀表照控制面分享对话时用的遮挡挑常见的抄一份。
// 和遥测的 scrubText 不同，这里只遮密钥本身，路径、网址、邮箱照常保留。
// 宁可多遮一点：偶尔把只是长得像的文字也遮掉，可以接受。

import { JWT_RE, REDACTED } from "@/lib/telemetry/scrub"

const SECRET_WORDS =
  "token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization"

// 值：到空白、引号、反斜杠（JSON 里转义的引号）、分隔符或已经遮过的 `<` 为止。
// 中文标点（顿号、全角逗号句号、中文引号省略号这些）也算结尾，不然用「、」连着写的
// 下一段会被一起吞掉（#3105）。汉字本身仍算值：中文写的密码照样要遮。
// 反引号（\x60）也算结尾：行内代码 `--token abc` 收尾的反引号不能被一起遮掉（#3162）。
const VALUE = String.raw`[^\s"'\\&,;<\x60\u2018\u2019\u201C\u201D\u2026\u3000-\u303F\uFF00-\uFFEF]+`
// 值前面可以带的开引号：英文引号，以及中文的“ ‘ 「 『 和全角引号。
// 中文引号算值的结尾，所以开引号要在这里先吃掉，否则值是空的、整段不遮。
const OPEN_QUOTE = String.raw`["'\u2018\u201C\u300C\u300E\uFF02\uFF07]`

/** `--token <值>`、`--token=<值>`、`--api-key …`、`--token-file …` 这类命令行参数。
 *  值外面可以带引号（`--token "…"`、`--password '…'`），JSON 里转义过的 `\"` 也认。
 *  JSON 数组里的写法（`"--token-file","/tmp/…"`，如 `--mcp-config` 的 args）也认：
 *  参数名的收尾引号、逗号、值的开头引号一起算分隔符，替换后 JSON 仍能解析。
 *  但分隔符后面是对象键（值后紧跟引号再跟冒号）时不算：那是命令以 `--token`
 *  结尾、下一个字段名（如 `"description":`），不是参数值（#3138）。
 *  前瞻放在值之前，放在后面会回溯成更短的值而照样匹配。
 *  参数名和值之间只认同一行的空格、制表符：`--token` 在行尾时，下一行（比如代码块
 *  结束的 ```）不是它的值（#3162）。JSON 数组那支照旧允许换行：两边都有引号，
 *  格式化过的 JSON 里参数名和值本来就分两行。 */
const SECRET_FLAG_RE = new RegExp(
  String.raw`(--(?:[a-z0-9]+-)*(?:token|secret|password|passwd|api-?key|access-?key)(?:-file)?)((?:[ \t]+|=)\\?${OPEN_QUOTE}?|\\?["']\s*,\s*\\?["'](?!${VALUE}\\?["']\s*:))(${VALUE})`,
  "gi"
)

/** `CODEG_MCP_TOKEN=…`、`"CODEG_MCP_TOKEN":"…"`、`password: …`、`api_key=…`：
 *  名字以这些词结尾、紧跟 `=` 或 `:` 的值。JSON 字符串里转义过的引号也认。
 *  值是 `Bearer`/`Basic` 这个整词时不遮：后面跟令牌的留给 {@link AUTH_SCHEME_RE} 处理，
 *  后面跟反引号、行尾的是讲解里提到的写法（「`Authorization: Bearer` header」，#3207）。
 *  `=`、`:` 前后只认同一行的空格、制表符，`password:` 在行尾时下一行不算值（#3162）。 */
const SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`\b([A-Za-z0-9_.-]*?(?:${SECRET_WORDS}))(\\?["']?[ \t]*[:=][ \t]*\\?${OPEN_QUOTE}?)(?!(?:bearer|basic)(?![A-Za-z0-9_-]))(${VALUE})`,
  "gi"
)

/** `Bearer …`、`Basic …` 后面的令牌。和遥测那条不同（#3207）：scheme 和值之间只认
 *  同一行的空格、制表符；值是普通英文单词时不遮（见 {@link redactAuthScheme}）。 */
const AUTH_SCHEME_RE = /\b(bearer|basic)([ \t]+)([A-Za-z0-9._~+/=-]+)/gi

// 普通单词：首字母可大写、其余全小写，或者全大写。真正的令牌带数字、符号或大小写混排。
const PLAIN_WORD_RE = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/

/** 值末尾的句点是句子的标点，不算令牌，留在原处；去掉以后是不到 16 个字符的普通单词
 *  （「the Bearer header.」「Bearer token」）就是讲解文字，原样保留。 */
function redactAuthScheme(
  match: string,
  scheme: string,
  gap: string,
  value: string
): string {
  const core = value.replace(/\.+$/, "")
  if (core === "" || (core.length < 16 && PLAIN_WORD_RE.test(core))) {
    return match
  }
  return `${scheme}${gap}${REDACTED}${value.slice(core.length)}`
}

// 前缀前面不能紧挨着字母、数字、`_`、`-`：不然是从更长的词中间截出来的（如 risk-…）。
const WORD_EDGE = String.raw`(?<![A-Za-z0-9_-])`
// AWS、Google 的前缀是大写字母开头，可能夹在一段 base64 里，前面再多排除 + / =。
const B64_EDGE = String.raw`(?<![A-Za-z0-9+/=_-])`

/** 带厂商固定前缀的密钥，整段换成 <redacted>。只取前缀加够长的主体，前后文字不动。 */
const KNOWN_TOKEN_RE = new RegExp(
  [
    // Anthropic、OpenAI（新旧两种）、OpenRouter，和照着 sk- 起名的各种中转
    String.raw`${WORD_EDGE}sk-(?:ant|proj|or)-[A-Za-z0-9_-]{16,}`,
    String.raw`${WORD_EDGE}sk-[A-Za-z0-9_-]{16,}`,
    // Stripe、xAI、Groq、Hugging Face、npm
    String.raw`${WORD_EDGE}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`,
    String.raw`${WORD_EDGE}xai-[A-Za-z0-9]{20,}`,
    String.raw`${WORD_EDGE}gsk_[A-Za-z0-9]{30,}`,
    String.raw`${WORD_EDGE}hf_[A-Za-z0-9]{30,}`,
    String.raw`${WORD_EDGE}npm_[A-Za-z0-9]{36,}`,
    // GitHub、GitLab、Slack
    String.raw`${WORD_EDGE}gh[pousr]_[A-Za-z0-9]{30,}`,
    String.raw`${WORD_EDGE}github_pat_[A-Za-z0-9_]{30,}`,
    String.raw`${WORD_EDGE}gl(?:pat|dt|rt|cbt|ptt|ft|soat)-[A-Za-z0-9_-]{20,}`,
    String.raw`${WORD_EDGE}(?:xox[abeors]|xapp)-[A-Za-z0-9-]{10,}`,
    // Google API key、AWS access key id
    String.raw`${B64_EDGE}AIza[A-Za-z0-9_-]{30,}`,
    String.raw`${B64_EDGE}(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])`,
  ].join("|"),
  "g"
)

/** 光是 `sk-` 开头太宽：全小写、没有数字的（如 sk-some-long-package-name）不算密钥。 */
function redactKnownToken(match: string): string {
  if (/^sk-(?!(?:ant|proj|or)-)/.test(match) && !/[0-9A-Z]/.test(match)) {
    return match
  }
  return REDACTED
}

/** 遮掉一段文字里的密钥，其余原样保留。 */
export function redactSecrets(text: string): string {
  return text
    .replace(KNOWN_TOKEN_RE, redactKnownToken)
    .replace(JWT_RE, REDACTED)
    .replace(AUTH_SCHEME_RE, redactAuthScheme)
    .replace(SECRET_FLAG_RE, `$1$2${REDACTED}`)
    .replace(SECRET_ASSIGNMENT_RE, `$1$2${REDACTED}`)
}
