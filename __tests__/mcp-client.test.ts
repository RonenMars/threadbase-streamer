/**
 * Unit checks on the MCP shim's streamer client that the e2e harness cannot
 * reach: the loopback guard on an arbitrary base URL, and key redaction on a
 * path where the key would otherwise flow into a tool result. Drives the
 * server through the SDK's in-memory transport with an injected fetch.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp";

const KEY = "tb_unit_test_key_0123456789abcdef";

// `{}` means no key: a default parameter would silently re-apply KEY on an explicit undefined.
async function connect(fetchFn: typeof fetch, { apiKey }: { apiKey?: string } = { apiKey: KEY }) {
  return connectServer(createMcpServer({ baseUrl: "http://127.0.0.1:1", apiKey, fetchFn }));
}

async function connectServer(server: ReturnType<typeof createMcpServer>) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "mcp-client-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ text?: string }>;
  return { isError: res.isError === true, text: content.map((c) => c.text ?? "").join("\n") };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("mcp streamer client", () => {
  describe("loopback guard", () => {
    it.each(["http://127.0.0.1:8766", "http://localhost:8766", "http://[::1]:8766"])(
      "accepts %s",
      (baseUrl) => {
        expect(() => createMcpServer({ baseUrl, apiKey: KEY, fetchFn: fetch })).not.toThrow();
      },
    );

    it.each(["http://example.com:8766", "http://0.0.0.0:8766", "http://192.168.1.10:8766"])(
      "refuses %s",
      (baseUrl) => {
        expect(() => createMcpServer({ baseUrl, apiKey: KEY, fetchFn: fetch })).toThrow(/loopback/);
      },
    );

    it("accepts another address only as the streamer's own listener", () => {
      const opts = { baseUrl: "http://192.0.2.10:8766", apiKey: KEY, fetchFn: fetch };
      expect(() => createMcpServer({ ...opts, ownListener: true })).not.toThrow();
      expect(() => createMcpServer({ ...opts, ownListener: false })).toThrow(/loopback/);
    });
  });

  it("sends the key as a Bearer credential", async () => {
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      seen.push(String(new Headers(init?.headers).get("authorization")));
      return String(url).endsWith("/api/providers")
        ? json({ providers: [] })
        : json({ version: "1.2.3" });
    };
    const client = await connect(fetchFn);
    const { isError, text } = await callText(client, "streamer_info");
    expect(isError).toBe(false);
    expect(JSON.parse(text).version).toBe("1.2.3");
    expect(seen.length).toBeGreaterThan(0);
    for (const auth of seen) expect(auth).toBe(`Bearer ${KEY}`);
  });

  it("redacts the key from an error body the streamer echoes back", async () => {
    const fetchFn: typeof fetch = async () => json({ error: `rejected ${KEY} here` }, 500);
    const client = await connect(fetchFn);
    const { isError, text } = await callText(client, "streamer_info");
    expect(isError).toBe(true);
    expect(text).not.toContain(KEY);
    expect(text).toContain("[redacted]");
  });

  it("reports a missing key as a one-line set-key error without calling the streamer", async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls++;
      return json({});
    };
    const client = await connect(fetchFn, {});
    const { isError, text } = await callText(client, "streamer_info");
    expect(isError).toBe(true);
    expect(text).toContain("set-key");
    expect(text).not.toContain("\n");
    expect(calls).toBe(0);
  });
});

describe("multi-agent run tools", () => {
  const input = { projectPath: "project", message: "review", idempotencyKey: "retry-1" };
  const definition = { name: "review", steps: [{ id: "a", role: "worker", tools: ["extra"] }] };
  const pending = {
    requestId: "r1",
    status: "awaiting_approval",
    expiresAt: 42,
    flow: { name: "build", version: null },
  };

  it("keeps the run tools off a non-loopback HTTP listener", async () => {
    const client = await connectServer(
      createMcpServer({
        baseUrl: "http://192.0.2.10:8766",
        ownListener: true,
        apiKey: KEY,
        fetchFn: vi.fn(),
      }),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("streamer_info");
    for (const name of ["list_flows", "start_run", "get_run"]) expect(names).not.toContain(name);
  });

  it("identifies the permission needed to request a start", async () => {
    const client = await connect(async () => json({ code: "MISSING_CAPABILITY" }, 403));
    const result = await callText(client, "start_run", { ...input, flow: "build" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("session:control");
  });

  it("lists worker flows and requests approval without echoing the private payload", async () => {
    const catalogue = { flows: [{ name: "build" }], roles: [{ name: "worker", mayAsk: true }] };
    const calls: unknown[] = [];
    const client = await connect(async (url, init) => {
      calls.push([
        String(url),
        init?.method ?? "GET",
        init?.body && JSON.parse(String(init.body)),
        init?.redirect,
      ]);
      return init?.body ? json({ ...pending, ...input, definition }) : json(catalogue);
    });
    expect(JSON.parse((await callText(client, "list_flows")).text)).toEqual(catalogue);
    const args = { ...input, flow: "build" };
    const result = await callText(client, "start_run", args);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual(pending);
    expect(calls).toEqual([
      ["http://127.0.0.1:1/api/flows", "GET", undefined, "error"],
      ["http://127.0.0.1:1/api/run-requests", "POST", args, "error"],
    ]);
  });

  it("passes the full definition through and returns every fault on one line", async () => {
    const faults = [
      { path: "steps[0].tools", code: "UNKNOWN_FIELD", message: "unexpected\nfield" },
      { path: "steps[0].role", code: "UNKNOWN_ROLE", message: KEY },
    ];
    const client = await connect(async (_, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ ...input, definition });
      return json(
        { error: "Invalid flow definition", code: "INVALID_FLOW_DEFINITION", faults },
        400,
      );
    });
    const result = await callText(client, "start_run", { ...input, definition });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("\n");
    expect(result.text).not.toContain(KEY);
    expect(JSON.parse(result.text)).toEqual({
      code: "INVALID_FLOW_DEFINITION",
      faults: [faults[0], { ...faults[1], message: "[redacted]" }],
    });
  });

  it.each(["awaiting_approval", "expired", "refused", "failed_to_start"])(
    "reports %s without querying a session",
    async (status) => {
      const client = await connect(async (url) => {
        expect(String(url)).toMatch(/\/api\/run-requests\/r1$/);
        return json({
          requestId: "r1",
          status,
          ...(status === "failed_to_start" && { code: "FAILED", reason: KEY }),
        });
      });
      const result = await callText(client, "get_run", { requestId: "r1" });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({ requestId: "r1", status });
      expect(result.text).not.toContain(KEY);
    },
  );

  it("follows a started request and identifies the latest turn even when stale", async () => {
    const started = { requestId: "r1", status: "started", sessionId: "s1" };
    const run = { turnId: "latest", stale: true, ending: { status: "finished" } };
    const client = await connect(async (url) => {
      if (String(url).endsWith("/run-requests/r1")) return json(started);
      expect(String(url)).toMatch(/\/api\/sessions\/s1\/run$/);
      return json({ run });
    });
    expect(JSON.parse((await callText(client, "get_run", { requestId: "r1" })).text)).toEqual({
      ...started,
      run,
    });
    expect(JSON.parse((await callText(client, "get_run", { sessionId: "s1" })).text)).toEqual({
      sessionId: "s1",
      run,
    });
  });

  it("rejects ambiguous or incomplete arguments before sending anything", async () => {
    const fetchFn = vi.fn();
    const client = await connect(fetchFn);
    for (const args of [{}, { requestId: "r1", sessionId: "s1" }])
      expect((await callText(client, "get_run", args)).isError).toBe(true);
    for (const args of [
      input,
      { ...input, flow: "build", definition },
      { ...input, flow: "build", idempotencyKey: "" },
    ])
      expect((await callText(client, "start_run", args)).isError).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
