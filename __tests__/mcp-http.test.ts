/**
 * The MCP tools over Streamable HTTP, served at `/mcp` by the streamer itself
 * (#1176 phase 3). A real streamer on fixture data, driven by the SDK's own
 * Streamable HTTP client, so what passes here is what a remote agent gets.
 */
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Hono } from "hono";
import type { AddressInfo } from "net";
import type { AppEnv } from "../src/api/app";
import { createMcpRoutes } from "../src/api/routes/mcp.routes";
import { createMcpServer } from "../src/mcp";
import type { StreamerServer } from "../src/server";
import {
  type Capability,
  legacyPrincipal,
  type Principal,
} from "../src/services/security/capabilities";
import type { DiscoveredProcess } from "../src/types";
import { createTestServer, FIXTURES_DIR, TEST_API_KEY } from "./contracts/test-helpers";

const FIXTURE_DIR = join(FIXTURES_DIR, "contract-projects");
const TOOL_NAMES = [
  "streamer_info",
  "read_conversation",
  "list_sessions",
  "tail_terminal",
  "search_conversations",
  "list_projects",
  "wait_for_turn",
  "start_session",
];
const HANDOFF = "handoff_to_threadbase";
const WRITE = new Set([HANDOFF, "start_session"]);
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

// The streamer is in-process, so real discovery would list this host's agents.
const discovered: DiscoveredProcess[] = [];
vi.mock("../src/process-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/process-discovery")>()),
  discoverClaudeProcesses: async () => [...discovered],
}));

interface Remote {
  client: Client;
  /** Every response body the client received, concatenated. */
  bodies: () => Promise<string>;
}

async function connectRemote(
  baseUrl: string,
  headers: Record<string, string> = { Authorization: `Bearer ${TEST_API_KEY}` },
  query = "",
): Promise<Remote> {
  const copies: Array<Promise<string>> = [];
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp${query}`), {
    requestInit: { headers },
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      copies.push(res.clone().text());
      return res;
    },
  });
  const client = new Client({ name: "mcp-http-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, bodies: async () => (await Promise.all(copies)).join("\n") };
}

/** The same server the stdio shim runs, against the same streamer. */
async function connectLocal(port: number): Promise<Client> {
  const server = createMcpServer({
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: TEST_API_KEY,
    fetchFn: fetch,
  });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "mcp-http-test-local", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ text?: string }>;
  return { isError: res.isError === true, text: content.map((c) => c.text ?? "").join("\n") };
}

/** A hand-written `tools/list`, for the answers an SDK client turns into exceptions. */
const rawList = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("/mcp with the remoteMcp flag off", () => {
  let server: StreamerServer;
  let baseUrl: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    ({ server, baseUrl, headers } = await createTestServer(FIXTURE_DIR));
  });
  afterAll(() => server.close());

  it.each(["POST", "GET", "DELETE"])("answers %s exactly as an unknown route", async (method) => {
    const answer = async (path: string, h: Record<string, string>) => {
      const res = await fetch(`${baseUrl}${path}`, { method, headers: h });
      return { status: res.status, type: res.headers.get("content-type"), body: await res.text() };
    };
    const withKey = await answer("/mcp", headers);
    expect(withKey.status).toBe(404);
    expect(withKey).toEqual(await answer("/no-such-route", headers));
    expect(await answer("/mcp", {})).toEqual(await answer("/no-such-route", {}));
  });
});

describe("/mcp with the remoteMcp flag on", () => {
  let server: StreamerServer;
  let port: number;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, port, baseUrl } = await createTestServer(FIXTURE_DIR, {
      featureFlags: { remoteMcp: true },
    }));
    (server as any).sessionStore.addManaged({
      id: SESSION_ID,
      provider: "claude-code",
      status: "idle",
      projectPath: join(FIXTURE_DIR, "alpha"),
      projectName: "alpha",
      sessionName: "fixture",
      branch: "",
      promptCount: 1,
      startedAt: new Date(Date.UTC(2026, 10, 1)),
      completedAt: null,
      lastOutput: "",
    });
  });
  afterAll(() => server.close());

  it.each([
    ["no credential", {}],
    ["a wrong key", { Authorization: "Bearer tb_wrong_key" }],
  ])("answers 401 to %s, as /api routes do", async (_label, headers) => {
    const res = await rawList(`${baseUrl}/mcp`, headers as Record<string, string>);
    const api = await fetch(`${baseUrl}/api/sessions`, { headers });
    expect(res.status).toBe(401);
    expect(api.status).toBe(401);
    expect(await res.text()).toBe(await api.text());
  });

  it("lists exactly the stdio shim's tools, with start_session and the handoff as writes", async () => {
    const { client } = await connectRemote(baseUrl);
    const local = await connectLocal(port);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES, HANDOFF]);
    const readOnly = tools.filter((t) => !WRITE.has(t.name));
    for (const tool of readOnly) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    const start = tools.find((t) => t.name === "start_session");
    expect(start?.annotations?.readOnlyHint).toBe(false);
    expect(start?.annotations?.destructiveHint).toBe(true);
    const localTools = (await local.listTools()).tools;
    expect(readOnly).toEqual(localTools.filter((t) => !WRITE.has(t.name)));
  });

  // Here the server is not below the caller's agent, so "this session" means nothing.
  it("takes the handoff's session as an argument, and offers no prompt for it", async () => {
    const { client } = await connectRemote(baseUrl);
    const local = await connectLocal(port);
    const handoff = async (c: Client) =>
      (await c.listTools()).tools.find((t) => t.name === HANDOFF);
    const remote = await handoff(client);
    expect(remote?.inputSchema.required).toEqual(["sessionId"]);
    expect(remote?.annotations).toEqual((await handoff(local))?.annotations);
    expect(remote?.annotations?.destructiveHint).toBe(true);
    expect((await handoff(local))?.inputSchema.required).toBeUndefined();
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    expect(local.getServerCapabilities()?.prompts).toBeDefined();
  });

  it.each([
    ["streamer_info", {}],
    ["list_sessions", {}],
    ["list_sessions", { provider: "claude-code", limit: 1 }],
    ["read_conversation", { id: "sess-contract-tools", limit: 2 }],
    ["tail_terminal", { sessionId: SESSION_ID }],
    ["search_conversations", { q: "contract", limit: 2 }],
    ["list_projects", { limit: 2 }],
  ])("answers %s %j with what the stdio shim answers", async (name, args) => {
    const { client } = await connectRemote(baseUrl);
    const remote = await callText(client, name, args);
    expect(remote.isError, remote.text).toBe(false);
    expect(remote).toEqual(await callText(await connectLocal(port), name, args));
  });

  it("returns the session the streamer holds", async () => {
    const { client } = await connectRemote(baseUrl);
    const { sessions } = JSON.parse((await callText(client, "list_sessions")).text);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: SESSION_ID,
      name: "fixture",
      provider: "claude-code",
      ownership: "threadbase",
    });
  });

  it.each([
    ["read_conversation", { id: "no-such-session" }],
    ["tail_terminal", { sessionId: "no-such-session" }],
    ["wait_for_turn", { sessionId: "no-such-session", timeoutSeconds: 1 }],
  ])("%s turns an unknown session id into a tool error and keeps serving", async (name, args) => {
    const { client } = await connectRemote(baseUrl);
    const { isError, text } = await callText(client, name, args);
    expect(isError).toBe(true);
    expect(text).toMatch(/Session not found/);
    expect(text).not.toContain("\n");
    expect((await callText(client, "streamer_info")).isError).toBe(false);
  });

  it("never puts the key in a response, in the header or the query form", async () => {
    for (const [headers, query] of [
      [{ Authorization: `Bearer ${TEST_API_KEY}` }, ""],
      [{}, `?key=${TEST_API_KEY}`],
    ] as Array<[Record<string, string>, string]>) {
      const { client, bodies } = await connectRemote(baseUrl, headers, query);
      await client.listTools();
      expect((await callText(client, "streamer_info")).isError).toBe(false);
      await callText(client, "list_sessions");
      await callText(client, "read_conversation", { id: "no-such-session" });
      const seen = await bodies();
      expect(seen).toContain("streamer_info"); // the copies really were taken
      expect(seen).not.toContain(TEST_API_KEY);
    }
  });

  // Stateless: there is no session to stream from or to delete.
  it.each(["GET", "DELETE"])("answers 405 to %s", async (method) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method,
      headers: { Authorization: `Bearer ${TEST_API_KEY}`, Accept: "text/event-stream" },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("hands out no session id and serves parallel clients", async () => {
    const res = await rawList(`${baseUrl}/mcp`, { Authorization: `Bearer ${TEST_API_KEY}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    await res.text();
    const clients = await Promise.all([1, 2, 3].map(() => connectRemote(baseUrl)));
    const answers = await Promise.all(clients.map((c) => callText(c.client, "streamer_info")));
    for (const a of answers) expect(a.isError).toBe(false);
  });

  // Closing is what aborts a tool call whose client has gone away.
  it("closes the per-request server once the response is over", async () => {
    const close = vi.spyOn(McpServer.prototype, "close");
    try {
      await (await rawList(`${baseUrl}/mcp`, { Authorization: `Bearer ${TEST_API_KEY}` })).text();
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
    } finally {
      close.mockRestore();
    }
  });

  it("calls itself back on loopback when bound to every interface", () => {
    expect((server as any).selfUrl()).toBe(`http://127.0.0.1:${port}`);
  });

  it("keeps serving after the API key is rotated", async () => {
    const own = await createTestServer(FIXTURE_DIR, { featureFlags: { remoteMcp: true } });
    try {
      const next = "tb_rotated_contract_test_key";
      (own.server as any).apiKey = next;
      const { client } = await connectRemote(own.baseUrl, { Authorization: `Bearer ${next}` });
      expect((await callText(client, "streamer_info")).isError).toBe(false);
    } finally {
      await own.server.close();
    }
  });
});

// No app is connected, so nothing but the tool itself makes the streamer look again.
it("wait_for_turn sees an External session's state change with no app connected", async () => {
  const id = "00000000-0000-4000-8000-0000000000e1";
  const turn = (state: "idle" | "busy"): DiscoveredProcess => ({
    pid: 999_999,
    provider: "claude-code",
    projectPath: join(FIXTURE_DIR, "alpha"),
    projectName: "alpha",
    branch: "",
    conversationId: id,
    startedAt: new Date(Date.UTC(2026, 10, 1)),
    turnState: { state, updatedAt: new Date() },
  });
  discovered.splice(0, Infinity, turn("idle"));
  const { server, baseUrl } = await createTestServer(FIXTURE_DIR, {
    featureFlags: { remoteMcp: true },
  });
  try {
    const { client } = await connectRemote(baseUrl);
    const outcome = async () => {
      const { isError, text } = await callText(client, "wait_for_turn", {
        sessionId: id,
        timeoutSeconds: 1,
      });
      expect(isError, text).toBe(false);
      return JSON.parse(text).outcome;
    };
    await callText(client, "list_sessions");
    expect(await outcome()).toBe("idle");

    discovered.splice(0, Infinity, turn("busy"));
    (server as any).discoveryCache.fetchedAt = 0; // the 15 s reuse window has passed
    expect(await outcome()).toBe("timeout");
  } finally {
    discovered.length = 0;
    await server.close();
  }
});

// `serve --host <tailscale or LAN address>` leaves nothing listening on 127.0.0.1.
const addresses = Object.values(networkInterfaces()).flatMap((a) => a ?? []);
const BOUND_HOSTS = [
  { label: "a LAN address", address: addresses.find((a) => !a.internal && a.family === "IPv4") },
  { label: "IPv6 loopback", address: addresses.find((a) => a.address === "::1") },
].flatMap(({ label, address }) => (address ? [{ label, host: address.address }] : []));

it.each(BOUND_HOSTS)("/mcp works when the streamer is bound only to $label", async ({ host }) => {
  const { server, port } = await createTestServer(FIXTURE_DIR, {
    featureFlags: { remoteMcp: true },
    host,
  });
  try {
    const { client } = await connectRemote(
      `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    );
    const { isError, text } = await callText(client, "streamer_info");
    expect(isError, text).toBe(false);
  } finally {
    await server.close();
  }
});

describe("the credential a tool call runs under", () => {
  const seen: string[] = [];
  let upstream: ReturnType<typeof serve>;
  let upstreamUrl: string;

  beforeAll(async () => {
    upstream = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        seen.push(String(req.headers.get("authorization")));
        return Response.json({ version: "1.2.3", providers: [] });
      },
    });
    await new Promise((r) => upstream.once("listening", r));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => upstream.close(r)));
  beforeEach(() => {
    seen.length = 0;
  });

  /** `/mcp` behind a stand-in for what authMiddleware and the e2ee envelope set. */
  async function withRoute(
    vars: { principal?: Principal; sealed?: boolean },
    run: (baseUrl: string) => Promise<void>,
  ) {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("principal", vars.principal);
      if (vars.sealed) c.set("e2eeContext", {} as never);
      await next();
    });
    app.route(
      "/mcp",
      createMcpRoutes({ apiKey: TEST_API_KEY }, () => upstreamUrl),
    );
    const front = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise((r) => front.once("listening", r));
    try {
      await run(`http://127.0.0.1:${(front.address() as AddressInfo).port}`);
    } finally {
      await new Promise((r) => front.close(r));
    }
  }

  const device: Principal = {
    kind: "device",
    deviceId: "dev-1",
    capabilities: ["history:read"] as Capability[],
  };

  it.each([
    ["header", { Authorization: "Bearer device-token" }, ""],
    ["query", {}, "?key=device-token"],
  ])("a device's own token (%s), never the server key", async (_form, headers, query) => {
    await withRoute({ principal: device }, async (baseUrl) => {
      const { client } = await connectRemote(baseUrl, headers as Record<string, string>, query);
      expect((await callText(client, "streamer_info")).isError).toBe(false);
    });
    expect(new Set(seen)).toEqual(new Set(["Bearer device-token"]));
  });

  it("the server key for the owner, who may hold no credential under --local-no-auth", async () => {
    await withRoute({ principal: legacyPrincipal() }, async (baseUrl) => {
      const { client } = await connectRemote(baseUrl, {});
      expect((await callText(client, "streamer_info")).isError).toBe(false);
    });
    expect(new Set(seen)).toEqual(new Set([`Bearer ${TEST_API_KEY}`]));
  });

  it("a sealed request is refused before any tool runs", async () => {
    await withRoute({ principal: device, sealed: true }, async (baseUrl) => {
      const res = await rawList(`${baseUrl}/mcp`);
      expect(res.status).toBe(501);
      expect(await res.json()).toMatchObject({ code: "MCP_E2EE_UNSUPPORTED" });
    });
    expect(seen).toEqual([]);
  });
});
