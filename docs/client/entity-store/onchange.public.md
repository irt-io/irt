---
title: "EntityStore: onChange() method"
description: The onChange() method of the EntityStore interface calls a function when fields of an entity of a kind change, with the names of the fields that changed.
section: Client API
order: 1
api: Client API
interface: EntityStore
kind: method
since: "5.0"
---

The **`onChange()`** method of the [`EntityStore`](/docs/client/entity-store) interface calls a function each time fields of an entity of a kind change, with the names of the fields that changed.

## Syntax

```ts nocheck
onChange(kind, callback)
onChange(kind, callback, options)
```

### Parameters

`kind`
: A kind declared in the client's schema, such as `schema.state` for the shared state.

`callback`
: A function called with these parameters:

  `entity`
  : The [`ClientEntity`](/docs/client/client-entity) that changed, typed as its kind.

  `changed`
  : An array of the names of the fields that changed.

`options` Optional
: An object with this property:

  `signal`
  : An `AbortSignal`. When it aborts, the callback is removed, as `addEventListener()` removes a listener. If it has aborted already, the callback isn't added.

### Return value

A function that removes the callback.

### Exceptions

`Error`
: Thrown if the kind isn't declared in the client's schema.

## Description

The callback runs once the whole state update is applied, for the changes the room sent in it. It doesn't run for an entity's values when it enters; [`onEnter()`](/docs/client/entity-store/onenter) gets those.

The local player's own writes to an entity it owns don't call it: the client's copy changes at once, and the room's echo of the same value changes nothing. When the room overrules a write, the correction calls `onChange()` for the corrected fields, then [`onCorrect()`](/docs/client/entity-store/oncorrect).

The shared state and private state are entities too, so `onChange(schema.state, callback)` follows the shared state.

## Examples

### Redrawing the score when it changes

The shared state holds both teams' scores and the clock. The client redraws the scoreboard only when a score changes.

```ts
// scoreboard.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Match = entity("match", { home: "u8", away: "u8", clock: "u16" });
const schema = defineSchema({ state: Match });

const room = await connect("https://rooms.irt.io/my-game/final", { schema });

room.entities.onChange(schema.state, (match, changed) => {
  if (changed.includes("home") || changed.includes("away")) console.log(`${match.home} : ${match.away}`);
});
```

## See also

- [`EntityStore.onEnter()`](/docs/client/entity-store/onenter)
- [`EntityStore.onCorrect()`](/docs/client/entity-store/oncorrect)
- [`RoomClient.state`](/docs/client/room-client/state)
- [State sync](/docs/room/guides/state-sync#on-the-client)
