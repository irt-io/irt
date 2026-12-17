---
title: "Room: rewind() method"
description: The rewind() method of the Room interface returns the entities of a recorded history as a past tick's state update sent them, for lag compensation.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`rewind()`** method of the [`Room`](/docs/room/room) interface returns the entities of a [`History`](/docs/room/history) as the state update of a past tick sent them. It's for lag compensation: rewind to the time a player was looking at, [`connection.viewTick`](/docs/room/connection/viewtick), to check a shot against what the shooter saw.

## Syntax

```ts nocheck
rewind(history, tick)
```

### Parameters

`history`
: A [`History`](/docs/room/history) from [`defineHistory()`](/docs/room/definehistory), listed in the room definition's `history`.

`tick`
: The tick to rewind to. A fractional tick interpolates between the ticks either side of it.

### Return value

A `ReadonlyMap` from entity ID to a frozen object holding the entity's `id` and the history's fields as they were at `tick`.

- Between two ticks, number fields are interpolated linearly and `angle` and `quat` fields the short way round, as the client's `room.interpolate()` draws them, and `bool` fields take the earlier tick's value. An entity at only one of the two ticks, because it was created or deleted between them, gives its values there.
- An entity that didn't exist at `tick` is absent. An ID that was deleted and created again gives whichever entity had it at `tick`.
- A tick older than the oldest the room kept is clamped to the oldest.
- A tick the room hasn't recorded yet gives the entities as they are now. In [`onTick()`](/docs/room/room-definition/ontick) that includes `room.tick` itself, since a tick is recorded once its state update goes out. A fraction past the newest recorded tick interpolates toward the entities as they are now, as for [`connection.reckonTick`](/docs/room/connection/reckontick).

### Exceptions

`Error`
: Thrown if `history` isn't listed in the room definition's `history`.

`TypeError`
: Thrown if `tick` isn't a finite number.

## Description

The room keeps `ceil(tickRate × MAX_REWIND_MS / 1000) + 2` ticks, with `MAX_REWIND_MS` 1000: 22 at 20 ticks a second, 122 at 120. A view tick, `connection.viewTick` or a message's or call's, is never further back than that.

The history isn't room state: it's never saved, and starts empty when the room starts or wakes.

Steppers don't get `rewind()`: a stepper runs on the client too, which keeps no history. Check hits in `onTick()`, where [`connection.input`](/docs/room/connection/input) is the input the stepper has applied.

## Examples

### Checking a tag against what the tagger saw

In a game of tag, the player who is "it" tags anyone within reach of where they were on the tagger's screen.

```ts
// tag.ts
import { defineHistory, defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", it: "bool" }, { key: "owner" });
const trail = defineHistory(Runner, ["x", "y"]);

interface Input {
  dx: number;
  dy: number;
  tag: boolean;
}

const stepper = defineStepper<Input>({
  parseInput(raw) {
    const { dx, dy, tag } = raw as Partial<Input>;
    if (typeof dx !== "number" || typeof dy !== "number" || Math.hypot(dx, dy) > 1.0001) throw new TypeError("input is { dx, dy, tag }");
    return { dx, dy, tag: tag === true };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (!input) continue;
      r.x += input.dx * 6 * dt;
      r.y += input.dy * 6 * dt;
    }
  },
});

export default defineRoom({
  schema: defineSchema({ entities: [Runner] }),
  tickRate: 30,
  stepper,
  history: [trail],
  onJoin(connection, { room }) {
    if (room.entities.get(Runner, connection.player)) return;
    room.entities.create(Runner, { owner: connection.player, it: room.connections.size === 1 });
  },
  onTick({ room }) {
    for (const connection of room.connections.values()) {
      const tagger = room.entities.get(Runner, connection.player);
      if (!tagger?.it || !(connection.input as Input | undefined)?.tag) continue;
      const seen = room.rewind(trail, connection.viewTick);
      for (const runner of room.entities.all(Runner)) {
        const then = seen.get(runner.id);
        if (runner === tagger || !then || Math.hypot(then.x - tagger.x, then.y - tagger.y) > 1) continue;
        tagger.it = false;
        runner.it = true;
        break;
      }
    }
  },
});
```

## See also

- [`defineHistory()`](/docs/room/definehistory)
- [`History`](/docs/room/history)
- [Lag compensation](/docs/room/guides/lag-compensation)
