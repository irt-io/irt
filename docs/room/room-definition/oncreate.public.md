---
title: "RoomDefinition: onCreate() hook"
description: The onCreate() hook of a room definition runs once, when the room starts with no room state.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onCreate()`** hook of a [room definition](/docs/room/room-definition) runs once, when the room starts with no room state. It's where a room sets up what it starts with: a board, a map's entities, a round timer.

## Syntax

```ts nocheck
defineRoom({
  onCreate({ room }) {},
});
```

### Parameters

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room), new, and `env` and `signal`.

### Return value

None, or a `Promise`. The room starts once `onCreate()` has run, or once the promise it returned resolves, and only then do waiting connections join.

### Exceptions

If `onCreate()` throws, or its promise rejects, the room stops and its connections close with close code 4007.

## Description

A room has no room state the first time it starts, so `onCreate()` runs instead of [`onWake()`](/docs/room/room-definition/onwake). It never runs again for that room: every later start, after a hibernation or a room host restart, runs `onWake()`.

When `onCreate()` runs:

- [`room.tick`](/docs/room/room/tick) is 0.
- [`room.data`](/docs/room/room/data) is already what the definition's [`data`](/docs/room/room-definition/data) returned, or `{}`.
- [`room.from`](/docs/room/room/from) is set when a handoff created the room, and a lobby's bots are already in [`room.bots`](/docs/room/room/bots).

What `onCreate()` writes to entities, `room.state` and the alarm is room state, so it survives hibernation. What it puts in `room.data` doesn't: build that again in `onWake()`.

## Examples

### Dealing a board

A minesweeper room places its mines once, in `onCreate()`, as hidden entities that no client sees.

```ts
// mines.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { width: "u8", height: "u8", mines: "u16" });
const Mine = entity("mine", { x: "u8", y: "u8" }, { hidden: true });

export default defineRoom({
  schema: defineSchema({ state: Board, entities: [Mine] }),
  onCreate({ room }) {
    Object.assign(room.state, { width: 16, height: 16, mines: 40 });
    for (let i = 0; i < 40; i++) {
      room.entities.create(Mine, { x: Math.floor(Math.random() * 16), y: Math.floor(Math.random() * 16) });
    }
  },
});
```

## See also

- [`onWake()`](/docs/room/room-definition/onwake)
- [How a room wakes](/docs/room/guides/hibernation#how-a-room-wakes)
