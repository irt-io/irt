---
title: "Room: stateSize property"
description: The stateSize property of the Room interface is room state's encoded size in bytes, which writes can't grow past the room's stateLimit.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.6"
---

The **`stateSize`** read-only property of the [`Room`](/docs/room/room) interface is room state's encoded size in bytes: the size it had when last written to the store, with the writes to entities, `room.state` and private state since.

## Value

A number of bytes. It can be more than [`room.stateLimit`](/docs/room/room/statelimit) after growth that isn't checked as it happens, such as a migration, `json` values changed in place or what a stepper's `save()` returns, until the next save measures it.

## Description

A write that would grow room state past [`room.stateLimit`](/docs/room/room/statelimit) throws a `RangeError` and changes nothing: creating an entity, setting a `bytes`, `string` or `json` field, or a `patch()` that lengthens a `bytes` field. Writes that shrink it or keep its size always work, so a room over its limit keeps running and can make room by deleting or shrinking entities. Left uncaught in `onTick()`, a stepper's step, `onCreate()` or `onWake()`, the error stops the room, as any throw there does.

Sizes are encoded bytes before compression: a `bytes` field counts its length, and the DEFLATE that shrinks large state updates on the wire doesn't apply. See [Limits](/docs/room/guides/room-state#limits).

## Examples

### Refusing an edit that doesn't fit

A building game checks room state before an edit that grows a chunk, and tells the player when the world is full.

```ts
// world.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Chunk = entity("chunk", { blocks: "bytes" });

export default defineRoom({
  schema: defineSchema({ entities: [Chunk] }),
  onMessage(message, { room, connection }) {
    const { chunk, offset, block } = message as { chunk: number; offset: number; block: number };
    const target = room.entities.get(chunk);
    if (!target) return;
    try {
      target.patch("blocks", offset, new Uint8Array([block]));
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      room.send(connection, { full: true, used: room.stateSize, limit: room.stateLimit });
    }
  },
});
```

## See also

- [`Room.stateLimit`](/docs/room/room/statelimit)
- [Room state and the managed store](/docs/room/guides/room-state#limits)
- [Limits](/docs/hosting/limits)
