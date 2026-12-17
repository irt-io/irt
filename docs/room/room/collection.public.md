---
title: "Room: collection() method"
description: The collection() method of the Room interface returns one of the project's collections, declared in irt.config.ts.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`collection()`** method of the [`Room`](/docs/room/room) interface returns a [`Collection`](/docs/room/collection): one of the project's collections of entries, declared under `settings.data.collections` in `irt.config.ts` and shared by every room.

## Syntax

```ts nocheck
collection(name)
```

### Parameters

`name`
: The collection's name, as `irt.config.ts` declares it.

### Return value

A [`Collection`](/docs/room/collection), whose [`get()`](/docs/room/collection/get), [`put()`](/docs/room/collection/put), [`list()`](/docs/room/collection/list) and [`delete()`](/docs/room/collection/delete) methods return promises. Getting it makes no call, and doesn't check `name`: a collection that isn't declared fails each call with `E_UNKNOWN`.

### Exceptions

None.

## Description

A `get()` within 5 seconds of this room's last read or write of the same entry is answered from memory, so the room sees its own writes at once and other writers' within 5 seconds. After the room's own `put()`, the next `get()` of the entry reads it again, since the data service sets the entry's times. `list()` is never cached. [`refresh()`](/docs/room/collection/refresh) drops what the room holds of the collection.

In a collection declared with `scope: "room"`, it reaches this room's own entries, which no other room, and no client, can reach. In one declared with `scope: "player"`, call [`of()`](/docs/room/collection/of) for a player's entries before any call; see [Scopes](/docs/room/guides/player-data#scopes).

Its calls reject with [`DataError`](/docs/room/data-error) from `@irtio/room`.

## Examples

### Saving a player's track

A racing game keeps the tracks its players build in a `tracks` collection, so any room can load one.

```ts
// workshop.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    const m = message as { type?: string; pieces?: number[] };
    if (m.type !== "publish" || !Array.isArray(m.pieces)) return;
    const { id } = await room.collection("tracks").put({
      value: { pieces: m.pieces },
      meta: { length: m.pieces.length },
      owner: connection.player,
    });
    room.send(connection, { type: "published", track: id });
  },
});
```

## See also

- [`Collection`](/docs/room/collection)
- [`Room.leaderboard()`](/docs/room/room/leaderboard)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
