---
title: "RoomDefinition: bots property"
description: The bots property of a room definition declares the behaviours the room's bots run, by name.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`bots`** property of a [room definition](/docs/room/room-definition) declares the behaviours the room's bots run, by the name [`room.bots.add()`](/docs/room/bots/add) and [`room.bots.fill()`](/docs/room/bots/fill) take. A bot is a player the room's code drives instead of a person.

## Value

An object whose keys are behaviour names and whose values are objects with these optional methods:

`start(bot, context)`
: Runs when the bot is added, and again after each wake, after [`onWake()`](/docs/room/room-definition/onwake). `context` is a [`HookContext`](/docs/room/hook-context), with `room`.

`tick(bot, context)`
: Runs each tick before the [stepper](/docs/room/room-definition/stepper), for each bot in the order they were added. `context` is a [`HookContext`](/docs/room/hook-context) with `room` and `dt`, the fixed timestep in seconds. Only a room with a [`tickRate`](/docs/room/room-definition/tickrate) may have a behaviour with one.

Both must be synchronous.

### Exceptions

`Error`
: Thrown if a behaviour has a `tick()` method in a room without a `tickRate`, when [`defineRoom()`](/docs/room/defineroom) checks the definition.

## Description

A behaviour that throws, or returns a promise, has the error logged and its bot removed, and the room keeps running. So does a bot whose `data` stops being JSON or grows over `MAX_BOT_DATA`, 4 KB.

With a stepper, `tick()` sets `bot.input`, and the stepper gets it under the bot's player ID, without `parseInput()`. Without a stepper, a behaviour changes entities itself. A room without ticks plays its bots from its own hooks, such as [`onMessage()`](/docs/room/room-definition/onmessage) for a turn, or [`onAlarm()`](/docs/room/room-definition/onalarm) for a bot that waits before it moves.

Bots are room state: their IDs, names, statuses, behaviours and `data` come back after a wake or a room host crash. A room holds at most 64 bots (`MAX_BOTS`). See [Bots](/docs/room/guides/bots) for seats, filling and what bots can't do.

## Examples

### Adding a practice opponent

The room adds a bot in `onCreate()` whose paddle follows the ball each tick, for a player to practise against.

```ts
// practice.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Paddle = entity("paddle", { owner: "string", y: "f32" }, { key: "owner" });
const Ball = entity("ball", { y: "f32" });

export default defineRoom({
  schema: defineSchema({ entities: [Paddle], state: Ball }),
  tickRate: 30,
  bots: {
    wall: {
      start(bot, { room }) {
        if (!room.entities.get(Paddle, bot.player)) room.entities.create(Paddle, { owner: bot.player, y: 240 });
      },
      tick(bot, { room, dt }) {
        const paddle = room.entities.get(Paddle, bot.player);
        if (paddle) paddle.y += Math.sign(room.state.y - paddle.y) * Math.min(Math.abs(room.state.y - paddle.y), 200 * dt);
      },
    },
  },
  onCreate({ room }) {
    room.bots.add("wall", { name: "Wall" });
  },
});
```

## See also

- [`Bots`](/docs/room/bots), for adding and removing bots
- [Bots](/docs/room/guides/bots)
