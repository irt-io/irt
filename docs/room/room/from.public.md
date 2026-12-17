---
title: "Room: from property"
description: The from read-only property of the Room interface is the handoff that created the room, or null.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`from`** read-only property of the [`Room`](/docs/room/room) interface is the handoff that created the room, from a lobby or another room's `room.handoff()`: where its people came from and who it brought. It's `null` in a room no handoff created.

## Value

A `Handoff` object, or `null`. A `Handoff` has these properties:

`lobby`
: A string: the ID of the lobby or room the people came from.

`players`
: An array of the people the handoff brought, each an object with `id`, their player ID, and the `name` and `status` their presence entry had in the room they came from.

`bots`
: An array of a lobby's bots, in the same form as `players`. They're already in [`room.bots`](/docs/room/room/bots), with these IDs, names and statuses, before [`onCreate()`](/docs/room/room-definition/oncreate) runs.

`behaviour` Optional
: A string: the name of the bot behaviour, from the room definition's [`bots`](/docs/room/room-definition/bots), that those bots run. Absent when the handoff brings no bots.

## Description

`from` is set before `onCreate()` and after every wake. It's `null` in a room created any other way, and also in a room that a handoff's quick join picked or made, or that a handoff's `to.room` named, even when the handoff created it. In every room a handoff brings people to, each of their connections has [`connection.handoff`](/docs/room/connection/handoff), with the room they came from and the `data` it gave them.

The people in `players` aren't connected yet when `onCreate()` runs: the router tells their clients, which connect by themselves. For 10 seconds after the room starts, bots don't take the seats of those who haven't joined yet. A handoff that brings bots but names no `behaviour` starts the room without them, and the project's logs say so.

## Examples

### Giving each player a car before they arrive

A race made by a lobby creates a car for each person the lobby sent, so every car is on the grid when its driver connects.

```ts
// race.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Car = entity("car", { owner: "string", driver: "string", lane: "u8" });

export default defineRoom({
  schema: defineSchema({ entities: [Car] }),
  onCreate({ room }) {
    room.from?.players.forEach((p, lane) => {
      room.entities.create(Car, { owner: p.id, driver: p.name, lane });
    });
  },
});
```

## See also

- [`Room.bots`](/docs/room/room/bots)
- [`Room.handoff()`](/docs/room/room/handoff)
- [`Connection.handoff`](/docs/room/connection/handoff)
- [Lobbies and parties](/docs/room/guides/lobbies#from-your-own-room-code)
