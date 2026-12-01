---
title: "Room: joinCode property"
description: The joinCode read-only property of the Room interface is the room's join code, or null when it has none.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`joinCode`** read-only property of the [`Room`](/docs/room/room) interface is the room's join code, as `createRoom()` returned it, or `null` when the room has none.

## Value

A string of 6 characters of `A-H`, `J-N`, `P-Z` and `2-9`, or `null`.

## Description

A room gets a join code when it's created with `joinCode: true`, through `createRoom()` or the server API. A room created by connecting to a room that didn't exist has none. The code lasts as long as the room, so `joinCode` is the same after every wake.

Players join by code with `joinByCode()`, which ignores case and spaces around the code.

## Examples

### Showing the code in the lobby

Copying the code into shared state lets players who join later, and a creator who reloads, show it.

```ts
// party.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Party = entity("party", { code: "string", started: "bool" });

export default defineRoom({
  schema: defineSchema({ state: Party }),
  onCreate({ room }) {
    room.state.code = room.joinCode ?? "";
  },
});
```

## See also

- [`Room.id`](/docs/room/room/id)
- [Games without a backend](/docs/guides/no-backend)
