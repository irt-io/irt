---
title: "DataClient: collection() method"
description: The collection() method of the DataClient interface returns one of the project's collections.
section: Client API
order: 1
api: Client API
interface: DataClient
kind: method
since: "5.0"
---

The **`collection()`** method of the [`DataClient`](/docs/client/data-client) interface returns one of the project's collections, declared under `settings.data.collections` in `irt.config.ts`.

## Syntax

```ts nocheck
collection(name)
```

### Parameters

`name`
: A string: the collection's name.

### Return value

A [`Collection`](/docs/room/collection), with the Room API's [`get()`](/docs/room/collection/get), [`put()`](/docs/room/collection/put), [`list()`](/docs/room/collection/list), [`delete()`](/docs/room/collection/delete) and [`refresh()`](/docs/room/collection/refresh) methods.

### Exceptions

None. Its calls reject with a [`DataError`](/docs/room/data-error); `E_UNKNOWN` means the collection isn't declared in the live build.

## Description

A client's calls follow the collection's client settings:

- **Reading.** With `clientRead: true`, the client gets and lists every entry. With `clientRead: "own"`, it gets and lists only the entries it owns: a `get()` of another player's entry resolves with `undefined`, and a `list()` with another `owner` rejects with `E_FORBIDDEN`. Without `clientRead`, reads reject with `E_FORBIDDEN`.
- **Writing.** With `clientWrite: "own"`, the client creates entries and changes and deletes its own. `owner` is always the client's player, whatever it sends, and `maxOwn` caps how many it creates: past it, a create rejects with `E_QUOTA`. Writes can't use `once`, which rejects with `E_INVALID`.

- **Scopes.** In a collection declared with `scope: "player"`, the client reaches its own entries, and another player's through [`of(player)`](/docs/room/collection/of) only with `clientRead: true`; otherwise those reject with `E_FORBIDDEN`. A client never reaches a collection declared with `scope: "room"`. See [Scopes](/docs/room/guides/player-data#scopes).

Nothing is cached on the client, so every `get()` reads from the router and `refresh()` has nothing to drop.

## Examples

### Sharing a level the player built

The level editor saves the player's tiles as an entry they own, which needs the collection's `clientWrite: "own"`.

```ts
// share-level.ts
import { dataClient, DataError } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");

export async function shareLevel(name: string, tiles: number[]) {
  try {
    const { id } = await data.collection("levels").put({ value: { tiles }, meta: { name } });
    console.log(`shared as ${id}`);
    return id;
  } catch (e) {
    if (!(e instanceof DataError) || e.code !== "E_QUOTA") throw e;
    console.warn("delete a level to share another");
    return undefined;
  }
}
```

`E_QUOTA` here means the player reached the collection's `maxOwn`.

## See also

- [`Collection`](/docs/room/collection)
- [`RoomClient.collection()`](/docs/client/room-client/collection), the same from a connected client
- [Player data, collections and leaderboards](/docs/room/guides/player-data#from-a-client)
