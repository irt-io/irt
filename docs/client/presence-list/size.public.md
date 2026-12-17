---
title: "PresenceList: size property"
description: The size read-only property of the PresenceList interface is the number of presence entries the client holds.
section: Client API
order: 1
api: Client API
interface: PresenceList
kind: property
since: "5.0"
---

The **`size`** read-only property of the [`PresenceList`](/docs/client/presence-list) interface is the number of presence entries the client holds.

## Value

A whole number, 0 before the client is first ready. It counts every entry: players whose connection dropped and whose 10-second grace hasn't ended, with `connected` `false`, and bots.

## Description

`size` counts players, not connections. To count the players still connected, filter the list:

```ts nocheck
[...room.presence].filter((entry) => entry.connected).length
```

## Examples

### Waiting for a full table

A card table seats four. The client shows how many seats are left until four players are in.

```ts
// seats.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/table-3");

function seats(): void {
  const left = 4 - room.presence.size;
  console.log(left > 0 ? `waiting for ${left} more` : "table full");
}

seats();
room.presence.addEventListener("join", seats);
room.presence.addEventListener("leave", seats);
```

## See also

- [`PresenceList`](/docs/client/presence-list)
- [`Presence.size`](/docs/room/presence/size), the room's side
