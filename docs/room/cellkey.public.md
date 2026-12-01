---
title: "cellKey() function"
description: The cellKey() function returns the interest key grid() gives a cell, so room code can subscribe to cells of its own choosing.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`cellKey()`** function returns the interest key [`grid()`](/docs/room/grid) gives a cell: the cell coordinates joined by commas.

## Syntax

```ts nocheck
cellKey(x, y)
cellKey(x, y, z)
```

### Parameters

`x`, `y`, `z`
: The cell coordinates, each `Math.floor(position / cellSize)` on its axis.

### Return value

A string such as `"3,-1"` or `"3,-1,0"`. It doesn't include a grid's `prefix`.

### Exceptions

None.

## Examples

### Letting spectators watch a chosen cell

A spectator subscribes to the cell they picked as well as the cells the grid gives them, so they see the entities in both.

```ts
// spectate.ts
import { cellKey, defineRoom, defineSchema, entity, grid } from "@irtio/room";

const Unit = entity("unit", { x: "f32", y: "f32" });
const CELL = 64;
const area = grid({ cellSize: CELL, radius: 1, dims: "xy", around: (c) => c.data.at });

export default defineRoom({
  schema: defineSchema({ entities: [Unit] }),
  interest: {
    keysOf: area.keysOf,
    subscriptionsOf(c, context) {
      const keys = [...area.subscriptionsOf(c, context)];
      if (c.data.watch) keys.push(cellKey(c.data.watch[0], c.data.watch[1]));
      return keys;
    },
  },
  onMessage(message, { connection }) {
    const m = message as { watch?: [number, number] };
    if (m.watch) connection.data.watch = [Math.floor(m.watch[0] / CELL), Math.floor(m.watch[1] / CELL)];
  },
});
```

## See also

- [`grid()`](/docs/room/grid)
- [Grids](/docs/room/guides/state-sync#grids)
