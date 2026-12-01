---
title: "PlayerData: refresh() method"
description: The refresh() method of the PlayerData interface drops what the room holds of the player's data, so the next get() reads it again.
section: Room API
order: 1
api: Room API
interface: PlayerData
kind: method
since: "5.0"
---

The **`refresh()`** method of the [`PlayerData`](/docs/room/player-data) interface drops what the room's cache holds of the player's data, so the next [`get()`](/docs/room/player-data/get) of each key reads it from the data service.

## Syntax

```ts nocheck
refresh()
```

### Parameters

None.

### Return value

A `Promise` that resolves with `undefined` once the cache is dropped.

### Exceptions

None.

## Description

Without `refresh()`, a write made outside the room, by a client, another room or your backend, shows in the room's `get()` within 5 seconds. Call it when the room knows such a write happened and needs it at once.

## Examples

### Reading a purchase the shop just made

The client buys through your backend, then tells the room.

```ts
// purchases.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    if (message !== "bought") return;
    const data = room.playerData(connection.player);
    await data.refresh();
    const gems = await data.get<number>("gems");
    room.send(connection, { type: "gems", gems: gems?.value ?? 0 });
  },
});
```

## See also

- [`PlayerData.get()`](/docs/room/player-data/get)
- [Caching in the room](/docs/room/guides/player-data#caching-in-the-room)
