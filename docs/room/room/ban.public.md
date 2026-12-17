---
title: "Room: ban() method"
description: The ban() method of the Room interface bans a player from this room, and optionally their network for a time, closing their connections with close code 4014.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`ban()`** method of the [`Room`](/docs/room/room) interface bans a player from this room, for good or until a time. The player's open connections close with close code 4014, and later ones are turned away. With `network`, connections from the player's network are turned away too for a time, whatever player ID they use.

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
  : When the ban lifts, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives. Without it or `for`, the ban lasts until [`unban()`](/docs/room/room/unban).

  `for`
  : How long the ban lasts, in milliseconds, in place of `expiresAt`.

  `network`
  : `true` to also turn away connections to this room from the networks the player is connected from, until the ban lifts, at most `MAX_NETWORK_BAN` (3 days) from now. Defaults to `false`. See [Network bans](#network-bans).

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `player` isn't a string of 1 to 256 characters (`MAX_PLAYER_ID`), if `reason` isn't a string, if both `expiresAt` and `for` are given, or if `network` isn't a boolean.

`RangeError`
: Thrown if `reason` is longer than 123 UTF-8 bytes, if `expiresAt` or `for` isn't a positive finite number, if `network` is `true` and the ban doesn't lift within 3 days, or if the room already holds `MAX_ROOM_BANS` (10,000) unexpired bans and `player` isn't one of them.

## Description

A ban covers this room only. The player's connections close with 4014 and `reason`, and each later connection of theirs closes the same way before [`onJoin()`](/docs/room/room-definition/onjoin) runs or presence shows them, so other players never see them arrive. [`onLeave()`](/docs/room/room-definition/onleave) runs for each connection that was open.

Banning a player who's already banned replaces the reason and the expiry.

Bans are kept in room state, so they survive hibernation and room host restarts. They're in `RoomState.bans`, and a migration can't drop them. Expired bans are removed and don't count toward the limit.

To keep a player out of every room of the project, ban them from your backend, the dashboard or the CLI; see [Moderation](/docs/hosting/moderation#bans).

### Network bans

A guest gets a new player ID in a new tab, or, with `guest: "browser"`, by clearing the browser's storage, so a ban on a guest's ID alone keeps them out only until they do. With `network: true`, IRT also refuses connections to this room from the networks the player is connected from when you call `ban()`, whatever player ID they come with, until the ban lifts. Those connections close with 4014 and the reason `a player on this network is banned from this room for a time`, before the room hears of them. Room code never sees the addresses; the router keeps the ban.

A network is an IPv4 address or an IPv6 `/64`, and many players can share one: everyone at a school or an office, everyone on one VPN server, or thousands of phones behind a mobile carrier's address. A network ban keeps all of them out of this room, so keep network bans short, minutes or hours, and use them for players who come back as new guests, not as the usual ban. They last at most 3 days.

- The network part covers only the networks the player is connected from when you call `ban()`. Banning a player who isn't connected bans only the player ID.
- Other players in the room from the banned network when you call `ban()` stay connected. One who joins in the few seconds the ban takes to reach every server is closed with 4014 once it does.
- [`unban()`](/docs/room/room/unban) lifts the network ban, even after the player's own ban has ended. Banning the player again without `network` keeps a network ban until it would have lifted.
- Banning the player again with `network` while they aren't connected moves the network ban's end, but no later than 3 days after it was made.
- A network ban is made from the networks' codes for each day, so it holds across 00:00 UTC.
- A room deleted and made again under the same ID inherits a network ban until it ends.
- A room can make 30 network bans a minute, and lift 60. Past that, a ban's network part is dropped, with a line in the room's logs, and the player ban holds. A project can make 60 network bans and lifts a minute through each of our servers its players connect to; past that the network part is dropped too, and the room's logs don't say so. A project holds 1,000 unexpired network bans.
- Quick join doesn't offer a client a room that has banned its network, under `irt dev` and in `@irtio/testing` too. A [handoff](/docs/room/room/handoff) that quick joins its players into a room doesn't check their networks.

Rooms on irt.io run the newest room runtime, so `for` and `network` work whichever `@irtio/room` version built the game, though the types of one before 5.6 don't have them. Under `irt dev` and in `@irtio/testing`, they need 5.6 or later.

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

### Banning a guest's network for ten minutes

A room that a griefer keeps rejoining as a new guest bans the player and their network for ten minutes.

```ts
// griefer.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room }) {
    const { report } = message as { report?: unknown };
    if (typeof report !== "string") return;
    room.ban(report, { reason: "griefing", for: 10 * 60_000, network: true });
  },
});
```

A real game would ban only on reports from several players, or from a moderator.

## See also

- [`Connection.network`](/docs/room/connection/network)
- [`Room.unban()`](/docs/room/room/unban)
- [`Room.bans()`](/docs/room/room/bans)
- [`Room.kick()`](/docs/room/room/kick)
- [Moderation](/docs/hosting/moderation)
