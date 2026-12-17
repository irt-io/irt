---
title: "RoomClient: predict() method"
description: The predict() method of the RoomClient interface predicts the entities this client's input drives with the stepper the room runs.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`predict()`** method of the [`RoomClient`](/docs/client/room-client) interface predicts the entities this client's input drives, such as the local player's, with the stepper the room runs. It returns a [`Prediction`](/docs/client/prediction) that steps them ahead of the room's state as the player gives inputs.

## Syntax

```ts nocheck
predict(stepper, options)
```

### Parameters

`stepper`
: The stepper the room passes to [`defineRoom()`](/docs/room/defineroom), made with [`defineStepper()`](/docs/room/definestepper).

`options`
: An object with these properties:

  `find`
  : A function that takes the client and returns the entities the local player's input drives from the client's view, the prediction's [roots](/docs/client/prediction/roots): one entity, such as the local player's, or an array of them, such as a tank's hull and turret. The first is the primary root, which the prediction's `entity` and `render()` give. It returns `undefined`, or leaves an entry `undefined`, for an entity that isn't there.

  `sample` Optional
  : A function that takes the `Prediction` and returns this tick's input. The prediction calls it once per room tick, by the client's estimate of the room's clock, first at the next tick after `predict()` returns, and sends the input. The prediction's `entity` is set before each call whenever `find` finds the entity. Without `sample`, call the prediction's [`push()`](/docs/client/prediction/push) once per tick.

  `idle` Optional
  : A function that takes an input and returns whether it means the same as sending none, such as standing still. An idle input isn't sent once the room has acknowledged every input sent before it, and both sides step that tick with no input, so the stepper must treat a missing input as the idle one.

  `warnOnDivergence` Optional
  : A boolean. If `true`, the prediction logs a console warning, naming the fields, each time its [`drift`](/docs/client/prediction/drift) verdict turns `"diverging"`. Defaults to `false`.

  `members` Optional
  : A function that changes the members of the prediction's [bubble](/docs/client/prediction/bubble) after each live step, once a tick. It takes an array of the IDs the bubble's own rules chose and the `Prediction`, and returns an iterable of the IDs to have: more to add entities, such as the player's rockets, and fewer to leave some out. It may read anything on the client, such as the camera. The roots are always in the bubble. The entities it adds join first, within `memberLimit`.

  `memberLimit` Optional
  : A number: the most members the bubble takes. Past it, an entity that would join stays on the room's timeline, and no member is made to leave. Entities attached to a root and predicted spawns don't count. Defaults to `32`.

  `memberTime` Optional
  : A number: the longest a member stays in the bubble after the roots last touched it, in seconds. It leaves sooner once it's at rest, or when it touches what this client doesn't predict. Defaults to `5`.

  `bubbleTolerance` Optional
  : A number: how far off a member can be drawn before [`bubbleDrift`](/docs/client/prediction/bubbledrift)'s verdict turns `"diverging"`, in the units of the fields drawn. Defaults to `0.05`, 5 cm for a stepper in metres. A stepper in pixels sets 5 cm in its pixels, such as `1.6` at 32 pixels a metre.

### Return value

A [`Prediction`](/docs/client/prediction), typed by the kind `find` returns when it returns one entity.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` before the client is ready, as before `connect()` resolves, and if the room has no ticks, since inputs are counted in the room's ticks. Also thrown with that name if this client already has a prediction that hasn't been stopped, since two predictions would each send an input for the same ticks: call the old one's [`stop()`](/docs/client/prediction/stop) first.

## Description

The prediction steps its roots with each input as soon as the player gives it, then, each time the room acknowledges inputs, replays the ones it hasn't acknowledged yet on top of the room's state. When the room's state differs from what it predicted, it counts a misprediction, and [`render()`](/docs/client/prediction/render) smooths the correction away over the next frames. [Client prediction](/docs/client/guides/prediction) explains inputs, acknowledgements and replay in full.

[`room.predictions`](/docs/client/room-client/predictions) holds every prediction `predict()` made on the client, stopped ones included. For remote entities, use [`interpolate()`](/docs/client/room-client/interpolate), or the prediction's [`reckon()`](/docs/client/prediction/reckon) for those the stepper moves.

## Examples

### Predicting the local paddle

In a game of pong, each player moves their own paddle with the arrow keys. The stepper is shared with the room, and its `parseInput()` refuses any input but -1, 0 or 1, so a player can't send a faster move.

```ts
// paddle.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Paddle = entity("paddle", { owner: "string", y: "f32" });
const schema = defineSchema({ entities: [Paddle] });

// The room passes the same stepper to defineRoom()
const stepper = defineStepper<{ dy: number }>({
  parseInput(raw) {
    const dy = (raw as { dy?: unknown }).dy;
    if (dy !== -1 && dy !== 0 && dy !== 1) throw new RangeError("dy is -1, 0 or 1");
    return { dy };
  },
  step(world, inputs, dt) {
    for (const paddle of world.all(Paddle)) paddle.y += (inputs.get(paddle.owner)?.dy ?? 0) * 8 * dt;
  },
});

const room = await connect("https://rooms.irt.io/my-game/pong", { schema });
const keys = new Set<string>();
// A tap released between two samples is never held at one, so presses wait for the next sample.
const pressed = new Set<string>();
addEventListener("keydown", (e) => {
  keys.add(e.key);
  pressed.add(e.key);
});
addEventListener("keyup", (e) => keys.delete(e.key));
const held = (key: string) => keys.has(key) || pressed.has(key);

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Paddle)].find((p) => p.owner === r.player),
  sample: () => {
    const input = { dy: (held("ArrowDown") ? 1 : 0) - (held("ArrowUp") ? 1 : 0) };
    pressed.clear();
    return input;
  },
  idle: (input) => input.dy === 0,
});
```

Each frame, the game draws the paddle where the prediction has it:

```ts nocheck
const { y } = me.render(["y"]);
```

### Predicting a tank and its shells

A tank's input drives its hull and its turret, so `find` returns both. Shells move by the step, so every shell in flight joins the bubble; `members` keeps only the player's own, so other tanks' shells are drawn on the room's timeline, where their hits are right.

```ts
// tank.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Hull = entity("hull", { owner: "string", x: "f32", y: "f32" });
const Turret = entity("turret", { owner: "string", aim: "angle" });
const Shell = entity("shell", { owner: "string", x: "f32", y: "f32", vx: "f32", vy: "f32" });
const schema = defineSchema({ entities: [Hull, Turret, Shell] });
const stepper = defineStepper<{ drive: number; traverse: number }>({
  step(world, inputs, dt) {
    for (const h of world.all(Hull)) {
      const input = inputs.get(h.owner);
      if (input) h.x += input.drive * 6 * dt;
    }
    for (const t of world.all(Turret)) {
      const input = inputs.get(t.owner);
      if (input) t.aim += input.traverse * 2 * dt;
    }
    for (const s of world.all(Shell)) {
      s.x += s.vx * dt;
      s.y += s.vy * dt;
    }
  },
});

const room = await connect("https://rooms.irt.io/my-game/tank-range", { schema });
const tank = room.predict(stepper, {
  find: (r) => [
    [...r.entities.all(Hull)].find((h) => h.owner === r.player),
    [...r.entities.all(Turret)].find((t) => t.owner === r.player),
  ],
  sample: () => ({ drive: 1, traverse: 0 }),
  members: (auto) =>
    auto.filter((id) => {
      const e = room.entities.get(id);
      return e?.kind !== Shell || e.owner === room.player;
    }),
});
const shells = tank.draw(Shell, ["x", "y"]);
```

## See also

- [`Prediction`](/docs/client/prediction)
- [`Prediction.bubble`](/docs/client/prediction/bubble), for `members` and the other bubble options
- [`RoomClient.interpolate()`](/docs/client/room-client/interpolate)
- [`defineStepper()`](/docs/room/definestepper)
- [Client prediction](/docs/client/guides/prediction)
