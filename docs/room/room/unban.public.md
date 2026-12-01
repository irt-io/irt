---
title: "Room: unban() method"
description: The unban() method of the Room interface lifts a player's ban from this room.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`unban()`** method of the [`Room`](/docs/room/room) interface lifts a ban that [`ban()`](/docs/room/room/ban) put on a player, so they can join this room again.

## Syntax

```ts nocheck
unban(player)
```

### Parameters

`player`
: The player ID to unban.

### Return value

`true` if the player was banned from this room, or `false` if they had no ban, or one that had already expired.

### Exceptions

None.

## Description

`unban()` lifts only this room's ban. A project ban, from your backend, the dashboard or the CLI, is lifted there; see [Moderation](/docs/hosting/moderation#bans).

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
