import { TestClock, testRoom } from "@irtio/testing";
import { decodePart, decodeServer, encodeChanges, encodeClient, type ClientMessage, PART_RESUME, PROTOCOL_VERSION } from "@irtio/protocol";
import { describe, expect, it } from "vitest";
import type { HostFrame } from "./frames.js";
import { type Clock, FLUSH_WINDOW, RoomHost } from "./host.js";
import { CallRejected, defineCalls, defineRoom, defineSchema, entity } from "./index.js";

const Piece = entity("piece", { owner: "string", x: "i32" }, { writable: ["x"] });
const Board = entity("board", { moves: "u32", turn: "string" });
const calls = defineCalls<{ move: (args: { to: number }) => number; slow: () => number }>();
const schema = defineSchema({ state: Board, entities: [Piece], calls });

/** A turn-based room: no tickRate, so what it changes goes out as its code yields. */
const board = defineRoom({
  schema,
  onJoin(conn, { room }) {
    room.entities.create(Piece, { owner: conn.player, x: 0 }, { owner: conn.player });
  },
  onMessage(message, { room }) {
    room.state.moves += (message as { add: number }).add;
  },
  calls: {
    move({ to }, { room, connection: conn }) {
      if (to < 0) throw new CallRejected("off the board");
      for (const p of room.entities.all(Piece)) if (p.owner === conn.player) p.x = to;
      room.state.moves += 1;
      return room.state.moves;
    },
    async slow(_, { room }) {
      await Promise.resolve();
      room.state.turn = "after an await";
      return 1;
    },
  },
  writes: {
    piece: (write) => (write.x !== undefined && write.x > 100 ? { x: 100 } : write),
  },
  onPlayerLeave(player, { room }) {
    room.state.turn = `${player} left`;
  },
});

const pieceOf = (c: { view(k: typeof Piece): Record<string, unknown>[] }, player: string) => c.view(Piece).find((p) => p.owner === player)! as { x: number };

describe("a room without ticks", () => {
  it("flushes a change after a quiet spell as its code yields, and a stream of changes once a window", async () => {
    let t = 1000;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    const clock: Clock = {
      now: () => t,
      wall: () => t,
      setTimeout: (fn, ms) => (timers.set(++id, { at: t + Math.max(0, ms), fn }), id),
      clearTimeout: (h) => void timers.delete(h as number),
      moves: true,
    };
    const advance = async (ms: number) => {
      const until = t + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        t = Math.max(t, next[1].at);
        next[1].fn();
        await new Promise((r) => setImmediate(r));
      }
      t = until;
      await new Promise((r) => setImmediate(r));
    };
    const frames: { at: number; f: HostFrame }[] = [];
    const host = new RoomHost({ default: board }, (f) => frames.push({ at: t, f }), clock);
    const room = { project: "p", id: "r", generation: 1 };
    host.handle({ type: "start-room", room, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await new Promise((r) => setImmediate(r));
    host.handle({ type: "open", room, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    await advance(100);
    const add = () =>
      host.handle({ type: "data", room, connection: 1, flags: 0, payload: encodeClient({ type: "message", flags: 1, payload: new TextEncoder().encode('{"add":1}') }) });
    const appends = () => frames.filter(({ f }) => f.type === "store-append");

    const quiet = appends().length;
    add();
    await Promise.resolve();
    expect(appends().length, "flushed as the handler's task ended").toBe(quiet + 1);

    for (let i = 0; i < 40; i++) {
      add();
      await Promise.resolve();
      await advance(5);
    }
    await advance(FLUSH_WINDOW);
    const stream = appends().slice(quiet + 1);
    expect(stream.length).toBe(Math.ceil((40 * 5) / FLUSH_WINDOW));
    for (let i = 1; i < stream.length; i++) expect(stream[i]!.at - stream[i - 1]!.at).toBeGreaterThanOrEqual(FLUSH_WINDOW);
    expect(host.room("p", "r")!.state.moves).toBe(41);

    // A sleep that comes while a flush is held for the window sends it, and the reply it holds.
    const call = encodeClient({ type: "call", id: 1, name: "move", flags: 1, view: 0, payload: new TextEncoder().encode('{"to":3}') });
    add();
    await Promise.resolve();
    host.handle({ type: "data", room, connection: 1, flags: 0, payload: call });
    await Promise.resolve();
    const before = appends().length;
    host.handle({ type: "hibernate-room", room, sleep: true });
    await advance(100);
    expect(appends().length).toBe(before + 1);
    expect(frames.map(({ f }) => f.type)).toContain("room-hibernated");
    expect(frames.map(({ f }) => f.type)).not.toContain("room-stopped");
    host.close();
  });

  it("has no ticks: tickRate is 0 and t.tick() throws, while settle() still moves the clock", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    expect(room.live.tickRate).toBe(0);
    expect(alice.client.tickRate).toBe(0);
    await expect(room.host.tick()).rejects.toThrow(/no tickRate/);
    expect(() => alice.client.serverTick()).toThrow(/no ticks/);
    await room.settle();
    expect(room.live.tick).toBe(0);
  });

  it("sends what a message handler changes without the clock moving", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const at = room.host.clock.now();
    alice.send({ add: 2 });
    await room.host.advance(0);
    expect(room.host.clock.now()).toBe(at);
    expect(bob.client.state.moves).toBe(2);
  });

  it("replies to a call that changed room state after its store-append, without the clock moving", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const at = room.host.clock.now();
    const reply = alice.client.calls.move({ to: 5 });
    await room.host.advance(0);
    expect(await reply).toBe(1);
    expect(room.host.clock.now()).toBe(at);
    expect(pieceOf(bob, "alice").x).toBe(5);
    expect(room.stored().state.moves).toBe(1);
    await expect(alice.client.calls.move({ to: -1 })).rejects.toThrow("off the board");
  });

  it("sends a change made after an await in a call handler without the clock moving", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const reply = alice.client.calls.slow();
    await room.host.advance(0);
    expect(await reply).toBe(1);
    expect(bob.client.state.turn).toBe("after an await");
  });

  it("sends two messages that arrive together as one state update", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const updates: number[] = [];
    bob.client.addEventListener("update", (e) => updates.push(e.detail.update));
    alice.send({ add: 1 });
    alice.send({ add: 1 });
    await room.host.advance(0);
    expect(bob.client.state.moves).toBe(2);
    expect(updates).toHaveLength(1);
    expect(bob.client.update).toBe(updates[0]);
  });

  it("applies an owner's writes as they arrive, correcting a clamped one in the same update", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const mine = alice.mine(Piece)[0]!;
    mine.x = 7;
    await room.host.advance(0);
    expect(pieceOf(bob, "alice").x).toBe(7);
    mine.x = 500;
    // Within WRITE_GAP of the last send, so it waits that long.
    await room.host.advance(0);
    expect(pieceOf(bob, "alice").x).toBe(7);
    await room.host.advance(16);
    expect(pieceOf(bob, "alice").x).toBe(100);
    expect(mine.x).toBe(100);
    alice.expectCorrected(mine.id, "x");
  });

  it("sends a burst of writes as two frames: the first at once, the rest after WRITE_GAP", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(1000);
    const mine = alice.mine(Piece)[0]!;
    const sent = () => alice.client.stats.sent.write?.messages ?? 0;
    const before = sent();
    mine.x = 1;
    await room.host.advance(0);
    for (let x = 2; x <= 10; x++) {
      mine.x = x;
      await room.host.advance(1);
    }
    expect(sent() - before).toBe(1);
    await room.host.advance(16);
    expect(sent() - before).toBe(2);
    expect([...room.live.entities.all(Piece)].find((p) => p.owner === "alice")!.x).toBe(10);
  });

  it("ends a player's presence at once when it leaves, running onPlayerLeave", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await alice.close();
    await room.host.advance(0);
    expect(room.live.presence.get("alice")).toBeUndefined();
    expect(bob.client.state.turn).toBe("alice left");
  });

  it("runs onAlarm at its time, not later", async () => {
    let ranAt: number | undefined;
    const room = testRoom(
      defineRoom({
        onCreate({ room }) {
          room.setAlarm(room.now() + 1234);
        },
        onAlarm(_alarm, { room }) {
          ranAt = room.now();
        },
      }),
    );
    await room.wake();
    const start = room.live.now();
    await room.host.advance(1233);
    expect(ranAt).toBeUndefined();
    await room.host.advance(1);
    expect(ranAt).toBe(start + 1234);
  });

  it("resumes a reconnecting client with only what changed after the update it holds", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: board }, (f) => frames.push(f), clock);
    const room = { project: "p", id: "b", generation: 1 };
    const open = (connection: number, player: string, resume: number) =>
      host.handle({ type: "open", room, connection, player, meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume } });
    const data = (connection: number, m: ClientMessage) => host.handle({ type: "data", room, connection, flags: 0, payload: encodeClient(m, schema.input) });
    host.handle({ type: "start-room", room, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    open(1, "alice", 0);
    open(2, "bob", 0);
    await clock.advance(0);
    const rt = host.room("p", "b")!;
    const held = rt.update;
    host.handle({ type: "close", room, connection: 1, code: 1006 });
    data(2, { type: "message", flags: 1, payload: new TextEncoder().encode(JSON.stringify({ add: 1 })) });
    const bobsPiece = [...rt.entities.all(Piece)].find((p) => p.owner === "bob")!;
    data(2, { type: "write", writes: [{ id: bobsPiece.id, changes: encodeChanges(Piece, [{ field: 1, value: 3 }]) }] });
    await clock.advance(0);
    expect(rt.update).toBeGreaterThan(held);
    frames.length = 0;
    open(3, "alice", 1);
    const ids = [...rt.entities.all(Piece)].map((p) => p.id).sort((a, b) => a - b);
    data(3, { type: "resume", update: held, ids });
    await clock.advance(0);
    const parts = frames.flatMap((f) => (f.type === "send" && f.connection === 3 ? [decodeServer(f.payload)] : [])).filter((m) => m.type === "state");
    expect(parts).toHaveLength(1);
    const part = (parts[0] as { part: Uint8Array }).part;
    expect(part[0]! & PART_RESUME).toBe(PART_RESUME);
    const entered = decodePart(part, schema, () => undefined).ops.flatMap((op) => (op.op === "enter" && op.id >= 2 ? [op.id] : []));
    const pieces = [...rt.entities.all(Piece)];
    // Bob's piece changed after `held`, and alice's own is always resent; presence, which changed, too.
    expect(entered).toContain(pieces.find((p) => p.owner === "bob")!.id);
    expect(entered).toContain(pieces.find((p) => p.owner === "alice")!.id);
    expect(pieces.every((p) => entered.includes(p.id))).toBe(true);
    host.close();
  });

  it("records a replay on a clock of 20 ticks a second", async () => {
    const room = testRoom(
      defineRoom({
        schema,
        onMessage(message, { room }) {
          room.state.moves += (message as { add: number }).add;
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    room.live.record({ id: "game" });
    await room.host.advance(500);
    alice.send({ add: 1 });
    await room.host.advance(500);
    alice.send({ add: 1 });
    await room.host.advance(100);
    room.live.stopRecording();
    await room.host.advance(0);
    const replay = room.replay("game");
    expect(replay.tickRate).toBe(20);
    replay.seek(replay.lastTick);
    expect(replay.state.moves).toBe(2);
  });
});

describe("defineRoom", () => {
  it("needs a tickRate for onTick, a stepper, a history or a bot that ticks", () => {
    expect(() => defineRoom({ onTick() {} } as never)).toThrow("the room has onTick but no tickRate; a room ticks only at the tickRate it declares");
    expect(() => defineRoom({ bots: { walker: { tick() {} } } })).toThrow("bot behaviour walker has a tick hook but the room has no tickRate");
    expect(() => defineRoom({ tickRate: 0 } as never)).toThrow("tickRate is 0; it must be an integer from 1 to 120");
    expect(() => defineRoom({ tickRate: 10, onTick() {} })).not.toThrow();
  });
});
