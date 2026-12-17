---
title: CallRejected
description: The CallRejected class of the Room API is an error a call handler or fetch throws to refuse a request as an expected outcome, without logging it.
section: Room API
order: 1
api: Room API
interface: CallRejected
kind: interface
since: "5.0"
---

The **`CallRejected`** class of the [Room API](/docs/room) is an error a call handler or [`fetch()`](/docs/room/room-definition/fetch) throws to refuse a request as an expected outcome, such as a game rule. It extends `Error`.

## Constructor

```ts nocheck
new CallRejected(message)
```

`message`
: Why the request was refused, sent to the caller.

## Instance properties

`CallRejected.name`
: `"CallRejected"`.

## Description

A call or server API message refused with `CallRejected` fails as for any error thrown: the client's call rejects with its message, and a server API message gets a `422 room_error` reply with it. The difference is that the room doesn't log it, while any other error is logged at error level with its stack.

Thrown from other hooks, it refuses what the hook is for, again without logging:

- From [`onJoin()`](/docs/room/room-definition/onjoin), the joining connection closes with 4006 and the message as the close reason.
- From [`onCreate()`](/docs/room/room-definition/oncreate), the room isn't created: it's deleted unsaved, and its waiting connections close with 4002 and the message as the close reason.

## Examples

### Refusing a move out of turn

The player whose turn it isn't gets the reason as their call's rejection, and nothing is logged.

```ts
// turns.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { turn: "string" });
const schema = defineSchema({ state: Board, calls: defineCalls({ move: call({ cell: "u8" }) }) });

export default defineRoom({
  schema,
  calls: {
    move({ cell }, { room, connection }) {
      if (room.state.turn !== connection.player) throw new CallRejected("it isn't your turn");
      if (cell > 8) throw new CallRejected("no such cell");
    },
  },
});
```

## See also

- [`call()`](/docs/room/call)
- [Calls](/docs/room/guides/calls), the guide
