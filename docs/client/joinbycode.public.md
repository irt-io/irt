---
title: "joinByCode() function"
description: The joinByCode() function resolves with the URL of the room a join code names.
section: Client API
order: 1
api: Client API
kind: function
since: "5.0"
---

The **`joinByCode()`** function resolves with the URL of the room a join code names, to pass to [`connect()`](/docs/client/connect).

## Syntax

```ts nocheck
joinByCode(project, code)
joinByCode(project, code, init)
```

### Parameters

`project`
: A string or a `URL`: the [project URL](/docs/guides/concepts#rooms) whose rooms the code is for, such as `"https://rooms.irt.io/my-game/"`. The trailing slash is optional.

`code`
: A string: the join code, 4 to 8 characters of `A-H`, `J-N`, `P-Z` and `2-9`. It's case-insensitive and spaces around it are ignored, so `"k7qx2m "` finds `K7QX2M`.

`init` Optional
: An object with any of these properties:

  `token`
  : A string: a player token. Or a function that returns one, or a `Promise` of one, called once for the request. Guests leave it out.

  `signal`
  : An `AbortSignal` that aborts the request.

### Return value

A `Promise` that resolves with the room's URL, a string.

### Exceptions

`TypeError`
: Rejects with this if `project` is a relative URL, with a message saying to pass the whole URL; if its path doesn't end in a project; or if it isn't an `http:`, `https:`, `ws:` or `wss:` URL.

[`IrtError`](/docs/client/irt-error)
: Rejects with this if the router refuses the request, with the HTTP status as its `code`: 404, a `NotFoundError`, when no room has the code, its room was deleted or the project doesn't exist; 403, a `NotAllowedError`, when the project's `players.createRooms` is off; 401 for an invalid token; and 429, a `QuotaExceededError`, when the address is rate limited. If the request didn't complete, its `code` is 0 and its `name` is `TimeoutError` when `signal` came from `AbortSignal.timeout()` and aborted, `AbortError` when another `signal` aborted, with its reason as `cause`, and `NetworkError` otherwise, with the failed `fetch()`'s error as `cause`.

## Description

A room gets a join code when [`createRoom()`](/docs/client/createroom) asks for one with `joinCode: true`. The code lasts as long as its room. Room code reads it as [`room.joinCode`](/docs/room/room/joincode), such as to show it in the lobby.

## Examples

### Joining a friend's game

The player types the code their friend shared. A code no room has gets a message rather than an error.

```ts
// join-friend.ts
import { connect, IrtError, joinByCode } from "@irtio/client";

const PROJECT = "https://rooms.irt.io/my-game/";

export async function joinFriend(code: string) {
  try {
    return await connect(await joinByCode(PROJECT, code));
  } catch (e) {
    if (e instanceof IrtError && e.name === "NotFoundError") {
      console.warn(`no game has the code ${code.trim().toUpperCase()}`);
      return undefined;
    }
    throw e;
  }
}
```

`connect()` rejects with a `NotFoundError` too, for close code 4002, if the room is deleted between the two calls.

### Joining a code of any room type

A code can name a room of any type, such as a lobby or a match one made with `createRoom(PROJECT, { type: "match", joinCode: true })`. Pass `connect()` the schema of each type as `schemas`, and it takes the one of the room's type; `room.type` says which. See [Joining a room of any type](/docs/client/connect#joining-a-room-of-any-type).

## See also

- [`createRoom()`](/docs/client/createroom), for a room with a join code
- [Games without a backend](/docs/guides/no-backend#creating-and-joining-rooms)
- [UI kit](/docs/client/ui-kit), for a ready-made join screen
