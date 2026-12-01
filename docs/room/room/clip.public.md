---
title: "Room: clip() method"
description: The clip() method of the Room interface keeps the last seconds of the room's recording as a clip and returns the clip's ID.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`clip()`** method of the [`Room`](/docs/room/room) interface keeps the last 1 to 60 seconds of the replay the room is recording as a clip, which outlives the replay's retention, and returns the clip's ID.

## Syntax

```ts nocheck
clip(options)
```

### Parameters

`options`
: An object with these properties:

  `seconds`
  : How many of the last seconds of the recording to keep, a whole number from 1 to 60 (`MAX_CLIP_SECONDS`).

  `id` Optional
  : The clip's ID: 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`. A random one by default.

  `share` Optional
  : A boolean. If `true`, the project's players can download the clip with `loadClip()` from `@irtio/client/replay`, with a player or guest token. Defaults to `false`: only the project's API key and the dashboard download it. A shared clip over 8 MB is kept but not shared.

### Return value

A string, the clip's ID.

### Exceptions

`Error`
: Thrown if the room isn't recording, if it made a clip of this recording less than 10 seconds ago (`CLIP_INTERVAL`), if it has made 20 clips of this recording (`MAX_CLIPS_PER_REPLAY`) or for `share: true` when the recording has private state.

`RangeError`
: Thrown if `seconds` isn't a whole number from 1 to 60, or `id` isn't 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`.

`TypeError`
: Thrown if `share` isn't a boolean.

## Description

To clip from your backend, send the room a server API request and call `clip()` in [`fetch()`](/docs/room/room-definition/fetch), returning the ID.

## Examples

### Sharing a comeback with the players

When a team wins a round it was losing by three, the room keeps the last 20 seconds and tells every player where to find them.

```ts
// comeback.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  tickRate: 30,
  data: () => ({ behindBy: 0 }),
  onCreate({ room }) {
    room.record();
  },
  onWake(_wake, { room }) {
    room.record();
  },
  onMessage(message, { room }) {
    const m = message as { type?: string; behindBy?: number };
    if (m.type === "score" && typeof m.behindBy === "number") room.data.behindBy = Math.max(room.data.behindBy, m.behindBy);
    if (m.type !== "round-won" || room.data.behindBy < 3 || !room.recording) return;
    const clip = room.clip({ seconds: 20, share: true });
    room.broadcast({ type: "clip", room: room.id, clip });
    room.data.behindBy = 0;
  },
});
```

## See also

- [`Room.record()`](/docs/room/room/record)
- [Sharing clips with players](/docs/room/guides/replays#sharing-clips-with-players)
- [Replays and clips](/docs/room/guides/replays)
