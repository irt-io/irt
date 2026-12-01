---
title: "Room: voiceMutes() method"
description: The voiceMutes() method of the Room interface lists the room's voice mutes that haven't expired.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`voiceMutes()`** method of the [`Room`](/docs/room/room) interface returns the mutes [`muteVoice()`](/docs/room/room/mutevoice) put on players of this room that haven't expired.

## Syntax

```ts nocheck
voiceMutes()
```

### Parameters

None.

### Return value

An array of `RoomMute` objects, one per muted player, each with these properties:

`player`
: The muted player's ID.

`expiresAt`
: When the mute lifts, in wall-clock milliseconds, or `null` for a mute that lasts until [`unmuteVoice()`](/docs/room/room/unmutevoice).

### Exceptions

None.

## Examples

### Telling a joining player who is muted

The client shows a muted icon beside each name the room sends.

```ts
// muted-icons.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  voice: { audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) },
  onJoin(connection, { room }) {
    room.send(connection, { type: "muted", players: room.voiceMutes().map((m) => m.player) });
  },
});
```

## See also

- [`Room.muteVoice()`](/docs/room/room/mutevoice)
- [`Room.unmuteVoice()`](/docs/room/room/unmutevoice)
- [Proximity voice](/docs/room/guides/voice)
