/**
 * The one module behind the MCP tools that knows they talk HTTP to a streamer:
 * the loopback one for the stdio shim, its own listener for `/mcp` (#1176).
 * Tools call `get()` or `post()` and get JSON back; every failure surfaces as a one-line
 * Error whose message is what the agent sees, so nothing here may carry the
 * key, a port or a URL into that message.
 */

import type {
  ShapeOutput,
  ZodRawShapeCompat,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export interface StreamerClientOptions {
  baseUrl: string;
  /** `undefined` when no key exists: every call then fails with the set-key error, and none is created. */
  apiKey: string | undefined;
  fetchFn: typeof fetch;
  /** `baseUrl` is the calling streamer's own listener, which `--host` may bind off loopback. */
  ownListener?: boolean;
}

/** What each `src/mcp/*.ts` tool file exports an array of; `index.ts` registers them. */
export interface StreamerTool<Shape extends ZodRawShapeCompat = ZodRawShapeCompat> {
  name: string;
  description: string;
  inputSchema: Shape;
  /** `signal` aborts when the client cancels the call; only long-running tools read it. */
  handler: (
    args: ShapeOutput<Shape>,
    client: StreamerClient,
    signal?: AbortSignal,
  ) => Promise<CallToolResult>;
  annotations?: ToolAnnotations;
}

/** A non-2xx answer; tools map the statuses they understand (404 → "no such session"). */
export class StreamerHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const NOT_RUNNING =
  "The Threadbase streamer is not running on this machine; start it with `tb-streamer serve` (or `tb-streamer service start`) and retry.";
export const KEY_MISSING =
  "No Threadbase API key found; start the streamer once or run `tb-streamer set-key` to create one.";
export const KEY_REJECTED =
  "The Threadbase streamer rejected the API key; run `tb-streamer set-key` with the key from the streamer's server.yaml.";

// A hostname check, not a resolution check: `localhost` is trusted to resolve to loopback.
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

export class StreamerClient {
  readonly loopback: boolean;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchFn: typeof fetch;

  constructor(opts: StreamerClientOptions) {
    const { hostname } = new URL(opts.baseUrl);
    this.loopback = isLoopback(hostname);
    if (!opts.ownListener && !this.loopback) {
      throw new Error(
        `The MCP shim only talks to a loopback streamer in phase 1; "${hostname}" is not one.`,
      );
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.fetchFn = opts.fetchFn;
  }

  /** The only text the key could ride into a tool result is text we did not write; scrub it anyway. */
  private redact(text: string): string {
    return this.apiKey ? text.replaceAll(this.apiKey, "[redacted]") : text;
  }

  redactedResult(value: unknown): CallToolResult {
    return { content: [{ type: "text", text: this.redact(JSON.stringify(value, null, 2)) }] };
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>(path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.apiKey) throw new Error(KEY_MISSING);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        redirect: "error",
        headers: {
          ...(init.headers as Record<string, string>),
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
      });
    } catch {
      throw new Error(NOT_RUNNING);
    }
    const body = (await res.json().catch(() => null)) as
      | T
      | { error?: string; code?: string }
      | null;
    if (!res.ok) {
      const err =
        body && typeof body === "object" ? (body as { error?: string; code?: string }) : {};
      if (
        res.status === 400 &&
        err.code === "INVALID_FLOW_DEFINITION" &&
        "faults" in err &&
        Array.isArray(err.faults)
      ) {
        throw new StreamerHttpError(
          res.status,
          this.redact(JSON.stringify({ code: err.code, faults: err.faults })),
          err.code,
        );
      }
      const rejected = res.status === 401 || res.status === 403;
      throw new StreamerHttpError(
        res.status,
        rejected
          ? KEY_REJECTED
          : this.redact(
              `The streamer answered HTTP ${res.status}${err.error ? `: ${err.error}` : ""}.`,
            ),
        typeof err.code === "string" ? err.code : undefined,
      );
    }
    return body as T;
  }
}

export function textResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
