---
title: "Room: muteVoice() method"
description: The muteVoice() method of the Room interface mutes a player's voice in this room, for good or until a time.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`muteVoice()`** method of the [`Room`](/docs/room/room) interface mutes a player's voice in this room, for good or until a time. No listener the room's voice rule drives hears a muted player.

## Syntax

```ts nocheck
muteVoice(player)
muteVoice(player, options)
```

### Parameters

`player`
: The player ID to mute, as `connection.player` gives. The player doesn't have to be connected.

`options` Optional
: An object with this property:

  `expiresAt`
  : When the mute lifts, in wall-clock milliseconds, as [`room.now()`](/docs/room/room/now) gives. Without it the mute lasts until [`unmuteVoice()`](/docs/room/room/unmutevoice).

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `player` isn't a string of 1 to 256 characters (`MAX_PLAYER_ID`).

`RangeError`
: Thrown if `expiresAt` isn't a positive finite number, or if the room already holds 10,000 (`MAX_ROOM_BANS`) unexpired mutes and `player` isn't one of them.

## Description

The room leaves a muted player out of every listener's speakers, whatever the room's `audible` or the default rule says, so no client subscribes to them, and the muted player's own client sees no listeners. The voice server also stops the player publishing while the mute lasts, so neither a modified client nor a reconnect gets around it; see [Muting a player](/docs/room/guides/voice#muting-a-player).

Muting a player who's already muted replaces the expiry. A mute with `expiresAt` lifts by itself at that time.

Mutes are kept in room state, like bans, so they last through hibernation and room host restarts. They're in `RoomState.mutes`, and a migration can't drop them.

## Examples

### Muting a player others report

Three reports from different players mute a player for five minutes.

```ts
// reports.ts
import { call, defineCalls, defineRoom, defineSchema } from "@irtio/room";

const schema = defineSchema({
  calls: defineCalls({ report: call({ player: "string" }) }),
});

export default defineRoom({
  schema,
  voice: { audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) },
  data: () => ({ reports: new Map<string, Set<string>>() }),
  calls: {
    report({ player }, { room, connection }) {
      const by = room.data.reports.get(player) ?? new Set<string>();
      by.add(connection.player);
      room.data.reports.set(player, by);
      if (by.size >= 3) {
        room.muteVoice(player, { expiresAt: room.now() + 5 * 60_000 });
        room.data.reports.delete(player);
      }
    },
  },
});
```

## See also

- [`Room.unmuteVoice()`](/docs/room/room/unmutevoice)
- [`Room.voiceMutes()`](/docs/room/room/voicemutes)
- [Proximity voice](/docs/room/guides/voice)
- [Moderation](/docs/hosting/moderation)
