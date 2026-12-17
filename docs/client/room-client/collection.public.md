---
title: "RoomClient: collection() method"
description: The collection() method of the RoomClient interface returns one of the project's collections, declared in irt.config.ts, as this player.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`collection()`** method of the [`RoomClient`](/docs/client/room-client) interface returns a [`Collection`](/docs/room/collection): one of the project's collections of entries, declared under `settings.data.collections` in `irt.config.ts`, read and written as this player.

## Syntax

```ts nocheck
collection(name)
```

### Parameters

`name`
: A string: the collection's name, as `irt.config.ts` declares it.

### Return value

A [`Collection`](/docs/room/collection), whose [`get()`](/docs/room/collection/get), [`put()`](/docs/room/collection/put), [`list()`](/docs/room/collection/list) and [`delete()`](/docs/room/collection/delete) methods return promises. Getting it makes no request, and doesn't check `name`: a collection that isn't declared fails each call with `E_UNKNOWN`.

### Exceptions

None.

## Description

The collection's calls go to the router over HTTP, with the connection's token or guest, so they need no open connection to the room. They're the same calls [`dataClient()`](/docs/client/dataclient) makes. Nothing is cached on the client: every call goes to the router.

A client has the rights the collection's settings give clients:

- It reads entries with `clientRead: true`, or only its own with `clientRead: "own"`. Then a `get()` of another player's entry resolves with `undefined`, and a `list()` with another `owner` rejects with `E_FORBIDDEN`.
- With `clientWrite: "own"`, it creates entries and changes and deletes its own, up to the collection's `maxOwn` entries.
- An entry's `owner` is always this player.
- Its writes can't use `once`.
- It sees an entry's [files](/docs/room/guides/player-data#files) as `{ key, size, sha256 }`, without `bytes()`, and a `put()` with `files` rejects with `E_FORBIDDEN`; one without keeps the entry's files. A player reads a file through a URL room code hands it, with [`fetchFile()`](/docs/client/fetchfile).
- In a player-scoped collection it reaches its own entries, and another player's through [`of(player)`](/docs/room/collection/of) only with `clientRead: true`; a room-scoped collection is the room's alone. See [Scopes](/docs/room/guides/player-data#scopes).

Calls reject with [`DataError`](/docs/room/data-error), which `@irtio/client` also exports: `E_UNAVAILABLE` when the router or the data service can't be reached, `E_LIMIT` over the router's 10 calls a second per address and per player, `E_FORBIDDEN` for what the settings don't allow, `E_QUOTA` for a create past `maxOwn` and `E_INVALID` for a write with `once`.

## Examples

### Publishing a level

A level editor publishes the player's level to a `levels` collection that lets clients create entries, and tells the player when the project doesn't allow it.

```ts
// publish-level.ts
import { DataError, type ReadyRoomClient } from "@irtio/client";

export async function publishLevel(room: ReadyRoomClient, tiles: number[]): Promise<string | undefined> {
  try {
    const { id } = await room.collection("levels").put({ value: { tiles }, meta: { size: tiles.length } });
    return id;
  } catch (e) {
    if (e instanceof DataError && e.code === "E_FORBIDDEN") {
      console.warn("Publishing levels is turned off for this game.");
      return undefined;
    }
    throw e;
  }
}
```

## See also

- [`Collection`](/docs/room/collection)
- [`RoomClient.leaderboard()`](/docs/client/room-client/leaderboard)
- [`DataClient`](/docs/client/data-client), for the same calls without a room
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
- [Data calls](/docs/client/errors#data-calls), for the errors
