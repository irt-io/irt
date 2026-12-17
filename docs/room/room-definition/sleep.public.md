---
title: "RoomDefinition: sleep property"
description: The sleep property of a room definition puts the room to sleep once it has been quiet for a time, with its players still connected.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`sleep`** property of a [room definition](/docs/room/room-definition) puts the room to sleep once it has gone quiet: it hibernates while the router holds its players' connections, and the next thing a player does wakes it, with no one leaving. Time asleep costs no room-hours.

## Value

An object with this property:

`after`
: A positive number of milliseconds. The room sleeps once it has been quiet this long.

Without `sleep`, a room sleeps only when its code calls [`room.hibernate({ keepConnections: true })`](/docs/room/room/hibernate).

### Exceptions

`RangeError`
: Thrown if `sleep.after` isn't a positive number of milliseconds, when [`defineRoom()`](/docs/room/defineroom) checks the definition.

## Description

A room is quiet while no client sends a frame other than a ping, the room sends, broadcasts and stores nothing, no call or server API request is in flight, and no player's presence is in its grace. A pending alarm doesn't keep the room awake, however near: the room sleeps and wakes for the alarm at its time, with its connections still held. A wake bills its length, `after` included, and at least 30 seconds, so sleep saves room-hours only on quiet gaps longer than both `after` and about 30 seconds; see [When sleep pays](/docs/room/guides/hibernation#when-sleep-pays).

Opting in promises that the room keeps every deadline in an alarm, not in `setTimeout()` or by counting ticks, and keeps in room state, or rebuilds in [`onWake()`](/docs/room/room-definition/onwake), anything else it needs.

When the room goes to sleep:

- [`onLeave()`](/docs/room/room-definition/onleave) and [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) don't run. [`onHibernate()`](/docs/room/room-definition/onhibernate) does, after the owner writes the room holds are applied through [`writes`](/docs/room/room-definition/writes).
- Presence is kept, and each connection with its `data` as JSON of at most `MAX_SLEPT_DATA`, 4 KB. A connection's `data` over that, or that doesn't serialize, wakes as `{}`, and the room logs it.

A message, call, owner write or presence status from a held connection wakes it, and the router delivers it after the wake, in order. So does a held connection closing, a new connection, an alarm and a server API call. Unreliable messages and inputs are dropped while it sleeps.

At the wake, each connection comes back with a new ID and its `data`, without [`onJoin()`](/docs/room/room-definition/onjoin). `onWake()` runs with `slept` `true`, then `onLeave()` for saved connections that didn't come back, then what the held connections sent; then ticks resume and every client gets a full state update.

Every wake is billed at least 30 seconds. A project's sleeping rooms hold at most `limits.maxSleepingConnections` connections at once, 10,000 by default; past it, a room that sleeps closes its connections with close code 4011. A held connection may send 64 messages or 256 KB before its room wakes; past it, it closes with close code 4006.

## Examples

### Sleeping between moves in a board game

A turn-based board game sleeps after a minute with no moves, and the next move wakes it.

```ts
// board.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { cells: "string", turn: "string" });

export default defineRoom({
  schema: defineSchema({ state: Board }),
  sleep: { after: 60_000 },
  onCreate({ room }) {
    room.state.cells = ".".repeat(9);
  },
  onJoin(connection, { room }) {
    if (room.state.turn === "") room.state.turn = connection.player;
  },
  onMessage(message, { room, connection }) {
    const cell = (message as { cell?: unknown }).cell;
    if (typeof cell !== "number" || room.state.turn !== connection.player || room.state.cells[cell] !== ".") return;
    room.state.cells = room.state.cells.slice(0, cell) + "x" + room.state.cells.slice(cell + 1);
  },
});
```

## See also

- [Sleeping rooms](/docs/room/one-page#sleeping-rooms)
- [Hibernation](/docs/room/guides/hibernation#sleeping-rooms)
