---
title: "Connection: reckonTick property"
description: The reckonTick read-only property of the Connection interface is the time, in ticks, at which the player's client drew the entities it reckons when it sent the input applied this tick.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`reckonTick`** read-only property of the [`Connection`](/docs/room/connection) interface is the time, in ticks to 1/256 of a tick, at which the player's client last drew the entities it reckons with [`prediction.reckon()`](/docs/client/guides/prediction#reckoning-remote-entities), when it sent the input applied this tick, or the last input applied. Rewind a reckoned kind to it with [`room.rewind()`](/docs/room/room/rewind) to check a hit against what the player saw.

## Value

A number, with a fraction, from two ticks before the input's tick up to the tick before. Don't use it as a map key or compare it with `===`.

- When the connection opens, it's the room's tick then.
- Each input carries how far past the tick two before its own the client last drew reckoned entities, in 256ths of a tick, and 0 when it reckons none. When the room applies the input for tick `T`, `reckonTick` becomes `T - 2` plus that.
- A client older than client protocol 9 draws reckoned entities a tick later and says how far past the tick before its input's, so for it `reckonTick` is `T - 1` plus that.

## Description

Reckoned entities are drawn on the player's own timeline, where the room will have them when the input arrives, not in the past as interpolated ones are. So [`viewTick`](/docs/room/connection/viewtick) is the wrong time for them. The client draws them a tick behind its newest step, as it draws the local player, so in `onTick()` for tick `T` `reckonTick` falls between the room's records of ticks `T - 2` and `T - 1`, and `room.rewind()` interpolates between them. Rewind in [`onTick()`](/docs/room/room-definition/ontick), after the stepper has moved them, not in the stepper.

Without a history of the reckoned kind, checking against the present is close: it's what the player saw to within a tick of the target's movement.

## Examples

### Returning a ball where the batter saw it

The batter's client draws the ball with `prediction.reckon()`, so a swing is checked against the ball rewound to the batter's reckon tick.

```ts
// batting.ts
import { defineHistory, defineRoom, defineSchema, defineStepper, entity, type RoomEntity } from "@irtio/room";

const Ball = entity("ball", { x: "f32", vx: "f32" });
const flight = defineHistory(Ball, ["x"]);
type Swing = { swing?: boolean };

const stepper = defineStepper<Swing>({
  step(world, _inputs, dt) {
    for (const ball of world.all(Ball)) ball.x += ball.vx * dt;
  },
});

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Ball] }),
  stepper,
  history: [flight],
  onCreate({ room }) {
    room.entities.create(Ball, { x: 20, vx: -15 });
  },
  onTick({ room }) {
    for (const connection of room.connections.values()) {
      if (!(connection.input as Swing | undefined)?.swing) continue;
      for (const seen of room.rewind(flight, connection.reckonTick).values()) {
        const ball = room.entities.get(seen.id) as RoomEntity<typeof Ball> | undefined;
        // The bat reaches 1 unit either side of the batter at x = 0
        if (ball && Math.abs(seen.x) <= 1) ball.vx = Math.abs(ball.vx);
      }
    }
  },
});
```

The ball is returned from where the room has it now, so only the check uses the rewound position.

## See also

- [`Connection.viewTick`](/docs/room/connection/viewtick)
- [`Room.rewind()`](/docs/room/room/rewind)
- [Lag compensation](/docs/room/guides/lag-compensation#reckoned-targets), for checking hits on reckoned targets
