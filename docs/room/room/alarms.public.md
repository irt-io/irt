---
title: "Room: alarms property"
description: The alarms read-only property of the Room interface lists every alarm the room has set, each with its name and time, earliest first.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.6"
---

The **`alarms`** read-only property of the [`Room`](/docs/room/room) interface lists every alarm the room has set, each with its name and time, earliest first.

## Value

A frozen array of objects, each with these properties:

`name`
: A string, the name the alarm was set under with [`room.setAlarm()`](/docs/room/room/setalarm). It's `""` for the unnamed alarm.

`at`
: The time the alarm is set to, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives them.

The array is empty when no alarm is set. Alarms set to the same time are in order of their names, compared as strings, so the unnamed alarm comes first.

## Description

A room has an alarm for each name it sets one under, and an unnamed alarm, at most 1000 in all (`MAX_ALARMS`). `alarms` is a new array after each [`setAlarm()`](/docs/room/room/setalarm) or [`clearAlarm()`](/docs/room/room/clearalarm), so an array read earlier doesn't change. [`room.alarm`](/docs/room/room/alarm) is the unnamed alarm's time alone.

Alarms are room state, so `alarms` reads the same after hibernation and room host crashes. While [`onAlarm()`](/docs/room/room-definition/onalarm) runs for an alarm, the alarm is still in `alarms`. Once `onAlarm()` returns, or its promise resolves, it's gone, unless `onAlarm()` set it again.

## Examples

### Showing the timers in a city builder

A city builder starts a construction timer for each building, and tells each player who joins which buildings are under way and when they finish.

```ts
// city.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room }) {
    const { build, seconds } = message as { build: string; seconds: number };
    room.setAlarm(room.now() + seconds * 1000, { name: build });
  },
  onAlarm({ name }, { room }) {
    room.broadcast({ type: "built", building: name });
  },
  onJoin(connection, { room }) {
    const building = room.alarms.map(({ name, at }) => ({ building: name, doneAt: at }));
    room.send(connection, { type: "building", building });
  },
});
```

The first entry in `alarms` is always the next to finish, so a client can show it as the next event without sorting.

## See also

- [`Room.setAlarm()`](/docs/room/room/setalarm)
- [`Room.clearAlarm()`](/docs/room/room/clearalarm)
- [`Room.alarm`](/docs/room/room/alarm)
- [Alarms](/docs/room/one-page#alarms)
