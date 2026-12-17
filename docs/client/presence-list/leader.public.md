---
title: "PresenceList: leader property"
description: The leader read-only property of the PresenceList interface is the player who leads a lobby or party.
section: Client API
order: 1
api: Client API
interface: PresenceList
kind: property
since: "5.0"
---

The **`leader`** read-only property of the [`PresenceList`](/docs/client/presence-list) interface is the player ID of the player who leads a [lobby or party](/docs/room/guides/lobbies).

## Value

A string, or `undefined` when no player leads or the client isn't connected. A room with room code has no leader, so it's always `undefined` there.

## Description

The lobby names its leader, and the [`leader` event](/docs/client/presence-list/leader-event) fires when it changes. The leader can start and cancel a lobby's countdown, and passes the role on with `room.lead(player)`.

## Examples

### Marking the leader in a player list

The client adds a note to the leader's name when it draws the list.

```ts
// roster-leader.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/lobby", { type: "lobby" });

function names(): string[] {
  return [...room.presence].map((entry) => (entry.player === room.presence.leader ? `${entry.name} (leads)` : entry.name));
}

console.log(names().join(", "));
```

## See also

- [`leader` event](/docs/client/presence-list/leader-event)
- [`RoomClient.startCountdown()`](/docs/client/room-client/startcountdown), which the leader calls
- [Presence](/docs/room/guides/presence)
