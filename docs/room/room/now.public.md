---
title: "Room: now() method"
description: The now() method of the Room interface returns the wall-clock time in milliseconds, following the test clock under @irtio/testing.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`now()`** method of the [`Room`](/docs/room/room) interface returns the wall-clock time in milliseconds since the epoch, as `Date.now()` does.

## Syntax

```ts nocheck
now()
```

### Parameters

None.

### Return value

A number: milliseconds since the epoch, from the room host's clock.

### Exceptions

None.

## Description

Use `room.now()` rather than `Date.now()` for anything the room times in real time: an alarm's time, a ban's or a mute's `expiresAt`, a deadline kept in room state. Under [`@irtio/testing`](/docs/tools/testing) it follows the test clock, so a test that advances the clock by an hour sees an hour pass; `Date.now()` doesn't move with it.

Times from `now()` are wall-clock times, so they stay meaningful across hibernation: a deadline saved in room state before the room hibernates can be compared with `room.now()` after it wakes.

## Examples

### Timing a race

A race keeps its start time in shared state and tells everyone each finisher's time.

```ts
// race.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Race = entity("race", { startedAt: "f64" });
const schema = defineSchema({ state: Race });

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.state.startedAt = room.now();
  },
  onMessage(message, { room, connection }) {
    if (message !== "finish") return;
    room.broadcast({ type: "finished", player: connection.player, ms: room.now() - room.state.startedAt });
  },
});
```

## See also

- [`Room.setAlarm()`](/docs/room/room/setalarm)
- [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation)
- [`@irtio/testing`](/docs/tools/testing)
