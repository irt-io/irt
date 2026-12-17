---
title: "RoomClient: serverTick() method"
description: The serverTick() method of the RoomClient interface returns the room's current tick, estimated from ping round trips.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`serverTick()`** method of the [`RoomClient`](/docs/client/room-client) interface returns the room's current tick as the client estimates it, with a fraction.

## Syntax

```ts nocheck
serverTick()
```

### Parameters

None.

### Return value

A number: the room's current tick, with the fraction of it that has passed. It's 0 before the room's first `welcome` message reaches the client.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the room has no ticks, since it has no tick to estimate. Before the first `welcome`, the client can't tell, so it returns 0 instead of throwing.

## Description

`serverTick()` comes from pings. The client pings the room three times 100 ms apart after each `welcome`, then every 2 seconds, at gaps doubling from 200 ms while none has been answered, and again at once after an answer that took more than twice the smallest round trip and 50 ms, as one that waited out a stalled room host does. Such an answer isn't used, up to 5 in a row; the next is, as the link really being slower. The room answers with its current tick, and the client takes the answer to be from the middle of that tick and half a round trip old. It uses the sample with the smallest round trip of the last 8, as [`rtt`](/docs/client/room-client/rtt) does, and eases to a new sample by at most 2% of the time passing, so nothing drawn by it jumps, or moves to it at once when it's more than a tick off. Across a reconnect to the same generation, the client keeps its estimate until a new answer arrives; after a restart or a wake, it uses the first state update's tick, plus half the round trip it measured before, until then.

The room reports only whole ticks, so on a symmetric link expect `serverTick()` to be off by up to half a tick: about 25 ms at 20 ticks per second. Two clients in the same room can differ by up to a tick. That's accurate enough for what the SDK uses it for, sending inputs for the right tick and the render time of [`interpolate()`](/docs/client/room-client/interpolate), and for timing game events in ticks.

It isn't a wall clock: a stalled room skips the ticks it couldn't run, and ticks don't count time the room was hibernated or restarting. For timing in real time, use [`serverTime()`](/docs/client/room-client/servertime).

While the room sleeps, `serverTick()` holds at the tick it estimated when the [`sleep` event](/docs/client/room-client/sleep-event) fired, through a reconnect too, until the client holds the room's full state again. The room wakes at the tick it slept at, which is a little behind that estimate, by the time the room took from its last tick to going to sleep. So after the wake `serverTick()` holds a little longer, until the room's clock passes it, rather than going back, unless the room restarted from more than a second earlier. A countdown drawn from it stops while the room sleeps and doesn't run backward at the wake. [`drawTick()`](/docs/client/room-client/drawtick) and prediction hold while the room sleeps too, but follow the room's clock from the wake.

Any clock estimated from round trips assumes half the round trip each way. When a link is slower one way, the clock is off by half the difference, and nothing in the round trip shows it: with 150 ms up and 0 ms down, `serverTick()` is 75 ms behind the room's. To correct for it, let each player calibrate an offset, such as by tapping along to a beat.

[`tick`](/docs/client/room-client/tick) is different: it's the tick of the last state update the client applied, and it stays put while nothing the client sees changes.

## Examples

### Showing the time left in a round

The room keeps the tick its round ends at in the shared state. The client counts down to it each frame, which works even while no state updates arrive.

```ts
// round-timer.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Round = entity("round", { endsAt: "u32" });
const schema = defineSchema({ state: Round });

const room = await connect("https://rooms.irt.io/my-game/arena", { schema });
const timer = document.querySelector("#timer")!;

function frame() {
  const ticksLeft = Math.max(0, room.state.endsAt - room.serverTick());
  timer.textContent = `${Math.ceil(ticksLeft / room.tickRate)} s`;
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`RoomClient.serverTime()`](/docs/client/room-client/servertime)
- [`RoomClient.tick`](/docs/client/room-client/tick)
- [`Room.tick`](/docs/room/room/tick), for the room's side
- the [Synchronized starts](/docs/client/guides/prediction#synchronized-starts) section of Client prediction, for drawing a race's countdown
