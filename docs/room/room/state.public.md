---
title: "Room: state property"
description: The state read-only property of the Room interface is the shared state every connection sees.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`state`** read-only property of the [`Room`](/docs/room/room) interface is the room's shared state: one record of the schema's `state` kind that every connection sees.

## Value

An object with the fields of the schema's `state` kind. The property itself can't be replaced; write its fields.

## Description

Writes to `room.state`'s fields sync to every connection, whatever [`interest`](/docs/room/room-definition/interest) says, and are room state, so they survive hibernation and room host crashes. A field the room never set has its kind's default: `false`, `0`, `""` and so on. A write of the wrong type throws a `TypeError`, and an integer out of range or a value over its size limit throws a `RangeError`.

Shared state is entity 0: [`room.entities.get(0)`](/docs/room/entities/get) returns it, but it isn't counted in [`room.entities.count`](/docs/room/entities/count). For what only one player sees, use private state, [`room.private()`](/docs/room/room/private).

## Examples

### Running a countdown in shared state

A round counts down from 5 seconds in shared state, so every client shows the same number, then starts.

```ts
// countdown.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Round = entity("round", { phase: "string", secondsLeft: "u8" });

export default defineRoom({
  tickRate: 10,
  schema: defineSchema({ state: Round }),
  onCreate({ room }) {
    room.state.phase = "countdown";
    room.state.secondsLeft = 5;
  },
  onTick({ room }) {
    if (room.state.phase !== "countdown" || room.tick % room.tickRate !== 0) return;
    room.state.secondsLeft -= 1;
    if (room.state.secondsLeft === 0) room.state.phase = "playing";
  },
});
```

## See also

- [`Room.entities`](/docs/room/room/entities)
- [Room state and the managed store](/docs/room/guides/room-state)
- [State sync and interest](/docs/room/guides/state-sync)
