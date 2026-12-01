---
title: "Presence: size property"
description: The size read-only property of the Presence interface is the number of presence entries in the room.
section: Room API
order: 1
api: Room API
interface: Presence
kind: property
since: "5.0"
---

The **`size`** read-only property of the [`Presence`](/docs/room/presence) interface is the number of presence entries in the room.

## Value

A whole number, at most `MAX_PRESENCE` (1024). It counts every entry: players whose connection dropped and whose grace hasn't ended, with `connected` `false`, and bots.

## Description

`size` counts players, not connections: [`room.connections.size`](/docs/room/room/connections) counts the open connections, and a player in its grace has none.

## Examples

### Starting a match once four players are in

The match starts when the room holds four presence entries, people and bots alike.

```ts
// start.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  data: () => ({ started: false }),
  onJoin(_connection, { room }) {
    if (room.data.started || room.presence.size < 4) return;
    room.data.started = true;
    room.broadcast({ type: "start" });
  },
});
```

## See also

- [`Room.connections`](/docs/room/room/connections)
- [Presence](/docs/room/guides/presence)
