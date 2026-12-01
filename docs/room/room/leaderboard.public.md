---
title: "Room: leaderboard() method"
description: The leaderboard() method of the Room interface returns one of the project's leaderboards, a collection declared with leaderboard settings.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`leaderboard()`** method of the [`Room`](/docs/room/room) interface returns a [`Leaderboard`](/docs/room/leaderboard): a collection declared with leaderboard settings in `irt.config.ts`, which keeps players' scores per period.

## Syntax

```ts nocheck
leaderboard(name)
```

### Parameters

`name`
: The collection's name, as `irt.config.ts` declares it.

### Return value

A [`Leaderboard`](/docs/room/leaderboard), whose [`submit()`](/docs/room/leaderboard/submit), [`top()`](/docs/room/leaderboard/top) and [`around()`](/docs/room/leaderboard/around) methods return promises. Getting it makes no call, and doesn't check `name`: a collection that isn't declared, or has no leaderboard settings, fails each call with `E_UNKNOWN`.

### Exceptions

None.

## Description

Nothing of a leaderboard is cached: every `top()` and `around()` reads it again.

Its calls reject with [`DataError`](/docs/room/data-error) from `@irtio/room`.

## Examples

### Showing a finisher where they placed

A time trial submits each finisher's laps and tells them where they placed this week.

```ts
// time-trial.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    const m = message as { type?: string; laps?: number };
    if (m.type !== "finished" || typeof m.laps !== "number") return;
    const board = room.leaderboard("laps");
    await board.submit(connection.player, m.laps);
    const place = await board.around(connection.player, { period: "week", count: 1 });
    room.send(connection, { type: "placed", rank: place?.rank, near: place?.entries });
  },
});
```

## See also

- [`Leaderboard`](/docs/room/leaderboard)
- [`Room.collection()`](/docs/room/room/collection)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
