---
title: Room API
description: The interfaces, functions and hooks room code is written with, one page each.
section: Room API
order: 1
api: Room API
kind: landing
since: "5.0"
---

The **Room API** is what room code uses to run one game instance: it receives players as they connect, exchanges messages with them, keeps state that is synced to every client and decides when the room hibernates. It's exported by `@irtio/room`.

A room module's default export is the result of [`defineRoom()`](/docs/room/defineroom). Each hook of that definition takes what happened first and a [`HookContext`](/docs/room/hook-context) last, whose `room` is the [`Room`](/docs/room/room), the object the rest of the API hangs from.

## Concepts and usage

Room code doesn't open sockets or run a loop. It exports a definition, and the room host calls its hooks: when the room starts, when a connection opens or closes, when a message arrives and on every tick. Inside a hook, the `Room` reaches everyone connected and the room's state.

A room that nobody is connected to hibernates, and the next connection wakes it. Whatever is kept in room state is there again after the wake; see [How rooms hibernate and wake](/docs/room/guides/hibernation).

## Interfaces

[`Room`](/docs/room/room)
: One running room: its connections, its state and the methods that send messages, remove players and schedule work.

[`RoomDefinition`](/docs/room/room-definition)
: What `defineRoom()` takes: the room's schema, tick rate and settings, and the hooks the room host calls.

[`HookContext`](/docs/room/hook-context)
: What every hook gets last: the room, the project's secrets as `env`, and a `signal` that aborts when the room hibernates or stops.

[`Connection`](/docs/room/connection)
: One open connection of a player to the room.

[`Entities`](/docs/room/entities)
: The room's entities, reached as `room.entities`.

[`RoomEntity`](/docs/room/room-entity)
: One entity, with its fields as properties.

[`Presence`](/docs/room/presence)
: Who is in the room, reached as `room.presence`.

[`PresenceEntry`](/docs/room/presence-entry)
: One player's presence: their name, status and whether they're connected.

[`Bots`](/docs/room/bots)
: The bots playing in the room, reached as `room.bots`.

[`Bot`](/docs/room/bot)
: One bot in the room.

[`PlayerData`](/docs/room/player-data)
: One player's data, kept across every room of the project.

[`Collection`](/docs/room/collection)
: A collection of the project's entries, such as levels or saved games.

[`Leaderboard`](/docs/room/leaderboard)
: A collection that ranks players by score, by period.

[`Schema`](/docs/room/schema)
: The room's kinds and calls, shared by the room and its clients.

[`CallDeclaration`](/docs/room/call-declaration)
: One call a schema declares, with its args and reply.

[`Interest`](/docs/room/interest)
: Which entities each connection is sent.

[`Audiences`](/docs/room/audiences)
: Which connections besides an entity's owner are sent its restricted fields.

[`History`](/docs/room/history)
: The fields of one kind a room records each tick, for lag compensation.

## Functions

[`defineRoom()`](/docs/room/defineroom)
: Makes a room definition, a room module's default export.

[`defineSchema()`](/docs/room/defineschema)
: Declares the room's shared and private state, entity kinds, calls and inputs.

[`entity()`](/docs/room/entity)
: Declares an entity kind and its fields.

[`json()`](/docs/room/json)
: Declares a JSON field with a type.

[`string()`](/docs/room/string)
: Declares a string field with a maximum length.

[`defineCalls()`](/docs/room/definecalls)
: Declares the calls clients can make.

[`call()`](/docs/room/call)
: Declares one call and its args.

[`implement()`](/docs/room/implement)
: Types call handlers kept in their own files against the schema.

[`defineStepper()`](/docs/room/definestepper)
: Declares the step the room and client prediction share.

[`defineHistory()`](/docs/room/definehistory)
: Declares the fields of a kind to record for `room.rewind()`.

[`grid()`](/docs/room/grid)
: Interest by position on a grid of cells.

[`combine()`](/docs/room/combine)
: Joins several interest parts into one.

[`cellKey()`](/docs/room/cellkey)
: The interest key of a grid cell.

## Errors

[`CallRejected`](/docs/room/call-rejected)
: Rejects a call as a game rule, without logging an error.

[`DataError`](/docs/room/data-error)
: What player data, collection and leaderboard calls reject with.

[`HandoffFailed`](/docs/room/handoff-failed)
: What `room.handoff()` rejects with when nobody could move.

## Examples

### Relaying messages

This room sends every message it receives to everyone else in the room.

```ts
// relay.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    room.broadcast(message, { except: connection });
  },
});
```

## See also

- [Room API on one page](/docs/room/one-page), the whole of `@irtio/room` on one page, for reading straight through
- [`@irtio/physics`](/docs/room/physics-sdk), the Rapier physics that rooms step and clients predict
- [Client API on one page](/docs/client/one-page), the other end of every connection
- [Room API guides](/docs/room/guides), a guide to each part of the API
- [State sync and interest](/docs/room/guides/state-sync)
- [Calls](/docs/room/guides/calls)
