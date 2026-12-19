import type { WSMessage } from "../../types";

/** Trailing window that folds a burst of child writes (8 children at spawn) into one count. */
export const SUBAGENT_COUNT_DEBOUNCE_MS = 400;

/** How often a parent with a running sub-agent is re-read, and so how late a finish can arrive. */
export const SUBAGENT_RECHECK_MS = 5_000;

/**
 * Tells clients when a parent's sub-agent count, or how many of them still run,
 * changes, so a client can follow both without polling. A poke is only a hint
 * that a child row was written or reported as running: both numbers are re-read
 * and sent only when one differs from the last frame, because the scanner
 * re-upserts unchanged children on every reconcile. The frame always carries
 * full counts, never a delta, so a client that missed one is corrected by the next.
 *
 * A finish often writes no child row (the sidecar flips to `finished`, or a
 * quiet agent passes its time limit), so no poke announces it. While a parent
 * has a running sub-agent it is re-read every SUBAGENT_RECHECK_MS instead.
 */
export function createSubagentCountNotifier(deps: {
  count: (parentId: string) => number;
  /** How many of the parent's sub-agents still run. Reads files, so it is skipped with no clients. */
  active: (parentId: string) => Promise<number>;
  hasClients: () => boolean;
  broadcast: (msg: WSMessage) => void;
  debounceMs?: number;
  recheckMs?: number;
}): { poke: (parentId: string) => void; dispose: () => void } {
  type Timers = Map<string, ReturnType<typeof setTimeout>>;
  const last = new Map<string, { total: number; active: number }>();
  const pokes: Timers = new Map();
  const rechecks: Timers = new Map();
  const reading = new Set<string>();
  let disposed = false;

  const arm = (timers: Timers, parentId: string, ms: number) => {
    if (disposed || timers.has(parentId)) return;
    const t = setTimeout(() => {
      timers.delete(parentId);
      void check(parentId);
    }, ms);
    t.unref?.();
    timers.set(parentId, t);
  };
  const poke = (parentId: string) =>
    arm(pokes, parentId, deps.debounceMs ?? SUBAGENT_COUNT_DEBOUNCE_MS);

  const check = async (parentId: string) => {
    // The read in flight may predate this poke, so look again after it.
    if (reading.has(parentId)) return poke(parentId);
    reading.add(parentId);
    try {
      if (deps.hasClients()) {
        const prev = last.get(parentId);
        const total = deps.count(parentId);
        // A running sub-agent pokes on every write; the pending recheck covers those.
        if (rechecks.has(parentId) && total === prev?.total) return;
        const active = await deps.active(parentId);
        if (disposed) return;
        if (total !== prev?.total || active !== prev.active) {
          last.set(parentId, { total, active });
          deps.broadcast({
            type: "subagents_changed",
            parentId,
            total,
            active,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } catch {
      // The cache closed or was swapped mid-read: the recheck below tries again.
    } finally {
      reading.delete(parentId);
    }
    if (last.get(parentId)?.active) arm(rechecks, parentId, deps.recheckMs ?? SUBAGENT_RECHECK_MS);
  };

  return {
    poke,
    dispose() {
      disposed = true;
      for (const timers of [pokes, rechecks]) {
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
      }
    },
  };
}
