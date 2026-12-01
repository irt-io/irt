---
title: Bots
description: The Bots interface of the Room API holds a room's bots, players that room code drives without a connection.
section: Room API
order: 1
api: Room API
interface: Bots
kind: interface
since: "5.0"
---

The **`Bots`** interface of the [Room API](/docs/room) holds a room's bots: players that room code drives, which take seats and appear in presence but have no connection. A room's `room.bots` is one.

A `Bots` is iterable: `for (const bot of room.bots)` visits each [`Bot`](/docs/room/bot) in the order they were added.

## Instance properties

[`Bots.size`](/docs/room/bots/size)
: The number of bots in the room. Read only.

## Instance methods

[`Bots.get()`](/docs/room/bots/get)
: Returns the bot with a player ID, or `undefined`.

[`Bots.add()`](/docs/room/bots/add)
: Adds a bot running a behaviour the room declares.

[`Bots.remove()`](/docs/room/bots/remove)
: Removes a bot, running `onPlayerLeave()` for it.

[`Bots.fill()`](/docs/room/bots/fill)
: Keeps people and bots together at a number, adding and removing bots by itself.

## Description

A bot runs one of the behaviours the room definition declares by name in `bots`. A behaviour has two optional hooks, both synchronous:

`start(bot, context)`
: Runs when the bot is added, and again after each wake, after `onWake()`. `context` is a [`HookContext`](/docs/room/hook-context), with `room`.

`tick(bot, context)`
: Runs each tick before the stepper, in the order the bots were added, with `room` and `dt`, the fixed timestep in seconds, in `context`. Only a room with a `tickRate` takes a behaviour with one.

A hook that throws or returns a promise has the error logged and its bot removed; the room keeps running.

Bots are room state: their IDs, names, statuses, behaviours and `data` come back after hibernation or a room host crash, as does a fill level. A room holds at most `MAX_BOTS` (64) bots, and people and bots together hold at most `room.maxPlayers` seats.

## Examples

### Listing who is a bot

This room adds a bot when it's created, and sends each player who joins the bots' player IDs and how many there are.

```ts
// roster.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  bots: { idle: {} },
  onCreate({ room }) {
    room.bots.add("idle", { name: "Sparring partner" });
  },
  onJoin(connection, { room }) {
    const bots = [...room.bots].map((bot) => bot.player);
    room.send(connection, { type: "roster", bots, count: room.bots.size });
  },
});
```

## See also

- [`Bot`](/docs/room/bot)
- [Bots](/docs/room/guides/bots), the guide
