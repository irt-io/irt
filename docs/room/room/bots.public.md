---
title: "Room: bots property"
description: The bots read-only property of the Room interface is the room's Bots, the players the room drives itself.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`bots`** read-only property of the [`Room`](/docs/room/room) interface is the room's [`Bots`](/docs/room/bots): the players the room drives itself, which take seats and are in presence but have no connection.

## Value

A [`Bots`](/docs/room/bots) object.

## Description

Bots run the behaviours named in the room definition's [`bots`](/docs/room/room-definition/bots). They're room state, so they're back after a wake, and each behaviour's `start()` runs again for them after [`onWake()`](/docs/room/room-definition/onwake). People and bots together fill at most the room's seats; a person who joins a full room takes the seat of the bot added last.

In a room a lobby's handoff created, the lobby's bots are already in `room.bots` before [`onCreate()`](/docs/room/room-definition/oncreate); see [`Room.from`](/docs/room/room/from).

## Examples

### Filling empty seats with bots

A card table fills four seats with dealer bots when it's created. A person who joins takes a bot's seat.

```ts
// table.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  bots: {
    dealer: {
      start(bot, { room }) {
        room.presence.set(bot.player, { name: "Card shark" });
      },
    },
  },
  onCreate({ room }) {
    room.bots.fill(4, "dealer");
  },
});
```

## See also

- [`Bots`](/docs/room/bots)
- [`Room.presence`](/docs/room/room/presence)
- [Bots](/docs/room/guides/bots)
