---
title: "Prediction: bubbleDrift property"
description: The bubbleDrift read-only property of the Prediction interface summarizes recent mispredictions of the bubble's members, with the bubble's size and a verdict.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: property
since: "5.0"
---

The **`bubbleDrift`** read-only property of the [`Prediction`](/docs/client/prediction) interface is a summary of how far replays moved the members of the prediction's [bubble](/docs/client/prediction/bubble) over about the last second, with how many members it has.

## Value

An object with the properties of [`drift`](/docs/client/prediction/drift), measured over the members rather than the roots, and these:

`members`
: A number: the members in the bubble now, not counting the roots.

`membersPeak`
: A number: the most members the bubble had after any step in about the last second.

`verdict`
: A string, from `peak` rather than `rate`:

  `"matched"`
  : Under 1% of replays moved a member.

  `"jitter"`
  : Replays moved members, by no more than `bubbleTolerance`.

  `"diverging"`
  : `peak` is over `bubbleTolerance`: a member was drawn further off than that lately.

## Description

A replay that moves a member is a misprediction of the member. Its size is the largest distance the replay moved any member, measured over the `f32` and `f64` fields a [`Drawer`](/docs/client/drawer) of the member's kind draws, or over all the kind's `f32` and `f64` fields when no drawer draws it. These mispredictions count here, not in `drift` or [`mispredictions`](/docs/client/prediction/mispredictions), and a replay that moved only members fires no [`mispredict` event](/docs/client/prediction/mispredict-event).

Members mispredict by small amounts often, since another player may touch what the local player pushes, so the verdict goes by size. `bubbleTolerance` is an option of [`RoomClient.predict()`](/docs/client/room-client/predict), 0.05 by default: 5 cm for a stepper in metres. A stepper in pixels sets 5 cm in its pixels, such as 1.6 at 32 pixels a metre.

A reconnect and a new room generation reset it. The [drift panel](/docs/tools/dev-tools#prediction-drift) shows it on a line under the prediction, once the bubble has had members.

## Examples

### Logging a diverging bubble

A physics sandbox logs when what the player pushes is drawn well off, with how many members the bubble held, to tune `memberLimit`.

```ts
// bubble-watch.ts
import type { Prediction } from "@irtio/client";

export function watchBubble(me: Prediction<unknown>): void {
  const { verdict, peak, members, membersPeak } = me.bubbleDrift;
  if (verdict !== "diverging") return;
  console.warn(`bubble of ${members} members (peak ${membersPeak}) drawn up to ${peak.toFixed(2)} off`);
}
```

## See also

- [`Prediction.bubble`](/docs/client/prediction/bubble)
- [`Prediction.drift`](/docs/client/prediction/drift), for the roots
- [`mispredict` event](/docs/client/prediction/mispredict-event)
- [Dev tools](/docs/tools/dev-tools#prediction-drift), for the drift panel
