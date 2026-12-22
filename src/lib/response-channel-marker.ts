/**
 * 智能体（模型或中转服务）偶尔把内部的输出通道标记漏在回复正文最开头，
 * 形如 `<response_channel>final_output>`（#3243）。只认开头这一种完整形态，
 * 只去一次；正文中间出现的原样保留。后端解析历史和实时快照用同一条规则
 * （src-tauri/src/parsers/claude.rs 的 strip_leading_response_channel_marker）。
 */
const LEADING_RESPONSE_CHANNEL_MARKER = /^\s*<response_channel>[a-z_]+>/

export function stripLeadingResponseChannelMarker(text: string): string {
  const match = LEADING_RESPONSE_CHANNEL_MARKER.exec(text)
  return match ? text.slice(match[0].length) : text
}
