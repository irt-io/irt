import { encodeClient } from "@irtio/protocol";
import { testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, defineStepper, entity, type RoomDefinition } from "./index.js";

const Runner = entity("runner", { owner: "string", x: "f32" });
const Coin = entity("coin", { value: "u8", x: "f32" });
const Lap = entity("lap", { n: "u16" });
const schema = defineSchema({ entities: [Runner], events: [Coin, Lap] });

/**
 * Each runner moves by its input. One that moves picks up a coin worth its input, then finishes
 * a lap, and every runner beeps a lap on tick 10, input or not.
 */
const running = defineStepper<number>({
  step(world, inputs, _dt, tick) {
    for (const r of world.all(Runner)) {
      const step = inputs.get(r.owner) ?? 0;
      r.x += step;
      if (step > 0) {
        world.emit(Coin, { value: step, x: r.x }, { by: r.owner });
        world.emit(Lap, {}, { by: r.owner });
      }
      if (tick === 10) world.emit(Lap, { n: 10 }, { by: r.owner });
    }
  },
});

function race(log: string[], events: RoomDefinition["events"]) {
  return defineRoom({
    tickRate: 20,
    schema,
    stepper: running,
    events,
    onJoin(conn, { room }) {
      room.entities.create(Runner, { owner: conn.player });
    },
    onTick({ room }) {
      log.push(`tick ${room.tick}`);
    },
  });
}

const input = (seq: number, tick: number, step: number) => ({ seq, tick, view: tick - 1, reckon: 0, payload: new TextEncoder().encode(String(step)) });

describe("event handlers", () => {
  it("run after the whole step and before onTick, in the order emitted, once each", async () => {
    const log: string[] = [];
    const xs = (room: { entities: { all(k: typeof Runner): Iterable<{ owner: string; x: number }> } }) =>
      [...room.entities.all(Runner)].map((r) => `${r.owner} ${r.x}`).join(", ");
    const t = testRoom(
      race(log, {
        coin(coin, { room, player, connection }) {
          log.push(`coin ${coin.value} at ${coin.x} by ${player} on ${connection?.player} with input ${connection?.input}: ${xs(room)}`);
        },
        lap(lap, { player }) {
          log.push(`lap ${lap.n} by ${player}`);
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    await t.host.tick();
    const now = t.live.tick;
    alice.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, now + 1, 3)] }), true);
    bob.client.sendRaw(encodeClient({ type: "input", inputs: [input(1, now + 1, 5)] }), true);
    log.length = 0;
    await t.host.tick(3);
    // Alice's coin is heard after the step has moved Bob too.
    expect(log).toEqual([
      "coin 3 at 3 by alice on alice with input 3: alice 3, bob 5",
      "lap 0 by alice",
      "coin 5 at 5 by bob on bob with input 5: alice 3, bob 5",
      "lap 0 by bob",
      `tick ${now + 1}`,
      `tick ${now + 2}`,
      `tick ${now + 3}`,
    ]);
  });

  it("give the player's open connection when they sent no input, and none for a bot", async () => {
    const log: string[] = [];
    const t = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        stepper: running,
        events: {
          coin: (coin, { player, connection }) => void log.push(`coin ${coin.value} by ${player} on ${connection?.player}`),
          lap: (lap, { player, connection }) => void log.push(`lap ${lap.n} by ${player} on ${connection?.player}`),
        },
        bots: {
          runner: {
            tick(bot) {
              bot.input = 2;
            },
          },
        },
        onCreate({ room }) {
          room.entities.create(Runner, { owner: room.bots.add("runner").player });
        },
        onJoin(conn, { room }) {
          room.entities.create(Runner, { owner: conn.player });
        },
      }),
    );
    await t.connect({ player: "alice" });
    while (t.live.tick < 10) await t.host.tick();
    expect(log.filter((l) => l.startsWith("coin")).every((l) => /^coin 2 by bot:\d+ on undefined$/.test(l))).toBe(true);
    expect(log.slice(-4)).toEqual(["coin 2 by bot:1 on undefined", "lap 0 by bot:1 on undefined", "lap 10 by bot:1 on undefined", "lap 10 by alice on alice"]);
  });

  it("still send the events to their player, and what a handler writes goes out in that tick's update", async () => {
    const t = testRoom(
      race([], {
        lap(lap, { room, player }) {
          const runner = [...room.entities.all(Runner)].find((r) => r.owner === player)!;
          if (lap.n === 10) runner.x = 40;
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    const p = alice.predict(running, { find: (c) => [...c.entities.all(Runner)].find((r) => r.owner === c.player) as never, sample: () => 0 });
    const laps: number[] = [];
    p.onEvent(Lap, { unpredicted: (lap) => laps.push(lap.n), confirm: (_p, lap) => laps.push(lap.n) });
    const xAt = new Map<number, number>();
    alice.client.addEventListener("update", (e) => xAt.set(e.detail.tick!, alice.view(Runner)[0]!.x as number));
    while (t.live.tick < 14) await t.host.tick();
    expect(laps).toEqual([10]);
    expect(xAt.get(10)).toBe(40);
  });

  it("stop the room when one throws, before onTick", async () => {
    const log: string[] = [];
    const t = testRoom(
      race(log, {
        lap(lap) {
          if (lap.n === 10) throw new Error("the finish line is missing");
        },
      }),
    );
    await t.connect({ player: "alice" });
    await expect(t.host.tick(12)).rejects.toThrow(/stopped at tick 10[\s\S]*the finish line is missing/);
    expect(log.at(-1)).toBe("tick 9");
  });

  it("stop the room when one rejects", async () => {
    const t = testRoom(
      race([], {
        async lap(lap) {
          await Promise.resolve();
          if (lap.n === 10) throw new Error("no lap counter");
        },
      }),
    );
    await t.connect({ player: "alice" });
    await expect(t.host.tick(12)).rejects.toThrow(/no lap counter/);
  });

  it("leave a room with a stepper and no handlers as it was, sending the events to their player", async () => {
    const t = testRoom(race([], undefined));
    const alice = await t.connect({ player: "alice" });
    const p = alice.predict(running, { find: (c) => [...c.entities.all(Runner)].find((r) => r.owner === c.player) as never, sample: () => 0 });
    const laps: number[] = [];
    p.onEvent(Lap, { unpredicted: (lap) => laps.push(lap.n), confirm: (_p, lap) => laps.push(lap.n) });
    while (t.live.tick < 14) await t.host.tick();
    expect(laps).toEqual([10]);
  });

  it("are checked by defineRoom", () => {
    // @ts-expect-error runner is an entity kind, not one of the schema's events
    expect(() => defineRoom({ tickRate: 20, schema, stepper: running, events: { runner: () => {} } })).toThrow(
      "events has a handler for runner, which isn't an event kind in the room's schema's events",
    );
    expect(() => defineRoom({ tickRate: 20, schema, events: { lap: () => {} } })).toThrow("events has a handler for lap, but the room has no stepper, so nothing emits it");
    expect(() => defineRoom({ tickRate: 20, schema, events: { lap: undefined } })).not.toThrow();
    // @ts-expect-error a lap has no value
    defineRoom({ tickRate: 20, schema, stepper: running, events: { lap: (lap) => void lap.value } });
  });
});
