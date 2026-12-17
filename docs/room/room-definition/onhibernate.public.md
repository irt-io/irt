---
title: "RoomDefinition: onHibernate() hook"
description: The onHibernate() hook of a room definition runs before the room saves its room state and leaves its room host.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onHibernate()`** hook of a [room definition](/docs/room/room-definition) runs before the room saves its room state and leaves its room host.

## Syntax

```ts nocheck
defineRoom({
  onHibernate({ room }) {},
});
```

### Parameters

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room) that's hibernating, and `env` and `signal`.

### Return value

None, or a `Promise`. The room hibernates once `onHibernate()` has run, or once the promise it returned resolves.

### Exceptions

If `onHibernate()` throws, or its promise rejects, the room stops instead of hibernating. So does a hibernation that hasn't finished 8 seconds after it began, with the wait for leave hooks counted in them.

## Description

A room hibernates 30 seconds after its last connection closes, when it calls [`room.hibernate()`](/docs/room/room/hibernate), when its room host drains and when it goes to sleep. See [When a room hibernates](/docs/room/guides/hibernation#when-a-room-hibernates).

Before `onHibernate()`:

- Server API messages the room is still answering finish.
- In an ordinary hibernation, [`onLeave()`](/docs/room/room-definition/onleave) runs for each open connection, then [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) for every person still in presence.
- The room waits up to 5 seconds for the promises leave hooks returned, these and any still running from before, and for every data call it has started, awaited or not. It doesn't tick and its alarms don't run meanwhile, so a hook waiting on either waits the full 5 seconds. A data call still running after them fails with `E_UNAVAILABLE`, though a write may have happened.
- When the room goes to sleep, no one leaves: the owner writes the room holds are applied through [`writes`](/docs/room/room-definition/writes) instead.

What `onHibernate()` writes to room state is saved. [`room.data`](/docs/room/room/data), module variables and timers aren't, and a replay recording stops after `onHibernate()`. Room state is already streamed out as the room runs, so `onHibernate()` isn't needed to save it, and it doesn't run when a room host crashes.

## Examples

### Pausing a round clock

A round's time left is kept in room state while the room hibernates, so it carries on from there after the wake rather than running out while no one is there.

```ts
// round-clock.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Round = entity("round", { endsAt: "f64", leftMs: "f64" });

export default defineRoom({
  schema: defineSchema({ state: Round }),
  onCreate({ room }) {
    room.state.endsAt = room.now() + 5 * 60_000;
  },
  onHibernate({ room }) {
    room.state.leftMs = Math.max(0, room.state.endsAt - room.now());
  },
  onWake(_wake, { room }) {
    room.state.endsAt = room.now() + room.state.leftMs;
  },
});
```

## See also

- [`onWake()`](/docs/room/room-definition/onwake)
- [Hibernation](/docs/room/guides/hibernation)
