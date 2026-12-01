---
title: "Room: unmuteVoice() method"
description: The unmuteVoice() method of the Room interface lifts a player's voice mute in this room.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`unmuteVoice()`** method of the [`Room`](/docs/room/room) interface lifts a mute that [`muteVoice()`](/docs/room/room/mutevoice) put on a player, so listeners hear them again.

## Syntax

```ts nocheck
unmuteVoice(player)
```

### Parameters

`player`
: The player ID to unmute.

### Return value

`true` if the player was muted in this room, or `false` if they had no mute, or one that had already expired.

### Exceptions

None.

## Description

When the mute lifts, the player's client turns its microphone back on if it was on, unless the player muted it themselves; see [Muting a player](/docs/room/guides/voice#muting-a-player).

## Examples

### Letting the room's creator unmute

A call lets the player who created the room lift a mute, and rejects anyone else.

```ts
// unmute.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema } from "@irtio/room";

const schema = defineSchema({
  calls: defineCalls({ unmute: call({ player: "string" }).returns<boolean>() }),
});

export default defineRoom({
  schema,
  voice: { audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) },
  calls: {
    unmute({ player }, { room, connection }) {
      if (connection.player !== room.creator) throw new CallRejected("only the room's host can unmute");
      return room.unmuteVoice(player);
    },
  },
});
```

## See also

- [`Room.muteVoice()`](/docs/room/room/mutevoice)
- [`Room.voiceMutes()`](/docs/room/room/voicemutes)
- [Proximity voice](/docs/room/guides/voice)
