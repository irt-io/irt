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

A string of 4 to 8 characters of `A-H`, `J-N`, `P-Z` and `2-9`, or `null`. A random code is 6 characters unless the room's type sets `joinCode.length`.

## Description

A room gets a join code only when it's created, and only when it's created with `joinCode: true` or a `code` of the game's own: through `createRoom()`, the server API or `irt rooms create --join-code`. `joinCode` is set from the first `onCreate()` on. A room created without it, by a quick join, by a handoff or by connecting to a room that didn't exist has none, and never gets one. The code lasts as long as the room, so `joinCode` is the same after every wake.

A game whose clients create every room with a join code can tell a room created by connecting to an unknown room ID by its `null` code, and refuse its connections; see [Seating two players by join code](/docs/guides/no-backend#seating-two-players-by-join-code).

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
