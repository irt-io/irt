import { encodeClient } from "@irtio/protocol";
import { testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { defineHistory, defineRoom, defineSchema, defineStepper, entity, MAX_HISTORY } from "./index.js";
import type { RoomRuntime } from "./room.js";

const Runner = entity("runner", { name: "string", x: "f32", y: "f32", down: "bool" });
const poses = defineHistory(Runner, ["x", "down"]);
const schema = defineSchema({ entities: [Runner] });

/** A room whose runners move one unit a tick, with the x each one had at each tick. */
function runners(seen = new Map<number, number>()) {
  return defineRoom({ tickRate: 20,
    schema,
    history: [poses],
    onCreate({ room }) {
      room.entities.create(Runner, { name: "a" });
    },
    onMessage(msg, { room }) {
      const m = msg as { create?: number; delete?: number };
      if (m.create !== undefined) room.entities.create(Runner, { name: "b", x: 100 }, { id: m.create });
      if (m.delete !== undefined) room.entities.delete(room.entities.get(m.delete)!);
    },
    onTick({ room }) {
      for (const r of room.entities.all(Runner)) {
        r.x += 1;
        r.down = r.x % 2 === 0;
        if (r.name === "a") seen.set(room.tick, r.x);
      }
    },
  });
}

describe("history", () => {
  it("rewinds to the fields each entity had at a past tick", async () => {
    const seen = new Map<number, number>();
    const t = testRoom(runners(seen));
    await t.connect({ player: "alice" });
    await t.host.tick(10);
    const now = t.live.tick;
    for (let tick = now - 6; tick <= now; tick++) {
      const [past] = t.live.rewind(poses, tick).values();
      expect(past).toEqual({ id: 2, x: seen.get(tick), down: seen.get(tick)! % 2 === 0 });
    }
    const past = t.live.rewind(poses, now).get(2)!;
    expect(Object.isFrozen(past)).toBe(true);
    past.down satisfies boolean;
    // @ts-expect-error y isn't one of the fields poses records.
    void past.y;
  });

  it("clamps a tick older than it keeps to the oldest kept", async () => {
    const seen = new Map<number, number>();
    const t = testRoom(runners(seen));
    await t.connect({ player: "alice" });
    await t.host.tick(40);
    const now = t.live.tick;
    // At 20 ticks a second it keeps 1000 ms of ticks plus two: 22.
    const oldest = seen.get(now - 21);
    expect(t.live.rewind(poses, now - 22).get(2)!.x).toBe(oldest);
    expect(t.live.rewind(poses, 0).get(2)!.x).toBe(oldest);
    expect(t.live.rewind(poses, now - 5).get(2)!.x).toBe(seen.get(now - 5));
  });

  it("gives the entities as they are now for a tick it hasn't recorded", async () => {
    const got: { now: number; then: number }[] = [];
    const t = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        history: [poses],
        onCreate({ room }) {
          room.entities.create(Runner, {});
        },
        onTick({ room }) {
          const r = [...room.entities.all(Runner)][0]!;
          r.x += 1;
          got.push({ now: room.rewind(poses, room.tick).get(r.id)!.x, then: room.rewind(poses, room.tick - 1).get(r.id)!.x });
        },
      }),
    );
    await t.connect({ player: "alice" });
    await t.host.tick(3);
    expect(got.slice(-2)).toEqual([
      { now: got.at(-2)!.then + 1, then: got.at(-2)!.then },
      { now: got.at(-1)!.then + 1, then: got.at(-1)!.then },
    ]);
    expect(t.live.rewind(poses, t.live.tick + 5).get(2)!.x).toBe(got.at(-1)!.now);
  });

  it("leaves out entities that didn't exist at the tick, including a reused ID", async () => {
    const t = testRoom(runners());
    const alice = await t.connect({ player: "alice" });
    await t.host.tick(2);
    const before = t.live.tick;
    alice.send({ create: 50 });
    await t.host.tick();
    const created = t.live.tick;
    await t.host.tick(2);
    alice.send({ delete: 50 });
    await t.host.tick();
    const deleted = t.live.tick;
    alice.send({ create: 50 });
    await t.host.tick();

    expect(t.live.rewind(poses, before).has(50)).toBe(false);
    expect(t.live.rewind(poses, created).get(50)!.x).toBe(101);
    expect(t.live.rewind(poses, deleted - 1).get(50)!.x).toBe(103);
    expect(t.live.rewind(poses, deleted).has(50)).toBe(false);
    expect(t.live.rewind(poses, deleted + 1).get(50)!.x).toBe(101);
    expect([...t.live.rewind(poses, deleted).keys()]).toEqual([2]);
  });

  it("interpolates number fields between two ticks and takes the earlier tick's bool", async () => {
    const seen = new Map<number, number>();
    const t = testRoom(runners(seen));
    await t.connect({ player: "alice" });
    await t.host.tick(40);
    const tick = t.live.tick - 3;
    for (const f of [0.25, 0.5, 255 / 256]) {
      expect(t.live.rewind(poses, tick + f).get(2)).toEqual({ id: 2, x: seen.get(tick)! + f, down: seen.get(tick)! % 2 === 0 });
    }
    expect(t.live.rewind(poses, t.live.tick - 22.5).get(2)!.x).toBe(seen.get(t.live.tick - 21));
  });

  it("turns an angle the short way between two ticks", async () => {
    const Spinner = entity("spinner", { a: "angle" });
    const turns = defineHistory(Spinner, ["a"]);
    const t = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Spinner] }),
        history: [turns],
        onCreate({ room }) {
          room.entities.create(Spinner, { a: 3 });
        },
        onTick({ room }) {
          for (const s of room.entities.all(Spinner)) s.a = room.tick % 2 === 0 ? 3 : -3;
        },
      }),
    );
    await t.connect({ player: "alice" });
    await t.host.tick(10);
    const even = t.live.tick - (t.live.tick % 2) - 2;
    expect(t.live.rewind(turns, even + 0.5).get(2)!.a).toBeCloseTo(3 + (2 * Math.PI - 6) / 2, 5);
    expect(t.live.rewind(turns, even + 1.25).get(2)!.a).toBeCloseTo(-3 - (2 * Math.PI - 6) / 4, 5);
  });

  it("gives an entity created or deleted between two ticks its values at the one it was at", async () => {
    const t = testRoom(runners());
    const alice = await t.connect({ player: "alice" });
    await t.host.tick(2);
    alice.send({ create: 50 });
    await t.host.tick();
    const created = t.live.tick;
    await t.host.tick(2);
    alice.send({ delete: 50 });
    await t.host.tick();
    const deleted = t.live.tick;

    expect(t.live.rewind(poses, created - 0.5).get(50)).toEqual({ id: 50, x: 101, down: false });
    expect(t.live.rewind(poses, created + 0.5).get(50)!.x).toBe(101.5);
    expect(t.live.rewind(poses, deleted - 0.5).get(50)).toEqual({ id: 50, x: 103, down: false });
  });

  it("interpolates toward the entities as they are now past the newest tick it recorded", async () => {
    const got: { half: number; then: number; now: number }[] = [];
    const t = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        history: [poses],
        onCreate({ room }) {
          room.entities.create(Runner, {});
        },
        onTick({ room }) {
          const r = [...room.entities.all(Runner)][0]!;
          r.x += 2;
          got.push({ half: room.rewind(poses, room.tick - 0.5).get(r.id)!.x, then: room.rewind(poses, room.tick - 1).get(r.id)!.x, now: r.x });
        },
      }),
    );
    await t.connect({ player: "alice" });
    await t.host.tick(3);
    const last = got.at(-1)!;
    expect(last.half).toBe((last.then + last.now) / 2);
    expect(last.now - last.then).toBe(2);
  });

  it("frees a deleted entity's memory once its last tick leaves the window", async () => {
    const t = testRoom(runners());
    const alice = await t.connect({ player: "alice" });
    const history = (t.live as RoomRuntime).history!;
    await t.host.tick();
    const one = history.bytes;
    alice.send({ create: 50 });
    await t.host.tick();
    expect(history.bytes).toBe(2 * one);
    alice.send({ delete: 50 });
    await t.host.tick(21);
    expect(history.bytes).toBe(2 * one);
    await t.host.tick();
    expect(history.bytes).toBe(one);
  });

  it("drops its history when the room hibernates", async () => {
    const seen = new Map<number, number>();
    const t = testRoom(runners(seen));
    const alice = await t.connect({ player: "alice" });
    await t.host.tick(10);
    const old = t.live.tick - 3;
    expect(t.live.rewind(poses, old).get(2)!.x).toBe(seen.get(old));
    await alice.close();
    await t.hibernate();
    const asleepAt = t.stored().tick;

    await t.connect({ player: "alice" });
    await t.host.tick(3);
    expect(seen.get(asleepAt + 1)).toBe(seen.get(asleepAt)! + 1);
    expect(t.live.rewind(poses, old).get(2)!.x).toBe(seen.get(asleepAt + 1));
  });

  it("stops recording new entities at MAX_HISTORY and logs it once", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const Wide = entity("wide", Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}`, "f64" as const])));
    const wide = defineHistory(Wide, Wide.fields.map((f) => f.name));
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Wide] }),
        tickRate: 120,
        history: [wide],
        onCreate({ room }) {
          for (let i = 0; i < 50; i++) room.entities.create(Wide, {});
        },
        onMessage(_message, { room }) {
          for (const e of [...room.entities.all(Wide)].slice(0, 10)) room.entities.delete(e);
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    await t.host.tick(2);
    const history = (t.live as RoomRuntime).history!;
    // 122 ticks of 200 fields of 8 bytes, plus the track: 195,328 bytes an entity.
    const each = 122 * 200 * 8 + 128;
    expect(t.live.rewind(wide, t.live.tick).size).toBe(Math.floor(MAX_HISTORY / each));
    expect(history.bytes).toBe(Math.floor(MAX_HISTORY / each) * each);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]![0])).toContain("history holds 8 MB");

    alice.send({});
    await t.host.tick(123);
    expect(t.live.rewind(wide, t.live.tick).size).toBe(40);
    expect(history.bytes).toBeLessThanOrEqual(MAX_HISTORY);
    logged.mockRestore();
  });

  it("checks a shot against where the target was at the shooter's view tick", async () => {
    const Target = entity("target", { x: "f32" });
    const targets = defineHistory(Target, ["x"]);
    const stepper = defineStepper<{ aim: number }>({
      parseInput(raw) {
        const aim = (raw as { aim?: unknown }).aim;
        if (typeof aim !== "number") throw new TypeError("input is { aim }");
        return { aim };
      },
      step(world) {
        for (const target of world.all(Target)) target.x += 1;
      },
    });
    const xs = new Map<number, number>();
    const hits: { tick: number; view: number; hit: boolean }[] = [];
    const t = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Target] }),
        stepper,
        history: [targets],
        onCreate({ room }) {
          room.entities.create(Target, {});
        },
        onTick({ room }) {
          xs.set(room.tick, [...room.entities.all(Target)][0]!.x);
          for (const conn of room.connections.values()) {
            const shot = conn.input as { aim: number } | undefined;
            if (!shot) continue;
            const then = room.rewind(targets, conn.viewTick);
            const hit = [...then.values()].some((target) => Math.abs(target.x - shot.aim) < 0.5);
            hits.push({ tick: room.tick, view: conn.viewTick, hit });
          }
        },
      }),
    );
    const shooter = await t.connect({ player: "shooter" });
    await t.host.tick(10);
    const now = t.live.tick;
    const aim = xs.get(now - 3)!;
    const shot = (seq: number, tick: number, view: number) => ({ seq, tick, view, reckon: 0, payload: new TextEncoder().encode(JSON.stringify({ aim })) });
    shooter.client.sendRaw(encodeClient({ type: "input", inputs: [shot(1, now + 1, now - 3), shot(2, now + 2, now + 1)] }), true);
    await t.host.tick(2);
    expect(hits).toEqual([
      { tick: now + 1, view: now - 3, hit: true },
      { tick: now + 2, view: now + 1, hit: false },
    ]);
  });

  it("sets connection.input for the tick only", async () => {
    const stepper = defineStepper<number>({ step() {} });
    const inputs: unknown[] = [];
    const t = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        stepper,
        onTick({ room }) {
          for (const c of room.connections.values()) inputs.push(c.input);
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    await t.host.tick();
    const now = t.live.tick;
    const input = (seq: number, tick: number) => ({ seq, tick, view: now, reckon: 0, payload: new TextEncoder().encode(String(seq * 10)) });
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, now + 1), input(2, now + 3)] }), true);
    await t.host.tick(3);
    expect(inputs.slice(-3)).toEqual([10, undefined, 20]);
    expect([...t.live.connections.values()][0]!.input).toBeUndefined();
  });

  it("rejects fields it can't record and kinds the room doesn't declare", () => {
    expect(() => defineHistory(Runner, ["name" as "x"])).toThrow("runner.name is a string field; a history records only number, bool and quat fields");
    expect(() => defineHistory(Runner, ["z" as "x"])).toThrow('runner has no field "z" to record');
    expect(() => defineHistory(Runner, [])).toThrow("at least one field");
    expect(() => defineHistory(Runner, ["x", "x"])).toThrow("lists x twice");
    const Other = entity("other", { x: "f32" });
    expect(() => defineRoom({ tickRate: 20, schema, history: [defineHistory(Other, ["x"])] })).toThrow("history lists other, which isn't an entity kind of the room's schema");
    const Shared = entity("shared", { x: "f32" });
    expect(() => defineRoom({ tickRate: 20, schema: defineSchema({ state: Shared }), history: [defineHistory(Shared, ["x"])] })).toThrow("isn't an entity kind");
  });

  it("throws for a history the room doesn't list", async () => {
    const t = testRoom(runners());
    await t.connect({ player: "alice" });
    const other = defineHistory(Runner, ["y"]);
    expect(() => t.live.rewind(other, 0)).toThrow("this history of runner isn't listed in the room's history");
    const plain = testRoom(defineRoom({ tickRate: 20, schema }));
    await plain.connect({ player: "alice" });
    expect(() => plain.live.rewind(poses, 0)).toThrow("the room's definition lists no history");
  });
});
