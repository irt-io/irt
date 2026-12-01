---
title: "Bots: size property"
description: The size read-only property of the Bots interface is the number of bots in the room.
section: Room API
order: 1
api: Room API
interface: Bots
kind: property
since: "5.0"
---

The **`size`** read-only property of the [`Bots`](/docs/room/bots) interface is the number of bots in the room.

## Value

A number from 0 to `MAX_BOTS` (64).

## Description

`size` counts bots only. People and bots together hold at most [`room.maxPlayers`](/docs/room/room/maxplayers) seats, and [`room.presence.size`](/docs/room/presence/size) counts both, with people still in their presence grace.

## Examples

### Showing how many seats bots hold

Each player who joins is told how many of the room's seats bots hold.

```ts
// seats.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  bots: { filler: {} },
  onCreate({ room }) {
    room.bots.fill(4, "filler");
  },
  onJoin(connection, { room }) {
    room.send(connection, { type: "seats", bots: room.bots.size, of: room.maxPlayers });
  },
});
```

## See also

- [`Bots.fill()`](/docs/room/bots/fill)
- [Seats](/docs/room/guides/bots#seats)
