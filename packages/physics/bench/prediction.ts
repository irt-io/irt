// Measures a client's physics prediction in a scene for each kind of game, with each `contacts`
// setting: what it costs, how many bodies it keeps awake, and how often and how far it
// mispredicts, before and after `render()` smooths it. Each scene is a test room at 30 Hz with
// the measured player on a 100 ms round trip; the room and the other players' clients run "fast",
// so garbage collection over the run is the measured client's own. It runs against the built
// packages:
//
//   npm run build && npm run bench:prediction -w packages/physics [scene] [contacts] [hold]
//
// `latency` in place of the scene scores how close the predicted view is to the room's state at
// round trips from 20 to 200 ms instead; see latency.ts.
//
// `hold` prototypes the prediction bubble (docs/decisions.md, Prediction bubble) in the co-op and
// shooter scenes: "none" has no grabbing; "attach" has each player grab the nearest crate for 3
// seconds in every 6 and hold it with the physics `attach` option; "pose" grabs the same way but
// holds the crate by writing its pose fields in the step, as a game could today. In co-op, "drag"
// has the measured player drag the nearest crate for 3 seconds in every 6 as R.E.P.O. does, by a
// spring force in its `control` toward a point in front of it, among pillars to swing it into;
// "dragall" has every player drag one in turns; "drag2" has the measured player and the next drag
// one crate together. A drag breaks past DRAG_BREAK metres, as R.E.P.O.'s does. In those scenes
// it also draws the crates the measured player touches five ways at once and measures each; see
// `Bubble` below.
//
// A replay is the steps from the room's tick to the newest predicted one, about 5 at 100 ms; with
// accurate contacts its first step also restores the copy for the room's tick and saves the next one.
// Each scene and setting runs in a process of its own, since Wasm memory never shrinks.
import { entity, type Entity, type Kind, type Stepper, type World } from "@irtio/protocol";
import { Bubble } from "./bubble.ts";
import { defineRoom, defineSchema } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { execFileSync } from "node:child_process";
import { PerformanceObserver } from "node:perf_hooks";

const TICKS = Number(process.env.TICKS ?? 1800);
/** HELD=0 leaves the input's fields out of the schema's `held`, so clients don't predict other players' input. */
const HELD = process.env.HELD !== "0";
/** STEADY=1 has the players dragging in "drag" and "drag2" hold their aim while they drag. */
const STEADY = process.env.STEADY === "1";
const RATE = 30;
const Input = entity("input", { throttle: "f32", steer: "f32", grab: "u8" });
const schemaOf = (entities: Kind<any>[]) => defineSchema({ entities, input: Input, held: HELD ? ["throttle", "steer", "grab"] : [] });

type In = { throttle: number; steer: number; grab: number };
type Contacts = "accurate" | "fast" | "auto";
type Hold = "none" | "attach" | "pose" | "drag" | "dragall" | "drag2";
type Physics = Stepper<In> & { rapierWorld(world: World): any; contactsIn?(world: World): string | undefined; touching?(world: World, reach?: number): number[] };

interface Scene {
  stepper(contacts: Contacts): Physics;
  room(stepper: Physics): ReturnType<typeof defineRoom>;
  players: string[];
  find(r: { player: string; entities: { all(k: any): Iterable<Entity> } }): Entity | undefined;
  sample(player: string, n: number): In;
  /** The predicted body's position fields, and its size across, for the error after smoothing. */
  fields: string[];
  size: number;
  crate?: Kind<any>;
  /** The crate the measured player holds or drags in the room now, if any. */
  held?(room: World, player: string): number | undefined;
  /** The crates players drag in the room now, one per player dragging. */
  dragged?(room: World): number[];
}

/** The drag's spring, per unit mass: stiffness in 1/s², damping in 1/s, about critical. */
const STIFF = 60;
const DAMP = 12;
/** How far in front of a player and above its centre a dragged crate is pulled to. */
const AHEAD = 1.6;
const LIFT = 0.6;
const DRAG_BREAK = 3.5;

/**
 * Wraps a physics stepper with the game's grabbing: a player whose input has `grab` takes the
 * nearest free crate within reach, and lets go when it hasn't. Both the room and the prediction
 * run it, so the room grabs at the same tick. With "pose" the step also writes the held crate's
 * pose fields above its holder, as a game without `attach` would.
 */
function grabbing(physics: Physics, hold: Hold, Holder: Kind<any>, Crate: Kind<any>, above: number): Physics {
  if (hold === "none") return physics;
  const s = Object.create(physics) as Physics;
  const dragged = (world: World) => new Set([...world.all(Holder)].map((b: any) => b.dragging as number).filter((id) => id));
  s.step = (world, inputs, dt, tick) => {
    for (const [player, input] of inputs) {
      if (!input) continue;
      const me = [...world.all(Holder)].find((b: any) => b.owner === player) as any;
      if (!me) continue;
      if (Holder.fieldIndex.has("aim")) me.aim = input.steer;
      if (hold === "drag" || hold === "dragall" || hold === "drag2") {
        const item = me.dragging ? (world.get(me.dragging) as any) : undefined;
        if (!input.grab || (item && Math.hypot(item.x - me.x, item.y - me.y, item.z - me.z) > DRAG_BREAK)) {
          me.dragging = 0;
          continue;
        }
        if (item) continue;
        const taken = dragged(world);
        const lead = [...world.all(Holder)].find((b: any) => b.owner === "alice") as any;
        if (hold === "drag2" && me !== lead) {
          // The second player takes the crate the first drags, once it has one within reach.
          const c = lead?.dragging ? (world.get(lead.dragging) as any) : undefined;
          if (c && Math.hypot(c.x - me.x, c.y - me.y, c.z - me.z) < 2) me.dragging = c.id;
          continue;
        }
        let best: any;
        let bestD = 2;
        for (const c of world.all(Crate) as Iterable<any>) {
          if (taken.has(c.id)) continue;
          const d = Math.hypot(c.x - me.x, c.y - me.y, c.z - me.z);
          if (d < bestD) [best, bestD] = [c, d];
        }
        if (best) me.dragging = best.id;
        continue;
      }
      let held: any;
      for (const c of world.all(Crate) as Iterable<any>) if (c.holder === me.id) held = c;
      if (input.grab && !held) {
        let best: any;
        let bestD = 1.6;
        for (const c of world.all(Crate) as Iterable<any>) {
          if (c.holder !== 0) continue;
          const d = Math.hypot(c.x - me.x, c.y - me.y, c.z - me.z);
          if (d < bestD) [best, bestD] = [c, d];
        }
        if (best) best.holder = me.id;
      } else if (!input.grab && held) held.holder = 0;
    }
    if (hold === "pose") {
      for (const c of world.all(Crate) as Iterable<any>) {
        if (!c.holder) continue;
        const h = world.get(c.holder) as any;
        if (!h) continue;
        Object.assign(c, { x: h.x, y: h.y + above, z: h.z, vx: h.vx ?? 0, vy: h.vy ?? 0, vz: h.vz ?? 0, qx: 0, qy: 0, qz: 0, qw: 1, wx: 0, wy: 0, wz: 0 });
      }
    }
    physics.step(world, inputs, dt, tick);
  };
  return s;
}

async function scene(name: string, hold: Hold = "none"): Promise<Scene> {
  if (name === "racing" || name === "large") {
    // A car on a track of fixed boxes: 1000 of them, or 5000 for a large world.
    const P = await import("@irtio/physics/rapier2d");
    const fixed = name === "large" ? 5000 : 1000;
    const Wall = entity("wall", { x: "f32", y: "f32", w: "f32", h: "f32" });
    const Car = entity("car", { owner: "string", x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32" });
    const stepper = (contacts: Contacts) =>
      P.physics<In>({
        gravity: { x: 0, y: 0 },
        contacts,
        bodies: [
          P.body(Wall, { type: "fixed", colliders: (w) => P.RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
          P.body(Car, {
            type: "dynamic",
            colliders: () => P.RAPIER.ColliderDesc.cuboid(1, 0.6),
            body: (d) => d.setLinearDamping(0.5),
            player: (c) => c.owner,
            control({ body: b }, input) {
              b.applyImpulse({ x: input?.throttle ?? 0, y: 0 }, true);
            },
          }),
        ],
      });
    return {
      stepper,
      room: (s) =>
        defineRoom({
          schema: schemaOf([Wall, Car]),
          tickRate: RATE,
          stepper: s,
          onCreate({ room }) {
            room.entities.create(Wall, { x: 6, y: 0, w: 1, h: 40 });
            for (let i = 0; i < fixed; i++) room.entities.create(Wall, { x: 100 + (i % 100) * 2, y: Math.floor(i / 100) * 2, w: 1, h: 1 });
          },
          onJoin(conn, { room }) {
            room.entities.create(Car, { owner: conn.player });
          },
        }),
      players: ["alice"],
      find: (r) => [...r.entities.all(Car)].find((c: any) => c.owner === r.player),
      sample: (_, n) => ({ throttle: Math.floor(n / 40) % 2 ? -0.6 : 1, steer: 0, grab: 0 }),
      fields: ["x", "y"],
      size: 2,
    };
  }
  const P = await import("@irtio/physics/rapier3d");
  const Block = entity("block", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32", holder: "u32" });
  const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32", dragging: "u32", aim: "f32" });
  const Walker = entity("walker", { owner: "string", x: "f32", y: "f32", z: "f32" });
  const players = name === "arena" ? ["alice", "bob", "carol", "dan"] : ["alice", "bob", "carol", "dan", "erin", "frank"];
  const roll = (force: number) => ({
    type: "dynamic" as const,
    colliders: () => P.RAPIER.ColliderDesc.ball(0.5).setDensity(4).setRestitution(name === "arena" ? 0.4 : 0),
    body: (d: any) => d.setLinearDamping(0.5),
    player: (b: Entity<typeof Ball>) => b.owner,
    control(ctl: { body: any; entity: any; bodyOf(id: number): any }, input: In | undefined, dt: number) {
      const t = input?.throttle ?? 0;
      const a = input?.steer ?? 0;
      ctl.body.applyImpulse({ x: Math.cos(a) * t * force, y: 0, z: Math.sin(a) * t * force }, true);
      // A tick with no input pulls toward the aim the last one left.
      pull(ctl, input?.steer ?? ctl.entity.aim, dt);
    },
  });
  const pull = ({ body: b, entity: e, bodyOf }: { body: any; entity: any; bodyOf(id: number): any }, a: number, dt: number) => {
    const item = e.dragging ? bodyOf(e.dragging) : undefined;
    if (!item) return;
    // A spring toward a point in front of the player, damped by the item's velocity relative to
    // the player's, holding up its weight: the item swings, lags and collides as it's dragged.
    const p = b.translation();
    const v = b.linvel();
    const q = item.translation();
    const w = item.linvel();
    const to = [p.x + Math.cos(a) * AHEAD, p.y + LIFT, p.z + Math.sin(a) * AHEAD];
    const m = item.mass();
    item.applyImpulse(
      {
        x: (STIFF * (to[0]! - q.x) - DAMP * (w.x - v.x)) * m * dt,
        y: (STIFF * (to[1]! - q.y) - DAMP * (w.y - v.y) + 10) * m * dt,
        z: (STIFF * (to[2]! - q.z) - DAMP * (w.z - v.z)) * m * dt,
      },
      true,
    );
  };
  const walls = (room: any, half: number) => {
    room.entities.create(Block, { y: -0.5, w: 2 * half, h: 1, d: 2 * half });
    for (const s of [-1, 1]) {
      room.entities.create(Block, { x: half * s, y: 2, w: 1, h: 4, d: 2 * half });
      room.entities.create(Block, { z: half * s, y: 2, w: 2 * half, h: 4, d: 1 });
    }
  };
  // Pillars, low walls and steps, 295 of them, around the edge of the play area.
  const level = (room: any) => {
    walls(room, 40);
    for (let i = 0; i < 295; i++) {
      const a = (i / 295) * 2 * Math.PI;
      const r = 26 + (i % 5) * 2.5;
      room.entities.create(Block, { x: Math.cos(a) * r, y: 0.5 + (i % 3) * 0.5, z: Math.sin(a) * r, w: 1, h: 1 + (i % 3), d: 1 });
    }
  };
  const mine = (kind: any) => (r: { player: string; entities: { all(k: any): Iterable<Entity> } }) => [...r.entities.all(kind)].find((b: any) => b.owner === r.player);
  const above = name === "shooter" ? 1.5 : 1;
  const dragging = hold === "drag" || hold === "dragall" || hold === "drag2";
  const crate = P.body(Crate, {
    type: "dynamic",
    colliders: () => P.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4).setFriction(0.6),
    attach: hold === "attach" ? (c) => (c.holder ? { to: c.holder, offset: [0, above, 0] } : undefined) : undefined,
  });
  // Every 6 seconds, a player holds what it grabbed for 3; players take turns.
  const grab = (player: string, n: number) => (hold !== "none" && Math.floor((n + 30 * players.indexOf(player)) / 90) % 2 === 1 ? 1 : 0);
  if (name === "shooter") {
    // Characters walking a level with 30 crates to knock about.
    const stepper = (contacts: Contacts) =>
      grabbing(P.physics<In>({
        gravity: { x: 0, y: -10, z: 0 },
        contacts,
        bodies: [
          P.body(Block, { type: "fixed", colliders: (b) => P.RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2) }),
          crate,
          P.body(Walker, {
            type: "character",
            colliders: () => P.RAPIER.ColliderDesc.capsule(0.5, 0.4),
            player: (w) => w.owner,
            character: (c) => c.setApplyImpulsesToDynamicBodies(true),
            control({ move }, input, dt) {
              const a = input?.steer ?? 0;
              const v = 5 * (input?.throttle ?? 0) * dt;
              move(Math.cos(a) * v, -0.2, Math.sin(a) * v);
            },
          }),
        ],
      }), hold, Walker, Crate, above);
    return {
      stepper,
      room: (s) =>
        defineRoom({
          schema: schemaOf([Block, Crate, Walker]),
          tickRate: RATE,
          stepper: s,
          onCreate({ room }) {
            level(room);
            for (let i = 0; i < 30; i++) room.entities.create(Crate, { x: (i % 6) * 3 - 7.5, y: 0.4, z: Math.floor(i / 6) * 3 - 6, qw: 1 });
          },
          onJoin(conn, { room }) {
            // The measured player, the first, starts in front of the crates, so it walks into them.
            room.entities.create(Walker, { owner: conn.player, x: ([2, 1, 0, 3, 4, 5][players.indexOf(conn.player)]! - 2.5) * 4, y: 0.9, z: -10 });
          },
        }),
      players,
      find: mine(Walker),
      // The measured player walks back and forth through the crates; the others wander.
      sample: (player, n) => ({ throttle: 1, steer: player === players[0] ? (Math.floor(n / 150) % 2 ? -1 : 1) * (Math.PI / 2) + 0.5 * Math.sin(n / 20) : Math.PI / 2 + Math.sin(players.indexOf(player) + n / 45), grab: grab(player, n) }),
      fields: ["x", "y", "z"],
      size: 0.8,
      crate: Crate,
    };
  }
  if (name === "arena") {
    // Four robots rolling into each other and the walls of a small arena.
    const stepper = (contacts: Contacts) =>
      P.physics<In>({
        gravity: { x: 0, y: -10, z: 0 },
        contacts,
        bodies: [P.body(Block, { type: "fixed", colliders: (b) => P.RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2) }), P.body(Ball, roll(0.6))],
      });
    return {
      stepper,
      room: (s) =>
        defineRoom({
          schema: schemaOf([Block, Ball]),
          tickRate: RATE,
          stepper: s,
          onCreate({ room }) {
            walls(room, 10);
          },
          onJoin(conn, { room }) {
            const i = players.indexOf(conn.player);
            room.entities.create(Ball, { owner: conn.player, x: (i - 1.5) * 4, y: 0.5, qw: 1 });
          },
        }),
      players,
      find: mine(Ball),
      sample: (player, n) => ({ throttle: Math.floor(n / 60) % 2, steer: players.indexOf(player) + (Math.floor(n / 120) % 2 ? Math.PI : 0), grab: 0 }),
      fields: ["x", "y", "z"],
      size: 1,
    };
  }
  // Co-op: 300 crates, mostly at rest, and 6 players rolling through them, pushing a few dozen
  // at a time.
  const stepper = (contacts: Contacts) =>
    grabbing(
      P.physics<In>({
        gravity: { x: 0, y: -10, z: 0 },
        contacts,
        bodies: [P.body(Block, { type: "fixed", colliders: (b) => P.RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2) }), crate, P.body(Ball, roll(0.2))],
      }),
      hold,
      Ball,
      Crate,
      above,
    );
  return {
    stepper,
    room: (s) =>
      defineRoom({
        schema: schemaOf([Block, Crate, Ball]),
        tickRate: RATE,
        stepper: s,
        onCreate({ room }) {
          level(room);
          for (let i = 0; i < 300; i++) {
            const at = { x: (i % 20) * 2.5 - 24, z: Math.floor(i / 20) * 2.5 - 18 };
            // Dragging, one spot in 7 is a pillar to swing crates into.
            if (dragging && i % 7 === 3) room.entities.create(Block, { ...at, y: 1, w: 0.6, h: 2, d: 0.6 });
            else room.entities.create(Crate, { ...at, y: 0.4, qw: 1 });
          }
        },
        onJoin(conn, { room }) {
          const i = players.indexOf(conn.player);
          // Dragging one crate together, the second player starts beside the first and steers as it does.
          const at = hold === "drag2" && i === 1 ? { x: -15, z: 1.2 } : { x: (i - 2.5) * 6, z: 0 };
          room.entities.create(Ball, { owner: conn.player, ...at, y: 0.5, qw: 1 });
        },
      }),
    players,
    find: mine(Ball),
    sample: (player, n) => {
      const i = hold === "drag2" && player === players[1] ? 0 : players.indexOf(player);
      const g = hold === "drag2" || hold === "drag" ? (i === 0 ? grab(players[0]!, n) : 0) : grab(player, n);
      // Held steady, the aim stays where it was when the drag began, every 90 ticks.
      const at = STEADY && g ? Math.floor(n / 90) * 90 : n;
      return { throttle: 1, steer: i + at / 30, grab: g };
    },
    dragged: (room) => [...room.all(Ball)].map((b) => b.dragging).filter((id) => id !== 0),
    held: (room, player) => {
      const me = [...room.all(Ball)].find((b) => b.owner === player);
      if (!me) return undefined;
      if (me.dragging) return me.dragging;
      for (const c of room.all(Crate)) if (c.holder === me.id) return c.id;
      return undefined;
    },
    fields: ["x", "y", "z"],
    size: 1,
    crate: Crate,
  };
}

const quantile = (xs: number[], q: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const round = (v: number, digits = 3) => +v.toPrecision(digits);

async function run(name: string, contacts: Contacts, hold: Hold): Promise<Record<string, string | number>> {
  const s = await scene(name, hold);
  const fast = s.stepper("fast");
  const measured = s.stepper(contacts);
  const t = testRoom(s.room(fast));
  const clients = [];
  for (const [i, player] of s.players.entries()) clients.push(await t.connect({ player, network: { rttMs: i === 0 ? 100 : 60 } }));
  let world: World | undefined;
  let stateTick: number | undefined;
  let last = 0;
  const live: number[] = [];
  const awake: number[] = [];
  const roomAwake: number[] = [];
  const first: number[] = [];
  const rest: number[] = [];
  const timed = Object.create(measured) as Stepper<In>;
  timed.step = (w, inputs, dt, tick) => {
    world = w;
    const start = performance.now();
    measured.step(w, inputs, dt, tick);
    const ms = performance.now() - start;
    const replay = !(w as { live?: boolean }).live;
    const begins = w.stateTick !== stateTick || tick <= last;
    stateTick = w.stateTick;
    last = tick;
    (!replay ? live : begins ? first : rest).push(ms);
    if (!replay) {
      let n = 0;
      measured.rapierWorld(w).forEachActiveRigidBody(() => n++);
      awake.push(n);
      n = 0;
      fast.rapierWorld(t.live.entities as never)?.forEachActiveRigidBody(() => n++);
      roomAwake.push(n);
    }
  };
  let n = 0;
  const me = clients[0]!.predict(timed, { find: s.find as never, sample: () => s.sample(s.players[0]!, n++) });
  const bubble = s.crate && new Bubble(me, clients[0]!.client, t, s.crate, measured, () => world, s.held && (() => s.held!(t.live.entities as never, s.players[0]!)));
  for (const [i, c] of clients.entries()) {
    if (i === 0) continue;
    let k = 0;
    c.predict(fast, { find: s.find as never, sample: () => s.sample(s.players[i]!, k++) });
  }
  await t.host.tick(60);
  bubble?.start();
  live.length = first.length = rest.length = awake.length = roomAwake.length = 0;
  const before = me.mispredictions;
  const sizes: number[] = [];
  me.addEventListener("mispredict", ({ detail }) => {
    if (detail.fields.length > 0) sizes.push(Math.hypot(...s.fields.map((f) => detail.delta[f] ?? 0)));
  });
  const gc: number[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gc.push(e.duration);
  });
  observer.observe({ entryTypes: ["gc"] });
  // How far what render() draws is from the prediction, after smoothing, each tick.
  const shown: number[] = [];
  // Ticks in which two players drag one crate in the room.
  let shared = 0;
  for (let i = 0; i < TICKS; i++) {
    await t.host.tick(1);
    me.render(s.fields as never);
    const correction = (me as unknown as { correction: Map<string, number> }).correction;
    shown.push(Math.hypot(...s.fields.map((f) => correction.get(f) ?? 0)));
    bubble?.frame();
    const ids = s.dragged?.(t.live.entities as never) ?? [];
    if (new Set(ids).size < ids.length) shared++;
  }
  observer.disconnect();
  const r = measured.rapierWorld(world!);
  const all = [...live, ...first, ...rest];
  const minutes = TICKS / RATE / 60;
  return {
    scene: name,
    contacts,
    hold,
    "in use": measured.contactsIn?.(world!) ?? contacts,
    colliders: r.colliders.len(),
    "awake bodies": Math.round(mean(awake)),
    "awake in room": Math.round(mean(roomAwake)),
    "client ms/s": round((sum(all) / TICKS) * RATE),
    "first replay step us": Math.round(mean(first) * 1000),
    "replay ms": round((sum(first) + sum(rest)) / Math.max(1, first.length)),
    "gc ms/s": round((sum(gc) / TICKS) * RATE),
    "copy KB": Math.round(r.takeSnapshot().length / 1024),
    "misses/min": Math.round((me.mispredictions - before) / minutes),
    "miss p50": round(quantile(sizes, 0.5) / s.size),
    "miss p95": round(quantile(sizes, 0.95) / s.size),
    "shown p95": round(quantile(shown, 0.95) / s.size),
    "shown max": round(Math.max(0, ...shown) / s.size),
    ...(s.dragged ? { "shared drag %": round((100 * shared) / TICKS) } : {}),
    ...bubble?.results(minutes),
  };
}

const [name, contacts, hold = "none"] = process.argv.slice(2);
if (name === "latency") {
  const { latency } = await import("./latency.ts");
  await latency(process.argv.slice(3), process.argv[1]!);
} else if (name && contacts) {
  console.log(JSON.stringify(await run(name, contacts as Contacts, hold as Hold)));
} else {
  const rows = [];
  for (const scene of name ? [name] : ["racing", "arena", "coop", "shooter", "large"]) {
    for (const setting of ["fast", "accurate", "auto"]) {
      const out = execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, scene, setting], { encoding: "utf8" });
      rows.push(JSON.parse(out.trim().split("\n").at(-1)!));
    }
  }
  console.table(rows);
}
