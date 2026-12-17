import { defineRoom } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { defineSchema, defineStepper, entity, FIRST_PROVISIONAL_ID, type RoomClient } from "./index.js";

const Walker = entity("walker", { owner: "string", x: "f32" });
const Shot = entity("shot", { x: "f32" });
const Move = entity("move", { dx: "f32", fire: "bool" });
type Input = { dx: number; fire: boolean };

const stepper = defineStepper<Input>({
  step(world, inputs, dt) {
    for (const w of world.all(Walker)) {
      const i = inputs.get(w.owner);
      if (!i) continue;
      w.x += i.dx * 3 * dt;
      if (i.fire) world.create(Shot, { x: w.x }, { by: w.owner });
    }
  },
});

const walkers = (held: readonly string[] = ["dx"]) =>
  defineRoom({
    tickRate: 30,
    schema: defineSchema({ entities: [Walker, Shot], input: Move, held }),
    stepper,
    onJoin: (c, { room }) => void room.entities.create(Walker, { owner: c.player }),
  });

const mine = (c: RoomClient<any, any, any>) => [...c.entities.all(Walker)].find((w) => w.owner === c.player);
/** The client's held inputs, which it keeps for its predictions. */
const heldOf = (c: RoomClient<any, any, any>) => (c as unknown as { heldInputs: Map<string, unknown> }).heldInputs;

describe("held inputs", () => {
  it("sends other clients each player's held fields, with the rest at their zero values", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: true }) });
    await t.host.tick(5);
    expect(heldOf(alice.client).get("bob")).toEqual({ dx: 1, fire: false });
    // Not its own.
    expect(heldOf(bob.client).has("bob")).toBe(false);
    expect(heldOf(bob.client).get("alice")).toEqual({ dx: 0, fire: false });
  });

  it("steps a room whose schema an SDK from before held made", async () => {
    let steps = 0;
    const room = defineRoom({ tickRate: 30, schema: defineSchema({ entities: [Walker], input: Move }), stepper: defineStepper<Input>({ step: () => void steps++ }) });
    delete (room.schema as { held?: readonly number[] }).held;
    const t = testRoom(room);
    await t.connect({ player: "alice" });
    await t.host.tick(5);
    expect(steps).toBe(5);
  });

  it("sends a held input when it changes only, and keeps it through ticks with no input", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    let received = 0;
    const client = alice.client as unknown as { hold(player: string, values: unknown): void };
    const hold = client.hold.bind(client);
    client.hold = (player, values) => {
      if (player === "bob") received++;
      hold(player, values);
    };
    let dx = 1;
    bob.predict(stepper, { find: mine, sample: () => ({ dx, fire: false }) });
    await t.host.tick(20);
    expect(received).toBe(1);
    dx = 0.5;
    await t.host.tick(20);
    expect(received).toBe(2);
    expect(heldOf(alice.client).get("bob")).toEqual({ dx: 0.5, fire: false });
    // A hitch holds Bob's inputs up; the room runs those ticks without one.
    bob.hitch(200);
    await t.host.tick(4);
    expect(heldOf(alice.client).get("bob")).toEqual({ dx: 0.5, fire: false });
  });

  it("holds an idle input once the player goes idle", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    let dx = 1;
    bob.predict(stepper, { find: mine, sample: () => ({ dx, fire: false }), idle: (i) => i.dx === 0 });
    await t.host.tick(10);
    dx = 0;
    await t.host.tick(30);
    expect(heldOf(alice.client).get("bob")).toEqual({ dx: 0, fire: false });
  });

  it("drops a player's held input when they leave, and sends every held input to a client that joins", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: false }) });
    await t.host.tick(5);
    const carol = await t.connect({ player: "carol" });
    await t.host.tick(1);
    expect(heldOf(carol.client).get("bob")).toEqual({ dx: 1, fire: false });
    await bob.close();
    await t.host.tick(2);
    expect(heldOf(alice.client).has("bob")).toBe(false);
  });

  it("sends nothing in a room whose schema holds no fields", async () => {
    const t = testRoom(walkers([]));
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: false }) });
    const drawn = me.reckon(Walker, ["x"]);
    await t.host.tick(30);
    expect(heldOf(alice.client).size).toBe(0);
    const theirs = [...alice.client.entities.all(Walker)].find((w) => w.owner === "bob")!;
    expect(drawn.get(theirs).x).toBe(theirs.x);
  });

  it("draws another player holding a direction where the room has them, on the local player's timeline", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice", network: { rttMs: 200 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 200 } });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: false }) });
    const drawn = me.reckon(Walker, ["x"]);
    await t.host.tick(45);
    const theirs = [...alice.client.entities.all(Walker)].find((w) => w.owner === "bob")!;
    const at = drawn.get(theirs).x;
    const state = theirs.x;
    const tick = (me as unknown as { drawTick(peek: boolean): number }).drawTick(true);
    await t.host.tick(Math.ceil(tick) - t.live.tick);
    // Bob walks 0.1 a tick; the room has him where Alice drew him, at the tick she drew.
    const live = [...t.live.entities.all(Walker)].find((w) => w.owner === "bob")!;
    const perTick = 3 / 30;
    expect(at).toBeGreaterThan(state + 3 * perTick);
    expect(Math.abs(at - (live.x - (Math.ceil(tick) - tick) * perTick))).toBeLessThan(2e-3);
  });

  it("draws other players with draw() on the room's timeline when touching() leaves them out, and warns once to reckon them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // As the physics stepper's touching() does, never naming another player's body.
      const touchingNothing = defineStepper<Input>({ ...stepper, touching: () => [] });
      const t = testRoom(walkers());
      const alice = await t.connect({ player: "alice", network: { rttMs: 200 } });
      const bob = await t.connect({ player: "bob", network: { rttMs: 200 } });
      const me = alice.predict(touchingNothing, { find: mine, sample: () => ({ dx: 0, fire: false }) });
      bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: false }) });
      const drawn = me.draw(Walker, ["x"]);
      const interpolated = alice.client.interpolate(Walker, ["x"]);
      const reckoned = me.reckon(Walker, ["x"]);
      await t.host.tick(45);
      const theirs = [...alice.client.entities.all(Walker)].find((w) => w.owner === "bob")!;
      expect(drawn.get(theirs).x).toBe(interpolated.get(theirs).x);
      expect(reckoned.get(theirs).x).toBeGreaterThan(drawn.get(theirs).x + 0.3);
      drawn.get(theirs);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("draw(walker) draws other players' walker entities on the room's timeline");
      expect(String(warn.mock.calls[0]![0])).toContain("reckon(walker, fields)");
    } finally {
      warn.mockRestore();
    }
  });

  it("draws other players a step moves with draw() as members, when the stepper has no touching()", async () => {
    const t = testRoom(walkers());
    const alice = await t.connect({ player: "alice", network: { rttMs: 200 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 200 } });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 1, fire: false }) });
    const drawn = me.draw(Walker, ["x"]);
    const reckoned = me.reckon(Walker, ["x"]);
    await t.host.tick(45);
    const theirs = [...alice.client.entities.all(Walker)].find((w) => w.owner === "bob")!;
    expect(me.bubble.has(theirs.id)).toBe(true);
    expect(drawn.get(theirs).x).toBe(reckoned.get(theirs).x);
  });

  it("doesn't warn that draw() interpolates other players in a room that holds no inputs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = testRoom(walkers([]));
      const alice = await t.connect({ player: "alice" });
      await t.connect({ player: "bob" });
      const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
      const drawn = me.draw(Walker, ["x"]);
      await t.host.tick(10);
      for (const w of alice.client.entities.all(Walker)) drawn.get(w);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("makes no spawn from another player's held input", async () => {
    const t = testRoom(walkers(["dx", "fire"]));
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 100 } });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ dx: 0, fire: true }) });
    await t.host.tick(10);
    expect([...me.all(Shot)].every((s) => s.id < FIRST_PROVISIONAL_ID)).toBe(true);
    expect([...me.all(Shot)].length).toBe([...alice.client.entities.all(Shot)].length);
  });
});
