---
title: "json() function"
description: The json() function declares a json field typed with the values it holds, with or without an initial value.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`json()`** function declares a `json` field whose values have a type, for [`entity()`](/docs/room/entity) or [`call()`](/docs/room/call).

## Syntax

```ts nocheck
json<T>(initial)
json<T>()
```

### Parameters

`initial` Optional
: The value every new entity starts with, each with its own copy: JSON of at most 16 KB. It's part of the schema hash. Without it, or with `null`, the field starts as `null`.

### Return value

A field declaration. With an initial value, the field is typed `T`; without one, `T | null`. As a call arg, a `json<T>()` arg is typed `T`.

### Exceptions

None.

## Description

The type isn't checked at runtime. A `json<T>()` declared without an initial value has the same schema hash as a plain `"json"` field.

A value is at most 16 KB serialized, and each change sends the whole value to every connection that sees the entity. Keep a list that grows an item at a time, such as a game log, a chat history or a game's moves, as one entity per item rather than in one `json` field, which would send every earlier item again with each new one. See [State sync and interest](/docs/room/guides/state-sync).

On the client, a json value keeps its object until the value changes, while the entity stays in view and across a reconnect. After a reconnect, when the room sends the field again, a value equal to the one the client held keeps that object, and a value that changed keeps the objects of its unchanged parts. A [replay](/docs/client/replay)'s `seek()` keeps them the same way. So a json value read from a client entity works as a React dependency or a memo key. An entity that leaves the client's view and enters again later is a new object with new json values.

`json()` doesn't check the initial value itself. `entity()` throws a `TypeError` or `RangeError` for an initial value that isn't JSON or is over 16 KB, and `call()` throws for a `json` arg with an initial value, since an arg is always sent.

## Examples

### Keeping a scoreboard every player sees

The match's shared state holds each player's score, starting from an empty object, and the last goal, which is `null` until someone scores.

```ts
// scoreboard.ts
import { defineRoom, defineSchema, entity, json } from "@irtio/room";

const Match = entity("match", { scores: json<Record<string, number>>({}), lastGoal: json<{ by: string; at: number }>() });

export default defineRoom({
  schema: defineSchema({ state: Match }),
  onMessage(message, { room, connection }) {
    if (message !== "goal") return;
    room.state.scores = { ...room.state.scores, [connection.player]: (room.state.scores[connection.player] ?? 0) + 1 };
    room.state.lastGoal = { by: connection.player, at: room.now() };
  },
});
```

## See also

- [`entity()`](/docs/room/entity)
- [`string()`](/docs/room/string)
