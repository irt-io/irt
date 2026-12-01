---
title: "Room: alarm property"
description: The alarm read-only property of the Room interface is the time the room's alarm is set to, or undefined when it has none.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`alarm`** read-only property of the [`Room`](/docs/room/room) interface is the time the room's alarm is set to, or `undefined` when it has none.

## Value

Wall-clock milliseconds since the epoch, as [`room.now()`](/docs/room/room/now) gives them, or `undefined`.

## Description

A room has one alarm. [`room.setAlarm()`](/docs/room/room/setalarm) sets it, replacing any it had, and [`room.clearAlarm()`](/docs/room/room/clearalarm) drops it. When it's due, [`onAlarm()`](/docs/room/room-definition/onalarm) runs, waking the room if it's hibernated.

The alarm is room state, so `alarm` reads the same after hibernation and room host crashes. While `onAlarm()` runs, `alarm` is still the time it was set to. Once `onAlarm()` returns, or its promise resolves, the alarm is cleared and `alarm` is `undefined`, unless `onAlarm()` set a new one. An `onAlarm()` that throws, having neither cleared the alarm nor set a new one, keeps it while it runs again after 2, 4, 8, 16, 32 and 64 seconds, and the alarm is dropped after the last retry.

## Examples

### Telling players when the shop restocks

A shop restocks once a day on its alarm, and tells each player who joins when the next restock is.

```ts
// shop.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Shop = entity("shop", { stock: "u16" });
const DAY = 24 * 3600_000;

export default defineRoom({
  schema: defineSchema({ state: Shop }),
  onCreate({ room }) {
    room.state.stock = 50;
    room.setAlarm(room.now() + DAY);
  },
  onAlarm(_alarm, { room }) {
    room.state.stock = 50;
    room.setAlarm(room.now() + DAY);
  },
  onJoin(connection, { room }) {
    room.send(connection, { type: "restock", at: room.alarm ?? null });
  },
});
```

## See also

- [`Room.setAlarm()`](/docs/room/room/setalarm)
- [`Room.clearAlarm()`](/docs/room/room/clearalarm)
- [Alarms](/docs/room/one-page#alarms)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
