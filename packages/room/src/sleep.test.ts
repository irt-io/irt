import { encodeChanges, encodeClient, PROTOCOL_VERSION } from "@irtio/protocol";
import { TestClock, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, type HostFrame, type ParentFrame, ROOM_HOST_VERSION } from "./frames.js";
import { RoomHost } from "./host.js";
import { defineCalls, defineRoom, defineSchema, entity, PRESENCE_GRACE, PRIVATE_RETENTION, type Room, type RoomDefinition, WOKEN_WAIT } from "./index.js";
import { decodeRoomState } from "./store.js";

const START = Date.UTC(2026, 10, 7);
const HOUR = 3_600_000;

const schema = defineSchema({
  state: entity("table", { turn: "u32" }),
  calls: defineCalls<{ move(): number; nap(): void }>(),
});

/** A turn-based room that sleeps after `after` quiet milliseconds, logging its hooks. */
function napRoom(log: string[], extra: Partial<RoomDefinition<any, any, any, any>> = {}, after = 5000): RoomDefinition<any, any, any, typeof schema.calls> {
  return defineRoom({ tickRate: 20,
    schema,
    sleep: { after },
    onJoin(conn, { room }) {
      log.push(`join ${conn.player}`);
      conn.data.seat = room.connections.size;
    },
    onLeave(conn) {
      log.push(`leave ${conn.player} seat ${conn.data.seat}`);
    },
    onPlayerLeave(player) {
      log.push(`player leave ${player}`);
    },
    onWake(info, { room }) {
      const seats = [...room.connections.values()].map((c) => `${c.player}:${c.data.seat}`).sort();
      log.push(`wake ${info.reason} slept=${info.slept} ${seats.join(" ")}`);
    },
    calls: {
      move(_, { room }) {
        room.state.turn += 1;
        return room.state.turn;
      },
      nap(_, { room }) {
        room.hibernate({ keepConnections: true });
      },
    },
    ...extra,
  });
}

describe("sleeping rooms", () => {
  it("sleep once quiet for sleep.after, and a call wakes the room with no one leaving", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const left: string[] = [];
    alice.client.presence.addEventListener("leave", ({ entry: p }) => left.push(p.player));
    const events: string[] = [];
    alice.client.addEventListener("sleep", () => events.push("sleep"));
    alice.client.addEventListener("wake", () => events.push("wake"));

    await room.host.advance(4000);
    expect(room.status).toBe("active");
    await room.host.advance(2000);
    expect(room.status).toBe("hibernated");
    expect(alice.client.asleep).toBe(true);
    expect(room.stored().slept?.connections.map((c) => c.player).sort()).toEqual(["alice", "bob"]);

    const reply = alice.client.calls.move();
    await room.host.advance(100);
    expect(await reply).toBe(1);
    expect(room.status).toBe("active");
    expect(log).toEqual(["join alice", "join bob", "wake message slept=true alice:1 bob:2"]);
    expect(events).toEqual(["sleep", "wake"]);
    expect(alice.client.asleep).toBe(false);
    expect(room.stored().slept, "only a sleep saves who's in the room").toBeUndefined();
    expect([...alice.client.presence].map((p) => `${p.player} ${p.connected}`).sort()).toEqual(["alice true", "bob true"]);
    await room.host.advance(PRESENCE_GRACE + 1000);
    expect(left).toEqual([]);
    expect(bob.client.state.turn).toBe(1);
  });

  it("keep the bots' fill level across a sleep, with its presence and connections", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log, { bots: { idle: {} }, onCreate: ({ room: r }) => r.bots.fill(3, "idle") }), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    await room.host.advance(6000);
    expect(room.status).toBe("hibernated");
    expect(room.stored()).toMatchObject({ fill: { players: 3, behaviour: "idle" }, slept: { connections: [expect.objectContaining({ player: "alice" })] } });
    const reply = alice.client.calls.move();
    await room.host.advance(100);
    expect(await reply).toBe(1);
    expect([...room.live.bots].map((b) => b.player)).toEqual(["bot:1", "bot:2"]);
    expect([...room.live.presence].map((p) => p.player).sort()).toEqual(["alice", "bot:1", "bot:2"]);
    room.live.bots.fill(0);
    expect(room.stored().fill).toMatchObject({ players: 3 });
    await room.host.tick();
    expect(room.stored().fill).toBeUndefined();
  });

  it("wake for a held connection closing so the others see it leave, and stay asleep when the last one goes", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log, {}, 1000), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const left: string[] = [];
    alice.client.presence.addEventListener("leave", ({ entry: p }) => left.push(p.player));
    await room.host.advance(1500);
    expect(alice.client.asleep).toBe(true);

    await bob.close();
    await room.host.advance(100);
    // Bob's connection could be held on another router too, so it has the grace to come back.
    expect(log.slice(2)).toEqual(["wake message slept=true alice:1"]);
    await room.host.advance(PRESENCE_GRACE + 100);
    expect(left).toEqual(["bob"]);
    expect(log.slice(3)).toEqual(["leave bob seat 2", "player leave bob"]);

    await room.host.advance(1500);
    expect(alice.client.asleep).toBe(true);
    await alice.close();
    await room.host.advance(60_000);
    expect(room.status).toBe("hibernated");

    log.length = 0;
    // The wake sends `woken` though no connection was held, so the room doesn't wait for it.
    const carol = room.connect({ player: "carol" });
    await room.host.advance(100);
    await carol;
    expect(log).toEqual(["wake connect slept=true ", "join carol"]);
    await room.host.advance(PRESENCE_GRACE);
    expect(log.slice(2)).toEqual(["leave alice seat 1", "player leave alice"]);
  });

  it("keep a room with retention none asleep with connections held past the hour a hibernated one is kept", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log, {}, 1000), { startAt: START, settings: { rooms: { retention: "none" } } });
    const alice = await room.connect({ player: "alice" });
    const first = alice.client.calls.move();
    await room.host.advance(100);
    expect(await first).toBe(1);
    await room.host.advance(1500);
    expect(alice.client.asleep).toBe(true);
    await room.host.advance(3 * HOUR);
    expect(room.status).toBe("hibernated");

    const reply = alice.client.calls.move();
    await room.host.advance(100);
    expect(await reply).toBe(2);
    await alice.close();
    await room.host.advance(29_000);
    expect(room.status, "an empty room doesn't sleep").toBe("active");
    await room.host.advance(2000);
    expect(room.status).toBe("not created");
  });

  it("wake a room with retention none when its last held connection closes, and delete it 30 s later", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log, {}, 1000), { startAt: START, settings: { rooms: { retention: "none" } } });
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(1500);
    expect(alice.client.asleep).toBe(true);

    await alice.close();
    await room.host.advance(100);
    expect(room.status).toBe("active");
    expect(log.slice(1)).toEqual(["wake message slept=true "]);
    await room.host.advance(PRESENCE_GRACE);
    expect(log.slice(2)).toEqual(["leave alice seat 1", "player leave alice"]);
    await room.host.advance(29_000 - PRESENCE_GRACE);
    expect(room.status).toBe("active");
    await room.host.advance(2000);
    expect(room.status).toBe("not created");
  });

  it("wake for the last connection closing while the room goes to sleep, as a host daemon does", async () => {
    const log: string[] = [];
    let release = () => {};
    const onHibernate = () => new Promise<void>((resolve) => (release = resolve));
    const room = testRoom(napRoom(log, { onHibernate }, 1000), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(1500);
    expect(room.status).toBe("hibernating");

    await alice.close();
    release();
    await room.host.advance(100);
    expect(room.status).toBe("active");
    await room.host.advance(PRESENCE_GRACE + 100);
    expect(log.slice(1)).toEqual(["wake message slept=true ", "leave alice seat 1", "player leave alice"]);
  });

  it("send every client its full update at the wake in a room without ticks, though the wake changed nothing", async () => {
    const log: string[] = [];
    const calls = { move: () => 0, nap: (_: unknown, { room }: { room: Room }) => room.hibernate({ keepConnections: true }) };
    const room = testRoom(napRoom(log, { tickRate: undefined, calls }, 1000), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const events: string[] = [];
    bob.client.addEventListener("wake", () => events.push("wake"));
    await room.host.advance(1500);
    expect(bob.client.asleep).toBe(true);

    const reply = alice.client.calls.move();
    await room.host.advance(100);
    expect(await reply).toBe(0);
    expect(events).toEqual(["wake"]);
    expect(bob.client.asleep).toBe(false);
  });

  it("sleep on room.hibernate({ keepConnections: true }) once the call that asked has its reply", async () => {
    const log: string[] = [];
    const room = testRoom(napRoom(log, {}, 3_600_000), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    const reply = alice.client.calls.nap();
    await room.host.advance(200);
    await reply;
    expect(room.status).toBe("hibernated");
    expect(alice.client.asleep).toBe(true);
    alice.send("hello");
    await room.host.advance(100);
    expect(room.status).toBe("active");
  });

  it("sleep with the alarm due within 2 minutes, and wake for it with no one leaving", async () => {
    const log: string[] = [];
    const room = testRoom(
      napRoom(log, {
        onCreate({ room: r }: { room: Room }) {
          r.setAlarm(r.now() + 90_000);
        },
        onAlarm({ at }: { at: number }, { room: r }: { room: Room }) {
          log.push(`alarm ${at - START} at ${r.now() - START}`);
        },
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(6000);
    expect(room.status).toBe("hibernated");
    expect(alice.client.asleep).toBe(true);

    await room.host.advance(80_000);
    expect(room.status).toBe("hibernated");
    await room.host.advance(5000);
    expect(log).toEqual(["join alice", "wake alarm slept=true alice:1", "alarm 90000 at 90000"]);
    expect(room.status).toBe("active");
    expect(alice.client.asleep).toBe(false);
    await room.host.advance(6000);
    expect(room.status, "asleep again once quiet").toBe("hibernated");
  });

  it("wake with connection data over 4 KB of JSON as {}", async () => {
    const log: string[] = [];
    const room = testRoom(
      napRoom(log, {
        onJoin(conn: { data: Record<string, unknown> }) {
          conn.data.big = "x".repeat(5000);
        },
        onWake(_wake: unknown, { room: r }: { room: Room }) {
          log.push(JSON.stringify([...r.connections.values()].map((c) => c.data)));
        },
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(6000);
    expect(room.status).toBe("hibernated");
    alice.send("wake");
    await room.host.advance(100);
    expect(log).toEqual(["[{}]"]);
  });
});

describe("private state through a sleep", () => {
  const cards = defineSchema({
    state: entity("table", { turn: "u32" }),
    private: entity("hand", { cards: "u32" }),
    calls: defineCalls<{ move(): number }>(),
  });
  // The game ends two days after the first join, by an alarm.
  const cardRoom = defineRoom({
    schema: cards,
    sleep: { after: 5000 },
    onJoin(conn, { room }) {
      room.private(conn).cards = 7;
      if (room.alarm === undefined) room.setAlarm(room.now() + 48 * HOUR);
    },
    onAlarm(_alarm, { room }) {
      room.state.turn = 100;
    },
    calls: {
      move(_, { room }) {
        room.state.turn += 1;
        return room.state.turn;
      },
    },
  });

  it("keeps a held player's private state when a call wakes the room after more than privateRetention", async () => {
    const room = testRoom(cardRoom, { startAt: START });
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(6000);
    expect(alice.client.asleep).toBe(true);
    await room.host.advance(PRIVATE_RETENTION + HOUR);
    expect(await room.settle(alice.client.calls.move())).toBe(1);
    expect(room.status).toBe("active");
    expect(alice.client.private?.cards).toBe(7);
    expect(Object.keys(room.stored().private)).toEqual(["alice"]);
  });

  it("keeps a held player's private state when an alarm wakes the room after more than privateRetention", async () => {
    const room = testRoom(cardRoom, { startAt: START });
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(6000);
    expect(alice.client.asleep).toBe(true);
    await room.host.advance(49 * HOUR);
    expect(room.status).not.toBe("stopped");
    expect(await room.settle(alice.client.calls.move())).toBe(101);
    expect(alice.client.private?.cards).toBe(7);
  });

  it("wakes a room with no private kind after more than privateRetention", async () => {
    const room = testRoom(napRoom([]), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(6000);
    expect(alice.client.asleep).toBe(true);
    await room.host.advance(PRIVATE_RETENTION + HOUR);
    expect(await room.settle(alice.client.calls.move())).toBe(1);
    expect(room.status).toBe("active");
  });
});

describe("a room host waking a room from sleep", () => {
  const addr = { project: "p", id: "r", generation: 1 };

  it("restores slept opens, buffers the rest until woken, then runs onWake and the buffered frames, and onLeave for those not back in PRESENCE_GRACE", async () => {
    const log: string[] = [];
    const def = napRoom(log);
    const clock = new TestClock(START);
    const saved: HostFrame[] = [];
    const first = new RoomHost({ default: def }, (f) => saved.push(f), clock);
    first.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    first.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    for (const [connection, player] of [[1, "alice"], [2, "bob"], [3, "dave"]] as const) {
      first.handle({ type: "open", room: addr, connection, player, meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    }
    first.handle({ type: "hibernate-room", room: addr, sleep: true });
    await clock.advance(0);
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");
    expect(log).toEqual(["join alice", "join bob", "join dave"]);

    log.length = 0;
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const room = { ...addr, generation: 2 };
    host.handle({ type: "start-room", room, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "message" });
    await clock.advance(0);
    expect(frames.find((f) => f.type === "room-started")).toMatchObject({ canSleep: true });
    host.handle({ type: "open", room, connection: 7, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 1 }, slept: true });
    host.handle({ type: "open", room, connection: 8, player: "carol", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 }, slept: true });
    await clock.advance(100);
    expect(log).toEqual([]);
    expect(frames.some((f) => f.type === "send")).toBe(false);
    host.handle({ type: "woken", room });
    await clock.advance(100);
    expect(log).toEqual(["wake message slept=true alice:1", "join carol"]);

    // Bob's connection was held on another router, whose slept open comes after the wake.
    log.length = 0;
    host.handle({ type: "open", room, connection: 9, player: "bob", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 1 }, slept: true });
    await clock.advance(PRESENCE_GRACE);
    expect(log).toEqual(["leave dave seat 3", "player leave dave"]);
  });

  it("gives a reopen superseded by its player's newer reopen back to what it saved, with no leave or join", async () => {
    const log: string[] = [];
    const def = napRoom(log, {
      onJoin(conn, { room }) {
        log.push(`join ${conn.player}`);
        conn.data.seat = room.connections.size;
      },
    });
    const clock = new TestClock(START);
    const saved: HostFrame[] = [];
    const first = new RoomHost({ default: def }, (f) => saved.push(f), clock);
    first.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    first.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    first.handle({ type: "open", room: addr, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    first.handle({ type: "hibernate-room", room: addr, sleep: true });
    await clock.advance(0);
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    log.length = 0;
    const host = new RoomHost({ default: def }, () => {}, clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const room = { ...addr, generation: 2 };
    host.handle({ type: "start-room", room, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "connect" });
    await clock.advance(0);
    const reopen = (connection: number) =>
      host.handle({ type: "open", room, connection, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 1 }, slept: true });
    reopen(7);
    host.handle({ type: "woken", room });
    await clock.advance(100);
    // Another router's reopen of alice, newer, supersedes the first.
    host.handle({ type: "close", room, connection: 7, code: 4012 });
    reopen(9);
    await clock.advance(PRESENCE_GRACE * 2);
    expect(log).toEqual(["wake connect slept=true alice:1"]);

    // Past the wake's grace a superseded connection leaves as any does.
    host.handle({ type: "close", room, connection: 9, code: 4012 });
    await clock.advance(100);
    expect(log.slice(1)).toEqual(["leave alice seat 1"]);
  });

  it("runs a saved connection's onLeave before its player joins afresh in the grace, and not again after it", async () => {
    const log: string[] = [];
    const def = napRoom(log);
    const clock = new TestClock(START);
    const saved: HostFrame[] = [];
    const first = new RoomHost({ default: def }, (f) => saved.push(f), clock);
    first.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    first.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    first.handle({ type: "open", room: addr, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    first.handle({ type: "hibernate-room", room: addr, sleep: true });
    await clock.advance(0);
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    log.length = 0;
    const host = new RoomHost({ default: def }, () => {}, clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const room = { ...addr, generation: 2 };
    host.handle({ type: "start-room", room, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "connect" });
    await clock.advance(0);
    host.handle({ type: "woken", room });
    await clock.advance(100);
    // Alice reloaded the page, so her client resumes nothing.
    host.handle({ type: "open", room, connection: 5, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    await clock.advance(PRESENCE_GRACE);
    expect(log).toEqual(["wake connect slept=true ", "leave alice seat 1", "join alice"]);
  });

  it("applies owner writes still queued when the room goes to sleep, so they're in the room state it saves", async () => {
    const Ball = entity("ball", { x: "f32" }, { writable: ["x"] });
    const balls = defineSchema({ entities: [Ball] });
    const ids: number[] = [];
    const woke: number[] = [];
    const def = defineRoom({ tickRate: 20,
      schema: balls,
      sleep: { after: 5000 },
      onJoin(conn, { room }) {
        ids.push(room.entities.create(Ball, {}, { owner: conn.player }).id);
      },
      onWake(_wake, { room }) {
        woke.push(...[...room.entities.all(Ball)].map((b) => b.x));
      },
    });
    const clock = new TestClock(START);
    const saved: HostFrame[] = [];
    const first = new RoomHost({ default: def }, (f) => saved.push(f), clock);
    first.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    first.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    first.handle({ type: "open", room: addr, connection: 1, player: "alice", meta: "", schemaHash: balls.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    await clock.advance(100);
    const write = encodeClient({ type: "write", writes: [{ id: ids[0]!, changes: encodeChanges(Ball, [{ field: 0, value: 6 }]) }] });
    first.handle({ type: "data", room: addr, connection: 1, flags: 0, payload: write });
    first.handle({ type: "hibernate-room", room: addr, sleep: true });
    await clock.advance(0);
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    const host = new RoomHost({ default: def }, () => {}, clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const room = { ...addr, generation: 2 };
    host.handle({ type: "start-room", room, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "message" });
    await clock.advance(0);
    host.handle({ type: "woken", room });
    await clock.advance(100);
    expect(woke).toEqual([6]);
  });

  it("carries on without woken after WOKEN_WAIT, for a wake no router followed, and ignores a late one", async () => {
    const log: string[] = [];
    const def = napRoom(log);
    const clock = new TestClock(START);
    const saved: HostFrame[] = [];
    const first = new RoomHost({ default: def }, (f) => saved.push(f), clock);
    first.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    first.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(0);
    first.handle({ type: "open", room: addr, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    first.handle({ type: "hibernate-room", room: addr, sleep: true });
    await clock.advance(0);
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    log.length = 0;
    const host = new RoomHost({ default: def }, () => {}, clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const room = { ...addr, generation: 2 };
    host.handle({ type: "start-room", room, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "connect" });
    await clock.advance(WOKEN_WAIT - 100);
    expect(log).toEqual([]);
    await clock.advance(200);
    expect(log).toEqual(["wake connect slept=true "]);
    host.handle({ type: "woken", room });
    await clock.advance(PRESENCE_GRACE);
    expect(log).toEqual(["wake connect slept=true ", "leave alice seat 1", "player leave alice"]);
  });

  it("counts privateRetention for a held connection that never came back from its onLeave, not from the sleep", async () => {
    const retention = 60_000;
    const log: string[] = [];
    const hands = defineSchema({ state: entity("table", { turn: "u32" }), private: entity("hand", { cards: "u32" }) });
    const def = napRoom(log, {
      schema: hands,
      privateRetention: retention,
      onJoin(conn, { room }) {
        room.private(conn).cards = 7;
      },
    });
    const clock = new TestClock(START);
    const frames: HostFrame[] = [];
    const hibernate = async (host: RoomHost, room: typeof addr, sleep: boolean) => {
      frames.length = 0;
      host.handle({ type: "hibernate-room", room, sleep });
      await clock.advance(0);
      const f = frames.find((f) => f.type === "room-hibernated");
      if (f?.type !== "room-hibernated") throw new Error("the room didn't hibernate");
      return f.base;
    };
    const start = async (base: Uint8Array, generation: number) => {
      const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
      host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
      const room = { ...addr, generation };
      host.handle({ type: "start-room", room, base, log: [], joinCode: null, maxSpeakers: null, size: "standard", reason: "message" });
      await clock.advance(0);
      return { host, room };
    };
    const first = await start(new Uint8Array(0), 1);
    const hash = hands.hash;
    for (const [connection, player] of [[1, "alice"], [2, "dave"]] as const) {
      first.host.handle({ type: "open", room: first.room, connection, player, meta: "", schemaHash: hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    }
    await clock.advance(100);
    const slept = await hibernate(first.host, first.room, true);

    await clock.advance(10 * retention);
    const woken = await start(slept, 2);
    woken.host.handle({ type: "open", room: woken.room, connection: 7, player: "alice", meta: "", schemaHash: hash, client: { protocol: PROTOCOL_VERSION, resume: 1 }, slept: true });
    woken.host.handle({ type: "woken", room: woken.room });
    await clock.advance(PRESENCE_GRACE + 100);
    expect(log).toContain("player leave dave");
    await clock.advance(retention - 2000);
    const base = await hibernate(woken.host, woken.room, false);
    const kept = decodeRoomState(base, []);
    expect(Object.keys(kept.private).sort()).toEqual(["alice", "dave"]);
    expect(kept.private.dave).toEqual({ cards: 7 });

    await clock.advance(3000);
    const later = await start(base, 3);
    expect(Object.keys(decodeRoomState(await hibernate(later.host, later.room, false), []).private)).toEqual(["alice"]);
  });

  it("round-trips the frames sleep adds", () => {
    const frames: (ParentFrame | HostFrame)[] = [
      { type: "sleep-request", room: addr },
      { type: "woken", room: addr },
      { type: "hibernate-room", room: addr, sleep: true },
      { type: "open", room: addr, connection: 3, player: "alice", meta: "", schemaHash: 7n, client: { protocol: PROTOCOL_VERSION, resume: 1 }, slept: true },
      { type: "room-started", room: addr, tickRate: 20, migratedFrom: 0, voiceMutes: [], canSleep: true },
    ];
    expect(frames.map((f) => decodeFrame(encodeFrame(f).subarray(4)))).toEqual(frames);
  });
});
