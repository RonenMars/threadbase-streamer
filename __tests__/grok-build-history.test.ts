import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationScanner } from "@threadbase-sh/scanner";
import { ConversationCache } from "../src/conversation-cache";
import {
  findGrokTranscriptFile,
  isGrokHistoryPath,
  listGrokTranscriptWatchDirs,
} from "../src/grok-transcript-watch";
import { ScannerManager } from "../src/scanner-manager";
import { classifyConversationFile } from "../src/services/conversations/classification";
import { canonicalizeFilePath } from "../src/utils/canonicalizeFilePath";

const SESSION = "g1g1g1g1-0000-4000-8000-000000000001";
const CURSOR_SESSION = "sess-cursor-not-grok";

const grokLines = [
  JSON.stringify({
    role: "user",
    message: {
      content: [
        {
          type: "text",
          text: "<timestamp>Monday, Jun 18, 2026, 5:22 PM (UTC+0)</timestamp>\n<user_query>\nHow do I reverse a list in Python?\n</user_query>",
        },
      ],
    },
  }),
  JSON.stringify({
    role: "assistant",
    message: {
      content: [{ type: "text", text: "Use list.reverse() in place, or reversed(lst)." }],
    },
  }),
];

const acpLines = [
  JSON.stringify({
    timestamp: "2026-06-18T17:22:00.000Z",
    method: "session/update",
    params: {
      sessionId: "01a0e8b9-d43c-7510-a1e9-7989be241d80",
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    },
  }),
];

function manager(grokRoots: string[]) {
  return new ScannerManager({
    scanProfiles: [],
    codexRoots: [],
    cursorRoots: [],
    grokRoots,
    directoryDebounceMs: 0,
    persistenceDisabled: true,
    cache: () => null,
    cacheMonitor: () => null,
    projectsRepo: () => null,
    conversationsRepo: () => null,
    cacheMetadataRepo: () => null,
    trackCacheWrite: () => {},
  });
}

function makeGrokRoot(): { root: string; file: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tb-grok-history-"));
  const file = join(
    root,
    "agent-host",
    "projects",
    "tmp-work",
    "agent-transcripts",
    SESSION,
    `${SESSION}.jsonl`,
  );
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${grokLines.join("\n")}\n`);
  return { root, file, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Grok Build history indexing", () => {
  it("scans grok-build sessions when grokRoots is set, and not when it is empty", async () => {
    const { root, cleanup } = makeGrokRoot();
    try {
      for (const [roots, expected] of [
        [[root], 1],
        [[], 0],
      ] as const) {
        const scanner = new ConversationScanner({ persistent: false });
        await scanner.scan({ profiles: [], ...manager([...roots]).codexScanOpts() });
        const found = [...scanner.getMetadataCache().values()].filter(
          (m) => m.provider === "grok-build",
        );
        expect(found).toHaveLength(expected);
        if (expected) {
          expect(found[0].sessionId).toBe(SESSION);
          expect(found[0].isImportedFromCursor).toBeFalsy();
        }
      }
    } finally {
      cleanup();
    }
  });

  it("does not reclassify Grok agent-host transcripts as cursor", async () => {
    const { root, cleanup } = makeGrokRoot();
    try {
      const scanner = new ConversationScanner({ persistent: false });
      await scanner.scan({
        profiles: [],
        providers: ["cursor", "grok-build"],
        cursorRoots: [root],
        grokRoots: [root],
      });
      const items = [...scanner.getMetadataCache().values()];
      expect(items.filter((m) => m.provider === "cursor")).toHaveLength(0);
      expect(items.filter((m) => m.provider === "grok-build")).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("classifies a Grok 2.x file by path on a cache miss", () => {
    const { file, cleanup } = makeGrokRoot();
    try {
      expect(isGrokHistoryPath(file)).toBe(true);
      const c = classifyConversationFile(file);
      expect(c.provider).toBe("grok-build");
      expect(c.hasMessages).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("still classifies Cursor agent-transcripts without agent-host as cursor", () => {
    const root = mkdtempSync(join(tmpdir(), "tb-cursor-not-grok-"));
    const file = join(
      root,
      "Users-dev-widget",
      "agent-transcripts",
      CURSOR_SESSION,
      `${CURSOR_SESSION}.jsonl`,
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${grokLines.join("\n")}\n`);
    try {
      expect(isGrokHistoryPath(file)).toBe(false);
      expect(classifyConversationFile(file).provider).toBe("cursor");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("classifies leftover 1.x updates.jsonl as grok-build with messages", () => {
    const root = mkdtempSync(join(tmpdir(), "tb-grok-acp-"));
    const file = join(
      root,
      "sessions",
      "tmp-work",
      "01a0e8b9-d43c-7510-a1e9-7989be241d80",
      "updates.jsonl",
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${acpLines.join("\n")}\n`);
    try {
      const c = classifyConversationFile(file);
      expect(c.provider).toBe("grok-build");
      expect(c.hasMessages).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the explicit-id transcript under grokRoots and not under a Cursor root", () => {
    const { root, file, cleanup } = makeGrokRoot();
    const cursorRoot = mkdtempSync(join(tmpdir(), "tb-cursor-root-"));
    try {
      expect(findGrokTranscriptFile([root], SESSION)).toBe(file);
      expect(findGrokTranscriptFile([cursorRoot], SESSION)).toBeNull();
      expect(listGrokTranscriptWatchDirs([root]).some((d) => d.includes("agent-transcripts"))).toBe(
        true,
      );
      expect(listGrokTranscriptWatchDirs([cursorRoot])).toEqual([]);
    } finally {
      cleanup();
      rmSync(cursorRoot, { recursive: true, force: true });
    }
  });

  describe("offset index", () => {
    let root: string;
    let file: string;
    let cache: ConversationCache;

    beforeEach(() => {
      const made = makeGrokRoot();
      root = made.root;
      file = made.file;
      cache = ConversationCache.open(join(root, "cache.db"));
      cache
        .getDatabase()
        .prepare(
          "INSERT INTO conversation_meta (id, file_path, provider, message_count, updated_at) VALUES (?, ?, 'grok-build', 2, 1)",
        )
        .run(SESSION, canonicalizeFilePath(file));
    });
    afterEach(() => {
      cache.close();
      rmSync(root, { recursive: true, force: true });
    });

    it("indexes Grok 2.x Cursor-envelope lines the scanner serves", async () => {
      await cache.backfillIndex(file);
      expect(cache.readMessageWindow(file, 0, 80)?.messages.map((m) => m.text)).toEqual([
        "How do I reverse a list in Python?",
        "Use list.reverse() in place, or reversed(lst).",
      ]);
    });
  });
});
