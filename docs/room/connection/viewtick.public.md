---
title: "Connection: viewTick property"
description: The viewTick read-only property of the Connection interface is the time, in ticks, of the room state the player was looking at when they sent the input applied this tick.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`viewTick`** read-only property of the [`Connection`](/docs/room/connection) interface is the time, in ticks to 1/256 of a tick, of the room state the player was looking at when they sent the input applied this tick, or the last input applied. Rewind to it with [`room.rewind()`](/docs/room/room/rewind) to check a hit against what the player saw.

## Value

A number at or before [`room.tick`](/docs/room/room/tick), with a fraction: `room.rewind()` interpolates between the two ticks either side. Don't use it as a map key or compare it with `===`.

- When the connection opens, it's the room's tick then.
- Each input carries the time the client last drew remote entities at with [`room.interpolate()`](/docs/room/guides/state-sync#on-the-client), behind the input's own tick by the round trip and the client's interpolation delay; a client that drew none lately sends its interpolation time. When the room applies an input, `viewTick` becomes that time.
- It's never more than `MAX_REWIND_MS` (1000 ms) of ticks behind the room. The client reports it, so the room clamps a view tick older than that.

## Description

`viewTick` matters only in a room with a stepper, since inputs go to the stepper. Read it in [`onTick()`](/docs/room/room-definition/ontick), which runs right after the stepper, together with [`input`](/docs/room/connection/input). A message or a call carries a view tick of its own, which `onMessage()` gets as [`context.viewTick`](/docs/room/room-definition/onmessage) and a call handler as [`context.viewTick`](/docs/room/room-definition/calls). Messages don't change `connection.viewTick`. For entities the client draws with `prediction.reckon()`, rewind to [`reckonTick`](/docs/room/connection/reckontick) instead.

## Examples

### Tagging a runner where the chaser saw it

```ts
// tag.ts
import { defineHistory, defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", it: "bool" }, { key: "owner" });
const trail = defineHistory(Runner, ["x", "y"]);
type Input = { dx: number; dy: number; tag?: string };

const stepper = defineStepper<Input>({
  step(world, inputs, dt) {
    for (const runner of world.all(Runner)) {
      const input = inputs.get(runner.owner);
      if (input) {
        runner.x += input.dx * 6 * dt;
        runner.y += input.dy * 6 * dt;
      }
    }
  },
});

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Runner] }),
  stepper,
  history: [trail],
  onJoin(connection, { room }) {
    if (!room.entities.get(Runner, connection.player)) room.entities.create(Runner, { owner: connection.player });
  },
  onTick({ room }) {
    for (const connection of room.connections.values()) {
      const tag = (connection.input as Input | undefined)?.tag;
      const chaser = room.entities.get(Runner, connection.player);
      const target = tag === undefined ? undefined : room.entities.get(Runner, tag);
      if (!chaser?.it || !target) continue;
      const seen = room.rewind(trail, connection.viewTick).get(target.id);
      if (seen && Math.hypot(seen.x - chaser.x, seen.y - chaser.y) < 1) {
        chaser.it = false;
        target.it = true;
      }
    }
  },
});
```

## See also

- [`Connection.input`](/docs/room/connection/input)
- [`Connection.reckonTick`](/docs/room/connection/reckontick)
- [Lag compensation](/docs/room/guides/lag-compensation)
