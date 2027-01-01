import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { ScannerManager } from "../src/scanner-manager";
import { parseFtsSnippet } from "../src/services/search/search-index";

const ids = (n: number) => `9c1f0e2a-${String(n).padStart(4, "0")}-4222-8333-444455556666`;

// Real scanner, real cache.db: "ready" means what it means in production.
describe("SearchIndex.query", () => {
  let dir: string;
  let cache: ConversationCache;
  let managers: ScannerManager[];

  const repo = (branch: string) => join(dir, `repo-${branch}`);
  const write = (
    n: number,
    texts: string[],
    { day = 7, branch = "main" }: { day?: number; branch?: string } = {},
  ) => {
    // The scanner reads a Claude conversation's branch from the project's .git/HEAD.
    const cwd = repo(branch);
    mkdirSync(join(cwd, ".git"), { recursive: true });
    writeFileSync(join(cwd, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    const lines = texts.map((text, i) => {
      const role = i % 2 ? "assistant" : "user";
      return JSON.stringify({
        type: role,
        sessionId: ids(n),
        uuid: `${ids(n)}-${i}`,
        cwd,
        timestamp: new Date(Date.UTC(2026, 8, day, 12, 0, i)).toISOString(),
        message: { role, content: [{ type: "text", text }] },
      });
    });
    writeFileSync(join(dir, "projects", "fixture", `${ids(n)}.jsonl`), `${lines.join("\n")}\n`);
  };
  const boot = async () => {
    const m = new ScannerManager({
      scanProfiles: [{ id: "t", label: "t", configDir: dir, enabled: true, emoji: "t" }],
      codexRoots: [],
      cursorRoots: [],
      directoryDebounceMs: 0,
      persistenceDisabled: true,
      cache: () => cache,
      cacheMonitor: () => ({ pending: false }),
      projectsRepo: () => null,
      conversationsRepo: () => null,
      cacheMetadataRepo: () => null,
      trackCacheWrite: () => {},
    } as never);
    managers.push(m);
    const scanner = await m.get();
    cache.upsertFromScannerMeta([...scanner.getMetadataCache().values()] as never[]);
    const index = cache.searchIndex as unknown as { pending: Map<string, unknown> };
    await vi.waitFor(() => expect(index.pending.size).toBe(0), { timeout: 5000 });
    await vi.waitFor(() => expect(cache.searchIndex.ready).toBe(true), { timeout: 5000 });
  };
  const run = (q: string, over: Record<string, unknown> = {}) =>
    cache.searchIndex.query({ query: q, limit: 50, offset: 0, ...over });
  const idsOf = (r: ReturnType<typeof run>) => r?.hits.map((h) => h.id).sort();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-index-query-"));
    mkdirSync(join(dir, "projects", "fixture"), { recursive: true });
    cache = ConversationCache.open(join(dir, "cache.db"), 3, undefined, {});
    managers = [];
  });
  afterEach(async () => {
    for (const m of managers) await m.close();
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers null until the index is complete", () => {
    expect(cache.searchIndex.ready).toBe(false);
    expect(run("anything")).toBeNull();
  });

  it("finds a phrase past the 5,000 character cap that the in-memory engine drops", async () => {
    write(1, ["start", "x ".repeat(4000), "the zebra crossing sits deep in the tail"]);
    await boot();
    const r = run("zebra crossing");
    expect(idsOf(r)).toEqual([ids(1)]);
    expect(r?.total).toBe(1);
  });

  it("is ready after a restart without scanning again", async () => {
    write(1, ["a quokka appears"]);
    await boot();
    for (const m of managers) await m.close();
    cache.close();
    cache = ConversationCache.open(join(dir, "cache.db"), 3, undefined, {});
    expect(cache.searchIndex.ready).toBe(true);
    expect(idsOf(run("quokka"))).toEqual([ids(1)]);
  });

  it("ranks, pages and counts in one go", async () => {
    for (let n = 1; n <= 5; n++) write(n, [`needle ${"filler ".repeat(n * 3)}`]);
    await boot();
    const first = run("needle", { limit: 2, offset: 0 });
    const second = run("needle", { limit: 2, offset: 2 });
    const last = run("needle", { limit: 2, offset: 4 });
    expect([first?.total, second?.total, last?.total]).toEqual([5, 5, 5]);
    expect([first?.hits.length, second?.hits.length, last?.hits.length]).toEqual([2, 2, 1]);
    const seen = [...(first?.hits ?? []), ...(second?.hits ?? []), ...(last?.hits ?? [])];
    expect(new Set(seen.map((h) => h.id)).size).toBe(5);
  });

  it("keeps total right when the page is past the end", async () => {
    write(1, ["needle"]);
    await boot();
    const r = run("needle", { limit: 10, offset: 10 });
    expect(r).toMatchObject({ hits: [], total: 1 });
  });

  it("applies provider, project, branch and date filters before the page is cut", async () => {
    write(1, ["needle"], { day: 1, branch: "main" });
    write(2, ["needle"], { day: 5, branch: "dev" });
    write(3, ["needle"], { day: 9, branch: "dev" });
    await boot();
    expect(idsOf(run("needle", { branch: "dev" }))).toEqual([ids(2), ids(3)]);
    expect(idsOf(run("needle", { provider: "claude-code" }))).toHaveLength(3);
    expect(idsOf(run("needle", { provider: "codex" }))).toEqual([]);
    expect(idsOf(run("needle", { projectPath: repo("dev") }))).toEqual([ids(2), ids(3)]);
    expect(idsOf(run("needle", { projectPath: "/elsewhere" }))).toEqual([]);
    const day = (d: number) => Date.UTC(2026, 8, d);
    expect(idsOf(run("needle", { since: day(4), until: day(6) }))).toEqual([ids(2)]);
    // A filtered page is full: it holds the one match, not zero of a cut page.
    const page = run("needle", { branch: "dev", limit: 1, offset: 0 });
    expect(page).toMatchObject({ total: 2 });
    expect(page?.hits).toHaveLength(1);
  });

  it("never returns a deleted conversation", async () => {
    write(1, ["needle"]);
    write(2, ["needle"]);
    await boot();
    expect(cache.softDeleteConversation(ids(1))).toBe(true);
    const r = run("needle");
    expect(idsOf(r)).toEqual([ids(2)]);
    expect(r?.total).toBe(1);
  });

  it("never returns a subagent conversation", async () => {
    write(1, ["needle"]);
    const sub = "agent-ab22e887a11a1ba50";
    writeFileSync(
      join(dir, "projects", "fixture", `${sub}.jsonl`),
      `${JSON.stringify({
        type: "user",
        sessionId: ids(1),
        agentId: sub.slice(6),
        isSidechain: true,
        cwd: dir,
        timestamp: "2026-09-07T12:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "needle" }] },
      })}\n`,
    );
    await boot();
    expect(idsOf(run("needle"))).toEqual([ids(1)]);
  });

  it("counts a page past the end with the same filters as a page that has rows", async () => {
    write(1, ["needle"], { day: 1, branch: "main" });
    write(2, ["needle"], { day: 5, branch: "dev" });
    write(3, ["needle"], { day: 9, branch: "dev" });
    await boot();
    const day = (d: number) => Date.UTC(2026, 8, d);
    const past = { limit: 10, offset: 10 };
    const totalFor = (over: Record<string, unknown>) => run("needle", { ...past, ...over })?.total;
    expect(totalFor({ branch: "dev" })).toBe(2);
    expect(totalFor({ provider: "codex" })).toBe(0);
    expect(totalFor({ projectPath: repo("dev") })).toBe(2);
    expect(totalFor({ since: day(4) })).toBe(2);
    expect(totalFor({ until: day(6) })).toBe(2);
    // Hidden rows are not counted either.
    const db = (cache as unknown as { db: import("better-sqlite3").Database }).db;
    db.prepare("UPDATE conversation_meta SET is_subagent = 1 WHERE id = ?").run(ids(1));
    db.prepare("UPDATE conversation_meta SET has_messages = 0 WHERE id = ?").run(ids(2));
    db.prepare("UPDATE conversation_meta SET deleted_at = 1 WHERE id = ?").run(ids(3));
    expect(totalFor({})).toBe(0);
  });

  it("leaves out rows the cache marks as a subagent or as having no messages", async () => {
    write(1, ["needle"]);
    write(2, ["needle"]);
    write(3, ["needle"]);
    await boot();
    const db = (cache as unknown as { db: import("better-sqlite3").Database }).db;
    db.prepare("UPDATE conversation_meta SET is_subagent = 1 WHERE id = ?").run(ids(1));
    db.prepare("UPDATE conversation_meta SET has_messages = 0 WHERE id = ?").run(ids(2));
    expect(idsOf(run("needle"))).toEqual([ids(3)]);
    expect(run("needle")?.total).toBe(1);
  });

  it("scores a better match higher, with a positive score", async () => {
    write(1, ["needle needle needle"]);
    await boot();
    expect(run("needle")?.hits[0].score).toBeGreaterThan(0);
  });

  it("returns the snippet for the page rows with highlight offsets", async () => {
    write(1, ["the quick brown fox jumps over the lazy dog"]);
    await boot();
    const hit = run("brown fox")?.hits[0];
    expect(hit?.snippets.text).toContain("\u0002");
    const parsed = parseFtsSnippet(hit?.snippets.text ?? "");
    expect(parsed.snippet).toContain("brown fox");
    expect(parsed.highlights.map((h) => parsed.snippet.slice(h.start, h.end))).toEqual([
      "brown",
      "fox",
    ]);
  });

  it("finds a match that sits in metadata only", async () => {
    write(1, ["nothing relevant here"], { branch: "feature-xylophone" });
    await boot();
    const hit = run("xylophone")?.hits[0];
    expect(hit?.id).toBe(ids(1));
    expect(hit?.snippets.text).not.toContain("\u0002");
  });

  it("treats query syntax as text, not as FTS operators", async () => {
    write(1, ['a quoted "needle" and a star*']);
    await boot();
    expect(() => run('"needle" OR NOT (')).not.toThrow();
  });
});

describe("parseFtsSnippet", () => {
  it("turns the control-character markers into highlight offsets", () => {
    expect(parseFtsSnippet("a \u0002b\u0003 c \u0002d\u0003")).toEqual({
      snippet: "a b c d",
      highlights: [
        { start: 2, end: 3 },
        { start: 6, end: 7 },
      ],
    });
  });
  it("returns plain text untouched", () => {
    expect(parseFtsSnippet("plain")).toEqual({ snippet: "plain", highlights: [] });
  });
});
