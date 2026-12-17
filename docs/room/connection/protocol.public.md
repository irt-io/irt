---
title: "Connection: protocol property"
description: The protocol read-only property of the Connection interface is the version of the client protocol the connection speaks.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`protocol`** read-only property of the [`Connection`](/docs/room/connection) interface is the version of the client protocol the connection speaks, which depends on the version of `@irtio/client` the player runs.

## Value

A whole number.

## Description

A room takes clients of protocol 10 or later; an older client is closed
with close code 4000 before it joins, so `protocol` is always 10 or more.
A client and a room built with different SDK versions speak the lower of
their versions.

## Examples

### Logging which clients players run

```ts
// protocols.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection) {
    console.log(`${connection.player} joined on client protocol ${connection.protocol}`);
  },
});
```

## See also

- [`Connection.rtt`](/docs/room/connection/rtt)
