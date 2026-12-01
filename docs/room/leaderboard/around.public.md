---
title: "Leaderboard: around() method"
description: The around() method of the Leaderboard interface resolves with a player's rank and the entries either side of theirs.
section: Room API
order: 1
api: Room API
interface: Leaderboard
kind: method
since: "5.0"
---

The **`around()`** method of the [`Leaderboard`](/docs/room/leaderboard) interface resolves with a player's rank in a period and the entries either side of theirs, or `undefined` when the player has no entry there.

## Syntax

```ts nocheck
around(player)
around(player, options)
```

### Parameters

`player`
: The player's ID.

`options` Optional
: An object with any of these properties:

  `period`
  : The period, as the [Description](/docs/room/leaderboard#description) section of `Leaderboard` describes. Defaults to `"all"`.

  `count`
  : How many entries to give on each side of the player's, from 0 to 10. Defaults to 2.

### Return value

A `Promise` that resolves with `{ rank, entries }`, or `undefined`. `rank` is the player's rank, and `entries` holds the player's entry with up to `count` on each side, each as [`top()`](/docs/room/leaderboard/top) gives them.

### Exceptions

[`DataError`](/docs/room/data-error)
: Rejects with this if the read fails, such as with `E_INVALID` for a `count` out of range or `E_UNKNOWN` when the board isn't declared.

## Description

`around()` is never cached.

## Examples

### Showing a player their rivals

```ts
// rivals.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onJoin(connection, { room }) {
    const near = await room.leaderboard("points").around(connection.player, { period: "month", count: 3 });
    if (near) room.send(connection, { type: "rivals", rank: near.rank, entries: near.entries });
  },
});
```

## See also

- [`Leaderboard.top()`](/docs/room/leaderboard/top)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
