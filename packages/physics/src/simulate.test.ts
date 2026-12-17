import { defineRoom, defineSchema, entity } from "@irtio/room";
import { type Behaviour, defineSimulation, simulate } from "@irtio/testing/simulate";
import { describe, expect, it } from "vitest";
import * as P3 from "./rapier3d.js";

describe("irt simulate with a physics stepper", () => {
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
  const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
  const stepper = P3.physics<{ dx: number }>({
    gravity: { x: 0, y: -10, z: 0 },
    bodies: [
      P3.body(Ground, { type: "fixed", colliders: (g) => P3.RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2, g.d / 2) }),
      P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4).setFriction(0.6) }),
      P3.body(Ball, {
        type: "dynamic",
        colliders: () => P3.RAPIER.ColliderDesc.ball(0.5).setDensity(4),
        body: (d) => d.setLinearDamping(0.5),
        player: (b) => b.owner,
        control({ body: b }, input) {
          if (input?.dx) b.applyImpulse({ x: input.dx * 0.05, y: 0, z: 0 }, true);
        },
      }),
    ],
  });

  it("counts the mispredictions of a lone player pushing a crate, which is in its bubble, not contact", async () => {
    // The room shoves the crate as the ball pushes it, which the client can't predict.
    const pushing = defineRoom({
      schema: defineSchema({ entities: [Ground, Crate, Ball] }),
      tickRate: 30,
      stepper,
      onCreate({ room }) {
        room.entities.create(Ground, { y: -0.5, w: 80, h: 1, d: 40 });
        room.entities.create(Crate, { x: 2, y: 0.4, qw: 1 });
      },
      onJoin(conn, { room }) {
        room.entities.create(Ball, { owner: conn.player, y: 0.5, qw: 1 });
      },
      onTick({ room }) {
        if (room.tick === 70) for (const c of room.entities.all(Crate)) c.vx -= 1;
      },
    });
    const roll: Behaviour = { name: "roll", start: (bot) => void bot.predict(bot.stepper!, { sample: () => ({ dx: 1 }) }) };
    const lines: Record<string, unknown>[] = [];
    const result = await simulate(defineSimulation(pushing, { players: 1, ticks: 240, maxMispredictions: 0, behaviour: roll }), { trace: (l) => lines.push(l) });
    const mispredicts = lines.filter((l) => l.type === "mispredict");
    expect(mispredicts.length).toBeGreaterThan(0);
    expect(mispredicts.filter((l) => l.contact)).toEqual([]);
    expect(result.invariants.find((i) => i.name === "prediction")!.status).toBe("fail");
  }, 60_000);

  it("traces as contact the mispredictions of two players' balls meeting head-on", async () => {
    const meeting = defineRoom({
      schema: defineSchema({ entities: [Ground, Crate, Ball] }),
      tickRate: 30,
      stepper,
      onCreate({ room }) {
        room.entities.create(Ground, { y: -0.5, w: 80, h: 1, d: 40 });
      },
      onJoin(conn, { room }) {
        const first = [...room.entities.all(Ball)].length === 0;
        room.entities.create(Ball, { owner: conn.player, x: first ? -3 : 3, y: 0.5, qw: 1 });
      },
    });
    // Each ball rolls toward the other: bot-1 from the left, bot-2 from the right.
    const charge: Behaviour = {
      name: "charge",
      start: (bot) => void bot.predict(bot.stepper!, { sample: () => ({ dx: bot.player === "bot-1" ? 1 : -1 }) }),
    };
    const lines: Record<string, unknown>[] = [];
    await simulate(defineSimulation(meeting, { players: 2, ticks: 240, maxMispredictions: 0, behaviour: charge }), { trace: (l) => lines.push(l) });
    const mispredicts = lines.filter((l) => l.type === "mispredict");
    expect(mispredicts.filter((l) => l.contact).length).toBeGreaterThan(0);
  }, 60_000);
});
