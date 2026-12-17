---
title: "PresenceList: me property"
description: The me read-only property of the PresenceList interface is the local player's presence entry.
section: Client API
order: 1
api: Client API
interface: PresenceList
kind: property
since: "5.0"
---

The **`me`** read-only property of the [`PresenceList`](/docs/client/presence-list) interface is the local player's presence entry.

## Value

A [`PresenceEntry`](/docs/client/presence-entry), or `undefined` before the client is first ready. It's the same entry as `room.presence.get(room.player)`.

## Description

[`setStatus()`](/docs/client/presence-list/setstatus) changes `me.status` at once, before the room has the new status. Every other client sees it once the room has applied it.

## Examples

### Showing the player's own name

The room sets each player's name. The client shows its own, or its player ID until the room has named it.

```ts
// me.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/main");

room.presence.addEventListener("change", ({ entry, changed }) => {
  if (entry === room.presence.me && changed.includes("name")) console.log(`playing as ${entry.name}`);
});
console.log(`playing as ${room.presence.me?.name || room.player}`);
```

## See also

- [`PresenceList.get()`](/docs/client/presence-list/get)
- [`RoomClient.player`](/docs/client/room-client/player)
