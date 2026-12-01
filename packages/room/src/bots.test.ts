import { createTestHost, testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { type Bot, MAX_BOT_DATA, MAX_BOTS } from "./bots.js";
import { PROTOCOL_VERSION } from "@irtio/protocol";
import { defineRoom, defineSchema, defineStepper, entity, isBot, MAX_PRESENCE, PRESENCE_GRACE, type HookContext, type Room } from "./index.js";

const Car = entity("car", { owner: "string", x: "f32" });
const schema = defineSchema({ entities: [Car] });

const players = (c: { client: { presence: Iterable<{ player: string }> } }) => [...c.client.presence].map((p) => p.player).sort();

function racing(log: string[] = []) {
  return defineRoom({ tickRate: 20,
    schema,
    stepper: defineStepper<number>({
      step(world, inputs) {
        for (const car of world.all(Car)) car.x += inputs.get(car.owner) ?? 0;
      },
    }),
    bots: {
      racer: {
        start(bot, { room }) {
          log.push(`start ${bot.player} ${JSON.stringify(bot.data)}`);
          if (![...room.entities.all(Car)].some((c) => c.owner === bot.player)) room.entities.create(Car, { owner: bot.player, x: 0 });
        },
        tick(bot) {
          bot.data.ticks = (bot.data.ticks ?? 0) + 1;
          bot.input = 2;
        },
      },
    },
    onCreate({ room }) {
      room.bots.add("racer", { name: "Rival" });
    },
    onJoin(conn, { room }) {
      if (![...room.entities.all(Car)].some((c) => c.owner === conn.player)) room.entities.create(Car, { owner: conn.player, x: 0 });
    },
    onPlayerLeave(player, { room }) {
      log.push(`leave ${player}`);
      for (const car of room.entities.all(Car)) if (car.owner === player) room.entities.delete(car);
    },
    onWake() {
      log.push("wake");
    },
    onHibernate() {
      log.push("hibernate");
    },
  });
}

describe("bots", () => {
  it("are players in presence that clients can tell apart", async () => {
    const room = testRoom(racing());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    expect(players(alice)).toEqual(["alice", "bot:1"]);
    expect(alice.client.presence.get("bot:1")).toMatchObject({ name: "Rival", connected: true });
    expect(isBot("bot:1")).toBe(true);
    expect(isBot("alice")).toBe(false);
  });

  it("drive the stepper with inputs under their player IDs", async () => {
    const room = testRoom(racing());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(3);
    const cars = Object.fromEntries(alice.view(Car).map((c) => [c.owner, c.x]));
    expect(cars["bot:1"]).toBe(6);
    expect(cars.alice).toBe(0);
  });

  it("run onPlayerLeave at once when removed", async () => {
    const log: string[] = [];
    const room = testRoom(racing(log));
    const alice = await room.connect({ player: "alice" });
    expect(room.live.bots.remove("bot:1")).toBe(true);
    expect(log).toContain("leave bot:1");
    expect(room.live.bots.remove("bot:1")).toBe(false);
    await room.host.tick();
    expect(players(alice)).toEqual(["alice"]);
    expect(alice.view(Car).map((c) => c.owner)).toEqual(["alice"]);
  });

  it("refuse an undeclared behaviour, and a bot with no free seat", async () => {
    const host = createTestHost(racing());
    await host.createRoom({ id: "duel", maxPlayers: 2 });
    const room = host.room("duel");
    await room.connect({ player: "alice" });
    expect(room.live.maxPlayers).toBe(2);
    expect(() => room.live.bots.add("pilot")).toThrow(/no bot behaviour "pilot"/);
    expect(() => room.live.bots.add("racer")).toThrow(/fill the room's 2 seats/);
  });

  it("give their seat to a person who finds the room full", async () => {
    const log: string[] = [];
    const host = createTestHost(racing(log));
    await host.createRoom({ id: "duel", maxPlayers: 2 });
    const room = host.room("duel");
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    expect(log).toContain("leave bot:1");
    expect(players(alice)).toEqual(["alice", "bob"]);
    expect(bob.view(Car).map((c) => c.owner).sort()).toEqual(["alice", "bob"]);
  });

  it("give their seat to a person who finds presence at its cap", async () => {
    const log: string[] = [];
    const def = defineRoom({ tickRate: 20,
      bots: { idle: {} },
      onCreate: ({ room }) => void room.bots.add("idle"),
      onPlayerLeave: (player) => void log.push(`leave ${player}`),
    });
    const room = testRoom(def, { settings: { rooms: { size: "extra-large" } } });
    await room.connect({ player: "alice" });
    // Opened on the room itself, since a thousand test clients take most of a minute to connect.
    const runtime = room.host.runtime("room")!;
    for (let i = 2; i < MAX_PRESENCE; i++) runtime.open(1_000_000 + i, `p${i}`, null, { protocol: PROTOCOL_VERSION, resume: 0 });
    expect(room.live.presence.size).toBe(MAX_PRESENCE);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const last = await room.connect({ player: "last" });
    await room.host.tick();
    const logged = errors.mock.calls.map((c) => String(c[0]));
    errors.mockRestore();
    expect(log).toContain("leave bot:1");
    expect(room.live.bots.size).toBe(0);
    expect(last.client.presence.get("last")?.connected).toBe(true);
    expect(logged).toEqual([]);
  }, 20_000);

  it("come back after a wake with their data, and get no onPlayerLeave at hibernate", async () => {
    const log: string[] = [];
    const room = testRoom(racing(log));
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(3);
    await alice.close();
    await room.hibernate();
    expect(log).not.toContain("leave bot:1");
    expect(log).toContain("leave alice");
    const back = await room.connect({ player: "alice" });
    expect(players(back)).toEqual(["alice", "bot:1"]);
    expect(log.slice(-2)).toEqual(["wake", 'start bot:1 {"ticks":3}']);
    expect(room.live.bots.get("bot:1")!.data).toEqual({ ticks: 3 });
  });

  it("are kept in the room state log through a room host crash", async () => {
    const room = testRoom(racing());
    const alice = await room.connect({ player: "alice" });
    room.live.bots.add("racer", { name: "Second", status: { lap: 1 } });
    await room.host.tick(2);
    room.live.bots.remove("bot:1");
    await room.host.tick();
    await room.host.crash();
    await alice.reconnected();
    expect([...room.live.bots].map((b) => b.player)).toEqual(["bot:2"]);
    expect(room.live.bots.get("bot:2")!.data).toEqual({ ticks: 3 });
    expect(room.live.presence.get("bot:2")).toMatchObject({ name: "Second", status: { lap: 1 } });
    expect(room.live.bots.add("racer").player).toBe("bot:3");
  });

  it("don't keep a room awake", async () => {
    const room = testRoom(racing());
    const alice = await room.connect({ player: "alice" });
    await alice.close();
    await room.host.advance(PRESENCE_GRACE);
    await room.host.advance(30_000);
    expect(room.status).toBe("hibernated");
  });

  it("are removed when their behaviour throws or returns a promise, and the room keeps running", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        bots: {
          broken: {
            tick() {
              throw new Error("lost");
            },
          },
          waiting: {
            tick: (async () => {}) as unknown as (bot: Bot) => void,
          },
        },
        onCreate({ room }) {
          room.bots.add("broken");
          room.bots.add("waiting");
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(2);
    expect(room.live.bots.size).toBe(0);
    expect(room.status).toBe("active");
    expect(players(alice)).toEqual(["alice"]);
  });

  it("refuse data over the limit", async () => {
    const room = testRoom(racing());
    await room.connect({ player: "alice" });
    expect(() => room.live.bots.add("racer", { data: { s: "x".repeat(MAX_BOT_DATA) } })).toThrow(/over 4096 bytes/);
    room.live.bots.get("bot:1")!.data.s = "x".repeat(MAX_BOT_DATA);
    await room.host.tick();
    expect(room.live.bots.size).toBe(0);
    expect(room.status).toBe("active");
  });

  it("refuse an invalid status without leaving presence behind", async () => {
    const room = testRoom(racing());
    await room.connect({ player: "alice" });
    expect(() => room.live.bots.add("racer", { status: { log: "x".repeat(2000) } })).toThrow(/bot status/);
    expect([...room.live.presence].map((p) => p.player).sort()).toEqual(["alice", "bot:1"]);
  });

  it("have no player data", async () => {
    const room = testRoom(racing());
    await room.connect({ player: "alice" });
    expect(() => room.live.playerData("bot:1")).toThrow(/bots have no player data/);
  });

  it("can't be claimed by a player token", async () => {
    const room = testRoom(racing());
    await expect(room.connect({ player: "bot:1" })).rejects.toThrow(/token invalid/);
  });
});

/** A room that keeps people and bots at `level`, logging joins and leaves. */
function arena(log: string[], level = 4, onCreate?: (context: HookContext) => void) {
  return defineRoom({ tickRate: 20,
    bots: {
      wander: {},
      broken: {
        start() {
          throw new Error("no legs");
        },
      },
    },
    onCreate: onCreate ?? (({ room }) => room.bots.fill(level, "wander")),
    onJoin: (conn) => void log.push(`join ${conn.player}`),
    onPlayerLeave: (player) => void log.push(`leave ${player}`),
  });
}

const botsOf = (room: { live: Room }) => [...room.live.bots].map((b) => b.player);

describe("filling with bots", () => {
  it("adds bots up to the level at the next tick, and gives a joining person the last one's seat", async () => {
    const log: string[] = [];
    const room = testRoom(arena(log));
    await room.connect({ player: "alice" });
    await room.host.tick();
    expect(botsOf(room)).toEqual(["bot:1", "bot:2", "bot:3"]);
    await room.connect({ player: "bob" });
    expect(log.slice(-2)).toEqual(["leave bot:3", "join bob"]);
    await room.host.tick();
    expect(botsOf(room)).toEqual(["bot:1", "bot:2"]);
  });

  it("replaces a person whose presence ended, not one in the presence grace", async () => {
    const log: string[] = [];
    const room = testRoom(arena(log));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    alice.drop({ reconnect: false });
    await room.host.advance(PRESENCE_GRACE - 1000);
    expect(botsOf(room)).toEqual(["bot:1", "bot:2"]);
    await room.host.advance(2000);
    expect(log).toContain("leave alice");
    // Bots fill as soon as seats are free, so bot:3 took bob's seat and gave it back as he joined.
    expect(botsOf(room)).toEqual(["bot:1", "bot:2", "bot:4"]);
  });

  it("keeps its bots while people come back after a wake or a crash, then tops up", async () => {
    const log: string[] = [];
    const room = testRoom(arena(log));
    await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    const bots = botsOf(room);
    expect(bots).toHaveLength(2);

    await room.hibernate();
    await room.connect({ player: "alice" });
    await room.host.tick();
    expect(botsOf(room)).toEqual(bots);
    const bob = await room.connect({ player: "bob" });
    await room.host.advance(PRESENCE_GRACE);
    expect(botsOf(room)).toEqual(bots);

    await room.host.crash();
    await bob.reconnected();
    await room.host.tick();
    expect(botsOf(room)).toEqual(bots);
    await bob.close();
    await room.host.advance(2 * PRESENCE_GRACE);
    expect(botsOf(room)).toHaveLength(3);
    expect(room.stored().fill).toEqual({ players: 4, behaviour: "wander" });
  });

  it("removes bots down to a lower level at once, and every bot and the level at 0", async () => {
    const log: string[] = [];
    const room = testRoom(arena(log));
    await room.connect({ player: "alice" });
    await room.host.tick();
    room.live.bots.fill(2, "wander");
    expect(botsOf(room)).toEqual(["bot:1"]);
    room.live.bots.add("wander");
    room.live.bots.fill(0);
    expect(botsOf(room)).toEqual([]);
    await room.host.tick();
    expect(botsOf(room)).toEqual([]);
    expect(room.stored().fill).toBeUndefined();
    expect(log).toEqual(["join alice", "leave bot:3", "leave bot:2", "leave bot:4", "leave bot:1"]);
  });

  it("takes away every bot over the level when a person joins, after room code added more", async () => {
    const log: string[] = [];
    const room = testRoom(arena(log, 3));
    await room.connect({ player: "alice" });
    await room.host.tick();
    room.live.bots.add("wander");
    room.live.bots.add("wander");
    expect(botsOf(room)).toEqual(["bot:1", "bot:2", "bot:3", "bot:4"]);
    await room.connect({ player: "bob" });
    expect(log.slice(-4)).toEqual(["leave bot:4", "leave bot:3", "leave bot:2", "join bob"]);
    expect(botsOf(room)).toEqual(["bot:1"]);
  });

  it("replaces a bot room code removed below the level at the next tick", async () => {
    const room = testRoom(arena([]));
    await room.connect({ player: "alice" });
    await room.host.tick();
    room.live.bots.remove("bot:2");
    await room.host.tick();
    expect(botsOf(room)).toEqual(["bot:1", "bot:3", "bot:4"]);
  });

  it("refuses a level outside 0 to maxPlayers and a behaviour the room doesn't declare", async () => {
    const host = createTestHost(arena([], 2));
    await host.createRoom({ id: "duel", maxPlayers: 3 });
    const room = host.room("duel");
    await room.connect({ player: "alice" });
    expect(() => room.live.bots.fill(4, "wander")).toThrow("room.bots.fill: players is 4; it must be an integer from 0 to room.maxPlayers, 3");
    expect(() => room.live.bots.fill(1.5, "wander")).toThrow(RangeError);
    expect(() => room.live.bots.fill(2, "pilot")).toThrow('room.bots.fill: the room declares no bot behaviour "pilot"');
    // @ts-expect-error a level above 0 needs a behaviour
    expect(() => room.live.bots.fill(2)).toThrow("no bot behaviour undefined");
  });

  it("stops at MAX_BOTS bots", async () => {
    const room = testRoom(arena([], 100), { settings: { rooms: { size: "extra-large" } } });
    await room.connect({ player: "alice" });
    await room.host.tick();
    expect(room.live.bots.size).toBe(MAX_BOTS);
  });

  it("caps a stored level at a lower maxPlayers rather than failing the wake", async () => {
    const old = createTestHost(arena([], 6));
    await old.createRoom({ id: "r", maxPlayers: 6 });
    await old.room("r").connect({ player: "alice" });
    await old.tick();
    await old.room("r").hibernate();
    const next = createTestHost(arena([], 6));
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", { ...old.storage.record("test", "r")!, maxPlayers: 3 });
    next.storage.writeBase("test", "r", base);
    for (const b of log) next.storage.append("test", "r", b);
    const room = next.room("r");
    await room.connect({ player: "alice" });
    await next.advance(PRESENCE_GRACE + 100);
    expect(room.live.maxPlayers).toBe(3);
    expect(room.live.bots.size).toBe(2);
  });

  it("logs a behaviour that fails as it starts once, then waits a presence grace before trying again", async () => {
    const room = testRoom(arena([], 4, ({ room: r }) => r.bots.fill(4, "broken")));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await room.connect({ player: "alice" });
      await room.host.tick(10);
      expect(errors).toHaveBeenCalledTimes(1);
      await room.host.advance(PRESENCE_GRACE);
      expect(errors).toHaveBeenCalledTimes(2);
      expect(room.live.bots.size).toBe(0);
    } finally {
      errors.mockRestore();
    }
  });

  it("holds seats for the people a handoff brings until they join", async () => {
    const log: string[] = [];
    const hall = defineRoom({ tickRate: 20,
      onJoin(_connection, { room }) {
        if (room.connections.size === 2) void room.handoff({ players: [...room.presence], to: { type: "match" } });
      },
    });
    // A room a handoff creates seats just the people it brings.
    const host = createTestHost(hall, { types: { match: arena(log, 0, ({ room: r }) => r.bots.fill(r.maxPlayers, "wander")) } });
    const ada = await host.room("hall").connect({ player: "ada" });
    // Bob's link is slow, so the new room ticks before he joins it.
    const bob = await host.room("hall").connect({ player: "bob", network: { rttMs: 1000 } });
    await host.advance(3000);
    const to = ada.handoffs[0]!;
    expect(bob.handoffs[0]!.room).toBe(to.room);
    await host.tick(2);
    const runtime = host.runtime(to.room)! as unknown as Room;
    expect(runtime.maxPlayers).toBe(2);
    expect(log).toEqual(["join ada", "join bob"]);
    await bob.handoffs[0]!.client!.close();
    await host.advance(PRESENCE_GRACE + 100);
    expect([...runtime.bots].map((b) => b.player)).toEqual(["bot:1"]);
  });
});
