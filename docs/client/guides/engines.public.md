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

## Connecting

The engine guides construct a `RoomClient` instead of awaiting
`connect()`, so that their listeners are in place before the first state
update arrives:

```ts nocheck
const room = new RoomClient(roomId, { schema });
room.entities.onEnter(Runner, (r) => addSprite(r));
room.addEventListener("close", (e) => showError(e.error));
await room.ready;
```

`connect()` resolves only after the first full state update has been
applied, and `onEnter()` doesn't replay entities that are already there,
so listeners added after `await connect(...)` miss every entity the room
had when the player joined. Either add them before `ready` resolves, as
the engine guides do, or first walk `room.entities.all(kind)` for what is already there.

`ready` rejects as `connect()` does, and `close` fires either way, so a
`close` listener is the one place to report a connection that failed or
ended. Calls and `send()` throw until `ready` resolves. A `waking`
listener added before `ready` shows the room starting, which a
listener added after `await connect(...)` would miss.

| Event | Show |
|---|---|
| `waking` | "Waking the room": the room was hibernated, and the connection waits while it wakes |
| `reconnecting` | "Reconnecting"; the client retries by itself |
| `open` | Clear the message. After a reconnect, `reconnected` is true and every entity has left and entered again |
| `close` | `e.error.message`. Reload on a `VersionError` (4004), offer a rejoin on 4011 and tell the player they're playing elsewhere on 4012 |

The room comes from outside the scene: a room URL, or a room ID
relative to the page's `irt-project` meta tag, which `irt dev` and IRT
sites add, from your lobby, through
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

- **Adding `onEnter()` after `await connect(...)`.** The entities already
  in the room never enter. Construct a `RoomClient` and add listeners
  before `ready`.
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
