---
title: "Room: tickRate property"
description: The tickRate read-only property of the Room interface is the number of ticks the room runs each second.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`tickRate`** read-only property of the [`Room`](/docs/room/room) interface is the number of ticks the room runs each second.

## Value

An integer from 1 to 120: the `tickRate` of the room's definition. It's 0 in a room whose definition has no `tickRate`, which has no ticks.

## Description

A room with a `tickRate` runs the stepper and [`onTick()`](/docs/room/room-definition/ontick) that many times a second, with `dt` equal to `1 / tickRate` seconds, and sends what changed once per tick. A room without one sends what its code changed as soon as that code yields, and its [`room.tick`](/docs/room/room/tick) stays 0.

[`defineRoom()`](/docs/room/defineroom) throws a `RangeError` for a `tickRate` that isn't an integer from 1 to 120.

## Examples

### Turning seconds into ticks

A respawn timer counted in ticks stays exact whatever the tick rate.

```ts
// respawn.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Fighter = entity("fighter", { owner: "string", hp: "u8", respawnAt: "u32" });

export default defineRoom({
  tickRate: 30,
  schema: defineSchema({ entities: [Fighter] }),
  onTick({ room }) {
    for (const f of room.entities.all(Fighter)) {
      if (f.hp === 0 && f.respawnAt === 0) f.respawnAt = room.tick + 3 * room.tickRate;
      else if (f.respawnAt !== 0 && room.tick >= f.respawnAt) {
        f.hp = 100;
        f.respawnAt = 0;
      }
    }
  },
});
```

## See also

- [`Room.tick`](/docs/room/room/tick)
- [With or without ticks](/docs/room/one-page#with-or-without-ticks)
- [Ticks](/docs/room/one-page#ticks)
