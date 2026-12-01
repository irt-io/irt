---
title: "Room: bans() method"
description: The bans() method of the Room interface lists the room's bans that haven't expired.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`bans()`** method of the [`Room`](/docs/room/room) interface returns the bans [`ban()`](/docs/room/room/ban) put on players of this room that haven't expired.

## Syntax

```ts nocheck
bans()
```

### Parameters

None.

### Return value

An array of `RoomBan` objects, one per banned player, each with these properties:

`player`
: The banned player's ID.

`reason`
: The reason their connections close with, or `""` for none.

`expiresAt`
: When the ban lifts, in wall-clock milliseconds, or `null` for a ban that lasts until [`unban()`](/docs/room/room/unban).

Project bans aren't in it.

### Exceptions

None.

## Examples

### Showing the room's creator who is banned

A call returns the room's bans to the player who created the room, and rejects anyone else.

```ts
// ban-list.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema, type RoomBan } from "@irtio/room";

const schema = defineSchema({
  calls: defineCalls({ bans: call().returns<RoomBan[]>() }),
});

export default defineRoom({
  schema,
  calls: {
    bans(_args, { room, connection }) {
      if (connection.player !== room.creator) throw new CallRejected("only the room's host sees its bans");
      return room.bans();
    },
  },
});
```

## See also

- [`Room.ban()`](/docs/room/room/ban)
- [`Room.unban()`](/docs/room/room/unban)
- [Moderation](/docs/hosting/moderation)
