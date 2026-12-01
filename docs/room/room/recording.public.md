---
title: "Room: recording property"
description: The recording read-only property of the Room interface is the ID of the replay being recorded, or undefined.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`recording`** read-only property of the [`Room`](/docs/room/room) interface is the ID of the replay the room is recording, or `undefined` when it isn't recording.

## Value

A replay ID, as [`room.record()`](/docs/room/room/record) returned it, or `undefined`.

## Description

`room.record()` sets `recording` at once, though the replay starts at the room's next tick, or its next state update in a room without ticks. It's `undefined` again once recording stops: with [`room.stopRecording()`](/docs/room/room/stoprecording), when the room hibernates or stops and when the replay reaches its size or length limit, 64 MB or 2 hours.

A recording isn't room state. After a wake `recording` is `undefined`, and a room that always records calls `record()` in [`onWake()`](/docs/room/room-definition/onwake) as well as [`onCreate()`](/docs/room/room-definition/oncreate), which makes a new replay.

## Examples

### Clipping a highlight only while recording

[`room.clip()`](/docs/room/room/clip) throws when the room isn't recording, so a highlight checks `recording` first.

```ts
// highlights.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 20,
  onCreate({ room }) {
    room.record({ messages: true });
  },
  onWake(_wake, { room }) {
    room.record({ messages: true });
  },
  onMessage(message, { room }) {
    if (message !== "highlight" || room.recording === undefined) return;
    const clip = room.clip({ seconds: 15 });
    room.broadcast({ type: "clip", replay: room.recording, clip });
  },
});
```

## See also

- [`Room.record()`](/docs/room/room/record)
- [Replays and clips](/docs/room/guides/replays)
