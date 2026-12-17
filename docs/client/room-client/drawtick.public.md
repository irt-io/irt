---
title: "RoomClient: drawTick() method"
description: The drawTick() method of the RoomClient interface returns the tick interpolation draws remote entities at, for motion the page computes itself.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.1"
---

The **`drawTick()`** method of the [`RoomClient`](/docs/client/room-client) interface returns the tick that [`interpolate()`](/docs/client/room-client/interpolate) draws remote entities at, with a fraction: the client's render time.

## Syntax

```ts nocheck
drawTick()
```

### Parameters

None.

### Return value

A number: the render time, in the room's ticks, with the fraction of a tick.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the room has no ticks, as [`serverTick()`](/docs/client/room-client/servertick) is.

## Description

The render time is behind [`serverTick()`](/docs/client/room-client/servertick) by how late state updates have lately arrived, plus a tick and 50 ms, so the update after it has usually arrived already. It speeds up or slows down to follow the network rather than jumping, holds while the client reconnects and while the room sleeps, and doesn't go past the newest update when updates come later than it allows for. When the room wakes or restarts it starts over from the room's clock, as interpolation does, so it can be a little behind where it held.

Use it for anything the page draws as a function of the room's time alongside interpolated entities: a creep walking a fixed path from the tick it set out, a scrolling course, or a projectile from where and when it was fired. Computed from `serverTick()` instead, such motion runs ahead of the interpolated entities by the render delay, and something that should pass through a gap is drawn inside a wall.

It's the clock every [`Interpolator`](/docs/client/interpolator) reads, and calling it from the page doesn't change what they draw. For the local player's predicted entity, which is drawn ahead of the room, use [`prediction.tick`](/docs/client/prediction/tick) instead.

## Examples

### Drawing arrows from their launch

A siege room writes each arrow once, when it's fired: where from, its velocity and the tick it left. Nothing about the arrow changes in flight, so the page computes where it is on every frame, on the same timeline as the interpolated entities. The room deletes an arrow a second after it lands, so a page that draws a little behind the room has drawn the whole flight before the arrow leaves its view.

```ts
// arrows.ts
import { connect, defineSchema, entity } from "@irtio/client";

/** Fired from (x, y) at tick t0 with velocity (vx, vy), in pixels a tick; lands `flight` ticks later. */
const Arrow = entity("arrow", {
  x: "f32",
  y: "f32",
  vx: "f32",
  vy: "f32",
  t0: "u32",
  flight: "u16",
});
const schema = defineSchema({ entities: [Arrow] });
const GRAVITY = 0.5;

const room = await connect("https://rooms.irt.io/my-game/siege", { schema });
const canvas = document.querySelector("canvas")!.getContext("2d")!;

function frame() {
  const at = room.drawTick();
  canvas.clearRect(0, 0, 800, 600);
  for (const arrow of room.entities.all(Arrow)) {
    const t = at - arrow.t0;
    // An arrow arrives before the page draws its launch, and stays a second after it lands
    if (t < 0 || t > arrow.flight) continue;
    const x = arrow.x + arrow.vx * t;
    const y = arrow.y + arrow.vy * t + (GRAVITY * t * t) / 2;
    canvas.fillRect(x - 2, y - 2, 4, 4);
  }
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`RoomClient.interpolate()`](/docs/client/room-client/interpolate)
- [`RoomClient.serverTick()`](/docs/client/room-client/servertick)
- [`Prediction.tick`](/docs/client/prediction/tick)
