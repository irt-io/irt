import type { RoomClient } from "@irtio/client";
import { defineRoom, defineSchema, defineStepper, entity, type Room, type Stepper, type World } from "@irtio/room";
import { describe, expect, it } from "vitest";
import { DeterminismError, testRoom } from "./index.js";

const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", vx: "f32", boost: "f32" }, { key: "owner", restricted: ["boost"] });
const Wall = entity("wall", { x: "f32" });
const Coin = entity("coin", { x: "f32" });
const Pet = entity("pet", { owner: "string", x: "f32" }, { key: "owner" });
const Input = entity("input", { dx: "f32", jump: "bool" });
const schema = defineSchema({ entities: [Runner, Wall, Coin, Pet], input: Input });
type Move = { dx: number; jump: boolean };

/** Moves each runner by its input, stopping short of any wall in the way. */
function walk(world: World, inputs: ReadonlyMap<string, Move>, dt: number, extra: (r: { id: number; x: number; y: number; vx: number; owner: string }, world: World) => void = () => {}): void {
  for (const r of world.all(Runner)) {
    if (world.predicted && r.id !== world.predicted.id) continue;
    const input = inputs.get(r.owner);
    r.vx = (input?.dx ?? 0) * 4;
    let next = r.x + r.vx * dt;
    for (const w of world.all(Wall)) if (r.x < w.x && next > w.x - 0.5) next = w.x - 0.5;
    r.x = next;
    if (input?.jump) r.y += 1;
    extra(r, world);
  }
}

function room(
  step: (world: World, inputs: ReadonlyMap<string, Move>, dt: number, tick: number) => void,
  opts: Partial<Parameters<typeof defineRoom>[0]> = {},
  stepper: Omit<Stepper<Move>, "step"> = {},
) {
  return defineRoom({
    schema,
    tickRate: 20,
    stepper: defineStepper<Move>({ step, ...stepper }),
    onCreate({ room: r }) {
      r.entities.create(Wall, { x: 30 });
    },
    onJoin(conn, { room: r }: { room: Room<any, any> }) {
      r.entities.create(Runner, { owner: conn.player, x: conn.player === "bo" ? 50 : 0 }, { owner: conn.player });
    },
    ...opts,
  } as Parameters<typeof defineRoom>[0]);
}

const find = (c: RoomClient<any, any, any>) => c.entities.get(Runner, c.player);
const input = (tick: number, player: string): Move => ({ dx: player === "ada" ? 1.1 : -0.7, jump: tick % 10 === 0 });

async function failure(p: Promise<void>): Promise<DeterminismError> {
  const e = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(e).toBeInstanceOf(DeterminismError);
  return e as DeterminismError;
}

describe("checkDeterminism", () => {
  it("passes a stepper that predicts what the room runs, for every client", async () => {
    const t = testRoom(room((w, i, dt) => walk(w, i, dt)));
    const ada = await t.connect({ player: "ada" });
    const bo = await t.connect({ player: "bo" });
    await t.checkDeterminism({ clients: [ada, bo], find, input, ticks: 200 });
    // Ada walked into the wall at 30 and stopped against it.
    expect(t.live.entities.get(Runner, "ada")!.x).toBe(29.5);
    expect(t.live.entities.get(Runner, "bo")!.x).toBeLessThan(50);
  });

  it("agrees with the prediction library: a stepper it passes predicts with no mispredictions", async () => {
    const def = room((w, i, dt) => walk(w, i, dt));
    const t = testRoom(def);
    const ada = await t.connect({ player: "ada" });
    await t.checkDeterminism({ clients: [ada], find, input, ticks: 50 });

    const u = testRoom(def);
    const predicting = await u.connect({ player: "ada" });
    let tick = 0;
    const me = predicting.predict(def.stepper!, { find: (r) => r.entities.get(Runner, r.player), sample: () => input(++tick, "ada") as Move });
    await u.host.tick(200);
    expect(me.mispredictions).toBe(0);
  });

  it("names Math.random as the cause of a difference, with the tick and field", async () => {
    const t = testRoom(
      room((w, i, dt) =>
        walk(w, i, dt, (r) => {
          r.x += Math.random() * 0.01;
        }),
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 10 }));
    expect(e.tick).toBe(t.live.tick);
    expect(e.player).toBe("ada");
    expect(e.kind).toBe("runner");
    expect(e.differences.map((d) => d.field)).toEqual(["x"]);
    expect(e.causes[0]).toMatch(/Math\.random\(\) once/);
    expect(e.message).toMatch(/at tick \d+, for "ada"'s runner \d+:\n  x: room [\d.]+, client [\d.]+/);
  });

  it("names Date.now as the cause", async () => {
    const t = testRoom(
      room((w, i, dt) =>
        walk(w, i, dt, (r) => {
          r.vx = (Date.now() % 1000) / 1000;
        }),
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 10 }));
    expect(e.differences.map((d) => d.field)).toEqual(["vx"]);
    expect(e.causes[0]).toMatch(/Date\.now\(\) once/);
  });

  it("finds a step that depends on the order entities come in", async () => {
    const t = testRoom(
      room(
        (w, i, dt) =>
          walk(w, i, dt, (r, world) => {
            // Steps toward whichever coin comes first.
            for (const c of world.all(Coin)) {
              r.y = c.x;
              break;
            }
          }),
        {
          onCreate({ room: r }: { room: Room<any, any> }) {
            r.entities.create(Wall, { x: 30 });
            r.entities.create(Coin, { x: 3 });
            r.entities.create(Coin, { x: 7 });
          },
        },
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 10 }));
    expect(e.tick).toBe(t.live.tick);
    expect(e.differences).toEqual([{ field: "y", room: 3, client: 7 }]);
    expect(e.causes[0]).toMatch(/depends on the order world\.all yields entities in/);
  });

  it("finds a step that keeps state outside the world, such as a module counter", async () => {
    let steps = 0;
    const t = testRoom(
      room((w, i, dt) =>
        walk(w, i, dt, (r) => {
          steps++;
          r.x += (steps % 3) * 0.125;
        }),
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 20 }));
    expect(e.differences.map((d) => d.field)).toEqual(["x"]);
    expect(e.causes).toHaveLength(1);
    expect(e.causes[0]).toMatch(/depends on state outside world/);
  });

  it("finds a step that reads a field the client holds as its default", async () => {
    // Each runner is slowed by the other's boost, a restricted field.
    const t = testRoom(
      room((w, i, dt) =>
        walk(w, i, dt, (r, world) => {
          for (const o of world.all(Runner)) if (o.id !== r.id) r.x -= o.boost;
        }),
      ),
    );
    const ada = await t.connect({ player: "ada" });
    await t.connect({ player: "bo" });
    t.live.entities.get(Runner, "bo")!.boost = 0.5;
    await t.host.tick();
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 5 }));
    expect(e.differences.map((d) => d.field)).toEqual(["x"]);
    expect(e.causes[0]).toMatch(/read runner \d+'s boost, which the client holds as 0 and the room as 0\.5: a restricted field/);
  });

  it("finds a step that reads entities outside the client's interest", async () => {
    const t = testRoom(
      room((w, i, dt) => walk(w, i, dt), {
        interest: {
          keysOf: (e: { kind: unknown }) => [e.kind === Wall ? "walls" : "all"],
          subscriptionsOf: () => ["all"],
        },
      }),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input: () => ({ dx: 1, jump: false }), ticks: 200 }));
    // Ada reaches the wall at 30 only in the room.
    expect(e.differences.map((d) => d.field)).toEqual(["x"]);
    expect(e.causes[0]).toMatch(/iterated wall, and the room's world has wall \d+ that the client doesn't hold: outside its interest/);
  });

  it("passes a step that edits another entity and reads it again by ID, as a prediction runs it", async () => {
    const def = room(
      (w, i, dt) =>
        walk(w, i, dt, (r, world) => {
          (world.get(2) as unknown as { x: number }).x = 5;
          if ((world.get(2) as unknown as { x: number }).x === 5) r.y += 0.25;
        }),
      {
        onCreate({ room: r }: { room: Room<any, any> }) {
          r.entities.create(Coin, { x: 1 }, { id: 2 });
        },
      },
    );
    const t = testRoom(def);
    const ada = await t.connect({ player: "ada" });
    await t.checkDeterminism({ clients: [ada], find, input, ticks: 50 });

    const u = testRoom(def);
    const predicting = await u.connect({ player: "ada" });
    let tick = 0;
    const me = predicting.predict(def.stepper!, { find: (r) => r.entities.get(Runner, r.player), sample: () => input(++tick, "ada") as Move });
    await u.host.tick(200);
    expect(me.mispredictions).toBe(0);
  });

  it("finds a step that looks up an entity the client doesn't hold", async () => {
    const t = testRoom(
      room(
        (w, i, dt) =>
          walk(w, i, dt, (r, world) => {
            const gate = world.get(2) as unknown as { x: number } | undefined;
            if (gate && r.x > gate.x) r.x = gate.x;
          }),
        {
          onCreate({ room: r }: { room: Room<any, any> }) {
            r.entities.create(Coin, { x: 1 }, { id: 2 });
          },
          interest: {
            keysOf: (e: { kind: unknown }) => [e.kind === Coin ? "hidden" : "all"],
            subscriptionsOf: () => ["all"],
          },
        },
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 50 }));
    expect(e.causes[0]).toMatch(/looked up coin 2, which the room has and the client doesn't hold/);
  });

  it("names the room's parseInput when it changes the input", async () => {
    const t = testRoom(
      room(
        (w, i, dt) => walk(w, i, dt),
        {},
        {
          parseInput: (raw) => {
            const m = raw as Move;
            return { dx: Math.min(m.dx, 1), jump: m.jump };
          },
        },
      ),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 5 }));
    expect(e.tick).toBe(t.live.tick);
    expect(e.causes.some((c) => /the room's parseInput changed it/.test(c))).toBe(true);
  });

  it("fails when onTick writes a field the stepper writes", async () => {
    const t = testRoom(
      room((w, i, dt) => walk(w, i, dt), {
        onTick({ room: r }: { room: Room<any, any> }) {
          if (r.tick === 8) r.entities.get(Runner, "ada")!.x = 0;
        },
      }),
    );
    const ada = await t.connect({ player: "ada" });
    const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 20 }));
    expect(e.tick).toBe(8);
    expect(e.differences).toEqual([{ field: "x", room: 0, client: expect.any(Number) }]);
    expect(e.causes[0]).toMatch(/room code after the stepper, such as onTick/);
  });

  it("releases the stepper's caches for its worlds, passed or failed", async () => {
    const released: World[] = [];
    const t = testRoom(room((w, i, dt) => walk(w, i, dt), {}, { release: (w) => released.push(w) }));
    const ada = await t.connect({ player: "ada" });
    await t.checkDeterminism({ clients: [ada], find, input, ticks: 3 });
    expect(released).toHaveLength(2);
  });

  describe("with several roots", () => {
    /** Walks the runners, and moves each player's pet by the same input, with `jitter` added. */
    const herd = (jitter: () => number) =>
      room(
        (w, i, dt) => {
          walk(w, i, dt);
          for (const p of w.all(Pet)) {
            if (w.roots && !w.roots.includes(p.id)) continue;
            p.x += (i.get(p.owner)?.dx ?? 0) * 2 * dt + jitter();
          }
        },
        {
          onJoin(conn, { room: r }: { room: Room<any, any> }) {
            r.entities.create(Runner, { owner: conn.player }, { owner: conn.player });
            r.entities.create(Pet, { owner: conn.player, x: 5 }, { owner: conn.player });
          },
        },
      );
    const both = (c: RoomClient<any, any, any>) => [c.entities.get(Runner, c.player)!, c.entities.get(Pet, c.player)!];

    it("passes a step that drives every root as the room does", async () => {
      const t = testRoom(herd(() => 0));
      const ada = await t.connect({ player: "ada" });
      const bo = await t.connect({ player: "bo" });
      await t.checkDeterminism({ clients: [ada, bo], find: both, input, ticks: 40 });
      expect(t.live.entities.get(Pet, "ada")!.x).toBeGreaterThan(5);
    });

    it("names a root other than the first when it differs", async () => {
      const t = testRoom(herd(() => Math.random()));
      const ada = await t.connect({ player: "ada" });
      const e = await failure(t.checkDeterminism({ clients: [ada], find: both, input, ticks: 5 }));
      expect(e.kind).toBe("pet");
      expect(e.differences.map((d) => d.field)).toEqual(["x"]);
    });
  });

  describe("with attached entities", () => {
    /** A coin that follows ada's runner, `wobble` off it, and the stepper that says it's attached when `says`. */
    const carried = (wobble: () => number, says: boolean, onlyRoom = false) =>
      room(
        (w, i, dt) => {
          walk(w, i, dt);
          if (onlyRoom && w.roots) return;
          const ada = [...w.all(Runner)].find((r) => r.owner === "ada");
          for (const c of w.all(Coin)) if (ada) c.x = ada.x + 1 + wobble();
        },
        {
          onCreate({ room: r }: { room: Room<any, any> }) {
            r.entities.create(Coin, { x: 1 });
          },
        },
        says ? { attached: (w) => [...w.all(Coin)].map((c) => c.id) } : {},
      );

    it("passes a body that follows its root exactly", async () => {
      const t = testRoom(carried(() => 0, true));
      const ada = await t.connect({ player: "ada" });
      await t.checkDeterminism({ clients: [ada], find, input, ticks: 40 });
    });

    it("compares the entities the stepper says are attached, and only those, with the room's", async () => {
      const off = testRoom(carried(() => Math.random(), false));
      await off.checkDeterminism({ clients: [await off.connect({ player: "ada" })], find, input, ticks: 5 });

      const t = testRoom(carried(() => Math.random(), true));
      const ada = await t.connect({ player: "ada" });
      const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 5 }));
      expect(e.kind).toBe("coin");
      expect(e.differences.map((d) => d.field)).toEqual(["x"]);
      expect(e.causes.some((c) => /Math\.random/.test(c))).toBe(true);
    });

    it("fails when the room moves an attached entity the client's step leaves", async () => {
      const t = testRoom(carried(() => 0, true, true));
      const ada = await t.connect({ player: "ada" });
      const e = await failure(t.checkDeterminism({ clients: [ada], find, input, ticks: 5 }));
      expect(e.kind).toBe("coin");
      expect(e.differences).toEqual([{ field: "x", room: expect.any(Number), client: 1 }]);
    });
  });

  it("takes roots the client doesn't hold yet as absent, as a prediction does", async () => {
    const t = testRoom(room((w, i, dt) => walk(w, i, dt)));
    const ada = await t.connect({ player: "ada" });
    await t.checkDeterminism({ clients: [ada], find: (c) => [find(c), c.entities.get(Runner, "nobody"), find(c)], input, ticks: 10 });
  });

  it("needs a room with a stepper", async () => {
    const t = testRoom(defineRoom({ schema, tickRate: 20 }));
    const ada = await t.connect({ player: "ada" });
    await expect(t.checkDeterminism({ clients: [ada], find, input, ticks: 1 })).rejects.toThrow(/needs a room with a stepper/);
  });
});

describe("input sequence numbers", () => {
  const walker = room((w, i, dt) => walk(w, i, dt));
  const ran = { dx: 1, jump: false };
  const x = (t: ReturnType<typeof testRoom<any, any, any, any>>) => t.live.entities.get(Runner, "ada")!.x;

  it("reach the room from a second prediction after the first stopped", async () => {
    const t = testRoom(walker);
    const ada = await t.connect({ player: "ada" });
    const first = ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran });
    await t.host.tick(20);
    first.stop();
    await t.host.tick(5);
    const before = x(t);
    ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran });
    await t.host.tick(10);
    expect(x(t)).toBeGreaterThan(before + 1);
  });

  it("come from one running prediction a client at a time", async () => {
    const t = testRoom(walker);
    const ada = await t.connect({ player: "ada" });
    const first = ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran });
    expect(() => ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran })).toThrow("already has a running prediction");
    first.stop();
    ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran });
    await t.host.tick(10);
  });

  it("reach the room from a check on clients still predicting, which stops their predictions first", async () => {
    const t = testRoom(walker);
    const ada = await t.connect({ player: "ada" });
    const bo = await t.connect({ player: "bo" });
    // The predictions send inputs ahead of the room, which the check's, walking the other way, mustn't meet.
    const predictions = [ada, bo].map((c) => c.predict(walker.stepper as Stepper<Move>, { find, sample: () => ({ dx: -1, jump: false }) }));
    await t.host.tick(10);
    await t.checkDeterminism({ clients: [ada, bo], find, input: () => ran, ticks: 5 });
    expect(predictions.map((p) => p.running)).toEqual([false, false]);
    const before = x(t);
    await t.checkDeterminism({ clients: [ada, bo], find, input: () => ran, ticks: 5 });
    expect(x(t)).toBeCloseTo(before + 5 * 4 * (1 / 20), 4);
  });

  it("reach the room from checks run one after another and after a prediction", async () => {
    const t = testRoom(walker);
    const ada = await t.connect({ player: "ada" });
    const me = ada.predict(walker.stepper as Stepper<Move>, { find, sample: () => ran });
    await t.host.tick(10);
    me.stop();
    await t.settle();
    await t.checkDeterminism({ clients: [ada], find, input: () => ran, ticks: 5 });
    const before = x(t);
    await t.checkDeterminism({ clients: [ada], find, input: () => ran, ticks: 5 });
    expect(x(t)).toBeCloseTo(before + 5 * 4 * (1 / 20), 4);
  });
});
