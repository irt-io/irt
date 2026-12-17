---
title: "Room: setAlarm() method"
description: The setAlarm() method of the Room interface sets one of the room's alarms, a time at which its onAlarm hook runs, whether the room is active or hibernated then.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`setAlarm()`** method of the [`Room`](/docs/room/room) interface sets one of the room's alarms: a time at which its [`onAlarm()`](/docs/room/room-definition/onalarm) hook runs, whether the room is active or hibernated then, and without a player connected. It replaces the alarm of the same name, if it's set.

## Syntax

```ts nocheck
setAlarm(at)
setAlarm(at, options)
```

### Parameters

`at`
: The time to run `onAlarm()`, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives them. A time in the past runs it at once.

`options` Optional
: An object with this property:

  `name` Optional
  : A string, at most 100 characters (`MAX_ALARM_NAME`), naming the alarm to set. Defaults to the unnamed alarm, whose name is `""`, so `{ name: "" }` sets the unnamed alarm too.

### Return value

None (`undefined`).

### Exceptions

`RangeError`
: Thrown if `at` isn't a finite number, or is more than 365 days ahead (`MAX_ALARM_AHEAD`); if `name` is longer than 100 characters; or if the alarm isn't set and the room has 1000 alarms set already (`MAX_ALARMS`), the unnamed one included.

`TypeError`
: Thrown if `options` is given and isn't an object, or if `name` isn't a string.

## Description

A room has an alarm for each name it sets one under, and an unnamed alarm. `setAlarm()` sets one, [`clearAlarm()`](/docs/room/room/clearalarm) drops one, [`room.alarms`](/docs/room/room/alarms) lists them, earliest first, and [`room.alarm`](/docs/room/room/alarm) is the unnamed alarm's time. Give a deadline that has its own life, such as a player's turn or a building's construction, an alarm of its own, named for it.

Alarms are room state. They survive hibernation and room host crashes, and are in `RoomState.alarm` and `RoomState.alarms`; a migration can't drop them. A call that sets one replies once it's held, as for any change to room state.

### When it fires

`onAlarm()` runs once for each alarm, at its time by `room.now()`, never early, and is told the alarm's `name` and `at`. Alarms due at the same time run one at a time, earliest first. A hibernated room wakes for its earliest alarm, with [`onWake()`](/docs/room/room-definition/onwake)'s `reason` set to `"alarm"`, and then runs `onAlarm()` at once. When it can't wake in time, as when the project is out of credit, it runs at the next wake, so `at` can be in the past.

An alarm is cleared once its `onAlarm()` returns or its promise resolves, unless `onAlarm()` set the same alarm again. Setting it again to the same time once that time has come doesn't count. A room host that crashes inside `onAlarm()` runs it again, so make it safe to repeat.

An `onAlarm()` that throws runs again for that alarm after 2, 4, 8, 16, 32 and 64 seconds (`ALARM_RETRIES`), with `retry` counting from 0, then the alarm is dropped and the error logged. The room's other alarms run on time meanwhile. One that set the same alarm again before throwing keeps it and isn't retried, unless it's already due.

### What it costs

A room that wakes for an alarm with no one connected hibernates again as soon as the alarms due are done, and is billed at least 30 seconds for the wake. A room with no connections stays active while an alarm is less than 2 minutes away, unless it runs a build that isn't live: then it hibernates 40 seconds after its last connection closes, to move to the live build, and wakes on it for the alarm. A pending alarm counts as activity for the room's retention.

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

### Building several things at once

Each building in a village finishes on an alarm named for its plot, so starting one doesn't move another's.

```ts
// village.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Building = entity("building", { plot: "string", type: "string", done: "bool" }, { key: "plot" });

export default defineRoom({
  schema: defineSchema({ entities: [Building] }),
  onMessage(message, { room }) {
    const { plot, type, minutes } = message as { plot: string; type: string; minutes: number };
    if (room.entities.get(Building, plot)) return;
    room.entities.create(Building, { plot, type });
    room.setAlarm(room.now() + minutes * 60_000, { name: plot });
  },
  onAlarm({ name }, { room }) {
    const building = room.entities.get(Building, name);
    if (building) building.done = true;
  },
});
```

`onAlarm()` runs once for each building, and the alarm's name says which plot finished. A room that also uses the unnamed alarm checks for `name === ""` first.

## See also

- [`Room.clearAlarm()`](/docs/room/room/clearalarm)
- [`Room.alarms`](/docs/room/room/alarms)
- [Alarms](/docs/room/one-page#alarms)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
