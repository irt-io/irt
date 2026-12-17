---
title: Audiences
description: The Audiences interface of the Room API decides which connections besides an entity's owner get its restricted fields, by the keys they share.
section: Room API
order: 1
api: Room API
interface: Audiences
kind: interface
since: "5.0"
---

The **`Audiences`** interface of the [Room API](/docs/room) decides which connections besides an entity's owner get its restricted fields: a connection gets them when it shares an audience key with the entity. A room definition's [`audiences`](/docs/room/room-definition/audiences) is one; without it, only the owner's connections get them.

Every function takes what it's asked about first and a [`HookContext`](/docs/room/hook-context) last, as hooks do, so a rule reads the room from `context.room`.

## Instance methods

`Audiences.keysOf(entity, context)`
: Returns the audience keys, strings or numbers, of an entity of a kind with restricted fields. The room calls it when the entity is created, restored, changed or given to another owner. In place of one function, `keysOf` can be an object of functions by entity kind name, each given entities of its kind with their fields typed and called with `this` undefined. An entity of a kind it leaves out has no audience keys, so only its owner's connections get its restricted fields, and for one with no owner no connection does.

`Audiences.subscriptionsOf(connection, context)`
: Returns the audience keys a connection holds. The room calls it for every connection with each state update, and before a connection's first one. A room with ticks sends a state update each tick; a [room without ticks](/docs/room/one-page#with-or-without-ticks) sends one after room code changes room state.

## Description

A connection has access to an entity when its player owns the entity or they share an audience key. It gets the entity's restricted fields with every state update while it has access; every other connection that sees the entity holds their defaults. All of an entity's restricted fields share its keys, so a connection gets all of them or none.

A connection holds at most `MAX_KEYS` (4096) audience keys; past that, the room logs an error and leaves the rest out. An error thrown in an audiences function stops the room.

## Examples

### Showing spectators every hand

Each player sees the cards in their own hand, and spectators see every hand. A spectator's token carries `{ spectator: true }` as its `meta`.

```ts
// table.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Hand = entity("hand", { seat: "u8", cards: "json" }, { restricted: ["cards"] });
const isSpectator = (meta: unknown) => (meta as { spectator?: boolean } | null)?.spectator === true;

export default defineRoom({
  schema: defineSchema({ entities: [Hand] }),
  audiences: {
    keysOf: () => ["spectators"],
    subscriptionsOf: (connection) => (isSpectator(connection.meta) ? ["spectators"] : []),
  },
  onJoin(connection, { room }) {
    if (isSpectator(connection.meta) || [...room.entities.ownedBy(connection.player, Hand)].length > 0) return;
    room.entities.create(Hand, { seat: [...room.entities.all(Hand)].length, cards: [] }, { owner: connection.player });
  },
});
```

Each hand's owner gets its cards because it owns the hand, so only spectators need a key.

## See also

- [`RoomDefinition.audiences`](/docs/room/room-definition/audiences)
- [`entity()`](/docs/room/entity), for declaring restricted fields
- [`Interest`](/docs/room/interest), for which entities a connection sees
- [Restricted fields](/docs/room/guides/state-sync#restricted-fields), in the state sync guide
