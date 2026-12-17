---
title: "Room: hibernate() method"
description: The hibernate() method of the Room interface asks for the room to hibernate now, closing its connections or, with keepConnections, sleeping while they stay open.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`hibernate()`** method of the [`Room`](/docs/room/room) interface asks for the room to hibernate now. By default its open connections close; with `keepConnections`, the room sleeps instead: it hibernates while the router holds its connections, and the next thing a player does wakes it.

## Syntax

```ts nocheck
hibernate()
hibernate(options)
```

### Parameters

`options` Optional
: An object with this property:

  `keepConnections` Optional
  : `true` to sleep, keeping every connection open. Default `false`.

### Return value

None (`undefined`). It returns at once; the room hibernates after the code that called it, or, when it sleeps, once nothing keeps it awake.

### Exceptions

None.

## Description

### Hibernating

Without `keepConnections`, each open connection runs [`onLeave()`](/docs/room/room-definition/onleave) and closes with close code 4011 when the room hibernates, and their clients don't reconnect by themselves; the game can offer a rejoin, and connecting again wakes the room. Then [`onHibernate()`](/docs/room/room-definition/onhibernate) runs, any replay being recorded stops and the room saves its room state.

Server API requests the room is still answering finish first, so a [`fetch()`](/docs/room/room-definition/fetch) that calls `hibernate()` still sends its response, and what it writes is in the room state.

A room on an older build wakes on the live one, so a room can call `hibernate()` between rounds to move its players to a new build soon after a deploy; see [When a build goes live](/docs/hosting/builds#when-a-build-goes-live).

### Sleeping

With `keepConnections: true`, no one leaves, and time asleep costs no room-hours. It suits turn-based and board games, chat, presence pages and lobbies, where players stay connected but little happens.

The room sleeps once no call or server API request is in flight, [`onAlarm()`](/docs/room/room-definition/onalarm) isn't running and no player's presence is in its grace. A pending alarm doesn't stop it, however near: the room wakes for the alarm at its time with its connections held. The host can refuse, as for an empty room whose retention is `"none"`, which is deleted once idle instead. A room with [`sleep.after`](/docs/room/room-definition/sleep) in its definition asks again after its next idle period; one without it stays awake until it asks again.

`sleep.after` in the definition sleeps the room by itself once it has gone that long with no frame from any client but a ping, nothing sent, broadcast or stored, no call or server API request in flight and no player's presence in its grace. Prefer it to sleeping after every message: every wake is billed at least 30 seconds, so a room that sleeps after each message pays 30 seconds a message.

A room that sleeps keeps every deadline in its [alarm](/docs/room/room/setalarm), not in `setTimeout` or by counting ticks, since neither runs while it sleeps. It keeps in room state, or rebuilds in [`onWake()`](/docs/room/room-definition/onwake), anything else it needs.

#### What's kept

Presence, and each connection with its `data` as JSON of at most `MAX_SLEPT_DATA` (4 KB). A connection's `data` over that, or that doesn't serialize, wakes as `{}`, and the room logs it. [`onLeave()`](/docs/room/room-definition/onleave) and [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) don't run; [`onHibernate()`](/docs/room/room-definition/onhibernate) does, after the owner writes the room holds are applied through [`writes`](/docs/room/room-definition/writes).

#### What wakes it

- A message, call, owner write or presence status from a held connection. The router holds it and delivers it after the wake, in order.
- A held connection closing, so the others see the player leave. When the last held connection closes, the room stays asleep, and its next wake runs `onLeave()` for everyone it saved.
- A new connection, an alarm or a server API call.

Unreliable messages and inputs are dropped while the room sleeps, and the router answers pings.

#### What happens at the wake

Each connection comes back in `room.connections` with a new ID and its `data`, without [`onJoin()`](/docs/room/room-definition/onjoin). `onWake()` runs with `slept: true`, then the room handles what the held connections sent. A saved connection that didn't come back can still come back for 10 seconds, without `onJoin()`; after that `onLeave()` runs for it and its player leaves presence. The room doesn't go to sleep again before then. Then ticks resume and every client gets a full state update.

#### What limits it

- A project's sleeping rooms hold at most `limits.maxSleepingConnections` connections at once, 10,000 by default. Past it, a room that sleeps closes its connections with close code 4011, as `hibernate()` without `keepConnections` does.
- A held connection may send 64 messages or 256 KB before its room wakes. Past it, it closes with close code 4006.

Held connections are metered and cost nothing; see [Credit](/docs/hosting/limits#credit).

## Examples

### Hibernating between rounds

The room's creator ends the round, and the room hibernates so the next round starts on the live build.

```ts
// between-rounds.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Match = entity("match", { round: "u16" });
const schema = defineSchema({ state: Match });

export default defineRoom({
  schema,
  onMessage(message, { room, connection }) {
    if (message !== "end-round" || connection.player !== room.creator) return;
    room.state.round += 1;
    room.hibernate();
  },
});
```

### Sleeping while a player thinks

A correspondence board game sleeps after each move until the next one. Its players stay connected and see the move at once when it comes.

```ts
// correspondence.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { moves: "u16", toMove: "string" });

export default defineRoom({
  schema: defineSchema({ state: Board }),
  onMessage(message, { room, connection }) {
    if (message !== "move" || connection.player !== room.state.toMove) return;
    room.state.moves += 1;
    const next = [...room.connections.values()].find((c) => c.player !== connection.player);
    if (next) room.state.toMove = next.player;
    room.hibernate({ keepConnections: true });
  },
});
```

## See also

- [`sleep`](/docs/room/room-definition/sleep), to sleep once the room has gone quiet
- [`Room.setAlarm()`](/docs/room/room/setalarm), for deadlines in a room that sleeps
- [Errors and close codes](/docs/client/errors), for close code 4011
- [How rooms hibernate and wake](/docs/room/guides/hibernation)
