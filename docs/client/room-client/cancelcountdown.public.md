---
title: "RoomClient: cancelCountdown() method"
description: The cancelCountdown() method of the RoomClient interface cancels a lobby's countdown, as the lobby's leader.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`cancelCountdown()`** method of the [`RoomClient`](/docs/client/room-client) interface cancels a lobby's countdown, as the lobby's leader. It's the lobby's call `cancel`.

## Syntax

```ts nocheck
cancelCountdown()
cancelCountdown(options)
```

### Parameters

`options` Optional
: An object with a `wait` property, a boolean: whether, made while the client reconnects, the call waits to be sent once it's open again. `false` rejects it at once instead. Defaults to the `calls.wait` passed to [`connect()`](/docs/client/connect), which defaults to `true`.

### Return value

A `Promise` that resolves with `undefined` once the countdown has stopped.

### Exceptions

`IrtError`
: Rejects with this if the call fails. Its `name` says why:

  `OperationError`
  : The lobby refused, and its `reason` says why: this player isn't the leader, or the lobby isn't counting down. In a room that isn't a lobby, the room has no `cancel` call to answer.

  `TimeoutError`
  : The lobby didn't answer within 10 seconds, waiting for a reconnect included.

  `NetworkError`
  : The connection dropped before the answer, the client closed while the call waited for a reconnect, or it was made while the client reconnects with `wait` false.

  `InvalidStateError`
  : The client hasn't been ready yet, or it's closed.

## Description

Cancelling puts the lobby back in the `"waiting"` phase and clears every player's ready flag, so the start rule that started the countdown doesn't start it again at once. Players mark themselves ready again with [`setLobbyReady()`](/docs/client/room-client/setlobbyready), or the leader calls [`startCountdown()`](/docs/client/room-client/startcountdown).

[`room.lobby`](/docs/client/room-client/lobby) changes, and the [`lobby` event](/docs/client/room-client/lobby-event) fires.

## Examples

### Cancelling from the countdown screen

During the countdown, the leader sees a cancel button with the seconds left, counted on the room's clock with [`serverTime()`](/docs/client/room-client/servertime).

```ts
// countdown.ts
import { connect, IrtError } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/lobby", { type: "lobby" });
const button = document.querySelector<HTMLButtonElement>("#cancel")!;

function frame() {
  const startsAt = room.lobby?.startsAt;
  const now = room.serverTime();
  const leading = room.presence.leader === room.player;
  button.hidden = !leading || room.lobby?.phase !== "countdown";
  if (startsAt && now !== undefined) button.textContent = `Cancel (${Math.ceil((startsAt - now) / 1000)})`;
  requestAnimationFrame(frame);
}
frame();

button.addEventListener("click", async () => {
  try {
    await room.cancelCountdown();
  } catch (e) {
    // The countdown may have ended while the call was on its way
    if (e instanceof IrtError && e.name === "OperationError") console.warn(e.reason);
    else throw e;
  }
});
```

## See also

- [`RoomClient.startCountdown()`](/docs/client/room-client/startcountdown)
- [`RoomClient.lobby`](/docs/client/room-client/lobby)
- [Lobbies and parties](/docs/room/guides/lobbies)
