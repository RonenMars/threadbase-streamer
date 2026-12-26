// POST /input { input, clientMessageId } → the transcript line Claude writes
// for that prompt carries the id on the WS frame and on the REST read, so a
// client drops its optimistic bubble by id rather than by text. The saved text
// below is the real failure: Claude prepended leftover input-box text.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { ConversationHandlers } from "../src/api/handlers/conversations.handlers";
import { SessionHandlers, type SessionHandlersDeps } from "../src/api/handlers/sessions.handlers";
import { createConversationWatcherEvents } from "../src/server-wiring";
import { ClientMessageIds } from "../src/services/sessions/clientMessageIds";
import { IdempotencyStore } from "../src/services/sessions/idempotency";

const SESSION = "s1";
const FILE = "/tmp/s1.jsonl";
const SAVED = JSON.stringify({
  type: "user",
  uuid: "line-uuid-1",
  origin: { kind: "human" },
  promptSource: "typed",
  message: { role: "user", content: "connectedI connected to the server" },
});

function inputHandlers(ids: ClientMessageIds, inputs: string[]) {
  const deps = {
    checkSessionInputRateLimit: () => true,
    agentConfig: { enabled: false },
    idempotency: new IdempotencyStore(),
    clientMessageIds: ids,
    pendingPermission: new Map(),
    pendingQuestions: new Map(),
    sessionFileMap: new Map<string, string>(),
    ptyAttachedIds: () => new Set<string>(),
    log: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
    wsHub: { broadcast: () => {} },
    sessionStore: { get: () => null, updateManaged: () => {} },
    ptyManager: {
      hasSession: () => true,
      isInputLocked: () => false,
      getOutputLines: async () => [],
      sendInput: (_id: string, input: string) => {
        inputs.push(input);
        return 1;
      },
    },
  };
  return new SessionHandlers(deps as unknown as SessionHandlersDeps);
}

function request(body: Record<string, unknown>): IncomingMessage {
  return Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
}

function response() {
  let status = 0;
  let payload = "";
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      if (chunk) payload = chunk;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => JSON.parse(payload) };
}

function deliverLines(ids: ClientMessageIds, lines: string[]): string[] {
  const broadcast: string[] = [];
  const events = createConversationWatcherEvents({
    sessionFileMap: new Map([[SESSION, FILE]]),
    pendingLineSeqs: new Map(),
    cache: () => null,
    log: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
    noteTranscriptLines: () => {},
    processJsonlQuestions: () => {},
    tagClientMessageIds: (id: string, l: string[]) => ids.tag(id, l),
    broadcastConversationLines: (_id: string, l: string[]) => broadcast.push(...l),
  } as any);
  events.onNewLines?.(FILE, lines);
  return broadcast;
}

function restHandlers(ids: ClientMessageIds) {
  return new ConversationHandlers({
    clientMessageIds: ids,
    scannerManager: {
      ready: null,
      current: undefined,
      projectsDirs: () => [],
      newScanner: () => ({
        parseSingleFilePage: async () => ({
          conversation: {
            messages: [
              {
                uuid: "line-uuid-1",
                role: "user",
                text: "connectedI connected to the server",
                timestamp: "2026-12-09T06:25:22.000Z",
              },
              {
                uuid: "line-uuid-2",
                role: "assistant",
                text: "ok",
                timestamp: "2026-12-09T06:25:23.000Z",
              },
            ],
          },
        }),
      }),
    },
    scanProfiles: undefined,
    sessionStore: { getManaged: () => null, listManaged: () => [] },
    ptyManager: { hasSession: () => false },
    cache: () => ({
      getMetaById: () => null,
      getConversationTail: () => null,
      invalidate: () => {},
      getIndexedMessageCount: () => 0,
      readMessageWindow: () => null,
      backfillIndex: async () => {},
    }),
    log: () => ({ warn: () => {}, info: () => {} }),
    rejectIfWarmingUp: () => false,
    resolveConversationLookupId: (id: string) => id,
    findLiveSessionFilePath: () => FILE,
    isBoundConversationLive: () => false,
    trackCacheWrite: () => {},
  } as unknown as ConstructorParameters<typeof ConversationHandlers>[0]);
}

describe("POST /input clientMessageId", () => {
  it("rejects a malformed id and writes nothing", async () => {
    const inputs: string[] = [];
    const { res, status } = response();
    await inputHandlers(new ClientMessageIds(), inputs).handleSendInput(
      SESSION,
      request({ input: "hi", clientMessageId: "" }),
      res,
    );
    expect(status()).toBe(400);
    expect(inputs).toEqual([]);
  });

  it("echoes the id on the saved prompt line over WS and REST", async () => {
    const ids = new ClientMessageIds();
    const inputs: string[] = [];
    const { res, status } = response();
    await inputHandlers(ids, inputs).handleSendInput(
      SESSION,
      request({ input: "I connected to the server", clientMessageId: "cid-1" }),
      res,
    );
    expect(status()).toBe(200);
    expect(inputs).toEqual(["I connected to the server"]);

    const interrupt = JSON.stringify({
      type: "user",
      uuid: "int",
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    });
    const [first, second] = deliverLines(ids, [interrupt, SAVED]);
    expect(first).toBe(interrupt);
    expect(JSON.parse(second).clientMessageId).toBe("cid-1");

    const rest = response();
    await restHandlers(ids).handleGetConversation(
      SESSION,
      new URL(`http://localhost/api/conversations/${SESSION}?msg_limit=80`),
      rest.res,
    );
    expect(rest.status()).toBe(200);
    expect(rest.body().messages.map((m: any) => m.client_message_id)).toEqual(["cid-1", undefined]);
  });

  it("leaves lines untouched when the input carried no id", async () => {
    const ids = new ClientMessageIds();
    await inputHandlers(ids, []).handleSendInput(SESSION, request({ input: "hi" }), response().res);
    expect(deliverLines(ids, [SAVED])).toEqual([SAVED]);
  });
});
