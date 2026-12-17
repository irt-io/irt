---
title: "RoomDefinition: fetch() hook"
description: The fetch() hook of a room definition answers an HTTP request sent to the room through the server API.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`fetch()`** hook of a [room definition](/docs/room/room-definition) answers an HTTP request your backend sends to the room through the server API, at `/projects/{p}/rooms/{id}/fetch/*`. It takes a `Request` and returns a `Response`, as a Worker's or Deno's `fetch` handler does.

## Syntax

```ts nocheck
defineRoom({
  fetch(request, { room, env, signal }) {},
});
```

### Parameters

`request`
: The `Request`. Its URL is `https://room.invalid` followed by the path below `/fetch` and the query, so for `/projects/p/rooms/r/fetch/scores?top=3` it's `https://room.invalid/scores?top=3` and `new URL(request.url).pathname` is `/scores`. It has the method, the headers the server API passes on and the body.

`context`
: A [`HookContext`](/docs/room/hook-context): the [`Room`](/docs/room/room), `env` and `signal`.

### Return value

A `Response`, or a `Promise` of one. The server API answers with its status, the headers it passes on, and its body.

### Exceptions

If `fetch()` throws, or its promise rejects, the server API answers with an [error](/docs/http#errors), an `application/problem+json` body with code `room_error`:

- For a [`CallRejected`](/docs/room/call-rejected), an expected refusal, the status is 422, the `detail` is `fetch rejected the request: ` and the error's message, and the room doesn't log it.
- For any other error, or a return value that isn't a `Response`, the status is 500, the `detail` is `fetch threw: ` and the error's message, and the room logs it.

The room keeps running either way.

## Description

The request comes from your backend with its API key, not from a player, so `fetch()` is where a backend grants an item, ends a match or reads something only the room knows. A request wakes a hibernated room first.

`fetch()` is never reachable from a browser. The server API needs your API key, which a page must never hold, answers a request without it `401 unauthorized` before the room wakes or runs any code, and sends your pages no CORS headers. [`irt dev`](/docs/tools/dev-tools) refuses a browser's request to its fetch route with the same `401`, though it needs no key. To serve a file to browsers, such as a share image, a favicon or a thumbnail, put it in a [public file field](/docs/room/guides/player-data#public-files), which is served without the room.

The server API passes on these parts of the request, and refuses or drops the rest:

- The method: `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`. Any other answers 405.
- The path below `/fetch` as it was sent, still percent-encoded, and the query.
- The headers `accept`, `accept-language`, `content-type`, `idempotency-key`, `if-match`, `if-modified-since`, `if-none-match`, `if-unmodified-since`, `user-agent` and any starting with `x-`, but for `x-forwarded-*`, `x-irt-*` and `x-real-ip`; at most 32 of them. The API key in `authorization` and cookies never reach the room.
- A body of at most 1 MiB (`MAX_FETCH_BODY`). A larger one answers `413 too_large`.

Of the response it passes on the status, the headers `cache-control`, `content-language`, `content-type`, `etag`, `last-modified`, `location`, `retry-after` and those starting with `x-`, and a body of at most 1 MiB. A larger body answers `502 room_error`, and the room logs it. Bodies are buffered, not streamed.

`fetch()` runs between ticks, as the request arrives. In it, [`room.tick`](/docs/room/room/tick) is the number of the last tick run. What it changes is room state as usual. A room that calls [`room.hibernate()`](/docs/room/room/hibernate) from `fetch()` still sends its response, and what `fetch()` wrote is in the room state it saves.

A room without `fetch()` answers every request with `404 not_found`.

## Examples

### Granting an item from a backend

[`room.private()`](/docs/room/room/private) with a player ID works whether or not the player is connected, so a purchase made on the web reaches the player's inventory. The backend sends `POST /projects/{p}/rooms/{id}/fetch/grant` with the player in the body.

```ts
// grants.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Inventory = entity("inventory", { lanterns: "u16" });

export default defineRoom({
  schema: defineSchema({ private: Inventory }),
  async fetch(request, { room }) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/grant") return new Response("not found", { status: 404 });
    const { player } = (await request.json()) as { player?: unknown };
    if (typeof player !== "string") return Response.json({ error: "player must be a string" }, { status: 400 });
    const inventory = room.private(player, { create: true });
    inventory.lanterns += 1;
    return Response.json({ lanterns: inventory.lanterns });
  },
});
```

## See also

- [Server API](/docs/http)
- [`calls`](/docs/room/room-definition/calls), for requests from players
