---
title: "Entities: all() method"
description: The all() method of the Entities interface returns an iterator, not an array, over every entity of a kind.
section: Room API
order: 1
api: Room API
interface: Entities
kind: method
since: "5.0"
---

The **`all()`** method of the [`Entities`](/docs/room/entities) interface returns an iterator, not an array, over every entity of a kind.

## Syntax

```ts nocheck
all(kind)
```

### Parameters

`kind`
: The kind of entities to visit.

### Return value

An iterator of [`RoomEntity`](/docs/room/room-entity) objects of `kind`, typed as that kind. For the shared state kind it yields [`room.state`](/docs/room/room/state). It yields nothing for a kind with no entities.

> [!NOTE]
> The iterator isn't an array. It has no `length`, so `room.entities.all(Car).length` is `undefined`, not a count, and arithmetic with it gives `NaN` without an error. TypeScript reports it, but a test run that doesn't type-check passes. Loop over the iterator with `for...of`, or spread it into an array, `[...room.entities.all(Car)]`, to count, sort, index or test every entity.

### Exceptions

None.

## Description

`all()` visits every entity of the kind on each call. In a stepper, which runs every tick, loop with it over the few kinds that move, and reach everything else by ID or key with [`get()`](/docs/room/entities/get).

Each call returns a new iterator, which one pass uses up: spread it once and keep the array when you need the entities more than once. [`count`](/docs/room/entities/count) is every entity of every kind; the length of the spread array is the count of one kind.

## Examples

### Regrowing trees over time

```ts
// forest.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Tree = entity("tree", { x: "f32", y: "f32", wood: "u8" });

export default defineRoom({
  tickRate: 1,
  schema: defineSchema({ entities: [Tree] }),
  onTick({ room }) {
    for (const tree of room.entities.all(Tree)) {
      if (tree.wood < 10) tree.wood += 1;
    }
  },
});
```

### Ending a race when every car finishes

To count the cars and check each of them, the room spreads the iterator into an array.

```ts
// finish.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Car = entity("car", { lane: "u8", x: "f32", finished: "bool" });

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Car] }),
  onJoin(connection, { room }) {
    const lane = [...room.entities.all(Car)].length;
    room.entities.create(Car, { lane }, { owner: connection.player });
  },
  onTick({ room }) {
    const cars = [...room.entities.all(Car)];
    if (cars.length > 0 && cars.every((car) => car.finished)) {
      room.broadcast({ type: "race-over" });
      for (const car of cars) room.entities.delete(car);
    }
  },
});
```

`[...room.entities.all(Car)].length` gives each new car the next lane. Without the spread, `lane` would be `undefined` rather than a number.

## See also

- [`Entities.get()`](/docs/room/entities/get)
- [`Entities.count`](/docs/room/entities/count)
