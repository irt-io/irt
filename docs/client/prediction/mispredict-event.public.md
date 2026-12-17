---
title: "Prediction: mispredict event"
description: The mispredict event of the Prediction interface fires after each replay that found a misprediction.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: event
since: "5.0"
---

The **`mispredict`** event of the [`Prediction`](/docs/client/prediction) interface fires after each replay that found the room's state different from the prediction in a field of a root that the stepper writes, and when the room didn't make a spawn or a delete the prediction did.

## Syntax

```ts nocheck
addEventListener("mispredict", (event) => {})
```

## Event type

A `CustomEvent`. Its `detail` is an object with these properties:

`tick`
: A number: the room tick of the state the prediction replayed from.

`fields`
: An array of strings: the fields of the primary root, [`entity`](/docs/client/prediction/entity), that differed. Empty when only other roots or `entities` did.

`delta`
: An object with a number for each numeric field that differed: the prediction's value less the replayed one, which [`render()`](/docs/client/prediction/render) smooths away. An `angle` field's delta is taken the short way round.

`roots`
: An array of objects, one for each other [root](/docs/client/prediction/roots) that differed, each with its `id` and its `fields` and `delta` as the primary root's are.

`members`
: An array of objects, one for each member of the [bubble](/docs/client/prediction/bubble) that the replay moved, each with its `id`, `fields` and `delta` as the roots' are.

`entities`
: An array of numbers: the entities the prediction got wrong. The stand-in IDs of [predicted spawns](/docs/client/guides/prediction#predicted-spawns) the room didn't make, the IDs of entities the room made from the local player's input that the prediction didn't, and the IDs of entities a step deleted that the room kept.

## Description

The event fires after the replay, once [`mispredictions`](/docs/client/prediction/mispredictions) has counted it, when a root or `entities` differed. A field no step writes never appears in `fields`, and a `quat` field appears in `fields` with no `delta`.

A replay that moved only members fires no event, isn't counted in `mispredictions` and counts as matched in [`drift`](/docs/client/prediction/drift): members mispredict by small amounts whenever another player touches them too. Their moves are summarized in [`bubbleDrift`](/docs/client/prediction/bubbledrift) instead, and listed in `members` when the event fires for a root.

## Examples

### Logging mispredictions while tuning a stepper

While a platformer's jump is tuned, each misprediction is logged with how far off it was.

```ts
// tune-jump.ts
import type { Prediction } from "@irtio/client";

export function logMispredictions(me: Prediction<unknown>, signal: AbortSignal): void {
  me.addEventListener(
    "mispredict",
    ({ detail: { tick, fields, delta } }) => {
      const sizes = fields.map((f) => `${f} ${delta[f]?.toFixed(3) ?? "changed"}`);
      console.warn(`mispredicted at tick ${tick}: ${sizes.join(", ")}`);
    },
    { signal },
  );
}
```

Aborting `signal` removes the listener once tuning is done.

## See also

- [`Prediction.drift`](/docs/client/prediction/drift)
- [`Prediction.mispredictions`](/docs/client/prediction/mispredictions)
- [`Prediction.bubbleDrift`](/docs/client/prediction/bubbledrift), for the bubble's members
- [Client prediction](/docs/client/guides/prediction#predicting-on-the-client)
