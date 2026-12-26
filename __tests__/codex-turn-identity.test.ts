import { readFileSync } from "node:fs";
import { join } from "node:path";

// The turn identity contract (docs/architecture/2026-08-12-structured-session-events.md):
// the app-server's turn.id is the id the rollout records, so a reader of either agrees.
const dir = join(__dirname, "fixtures/codex-app-server/0.180.0");
const lines = (f: string) =>
  readFileSync(join(dir, f), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

it("Codex 0.180.0: the app-server turn.id is the rollout's turn_id", () => {
  const wire = lines("turn-id.app-server.jsonl");
  const ids = new Set(wire.map((m) => m.params.turn.id));
  expect(wire.map((m) => m.method)).toEqual(["turn/started", "turn/completed"]);
  expect(ids.size).toBe(1);
  const rollout = lines("turn-id.rollout.jsonl");
  expect(rollout.map((m) => m.payload.type ?? m.type)).toEqual([
    "task_started",
    "turn_context",
    "task_complete",
  ]);
  for (const m of rollout) expect(m.payload.turn_id).toBe([...ids][0]);
});
