---
title: "Room: clearAlarm() method"
description: The clearAlarm() method of the Room interface drops one of the room's alarms, so onAlarm doesn't run for it.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`clearAlarm()`** method of the [`Room`](/docs/room/room) interface drops one of the room's alarms, so [`onAlarm()`](/docs/room/room-definition/onalarm) doesn't run for it. Clearing an alarm that isn't set changes nothing.

## Syntax

```ts nocheck
clearAlarm()
clearAlarm(name)
```

### Parameters

`name` Optional
: A string, the name of the alarm to drop, as given to [`setAlarm()`](/docs/room/room/setalarm). Defaults to the unnamed alarm, whose name is `""`. The room's other alarms are left as they are.

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `name` isn't a string.

`RangeError`
: Thrown if `name` is longer than 100 characters (`MAX_ALARM_NAME`).

## Description

Afterwards the alarm is gone from [`room.alarms`](/docs/room/room/alarms), and for the unnamed alarm [`room.alarm`](/docs/room/room/alarm) is `undefined`. Alarms are room state, so clearing one is a change to room state too, and holds across hibernation.

Clearing an alarm inside its `onAlarm()` also stops its retries: an `onAlarm()` that clears its alarm and then throws is logged and doesn't run again for it.

## Examples

### Calling off a turn timer

A game that ends early has no turn left to time out.

```ts
// duel.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Duel = entity("duel", { over: "bool" });

export default defineRoom({
  schema: defineSchema({ state: Duel }),
  onCreate({ room }) {
    room.setAlarm(room.now() + 60_000);
  },
  onMessage(message, { room, connection }) {
    if (message !== "resign") return;
    room.state.over = true;
    room.clearAlarm();
    room.broadcast({ type: "resigned", player: connection.player });
  },
  onAlarm(_alarm, { room }) {
    room.state.over = true;
    room.broadcast({ type: "timeout" });
  },
});
```

## See also

- [`Room.setAlarm()`](/docs/room/room/setalarm)
- [`Room.alarms`](/docs/room/room/alarms)
- [Alarms](/docs/room/one-page#alarms)
