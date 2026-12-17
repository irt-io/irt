---
title: "Leaderboard: delete() method"
description: The delete() method of the Leaderboard interface deletes a player's entry in every period the board keeps.
section: Room API
order: 1
api: Room API
interface: Leaderboard
kind: method
since: "5.7"
---

The **`delete()`** method of the [`Leaderboard`](/docs/room/leaderboard) interface deletes a player's entry in every period the board keeps, and resolves with whether the player had one.

## Syntax

```ts nocheck
delete(player)
delete(player, options)
```

### Parameters

`player`
: The player's ID.

`options` Optional
: An object with this property:

  `once`
  : A key that makes the delete safe to repeat, as for [`PlayerData.set()`](/docs/room/player-data/set).

### Return value

A `Promise` that resolves with `true` when the player had an entry in any period, else `false`.

### Exceptions

[`DataError`](/docs/room/data-error)
: Rejects with this if the delete fails, such as with `E_UNKNOWN` when the board isn't declared or isn't a leaderboard.

## Description

`delete()` takes the player's entry out of the current periods and the three kept before each, so the player has no rank on the board until their next [`submit()`](/docs/room/leaderboard/submit). It deletes nothing else of the player's; to delete all of a player's data, a backend calls `player.purge` through the [HTTP API](/docs/http#data).

To remove a score by hand, such as one a test against the deployed project left, use [`irt leaderboards delete`](/docs/tools/cli#irt-leaderboards).

## Examples

### Removing a disqualified run

When a moderator flags a player, the room takes their score off the board and tells everyone.

```ts
// moderation.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room }) {
    const m = message as { type?: string; player?: string };
    if (m.type !== "disqualify" || typeof m.player !== "string") return;
    if (await room.leaderboard("laps").delete(m.player)) room.broadcast({ type: "disqualified", player: m.player });
  },
});
```

## See also

- [`Leaderboard.submit()`](/docs/room/leaderboard/submit)
- [Player data, collections and leaderboards](/docs/room/guides/player-data)
