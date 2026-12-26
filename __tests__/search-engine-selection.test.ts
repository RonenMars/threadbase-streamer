import { search } from "@threadbase-sh/scanner";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import type { ServerResponse } from "http";
import { tmpdir } from "os";
import { join } from "path";
import {
  ConversationHandlers,
  type ConversationHandlersDeps,
} from "../src/api/handlers/conversations.handlers";
import type { SearchEngine } from "../src/types";

vi.mock("@threadbase-sh/scanner", async (original) => ({
  ...(await original<typeof import("@threadbase-sh/scanner")>()),
  search: vi.fn(),
}));

const meta = (id: string, preview = "preview text") =>
  ({
    id: `/p/${id}.jsonl`,
    sessionId: id,
    filePath: `/p/${id}.jsonl`,
    projectPath: "/p",
    projectName: "proj",
    preview,
    sessionName: "",
    timestamp: "2026-09-07T12:00:00.000Z",
    messageCount: 2,
    gitBranch: "main",
    account: "a",
    provider: "claude-code",
    toolNames: [],
  }) as any;

function response() {
  let code = 0;
  let body: any;
  return {
    writeHead: vi.fn((status) => {
      code = status;
    }),
    end: vi.fn((text) => {
      if (text) body = JSON.parse(text);
    }),
    get code() {
      return code;
    },
    get body() {
      return body;
    },
  } as unknown as ServerResponse & { code: number; body: any };
}

const hit = (id: string, text = "") => ({
  id,
  meta: meta(id),
  score: 2.5,
  snippets: { text, thinking: "", tools: "" },
});

let query: ReturnType<typeof vi.fn>;
let refreshForSearch: ReturnType<typeof vi.fn>;
let engine: SearchEngine | undefined;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

function handlers() {
  return new ConversationHandlers({
    cache: () => ({
      searchIndex: { query },
      isVisible: () => true,
      isAgentFileFiltered: () => false,
      getMetaById: () => null,
      getIdByFilePath: (p: string) => p.slice(3, -6),
      upsertFromScannerMeta: () => {},
    }),
    sessionStore: { list: () => [] },
    searchEngine: engine === undefined ? undefined : () => engine as SearchEngine,
    scannerManager: {
      get: async () => ({}),
      codexScanOpts: () => ({}),
      reconcileMode: () => null,
      refreshForSearch,
    },
    resolveConversationLookupId: (id: string) => id,
    rejectIfWarmingUp: () => false,
    findLiveSessionFilePath: () => null,
    log: () => log,
  } as unknown as ConversationHandlersDeps);
}
const get = async (path = "q=needle") => {
  const res = response();
  await handlers().handleSearch(new URL(`http://localhost/api/search?${path}`), res);
  return res;
};

beforeEach(() => {
  query = vi.fn();
  refreshForSearch = vi.fn(async () => {});
  engine = undefined;
  log = { info: vi.fn(), warn: vi.fn() };
  vi.mocked(search).mockResolvedValue([{ meta: meta("mem"), score: 1, matches: [] }] as any);
});
afterEach(() => vi.clearAllMocks());

describe("/api/search engine", () => {
  it("auto reads the index once it is ready and never touches the in-memory engine", async () => {
    query.mockReturnValue({ hits: [hit("a", "see the \u0002needle\u0003 here")], total: 3 });
    const res = await get("q=needle&limit=1");
    expect(res.code).toBe(200);
    expect(res.body).toMatchObject({ total: 3, hasMore: true, offset: 0 });
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0]).toMatchObject({
      id: "a",
      title: "proj",
      branch: "main",
      provider: "claude-code",
      score: 2.5,
      matches: [{ field: "content", snippet: "see the needle here" }],
    });
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ query: "needle", limit: 1 }));
    expect(search).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith("search", { event: "search.engine", engine: "fts" });
  });

  it("applies pending file changes before it reads the index", async () => {
    const order: string[] = [];
    refreshForSearch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("refresh");
    });
    query.mockImplementation(() => {
      order.push("query");
      return { hits: [], total: 0 };
    });
    await get();
    expect(order).toEqual(["refresh", "query"]);
  });

  it("answers from the in-memory engine when applying the changes fails", async () => {
    refreshForSearch.mockRejectedValue(new Error("boom"));
    const res = await get();
    expect(res.code).toBe(200);
    expect(search).toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("leaves the pending changes to the scanner when the engine is memory", async () => {
    engine = "memory";
    await get();
    expect(refreshForSearch).not.toHaveBeenCalled();
  });

  it("passes the filters and the page to the index", async () => {
    query.mockReturnValue({ hits: [], total: 0 });
    await get("q=needle&limit=5&offset=10&provider=claude-code&branch=dev");
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 10, limit: 5, provider: "claude-code", branch: "dev" }),
    );
  });

  it("answers with a non-empty matches list for a hit with no body snippet", async () => {
    query.mockReturnValue({ hits: [hit("a")], total: 1 });
    const res = await get("q=zzzz");
    expect(res.body.conversations[0].matches.length).toBeGreaterThan(0);
    expect(res.body.hasMore).toBe(false);
  });

  it("takes the first body column that has a hit, not the first that has text", async () => {
    query.mockReturnValue({
      hits: [
        {
          ...hit("a"),
          snippets: {
            text: "no marker here",
            thinking: "a \u0002needle\u0003 in thinking",
            tools: "",
          },
        },
      ],
      total: 1,
    });
    const res = await get();
    expect(res.body.conversations[0].matches[0]).toMatchObject({
      field: "content",
      snippet: "a needle in thinking",
    });
  });

  it("falls back to the in-memory engine while the index is not ready", async () => {
    query.mockReturnValue(null);
    const res = await get();
    expect(res.body.conversations.map((c: any) => c.id)).toEqual(["mem"]);
    expect(log.info).toHaveBeenCalledWith("search", {
      event: "search.engine",
      engine: "memory",
      reason: "index_not_ready",
    });
  });

  it("falls back to the in-memory engine when the index query throws, and says why", async () => {
    query.mockImplementation(() => {
      throw new Error("fts5: syntax error");
    });
    const res = await get();
    expect(res.body.conversations.map((c: any) => c.id)).toEqual(["mem"]);
    expect(log.warn).toHaveBeenCalledWith(
      "search",
      expect.objectContaining({ event: "search.fts_failed", error: "fts5: syntax error" }),
    );
    expect(log.info).toHaveBeenCalledWith("search", {
      event: "search.engine",
      engine: "memory",
      reason: "query_failed",
    });
  });

  it("memory never reads the index", async () => {
    engine = "memory";
    query.mockReturnValue({ hits: [hit("a")], total: 1 });
    const res = await get();
    expect(query).not.toHaveBeenCalled();
    expect(res.body.conversations.map((c: any) => c.id)).toEqual(["mem"]);
  });

  it("fts answers 503 instead of falling back, when the index is not ready or throws", async () => {
    engine = "fts";
    query.mockReturnValue(null);
    expect((await get()).code).toBe(503);
    query.mockImplementation(() => {
      throw new Error("boom");
    });
    const res = await get();
    expect(res.code).toBe(503);
    expect(res.body.code).toBe("SEARCH_INDEX_UNAVAILABLE");
    expect(search).not.toHaveBeenCalled();
  });

  it("fts answers from the index when it is ready", async () => {
    engine = "fts";
    query.mockReturnValue({ hits: [hit("a")], total: 1 });
    expect((await get()).body.conversations.map((c: any) => c.id)).toEqual(["a"]);
  });
});

describe("loadSearchEngine", () => {
  let home: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  const load = async (yaml?: string) => {
    if (yaml !== undefined) writeFileSync(join(home, ".threadbase", "server.yaml"), yaml);
    vi.resetModules();
    return (await import("../src/auth")).loadSearchEngine();
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tb-search-engine-"));
    mkdirSync(join(home, ".threadbase"));
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    rmSync(home, { recursive: true, force: true });
  });

  it("reads each valid value", async () => {
    for (const value of ["auto", "fts", "memory"]) {
      expect(await load(`port: 1\nsearch_engine: ${value}\n`)).toBe(value);
    }
  });
  it("ignores an unknown value and a missing key or file", async () => {
    expect(await load("search_engine: sqlite\n")).toBeUndefined();
    expect(await load("port: 1\n")).toBeUndefined();
    rmSync(join(home, ".threadbase", "server.yaml"));
    expect(await load()).toBeUndefined();
  });
});
