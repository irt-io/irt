---
title: "Prediction: onSpawnResolved() method"
description: The onSpawnResolved() method of the Prediction interface calls a function when the room's state shows what became of a predicted spawn.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: method
since: "5.0"
---

The **`onSpawnResolved()`** method of the [`Prediction`](/docs/client/prediction) interface calls a function when the room's state shows what became of a predicted spawn: the entity the room made from the same input, or that it made none.

## Syntax

```ts nocheck
onSpawnResolved(callback)
```

### Parameters

`callback`
: A function called with an object with these properties:

  `predicted`
  : A number: the predicted spawn's stand-in ID, from `FIRST_PROVISIONAL_ID` (`0xFFF0_0000`) up.

  `id`
  : A number: the ID of the entity the room made from the same input, or `undefined` when it made none, or when a reconnect dropped the spawn before the room's state showed it.

  `entity`
  : The room's [`ClientEntity`](/docs/client/client-entity) when the client sees it, otherwise `undefined`.

### Return value

A function that removes the callback.

## Description

A step that calls `world.create(kind, values, { by })` for the local player's input makes a predicted spawn in the prediction world, listed by [`all()`](/docs/client/prediction/all). Replays make it again with the same stand-in ID and object. The update that carries the room's entity says which spawn it was, and the callback runs once the update is applied: the spawn leaves the prediction world as the room's entity enters it.

With an `id` and no `entity`, the room made the entity but [interest](/docs/room/guides/state-sync#interest) keeps it out of this client's view. Create a spawn the player should keep seeing with `owner: by`, since a player always sees what it owns.

With no `id`, the room made nothing from that input, as when the room's step saw something the client didn't. That counts as a misprediction listing the stand-in ID, except on a reconnect, which drops every pending spawn.

## Examples

### Carrying a bomb's sprite over to the room's entity

A game keys its sprites by entity ID. When a bomb resolves, its sprite moves to the room's ID, or goes when the room made no bomb.

```ts
// bomb-sprites.ts
import type { Prediction } from "@irtio/client";

const sprites = new Map<number, { x: number; y: number }>();

export function followBombs(me: Prediction<unknown>): () => void {
  return me.onSpawnResolved(({ predicted, id }) => {
    const sprite = sprites.get(predicted);
    sprites.delete(predicted);
    if (sprite && id !== undefined) sprites.set(id, sprite);
  });
}
```

## See also

- [`Prediction.all()`](/docs/client/prediction/all)
- [`mispredict` event](/docs/client/prediction/mispredict-event)
- [Predicted spawns](/docs/client/guides/prediction#predicted-spawns)
