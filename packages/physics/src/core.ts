import type { Entity, Kind, Quat, Stepper, World } from "@irtio/protocol";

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
  /** A rotation as Rapier takes it, from its fields' values. */
  rotation(values: number[]): unknown;
  /** Vector `v` turned by the rotation of fields' values `rotation`. */
  turn(rotation: number[], v: readonly number[]): number[];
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
  attach?(entity: any): { to: number; offset: readonly number[] } | undefined;
  /** The quat field that holds the body's rotation, in place of the rotation fields of `Dim`. */
  rotation?: string;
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
  /** The values of `spec.groups` as the entity held them after the stepper last wrote or read them. */
  values: number[];
  entity: Entity;
  seen: number;
  /** What `spec.shapeKey` returned when the colliders were last made or reshaped. */
  key: unknown;
  /** A copy of the entity's values then, for `spec.reshape`. */
  before: Entity | undefined;
  /** While attached: the entity it follows and its offset from it, turned by the parent's rotation. */
  parent: number | undefined;
  offset: readonly number[] | undefined;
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
  /**
   * Bodies put to sleep since the last step, with their gravity scales. Rapier still steps a body
   * in the step after it's put to sleep, without its contacts, so it would fall through what it
   * rests on by a tick of gravity; it's stepped without gravity.
   */
  lulled: Map<Rec, number>;
  /** Whether kinematic bodies' velocities were cleared this step, before a character's first move. */
  calmed: boolean;
  /** With accurate contacts, on a prediction world: the room tick of the state its last step ran from. */
  stateTick: number | undefined;
  /** The tick of the last step. */
  tick: number;
  /**
   * Copies of the Rapier world after the step of their tick, only for `stateTick` and the tick
   * after it, from which the next replay starts. Client memory only, never room state.
   */
  copies: Map<number, Copy>;
  /** Proxies' tracks, by entity, while a step after a restore makes their bodies again. */
  tracks: Map<number, Track> | undefined;
  /** Whether replays restore copies now: always with "accurate", until it falls back with "auto". */
  accurate: boolean;
  /** With "auto", while accurate: the share of a core the steps took in each of the last seconds. */
  shares: number[];
  /** The milliseconds steps took, and the seconds of the room's clock live steps stepped, since the last share. */
  spent: number;
  played: number;
  /** Why "auto" fell back to "fast", for `status`. */
  switched: string | undefined;
  /** What each character's controller hit in the last step, by the character's record. */
  hits: Map<Rec, Set<Rec>>;
  /** The dynamic bodies each body's `control` applied a force or impulse to in the last step. */
  pulled: Map<Rec, Set<Rec>>;
  /** On a prediction world, the body whose `control` is running. */
  driving: Rec | undefined;
  /** Whether this is a prediction world, the only kind whose hits and pushes `touching` reads. */
  predicting: boolean;
  /** On a prediction world, the local player, once a step has had its input. */
  local: string | undefined;
  /** Whether the warning about a body the local player drives that isn't a root was given. */
  warned: boolean;
  /** Bodies following a parent now. */
  attached: Set<Rec>;
  /** Bodies given a force or torque since the last step, which Rapier keeps until it's reset. */
  forced: Set<Rec>;
  /** On a prediction world, the IDs of its roots in this step. */
  roots: Set<number> | undefined;
  /** The tick being stepped. */
  stepping: number;
  /** By the ID of each body a root's `control` pushed: the root's ID, the last tick it did and how many ticks running. */
  streaks: Map<number, { by: number; tick: number; count: number }>;
  /** Whether the warning about a root's `control` pulling another body was given. */
  pullWarned: boolean;
  /** On a prediction world, the other players whose held inputs the step has, or undefined in a room that holds none. */
  held: ReadonlySet<string> | undefined;
}

/** The Rapier body methods through which a `control` pushes or pulls another body. */
const PUSHES = ["applyImpulse", "applyImpulseAtPoint", "applyTorqueImpulse", "addForce", "addForceAtPoint", "addTorque", "setLinvel", "setAngvel"] as const;
/** Those of PUSHES whose force Rapier keeps applying every step until it's reset. */
const FORCES = new Set<string>(["addForce", "addForceAtPoint", "addTorque"]);
/**
 * Ticks running a root's `control` may push or pull one other body, in a room that holds no
 * inputs, before the warning that other clients don't predict the pull: half a second at 30 Hz,
 * longer than a kick or a shove.
 */
const PULL_TICKS = 15;

/** The world and record of each dynamic body, for the pushes `touching` counts. */
const owners = new WeakMap<object, { state: State; rec: Rec }>();
const patched = new WeakSet<object>();
/** Metres a second below which a body outside the bubble that a member touches counts as at rest. */
const MOVING = 0.05;
/** A set of each prediction's `world.roots`, which the prediction keeps while its roots stay, for the lookups of every step. */
const rootSets = new WeakMap<readonly number[], Set<number>>();

/**
 * Wraps the methods of PUSHES on Rapier's body class, once per engine, to note each force on a
 * dynamic body, which a step resets, and each push a `control` makes on a prediction world to a
 * dynamic body other than its own. Rapier hands out one object per body, from `getRigidBody`,
 * `collider.parent()` and queries alike, so this catches every way a game reaches it.
 */
function watchPushes(R: any): void {
  const proto = R.RigidBody.prototype;
  if (patched.has(proto)) return;
  patched.add(proto);
  for (const name of PUSHES) {
    const method = proto[name];
    const force = FORCES.has(name);
    proto[name] = function (this: object, ...args: unknown[]) {
      const owner = owners.get(this);
      if (owner && force) owner.state.forced.add(owner.rec);
      const by = owner?.state.driving;
      if (by && by !== owner.rec) {
        let set = owner.state.pulled.get(by);
        if (!set) owner.state.pulled.set(by, (set = new Set()));
        set.add(owner.rec);
        streak(owner.state, by, owner.rec);
      }
      return method.apply(this, args);
    };
  }
}

/**
 * Counts the ticks running a root's `control` pushes or pulls `target`, and warns once when it
 * keeps on in a room that holds no inputs: other players' clients never run that control, so they
 * don't predict the pull. Replays step ticks already counted, which neither add to a streak nor
 * break it.
 */
function streak(state: State, by: Rec, target: Rec): void {
  if (state.pullWarned || state.held || !state.roots?.has(by.id) || state.roots.has(target.id)) return;
  if (state.streaks.size > 256) for (const [id, s] of state.streaks) if (s.tick < state.stepping - 1) state.streaks.delete(id);
  const s = state.streaks.get(target.id);
  if (s && state.stepping <= s.tick) return;
  const count = s?.by === by.id && state.stepping === s.tick + 1 ? s.count + 1 : 1;
  state.streaks.set(target.id, { by: by.id, tick: state.stepping, count });
  if (count < PULL_TICKS) return;
  state.pullWarned = true;
  console.warn(
    `irt: ${by.spec.kind.name} ${by.id}'s control has pushed or pulled ${target.spec.kind.name} ${target.id} for ${count} ticks running. ` +
      `Other players' clients run this player's control only with the input held, so they don't predict it; list the input fields it reads, such as an aim, in defineSchema's held.`,
  );
}

/** A prediction world's Rapier world and records as they were after one step. */
interface Copy {
  bytes: Uint8Array;
  recs: { id: number; handle: number; userData: unknown; spec: Compiled; proxy: boolean; values: number[]; entity: Entity; key: unknown; before: Entity | undefined; parent: number | undefined; offset: readonly number[] | undefined }[];
}

/**
 * How a prediction's replays treat Rapier's contact state: "accurate" restores the client's own
 * world as it was at the room's tick, "fast" carries on with the world as the newest step left it,
 * and "auto" is "accurate" until it costs the client too much, and "fast" from then on.
 */
export type Contacts = "accurate" | "fast" | "auto";

const DEFAULT_CONTACTS: Contacts = "auto";

/**
 * With "auto", the largest copy of a prediction's Rapier world kept, in bytes. A copy is made per
 * state update, so this is also what the garbage collector frees: up to 30 MB a second at 30
 * updates a second. A deterministic limit, the same on every device, for the cost that a timer
 * doesn't see.
 */
const AUTO_COPY_BYTES = 1 << 20;
/**
 * With "auto", the share of a core a prediction's steps may take, median over AUTO_SECONDS
 * seconds, before it stops restoring copies.
 */
const AUTO_SHARE = 0.15;
const AUTO_SECONDS = 5;

/**
 * How far a resting body may be from the room's pose and still be put to sleep where it is:
 * REST_SHARE of Rapier's allowed linear error, and REST_TURN radians. A stack left a millimetre
 * off the room's overlaps itself, and the solver pushes it apart when it next wakes.
 */
const REST_SHARE = 0.1;
const REST_TURN = 0.001;

/** 1 has no shape keys; 2 adds them as JSON after the table of bodies. */
const SAVE_FORMAT = 2;

export interface Options {
  gravity: unknown;
  bodies: readonly Spec[];
  parseInput?(raw: unknown): unknown;
  contacts?: Contacts;
}

export interface PhysicsStepper extends Stepper<any> {
  release(world: World): void;
  rapierWorld(world: World): any;
  bodyOf(world: World, entity: Entity | number): any;
  entityOf(world: World, of: any): Entity | undefined;
  contactsIn(world: World): "accurate" | "fast" | undefined;
  touching(world: World, reach?: number): number[];
  disturbed(world: World, members: ReadonlySet<number>): number[];
  attached(world: World): number[];
  pulled(world: World): number[];
}

function compile(spec: Spec, dim: Dim): Compiled {
  const { kind } = spec;
  if (spec.attach && spec.type !== "dynamic") throw new Error(`${kind.name} is ${spec.type}; attach is for dynamic bodies`);
  if (spec.rotation !== undefined) checkQuat(spec, dim);
  const groups: Group[] = [];
  for (const g of GROUPS) {
    // Only a dynamic body's velocity is its own; on other types the fields are game state.
    if ((g === "velocity" || g === "spin") && spec.type !== "dynamic") continue;
    if (g === "rotation" && spec.rotation !== undefined) {
      groups.push(g);
      continue;
    }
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
  return { ...spec, groups };
}

function checkQuat(spec: Spec, dim: Dim): void {
  const { kind, rotation: name } = spec;
  if (dim.fields.rotation.length !== 4) throw new Error(`${kind.name}'s body has rotation, which is for 3D bodies; a 2D body takes its rotation from an angle field named angle`);
  const i = kind.fieldIndex.get(name!);
  if (i === undefined) throw new Error(`${kind.name}'s body has rotation ${JSON.stringify(name)}, but ${kind.name} has no field ${name}`);
  const f = kind.fields[i]!;
  if (f.type !== "quat") throw new Error(`${kind.name}.${name} must be a quat field to hold a body's rotation`);
  if (f.writable) throw new Error(`${kind.name}.${name} is writable, but physics writes it every tick, so the owner would be corrected every tick`);
  const four = dim.fields.rotation.filter((n) => kind.fieldIndex.has(n));
  if (four.length > 0) throw new Error(`${kind.name} has ${four.join(", ")} and its body has rotation ${JSON.stringify(name)}; physics takes a body's rotation from one, so drop the f32 fields or the rotation option`);
}

/**
 * Whether a body moves by its `control` alone, as a moving platform does, so a client steps it
 * as the room does rather than holding it where the room last put it: a predicted character
 * riding it would otherwise be carried by a platform a round trip in the past.
 */
function scripted(spec: Compiled, entity: Entity): boolean {
  return spec.type === "kinematic" && spec.control !== undefined && spec.player?.(entity) === undefined;
}

/**
 * Whether a character or kinematic body is another player's whose input the prediction holds: its
 * `control` moves it as a root's does, where a proxy would be posed where the room last had it.
 */
function heldMover(spec: Compiled, entity: Entity, world: World): boolean {
  if (spec.type === "dynamic" || !spec.control || !world.held) return false;
  const player = spec.player?.(entity);
  return player !== undefined && world.held.has(player);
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
  watchPushes(R);
  const contacts = options.contacts ?? DEFAULT_CONTACTS;

  /** The values of an entity's `groups` fields, in order; a quat field gives its x, y, z and w. */
  function read(entity: Entity, spec: Compiled, groups: readonly Group[] = spec.groups): number[] {
    const e = entity as unknown as Record<string, unknown>;
    const out: number[] = [];
    for (const g of groups) {
      if (g === "rotation" && spec.rotation !== undefined) {
        const q = e[spec.rotation] as Quat;
        out.push(q.x, q.y, q.z, q.w);
      } else for (const n of dim.fields[g]) out.push(e[n] as number);
    }
    return out;
  }

  function same(entity: Entity, spec: Compiled, values: readonly number[]): boolean {
    const e = entity as unknown as Record<string, unknown>;
    let at = 0;
    for (const g of spec.groups) {
      if (g === "rotation" && spec.rotation !== undefined) {
        // A quat value is a new object whenever it's set, so its parts are compared.
        const q = e[spec.rotation] as Quat;
        if (q.x !== values[at] || q.y !== values[at + 1] || q.z !== values[at + 2] || q.w !== values[at + 3]) return false;
        at += 4;
      } else for (const n of dim.fields[g]) if (e[n] !== values[at++]) return false;
    }
    return true;
  }

  /** Sets an entity's fields of group `g`. A quat is set only when it changes, as a prediction takes setting one as a move. */
  function write(entity: Entity, spec: Compiled, g: Group, values: readonly number[]): void {
    const e = entity as unknown as Record<string, unknown>;
    if (g !== "rotation" || spec.rotation === undefined) {
      dim.fields[g].forEach((n, i) => (e[n] = values[i]));
      return;
    }
    const [x, y, z, w] = values as [number, number, number, number];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(w)) {
      throw new Error(`${spec.kind.name} ${entity.id}'s body has a rotation that isn't finite, which its quat field ${spec.rotation} can't hold; check the poses, velocities and forces the game gives it for NaN or infinite values`);
    }
    const q = e[spec.rotation] as Quat;
    if (q.x !== x || q.y !== y || q.z !== z || q.w !== w) e[spec.rotation] = { x, y, z, w };
  }

  function newState(world: any): State {
    return { world, recs: new Map(), byHandle: new Map(), controllers: new Map(), awake: new Set(), stamp: 0, unseen: false, glided: false, lulled: new Map(), calmed: false, stateTick: undefined, tick: 0, copies: new Map(), tracks: undefined, accurate: contacts !== "fast", shares: [], spent: 0, played: 0, switched: undefined, hits: new Map(), pulled: new Map(), driving: undefined, predicting: false, local: undefined, warned: false, attached: new Set(), forced: new Set(), roots: undefined, stepping: 0, streaks: new Map(), pullWarned: false, held: undefined };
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

  function addColliders(state: State, spec: Compiled, body: any, entity: Entity): void {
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
    addColliders(state, spec, body, entity);
    const rec: Rec = {
      id: entity.id,
      spec,
      body,
      proxy,
      track: state.tracks?.get(entity.id),
      values: read(entity, spec),
      entity,
      seen: state.stamp,
      key: spec.shapeKey?.(entity),
      before: spec.reshape ? copyOf(entity) : undefined,
      parent: undefined,
      offset: undefined,
    };
    place(rec, rec.values);
    state.recs.set(rec.id, rec);
    state.byHandle.set(body.handle, rec);
    watch(state, rec);
    return rec;
  }

  /**
   * Notes each force or impulse a `control` applies to a dynamic body other than its own, for
   * `touching`. Rapier hands out one object per body, from `getRigidBody`, `collider.parent()`
   * and queries alike, so wrapping its methods catches every way a game reaches it.
   */
  function watch(state: State, rec: Rec): void {
    if (rec.spec.type === "dynamic") owners.set(rec.body, { state, rec });
  }

  function remove(state: State, rec: Rec): void {
    state.world.removeRigidBody(rec.body);
    state.recs.delete(rec.id);
    state.byHandle.delete(rec.body.handle);
    state.awake.delete(rec);
    state.lulled.delete(rec);
    state.hits.delete(rec);
    state.pulled.delete(rec);
    state.attached.delete(rec);
    state.forced.delete(rec);
  }

  /** On a prediction world, the IDs of its roots; undefined on the room. */
  function rootIds(world: World): Set<number> | undefined {
    if (!world.roots) return world.predicted ? new Set([world.predicted.id]) : undefined;
    let set = rootSets.get(world.roots);
    if (!set) rootSets.set(world.roots, (set = new Set(world.roots)));
    return set;
  }

  /** The bodies attached to any of `ids`, directly or through other attached bodies, not in `ids`. */
  function attachedTo(state: State, ids: ReadonlySet<number>): number[] {
    const held = new Set(ids);
    const out: number[] = [];
    for (let grew = true; grew; ) {
      grew = false;
      for (const rec of state.attached) {
        if (held.has(rec.id) || !held.has(rec.parent!)) continue;
        held.add(rec.id);
        out.push(rec.id);
        grew = true;
      }
    }
    return out;
  }

  /** The entity a body follows now, if its kind attaches and that entity is in `world` with a body. */
  function attachment(spec: Compiled, entity: Entity, world: World): { to: number; offset: readonly number[] } | undefined {
    const a = spec.attach?.(entity);
    if (!a || a.to === entity.id) return undefined;
    const parent = world.get(a.to);
    return parent && byKind.has(parent.kind) ? a : undefined;
  }

  /**
   * Makes a body follow another: kinematic, its colliders off, posed from its parent after each
   * step. Its type is switched in place, so its handle, and a restored copy's, stay the same.
   * Returns whether it's newly attached or to another parent or offset, so the step must run to
   * pose it. Colliders are turned off every time, as a reshape makes them again.
   */
  function hold(state: State, rec: Rec, a: { to: number; offset: readonly number[] }): boolean {
    state.attached.add(rec);
    const changed = rec.parent !== a.to || rec.offset!.length !== a.offset.length || a.offset.some((v, i) => v !== rec.offset![i]);
    if (rec.parent === undefined) rec.body.setBodyType(R.RigidBodyType.KinematicPositionBased, false);
    for (let i = 0; i < rec.body.numColliders(); i++) rec.body.collider(i).setEnabled(false);
    rec.parent = a.to;
    rec.offset = a.offset;
    return changed;
  }

  /**
   * Lets an attached body go where its fields say, at the velocity they hold: what the steps
   * attached wrote, the same on the room and in a replay from the room's state.
   */
  function letGo(state: State, rec: Rec, entity: Entity): void {
    state.attached.delete(rec);
    rec.parent = undefined;
    rec.offset = undefined;
    rec.body.setBodyType(bodyType(rec.spec.type), true);
    for (let i = 0; i < rec.body.numColliders(); i++) rec.body.collider(i).setEnabled(true);
    const values = read(entity, rec.spec);
    let at = 0;
    for (const g of rec.spec.groups) {
      const n = dim.fields[g].length;
      dim.set(rec.body, g, values.slice(at, at + n));
      at += n;
    }
    rec.values = values;
  }

  /**
   * Poses attached bodies from their parents, which this step moved, parents before children,
   * and writes their fields, with a velocity of the parent's move over the step, which a body
   * let go flies on at. The offset turns with a parent that has rotation fields, and the body
   * takes the parent's rotation if it has rotation fields too. A body whose fields this leaves as they were isn't moved,
   * so it sleeps with its parent. Bodies attached in a loop stay where they are.
   */
  function poseAttached(state: State, dt: number): void {
    if (state.attached.size === 0) return;
    const np = dim.fields.position.length;
    // Where each attached body was before this step, for its children's velocity; for the others,
    // writeBack hasn't run yet, so their values still hold it.
    const was = new Map<Rec, number[]>();
    const visiting = new Set<Rec>();
    const pose = (rec: Rec): void => {
      if (was.has(rec) || visiting.has(rec)) return;
      const parent = state.recs.get(rec.parent!);
      if (!parent) return;
      visiting.add(rec);
      if (parent.parent !== undefined) pose(parent);
      visiting.delete(rec);
      if (parent.parent !== undefined && !was.has(parent)) return;
      was.set(rec, rec.values.slice(0, np));
      const p = dim.get(parent.body, "position");
      const turn = parent.spec.groups.includes("rotation") ? dim.get(parent.body, "rotation") : undefined;
      const offset = turn ? dim.turn(turn, rec.offset!) : rec.offset!;
      const to = p.map((v, i) => v + (offset[i] ?? 0));
      const turns = turn !== undefined && rec.spec.groups.includes("rotation");
      const before = was.get(parent) ?? parent.values.slice(0, np);
      write(rec.entity, rec.spec, "position", to);
      if (turns) write(rec.entity, rec.spec, "rotation", turn);
      if (rec.spec.groups.includes("velocity")) write(rec.entity, rec.spec, "velocity", p.map((v, i) => (v - before[i]!) / dt));
      if (rec.spec.groups.includes("spin")) write(rec.entity, rec.spec, "spin", dim.fields.spin.map(() => 0));
      // As the fields store them, so the next sync sees no change.
      const now = read(rec.entity, rec.spec);
      if (now.every((v, i) => v === rec.values[i])) return;
      rec.values = now;
      dim.set(rec.body, "position", to, false);
      rec.body.setNextKinematicTranslation(dim.vector(to));
      if (turns) {
        // As the fields store it, as writeBack poses a body, so a replay posing it from them agrees.
        const stored = rec.values.slice(np, np + dim.fields.rotation.length);
        dim.set(rec.body, "rotation", stored, false);
        rec.body.setNextKinematicRotation(dim.rotation(stored));
      }
    };
    for (const rec of state.attached) pose(rec);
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
      addColliders(state, spec, body, entity);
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
   * `stateTick` has stopped. In 2D the angle is extrapolated too; in 3D rotation isn't. A proxy
   * the room has at rest may be put to sleep instead, returning false, since the step then has
   * nothing of it to write.
   */
  function poseProxy(state: State, rec: Rec, entity: Entity, stateTick: number, tick: number, dt: number, touched: Set<Rec>): boolean {
    const rotates = rec.spec.groups.includes("rotation");
    const np = dim.fields.position.length;
    const pose = read(entity, rec.spec, poseGroups(rec.spec));
    const t = follow(rec, pose, stateTick);
    if (resting(rec, entity, t, stateTick) && settle(state, rec, pose, touched)) return false;
    const angle = rotates && dim.fields.rotation.length === 1;
    const prev = t.prev;
    const span = t.at - t.prevAt;
    const velocity = rec.spec.groups.includes("velocity") ? read(entity, rec.spec, ["velocity"]) : undefined;
    const spin = angle && rec.spec.groups.includes("spin") ? read(entity, rec.spec, ["spin"])[0]! : undefined;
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
    // In 3D the rotation isn't carried on, but the spin is: a tumbling body posed without it
    // would turn differently from the room's in every step after.
    const spins = !angle && rec.spec.groups.includes("spin") ? read(entity, rec.spec, ["spin"]) : undefined;
    dim.set(rec.body, "spin", angle ? [perTick[np]! / dt] : (spins ?? dim.fields.spin.map(() => 0)));
    return true;
  }

  /** Records where the room's state has a body, and since when. */
  function follow(rec: Rec, pose: number[], stateTick: number): Track {
    const t = rec.track;
    if (!t) return (rec.track = { at: stateTick, pose, prevAt: stateTick, prev: undefined });
    if (pose.some((v, i) => v !== t.pose[i])) {
      t.prev = t.pose;
      t.prevAt = t.at;
      t.pose = pose;
      t.at = stateTick;
    }
    return t;
  }

  /** The groups of a body's position and rotation, which `settle` compares. */
  function poseGroups(spec: Compiled): Group[] {
    return spec.groups.includes("rotation") ? ["position", "rotation"] : ["position"];
  }

  /**
   * Whether the room's state shows a body at rest: its pose unchanged by the update for
   * `stateTick`, and its velocity fields 0, as the room writes them for a sleeping body. A kind
   * without velocity fields needs its pose unchanged for two ticks, so a body at the top of a
   * bounce isn't taken for one at rest.
   */
  function resting(rec: Rec, entity: Entity, t: Track, stateTick: number): boolean {
    if (stateTick - t.at < (rec.spec.groups.includes("velocity") ? 1 : 2)) return false;
    return still(rec.spec, entity);
  }

  /** Whether an entity's velocity fields are all 0, as the room writes them for a sleeping body. */
  function still(spec: Compiled, entity: Entity): boolean {
    const e = entity as unknown as Record<string, number>;
    for (const g of ["velocity", "spin"] as const) {
      if (spec.groups.includes(g) && dim.fields[g].some((n) => e[n] !== 0)) return false;
    }
    return true;
  }

  /**
   * Puts a body the room has asleep to sleep on the client too, where it is, if that's within
   * Rapier's allowed error of the room's pose; returns false, changing nothing, if it isn't, and
   * the body is posed as usual. Moving a sleeping body wakes it in the next step, even with
   * `wakeUp` false, so it isn't moved. Its entity keeps the room's values, and contact with an
   * awake body wakes it as on the room. Rapier alone wouldn't put it to sleep for 2 seconds, and
   * with accurate contacts never while the room's state stands still, since each replay
   * restores a copy from before.
   */
  function settle(state: State, rec: Rec, pose: number[], touched: Set<Rec>): boolean {
    const np = dim.fields.position.length;
    const off = Math.hypot(...dim.get(rec.body, "position").map((v, i) => v - pose[i]!));
    if (off > REST_SHARE * state.world.integrationParameters.normalizedAllowedLinearError * state.world.lengthUnit) return false;
    if (pose.length > np) {
      const r = dim.get(rec.body, "rotation");
      let turn: number;
      if (np === 3) {
        // Of the rotation between them, which grows with the angle where acos of their dot
        // product doesn't, so the rounding of an f32 quaternion's length isn't taken for a turn.
        const [x, y, z, w] = r as [number, number, number, number];
        const [px, py, pz, pw] = pose.slice(np) as [number, number, number, number];
        const vx = pw * x - px * w - py * z + pz * y;
        const vy = pw * y + px * z - py * w - pz * x;
        const vz = pw * z - px * y + py * x - pz * w;
        turn = 2 * Math.atan2(Math.hypot(vx, vy, vz), Math.abs(px * x + py * y + pz * z + pw * w));
      } else {
        const d = r[0]! - pose[np]!;
        turn = Math.abs(d - 2 * Math.PI * Math.round(d / (2 * Math.PI)));
      }
      if (turn > REST_TURN) return false;
    }
    dim.set(rec.body, "velocity", dim.fields.velocity.map(() => 0), false);
    dim.set(rec.body, "spin", dim.fields.spin.map(() => 0), false);
    if (!state.lulled.has(rec)) state.lulled.set(rec, rec.body.gravityScale());
    rec.body.setGravityScale(0, false);
    rec.body.sleep();
    // Or the step would write the body's pose back over the room's.
    state.awake.delete(rec);
    touched.delete(rec);
    rec.values = read(rec.entity, rec.spec);
    return true;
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
    const roots = rootIds(world);
    let moved = false;
    for (const spec of specs) {
      for (const entity of world.all(spec.kind)) {
        const proxy = roots !== undefined && spec.type !== "fixed" && !roots.has(entity.id) && !scripted(spec, entity) && !heldMover(spec, entity, world);
        let rec = state.recs.get(entity.id);
        if (rec && (rec.spec !== spec || rec.proxy !== proxy)) {
          remove(state, rec);
          rec = undefined;
        }
        // Checked each step rather than once a body is made, as the local player is known only from a step's input.
        if (proxy && !state.warned && spec.control && state.local !== undefined && spec.player?.(entity) === state.local) {
          state.warned = true;
          console.warn(
            `irt: ${spec.kind.name} ${entity.id} is driven by this player's input but isn't predicted, so its control never runs on this client and it mispredicts. ` +
              `Return it from predict's find with the player's own entity, as find: (room) => [player, ${spec.kind.name.toLowerCase()}].`,
          );
        }
        if (!rec) {
          rec = create(state, spec, entity, proxy);
          const a = attachment(spec, entity, world);
          if (a) {
            hold(state, rec, a);
            touched.add(rec);
            moved = true;
            continue;
          }
          if (!proxy) touched.add(rec);
          else if (spec.type === "dynamic") {
            poseProxy(state, rec, entity, world.stateTick ?? 0, tick, dt, touched);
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
        const a = attachment(spec, entity, world);
        if (a) {
          // Posed in the step, which would be skipped if every body slept.
          if (hold(state, rec, a)) {
            touched.add(rec);
            moved = true;
          }
          continue;
        }
        if (rec.parent !== undefined) {
          letGo(state, rec, entity);
          touched.add(rec);
          moved = true;
          continue;
        }
        if (proxy && spec.type === "dynamic") {
          // Its entity holds what the last step wrote back until a replay or a state update
          // changes it, so the steps between carry it on as the room's body: falling, bouncing
          // and pushed by the predicted body. Reckoning draws it from there.
          if (same(entity, spec, rec.values)) continue;
          if (poseProxy(state, rec, entity, world.stateTick ?? 0, tick, dt, touched)) touched.add(rec);
          moved = true;
          continue;
        }
        if (same(entity, spec, rec.values)) continue;
        if (roots?.has(entity.id) && spec.type === "dynamic" && spec.groups.includes("velocity")) {
          // As a proxy is, so a body the room holds still for a tick while awake, as a top-down
          // game's control might, isn't taken for one asleep.
          const pose = read(entity, spec, poseGroups(spec));
          const t = follow(rec, pose, world.stateTick ?? 0);
          if (resting(rec, entity, t, world.stateTick ?? 0) && settle(state, rec, pose, touched)) continue;
        }
        const now = read(entity, spec);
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

  function control(state: State, rec: Rec, input: unknown, dt: number, tick: number, world: World, player: string | undefined): void {
    const spec = rec.spec;
    const ctl = {
      tick,
      emit: (event: Kind<any>, values: Record<string, unknown> = {}) => {
        if (!player) throw new Error(`emit ${event.name}: ${spec.kind.name} ${rec.entity.id}'s body has no player to emit for; body()'s player gives none for it`);
        world.emit(event, values, { by: player });
      },
      entity: rec.entity,
      body: rec.body,
      world: state.world,
      bodyOf: (of: Entity | number) => state.recs.get(typeof of === "number" ? of : of.id)?.body,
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
        for (let i = 0; state.predicting && i < controller.numComputedCollisions(); i++) {
          const hit = state.byHandle.get(controller.computedCollision(i)?.collider?.parent()?.handle);
          if (!hit) continue;
          let set = state.hits.get(rec);
          if (!set) state.hits.set(rec, (set = new Set()));
          set.add(hit);
        }
        if (grounded && sideways <= still && m.every((v) => Math.abs(v) <= still)) return grounded;
        const at = dim.get(rec.body, "position");
        rec.body.setNextKinematicTranslation(dim.vector(at.map((v, i) => v + m[i]!)));
        return grounded;
      },
    };
    if (state.predicting) state.driving = rec;
    try {
      spec.control!(ctl, input, dt);
    } finally {
      state.driving = undefined;
    }
  }

  /** The bodies of each kind with a `control`, by entity ID, which is the same on the room and every client. */
  function drivers(state: State): Map<Compiled, Rec[]> {
    const out = new Map<Compiled, Rec[]>();
    for (const rec of state.recs.values()) {
      if (rec.spec.type === "fixed" || !rec.spec.control) continue;
      let list = out.get(rec.spec);
      if (!list) out.set(rec.spec, (list = []));
      list.push(rec);
    }
    for (const list of out.values()) list.sort((a, b) => a.id - b.id);
    return out;
  }

  function writeBack(rec: Rec): void {
    let at = 0;
    for (const g of rec.spec.groups) {
      write(rec.entity, rec.spec, g, dim.get(rec.body, g));
      // As the fields store them, rounded to f32. Rapier keeps a rotation within 1e-6 of unit
      // length, which a quat field stores as is, so it holds what four f32 fields would.
      const values = read(rec.entity, rec.spec, [g]);
      let changed = false;
      values.forEach((v, i) => {
        changed ||= rec.values[at + i] !== v;
        rec.values[at + i] = v;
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

  function stepWorld(state: State, world: World, inputs: ReadonlyMap<string, unknown>, dt: number, tick: number): void {
    state.world.timestep = dt;
    state.predicting = world.stateTick !== undefined;
    state.held = world.held;
    if (state.predicting) for (const player of inputs.keys()) if (!world.held?.has(player)) state.local = player;
    state.calmed = false;
    state.hits.clear();
    state.pulled.clear();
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
    state.roots = rootIds(world);
    state.stepping = tick;
    // By kind in the order of `bodies`, so a body can read where one listed before it moves
    // this tick, as a character does its platform's next pose. Within a kind by entity ID: a
    // client makes bodies in another order than the room, and one body's push changes the
    // velocity the next one's reads.
    const order = drivers(state);
    for (const spec of specs) {
      if (!spec.control) continue;
      for (const rec of order.get(spec) ?? []) {
        const player = spec.player?.(rec.entity);
        // A dynamic proxy is carried on by the steps, so one with no player, or another player's
        // with a held input, is driven as the room drives it.
        if (rec.proxy && !(spec.type === "dynamic" && (player === undefined || world.held?.has(player)))) continue;
        control(state, rec, player === undefined ? undefined : inputs.get(player), dt, tick, world, player);
        if (!rec.body.isSleeping()) touched.add(rec);
      }
    }
    // One woken again, as by its control, steps as it would on the room.
    for (const [rec, scale] of state.lulled) if (!rec.body.isSleeping()) rec.body.setGravityScale(scale, false);
    // Asks Rapier which bodies are awake rather than trusting the records: room code wakes bodies
    // between ticks too, with an impulse, a velocity or wakeUp(), and Rapier's active set holds
    // them only from the next step. A body disabled while awake keeps its sleep flag for good.
    const quiet = state.awake.size === 0 && touched.size === 0 && !state.glided;
    if (quiet) {
      for (const rec of state.recs.values()) {
        if (rec.spec.type !== "fixed" && (!rec.proxy || rec.spec.type === "dynamic") && rec.body.isEnabled() && !rec.body.isSleeping()) touched.add(rec);
      }
    }
    // Stepping a world whose bodies all sleep changes nothing, but for one just put to sleep,
    // which waits for that step whenever it comes, so it runs now while gravity is off.
    const idle = quiet && touched.size === 0 && state.lulled.size === 0;
    if (!idle) state.world.step();
    // A force lasts one step, as an impulse does, wherever it was added, so the room and a replay
    // that restored a copy step alike.
    for (const rec of state.forced) {
      rec.body.resetForces(false);
      rec.body.resetTorques(false);
    }
    state.forced.clear();
    for (const [rec, scale] of state.lulled) rec.body.setGravityScale(scale, false);
    state.lulled.clear();
    if (idle) return;
    poseAttached(state, dt);
    state.glided = false;
    // A body that fell asleep in this step still moved in it, so it's written too.
    const moved = new Set([...state.awake, ...touched]);
    state.awake = new Set();
    active(state, state.awake);
    for (const rec of state.awake) moved.add(rec);
    for (const rec of moved) if (rec.spec.type !== "fixed" && rec.parent === undefined) writeBack(rec);
  }

  /**
   * Puts the Rapier world back as a copy kept it. Proxies keep their tracks, which hold poses
   * newer than the copy's.
   */
  function restore(state: State, copy: Copy): void {
    const tracks = new Map<number, Track>();
    for (const rec of state.recs.values()) if (rec.track) tracks.set(rec.id, rec.track);
    state.tracks = tracks;
    // Frees the character controllers made in it too.
    state.world.free();
    state.controllers.clear();
    state.world = R.World.restoreSnapshot(copy.bytes);
    state.recs.clear();
    state.byHandle.clear();
    for (const c of copy.recs) {
      const body = state.world.getRigidBody(c.handle);
      // Rapier keeps it on the JS object only, so a restored world has none.
      body.userData = c.userData;
      // Sliced again: writeBack changes values in place, and the next replay may restore this copy too.
      const rec: Rec = { id: c.id, spec: c.spec, body, proxy: c.proxy, track: tracks.get(c.id), values: c.values.slice(), entity: c.entity, seen: state.stamp, key: c.key, before: c.before, parent: c.parent, offset: c.offset };
      state.recs.set(rec.id, rec);
      state.byHandle.set(body.handle, rec);
      watch(state, rec);
    }
    state.attached = new Set([...state.recs.values()].filter((r) => r.parent !== undefined));
    state.forced.clear();
    state.awake = new Set();
    active(state, state.awake);
    state.unseen = false;
    state.glided = false;
    state.lulled.clear();
  }

  /**
   * With accurate contacts, on a prediction world, restores the copy for the room's tick at the
   * start of each replay. A warm world carries contact impulses from a later tick into the replay,
   * which the room's world never had at that tick; the copy has the client's own from that tick.
   */
  function beginStep(state: State, world: World, tick: number): void {
    const stateTick = world.stateTick;
    if (!state.accurate || stateTick === undefined) return;
    // A new generation of the room can start from an earlier tick.
    if (state.stateTick !== undefined && stateTick < state.stateTick) state.copies.clear();
    if (stateTick !== state.stateTick || tick <= state.tick) {
      const copy = state.copies.get(stateTick);
      if (copy) restore(state, copy);
      for (const t of state.copies.keys()) if (t !== stateTick && t !== stateTick + 1) state.copies.delete(t);
    }
    state.stateTick = stateTick;
    state.tick = tick;
  }

  function endStep(state: State, world: World, tick: number): void {
    // The room's next state update is normally for this tick. A world without dynamic bodies has
    // no contacts its entities don't hold.
    if (!state.accurate || world.stateTick === undefined || tick !== world.stateTick + 1 || !hasDynamic(state)) return;
    const bytes: Uint8Array = state.world.takeSnapshot();
    if (contacts === "auto" && bytes.length > AUTO_COPY_BYTES) {
      fallBack(state, `a copy of its Rapier world takes ${Math.round(bytes.length / 1024)} KB`, "copy over 1 MB");
      return;
    }
    state.copies.set(tick, {
      bytes,
      recs: [...state.recs.values()].map((r) => ({ id: r.id, handle: r.body.handle, userData: r.body.userData, spec: r.spec, proxy: r.proxy, values: r.values.slice(), entity: r.entity, key: r.key, before: r.before, parent: r.parent, offset: r.offset })),
    });
  }

  /**
   * With "auto", adds a step's time to the second of the room's clock it's in, and falls back to
   * "fast" when the median of the last AUTO_SECONDS took more than AUTO_SHARE of a core. Seconds
   * are the room's, counted by live steps, not the page's: a hidden page catching up, or a test
   * stepping faster than real time, takes the same share of a core per second of play.
   */
  function spend(state: State, world: World, ms: number, dt: number): void {
    state.spent += ms;
    if (world.live) state.played += dt;
    // Within half a step of a second, as 30 steps of 1 / 30 add up to a little under 1.
    if (state.played < 1 - dt / 2) return;
    // A world without dynamic bodies keeps no copies, so accurate costs it nothing to fall back from.
    if (hasDynamic(state)) state.shares.push(state.spent / 1000 / state.played);
    if (state.shares.length > AUTO_SECONDS) state.shares.shift();
    state.spent = 0;
    state.played = 0;
    const median = [...state.shares].sort((x, y) => x - y)[AUTO_SECONDS >> 1]!;
    if (state.shares.length === AUTO_SECONDS && median > AUTO_SHARE) fallBack(state, `its physics took ${Math.round(median * 100)}% of a core`, "over time budget");
  }

  /** Stops restoring copies for the rest of the prediction: a device doesn't get faster mid-game. */
  function fallBack(state: State, why: string, short: string): void {
    state.accurate = false;
    state.switched = short;
    state.copies.clear();
    console.info(`irt: physics({ contacts: "auto" }) is "fast" for this prediction from now on: ${why}.`);
  }

  return {
    parseInput: options.parseInput,
    step(world, inputs, dt, tick) {
      const state = stateOf(world);
      const timed = contacts === "auto" && state.accurate && world.stateTick !== undefined;
      const start = timed ? performance.now() : 0;
      beginStep(state, world, tick);
      try {
        stepWorld(state, world, inputs, dt, tick);
      } finally {
        state.tracks = undefined;
      }
      endStep(state, world, tick);
      if (timed && state.accurate) spend(state, world, performance.now() - start, dt);
    },
    touching(world, reach) {
      const state = states.get(world);
      const ids = rootIds(world);
      const roots = state && ids ? [...ids].flatMap((id) => state.recs.get(id) ?? []) : [];
      if (!state || roots.length === 0) return [];
      // Bodies another player's input drives, and fixed ones, aren't predicted here. A scripted
      // body, such as a platform, is, but what touches it isn't touched by the roots.
      const joins = (r: Rec | undefined): r is Rec => r !== undefined && (r.spec.type === "dynamic" || scripted(r.spec, r.entity)) && r.spec.player?.(r.entity) === undefined && !ids!.has(r.id);
      const found = new Set<Rec>();
      let frontier = roots;
      for (let depth = 0; depth < 2 && frontier.length > 0; depth++) {
        const next: Rec[] = [];
        const add = (r: Rec | undefined) => {
          if (!joins(r) || found.has(r)) return;
          found.add(r);
          if (r.spec.type === "dynamic") next.push(r);
        };
        for (const rec of frontier) {
          for (const hit of state.hits.get(rec) ?? []) add(hit);
          for (const pulled of state.pulled.get(rec) ?? []) add(pulled);
          state.world.impulseJoints.forEachJointHandleAttachedToRigidBody(rec.body.handle, (h: number) => {
            const j = state.world.impulseJoints.get(h);
            add(state.byHandle.get((j.body1().handle === rec.body.handle ? j.body2() : j.body1()).handle));
          });
          for (let i = 0; i < rec.body.numColliders(); i++) {
            const c = rec.body.collider(i);
            state.world.contactPairsWith(c, (other: any) => {
              let touches = false;
              state.world.contactPair(c, other, (m: any) => (touches ||= m.numContacts() > 0));
              if (touches) add(state.byHandle.get(other.parent()?.handle));
            });
          }
        }
        if (depth === 0 && reach) {
          for (const root of roots) {
            state.world.intersectionsWithShape(root.body.translation(), root.body.rotation(), new R.Ball(reach), (other: any) => {
              add(state.byHandle.get(other.parent()?.handle));
              return true;
            });
          }
        }
        frontier = next;
      }
      const out = [...found].map((r) => r.id);
      return [...out, ...attachedTo(state, new Set([...ids!, ...out]))];
    },
    disturbed(world, members) {
      const state = states.get(world);
      const ids = rootIds(world);
      if (!state || !ids) return [];
      // Another player's body, or a moving one outside the bubble, moves by what this client doesn't step right.
      const unpredicted = (r: Rec | undefined) => {
        if (!r || ids.has(r.id) || members.has(r.id)) return false;
        const player = r.spec.player?.(r.entity);
        if (player !== undefined) return player !== state.local;
        if (r.spec.type !== "dynamic" || r.body.isSleeping()) return false;
        const v = r.body.linvel();
        return Math.hypot(v.x, v.y, v.z ?? 0) > MOVING;
      };
      const out: number[] = [];
      for (const id of members) {
        const rec = state.recs.get(id);
        if (!rec || rec.parent !== undefined) continue;
        let hit = false;
        for (let i = 0; i < rec.body.numColliders() && !hit; i++) {
          const c = rec.body.collider(i);
          state.world.contactPairsWith(c, (other: any) => {
            if (hit || !unpredicted(state.byHandle.get(other.parent()?.handle))) return;
            state.world.contactPair(c, other, (m: any) => (hit ||= m.numContacts() > 0));
          });
        }
        if (hit) out.push(id);
      }
      return out;
    },
    pulled(world) {
      const state = states.get(world);
      // A body whose fields hold its whole motion starts the client's step where the room's did;
      // without velocity fields, a proxy's velocity is worked out from its poses.
      const known = (r: Rec) => r.spec.type === "dynamic" && r.spec.player?.(r.entity) === undefined && r.spec.groups.includes("velocity") && (r.spec.groups.includes("spin") || !r.spec.groups.includes("rotation"));
      const ids = rootIds(world);
      if (!state || !ids) return [];
      const found = new Set<Rec>();
      for (const id of ids) {
        const root = state.recs.get(id);
        for (const r of (root && state.pulled.get(root)) ?? []) if (!ids.has(r.id) && known(r)) found.add(r);
      }
      // A body anything but the roots pulled, as another player's control does, moves by what the client holds steady.
      for (const [by, set] of state.pulled) if (!ids.has(by.id)) for (const r of set) found.delete(r);
      const inside = (r: Rec | undefined) => r !== undefined && (ids.has(r.id) || found.has(r) || r.spec.type === "fixed");
      const alone = (rec: Rec) => {
        let joined = false;
        state.world.impulseJoints.forEachJointHandleAttachedToRigidBody(rec.body.handle, () => (joined = true));
        if (joined) return false;
        let outside = false;
        for (let i = 0; i < rec.body.numColliders() && !outside; i++) {
          const c = rec.body.collider(i);
          state.world.contactPairsWith(c, (other: any) => {
            if (outside || inside(state.byHandle.get(other.parent()?.handle))) return;
            state.world.contactPair(c, other, (m: any) => (outside ||= m.numContacts() > 0));
          });
        }
        return !outside;
      };
      // Until none drops out: a body that touched only one that touched something else depended on it.
      for (let dropped = true; dropped; ) {
        dropped = false;
        for (const rec of found) {
          if (alone(rec)) continue;
          found.delete(rec);
          dropped = true;
        }
      }
      return [...found].map((r) => r.id);
    },
    attached(world) {
      const state = states.get(world);
      const ids = rootIds(world);
      return state && ids ? attachedTo(state, ids) : [];
    },
    contactsIn(world) {
      const state = states.get(world);
      return state && world.stateTick !== undefined ? (state.accurate ? "accurate" : "fast") : undefined;
    },
    status(world) {
      const mode = this.contactsIn(world);
      if (!mode) return undefined;
      const switched = states.get(world)?.switched;
      return switched ? `contacts: ${mode} (auto switched: ${switched})` : `contacts: ${mode}`;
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
        const rec: Rec = { id, spec, body, proxy: false, values, entity, seen: 0, key: keys[i] ?? UNKNOWN, before: undefined, parent: undefined, offset: undefined };
        // Which bodies were given a force since the last step isn't saved, so the next step resets them all.
        if (spec.type === "dynamic") state.forced.add(rec);
        state.recs.set(id, rec);
        state.byHandle.set(body.handle, rec);
        watch(state, rec);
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
