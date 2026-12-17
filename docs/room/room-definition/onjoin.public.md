---
title: "RoomDefinition: onJoin() hook"
description: The onJoin() hook of a room definition runs when a connection opens, including each reconnect.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onJoin()`** hook of a room definition runs when a connection opens, including each reconnect.

## Syntax

```ts nocheck
defineRoom({
  onJoin(connection, { room }) {},
});
```

### Parameters

`connection`
: The [`Connection`](/docs/room/connection) that opened.

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room) the connection joined, and `env` and `signal`.

### Return value

None, or a `Promise`. A joining connection gets the full state as soon as `onJoin()` has run, or once the promise it returned settles.

### Exceptions

If `onJoin()` throws, or its promise rejects, that connection closes with close code 4006. The room keeps running.

Throw a [`CallRejected`](/docs/room/call-rejected) to turn a player away as an expected outcome: the close event's `reason` is its message, cut to 123 bytes, and the room doesn't log it. Any other error closes the connection with an empty reason and is logged at error level with its stack.

## Description

A joining connection doesn't wait for a tick, so join time is the round trip plus `onJoin()`, whatever the tick rate.

> [!WARNING]
> After a room host crash, `onJoin()` runs again for every player who reconnects, with no `onLeave()` before it, while their entities from before still exist. A room that creates a player's entity here should reuse the one already there.

## Examples

### Telling the room who arrived

Each player who joins is announced to everyone already there.

```ts
// arrivals.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection, { room }) {
    room.broadcast({ type: "joined", player: connection.player }, { except: connection });
  },
});
```

## See also

- [`RoomDefinition`](/docs/room/room-definition), for when every hook runs and what happens if it throws
- [Presence](/docs/room/guides/presence)
