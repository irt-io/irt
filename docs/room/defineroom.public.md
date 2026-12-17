---
title: "defineRoom() function"
description: The defineRoom() function checks a room definition and returns it, as a room module's default export.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`defineRoom()`** function checks a [room definition](/docs/room/room-definition) and returns it. A room module's default export is its result.

## Syntax

```ts nocheck
defineRoom(definition)
```

### Parameters

`definition`
: A [`RoomDefinition`](/docs/room/room-definition): the room's schema, tick rate, stepper, interest and other settings, and its hooks.

### Return value

The same definition, typed without its entity kinds, which only type its `writes` handlers.

### Exceptions

`RangeError`
: Thrown if `tickRate` isn't an integer from 1 to 120, if `sleep.after` isn't a positive number of milliseconds or if `privateRetention` isn't a positive number of milliseconds or `"forever"`.

`Error`
: Thrown if a room without a `tickRate` has `onTick()`, a `stepper`, a `history` or a bot behaviour with a `tick()` hook; if a `history` is of a kind that isn't one of the schema's entity kinds; or if a `writes` key isn't the private kind or an entity kind with writable fields; if a name in `interest.keysOf`'s object isn't an entity kind or is a hidden kind; or if a name in `audiences.keysOf`'s object isn't an entity kind or is a kind without restricted fields.

`TypeError`
: Thrown if `interest.keysOf` or `audiences.keysOf` is `null` or an array, or if a value in either's object is neither a function nor `undefined`.

The types reject most of these too.

## Examples

### Taking turns without ticks

A game of checkers changes only when a player moves, so the room has no `tickRate`, and each change goes out once the hook that made it yields.

```ts
// checkers.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Game = entity("game", { turn: "string", moves: "u16" });

export default defineRoom({
  schema: defineSchema({ state: Game }),
  onJoin(connection, { room }) {
    if (room.state.turn === "") room.state.turn = connection.player;
  },
  onMessage(_message, { room, connection }) {
    if (room.state.turn === connection.player) room.state.moves++;
  },
});
```

## See also

- [`RoomDefinition`](/docs/room/room-definition)
- [`defineSchema()`](/docs/room/defineschema)
- [With or without ticks](/docs/room/one-page#with-or-without-ticks)
