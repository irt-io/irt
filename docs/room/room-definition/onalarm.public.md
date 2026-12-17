---
title: "RoomDefinition: onAlarm() hook"
description: The onAlarm() hook of a room definition runs when one of the room's alarms is due, whether the room is active or hibernated.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onAlarm()`** hook of a [room definition](/docs/room/room-definition) runs when one of the room's alarms is due, whether the room is active or hibernated then, and without a player connected. [`room.setAlarm()`](/docs/room/room/setalarm) sets an alarm.

## Syntax

```ts nocheck
defineRoom({
  onAlarm(alarm, { room }) {},
});
```

### Parameters

`alarm`
: An `AlarmInfo`, an object with these properties:

  `name`
  : A string, the name the alarm was set under, or `""` for the unnamed alarm.

  `at`
  : The time the alarm was set to, in wall-clock milliseconds. It's in the past when the room couldn't wake in time.

  `scheduledAt`
  : The same time as `at`, under a second name that room code may read instead.

  `retry`
  : 0 for the first run, then counting the runs for this alarm after `onAlarm()` threw.

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room) whose alarm is due, and `env` and `signal`.

### Return value

None, or a `Promise`. The alarm is cleared once `onAlarm()` returns or its promise resolves, unless it set the same alarm again.

### Exceptions

If `onAlarm()` throws, or its promise rejects, it runs again for that alarm after 2, 4, 8, 16, 32 and 64 seconds (`ALARM_RETRIES`), with `retry` counting from 0, and then the alarm is dropped and the error logged. The room and its other alarms keep running. An `onAlarm()` that set the same alarm again before throwing keeps it and isn't retried, unless it's already due, which runs on the same schedule.

## Description

A room has an alarm for each name it sets one under, and an unnamed alarm. They're room state, so they survive hibernation and room host crashes. `onAlarm()` runs once for each alarm, at its time by [`room.now()`](/docs/room/room/now), never early. Alarms due at the same time run one at a time, earliest first, each after the last `onAlarm()`'s promise resolves. A hibernated room wakes for its earliest alarm, with [`onWake()`](/docs/room/room-definition/onwake)'s `reason` set to `"alarm"`, and runs `onAlarm()` straight after `onWake()`. When the room can't wake in time, as when the project is out of credit, `onAlarm()` runs at the next wake with `at` in the past.

`onAlarm()` runs at least once per alarm: a room host that crashes inside it runs it again. Make it safe to repeat. Setting an alarm again to the time it holds, once that time has come, doesn't count as setting it again, so `onAlarm()` still clears it.

A room that wakes for an alarm with no one connected hibernates again as soon as the alarms due are done, and is billed at least 30 seconds for the wake. Alarm wakes are limited to 50 a second per project, so many rooms with an alarm at the same time run late; add a few minutes of jitter to such times.

## Examples

### Resetting a daily quest

A room with no ticks resets its daily quest at a time near midnight UTC, whether anyone is connected or not.

```ts
// daily.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Quest = entity("quest", { day: "u32", progress: "u32" });
const DAY = 24 * 3600_000;

function nextReset(now: number): number {
  return (Math.floor(now / DAY) + 1) * DAY + Math.floor(Math.random() * 5 * 60_000);
}

export default defineRoom({
  schema: defineSchema({ state: Quest }),
  onCreate({ room }) {
    room.setAlarm(nextReset(room.now()));
  },
  onAlarm(_alarm, { room }) {
    room.state.day = Math.floor(room.now() / DAY);
    room.state.progress = 0;
    room.setAlarm(nextReset(room.now()));
  },
});
```

## See also

- [Alarms](/docs/room/one-page#alarms)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
