import RAPIER from "@dimforge/rapier2d-compat";
import type { Entity, Kind, Stepper, World } from "@irtio/protocol";
import { type BodyType, createPhysics, type Dim, type Spec } from "./core.js";

await RAPIER.init();

export { RAPIER };
export type { BodyType };

const dim: Dim = {
  fields: { position: ["x", "y"], rotation: ["angle"], velocity: ["vx", "vy"], spin: ["spin"] },
  get(body: RAPIER.RigidBody, group) {
    if (group === "position") {
      const t = body.translation();
      return [t.x, t.y];
    }
    if (group === "rotation") return [body.rotation()];
    if (group === "velocity") {
      const v = body.linvel();
      return [v.x, v.y];
    }
    return [body.angvel()];
  },
  set(body: RAPIER.RigidBody, group, [a, b], wake = true) {
    if (group === "position") body.setTranslation({ x: a!, y: b! }, wake);
    else if (group === "rotation") body.setRotation(a!, wake);
    else if (group === "velocity") body.setLinvel({ x: a!, y: b! }, wake);
    else body.setAngvel(a!, wake);
  },
  vector: ([x, y]) => ({ x: x!, y: y! }),
  array: (v: RAPIER.Vector) => [v.x, v.y],
};

/** What a body's `control` gets each tick. */
export interface Control<K extends Kind<any>> {
  /** The room tick being stepped, as the stepper's `tick`: the same on the room and in a prediction's replay. */
  readonly tick: number;
  /** The body's entity; write its other fields, such as a vertical speed, as game state. */
  readonly entity: Entity<K>;
  readonly body: RAPIER.RigidBody;
  readonly world: RAPIER.World;
  /**
   * Moves a character by up to (dx, dy) this tick, sliding along colliders, and returns whether
   * it ends on the ground. Colliders `filter` returns false for are passed through, as a
   * one-way platform is from below. Throws for bodies of other types.
   */
  move(dx: number, dy: number, filter?: (collider: RAPIER.Collider) => boolean): boolean;
}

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
   * Runs each tick before the world steps, for each body of the kind on the room and for the
   * predicted entity's body on a client, kind by kind in the order of `bodies`: a character
   * listed after a platform reads the platform's `nextTranslation()` for this tick. `input` is
   * undefined when the player sent none for the tick, or the body has no `player`.
   */
  control?(control: Control<K>, input: I | undefined, dt: number): void;
  /** Configures the character controller of a `character` kind, once per world. */
  character?(controller: RAPIER.KinematicCharacterController): void;
}

/** A kind's physics declaration, made with `body`. */
export interface BodySpec<I> {
  readonly kind: Kind<any>;
  readonly type: BodyType;
  control?(control: Control<any>, input: I | undefined, dt: number): void;
}

/** Declares that entities of `kind` have bodies, posed by their x, y and, if present, angle fields. */
export function body<K extends Kind<any>, I = never>(kind: K, options: BodyOptions<K, I>): BodySpec<I> {
  return { kind, ...options } as BodySpec<I>;
}

export interface PhysicsOptions<I> {
  gravity: { x: number; y: number };
  bodies: readonly BodySpec<I>[];
  /** As a stepper's `parseInput`: validates an input from a client, on the room only. */
  parseInput?(raw: unknown): I;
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
}

/**
 * A stepper that keeps a Rapier 2D world per room. Entity fields are the synced state: each
 * tick it moves bodies to fields written outside it, runs each body's `control`, steps, and
 * writes the poses of moving bodies back. `save` returns the Rapier world as bytes when it has
 * dynamic bodies; otherwise `load` makes it again from the entities.
 */
export function physics<I = unknown>(options: PhysicsOptions<I>): PhysicsStepper<I> {
  return createPhysics(RAPIER, dim, options as unknown as { gravity: unknown; bodies: Spec[] }) as PhysicsStepper<I>;
}

/** Where a target is: an entity, or one from `room.rewind`. Without `angle` it isn't rotated. */
export interface Pose {
  readonly x: number;
  readonly y: number;
  readonly angle?: number;
}

/**
 * The nearest of `targets` a ray hits within `maxToi`, each placed at its pose with the shape
 * `shape` gives it, and the time of impact in units of `ray.dir`. It needs no Rapier world, so
 * it checks shots against poses from `room.rewind`. A ray starting inside a shape hits it at 0.
 */
export function castRay<T extends Pose>(ray: RAPIER.Ray, maxToi: number, targets: Iterable<T>, shape: (target: T) => RAPIER.Shape): { target: T; toi: number } | undefined {
  let best: { target: T; toi: number } | undefined;
  for (const target of targets) {
    const toi = shape(target).castRay(ray, { x: target.x, y: target.y }, target.angle ?? 0, best?.toi ?? maxToi, true);
    if (toi >= 0 && (!best || toi < best.toi)) best = { target, toi };
  }
  return best;
}
