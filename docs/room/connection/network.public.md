---
title: "Connection: network property"
description: The network read-only property of the Connection interface is an opaque string that's the same for every connection from one network on one day, for cooldowns that a new guest ID doesn't reset.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.6"
---

The **`network`** read-only property of the [`Connection`](/docs/room/connection) interface is an opaque string that's the same for every connection to the project's rooms from one network on one UTC day. Use it for cooldowns and limits that a player can't reset by connecting as a new guest.

## Value

A string of 22 characters from `A`-`Z`, `a`-`z`, `0`-`9`, `-` and `_`.

## Description

A network is one IPv4 address, or one IPv6 `/64`, which is what a home or a phone usually gets. `network` is made from it, so connections from one network have the same `network` whatever player ID they have, and connections from different networks have different ones. It isn't the address, and the address can't be worked out from it. Room code never sees players' addresses.

The string is set when the connection opens and stays the same while it's open. It's different in each project, and changes at 00:00 UTC each day: two connections from one network, one opened before midnight and one after, have different strings. A device with both IPv4 and IPv6 can connect over either, and gets a different string for each. So keep it only for counts and cooldowns that last less than a day, never as a player's identity, and expect a player to get past a cooldown now and then.

Many players can share one network: a school, an office, a café's Wi-Fi, a VPN server, or a mobile carrier that puts thousands of phones behind one address. So a limit per network should be loose enough for a classroom, and should slow players down rather than keep them out.

To keep a player's network out of a room for a time, ban the player with [`room.ban(player, { network: true, for })`](/docs/room/room/ban).

Rooms on irt.io run the newest room runtime, so `network` is set whichever `@irtio/room` version built the game, though the types of one before 5.6 don't have it. It's `undefined` in native rooms. Under `irt dev`, every connection from one machine has the same `network`, and in `@irtio/testing` every client has the same one unless it connects with an `address`.

## Examples

### A chat cooldown per network

A room takes one chat message every 2 seconds from each network, so a player who opens more tabs as new guests can't send more.

```ts
// chat.ts
import { defineRoom } from "@irtio/room";

const COOLDOWN = 2000;
const lastSent = new WeakMap<object, Map<string, number>>();

export default defineRoom({
  onMessage(message, { room, connection }) {
    const { say } = message as { say?: unknown };
    if (typeof say !== "string") return;
    const sent = lastSent.get(room) ?? new Map<string, number>();
    lastSent.set(room, sent);
    const key = connection.network ?? connection.player;
    const now = room.now();
    if (now - (sent.get(key) ?? -Infinity) < COOLDOWN) return;
    sent.set(key, now);
    room.broadcast({ from: connection.player, say: say.slice(0, 200) });
  },
});
```

## See also

- [`Room.ban()`](/docs/room/room/ban)
- [Moderation](/docs/hosting/moderation#network-bans)
- [`Connection.player`](/docs/room/connection/player)
