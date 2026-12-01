---
title: Presence
description: The Presence interface of the Room API holds who is in the room, an entry per player with a name and a status, which every client sees.
section: Room API
order: 1
api: Room API
interface: Presence
kind: interface
since: "5.0"
---

The **`Presence`** interface of the [Room API](/docs/room) holds who is in the room: a [`PresenceEntry`](/docs/room/presence-entry) for each player, with a name and a small status, which the room syncs to every client. Each room has one, as [`room.presence`](/docs/room/room/presence).

## Instance properties

[`Presence.size`](/docs/room/presence/size)
: The number of entries. Read only.

## Instance methods

[`Presence.get()`](/docs/room/presence/get)
: Returns a player's entry, or `undefined`.

[`Presence.set()`](/docs/room/presence/set)
: Sets a player's name or status.

## Description

`Presence` is iterable: `for (const entry of room.presence)` visits every entry, connected or not, bots included. Spread it, `[...room.presence]`, for an array.

Room code never adds or removes entries. The room runtime adds a player's entry before [`onJoin()`](/docs/room/room-definition/onjoin) runs for their first connection, and removes it `PRESENCE_GRACE` (10 seconds) after the player's last connection drops, or at once when the player's client closes with `client.close()`. A player who reconnects within the grace keeps their entry and status. Bots in `room.bots` have entries too.

Presence isn't room state. Hibernation empties it, and it fills again as players reconnect after the wake, with statuses `null`; bots are back in it before `onWake()`. A room that goes to sleep keeps it. `room.entities` doesn't hold entries, and they don't change the IDs entities get. A room holds at most `MAX_PRESENCE` (1024) entries; past that, the entry of the player gone longest makes room.

Every connection sees every entry, whatever the room's `interest` says, unless the room defines [`seesPresence()`](/docs/room/room-definition/seespresence); see [What it costs, and what it isn't](/docs/room/guides/presence#what-it-costs-and-what-it-isnt).

## Examples

### Listing who's still connected

When a player asks who's there, the room answers with the names of the players still connected, or their player IDs where they have no name.

```ts
// roll-call.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    if (message !== "who") return;
    const here = [...room.presence].filter((entry) => entry.connected).map((entry) => entry.name || entry.player);
    room.send(connection, { type: "here", players: here });
  },
});
```

## See also

- [`PresenceEntry`](/docs/room/presence-entry)
- [Presence](/docs/room/guides/presence)
