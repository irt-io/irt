---
title: "Room: connections property"
description: The connections read-only property of the Room interface is a read-only Map of the room's open connections, by connection ID.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`connections`** read-only property of the [`Room`](/docs/room/room) interface is a read-only `Map` of the room's open connections, keyed by connection ID.

## Value

A `ReadonlyMap` from [connection ID](/docs/room/connection/id) to [`Connection`](/docs/room/connection).

## Description

A connection is in the map from right before [`onJoin()`](/docs/room/room-definition/onjoin) runs, so `onJoin()` sees it, until it closes: it's gone from the map by the time [`onLeave()`](/docs/room/room-definition/onleave) runs for it. A player has at most one connection; when a player connects again, the older connection closes first.

Connections aren't room state. A room that hibernates closes them, so after a wake the map fills as players reconnect. A room that went to sleep is the exception: its connections are back in the map in [`onWake()`](/docs/room/room-definition/onwake), with their [`data`](/docs/room/connection/data).

Bots have no connection, so they aren't in the map; [`room.presence`](/docs/room/room/presence) lists people and bots.

## Examples

### Taking a room off quick join once it's full

A duel takes itself off quick join once two players are in, and puts itself back when one leaves. A third player who gets in anyway is kicked.

```ts
// duel.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection, { room }) {
    if (room.connections.size > 2) return room.kick(connection, "the duel is full");
    if (room.connections.size === 2) room.setPublic(false);
  },
  onLeave(_connection, { room }) {
    if (room.connections.size < 2) room.setPublic(true);
  },
});
```

## See also

- [`Room.send()`](/docs/room/room/send)
- [`Room.broadcast()`](/docs/room/room/broadcast)
- [`Connection`](/docs/room/connection)
