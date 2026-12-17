---
title: "Room: data property"
description: The data read-only property of the Room interface is a plain object for the room's own derived data, not synced and not saved in room state.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`data`** read-only property of the [`Room`](/docs/room/room) interface is a plain object for the room's own derived data, such as lookup tables built from its entities. It isn't synced to clients and isn't saved in room state.

## Value

The object the definition's `data()` returns, or `{}` when the definition has none. `data()` also types it: `room.data` has `data()`'s return type in every hook. The property itself can't be replaced; set its properties.

## Description

`room.data` starts as a new `data()` result each time the room starts or wakes: on create, after hibernation and after a room host restart. Build what it holds in [`onCreate()`](/docs/room/room-definition/oncreate), and again in [`onWake()`](/docs/room/room-definition/onwake). It holds entity objects safely, since entities are new objects after a wake and so is `room.data`.

Use `room.data` rather than variables at the top level of the room module. A room host loads the module once and runs many rooms of one build in one process, so a module-level variable, or one in any module it imports:

- is shared by every room in that room host, which start, hibernate and stop independently of each other
- outlives a room that hibernates, holding whatever it left there, and doesn't follow the room when it wakes in another room host
- is lost when the room host restarts, crashes or drains

Keep constants, schemas, steppers and other code that reads no room's data at module level. A cache whose entries depend only on their inputs, such as navigation meshes built from a terrain, may stay there too, since every room gets the same answer from it, but bound it, as a cache of the 100 most recently used entries is, since every room of the build in that room host fills it. A bundled engine that keeps its world or its state in module variables needs one instance per room: create it in `onCreate()` and `onWake()` and keep it in `room.data`.

Keep game state, which must survive hibernation, in entities, [`room.state`](/docs/room/room/state) and private state, not in `room.data`. That includes anything queued between hooks, such as the players' intents for the next tick: `room.data` starts empty again after a wake, so a queue kept there loses what was in it when the room hibernated. Steppers don't get `room`; see [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups) for data a stepper needs.

## Examples

### Indexing players' avatars by owner

A map from player to avatar entity saves a scan of every avatar on each message. It's rebuilt on wake, when the entities are new objects.

```ts
// avatars.ts
import { defineRoom, defineSchema, entity, type Room, type RoomEntity } from "@irtio/room";

const Avatar = entity("avatar", { owner: "string", x: "f32", y: "f32" });
type A = RoomEntity<typeof Avatar>;

function index(room: Room<any, any, { byOwner: Map<string, A> }>) {
  room.data.byOwner = new Map([...room.entities.all(Avatar)].map((a) => [a.owner, a]));
}

export default defineRoom({
  schema: defineSchema({ entities: [Avatar] }),
  data: () => ({ byOwner: new Map<string, A>() }),
  onWake: (_wake, { room }) => index(room),
  onJoin(connection, { room }) {
    if (room.data.byOwner.has(connection.player)) return;
    room.data.byOwner.set(connection.player, room.entities.create(Avatar, { owner: connection.player }));
  },
  onMessage(message, { room, connection }) {
    const move = message as { x?: number; y?: number };
    const avatar = room.data.byOwner.get(connection.player);
    if (!avatar || typeof move.x !== "number" || typeof move.y !== "number") return;
    avatar.x = move.x;
    avatar.y = move.y;
  },
});
```

## See also

- [Room data and module scope](/docs/room/one-page#room-data-and-module-scope)
- [`Room.entities`](/docs/room/room/entities)
- [What is saved](/docs/room/guides/hibernation#what-is-saved)
