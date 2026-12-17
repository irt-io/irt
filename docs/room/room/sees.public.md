---
title: "Room: sees() method"
description: The sees() method of the Room interface says whether the room's last state update to a connection showed it an entity.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.6"
---

The **`sees()`** method of the [`Room`](/docs/room/room) interface says whether the last state update the room sent a connection showed it an entity. It answers from the view [interest](/docs/room/guides/state-sync#interest) worked out for that update, so room code can act only on what a player can see.

## Syntax

```ts nocheck
sees(connection, entity)
```

### Parameters

`connection`
: The connection whose last state update is asked about, such as one from [`room.connections`](/docs/room/room/connections) or a hook's. A connection object the room doesn't hold, because it has closed or is another room's, sees nothing.

`entity`
: An entity from [`room.entities`](/docs/room/room/entities).

### Return value

A boolean: `true` if the last state update sent to `connection` showed it `entity`, and `false` if not.

### Exceptions

`TypeError`
: Thrown if `entity` isn't an entity, or is the room's shared state, a player's private state or a presence entry.

## Description

Each state update works out every connection's view from the room's
`interest`, `grid()` included, and `sees()` reads the view the room kept
from the last one. It runs none of the interest's functions and doesn't
depend on how many entities or connections the room has, so a room that
never calls it pays nothing for it. The answer changes only when the
next state update goes out: at the end of the tick, in a room without
ticks once the handler yields, and when a connection joins between
ticks, which sends a state update then.

So `sees()` gives the following answers:

- An entity created since the last state update isn't seen by anyone
  until the next one sends it.
- An entity deleted since the last state update is still seen by the
  connections that update showed it to, until the next one removes it.
  An entity that moved since then is seen where it was.
- A player always sees the entities it owns, whatever the interest says.
- An entity that shares a key with a connection can still be unseen:
  the interest's `limit` leaves the lowest-ranked out, and the cap of
  16,384 entities a connection sees, presence entries included, leaves
  out the newest, keeping the connection's player's own first.
- An entity of a [hidden](/docs/room/guides/state-sync#hidden-entities)
  kind is never seen.
- A connection sees an entity whether or not it has access to the
  entity's [restricted fields](/docs/room/guides/state-sync#restricted-fields).
- In a room without `interest`, a connection sees every entity the last
  state update held that isn't hidden, up to the cap of 16,384 with
  presence entries. Past it, every connection is left without the same
  entities: the newest, keeping those owned by a player who is present
  first, so a player's entities stay through a dropped connection's
  grace.
- A connection sees nothing before its first state update, which it
  gets after [`onJoin()`](/docs/room/room-definition/onjoin) has run.

`room.sees()` isn't the interest's own `sees` function. That one is a
filter the room calls while it works out a view, to say whether a
connection may see an entity that shares a key with it. `room.sees()`
reads the result: what the view held once the filter, `limit` and the
cap had all applied.

To send a message only to the connections that see an entity, pass it to
[`broadcast()`](/docs/room/room/broadcast) as `seeing` instead of
calling `sees()` for each connection.

## Examples

### Picking up only coins the player can see

Clients pick up a coin by its ID. A client can send any ID, so the room takes only coins its player has been shown.

```ts
// coins.ts
import { defineRoom, defineSchema, entity, grid, type RoomEntity } from "@irtio/room";

const Miner = entity("miner", { x: "f32", y: "f32", gold: "u32" });
const Coin = entity("coin", { x: "f32", y: "f32" });

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Miner, Coin] }),
  interest: grid({ cellSize: 50, range: 100, dims: "xy", around: (conn) => conn.data.miner }),
  onJoin(connection, { room }) {
    connection.data.miner = room.entities.create(Miner);
  },
  onMessage(message, { room, connection }) {
    const { pickup } = message as { pickup?: unknown };
    const coin = typeof pickup === "number" ? room.entities.get(pickup) : undefined;
    if (coin?.kind !== Coin || !room.sees(connection, coin)) return;
    const miner = connection.data.miner as RoomEntity<typeof Miner>;
    miner.gold += 1;
    room.entities.delete(coin);
  },
});
```

A coin out of range or created this tick is refused, since the client hasn't been shown it.

## See also

- [`Room.broadcast()`](/docs/room/room/broadcast), for a message to the connections that see an entity
- [`interest`](/docs/room/interest)
- [State sync and interest](/docs/room/guides/state-sync#interest)
