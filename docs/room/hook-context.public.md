---
title: HookContext
description: The HookContext interface of the Room API is what every hook gets last, the room with the project's secrets and an abort signal.
section: Room API
order: 1
api: Room API
interface: HookContext
kind: interface
since: "5.0"
---

The **`HookContext`** interface of the [Room API](/docs/room) is what every hook gets as its last argument: the [`Room`](/docs/room/room), the project's secrets as `env`, and a `signal` that aborts when the room hibernates or stops.

Every hook of a [room definition](/docs/room/room-definition) takes what happened first, such as the connection that opened or the message that arrived, and a context last. Call handlers, write handlers, bot behaviours, and the functions of `interest`, `voice` and `seesPresence` take one too. A hook with more to say gets a context that extends `HookContext`, so a hook destructures what it needs, `{ room }` or `{ room, connection }`, and a context can gain fields without breaking it.

## Instance properties

`HookContext.room`
: The [`Room`](/docs/room/room) the hook runs in.

`HookContext.env`
: The project's secrets by name, as `irt secrets set` stores them, in a frozen object; a secret that isn't set reads `undefined`. Under `irt dev`, it's the shell's environment without the names IRT reserves. The same secrets are in `process.env` too.

`HookContext.signal`
: An `AbortSignal` that aborts once the room has hibernated, after [`onHibernate()`](/docs/room/room-definition/onhibernate) has run, or has stopped. Pass it to outbound `fetch` calls and timers so they end with the room. Each start or wake of the room has a new one.

## Contexts that extend it

`CreateContext`
: What [`onCreate()`](/docs/room/room-definition/oncreate) gets: also `previous`, the room deleted for its retention under the same ID just before, or `null`.

`MessageContext`
: What [`onMessage()`](/docs/room/room-definition/onmessage) gets: also `connection`, `unreliable` and `viewTick`.

`LeaveContext`
: What [`onLeave()`](/docs/room/room-definition/onleave) gets: also `left`.

`PlayerLeaveContext`
: What [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) gets: also `reason`, `"left"`, `"timeout"` or `"hibernate"`, and `hibernating`, true for the call the room makes before it hibernates.

`TickContext`
: What [`onTick()`](/docs/room/room-definition/ontick) and a bot's `tick` get: also `dt`, the fixed timestep in seconds.

`WriteContext`
: What a [write handler](/docs/room/room-definition/writes) gets: also `connection`, the writer, `entity`, the entity written, and `elapsed`, the milliseconds since the room applied that connection's last writes to it.

`EventContext`
: What an [event handler](/docs/room/room-definition/events) gets: also `player`, the player the event is for, and `connection`, that player's connection, or `undefined` for a bot or a player with no open connection.

`CallContext`
: What a [call handler](/docs/room/room-definition/calls) gets: also `connection`, the caller, and `viewTick`.

## Examples

### Calling an outside service with a secret

The room reports each finished match to the game's own backend, with a key set with `irt secrets set SCORES_KEY ...`. The request is cancelled if the room hibernates first.

```ts
// report.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, env, signal }) {
    if (message !== "finished") return;
    await fetch("https://scores.example.com/matches", {
      method: "POST",
      headers: { authorization: `Bearer ${env.SCORES_KEY}` },
      body: JSON.stringify({ room: room.id }),
      signal,
    });
  },
});
```

### Typing a hook kept in its own file

`RoomOf` gives the room's type, so a hook written apart from `defineRoom()` is typed against the schema.

```ts
// greet.ts
import { type Connection, defineSchema, entity, type HookContext, type RoomOf } from "@irtio/room";

export const schema = defineSchema({ state: entity("hall", { visits: "u32" }) });

export function greet(connection: Connection, { room }: HookContext<RoomOf<typeof schema>>): void {
  room.state.visits += 1;
  room.send(connection, { visits: room.state.visits });
}
```

## See also

- [`RoomDefinition`](/docs/room/room-definition)
- [Room API on one page](/docs/room/one-page#runtime), for what room code can rely on
