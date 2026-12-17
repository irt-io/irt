---
title: "Prediction: all() method"
description: The all() method of the Prediction interface lists the entities of a kind as the prediction has them, predicted spawns included.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: method
since: "5.0"
---

The **`all()`** method of the [`Prediction`](/docs/client/prediction) interface lists the entities of a kind as the prediction has them: the room's, less those a step deleted, then predicted spawns, with the writes of the steps the room hasn't acknowledged.

## Syntax

```ts nocheck
all(kind)
```

### Parameters

`kind`
: A kind in the room's schema.

### Return value

An iterable of read-only entities of the kind.

## Description

Draw what a step creates or deletes from `all()`, read each frame, rather than from [`room.entities.all()`](/docs/client/entity-store/all): a bomb the player just dropped is in `all()` at once, with a stand-in ID, and in the room's entities only once the room's state arrives. Other players' entities come through it too, from the room's state. Don't write the entities it returns.

Predicted spawns come after the room's entities, in the order steps made them. When one resolves, the room's entity takes its place; see [`onSpawnResolved()`](/docs/client/prediction/onspawnresolved). [`get()`](/docs/client/prediction/get) finds one entity by ID.

## Examples

### Drawing bombs as the prediction has them

```ts
// draw-bombs.ts
import { entity, type Prediction } from "@irtio/client";

export const Bomb = entity("bomb", { cx: "u8", cy: "u8" });

export function drawBombs(me: Prediction<unknown>, ctx: CanvasRenderingContext2D): void {
  for (const bomb of me.all(Bomb)) ctx.fillRect(bomb.cx * 32 + 8, bomb.cy * 32 + 8, 16, 16);
}
```

## See also

- [`Prediction.get()`](/docs/client/prediction/get)
- [`Prediction.onSpawnResolved()`](/docs/client/prediction/onspawnresolved)
- [Predicted spawns](/docs/client/guides/prediction#predicted-spawns)
