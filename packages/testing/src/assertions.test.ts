import { CallRejected, defineCalls, defineRoom, defineSchema, entity, type Interest } from "@irtio/room";
import { describe, expect, it } from "vitest";
import { testRoom } from "./index.js";

const Cursor = entity("cursor", { x: "f32", y: "f32" }, { writable: ["x", "y"] });
const Note = entity("note", { text: "json" });
const Settings = entity("settings", { volume: "u8" }, { writable: ["volume"] });

/** A room without ticks that adds `n` notes of random text for a message `n`, and sleeps after `sleep` quiet milliseconds. */
function notes(sleep?: number) {
  return defineRoom({
    schema: defineSchema({ entities: [Note] }),
    ...(sleep === undefined ? {} : { sleep: { after: sleep } }),
    onMessage(message, { room }) {
      for (let i = 0; i < (message as number); i++) room.entities.create(Note, { text: [Array.from({ length: 20 }, () => Math.random().toString(36).slice(2)).join("")] });
    },
  });
}

const board = defineRoom({ tickRate: 20,
  schema: defineSchema({
    private: Settings,
    entities: [Cursor, Note],
    calls: defineCalls<{ seat(args: { n: number }): { n: number } }>(),
  }),
  onCreate({ room }) {
    room.entities.create(Note, { text: ["hello"] });
  },
  onJoin(conn, { room }) {
    room.entities.create(Cursor, {}, { owner: conn.player });
  },
  onMessage(message, { room }) {
    const n = message as number;
    // Random text, so state updates' compression can't shrink it.
    for (let i = 0; i < n; i++) room.entities.create(Note, { text: [Array.from({ length: 20 }, () => Math.random().toString(36).slice(2)).join("")] });
  },
  writes: {
    cursor: (write) => (write.x === undefined ? write : { ...write, x: Math.min(100, Math.max(0, write.x)) }),
    settings: (write) => (write.volume !== undefined && write.volume > 10 ? undefined : write),
  },
  calls: {
    seat({ n }) {
      if (n > 4) throw new CallRejected("the table has 4 seats");
      return { n };
    },
  },
});

// Interest by team, where keysOf reads a table the test changes without touching the entity.
const teams = new Map<string, string>();
const byTeam: Interest = {
  keysOf: (e) => [teams.get((e as unknown as { owner: string }).owner) ?? "none"],
  subscriptionsOf: (conn) => [teams.get(conn.player) ?? "none"],
};
const Runner = entity("runner", { owner: "string" });
const teamRoom = defineRoom({ tickRate: 20,
  schema: defineSchema({ entities: [Runner] }),
  interest: byTeam,
  onJoin(conn, { room }) {
    room.entities.create(Runner, { owner: conn.player });
  },
});

describe("assertions", () => {
  it("expectConverged passes once clients hold what the room sent, and names what differs", async () => {
    const t = testRoom(board);
    const alice = await t.connect({ player: "alice" });
    await t.connect({ player: "bob" });
    t.expectConverged();

    const [note] = [...alice.client.entities.all(Note)];
    (note!.text as string[]).push("forged");
    expect(() => t.expectConverged()).toThrow(
      `Expected every client of room test/room to hold what the room sends it at tick ${t.live.tick}, but:\n` +
        `  client "alice" (connection 1) in room test/room: 1 entities differ from the room's or are missing\n` +
        `    note ${note!.id}: the room has {"text":["hello"]}, the client {"text":["hello","forged"]}`,
    );
  });

  it("expectNoVisibilityLeaks fails when a client sees what its interest excludes now", async () => {
    teams.clear();
    teams.set("alice", "red").set("bob", "red");
    const t = testRoom(teamRoom);
    const alice = await t.connect({ player: "alice" });
    await t.connect({ player: "bob" });
    await t.host.tick();
    t.expectNoVisibilityLeaks();

    // The room's index keeps bob's old key, so alice goes on seeing him.
    teams.set("bob", "blue");
    await t.host.tick();
    const bob = alice.view(Runner).find((r) => r.owner === "bob")!;
    expect(() => t.expectNoVisibilityLeaks()).toThrow(
      `Expected no client of room test/room to see what its interest excludes at tick ${t.live.tick}, but:\n  client "alice" (connection 1) in room test/room sees runner ${bob.id as number}`,
    );
  });

  it("expectNoVisibilityLeaks and expectConverged work out keys from a keysOf by kind", async () => {
    const Spy = entity("spy", { owner: "string", target: "string" }, { restricted: ["target"] });
    const side = new Map([["alice", "red"], ["bob", "blue"]]);
    const t = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Runner, Spy] }),
        interest: { keysOf: { runner: (r) => [side.get(r.owner)!], spy: () => ["all"] }, subscriptionsOf: (c) => [side.get(c.player)!, "all"] },
        audiences: { keysOf: { spy: (s) => [side.get(s.owner)!] }, subscriptionsOf: (c) => [side.get(c.player)!] },
        onJoin(conn, { room }) {
          room.entities.create(Runner, { owner: conn.player });
          room.entities.create(Spy, { owner: conn.player, target: `${conn.player}'s target` });
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    await t.connect({ player: "bob" });
    await t.host.tick();
    t.expectNoVisibilityLeaks();
    t.expectConverged();
    expect(alice.view(Runner).map((r) => r.owner)).toEqual(["alice"]);

    // The room's indexes keep bob's entities on blue, since they don't change, but the checks
    // call keysOf afresh: alice should now hold his spy's target and his runner.
    side.set("bob", "red");
    await t.host.tick();
    expect(() => t.expectConverged()).toThrow(/client "alice" \(connection 1\) in room test\/room.*: 2 entities differ[^]*spy \d+: the room has .*"bob's target".*"target":""/);
    // And once alice is on blue, she sees bob's runner, which is red now.
    side.set("alice", "blue");
    await t.host.tick();
    expect(() => t.expectNoVisibilityLeaks()).toThrow(/client "alice" \(connection 1\) in room test\/room sees runner/);
  });

  it("expectUnderBandwidth leaves out the full update a join sends and catches a heavy tick", async () => {
    const t = testRoom(board);
    const alice = await t.connect({ player: "alice" });
    await t.host.tick();
    t.expectUnderBandwidth(200);

    alice.send(20);
    await t.host.tick();
    expect(alice.peakTickBytes).toMatchObject({ tick: t.live.tick, bytes: expect.any(Number) });
    expect(alice.peakTickBytes!.bytes).toBeGreaterThan(2000);
    expect(() => t.expectUnderBandwidth(2000)).toThrow(
      `Expected the room test/room to send each client at most 2000 bytes a tick, but:\n  client "alice" (connection 1) in room test/room was sent ${alice.peakTickBytes!.bytes} bytes at tick ${t.live.tick}`,
    );

    // A reconnect's full update doesn't count either.
    const before = alice.peakTickBytes;
    alice.drop();
    await alice.reconnected();
    expect(alice.peakTickBytes).toEqual(before);
  });

  it("expectUnderBandwidth counts by 50 ms of a 20 Hz clock in a room without ticks", async () => {
    const burst = testRoom(notes());
    const alice = await burst.connect({ player: "alice" });
    const tick = Math.floor(burst.host.clock.now() / 50);
    for (let i = 0; i < 5; i++) alice.send(4);
    await burst.host.advance(50);
    expect(alice.peakTickBytes).toMatchObject({ tick, bytes: expect.any(Number) });
    expect(alice.peakTickBytes!.bytes).toBeGreaterThan(2000);
    expect(() => burst.expectUnderBandwidth(2000)).toThrow(`was sent ${alice.peakTickBytes!.bytes} bytes at tick ${tick}`);

    const spread = testRoom(notes());
    const bob = await spread.connect({ player: "bob" });
    for (let i = 0; i < 5; i++) {
      bob.send(4);
      await spread.host.advance(50);
    }
    expect(bob.peakTickBytes!.bytes).toBeLessThan(2000);
    spread.expectUnderBandwidth(2000);
  });

  it("expectUnderBandwidth goes on counting by the clock across a sleep and a wake", async () => {
    const t = testRoom(notes(1000));
    const alice = await t.connect({ player: "alice" });
    alice.send(4);
    await t.host.advance(50);
    const before = alice.peakTickBytes!;
    await t.host.advance(1500);
    expect(alice.client.asleep).toBe(true);

    alice.send(0);
    await t.host.advance(200);
    expect(alice.client.asleep).toBe(false);
    // The woken room is a new generation, whose own ticks would start again; its bytes are counted
    // at the clock's tick, apart from the old one's.
    const tick = Math.floor(t.host.clock.now() / 50);
    alice.send(4);
    alice.send(4);
    await t.host.advance(50);
    const after = alice.peakTickBytes!;
    expect(after.tick).toBe(tick);
    expect(after.bytes).toBeGreaterThan(before.bytes);
    expect(() => t.expectUnderBandwidth(before.bytes)).toThrow(`was sent ${after.bytes} bytes at tick ${after.tick}`);
  });

  it("expectRejected resolves with the call's error, and throws when the call succeeds", async () => {
    const t = testRoom(board);
    const alice = await t.connect({ player: "alice" });
    const error = await t.expectRejected(alice.client.calls.seat({ n: 5 }), "4 seats");
    expect(error.message).toContain("the table has 4 seats");
    await expect(t.expectRejected(alice.client.calls.seat({ n: 5 }), /five/)).rejects.toThrow(
      "Expected the call to room test/room to be rejected with /five/, but it was rejected with: ",
    );
    await expect(t.expectRejected(alice.client.calls.seat({ n: 2 }))).rejects.toThrow('Expected the call to room test/room to be rejected, but it resolved with {"n":2}');
  });

  it("expectWriteRejected passes for clamped and refused writes, and says why an applied one got through", async () => {
    const t = testRoom(board);
    const alice = await t.connect({ player: "alice" });
    const [cursor] = alice.mine(Cursor);
    await alice.expectWriteRejected(cursor!, { x: 1e6 });
    expect(t.live.entities.get(cursor!.id)).toMatchObject({ x: 100 });
    await alice.expectWriteRejected(alice.private, { volume: 200 });

    await expect(alice.expectWriteRejected(cursor!, { y: 1e6 })).rejects.toThrow(
      `Expected the room to reject client "alice" (connection 1) in room test/room's write cursor ${cursor!.id}.y = 1000000, but it applied it: its cursor write handler let it through`,
    );
  });
});
