---
title: "Room: playerData() method"
description: The playerData() method of the Room interface returns a player's data, which the project keeps across every room.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`playerData()`** method of the [`Room`](/docs/room/room) interface returns a [`PlayerData`](/docs/room/player-data) for a player: their data in the project, kept across every room, connected or not.

## Syntax

```ts nocheck
playerData(player)
```

### Parameters

`player`
: The player's ID, such as `connection.player`.

### Return value

A [`PlayerData`](/docs/room/player-data), whose [`get()`](/docs/room/player-data/get), [`set()`](/docs/room/player-data/set), [`increment()`](/docs/room/player-data/increment), [`delete()`](/docs/room/player-data/delete) and [`list()`](/docs/room/player-data/list) methods return promises. Getting it makes no call; its methods do.

### Exceptions

`TypeError`
: Thrown if `player` is empty or longer than 256 characters.

`Error`
: Thrown if `player` is a bot. Bots have no player data.

## Description

A `get()` within 5 seconds of this room's last read or write of the same key is answered from memory, so the room sees its own writes at once and other writers' within 5 seconds. [`refresh()`](/docs/room/player-data/refresh) drops what the room holds of the player. `list()` is never cached.

Its calls reject with [`DataError`](/docs/room/data-error) from `@irtio/room`. After `E_UNAVAILABLE`, when the data service can't be reached, a write may or may not have happened: retry it with `version` or `once`.

## Examples

### Counting a player's wins

A won match adds one to the player's `wins`, once per match, and sends them the new count.

```ts
// wins.ts
import { DataError, defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    const m = message as { type?: string; match?: string };
    if (m.type !== "won" || typeof m.match !== "string") return;
    try {
      const wins = await room.playerData(connection.player).increment("wins", 1, { once: `win-${m.match}` });
      room.send(connection, { type: "wins", wins });
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      room.send(connection, { type: "error", code: e.code });
    }
  },
});
```

## See also

- [`PlayerData`](/docs/room/player-data)
- [`Room.collection()`](/docs/room/room/collection) and [`Room.leaderboard()`](/docs/room/room/leaderboard)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
