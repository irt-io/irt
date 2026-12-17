---
title: "Prediction: settled property"
description: The settled read-only property of the Prediction interface says whether the predicted entity agrees with the room's last state.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: property
since: "5.0"
---

The **`settled`** read-only property of the [`Prediction`](/docs/client/prediction) interface says whether the prediction agrees with the room: every one of its [`roots`](/docs/client/prediction/roots) equals the room's last state of it, so the inputs the room hasn't acknowledged move nothing, and no [predicted spawn](/docs/client/guides/prediction#predicted-spawns) awaits the room's state.

## Value

A boolean. It's `false` until the predicted entity is found.

## Description

`settled` compares every field of each root, so a player standing still with nothing pending is settled, and one who is moving is not. [`render()`](/docs/client/prediction/render) may still be smoothing away an earlier misprediction while `settled` is `true`.

In tests, wait for `settled` to know the prediction has caught up, since [`pending`](/docs/client/prediction/pending) never reaches 0 while the prediction samples.

## Examples

### Enabling a button once the player stands still

A building game lets the player place a block only while its predicted position matches the room's, so the block lands where they see it.

```ts
// place.ts
import type { Prediction } from "@irtio/client";

export function updatePlaceButton(me: Prediction<unknown>, button: HTMLButtonElement): void {
  button.disabled = !me.settled;
}
```

## See also

- [`Prediction.pending`](/docs/client/prediction/pending)
- [`Prediction.drift`](/docs/client/prediction/drift)
- [Testing](/docs/client/guides/prediction#testing) in Client prediction
