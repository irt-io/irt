---
title: "RoomClient: id property"
description: The id read-only property of the RoomClient interface is the room ID, the last segment of the room's URL.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`id`** read-only property of the [`RoomClient`](/docs/client/room-client) interface is the ID of the room the client connects to, the last segment of its [`url`](/docs/client/room-client/url).

## Value

A string, decoded from the URL, so a room ID with a space in it has the space rather than `%20`.

## Description

The ID is the room's within its project: the room's own [`room.id`](/docs/room/room/id) is the same string. Built into a room URL under the room's [project URL](/docs/client/room-client/project), as `new URL(room.id, room.project)`, it names the same room again.

## Examples

### Remembering the last room

A player who reloads the page goes back to the room they were in.

```ts
// last-room.ts
import { connect } from "@irtio/client";

const PROJECT = "https://rooms.irt.io/my-game/";
const room = await connect(new URL(localStorage.getItem("lastRoom") ?? "main", PROJECT));
localStorage.setItem("lastRoom", room.id);
```

## See also

- [`RoomClient.url`](/docs/client/room-client/url)
- [`Room.id`](/docs/room/room/id)
