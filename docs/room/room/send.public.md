---
title: "Room: send() method"
description: The send() method of the Room interface sends a message to one connection.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`send()`** method of the [`Room`](/docs/room/room) interface sends a message to one connection.

## Syntax

```ts nocheck
send(connection, message)
send(connection, message, options)
```

### Parameters

`connection`
: The connection to send to.

`message`
: The message to send. A `Uint8Array` is sent as a binary message, and anything else as JSON.

`options` Optional
: An object with this property:

  `unreliable`
  : A boolean. If `true`, the message is sent as a WebTransport datagram, or over WebSocket in order with stale ones dropped. Defaults to `false`.

### Return value

None (`undefined`).

### Exceptions

`RangeError`
: Thrown if the message is larger than 64 KB.

## Description

A message goes out as soon as `send()` is called. The changes room code
makes to entities and state go out together in the state update at the
end of the tick, or in a room without ticks once the handler yields. A
reliable message therefore reaches each client before the state update
with the changes made in the same tick or handler, so a client that
gets a message about a robot's death still holds the robot's entity as
it was before. An unreliable message sent over WebTransport has no such
order: it can arrive before or after any state update.

## Examples

### Answering one player

The room answers a player's ping with a pong, to that player only.

```ts
// ping.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    if (message === "ping") room.send(connection, "pong");
  },
});
```

## See also

- [`Room.broadcast()`](/docs/room/room/broadcast)
- [Calls](/docs/room/guides/calls), for a message that needs a reply
