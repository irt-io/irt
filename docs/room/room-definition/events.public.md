---
title: "RoomDefinition: events hook"
description: The events hook of a room definition is an object with a handler for each event kind in the schema's events, which runs for each event the room's stepper emits.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.6"
---

The **`events`** hook of a [room definition](/docs/room/room-definition) is an object with a handler for each event kind in the schema's `events`, keyed by kind name. The room runs a handler for each event of its kind that the room's [stepper](/docs/room/room-definition/stepper) emits with `world.emit()`, so room code can act on what the step did.

## Syntax

```ts nocheck
defineRoom({
  schema,
  stepper,
  events: {
    kindName(event, { room, player, connection }) {},
  },
});
```

### Parameters

`event`
: An object of the event's values, typed as the event kind's fields, with defaults for the fields the step left out.

`context`
: An `EventContext`, a [`HookContext`](/docs/room/hook-context) with `room`, `env` and `signal`, and these properties:

  `player`
  : A string: the player the event is for, the `by` the step passed to `world.emit()`.

  `connection`
  : The player's [`Connection`](/docs/room/connection): the one whose input the room stepped for them this tick, else their open connection, such as for an event from a tick they sent no input for. `undefined` for a bot, and for a player with no open connection.

### Return value

None (`undefined`). A handler may return a promise, but the room doesn't wait for it.

### Exceptions

If a handler throws, or its promise rejects, the room stops, as it does for an error in [`onTick()`](/docs/room/room-definition/ontick).

[`defineRoom()`](/docs/room/defineroom) throws an `Error` for a key that isn't an event kind in the schema's `events`, and for a room with handlers but no `stepper`. When the schema lists event kinds, the types reject other keys too, and type each handler's `event`.

## Description

Each tick, the room runs the stepper's step for every player at once, then the handlers for the events the step emitted, one at a time in the order the step emitted them, then `onTick()`. So handlers run after the whole step and before `onTick()`:

- A handler sees every player's state after the step, not only the state of the player the event is for. `connection.input` is still set.
- What a handler writes goes out in that tick's state update, and the stepper sees it on the next tick.
- An entity the event names, such as by its ID in a field, may already be gone: the step can delete it after emitting the event.
- A handler that writes fields the player's prediction steps, such as the position of the player's own entity, causes a misprediction, as any write from room code does. Keep those writes to rules the client doesn't predict.

The time handlers take counts toward the stepper's phase of the room's tick profile.

The room runs each step once, so each event runs its handler once. The player's client replays the step many times, and only fires the event once, as a [predicted event](/docs/client/guides/prediction#predicted-events); a handler is the room's side of it. Events a [physics](/docs/room/physics-sdk) body's `control` emits with `emit()` reach the handlers too.

An event goes to its player's connections whether or not it has a handler, and a kind without one runs nothing on the room. `world.emit()` throws outside a step, so a handler can't emit another event; tell players with a message instead.

## Examples

### Telling the other players about a goal

The step emits a `goal` for the player whose ball crosses the line. The room's handler scores it and tells everyone else, since only the scorer's client predicts the event.

```ts
// goals.ts
import { defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

const Ball = entity("ball", { owner: "string", x: "f32" });
const Goal = entity("goal", { x: "f32" });
const schema = defineSchema({ state: entity("score", { goals: "u16" }), entities: [Ball], events: [Goal] });

const stepper = defineStepper<number>({
  step(world, inputs, dt) {
    for (const ball of world.all(Ball)) {
      ball.x += (inputs.get(ball.owner) ?? 0) * 8 * dt;
      if (ball.x < 50) continue;
      world.emit(Goal, { x: ball.x }, { by: ball.owner });
      ball.x = 0;
    }
  },
});

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onJoin: (connection, { room }) => void room.entities.create(Ball, { owner: connection.player }),
  events: {
    goal(goal, { room, player, connection }) {
      room.state.goals += 1;
      room.broadcast({ type: "goal", scorer: player, x: goal.x }, { except: connection });
    },
  },
});
```

## See also

- [`RoomDefinition.stepper`](/docs/room/room-definition/stepper)
- [`Connection.input`](/docs/room/connection/input)
- The [Hearing events in the room](/docs/client/guides/prediction#hearing-events-in-the-room) section of Client prediction
