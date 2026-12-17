import RAPIER from "@dimforge/rapier3d-compat";
import type { Entity, Kind, Quat, Stepper, ValuesOf, World } from "@irtio/protocol";
import { type BodyType, type Contacts, createPhysics, type Dim, type Spec } from "./core.js";

await RAPIER.init();

export { RAPIER };
export type { BodyType, Contacts };

const dim: Dim = {
  fields: { position: ["x", "y", "z"], rotation: ["qx", "qy", "qz", "qw"], velocity: ["vx", "vy", "vz"], spin: ["wx", "wy", "wz"] },
  get(body: RAPIER.RigidBody, group) {
    if (group === "position") {
      const t = body.translation();
      return [t.x, t.y, t.z];
    }
    if (group === "rotation") {
      const q = body.rotation();
      return [q.x, q.y, q.z, q.w];
    }
    const v = group === "velocity" ? body.linvel() : body.angvel();
    return [v.x, v.y, v.z];
  },
  set(body: RAPIER.RigidBody, group, [a, b, c, d], wake = true) {
    if (group === "position") body.setTranslation({ x: a!, y: b!, z: c! }, wake);
    else if (group === "rotation") body.setRotation({ x: a!, y: b!, z: c!, w: d! }, wake);
    else if (group === "velocity") body.setLinvel({ x: a!, y: b!, z: c! }, wake);
    else body.setAngvel({ x: a!, y: b!, z: c! }, wake);
  },
  vector: ([x, y, z]) => ({ x: x!, y: y!, z: z! }),
  array: (v: RAPIER.Vector) => [v.x, v.y, v.z],
  rotation: ([x, y, z, w]) => ({ x: x!, y: y!, z: z!, w: w! }),
  turn([qx, qy, qz, qw], [x, y, z]) {
    // v + 2w(q × v) + 2q × (q × v), for a unit quaternion q.
    const tx = 2 * (qy! * z! - qz! * y!);
    const ty = 2 * (qz! * x! - qx! * z!);
    const tz = 2 * (qx! * y! - qy! * x!);
    return [x! + qw! * tx + (qy! * tz - qz! * ty), y! + qw! * ty + (qz! * tx - qx! * tz), z! + qw! * tz + (qx! * ty - qy! * tx)];
  },
};

/** What a body's `control` gets each tick. */
export interface Control<K extends Kind<any>> {
  /** The room tick being stepped, as the stepper's `tick`: the same on the room and in a prediction's replay. */
  readonly tick: number;
  /** The body's entity; write its other fields, such as a vertical speed, as game state. */
  readonly entity: Entity<K>;
  readonly body: RAPIER.RigidBody;
  readonly world: RAPIER.World;
  /** Another entity's body in this world, such as one the player drags, or undefined if it has none. */
  bodyOf(entity: Entity | number): RAPIER.RigidBody | undefined;
  /**
   * Moves a character by up to (dx, dy, dz) this tick, sliding along colliders, and returns
   * whether it ends on the ground. Colliders `filter` returns false for are passed through, as a
   * one-way platform is from below. Throws for bodies of other types.
   */
  move(dx: number, dy: number, dz: number, filter?: (collider: RAPIER.Collider) => boolean): boolean;
  /**
   * Emits an event of a kind in the schema's `events` for the body's player, as the stepper's
   * `world.emit` does, so a client predicts it on the live step. Throws for a body with no player.
   */
  emit<E extends Kind<any>>(event: E, values?: Partial<ValuesOf<E>>): void;
}

/** The names of a kind's quat fields. */
type QuatField<K extends Kind<any>> = { [N in keyof ValuesOf<K>]: ValuesOf<K>[N] extends Quat ? N : never }[keyof ValuesOf<K>] & string;

export interface BodyOptions<K extends Kind<any>, I> {
  /**
   * `character` is a kinematic body moved by `move` with Rapier's character controller.
   * `kinematic` is moved by `control` through `body.setNextKinematicTranslation`.
   */
  type: BodyType;
  /** The colliders attached to an entity's body, made when the body is and when `shapeKey` changes. */
  colliders(entity: Entity<K>): RAPIER.ColliderDesc | RAPIER.ColliderDesc[];
  /**
   * A value that changes whenever `colliders` would return different shapes, such as a chunk's
   * edit count, compared with `!==` each tick. When it changes, the body's colliders are
   * updated by `reshape`, or made again without it. Without `shapeKey`, they never change.
   */
  shapeKey?(entity: Entity<K>): unknown;
  /**
   * Updates a body's colliders in place after its `shapeKey` changed, such as with
   * `collider.setVoxel`, where making them again would cost more. `before` is a copy of the
   * entity's values when the colliders were last made or reshaped. Colliders restored from a
   * saved world are made again instead, since what they were made from isn't known.
   */
  reshape?(colliders: RAPIER.Collider[], entity: Entity<K>, before: Entity<K>): void;
  /** Adjusts a body before it's made, such as damping, CCD or gravity scale. */
  body?(desc: RAPIER.RigidBodyDesc, entity: Entity<K>): void;
  /** The player whose input `control` gets. */
  player?(entity: Entity<K>): string | undefined;
  /**
   * Runs each tick before the world steps, kind by kind in the order of `bodies` and by entity ID
   * within a kind: a character listed after a platform reads the platform's `nextTranslation()`
   * for this tick. On the room it runs for every body of the kind. On a client it runs for the
   * prediction's roots with the local input; for other players' bodies with their held input, in
   * a room whose schema declares `held`; and for dynamic and kinematic bodies with no `player`.
   * `input` is undefined when the player sent none for the tick, or the body has no `player`.
   *
   * A pull that lasts, such as a drag's spring toward a point the input aims at, is predicted by
   * other clients when the input fields it reads are held. A force added with `addForce` acts in
   * one step.
   */
  control?(control: Control<K>, input: I | undefined, dt: number): void;
  /**
   * The entity this dynamic body follows, as an item worn or a rider does, and its offset
   * [x, y, z] from that entity's position, or undefined. Read from the entity's fields every step, so
   * the room and a prediction attach and let go at the same tick; the parent must have a body.
   * The offset turns with a parent that has rotation fields, and the body takes its rotation.
   * While attached the body is kinematic with its colliders off, posed after each step from where
   * its parent ended up, and its velocity fields hold its parent's move; let go, it moves on at
   * that velocity. A parent that's deleted or out of a client's view lets it go.
   */
  attach?(entity: Entity<K>): { to: number; offset: readonly [number, number, number] } | undefined;
  /** Configures the character controller of a `character` kind, once per world. */
  character?(controller: RAPIER.KinematicCharacterController): void;
  /**
   * The quat field that holds the body's rotation, in place of four f32 fields qx, qy, qz, qw.
   * Without either, the body doesn't rotate.
   */
  rotation?: QuatField<K>;
}

/** A kind's physics declaration, made with `body`. */
export interface BodySpec<I> {
  readonly kind: Kind<any>;
  readonly type: BodyType;
  control?(control: Control<any>, input: I | undefined, dt: number): void;
}

/** Declares that entities of `kind` have bodies, posed by their x, y, z fields and the quat field `rotation` names, or else qx, qy, qz, qw if present. */
export function body<K extends Kind<any>, I = never>(kind: K, options: BodyOptions<K, I>): BodySpec<I> {
  return { kind, ...options } as BodySpec<I>;
}

export interface PhysicsOptions<I> {
  gravity: { x: number; y: number; z: number };
  bodies: readonly BodySpec<I>[];
  /** As a stepper's `parseInput`: validates an input from a client, on the room only. */
  parseInput?(raw: unknown): I;
  /**
   * How a client's prediction replays contacts; ignored on the room. `"accurate"` keeps a copy of
   * the prediction's Rapier world for the tick the room's next state update is for and starts each
   * replay from it, so contacts replay as the client first predicted them, at the cost of a copy
   * and a restore of the whole Rapier world, fixed bodies included, per replay. `"fast"` carries
   * on with the world as the newest step left it. `"auto"` is `"accurate"` until a copy is over
   * 1 MB or the prediction's physics takes over 15% of a core for 5 seconds, then `"fast"` for the
   * rest of the prediction. Defaults to `"auto"`.
   */
  contacts?: Contacts;
}

export interface PhysicsStepper<I> extends Stepper<I> {
  /** The Rapier world of a room's or prediction's `world`, for queries such as ray casts; undefined before its first step. */
  rapierWorld(world: World): RAPIER.World | undefined;
  /**
   * The body of an entity, by entity or ID, in a room's or prediction's `world`. A body is made
   * in the first step after its entity appears and can be made again, as when it leaves a
   * client's view and comes back, so look it up rather than keep it.
   */
  bodyOf(world: World, entity: Entity | number): RAPIER.RigidBody | undefined;
  /** The entity of a body, or of the body a collider is attached to, such as a ray cast's hit. */
  entityOf(world: World, of: RAPIER.RigidBody | RAPIER.Collider): Entity | undefined;
  /** The contacts a prediction's replays use now, which `"auto"` changes; undefined before its first step. */
  contactsIn(world: World): "accurate" | "fast" | undefined;
  /**
   * On a prediction's `world`, after a step, the entities of the bodies its roots touched in it:
   * dynamic bodies in contact, hit by a character's `move`, pushed or pulled by a root's
   * `control`, or joined to a root, and dynamic bodies those touched; scripted kinematic bodies in
   * contact; and the bodies attached to any of them or to a root. Never a body another player's
   * input drives. With `reach`, also bodies within that distance of a root.
   */
  touching(world: World, reach?: number): number[];
  /**
   * On a prediction's `world`, after a step, those of `members` that touched in it another
   * player's body, or a body outside the bubble that moves, which the client doesn't step right.
   */
  disturbed(world: World, members: ReadonlySet<number>): number[];
  /** On a prediction's `world`, the entities of bodies attached to its roots, directly or through each other. */
  attached(world: World): number[];
  /**
   * On a prediction's `world`, after a step, the entities of the dynamic bodies its roots'
   * `control` pushed or pulled in it, that nothing else pulled and that touched only
   * the roots, each other and fixed bodies. `TestRoom.checkDeterminism` compares them.
   */
  pulled(world: World): number[];
}

/**
 * A stepper that keeps a Rapier 3D world per room. Entity fields are the synced state: each
 * tick it moves bodies to fields written outside it, runs each body's `control`, steps, and
 * writes the poses of moving bodies back. `save` returns the Rapier world as bytes when it has
 * dynamic bodies; otherwise `load` makes it again from the entities.
 */
export function physics<I = unknown>(options: PhysicsOptions<I>): PhysicsStepper<I> {
  return createPhysics(RAPIER, dim, options as unknown as { gravity: unknown; bodies: Spec[] }) as PhysicsStepper<I>;
}

/** Where a target is: an entity, or one from `room.rewind`. Without qx, qy, qz, qw, or a quat `castRay`'s `rotation` reads, it isn't rotated. */
export interface Pose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly qx?: number;
  readonly qy?: number;
  readonly qz?: number;
  readonly qw?: number;
}

/**
 * The nearest of `targets` a ray hits within `maxToi`, each placed at its pose with the shape
 * `shape` gives it, and the time of impact in units of `ray.dir`. A target is turned by what
 * `rotation` returns for it, such as its quat field, or else by its qx, qy, qz, qw; without
 * `rotation`, a target with a quat field and no qw throws a TypeError. It needs no
 * Rapier world, so it checks shots against poses from `room.rewind`. A ray starting inside a
 * shape hits it at 0.
 */
export function castRay<T extends Pose>(
  ray: RAPIER.Ray,
  maxToi: number,
  targets: Iterable<T>,
  shape: (target: T) => RAPIER.Shape,
  rotation?: (target: T) => Quat | undefined,
): { target: T; toi: number } | undefined {
  let best: { target: T; toi: number } | undefined;
  for (const target of targets) {
    if (!rotation && target.qw === undefined) refuseQuat(target);
    const q = rotation?.(target) ?? (target.qw === undefined ? { x: 0, y: 0, z: 0, w: 1 } : { x: target.qx!, y: target.qy!, z: target.qz!, w: target.qw });
    const toi = shape(target).castRay(ray, { x: target.x, y: target.y, z: target.z }, q, best?.toi ?? maxToi, true);
    if (toi >= 0 && (!best || toi < best.toi)) best = { target, toi };
  }
  return best;
}

/** Throws for a target with a quat field, which would otherwise be cast against as unrotated. */
function refuseQuat(target: object): void {
  for (const [name, v] of Object.entries(target)) {
    const q = v as Quat | null;
    if (typeof q !== "object" || q === null || !Object.isFrozen(q) || ![q.x, q.y, q.z, q.w].every((n) => typeof n === "number")) continue;
    throw new TypeError(`castRay: a target has a quat field ${name}, which castRay doesn't read without being told to; pass rotation, such as (t) => t.${name}`);
  }
}

/** A named point of a level: an empty node of its glTF, such as a spawn, placed in the scene. */
export interface LevelPoint {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly rotation: Quat;
}

/** A level's collision mesh and named points, as `trimesh` reads them from `irt physics bake`'s file. */
export interface Level {
  /** The mesh's vertices, x, y and z for each, in the glTF scene's space. */
  readonly vertices: Float32Array;
  /** The mesh's triangles, three indices into `vertices` each. */
  readonly indices: Uint32Array;
  /** The level's points by name. */
  readonly points: ReadonlyMap<string, LevelPoint>;
  /**
   * A hash of the baked file, the same for the same bytes, for a body's `shapeKey`, so a world
   * saved with an earlier bake of the level makes its collider again on wake.
   */
  readonly hash: string;
  /**
   * A new collider description of the whole mesh, for a body at the scene's origin, with
   * Rapier's `FIX_INTERNAL_EDGES_TWO_SIDED`, so bodies sliding across a flat floor of many
   * triangles don't catch on the edges between them, from either side.
   */
  collider(): RAPIER.ColliderDesc;
}

/**
 * Reads a level baked by `irt physics bake`. Throws a TypeError for bytes that aren't one, or
 * that a newer CLI baked in a format this package doesn't read.
 *
 * The format, little-endian, version 1:
 *
 *   0   4 bytes      "IRTL"
 *   4   u16          format version, 1
 *   6   u16          flags: bit 0 set when indices are u32, else u16; no other bits
 *   8   u32          vertex count V
 *   12  u32          triangle count T, at least 1
 *   16  u32          point count P
 *   20  f32 x 3V     vertex positions
 *       u16|u32 x 3T vertex indices, three per triangle
 *       P points     each a u16 byte length, that many bytes of UTF-8 name, then f32 x, y, z
 *                    and f32 qx, qy, qz, qw
 *
 * A new version adds a branch here and keeps reading every version a released CLI writes.
 */
export function trimesh(bytes: Uint8Array | ArrayBuffer): Level {
  if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) throw new TypeError("trimesh: pass the level's bytes, a Uint8Array or an ArrayBuffer");
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 20 || view.getUint32(0, false) !== 0x4952544c) throw new TypeError("trimesh: these bytes aren't a level from irt physics bake");
  const version = view.getUint16(4, true);
  if (version !== 1) throw new TypeError(`trimesh: the level is in format ${version}, which this @irtio/physics doesn't read; update @irtio/physics to the CLI's version`);
  const flags = view.getUint16(6, true);
  if (flags > 1) throw new TypeError(`trimesh: the level has flags ${flags}, which format 1 doesn't have; bake it again`);
  const wide = flags === 1;
  const [v, t, count] = [view.getUint32(8, true), view.getUint32(12, true), view.getUint32(16, true)];
  if (t === 0) throw new TypeError("trimesh: the level has no triangles; bake it from a glTF with a mesh");
  if (20 + v * 12 + t * 3 * (wide ? 4 : 2) + count * 30 > data.byteLength) throw new TypeError("trimesh: the level is cut short");
  const vertices = new Float32Array(v * 3);
  const indices = new Uint32Array(t * 3);
  let at = 20;
  for (let i = 0; i < vertices.length; i++, at += 4) {
    vertices[i] = view.getFloat32(at, true);
    if (!Number.isFinite(vertices[i])) throw new TypeError(`trimesh: the level's vertex ${Math.floor(i / 3)} isn't a finite position`);
  }
  for (let i = 0; i < indices.length; i++, at += wide ? 4 : 2) {
    indices[i] = wide ? view.getUint32(at, true) : view.getUint16(at, true);
    if (indices[i]! >= v) throw new TypeError(`trimesh: the level's triangle ${Math.floor(i / 3)} names vertex ${indices[i]}, past its ${v}`);
  }
  const points = new Map<string, LevelPoint>();
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (at + 30 + view.getUint16(at, true) > data.byteLength) throw new TypeError("trimesh: the level is cut short");
    const length = view.getUint16(at, true);
    const name = decoder.decode(data.subarray(at + 2, at + 2 + length));
    at += 2 + length;
    const f = (n: number) => view.getFloat32(at + n * 4, true);
    points.set(name, Object.freeze({ name, x: f(0), y: f(1), z: f(2), rotation: Object.freeze({ x: f(3), y: f(4), z: f(5), w: f(6) }) }));
    at += 28;
  }
  // FNV-1a over every byte: about 1 ms a megabyte, once per level.
  let h = 0x811c9dc5;
  for (let i = 0; i < data.byteLength; i++) h = Math.imul(h ^ data[i]!, 0x01000193);
  const hash = `${data.byteLength.toString(36)}-${(h >>> 0).toString(36)}`;
  return { vertices, indices, points, hash, collider: () => RAPIER.ColliderDesc.trimesh(vertices, indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES_TWO_SIDED) };
}
