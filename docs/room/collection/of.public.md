---
title: "Collection: of() method"
description: The of() method of the Collection interface returns the same collection for one player's entries, in a player-scoped collection.
section: Room API
order: 1
api: Room API
interface: Collection
kind: method
since: "5.4"
---

The **`of()`** method of the [`Collection`](/docs/room/collection) interface returns the same collection for one player's entries, in a collection declared with `scope: "player"`.

## Syntax

```ts nocheck
of(player)
```

### Parameters

`player`
: The player whose entries to reach.

### Return value

A [`Collection`](/docs/room/collection) whose calls reach `player`'s entries, and whose [`player`](/docs/room/collection#instance-properties) is `player`. Getting it makes no call.

### Exceptions

[`DataError`](/docs/room/data-error)
: Thrown with `E_INVALID` when `player` is a bot, since bots have no entries.

## Description

Each player has entries of their own in a player-scoped collection, with IDs unique among them, so room code names the player for every call, and a call on a collection without `of()` rejects with `E_INVALID`. The SDK doesn't know a collection's scope, so `of()` on a global or room-scoped collection returns a collection whose calls reject with `E_INVALID`.

A client's collection reaches its own player's entries without `of()`, and another player's with it only under `clientRead: true`.

## Examples

### Giving a player an item

```ts
// loot.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    const m = message as { type?: string; item?: string };
    if (m.type !== "loot" || typeof m.item !== "string") return;
    const items = room.collection("inventory").of(connection.player);
    const held = await items.get<number>(m.item);
    await items.put({ id: m.item, value: (held?.value ?? 0) + 1, version: held?.version ?? 0 });
    room.send(connection, { type: "items", items: (await items.list()).entries.map((e) => e.id) });
  },
});
```

## See also

- [`Room.collection()`](/docs/room/room/collection)
- [Scopes](/docs/room/guides/player-data#scopes)
