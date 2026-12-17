---
title: "Room: unban() method"
description: The unban() method of the Room interface lifts a player's ban from this room, and any network ban of theirs.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`unban()`** method of the [`Room`](/docs/room/room) interface lifts a ban that [`ban()`](/docs/room/room/ban) put on a player, so they can join this room again, and any [network ban](/docs/room/room/ban#network-bans) of theirs.

## Syntax

```ts nocheck
unban(player)
```

### Parameters

`player`
: The player ID to unban.

### Return value

`true` if the player was banned from this room, or `false` if they had no ban, or one that had already expired. A network ban doesn't count: it's lifted either way.

### Exceptions

None.

## Description

`unban()` lifts only this room's ban. A project ban, from your backend, the dashboard or the CLI, is lifted there; see [Moderation](/docs/hosting/moderation#bans).

A network ban can outlast the player's own ban, as when you ban a player with `network: true` for an hour and then again for ten minutes without it. `unban()` lifts it whether or not the player still has a ban, so it returns `false` but still lets the network back in. Connections from the network are let in again within a few seconds.

A room can lift network bans for 60 players a minute. Past that, a network ban of the player's, if they have one, lasts until it ends, and the room's logs say so. A project can make 60 network bans and lifts a minute through each of our servers its players connect to, and past that a lift is dropped too, without a line in the room's logs. The player's own ban is lifted either way.

## Examples

### Lifting a ban from a backend

A support tool sends the room a server API request naming the player to let back in.

```ts
// appeals.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async fetch(request, { room }) {
    const { player } = (await request.json()) as { player: string };
    return Response.json({ lifted: room.unban(player) });
  },
});
```

## See also

- [`Room.ban()`](/docs/room/room/ban)
- [`Room.bans()`](/docs/room/room/bans)
- [Moderation](/docs/hosting/moderation)
