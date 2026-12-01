---
title: "Room: broadcast() method"
description: The broadcast() method of the Room interface sends a message to every connection in the room.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`broadcast()`** method of the [`Room`](/docs/room/room) interface sends a message to every connection in the room, or to every connection but one.

## Syntax

```ts nocheck
broadcast(message)
broadcast(message, options)
```

### Parameters

`message`
: The message to send. It may be one of the following types:

  `Uint8Array`
  : Sent as a binary message.

  Any other value
  : Sent as JSON.

`options` Optional
: An object with any of these properties:

  `unreliable`
  : A boolean. If `true`, the message is sent as a WebTransport datagram, or over WebSocket in order with stale ones dropped. Defaults to `false`.

  `except`
  : A connection to leave out, usually the one whose message is being relayed.

### Return value

None (`undefined`).

### Exceptions

`RangeError`
: Thrown if the message is larger than 64 KB.

## Examples

### Relaying a message to everyone else

A chat room sends each message on to everyone but its sender, with the sender's player ID.

```ts
// chat.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    room.broadcast({ from: connection.player, message }, { except: connection });
  },
});
```

## See also

- [`Room.send()`](/docs/room/room/send)
- [State sync and interest](/docs/room/guides/state-sync), for state every client should have rather than a message
