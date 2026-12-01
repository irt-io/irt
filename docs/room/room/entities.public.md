---
title: "Room: entities property"
description: The entities read-only property of the Room interface is the room's Entities, which create, find and delete its entities.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`entities`** read-only property of the [`Room`](/docs/room/room) interface is the room's [`Entities`](/docs/room/entities): the entities in its room state, and the methods that create, find, delete and give them owners.

## Value

An [`Entities`](/docs/room/entities) object.

## Description

Entities are room state: they survive hibernation and room host crashes, and sync to every connection whose interest includes them. After a wake they're new objects, so code that keeps references to them, such as in [`room.data`](/docs/room/room/data), looks them up again in [`onWake()`](/docs/room/room-definition/onwake).

`room.entities` doesn't hold presence entries or private state. `get(0)` and `all()` of the shared state kind give [`room.state`](/docs/room/room/state), but `count` doesn't include it.

## Examples

### Dropping loot where a monster fell

Each hit takes 10 hit points from a monster. A monster with none left is deleted, and loot appears where it stood.

```ts
// loot.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Monster = entity("monster", { name: "string", x: "f32", y: "f32", hp: "u16" }, { key: "name" });
const Loot = entity("loot", { x: "f32", y: "f32", item: "string" });

export default defineRoom({
  schema: defineSchema({ entities: [Monster, Loot] }),
  onCreate({ room }) {
    room.entities.create(Monster, { name: "troll", x: 40, y: 12, hp: 30 });
  },
  onMessage(message, { room }) {
    const hit = message as { type?: string; monster?: string };
    if (hit.type !== "hit" || typeof hit.monster !== "string") return;
    const monster = room.entities.get(Monster, hit.monster);
    if (!monster) return;
    monster.hp = Math.max(0, monster.hp - 10);
    if (monster.hp === 0) {
      room.entities.create(Loot, { x: monster.x, y: monster.y, item: "gold" });
      room.entities.delete(monster);
    }
  },
});
```

## See also

- [`Entities`](/docs/room/entities)
- [State sync and interest](/docs/room/guides/state-sync)
