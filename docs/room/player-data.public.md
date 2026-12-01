---
title: PlayerData
description: The PlayerData interface of the Room API is one player's data, kept per project across rooms.
section: Room API
order: 1
api: Room API
interface: PlayerData
kind: interface
since: "5.0"
---

The **`PlayerData`** interface of the [Room API](/docs/room) is one player's data: keys holding JSON or bytes values, each with a version, kept per player per project so they outlive every room. [`room.playerData()`](/docs/room/room/playerdata) returns it.

`room.playerData()` throws a `TypeError` for a player ID that's empty or over 256 characters, and an `Error` for a bot, which has no player data.

## Instance methods

[`PlayerData.get()`](/docs/room/player-data/get)
: Resolves with a key's value and version, or `undefined`.

[`PlayerData.set()`](/docs/room/player-data/set)
: Writes a key's value.

[`PlayerData.increment()`](/docs/room/player-data/increment)
: Adds to a number in one step.

[`PlayerData.delete()`](/docs/room/player-data/delete)
: Deletes a key.

[`PlayerData.list()`](/docs/room/player-data/list)
: Resolves with every key, its value and its version.

[`PlayerData.refresh()`](/docs/room/player-data/refresh)
: Drops what the room holds of the player's data, so the next `get()` reads it again.

## Description

Player data follows these rules:

- **Values.** A key's value is JSON or a `Uint8Array`, at most 64 KB. A player has at most 256 keys and 1 MB. Keys are 1 to 64 of `A-Z a-z 0-9 _ . : -`.
- **Versions.** A key's version starts at 1 and goes up on every write.
- **Caching.** A `get()` within 5 seconds of the room's last read or write of the same key comes from memory, so the room sees its own writes at once and other writers' within 5 seconds.
- **Errors.** Calls reject with a [`DataError`](/docs/room/data-error). After `E_UNAVAILABLE`, a write may or may not have happened.
- **Limits.** A room makes at most 200 data calls a second and 64 at once; over that, calls reject with `E_LIMIT`. On a client, player data isn't cached and has rights and limits of its own; see [`RoomClient.playerData`](/docs/client/room-client/playerdata).

## Examples

### Loading a save on join

The room reads the player's saved level when they join, starts them at level 1 if there's no save, and tells them which level they're on.

```ts
// save.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onJoin(connection, { room }) {
    const save = await room.playerData(connection.player).get<{ level: number }>("save");
    connection.data.level = save?.value.level ?? 1;
    room.send(connection, { type: "level", level: connection.data.level });
  },
});
```

## See also

- [`Collection`](/docs/room/collection)
- [`Leaderboard`](/docs/room/leaderboard)
- [Player data, collections and leaderboards](/docs/room/guides/player-data), the guide
