---
title: "Presence: set() method"
description: The set() method of the Presence interface sets a player's presence name or status.
section: Room API
order: 1
api: Room API
interface: Presence
kind: method
since: "5.0"
---

The **`set()`** method of the [`Presence`](/docs/room/presence) interface sets a player's presence name or status. Every client that sees the entry gets the change in the next state update.

## Syntax

```ts nocheck
set(player, values)
```

### Parameters

`player`
: The player ID.

`values`
: An object with any of these properties, where a property left out keeps its value:

  `name`
  : A string of at most `MAX_PRESENCE_NAME` (64) characters.

  `status`
  : Any value JSON can encode, at most `MAX_PRESENCE_STATUS` (1024) bytes as JSON. `undefined` sets it to `null`.

### Return value

None (`undefined`).

### Exceptions

`Error`
: Thrown if the player has no presence entry.

`TypeError`
: Thrown if `name` isn't a string of at most 64 characters, or `status` can't be encoded as JSON.

`RangeError`
: Thrown if `status` is over 1024 bytes as JSON.

## Description

The name is the room's to set. It starts as the `name` string of the token's `meta`, when there's one of at most 64 characters, and `""` otherwise.

The status is the player's own, which it sets from its client, and no write handler runs for it. The room checks it after the fact and replaces it with `set()`. A status the room sets that differs from what the player wrote reaches the player as a correction.

Setting a value the entry holds already sends nothing.

## Examples

### Letting a player pick a nickname

A player asks for a nickname with a message. The room trims it, refuses names it blocks and sets the rest.

```ts
// nickname.ts
import { defineRoom, MAX_PRESENCE_NAME } from "@irtio/room";

const BLOCKED = ["admin", "moderator"];

export default defineRoom({
  onMessage(message, { room, connection }) {
    const nick = (message as { nick?: unknown } | null)?.nick;
    if (typeof nick !== "string") return;
    const name = nick.trim().slice(0, MAX_PRESENCE_NAME);
    if (name === "" || BLOCKED.includes(name.toLowerCase())) return room.send(connection, { type: "nick-refused" });
    room.presence.set(connection.player, { name });
  },
});
```

## See also

- [`Presence.get()`](/docs/room/presence/get)
- [Status](/docs/room/guides/presence#status)
