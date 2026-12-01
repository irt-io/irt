import type { Entity, Kind, Stepper, World } from "@irtio/protocol";

// The engine-independent stepper. rapier2d.ts and rapier3d.ts give it their Rapier module and
// a Dim, and type its public surface; Rapier objects are untyped here so one implementation
// serves both.

export type BodyType = "dynamic" | "fixed" | "kinematic" | "character";

export type Group = "position" | "rotation" | "velocity" | "spin";
const GROUPS: readonly Group[] = ["position", "rotation", "velocity", "spin"];

/** How one dimension reads and writes a body's pose as numbers. */
export interface Dim {
  readonly fields: Readonly<Record<Group, readonly string[]>>;
  get(body: any, group: Group): number[];
  set(body: any, group: Group, values: number[], wake?: boolean): void;
  vector(values: number[]): unknown;
  array(vector: any): number[];
}

export interface Spec {
  kind: Kind<any>;
  type: BodyType;
  colliders(entity: any): unknown;
  shapeKey?(entity: any): unknown;
  reshape?(colliders: any[], entity: any, before: any): void;
  body?(desc: any, entity: any): void;
  player?(entity: any): string | undefined;
  control?(control: any, input: any, dt: number): void;
  character?(controller: any): void;
}

/**
 * Where a dynamic proxy was last seen in the client's state: its position and rotation fields,
 * the room tick they arrived at, and the ones before, from which its velocity is worked out.
 */
interface Track {
  at: number;
  pose: number[];
  prevAt: number;
  prev: number[] | undefined;
}

interface Compiled extends Spec {
  groups: Group[];
  /** The fields of `groups`, flattened in order. */
  names: string[];
}

interface Rec {
  id: number;
  spec: Compiled;
  body: any;
  /**
   * A stand-in for a body the client doesn't predict. Dynamic kinds are dynamic bodies, posed from
   * the client's state, extrapolated to the tick being stepped, and then carried on by the steps
   * until a replay or a state update moves the entity; other kinds are kinematic, posed where the
   * client last saw them before every step.
   */
  proxy: boolean;
  track?: Track;
  /** The values of `spec.names` as the entity held them after the stepper last wrote or read them. */
  values: number[];
  entity: Entity;
  seen: number;
  /** What `spec.shapeKey` returned when the colliders were last made or reshaped. */
  key: unknown;
  /** A copy of the entity's values then, for `spec.reshape`. */
  before: Entity | undefined;
}

/** The key of colliders restored from a saved world without one, which may predate the entity's shape. */
const UNKNOWN = Symbol("unknown shape");

interface State {
  world: any;
  recs: Map<number, Rec>;
  byHandle: Map<number, Rec>;
  controllers: Map<Compiled, any>;
  /** Bodies Rapier had awake after the last step. */
  awake: Set<Rec>;
  stamp: number;
  /**
   * Whether colliders were made, a fixed body's moved, or a kinematic body teleported, since
   * the last step. Queries, such as the character controller's, find colliders where a step last
   * put them in the broad phase.
   */
  unseen: boolean;
  /** Whether a kinematic proxy was given a new pose to move to in the next step, which must then run. */
  glided: boolean;
  /** Whether kinematic bodies' velocities were cleared this step, before a character's first move. */
  calmed: boolean;
}

/** 1 has no shape keys; 2 adds them as JSON after the table of bodies. */
const SAVE_FORMAT = 2;

export interface Options {
  gravity: unknown;
  bodies: readonly Spec[];
  parseInput?(raw: unknown): unknown;
}

export interface PhysicsStepper extends Stepper<any> {
  release(world: World): void;
  rapierWorld(world: World): any;
  bodyOf(world: World, entity: Entity | number): any;
  entityOf(world: World, of: any): Entity | undefined;
}

function compile(spec: Spec, dim: Dim): Compiled {
  const { kind } = spec;
  const groups: Group[] = [];
  for (const g of GROUPS) {
    // Only a dynamic body's velocity is its own; on other types the fields are game state.
    if ((g === "velocity" || g === "spin") && spec.type !== "dynamic") continue;
    const names = dim.fields[g];
    const present = names.filter((n) => kind.fieldIndex.has(n));
    if (present.length === 0) {
      if (g === "position") throw new Error(`${kind.name} needs fields ${names.join(", ")} to be a physics body`);
      continue;
    }
    if (present.length < names.length) {
      const missing = names.filter((n) => !kind.fieldIndex.has(n));
      throw new Error(`${kind.name} has ${present.join(", ")} but not ${missing.join(", ")}; physics reads them together`);
    }
    for (const n of names) {
      const f = kind.fields[kind.fieldIndex.get(n)!]!;
      if (g === "rotation" && names.length === 1) {
        if (f.type !== "angle") throw new Error(`${kind.name}.${n} must be an angle field to hold a body's rotation`);
      } else if (f.type !== "f32" && f.type !== "f64") throw new Error(`${kind.name}.${n} must be f32 or f64 to hold a body's pose`);
      if (f.writable) throw new Error(`${kind.name}.${n} is writable, but physics writes it every tick, so the owner would be corrected every tick`);
    }
    groups.push(g);
  }
  return { ...spec, groups, names: groups.flatMap((g) => dim.fields[g]) };
}

/**
 * Whether a body moves by its `control` alone, as a moving platform does, so a client steps it
 * as the room does rather than holding it where the room last put it: a predicted character
 * riding it would otherwise be carried by a platform a round trip in the past.
 */
function scripted(spec: Compiled, entity: Entity): boolean {
  return spec.type === "kinematic" && spec.control !== undefined && spec.player?.(entity) === undefined;
}

function read(entity: Entity, names: readonly string[]): number[] {
  return names.map((n) => (entity as unknown as Record<string, number>)[n]!);
}

function same(entity: Entity, names: readonly string[], values: readonly number[]): boolean {
  const e = entity as unknown as Record<string, number>;
  for (let i = 0; i < names.length; i++) if (e[names[i]!] !== values[i]) return false;
  return true;
}

/** The entity's values as they are now, so a later change can't reach them. */
function copyOf(entity: Entity): Entity {
  const e = entity as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { id: entity.id, kind: entity.kind };
  for (const f of entity.kind.fields) {
    const v = e[f.name];
    out[f.name] = v instanceof Uint8Array ? v.slice() : v;
  }
  return out as unknown as Entity;
}

export function createPhysics(R: any, dim: Dim, options: Options): PhysicsStepper {
  const specs = options.bodies.map((s) => compile(s, dim));
  const byKind = new Map<Kind<any>, Compiled>();
  for (const s of specs) {
    if (byKind.has(s.kind)) throw new Error(`${s.kind.name} is listed twice in bodies`);
    byKind.set(s.kind, s);
  }
  const states = new WeakMap<World, State>();

  function newState(world: any): State {
    return { world, recs: new Map(), byHandle: new Map(), controllers: new Map(), awake: new Set(), stamp: 0, unseen: false, glided: false, calmed: false };
  }

  function stateOf(world: World): State {
    let state = states.get(world);
    if (!state) states.set(world, (state = newState(new R.World(options.gravity))));
    return state;
  }

  function bodyType(type: BodyType): unknown {
    if (type === "fixed") return R.RigidBodyType.Fixed;
    return type === "dynamic" ? R.RigidBodyType.Dynamic : R.RigidBodyType.KinematicPositionBased;
  }

  function desc(type: BodyType): any {
    if (type === "fixed") return R.RigidBodyDesc.fixed();
    if (type === "dynamic") return R.RigidBodyDesc.dynamic();
    return R.RigidBodyDesc.kinematicPositionBased();
  }

  function attach(state: State, spec: Compiled, body: any, entity: Entity): void {
    const shapes = spec.colliders(entity);
    // Queries find no collider before a step has added it, so a character would fall through a
    // platform made this tick.
    state.unseen = true;
    for (const c of Array.isArray(shapes) ? shapes : [shapes]) {
      if (spec.type !== "fixed") {
        state.world.createCollider(c, body);
        continue;
      }
      // A fixed body's mass is never used, but Rapier works it out from each collider's shape,
      // which is most of the cost of making a voxel or trimesh collider. The description is
      // put back after, in case the game shares it with a kind whose mass matters.
      const { massPropsMode, density } = c;
      c.setDensity(0);
      state.world.createCollider(c, body);
      c.massPropsMode = massPropsMode;
      c.density = density;
    }
  }

  function create(state: State, spec: Compiled, entity: Entity, proxy: boolean): Rec {
    const d = desc(spec.type);
    if (!spec.groups.includes("rotation")) d.lockRotations();
    spec.body?.(d, entity);
    const body = state.world.createRigidBody(d);
    attach(state, spec, body, entity);
    const rec: Rec = {
      id: entity.id,
      spec,
      body,
      proxy,
      values: read(entity, spec.names),
      entity,
      seen: state.stamp,
      key: spec.shapeKey?.(entity),
      before: spec.reshape ? copyOf(entity) : undefined,
    };
    place(rec, rec.values);
    state.recs.set(rec.id, rec);
    state.byHandle.set(body.handle, rec);
    return rec;
  }

  function remove(state: State, rec: Rec): void {
    state.world.removeRigidBody(rec.body);
    state.recs.delete(rec.id);
    state.byHandle.delete(rec.body.handle);
    state.awake.delete(rec);
  }

  /**
   * Makes a kinematic body's teleport, as a prediction's replay makes, seen by queries before
   * the next step. Rapier's queries find a collider where the last step left it, and a step of
   * no time refits only colliders marked moved, which setting a body's translation doesn't do. Its
   * next translation is set too, or the step would carry it back to where it was headed.
   */
  function teleported(state: State, rec: Rec): void {
    rec.body.setNextKinematicTranslation(rec.body.translation());
    for (let i = 0; i < rec.body.numColliders(); i++) {
      const c = rec.body.collider(i);
      c.setTranslationWrtParent(c.translationWrtParent());
    }
    state.unseen = true;
  }

  /** Updates a body's colliders to its entity's shape, through `reshape` or by making them again. */
  function reshape(state: State, rec: Rec, entity: Entity, key: unknown): void {
    const { spec, body } = rec;
    const colliders: any[] = [];
    for (let i = 0; i < body.numColliders(); i++) colliders.push(body.collider(i));
    // Rapier doesn't wake a sleeping body when what it rests on changes shape, so a crate on a
    // removed block would float.
    for (const c of colliders) state.world.contactPairsWith(c, (other: any) => other.parent()?.wakeUp());
    if (spec.reshape && rec.before) {
      spec.reshape(colliders, entity, rec.before);
      // Rapier doesn't refit a collider's bounds in the broad phase when its shape changes in
      // place, so a block placed past them would be missed. Setting its offset marks it moved.
      for (const c of colliders) c.setTranslationWrtParent(c.translationWrtParent());
      if (spec.type === "fixed") state.unseen = true;
    } else {
      for (const c of colliders) state.world.removeCollider(c, false);
      attach(state, spec, body, entity);
    }
    rec.key = key;
    if (spec.reshape) rec.before = copyOf(entity);
  }

  /**
   * Sets the body's pose from entity values, one group at a time, waking it. With `glide`, a
   * kinematic proxy is moved to its new position over the next step rather than teleported, so
   * the solver sees its velocity.
   */
  function place(rec: Rec, values: number[], only?: (g: Group) => boolean, glide = false): void {
    let at = 0;
    for (const g of rec.spec.groups) {
      const n = dim.fields[g].length;
      if (!only || only(g)) {
        const part = values.slice(at, at + n);
        // A proxy or fixed body has no velocity of its own.
        const moving = g === "velocity" || g === "spin";
        if (glide && g === "position" && rec.proxy && rec.spec.type !== "dynamic") rec.body.setNextKinematicTranslation(dim.vector(part));
        else if (!moving || (!rec.proxy && rec.spec.type === "dynamic")) dim.set(rec.body, g, part);
      }
      at += n;
    }
  }

  /**
   * Poses a dynamic proxy where it would be at the end of tick `tick - 1`: its last pose in the
   * client's state, at `stateTick`, carried on at its velocity fields, or without them at the
   * velocity between its last two poses, where a proxy whose pose didn't change in the update for
   * `stateTick` has stopped. In 2D the angle is extrapolated too; in 3D rotation isn't.
   */
  function poseProxy(rec: Rec, entity: Entity, stateTick: number, tick: number, dt: number): void {
    const rotates = rec.spec.groups.includes("rotation");
    const np = dim.fields.position.length;
    const pose = read(entity, rotates ? [...dim.fields.position, ...dim.fields.rotation] : dim.fields.position);
    let t = rec.track;
    if (!t) t = rec.track = { at: stateTick, pose, prevAt: stateTick, prev: undefined };
    else if (pose.some((v, i) => v !== t!.pose[i])) {
      t.prev = t.pose;
      t.prevAt = t.at;
      t.pose = pose;
      t.at = stateTick;
    }
    const angle = rotates && dim.fields.rotation.length === 1;
    const prev = t.prev;
    const span = t.at - t.prevAt;
    const velocity = rec.spec.groups.includes("velocity") ? read(entity, dim.fields.velocity) : undefined;
    const spin = angle && rec.spec.groups.includes("spin") ? read(entity, dim.fields.spin)[0]! : undefined;
    const perTick = pose.map((v, i) => {
      if (velocity && i < np) return velocity[i]! * dt;
      if (spin !== undefined && i >= np) return spin * dt;
      if (!prev || t!.at !== stateTick || span <= 0 || (i >= np && !angle)) return 0;
      let d = v - prev[i]!;
      if (i >= np) d = d - 2 * Math.PI * Math.ceil((d - Math.PI) / (2 * Math.PI));
      return d / span;
    });
    const ahead = Math.max(0, tick - 1 - stateTick);
    const at = t.pose.map((v, i) => v + perTick[i]! * ahead);
    dim.set(rec.body, "position", at.slice(0, np));
    if (rotates) dim.set(rec.body, "rotation", at.slice(np));
    dim.set(rec.body, "velocity", perTick.slice(0, np).map((v) => v / dt));
    dim.set(rec.body, "spin", angle ? [perTick[np]! / dt] : dim.fields.spin.map(() => 0));
  }

  /**
   * Brings the Rapier world in line with the entities: bodies for new entities, none for
   * deleted ones, and a teleport for each body whose entity was written by something other
   * than the stepper, such as room code or a prediction replay. Colliders whose shape key
   * changed are updated. Adds the bodies it made, moved or reshaped to `touched`, and returns
   * whether any body was made, moved or removed.
   */
  function sync(state: State, world: World, touched: Set<Rec>, tick: number, dt: number): boolean {
    const stamp = ++state.stamp;
    const predicted = world.predicted;
    let moved = false;
    for (const spec of specs) {
      for (const entity of world.all(spec.kind)) {
        const proxy = predicted !== undefined && spec.type !== "fixed" && entity.id !== predicted.id && !scripted(spec, entity);
        let rec = state.recs.get(entity.id);
        if (rec && (rec.spec !== spec || rec.proxy !== proxy)) {
          remove(state, rec);
          rec = undefined;
        }
        if (!rec) {
          rec = create(state, spec, entity, proxy);
          if (!proxy) touched.add(rec);
          else if (spec.type === "dynamic") {
            poseProxy(rec, entity, world.stateTick ?? 0, tick, dt);
            touched.add(rec);
          }
          moved = true;
          continue;
        }
        rec.seen = stamp;
        rec.entity = entity;
        if (spec.shapeKey) {
          const key = spec.shapeKey(entity);
          if (key !== rec.key) {
            reshape(state, rec, entity, key);
            if (!proxy) touched.add(rec);
          } else if (spec.reshape && !rec.before) {
            // Restored from a saved world with a matching key: the colliders are the entity's.
            rec.before = copyOf(entity);
          }
        }
        if (proxy && spec.type === "dynamic") {
          // Its entity holds what the last step wrote back until a replay or a state update
          // changes it, so the steps between carry it on as the room's body: falling, bouncing
          // and pushed by the predicted body. Reckoning draws it from there.
          if (same(entity, spec.names, rec.values)) continue;
          poseProxy(rec, entity, world.stateTick ?? 0, tick, dt);
          touched.add(rec);
          moved = true;
          continue;
        }
        if (same(entity, spec.names, rec.values)) continue;
        const now = read(entity, spec.names);
        const changed = new Set<Group>();
        let at = 0;
        for (const g of spec.groups) {
          const n = dim.fields[g].length;
          for (let i = at; i < at + n; i++) if (now[i] !== rec.values[i]) changed.add(g);
          at += n;
        }
        place(rec, now, (g) => changed.has(g), true);
        if (proxy) state.glided = true;
        rec.values = now;
        if (spec.type === "fixed") state.unseen = true;
        else if (!proxy && spec.type !== "dynamic" && changed.has("position")) teleported(state, rec);
        if (!proxy) touched.add(rec);
        moved = true;
      }
    }
    for (const rec of state.recs.values()) {
      if (rec.seen !== stamp) {
        remove(state, rec);
        moved = true;
      }
    }
    return moved;
  }

  function hasDynamic(state: State): boolean {
    for (const rec of state.recs.values()) if (rec.spec.type === "dynamic") return true;
    return false;
  }

  /**
   * Clears the velocity of every body of type kinematic, keeping where it moves to in this step, which works
   * its velocity out again. Rapier's character controller carries a character by the velocity of
   * a kinematic body it hits, which is the body's move in the last step: a tick late, only on
   * ticks its cast happens to hit, and after a replay's teleport left over from the run before,
   * so a client would carry a rider differently from the room. Without it, a game carries riders
   * in `control`, from what it knows of the platform this tick. A position-based body ignores a
   * velocity set on it, so it's set as a velocity-based one.
   */
  function calm(state: State): void {
    state.calmed = true;
    for (const rec of state.recs.values()) {
      // A character's own body is left: switching its type unsettles the controller's next move.
      if (rec.spec.type !== "kinematic") continue;
      const b = rec.body;
      if (dim.get(b, "velocity").every((v) => v === 0) && dim.get(b, "spin").every((v) => v === 0)) continue;
      const to = b.nextTranslation();
      const turn = b.nextRotation();
      b.setBodyType(R.RigidBodyType.KinematicVelocityBased, false);
      dim.set(b, "velocity", dim.fields.velocity.map(() => 0), false);
      dim.set(b, "spin", dim.fields.spin.map(() => 0), false);
      b.setBodyType(R.RigidBodyType.KinematicPositionBased, false);
      b.setNextKinematicTranslation(to);
      b.setNextKinematicRotation(turn);
    }
  }

  function controllerOf(state: State, spec: Compiled): any {
    let c = state.controllers.get(spec);
    if (!c) {
      c = state.world.createCharacterController(0.01);
      spec.character?.(c);
      state.controllers.set(spec, c);
    }
    return c;
  }

  function control(state: State, rec: Rec, input: unknown, dt: number, tick: number): void {
    const spec = rec.spec;
    const ctl = {
      tick,
      entity: rec.entity,
      body: rec.body,
      world: state.world,
      move: (...args: (number | ((collider: any) => boolean))[]) => {
        if (spec.type !== "character") throw new Error(`move is for character bodies; ${spec.kind.name} is ${spec.type}`);
        const filter = typeof args.at(-1) === "function" ? (args.pop() as (collider: any) => boolean) : undefined;
        if (!state.calmed) calm(state);
        const delta = args as number[];
        const controller = controllerOf(state, spec);
        // The controller's query takes no groups of its own, so without these a character would
        // walk into colliders its groups say it doesn't collide with.
        const collider = rec.body.collider(0);
        const groups = collider.collisionGroups();
        controller.computeColliderMovement(collider, dim.vector(delta), undefined, groups, filter);
        let m = dim.array(controller.computedMovement());
        let grounded = controller.computedGrounded() as boolean;
        // The controller lifts a character off what it touches by its normal nudge factor, and
        // snapping to the ground pulls it back down. Standing across an edge between voxels,
        // tiles or a box's faces, that moves it up and down every tick, so it would never
        // settle. A grounded movement no longer than twice the nudge is dropped while the
        // character isn't trying to go sideways; a falling one never is, so a character can't
        // stall in the air. One trying to go sideways keeps it: at some positions on flat ground
        // the controller moves a running capsule only by the nudge, and dropped, the character
        // would ask from the same position every tick and never move again.
        const still = 2 * controller.normalNudgeFactor();
        const up = dim.array(controller.up());
        const along = delta.reduce((sum, v, i) => sum + v * up[i]!, 0);
        const sideways = Math.hypot(...delta.map((v, i) => v - along * up[i]!));
        // Pushed into a wall within the controller's offset of it, the controller stops the whole
        // move at the wall rather than sliding along it, so a character jumping or falling
        // against a wall it runs into would hang there. Asked again for only the sideways move it
        // managed, it slides the rest.
        const movedAlong = m.reduce((sum, v, i) => sum + v * up[i]!, 0);
        const movedSide = m.map((v, i) => v - movedAlong * up[i]!);
        if (!grounded && Math.abs(movedAlong - along) > still && Math.hypot(...movedSide) < sideways - still) {
          controller.computeColliderMovement(collider, dim.vector(movedSide.map((v, i) => v + along * up[i]!)), undefined, groups, filter);
          m = dim.array(controller.computedMovement());
          grounded = controller.computedGrounded() as boolean;
        }
        if (grounded && sideways <= still && m.every((v) => Math.abs(v) <= still)) return grounded;
        const at = dim.get(rec.body, "position");
        rec.body.setNextKinematicTranslation(dim.vector(at.map((v, i) => v + m[i]!)));
        return grounded;
      },
    };
    spec.control!(ctl, input, dt);
  }

  function writeBack(rec: Rec): void {
    const out = rec.entity as unknown as Record<string, number>;
    let at = 0;
    for (const g of rec.spec.groups) {
      const values = dim.get(rec.body, g);
      let changed = false;
      dim.fields[g].forEach((n, i) => {
        out[n] = values[i]!;
        changed ||= rec.values[at + i] !== out[n];
        rec.values[at + i] = out[n]!;
      });
      // Rapier keeps a rotation as a unit complex number or quaternion, and a client's replay
      // rebuilds it from the fields. Rebuilding it here too keeps the room and the replay on the
      // same bits, where they would otherwise drift apart by an ulp a tick. Only when the fields
      // changed: setting a pose, even the same one, keeps a body from falling asleep.
      if (g === "rotation" && changed) dim.set(rec.body, g, rec.values.slice(at, at + values.length), false);
      at += values.length;
    }
  }

  function active(state: State, into: Set<Rec>): void {
    state.world.forEachActiveRigidBody((b: any) => {
      const rec = state.byHandle.get(b.handle);
      if (rec && (!rec.proxy || rec.spec.type === "dynamic")) into.add(rec);
    });
  }

  return {
    parseInput: options.parseInput,
    step(world, inputs, dt, tick) {
      const state = stateOf(world);
      state.world.timestep = dt;
      state.calmed = false;
      const touched = new Set<Rec>();
      if (sync(state, world, touched, tick, dt)) state.world.propagateModifiedBodyPositionsToColliders();
      if (state.unseen) {
        // A step of no time adds them and moves nothing; without it, a character on ground
        // made this tick, as on every wake, would sink into it by a tick's fall.
        state.world.timestep = 0;
        state.world.step();
        state.world.timestep = dt;
        state.unseen = false;
      }
      // By kind in the order of `bodies`, so a body can read where one listed before it moves
      // this tick, as a character does its platform's next pose; bodies are made in no set order.
      for (const spec of specs) {
        if (!spec.control || spec.type === "fixed") continue;
        for (const rec of state.recs.values()) {
          if (rec.spec !== spec || rec.proxy) continue;
          const player = spec.player?.(rec.entity);
          control(state, rec, player === undefined ? undefined : inputs.get(player), dt, tick);
          if (!rec.body.isSleeping()) touched.add(rec);
        }
      }
      // Stepping a world whose bodies all sleep changes nothing.
      if (state.awake.size === 0 && touched.size === 0 && !state.glided) return;
      state.glided = false;
      state.world.step();
      // A body that fell asleep in this step still moved in it, so it's written too.
      const moved = new Set([...state.awake, ...touched]);
      state.awake = new Set();
      active(state, state.awake);
      for (const rec of state.awake) moved.add(rec);
      for (const rec of moved) if (rec.spec.type !== "fixed") writeBack(rec);
    },
    save(world) {
      const state = states.get(world);
      // Without dynamic bodies, every body's state is in its entity's fields, and `load` makes
      // the world again from them. A saved world holds every collider, about 4.5 KB for a
      // 16 x 32 x 16 voxel chunk, which can double a voxel room's state.
      if (!state || !hasDynamic(state)) return undefined;
      const bytes: Uint8Array = state.world.takeSnapshot();
      const head = new DataView(new ArrayBuffer(5 + state.recs.size * 12));
      head.setUint8(0, SAVE_FORMAT);
      head.setUint32(1, state.recs.size, true);
      let at = 5;
      for (const rec of state.recs.values()) {
        head.setUint32(at, rec.id, true);
        head.setFloat64(at + 4, rec.body.handle, true);
        at += 12;
      }
      // Without its key, a restored body's colliders would be made again on wake in case they
      // were older than the entity. Only primitives survive JSON and compare with `!==`.
      const keys = [...state.recs.values()].map((r) => (["number", "string", "boolean"].includes(typeof r.key) ? r.key : null));
      const json = new TextEncoder().encode(JSON.stringify(keys));
      const out = new Uint8Array(head.byteLength + 4 + json.length + bytes.length);
      out.set(new Uint8Array(head.buffer), 0);
      new DataView(out.buffer).setUint32(head.byteLength, json.length, true);
      out.set(json, head.byteLength + 4);
      out.set(bytes, head.byteLength + 4 + json.length);
      return out;
    },
    load(saved, world) {
      if (!(saved instanceof Uint8Array) || (saved[0] !== 1 && saved[0] !== SAVE_FORMAT)) {
        const state = stateOf(world);
        const touched = new Set<Rec>();
        sync(state, world, touched, 0, 1);
        for (const rec of touched) state.awake.add(rec);
        return;
      }
      const view = new DataView(saved.buffer, saved.byteOffset, saved.byteLength);
      const count = view.getUint32(1, true);
      let start = 5 + count * 12;
      let keys: unknown[] = [];
      if (saved[0] === SAVE_FORMAT) {
        const length = view.getUint32(start, true);
        keys = JSON.parse(new TextDecoder().decode(saved.subarray(start + 4, start + 4 + length)));
        start += 4 + length;
      }
      const state = newState(R.World.restoreSnapshot(saved.subarray(start)));
      state.world.gravity = options.gravity;
      states.set(world, state);
      for (let i = 0; i < count; i++) {
        const id = view.getUint32(5 + i * 12, true);
        const body = state.world.getRigidBody(view.getFloat64(9 + i * 12, true));
        const entity = world.get(id);
        const spec = entity && byKind.get(entity.kind);
        // A body whose kind is gone or changed type in this build is made again from its entity.
        if (!spec || !entity || body.bodyType() !== bodyType(spec.type)) {
          state.world.removeRigidBody(body);
          continue;
        }
        const values = spec.groups.flatMap((g) => dim.get(body, g));
        const rec: Rec = { id, spec, body, proxy: false, values, entity, seen: 0, key: keys[i] ?? UNKNOWN, before: undefined };
        state.recs.set(id, rec);
        state.byHandle.set(body.handle, rec);
      }
      active(state, state.awake);
      // Entities are the truth: a body whose entity changed after the save is moved to it.
      const touched = new Set<Rec>();
      if (sync(state, world, touched, 0, 1)) state.world.propagateModifiedBodyPositionsToColliders();
      for (const rec of touched) state.awake.add(rec);
    },
    release(world) {
      const state = states.get(world);
      if (!state) return;
      states.delete(world);
      // Rapier's objects would otherwise wait for finalizers, which free Wasm memory only after
      // several collections; the memory never shrinks, so the room host would keep the peak.
      state.world.free();
    },
    rapierWorld(world) {
      return states.get(world)?.world;
    },
    bodyOf(world, entity) {
      return states.get(world)?.recs.get(typeof entity === "number" ? entity : entity.id)?.body;
    },
    entityOf(world, of) {
      const body = typeof of.parent === "function" ? of.parent() : of;
      const rec = body && states.get(world)?.byHandle.get(body.handle);
      return rec && world.get(rec.id);
    },
  };
}
