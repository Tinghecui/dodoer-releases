// Where "Sign in" goes for an agent (AI QA #158).
//
// Behind the Cowork portal, the credentials of Claude Code, Codex and Grok are
// the employee's accounts kept by the control plane (cowork
// `src/runtime/codeg/accounts.ts` projects them into this server's agent
// settings). They are set up in Settings → Agents, in the "Models & accounts"
// panel on top (`ai-accounts-panel.tsx`), so "Sign in" opens that page with the
// agent's section expanded. Only a control plane too old to serve the panel
// (no `ai_accounts` capability) still sends the user to the portal's page.
// Every other agent, and every non-portal deployment, keeps the upstream
// target: the agent's settings page.

import { openSettingsWindow } from "@/lib/api"
import { isRemoteDesktopWindow, openUrl } from "@/lib/platform"
import { getServerBaseUrl } from "@/lib/transport"
import type { AgentType } from "@/lib/types"
import { COWORK_ACCOUNT_URL } from "./account"
import { aiAccountsCapable, primeAiAccountsCapability } from "./ai-accounts"
import { getCachedCoworkInfo, type CoworkInfo } from "./info"
import { requestModelsAccounts } from "./models-accounts-link"

/** The agents whose credentials the portal manages (cowork's `CODEG_AGENT`:
 *  claude → claude_code, codex → codex, grok → grok; ccr is claude_code). */
export const PORTAL_SIGN_IN_AGENTS: ReadonlySet<AgentType> = new Set<AgentType>(
  ["claude_code", "codex", "grok"]
)

/** The AI accounts part of the portal's /me. nginx answers the path on every
 *  employee domain with a 302 to the portal's /me, and the browser carries the
 *  fragment over the redirect. */
export const COWORK_AI_ACCOUNTS_URL = `${COWORK_ACCOUNT_URL}#ai-accounts`

/** 门户 AI 账户里每个智能体那一栏的锚点后缀（门户认 `#ai-accounts-<命令行>`，
 *  #2991 / #2993）。不在这里的智能体落在 AI 账户顶上。 */
const PORTAL_AI_ACCOUNT_CLI: Partial<Record<AgentType, string>> = {
  claude_code: "claude",
  codex: "codex",
  grok: "grok",
}

/** 门户 AI 账户的地址：知道是哪个智能体就停在它那一栏，否则是 AI 账户顶上。 */
export function coworkAiAccountsUrl(agentType?: AgentType | null): string {
  const cli = agentType ? PORTAL_AI_ACCOUNT_CLI[agentType] : undefined
  return cli ? `${COWORK_AI_ACCOUNTS_URL}-${cli}` : COWORK_AI_ACCOUNTS_URL
}

/** Whether `agentType`'s credentials are CoTeam's here (so "Sign in" is the
 *  models & accounts panel, not the agent's own form). `info` defaults to the
 *  cached Cowork info; unknown (not loaded yet) reads as "not portal".
 *  When they are, this also asks the control plane once whether it serves the
 *  panel: callers run this while drawing the button, so the answer is in by
 *  the time it is clicked (a click cannot wait for a request — the browser
 *  would block the window it opens). */
export function signInViaPortal(
  agentType: AgentType | null | undefined,
  info: CoworkInfo | null = getCachedCoworkInfo()
): boolean {
  const managed =
    info?.portal === true &&
    agentType != null &&
    PORTAL_SIGN_IN_AGENTS.has(agentType)
  if (managed) primeAiAccountsCapability()
  return managed
}

/** Open the portal's AI accounts in a new tab (the system browser from a
 *  desktop window bound to a remote workspace, on that workspace's domain),
 *  on `agentType`'s own section when the portal has one (#2993). */
export function openCoworkAiAccounts(agentType?: AgentType | null): void {
  const path = coworkAiAccountsUrl(agentType)
  const url = isRemoteDesktopWindow() ? `${getServerBaseUrl()}${path}` : path
  void openUrl(url).catch((err) => {
    console.error("[cowork] open AI accounts:", err)
  })
}

/** Settings → Agents on `agentType`, with its section of the models &
 *  accounts panel expanded when it has one. Works everywhere: without the
 *  panel (a local desktop workspace, an old control plane) the page still has
 *  the agent's own settings, or the note that points to the portal. */
export function openModelsAccountsSettings(agentType?: AgentType | null): void {
  requestModelsAccounts(agentType)
  openSettingsWindow("agents", { agentType: agentType ?? null }).catch(
    (err) => {
      console.error("[cowork] open agent settings:", err)
    }
  )
}

/** Where CoTeam's accounts are set up: Settings, unless the control plane is
 *  known to be too old to serve the panel there — then the portal's page, as
 *  before. Not known yet reads as Settings. */
export function openModelsAndAccounts(agentType?: AgentType | null): void {
  if (aiAccountsCapable() === false) {
    openCoworkAiAccounts(agentType)
    return
  }
  openModelsAccountsSettings(agentType)
}

/** "Sign in" for `agentType`: models & accounts when CoTeam manages its
 *  credentials (see {@link signInViaPortal}), otherwise the agent's settings
 *  page. */
export function openAgentSignIn(agentType: AgentType | null | undefined): void {
  if (signInViaPortal(agentType)) {
    openModelsAndAccounts(agentType)
    return
  }
  openSettingsWindow("agents", { agentType: agentType ?? null }).catch(
    (err) => {
      console.error("[cowork] open agent settings:", err)
    }
  )
}

/**
 * Whether a failed turn's own words (`turn_error`, what a reopened
 * conversation reads from the agent's record) say the agent is not signed in.
 * claude-agent-acp settles the same texts as `auth_required` ("Not logged in ·
 * Please run /login", "Invalid API key · Please run /login", "Login expired ·
 * Run /login …"); a usage-limit banner that mentions /login is not one.
 */
export function isSignInFailureText(message: string): boolean {
  const text = message.trim()
  if (!text) return false
  if (/\blimit\b/i.test(text)) return false
  return (
    /\bnot logged in\b/i.test(text) ||
    /\brun \/login\b/i.test(text) ||
    /\blogin expired\b/i.test(text) ||
    /\binvalid api key\b/i.test(text) ||
    /\bauthentication_error\b/i.test(text)
  )
}
