---
title: "Room: broadcast() method"
description: The broadcast() method of the Room interface sends a message to every connection in the room, or to those that see an entity.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`broadcast()`** method of the [`Room`](/docs/room/room) interface sends a message to every connection in the room, to every connection but one, or to the connections that see an entity.

## Syntax

```ts nocheck
broadcast(message)
broadcast(message, options)
```

### Parameters

`message`
: The message to send. It may be one of the following types:

  `Uint8Array`
  : Sent as a binary message.

  Any other value
  : Sent as JSON.

`options` Optional
: An object with any of these properties:

  `unreliable`
  : A boolean. If `true`, the message is sent as a WebTransport datagram, or over WebSocket in order with stale ones dropped. Defaults to `false`.

  `except`
  : A connection to leave out, usually the one whose message is being relayed.

  `seeing`
  : An entity from [`room.entities`](/docs/room/room/entities). If given, the message goes only to the connections that [`room.sees()`](/docs/room/room/sees) says see it: those the last state update showed it to. Combines with `except`. Defaults to every connection.

### Return value

None (`undefined`).

### Exceptions

`RangeError`
: Thrown if the message is larger than 64 KB.

`TypeError`
: Thrown if `seeing` isn't an entity, or is the room's shared state, a player's private state or a presence entry.

## Description

A message goes out as soon as `broadcast()` is called. The changes room code
makes to entities and state go out together in the state update at the
end of the tick, or in a room without ticks once the handler yields. A
reliable message therefore reaches each client before the state update
with the changes made in the same tick or handler, so a client that
gets a message about a robot's death still holds the robot's entity as
it was before. An unreliable message sent over WebTransport has no such
order: it can arrive before or after any state update.

With `seeing`, the message goes to the connections whose last state
update showed them the entity, as `interest` and `grid()` worked it out.
That's the view their clients hold when a reliable message arrives, so
an effect played at the entity finds it on every client that gets the
message. The room reads the views the last state update kept, so
`seeing` runs none of the interest's functions. A state update goes out
at the end of the tick, in a room without ticks once the handler
yields, and when a connection joins between ticks. The entity decides
who gets the message as follows:

- An entity created since the last state update is seen by no one, so
  the message reaches no one. Put what a new entity's clients need in
  its fields.
- An entity deleted since the last state update is still seen by the
  connections that saw it, so a message about its end reaches them
  before the state update that removes it.
- An entity of a hidden kind is seen by no one.
- In a room without `interest`, every connection that has had its first
  state update sees every entity that isn't hidden, up to the cap of
  16,384 with presence entries. Past it, an entity the room leaves out
  is seen by no one; see [`room.sees()`](/docs/room/room/sees).

A recorded replay shows every entity, so [`room.record()`](/docs/room/room/record)
with `messages` records a message sent with `seeing` when it reaches at
least one connection, whichever it reaches. A message that reaches no
connection isn't recorded.

## Examples

### Relaying a message to everyone else

A chat room sends each message on to everyone but its sender, with the sender's player ID.

```ts
// chat.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    room.broadcast({ from: connection.player, message }, { except: connection });
  },
});
```

### Playing an explosion where it happens

A barrel that runs out of health explodes. Only the players who can see it get the effect, which their clients play at the barrel before the state update that deletes it.

```ts
// barrels.ts
import { defineRoom, defineSchema, entity, grid, type RoomEntity } from "@irtio/room";

const Tank = entity("tank", { x: "f32", y: "f32" });
const Barrel = entity("barrel", { x: "f32", y: "f32", hp: "u8" });

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Tank, Barrel] }),
  interest: grid({ cellSize: 64, range: 200, dims: "xy", around: (conn) => conn.data.tank }),
  onJoin(connection, { room }) {
    connection.data.tank = room.entities.create(Tank);
  },
  onMessage(message, { room }) {
    const { hit } = message as { hit?: unknown };
    const found = typeof hit === "number" ? room.entities.get(hit) : undefined;
    if (found?.kind !== Barrel) return;
    const barrel = found as RoomEntity<typeof Barrel>;
    barrel.hp = Math.max(0, barrel.hp - 25);
    if (barrel.hp > 0) return;
    room.broadcast({ effect: "explosion", barrel: barrel.id }, { seeing: barrel });
    room.entities.delete(barrel);
  },
});
```

## See also

- [`Room.send()`](/docs/room/room/send)
- [`Room.sees()`](/docs/room/room/sees)
- [State sync and interest](/docs/room/guides/state-sync), for state every client should have rather than a message
