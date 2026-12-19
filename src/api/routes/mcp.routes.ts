import { Hono } from "hono";
import type { AppEnv } from "../app";
import type { ApiDeps } from "../types/api-deps";

const ALREADY_HANDLED = 597;

/**
 * The MCP tools over Streamable HTTP (#1176 phase 3), mounted only when the
 * `remoteMcp` flag is on.
 *
 * Every tool call goes back out to this streamer's own REST API, so the tools,
 * their output and their capability checks are the stdio shim's, unchanged.
 * Stateless: no tool needs a session, so each POST gets its own server.
 */
export const createMcpRoutes = (deps: Pick<ApiDeps, "apiKey">, selfUrl: () => string) => {
  const app = new Hono<AppEnv>();

  app.post("/", async (c) => {
    // A sealed request carries no credential a tool call could run under, and
    // no MCP client speaks the envelope. This also keeps /mcp off the relay,
    // which accepts sealed requests only.
    if (c.get("e2eeContext")) {
      return c.json(
        { error: "MCP is not served over the e2ee envelope", code: "MCP_E2EE_UNSUPPORTED" },
        501,
      );
    }

    // Tool calls run under the caller's own authority: a device's token is
    // passed on, so a scoped device gains nothing here. Only the owner gets the
    // server key, which also covers --local-no-auth, where none was sent.
    const authorization = c.req.header("authorization");
    const presented = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : c.req.query("key");
    const apiKey = c.get("principal")?.kind === "legacy" ? deps.apiKey : presented;

    // Imported here so a streamer with the flag off never loads the SDK.
    const [{ createMcpServer }, { StreamableHTTPServerTransport }] = await Promise.all([
      import("../../mcp"),
      import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    ]);
    const server = createMcpServer({
      baseUrl: selfUrl(),
      apiKey,
      fetchFn: fetch,
      ownListener: true,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    // Also aborts a tool call still running when the client goes away.
    c.env.outgoing.once("close", () => void server.close());
    await transport.handleRequest(c.env.incoming, c.env.outgoing);
    return new Response(null, { status: ALREADY_HANDLED });
  });

  // GET opens a server-to-client stream and DELETE ends a session; a stateless
  // server has neither, and 405 is how the MCP spec says so.
  app.all("/", (c) => c.json({ error: "Method not allowed" }, 405, { Allow: "POST" }));

  return app;
};
