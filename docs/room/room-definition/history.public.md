---
title: "RoomDefinition: history property"
description: The history property of a room definition lists the entity fields the room records each tick, for room.rewind().
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`history`** property of a [room definition](/docs/room/room-definition) lists the entity fields the room records after each tick's state update, so [`room.rewind()`](/docs/room/room/rewind) can return them as a past tick sent them. It's for lag compensation: checking a shot against what the shooter saw.

## Value

A read-only array of [`History`](/docs/room/history) objects, each made with [`defineHistory()`](/docs/room/definehistory) for one entity kind. It needs a [`tickRate`](/docs/room/room-definition/tickrate).

### Exceptions

`Error`
: Thrown if the room has no `tickRate`, or if `history` lists a kind that isn't an entity kind of the room's schema, when [`defineRoom()`](/docs/room/defineroom) checks the definition.

## Description

`room.rewind(history, tick)` takes one of the histories listed here; it throws for any other.

- The room keeps `ceil(tickRate × MAX_REWIND_MS / 1000) + 2` ticks: 22 at 20 ticks a second, 122 at 120. `MAX_REWIND_MS` is 1000.
- Each recorded entity costs 8 bytes per field per kept tick, plus 128 bytes. All of a room's histories together hold at most `MAX_HISTORY`, 8 MB; past it, new entities aren't recorded until deleted ones leave the kept ticks, and the room logs an error once.
- A history isn't room state. It's kept in memory, never saved, and starts empty when the room starts or wakes.

## Examples

### Checking a hit where the shooter saw it

A shot message carries where the player aimed, and the room checks it against where each target was at the time the shooter saw, the message's `viewTick`.

```ts
// sniper.ts
import { defineHistory, defineRoom, defineSchema, entity } from "@irtio/room";

const Target = entity("target", { x: "f32", y: "f32" });
const targets = defineHistory(Target, ["x", "y"]);

export default defineRoom({
  schema: defineSchema({ entities: [Target] }),
  tickRate: 30,
  history: [targets],
  onMessage(message, { room, connection, viewTick }) {
    const shot = message as { x?: unknown; y?: unknown };
    if (typeof shot.x !== "number" || typeof shot.y !== "number") return;
    for (const [id, past] of room.rewind(targets, viewTick)) {
      if (Math.hypot(past.x - shot.x, past.y - shot.y) < 1) room.broadcast({ type: "hit", target: id, by: connection.player });
    }
  },
});
```

## See also

- [`History`](/docs/room/history)
- [Lag compensation](/docs/room/guides/lag-compensation)
