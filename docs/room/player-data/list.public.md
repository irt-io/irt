---
title: "PlayerData: list() method"
description: The list() method of the PlayerData interface resolves with every key of the player's data, with its value and version.
section: Room API
order: 1
api: Room API
interface: PlayerData
kind: method
since: "5.0"
---

The **`list()`** method of the [`PlayerData`](/docs/room/player-data) interface resolves with every key of the player's data, with its value and version.

## Syntax

```ts nocheck
list()
```

### Parameters

None.

### Return value

A `Promise` that resolves with an array of `{ key, value, version }`, sorted by key.

### Exceptions

[`DataError`](/docs/room/data-error)
: Rejects with this if the read fails, such as with `E_UNAVAILABLE` when the data service can't be reached.

## Description

`list()` is never cached: each call reads from the data service. A player has at most 256 keys, so it gives them all at once, with no paging.

## Examples

### Sending a player their unlocked items

Each unlock is its own key, such as `unlock:rocket`.

```ts
// unlocks.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onJoin(connection, { room }) {
    const keys = await room.playerData(connection.player).list();
    const unlocked = keys.filter((k) => k.key.startsWith("unlock:")).map((k) => k.key.slice("unlock:".length));
    room.send(connection, { type: "unlocked", items: unlocked });
  },
});
```

## See also

- [`PlayerData.get()`](/docs/room/player-data/get)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
