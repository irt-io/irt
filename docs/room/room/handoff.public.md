---
title: "Room: handoff() method"
description: The handoff() method of the Room interface moves people connected to the room into another room, which the router creates or quick joins for them.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`handoff()`** method of the [`Room`](/docs/room/room) interface moves people connected to the room into another room: a new private room of a type, or with `quickJoin` a public room of it. The router holds a seat there for each person and tells their clients, which connect to it by themselves.

## Syntax

```ts nocheck
handoff(options)
```

### Parameters

`options`
: An object with these properties:

  `players`
  : The people to move: an iterable of player IDs or presence entries, each connected to this room. A person named twice moves once.

  `to`
  : Where they go, an object with these properties:

    `type`
    : A room type of the live build, such as `"match"`.

    `quickJoin` Optional
    : A boolean. If `true`, they join a public room of `type` whose `meta` matches `to.meta`, with space for all of them. Defaults to `false`: a new private room.

    `meta` Optional
    : An object. The new room's `meta`, or with `quickJoin` the `meta` the room joined must match.

  `stay` Optional
  : A boolean. If `true`, the people stay connected to this room too. Defaults to `false`: their clients leave this room once they're in the new one.

### Return value

A `Promise` that resolves to `{ room, type }`, the new room's ID and type, once the router has told the people's clients.

### Exceptions

The promise rejects, and nobody moves:

`TypeError`
: Rejects with this if `to.type` isn't a room type name, `to.meta` isn't an object or `players` names a bot. A handoff moves people; only a lobby brings bots.

`Error`
: Rejects with this if `players` names a player who isn't connected to the room.

`RangeError`
: Rejects with this if `players` names nobody.

[`HandoffFailed`](/docs/room/handoff-failed)
: Rejects with this if the router couldn't make the handoff. Its `reason` is one of:

  `players`
  : None of the people was still connected.

  `limit`
  : The project is at `limits.maxRooms`, or a person in it was handed off 6 times in the last minute, or people from one client address 30 times. Those people are in its `players`, so a retry can leave them out.

  `spending`
  : The project is over its spending limit.

  `unavailable`
  : The room couldn't be made, or the router didn't answer within 15 seconds.

  `invalid`
  : The router refused the request, as for a `to.type` that isn't a room type of the live build.

## Description

The room the handoff created has [`room.from`](/docs/room/room/from) set before [`onCreate()`](/docs/room/room-definition/oncreate) and after every wake: the room the people came from, and their names and statuses there. It's `null` in a room a quick join picked or made.

A call can hand off its own caller and reply with where they're going. Without `stay`, the client waits up to 3 seconds for the replies to its calls in flight before it closes its connection to this room, so the call's reply reaches it.

## Examples

### Sending a party into a public dungeon

A tavern sends everyone in it to a public dungeon together. If the router can't, the tavern tells them why and who is still waiting.

```ts
// tavern.ts
import { defineRoom, HandoffFailed } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room }) {
    if (message !== "enter-dungeon") return;
    const party = [...room.connections.values()].map((c) => c.player);
    try {
      await room.handoff({ players: party, to: { type: "dungeon", quickJoin: true, meta: { depth: 3 } } });
    } catch (e) {
      if (!(e instanceof HandoffFailed)) throw e;
      room.broadcast({ type: "dungeon-full", reason: e.reason, waiting: e.players });
    }
  },
});
```

## See also

- [`HandoffFailed`](/docs/room/handoff-failed)
- [From your own room code](/docs/room/guides/lobbies#from-your-own-room-code), in the lobbies guide
