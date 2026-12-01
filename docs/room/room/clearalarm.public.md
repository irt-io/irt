---
title: "Room: clearAlarm() method"
description: The clearAlarm() method of the Room interface drops the room's alarm, so onAlarm doesn't run for it.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`clearAlarm()`** method of the [`Room`](/docs/room/room) interface drops the room's alarm, so [`onAlarm()`](/docs/room/room-definition/onalarm) doesn't run for it. A room without an alarm is left as it is.

## Syntax

```ts nocheck
clearAlarm()
```

### Parameters

None.

### Return value

None (`undefined`).

### Exceptions

None.

## Description

Afterwards [`room.alarm`](/docs/room/room/alarm) is `undefined`. The alarm is room state, so clearing it is a change to room state too, and holds across hibernation.

Clearing the alarm inside `onAlarm()` also stops its retries: an `onAlarm()` that clears the alarm and then throws is logged and doesn't run again.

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
- [Alarms](/docs/room/one-page#alarms)
