// 机器人推送哪些事件（`chat_event_filter`，渠道和 Webhook 共用）：没存过时按
// 哪些算、改了以后怎么存。从「消息渠道 → 事件」原样搬出来，规则没变。

export const CHAT_EVENT_IDS = [
  "user_prompt_sent",
  "turn_complete",
  "error",
  "permission_request",
  "question_request",
] as const

export type ChatEventId = (typeof CHAT_EVENT_IDS)[number]

// Events that export user-authored content (the prompt text itself) to external
// sinks — IM channels, webhooks, the outbound message log. They are OFF in the
// default ("all events") filter: a null/absent filter does NOT include them, so
// an existing install does not begin forwarding prompt text after upgrade. The
// user must enable them deliberately, which persists an explicit filter list.
// Mirrors the backend `DEFAULT_OFF_EVENTS` (chat_channel/event_subscriber.rs).
const DEFAULT_OFF_IDS: ReadonlySet<string> = new Set(["user_prompt_sent"])
const DEFAULT_ON_IDS = CHAT_EVENT_IDS.filter((id) => !DEFAULT_OFF_IDS.has(id))

export function parseChatEventFilter(stored: string[] | null): Set<string> {
  // null = the default set (everything EXCEPT the opt-in events).
  return new Set<string>(stored ?? DEFAULT_ON_IDS)
}

/**
 * Collapse to the null "default" sentinel ONLY when the selection is exactly
 * the default-on set. Any other selection (an opt-in event enabled, or a
 * default-on event disabled) must persist as an explicit list so it
 * round-trips — null would otherwise re-exclude opt-in events on reload (see
 * backend DEFAULT_OFF_EVENTS).
 */
export function serializeChatEventFilter(
  enabled: ReadonlySet<string>
): string[] | null {
  const isDefault =
    enabled.size === DEFAULT_ON_IDS.length &&
    DEFAULT_ON_IDS.every((id) => enabled.has(id))
  return isDefault ? null : [...enabled]
}
