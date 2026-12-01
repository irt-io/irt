---
title: "Leaderboard: refresh() method"
description: The refresh() method of the Leaderboard interface does nothing, since a room caches nothing of a leaderboard.
section: Room API
order: 1
api: Room API
interface: Leaderboard
kind: method
since: "5.0"
---

The **`refresh()`** method of the [`Leaderboard`](/docs/room/leaderboard) interface does nothing, since a room caches nothing of a leaderboard.

## Syntax

```ts nocheck
refresh()
```

### Parameters

None.

### Return value

None (`undefined`).

### Exceptions

None.

## Description

Every [`top()`](/docs/room/leaderboard/top) and [`around()`](/docs/room/leaderboard/around) already reads the leaderboard from the data service. `refresh()` is there so every data handle has one.

## Examples

### Refreshing every data handle alike

```ts
// refresh-all.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    if (message !== "refresh") return;
    await room.playerData(connection.player).refresh();
    room.collection("levels").refresh();
    room.leaderboard("points").refresh();
  },
});
```

## See also

- [`PlayerData.refresh()`](/docs/room/player-data/refresh)
- [`Collection.refresh()`](/docs/room/collection/refresh)
