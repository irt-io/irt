---
title: "Presence: get() method"
description: The get() method of the Presence interface returns a player's presence entry.
section: Room API
order: 1
api: Room API
interface: Presence
kind: method
since: "5.0"
---

The **`get()`** method of the [`Presence`](/docs/room/presence) interface returns a player's presence entry.

## Syntax

```ts nocheck
get(player)
```

### Parameters

`player`
: The player ID.

### Return value

The player's [`PresenceEntry`](/docs/room/presence-entry), or `undefined` when the player has none.

### Exceptions

None.

## Description

A player's entry exists from before [`onJoin()`](/docs/room/room-definition/onjoin) runs for its first connection until its presence ends, so it's there in [`onLeave()`](/docs/room/room-definition/onleave), and in [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) until the hook first awaits. While the player has no open connection, `connected` is `false`.

## Examples

### Saying goodbye by name

`onPlayerLeave()` runs once a player's presence ends, with the entry still there until the hook first awaits, so it can read the player's name.

```ts
// goodbye.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onPlayerLeave(player, { room }) {
    const name = room.presence.get(player)?.name || "A player";
    room.broadcast({ type: "left", text: `${name} left the table` });
  },
});
```

## See also

- [`Presence.set()`](/docs/room/presence/set)
- [`PresenceEntry`](/docs/room/presence-entry)
