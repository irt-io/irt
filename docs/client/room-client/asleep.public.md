---
title: "RoomClient: asleep property"
description: The asleep read-only property of the RoomClient interface says whether the room sleeps while the router holds the client's connection.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: property
since: "5.0"
---

The **`asleep`** read-only property of the [`RoomClient`](/docs/client/room-client) interface says whether the room is asleep: hibernated while the router holds the client's connection open.

## Value

A boolean. It's `true` from the [`sleep` event](/docs/client/room-client/sleep-event) until the room wakes or the connection drops, and `false` otherwise.

## Description

A room sleeps when its code calls [`room.hibernate({ keepConnections: true })`](/docs/room/room/hibernate). While it sleeps, the connection stays open and [`readyState`](/docs/client/room-client/readystate) stays `"open"`. Messages, calls and owner writes the client sends meanwhile wake the room and reach it after; unreliable messages and inputs are dropped. The client pings every 15 seconds instead of every 2.

When the room wakes, `asleep` is `false` again and the [`wake` event](/docs/client/room-client/wake-event) fires, once the client holds the room's full state. Until then it stays `true`, so a page that reads it each frame doesn't draw the state from before the sleep as live.

## Examples

### Showing a sleeping board

A turn-based board game's room sleeps between moves. The client shows that the room is waiting, and the next move wakes it.

```ts
// board.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/main");
const show = () => console.log(room.asleep ? "Waiting for the next move" : "Your move");
room.addEventListener("sleep", show);
room.addEventListener("wake", show);
show();
```

## See also

- [`sleep` event](/docs/client/room-client/sleep-event)
- [`Room.hibernate()`](/docs/room/room/hibernate), the room's side
- [Sleeping rooms](/docs/room/guides/hibernation#sleeping-rooms)
