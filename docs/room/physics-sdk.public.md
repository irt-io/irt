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

Both export the same names, and the 3D entry also exports
[`trimesh()`](#trimesh) and its `Level` and `LevelPoint` types. Rapier
is loaded by the time the import resolves. [Physics](/docs/room/guides/physics) explains how a tick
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
  contacts?: "accurate" | "fast" | "auto";      // How a client's replays treat contacts; ignored on the room
}): PhysicsStepper<I>;

interface PhysicsStepper<I> extends Stepper<I> {
  rapierWorld(world: World): RAPIER.World | undefined;
  bodyOf(world: World, entity: Entity | number): RAPIER.RigidBody | undefined;
  entityOf(world: World, of: RAPIER.RigidBody | RAPIER.Collider): Entity | undefined;
  contactsIn(world: World): "accurate" | "fast" | undefined;
  status(world: World): string | undefined;
  touching(world: World, reach?: number): number[];
  disturbed(world: World, members: ReadonlySet<number>): number[];
  attached(world: World): number[];
  pulled(world: World): number[];
}
```

The result is a [stepper](/docs/client/guides/prediction#writing-the-stepper): pass it
as the room's `stepper` and to `room.predict()`. It keeps one Rapier world
per room or prediction, keyed by the `world` it's stepped with, so one
stepper object serves every room in a room host.

- `rapierWorld(world)` is the Rapier world for `room.entities`, for ray
  casts and other queries. It's `undefined` until the room's first tick or
  wake, and after the room has left the room host. Forces and impulses
  can be applied to its bodies, with `true` for `wakeUp` so a sleeping
  body moves (with `@irtio/physics` 5.6; before it, not while every
  body sleeps), but set poses through the entities' fields.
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
- `contacts` defaults to `"auto"`. With `"accurate"`, a prediction keeps a copy of its Rapier
  world for the tick of the room's next state update and starts each
  replay from it, so replays around contacts mispredict far less. It
  costs a copy and a restore of the whole world, fixed bodies included,
  per replay, about one per state update: a copy of 528 KB for a 2D
  world of 1000 fixed boxes, and about 40% more physics time. Some
  mispredictions remain. `"auto"` is `"accurate"` until a copy is over
  1 MB or the prediction's physics takes more than 15% of a core over 5
  seconds of play, and `"fast"` for the rest of the prediction from
  then on. Rapier objects from the prediction's world don't last past a
  replay; look them up each step.
  [Accurate contacts](/docs/room/guides/physics#accurate-contacts) has
  the measurements and which to choose for each kind of game.
- `contactsIn(world)` is `"accurate"` or `"fast"`, whichever a
  prediction's replays use now, and `undefined` before its first step.
- `status(world)` is the line `<irt-drift>` shows under the prediction:
  `"contacts: accurate"`, `"contacts: fast"`, or after `"auto"` falls
  back, `"contacts: fast (auto switched: over time budget)"` or
  `"contacts: fast (auto switched: copy over 1 MB)"`. It's `undefined`
  on the room and before a prediction's first step.
- `touching(world, reach)`, on a prediction's `world` after a step, is
  the entities of the bodies its roots touched in it: dynamic bodies in
  contact with a root, hit by a character's `move()`, pushed or pulled
  by a root's `control` or joined to a root, and the dynamic bodies
  those touched; scripted kinematic bodies in contact; and the bodies
  attached to any of them or to a root. Never a body with a `player`. With `reach`, it adds the bodies within that distance of
  a root. The prediction calls it without `reach` to fill its
  [bubble](/docs/client/prediction/bubble); wrap it to pass one.
- `disturbed(world, members)`, on a prediction's `world` after a step,
  is those of `members` that touched another player's body, or a moving
  body outside the bubble, which the client doesn't step right. They
  leave the bubble. [`irt simulate`](/docs/tools/simulate#contacts)
  calls it after every step of a bot's prediction too, with the roots
  among `members`, to count mispredictions from contact apart.
- `attached(world)`, on a prediction's `world`, is the entities of
  bodies attached to its roots with `attach`, directly or through each
  other. They're in the bubble, and `checkDeterminism()` in
  [`@irtio/testing`](/docs/tools/testing#determinism-check) checks them
  as it checks the roots.
- `pulled(world)`, on a prediction's `world` after a step, is the
  entities of the dynamic bodies its roots' `control` pushed
  or pulled in it that nothing else pulled and that touched only the
  roots, each other and fixed bodies, so their step follows from the
  roots alone. `checkDeterminism()` checks them too.
- All four return an empty array on the room.

`physics()` throws when a kind is listed twice, when a kind lacks a
position field or has only part of a group (`vx` without `vy`), when a
pose field isn't `f32` or `f64` (a 2D `angle` isn't an `angle` field)
and when a pose field is writable. It throws for a body's `rotation`
that names no field of the kind, names one that isn't a `quat`, or
names one on a kind that also has `qx`..`qw`, and for `rotation` in 2D.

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
  attach?(entity: Entity<K>): { to: number; offset: readonly [number, number] } | undefined;   // 3D: [x, y, z]
  character?(controller: RAPIER.KinematicCharacterController): void;
  rotation?: string;         // 3D only: the name of one of the kind's quat fields, which TypeScript checks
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
| `control` | Runs each tick before the world steps, kind by kind in the order of `bodies` and by entity ID within a kind. On the room it runs for every body of the kind. On a client it runs for the prediction's roots with the local player's input; for other players' bodies with their held input, in a room whose schema declares [`held`](/docs/room/defineschema); and for `dynamic` and `kinematic` bodies with no `player`, such as a moving platform. `input` is `undefined` when the player sent none for the tick, or there's no `player` |
| `attach` | The entity a `dynamic` body follows, as a worn lantern or a rider does, and its `offset` from that entity's position, or `undefined` to let go. Read from the entity's fields every step, so the room and a prediction attach and let go at the same tick. The parent must have a body |
| `character` | Configures the kind's character controller once per world: slopes, steps, snapping to the ground, pushing dynamic bodies |
| `rotation` | 3D only: the `quat` field that holds the body's rotation, such as `"q"` for `q: "quat"`, in place of four `f32` fields `qx`, `qy`, `qz`, `qw` |

Pose fields, by name:

| | 2D | 3D |
|---|---|---|
| Position, required | `x`, `y` | `x`, `y`, `z` |
| Rotation; without it the body doesn't rotate | `angle` | the `quat` field `rotation` names, or `qx`, `qy`, `qz`, `qw` |
| Velocity, `dynamic` only | `vx`, `vy` | `vx`, `vy`, `vz` |
| Angular velocity, `dynamic` only | `spin` | `wx`, `wy`, `wz` |

In 3D, a rotation in one `quat` field and in `qx`..`qw` step the same.
The `quat` field is the one to use:
[`interpolate()`](/docs/client/interpolator/get) blends it the short
way round, where four `f32` fields blended one by one can turn the long
way.

While `attach` returns a parent, the body is kinematic with its
colliders off, posed after each step from where its parent ended up, at
`offset`, turned by the parent's rotation when the parent has rotation
fields, and it takes that rotation. Its velocity fields hold its parent's move, so when `attach`
returns `undefined` it moves on at that velocity, as a thrown lantern
does. A parent that's deleted, or out of a client's view, lets it go.
On a client, the bodies attached to a root are in the prediction's
[bubble](/docs/client/prediction/bubble) and drawn with the root.

## Control

```ts nocheck
interface Control<K> {
  readonly tick: number;          // The room tick being stepped, the same on the room and in a replay
  readonly entity: Entity<K>;     // Write the kind's other fields as game state
  readonly body: RAPIER.RigidBody;
  readonly world: RAPIER.World;
  bodyOf(entity: Entity | number): RAPIER.RigidBody | undefined;   // another entity's body in this world
  // 3D: move(dx, dy, dz, filter?)
  move(dx: number, dy: number, filter?: (collider: RAPIER.Collider) => boolean): boolean;
  emit<E extends Kind>(event: E, values?: Partial<ValuesOf<E>>): void;   // an event for the body's player
}
```

`emit()` emits an event of a kind in the schema's `events` for the
body's player, as a stepper's
[`world.emit()`](/docs/client/guides/prediction#predicted-events) does:
the player's client predicts it on the live step, for a body its
prediction steps, and the room's own emit confirms it and runs the room
definition's [`events`](/docs/room/room-definition/events) handler for
its kind. It throws for a body whose `player` gives no player.

`bodyOf()` is another entity's body in the same world, by entity or ID,
or `undefined` for an entity with no body. A pull that lasts, such as a
drag's spring toward a point the input aims at, goes in `control`.
Other players' clients predict it when the input fields it reads are
listed in the schema's `held`, since they run this player's `control`
with that held input. In a room whose schema has no `held`, only this
player's client predicts it, and the stepper warns once in the console
when a root's `control` pushes or pulls another body for 15 ticks
running, saying to list the input fields it reads in `held`. A pull
from a root's `control` counts as the root touching what it pulls, for
the [bubble](/docs/client/prediction/bubble); a pull from another
player's `control` doesn't.

On a client, another player's `character` or `kinematic` body with a
held input is moved by its `control` like a root's, rather than posed
where the room last had it. Their `dynamic` body is posed as any other
dynamic body is, then its `control` runs.

A force added with `addForce()`, `addForceAtPoint()` or `addTorque()`
acts in one step, as an impulse does: the stepper clears it after the
next step, whether `control` or room code such as `onTick()`
added it, so the room and a client's replay step alike.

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
// 3D only: a fifth argument, rotation?: (target: T) => Quat | undefined

interface Pose { readonly x: number; readonly y: number; readonly angle?: number }   // 3D: x, y, z and optional qx, qy, qz, qw
```

The nearest of `targets` that the ray hits within `maxToi`, each placed
at its pose with the shape `shape` returns for it, such as
`new RAPIER.Capsule(0.5, 0.3)`, and the time of impact in units of
`ray.dir`; `undefined` when it hits none. In 3D, `rotation` gives a
target's rotation, such as its `quat` field, `(t) => t.q`; without it,
a target is turned by `qx`..`qw` if it has them. A target without
rotation isn't rotated. A ray that starts inside a shape hits it at 0.

It needs no Rapier world, so it checks a shot against poses from
[`room.rewind()`](/docs/room/room/rewind), which are where the
shooter saw the targets; see [Lag compensation](/docs/room/guides/lag-compensation#with-physics).
It visits every target, so pass only the ones in range when there are
many.

## trimesh

```ts nocheck
// 3D only
function trimesh(bytes: Uint8Array | ArrayBuffer): Level;

interface Level {
  readonly vertices: Float32Array;                   // x, y, z of each vertex, in the glTF scene's space
  readonly indices: Uint32Array;                     // three vertices per triangle
  readonly points: ReadonlyMap<string, LevelPoint>;
  readonly hash: string;                             // the same for the same file
  collider(): RAPIER.ColliderDesc;
}

interface LevelPoint {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly rotation: Quat;                           // { x, y, z, w }
}
```

Reads a level that
[`irt physics bake`](/docs/tools/cli#irt-physics-bake-fileglb---out-filebin---simplify-metres)
wrote from a glTF: room code imports the file as a `Uint8Array`, and a
client fetches it as an `ArrayBuffer`. Read it once, at module level,
since it costs a copy of the mesh. A `Level` has these members:

- `collider()` returns a new collider description of the whole mesh as
  a triangle mesh, for a `fixed` body posed at the scene's origin, such
  as an entity created with `x`, `y` and `z` of 0. It sets Rapier's
  `TriMeshFlags.FIX_INTERNAL_EDGES_TWO_SIDED`, so bodies don't catch on
  the edges between a flat floor's triangles. Set its friction or
  collision groups as on any description. Each world that makes it
  holds its own copy of the mesh.
- `hash` is a string that changes whenever the file does. Make it the
  body's `shapeKey`, so a room woken from a world saved with an earlier
  bake makes the collider again from this one.
- `vertices` and `indices` are the mesh itself, for drawing it while
  debugging, or for a collider of your own with Rapier's
  `TriMeshFlags`.
- `points` holds the glTF's named empty nodes, such as spawns, by name,
  with their position and rotation in the scene.

It throws a `TypeError` for an argument that isn't a `Uint8Array` or
an `ArrayBuffer`, and for bytes that aren't a baked level, are cut
short, are damaged, have no triangles, or were baked in a newer format
than this version of `@irtio/physics` reads; update it to the CLI's
version.

[Levels from a glTF](/docs/room/guides/physics#levels-from-a-gltf)
shows a room and client loading one, and what it costs.

## RAPIER

The Rapier module the entry loaded, for `ColliderDesc`, `RigidBodyDesc`,
ray casts and the rest of Rapier's API. Importing
`@dimforge/rapier2d-compat` directly gives the same module.
