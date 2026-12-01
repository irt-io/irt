---
title: "@irtio/physics"
description: Reference for @irtio/physics, Rapier 2D and 3D as a stepper shared by rooms and client prediction.
section: Room API
order: 12
---

`@irtio/physics` runs Rapier 2D or 3D physics as a stepper that rooms step
and clients predict. It has one entry per engine, each needing its Rapier
package installed beside it:

| Entry | Needs |
|---|---|
| `@irtio/physics/rapier2d` | `@dimforge/rapier2d-compat` 0.21.0 |
| `@irtio/physics/rapier3d` | `@dimforge/rapier3d-compat` 0.21.0 |

Both export the same names. Rapier is loaded by the time the import
resolves. [Physics](/docs/room/guides/physics) explains how a tick
runs, prediction and saving.

```ts nocheck
import { physics, body, castRay, RAPIER, type BodyOptions, type BodySpec, type BodyType, type Control, type PhysicsOptions, type PhysicsStepper, type Pose } from "@irtio/physics/rapier2d";
```

## physics

```ts nocheck
function physics<I>(options: {
  gravity: { x: number; y: number };            // 3D: { x, y, z }
  bodies: readonly BodySpec<I>[];
  parseInput?(raw: unknown): I;                 // As a stepper's parseInput(), on the room only
}): PhysicsStepper<I>;

interface PhysicsStepper<I> extends Stepper<I> {
  rapierWorld(world: World): RAPIER.World | undefined;
  bodyOf(world: World, entity: Entity | number): RAPIER.RigidBody | undefined;
  entityOf(world: World, of: RAPIER.RigidBody | RAPIER.Collider): Entity | undefined;
}
```

The result is a [stepper](/docs/client/guides/prediction#writing-the-stepper): pass it
as the room's `stepper` and to `room.predict()`. It keeps one Rapier world
per room or prediction, keyed by the `world` it's stepped with, so one
stepper object serves every room in a room host.

- `rapierWorld(world)` is the Rapier world for `room.entities`, for ray
  casts and other queries. It's `undefined` until the room's first tick or
  wake, and after the room has left the room host. Forces and impulses
  can be applied to its bodies, but set poses through the entities'
  fields.
- `bodyOf(world, entity)` is an entity's body, by entity or ID, and
  `entityOf(world, bodyOrCollider)` the entity a body belongs to, or the
  entity of the body a collider is attached to, such as a ray cast's
  hit. Both are `undefined` for what has no body, including an entity in
  the tick it's created, before the stepper has run. A body can be made
  again, so look it up rather than keep it across ticks.
- `save()` returns bytes when the world has a dynamic body: the Rapier
  world and which entity each body belongs to. `load()` restores them and
  reconciles with the entities. Without dynamic bodies, `save()` returns
  `undefined` and `load()` makes every body from its entity.
- `release()` frees a room's Rapier world; the room host calls it when the
  room leaves, and a prediction when it stops.

`physics()` throws when a kind is listed twice, when a kind lacks a
position field or has only part of a group (`vx` without `vy`), when a
pose field isn't `f32` or `f64` (a 2D `angle` isn't an `angle` field)
and when a pose field is writable.

## body

```ts nocheck
function body<K extends Kind, I>(kind: K, options: BodyOptions<K, I>): BodySpec<I>;

type BodyType = "dynamic" | "fixed" | "kinematic" | "character";

interface BodyOptions<K, I> {
  type: BodyType;
  colliders(entity: Entity<K>): RAPIER.ColliderDesc | RAPIER.ColliderDesc[];
  shapeKey?(entity: Entity<K>): unknown;
  reshape?(colliders: RAPIER.Collider[], entity: Entity<K>, before: Entity<K>): void;
  body?(desc: RAPIER.RigidBodyDesc, entity: Entity<K>): void;
  player?(entity: Entity<K>): string | undefined;
  control?(control: Control<K>, input: I | undefined, dt: number): void;
  character?(controller: RAPIER.KinematicCharacterController): void;
}
```

| Option | Meaning |
|---|---|
| `type` | `dynamic` is simulated; `fixed` never moves; `kinematic` moves where `control` sets it with `body.setNextKinematicTranslation()`; `character` is kinematic and moves with `control.move()` |
| `colliders` | The shapes of an entity's body, made with the body and again when `shapeKey` changes. A fixed body's colliders are made with density 0, since its mass is never used; the description itself is left as it was |
| `shapeKey` | A value compared with `!==` each tick, on the room and in prediction, that changes whenever `colliders` would return different shapes, such as an edit count. When it changes, the colliders are updated by `reshape`, or made again. Bodies in contact with them are woken |
| `reshape` | Updates the colliders in place after `shapeKey` changed, such as with `collider.setVoxel()`, given the entity and `before`, a copy of the entity's values when the colliders were last made or reshaped. It mustn't add or remove colliders. Colliders restored from a saved world are made again instead |
| `body` | Adjusts the body description before the body is made: damping, continuous collision detection (CCD), gravity scale, initial velocity |
| `player` | The player whose input `control` gets for this entity |
| `control` | Runs each tick before the world steps, kind by kind in the order of `bodies`: on the room for every body of the kind; on a client for the predicted entity's and for every `kinematic` body with no `player`, such as a moving platform. `input` is `undefined` when the player sent none for the tick, or there's no `player` |
| `character` | Configures the kind's character controller once per world: slopes, steps, snapping to the ground, pushing dynamic bodies |

Pose fields, by name:

| | 2D | 3D |
|---|---|---|
| Position, required | `x`, `y` | `x`, `y`, `z` |
| Rotation; without it the body doesn't rotate | `angle` | `qx`, `qy`, `qz`, `qw` |
| Velocity, `dynamic` only | `vx`, `vy` | `vx`, `vy`, `vz` |
| Angular velocity, `dynamic` only | `spin` | `wx`, `wy`, `wz` |

## Control

```ts nocheck
interface Control<K> {
  readonly tick: number;          // The room tick being stepped, the same on the room and in a replay
  readonly entity: Entity<K>;     // Write the kind's other fields as game state
  readonly body: RAPIER.RigidBody;
  readonly world: RAPIER.World;
  // 3D: move(dx, dy, dz, filter?)
  move(dx: number, dy: number, filter?: (collider: RAPIER.Collider) => boolean): boolean;
}
```

`move()` asks the character controller to move a `character` body by up
to the given distance this tick, sliding along what it hits, and
returns whether the body ends on the ground. It collides with what the
character's collider's collision groups allow, so a character passes
through a collider whose groups exclude it, as a dynamic body would.
It also passes through any collider `filter` returns `false` for, such
as a one-way platform from below. Rapier runs `filter` while its query
holds the world, so `filter` mustn't call Rapier: work out what to pass
through before calling `move()`, and look colliders up by `handle`.
Call it once per tick; a second call replaces the first. It throws for
other body types. On the ground, when it isn't asked to go sideways, a
movement no longer than twice the controller's normal nudge factor, 1e-4
by default, is dropped: the nudge and snapping to the ground otherwise
move a character standing across an edge up and down every tick. One
asked to go sideways keeps it, since at some positions on flat ground the
controller moves a running character only by the nudge for a tick.
Off the ground, a character pushed into a wall it's touching would hang
there, since the controller stops the whole movement at the wall rather
than sliding along it. When the movement falls short both sideways and
up or down, `move()` asks again for the full up-or-down movement with
only the sideways movement it got, so the character slides down or up
the wall.

Before a character's first `move()` in a tick, the stepper clears every
`kinematic` body's velocity, keeping where it moves to in the step.
Rapier's character controller would otherwise carry a character by the
velocity of a kinematic body it hits: the body's move in the last step,
only on ticks when its cast happens to hit, and after a prediction's
replay, left over from the run before. Carry riders in `control`
instead: list the platform's kind before the character's in `bodies`,
and move the character by the platform's
`nextTranslation()` less its `translation()`.

Rapier's tolerances are for metres. Give `character` bodies a capsule and
sizes in metres: a box catches on flat ground, and in pixels the
controller stutters and sticks.

## castRay

```ts nocheck
function castRay<T extends Pose>(ray: RAPIER.Ray, maxToi: number, targets: Iterable<T>, shape: (target: T) => RAPIER.Shape): { target: T; toi: number } | undefined;

interface Pose { readonly x: number; readonly y: number; readonly angle?: number }   // 3D: x, y, z and optional qx, qy, qz, qw
```

The nearest of `targets` that the ray hits within `maxToi`, each placed
at its pose with the shape `shape` returns for it, such as
`new RAPIER.Capsule(0.5, 0.3)`, and the time of impact in units of
`ray.dir`; `undefined` when it hits none. A target without rotation
fields isn't rotated. A ray that starts inside a shape hits it at 0.

It needs no Rapier world, so it checks a shot against poses from
[`room.rewind()`](/docs/room/room/rewind), which are where the
shooter saw the targets; see [Lag compensation](/docs/room/guides/lag-compensation#with-physics).
It visits every target, so pass only the ones in range when there are
many.

## RAPIER

The Rapier module the entry loaded, for `ColliderDesc`, `RigidBodyDesc`,
ray casts and the rest of Rapier's API. Importing
`@dimforge/rapier2d-compat` directly gives the same module.
