---
title: "RoomDefinition: tickRate property"
description: The tickRate property of a room definition gives the room ticks, run that many times a second.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`tickRate`** property of a [room definition](/docs/room/room-definition) gives the room ticks: it runs [`onTick()`](/docs/room/room-definition/ontick) that many times a second and sends what changed once per tick.

## Value

An integer from 1 to 120, the ticks per second. Without one, the room has no ticks.

### Exceptions

`RangeError`
: Thrown if `tickRate` isn't an integer from 1 to 120.

`Error`
: Thrown if the definition has no `tickRate` but has [`onTick()`](/docs/room/room-definition/ontick), a [`stepper`](/docs/room/room-definition/stepper), a [`history`](/docs/room/room-definition/history) or a [bot behaviour](/docs/room/room-definition/bots) with a `tick()` method. The types reject those too.

[`defineRoom()`](/docs/room/defineroom) throws both when it checks the definition.

## Description

Give a room a `tickRate` when it simulates: something changes every moment whether or not players act, as in physics, movement that clients predict or interpolate, or a timer counted in ticks.

Leave it out when the room only changes because a player did something, as in a board, card or turn-based game, a chat or a shared editor. A room without ticks sends what its code changed as soon as that code yields, so a move reaches the other players one round trip after the player made it, and it costs nothing while nothing happens. Under a steady stream of writes it sends at most one update every 16 milliseconds, gathering what changed since, and holds the replies to the calls that changed it for that update; a write after a quiet spell still goes out at once. Its [`room.tick`](/docs/room/room/tick) stays 0 and [`room.tickRate`](/docs/room/room/tickrate) is 0.

Ticks run with a fixed timestep, `1 / tickRate` seconds, which `onTick()` and the stepper get as `dt`. After a stall a room runs at most 4 ticks to catch up and drops the rest. Ticks stop while the room is hibernated.

## Examples

### Timing a race at 30 ticks a second

A race adds each tick's `dt` to its elapsed time, so its clock moves on 30 times a second.

```ts
// race.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Race = entity("race", { lap: "u8", elapsed: "f64" });

export default defineRoom({
  schema: defineSchema({ state: Race }),
  tickRate: 30,
  onTick({ room, dt }) {
    room.state.elapsed += dt;
  },
});
```

## See also

- [With or without ticks](/docs/room/one-page#with-or-without-ticks)
- [`Room.tick`](/docs/room/room/tick)
- [Ticks](/docs/room/one-page#ticks)
