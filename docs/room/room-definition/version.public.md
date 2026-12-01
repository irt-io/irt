---
title: "RoomDefinition: version property"
description: The version property of a room definition is the version of the room's room state format.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`version`** property of a [room definition](/docs/room/room-definition) is the version of the room's room state format. A build that changes the shape of room state increments it and adds a [migration](/docs/room/room-definition/migrations) to the new version.

## Value

A number. Defaults to 1.

## Description

Room state is saved with the version of the build that wrote it. When a room wakes with room state at an older version, it runs through each migration in turn, from the saved version to this one. A missing migration stops the room with a reason that says which.

Fields the build declares and the room state lacks get their defaults, so adding a field or a kind doesn't need a new version. Renaming, removing or changing the type of one does: a kind or field the build doesn't declare, or a value of the wrong type, stops the room.

There are no down migrations. `irt build` records `version` in the build, and when a rollback makes an older build live, a room whose room state is at a newer version wakes from the room state kept from before its migration; see [New builds](/docs/room/guides/hibernation#new-builds).

Each room type has its own `version` and migrations.

## Examples

### Migrating plants to version 2

Version 2 stores a plant's water as a fraction rather than a byte, so its migration converts every plant entity.

```ts
// garden.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

// Version 1 stored water as "u8"; version 2 stores it as "f32".
const Plant = entity("plant", { water: "f32" });

export default defineRoom({
  schema: defineSchema({ entities: [Plant] }),
  version: 2,
  migrations: {
    2: (data) => ({
      ...data,
      entities: data.entities.map((e) => (e.kind === "plant" ? { ...e, values: { water: Number(e.values.water) / 255 } } : e)),
    }),
  },
});
```

## See also

- [`RoomDefinition.migrations`](/docs/room/room-definition/migrations)
- [Room state and migrations](/docs/room/one-page#room-state-and-migrations)
