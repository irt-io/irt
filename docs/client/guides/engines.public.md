---
title: Engines and frameworks
description: How @irtio/client fits a rendering engine or UI framework, with the room and shared module every integration guide uses.
section: Client API
order: 6
---

`@irtio/client` doesn't draw anything and doesn't need an adapter: it
holds the room's entities and tells you when they change, and your
engine draws them. The guides in this section show the same game in
[Phaser](/docs/client/guides/engines/phaser), [PixiJS](/docs/client/guides/engines/pixi),
[Three.js](/docs/client/guides/engines/three), [Babylon.js](/docs/client/guides/engines/babylon)
and [React](/docs/client/guides/engines/react). Each does the same six things:

| Task | IRT API | In the engine |
|---|---|---|
| Connect and show the connection's state | `new RoomClient(url)`, `ready`, the `waking`, `reconnecting`, `open` and `close` events | A status label |
| Make and drop an engine object per entity | `entities.onEnter()`, `onChange()`, `onLeave()` | Sprites, meshes, components |
| Move remote entities smoothly | `room.interpolate(kind, fields)`, `get(entity)` | The engine's frame loop |
| Move the local player at once | `room.predict(stepper, { find, sample })`, `render(fields)` | The same frame loop |
| Write direct input | Writable fields on `entities.mine(kind)` | Pointer events |
| Ask the room for something | `room.calls.name(args)` | A button |

## Loading the engine

The guides import the engine by its package name, such as
`import * as THREE from "three"`, which a bundler resolves. The page
`irt init` makes has no build: an import map loads `@irtio/client`
from irt.io. Such a page loads an engine by adding it to the import
map, from a CDN that serves ES modules:

```html
<script type="importmap">
  {
    "imports": {
      "@irtio/client": "https://irt.io/client/5.js",
      "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js"
    }
  }
</script>
```

Once the page's module is in `tsconfig.json`'s `include`, `irt build`
and `irt deploy` check it, so install the engine as a dev dependency at
the version the import map loads, with its types where the package has
none, for the checker to find:

```sh
npm install --save-dev three@0.187.0 @types/three@0.187.0
```

Engines that ship as many modules, or that need a build step of their
own, are easier with a bundler. Set `site.build` in `irt.config.ts` to
the command that builds the site into `site.dir`, and `irt dev`,
`irt build` and `irt deploy` run it; see
[Vite and SvelteKit](/docs/hosting/vite).

## Shared module and room

Every player is a runner moved by the arrow keys, which points where the
pointer is and can buy items with coins. Movement is predicted; aim is a
writable field the player owns. The room and its clients import one
module:

```ts
// shared.ts
import { defineCalls, defineSchema, defineStepper, entity } from "@irtio/room";

export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", angle: "angle" }, { writable: ["angle"] });
export const Wallet = entity("wallet", { coins: "u32" });
export const Match = entity("match", { round: "u16" });

export const prices = { dash: 20, shield: 50 };
export type Item = keyof typeof prices;

export const schema = defineSchema({
  state: Match,
  private: Wallet,
  entities: [Runner],
  calls: defineCalls<{ buy(args: { item: Item }): { coins: number } }>({
    buy(raw) {
      const item = (raw as { item?: unknown } | null)?.item;
      if (typeof item !== "string" || !Object.hasOwn(prices, item)) throw new Error("unknown item");
      return { item: item as Item };
    },
  }),
});

export interface Input {
  dx: number;
  dy: number;
}

const SPEED = 6;

export const stepper = defineStepper<Input>({
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || typeof i.dy !== "number" || Math.abs(i.dx) > 1 || Math.abs(i.dy) > 1) {
      throw new TypeError("input is { dx, dy } with each from -1 to 1");
    }
    return { dx: i.dx, dy: i.dy };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (!input) continue;
      r.x += input.dx * SPEED * dt;
      r.y += input.dy * SPEED * dt;
    }
  },
});
```

`x` and `y` are in world units, and `angle` is in radians from the +x
axis toward +y. The runner belongs to its player, so the player can write
`angle`; `x` and `y` aren't writable, so the room's stepper moves them
and the client predicts them. The room:

```ts
// room.ts
import { defineRoom, grid } from "@irtio/room";
import { prices, Runner, schema, stepper } from "./shared.js";

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  interest: grid({ cellSize: 16, range: 40, dims: "xy", around: (conn) => conn.data.runner }),
  voice: {},
  onJoin(conn, { room }) {
    const [existing] = room.entities.ownedBy(conn.player, Runner);
    conn.data.runner = existing ?? room.entities.create(Runner, { owner: conn.player }, { owner: conn.player });
    const wallet = room.private(conn);
    if (wallet.coins === 0) wallet.coins = 100;
  },
  writes: {
    runner: (write, { room, connection: conn, entity: runner }) => (write.angle === undefined || Number.isFinite(write.angle) ? write : undefined),
  },
  calls: {
    buy({ item }, { room, connection }) {
      const wallet = room.private(connection);
      if (wallet.coins < prices[item]) throw new Error("not enough coins");
      wallet.coins -= prices[item];
      return { coins: wallet.coins };
    },
  },
  onLeave(conn, { room }) {
    room.entities.delete(conn.data.runner);
  },
});
```

The `runner` write handler keeps a modified client from writing `NaN`
or `Infinity`: an `f32` field accepts both, and every other client would
draw it.

A Three.js world whose ground plane is `x` and `z`, with `y` up, keeps
its entities in `x`, `y` and `z` fields and uses `grid({ dims: "xz" })`,
so interest divides the ground rather than the height; see
[Grids](/docs/room/guides/state-sync#grids).

## Connecting

The engine guides construct a `RoomClient` instead of awaiting
`connect()`, so that their listeners, a `waking` one included, are in
place before the first state update arrives:

```ts nocheck
const room = new RoomClient(roomUrl, { schema });
room.entities.onEnter(Runner, (r) => addSprite(r));
room.addEventListener("close", (e) => showError(e.error));
await room.ready;
```

`onEnter()` first calls its callback for each entity of the kind
already in view, so a listener added after `await connect(...)` gets the
entities the room had when the player joined, as one added before
`ready` does. Neither gets an entity twice.

`ready` rejects as `connect()` does, and `close` fires either way, so a
`close` listener is the one place to report a connection that failed or
ended. Calls, `send()` and `predict()` throw until `ready` resolves, so
the engine guides make the prediction in `room.ready.then(...)` and
draw nothing until it exists; `interpolate()` works before. A `waking`
listener added before `ready` shows the room starting, which a
listener added after `await connect(...)` would miss.

| Event | Show |
|---|---|
| `waking` | "Waking the room": the room was hibernated, and the connection waits while it wakes |
| `reconnecting` | "Reconnecting"; the client retries by itself |
| `open` | Clear the message. After a reconnect, `reconnected` is true and every entity has left and entered again |
| `close` | `e.error.message`. Reload on a `VersionError` (4004), offer a rejoin on 4011 and tell the player they're playing elsewhere on 4012 |

The room comes from outside the scene as a whole room URL: one under the
project URL, such as `new URL(id, "https://rooms.irt.io/my-game/")`
for a room ID in the page's query, from your lobby, through
[`createRoom()`, `joinByCode()` or `quickJoin()`](/docs/client/one-page#room-wide-requests-for-games-without-a-backend)
or your backend. No router or region appears in client code.

## Entities and engine objects

Keep a map from entity ID to engine object. Create the object in
`onEnter()`, update what isn't drawn every frame in `onChange()`, and
destroy it in `onLeave()`. The callbacks follow these rules:

- On a room restart, or a reconnect the room can't resume, every entity
  leaves and enters again as a new object with the same ID; on a
  reconnect it resumes, only the entities that changed do. With that
  map, it rebuilds what changed; don't keep entity objects elsewhere.
- `onChange()` doesn't fire for the writable fields of an entity the local
  player owns: the client keeps its own values for those and ignores the
  room's, except for a correction, after which `onCorrect()` fires.
- `onEnter()`, `onChange()` and `onLeave()` fire as each state update is
  applied, at the room's tick rate or less, or as things change in a
  room without ticks, not once per frame. Positions
  belong in the frame loop.

## Frame loop

Draw positions from two sources, each frame:

- **Remote entities**: `others.get(entity)` from
  `room.interpolate(Runner, ["x", "y"])`, which is a little behind the
  newest state update, about 100 ms on a LAN, and moves smoothly between
  updates.
- **The local player**: `me.render(["x", "y"])` from `room.predict()`,
  which is ahead of the room by the inputs it hasn't heard back about,
  with mispredictions smoothed away. Use `me.entity` for game logic, such as
  whether the player stands on a pickup; it jumps when the room corrects
  it, so don't draw it.

`render()` is `NaN` while `find` finds nothing, such as before the room
has created the player's runner. Don't move the object until it's a
number.

`sample` runs once per room tick, not per frame, on timers of its own,
so read input state there (which keys are down) rather than input
events.

## When the engine moves the player

Some engines run the player's movement themselves, with their own
physics and collisions, such as a voxel engine walking over its terrain.
Porting that into a deterministic stepper for
[prediction](/docs/client/guides/prediction) is often more work than
the game needs. Instead, the engine can move the player and write the
position to an entity the player owns, and the room checks each write.
To set it up:

1. Declare the position fields `writable`, and create the entity in the
   room with the player as its owner.
2. In the room's [`writes`](/docs/room/room-definition/writes) handler,
   bound how far a write may move the entity. The context's `elapsed`
   is the time since that player's last applied write; see the
   [Bounding speed](/docs/room/guides/ownership#bounding-speed) section
   of Ownership.
3. On the client, put the engine's body where the entity is when the
   entity enters, then copy the body's position into the entity each
   frame it moves.
4. Teleport the body in [`onCorrect()`](/docs/client/entity-store/oncorrect)
   when the room overrules a write.

The room bounds horizontal speed and falling speed apart, since a fall
is far faster than a walk:

```ts
// walker-room.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

export const Walker = entity("walker", { x: "f32", y: "f32", z: "f32" }, { writable: ["x", "y", "z"] });
export const schema = defineSchema({ entities: [Walker] });
// Blocks per second, with slack for writes that arrive late or bunched
const WALK = 8;
const FALL = 60;

export default defineRoom({
  schema,
  tickRate: 20,
  onJoin(conn, { room }) {
    if ([...room.entities.ownedBy(conn.player, Walker)].length > 0) return;
    room.entities.create(Walker, { y: 40 }, { owner: conn.player });
  },
  writes: {
    walker(write, { entity, elapsed }) {
      // Without a last write to measure from, allow one tick's move
      const seconds = (elapsed ?? 50) / 1000;
      const dx = (write.x ?? entity.x) - entity.x;
      const dz = (write.z ?? entity.z) - entity.z;
      const dy = (write.y ?? entity.y) - entity.y;
      if (Math.hypot(dx, dz) > WALK * seconds || Math.abs(dy) > FALL * seconds) return undefined;
      return write;
    },
  },
});
```

The client writes only when the body moved, so a correction can land
once the player stops:

```ts
// walker-client.ts
import { connect } from "@irtio/client";
import { schema, Walker } from "./walker-room.js";

// The engine's own player body, as the engine exposes it
declare const body: {
  position: [number, number, number];
  teleport(x: number, y: number, z: number): void;
};

const room = await connect("https://rooms.irt.io/my-game/main", { schema });
const mine = () => [...room.entities.mine(Walker)][0];

room.entities.onEnter(Walker, (w) => {
  if (room.entities.ownerOf(w) === room.player) body.teleport(w.x, w.y, w.z);
});
room.entities.onCorrect(Walker, (me) => body.teleport(me.x, me.y, me.z));

function frame(): void {
  const me = mine();
  const [x, y, z] = body.position.map(Math.fround);
  if (me && (x !== me.x || y !== me.y || z !== me.z)) {
    me.x = x!;
    me.y = y!;
    me.z = z!;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

The client sends writes at most once a room tick. A correction for a
field with a write still on its way is dropped, since that write is
newer, so while the player keeps moving the room's value and the
player's own view can differ: other players see the room's value, and
the player sees the correction once they stop. For the room to move the
player, such as a respawn, a teleport or knockback, send the client a
message and move the body there; a room write alone loses to the next
write the player sends.

Other players' walkers are drawn with `room.interpolate()`, as in
[Frame loop](#frame-loop). This trades authority for simplicity. The
room checks only what its handler checks, so a modified client can fly,
pass through walls the room doesn't know, or ignore knockback, within
the speed limit. The room can't push or carry the player, and it
doesn't combine with `@irtio/physics` bodies, whose pose fields can't
be writable. Each client collides against other players' interpolated
positions, about 100 ms old, so two clients can disagree on a bump.
Keep a stepper with prediction for movement that decides a game's
outcome, such as a race or a fight.

## Teardown

When the scene, level or component goes away:

1. Remove the room listeners: abort the `AbortController` whose
   `signal` you passed to `addEventListener`, and call the functions
   `onEnter()`, `onChange()` and `onLeave()` returned. Remove them before
   `close()`, which fires `close`, so the handler doesn't touch
   destroyed objects.
2. Call `me.stop()` and `await voice.disconnect()`.
3. Call `room.close()`. The client doesn't reconnect, and the room hibernates
   30 seconds after its last connection closes.
4. Remove the engine's own listeners: pointer and key handlers on
   `window` outlive the scene.

A prediction and an interpolator have no teardown of their own and live
as long as their `RoomClient`. A game that keeps one connection across
several scenes should create them once per client, not once per scene.

## Common mistakes

- **Drawing `room.entities` values directly.** They change once per
  state update and stutter. Interpolate remote entities and render the
  prediction for the local one.
- **Moving the local player with interpolation, or remote players with
  prediction.** Interpolation draws the local player a round trip late;
  only the local player's entity is predicted.
- **Opening a second client when a scene restarts.** The router closes
  the older connection of a player with 4012, and that one doesn't
  reconnect. Close the old client first.
- **Sampling input in a key event.** `sample` is called once per room
  tick; read the keys that are held at that moment.
