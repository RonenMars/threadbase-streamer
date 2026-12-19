import { createSubagentCountNotifier } from "../src/services/conversations/subagentCountNotifier";

describe("createSubagentCountNotifier", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (initial = 0) => {
    const counts = new Map<string, number>([["p1", initial]]);
    const running = new Map<string, number>();
    const broadcast = vi.fn();
    const active = vi.fn(async (id: string) => running.get(id) ?? 0);
    const hasClients = vi.fn(() => true);
    const n = createSubagentCountNotifier({
      count: (id) => counts.get(id) ?? 0,
      active,
      hasClients,
      broadcast,
      debounceMs: 100,
      recheckMs: 1000,
    });
    return { counts, running, active, hasClients, broadcast, n };
  };

  it("folds a burst of pokes into one frame carrying the full total", async () => {
    const { counts, broadcast, n } = setup();
    counts.set("p1", 3);
    n.poke("p1");
    n.poke("p1");
    n.poke("p1");
    expect(broadcast).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0]).toMatchObject({
      type: "subagents_changed",
      parentId: "p1",
      total: 3,
    });
  });

  it("stays quiet when the re-read count is unchanged", async () => {
    const { counts, broadcast, n } = setup();
    counts.set("p1", 2);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    n.poke("p1"); // scanner re-upserted the same children
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast).toHaveBeenCalledTimes(1);
    counts.set("p1", 3);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast.mock.calls[1][0].total).toBe(3);
  });

  it("dispose drops pending pokes", async () => {
    const { counts, active, broadcast, n } = setup();
    counts.set("p1", 1);
    n.poke("p1");
    n.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(active).not.toHaveBeenCalled();
    n.poke("p1"); // a late row write after shutdown
    await vi.advanceTimersByTimeAsync(1000);
    expect(active).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("sends active, and a second frame when a sub-agent finishes with no further poke", async () => {
    const { counts, running, broadcast, n } = setup();
    counts.set("p1", 2);
    running.set("p1", 2);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast.mock.calls.map(([m]) => [m.total, m.active])).toEqual([[2, 2]]);
    await vi.advanceTimersByTimeAsync(3000); // rechecks that find no change are silent
    expect(broadcast).toHaveBeenCalledTimes(1);
    running.set("p1", 1);
    await vi.advanceTimersByTimeAsync(1000);
    running.set("p1", 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(broadcast.mock.calls.map(([m]) => [m.total, m.active])).toEqual([
      [2, 2],
      [2, 1],
      [2, 0],
    ]);
  });

  it("stops rechecking once nothing runs", async () => {
    const { counts, running, active, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    running.set("p1", 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(active).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(active).toHaveBeenCalledTimes(2);
  });

  it("reads activity once per recheck, not on every write of a running sub-agent", async () => {
    const { counts, running, active, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    for (let i = 0; i < 9; i++) {
      n.poke("p1");
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(active).toHaveBeenCalledTimes(1);
  });

  it("sends a new sub-agent on the debounce while others run, not on the recheck", async () => {
    const { counts, running, broadcast, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    counts.set("p1", 2);
    running.set("p1", 2);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast.mock.calls[1]?.[0]).toMatchObject({ total: 2, active: 2 });
  });

  it("reads no transcripts while nobody is connected, then reports the finish", async () => {
    const { counts, running, active, hasClients, broadcast, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    hasClients.mockReturnValue(false);
    running.set("p1", 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(active).toHaveBeenCalledTimes(1);
    hasClients.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast.mock.calls[1][0].active).toBe(0);
  });

  it("keeps a poke that lands while activity is being read", async () => {
    const { counts, active, broadcast, n } = setup();
    let release = (_: number) => {};
    active.mockImplementationOnce(() => new Promise<number>((r) => (release = r)));
    counts.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    counts.set("p1", 2);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(150);
    expect(active).toHaveBeenCalledTimes(1);
    release(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcast.mock.calls.map(([m]) => m.total)).toEqual([1, 2]);
  });

  it("survives a failed read and still reports the finish", async () => {
    const { counts, running, active, broadcast, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    active.mockRejectedValueOnce(new Error("db closed"));
    running.set("p1", 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(broadcast).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(broadcast.mock.calls[1]?.[0].active).toBe(0);
  });

  it("dispose during a read sends nothing and arms no recheck", async () => {
    const { counts, active, broadcast, n } = setup();
    let release = (_: number) => {};
    active.mockImplementationOnce(() => new Promise<number>((r) => (release = r)));
    counts.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    n.dispose();
    release(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(broadcast).not.toHaveBeenCalled();
    expect(active).toHaveBeenCalledTimes(1);
  });

  it("dispose stops a pending recheck", async () => {
    const { counts, running, active, n } = setup();
    counts.set("p1", 1);
    running.set("p1", 1);
    n.poke("p1");
    await vi.advanceTimersByTimeAsync(100);
    n.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(active).toHaveBeenCalledTimes(1);
  });
});
