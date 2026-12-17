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

  `files` Optional
  : The entry's files, by file field: a `Uint8Array` of at most 32 MB, or the field's `maxBytes`, puts a new file, and a file of the entry's from [`get()`](/docs/room/collection/get) or [`list()`](/docs/room/collection/list) keeps it. A field left out has no file after the put. Without `files`, the entry keeps the files it has.

### Return value

A `Promise` that resolves with `{ id, version }`.

### Exceptions

The promise rejects with a [`DataError`](/docs/room/data-error) whose `code` is, among others:

`E_VERSION`
: Rejects with this if the entry doesn't have the `version` given.

`E_QUOTA`
: Rejects with this if the collection holds 1,000,000 entries, or a new file would take the project past 20 GB of files in the region.

`E_INVALID`
: Rejects with this if a file is over its field's `maxBytes`, a field isn't one the collection declares, or a kept file isn't the entry's own in that field.

`E_LIMIT`
: Rejects with this if the room is over its 200 data calls a second or 64 at once.

`E_UNAVAILABLE`
: Rejects with this if storage refused a new file or didn't take it within 60 seconds.

`E_UNKNOWN`
: Rejects with this if the collection isn't declared in the live build, or is the wrong kind for the call.

## Description

`put()` replaces the whole entry and keeps its `created` time: `meta`, `score` and `owner` left out become empty. So pass `owner` on every `put()` of an entry a player owns, or the entry loses its owner, and with it its place in that player's lists. Files are the exception: a `put()` without `files` keeps them.

Each new file in `files` is put before the entry, one at a time, as a data call of its own, the room then sending its bytes straight to storage over its outbound network. If the entry's write then fails, as with `E_VERSION`, the files it put are deleted later. A file the put replaces or drops can still be read for an hour.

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
