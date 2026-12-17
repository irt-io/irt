---
title: "Entities: setOwner() method"
description: The setOwner() method of the Entities interface gives an entity to a player, or back to the room.
section: Room API
order: 1
api: Room API
interface: Entities
kind: method
since: "5.0"
---

The **`setOwner()`** method of the [`Entities`](/docs/room/entities) interface gives an entity to a player, or back to the room. The owner may write the fields the entity's kind declares `writable` from their client.

## Syntax

```ts nocheck
setOwner(entity, owner)
```

### Parameters

`entity`
: The [`RoomEntity`](/docs/room/room-entity) to give.

`owner`
: The player ID of the new owner, a non-empty string of at most `MAX_PLAYER_ID` (256) characters, or `undefined` to give the entity back to the room.

### Return value

None (`undefined`).

### Exceptions

`Error`
: Thrown if `entity` isn't a live entity of the room's `entities`, such as one already deleted, or [`room.state`](/docs/room/room/state); or if its kind is hidden and `owner` isn't `undefined`.

`TypeError`
: Thrown if `entity` isn't an entity object, or if `owner` isn't a valid player ID.

## Description

Owners are player IDs, not connections, and the player doesn't need to be connected. Ownership is room state, so it survives reconnects and hibernation. Giving an entity to the player who already owns it does nothing.

The new owner gets the kind's restricted fields right after the change, and the entity is always in its view. The previous owner's writes no longer apply, and unless it shares an audience key with the entity, it's sent the change of owner and then the restricted fields' defaults. The room may still write any field of an entity a player owns.

When the owner's presence ends, the kind's `onOwnerLeave` decides what happens to what the player still owns; see the [When the owner leaves](/docs/room/guides/ownership#when-the-owner-leaves) section of Ownership.

## Examples

### Passing the ball to a teammate

```ts
// pass.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Ball = entity("ball", { x: "f32", y: "f32" }, { writable: ["x", "y"] });

export default defineRoom({
  schema: defineSchema({ state: entity("match", { ball: "u32" }), entities: [Ball] }),
  onCreate({ room }) {
    room.state.ball = room.entities.create(Ball).id;
  },
  onMessage(message, { room, connection }) {
    const to = (message as { passTo?: unknown } | null)?.passTo;
    const ball = room.entities.get(room.state.ball);
    if (typeof to !== "string" || !ball || room.entities.ownerOf(ball) !== connection.player) return;
    if (room.presence.get(to)?.connected) room.entities.setOwner(ball, to);
  },
});
```

## See also

- [`Entities.ownerOf()`](/docs/room/entities/ownerof)
- [`Entities.ownedBy()`](/docs/room/entities/ownedby)
- [Ownership](/docs/room/guides/ownership)
