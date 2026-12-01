---
title: "Room: setAlarm() method"
description: The setAlarm() method of the Room interface sets the time at which the room's onAlarm hook runs, whether the room is active or hibernated then.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`setAlarm()`** method of the [`Room`](/docs/room/room) interface sets the room's alarm: the time at which its [`onAlarm()`](/docs/room/room-definition/onalarm) hook runs, whether the room is active or hibernated then, and without a player connected. It replaces any alarm the room had.

## Syntax

```ts nocheck
setAlarm(at)
```

### Parameters

`at`
: The time to run `onAlarm()`, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives them. A time in the past runs it at once.

### Return value

None (`undefined`).

### Exceptions

`RangeError`
: Thrown if `at` isn't a finite number, or is more than 365 days ahead (`MAX_ALARM_AHEAD`).

## Description

A room has one alarm. `setAlarm()` replaces it, [`clearAlarm()`](/docs/room/room/clearalarm) drops it, and [`room.alarm`](/docs/room/room/alarm) reads it, or is `undefined` when there's none. A room with several deadlines keeps them in its own state and sets the alarm to the earliest.

The alarm is room state. It survives hibernation and room host crashes, and is in `RoomState.alarm`; a migration can't drop it. A call that sets one replies once it's held, as for any change to room state.

### When it fires

`onAlarm()` runs at the alarm's time by `room.now()`, never early. A hibernated room wakes for it, with [`onWake()`](/docs/room/room-definition/onwake)'s `reason` set to `"alarm"`, and then runs `onAlarm()` at once. When it can't wake in time, as when the project is out of credit, it runs at the next wake. `onAlarm()`'s `scheduledAt` is the time the alarm was set to, so it can be in the past.

The alarm is cleared once `onAlarm()` returns or its promise resolves, unless `onAlarm()` set a new one. Setting it again to the same time once that time has come doesn't count as a new one. A room host that crashes inside `onAlarm()` runs it again, so make it safe to repeat.

An `onAlarm()` that throws runs again after 2, 4, 8, 16, 32 and 64 seconds (`ALARM_RETRIES`), with `retry` counting from 0, then the alarm is dropped and the error logged. One that set a new alarm before throwing keeps the new one and isn't retried, unless the new one is already due.

### What it costs

A room that wakes for its alarm with no one connected hibernates again as soon as `onAlarm()` is done, and is billed at least 10 seconds for the wake. A room with no connections stays active while its alarm is less than 2 minutes away. A pending alarm counts as activity for the room's retention.

Alarm wakes are limited to 50 a second per project, so thousands of rooms with an alarm at the same time, such as a daily reset, run late. Add a few minutes of jitter to such times.

`irt dev`, `@irtio/testing` and the self-hosted room host fire alarms in process. In `@irtio/testing` they follow the test clock, so `room.host.advance()` reaches them.

## Examples

### Ripening crops while no one plays

A farm's crops ripen six hours after planting, whether or not the player is there to see it.

```ts
// farm.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Farm = entity("farm", { ripeAt: "f64", ripe: "bool" });

export default defineRoom({
  schema: defineSchema({ state: Farm }),
  onMessage(message, { room }) {
    if (message !== "plant") return;
    room.state.ripe = false;
    room.state.ripeAt = room.now() + 6 * 3600_000;
    room.setAlarm(room.state.ripeAt);
  },
  onAlarm(_alarm, { room }) {
    if (room.now() >= room.state.ripeAt) room.state.ripe = true;
  },
});
```

## See also

- [`Room.clearAlarm()`](/docs/room/room/clearalarm)
- [Alarms](/docs/room/one-page#alarms)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
