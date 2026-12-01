---
title: "Room: ban() method"
description: The ban() method of the Room interface bans a player from this room, closing their connections with close code 4014.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`ban()`** method of the [`Room`](/docs/room/room) interface bans a player from this room, for good or until a time. The player's open connections close with close code 4014, and later ones are turned away.

## Syntax

```ts nocheck
ban(player)
ban(player, options)
```

### Parameters

`player`
: The player ID to ban, as `connection.player` gives.

`options` Optional
: An object with any of these properties:

  `reason`
  : A string the player's client gets as `IrtError.reason`, at most `MAX_CLOSE_REASON` (123) UTF-8 bytes. Defaults to `""`.

  `expiresAt`
  : When the ban lifts, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives. Without it the ban lasts until [`unban()`](/docs/room/room/unban).

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `player` isn't a string of 1 to 256 characters (`MAX_PLAYER_ID`), or if `reason` isn't a string.

`RangeError`
: Thrown if `reason` is longer than 123 UTF-8 bytes, if `expiresAt` isn't a positive finite number or if the room already holds `MAX_ROOM_BANS` (10,000) unexpired bans and `player` isn't one of them.

## Description

A ban covers this room only. The player's connections close with 4014 and `reason`, and each later connection of theirs closes the same way before [`onJoin()`](/docs/room/room-definition/onjoin) runs or presence shows them, so other players never see them arrive. [`onLeave()`](/docs/room/room-definition/onleave) runs for each connection that was open.

Banning a player who's already banned replaces the reason and the expiry.

Bans are kept in room state, so they survive hibernation and room host restarts. They're in `RoomState.bans`, and a migration can't drop them. Expired bans are removed and don't count toward the limit.

To keep a player out of every room of the project, ban them from your backend, the dashboard or the CLI; see [Moderation](/docs/hosting/moderation#bans).

## Examples

### Banning a cheater for an hour

A room that checks each move bans a player for an hour when a move is longer than any legal step.

```ts
// speed-check.ts
import { defineRoom } from "@irtio/room";

const MAX_STEP = 5;

export default defineRoom({
  onMessage(message, { room, connection }) {
    const { dx, dy } = message as { dx: number; dy: number };
    if (Math.hypot(dx, dy) > MAX_STEP) {
      room.ban(connection.player, { reason: "moved too fast", expiresAt: room.now() + 3600_000 });
    }
  },
});
```

## See also

- [`Room.unban()`](/docs/room/room/unban)
- [`Room.bans()`](/docs/room/room/bans)
- [`Room.kick()`](/docs/room/room/kick)
- [Moderation](/docs/hosting/moderation)
