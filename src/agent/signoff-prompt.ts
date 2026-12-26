// A multi-agent sign-off gate as a PromptRegistry prompt, beside the legacy
// permission card. The progress route opens and closes it; POST /prompt/answer
// answers it with the same gateAnswer signal the legacy route sends.
//
// The registry is additive here: every call is best-effort, so a registry
// failure is logged (ids only, never prompt text or labels) and the gate, the
// legacy answer and the turn lock carry on exactly as they did without it.

import { getLogger } from "../logger";
import type { PendingPermission } from "../server-wiring";
import type {
  PromptAnswerAdapter,
  PromptDraft,
  PromptRegistry,
} from "../services/prompts/promptRegistry";
import { permissionPromptDraft } from "../services/prompts/ptyPromptAdapter";
import { permissionGateKey } from "../services/questions/detectPermissionGate";
import type { WSMessage } from "../types";
import type { AgentClient } from "./agent-client";

type TerminalState = Parameters<PromptRegistry["transition"]>[1];

export function bestEffort<T>(sessionId: string, action: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    getLogger("agent").warn("sign-off prompt registry call failed", {
      event: "agent.signoff_prompt_failed",
      sessionId,
      action,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** The PTY permission draft, but the worker's gate is reported, not scraped. */
export function signoffPromptDraft(sessionId: string, gate: PendingPermission): PromptDraft {
  const draft = permissionPromptDraft(sessionId, gate);
  if (gate.agentQuestion) {
    // The worker appends Stop. The app has its own stop control.
    const options = draft.questions[0].options.slice(0, -1);
    return {
      ...draft,
      title: "Question",
      intent: "question",
      questions: [
        {
          ...draft.questions[0],
          header: "Question",
          inputMode: options.length ? "single" : "text",
          options,
          allowOther: true,
        },
      ],
      provenance: { source: "provider", confidence: "authoritative" },
    };
  }
  return {
    ...draft,
    questions: draft.questions.map((question) => ({
      ...question,
      options: question.options.map((option, i) =>
        gate.options[i]?.acceptsNote ? { ...option, acceptsNote: true } : option,
      ),
    })),
    provenance: { source: "provider", confidence: "authoritative" },
  };
}

/**
 * Sibling of SessionHandlers.permissionAnswerAdapter: same gate and option
 * checks, but the answer is a signal to the turn's workflow, not keystrokes.
 * A failed signal leaves the prompt open for a retry; the worker's gate_closed
 * retires it.
 */
export function signoffAnswerAdapter(
  sessionId: string,
  pendingPermission: Map<string, PendingPermission>,
  agentClient: Pick<AgentClient, "sendGateAnswer"> | null,
): PromptAnswerAdapter {
  return async ({ prompt, answer }) => {
    const gate = pendingPermission.get(sessionId);
    if (!gate?.agentTurnId || gate.promptId !== prompt.promptId) {
      return {
        ok: false,
        code: "prompt_unavailable",
        terminal: { state: "unavailable", reason: "provider_prompt_missing" },
      };
    }
    const response = answer.responses[0];
    const selectedId = response?.optionIds?.[0];
    const optionIndex =
      prompt.questions[0]?.options.findIndex((option) => option.optionId === selectedId) ?? -1;
    const typed = gate.agentQuestion && !selectedId && response?.text?.trim();
    if (!typed && (optionIndex < 0 || !gate.options[optionIndex])) {
      return { ok: false, code: "unknown_option" };
    }
    if (!agentClient) return { ok: false, code: "provider_error" };
    // A throw here is the registry's provider_error, with the prompt left open.
    // The registry let a note through only beside an option that accepts one.
    await agentClient.sendGateAnswer(gate.agentTurnId, {
      gateId: gate.gateId,
      optionIndex,
      ...(response?.text && { text: response.text }),
    });
    return { ok: true };
  };
}

/** Ends the prompt if it is still open; a prompt already settled is left alone. */
export function endSignoffPrompt(
  registry: PromptRegistry,
  sessionId: string,
  promptId: string | undefined,
  state: TerminalState,
  reason: string,
): void {
  if (!promptId) return;
  bestEffort(sessionId, reason, () => {
    const prompt = registry.get(promptId);
    if (prompt?.state === "open" || prompt?.state === "updated") {
      registry.transition(promptId, state, reason);
    }
  });
}

/** Retires the session's sign-off card: its prompt, the legacy card and the phones' copy. */
export function closeSignoffGate(
  deps: {
    promptRegistry: PromptRegistry;
    pendingPermission: Map<string, PendingPermission>;
    pendingPermissionKey: Map<string, string>;
    wsHub: { broadcast: (m: WSMessage) => void };
  },
  sessionId: string,
  state: TerminalState,
  reason: string,
): void {
  const promptId = deps.pendingPermission.get(sessionId)?.promptId;
  endSignoffPrompt(deps.promptRegistry, sessionId, promptId, state, reason);
  deps.pendingPermission.delete(sessionId);
  deps.pendingPermissionKey.delete(sessionId);
  deps.wsHub.broadcast({ type: "permission_cancelled", sessionId });
}

/**
 * Puts a sign-off card on screen: its one registry prompt (the same gate sent
 * again keeps it; a new gateId replaces it), the legacy card and the phones'
 * copy. True when the card is new, so the caller can send the needs-you push.
 */
export function showSignoffGate(
  deps: {
    promptRegistry: PromptRegistry;
    pendingPermission: Map<string, PendingPermission>;
    pendingPermissionKey: Map<string, string>;
    wsHub: { broadcast: (m: WSMessage) => void };
    agentClient: Pick<AgentClient, "sendGateAnswer"> | null;
  },
  sessionId: string,
  gate: PendingPermission,
): boolean {
  // Keep the final option at its worker index for older permission clients.
  if (gate.agentQuestion) {
    const stop = gate.options.at(-1);
    if (stop) stop.label = "Stop";
  }
  const prior = deps.pendingPermission.get(sessionId);
  const fresh = !(prior?.agentTurnId && prior.gateId === gate.gateId);
  if (!fresh) {
    gate.promptId = prior?.promptId;
  } else {
    if (prior?.agentTurnId) {
      endSignoffPrompt(deps.promptRegistry, sessionId, prior.promptId, "cancelled", "replaced");
    }
    gate.promptId = bestEffort(
      sessionId,
      "open",
      () =>
        deps.promptRegistry.open(
          signoffPromptDraft(sessionId, gate),
          signoffAnswerAdapter(sessionId, deps.pendingPermission, deps.agentClient),
        ).promptId,
    );
  }
  const contentKey = permissionGateKey(gate);
  deps.pendingPermission.set(sessionId, gate);
  deps.pendingPermissionKey.set(sessionId, contentKey);
  const { agentTurnId: _, promptId: __, agentQuestion: ___, ...card } = gate;
  deps.wsHub.broadcast({ type: "permission", sessionId, ...card, contentKey });
  return fresh;
}
