---
title: "RoomDefinition: onMessage() hook"
description: The onMessage() hook of a room definition runs for each message a connection sends.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onMessage()`** hook of a [room definition](/docs/room/room-definition) runs for each message a connection sends.

## Syntax

```ts nocheck
defineRoom({
  onMessage(message, { room, connection, unreliable, viewTick }) {},
});
```

### Parameters

`message`
: The message, typed `unknown`: a `Uint8Array` for a binary message, else the decoded JSON. It comes from the client, so check it before trusting it.

`context`
: A `MessageContext`, a [`HookContext`](/docs/room/hook-context) with `room`, `env` and `signal`, and these properties:

  `connection`
  : The [`Connection`](/docs/room/connection) that sent the message.

  `unreliable`
  : `true` when the client sent the message unreliably.

  `viewTick`
  : A number: the time, in ticks, the client last drew remote entities at when it sent the message, at most `MAX_REWIND_MS` (1000 ms) behind the room, or [`room.tick`](/docs/room/room/tick) when the client sent none. Rewind to it with [`room.rewind()`](/docs/room/room/rewind) to check a shot sent as a message, as the [Shots in messages and calls](/docs/room/guides/lag-compensation#shots-in-messages-and-calls) section of Lag compensation shows. [`connection.viewTick`](/docs/room/connection/viewtick) stays the last input's.

### Return value

None, or a `Promise`, which the room doesn't wait for.

### Exceptions

If `onMessage()` throws, or its promise rejects, the error is logged with the room, player and tick, and the message is dropped. The room keeps running.

## Description

A message is handled as it arrives, between ticks. In a room with ticks, what `onMessage()` changes goes out with the next tick's state update; in a room without ticks, once the code yields.

The connection's owner writes that came before the message are applied first, through [`writes`](/docs/room/room-definition/writes), so `onMessage()` sees what the player wrote. A reliable message always comes after the writes the client made before it; an unreliable one can overtake them.

A client may send at most 120 messages a second; past that the router closes it with close code 4005. For a request that needs a reply, use a call instead; see [`calls`](/docs/room/room-definition/calls).

## Examples

### Relaying a chat line

The message comes from the client, so the room checks that it's a chat line, and cuts it to 200 characters, before relaying it.

```ts
// chat.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    const m = message as { type?: string; text?: unknown };
    if (m.type !== "chat" || typeof m.text !== "string") return;
    room.broadcast({ type: "chat", from: connection.player, text: m.text.slice(0, 200) });
  },
});
```

## See also

- [`Room.send()`](/docs/room/room/send)
- [`Room.broadcast()`](/docs/room/room/broadcast)
- [Calls](/docs/room/guides/calls)
