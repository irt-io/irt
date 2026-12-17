---
title: "RoomClient: url property"
description: The url read-only property of the RoomClient interface is the room's URL, absolute.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`url`** read-only property of the [`RoomClient`](/docs/client/room-client) interface is the URL of the room the client connects to, absolute.

## Value

A string: an `http:` or `https:` URL whose path ends in the project and the room ID, such as `"https://rooms.irt.io/my-game/main"`.

## Description

`url` is the URL the client was given, which is always a whole room URL. A `ws:` or `wss:` URL names the same room as `http:` or `https:`, and `url` holds it as `http:` or `https:`. The query and fragment are dropped.

A room URL is for connecting. Opened in a browser, it shows an error page, not the game, so share the game's own page instead, with the room in its query.

## Examples

### Building a room URL from a room ID

A Node script builds the URL of the room it was named under the project URL, and `url` shows it in its `https:` form.

```ts
// resolve.ts
import { connect } from "@irtio/client";

const PROJECT = "wss://rooms.irt.io/my-game/";
const room = await connect(new URL("main", PROJECT));
console.log(room.url); // "https://rooms.irt.io/my-game/main"
```

## See also

- [`RoomClient.id`](/docs/client/room-client/id)
- [`RoomClient.project`](/docs/client/room-client/project)
- [Room URLs](/docs/client/one-page#room-urls)
