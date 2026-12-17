---
title: "PresenceList: leave event"
description: The leave event of the PresenceList interface fires when a player leaves the room.
section: Client API
order: 1
api: Client API
interface: PresenceList
kind: event
since: "5.0"
---

The **`leave`** event of the [`PresenceList`](/docs/client/presence-list) interface fires each time a player leaves the room and their presence entry goes.

## Syntax

```ts nocheck
addEventListener("leave", (event) => {})
```

## Event type

A `PresenceEvent`. It extends `Event` and adds these properties:

`entry` Read only
: The [`PresenceEntry`](/docs/client/presence-entry) of the player who left, with the values it last had.

`changed` Read only
: An empty array.

## Description

A player leaves 10 seconds after their last connection drops, unless they reconnect first, or at once when their client closes with [`close()`](/docs/client/room-client/close). Before then their entry stays, with `connected` `false`. A resync doesn't fire `leave` for players who stayed.

By the time the event fires, [`get()`](/docs/client/presence-list/get) no longer returns the entry.

## Examples

### Freeing a seat when a player leaves

The client shows a player's seat as empty once they have left the room, not when their connection first drops.

```ts
// seats.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/table-8");

room.presence.addEventListener("change", ({ entry, changed }) => {
  if (changed.includes("connected") && !entry.connected) console.log(`holding ${entry.name || entry.player}'s seat`);
});
room.presence.addEventListener("leave", ({ entry }) => console.log(`${entry.name || entry.player}'s seat is free`));
```

## See also

- [`join` event](/docs/client/presence-list/join-event)
- [`RoomDefinition.onPlayerLeave()`](/docs/room/room-definition/onplayerleave), the room's side
- [Presence](/docs/room/guides/presence)
