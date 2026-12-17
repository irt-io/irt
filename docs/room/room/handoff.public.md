---
title: "Room: handoff() method"
description: The handoff() method of the Room interface moves people connected to the room into another room, which the router creates, quick joins or finds by its ID for them, with data for each person.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`handoff()`** method of the [`Room`](/docs/room/room) interface moves people connected to the room into another room: a new private room of a type, with `quickJoin` a public room of it, or with `room` the room of that ID. The router holds a seat there for each person and tells their clients, which connect to it by themselves. Each person can take `data` with them, which the next room reads on their connection.

## Syntax

```ts nocheck
handoff(options)
```

### Parameters

`options`
: An object with these properties:

  `players`
  : The people to move: an iterable of player IDs or objects with a `player` property, such as presence entries, each connected to this room. A person named twice moves once. An object can also have:

    `data` Optional
    : Any value that serializes as JSON in at most 4,096 bytes (`MAX_HANDOFF_DATA`), such as where the person stands or what they carry. The next room reads it in [`connection.handoff`](/docs/room/connection/handoff). Defaults to none.

  `to`
  : Where they go, an object with these properties:

    `type`
    : A room type of the live build, such as `"match"`. Optional with `room`: the room is then of whatever type it is.

    `quickJoin` Optional
    : A boolean. If `true`, they join a public room of `type` whose `meta` matches `to.meta`, with space for all of them. Defaults to `false`: a new private room.

    `meta` Optional
    : An object. The new room's `meta`, or with `quickJoin` the `meta` the room joined must match.

    `room` Optional
    : A room ID, 1 to 64 characters of `A`–`Z`, `a`–`z`, `0`–`9`, `_` and `-`. They join the room of that ID as it is, running, asleep or hibernated, which must be of `type` when it's given and have a free seat for each of them. If it doesn't exist, the router creates it as connecting to the ID would: a private room of `type`, with no `meta`, whether or not the project lets clients create rooms. Can't be given with `quickJoin` or `meta`.

    `create` Optional
    : A boolean, only with `room`. If `false`, a room that doesn't exist isn't created, and the handoff fails with `missing`. Defaults to `true`, but a room is only ever created of a `type` the handoff gives, so without `type` a missing room fails the same way. `true` without `type` is an error.

  `stay` Optional
  : A boolean. If `true`, the people stay connected to this room too. Defaults to `false`: their clients leave this room once they're in the new one.

### Return value

A `Promise` that resolves to `{ room, type }`, the ID and type of the room they're going to, once the router has told the people's clients.

### Exceptions

The promise rejects, and nobody moves:

`TypeError`
: Rejects with this if `to.type` isn't a room type name, or is missing without `to.room`, `to.meta` isn't an object, `to.room` isn't a room ID or comes with `quickJoin` or `meta`, `to.create` isn't a boolean, comes without `to.room`, or is `true` without `to.type`, a person's `data` doesn't serialize as JSON, or `players` names a bot. A handoff moves people; only a lobby brings bots.

`Error`
: Rejects with this if `players` names a player who isn't connected to the room.

`RangeError`
: Rejects with this if `players` names nobody, or a person's `data` is over 4,096 bytes of JSON.

[`HandoffFailed`](/docs/room/handoff-failed)
: Rejects with this if the router couldn't make the handoff. Its `reason` is one of:

  `players`
  : None of the people was still connected.

  `limit`
  : One of these: the project is at `limits.maxRooms`; the handoff would create or wake a room, and a person in it was already handed off that way 3 times in the last minute; such handoffs moved people from one client address 30 times in the last minute; or the handoff goes into a room that's already active, by quick join or by `to.room`, and a person in it was already handed into active rooms 60 times in the last minute. The people over any of these are in its `players`, so a retry can leave them out. The two kinds count apart, and the 60 doesn't count by address. A room still waking from a hibernation counts as one the handoff wakes, as it isn't active yet. A handoff that fails with `missing` counts as one that creates a room, and one that fails with `full` counts too; one refused for any other reason counts nothing.

  `spending`
  : The project is over its spending limit.

  `unavailable`
  : The room couldn't be made, another region holds the room `to.room` names, or the router didn't answer within 15 seconds.

  `invalid`
  : The router refused the request, as for a `to.type` that isn't a room type of the live build, a `to.room` that names a room of another type or this room itself, or people who with their presence names, statuses and data are over 64 KB of JSON. Move fewer people at once.

  `missing`
  : The room `to.room` names doesn't exist, and the handoff has no `to.type` to create it with, or has `create: false`.

  `full`
  : The room `to.room` names has too few free seats for the people moved. Its connections, and the seats held for people handed off or quick joining into it, count. A person who already holds a seat there, or is connected to it, needs no new one.

## Description

The new private room the handoff created has [`room.from`](/docs/room/room/from) set before [`onCreate()`](/docs/room/room-definition/oncreate) and after every wake: the room the people came from, and their names and statuses there. It's `null` in a room a quick join or `to.room` reached, even one the handoff created.

Whichever room they go to, each person's connection there has [`connection.handoff`](/docs/room/connection/handoff) in [`onJoin()`](/docs/room/room-definition/onjoin): the ID of this room and the `data` it gave them. Only the router passes it on, so a client can't forge or change it. The connection their seat lets in has it, for 10 seconds after the handoff; a reconnect after that one doesn't, so keep what the next room needs in its own state.

A seat held in a room that `to.room` names counts against the room's connections until the person's client connects, or for 10 seconds. If the room still fills before a person's client gets there, by connections the router hadn't heard of yet, the client is turned away and stays connected to this room, and its `handoff` event has the error.

`to.room`, `to.create` and `data` need `@irtio/room` 5.6 or later, in the room that hands off and under `irt dev`.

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

### Walking into the next zone

A town hands a player who reaches its gate to the forest, a room every player shares, with where they left and what they carry. The forest starts them there.

```ts
// gate.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    if (message !== "east-gate") return;
    const data = { x: 0, y: 12, gold: connection.data.gold ?? 0 };
    await room.handoff({ players: [{ player: connection.player, data }], to: { type: "zone", room: "forest" } });
  },
});
```

## See also

- [`HandoffFailed`](/docs/room/handoff-failed)
- [`Connection.handoff`](/docs/room/connection/handoff)
- [From your own room code](/docs/room/guides/lobbies#from-your-own-room-code) and [A world of zones](/docs/room/guides/lobbies#a-world-of-zones), in the lobbies guide
