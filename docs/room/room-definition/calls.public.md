---
title: "RoomDefinition: calls hook"
description: The calls hook of a room definition is an object with a handler for each call the room's schema declares.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`calls`** hook of a [room definition](/docs/room/room-definition) is an object with a handler for each call the room's [schema](/docs/room/room-definition/schema) declares. A handler runs when a client calls `room.calls.name(args)`, and what it returns is the reply.

## Syntax

```ts nocheck
defineRoom({
  schema,
  calls: {
    name(args, { room, connection }) {},
  },
});
```

### Parameters

`args`
: The call's args. For a call declared with `call(fields)`, an object with those fields, already checked. For a call declared with a signature, what its `parse` function returned, or the client's decoded JSON unchecked when it has none.

`context`
: A `CallContext`, a [`HookContext`](/docs/room/hook-context) with `room`, the [`Room`](/docs/room/room), `env` and `signal`, and these properties:

  `connection`
  : The [`Connection`](/docs/room/connection) that called.

  `viewTick`
  : A number: the time, in ticks, the client last drew remote entities at when it called, at most `MAX_REWIND_MS` (1000 ms) behind the room, or [`room.tick`](/docs/room/room/tick) when the client sent none. Rewind to it with [`room.rewind()`](/docs/room/room/rewind) to check a shot made as a call.

The args come first, as in the function the client called, and the context last, as every hook takes it.

### Return value

The reply, or a `Promise` of it: JSON, or bytes as a `Uint8Array`, at most 64 KB. A reply of `undefined` arrives as `null`. TypeScript checks it against the call's declared reply type.

### Exceptions

If a handler throws, or its promise rejects, the client's call rejects with the error's message, as an `OperationError`. The room keeps running.

Whether the room logs the error depends on its class:

- Throw [`CallRejected`](/docs/room/call-rejected) for an expected rejection, such as a game rule. It isn't logged.
- Any other error is logged at error level with its stack.

Args that fail the call's fields or `parse` reject the call with `the args of <name> are invalid: ` and the reason, before the handler runs, and the room doesn't log it.

## Description

TypeScript reports a declared call with no handler. For handlers kept in their own files, [`implement(schema, handlers)`](/docs/room/implement) types them against the schema, to spread into `calls` with the rest; see [Handlers in their own files](/docs/room/guides/calls#handlers-in-their-own-files).

A handler runs as the call arrives, between ticks, like [`onMessage()`](/docs/room/room-definition/onmessage), after the caller's owner writes from before the call are applied. When the handler changed room state, the reply goes out after the state update that carries the change has saved it: at the next tick, or in a room without ticks as soon as the handler returns, or within 16 milliseconds when the room flushed less than 16 milliseconds before. So a reply means the change is saved. A reply with no change, and an error, go out at once.

A call in flight when the connection drops or the room restarts fails on the client and isn't retried. The handler may or may not have run. A call made while the room sleeps is answered after it wakes.

## Examples

### Voting to skip a map

Each player can vote once to skip the map, and the reply tells them how many skips there are and how many are needed. The votes are kept in room state rather than [`room.data`](/docs/room/room/data), so they survive the room hibernating or its room host restarting, and every client sees who voted.

```ts
// vote.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema, entity, json } from "@irtio/room";

const Vote = entity("vote", { voters: json<string[]>([]) });

const schema = defineSchema({
  state: Vote,
  calls: defineCalls({ skip: call().returns<{ skips: number; needed: number }>() }),
});

export default defineRoom({
  schema,
  calls: {
    skip(_args, { room, connection }) {
      if (room.state.voters.includes(connection.player)) throw new CallRejected("you already voted");
      room.state.voters = [...room.state.voters, connection.player];
      return { skips: room.state.voters.length, needed: Math.ceil(room.connections.size / 2) };
    },
  },
});
```

## See also

- [`defineSchema()`](/docs/room/defineschema)
- [`fetch()`](/docs/room/room-definition/fetch), for requests from your backend
- [Calls](/docs/room/guides/calls)
