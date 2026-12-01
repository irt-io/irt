import { decodeServer, encodeClient, FLAG_JSON, RECKON_BEHIND_PROTOCOL } from "@irtio/protocol";
import { createTestHost, RoomStoppedError, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, defineStepper, entity, json, type RoomEntity, type World } from "./index.js";

const Shared = entity("shared", { round: "u16", title: "string" });
const Hand = entity("hand", { cards: "json" });
const Token = entity("token", { owner: "string", x: "f32", blob: "bytes" });

function cardRoom(log: string[] = []) {
  return defineRoom({ tickRate: 20,
    schema: defineSchema({ state: Shared, private: Hand, entities: [Token] }),
    onCreate({ room }) {
      log.push("create");
      room.state.title = "table";
    },
    onWake(info) {
      log.push(`wake after ${info.elapsed} ms`);
    },
    onHibernate() {
      log.push("hibernate");
    },
    onJoin(conn, { room }) {
      if (![...room.entities.all(Token)].some((t) => t.owner === conn.player)) {
        room.entities.create(Token, { owner: conn.player, x: 1.5, blob: new Uint8Array([1, 2, 3]) });
      }
    },
    onMessage(msg, { room, connection: conn }) {
      const m = msg as { round?: number; cards?: number[]; patch?: number; boom?: boolean };
      if (m.boom) throw new Error("boom in onMessage");
      if (m.round !== undefined) room.state.round = m.round;
      if (m.cards) room.private(conn).cards = m.cards;
      if (m.patch !== undefined) [...room.entities.all(Token)][0]!.patch("blob", 1, new Uint8Array([m.patch]));
    },
  });
}

describe("hibernate and wake", () => {
  it("round-trips entities, shared state and private state", async () => {
    const log: string[] = [];
    const room = testRoom(cardRoom(log));
    const alice = await room.connect({ player: "alice" });
    alice.send({ round: 4, cards: [7, 8], patch: 9 });
    await room.host.tick();
    await alice.close();
    await room.hibernate();
    expect(room.status).toBe("hibernated");

    await room.host.advance(60_000);
    const back = await room.connect({ player: "alice" });
    expect(log).toEqual(["create", "hibernate", "wake after 60000 ms"]);
    expect(back.client.state.round).toBe(4);
    expect(back.client.state.title).toBe("table");
    expect(back.client.private.cards).toEqual([7, 8]);
    expect(back.view(Token)).toEqual([{ id: 2, kind: "token", owner: "alice", x: 1.5, blob: new Uint8Array([1, 9, 3]) }]);
  });

  it("hibernates 30 seconds after the last connection closes", async () => {
    const room = testRoom(cardRoom());
    const alice = await room.connect({ player: "alice" });
    await alice.close();
    await room.host.advance(29_000);
    expect(room.status).toBe("active");
    await room.host.advance(1_000);
    expect(room.status).toBe("hibernated");
  });

  it("closes connected clients with 4011 when it hibernates, and they don't reconnect by themselves", async () => {
    const room = testRoom(cardRoom());
    const alice = await room.connect({ player: "alice" });
    alice.send({ round: 2 });
    await room.host.tick();
    await room.hibernate();
    await room.host.advance(5000);
    expect(room.status).toBe("hibernated");
    expect(alice.events).toEqual(["close 4011"]);
    const back = await room.connect({ player: "alice" });
    expect(back.client.state.round).toBe(2);
    expect(back.client.generation).toBe(2);
  });

  it("closes clients with 4011 when the room asks to hibernate", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onMessage(_message, { room }) {
          room.hibernate();
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    alice.send("sleep");
    await room.host.tick();
    expect(room.status).toBe("hibernated");
    expect(alice.closedWith).toBe(4011);
  });

  it("drops the private state of a player gone for more than 24 hours", async () => {
    const room = testRoom(cardRoom());
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    alice.send({ cards: [1] });
    bob.send({ cards: [2] });
    await room.host.tick();
    await alice.close();
    await bob.close();
    await room.host.advance(31_000);
    expect(Object.keys(room.stored().private).sort()).toEqual(["alice", "bob"]);
    await room.host.advance(12 * 3600 * 1000);
    const bob2 = await room.connect({ player: "bob" });
    await bob2.close();
    await room.host.advance(13 * 3600 * 1000);
    await room.wake();
    expect(Object.keys(room.stored().private)).toEqual(["bob"]);
  });

  it("keeps private state for the room's privateRetention, or as long as the room with forever", async () => {
    for (const [privateRetention, kept] of [
      [7 * 24 * 3600 * 1000, ["alice"]],
      [3600 * 1000, []],
      ["forever", ["alice"]],
    ] as const) {
      const room = testRoom(defineRoom({ tickRate: 20, ...cardRoom(), privateRetention }));
      const alice = await room.connect({ player: "alice" });
      alice.send({ cards: [1] });
      await room.host.tick();
      await alice.close();
      await room.host.advance(31_000);
      await room.host.advance(6 * 24 * 3600 * 1000);
      await room.wake();
      expect(Object.keys(room.stored().private)).toEqual(kept);
    }
  });

  it("refuses a privateRetention that isn't a positive number of milliseconds or forever", () => {
    for (const privateRetention of [0, -1, Infinity, NaN, "7d"]) {
      expect(() => defineRoom({ tickRate: 20, privateRetention: privateRetention as number })).toThrow(/privateRetention is .*; it must be a positive number of milliseconds or "forever"/);
    }
  });

  it("stops a room whose state grows over the limit", async () => {
    const Blob = entity("blob", { data: "bytes" });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Blob] }),
        onMessage(_message, { room }) {
          for (let i = 0; i < 700; i++) room.entities.create(Blob, { data: new Uint8Array(48 * 1024) });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    alice.send("grow");
    await room.host.tick();
    await expect(room.host.advance(30_000)).rejects.toThrow(/:\nroom state is 32\.\d MB; the limit is 32 MB/);
  });

  it("keeps changes from the room state log when the room host crashes", async () => {
    const log: string[] = [];
    const room = testRoom(cardRoom(log));
    const alice = await room.connect({ player: "alice" });
    alice.send({ round: 5, cards: [1] });
    await room.host.tick();
    await room.host.crash();
    await alice.reconnected();
    expect(alice.client.state.round).toBe(5);
    expect(alice.client.private.cards).toEqual([1]);
    expect(alice.view(Token)).toHaveLength(1);
    expect(log).toHaveLength(2);
    expect(log[1]).toMatch(/^wake after [\d.]+ ms$/);
  });

  it("writes a full base every 30 seconds so the log stays short", async () => {
    const room = testRoom(cardRoom());
    const alice = await room.connect({ player: "alice" });
    alice.send({ round: 1 });
    await room.host.tick();
    expect(room.host.storage.load("test", "room").log.length).toBeGreaterThan(0);
    await room.host.advance(30_000);
    expect(room.host.storage.load("test", "room").log).toHaveLength(0);
    expect(room.stored().state.round).toBe(1);
  });
});

describe("migrations", () => {
  it("migrates room state written by an older build when the room wakes", async () => {
    const OldToken = entity("token", { owner: "string", x: "f32" });
    const v1 = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: entity("shared", { round: "u16" }), entities: [OldToken] }),
      onCreate({ room }) {
        room.state.round = 3;
        room.entities.create(OldToken, { owner: "alice", x: 2 });
      },
    });
    const NewToken = entity("token", { owner: "string", x: "f32", label: "string" });
    const v2 = defineRoom({ tickRate: 20,
      version: 2,
      migrations: {
        2: (data) => ({
          ...data,
          state: { rounds: data.state.round },
          entities: data.entities.map((e) => ({ ...e, values: { ...e.values, label: `${e.values.owner}'s` } })),
        }),
      },
      schema: defineSchema({ state: entity("shared", { rounds: "u16" }), entities: [NewToken] }),
    });
    const old = createTestHost(v1);
    await old.room("r").wake();
    await old.room("r").hibernate();

    const next = createTestHost(v2);
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", old.storage.record("test", "r")!);
    next.storage.writeBase("test", "r", base);
    for (const b of log) next.storage.append("test", "r", b);
    const room = next.room("r");
    await room.wake();
    expect(room.live.state.rounds).toBe(3);
    expect([...room.live.entities.all(NewToken)].map((t) => t.label)).toEqual(["alice's"]);
    expect(room.stored().version).toBe(2);
  });

  // The control server's schema check (crates/control/src/schema.rs) allows these changes
  // without a version bump and refuses the ones below.
  async function wakeOn(v1: ReturnType<typeof defineRoom>, v2: ReturnType<typeof defineRoom>) {
    const old = createTestHost(v1);
    await old.room("r").wake();
    await old.room("r").hibernate();
    const next = createTestHost(v2);
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", old.storage.record("test", "r")!);
    next.storage.writeBase("test", "r", base);
    for (const b of log) next.storage.append("test", "r", b);
    return next.room("r");
  }

  it("keeps a stored null when a json field gains an initial value, and gives one to a field the room state lacks", async () => {
    const v1 = defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", { piles: json<number[]>() }) }) });
    const v2 = defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", { piles: json<number[]>([]), names: json<string[]>(["x"]) }) }) });
    const room = await wakeOn(v1, v2);
    await room.wake();
    expect(room.live.state.piles).toBeNull();
    expect(room.live.state.names).toEqual(["x"]);
  });

  it("wakes room state without a migration when fields and kinds were added or types widened", async () => {
    const OldToken = entity("token", { x: "f32", hp: "u8" }, { writable: ["x"] });
    const v1 = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: entity("shared", { round: "u8" }), entities: [OldToken] }),
      onCreate({ room }) {
        room.state.round = 3;
        room.entities.create(OldToken, { x: 1.5, hp: 200 }, { owner: "alice" });
      },
    });
    const NewToken = entity("token", { x: "f64", hp: "u16", label: "string" }, { writable: ["x", "label"] });
    const Wall = entity("wall", { open: "bool" });
    const v2 = defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("state", { round: "u16", title: "string" }), entities: [Wall, NewToken] }) });
    const room = await wakeOn(v1, v2);
    await room.wake();
    expect(room.live.state.round).toBe(3);
    expect(room.live.state.title).toBe("");
    expect([...room.live.entities.all(NewToken)].map((t) => [t.x, t.hp, t.label, room.live.entities.ownerOf(t)])).toEqual([[1.5, 200, "", "alice"]]);
  });

  for (const [what, v2, error] of [
    ["a removed field", defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", {}) }) }), /shared has no field "round"/],
    ["a changed type", defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", { round: "string" }) }) }), /shared\.round must be a string/],
    ["a narrowed type", defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", { round: "i8" }) }) }), /shared\.round is 200; i8 holds/],
  ] as const) {
    it(`stops a room woken without a migration after ${what}`, async () => {
      const v1 = defineRoom({ tickRate: 20,
        schema: defineSchema({ state: entity("shared", { round: "u8" }) }),
        onCreate({ room }) {
          room.state.round = 200;
        },
      });
      const room = await wakeOn(v1, v2);
      await expect(room.wake()).rejects.toThrow(error);
    });
  }

  it("stops a room woken without a migration after a removed kind or a kind made hidden", async () => {
    const Token = entity("token", { x: "f32" }, { writable: ["x"] });
    const v1 = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Token] }),
      onCreate({ room }) {
        room.entities.create(Token, { x: 1 }, { owner: "alice" });
      },
    });
    const removed = await wakeOn(v1, defineRoom({ tickRate: 20, schema: defineSchema({}) }));
    await expect(removed.wake()).rejects.toThrow(/entities of kind token, which this build doesn't declare/);
    const unownable = await wakeOn(v1, defineRoom({ tickRate: 20, schema: defineSchema({ entities: [entity("token", { x: "f32" }, { hidden: true })] }) }));
    await expect(unownable.wake()).rejects.toThrow(/token is hidden/);
  });

  it("stops the room with an explicit reason when a migration is missing", async () => {
    const v1 = defineRoom({ tickRate: 20, schema: defineSchema({ state: entity("shared", { a: "u8" }) }) });
    const v3 = defineRoom({ tickRate: 20, version: 3, migrations: { 2: (d) => d }, schema: defineSchema({ state: entity("shared", { a: "u8" }) }) });
    const old = createTestHost(v1);
    await old.room("r").wake();
    await old.room("r").hibernate();
    const next = createTestHost(v3);
    next.storage.writeBase("test", "r", old.storage.load("test", "r").base);
    await expect(next.room("r").wake()).rejects.toThrow(/version 2 and this build has no migration to version 3/);
  });
});

describe("failures", () => {
  it("logs a throwing onMessage, drops the message and keeps the room running", async () => {
    const room = testRoom(cardRoom());
    const a = await room.connect({ player: "alice" });
    a.send({ boom: true });
    a.send({ round: 6 });
    await room.host.tick();
    expect(room.status).toBe("active");
    expect(a.client.state.round).toBe(6);
  });

  it("closes a connection with 4006 for a message to listed players, which only native rooms take", async () => {
    const got: unknown[] = [];
    const room = testRoom(defineRoom({ tickRate: 20, onMessage: (msg) => void got.push(msg) }));
    const alice = await room.connect({ player: "alice" });
    alice.send("hi", { to: ["alice"] });
    await room.host.tick();
    expect(alice.closedWith).toBe(4006);
    expect(got).toEqual([]);
  });

  it("closes only the joining connection with 4006 when onJoin throws", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn) {
          if (conn.player === "mallory") throw new Error("not welcome");
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await expect(room.connect({ player: "mallory" })).rejects.toThrow(/kicked/);
    expect(room.clients[1]!.closedWith).toBe(4006);
    await room.host.tick();
    expect(alice.client.readyState).toBe("open");
    expect(room.live.connections.size).toBe(1);
  });

  it("stops only the room whose tick threw", async () => {
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ state: Shared }),
        onMessage(_message, { room }) {
          room.state.round = 1;
        },
        onTick({ room }) {
          if (room.state.round === 1) throw new Error("boom in onTick");
        },
      }),
    );
    const a = await host.room("a").connect({ player: "alice" });
    const b = await host.room("b").connect({ player: "bob" });
    a.send("go");
    const err = await host.tick().catch((e) => e);
    expect(err).toBeInstanceOf(RoomStoppedError);
    expect(String(err.message)).toMatch(/Room test\/a stopped at tick \d+:\nError: boom in onTick/);
    expect(host.room("a").status).toBe("stopped");
    expect(a.closedWith).toBe(4007);
    await host.tick();
    expect(host.room("b").status).toBe("active");
    expect(b.client.readyState).toBe("open");
  });

  it("stops a room whose tick throws", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onTick({ room }) {
          if (room.tick === 3) throw new Error("tick 3 failed");
        },
      }),
    );
    await room.wake();
    await expect(room.host.tick(5)).rejects.toThrow(/stopped at tick 3[\s\S]*tick 3 failed/);
  });
});

describe("tick scheduler", () => {
  it("runs ticks at the tick rate with a fixed timestep", async () => {
    const dts: number[] = [];
    const room = testRoom(defineRoom({ tickRate: 30, onTick: ({ dt }) => void dts.push(dt) }));
    await room.wake();
    await room.host.advance(1000);
    expect(dts).toHaveLength(30);
    expect(new Set(dts)).toEqual(new Set([1 / 30]));
  });

  it("staggers the ticks of rooms in one room host", async () => {
    const at: Record<string, number[]> = { a: [], b: [] };
    const host = createTestHost(defineRoom({ tickRate: 10, onTick: ({ room: r }) => void at[r.id]!.push(host.clock.now()) }));
    await host.room("a").wake();
    await host.room("b").wake();
    await host.advance(1000);
    expect(at.a).toHaveLength(10);
    expect(at.b).toHaveLength(10);
    expect(at.a![0]).not.toBe(at.b![0]);
  });

  it("caps catch-up after a stall and stops ticking on hibernate", async () => {
    let ticks = 0;
    const room = testRoom(
      defineRoom({
        tickRate: 10,
        onTick: () => {
          ticks++;
        },
      }),
    );
    await room.wake();
    await room.host.advance(250);
    const before = ticks;
    room.host.clock.jump(2000);
    await room.host.advance(0);
    expect(ticks - before).toBeLessThanOrEqual(4 + 1);
    await room.hibernate();
    const frozen = ticks;
    await room.host.advance(5000);
    expect(ticks).toBe(frozen);
  });
});

describe("prediction inputs", () => {
  const Body = entity("body", { owner: "string", x: "f32" });
  const stepper = defineStepper({
    parseInput(raw) {
      if (typeof raw !== "number") throw new TypeError("input is a number");
      return raw;
    },
    step(world, inputs, dt) {
      for (const b of world.all(Body)) {
        const dx = inputs.get(b.owner);
        if (dx !== undefined) b.x += dx * 10 * dt;
      }
    },
  });

  it("applies each input at the tick it names and drops late and far-ahead ones", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onJoin(conn, { room }) {
          room.entities.create(Body, { owner: conn.player });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const t = room.live.tick;
    const input = (seq: number, tick: number) => ({ seq, tick, view: Math.max(0, tick - 2), reckon: 0, payload: new TextEncoder().encode("1") });
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, t), input(2, t + 2), input(3, t + 40)] }), true);
    const xs: number[] = [];
    for (let i = 0; i < 4; i++) {
      await room.host.tick();
      xs.push([...room.live.entities.all(Body)][0]!.x);
    }
    expect(xs).toEqual([0, 0.5, 0.5, 0.5]);
  });

  it("acknowledges an input dropped as too far ahead only once the inputs queued before it are applied", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onJoin(conn, { room }) {
          room.entities.create(Body, { owner: conn.player });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const acks: { tick: number; seq: number }[] = [];
    const transport = (alice.client as unknown as { transport: { onmessage: (data: Uint8Array) => void } }).transport;
    const deliver = transport.onmessage;
    transport.onmessage = (data) => {
      const m = decodeServer(data);
      if (m.type === "ack") acks.push({ tick: m.tick, seq: m.seq });
      deliver(data);
    };
    const t = room.live.tick;
    const input = (seq: number, tick: number) => ({ seq, tick, view: Math.max(0, tick - 2), reckon: 0, payload: new TextEncoder().encode("1") });
    // As a client sends after the room host stalled: its newest input is past the 32 ticks the
    // room holds. An ack covers every input before it, so acking it at once would tell the
    // client the two still queued were done with.
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, t + 1), input(2, t + 2), input(3, t + 40)] }), true);
    await room.host.tick(3);
    expect(acks).toEqual([
      { tick: t + 1, seq: 1 },
      { tick: t + 2, seq: 3 },
    ]);
  });

  it("applies an input a newer one overtook while its tick is still to run, and ignores repeats", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onJoin(conn, { room }) {
          room.entities.create(Body, { owner: conn.player });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const t = room.live.tick;
    const input = (seq: number, tick: number, dx: number) => ({ seq, tick, view: Math.max(0, tick - 2), reckon: 0, payload: new TextEncoder().encode(String(dx)) });
    // Seq 2 arrives first, then seq 1, which it overtook, then seq 2 again with a different input.
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(2, t + 2, 1)] }), true);
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, t + 1, 1)] }), true);
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(2, t + 2, -1)] }), true);
    await room.host.tick(3);
    expect([...room.live.entities.all(Body)][0]!.x).toBe(1);
  });

  it("sets each connection's view tick from its input, at most MAX_REWIND_MS behind", async () => {
    const views: number[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onTick({ room }) {
          for (const c of room.connections.values()) views.push(room.tick - c.viewTick);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(30);
    const t = room.live.tick;
    const input = (seq: number, tick: number, view: number) => ({ seq, tick, view, reckon: 0, payload: new TextEncoder().encode("0") });
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, t + 1, t - 2), input(2, t + 2, 0)] }), true);
    await room.host.tick(2);
    expect(views.slice(-2)).toEqual([3, Math.ceil(1 * 20)]);
  });

  it("carries an input's view tick and reckon fraction to 1/256 of a tick", async () => {
    const seen: { view: number; reckon: number }[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onTick({ room }) {
          for (const c of room.connections.values()) seen.push({ view: room.tick - c.viewTick, reckon: room.tick - c.reckonTick });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(10);
    const t = room.live.tick;
    const input = (seq: number, tick: number, view: number, reckon: number) => ({ seq, tick, view, reckon, payload: new TextEncoder().encode("0") });
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, t + 1, t - 2.75, 0.25), input(2, t + 2, t - 1 + 255 / 256, 255 / 256)] }), true);
    await room.host.tick(2);
    // Past the tick two before the input's, where the client draws reckoned entities.
    expect(seen.slice(-2)).toEqual([
      { view: 3.75, reckon: 1.75 },
      { view: 3 - 255 / 256, reckon: 1 + 1 / 256 },
    ]);
  });

  it("reads a protocol 8 input's reckon fraction from the tick before the input's", async () => {
    const seen: number[] = [];
    const schema = defineSchema({ entities: [Body] });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        stepper,
        onTick({ room }) {
          for (const c of room.connections.values()) seen.push(room.tick - c.reckonTick);
        },
      }),
    );
    await room.wake();
    const handle = room.host.parent.accept({ send: () => {}, close: () => {} });
    handle.message(encodeClient({ type: "hello", version: RECKON_BEHIND_PROTOCOL - 1, project: room.host.project, room: room.id, token: room.host.parent.token(room.host.project, "alice"), schemaHash: schema.hash }));
    await room.host.tick(10);
    const t = room.live.tick;
    handle.message(encodeClient({ type: "input", inputs: [{ seq: 1, tick: t + 1, view: t - 1, reckon: 0.25, payload: new TextEncoder().encode("0") }] }));
    await room.host.tick(2);
    expect(seen).toContain(0.75);
  });

  it("carries a typed input's view tick and reckon fraction to the connection", async () => {
    const Move = entity("input", { dx: "f32" });
    const seen: { view: number; reckon: number }[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body], input: Move }),
        stepper: defineStepper<{ dx: number }>({ step() {} }),
        onTick({ room }) {
          for (const c of room.connections.values()) if (c.input) seen.push({ view: room.tick - c.viewTick, reckon: room.tick - c.reckonTick });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(10);
    const t = room.live.tick;
    const inputs = [
      { seq: 1, tick: t + 1, view: t - 2.75, reckon: 0.25, values: [0] },
      { seq: 2, tick: t + 2, view: t - 1 + 255 / 256, reckon: 255 / 256, values: [0] },
    ];
    alice.client.sendRaw(encodeClient({ type: "typedInput", inputs }, Move), true);
    await room.host.tick(2);
    expect(seen).toEqual([
      { view: 3.75, reckon: 1.75 },
      { view: 3 - 255 / 256, reckon: 1 + 1 / 256 },
    ]);
  });

  it("gives a message the view tick it was sent at, clamped, and leaves the connection's alone", async () => {
    const got: { viewTick: number; connection: number }[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onMessage(_message, { connection: conn, ...info }) {
          got.push({ viewTick: info.viewTick, connection: conn.viewTick });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(30);
    const t = room.live.tick;
    const joined = [...room.live.connections.values()][0]!.viewTick;
    const payload = new TextEncoder().encode("{}");
    for (const view of [t - 1.5, 0, t + 3, undefined]) {
      alice.client.sendRaw(encodeClient({ type: view === undefined ? "message" : "unreliable", flags: FLAG_JSON, view, payload }), false);
    }
    await room.host.tick(0);
    expect(got).toEqual([
      { viewTick: t - 1.5, connection: joined },
      { viewTick: t - Math.ceil(1 * 20), connection: joined },
      { viewTick: t, connection: joined },
      { viewTick: t, connection: joined },
    ]);
  });
});

describe("room data", () => {
  const def = defineRoom({ tickRate: 20,
    schema: defineSchema({ entities: [Token] }),
    data: () => ({ byOwner: new Map<string, RoomEntity<typeof Token>>(), wakes: 0 }),
    onCreate({ room }) {
      room.entities.create(Token, { owner: room.id });
      for (const t of room.entities.all(Token)) room.data.byOwner.set(t.owner, t);
    },
    onWake(_wake, { room }) {
      room.data.wakes++;
      for (const t of room.entities.all(Token)) room.data.byOwner.set(t.owner, t);
    },
  });

  it("is per room and starts again from data() on wake", async () => {
    const host = createTestHost(def);
    await host.room("a").wake();
    await host.room("b").wake();
    const a = host.room("a").live;
    expect([...a.data.byOwner.keys()]).toEqual(["a"]);
    expect([...host.room("b").live.data.byOwner.keys()]).toEqual(["b"]);

    await host.room("a").hibernate();
    await host.room("a").wake();
    const woken = host.room("a").live;
    expect(woken.data).not.toBe(a.data);
    expect(woken.data.wakes).toBe(1);
    expect(woken.data.byOwner.get("a")).toBe([...woken.entities.all(Token)][0]);
  });

  it("is an empty object without data()", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    await room.wake();
    expect(room.live.data).toEqual({});
  });
});

describe("stepper state", () => {
  for (const [what, saved] of [
    ["bytes", new Uint8Array([1, 2, 250])],
    ["JSON", { bodies: [1, 2] }],
  ] as const) {
    it(`gives load the ${what} save returned, across hibernation`, async () => {
      const loaded: unknown[] = [];
      const room = testRoom(
        defineRoom({ tickRate: 20,
          stepper: defineStepper({ step() {}, save: () => saved, load: (s) => loaded.push(s) }),
        }),
      );
      await room.connect();
      await room.hibernate();
      expect(room.stored().stepper).toEqual(saved);
      await room.wake();
      expect(loaded).toEqual([saved]);
    });
  }

  it("releases only the world of the room that hibernates", async () => {
    const released: World[] = [];
    const host = createTestHost(defineRoom({ tickRate: 20, stepper: defineStepper({ step() {}, release: (world) => released.push(world) }) }));
    await host.room("a").wake();
    await host.room("b").wake();
    const a = host.room("a").live.entities;
    await host.room("a").hibernate();
    expect(released).toEqual([a]);
  });

  it("saves and loads each room's caches with that room's world", async () => {
    const caches = new WeakMap<World, { steps: number }>();
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        stepper: defineStepper({
          step(world) {
            let cache = caches.get(world);
            if (!cache) caches.set(world, (cache = { steps: 0 }));
            cache.steps++;
          },
          save: (world) => caches.get(world),
          load(saved, world) {
            if (saved) caches.set(world, saved as { steps: number });
          },
        }),
      }),
    );
    await host.room("a").connect();
    await host.room("b").connect();
    await host.tick(3);
    const a = caches.get(host.room("a").live.entities)!.steps;
    await host.room("a").hibernate();
    await host.tick(2);
    const b = caches.get(host.room("b").live.entities)!.steps;
    await host.room("b").hibernate();
    expect(b).toBeGreaterThan(a);
    expect(host.room("a").stored().stepper).toEqual({ steps: a });
    expect(host.room("b").stored().stepper).toEqual({ steps: b });

    await host.room("a").wake();
    await host.room("b").wake();
    await host.tick();
    expect(caches.get(host.room("a").live.entities)).toEqual({ steps: a + 1 });
    expect(caches.get(host.room("b").live.entities)).toEqual({ steps: b + 1 });
  });
});
