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
  onCreate({ room, previous }) {},
});
```

### Parameters

`context`
: A `CreateContext`, a [`HookContext`](/docs/room/hook-context) with `room`, the [`Room`](/docs/room/room), new, `env` and `signal`, and this property:

  `previous`
  : An object that describes a room with the same ID that IRT deleted shortly before this one was created, or `null`:

    `deletedAt`
    : When that room was deleted, in milliseconds since the Unix epoch.

    `reason`
    : Why it was deleted, a string: `"retention"`, because it stayed hibernated past its [retention](/docs/room/guides/hibernation#retention). This is the deletion the [`room.deleted` webhook](/docs/http/webhooks) reports with reason `"expired"`. Compare `reason` with `"retention"` rather than treat every `previous` as one.

### Return value

None, or a `Promise`. The room starts once `onCreate()` has run, or once the promise it returned resolves, and only then do waiting connections join.

### Exceptions

[`CallRejected`](/docs/room/call-rejected)
: If `onCreate()` throws one, or its promise rejects with one, the room isn't created. Nothing it wrote is saved, the room is deleted with its join code, and the connections waiting for it close with close code 4002, room not found, with the rejection's message as the close reason. Nothing is logged. The ID can be created again, and `onCreate()` runs again then.

Any other error
: The room stops; see [Hook errors](/docs/room/room-definition#hook-errors).

## Description

A room has no room state the first time it starts, so `onCreate()` runs instead of [`onWake()`](/docs/room/room-definition/onwake). It never runs again for that room: every later start, after a hibernation or a room host restart, runs `onWake()`.

When `onCreate()` runs:

- [`room.tick`](/docs/room/room/tick) is 0.
- [`room.data`](/docs/room/room/data) is already what the definition's [`data`](/docs/room/room-definition/data) returned, or `{}`.
- [`room.from`](/docs/room/room/from) is set when a handoff created the room, and a lobby's bots are already in [`room.bots`](/docs/room/room/bots).

What `onCreate()` writes to entities and `room.state`, and the alarms it sets, are room state, so they survive hibernation. What it puts in `room.data` doesn't: build that again in `onWake()`.

A room that stays hibernated past its retention, 7 days by default, is deleted with its room state. A room created again with its ID, through the API or by a client that connects to it, is new and empty. `previous` tells that room's `onCreate()` what happened, so the game can say so rather than start blank without a word. It's set when the room is created within 30 days of the deletion. It's `null` for a room created later, for an ID never used before, and after a room was deleted through the API or as it emptied with retention `"none"`.

Rooms on irt.io run the newest room runtime, so `previous` is set whichever `@irtio/room` version built the game, though the types of one before 5.6 don't have it. Under `irt dev` and in `@irtio/testing`, it needs 5.6 or later; [`TestRoom.expire()`](/docs/tools/testing#testroom) deletes a test room as retention does.

### Refusing a room

With `players.createRooms` on, a client creates a room by connecting to any room ID that doesn't exist. A game whose rooms have fixed IDs, such as a world of map tiles, throws `CallRejected` from `onCreate()` for an ID it doesn't recognize, so that no room is created and the client's `connect()` rejects with an [`IrtError`](/docs/client/irt-error) whose `code` is 4002 and whose `reason` is the message. The project's logs get a line naming the room and the reason.

`onCreate()` runs when the room first starts, not when its record is made. A room made with [`createRoom()`](/docs/client/createroom), the HTTP API or `irt rooms create` starts when the first connection or server API call arrives, so `createRoom()` resolves and the first `connect()` to the room is the one that fails. The room, and its join code, are deleted then.

Only the room is undone. On irt.io, what an async `onCreate()` wrote to collections or [player data](/docs/room/room/playerdata) before it threw stays written, so refuse before writing anything.

Rooms on irt.io refuse this way whichever `@irtio/room` version built the game. Under `irt dev` and in `@irtio/testing`, it needs 5.6 or later; earlier versions stop the room instead.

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

### Telling players their farm was cleared

A farming game's rooms are farms players come back to. One deleted for its retention starts over with a notice that the players' client shows on the farm screen.

```ts
// farm.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Farm = entity("farm", { coins: "u32", notice: "string" });

export default defineRoom({
  schema: defineSchema({ state: Farm }),
  onCreate({ room, previous }) {
    room.state.coins = 100;
    if (previous?.reason === "retention") {
      const day = new Date(previous.deletedAt).toISOString().slice(0, 10);
      room.state.notice = `This farm was cleared on ${day} after a week without visitors.`;
    }
  },
});
```

The farm says "a week" because the project leaves `rooms.retention` at its 7-day default. A game whose rooms should never be cleared this way sets `retention: "forever"` on the room type instead; see [Retention](/docs/room/guides/hibernation#retention).

### Allowing only a world's districts

A city is a 6 by 6 grid of district rooms, `d_0_0` to `d_5_5`, kept forever, which players walk into without a backend creating them. Any other ID is refused, so a client connecting to `d_9_9` creates nothing.

```ts
// district.ts
import { CallRejected, defineRoom, defineSchema, entity } from "@irtio/room";

const District = entity("district", { x: "u8", y: "u8" });

export default defineRoom({
  schema: defineSchema({ state: District }),
  onCreate({ room }) {
    const match = /^d_([0-5])_([0-5])$/.exec(room.id);
    if (!match) throw new CallRejected(`there's no district ${room.id}`);
    room.state.x = Number(match[1]);
    room.state.y = Number(match[2]);
  },
});
```

The client that connected to `d_9_9` sees the reason:

```ts
// walk.ts
import { connect, IrtError } from "@irtio/client";

export async function enter(url: string) {
  try {
    return await connect(url);
  } catch (e) {
    if (e instanceof IrtError && e.code === 4002) console.warn(e.reason);
    throw e;
  }
}
```

## See also

- [`onWake()`](/docs/room/room-definition/onwake)
- [`CallRejected`](/docs/room/call-rejected)
- [How a room wakes](/docs/room/guides/hibernation#how-a-room-wakes)
