import { CallRejected, defineCalls, defineRoom, defineSchema, defineStepper, entity, type Room } from "@irtio/room";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ClockStalledError, createTestHost, Frames, ppm, RoomStoppedError, TestClock, type TestClientOf, type TestRoomOf, testRoom } from "./index.js";

const Score = entity("score", { points: "u32" });
const Player = entity("player", { owner: "string" });

const scoring = defineRoom({ tickRate: 20,
  schema: defineSchema({ state: Score, entities: [Player] }),
  onJoin(conn, { room }) {
    room.entities.create(Player, { owner: conn.player });
    room.send(conn, { hello: conn.player, meta: conn.meta });
  },
  onMessage(msg, { room }) {
    room.state.points += msg === "crash" ? 1_000_000 : 1;
  },
  onTick({ room }) {
    if (room.state.points >= 1_000_000) throw new Error("score overflow");
  },
});

describe("test rooms", () => {
  it("pass the token's meta to onJoin and record messages", async () => {
    const room = testRoom(scoring);
    const alice = await room.connect({ player: "alice", meta: { team: "red" } });
    alice.expectMessage({ hello: "alice", meta: { team: "red" } });
  });

  it("expose the live room and the stored room state", async () => {
    const room = testRoom(scoring);
    const alice = await room.connect({ player: "alice" });
    alice.send("point");
    await room.host.tick();
    expect(room.live.state.points).toBe(1);
    expect(room.stored().state.points).toBe(1);
    expect(room.stored().entities).toEqual([{ id: 2, kind: "player", values: { owner: "alice" } }]);
  });

  it("move time only when the test moves it", async () => {
    const room = testRoom(scoring);
    await room.wake();
    const tick = room.live.tick;
    await new Promise((r) => setTimeout(r, 30));
    expect(room.live.tick).toBe(tick);
    await room.host.tick(3);
    expect(room.live.tick).toBe(tick + 3);
  });

  it("number ticks from 1, as onTick sees them, and run exactly n per tick(n)", async () => {
    const ticks: number[] = [];
    const room = testRoom(defineRoom({ tickRate: 30, onTick: ({ room: r }) => void ticks.push(r.tick) }));
    await room.wake();
    expect(room.live.tick).toBe(0);
    await room.host.tick(31);
    expect(ticks).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
    expect(room.live.tick).toBe(31);
  });
});

describe("a seed", () => {
  const Rolls = entity("rolls", { rolls: "string" });
  const dice = defineRoom({
    tickRate: 10,
    schema: defineSchema({ state: Rolls }),
    onCreate({ room }) {
      room.state.rolls = String(Math.floor(Math.random() * 1e9));
    },
    onTick({ room }) {
      if (room.tick <= 3) room.state.rolls += ` ${Math.floor(Math.random() * 1e9)}`;
    },
  });
  const rolls = async (seed?: number, listening = false) => {
    const room = testRoom(dice, seed === undefined ? {} : { seed });
    await room.wake();
    if (listening) {
      // A client's handlers run on what the room sends, and draw from Math.random() too.
      const alice = await room.connect({ player: "alice" });
      alice.client.addEventListener("update", () => Math.random());
      alice.client.addEventListener("message", () => Math.random());
    }
    // The test's own draws don't move the room's stream.
    Math.random();
    await room.host.tick(3);
    Math.random();
    return room.live.state.rolls;
  };

  it("makes Math.random in room code the same on every run with it, and only there", async () => {
    const first = await rolls(7);
    expect(first.split(" ")).toHaveLength(4);
    expect(await rolls(7)).toBe(first);
    expect(await rolls(8)).not.toBe(first);
    expect(await rolls()).not.toBe(await rolls());
  });

  it("leaves the room's numbers to the room when a client's handlers draw from Math.random", async () => {
    expect(await rolls(7, true)).toBe(await rolls(7));
  });
});

describe("the test clock", () => {
  it("throws naming where a timer was set when timers keep falling due at one instant", async () => {
    const clock = new TestClock(0);
    const again = (): void => void clock.setTimeout(again, 0);
    clock.setTimeout(again, 5);
    const thrown = await clock.advance(10).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(ClockStalledError);
    expect((thrown as ClockStalledError).reason).toBe("the test clock ran 10000 timers at 5 ms without moving on to 10 ms, as a timer kept setting another due at once");
    expect((thrown as ClockStalledError).setAt).toMatch(/^ +at .*again.*testing\.test\.ts/);
  });
});

describe("alarms on the test clock", () => {
  // Each player's move is timed by an alarm of its own, and the unnamed alarm ends the game.
  const timed = defineRoom({
    onJoin(conn, { room }) {
      room.setAlarm(room.now() + (conn.player === "alice" ? 10_000 : 5000), { name: `move:${conn.player}` });
      room.setAlarm(room.now() + 600_000);
    },
    onAlarm({ name }, { room }) {
      room.broadcast(name === "" ? "game over" : `${name.slice(5)} timed out`);
    },
  });

  it("fires named alarms in time order as advance reaches them, and wakes a hibernated room for them", async () => {
    const room = testRoom(timed, { startAt: 0 });
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.advance(9000);
    expect(alice.messages.map((m) => m.message)).toEqual(["bob timed out"]);
    expect(Object.keys(room.stored().alarms ?? {})).toEqual(["move:alice"]);
    await room.host.advance(2000);
    expect(alice.messages.map((m) => m.message)).toEqual(["bob timed out", "alice timed out"]);
    await alice.close();
    await bob.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");
    expect(room.stored().alarm).toBeGreaterThanOrEqual(600_000);
    expect(room.stored().alarms).toBeUndefined();
    await room.host.advance(600_000);
    expect(room.stored().alarm).toBeUndefined();
  });
});

describe("sleeping rooms on the test host", () => {
  const HOUR = 3_600_000;
  const board = defineRoom({
    schema: defineSchema({ state: entity("board", { turn: "u32", over: "bool" }), calls: defineCalls<{ move(): number }>() }),
    sleep: { after: 30_000 },
    calls: {
      move(_args, { room }) {
        room.state.turn += 1;
        room.setAlarm(room.now() + 48 * HOUR);
        return room.state.turn;
      },
    },
    onAlarm(_alarm, { room }) {
      room.state.over = true;
    },
  });

  it("wakes for a held player's call a day and more after the room slept", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    await room.settle(alice.client.calls.move());
    await room.host.advance(31_000);
    expect(alice.client.asleep).toBe(true);
    await room.host.advance(25 * HOUR);
    expect(await room.settle(alice.client.calls.move())).toBe(2);
    expect(room.status).toBe("active");
    expect(alice.closedWith).toBeUndefined();
  });

  it("wakes for an alarm two days after the room slept, with its held player still there", async () => {
    const room = testRoom(board);
    const alice = await room.connect({ player: "alice" });
    await room.settle(alice.client.calls.move());
    await room.host.advance(31_000);
    await room.host.advance(49 * HOUR);
    expect(alice.client.state.over).toBe(true);
    expect(await room.settle(alice.client.calls.move())).toBe(2);
  });
});

describe("stalls, hitches and drift", () => {
  const ticking = defineRoom({
    tickRate: 20,
    onTick({ room }) {
      for (const c of room.connections.values()) room.send(c, room.tick);
    },
  });

  it("stalls the room host, which then runs 4 late ticks and skips the rest", async () => {
    const room = testRoom(ticking);
    await room.wake();
    const t = room.live.tick;
    room.host.stall(500);
    await room.host.advance(499);
    expect(room.live.tick).toBe(t);
    await room.host.advance(1);
    expect(room.live.tick).toBe(t + 4);
  });

  it("holds a hitched client's messages until the hitch ends, then delivers them in order", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice", network: { rttMs: 10 } });
    const before = alice.messages.length;
    alice.hitch(200);
    await room.host.advance(199);
    expect(alice.messages.length).toBe(before);
    await room.host.advance(2);
    const ticks = alice.messages.slice(before).map((m) => m.message as number);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
  });

  it("lets out what a client sent before a hitch, on time, as a blocked page's network does", async () => {
    const heard: number[] = [];
    const room = testRoom(defineRoom({ ...ticking, onMessage: () => void heard.push(room.host.clock.now()) }));
    const alice = await room.connect({ player: "alice", network: { rttMs: 80 } });
    const sentAt = room.host.clock.now();
    alice.send("shot");
    alice.hitch(500);
    await room.host.advance(100);
    expect(heard).toHaveLength(1);
    expect(heard[0]! - sentAt).toBeLessThan(60);
  });

  it("reconnects at the same moment every run given the same random", async () => {
    const reconnectedAt = async () => {
      let seed = 1;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const room = testRoom(ticking);
      const alice = await room.connect({ player: "alice", network: { rttMs: 20 }, random });
      for (let i = 0; i < 3; i++) {
        alice.drop();
        await room.host.advance(50);
        await room.host.crash();
      }
      const start = room.host.clock.now();
      while (alice.client.readyState !== "open") await room.host.advance(5);
      return room.host.clock.now() - start;
    };
    expect(await reconnectedAt()).toBe(await reconnectedAt());
  });

  it("fires a background client's timers on whole seconds, and on time once it's shown", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice", network: { rttMs: 10 } });
    let samples = 0;
    alice.client.predict(defineStepper({ step() {} }), { find: () => undefined, sample: () => samples++ });
    await room.host.advance(1000);
    alice.background(true);
    const shown = samples;
    const messages = alice.messages.length;
    await room.host.advance(2000);
    // A sample per second at most, for the tick it fires in: the ticks it missed are stepped without one.
    expect(samples - shown).toBeLessThanOrEqual(2 * 4);
    expect(alice.messages.length - messages).toBeGreaterThanOrEqual(39);
    alice.background(false);
    const back = samples;
    await room.host.advance(500);
    expect(samples - back).toBeGreaterThanOrEqual(9);
  });

  it("runs a client's clock at its clockRate, and the client still keeps to the room's ticks", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice", network: { rttMs: 40 }, clockRate: 1.002 });
    await room.host.advance(60_000);
    expect(Math.abs(alice.client.serverTick() - room.live.tick)).toBeLessThan(1.5);
  });

  it("makes a clockRate from parts per million", () => {
    expect(ppm(100)).toBe(1.0001);
    expect(ppm(-100)).toBe(0.9999);
  });

  it("suspends a client's page: nothing runs and nothing arrives until it resumes", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice", network: { rttMs: 10 } });
    const before = alice.messages.length;
    alice.suspend(5000);
    expect(alice.hidden).toBe(true);
    await room.host.advance(4999);
    expect(alice.messages.length).toBe(before);
    await room.host.advance(2);
    expect(alice.hidden).toBe(false);
    expect(alice.messages.length - before).toBeGreaterThanOrEqual(99);
    expect(alice.reconnects).toBe(0);
  });

  it("suspends a client's page and closes its connection, which it finds out about on resuming", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice", network: { rttMs: 10 } });
    alice.suspend(5000, { drop: true });
    await room.host.advance(4999);
    expect(alice.events).toEqual(["waking"]);
    await alice.reconnected();
    expect(alice.events).toEqual(["waking", "reconnecting 1006", "open"]);
  });

  it("is hidden while in the background", async () => {
    const room = testRoom(ticking);
    const alice = await room.connect({ player: "alice" });
    alice.background(true);
    expect(alice.hidden).toBe(true);
    alice.background(false);
    expect(alice.hidden).toBe(false);
  });

  it("records each input the room took in once, with the room's tick when it arrived", async () => {
    const walk = defineStepper<number>({ step() {} });
    const room = testRoom(defineRoom({ tickRate: 20, stepper: walk }));
    const alice = await room.connect({ player: "alice", network: { rttMs: 40 } });
    alice.predict(walk, { find: () => undefined, sample: () => 1 });
    await room.host.advance(2000);
    const seqs = alice.inputs.map((i) => i.seq);
    expect(seqs.length).toBeGreaterThan(30);
    expect(new Set(seqs).size).toBe(seqs.length);
    // Sent a lead ahead, each arrives before the room runs its tick, but for the first, sent before the client knew the round trip.
    expect(alice.inputs.slice(1).every((i) => i.tick > i.arrived)).toBe(true);
  });
});

describe("Frames", () => {
  it("draws at the frame rate when steady", () => {
    const frames = new Frames({ fps: 144 });
    expect(frames.next()).toBeCloseTo(1000 / 144, 9);
  });

  it("strays by up to `uneven` and misses a share of frames", () => {
    let seed = 3;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const frames = new Frames({ fps: 60, uneven: 0.5, missed: 0.1, random });
    const times = Array.from({ length: 2000 }, () => frames.next());
    const ms = 1000 / 60;
    expect(Math.min(...times)).toBeGreaterThanOrEqual(0.5 * ms);
    expect(Math.max(...times)).toBeLessThanOrEqual(3 * ms);
    const missed = times.filter((t) => t > 1.5 * ms).length;
    expect(missed).toBeGreaterThan(100);
    expect(missed).toBeLessThan(300);
  });

  it("refuses a frame rate that isn't positive and unevenness outside [0, 1)", () => {
    expect(() => new Frames({ fps: 0 })).toThrow(RangeError);
    expect(() => new Frames({ fps: 60, uneven: 1 })).toThrow(RangeError);
  });
});

describe("leaving", () => {
  it("tells onLeave a player left only for client.close()", async () => {
    const leaves: string[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onMessage(message, { room: r, connection: conn }) {
          if (message === "kick me") r.kick(conn);
        },
        onLeave(conn, { left }) {
          leaves.push(`${conn.player} ${left}`);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const carol = await room.connect({ player: "carol" });
    await room.connect({ player: "dan" });
    await alice.close();
    bob.drop();
    carol.send("kick me");
    await room.host.tick();
    expect(leaves).toEqual(["alice true", "bob false", "carol false"]);
    await room.hibernate();
    expect(leaves.slice(3)).toEqual(["dan false"]);
  });
});

describe("helper types", () => {
  const seats = defineRoom({ tickRate: 20,
    schema: defineSchema({
      state: Score,
      entities: [Player],
      calls: defineCalls<{ sit(args: { seat: number }): { seat: number } }>(),
    }),
    calls: {
      sit({ seat }, { room }) {
        room.state.points = seat;
        return { seat };
      },
    },
  });

  async function sit(t: TestRoomOf<typeof seats>, client: TestClientOf<typeof seats>, seat: number): Promise<number> {
    return (await t.settle(client.client.calls.sit({ seat }))).seat;
  }

  it("type helpers that take a test room and its clients, calls included", async () => {
    const t = testRoom(seats);
    const alice = await t.connect({ player: "alice" });
    expect(await sit(t, alice, 3)).toBe(3);
    expect(alice.client.state.points).toBe(3);
  });
});

describe("settle", () => {
  const Dot = entity("dot", { owner: "string", x: "f32" }, { writable: ["x"] });
  const Purse = entity("purse", { coins: "u32" });
  const shop = defineRoom({ tickRate: 20,
    schema: defineSchema({
      state: Score,
      private: Purse,
      entities: [Dot],
      calls: defineCalls<{ buy(args: { price: number }): { left: number }; count(): number; hang(): void }>(),
    }),
    onJoin(conn, { room }) {
      room.private(conn).coins = 10;
      room.entities.create(Dot, { owner: conn.player }, { owner: conn.player });
    },
    calls: {
      buy({ price }, { room, connection: conn }) {
        const purse = room.private(conn);
        if (purse.coins < price) throw new CallRejected("not enough coins");
        purse.coins -= price;
        room.state.points += 1;
        return { left: purse.coins };
      },
      count: (_, { room }) => room.state.points,
      hang: () => new Promise<void>(() => {}),
    },
  });

  it("resolves to a call's reply once its writes are saved and every client holds the state that followed", async () => {
    const t = testRoom(shop);
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    expect(await t.settle(alice.client.calls.buy({ price: 4 }))).toEqual({ left: 6 });
    expect(alice.private.coins).toBe(6);
    expect(bob.client.state.points).toBe(1);
  });

  it("rejects with a call's error, which is never left unhandled", async () => {
    const t = testRoom(shop);
    const alice = await t.connect({ player: "alice" });
    await expect(t.settle(alice.client.calls.buy({ price: 40 }))).rejects.toThrow("call buy failed in the room: not enough coins");
  });

  it("leaves a call that fails while another is settled for the test to handle after, not unhandled", async () => {
    const t = testRoom(shop);
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    const unhandled: unknown[] = [];
    const record = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", record);
    try {
      const bought = alice.client.calls.buy({ price: 4 });
      const refused = bob.client.calls.buy({ price: 40 });
      expect(await t.settle(bought)).toEqual({ left: 6 });
      await t.host.tick(5);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await t.expectRejected(refused, "not enough coins");
      await expect(refused).rejects.toThrow("not enough coins");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("waits for every client's calls and owner writes, not only the one passed", async () => {
    const t = testRoom(shop);
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    const bought = alice.client.calls.buy({ price: 1 });
    alice.mine(Dot)[0]!.x = 5;
    await t.settle();
    await expect(bought).resolves.toEqual({ left: 9 });
    expect([...t.live.entities.all(Dot)].find((d) => d.owner === "alice")!.x).toBe(5);
    expect(bob.view(Dot).find((d) => d.owner === "alice")!.x).toBe(5);
    expect(await t.settle(bob.client.calls.count())).toBe(1);
  });

  for (const tickRate of [20, undefined]) {
    it(`waits for owner writes on a slow link to reach the room and its state to come back, ${tickRate ? "with" : "without"} ticks`, async () => {
      const t = testRoom(defineRoom({ ...shop, tickRate } as typeof shop));
      const alice = await t.connect({ player: "alice", network: { rttMs: 400, jitterMs: 50 } });
      const bob = await t.connect({ player: "bob", network: { rttMs: 600 } });
      await t.settle();
      alice.mine(Dot)[0]!.x = 5;
      await t.settle();
      expect([...t.live.entities.all(Dot)].find((d) => d.owner === "alice")!.x).toBe(5);
      expect(bob.view(Dot).find((d) => d.owner === "alice")!.x).toBe(5);
      t.expectConverged();
    });
  }

  it("runs one tick when nothing is pending", async () => {
    const t = testRoom(shop);
    await t.connect({ player: "alice" });
    const before = t.live.tick;
    await t.settle();
    expect(t.live.tick).toBe(before + 1);
  });

  it("gives up after 100 ticks, naming the call that never replied", async () => {
    const t = testRoom(shop);
    const alice = await t.connect({ player: "alice" });
    const hung = alice.client.calls.hang(undefined, { timeout: 60_000 });
    hung.catch(() => {});
    await expect(t.settle()).rejects.toThrow(/settle\(\) ran 100 ticks and these are still pending:\n {2}client "alice" \(connection \d+\) in room test\/room waits for the reply to call hang\n/);
  });
});

describe("the local-mode API", () => {
  const Hand = entity("hand", { cards: "u8" });
  const lobby = defineRoom({ tickRate: 20,
    schema: defineSchema({ state: Score, private: Hand, entities: [Player] }),
    onJoin(conn, { room }) {
      room.private(conn).cards = 5;
    },
    fetch(request, { room }) {
      if (new URL(request.url).pathname === "/fail") throw new Error("no");
      room.state.points += 10;
      return Response.json({ points: room.state.points });
    },
  });

  it("creates rooms, resolves join codes in any case and lists public rooms", async () => {
    const host = createTestHost(lobby);
    const { id, joinCode } = await host.createRoom({ public: true, joinCode: true, meta: { mode: "duel" } });
    expect(await host.joinByCode(joinCode!.toLowerCase())).toBe(id);
    await expect(host.joinByCode("AAAAAA")).rejects.toMatchObject({ code: 404 });
    expect(await host.listPublic()).toEqual([]);
    const alice = await host.room(id).connect({ player: "alice" });
    expect(await host.listPublic()).toEqual([{ id, players: 1, maxPlayers: 64, type: "default", meta: { mode: "duel" } }]);
    expect(alice.private.cards).toBe(5);

    const closed = createTestHost(lobby, { settings: { players: { createRooms: false } } });
    await expect(closed.createRoom()).rejects.toMatchObject({ code: 403 });
  });

  it("gives room code its meta and creator, after a wake too, and answers a profile call", async () => {
    const seen: unknown[] = [];
    const def = defineRoom({ tickRate: 20,
      onCreate: ({ room }) => void seen.push([room.meta, room.creator]),
      onWake: (_wake, { room }) => void seen.push([room.meta, room.creator]),
    });
    const host = createTestHost(def);
    const { id } = await host.createRoom({ meta: { mode: "duel" }, creator: "alice" });
    await host.room(id).wake();
    await host.room(id).hibernate();
    await host.room(id).wake();
    await host.room("made-on-connect").connect({ player: "bob" });
    expect(seen).toEqual([
      [{ mode: "duel" }, "alice"],
      [{ mode: "duel" }, "alice"],
      [null, "bob"],
    ]);
    await host.advance(1100);
    const profile = (await host.parent.api(host.project, id, { type: "profile" })).result as { window: number; profile: Record<string, { count: number }> };
    expect(profile.window).toBeGreaterThan(0);
    expect(profile.profile.tick!.count).toBeGreaterThan(0);
  });

  it("gives room code its own join code, after a wake too", async () => {
    const seen: (string | null)[] = [];
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        onCreate: ({ room }) => void seen.push(room.joinCode),
        onWake: (_wake, { room }) => void seen.push(room.joinCode),
      }),
    );
    const { id, joinCode } = await host.createRoom({ joinCode: true });
    await host.room(id).wake();
    await host.room(id).hibernate();
    await host.room(id).wake();
    expect(seen).toEqual([joinCode, joinCode]);
    expect(host.room(id).live.joinCode).toBe(joinCode);

    await host.room("plain").wake();
    expect(host.room("plain").live.joinCode).toBeNull();
  });

  it("resolve reconnected at once for a client that already reconnected", async () => {
    const room = testRoom(scoring);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.crash();
    await bob.reconnected();
    expect(alice.reconnects).toBe(1);
    await alice.reconnected();
    expect(alice.reconnects).toBe(1);

    alice.drop();
    await room.host.tick(100);
    await alice.reconnected();
    expect(alice.reconnects).toBe(2);

    alice.drop();
    await alice.reconnected();
    expect(alice.reconnects).toBe(3);
  });

  it("quick joins the fullest running public room that matches, then a hibernated one, then a new one", async () => {
    const host = createTestHost(lobby, { settings: { players: { quickJoin: true } } });
    const asleep = await host.createRoom({ id: "asleep", public: true, joinCode: true, meta: { mode: "duel", map: { name: "dust" } } });
    await host.createRoom({ id: "secret", meta: { mode: "duel" } });
    await host.createRoom({ id: "race", public: true, meta: { mode: "race" } });
    expect(await host.quickJoin({ meta: { map: { name: "dust" }, mode: "duel" } })).toEqual(asleep);
    await host.room("race").connect({ player: "alice" });
    expect(await host.quickJoin()).toEqual({ id: "race", joinCode: null });

    const created = await host.quickJoin({ meta: { mode: "tag" } });
    expect(["asleep", "secret", "race"]).not.toContain(created.id);
    expect(created.joinCode).toBeNull();
    expect(host.storage.record("test", created.id)).toMatchObject({ public: true, meta: { mode: "tag" } });
    expect(await host.quickJoin({ meta: { mode: "tag" } })).toEqual(created);
  });

  it("holds quick-joined slots until the client connects or 10 seconds pass", async () => {
    const host = createTestHost(lobby, { settings: { players: { quickJoin: true } } });
    const { id } = await host.quickJoin();
    for (let i = 1; i < 64; i++) expect((await host.quickJoin()).id).toBe(id);
    const other = await host.quickJoin();
    expect(other.id, "a room whose slots are all held is full").not.toBe(id);
    await host.room(id).connect({ player: "alice" });
    expect((await host.quickJoin()).id, "a connection takes its held slot").toBe(other.id);
    await host.advance(10_001);
    expect((await host.quickJoin()).id).toBe(id);
  });

  it("closes connections past a room's maxPlayers with 4003, and quick join counts it", async () => {
    const host = createTestHost(lobby, { settings: { players: { quickJoin: true } } });
    await expect(host.createRoom({ maxPlayers: 65 })).rejects.toMatchObject({ code: 400 });
    await expect(host.createRoom({ maxPlayers: 0 })).rejects.toMatchObject({ code: 400 });
    const { id } = await host.createRoom({ id: "pair", public: true, maxPlayers: 2 });
    expect(host.storage.record("test", id)).toMatchObject({ maxPlayers: 2 });
    await host.room(id).connect({ player: "alice" });
    expect((await host.quickJoin()).id).toBe(id);
    expect((await host.quickJoin()).id, "its second slot is held").not.toBe(id);
    await host.room(id).connect({ player: "bob" });
    const full = host.room(id).connect({ player: "carol" });
    await expect(full).rejects.toThrow(/the room is full/);
    await expect(full).rejects.toMatchObject({ name: "QuotaExceededError", code: 4003 });
    const again = await host.room(id).connect({ player: "alice" });
    expect(again.client.readyState, "a player who reconnects takes their own place").toBe("open");

    const created = await host.quickJoin({ meta: { mode: "trio" }, maxPlayers: 3 });
    expect(host.storage.record("test", created.id)).toMatchObject({ public: true, maxPlayers: 3 });
  });

  it("rejects a refused connect with the client's error, keeping its name and reason", async () => {
    const room = testRoom(lobby);
    await room.connect({ player: "alice" });
    room.live.ban("bob", { reason: "griefing" });
    await expect(room.connect({ player: "bob" })).rejects.toMatchObject({ name: "NotAllowedError", code: 4014, reason: "griefing" });
  });

  it("takes the project's settings and each room type's from irt.config.ts's config", async () => {
    const config = {
      project: "seats",
      rooms: { match: { room: "src/match.ts", maxPlayers: 2 }, side: { room: "src/side.ts", maxPlayers: 3 } },
      settings: { data: { collections: { highscores: { leaderboard: {} } } } },
    };
    const t = testRoom(lobby, { config, type: "match" });
    await t.connect({ player: "alice" });
    expect(t.live.maxPlayers).toBe(2);
    await t.connect({ player: "bob" });
    await expect(t.connect({ player: "carol" })).rejects.toMatchObject({ code: 4003 });
    expect(await t.host.leaderboard("highscores").top()).toMatchObject({ entries: [] });

    const host = createTestHost(lobby, { config, types: { side: lobby } });
    expect(host.parent.types.get("side")).toMatchObject({ maxPlayers: 3 });
    const plain = host.room("plain");
    await plain.connect({ player: "alice" });
    expect(plain.live.maxPlayers, "without type, the definition is the default type, which config doesn't size").toBe(64);
    expect(() => testRoom(lobby, { config, type: "mtach" })).toThrow('config has no room type "mtach"; its types are match, side');
    expect(() => testRoom(lobby, { type: "match" })).toThrow('type "match" names a room type in config.rooms; pass config too');
    await expect(createTestHost(lobby).leaderboard("highscores").top()).rejects.toThrow(`collection "highscores" isn't declared in this project's settings.data.collections`);
  });

  it("creates a room on connect only when clients can create rooms", async () => {
    const open = createTestHost(lobby);
    await open.room("new").connect({ player: "alice" });
    expect(open.storage.record("test", "new")).toMatchObject({ public: false, joinCode: null });
    const closed = createTestHost(lobby, { settings: { players: { createRooms: false } } });
    await expect(closed.room("new").connect({ player: "alice" })).rejects.toThrow(/the room doesn't exist/);
    expect(closed.room("new").status).toBe("not created");
  });

  it("makes rooms only by createRoom when createRooms is \"createRoom\"", async () => {
    const host = createTestHost(lobby, { settings: { players: { createRooms: "createRoom" } } });
    await expect(host.room("new").connect({ player: "alice" })).rejects.toThrow(/the room doesn't exist/);
    expect(host.room("new").status).toBe("not created");
    const { id, joinCode } = await host.createRoom({ joinCode: true });
    expect(await host.joinByCode(joinCode!)).toBe(id);
    await host.room(id).connect({ player: "alice" });
  });

  it("gives a room its type's join code length, or the code the game chose", async () => {
    const host = createTestHost(lobby, { config: { rooms: { default: { joinCode: { length: 4 } } } } });
    const short = await host.createRoom({ joinCode: true });
    expect(short.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{4}$/);
    expect(await host.joinByCode(short.joinCode!)).toBe(short.id);
    const chosen = await host.createRoom({ code: "quad7" });
    expect(chosen.joinCode).toBe("QUAD7");
    expect(await host.joinByCode("quad7")).toBe(chosen.id);
    await expect(host.createRoom({ id: "again", code: "QUAD7" })).rejects.toMatchObject({ code: 409 });
    expect(host.room("again").status).toBe("not created");
    await expect(host.createRoom({ code: "PIZZA" })).rejects.toMatchObject({ code: 400 });
    expect((await createTestHost(lobby).createRoom({ joinCode: true })).joinCode).toHaveLength(6);
  });

  it("lets a chosen code go when the room ID is taken, and takes one over from a room that's gone", async () => {
    const host = createTestHost(lobby);
    await host.createRoom({ id: "here" });
    await expect(host.createRoom({ id: "here", code: "NEW7X" })).rejects.toMatchObject({ code: 409 });
    expect(host.storage.code("test", "NEW7X")).toBeUndefined();
    host.storage.writeCode("test", "GHST7", "ghost");
    // Under a minute old, it may be a create that hasn't written its record yet.
    await expect(host.createRoom({ code: "GHST7" })).rejects.toMatchObject({ code: 409 });
    const written = host.storage.codeWrittenAt("test", "GHST7")!;
    host.storage.codeWrittenAt = () => written - 61_000;
    const { id } = await host.createRoom({ code: "ghst7" });
    expect(await host.joinByCode("GHST7")).toBe(id);
    await expect(host.createRoom({ code: "GHST7" })).rejects.toMatchObject({ code: 409 });
  });

  it("gives a longer join code once the type's length is nearly full", async () => {
    const host = createTestHost(lobby, { config: { rooms: { default: { joinCode: { length: 4 } } } } });
    // Every 4-character code taken, as a project nearing 32^4 live codes finds them.
    const writeCode = host.storage.writeCode.bind(host.storage);
    host.storage.writeCode = (project, code, id) => code.length > 4 && writeCode(project, code, id);
    const { id, joinCode } = await host.createRoom({ joinCode: true });
    expect(joinCode).toHaveLength(5);
    expect(await host.joinByCode(joinCode!)).toBe(id);
  });

  it("refuses quick join unless the project turns it on", async () => {
    const host = createTestHost(lobby);
    await expect(host.quickJoin()).rejects.toMatchObject({ code: 403 });
  });

  it("drives fetch, waking the room for it", async () => {
    const room = testRoom(lobby);
    expect(await (await room.fetch("/add", { method: "POST" })).json()).toEqual({ points: 10 });
    expect(room.status).toBe("active");
    const failed = await room.fetch("/fail", { method: "POST" });
    expect(failed.status).toBe(500);
    expect(failed.headers.get("content-type")).toBe("application/problem+json");
    expect(await failed.json()).toMatchObject({ status: 500, code: "room_error", detail: "fetch threw: no" });
  });
});

describe("server API calls and hibernation", () => {
  let release: () => void = () => {};
  const gated = defineRoom({ tickRate: 20,
    schema: defineSchema({ state: Score }),
    async fetch(request, { room }) {
      const path = new URL(request.url).pathname;
      if (path === "/hang") return new Promise(() => {});
      if (path === "/stop") {
        room.state.points = 1_000_000;
        return new Promise(() => {});
      }
      room.hibernate();
      if (path === "/later") await new Promise<void>((resolve) => (release = resolve));
      room.state.points = 7;
      return new Response("bye");
    },
    onTick({ room }) {
      if (room.state.points >= 1_000_000) throw new Error("score overflow");
    },
  });

  it("answers a request whose fetch asks to hibernate, then hibernates", async () => {
    const room = testRoom(gated);
    expect(await (await room.fetch("/now")).text()).toBe("bye");
    await room.host.advance(0);
    expect(room.status).toBe("hibernated");
    expect(room.stored().state.points).toBe(7);
  });

  it("hibernates only after a fetch that asked for it has finished", async () => {
    const room = testRoom(gated);
    const reply = room.fetch("/later");
    await room.host.advance(0);
    expect(room.status).toBe("hibernating");
    release();
    expect(await (await reply).text()).toBe("bye");
    await room.host.advance(0);
    expect(room.status).toBe("hibernated");
    expect(room.stored().state.points).toBe(7);
  });

  it("waits for an async onHibernate that waits on real I/O", async () => {
    const server = createServer((_, res) => setTimeout(() => res.end("saved"), 50));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const saved: string[] = [];
      const room = testRoom(
        defineRoom({ tickRate: 20,
          async onHibernate() {
            saved.push(await (await fetch(`http://127.0.0.1:${port}/`)).text());
          },
        }),
      );
      await room.wake();
      await room.hibernate();
      expect(room.status).toBe("hibernated");
      expect(saved).toEqual(["saved"]);
    } finally {
      server.close();
    }
  });

  it("fails a request the room hasn't answered when the room host crashes", async () => {
    const room = testRoom(gated);
    const reply = room.fetch("/hang");
    reply.catch(() => {});
    await room.host.advance(0);
    await room.host.crash();
    await expect(reply).rejects.toThrow(/failed: the room host crashed before the room answered/);
  });

  it("fails a request the room hasn't answered when the room stops", async () => {
    const room = testRoom(gated);
    await room.wake();
    const reply = room.fetch("/stop");
    reply.catch(() => {});
    await room.host.tick().catch(() => {});
    expect(room.status).toBe("stopped");
    await expect(reply).rejects.toThrow(RoomStoppedError);
  });
});

describe("failure messages", () => {
  it("name the client, room and tick and list what was received", async () => {
    const room = testRoom(scoring);
    const alice = await room.connect({ player: "alice" });
    expect(() => alice.expectMessage({ hello: "bob" })).toThrow(
      /Expected client "alice" \(connection 1\) in room test\/room to have received a message matching \{"hello":"bob"\} by tick \d+\. Messages it received:\n {2}tick \d+: \{"hello":"alice","meta":null\}/,
    );
    expect(() => alice.expectSees(99)).toThrow(/Expected client "alice" \(connection 1\) in room test\/room to see entity 99 at tick \d+, but it doesn't\. It sees 3 entities: score 0, private 1, player 2\./);
    expect(() => alice.expectNotSees(2)).toThrow(/not to see entity 2 .* but it does: \{"id":2,"kind":"player","owner":"alice"\}/);
  });

  it("say which room stopped, at which tick and why", async () => {
    const host = createTestHost(scoring);
    const alice = await host.room("duel").connect({ player: "alice" });
    alice.send("crash");
    const err = (await host.tick().catch((e) => e)) as RoomStoppedError;
    expect(err).toBeInstanceOf(RoomStoppedError);
    expect(err.message).toMatch(/^Room test\/duel stopped at tick \d+:\nError: score overflow/);
    expect(err.message).toContain("Other rooms in the room host keep running");
    expect(alice.events).toEqual(["waking", "close 4007"]);
  });

  it("explain why a room can't be inspected", async () => {
    const room = testRoom(scoring);
    expect(() => room.live).toThrow("Room test/room isn't running; its status is not created. Connect a client or call room.wake() first.");
    await room.wake();
    await room.hibernate();
    expect(() => room.live).toThrow("Room test/room isn't running; its status is hibernated.");
  });

  it("explain a client that can't connect", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn, { room }) {
          room.kick(conn);
        },
      }),
    );
    await expect(room.connect({ player: "alice" })).rejects.toThrow(/connect client "alice" \(connection 1\) in room test\/room failed: the room kicked this connection/);
  });
});

describe("lastUpdate", () => {
  const Blob = entity("blob", { data: "bytes" });
  const blobs = defineRoom({ tickRate: 20,
    schema: defineSchema({ state: Score, entities: [Blob] }),
    onCreate({ room }) {
      // Noise, so DEFLATE leaves the parts as they are.
      let seed = 1;
      const noise = () => Uint8Array.from({ length: 40_000 }, () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
      for (let i = 0; i < 4; i++) room.entities.create(Blob, { data: noise() });
    },
    onMessage(_message, { room }) {
      room.state.points += 1;
    },
  });

  it("reports how a tick's state update was split and its size on the wire", async () => {
    const room = testRoom(blobs);
    const alice = await room.connect({ player: "alice" });
    const join = alice.lastUpdate!;
    expect(join.full).toBe(true);
    expect(join.parts).toBe(4);
    expect(join.bytes).toBeGreaterThan(160_000);
    expect(join.tick).toBe(alice.client.tick);

    alice.send("point");
    await room.host.tick();
    expect(alice.lastUpdate).toMatchObject({ tick: room.live.tick, parts: 1, full: false });
    expect(alice.lastUpdate!.bytes).toBeLessThan(20);

    await room.host.tick();
    expect(alice.lastUpdate!.tick).toBe(room.live.tick - 1);
  });
});

describe("joins", () => {
  for (const tickRate of [1, 10]) {
    it(`give a client its first state without waiting for the next tick at ${tickRate} ticks a second`, async () => {
      const room = testRoom(defineRoom({ ...scoring, tickRate }));
      await room.wake();
      await room.host.advance(1000 / tickRate / 10);
      const start = room.host.clock.now();
      const alice = await room.connect({ player: "alice" });
      const took = room.host.clock.now() - start;
      expect(took).toBeLessThanOrEqual(10);
      expect([...alice.client.entities.all(Player)].map((p) => p.owner)).toEqual(["alice"]);
    });
  }

  it("send the others only the joiner's presence when nothing else changed in a room with interest", async () => {
    const quiet = defineRoom({
      tickRate: 1,
      schema: defineSchema({ state: Score, entities: [Player] }),
      onCreate({ room }) {
        room.entities.create(Player, { owner: "npc" });
      },
      interest: { keysOf: () => ["all"], subscriptionsOf: () => ["all"] },
    });
    const room = testRoom(quiet);
    const others = [];
    for (let i = 0; i < 20; i++) others.push(await room.connect({ player: `p${i}` }));
    await room.host.tick();
    let updates = 0;
    for (const c of others) c.client.addEventListener("update", () => updates++);
    const late = await room.connect({ player: "late" });
    expect(updates).toBe(20);
    expect(others[0]!.client.presence.get("late")).toBeDefined();
    expect([...late.client.entities.all(Player)].map((p) => p.owner)).toEqual(["npc"]);
    expect(late.client.presence.size).toBe(21);
    const joined: string[] = [];
    const left: string[] = [];
    late.client.presence.addEventListener("join", (e) => joined.push(e.entry.player));
    late.client.presence.addEventListener("leave", (e) => left.push(e.entry.player));
    await room.host.tick();
    expect(updates).toBe(20);
    expect(late.client.presence.me?.player).toBe("late");
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
    expect(late.client.presence.size).toBe(21);
  });

  it("send the changes since the last tick to everyone with a join's update, once each", async () => {
    const room = testRoom(defineRoom({ ...scoring, tickRate: 1 }));
    const alice = await room.connect({ player: "alice" });
    const entered: string[] = [];
    const left: string[] = [];
    const bob = await room.connect({ player: "bob" });
    bob.client.entities.onEnter(Player, (p) => entered.push(p.owner));
    bob.client.entities.onLeave(Player, (p) => left.push(p.owner));
    expect([...alice.client.entities.all(Player)].map((p) => p.owner).sort()).toEqual(["alice", "bob"]);
    expect([...bob.client.entities.all(Player)].map((p) => p.owner).sort()).toEqual(["alice", "bob"]);
    expect(entered.sort()).toEqual(["alice", "bob"]);
    await room.host.tick();
    expect(entered).toEqual(["alice", "bob"]);
    expect(left).toEqual([]);
    expect([...bob.client.entities.all(Player)].length).toBe(2);
  });
});

describe("wall time", () => {
  const Colony = entity("colony", { foundedAt: "f64", wokeAfter: "f64", lastSave: "f64" });
  const colony = defineRoom({
    tickRate: 1,
    schema: defineSchema({ state: Colony }),
    onCreate({ room }) {
      room.state.foundedAt = room.now();
    },
    onWake({ elapsed, savedAt }, { room }) {
      room.state.wokeAfter = elapsed;
      room.state.lastSave = savedAt;
    },
  });

  it("gives room code the test clock's wall time through room.now()", async () => {
    const t = testRoom(colony, { startAt: Date.UTC(2026, 5, 1) });
    await t.wake();
    expect(t.live.state.foundedAt).toBe(Date.UTC(2026, 5, 1));
    await t.host.advance(10_000);
    expect(t.live.now()).toBe(Date.UTC(2026, 5, 1) + 10_000);
  });

  it("gives onWake the time room state was saved and the time since", async () => {
    const t = testRoom(colony, { startAt: Date.UTC(2026, 5, 1) });
    await t.wake();
    await t.host.advance(10_000);
    await t.hibernate();
    const savedAt = t.host.clock.wall();
    await t.host.advance(3 * 3600_000);
    await t.wake();
    expect(t.live.state.lastSave).toBe(savedAt);
    expect(t.live.state.wokeAfter).toBe(3 * 3600_000);
  });

  it("starts each host's clock at the real time, so room state moved between hosts wakes with the time between", async () => {
    const before = Date.now();
    const first = testRoom(colony);
    await first.wake();
    expect(first.live.state.foundedAt).toBeGreaterThanOrEqual(before);
    await first.hibernate();
    const second = createTestHost(colony, { startAt: first.host.clock.wall() + 60_000 });
    const { base, log } = first.host.storage.load("test", "room");
    second.storage.writeRecord("test", "room", first.host.storage.record("test", "room")!);
    second.storage.writeBase("test", "room", base);
    for (const batch of log) second.storage.append("test", "room", batch);
    const moved = second.room("room");
    await moved.wake();
    expect(moved.live.state.wokeAfter).toBe(60_000);
  });
});

describe("retention", () => {
  const DAY = 24 * 3600_000;

  it("deletes a room hibernated for the project's rooms.retention", async () => {
    const t = testRoom(scoring, { settings: { rooms: { retention: "7d" } } });
    await t.wake();
    await t.hibernate();
    await t.host.advance(6 * DAY);
    expect(t.status).toBe("hibernated");
    await t.host.advance(2 * DAY);
    expect(t.status).toBe("not created");
  });

  it("restarts the retention when the room wakes, and keeps a forever room", async () => {
    const t = testRoom(scoring, { settings: { rooms: { retention: "2d" } } });
    await t.wake();
    await t.hibernate();
    await t.host.advance(DAY);
    await t.wake();
    await t.hibernate();
    await t.host.advance(1.5 * DAY);
    expect(t.status).toBe("hibernated");

    const kept = testRoom(scoring, { settings: { rooms: { retention: "forever" } } });
    await kept.wake();
    await kept.hibernate();
    await kept.host.advance(400 * DAY);
    expect(kept.status).toBe("hibernated");
  });

  it("keeps a room with retention none that hibernates with players connected until it empties", async () => {
    const t = testRoom(scoring, { settings: { rooms: { retention: "none" } } });
    const alice = await t.connect({ player: "alice" });
    alice.send("point");
    await t.host.tick();
    await t.hibernate();
    await t.host.advance(60_000);
    const back = await t.connect({ player: "alice" });
    expect(back.client.state.points).toBe(1);
    await back.close();
    await t.host.advance(29_000);
    expect(t.status).toBe("active");
    await t.host.advance(2000);
    expect(t.status).toBe("not created");
  });

  describe("a room created where one was deleted for its retention", () => {
    const garden = defineRoom({
      schema: defineSchema({ state: entity("garden", { lostAt: "f64" }) }),
      onCreate({ room, previous }) {
        if (previous?.reason === "retention") room.state.lostAt = previous.deletedAt;
      },
    });

    it("gets previous in onCreate once the retention passed", async () => {
      const t = testRoom(garden, { settings: { rooms: { retention: "1d" } }, startAt: Date.UTC(2026, 11, 1) });
      await t.wake();
      expect(t.live.state.lostAt).toBe(0);
      await t.hibernate();
      await t.host.advance(DAY + 1000);
      expect(t.status).toBe("not created");
      const deletedAt = Date.UTC(2026, 11, 2);
      await t.wake();
      expect(t.live.state.lostAt).toBeGreaterThanOrEqual(deletedAt);
      expect(t.live.state.lostAt).toBeLessThanOrEqual(deletedAt + 1000);

      await t.hibernate();
      await t.wake();
      expect(t.live.state.lostAt).toBeGreaterThan(0);
    });

    it("gets it from room.expire(), through createRoom and only within 30 days", async () => {
      const host = createTestHost(garden, { startAt: Date.UTC(2026, 11, 1) });
      const room = host.room("plot");
      await room.wake();
      await room.expire();
      expect(room.status).toBe("not created");
      await host.createRoom({ id: "plot" });
      await room.wake();
      expect(room.live.state.lostAt).toBe(Date.UTC(2026, 11, 1));

      await room.expire();
      const expired = host.clock.wall();
      await room.expire().then(
        () => expect.unreachable(),
        (e: Error) => expect(e.message).toBe("Room test/plot doesn't exist, so it can't be deleted for its retention"),
      );
      await host.advance(30 * DAY - 1000);
      await room.wake();
      expect(room.live.state.lostAt).toBe(expired);

      const bed = host.room("bed");
      await bed.wake();
      await bed.expire();
      await host.advance(30 * DAY);
      await bed.wake();
      expect(bed.live.state.lostAt).toBe(0);
    });

    it("gets it after room.expire() on an active room with retention none, as after one kept through a hibernation with players", async () => {
      const t = testRoom(garden, { settings: { rooms: { retention: "none" } }, startAt: Date.UTC(2026, 11, 1) });
      const alice = await t.connect({ player: "alice" });
      await alice.close();
      expect(t.status).toBe("active");
      const at = t.host.clock.wall();
      await t.expire();
      expect(t.status).toBe("not created");
      await t.wake();
      expect(t.live.state.lostAt).toBe(at);
    });

    it("gets null for a new ID", async () => {
      const t = testRoom(defineRoom({ onCreate: ({ room, previous }) => void (room.data.previous = previous) }));
      await t.wake();
      expect(t.live.data.previous).toBeNull();
    });
  });

  it("keeps a room for a long retention past the longest timer", async () => {
    const t = testRoom(scoring, { settings: { rooms: { retention: "90d" } } });
    await t.wake();
    await t.hibernate();
    await t.host.advance(89 * DAY);
    expect(t.status).toBe("hibernated");
    await t.host.advance(2 * DAY);
    expect(t.status).toBe("not created");
  });
});

describe("the server API's state", () => {
  it("comes with the tick, tick rate and time room state was last saved when asked for", async () => {
    const t = testRoom(scoring, { startAt: Date.UTC(2026, 5, 1) });
    const alice = await t.connect({ player: "alice" });
    alice.send("point");
    await t.host.tick(3);
    const saved = t.host.clock.wall();
    await t.host.tick(2);
    const reply = await t.host.parent.api("test", "room", { type: "state-meta" });
    expect(reply).toEqual({ ok: true, result: { state: { points: 1 }, tick: t.live.tick, tickRate: 20, savedAt: expect.any(String) } });
    const savedAt = Date.parse((reply.result as { savedAt: string }).savedAt);
    expect(savedAt).toBeGreaterThan(Date.UTC(2026, 5, 1));
    expect(savedAt).toBeLessThanOrEqual(saved);
  });
});

describe("simulated networks", () => {
  it("delay a client's view by the round trip on the test clock and count its bytes", async () => {
    const room = testRoom(scoring);
    const near = await room.connect({ player: "near" });
    const far = await room.connect({ player: "far", network: { rttMs: 200 } });
    near.send("point");
    await room.host.tick();
    expect(near.client.state.points).toBe(1);
    expect(far.client.state.points).toBe(0);
    await room.host.advance(100);
    expect(far.client.state.points).toBe(1);
    expect(near.bytesSent).toBeGreaterThan(0);
    expect(far.bytesReceived).toBeGreaterThan(0);
  });
});

describe("test room data", () => {
  const settings = { data: { collections: { highscores: { clientRead: true, leaderboard: { periods: ["all" as const, "week" as const] } } } } };
  const saving = defineRoom({ tickRate: 20,
    async onJoin(conn, { room }) {
      const coins = await room.playerData(conn.player).increment("coins", 10);
      await room.leaderboard("highscores").submit(conn.player, coins, { meta: { name: conn.player } });
    },
  });

  it("keeps the player data writes leave hooks start when the room hibernates under connected players", async () => {
    const leaving = defineRoom({ tickRate: 20,
      onLeave(conn, { room }) {
        void room.playerData(conn.player).set("left", true);
      },
      async onPlayerLeave(player, { room }) {
        const visits = await room.playerData(player).get<number>("visits");
        await room.playerData(player).set("visits", (visits?.value ?? 0) + 1);
        await room.playerData(player).set("saved", true);
      },
    });
    const host = createTestHost(leaving);
    await host.room("room").connect({ player: "ada" });
    await host.room("room").hibernate();
    expect((await host.playerData("ada").get("left"))?.value).toBe(true);
    expect((await host.playerData("ada").get("visits"))?.value).toBe(1);
    expect((await host.playerData("ada").get("saved"))?.value).toBe(true);
  });

  it("waits for an onLeave still saving for a client that closed before the hibernation", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        async onLeave(conn, { room }) {
          await gate;
          await room.playerData(conn.player).set("score", 3);
        },
      }),
    );
    const ada = await host.room("room").connect({ player: "ada" });
    await ada.close();
    // Opened in real time, after the hibernation has begun: hibernate() waits in real time.
    setTimeout(open, 20);
    await host.room("room").hibernate();
    expect((await host.playerData("ada").get("score"))?.value).toBe(3);
  });

  it("keeps a save a sync leave hook starts but doesn't return, past cached reads", async () => {
    async function save(room: Room<any, any, any>, player: string): Promise<void> {
      for (let i = 0; i < 8; i++) await room.playerData(player).get("visits");
      await room.playerData(player).set("visits", 1);
      await room.collection("saves").put({ id: player, value: { at: "exit" }, files: { data: new TextEncoder().encode("map") } });
    }
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        async onJoin(conn, { room }) {
          await room.playerData(conn.player).get("visits");
        },
        onPlayerLeave(player, { room }) {
          void save(room, player);
        },
      }),
      { settings: { data: { collections: { saves: { files: { data: {} } } } } } },
    );
    await host.room("room").connect({ player: "ada" });
    await host.room("room").hibernate();
    expect((await host.playerData("ada").get("visits"))?.value).toBe(1);
    const entry = await host.collection("saves").get("ada");
    expect(entry?.value).toEqual({ at: "exit" });
    expect(entry?.files?.data?.size).toBe(3);
  });

  it("goes to sleep only once a leaving player's save has finished", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        sleep: { after: 1000 },
        async onLeave(conn, { room }) {
          await gate;
          await room.playerData(conn.player).set("saved", true);
        },
      }),
    );
    const ada = await host.room("room").connect({ player: "ada" });
    await host.room("room").connect({ player: "bob" });
    await ada.close();
    await host.advance(3000);
    expect(host.room("room").status).toBe("active");
    open();
    await host.advance(100);
    expect(host.room("room").status).toBe("hibernated");
    expect((await host.playerData("ada").get("saved"))?.value).toBe(true);
  });

  it("goes to sleep 5 seconds into a leave hook that never settles", async () => {
    const host = createTestHost(defineRoom({ tickRate: 20, sleep: { after: 1000 }, onLeave: () => new Promise<void>(() => {}) }));
    const ada = await host.room("room").connect({ player: "ada" });
    await host.room("room").connect({ player: "bob" });
    await ada.close();
    await host.advance(4500);
    expect(host.room("room").status).toBe("active");
    await host.advance(1000);
    expect(host.room("room").status).toBe("hibernated");
  });

  it("still rejects the data calls room code makes when they fail", async () => {
    const codes: string[] = [];
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        async onJoin(_conn, { room }) {
          await room.collection("undeclared").put({ id: "x", value: 1 }).catch((e: { code: string }) => codes.push(e.code));
          await room.collection("undeclared").of("ada").get("x").catch((e: { code: string }) => codes.push(e.code));
        },
      }),
    );
    await host.room("room").connect({ player: "ada" });
    expect(codes).toEqual(["E_UNKNOWN", "E_UNKNOWN"]);
  });

  it("stops a room whose onHibernate runs past 8 seconds of the hibernation, rather than its room host", async () => {
    const host = createTestHost(defineRoom({ tickRate: 20, onHibernate: () => new Promise<void>(() => {}) }));
    await host.room("room").connect({ player: "ada" });
    host.parent.hibernate(host.project, host.room("room").id);
    await host.advance(7900);
    expect(host.room("room").status).toBe("hibernating");
    await expect(host.advance(100)).rejects.toThrow(/hadn't hibernated 8 s after it began, waiting on onHibernate/);
    expect(host.room("room").status).toBe("stopped");
  });

  it("hibernates 5 seconds into a leave hook that never settles", async () => {
    const host = createTestHost(defineRoom({ tickRate: 20, onPlayerLeave: () => new Promise<void>(() => {}) }));
    await host.room("room").connect({ player: "ada" });
    host.parent.hibernate(host.project, host.room("room").id);
    await host.advance(4900);
    expect(host.room("room").status).toBe("hibernating");
    await host.advance(100);
    expect(host.room("room").status).toBe("hibernated");
  });

  it("seed player data before a test and assert on it and on leaderboards after", async () => {
    const host = createTestHost(saving, { settings, startAt: Date.UTC(2026, 10, 6, 12) });
    await host.playerData("ada").set("coins", 5);
    await host.room("room").connect({ player: "ada" });
    await host.room("room").connect({ player: "bob" });
    expect(await host.playerData("ada").get("coins")).toEqual({ value: 15, version: 2 });
    const top = await host.leaderboard("highscores").top({ period: "week" });
    expect(top.entries.map((e) => [e.rank, e.player, e.score])).toEqual([
      [1, "ada", 15],
      [2, "bob", 10],
    ]);
    expect(await host.query({ op: "board.around", collection: "highscores", player: "bob", count: 0 })).toMatchObject({ ok: true, result: { rank: 2 } });
    const bob = host.dataClient({ player: "bob" });
    expect(await bob.leaderboard("highscores").around()).toMatchObject({ rank: 2 });
  });

  it("read leaderboards with no token when the project allows it, even with guests off", async () => {
    const players = { guests: false, readLeaderboardsWithoutToken: true };
    const host = createTestHost(saving, { settings: { ...settings, players } });
    await host.leaderboard("highscores").submit("ada", 3);
    const anyone = host.dataClient();
    expect((await anyone.leaderboard("highscores").top()).entries).toMatchObject([{ player: "ada", score: 3 }]);
    await expect(anyone.leaderboard("highscores").submit(4)).rejects.toMatchObject({ code: "E_FORBIDDEN" });
  });
});

describe("a collection clients read only their own entries of", () => {
  const settings = { data: { collections: { games: { clientRead: "own" as const } } } };
  const seats = new Map<string, number>();
  const game = defineRoom({ tickRate: 20,
    async onJoin(conn, { room }) {
      // A player ID needn't fit an entry ID's rules, so the ID names the seat.
      const seat = seats.get(room.id) ?? 0;
      seats.set(room.id, seat + 1);
      await room.collection("games").put({ id: `${room.id}.${seat}`, value: null, owner: conn.player, meta: { status: "active" } });
    },
  });

  it("lists each player's games in progress, across rooms, to that player alone", async () => {
    const host = createTestHost(game, { settings });
    await host.room("one").connect({ player: "ada" });
    await host.room("one").connect({ player: "bob" });
    await host.room("two").connect({ player: "ada" });
    const ada = host.dataClient({ player: "ada" });
    const mine = await ada.collection("games").list({ where: { status: "active" }, order: "created" });
    expect(mine.entries.map((e) => e.id)).toEqual(["one.0", "two.0"]);
    expect(await ada.collection("games").get("one.1")).toBeUndefined();
    await expect(ada.collection("games").list({ owner: "bob" })).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    const all = await host.collection("games").list();
    expect(all.entries).toHaveLength(3);
  });
});
