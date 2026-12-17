---
title: "RoomClient: send() method"
description: The send() method of the RoomClient interface sends a message to the room.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`send()`** method of the [`RoomClient`](/docs/client/room-client) interface sends a message to the room, whose [`onMessage()`](/docs/room/room-definition/onmessage) hook receives it.

## Syntax

```ts nocheck
send(message)
send(message, options)
```

### Parameters

`message`
: The message to send, at most 64 KB. It may be one of the following types:

  `ArrayBuffer`, a typed array such as a `Uint8Array`, or a `DataView`
  : Sent as a binary message.

  Any other value
  : Sent as JSON. `undefined` fields are left out, as `JSON.stringify()` leaves them.

`options` Optional
: An object with this property:

  `unreliable`
  : A boolean. If `true`, the message is sent unreliably: as a WebTransport datagram, which may be lost or arrive out of order, when WebTransport carries the connection. Defaults to `false`.

### Return value

None (`undefined`).

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the client hasn't been ready yet, as `WebSocket.send()` throws while connecting.

`RangeError`
: Thrown for a message over 64 KB (65,536 bytes) as sent, its JSON's UTF-8 or its bytes, rather than sending one the room would close the connection for.

`TypeError`
: Thrown for a value JSON can't carry, rather than sending something else: a `Map`, a `Set` or another object with no fields of its own, which would arrive as `{}`, a function, `NaN` or an infinity, an object that refers to itself, or bytes inside an object.

## Description

After the client was first ready, `send()` doesn't throw for the connection's state. Reliable messages sent while [`readyState`](/docs/client/room-client/readystate) is `"reconnecting"` or `"waking"` wait in the client, up to 64 together with the [calls](/docs/client/room-client/calls) made meanwhile, and go in the order they were made once the client is open again, before the [`open` event](/docs/client/room-client/open-event); past 64 they're dropped. If the client closes instead, they're dropped. The room handles them after the player rejoins, so its [`onJoin()`](/docs/room/room-definition/onjoin) runs first. Unreliable messages are dropped while reconnecting, as they'd be stale, and every message is dropped after the client closed.

Before sending, `send()` sends this player's unsent owner writes, as [`flush()`](/docs/client/room-client/flush) does, so the room applies them before it handles the message. An unreliable message can overtake the writes sent before it on a real connection.

While the room sleeps, the router holds the connection, and reliable messages reach the room once it wakes. Unreliable messages are dropped meanwhile.

More than 240 messages a second, counting a burst of up to 240, closes the connection with 4005, after which the client reconnects with backoff. `send()` warns on the console, at most once a minute, when it goes past that rate, as sending on every animation frame of a 360 Hz display does. For a value that changes every frame, use an owner write, which goes once a tick, or an input with [`predict()`](/docs/client/room-client/predict). A [lobby or party](/docs/room/guides/lobbies) takes no messages: any message closes the connection with 4006. For a message that needs an answer, declare a call and use [`calls`](/docs/client/room-client/calls) instead.

The warning counts every message the client sends, as the router's limit does: inputs, owner writes, `send()`, calls and pings. It comes past 200 messages a second, before the limit, and names how many of each the last second or two held, so you can see what to cut.

## Examples

### Sending a chat message

Each line a player types goes to the room as JSON, which relays it with [`room.broadcast()`](/docs/room/room/broadcast).

```ts
// chat.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/lounge");
const form = document.querySelector("form")!;
const line = document.querySelector("input")!;

form.addEventListener("submit", (event) => {
  event.preventDefault();
  room.send({ type: "chat", text: line.value });
  line.value = "";
});
```

### Streaming a cursor

Only a cursor's latest position matters, so it goes unreliably: a lost one is replaced by the next. Pointer events can fire more often than the room's limit of 240 messages a second, so the client sends at most one every 50 ms.

```ts
// cursor.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/whiteboard");
let lastSent = 0;

addEventListener("pointermove", (event) => {
  if (event.timeStamp - lastSent < 50) return;
  lastSent = event.timeStamp;
  room.send({ type: "cursor", x: event.clientX, y: event.clientY }, { unreliable: true });
});
```

## See also

- [`message` event](/docs/client/room-client/message-event), for messages from the room
- [`RoomClient.calls`](/docs/client/room-client/calls), for a message that needs an answer
- [`Room.send()`](/docs/room/room/send), for the room's side
- [Errors and close codes](/docs/client/errors)
