import { acpListAgents } from "@/lib/api"
import type { AgentType, OwnEndpoint } from "@/lib/types"

/**
 * The user's own address and models, as the server kept them when a save bound
 * `agentType` to a provider. The save does not answer with them, and without
 * them an unbind on the same page would have nothing to go back to.
 */
export async function keptOwnEndpoint(
  agentType: AgentType
): Promise<OwnEndpoint | null> {
  try {
    const agents = await acpListAgents()
    const agent = agents.find((one) => one.agent_type === agentType)
    return agent?.own_endpoint ?? null
  } catch (err) {
    // The save itself went through; opening the page again reads them.
    console.error(`[Settings] read ${agentType}'s own endpoint failed:`, err)
    return null
  }
}
