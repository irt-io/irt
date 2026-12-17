import { DataError, type DataOp, defineSchema, entity } from "@irtio/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineRoom, MAX_VIEW_BACKOFF, VIEW_INTERVAL } from "./index.js";
import { type RoomContext, type RoomDefinition, RoomRuntime } from "./room.js";

const District = defineSchema({ state: entity("district", { edits: "u16", visits: "u16", done: "bool" }) });

/** A district whose view shows its edits, and is none once it's done. */
const district = defineRoom({
  schema: District,
  view({ room }) {
    if (room.state.done) return null;
    return { value: { edits: room.state.edits }, meta: { edits: room.state.edits } };
  },
});

interface Query {
  op: DataOp;
  at: number;
  resolve(result: unknown): void;
  reject(e: DataError): void;
}

/**
 * Starts a room on a clock the test moves, whose data calls wait for the test to answer them.
 * `step` moves the clock and runs housekeeping when it's due, as a room host does.
 */
async function start(def: RoomDefinition<any, any, any, any>, views: string | null = "rooms") {
  let now = 0;
  const queries: Query[] = [];
  const ctx: RoomContext = {
    out: () => {},
    now: () => now,
    wall: () => 1_700_000_000_000 + now,
    failed: (_room, reason) => {
      throw new Error(reason);
    },
    running: (_name, fn) => fn(),
    query: (op) => new Promise((resolve, reject) => queries.push({ op, at: now, resolve, reject })),
    handoff: async () => ({ error: "unavailable" }),
    flushSoon: () => {},
    wake: () => {},
    env: {},
    views: views ?? undefined,
  };
  const rt = new RoomRuntime(def, { project: "p", id: "d_0_1", generation: 1 }, { joinCode: null, maxSpeakers: null, meta: null, creator: null, maxPlayers: null }, ctx);
  expect(await rt.start(new Uint8Array(0), [])).toBe(true);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const step = async (ms: number) => {
    const until = now + ms;
    while (rt.wakeAt <= until) {
      now = Math.max(now, rt.wakeAt);
      rt.housekeep();
      await settle();
    }
    now = until;
    await settle();
  };
  /** Answers the oldest unanswered call: with its result, or refused with `code`. */
  const answer = async (code?: string) => {
    const q = queries.find((x) => !(x as { done?: boolean }).done)!;
    (q as { done?: boolean }).done = true;
    if (code) q.reject(new DataError(code as "E_LIMIT", "refused"));
    else q.resolve({ id: "d_0_1", version: 1 });
    await settle();
  };
  /** Moves the clock until the room sends another data call. */
  const next = async () => {
    const n = queries.length;
    for (let i = 0; i < 1000 && queries.length === n; i++) await step(250);
    expect(queries.length).toBe(n + 1);
  };
  const state = rt.state as unknown as { edits: number; visits: number; done: boolean };
  return { rt, queries, step, next, answer, state };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a room's view", () => {
  it("is written as the room starts, before anything changes, to the collection flagged for views", async () => {
    const quiet = defineRoom({ view: () => ({ value: 1 }) });
    const { queries, step } = await start(quiet, "lobby-views");
    await step(0);
    expect(queries.map((q) => q.op)).toEqual([{ op: "entry.put", collection: "lobby-views", id: "d_0_1", value: 1 }]);
  });

  it("is written at most once a second, only when it differs, and a view of null deletes the entry", async () => {
    const { queries, step, answer, state } = await start(district);
    await step(0);
    await answer();
    state.edits = 1;
    await step(0);
    state.edits = 2;
    await step(VIEW_INTERVAL - 1);
    expect(queries).toHaveLength(1);
    await step(1);
    await answer();
    // A change the view doesn't show runs it, and writes nothing.
    state.visits++;
    await step(3 * VIEW_INTERVAL);
    expect(queries).toHaveLength(2);
    state.done = true;
    await step(VIEW_INTERVAL);
    expect(queries.map((q) => [q.at, q.op.op, (q.op as { value?: unknown }).value])).toEqual([
      [0, "entry.put", { edits: 0 }],
      [VIEW_INTERVAL, "entry.put", { edits: 2 }],
      [4 * VIEW_INTERVAL, "entry.delete", undefined],
    ]);
  });

  it("has one write in flight at a time, and writes what changed meanwhile once it's answered", async () => {
    const { queries, step, answer, state } = await start(district);
    await step(0);
    state.edits = 5;
    await step(5 * VIEW_INTERVAL);
    expect(queries).toHaveLength(1);
    await answer();
    await step(VIEW_INTERVAL);
    expect(queries.map((q) => (q.op as { value?: unknown }).value)).toEqual([{ edits: 0 }, { edits: 5 }]);
  });

  it("tries a refused write again, waiting longer each time up to MAX_VIEW_BACKOFF, whatever the refusal, and goes back to once a second when one is taken", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { queries, step, next, answer, state } = await start(district);
    // A finished game's null refused by an unreachable data service isn't lost.
    state.done = true;
    await step(0);
    for (const code of ["E_UNAVAILABLE", "E_LIMIT", "E_INVALID", "E_UNKNOWN", "E_LIMIT", "E_LIMIT", "E_LIMIT", "E_LIMIT"]) {
      await answer(code);
      await next();
    }
    const gaps = queries.slice(1).map((q, i) => q.at - queries[i]!.at);
    expect(gaps).toEqual([2000, 3000, 5000, 9000, 17000, 33000, 61000, 61000]);
    expect(queries.every((q) => q.op.op === "entry.delete")).toBe(true);
    await answer();
    state.done = false;
    await next();
    await answer();
    state.edits = 1;
    await next();
    expect(queries.at(-1)!.at - queries.at(-2)!.at).toBe(VIEW_INTERVAL);
    expect(queries.slice(-2).map((q) => q.op.op)).toEqual(["entry.put", "entry.put"]);
  });

  it("is logged once a process and not written when the project flags no collection for views, and the room runs on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rt, queries, step, state } = await start(district, null);
    for (let i = 0; i < 3; i++) {
      state.edits++;
      await step(2 * VIEW_INTERVAL);
    }
    // Nor again for another room, or the same one woken.
    const other = await start(district, null);
    await other.step(2 * VIEW_INTERVAL);
    expect([...queries, ...other.queries]).toHaveLength(0);
    const lines = logged.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("flags no collection with views: true");
    expect(rt.stopped).toBe(false);
  });
});

describe("a room's last view as it hibernates", () => {
  it("is sent when it differs from what was written, without logging the reply the room host gives up on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rt, queries, step, answer, state } = await start(district);
    await step(0);
    await answer();
    rt.lastView();
    expect(queries).toHaveLength(1);
    state.done = true;
    rt.lastView();
    expect(queries.map((q) => q.op.op)).toEqual(["entry.put", "entry.delete"]);
    rt.abort();
    await answer("E_UNAVAILABLE");
    expect(logged).not.toHaveBeenCalled();
  });

  it("doesn't log a write in flight the room host gives up on as the room leaves", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rt, step, answer } = await start(district);
    await step(0);
    rt.abort();
    await answer("E_UNAVAILABLE");
    expect(logged).not.toHaveBeenCalled();
  });

  it("isn't sent while a write is in flight, which could land after it", async () => {
    const { rt, queries, step, state } = await start(district);
    await step(0);
    state.done = true;
    rt.lastView();
    expect(queries).toHaveLength(1);
  });
});

describe("the collection flagged for views", () => {
  it("refuses room code's writes, and only that collection", async () => {
    const { rt, queries } = await start(defineRoom({}), "rooms");
    const refused = await Promise.all([rt.collection("rooms").put({ id: "x", value: 1 }), rt.collection("rooms").delete("x")].map((p) => p.then(() => null, (e: DataError) => e.code)));
    expect(refused).toEqual(["E_FORBIDDEN", "E_FORBIDDEN"]);
    void rt.collection("games").put({ id: "x", value: 1 });
    void rt.collection("rooms").get("x");
    expect(queries.map((q) => [q.op.op, q.op.collection])).toEqual([
      ["entry.put", "games"],
      ["entry.get", "rooms"],
    ]);
  });

  it("is any collection when the project flags another, even one called rooms", async () => {
    const { rt, queries } = await start(defineRoom({}), "open-games");
    void rt.collection("rooms").put({ id: "x", value: 1 });
    expect(queries.map((q) => [q.op.op, q.op.collection])).toEqual([["entry.put", "rooms"]]);
  });
});
