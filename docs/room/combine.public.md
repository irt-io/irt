---
title: "combine() function"
description: The combine() function joins grids and other interest parts into one interest.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`combine()`** function joins grids and other interest parts into one [interest](/docs/room/interest). A connection sees an entity when, in some part, they share a key and that part's `sees`, if it has one, passes it.

## Syntax

```ts nocheck
combine(part1)
combine(part1, part2)
combine(part1, part2, /* …, */ partN)
```

### Parameters

`part1`, …, `partN`
: Interest parts: objects with `keysOf`, `subscriptionsOf` and an optional `sees`, such as [`grid()`](/docs/room/grid) returns. A part's `keysOf` is one function, not the object of functions by kind name that an [`Interest`](/docs/room/interest) can take.

### Return value

An interest part with `keysOf`, as one function, `subscriptionsOf` and `sees`. Spread it to add a `limit`: `{ ...combine(a, b), limit }`.

### Exceptions

None.

## Description

Each part keeps its own semantics: a `radius` grid shows its whole cells, and a `range` grid's distance check applies only to what it placed, not to what another part shows. Give each grid the `kinds` it places, or every grid also places the other grids' entities, as `EVERYWHERE` when they have no position on its axes; and give each a `prefix`, so cells of different sizes don't share keys.

## Examples

### Showing nearby players and the whole squad

Each player sees the troopers within 120 units of their own, from a grid, and every trooper of their squad wherever it is, from a part keyed by squad.

```ts
// squads.ts
import { combine, defineRoom, defineSchema, entity, grid, type Connection, type RoomEntity } from "@irtio/room";

const Trooper = entity("trooper", { owner: "string", squad: "string", x: "f32", y: "f32" }, { key: "owner" });
type T = RoomEntity<typeof Trooper>;

const nearby = grid({ cellSize: 50, range: 120, dims: "xy", prefix: "g:", around: (c, { room }) => room.entities.get(Trooper, c.player) });
const squad = {
  keysOf: (e: RoomEntity) => (e.kind === Trooper ? [`squad:${(e as T).squad}`] : []),
  subscriptionsOf: (c: Connection) => [`squad:${c.data.squad as string}`],
};

export default defineRoom({
  schema: defineSchema({ entities: [Trooper] }),
  interest: combine(nearby, squad),
  onJoin(connection, { room }) {
    connection.data.squad = (connection.meta as { squad?: string } | null)?.squad ?? "red";
    if (!room.entities.get(Trooper, connection.player)) room.entities.create(Trooper, { owner: connection.player, squad: connection.data.squad });
  },
});
```

## See also

- [`grid()`](/docs/room/grid)
- [Combining grids and keys](/docs/room/guides/state-sync#combining-grids-and-keys)
