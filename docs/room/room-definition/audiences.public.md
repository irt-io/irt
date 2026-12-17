---
title: "RoomDefinition: audiences property"
description: The audiences property of a room definition decides which connections besides an entity's owner get its restricted fields.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`audiences`** property of a [room definition](/docs/room/room-definition) decides which connections besides an entity's owner get its restricted fields, such as teammates and spectators.

## Value

An [`Audiences`](/docs/room/audiences): an object of two functions that give each entity of a kind with restricted fields its audience keys, from one function or one for each such kind, and each connection the keys it holds. Without `audiences`, only an entity's owner's connections get its restricted fields.

### Exceptions

`TypeError`
: Thrown if `keysOf` is `null` or an array, or if a value in its object is neither a function nor `undefined`, when [`defineRoom()`](/docs/room/defineroom) checks the definition.

`Error`
: Thrown if a name in `keysOf`'s object isn't an entity kind of the room's schema, or is a kind without restricted fields, when [`defineRoom()`](/docs/room/defineroom) checks the definition. When the schema lists its entity kinds, the types reject other names too.

## Description

A connection gets an entity's restricted fields when its player owns the entity or they share an audience key. Each function takes what it's asked about first and a [`HookContext`](/docs/room/hook-context) last, as hooks do: `keysOf(entity, { room })`. A room whose schema has no kind with restricted fields never calls them.

- `keysOf` is one function for every entity, or an object of functions by entity kind name, such as `{ soldier: (soldier) => [...] }`, each given entities of its kind with their fields typed and called with `this` undefined. An entity of a kind the object leaves out has no audience keys, so only its owner's connections get its restricted fields, and for one with no owner no connection does. A function that returns `undefined` stops the room, as a single `keysOf` that does would.
- The room calls `keysOf()` when an entity of a kind with restricted fields is created, restored, changed or given to another owner, so a key that depends on something else, such as a team table in `room.data`, takes effect when the entity next changes.
- It calls `subscriptionsOf()` for every connection with each state update, and before a connection's first one. A room with ticks sends a state update each tick, so a change to what `subscriptionsOf()` reads applies at the next tick.
- A [room without ticks](/docs/room/one-page#with-or-without-ticks) sends a state update only after room code changes room state: entities, `room.state`, private state or presence. In a room with [`interest`](/docs/room/room-definition/interest), the update a join alone sends works out only the joining connection's keys. Keys a connection takes from room state apply in the update that changes it. Keys taken from anything else, such as `connection.data` or `room.data`, apply at the room's next state update, however long that takes; to have them apply at once, keep them in room state, such as a field of the player's entity or private state.
- A connection that gains access gets the restricted fields in the same state update, and one that loses it is sent their defaults.
- A connection that resumes after a reconnect gets every entity of a kind with restricted fields again, with the values its access gives it.
- A connection holds at most 4096 audience keys.

`audiences` decides what a connection gets of the entities it sees; [`interest`](/docs/room/room-definition/interest) decides which entities it sees. A room can give both the same keys, such as a team's.

An error in an audiences function stops the room; see [Hook errors](/docs/room/room-definition#hook-errors).

## Examples

### Sharing a squad's health and orders

Each soldier's health and orders reach its squad and nobody else. A player's squad is in its token's `meta`.

```ts
// squads.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Soldier = entity("soldier", { squad: "string", x: "f32", y: "f32", hp: "u8", orders: "string" }, { restricted: ["hp", "orders"] });
const squadOf = (meta: unknown) => (meta as { squad?: string } | null)?.squad ?? "reserve";

export default defineRoom({
  schema: defineSchema({ entities: [Soldier] }),
  audiences: {
    keysOf: (soldier) => [`squad:${soldier.squad as string}`],
    subscriptionsOf: (connection) => [`squad:${squadOf(connection.meta)}`],
  },
  onJoin(connection, { room }) {
    room.entities.create(Soldier, { squad: squadOf(connection.meta), hp: 100 }, { owner: connection.player });
  },
});
```

Players of other squads see each soldier move, with `hp` at `0` and `orders` at `""`.

### Sharing a scout's report with its side only

Scouts report to their own side, and spies' targets stay with the player who sent the spy. `keysOf` has a function for scouts alone, so `scout.side` is typed and spies get no audience keys.

```ts
// recon.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Scout = entity("scout", { side: "string", report: "string" }, { restricted: ["report"] });
const Spy = entity("spy", { disguise: "string", target: "string" }, { restricted: ["target"] });
const sideOf = (meta: unknown) => (meta as { side?: string } | null)?.side ?? "neutral";

export default defineRoom({
  schema: defineSchema({ entities: [Scout, Spy] }),
  audiences: {
    keysOf: {
      scout: (scout) => [`side:${scout.side}`],
    },
    subscriptionsOf: (connection) => [`side:${sideOf(connection.meta)}`],
  },
});
```

## See also

- [`Audiences`](/docs/room/audiences)
- [`RoomDefinition.interest`](/docs/room/room-definition/interest)
- [Restricted fields](/docs/room/guides/state-sync#restricted-fields)
