---
title: "Voice: participants property"
description: The participants read-only property of the Voice interface is the set of other players on the voice server.
section: Client API
order: 1
api: Client API
interface: Voice
kind: property
since: "5.0"
runtimes: [Browsers]
---

The **`participants`** read-only property of the [`Voice`](/docs/client/voice) interface is the set of the other players on the voice server, whether or not the room has this player hear them.

## Value

A `ReadonlySet<string>` of player IDs, which doesn't include this player. It's empty while voice is down.

## Description

`participants` is everyone a voice chat list should show. A player in the room who hasn't joined voice, or whose voice dropped, isn't in it. The [`participants` event](/docs/client/voice/participants-event) fires with the new set each time a player joins or leaves voice.

Who this player hears is the room's decision, in [`RoomClient.peers`](/docs/client/room-client/peers), so a participant may be one this player doesn't hear.

## Examples

### Marking who is on voice

A lobby list marks each player in the room who is on voice.

```ts
// on-voice.ts
import type { RoomClient } from "@irtio/client";
import type { Voice } from "@irtio/client/voice";

export function voiceList(room: RoomClient, voice: Voice): string[] {
  return [...room.presence].map((p) => (voice.participants.has(p.player) || p.player === room.player ? `${p.name} (voice)` : p.name));
}
```

This player isn't in `participants`, so the list checks it separately.

## See also

- [`participants` event](/docs/client/voice/participants-event)
- [`Voice.speaking`](/docs/client/voice/speaking)
- [`Voice.mutedPlayers`](/docs/client/voice/mutedplayers)
- [Proximity voice](/docs/room/guides/voice#client)
