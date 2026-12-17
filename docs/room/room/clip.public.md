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

The **`clip()`** method of the [`Room`](/docs/room/room) interface keeps the last 1 to 60 seconds of the replay the room is recording as a clip, kept a day after it's made, and returns the clip's ID.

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
  : The clip's ID: 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`. A random one by default. With `share: true`, at most 51 characters, and the clip's ID is this followed by `-` and 12 random characters, so it can't be guessed.

  `share` Optional
  : A boolean. If `true`, the project's players can download the clip with `loadClip()` from `@irtio/client/replay`, with a player or guest token. Defaults to `false`: only the project's API key and the dashboard download it. A shared clip over 8 MB is kept but not shared, and so is one past the 10 shared clips a project on the Hobby plan has at a time; see [Limits](/docs/hosting/limits#replays-and-clips). `clip()` returns either way, and the project's logs say why such a clip wasn't shared, a few seconds later; see [Clips that aren't shared](#clips-that-arent-shared).

### Return value

A string, the clip's ID. For a shared clip with an `id`, it's `id`, `-` and 12 random characters, such as `final-Qm3x_9aLp2Vd`: send this to the players who should have the clip.

### Exceptions

`Error`
: Thrown if the room isn't recording, if it made a clip of this recording less than 10 seconds ago (`CLIP_INTERVAL`), if it has made 20 clips of this recording (`MAX_CLIPS_PER_REPLAY`) or for `share: true` when the recording has private state.

`RangeError`
: Thrown if `seconds` isn't a whole number from 1 to 60, or `id` isn't 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`, or for `share: true` is longer than 51 characters (`MAX_SHARED_CLIP_LABEL`).

`TypeError`
: Thrown if `share` isn't a boolean.

## Description

A clip is the whole room state for its seconds, like the replay it comes from: every entity and presence, kinds and restricted fields that interest or audiences hide from players included, and each player's private state when the recording has `private: true`. Nothing in it is hidden from whoever watches it. A game with secrets, such as cards in hand or units in fog of war, shares a clip once the secret no longer matters, such as after the match.

A clip is deleted a day after it's made, or sooner when the room has made 100 newer clips. Your backend downloads any it wants to keep for longer; see [Downloading](/docs/room/guides/replays#downloading).

To clip from your backend, send the room a server API request and call `clip()` in [`fetch()`](/docs/room/room-definition/fetch), returning the ID.

### Clips that aren't shared

The room decides whether a clip may be shared after `clip()` returns, once the clip is written, so `clip()` can't throw for a clip past a size or plan limit. The clip is kept unshared instead, and both of these say why:

- The project's logs, as `irt logs` prints them, have a line about the room, such as `room race-7 kept clip final-Qm3x_9aLp2Vd but didn't share it: the project already shares 10 clips, the most the Hobby plan shares at once`.
- [`loadClip()`](/docs/client/loadclip) rejects with an `IrtError` of code `403`, whose message ends with the same reason, rather than `404`.

Your room code can't tell from `clip()` whether a clip will be shared. On Hobby, the 10 count shared clips made in the last day, and [deleting one](/docs/http#replays-and-clips) through the HTTP API frees its place, so share only the moments players most want, such as the end of a match.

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
