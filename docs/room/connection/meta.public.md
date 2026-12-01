---
title: "Connection: meta property"
description: The meta read-only property of the Connection interface is the meta claim of the token the connection was opened with.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`meta`** read-only property of the [`Connection`](/docs/room/connection) interface is the `meta` claim of the token the connection was opened with.

## Value

The claim's value, typed `unknown`, or `null` when there's none.

## Description

`meta` is what your backend put in the player's token, such as a display name, a team or a cosmetic. Check its shape before using it.

A `name` string of at most 64 characters in `meta` becomes the player's [presence](/docs/room/presence) name when they join.

## Examples

### Putting a player on the team their token names

```ts
// teams.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection, { room }) {
    const meta = connection.meta as { team?: unknown } | null;
    connection.data.team = meta?.team === "red" ? "red" : "blue";
    room.send(connection, { type: "team", team: connection.data.team });
  },
});
```

## See also

- [`Connection.player`](/docs/room/connection/player)
- [`PresenceEntry`](/docs/room/presence-entry)
