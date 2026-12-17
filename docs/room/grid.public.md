---
title: "grid() function"
description: The grid() function makes interest by grid cell, so each connection sees the entities near it.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`grid()`** function makes [interest](/docs/room/interest) by grid cell: each entity gets the key of the cell it's in, and each connection subscribes to the cells around it, so it sees the entities near it.

## Syntax

```ts nocheck
grid(options)
```

### Parameters

`options`
: An object with these properties:

  `cellSize`
  : The size of a cell, in world units.

  `dims`
  : The axes: `"xy"`, `"xz"` or `"xyz"`. A point from `around` or `position` keeps its entries in `[x, y, z]` order whatever `dims` says, and `dims` picks which of them count, so with `"xz"` return `[x, 0, z]` or the real height, not `[x, z]`. An entity whose point lacks a number on one of the axes gets the key `EVERYWHERE`, which every connection sees; a connection whose `around` point lacks one sees only `EVERYWHERE`.

  `around(connection, context)`
  : The entity or point `[x, y, z?]` a connection sees around, or `undefined`, in which case it subscribes only to `EVERYWHERE`.

  `range`
  : A distance in world units. A connection sees exactly the entities within it of `around`: a circle on `"xy"` and `"xz"`, a sphere on `"xyz"`. Give `range` or `radius`, not both.

  `radius`
  : A whole number of cells. A connection sees every entity in the square, or cube, of cells within `radius` cells of its own on each axis.

  `position(entity, context)` Optional
  : An entity's point `[x, y, z?]`, or `undefined` for none. Defaults to its `x`, `y` and `z` fields. It places an entity `around` returns too.

  `prefix` Optional
  : A string that starts every key the grid gives, `EVERYWHERE` included, so two grids' keys never meet.

  `kinds` Optional
  : The kinds the grid places. Other kinds get no key from it, and its `sees` lets them through.

### Return value

An interest part with `keysOf`, as one function, `subscriptionsOf` and, with `range`, `sees`: an [`Interest`](/docs/room/interest) as it is, or a part to join with [`combine()`](/docs/room/combine).

### Exceptions

`TypeError`
: Thrown if `options` has both `range` and `radius`, or neither.

`RangeError`
: Thrown if `range` isn't a finite number from 0 or `radius` isn't a whole number from 0.

## Description

An entity's key is [`cellKey()`](/docs/room/cellkey) of its cell, where a cell coordinate is `Math.floor(position / cellSize)`. Entities with no position on the grid's axes get the key `EVERYWHERE` (`"*"`), which every connection subscribes to.

To send a sound or an effect only to the connections whose grid shows an entity, use [`room.broadcast()`](/docs/room/room/broadcast) with `seeing`, or ask for one connection with [`room.sees()`](/docs/room/room/sees).

## Examples

### Seeing ships within 500 units

Each player sees the ships within 500 units of their own on the sea's `x` and `z` axes, from cells 250 units across.

```ts
// sea.ts
import { defineRoom, defineSchema, entity, grid } from "@irtio/room";

const Ship = entity("ship", { captain: "string", x: "f32", z: "f32" }, { key: "captain" });

export default defineRoom({
  schema: defineSchema({ entities: [Ship] }),
  interest: grid({ cellSize: 250, range: 500, dims: "xz", around: (connection, { room }) => room.entities.get(Ship, connection.player) }),
  onJoin(connection, { room }) {
    if (!room.entities.get(Ship, connection.player)) room.entities.create(Ship, { captain: connection.player, x: Math.random() * 5000 });
  },
});
```

## See also

- [`combine()`](/docs/room/combine)
- [`Room.sees()`](/docs/room/room/sees), for whether a connection sees an entity
- [Grids](/docs/room/guides/state-sync#grids)
