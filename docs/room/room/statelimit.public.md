---
title: "Room: stateLimit property"
description: The stateLimit property of the Room interface is the room state bytes the room's size holds, past which writes that grow room state throw.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.6"
---

The **`stateLimit`** read-only property of the [`Room`](/docs/room/room) interface is the room state bytes the room's size holds.

## Value

A number of bytes: 8 MB (8,388,608) for a `standard` room, 16 MB for a `large` one and 32 MB for an `extra-large` one.

## Description

A write that would grow [`room.stateSize`](/docs/room/room/statesize) past `stateLimit` throws a `RangeError` and changes nothing. Room state that writes don't count, such as a migration's, can take a room over its limit; it keeps running, refusing writes that grow room state, unless room state passes the limit by more than an eighth, which stops the room.

## Examples

### Warning players as the world fills

```ts
// world.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 20,
  onTick({ room }) {
    if (room.tick % 100 === 0 && room.stateSize > room.stateLimit * 0.9) {
      room.broadcast({ notice: "The world is almost full." });
    }
  },
});
```

## See also

- [`Room.stateSize`](/docs/room/room/statesize)
- [Room state and the managed store](/docs/room/guides/room-state#limits)
- [Limits](/docs/hosting/limits)
