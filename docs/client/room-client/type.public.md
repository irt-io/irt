---
title: "RoomClient: type property"
description: The type read-only property of the RoomClient interface is the room type the client expects.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`type`** read-only property of the [`RoomClient`](/docs/client/room-client) interface is the [room type](/docs/guides/concepts#rooms) the client expects the room to be of.

## Value

A string: the `type` passed to [`connect()`](/docs/client/connect) or the constructor, or `"default"` when it was left out. For a client given `schemas`, the room's type once the room's first reply names it, which is before `connect()` resolves; until then, the type a room created by connecting gets.

## Description

The client sends its type when it connects. A room of another type, or a type the live build doesn't have, closes the connection with 4015, whose reason names the room's type; reloading doesn't fix it. A connection that creates its room creates it of this type.

A client from a [`handoff` event](/docs/client/room-client/handoff-event) has the type of the room it moved to.

With `schemas`, checking `type` narrows the client to the one typed for that type's schema, as [Joining a room of any type](/docs/client/connect#joining-a-room-of-any-type) shows.

## Examples

### Connecting to a room of another type

A match room is of the type `match`, so the client connecting to it by URL passes the type. The lobby is of the type `default`.

```ts
// match-type.ts
import { connect } from "@irtio/client";

const lobby = await connect("https://rooms.irt.io/my-game/lobby");
console.log(lobby.type); // "default"
const match = await connect("https://rooms.irt.io/my-game/match-17", { type: "match" });
console.log(match.type); // "match"
```

## See also

- [`connect()`](/docs/client/connect)
- [`RoomClient.schema`](/docs/client/room-client/schema)
- [Lobbies and parties](/docs/room/guides/lobbies)
