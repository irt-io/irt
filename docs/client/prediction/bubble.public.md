---
title: "Prediction: bubble property"
description: The bubble read-only property of the Prediction interface is the set of IDs of the entities drawn on the local player's timeline, its roots and the members they touched.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: property
since: "5.0"
---

The **`bubble`** read-only property of the [`Prediction`](/docs/client/prediction) interface is the set of IDs of the entities in the prediction's bubble: its [roots](/docs/client/prediction/roots) and its members, the entities the roots act on, which a [`Drawer`](/docs/client/drawer) draws on the local player's timeline.

## Value

A read-only `Set` of numbers: the IDs of the roots and of the members, a predicted spawn by its stand-in ID. Each read makes a new set. It's empty while `find` finds nothing.

## Description

The local player is drawn ahead of the room's clock, by its lead, and remote entities behind it. A crate the player pushes would be drawn behind the player's hands. The bubble holds the entities the player's input reaches, so they're drawn with the player, and everything else stays on the room's timeline.

After each live step, once a tick, the bubble takes in these entities:

- The entities the roots touched in the step, as the stepper's `touching()` reports them. A [physics stepper](/docs/room/physics-sdk) reports the bodies a root hit, pushed, pulled or is joined to, and the bodies those touched in turn. Without `touching()`, the bubble takes the entities the step wrote.
- The entities attached to a root, as the stepper's `attached()` reports them.
- The local player's [predicted spawns](/docs/client/guides/prediction#predicted-spawns).
- The IDs that `predict()`'s `members` function adds.

A member stays while the roots touch it and for a second after. Then it leaves once it's drawn in the same place on both timelines, so leaving doesn't move it, and at the latest `memberTime` seconds after the roots last touched it, 5 by default. It leaves at once when the stepper's `disturbed()` lists it and the roots didn't touch it in that step, as when it touched another player's body, since the client can't predict what that does to it. The bubble takes at most `memberLimit` members, 32 by default, besides the roots, attached entities and predicted spawns; see [`RoomClient.predict()`](/docs/client/room-client/predict).

A reconnect, a new room generation and [`stop()`](/docs/client/prediction/stop) empty the bubble of members.

## Examples

### Outlining the crates a porter pushes

A warehouse game outlines the crates the player's porter is pushing, so the player sees what they're moving.

```ts
// push-outline.ts
import type { Prediction } from "@irtio/client";

export function pushedCrates(me: Prediction<unknown>, crates: Iterable<{ id: number }>): number[] {
  const bubble = me.bubble;
  const out: number[] = [];
  for (const crate of crates) if (bubble.has(crate.id)) out.push(crate.id);
  return out;
}
```

Read `bubble` once a frame and keep it for the frame, since each read makes a new set.

## See also

- [`Prediction.draw()`](/docs/client/prediction/draw), to draw the bubble on the player's timeline
- [`Prediction.bubbleDrift`](/docs/client/prediction/bubbledrift)
- [`Prediction.roots`](/docs/client/prediction/roots)
- [`defineStepper()`](/docs/room/definestepper), for `touching()`, `attached()` and `disturbed()`
- [Client prediction](/docs/client/guides/prediction)
