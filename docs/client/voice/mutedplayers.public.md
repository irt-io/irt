---
title: "Voice: mutedPlayers property"
description: The mutedPlayers read-only property of the Voice interface is the set of other players on the voice server sending no audio.
section: Client API
order: 1
api: Client API
interface: Voice
kind: property
since: "5.0"
runtimes: [Browsers]
---

The **`mutedPlayers`** read-only property of the [`Voice`](/docs/client/voice) interface is the set of the other players on the voice server sending no audio: muted with `setMuted()`, or with no microphone on.

## Value

A `ReadonlySet<string>` of player IDs, which doesn't include this player. It's empty while voice is down.

## Description

A player who isn't on the voice server is in neither `mutedPlayers` nor [`speaking`](/docs/client/voice/speaking). This player's own mute is `voice.muted`. The `mutedPlayers` event, a `CustomEvent`, fires with the new set in its `detail` each time it changes.

## Examples

### Showing a muted icon

A scoreboard row shows a muted icon for a player on voice who isn't sending audio.

```ts
// muted-icon.ts
import type { Voice } from "@irtio/client/voice";

export function voiceIcon(voice: Voice, player: string): string {
  if (!voice.participants.has(player)) return "";
  if (voice.mutedPlayers.has(player)) return "muted";
  return voice.speaking.has(player) ? "speaking" : "listening";
}
```

## See also

- [`Voice.participants`](/docs/client/voice/participants)
- [`Voice.speaking`](/docs/client/voice/speaking)
- [Proximity voice](/docs/room/guides/voice#client)
