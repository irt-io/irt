---
title: "Prediction: get() method"
description: The get() method of the Prediction interface finds an entity as the prediction has it, by ID or a predicted spawn's stand-in ID.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: method
since: "5.0"
---

The **`get()`** method of the [`Prediction`](/docs/client/prediction) interface finds an entity as the prediction has it, by its ID or a predicted spawn's stand-in ID.

## Syntax

```ts nocheck
get(id)
```

### Parameters

`id`
: A number: an entity ID, or a predicted spawn's stand-in ID.

### Return value

The read-only entity with the writes of the steps the room hasn't acknowledged, or `undefined` when the client doesn't hold it, a step deleted it, or the spawn has resolved.

## Description

`get()` sees what [`all()`](/docs/client/prediction/all) lists. A stand-in ID stops finding anything once its spawn resolves; [`onSpawnResolved()`](/docs/client/prediction/onspawnresolved) gives the room's ID that replaces it.

## Examples

### Checking whether a block is still there

```ts
// still-there.ts
import type { Prediction } from "@irtio/client";

export function stillThere(me: Prediction<unknown>, id: number): boolean {
  return me.get(id) !== undefined;
}
```

## See also

- [`Prediction.all()`](/docs/client/prediction/all)
- [Predicted spawns](/docs/client/guides/prediction#predicted-spawns)
