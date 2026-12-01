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
  onPlayerLeave(player, { room }) {},
});
```

### Parameters

`player`
: The ID of the player whose presence ended.

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room), and `env` and `signal`.

### Return value

None, or a `Promise`, which the room doesn't wait for.

### Exceptions

If `onPlayerLeave()` throws, or its promise rejects, the error is logged. The room keeps running.

## Description

A player's presence ends:

- at once after the player's client closed with `client.close()`
- `PRESENCE_GRACE`, 10 seconds, after its last connection dropped with no new one
- when the room removes a bot with [`room.bots.remove()`](/docs/room/bots/remove), or when a person takes a bot's seat

Until the hook first awaits, the player's [presence entry](/docs/room/presence-entry) is still in [`room.presence`](/docs/room/room/presence), with `connected` `false`, so its name is there to read. The entry no longer holds a seat, so [`room.bots.add()`](/docs/room/bots/add) can fill it.

Once the hook returns or first awaits, each kind's `onOwnerLeave` rule applies to what the player still owns; see [When the owner leaves](/docs/room/guides/ownership#when-the-owner-leaves). So `onPlayerLeave()` can still give an entity to someone else before the rule takes it.

Before the room hibernates, `onPlayerLeave()` runs for every person still in presence, after [`onLeave()`](/docs/room/room-definition/onleave) for each connection, with every entry `connected` `false`. It doesn't run for bots then, nor when the room goes to sleep, and the `onOwnerLeave` rules don't apply at a hibernation.

It never runs after a room host crash: the room restarts with presence empty, so a player who doesn't come back gets no `onPlayerLeave()`. A room that cares removes, in [`onTick()`](/docs/room/room-definition/ontick) or [`onAlarm()`](/docs/room/room-definition/onalarm), what belongs to players who have been gone a while.

## Examples

### Passing on the host role

When the player who hosts the lobby leaves, the role passes to another connected player, or to no one.

```ts
// host-role.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Lobby = entity("lobby", { host: "string" });

export default defineRoom({
  schema: defineSchema({ state: Lobby }),
  onJoin(connection, { room }) {
    if (room.state.host === "") room.state.host = connection.player;
  },
  onPlayerLeave(player, { room }) {
    if (room.state.host !== player) return;
    const next = [...room.presence].find((entry) => entry.connected && entry.player !== player);
    room.state.host = next?.player ?? "";
  },
});
```

## See also

- [`onLeave()`](/docs/room/room-definition/onleave)
- [Presence](/docs/room/guides/presence)
- [Where player data lives](/docs/room/guides/state-sync#where-player-data-lives)
