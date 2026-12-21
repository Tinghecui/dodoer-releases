import type {
  ContentBlock,
  DbConversationSummary,
  MessageTurn,
  SessionStats,
  TurnUsage,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { downloadImage } from "@/lib/image-download"
import { saveTextFile, type SaveFileResult } from "@/lib/save-file"
import { toPng } from "html-to-image"
import { PRODUCT_NAME } from "@/lib/cowork/brand"
import { redactSecrets } from "@/lib/redact-secrets"

/** Outcome of an export operation — see {@link SaveFileResult}. */
export type ExportResult = SaveFileResult

export interface ExportLabels {
  untitledConversation: string
  agent: string
  model: string
  status: string
  started: string
  updated: string
  tokens: string
  duration: string
  inputTokens: string
  outputTokens: string
  cacheRead: string
  cacheWrite: string
  user: string
  assistant: string
  system: string
  toolResult: string
  toolError: string
  turnFailed: string
  /** 排队区里没发出的用户消息的标记（#3212）。 */
  unsent: string
  statusLabels: Record<string, string>
  /** 侧栏的状态说法（本轮未完成、被打断、任务已删除），见 `conversationStatusLabelKey`。 */
  sidebarStatusLabels: Record<string, string>
}

/** 排队区里还没发出的一条用户消息（发送失败的带失败原文）。 */
export interface ExportUnsentMessage {
  text: string
  failureMessage: string | null
}

export interface ExportConversationData {
  summary: DbConversationSummary
  turns: MessageTurn[]
  sessionStats?: SessionStats | null
  labels: ExportLabels
  /** 和侧栏一致的状态文字（#3212）；没有时退回按 `statusLabels` 翻译。 */
  statusText?: string
  /** 排队区里没发出的用户消息，写在正文末尾，标「未发出」（#3212）。 */
  unsentMessages?: ExportUnsentMessage[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeExportFilename(title: string | null, ext: string): string {
  const date = new Date().toISOString().slice(0, 10)
  const base = (title ?? "conversation")
    .replace(/[/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50)
  return `${base}-${date}.${ext}`
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (isNaN(date.getTime())) return iso
  return date.toLocaleString()
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainSeconds = seconds % 60
  if (minutes < 60) return `${minutes}m ${remainSeconds}s`
  const hours = Math.floor(minutes / 60)
  const remainMinutes = minutes % 60
  return `${hours}h ${remainMinutes}m`
}

function formatTokens(usage: TurnUsage, labels: ExportLabels): string {
  const parts: string[] = []
  parts.push(`${labels.inputTokens}: ${usage.input_tokens.toLocaleString()}`)
  parts.push(`${labels.outputTokens}: ${usage.output_tokens.toLocaleString()}`)
  if (usage.cache_read_input_tokens > 0)
    parts.push(
      `${labels.cacheRead}: ${usage.cache_read_input_tokens.toLocaleString()}`
    )
  if (usage.cache_creation_input_tokens > 0)
    parts.push(
      `${labels.cacheWrite}: ${usage.cache_creation_input_tokens.toLocaleString()}`
    )
  return parts.join(" | ")
}

/** Markdown 表格的一个格子：竖线转义成 \|、换行换成空格，不然 GFM 会把它拆成
 *  好几格或断开这一行（#3211）。 */
function mdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/bmp",
])

function sanitizeMimeType(mime: string): string {
  const lower = mime.toLowerCase().trim()
  return ALLOWED_IMAGE_MIMES.has(lower) ? lower : "image/png"
}

function localizeStatus(
  status: string,
  labels: ExportLabels,
  statusText?: string
): string {
  if (statusText) return statusText
  return labels.statusLabels[status] ?? status
}

/** 没发出的消息先遮掉密钥，空的不写。 */
function redactUnsent(
  messages: ExportUnsentMessage[] | undefined
): ExportUnsentMessage[] {
  return (messages ?? [])
    .map((m) => ({
      text: redactSecrets(m.text),
      failureMessage:
        m.failureMessage == null ? null : redactSecrets(m.failureMessage),
    }))
    .filter((m) => m.text.trim().length > 0)
}

function unsentRoleLabel(labels: ExportLabels): string {
  return `${labels.user} · ${labels.unsent}`
}

function localizeRole(role: string, labels: ExportLabels): string {
  switch (role) {
    case "user":
      return labels.user
    case "assistant":
      return labels.assistant
    case "system":
      return labels.system
    default:
      return role
  }
}

/** 导出前把消息里的密钥遮掉（#2581）：文字、思考、工具的输入和输出、失败说明、
 *  生成图片的提示词都过一遍；图片数据不动。 */
function redactBlock(block: ContentBlock): ContentBlock {
  switch (block.type) {
    case "text":
    case "thinking":
      return { ...block, text: redactSecrets(block.text) }
    case "tool_use":
      return {
        ...block,
        input_preview:
          block.input_preview == null
            ? block.input_preview
            : redactSecrets(block.input_preview),
      }
    case "tool_result":
      return {
        ...block,
        output_preview:
          block.output_preview == null
            ? block.output_preview
            : redactSecrets(block.output_preview),
      }
    case "turn_error":
      return { ...block, message: redactSecrets(block.message) }
    case "image_generation":
      return block.revised_prompt
        ? { ...block, revised_prompt: redactSecrets(block.revised_prompt) }
        : block
    default:
      return block
  }
}

function redactTurns(turns: MessageTurn[]): MessageTurn[] {
  return turns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map(redactBlock),
  }))
}

// ---------------------------------------------------------------------------
// Tool call formatting helpers
// ---------------------------------------------------------------------------

function formatToolName(name: string): string {
  return name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
}

function formatToolContent(raw: string | null): string {
  if (!raw) return ""
  const trimmed = raw.trim()
  if (!trimmed) return ""

  // Try to parse JSON and format as key-value summary
  try {
    const parsed = JSON.parse(trimmed)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return Object.entries(parsed)
        .filter(([, v]) => v != null && v !== "")
        .map(([k, v]) => {
          const val = typeof v === "string" ? v : JSON.stringify(v)
          const display = val.length > 200 ? val.slice(0, 200) + "..." : val
          return `${k}: ${display}`
        })
        .join("\n")
    }
  } catch {
    // Not JSON — use as-is
  }

  if (trimmed.length > 500) return trimmed.slice(0, 500) + "..."
  return trimmed
}

// ---------------------------------------------------------------------------
// Content block formatters
// ---------------------------------------------------------------------------

function blocksToMarkdown(
  blocks: ContentBlock[],
  labels: ExportLabels
): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text
        case "thinking":
          if (block.text.trim().length === 0) return ""
          return block.text
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")
        case "tool_use": {
          const name = formatToolName(block.tool_name)
          const content = formatToolContent(block.input_preview)
          if (!content) return `> **${name}**`
          return `> **${name}**\n>\n${content
            .split("\n")
            .map((line) => `> \`${line}\``)
            .join("\n")}`
        }
        case "tool_result": {
          const content = formatToolContent(block.output_preview)
          const label = block.is_error ? labels.toolError : labels.toolResult
          if (!content) return `> *${label}*`
          return `> *${label}:*\n>\n${content
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")}`
        }
        case "image":
          return `![image](data:${sanitizeMimeType(block.mime_type)};base64,${block.data})`
        case "image_generation": {
          const lines: string[] = []
          if (block.revised_prompt && block.revised_prompt.trim().length > 0) {
            lines.push(`> _Revised prompt:_ ${block.revised_prompt.trim()}`)
          }
          if (block.image) {
            lines.push(
              `![image](data:${sanitizeMimeType(block.image.mime_type)};base64,${block.image.data})`
            )
          }
          return lines.join("\n\n")
        }
        case "turn_error":
          return `> **${labels.turnFailed}**\n>\n${block.message
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")}`
        default:
          return ""
      }
    })
    .filter(Boolean)
    .join("\n\n")
}

/** 把一段 Markdown 渲染成 HTML 串；不开 rehype-raw，原文里的 HTML 照样转义。 */
type MarkdownRenderer = (text: string) => string

// 只有导出时才用得到，按需加载，不进页面的首屏包。
async function loadMarkdownRenderer(): Promise<MarkdownRenderer> {
  const [{ createElement }, { renderToStaticMarkup }, md, gfm] =
    await Promise.all([
      import("react"),
      import("react-dom/server"),
      import("react-markdown"),
      import("remark-gfm"),
    ])
  return (text) =>
    renderToStaticMarkup(
      createElement(md.default, { remarkPlugins: [gfm.default] }, text)
    )
}

function blocksToHtml(
  blocks: ContentBlock[],
  labels: ExportLabels,
  renderMarkdown: MarkdownRenderer | null
): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          // 智能体的回复按 Markdown 渲染；用户自己打的字和界面上一样原样显示。
          if (renderMarkdown) {
            if (block.text.trim().length === 0) return ""
            return `<div class="markdown">${renderMarkdown(block.text)}</div>`
          }
          return `<div class="text-block">${escapeHtml(block.text).replace(/\n/g, "<br>")}</div>`
        case "thinking":
          if (block.text.trim().length === 0) return ""
          return `<blockquote class="thinking">${escapeHtml(block.text).replace(/\n/g, "<br>")}</blockquote>`
        case "tool_use": {
          const name = formatToolName(block.tool_name)
          const content = formatToolContent(block.input_preview)
          return `<details class="tool-use"><summary class="tool-summary">${escapeHtml(name)}</summary>${content ? `<div class="tool-content">${escapeHtml(content).replace(/\n/g, "<br>")}</div>` : ""}</details>`
        }
        case "tool_result": {
          const content = formatToolContent(block.output_preview)
          const label = block.is_error ? labels.toolError : labels.toolResult
          return `<details class="tool-result ${block.is_error ? "error" : ""}"><summary class="tool-summary">${escapeHtml(label)}</summary>${content ? `<div class="tool-content">${escapeHtml(content).replace(/\n/g, "<br>")}</div>` : ""}</details>`
        }
        case "image":
          return `<div class="image-block"><img src="data:${sanitizeMimeType(block.mime_type)};base64,${escapeHtml(block.data)}" alt="image" style="max-width:100%;border-radius:8px;" /></div>`
        case "image_generation": {
          const parts: string[] = ['<div class="image-generation-block">']
          if (block.revised_prompt && block.revised_prompt.trim().length > 0) {
            parts.push(
              `<blockquote class="image-generation-prompt"><em>Revised prompt:</em> ${escapeHtml(block.revised_prompt.trim()).replace(/\n/g, "<br>")}</blockquote>`
            )
          }
          if (block.image) {
            parts.push(
              `<img src="data:${sanitizeMimeType(block.image.mime_type)};base64,${escapeHtml(block.image.data)}" alt="image" style="max-width:100%;border-radius:8px;" />`
            )
          }
          parts.push("</div>")
          return parts.join("")
        }
        case "turn_error":
          return `<div class="turn-error"><strong>${escapeHtml(labels.turnFailed)}</strong><br>${escapeHtml(block.message).replace(/\n/g, "<br>")}</div>`
        default:
          return ""
      }
    })
    .filter(Boolean)
    .join("\n")
}

// ---------------------------------------------------------------------------
// Metadata formatters
// ---------------------------------------------------------------------------

function metadataMarkdown(
  summary: DbConversationSummary,
  labels: ExportLabels,
  stats?: SessionStats | null,
  statusText?: string
): string {
  const lines: string[] = []
  lines.push(`# ${summary.title ?? labels.untitledConversation}`)
  lines.push("")
  lines.push(`| | |`)
  lines.push(`|---|---|`)
  lines.push(
    `| **${labels.agent}** | ${mdCell(getAgentLabel(summary.agent_type) ?? summary.agent_type)} |`
  )
  if (summary.model)
    lines.push(`| **${labels.model}** | ${mdCell(summary.model)} |`)
  lines.push(
    `| **${labels.status}** | ${mdCell(localizeStatus(summary.status, labels, statusText))} |`
  )
  lines.push(
    `| **${labels.started}** | ${mdCell(formatTimestamp(summary.created_at))} |`
  )
  if (summary.updated_at)
    lines.push(
      `| **${labels.updated}** | ${mdCell(formatTimestamp(summary.updated_at))} |`
    )
  if (stats?.total_usage)
    lines.push(
      `| **${labels.tokens}** | ${mdCell(formatTokens(stats.total_usage, labels))} |`
    )
  if (stats?.total_duration_ms)
    lines.push(
      `| **${labels.duration}** | ${mdCell(formatDuration(stats.total_duration_ms))} |`
    )
  return lines.join("\n")
}

function metadataHtml(
  summary: DbConversationSummary,
  labels: ExportLabels,
  stats?: SessionStats | null,
  statusText?: string
): string {
  const rows: string[] = []
  rows.push(
    `<tr><td>${escapeHtml(labels.agent)}</td><td>${escapeHtml(getAgentLabel(summary.agent_type) ?? summary.agent_type)}</td></tr>`
  )
  if (summary.model)
    rows.push(
      `<tr><td>${escapeHtml(labels.model)}</td><td>${escapeHtml(summary.model)}</td></tr>`
    )
  rows.push(
    `<tr><td>${escapeHtml(labels.status)}</td><td>${escapeHtml(localizeStatus(summary.status, labels, statusText))}</td></tr>`
  )
  rows.push(
    `<tr><td>${escapeHtml(labels.started)}</td><td>${escapeHtml(formatTimestamp(summary.created_at))}</td></tr>`
  )
  if (summary.updated_at)
    rows.push(
      `<tr><td>${escapeHtml(labels.updated)}</td><td>${escapeHtml(formatTimestamp(summary.updated_at))}</td></tr>`
    )
  if (stats?.total_usage)
    rows.push(
      `<tr><td>${escapeHtml(labels.tokens)}</td><td>${escapeHtml(formatTokens(stats.total_usage, labels))}</td></tr>`
    )
  if (stats?.total_duration_ms)
    rows.push(
      `<tr><td>${escapeHtml(labels.duration)}</td><td>${escapeHtml(formatDuration(stats.total_duration_ms))}</td></tr>`
    )

  return `<header>
<h1>${escapeHtml(summary.title ?? labels.untitledConversation)}</h1>
<table class="meta">${rows.join("")}</table>
</header>`
}

// ---------------------------------------------------------------------------
// HTML template
// ---------------------------------------------------------------------------

const HTML_STYLES = `
body{margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#f9fafb;color:#111827;line-height:1.6}
.container{max-width:800px;margin:0 auto;padding:24px}
header{margin-bottom:24px}
h1{font-size:1.5rem;margin:0 0 16px}
.meta{width:100%;border-collapse:collapse;margin-bottom:0;background:#f3f4f6;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb}
.meta td{padding:6px 12px;font-size:0.875rem}
.meta td:first-child{font-weight:600;white-space:nowrap;width:100px}
.message{margin-bottom:16px;padding:12px 16px;border-radius:12px;border:1px solid #e5e7eb;background:#fff}
.message.user{background:#eff6ff;border-color:#bfdbfe}
.message.assistant{background:#fff}
.message.system{background:#fefce8;border-color:#fde68a}
.role{font-weight:700;font-size:0.75rem;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:4px;opacity:0.7}
.turn-meta{font-size:0.75rem;color:#6b7280;margin-bottom:8px}
.text-block{white-space:pre-wrap;word-break:break-word}
.thinking{border-left:3px solid #9ca3af;padding:8px 12px;margin:8px 0;color:#6b7280;font-style:italic;background:#f9fafb;border-radius:0 8px 8px 0}
.tool-use,.tool-result{background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;margin:8px 0;font-size:0.875rem}
.tool-summary{padding:8px 12px;cursor:pointer;font-weight:600;font-size:0.75rem;user-select:none;list-style:none;display:flex;align-items:center;gap:6px}
.tool-summary::before{content:"\\25B6";font-size:0.6rem;transition:transform 0.15s}
details[open]>.tool-summary::before{transform:rotate(90deg)}
.tool-summary::-webkit-details-marker{display:none}
.tool-content{padding:4px 12px 8px;font-size:0.8125rem;color:#4b5563;border-top:1px solid #e5e7eb;line-height:1.5}
.tool-result.error{border-color:#fca5a5;background:#fef2f2}
.tool-result.error .tool-summary{color:#dc2626}
.turn-error{color:#6b7280;font-size:0.8125rem;white-space:pre-wrap;word-break:break-word}
.turn-error strong{color:#dc2626}
.message.unsent{border-style:dashed;border-color:#fca5a5}
.unsent-reason{margin-top:8px;color:#dc2626;font-size:0.8125rem;white-space:pre-wrap;word-break:break-word}
pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:0.8125rem}
.markdown{word-break:break-word}
.markdown>:first-child{margin-top:0}
.markdown>:last-child{margin-bottom:0}
.markdown p,.markdown ul,.markdown ol,.markdown blockquote,.markdown table,.markdown pre{margin:8px 0}
.markdown h1,.markdown h2,.markdown h3,.markdown h4,.markdown h5,.markdown h6{margin:16px 0 8px;line-height:1.3}
.markdown h1{font-size:1.375rem}
.markdown h2{font-size:1.25rem}
.markdown h3{font-size:1.125rem}
.markdown h4,.markdown h5,.markdown h6{font-size:1rem}
.markdown ul,.markdown ol{padding-left:24px}
.markdown code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.8125rem;background:#f3f4f6;border-radius:4px;padding:1px 4px}
.markdown pre{background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;padding:8px 12px;overflow-x:auto;white-space:pre;word-break:normal}
.markdown pre code{background:none;padding:0;border-radius:0}
.markdown blockquote{border-left:3px solid #d1d5db;padding:0 12px;color:#4b5563}
.markdown table{border-collapse:collapse;display:block;overflow-x:auto}
.markdown th,.markdown td{border:1px solid #e5e7eb;padding:4px 8px}
.markdown th{background:#f3f4f6}
.markdown a{color:#2563eb}
.markdown img{max-width:100%}
.image-block{margin:8px 0}
.footer{margin-top:24px;padding-top:12px;font-size:0.75rem;color:#9ca3af;text-align:center}
`

function buildHtmlDocument(
  data: ExportConversationData,
  renderMarkdown: MarkdownRenderer
): string {
  const { summary, turns, sessionStats, labels } = data
  const header = metadataHtml(summary, labels, sessionStats, data.statusText)
  const messages = redactTurns(turns)
    .map((turn) => {
      const body = blocksToHtml(
        turn.blocks,
        labels,
        turn.role === "user" ? null : renderMarkdown
      )
      // 一轮里没有能显示的内容（比如只有空的思考），不出只有角色名的空卡片。
      if (body.trim().length === 0) return ""

      const turnMeta: string[] = []
      turnMeta.push(formatTimestamp(turn.timestamp))
      if (turn.model) turnMeta.push(turn.model)
      if (turn.usage) turnMeta.push(formatTokens(turn.usage, labels))
      if (turn.duration_ms) turnMeta.push(formatDuration(turn.duration_ms))

      return `<div class="message ${turn.role}">
<div class="role">${escapeHtml(localizeRole(turn.role, labels))}</div>
<div class="turn-meta">${escapeHtml(turnMeta.join(" · "))}</div>
${body}
</div>`
    })
    .filter(Boolean)
    .join("\n")
  // 没发出的话写在最后，标「未发出」；发送失败的附上失败说明（#3212）。
  const unsent = redactUnsent(data.unsentMessages)
    .map(
      (m) => `<div class="message user unsent">
<div class="role">${escapeHtml(unsentRoleLabel(labels))}</div>
<div class="text-block">${escapeHtml(m.text).replace(/\n/g, "<br>")}</div>${
        m.failureMessage
          ? `\n<div class="unsent-reason">${escapeHtml(m.failureMessage).replace(/\n/g, "<br>")}</div>`
          : ""
      }
</div>`
    )
    .join("\n")
  const body = [messages, unsent].filter(Boolean).join("\n")

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(summary.title ?? labels.untitledConversation)}</title>
<style>${HTML_STYLES}</style>
</head>
<body>
<div class="container">
${header}
<main>${body}</main>
<div class="footer">${PRODUCT_NAME}</div>
</div>
</body>
</html>`
}

// ---------------------------------------------------------------------------
// Public export functions
// ---------------------------------------------------------------------------

export async function exportAsMarkdown(
  data: ExportConversationData
): Promise<ExportResult> {
  const { summary, turns, sessionStats, labels } = data
  const parts: string[] = []

  parts.push(metadataMarkdown(summary, labels, sessionStats, data.statusText))
  parts.push("\n\n---\n")

  for (const turn of redactTurns(turns)) {
    const body = blocksToMarkdown(turn.blocks, labels)
    // 和 HTML 一样，没有能显示的内容的一轮不写空标题。
    if (body.trim().length === 0) continue
    parts.push(`## ${localizeRole(turn.role, labels)}`)
    const meta: string[] = []
    meta.push(formatTimestamp(turn.timestamp))
    if (turn.model) meta.push(`${labels.model}: ${turn.model}`)
    if (turn.usage) meta.push(formatTokens(turn.usage, labels))
    if (turn.duration_ms) meta.push(formatDuration(turn.duration_ms))
    if (meta.length > 0) parts.push(`*${meta.join(" · ")}*`)
    parts.push("")
    parts.push(body)
    parts.push("")
  }

  // 没发出的话写在最后，标「未发出」；发送失败的附上失败说明（#3212）。
  for (const m of redactUnsent(data.unsentMessages)) {
    parts.push(`## ${unsentRoleLabel(labels)}`)
    parts.push("")
    parts.push(m.text)
    parts.push("")
    if (m.failureMessage) {
      parts.push(
        m.failureMessage
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")
      )
      parts.push("")
    }
  }

  parts.push("---")
  parts.push(`*${PRODUCT_NAME}*`)

  return saveTextFile({
    content: parts.join("\n"),
    suggestedName: makeExportFilename(summary.title, "md"),
    mimeType: "text/markdown",
    filterName: "Markdown",
    ext: "md",
  })
}

export async function exportAsHtml(
  data: ExportConversationData
): Promise<ExportResult> {
  return saveTextFile({
    content: buildHtmlDocument(data, await loadMarkdownRenderer()),
    suggestedName: makeExportFilename(data.summary.title, "html"),
    mimeType: "text/html",
    filterName: "HTML",
    ext: "html",
  })
}

// Safari caps at 16384, Chrome at ~32767. Use a safe limit.
const MAX_IMAGE_HEIGHT = 16000

export class ExportTooLongError extends Error {
  constructor() {
    super("Content too long for image export")
    this.name = "ExportTooLongError"
  }
}

export async function exportAsImage(
  data: ExportConversationData
): Promise<ExportResult> {
  const html = buildHtmlDocument(data, await loadMarkdownRenderer())

  const iframe = document.createElement("iframe")
  iframe.style.cssText =
    "position:fixed;left:0;top:0;width:800px;height:0;border:none;opacity:0;pointer-events:none;z-index:-1;"
  document.body.appendChild(iframe)

  let dataUrl: string
  try {
    iframe.srcdoc = html
    await new Promise<void>((resolve) => {
      iframe.onload = () => resolve()
    })

    const iframeDoc = iframe.contentDocument
    if (!iframeDoc) throw new Error("Cannot access iframe document")

    const body = iframeDoc.body
    const contentHeight = Math.min(body.scrollHeight, MAX_IMAGE_HEIGHT)
    iframe.style.height = `${contentHeight}px`

    await new Promise<void>((resolve) => {
      if (iframe.contentWindow) {
        iframe.contentWindow.requestAnimationFrame(() => resolve())
      } else {
        setTimeout(resolve, 50)
      }
    })

    const target = iframeDoc.querySelector(".container") ?? body
    try {
      dataUrl = await toPng(target as HTMLElement, {
        width: 800,
        pixelRatio: 2,
        backgroundColor: "#f9fafb",
      })
    } catch {
      throw new ExportTooLongError()
    }
  } finally {
    iframe.remove()
  }

  // `dataUrl` is a `data:image/png;base64,...` URI. `downloadImage` handles
  // desktop (Save As dialog + `save_binary_file` invoke — surfaces real
  // write failures) vs web (Blob link) and returns `false` when the user
  // cancelled the dialog.
  const commaIdx = dataUrl.indexOf(",")
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl
  const saved = await downloadImage({
    data: base64,
    mime_type: "image/png",
    suggestedName: makeExportFilename(data.summary.title, "png"),
  })
  return saved ? "saved" : "cancelled"
}
