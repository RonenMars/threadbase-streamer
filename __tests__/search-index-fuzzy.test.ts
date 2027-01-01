import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCache } from "../src/conversation-cache";
import { ScannerManager } from "../src/scanner-manager";

const ids = (n: number) => `9c1f0e2a-${String(n).padStart(4, "0")}-4222-8333-444455556666`;

// Real scanner, real cache.db: "ready" means what it means in production.
describe("SearchIndex.query typo tolerance", () => {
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
    dir = mkdtempSync(join(tmpdir(), "search-index-fuzzy-"));
    mkdirSync(join(dir, "projects", "fixture"), { recursive: true });
    cache = ConversationCache.open(join(dir, "cache.db"), 3, undefined, {});
    managers = [];
  });
  afterEach(async () => {
    for (const m of managers) await m.close();
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds the word a mistyped one was meant to be", async () => {
    write(1, ["the socket will reconnect after a drop"]);
    await boot();
    expect(run("reconnect")?.total).toBe(1); // control: the correct spelling hits
    expect(idsOf(run("recnonect"))).toEqual([ids(1)]); // transposition
    expect(idsOf(run("reconect"))).toEqual([ids(1)]); // dropped letter
    expect(idsOf(run("reconnnect"))).toEqual([ids(1)]); // doubled letter
    expect(idsOf(run("recinnect"))).toEqual([ids(1)]); // wrong letter
  });

  it("does not guess when nothing is close", async () => {
    write(1, ["the socket will reconnect after a drop"]);
    await boot();
    expect(run("zzzzzzzzzz")).toEqual({ hits: [], total: 0 });
  });

  it("leaves short words alone", async () => {
    write(1, ["a cat sat down"]);
    await boot();
    expect(run("cot")?.total).toBe(0);
  });

  it("allows one edit in a short word and two in a long one", async () => {
    write(1, ["the websocket reconnects and the proxy resets"]);
    await boot();
    expect(run("proxi")?.total).toBe(1);
    expect(run("pxxxy")?.total).toBe(0);
    expect(run("webscoekt")?.total).toBe(1); // a transposition is one edit
    expect(run("wbsockxt")?.total).toBe(1);
    expect(run("wbsockxx")?.total).toBe(0);
  });

  it("corrects only the word that is wrong, and keeps the others", async () => {
    write(1, ["a quokka walked past the reconnect handler"]);
    write(2, ["a quokka walked past the retry handler"]);
    await boot();
    expect(idsOf(run("quokka recnonect"))).toEqual([ids(1)]);
  });

  it("does not touch a query that already has hits", async () => {
    write(1, ["the reconnect handler"]);
    write(2, ["a recnonect typo kept verbatim in a log"]);
    await boot();
    // The exact spelling exists, so only its own conversation answers.
    expect(idsOf(run("recnonect"))).toEqual([ids(2)]);
  });

  it("applies the filters to the corrected query", async () => {
    write(1, ["the socket will reconnect"], { branch: "main" });
    write(2, ["the socket will reconnect"], { branch: "dev" });
    await boot();
    expect(idsOf(run("recnonect", { branch: "dev" }))).toEqual([ids(2)]);
  });

  it("pages and counts the corrected query like any other", async () => {
    for (let n = 1; n <= 3; n++) write(n, [`the socket will reconnect ${"x ".repeat(n)}`]);
    await boot();
    const page = run("recnonect", { limit: 2, offset: 2 });
    expect([page?.total, page?.hits.length]).toEqual([3, 1]);
  });

  it("keeps a half-typed word a prefix while correcting another", async () => {
    write(1, ["quokka reconnect"]);
    write(2, ["quokka reconcile"]);
    write(3, ["quokka reconx"]); // one edit from "reconn", but "reconn" is a prefix here
    await boot();
    expect(idsOf(run("quokkka reconn"))).toEqual([ids(1)]);
    expect(idsOf(run("reconn quokkka"))).toEqual([ids(1)]);
  });

  it("takes the five nearest words, closest and most used first", async () => {
    // Six words one edit from "quokkamar": the busiest, then the rest alphabetically.
    const words = ["ab", "ac", "ad", "ae", "af"].map((s) => `quokkama${s.slice(1)}`);
    let n = 1;
    for (const w of words) write(n++, [w]);
    for (let k = 0; k < 3; k++) write(n++, ["quokkamat"]);
    // Two edits away, and the most used of all: farther words lose to nearer ones.
    for (let k = 0; k < 5; k++) write(n++, ["quokkamxx"]);
    await boot();
    // 3 (at) + 4 (b, c, d, e) = 7; "f" is the sixth word, "xx" is too far to make the cut.
    expect(run("quokkamar")?.total).toBe(7);
  });

  it("leaves a hyphenated word alone", async () => {
    write(1, ["the socket will reconnect"]);
    await boot();
    expect(run("recnonect-zzz")?.total).toBe(0);
  });
});
