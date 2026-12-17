---
title: "joinVoice() function"
description: The joinVoice() function of @irtio/client/voice joins a room connection's voice and returns a Voice.
section: Client API
order: 1
api: Client API
kind: function
since: "5.0"
runtimes: [Browsers]
---

The **`joinVoice()`** function starts voice for a room connection: it joins the voice server with the router's token, plays the speakers the room picks for this player and returns a [`Voice`](/docs/client/voice). It's exported by `@irtio/client/voice`.

## Syntax

```ts nocheck
joinVoice(room)
joinVoice(room, options)
```

### Parameters

`room`
: A [`RoomClient`](/docs/client/room-client): the connection whose voice to join.

`options` Optional
: An object with any of these properties:

  `position`
  : A function called with a player ID that returns where that player is, as an object with numbers `x`, `y` and optionally `z`, or `undefined`, which makes that speaker silent. Without it, every speaker plays at full volume, unpanned, as on a call, and `spatial` and `range` do nothing.

  `spatial`
  : A boolean. If `true`, speakers are panned in 3D as well as attenuated by distance. Defaults to `false`.

  `range`
  : A number: the distance at which a speaker falls silent, in the units `position` returns. Volume falls linearly from 1 at distance 0. Defaults to 20.

### Return value

A [`Voice`](/docs/client/voice).

### Exceptions

None.

## Description

The voice follows the room connection: it leaves the voice server when the connection drops, joins again with the new token after the reconnect, and ends when the connection closes for good. It doesn't turn the microphone on: call `enableMic()` from a click, since browsers grant the microphone only from a user gesture.

Speakers play through Web Audio, each with its volume on a gain node, since iOS ignores a media element's volume. The graph plays through one `<audio>` element, since Chrome's echo cancellation ignores audio played straight from Web Audio. Where the browser blocks audio until the player clicks, taps or presses a key, voice plays from that gesture on, and [`Voice.canPlayAudio`](/docs/client/voice#playback) is `false` until then.

Without the project's `voice` setting, the router sends no token and `joinVoice()` does nothing. The room decides who hears whom, and [`RoomClient.peers`](/docs/client/room-client/peers) holds that decision whether or not the client joins voice.

`@irtio/client/voice` is a separate entry, and it loads `livekit-client`, about 570 KB minified. Import it dynamically once the game has connected or the player opts in, so it loads in a chunk of its own; see the [Client](/docs/room/guides/voice#client) section of Voice chat.

A page with no build loads it from irt.io: add `"@irtio/client/voice": "https://irt.io/client/5/voice.js"` to the page's import map, next to `"@irtio/client"`. See [Loading from irt.io](/docs/client/one-page#loading-from-irtio).

## Examples

### Hearing nearby players in a plaza

Each player hears the others by distance, placed at their avatars, and turns the microphone on with a button.

```ts
// plaza.ts
import { connect, defineSchema, entity } from "@irtio/client";
import { joinVoice } from "@irtio/client/voice";

const Avatar = entity("avatar", { owner: "string", x: "f32", y: "f32" });
const schema = defineSchema({ entities: [Avatar] });

const room = await connect("https://rooms.irt.io/my-game/plaza", { schema });
const voice = joinVoice(room, {
  position(player) {
    const avatar = [...room.entities.all(Avatar)].find((a) => a.owner === player);
    return avatar && { x: avatar.x, y: avatar.y };
  },
  range: 30,
});

document.querySelector("#talk")?.addEventListener("click", () => {
  voice.enableMic().catch((e: Error) => console.error(`microphone: ${e.message}`));
});
```

## See also

- [`Voice`](/docs/client/voice)
- [`RoomClient.peers`](/docs/client/room-client/peers), for who the room has this player hear
- [Voice chat](/docs/room/guides/voice)
