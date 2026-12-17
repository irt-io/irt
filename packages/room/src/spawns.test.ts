import { decodePart, decodeServer, encodeClient, encodeSpawn, FIRST_PROVISIONAL_ID, type Op, PART_DEFLATE, readOp, Reader } from "@irtio/protocol";
import { type TestRoom, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, defineStepper, entity, MAX_ENTITY_ID } from "./index.js";

const Player = entity("player", { owner: "string", bombs: "u8" });
const Bomb = entity("bomb", { by: "string", at: "u32" });
const Flash = entity("flash", { n: "u8" });
const Secret = entity("secret", { n: "u8" }, { hidden: true });
const schema = defineSchema({ entities: [Player, Bomb, Flash, Secret] });

/** What the step does with an input: drop this many bombs and flashes, and whether onTick deletes the bombs. */
type Drop = { bombs?: number; flashes?: number };

let removeInTick = false;
const dropping = defineStepper<Drop>({
  step(world, inputs, _dt, tick) {
    for (const [player, input] of inputs) {
      for (let i = 0; i < (input.bombs ?? 0); i++) world.create(Bomb, { by: player, at: tick }, { by: player });
      for (let i = 0; i < (input.flashes ?? 0); i++) world.create(Flash, { n: i }, { by: player });
    }
  },
});
const bombRoom = defineRoom({
  tickRate: 20,
  schema,
  stepper: dropping,
  onJoin: (c, { room }) => void room.entities.create(Player, { owner: c.player }),
  onTick({ room }) {
    if (removeInTick) for (const b of room.entities.all(Bomb)) room.entities.delete(b);
  },
});

/** A connection that speaks `version`, sends raw inputs, and keeps the state ops it gets. */
async function rawClient(room: TestRoom<any, any, any>, player: string, version: number) {
  const ops: Op[] = [];
  const kinds = new Map<number, number>();
  const handle = room.host.parent.accept({
    send: (d) => {
      const m = decodeServer(d);
      if (m.type !== "state") return;
      expect(m.part[0]! & PART_DEFLATE).toBe(0);
      for (const op of decodePart(m.part, schema, (id) => kinds.get(id)).ops) {
        if (op.op === "enter") kinds.set(op.id, op.kind);
        ops.push(op);
      }
    },
    close: () => {},
  });
  const token = room.host.parent.token(room.host.project, player);
  handle.message(encodeClient({ type: "hello", version, project: room.host.project, room: room.id, token, schemaHash: schema.hash }));
  await room.host.tick(2);
  let seq = 0;
  return {
    ops,
    spawns: () => ops.filter((o) => o.op === "spawn"),
    /** Sends `input` for the room's next tick, and returns its sequence number. */
    send(input: Drop): number {
      const tick = room.live.tick + 1;
      handle.message(encodeClient({ type: "input", inputs: [{ seq: ++seq, tick, view: tick - 1, reckon: 0, payload: new TextEncoder().encode(JSON.stringify(input)) }] }));
      return seq;
    },
  };
}

describe("a step's creations", () => {
  it("send a spawn op to the connection whose input made them, numbered per kind", async () => {
    removeInTick = false;
    const room = testRoom(bombRoom);
    const alice = await rawClient(room, "alice", 10);
    const bob = await rawClient(room, "bob", 10);
    const seq = alice.send({ bombs: 2, flashes: 1 });
    await room.host.tick(1);
    const bombs = [...room.live.entities.all(Bomb)].map((b) => b.id);
    const flash = [...room.live.entities.all(Flash)][0]!.id;
    const bombIndex = schema.indexOf(Bomb);
    const flashIndex = schema.indexOf(Flash);
    expect(alice.spawns()).toEqual([
      { op: "spawn", id: bombs[0], seq, kind: bombIndex, n: 0 },
      { op: "spawn", id: bombs[1], seq, kind: bombIndex, n: 1 },
      { op: "spawn", id: flash, seq, kind: flashIndex, n: 0 },
    ]);
    expect(bob.spawns()).toEqual([]);
  });

  it("send none for an entity deleted before the flush", async () => {
    const room = testRoom(bombRoom);
    const bob = await rawClient(room, "bob", 10);
    removeInTick = true;
    bob.send({ bombs: 1 });
    await room.host.tick(1);
    removeInTick = false;
    expect(bob.spawns()).toEqual([]);
  });

  it("refuse no by, a by with no input, an id and a hidden kind, and more than 64 by one input", async () => {
    const errors: string[] = [];
    const tryIt = (f: () => void) => {
      try {
        f();
      } catch (e) {
        errors.push((e as Error).message);
      }
    };
    const strict = defineStepper<Drop>({
      step(world, inputs) {
        if (!inputs.has("alice")) return;
        tryIt(() => world.create(Flash, {}, {} as { by: string }));
        tryIt(() => world.create(Flash, {}, { by: "bob" }));
        tryIt(() => world.create(Flash, {}, { by: "alice", id: 9 } as { by: string }));
        tryIt(() => world.create(Secret, {}, { by: "alice" }));
        for (let i = 0; i < 65; i++) tryIt(() => world.create(Flash, {}, { by: "alice" }));
      },
    });
    const room = testRoom(defineRoom({ tickRate: 20, schema, stepper: strict }));
    const alice = await rawClient(room, "alice", 10);
    alice.send({});
    await room.host.tick(1);
    expect(errors).toEqual([
      expect.stringContaining("by must be the player whose input made it, one of the step's inputs, and it's missing"),
      expect.stringContaining('"bob" has no input this tick'),
      expect.stringContaining("id can't be given"),
      expect.stringContaining("secret is hidden"),
      expect.stringContaining('"alice"\'s input already made 64 entities this step'),
    ]);
    expect([...room.live.entities.all(Flash)]).toHaveLength(64);
    expect(alice.spawns().map((s) => (s as { n: number }).n)).toEqual([...Array(64).keys()]);
  });

  it("refuse by outside a step", async () => {
    const room = testRoom(bombRoom);
    await room.connect({ player: "alice" });
    expect(() => room.live.entities.create(Flash, {}, { by: "alice" })).toThrow(/by is for a stepper's step/);
  });
});

describe("entity IDs", () => {
  it("are kept from FIRST_PROVISIONAL_ID up for predicted spawns", async () => {
    expect(MAX_ENTITY_ID).toBe(FIRST_PROVISIONAL_ID - 1);
    const room = testRoom(bombRoom);
    await room.connect({ player: "alice" });
    const entities = room.live.entities;
    expect(() => entities.create(Flash, {}, { id: FIRST_PROVISIONAL_ID })).toThrow(/kept for clients' predicted spawns/);
    expect(entities.create(Flash, {}, { id: MAX_ENTITY_ID }).id).toBe(MAX_ENTITY_ID);
    // Automatic IDs stop below the range.
    expect(() => entities.create(Flash)).toThrow(/used every automatic ID up to/);
  });
});

describe("the spawn op", () => {
  it("round-trips", () => {
    const op = encodeSpawn(70_000, 300, 3, 63);
    expect(op.length).toBeLessThanOrEqual(8);
    expect(readOp(new Reader(op), schema, () => undefined)).toEqual({ op: "spawn", id: 70_000, seq: 300, kind: 3, n: 63 });
  });
});
