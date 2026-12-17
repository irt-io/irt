---
title: "RoomDefinition: voice property"
description: The voice property of a room definition turns on voice chat and decides who each connection hears.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`voice`** property of a [room definition](/docs/room/room-definition) turns on voice chat: the room tells each connection who it hears and who hears it, and `@irtio/client/voice` plays what the room allows.

## Value

An object. `voice: {}` turns voice on with the defaults. The object can have any of these properties:

`everyone`
: A boolean. If `true`, every listener hears every other player connected to the room, as on a call. Defaults to `false`.

`maxSpeakers`
: The most speakers each listener hears, at most 256. Defaults to 8, or 256 with `everyone` or `audible`. The project's `voice.maxSpeakers` setting is a ceiling: the room gets the smaller of the two.

`owner(entity)`
: Returns the player ID an entity speaks for, or `undefined`. Defaults to the entity's owner, else its `owner` string field.

`audible(listener, context)`
: Returns the player IDs `listener`, a [`Connection`](/docs/room/connection), hears, replacing the default rule and `everyone`; `context` is a [`HookContext`](/docs/room/hook-context), with `room`. The listener's own ID is dropped.

## Description

The project needs its `voice` setting turned on as well. By default a listener hears the players whose entities it can see under the room's [`interest`](/docs/room/room-definition/interest), ranked by the interest limit's `priority` and capped at `maxSpeakers`. `everyone: true` puts the whole room on one call instead, and `audible()` replaces either rule, for teams or radio channels.

With each state update the room works out every connection's speakers and listeners, and sends them when they change, at most 4 times a second. Bots, and players the room muted with [`room.muteVoice()`](/docs/room/room/mutevoice), are left out of every listener's speakers. Voice doesn't need a [`tickRate`](/docs/room/room-definition/tickrate).

## Examples

### Putting the whole room on one call

Every player hears every other player in the room, wherever they are.

```ts
// party.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  voice: { everyone: true },
});
```

### Hearing only your own team

Each player hears only their own team, wherever they are.

```ts
// radio.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection) {
    connection.data.team = (connection.meta as { team?: string } | null)?.team ?? "red";
  },
  voice: {
    audible: (listener, { room }) =>
      [...room.connections.values()].filter((c) => c.data.team === listener.data.team).map((c) => c.player),
  },
});
```

## See also

- [`Room.muteVoice()`](/docs/room/room/mutevoice), for leaving a player out of every listener's speakers
- [Voice chat](/docs/room/guides/voice)
