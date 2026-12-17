---
title: "connect() function"
description: The connect() function connects to a room and resolves with its client once the client holds the room's full state.
section: Client API
order: 1
api: Client API
kind: function
since: "5.0"
---

The **`connect()`** function connects to the room at a room URL, such as `https://rooms.irt.io/my-game/main`, and resolves with a [`RoomClient`](/docs/client/room-client) once the client holds the room's full state. It takes a URL and an init object, as `fetch()` takes a URL and a `RequestInit`.

## Syntax

```ts nocheck
connect(input)
connect(input, init)
```

### Parameters

`input`
: A string or a `URL`: the whole room URL, such as `"https://rooms.irt.io/my-game/main"`, which is the [project URL](/docs/guides/concepts#rooms) followed by the room ID. `ws:` and `wss:` URLs name the same rooms as `http:` and `https:`.

`init` Optional
: An object with any of these properties:

  `type`
  : A string: the [room type](/docs/guides/concepts#rooms) the client expects, the one whose schema `schema` is. A connection that creates its room creates it of this type. Defaults to `"default"`. With `schemas`, it's only the type a room created by connecting gets, and must be one of `schemas`' keys; it defaults to `"default"` if `schemas` has it, and to its first key otherwise.

  `token`
  : A string: a player token from your backend. Or a function that returns one, or a `Promise` of one, which the client calls on every connect and reconnect, so a page can stay open longer than a token lasts; see [Player tokens](/docs/http/player-tokens#giving-the-client-a-token). Without one, the client joins as a guest; see [Guests](#guests).

  `guest`
  : A string: where a guest's token is kept. `"tab"` keeps it in `sessionStorage`, so each tab is its own player, a duplicated tab included, and `"browser"` keeps it in `localStorage`, so every tab of the browser is one player. Unused with a `token`. Defaults to `"tab"`.

  `schema`
  : A [`Schema`](/docs/room/schema): what `defineSchema()` returns, from the same module the room uses. It types `room.state`, `room.private` and `room.calls`. Defaults to the empty schema.

  `schemas`
  : An object whose keys are room types and whose values are their schemas, in place of `schema`, for a room whose type the page doesn't know, such as one a [join code](/docs/client/joinbycode) names. The client takes the schema of the room's type before the room's state arrives, and [`room.type`](/docs/client/room-client/type) says which it was. A room of a type left out closes the connection with 4015. See [Joining a room of any type](#joining-a-room-of-any-type).

  `timeout`
  : A number: the milliseconds the first connection may take to become ready, waking included. Defaults to 15000.

  `signal`
  : An `AbortSignal` that aborts connecting. It has no effect once the client is ready; call [`close()`](/docs/client/room-client/close) then instead.

  `targets`
  : An object whose keys are room types and whose values are their schemas: the room types a handoff may take the player to. A type left out gets the empty schema. See [Lobbies and parties](/docs/room/guides/lobbies).

  `calls`
  : An object with a `wait` property, a boolean: the default for [`calls`](/docs/client/room-client/calls)' own `wait`. `{ wait: false }` rejects every call made while the client reconnects at once, rather than holding it until the client is back, unless the call passes `wait: true`. Defaults to `{ wait: true }`.

  `init` can also be a `DevConnectInit` from `@irtio/client/dev`, which adds development hooks to these properties:

  `dial`
  : A function that opens the transport, called with the room URL on every connect and reconnect, as [`dialWebSocket()`](/docs/client/dialwebsocket) describes. [`simulateNetwork()`](/docs/client/simulatenetwork) returns one. Defaults to WebTransport, then WebSocket.

  `fetch`
  : A function that replaces the global `fetch()` for the client's player data, collection and leaderboard requests, for tests. `@irtio/testing` passes one. Defaults to the global `fetch()`.

  `clock`
  : An object with `now()`, `setTimeout()` and `clearTimeout()` methods: the clock and timers the client runs on, for tests. `@irtio/testing` passes one. Defaults to `performance.now()` and the platform's timers.

  `follow`
  : A function that makes the client a handoff connects to the next room, called with that room's URL and the `DevConnectInit` the client would use, and returning a `RoomClient`, for tests. `@irtio/testing` passes one, so a test client follows its player. Defaults to a new `RoomClient` with that init.

  `random`
  : A function returning a number from 0 up to 1, which spreads out reconnect attempts, so a test can reconnect at the same time every run. `@irtio/testing` passes the `random` given to `connect()`. Defaults to `Math.random()`.

### Return value

A `Promise` that resolves with the `RoomClient`, typed as a `ReadyRoomClient`: the same client with `state` and `private` typed as set, since it has been ready. Its type parameters are the schema's state kind, private kind and calls, not the schema; the [Description](/docs/client/room-client#description) of `RoomClient` shows how to name the type.

With `schemas`, it's typed as `RoomClientOfSchemas<typeof schemas>`: a client typed for each type's schema, which checking `room.type` tells apart.

### Exceptions

`TypeError`
: Rejects with this if `input` is a relative URL, such as `"main"`, with a message saying to pass the whole URL; if its path doesn't end in a project and a room ID; or if it isn't an `http:`, `https:`, `ws:` or `wss:` URL. Also if `token` is neither a string nor a function, such as a `Promise` passed in place of a function. Throws this if `init` has both `schema` and `schemas`, if `schemas` is empty, or if `type` isn't one of its keys.

[`IrtError`](/docs/client/irt-error)
: Rejects with this if the client doesn't become ready. Its `name` is `NetworkError`, with code 0, if neither WebTransport nor WebSocket reached the room, if the runtime has no global `WebSocket`, as in Node before 24, or if a `token` function threw, rejected, or returned an empty string or something other than a string the first time, with what it threw as `cause`. It's named for the close code, with that code as its `code`, if the router closes with a code the client doesn't reconnect after, such as a `VersionError` for 4004. It's a `TimeoutError`, with code 0, if `timeout` passes first, a `token` function that never returns included, and an `AbortError`, with code 0, if `signal` aborts. See [Errors and close codes](/docs/client/errors#connect).

## Description

`connect()` resolves after the room is running and the client holds its full state, so `room.state` and `room.private` are set. After that, the client reconnects by itself whenever the connection drops with a code that allows it, and fires a [`reconnecting` event](/docs/client/room-client/reconnecting-event) and an [`open` event](/docs/client/room-client/open-event) as it does.

`connect(input, init)` is `new RoomClient(input, init).ready`. The room's [`waking` event](/docs/client/room-client/waking-event) fires before `connect()` resolves, so to show that a room is starting, construct the `RoomClient`, add the listener and await its [`ready`](/docs/client/room-client/ready).

`timeout` counts waking, which a caller can't see. An `AbortSignal.timeout(ms)` as the `signal` works too.

A room of another type than `type`, or a type the live build doesn't have, closes the connection with 4015, which reloading doesn't fix; its reason names the room's type. Pass `type` for every room that isn't of the `default` type when you connect to it by URL, such as one `createRoom()` made with a `type`. A handoff's own client already has it. A page that can't know the type, such as one joining by code, passes `schemas` instead: the room's first reply names its type, and the client decodes the room with that type's schema.

`schemas` needs a room built with `@irtio/room` 5.5 or later under `irt dev` and self-hosting; the hosted router reads it for any build. A room host from before 5.5 can't read the types offered, so the client connects again with the `default` schema of `schemas`, or rejects with a `NotSupportedError` saying to update `@irtio/room` if it has none.

### Transports

The client connects with WebTransport at the room URL itself, with one bidirectional stream for reliable messages and datagrams for unreliable ones. If WebTransport isn't available, doesn't connect within 3 seconds, or connects and then fails before the room answers, the client uses WebSocket at the room URL, with `wss:` for `https:`, and stays on WebSocket for later reconnects. Node has no WebTransport, so it uses WebSocket.

### Guests

Without a `token`, the router mints a guest token with a player ID of `guest:<random>`. The client keeps it in `sessionStorage` under `irt.guest.<project>`, `<project>` being the project's slug, and sends it on every connect, so each tab is its own guest: it keeps its player ID across reconnects and reloads of that tab, and a new tab is a new player. A duplicated tab, or one opened without `noopener`, starts with a copy of `sessionStorage`; the client sees that the first tab still holds the token, with a [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API), and mints a new guest. Where there's no `sessionStorage` or it's blocked, the token is kept in memory. The token lasts 30 days, and the router renews it on each connect.

With `guest: "browser"`, the token is kept in `localStorage` under the same key, so every tab of the browser is one guest, across browser restarts too. Two clients that are the same player can't be in one room: the router closes the older with 4012. See [Games without a backend](/docs/guides/no-backend#guests).

## Examples

### Joining a table with its schema

The client passes the schema the room uses, so `room.state` is typed, and reloads for the new build when the room refuses an older page.

```ts
// join-table.ts
import { connect, defineSchema, entity, IrtError, reloadForNewBuild } from "@irtio/client";

const Table = entity("table", { round: "u16" });
const schema = defineSchema({ state: Table });

try {
  const room = await connect("https://rooms.irt.io/my-game/main", { schema, timeout: 20_000 });
  console.log(`round ${room.state.round}`);
} catch (e) {
  if (e instanceof IrtError && e.name === "VersionError") reloadForNewBuild();
  else throw e;
}
```

### Cancelling a join

A cancel button on the loading screen aborts connecting, and the client rejects with an `AbortError`.

```ts
// cancel-join.ts
import { connect, IrtError } from "@irtio/client";

const joining = new AbortController();
document.querySelector("#cancel")?.addEventListener("click", () => joining.abort());

try {
  const room = await connect("https://rooms.irt.io/my-game/lobby", { signal: joining.signal });
  console.log(`joined as ${room.player}`);
} catch (e) {
  if (e instanceof IrtError && e.name === "AbortError") console.log("back to the menu");
  else throw e;
}
```

### Connecting to a room of another type

A match room isn't of the `default` type, so the client says which type it expects, with that type's schema.

```ts
// join-match.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Match = entity("match", { round: "u8" });
const matchSchema = defineSchema({ state: Match });

export async function joinMatch(url: string) {
  const match = await connect(url, { type: "match", schema: matchSchema });
  console.log(`round ${match.state.round} of ${match.id}`);
  return match;
}
```

### Joining a room of any type

A join box takes the code of a lobby or of a match. The page passes both schemas, and checks the room's type to know which it joined.

```ts
// join-box.ts
import { connect, defineSchema, entity, joinByCode } from "@irtio/client";

const Hall = entity("hall", { seats: "u8" });
const Match = entity("match", { round: "u8" });
const schemas = {
  default: defineSchema({ state: Hall }),
  match: defineSchema({ state: Match }),
};

export async function joinByBox(code: string) {
  const url = await joinByCode("https://rooms.irt.io/my-game/", code);
  const room = await connect(url, { schemas });
  if (room.type === "match") console.log(`round ${room.state.round}`);
  else console.log(`${room.state.seats} seats in the lobby`);
  return room;
}
```

## See also

- [`RoomClient`](/docs/client/room-client)
- [`createRoom()`](/docs/client/createroom), for a room URL to connect to
- [Errors and close codes](/docs/client/errors#connect), for every way it rejects
- [Node clients and bots](/docs/client/guides/node)
- [Games without a backend](/docs/guides/no-backend)
