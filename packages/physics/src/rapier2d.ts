import RAPIER from "@dimforge/rapier2d-compat";
import type { Entity, Kind, Stepper, ValuesOf, World } from "@irtio/protocol";
import { type BodyType, type Contacts, createPhysics, type Dim, type Spec } from "./core.js";

await RAPIER.init();

export { RAPIER };
export type { BodyType, Contacts };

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
  rotation: ([angle]) => angle!,
  turn([angle], [x, y]) {
    const c = Math.cos(angle!);
    const s = Math.sin(angle!);
    return [c * x! - s * y!, s * x! + c * y!];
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
   * Moves a character by up to (dx, dy) this tick, sliding along colliders, and returns whether
   * it ends on the ground. Colliders `filter` returns false for are passed through, as a
   * one-way platform is from below. Throws for bodies of other types.
   */
  move(dx: number, dy: number, filter?: (collider: RAPIER.Collider) => boolean): boolean;
  /**
   * Emits an event of a kind in the schema's `events` for the body's player, as the stepper's
   * `world.emit` does, so a client predicts it on the live step. Throws for a body with no player.
   */
  emit<E extends Kind<any>>(event: E, values?: Partial<ValuesOf<E>>): void;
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
   * [x, y] from that entity's position, or undefined. Read from the entity's fields every step, so
   * the room and a prediction attach and let go at the same tick; the parent must have a body.
   * The offset turns with a parent that has rotation fields, and the body takes its rotation.
   * While attached the body is kinematic with its colliders off, posed after each step from where
   * its parent ended up, and its velocity fields hold its parent's move; let go, it moves on at
   * that velocity. A parent that's deleted or out of a client's view lets it go.
   */
  attach?(entity: Entity<K>): { to: number; offset: readonly [number, number] } | undefined;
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
