---
title: RoomDefinition
description: The RoomDefinition interface of the Room API is a room's code, the object passed to defineRoom().
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: interface
since: "5.0"
---

The **`RoomDefinition`** interface of the [Room API](/docs/room) is a room's code: the object passed to [`defineRoom()`](/docs/room/defineroom), which a room module exports as its default. It holds the room's settings, such as its schema and tick rate, and the hooks the room host calls as the room runs.

Every member is optional. A room module is one room type, and every room of that type runs the same definition. The room host calls each hook with what happened first, such as the connection that opened, and a [`HookContext`](/docs/room/hook-context) last, which carries the [`Room`](/docs/room/room) it's running for, the project's secrets as `env` and an abort `signal`. A hook takes what it needs from the context: `onJoin(connection, { room })`.

| Hook | Takes |
|---|---|
| `onCreate()` | `({ room, previous })` |
| `onHibernate()` | `({ room })` |
| `onWake()` | `(wake, { room })` |
| `onAlarm()` | `(alarm, { room })` |
| `onJoin()` | `(connection, { room })` |
| `onMessage()` | `(message, { room, connection, unreliable, viewTick })` |
| `onLeave()` | `(connection, { room, left })` |
| `onPlayerLeave()` | `(player, { room, reason })` |
| `onTick()` | `({ room, dt })` |
| `fetch()` | `(request, { room })` |
| `seesPresence()` | `(viewer, entry, { room })` |
| `view()` | `({ room })` |
| `calls[name]` | `(args, { room, connection, viewTick })` |
| `writes[kind]` | `(write, { room, connection, entity })` |
| `events[kind]` | `(event, { room, player, connection })` |
| a bot's `start` and `tick` | `(bot, { room })` and `(bot, { room, dt })` |

Every context also has `env` and `signal`.

## Instance properties

[`RoomDefinition.schema`](/docs/room/room-definition/schema)
: The room's [`Schema`](/docs/room/schema), shared with its clients. Without one, the room has no entities or calls.

[`RoomDefinition.tickRate`](/docs/room/room-definition/tickrate)
: Ticks per second, an integer from 1 to 120. Without one, the room has no ticks.

[`RoomDefinition.stepper`](/docs/room/room-definition/stepper)
: The simulation step the room and its clients share. Needs a `tickRate`.

[`RoomDefinition.interest`](/docs/room/room-definition/interest)
: Decides which entities each connection sees. Without it, every connection sees every entity.

[`RoomDefinition.audiences`](/docs/room/room-definition/audiences)
: Decides which connections besides an entity's owner get its restricted fields.

[`RoomDefinition.voice`](/docs/room/room-definition/voice)
: Turns on voice chat and decides who hears whom.

[`RoomDefinition.history`](/docs/room/room-definition/history)
: The fields the room records each tick for `room.rewind()`. Needs a `tickRate`.

[`RoomDefinition.data`](/docs/room/room-definition/data)
: Makes `room.data` each time the room starts or wakes.

[`RoomDefinition.version`](/docs/room/room-definition/version)
: The room state version. Defaults to 1.

[`RoomDefinition.migrations`](/docs/room/room-definition/migrations)
: Up migrations of room state, keyed by the version each one produces.

[`RoomDefinition.privateRetention`](/docs/room/room-definition/privateretention)
: How long a player's private state is kept after the player was last connected. Defaults to 24 hours.

[`RoomDefinition.sleep`](/docs/room/room-definition/sleep)
: Puts the room to sleep once it has been quiet for a time, with its players still connected.

[`RoomDefinition.bots`](/docs/room/room-definition/bots)
: The behaviours the room's bots run, by name.

## Hooks

[`onCreate()`](/docs/room/room-definition/oncreate)
: Runs once, when the room starts with no room state.

[`onWake()`](/docs/room/room-definition/onwake)
: Runs when the room starts from room state, after hibernating or after its room host restarted.

[`onAlarm()`](/docs/room/room-definition/onalarm)
: Runs when one of the room's alarms is due, whether the room is active or hibernated.

[`onJoin()`](/docs/room/room-definition/onjoin)
: Runs when a connection opens, including each reconnect.

[`seesPresence()`](/docs/room/room-definition/seespresence)
: Decides whether one connection sees another player's presence entry.

[`onMessage()`](/docs/room/room-definition/onmessage)
: Runs for each message from a connection.

[`onLeave()`](/docs/room/room-definition/onleave)
: Runs when a connection closes, and for each open connection before the room hibernates.

[`onPlayerLeave()`](/docs/room/room-definition/onplayerleave)
: Runs once when a player's presence ends.

[`onTick()`](/docs/room/room-definition/ontick)
: Runs each tick, after the stepper. Needs a `tickRate`.

[`onHibernate()`](/docs/room/room-definition/onhibernate)
: Runs before the room saves its room state and leaves its room host.

[`view()`](/docs/room/room-definition/view)
: Publishes what the room shows of itself, for pages, backends and other rooms to read without waking it.

[`fetch()`](/docs/room/room-definition/fetch)
: Answers an HTTP request from the server API.

[`calls`](/docs/room/room-definition/calls)
: A handler for each call the schema declares.

[`writes`](/docs/room/room-definition/writes)
: A handler for each kind with writable fields, which decides what an owner write applies.

[`events`](/docs/room/room-definition/events)
: A handler for each event kind in the schema's `events`, which runs for each event the stepper emits.

## Description

A definition is either a room with ticks, which has a `tickRate`, or a room without them. Only a room with ticks may have `stepper`, `history` and `onTick()`, and `events` needs a `stepper`; see [With or without ticks](/docs/room/one-page#with-or-without-ticks).

### Hook errors

What happens depends on the hook. A hook's promise that rejects counts as a throw.

| Hook | If it throws |
|---|---|
| `onCreate()`, `onWake()`, `onTick()`, `onHibernate()`, `events[kind]` | The room stops. A `CallRejected` from `onCreate()` refuses the room instead: it isn't created, and its connections close with close code 4002. |
| `onAlarm()` | It runs again after 2, 4, 8, 16, 32 and 64 seconds, then the alarm is dropped. The error is logged and the room keeps running. |
| `onJoin()` | That connection closes with close code 4006. The room keeps running. |
| `onMessage()` | The error is logged with the room, player and tick, and the message is dropped. The room keeps running. |
| `onLeave()`, `onPlayerLeave()` | The error is logged. The room keeps running. |
| `view()` | The error is logged and that view isn't written. The room keeps running. |
| `fetch()` | The request gets a `500 room_error` response with the error's message, and the error is logged; a `CallRejected` gets a `422` and isn't logged. The room keeps running. |
| `calls[name]` | The client's call rejects with the error's message. The error is logged unless it's a `CallRejected`. The room keeps running. |
| `writes[kind]` | The error is logged, the write is rejected and the owner corrected. |

A room that stops reports the error, which `irt logs` shows. Other rooms in the same room host keep running. An error in the stepper, in an interest function, in `seesPresence()` or in a migration also stops the room.

Deployed, a room that stops closes its connections with close code 4008, and their reconnects wake it again from its room state, as after a room host crash. A wake after the room's first stop waits 1 second, and after its second 2 seconds. A room that stops 3 times in a row, the second and third time within a minute of waking, gives up: its connections close with close code 4007, and it doesn't wake on that build for 5 minutes, or until another build goes live. Under `irt dev` and `@irtio/testing`, a room that stops closes its connections with close code 4007 at once.

`onCreate()`, `onWake()` and `onHibernate()` may be async: the room starts, or hibernates, once their promise resolves. `fetch()` and call handlers may be async too, and their response or reply is what the promise resolves to. The other hooks may return a promise, but the room doesn't wait for it.

### Order within a tick

In a room with ticks, each tick:

1. Applies owner writes through `writes`.
2. Runs the stepper with this tick's inputs.
3. Runs the `events` handlers for the events the step emitted, in the order emitted.
4. Runs `onTick()`.
5. Sends the state update to every connection.
6. Acknowledges the inputs it applied.

Messages and calls are handled as they arrive, between ticks, and their changes go out with the next tick's state update. A connection's owner writes that came before its message or call are applied first, through `writes`, so the handler sees what the player wrote; other connections' writes wait for the tick.

In a room without ticks, everything room code changes goes out in one state update once the code yields, or, within 16 milliseconds of the room's last update, when those 16 milliseconds end; see [`tickRate`](/docs/room/room-definition/tickrate). Each connection's owner writes are applied through `writes` as they arrive.

Work timed by the clock rather than the tick runs in every room: a player's presence grace ending, with `onPlayerLeave()`, `onAlarm()`, voice mutes expiring, adding bots up to a fill level and sleep. In a room with ticks, what it changes goes out with the next tick.

## Examples

### Moving ships around an arena

Each player gets a ship when they join, every ship drifts along `x` each tick and a player's ship goes when their presence ends.

```ts
// arena.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Ship = entity("ship", { owner: "string", x: "f32", y: "f32" }, { key: "owner" });

export default defineRoom({
  schema: defineSchema({ entities: [Ship] }),
  tickRate: 20,
  onJoin(connection, { room }) {
    if (!room.entities.get(Ship, connection.player)) room.entities.create(Ship, { owner: connection.player });
  },
  onTick({ room, dt }) {
    for (const ship of room.entities.all(Ship)) ship.x = (ship.x + 4 * dt) % 100;
  },
  onPlayerLeave(player, { room }) {
    const ship = room.entities.get(Ship, player);
    if (ship) room.entities.delete(ship);
  },
});
```

## See also

- [`defineRoom()`](/docs/room/defineroom)
- [`Room`](/docs/room/room)
- [Room API on one page](/docs/room/one-page#defineroom)
