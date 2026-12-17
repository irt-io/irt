---
title: "RoomClient: reconnecting event"
description: The reconnecting event of the RoomClient interface fires when the connection drops and the client starts reconnecting.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: event
since: "5.0"
---

The **`reconnecting`** event of the [`RoomClient`](/docs/client/room-client) interface fires when the connection drops and the client starts reconnecting by itself.

## Syntax

```ts nocheck
addEventListener("reconnecting", (event) => {})
```

## Event type

A [`RoomCloseEvent`](/docs/client/room-close-event). It extends `Event` and adds these properties:

[`code`](/docs/client/room-close-event/code) Read only
: The close code the connection dropped with.

[`reason`](/docs/client/room-close-event/reason) Read only
: The close reason it dropped with.

[`wasClean`](/docs/client/room-close-event/wasclean) Read only
: Always `false` on `reconnecting`.

[`error`](/docs/client/room-close-event/error) Read only
: Always `undefined` on `reconnecting`.

## Description

The client reconnects after a drop with a close code it retries; [Errors and close codes](/docs/client/errors#close-codes) lists which. After 4008, when the room moved or restarted, its first attempt is at once; otherwise it tries again after a backoff of 250 ms doubling up to 10 s, with jitter. `reconnecting` fires once per drop, not once per attempt. A drop with a code the client doesn't retry fires a [`close` event](/docs/client/room-client/close-event) instead.

From 5.6 the client also drops a link that has stalled without closing: when it has heard nothing from the room for 10 seconds after a ping, it closes the connection and fires `reconnecting` with code 1006, as for a dropped network. A reconnect that has no answer within 15 seconds of dialing is given up and fires `reconnecting` with 1006 again. A tab the browser throttles hard in the background may only notice a dead link once it's in the foreground. See [Errors and close codes](/docs/client/errors#close-codes).

When it fires, [`readyState`](/docs/client/room-client/readystate) is `"reconnecting"`, or `"connecting"` if the client hadn't been ready yet. Calls in flight have rejected with an [`IrtError`](/docs/client/irt-error) named `NetworkError`. Calls and reliable messages made until the client is back wait, up to 64, and go once it's open again; unreliable ones are dropped. [`asleep`](/docs/client/room-client/asleep) is `false` again.

The client is back when an [`open` event](/docs/client/room-client/open-event) fires with `reconnected` true.

## Examples

### Pausing input while reconnecting

A racing game stops sending steering while the client reconnects, and logs the code for the player's bug report.

```ts
// steering.ts
import { CloseCode, connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/track-3");
let steering = true;

room.addEventListener("reconnecting", (event) => {
  steering = false;
  const why = event.code === CloseCode.RoomMoved ? "the room moved" : event.reason;
  console.warn(`connection dropped with ${event.code} (${why}), reconnecting`);
});
room.addEventListener("open", () => {
  steering = true;
});

document.addEventListener("keydown", (key) => {
  if (steering) room.send({ type: "steer", key: key.code });
});
```

## See also

- [`RoomCloseEvent`](/docs/client/room-close-event)
- [`open` event](/docs/client/room-client/open-event)
- [`close` event](/docs/client/room-client/close-event)
- [Errors and close codes](/docs/client/errors#close-codes), for each code and whether the client reconnects
