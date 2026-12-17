---
title: "RoomClient: calls property"
description: The calls read-only property of the RoomClient interface holds a typed async function for each call the schema declares.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`calls`** read-only property of the [`RoomClient`](/docs/client/room-client) interface holds an async function for each call the client's schema declares, which runs the room's handler for it and resolves to the handler's reply.

## Value

An object with a function for each call, typed as `CallsOf<typeof schema>`. Each function has this syntax:

```ts nocheck
calls.name(args)
calls.name(args, options)
```

`args`
: The call's args, as the schema declares them: JSON, or a `Uint8Array` for a call that takes bytes. A call declared with no args takes `undefined` or nothing.

`options` Optional
: An object with any of these properties:

  `timeout` Optional
  : A number: how many milliseconds to wait for the reply. Defaults to `10000`.

  `signal` Optional
  : An `AbortSignal` that rejects the call when it aborts.

  `wait` Optional
  : A boolean: whether a call made while the client reconnects waits to be sent once it's open again. `false` rejects it at once instead, for a call that mustn't run late. Defaults to the `calls.wait` passed to [`connect()`](/docs/client/connect), which defaults to `true`.

It returns a `Promise` that resolves with the handler's reply, JSON or bytes. It rejects with an [`IrtError`](/docs/client/irt-error):

`OperationError`
: Rejects with this, with code 422, if the handler throws, with the handler's message as the error's `reason`; if the room rejects the args, because they don't match the call's fields or its `parse()` threw; if the args don't match the fields of a call declared with `call(fields)`, which the client checks before sending anything; or if the room has no such call.

`TimeoutError`
: Rejects with this if `timeout` passes before the reply, while the call waits for a reconnect included, or if a `signal` from `AbortSignal.timeout()` aborts.

`AbortError`
: Rejects with this if another `signal` aborts, with the signal's reason as `cause`. The room may still run the call.

`NetworkError`
: Rejects with this if the connection drops or the room restarts before the reply; if the client closes, or the reconnect gives up, while the call waits; if the call is made while the client reconnects with `wait` false; or if 64 messages and calls already wait for the reconnect.

`InvalidStateError`
: Rejects with this if the call is made after the client closed. Thrown at once, rather than rejected, if the call is made before the client was first ready, as [`send()`](/docs/client/room-client/send) throws.

## Description

The client sends the player's unsent owner writes before each call, so the room applies them before it runs the handler. A call made while the room sleeps waits for it to wake and is answered then.

A call made while [`readyState`](/docs/client/room-client/readystate) is `"reconnecting"` or `"waking"` waits in the client with the messages [`send()`](/docs/client/room-client/send) queues, up to 64 in all, and goes in the order they were made once the client holds the room's state again, before the [`open` event](/docs/client/room-client/open-event). Its `timeout` counts from the call, so a reconnect that outlasts it rejects the call with a `TimeoutError`, and the call is never sent. A call already sent when the connection drops isn't sent again: it rejects with a `NetworkError`, since the room may have run it. With `wait` false, a call made while the room sleeps is still sent, as it's what wakes the room, and a call made after the reconnect's welcome but before its full state still joins the waiting ones, so it doesn't overtake them.

A call that waited runs in the room the client reconnected to, which may have restarted from its last save after a crash, or woken from hibernation, since the player last saw it. A handler that checks the state it's about to change, as compare-and-set does in [Shared editing](/docs/room/guides/calls#shared-editing), rejects a call made against state that's gone.

A link that stalls without closing isn't noticed at once: until the client takes it for stalled, up to about 12.5 seconds after it last heard from the room, calls go out on it and count as in flight, so they fail with a `NetworkError` rather than wait. A reconnect can take longer than the default 10-second `timeout` too, such as while a room wakes, so give a call that should wait out a reconnect a longer `timeout`.

A call that fails with no answer from the room may or may not have run, and the client never retries it. Make calls that change state safe to repeat, or check with another call.

## Examples

### Buying an item

The shop's `buy` call checks the player's coins in the room, which throws when they're short. The client tells the player why.

```ts
// shop.ts
import { call, connect, defineCalls, defineSchema, IrtError } from "@irtio/client";

const schema = defineSchema({ calls: defineCalls({ buy: call({ item: "string" }) }) });
const room = await connect("https://rooms.irt.io/my-game/main", { schema });

export async function buy(item: string) {
  try {
    await room.calls.buy({ item }, { timeout: 5000 });
    console.log(`bought ${item}`);
  } catch (e) {
    if (!(e instanceof IrtError)) throw e;
    if (e.name === "OperationError") console.warn(`can't buy ${item}: ${e.reason}`);
    else console.error(`the shop didn't answer: ${e.name}`);
  }
}
```

## See also

- [`defineCalls()`](/docs/room/definecalls)
- [`call()`](/docs/room/call)
- [Calls](/docs/room/guides/calls)
- [Errors and close codes](/docs/client/errors)
