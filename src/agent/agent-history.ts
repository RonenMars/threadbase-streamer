import type { ConversationTurn } from "@threadbase-sh/agent-types";
import type { AgentRunsRepository } from "../db/repositories/agent-runs.repository";
import type { ConversationWriter } from "./conversation-writer";

export interface AgentHistoryDeps {
  conversationWriter?: Pick<ConversationWriter, "readTurns"> | null;
  agentRuns?: Pick<AgentRunsRepository, "get"> | null;
}

/**
 * A session's turns so far, oldest first. A resumed session writes its turns
 * under its own id, so those of the conversation it resumed are put before
 * them, and so on back through every earlier Resume.
 */
export async function readAgentHistory(
  sessionId: string,
  { conversationWriter, agentRuns }: AgentHistoryDeps,
): Promise<ConversationTurn[]> {
  if (!conversationWriter) return [];
  // A Set, so a row naming itself (a session that resumed nothing) ends the walk.
  const ids = new Set<string>();
  for (let id: string | undefined = sessionId; id && !ids.has(id); ) {
    ids.add(id);
    id = agentRuns?.get(id)?.conversationId;
  }
  const transcripts = await Promise.all(
    [...ids].reverse().map((id) => conversationWriter.readTurns(id)),
  );
  return transcripts.flat().map(({ role, content }) => ({ role, content }));
}
