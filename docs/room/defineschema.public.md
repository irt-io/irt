---
title: "defineSchema() function"
description: The defineSchema() function declares a room's schema, its state, entity kinds and calls, once for the room and its clients.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`defineSchema()`** function declares a room's [`Schema`](/docs/room/schema): its shared and private state, its entity kinds and its calls. Declare it once, in a module the room and its clients both import.

## Syntax

```ts nocheck
defineSchema(declaration)
```

### Parameters

`declaration`
: An object with any of these properties:

  `state`
  : The kind of the shared state every connection sees, from [`entity()`](/docs/room/entity). Without one, the room has an empty one.

  `private`
  : The kind of each player's private state, which only that player sees. Without one, the room has an empty one.

  `entities`
  : An array of the entity kinds the room creates.

  `calls`
  : The room's calls, from [`defineCalls()`](/docs/room/definecalls). Without them, the room has none.

  `input`
  : A kind declaring a stepper's input fields, so inputs go as binary in that layout rather than as JSON. It's never created as an entity.

  `events`
  : An array of the kinds a stepper emits as events with `world.emit()`, each field of the event's values. They're never created as entities. The room handles them in its [`events`](/docs/room/room-definition/events) hook.

  `held`
  : An array of names of fields of the `input` kind that other players' clients may assume a player still holds. After each tick, the room sends every client each player's held fields whenever they change, and every client's [prediction](/docs/client/guides/prediction#predicting-other-players) steps other players with that input until the room sends a new one. Fields not listed are at their type's zero value in a held input, so leave out one-shots, such as a jump or a shot, which would repeat on every predicted tick, and anything other players mustn't see. `held` is part of the schema hash. Without it, the room sends no player's input to other clients.

### Return value

A [`Schema`](/docs/room/schema).

### Exceptions

`Error`
: Thrown if `declaration` has a property not listed in [Parameters](#parameters), naming it; an entity kind is declared twice; the `state` kind has writable or restricted fields; the `private` kind has restricted fields; the `state` or `private` kind is hidden; the `input` kind has writable or restricted fields or a `json` field with an initial value; the `state`, `private` or `input` kind has a `key`; `held` is given without an `input` kind; or `held` names a field the `input` kind doesn't have, or names one twice.

## Examples

### Sharing a schema with the client

A poker table's schema goes in its own module, which the room and the client both import.

```ts
// schema.ts
import { call, defineCalls, defineSchema, entity } from "@irtio/room";

export const Table = entity("table", { pot: "u32", dealer: "string" });
export const Hand = entity("hand", { cards: "bytes" });
export const Chip = entity("chip", { owner: "string", x: "f32", y: "f32" }, { writable: ["x", "y"] });

export const schema = defineSchema({
  state: Table,
  private: Hand,
  entities: [Chip],
  calls: defineCalls({ bet: call({ amount: "u32" }).returns<{ pot: number }>() }),
});
```

The room imports the schema and answers the `bet` call it declares.

```ts
// poker.ts
import { defineRoom } from "@irtio/room";
import { schema } from "./schema.js";

export default defineRoom({
  schema,
  calls: {
    bet({ amount }, { room }) {
      room.state.pot += amount;
      return { pot: room.state.pot };
    },
  },
});
```

## See also

- [`Schema`](/docs/room/schema)
- [State sync and interest](/docs/room/guides/state-sync)
- [Client prediction](/docs/client/guides/prediction#predicting-other-players), for what `held` predicts
