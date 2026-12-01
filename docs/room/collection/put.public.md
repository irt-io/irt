---
title: "Collection: put() method"
description: The put() method of the Collection interface creates or replaces an entry and resolves with its ID and version.
section: Room API
order: 1
api: Room API
interface: Collection
kind: method
since: "5.0"
---

The **`put()`** method of the [`Collection`](/docs/room/collection) interface creates an entry or replaces the whole of one, and resolves with its ID and version.

## Syntax

```ts nocheck
put(entry)
```

### Parameters

`entry`
: An object with these properties:

  `id` Optional
  : The entry's ID, 1 to 64 of `A-Z a-z 0-9 _ . : -`. Without one, the data service makes one up.

  `value`
  : JSON, or a `Uint8Array`, at most 64 KB.

  `meta` Optional
  : Flat strings, numbers and booleans to filter on, at most 1 KB.

  `score` Optional
  : A number to sort on, or `null`.

  `owner` Optional
  : The player who owns the entry, or `null`.

  `version` Optional
  : The version the entry must have, or the write fails with `E_VERSION`. `0` means it must not exist.

  `once` Optional
  : A key that makes the write safe to repeat, as for [`PlayerData.set()`](/docs/room/player-data/set).

### Return value

A `Promise` that resolves with `{ id, version }`.

### Exceptions

The promise rejects with a [`DataError`](/docs/room/data-error) whose `code` is, among others:

`E_VERSION`
: Rejects with this if the entry doesn't have the `version` given.

`E_QUOTA`
: Rejects with this if the collection holds 1,000,000 entries.

`E_UNKNOWN`
: Rejects with this if the collection isn't declared in the live build, or is the wrong kind for the call.

## Description

`put()` replaces the whole entry and keeps its `created` time: `meta`, `score` and `owner` left out become empty. So pass `owner` on every `put()` of an entry a player owns, or the entry loses its owner, and with it its place in that player's lists.

## Examples

### Recording each player's game in an async match

```ts
// seats.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    if (message !== "end-turn") return;
    await room.collection("games").put({
      id: `${room.id}.${connection.data.seat}`,
      value: null,
      owner: connection.player,
      meta: { room: room.id, status: "active", yourTurn: false },
    });
  },
});
```

## See also

- [`Collection.delete()`](/docs/room/collection/delete)
- [Who wrote an entry](/docs/room/guides/player-data#who-wrote-an-entry)
