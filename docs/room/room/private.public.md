---
title: "Room: private() method"
description: The private() method of the Room interface returns a player's private state, by connection or by player ID.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`private()`** method of the [`Room`](/docs/room/room) interface returns a player's private state: the entity of the schema's `private` kind that only that player's connection is sent. It takes a connection or a player ID.

## Syntax

```ts nocheck
private(connection)
private(connection, options)
private(player)
private(player, options)
```

### Parameters

`connection`
: An open connection of the room. Returns its player's private state, which the player always has: it's created at their first join, and kept while they're connected.

`player`
: A player ID, as `connection.player` gives. The player doesn't have to be connected.

`options` Optional
: An object with this property:

  `create`
  : `true`. Creates the player's private state with the kind's defaults if it has none, as the player's first join would. With a connection it changes nothing, since the connection's player has it already, so code that takes either can pass it.

### Return value

The player's private state, a room entity of the schema's `private` kind. Fields set on it reach the player while they're connected, and are in room state either way.

With a player ID and no `create`, it's `undefined` for a player who has no private state in this room. It creates nothing then, so a mistyped or hostile ID from a message doesn't allocate room state.

### Exceptions

`TypeError`
: Thrown if `player` isn't a string of 1 to 256 characters (`MAX_PLAYER_ID`).

`Error`
: Thrown if `connection`'s player has no private state in the room. An open connection's player always has it.

## Description

Private state is kept by player ID, so a player who reconnects or rejoins gets theirs back. It's created with defaults at the player's first join, and for each bot the room adds. It's dropped once the player has been away for the room's [`privateRetention`](/docs/room/room-definition/privateretention) of wall-clock time, hibernated time included, checked on wake and every 30 seconds, and a player connected when the room [slept](/docs/room/guides/hibernation#sleeping-rooms) counts as connected while it sleeps; `privateRetention` defaults to `PRIVATE_RETENTION`, 24 hours, and `"forever"` keeps it as long as the room.

With a player ID it works whether or not the player is connected: give an item to a teammate who's away, credit loot to a player who dropped or grant one from [`fetch()`](/docs/room/room-definition/fetch). With `{ create: true }`, a backend can grant an item before the player ever joins; the state's retention counts from that moment until the player connects.

> [!WARNING]
> Only create private state for player IDs you trust. With `privateRetention: "forever"`, state created for an ID that never joins is never dropped.

## Examples

### Giving coins to another player

A call moves coins from the caller's private state to another player's, whether or not that player is connected.

```ts
// give.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";

const Bag = entity("bag", { coins: "u32" });
const schema = defineSchema({
  private: Bag,
  calls: defineCalls({ give: call({ to: "string", coins: "u32" }).returns<number>() }),
});

export default defineRoom({
  schema,
  calls: {
    give({ to, coins }, { room, connection }) {
      const mine = room.private(connection);
      const theirs = room.private(to);
      if (!theirs) throw new CallRejected("that player hasn't been in this room");
      if (mine.coins < coins) throw new CallRejected("not enough coins");
      mine.coins -= coins;
      theirs.coins += coins;
      return mine.coins;
    },
  },
});
```

### Granting an item from a backend

A backend's server API request grants a starter kit to a player who may not have joined yet.

```ts
// grant.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Kit = entity("kit", { potions: "u16" });
const schema = defineSchema({ private: Kit });

export default defineRoom({
  schema,
  async fetch(request, { room }) {
    const { player } = (await request.json()) as { player: string };
    room.private(player, { create: true }).potions += 3;
    return new Response(null, { status: 204 });
  },
});
```

## See also

- [`Room.privatePlayers()`](/docs/room/room/privateplayers)
- [State sync and interest](/docs/room/guides/state-sync), for what private state is and who sees it
- [Hidden entities](/docs/room/guides/state-sync#hidden-entities), for state no player sees, such as a deck
- [Room state](/docs/room/guides/room-state)
