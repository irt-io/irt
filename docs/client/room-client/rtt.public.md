---
title: "RoomClient: rtt property"
description: The rtt read-only property of the RoomClient interface is the smallest recent round trip to the room, in milliseconds, growing while the client's pings go unanswered.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`rtt`** read-only property of the [`RoomClient`](/docs/client/room-client) interface is the round-trip time to the room, in milliseconds, the smallest of the client's recent pings.

## Value

A number of milliseconds. It's `0` until the room first answers a ping. From 5.6 it grows while pings go unanswered, by at most 6 seconds, and while the client reconnects it holds the value it had when the connection dropped.

## Description

The client pings the room three times 100 ms apart after each connection is accepted, then every 2 seconds, or every 15 seconds while the room [sleeps](/docs/client/room-client/asleep). While none has been answered, as when a lossy link lost the three, it pings at gaps doubling from 200 ms to 2 seconds. `rtt` is the smallest round trip of the last 8 pings, so a single slow ping doesn't move it; [`jitter`](/docs/client/room-client/jitter) says how much they vary. [`serverTick()`](/docs/client/room-client/servertick) and [`serverTime()`](/docs/client/room-client/servertime) are estimated from the same ping.

A link that stalls without closing answers no pings, and the smallest recent round trip would go on showing a healthy link. So from 5.6, once the client has heard nothing from the room for 4 seconds after a ping, two pings' worth so that one lost ping doesn't show, `rtt` grows by each millisecond it goes on waiting; anything arriving from the room, an answer or not, ends the wait and `rtt` drops back. After 10 seconds of waiting the client reconnects, firing [`reconnecting`](/docs/client/room-client/reconnecting-event) with 1006, so `rtt` grows by 6 seconds at most. While the client reconnects, after any drop, `rtt` holds the value it had at the drop, until the new connection's first ping is answered. See [Errors and close codes](/docs/client/errors#close-codes).

The client times each round trip on the page's main thread, from sending the ping to handling the answer, so it includes how long the page took to get to the answer. On a page busy drawing, or a slow phone, `rtt` reads more than the network's round trip, as much as several times it. Don't time rules every player shares by it, such as a wind-up other players see; use a fixed time, as in [Sudden actions by other players](/docs/client/guides/prediction#sudden-actions-by-other-players).

The client reports its smallest recent round trip in each ping, and the room reads it as [`connection.rtt`](/docs/room/connection/rtt).

## Examples

### Showing the ping

The game shows the round trip in the corner of the screen, refreshed once a second, in green, yellow or red.

```ts
// ping.ts
import type { RoomClient } from "@irtio/client";

export function showPing(room: RoomClient, label: HTMLElement): void {
  setInterval(() => {
    const ms = Math.round(room.rtt);
    label.textContent = `${ms} ms`;
    label.className = ms < 80 ? "good" : ms < 160 ? "fair" : "poor";
  }, 1000);
}
```

## See also

- [`RoomClient.jitter`](/docs/client/room-client/jitter)
- [`RoomClient.serverTick()`](/docs/client/room-client/servertick)
- [`Connection.rtt`](/docs/room/connection/rtt), the room's side
