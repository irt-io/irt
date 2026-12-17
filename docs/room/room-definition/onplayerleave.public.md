---
title: "RoomDefinition: onPlayerLeave() hook"
description: The onPlayerLeave() hook of a room definition runs once when a player's presence in the room ends.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onPlayerLeave()`** hook of a [room definition](/docs/room/room-definition) runs once when a player's presence in the room ends. It's the place to delete a player's avatar, which then survives a dropped network and a quick reconnect.

## Syntax

```ts nocheck
defineRoom({
  onPlayerLeave(player, { room, reason, hibernating }) {},
});
```

### Parameters

`player`
: The ID of the player whose presence ended.

`context`
: A `PlayerLeaveContext`, a [`HookContext`](/docs/room/hook-context) with `room`, `env` and `signal`, and these properties:

  `reason`
  : From 5.6, why the presence ended: `"left"`, `"timeout"` or `"hibernate"`; see [Description](#description).

  `hibernating`
  : From 5.5, a boolean: `true` when the call is the one the room makes for everyone in presence before it hibernates, as `reason` `"hibernate"` is, and `false` when the player's presence ended otherwise.

### Return value

None, or a `Promise`. A room about to hibernate or go to sleep waits up to 5 seconds for it, and for the data calls it started, awaited or not; otherwise the room doesn't wait for it.

### Exceptions

If `onPlayerLeave()` throws, or its promise rejects, the error is logged. The room keeps running.

## Description

A player's presence ends, with `reason`:

- `"left"`: at once after the player's client closed with `client.close()`, or when the room removes a bot with [`room.bots.remove()`](/docs/room/bots/remove) or a person takes a bot's seat
- `"timeout"`: `PRESENCE_GRACE`, 10 seconds, after its last connection dropped, or the room kicked or banned it, with no new one. Also for a player who closed with `client.close()` while the room slept, since the router passes on no close then; for a player back in its grace whose new connection `onJoin()` refused; and at once for a player in its grace whose entry made way for a new player when presence was full, at 1024 entries
- `"hibernate"`: before the room hibernates, for every person still in presence whose presence hadn't already ended

Until the hook first awaits, the player's [presence entry](/docs/room/presence-entry) is still in [`room.presence`](/docs/room/room/presence), with `connected` `false`, so its name is there to read. The entry no longer holds a seat, so [`room.bots.add()`](/docs/room/bots/add) can fill it.

Once the hook returns or first awaits, each kind's `onOwnerLeave` rule applies to what the player still owns; see [When the owner leaves](/docs/room/guides/ownership#when-the-owner-leaves). So `onPlayerLeave()` can still give an entity to someone else before the rule takes it.

Before the room hibernates, `onPlayerLeave()` runs for every person still in presence, after [`onLeave()`](/docs/room/room-definition/onleave) for each connection, with every entry `connected` `false`. Those calls have `reason` `"hibernate"` and `hibernating` `true`. Then the room waits up to 5 seconds for these hooks and any still running from before, and for every data call it has started, so what they save to [player data](/docs/room/player-data) is kept. It doesn't run for bots then, nor when the room goes to sleep, and the `onOwnerLeave` rules don't apply at a hibernation. Code that skips those calls leaves the player's things in the room state after the wake, until something else clears them; see [Forfeits and penalties](#forfeits-and-penalties).

After a crash, the room restarts from its room state with presence empty, and runs [`onWake()`](/docs/room/room-definition/onwake). People who were in presence when it crashed have `PRESENCE_GRACE` from then to come back. For each one who doesn't, `onPlayerLeave()` runs then, with `reason` `"timeout"`, and the `onOwnerLeave` rules apply to what they own, as if their presence had ended. Someone who comes back in time stays, and their presence later ends as anyone's does. A hibernation within that grace runs it for those not back yet, with everyone else.

### Forfeits and penalties

`onPlayerLeave()` is where a game forfeits a match, posts "left the game" or penalizes a rating, and every one of those is wrong at a hibernation. A room that hibernates with players in it, because its host is draining, its code called [`room.hibernate()`](/docs/room/room/hibernate) or the server API asked it to, runs `onPlayerLeave()` for every player in it, both sides of a duel included, while they are all still playing. Ending the match there gives one of them a win nobody earned, and the players come back after the wake to a finished match. Check `reason`, and act only on `"left"` or `"timeout"`.

A player whose presence ended with `"hibernate"` gets no other `onPlayerLeave()`: the room wakes with presence empty, so one who never comes back never leaves. A match one side of which dropped just before a hibernation, in its grace, would wait for ever. Check after the wake instead: in [`onWake()`](/docs/room/room-definition/onwake), set an alarm a little past the grace, and in [`onAlarm()`](/docs/room/room-definition/onalarm) settle what belongs to players who aren't back in [`room.presence`](/docs/room/room/presence).

`"left"` is the player's own word: a player about to lose can leave right before. Where that matters, treat `"left"` as a loss rather than a draw; see [Quit or dropped](/docs/room/one-page#quit-or-dropped).

## Examples

### Forfeiting a duel

A player who leaves a duel, or doesn't come back within the grace, loses it. A hibernation leaves the match as it is, for the players to finish after the wake; a player not back 15 seconds after the wake loses then.

```ts
// duel.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Duel = entity("duel", { a: "string", b: "string", winner: "string" });

export default defineRoom({
  schema: defineSchema({ state: Duel }),
  onJoin(connection, { room }) {
    if (room.state.a === "") room.state.a = connection.player;
    else if (room.state.b === "" && room.state.a !== connection.player) room.state.b = connection.player;
  },
  onPlayerLeave(player, { room, reason }) {
    if (reason !== "hibernate") forfeit(room.state, player);
  },
  onWake(wake, { room }) {
    if (room.state.b !== "" && room.state.winner === "") room.setAlarm(room.now() + 15_000, { name: "back" });
  },
  onAlarm(alarm, { room }) {
    if (alarm.name !== "back") return;
    const a = room.presence.get(room.state.a);
    const b = room.presence.get(room.state.b);
    if (a && !b) forfeit(room.state, room.state.b);
    else if (b && !a) forfeit(room.state, room.state.a);
  },
});

function forfeit(duel: { a: string; b: string; winner: string }, player: string) {
  if (duel.winner !== "") return;
  if (player === duel.a) duel.winner = duel.b;
  else if (player === duel.b) duel.winner = duel.a;
}
```

### Keeping a seat through a hibernation

A player's seat stays theirs while the room sleeps with everyone gone, so whoever comes back finds the table as they left it. A player leaving while the room is awake frees their seat.

```ts
// seats.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Table = entity("table", { seats: "json" });

export default defineRoom({
  schema: defineSchema({ state: Table }),
  onPlayerLeave(player, { room, hibernating }) {
    if (hibernating) return;
    const seats = (room.state.seats ?? []) as string[];
    room.state.seats = seats.filter((p) => p !== player);
  },
});
