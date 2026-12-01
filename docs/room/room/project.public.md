---
title: "Room: project property"
description: The project read-only property of the Room interface is the slug of the project the room belongs to.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`project`** read-only property of the [`Room`](/docs/room/room) interface is the slug of the project the room belongs to.

## Value

A string: the project's slug, as in the room's URL, `https://rooms.irt.io/<project>/<room ID>`.

## Description

Every room of a project has the same `project`, whatever its room type or build. Under `@irtio/testing` it's `"test"` unless the test host is given a `project`.

## Examples

### Logging with the project and room

A structured log line that names the project and room stands out among many rooms' logs.

```ts
// log.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onMessage(message, { room, connection }) {
    if (typeof message !== "string") {
      console.warn(JSON.stringify({ project: room.project, room: room.id, player: connection.player, msg: "unexpected message" }));
    }
  },
});
```

## See also

- [`Room.id`](/docs/room/room/id)
- [Concepts](/docs/guides/concepts#your-account)
