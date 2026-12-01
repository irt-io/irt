---
title: "Room: setPublic() method"
description: The setPublic() method of the Room interface puts the room on quick join and the public room list, or takes it off them.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`setPublic()`** method of the [`Room`](/docs/room/room) interface puts the room on quick join and the public room list, or takes it off them.

## Syntax

```ts nocheck
setPublic(isPublic)
```

### Parameters

`isPublic`
: A boolean. `true` lists the room; `false` takes it off.

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `isPublic` isn't a boolean.

## Description

The setting holds whether the room is active or hibernated, until room code sets it again. `public` in `createRoom()` sets it at first, and a room created private can make itself public. A hibernated public room is still where quick join can send the next player.

Taking a room off stops new picks only: a quick join that returned the room's ID shortly before can still connect for 10 seconds. A room that's full or has started refuses late joiners in [`onJoin()`](/docs/room/room-definition/onjoin), with [`kick()`](/docs/room/room/kick). Joins by room ID or join code are unaffected.

`GET` of the room in the [HTTP API](/docs/http) shows the new `public`.

## Examples

### Closing the table while a hand is played

A card table takes itself off quick join while a hand is played, and turns away anyone who joins in the meantime.

```ts
// card-table.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Table = entity("table", { playing: "bool" });
const schema = defineSchema({ state: Table });

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    if (room.state.playing) room.kick(connection, "a hand is being played; try again soon");
  },
  onMessage(message, { room, connection }) {
    if (connection.player !== room.creator) return;
    if (message === "deal") {
      room.state.playing = true;
      room.setPublic(false);
    } else if (message === "hand-over") {
      room.state.playing = false;
      room.setPublic(true);
    }
  },
});
```

## See also

- [Lobbies and parties](/docs/room/guides/lobbies)
- [Games without a backend](/docs/guides/no-backend)
