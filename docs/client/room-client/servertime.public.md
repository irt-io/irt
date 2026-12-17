---
title: "RoomClient: serverTime() method"
description: The serverTime() method of the RoomClient interface returns the room's wall clock, estimated from ping round trips.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`serverTime()`** method of the [`RoomClient`](/docs/client/room-client) interface returns the room's wall clock, [`room.now()`](/docs/room/room/now), as the client estimates it.

## Syntax

```ts nocheck
serverTime()
```

### Parameters

None.

### Return value

A number of milliseconds since the epoch, once [`connect()`](/docs/client/connect) resolves. It's `undefined` before the room first accepts the connection, and, from a [self-hosted](/docs/tools/self-hosting) server running an `@irtio/room` of 5.5.1 or older, until the room first answers a ping.

### Exceptions

None.

## Description

Use `serverTime()` for timing in real time, such as music, judging a key press or a lobby's countdown. It works in a room without ticks too, where it's the room's only clock.

The server's welcome to each connection carries its clock, and the client adds half the round trip from its hello to the server's first reply, so the time is known before the first state arrives. The client then pings the room three times 100 ms apart, then every 2 seconds, at gaps doubling from 200 ms while none has been answered, and each answer carries the room's clock when it answered. From the first answer, the client takes the answer with the smallest round trip of the last 8, adds half its round trip and carries the time on with its own clock. On a symmetric link, it's off by about a millisecond. Under `@irtio/testing`, it follows the test clock, as `room.now()` does.

Any clock estimated from round trips assumes half the round trip each way. When a link is slower one way, the clock is off by half the difference, and nothing in the round trip shows it: with 150 ms up and 0 ms down, `serverTime()` is 75 ms behind the room's. To correct for it, and for audio output latency, let each player calibrate an offset, such as by tapping along to a beat.

## Examples

### Judging a key press against the beat

The room keeps the time its song started in the shared state. On each key press, the client measures how far the press was from the nearest beat on the room's clock, so every player is judged against the same beat.

```ts
// rhythm.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Song = entity("song", { startedAt: "f64" });
const schema = defineSchema({ state: Song });
const BEAT_MS = 500;

const room = await connect("https://rooms.irt.io/my-game/stage", { schema });

addEventListener("keydown", () => {
  const now = room.serverTime();
  // Only before connect() resolves
  if (now === undefined) return;
  const sinceBeat = (now - room.state.startedAt) % BEAT_MS;
  const off = Math.min(sinceBeat, BEAT_MS - sinceBeat);
  console.log(off < 40 ? "perfect" : off < 100 ? "good" : "miss");
});
```

## See also

- [`RoomClient.serverTick()`](/docs/client/room-client/servertick)
- [`RoomClient.rtt`](/docs/client/room-client/rtt)
- [`Room.now()`](/docs/room/room/now), for the room's side
