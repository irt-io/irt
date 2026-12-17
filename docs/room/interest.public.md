---
title: Interest
description: The Interest interface of the Room API decides which entities each connection sees, by the keys they share.
section: Room API
order: 1
api: Room API
interface: Interest
kind: interface
since: "5.0"
---

The **`Interest`** interface of the [Room API](/docs/room) decides which entities each connection sees: a connection sees an entity when they share an interest key. A room definition's [`interest`](/docs/room/room-definition/interest) is one; without it, every connection sees every entity.

Every function takes what it's asked about first and a [`HookContext`](/docs/room/hook-context) last, as hooks do, so a rule reads the room from `context.room`. [`grid()`](/docs/room/grid) and [`combine()`](/docs/room/combine) make the functions for you.

## Instance properties

`Interest.limit` Optional
: An object `{ max, priority(connection, entity, context) }` that caps each connection's view at the `max` entities with the highest priority. A visible entity stays until it ranks below `max` plus 10%, so entities near the cut don't enter and leave every tick.

## Instance methods

`Interest.keysOf(entity, context)`
: Returns the keys, strings or numbers, of an entity. The room calls it at the end of each tick for entities that changed. In place of one function, `keysOf` can be an object of functions by entity kind name, each given entities of its kind with their fields typed and called with `this` undefined. An entity of a kind it leaves out has no keys, so only its owner's connections see it, and one with no owner is seen by no connection. [`combine()`](/docs/room/combine) takes parts with one function.

`Interest.subscriptionsOf(connection, context)`
: Returns the keys a connection subscribes to. The room calls it for every connection each tick.

`Interest.sees(connection, entity, context)` Optional
: Narrows what a connection sees: an entity that shares a key with it is seen only while this returns `true`. It runs each tick for every such pair, before `limit`.

## Description

An entity that newly shares a key with a connection enters its view with all its fields; one that no longer shares any leaves it. A connection subscribes to at most `MAX_KEYS` (4096) keys and sees at most `MAX_VISIBLE` (16,384) entities; past either, the room logs an error and leaves the rest out. An error thrown in an interest function stops the room.

Room code reads the views an interest gives with [`room.sees()`](/docs/room/room/sees), and sends a message only to the connections that see an entity with [`room.broadcast()`](/docs/room/room/broadcast)'s `seeing` option. `room.sees()` is the result of the view, after `Interest.sees()`, `limit` and the cap; `Interest.sees()` is the filter the room calls while it works the view out.

## Examples

### Showing each team its own units, nearest first

Each player sees their team's units, keyed by the team in their token's `meta`, and at most the 200 nearest of them.

```ts
// fog.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Unit = entity("unit", { team: "string", x: "f32", y: "f32" });
const teamOf = (meta: unknown) => (meta as { team?: string } | null)?.team ?? "neutral";

export default defineRoom({
  schema: defineSchema({ entities: [Unit] }),
  interest: {
    keysOf: (e) => [`team:${e.team as string}`],
    subscriptionsOf: (connection) => [`team:${teamOf(connection.meta)}`],
    limit: {
      max: 200,
      priority: (connection, e) => -Math.hypot((e.x as number) - (connection.data.x ?? 0), (e.y as number) - (connection.data.y ?? 0)),
    },
  },
});
```

## See also

- [`grid()`](/docs/room/grid)
- [`combine()`](/docs/room/combine)
- [`Room.sees()`](/docs/room/room/sees), for what a connection was shown
- [Interest](/docs/room/guides/state-sync#interest), in the state sync guide
