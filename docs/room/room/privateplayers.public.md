---
title: "Room: privatePlayers() method"
description: The privatePlayers() method of the Room interface lists the player IDs that have private state in the room.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`privatePlayers()`** method of the [`Room`](/docs/room/room) interface returns the IDs of the players that have private state in the room, connected or not.

## Syntax

```ts nocheck
privatePlayers()
```

### Parameters

None.

### Return value

An array of player IDs. It includes connected players, players who are away but whose private state hasn't yet been dropped by the room's [`privateRetention`](/docs/room/room-definition/privateretention), players whose state was made with `private(player, { create: true })` and the room's bots.

The array is a copy, so the room can create or change private state while it loops over it.

### Exceptions

None.

## Examples

### Paying everyone each hour

An alarm pays every player who has a wallet in the room, including those who are away.

```ts
// payout.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Wallet = entity("wallet", { gold: "u32" });
const schema = defineSchema({ private: Wallet });
const HOUR = 3600_000;

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.setAlarm(room.now() + HOUR);
  },
  onAlarm(_alarm, { room }) {
    for (const player of room.privatePlayers()) {
      const wallet = room.private(player);
      if (wallet) wallet.gold += 10;
    }
    room.setAlarm(room.now() + HOUR);
  },
});
```

## See also

- [`Room.private()`](/docs/room/room/private)
- [State sync and interest](/docs/room/guides/state-sync)
