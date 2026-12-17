import { defineRoom, SHARED_ID as ROOM_SHARED_ID } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { defineSchema, defineStepper, entity, FIRST_PROVISIONAL_ID, type Misprediction, type Prediction, type RoomClient, SHARED_ID, type SpawnResolved } from "./index.js";

const Player = entity("player", { owner: "string", bombs: "u8" });
const Bomb = entity("bomb", { cell: "u8" });
const Shot = entity("shot", { x: "f32" });
const Spark = entity("spark", { n: "u8" });
const Secret = entity("secret", { n: "u8" }, { hidden: true });
const schema = defineSchema({ entities: [Player, Bomb, Shot, Spark, Secret] });

/** Input bits: drop a bomb, fire a shot, fire two shots around a bomb, delete the first bomb. */
const DROP = 1;
const SHOOT = 2;
const VOLLEY = 4;
const KICK = 8;

/** How the room's step differs from the client's, to make the prediction wrong. */
const room = { refusesBombs: false, sparks: false, keepsBombs: false, ownsShots: false };
/** Errors the client's step caught, and whether it tries what create refuses. */
const caught: string[] = [];
let misuse = false;

const stepper = defineStepper<number>({
  step(world, inputs, dt) {
    const onRoom = world.live === undefined;
    for (const p of world.all(Player)) {
      const i = inputs.get(p.owner) ?? 0;
      const by = p.owner;
      if (i & DROP && p.bombs > 0 && !(onRoom && room.refusesBombs)) {
        world.create(Bomb, { cell: p.bombs }, { by });
        p.bombs--;
      }
      if (i & SHOOT) world.create(Shot, { x: 0 }, { by, ...(room.ownsShots && { owner: by }) });
      if (i & VOLLEY) {
        world.create(Shot, { x: 0 }, { by });
        if (!(onRoom && room.refusesBombs)) world.create(Bomb, { cell: 9 }, { by });
        world.create(Shot, { x: 1 }, { by });
      }
      if (i & SHOOT && onRoom && room.sparks) world.create(Spark, { n: 1 }, { by });
      if (i & KICK && !(onRoom && room.keepsBombs)) {
        const first = [...world.all(Bomb)][0];
        if (first) world.delete(first);
      }
      if (misuse && !onRoom && i) {
        const tryIt = (f: () => void) => {
          try {
            f();
          } catch (e) {
            caught.push((e as Error).message);
          }
        };
        tryIt(() => world.create(Spark, {}, {} as { by: string }));
        tryIt(() => world.create(Spark, {}, { by: "bob" }));
        tryIt(() => world.create(Spark, {}, { by, id: 5 } as { by: string }));
        tryIt(() => world.create(Secret, {}, { by }));
        for (let n = 0; n < 65; n++) tryIt(() => world.create(Spark, { n }, { by }));
      }
    }
    for (const s of world.all(Shot)) s.x += 10 * dt;
  },
});

const bombRoom = (interest = false) =>
  defineRoom({
    tickRate: 20,
    schema,
    stepper,
    onCreate: ({ room: r }) => void r.entities.create(Bomb, { cell: 0 }),
    onJoin: (c, { room: r }) => void r.entities.create(Player, { owner: c.player, bombs: 3 }),
    ...(interest && {
      interest: {
        keysOf: (e: { kind: unknown }) => (e.kind === Shot ? ["shots"] : ["all"]),
        subscriptionsOf: () => ["all"],
      },
    }),
  });

const mine = (c: RoomClient<any, any, any>) => [...c.entities.all(Player)].find((p) => p.owner === c.player);

function reset(): void {
  Object.assign(room, { refusesBombs: false, sparks: false, keepsBombs: false, ownsShots: false });
  caught.length = 0;
  misuse = false;
}

/** A client predicting with inputs from `queue`, idle once it runs out, and what its prediction reports. */
async function start(opts: { rttMs?: number; interest?: boolean; idle?: boolean; loss?: () => boolean } = {}) {
  reset();
  const r = testRoom(bombRoom(opts.interest));
  const alice = await r.connect({
    player: "alice",
    network: { rttMs: opts.rttMs ?? 0, loss: opts.loss ? 0.5 : 0 },
    random: opts.loss ? () => (opts.loss!() ? 0 : 0.9) : undefined,
  });
  const queue: number[] = [];
  const p: Prediction<number> = alice.predict(stepper, { find: mine, sample: () => queue.shift() ?? 0, idle: opts.idle ? (i) => i === 0 : undefined });
  const resolved: SpawnResolved[] = [];
  const wrong: Misprediction[] = [];
  p.onSpawnResolved((x) => resolved.push(x));
  p.addEventListener("mispredict", (e) => wrong.push(e.detail));
  await r.host.tick(5);
  return { r, alice, p, queue, resolved, wrong };
}

/** Ticks until the input queued has been sampled. */
async function sampled(t: { r: { host: { tick(n?: number): Promise<void> } }; queue: number[] }): Promise<void> {
  while (t.queue.length > 0) await t.r.host.tick(1);
}

const provisional = (id: number) => id >= FIRST_PROVISIONAL_ID;

describe("predicted spawns", () => {
  it("appear the tick the input is sampled and swap for the room's entity when its state arrives", async () => {
    const t = await start();
    t.queue.push(DROP);
    await sampled(t);
    const bombs = [...t.p.all(Bomb)];
    expect(bombs.map((b) => b.cell)).toEqual([0, 3]);
    const spawn = bombs[1]!;
    expect(provisional(spawn.id)).toBe(true);
    expect(t.p.get(spawn.id)).toBe(spawn);
    expect(t.alice.client.entities.get(spawn.id)).toBeUndefined();
    expect(t.p.settled).toBe(false);
    await t.r.host.tick(5);
    const roomBomb = [...t.r.live.entities.all(Bomb)][1]!;
    expect(t.resolved).toEqual([{ predicted: spawn.id, id: roomBomb.id, entity: t.alice.client.entities.get(roomBomb.id) }]);
    expect(t.resolved[0]!.entity).toBeDefined();
    expect([...t.p.all(Bomb)].map((b) => b.id)).toEqual([...t.r.live.entities.all(Bomb)].map((b) => b.id));
    expect(t.p.get(spawn.id)).toBeUndefined();
    expect(t.p.mispredictions).toBe(0);
    expect(t.wrong).toEqual([]);
  });

  it("keep their provisional ID and object through replays at 150 ms", async () => {
    const t = await start({ rttMs: 150 });
    t.queue.push(DROP);
    await sampled(t);
    const spawn = [...t.p.all(Bomb)][1]!;
    let ticks = 0;
    while (t.resolved.length === 0) {
      expect([...t.p.all(Bomb)][1]).toBe(spawn);
      await t.r.host.tick(1);
      ticks++;
    }
    // Several state updates, and so replays, came before the one that resolved it.
    expect(ticks).toBeGreaterThan(2);
    expect(t.resolved[0]!.predicted).toBe(spawn.id);
    expect(t.resolved[0]!.id).toBeLessThan(FIRST_PROVISIONAL_ID);
    expect(t.p.mispredictions).toBe(0);
  });

  it("drop at once when a replay doesn't make them again, as a misprediction", async () => {
    const t = await start({ rttMs: 150 });
    t.queue.push(DROP);
    await sampled(t);
    const spawn = [...t.p.all(Bomb)][1]!;
    // The room takes the player's bombs before it runs the input; the next update replays the step without them.
    for (const p of t.r.live.entities.all(Player)) p.bombs = 0;
    await t.r.host.tick(10);
    expect(t.resolved).toEqual([{ predicted: spawn.id, id: undefined, entity: undefined }]);
    expect(t.wrong.flatMap((w) => w.entities)).toEqual([spawn.id]);
    expect([...t.p.all(Bomb)]).toHaveLength(1);
  });

  it("retire unmatched at the ack when the room's step didn't make them", async () => {
    const t = await start();
    room.refusesBombs = true;
    t.queue.push(DROP);
    await sampled(t);
    const spawn = [...t.p.all(Bomb)][1]!;
    await t.r.host.tick(5);
    expect(t.resolved).toEqual([{ predicted: spawn.id, id: undefined, entity: undefined }]);
    const w = t.wrong.find((x) => x.entities.length > 0)!;
    expect(w.entities).toEqual([spawn.id]);
    expect([...t.p.all(Bomb)]).toHaveLength(1);
    expect(t.p.drift.rate).toBeGreaterThan(0);
  });

  it("list an entity the room made from the input that the prediction didn't", async () => {
    const t = await start();
    room.sparks = true;
    t.queue.push(SHOOT);
    await sampled(t);
    await t.r.host.tick(5);
    const spark = [...t.r.live.entities.all(Spark)][0]!;
    expect(t.wrong.flatMap((w) => w.entities)).toEqual([spark.id]);
    expect(t.wrong.every((w) => w.fields.length === 0)).toBe(true);
    expect(t.p.mispredictions).toBe(1);
  });

  it("match by kind and number, though the room refuses one of another kind between", async () => {
    const t = await start();
    room.refusesBombs = true;
    t.queue.push(VOLLEY);
    await sampled(t);
    const [s0, s1] = [...t.p.all(Shot)];
    const bomb = [...t.p.all(Bomb)][1]!;
    await t.r.host.tick(5);
    const shots = [...t.r.live.entities.all(Shot)].map((s) => s.id);
    expect(t.resolved.filter((r) => r.id !== undefined).map((r) => [r.predicted, r.id])).toEqual([
      [s0!.id, shots[0]],
      [s1!.id, shots[1]],
    ]);
    expect(t.wrong.flatMap((w) => w.entities)).toEqual([bomb.id]);
  });

  it("refuse what the room refuses, on the client too", async () => {
    const t = await start();
    misuse = true;
    t.queue.push(SHOOT);
    await sampled(t);
    expect(caught.slice(0, 5)).toEqual([
      expect.stringContaining("by must be the player whose input made it, one of the step's inputs, and it's missing"),
      expect.stringContaining('"bob" has no input this tick'),
      expect.stringContaining("id can't be given"),
      expect.stringContaining("secret is hidden"),
      expect.stringContaining('"alice"\'s input already made 64 entities this step'),
    ]);
    expect([...t.p.all(Spark)]).toHaveLength(63);
  });

  it("retire with no ID and no misprediction on a reconnect, and the room's entity arrives whole", async () => {
    const t = await start({ rttMs: 150 });
    t.queue.push(DROP);
    await sampled(t);
    const spawn = [...t.p.all(Bomb)][1]!;
    t.alice.drop();
    expect(t.resolved).toEqual([]);
    await t.r.host.tick(60);
    expect(t.resolved).toEqual([{ predicted: spawn.id, id: undefined, entity: undefined }]);
    expect(t.wrong).toEqual([]);
    // The drop was lost with the connection, so the room made none.
    expect([...t.alice.client.entities.all(Bomb)].map((b) => b.id)).toEqual([...t.r.live.entities.all(Bomb)].map((b) => b.id));
    expect([...t.p.all(Bomb)].every((b) => !provisional(b.id))).toBe(true);
  });

  it("retire unmatched when the input that made them was lost", async () => {
    let lose = false;
    const t = await start({ rttMs: 40, idle: true, loss: () => lose });
    lose = true;
    t.queue.push(DROP);
    await sampled(t);
    const spawn = [...t.p.all(Bomb)][1]!;
    await t.r.host.tick(10);
    lose = false;
    await t.r.host.tick(20);
    expect([...t.r.live.entities.all(Bomb)]).toHaveLength(1);
    expect(t.resolved).toEqual([{ predicted: spawn.id, id: undefined, entity: undefined }]);
    expect(t.wrong.flatMap((w) => w.entities)).toEqual([spawn.id]);
  });

  it("resolve with an ID and no entity out of view, and stay in view with owner by", async () => {
    const t = await start({ interest: true });
    t.queue.push(SHOOT);
    await sampled(t);
    await t.r.host.tick(5);
    expect(t.resolved).toHaveLength(1);
    expect(t.resolved[0]!.id).toBeDefined();
    expect(t.resolved[0]!.entity).toBeUndefined();
    expect([...t.p.all(Shot)]).toEqual([]);
    room.ownsShots = true;
    t.queue.push(SHOOT);
    await sampled(t);
    await t.r.host.tick(5);
    expect(t.resolved[1]!.entity).toBeDefined();
    expect([...t.p.all(Shot)].map((s) => s.id)).toEqual([t.resolved[1]!.id]);
    expect(t.p.mispredictions).toBe(0);
  });

  it("are reckoned, and the reckoner carries their track to the room's entity", async () => {
    const t = await start({ rttMs: 100 });
    const reckoner = t.p.reckon(Shot, ["x"]);
    t.queue.push(SHOOT);
    await sampled(t);
    await t.r.host.tick(1);
    const drawn: number[] = [];
    while (t.resolved.length === 0) {
      const shot = [...t.p.all(Shot)][0]!;
      drawn.push(reckoner.get(shot).x);
      await t.r.host.advance(10);
    }
    for (let i = 0; i < 20; i++) {
      const shot = [...t.p.all(Shot)][0]!;
      expect(provisional(shot.id)).toBe(false);
      drawn.push(reckoner.get(shot).x);
      await t.r.host.advance(10);
    }
    // 0.5 a tick at 20 ticks a second is 0.1 per 10 ms, so no frame jumps.
    for (let i = 1; i < drawn.length; i++) expect(Math.abs(drawn[i]! - drawn[i - 1]!)).toBeLessThan(0.25);
    expect(drawn[drawn.length - 1]).toBeGreaterThan(drawn[0]!);
  });
});

describe("predicted deletes", () => {
  it("hide the entity until the room's state shows it gone", async () => {
    const t = await start({ rttMs: 150 });
    const first = [...t.p.all(Bomb)][0]!;
    t.queue.push(KICK);
    await sampled(t);
    expect(t.p.get(first.id)).toBeUndefined();
    expect([...t.p.all(Bomb)]).toEqual([]);
    expect(t.alice.client.entities.get(first.id)).toBeDefined();
    await t.r.host.tick(10);
    expect(t.alice.client.entities.get(first.id)).toBeUndefined();
    expect(t.p.mispredictions).toBe(0);
  });

  it("bring the entity back with a misprediction when the room kept it", async () => {
    const t = await start();
    room.keepsBombs = true;
    const first = [...t.p.all(Bomb)][0]!;
    t.queue.push(KICK);
    await sampled(t);
    expect(t.p.get(first.id)).toBeUndefined();
    await t.r.host.tick(5);
    expect(t.p.get(first.id)?.id).toBe(first.id);
    expect(t.wrong.flatMap((w) => w.entities)).toEqual([first.id]);
  });
});

describe("the shared state in a step", () => {
  it("is world.get(SHARED_ID) on the room and the client, with the ID from either package", async () => {
    expect(ROOM_SHARED_ID).toBe(SHARED_ID);
    const Race = entity("race", { start: "u32" });
    const Kart = entity("kart", { owner: "string", x: "f32" });
    const starts = { room: new Set<number>(), client: new Set<number>() };
    const racing = defineStepper<number>({
      step(world, inputs, dt, tick) {
        const race = world.get(SHARED_ID) as { start: number } | undefined;
        if (!race) return;
        starts[world.live === undefined ? "room" : "client"].add(race.start);
        if (tick < race.start) return;
        for (const k of world.all(Kart)) k.x += (inputs.get(k.owner) ?? 0) * dt;
      },
    });
    const t = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ state: Race, entities: [Kart] }),
        stepper: racing,
        onCreate: ({ room: r }) => void (r.state.start = 30),
        onJoin: (c, { room: r }) => void r.entities.create(Kart, { owner: c.player }),
      }),
    );
    const alice = await t.connect({ player: "alice" });
    alice.predict(racing, { find: (c) => [...c.entities.all(Kart)][0], sample: () => 1 });
    await t.host.tick(10);
    expect(starts).toEqual({ room: new Set([30]), client: new Set([30]) });
  });
});

describe("a step that writes a value a field can't hold", () => {
  it("is refused on the client as in the room, and the prediction runs on", async () => {
    const Mover = entity("mover", { owner: "string", x: "f32", hops: "u8" });
    const moves = defineStepper<number>({
      step(world, inputs) {
        for (const m of world.all(Mover)) {
          const i = inputs.get(m.owner) ?? 0;
          // A zero-length direction, normalised, is NaN; a hop of half a step is a fraction.
          m.x += i === 1 ? 0 / 0 : i;
          if (i === 1) m.hops += 0.5;
        }
      },
    });
    const r = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Mover] }),
        stepper: moves,
        onJoin: (c, { room: rr }) => void rr.entities.create(Mover, { owner: c.player }),
      }),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const alice = await r.connect({ player: "alice" });
      const queue = [2, 1, 2];
      const p = alice.predict(moves, { find: (c) => [...c.entities.all(Mover)][0], sample: () => queue.shift() ?? 0 });
      const wrong: Misprediction[] = [];
      p.addEventListener("mispredict", (e) => wrong.push(e.detail));
      await r.host.tick(20);
      expect(p.running).toBe(true);
      expect(p.entity?.x).toBe(4);
      expect(p.entity?.hops).toBe(0);
      expect(wrong).toEqual([]);
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^mover\.x must be a finite number, not NaN; the write was refused and it keeps its value/));
    } finally {
      logged.mockRestore();
    }
  });
});
