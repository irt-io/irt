---
title: "dataClient() function"
description: The dataClient() function returns a client for player data, collections and leaderboards that needs no room connection.
section: Client API
order: 1
api: Client API
kind: function
since: "5.0"
---

The **`dataClient()`** function returns a [`DataClient`](/docs/client/data-client): the player's data and the project's collections and leaderboards, for the player the client is, with no room connection needed.

## Syntax

```ts nocheck
dataClient(project)
dataClient(project, init)
```

### Parameters

`project`
: A string or a `URL`: the [project URL](/docs/guides/concepts#rooms) whose data to use, such as `"https://rooms.irt.io/my-game/"`. The trailing slash is optional.

`init` Optional
: An object with any of these properties:

  `token`
  : A string: a player token from your backend. Or a function that returns one, or a `Promise` of one, which the client calls at most once for each call. A call rejects with `E_UNAVAILABLE` if the function throws, returns an empty string or something other than a string, or doesn't return within 10 seconds. Without one, the client is a guest, the same one as its room connections.

  `guest`
  : A string: where a guest's token is kept. `"tab"` keeps it in `sessionStorage`, so each tab is its own player, and `"browser"` keeps it in `localStorage`, so every tab of the browser is one player. Unused with a `token`. Defaults to `"tab"`.

  `signal`
  : An `AbortSignal` that aborts every request of the client. Each call also takes a `signal` of its own, for that call. A request either aborts rejects with a `DataError` with code `E_UNAVAILABLE`, named `AbortError`, or `TimeoutError` for an `AbortSignal.timeout()`, with the signal's reason as its `cause`.

### Return value

A `DataClient`.

### Exceptions

`TypeError`
: Thrown if `project` is a relative URL, with a message saying to pass the whole URL, or if its path doesn't end in a project. Also if `token` is neither a string nor a function, such as a `Promise` passed in place of a function.

## Description

The calls go over the router's `POST /v1/data/{project}`, and are the same as the Room API's [`PlayerData`](/docs/room/player-data), [`Collection`](/docs/room/collection) and [`Leaderboard`](/docs/room/leaderboard) calls, limited to what a client may do. Nothing is cached on the client: every call goes to the router. A connected [`RoomClient`](/docs/client/room-client) has the same calls, as [`room.playerData`](/docs/client/room-client/playerdata), [`room.collection()`](/docs/client/room-client/collection) and [`room.leaderboard()`](/docs/client/room-client/leaderboard), made with the connection's token or guest; a `token` function given to `connect()` is called for each of them.

Without a `token`, the first call takes the guest token `connect()` keeps for the same `guest` setting, or gets one from `POST /v1/guest` and keeps it there, so a guest is one player in rooms and data calls. An expired guest token gets a new guest, as connecting does. With storage blocked, the token lives as long as the page.

A leaderboard's `top()`, and `around()` with a `player`, go without a token until the client has one. With the project's `players.guests` or `players.readLeaderboardsWithoutToken` on, they need no guest, up to 60 a minute per address for each project; past that, the client gets a guest, or with guests off they reject with `E_LIMIT`. With both off, the router's 401 gets a guest first.

Calls reject with a [`DataError`](/docs/room/data-error): `E_UNAVAILABLE` when the router or the data service can't be reached or answers 503; `E_LIMIT` over the router's 10 calls a second per address and per player, 30 guests a minute per address for each project, or, with guests off, 60 leaderboard reads a minute without a token per address for each project; and `E_FORBIDDEN` for a rejected token or a call the project's settings don't allow a client. See [Errors and close codes](/docs/client/errors#data-calls).

## Examples

### Showing the week's best on the start screen

A start screen shows a leaderboard before the player joins any room.

```ts
// start-screen.ts
import { dataClient, DataError } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");

export async function weekBoard() {
  try {
    const { entries } = await data.leaderboard("laps").top({ period: "week", limit: 5 });
    return entries.map((e) => `${e.rank}. ${e.player} ${e.score} ms`);
  } catch (e) {
    if (e instanceof DataError && e.code === "E_UNAVAILABLE") return [];
    throw e;
  }
}
```

## See also

- [`DataClient`](/docs/client/data-client)
- [`ClientLeaderboard`](/docs/client/client-leaderboard)
- [Player data, collections and leaderboards](/docs/room/guides/player-data#from-a-client), for what a client may read and write
- [Games without a backend](/docs/guides/no-backend#guests), for how guests work
