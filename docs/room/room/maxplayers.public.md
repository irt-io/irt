---
title: "Room: maxPlayers property"
description: The maxPlayers property of the Room interface is the number of seats in the room, which people and bots fill together.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`maxPlayers`** read-only property of the [`Room`](/docs/room/room) interface is the number of seats in the room: how many people and bots together it holds at most.

## Value

A number: the `maxPlayers` the room was created with, from [`createRoom()`](/docs/client/createroom) or [`quickJoin()`](/docs/client/quickjoin); otherwise the room type's `maxPlayers` from `irt.config.ts`, or, for a type without one, its room size's connection limit. A room that a lobby, a party or [`room.handoff()`](/docs/room/room/handoff) made without `quickJoin` has its type's `maxPlayers` too, or the number of people and bots it handed off when that's more; for a type without `maxPlayers`, it has the number handed off.

## Description

People and bots share the seats. [`room.bots.add()`](/docs/room/bots/add) throws once they're all taken, and [`room.bots.fill()`](/docs/room/bots/fill) stops at `maxPlayers`.

A person can always take a bot's seat. When a person joins a room that people and bots fill, the room removes the bot added last: [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) runs for the bot, then [`onJoin()`](/docs/room/room-definition/onjoin) for the person.

The router counts only people, so a room full of bots still has room for people to join; see [Seats](/docs/room/guides/bots#seats).

## Examples

### Keeping every seat taken

A card table fills every seat with bots when it's created.

```ts
// table.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  bots: { dealer: {} },
  onCreate({ room }) {
    // Keep every seat taken: bots fill the seats people leave, and give theirs up when people join.
    room.bots.fill(room.maxPlayers, "dealer");
  },
});
```

## See also

- [`Room.bots`](/docs/room/room/bots)
- [Bots](/docs/room/guides/bots#seats), for how people and bots share seats
- [Deploying with the CLI](/docs/tools/cli), for setting a room type's `maxPlayers` in `irt.config.ts`
