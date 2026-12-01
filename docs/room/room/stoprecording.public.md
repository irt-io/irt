---
title: "Room: stopRecording() method"
description: The stopRecording() method of the Room interface ends the replay the room is recording.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`stopRecording()`** method of the [`Room`](/docs/room/room) interface ends the replay the room is recording. A room that isn't recording is left as it is.

## Syntax

```ts nocheck
stopRecording()
```

### Parameters

None.

### Return value

None (`undefined`).

### Exceptions

None.

## Description

Afterwards [`room.recording`](/docs/room/room/recording) is `undefined`, and [`clip()`](/docs/room/room/clip) throws until the room records again. The replay is kept for its retention, for your backend to download.

A room starts at most one recording every 10 seconds, so a [`record()`](/docs/room/room/record) right after stopping can throw.

## Examples

### Ending the replay with the match

A race stops recording when the first player finishes, so the replay ends with the winner.

```ts
// race.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 20,
  onCreate({ room }) {
    room.record();
  },
  onMessage(message, { room, connection }) {
    if (message !== "finished") return;
    room.broadcast({ type: "winner", player: connection.player });
    room.stopRecording();
  },
});
```

## See also

- [`Room.record()`](/docs/room/room/record)
- [Replays and clips](/docs/room/guides/replays)
