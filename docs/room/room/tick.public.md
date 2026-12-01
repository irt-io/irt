---
title: "Room: tick property"
description: The tick read-only property of the Room interface counts the ticks the room has run.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`tick`** read-only property of the [`Room`](/docs/room/room) interface is the number of ticks the room has run.

## Value

A number.

- It's 0 in [`onCreate()`](/docs/room/room-definition/oncreate).
- Inside the stepper and [`onTick()`](/docs/room/room-definition/ontick), it's the number of the tick running, 1 for a new room's first.
- Between ticks, in [`onJoin()`](/docs/room/room-definition/onjoin), [`onMessage()`](/docs/room/room-definition/onmessage), [`onLeave()`](/docs/room/room-definition/onleave) and [`fetch()`](/docs/room/room-definition/fetch), it's the number of the last tick run. Writes made there go out with tick `room.tick + 1`.

## Description

`tick` is kept in room state, so it carries on across hibernation and crashes. Ticks stop while a room is hibernated, so it doesn't count time spent hibernated.

> [!NOTE]
> The client's `room.tick` is the tick of the last state update it applied, which is behind the room's.

## Examples

### Ending a round after a number of ticks

A round that lasts 60 seconds at 20 ticks per second ends exactly 1200 ticks after it starts.

```ts
// round.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 20,
  data: () => ({ endsAt: 0 }),
  onCreate({ room }) {
    room.data.endsAt = room.tick + 1200;
  },
  onTick({ room }) {
    if (room.tick === room.data.endsAt) room.broadcast({ type: "round-over" });
  },
});
```

## See also

- [Ticks](/docs/room/one-page#ticks)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
