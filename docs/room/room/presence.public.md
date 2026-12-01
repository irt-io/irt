---
title: "Room: presence property"
description: The presence read-only property of the Room interface is the room's Presence, who is in the room.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`presence`** read-only property of the [`Room`](/docs/room/room) interface is the room's [`Presence`](/docs/room/presence): who is in the room, with each player's name, status and whether they're connected.

## Value

A [`Presence`](/docs/room/presence) object.

## Description

Presence syncs to every connection whatever [`interest`](/docs/room/room-definition/interest) says, unless the definition has [`seesPresence`](/docs/room/room-definition/seespresence). It holds an entry for each person and each bot: a person's entry is added before [`onJoin()`](/docs/room/room-definition/onjoin) and stays for 10 seconds after their last connection drops, with `connected` set to `false`, so a player who reconnects in time keeps it. A player whose client closed with `client.close()` has no such grace: the entry goes at once.

Presence isn't saved in room state. After a wake it's empty until players reconnect, except for bots, which are room state and are back at once.

## Examples

### Counting the players still connected

When a connection closes, the room tells everyone how many people are still connected, leaving out bots.

```ts
// headcount.ts
import { defineRoom, isBot } from "@irtio/room";

export default defineRoom({
  onLeave(_connection, { room }) {
    const people = [...room.presence].filter((p) => p.connected && !isBot(p.player)).length;
    room.broadcast({ type: "players", count: people });
  },
});
```

## See also

- [`Presence`](/docs/room/presence)
- [`Room.bots`](/docs/room/room/bots)
- [Presence](/docs/room/guides/presence)
