---
title: "RoomClient: project property"
description: The project read-only property of the RoomClient interface is the room's project URL, its URL without the room ID.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`project`** read-only property of the [`RoomClient`](/docs/client/room-client) interface is the URL of the room's project: its URL without the room ID.

## Value

A string: the room's [`url`](/docs/client/room-client/url) without its room ID, ending in `/`, such as `"https://rooms.irt.io/my-game/"`.

## Description

The project URL comes from the URL the client connected to. Pass it to [`createRoom()`](/docs/client/createroom), [`dataClient()`](/docs/client/dataclient) and the other calls that take a project URL, or build another room's URL under it with `new URL(id, room.project)`, to reach the same project from code that was given only a room URL, such as a Node bot.

## Examples

### Opening a second room of the same project

A Node bot that was given one room's absolute URL connects to the project's lobby too.

```ts
// bot.ts
import { connect } from "@irtio/client";

const match = await connect("https://rooms.irt.io/my-game/match-17");
const lobby = await connect(new URL("lobby", match.project));
console.log(`in ${match.id} and ${lobby.id}`);
```

## See also

- [`RoomClient.url`](/docs/client/room-client/url)
- [Room URLs](/docs/client/one-page#room-urls)
- [Node clients and bots](/docs/client/guides/node)
