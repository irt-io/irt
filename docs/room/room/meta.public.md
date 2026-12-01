---
title: "Room: meta property"
description: The meta read-only property of the Room interface is the meta the room was created with, or null.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`meta`** read-only property of the [`Room`](/docs/room/room) interface is the `meta` the room was created with, or `null`.

## Value

The JSON value given as `meta` when the room was created, or `null` when none was given. Its type is `unknown`, so room code checks or casts it before use.

## Description

`meta` comes from `createRoom()`, the server API, a quick join that created the room or a handoff's `to.meta`. It doesn't change for the room's life and is the same after every wake.

Quick join picks a public room whose `meta` has every top-level key of the client's `meta` with an equal value, so `meta` is a good place for a mode or map that matchmaking groups by.

> [!NOTE]
> `room.meta` is the room's. A connection's `meta` is the `meta` claim of the player's token; see [`Connection.meta`](/docs/room/connection/meta).

## Examples

### Setting up a room by its mode

A room reads its mode from `meta` and sets the score to win from it.

```ts
// modes.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Match = entity("match", { mode: "string", scoreToWin: "u16" });

export default defineRoom({
  schema: defineSchema({ state: Match }),
  onCreate({ room }) {
    const mode = (room.meta as { mode?: string } | null)?.mode ?? "duel";
    room.state.mode = mode;
    room.state.scoreToWin = mode === "duel" ? 5 : 20;
  },
});
```

## See also

- [`Room.creator`](/docs/room/room/creator)
- [`Connection.meta`](/docs/room/connection/meta)
