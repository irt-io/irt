---
title: "RoomDefinition: seesPresence() hook"
description: The seesPresence() hook of a room definition decides whether a connection sees another player's presence entry.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`seesPresence()`** hook of a [room definition](/docs/room/room-definition) decides whether a connection sees another player's [presence entry](/docs/room/presence-entry), such as to hide players it blocked. Without it, every connection sees every player's presence.

## Syntax

```ts nocheck
defineRoom({
  seesPresence(viewer, entry, { room }) {},
});
```

### Parameters

`viewer`
: The [`Connection`](/docs/room/connection) that would see the entry.

`entry`
: The [`PresenceEntry`](/docs/room/presence-entry) of another player.

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room), and `env` and `signal`.

### Return value

`true` if `viewer` sees `entry`, else `false`.

### Exceptions

If `seesPresence()` throws, the room stops and its connections close with close code 4007, as for an error in interest.

## Description

The room calls `seesPresence()` at each state update, for each connection and each other player's entry, so keep it cheap. A player always sees its own entry, and `seesPresence()` isn't called for it. A viewer sees another player's entry only while `seesPresence()` returns `true`.

Presence doesn't follow [`interest`](/docs/room/room-definition/interest): without `seesPresence()`, every connection sees every entry, whatever `interest` says. An entry a connection sees counts toward the 16,384 entities it sees.

## Examples

### Hiding blocked players

A player sends a `block` message, and from then on doesn't see the blocked player's presence entry.

```ts
// blocking.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection) {
    connection.data.blocked = new Set<string>();
  },
  onMessage(message, { connection }) {
    const m = message as { type?: string; player?: unknown };
    if (m.type === "block" && typeof m.player === "string") connection.data.blocked.add(m.player);
  },
  seesPresence(viewer, entry) {
    return !viewer.data.blocked?.has(entry.player);
  },
});
```

## See also

- [`PresenceEntry`](/docs/room/presence-entry)
- [Presence](/docs/room/guides/presence)
