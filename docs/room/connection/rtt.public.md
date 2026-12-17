---
title: "Connection: rtt property"
description: The rtt read-only property of the Connection interface is the client's lowest recent round trip to the room, in milliseconds, as the client reports it.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`rtt`** read-only property of the [`Connection`](/docs/room/connection) interface is the client's lowest recent round trip to the room, in milliseconds, as the client reports it in its pings.

## Value

A number of milliseconds, or `undefined` until the client's first ping.

## Description

The client measures `rtt` and reports it, so a client can lie about it, as about its view tick. Cap whatever a game gives for it, such as the extra time a rhythm hit is judged with.

The client times it on the page's main thread, so a busy page or a slow phone reports more than the network's round trip, as much as several times it. Give each player what their own `rtt` allows, capped, and keep rules every player shares, such as a wind-up others see, at a fixed time rather than one set by the largest `rtt` in the room. See [`RoomClient.rtt`](/docs/client/room-client/rtt).

## Examples

### Widening a rhythm game's hit window, up to a cap

```ts
// rhythm.ts
import { defineRoom } from "@irtio/room";

const WINDOW_MS = 60;
const MAX_ALLOWANCE_MS = 80;

export default defineRoom({
  data: () => ({ beatAt: 0 }),
  onMessage(message, { room, connection }) {
    if (message !== "hit") return;
    const allowance = Math.min((connection.rtt ?? 0) / 2, MAX_ALLOWANCE_MS);
    const off = Math.abs(room.now() - allowance - room.data.beatAt);
    room.send(connection, { type: "judged", good: off <= WINDOW_MS });
  },
});
```

## See also

- [`Connection.viewTick`](/docs/room/connection/viewtick)
- [`Connection.protocol`](/docs/room/connection/protocol)
