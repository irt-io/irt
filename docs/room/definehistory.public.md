---
title: "defineHistory() function"
description: The defineHistory() function declares fields of one entity kind for a room to record each tick, so it can rewind them for lag compensation.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`defineHistory()`** function declares fields of one entity kind for a room to record after each tick's state update, so [`room.rewind()`](/docs/room/room/rewind) can give them as a past tick had them, for [lag compensation](/docs/room/guides/lag-compensation).

## Syntax

```ts nocheck
defineHistory(kind, fields)
```

### Parameters

`kind`
: An entity kind of the room's schema.

`fields`
: An array of the kind's number, `bool` and `quat` fields to record, at least one. A rewind between two ticks interpolates every number field, integer types included, as the client's `room.interpolate()` draws them, so a discrete number such as a team or a state reads as 1.5 at the tick it changes from 1 to 2; it turns a `quat` the short way round. Record fields that move continuously, such as a position, or round what you read back; a `bool` takes the earlier tick's value.

### Return value

A [`History`](/docs/room/history), to list in the room definition's `history`.

### Exceptions

`TypeError`
: Thrown if `fields` is empty, lists a field twice, lists a field the kind doesn't have or lists a `string`, `bytes` or `json` field.

## Description

`defineRoom()` throws when `history` lists a kind that isn't one of the schema's entity kinds, or when the room has no `tickRate`. Each recorded entity costs 8 bytes per field per kept tick, 32 for a `quat`, plus 128 bytes, and all of a room's histories together are capped at `MAX_HISTORY` (8 MB).

## Examples

### Checking a shot where the shooter saw the target

The shot comes in the player's input, so `connection.viewTick` is the time the player saw when aiming.

```ts
// sniper.ts
import { defineHistory, defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

const Target = entity("target", { x: "f32", y: "f32", alive: "bool" });
const positions = defineHistory(Target, ["x", "y", "alive"]);
type Aim = { shot?: { x: number; y: number } };

export default defineRoom({
  tickRate: 30,
  schema: defineSchema({ entities: [Target] }),
  stepper: defineStepper<Aim>({ step() {} }),
  history: [positions],
  onTick({ room }) {
    for (const connection of room.connections.values()) {
      const shot = (connection.input as Aim | undefined)?.shot;
      if (!shot) continue;
      for (const [id, past] of room.rewind(positions, connection.viewTick)) {
        if (past.alive && Math.hypot(past.x - shot.x, past.y - shot.y) < 1) room.broadcast({ type: "hit", target: id });
      }
    }
  },
});
```

## See also

- [`History`](/docs/room/history)
- [Lag compensation](/docs/room/guides/lag-compensation)
