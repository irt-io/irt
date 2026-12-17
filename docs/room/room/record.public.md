---
title: "Room: record() method"
description: The record() method of the Room interface starts recording a replay of the room and returns the replay's ID.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`record()`** method of the [`Room`](/docs/room/room) interface starts recording a replay of the room from its next tick, or its next state update in a room without ticks, and returns the replay's ID.

A replay holds what a connection that sees everything would see: the shared state, every entity and presence, whatever interest would hide. [`room.recording`](/docs/room/room/recording) is the ID being recorded, or `undefined`.

## Syntax

```ts nocheck
record()
record(options)
```

### Parameters

`options` Optional
: An object with any of these properties:

  `id`
  : The replay's ID, such as a match ID: 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`. A random one by default. A room uses an ID once: recording under an ID it has recorded under before keeps nothing, and the project's logs say so.

  `private`
  : A boolean. If `true`, each player's private state is recorded too. Defaults to `false`, since whoever can watch a replay sees everything in it, such as every player's hand of cards.

  `messages`
  : A boolean. If `true`, the messages the room sends with [`broadcast()`](/docs/room/room/broadcast) are recorded too, including one sent with `seeing` that reaches any connection. One sent with `seeing` that reaches none isn't, and messages sent with [`send()`](/docs/room/room/send) never are. Defaults to `false`.

### Return value

A string, the replay's ID.

### Exceptions

`Error`
: Thrown if the room is recording already, if it started a recording less than 10 seconds ago (`RECORD_INTERVAL`) or if it has stopped.

`RangeError`
: Thrown if `id` isn't 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`.

## Description

Recording stops with [`stopRecording()`](/docs/room/room/stoprecording), when the room hibernates or stops and when the replay reaches 64 MB (`MAX_REPLAY_BYTES`) or 2 hours (`MAX_REPLAY_MS`). It also stops, with an error in the logs, at a tick that records more than 4 MB (`MAX_REPLAY_CHUNK`).

A recording isn't room state, so a room that always records calls `record()` in [`onWake()`](/docs/room/room-definition/onwake) as well as [`onCreate()`](/docs/room/room-definition/oncreate). After a hibernation, or a crash of its room host, it's a new replay.

A room without a [`tickRate`](/docs/room/room-definition/tickrate) is recorded on a clock of 20 ticks a second, so its replays seek and play the same way.

## Examples

### Recording each match under its own ID

An arena records each round as its own replay, named after the room and the round.

```ts
// arena.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 30,
  data: () => ({ round: 0 }),
  onMessage(message, { room }) {
    if (message !== "start-round" || room.recording) return;
    room.data.round += 1;
    room.record({ id: `${room.id}-round-${room.data.round}`, messages: true });
  },
});
```

## See also

- [`Room.stopRecording()`](/docs/room/room/stoprecording)
- [`Room.clip()`](/docs/room/room/clip)
- [Replays and clips](/docs/room/guides/replays)
