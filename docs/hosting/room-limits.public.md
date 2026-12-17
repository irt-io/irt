---
title: Room limits
description: Every cap on how many rooms run and how many players join them, in one table, with what each applies to, what happens at it and how to raise it.
section: Hosting
order: 6
---

Several caps limit how many rooms run at once and how many players
are in each, and they're set in different places: your plan, your
account's age, the region, your project's settings and your room
types. All of them apply at once, so the lowest one that covers a room
is the one it meets. This page puts them in one table. Every other
number is on [Limits](/docs/hosting/limits).

## Rooms awake at once

A room is awake from when it starts waking until it hibernates. These
caps count awake rooms; hibernated and sleeping rooms count toward
none of them.

| Cap | Value | Applies to | At the cap | To raise it |
|---|---|---|---|---|
| [Free usage](/docs/hosting/plans#free-usage) | 1 room | All of an account's projects together, while the account is on Hobby with no credit | Another room doesn't wake: close code 4016, the server API `429 free_usage` | Add credit |
| [New accounts](/docs/hosting/plans#new-accounts) | 5 rooms | All of an account's projects together, for 30 days from its first credit or payment, gift credit included | Close code 4009, and a server API call that would wake a room `503 unavailable` | Wait for the 30 days to end, or email [hello@irt.io](mailto:hello@irt.io) |
| Reserved capacity | 8 standard rooms, then 32 | All of an account's projects together, in each region; 32 once the account has topped up by card or subscribed. A large room counts as 2, an extra-large one as 4, a `small` room, such as a lobby or party, as none | As at the new-account cap. There's no usage alert first | Email [hello@irt.io](mailto:hello@irt.io) |
| `limits.maxActiveRooms` | 32 by default | Each project, every room type and region together | As at the new-account cap, after a usage alert at 80% | Raise it on the dashboard's project settings |

Every room counts toward the first, second and fourth caps, lobbies and
parties included, whatever its size. Reserved capacity counts by size.

A refused wake never stops a room that's running: players already in
it keep playing, and players can still join it while it has space.

## Players in a room

| Cap | Value | Applies to | At the cap | To raise it |
|---|---|---|---|---|
| Room size's connection limit | 64 for `small` and `standard`, 256 for `large`, 512 for `extra-large` | Each room with room code, by its size | Close code 4003 | A larger size, from the room type's `size` or the project's `rooms.size` |
| Lobby or party size | 32 for `small`, 64 for `standard`, 128 for `large`, 256 for `extra-large`, from its `maxPlayers` | Each lobby or party room | Close code 4003 | A larger `maxPlayers`, up to 256 and the `to` type's own; see [Lobbies](/docs/room/guides/lobbies) |
| `maxPlayers` | None by default | Each room of a room type, or one room created with it through the HTTP API, up to its size's connection limit | Close code 4003 | Raise it in `irt.config.ts`, or on the room |
| [Free usage](/docs/hosting/plans#free-usage) | 4 connections | Each room, while the account is on Hobby with no credit; its rooms are also `standard` size or smaller | Close code 4016 | Add credit |
| Connections per player | 1 | Each player in each room | The new connection replaces the old, which closes with 4012 | None |

[Presence](/docs/room/guides/presence) holds at most 1024 entries in a
room. Past that, a new player is left out of presence, and the room's
log says so.

## Entities a player sees

| Cap | Value | Applies to | At the cap | To raise it |
|---|---|---|---|---|
| Entities a connection sees | 16,384, presence entries included | Each connection | The rest are left out of its view, keeping the player's own entities first, and the room's log says so at most once a minute | None: give the room `interest`, so each player sees what's near them; see [Many entities](/docs/room/guides/many-entities) |
| Interest keys | 4096 | Each connection's subscribed keys | The rest are left out, and the room's log says so | None |

## Handoffs

A [handoff](/docs/room/room/handoff) moves people from one room to
another. These caps count the people it moves.

| Cap | Value | Applies to | At the cap | To raise it |
|---|---|---|---|---|
| Handoffs that create or wake a room | 3 a minute | Each person | The handoff fails with `limit` | None |
| People moved from one address | 30 a minute | Each client address, for each project, in handoffs that create or wake a room; one handoff may move more than 30 | Later handoffs from that address fail with `limit` | None |
| Handoffs into an active room | 60 a minute | Each person, counted apart from the 3 | The handoff fails with `limit` | None |
| A person's `data` | 4 KB of JSON | Each person in a handoff | The handoff fails | None |
| A handoff's people | 64 KB | Their names, statuses and data together | The handoff fails | None |

A handoff that creates or wakes a room is also a wake, so the caps in
[Rooms awake at once](#rooms-awake-at-once) apply to it too.

## Rooms and room time

These caps don't count rooms that are awake, but stop rooms waking
when they're reached.

| Cap | Value | Applies to | At the cap | To raise it |
|---|---|---|---|---|
| `limits.maxRooms` | 1000 by default | Each project's rooms that exist, hibernated ones included | No room is created: close code 4009 for a client, `429 limit` for the HTTP API | Raise it on the dashboard, or delete rooms; [retention](/docs/room/guides/hibernation#retention) deletes idle ones |
| `limits.maxRoomHoursPerDay` | 200 by default | Each project, per UTC day | No new connection or wake until the day ends: close code 4009, `429 limit`. Rooms already running keep running, and can pass it by up to 5 minutes each | Raise it on the dashboard |
| `limits.maxSleepingConnections` | 10,000 by default | Each project's [sleeping rooms](/docs/room/guides/hibernation#sleeping-rooms) together | A room that would sleep closes its connections with 4011 | Raise it on the dashboard |
| Free usage's room-hours | 2 a day | All of an account's projects, while the account is on Hobby with no credit; a lobby's or party's room-hour counts as 0.2 | Players are disconnected and rooms don't wake until 00:00 UTC: close code 4016 | Add credit |
| Credit | Your balance | Your account | On Indie and Pro, after 24 hours below zero: close code 4009 and `429 limit`, and running rooms hibernate. On Hobby, the account goes back to free usage | Top up; see [Credit](/docs/hosting/limits#credit) |

## Which cap you meet first

The caps that apply to your account change as it ages and as you add
credit. For a project that keeps its default settings:

- **A new account with no credit** is on free usage: 1 room awake, 4
  players in it, 2 room-hours a day.
- **After its first credit**, the account has 5 rooms awake across its
  projects for 30 days. Gift credit starts the 30 days too. If that
  credit came from a gift rather than a card top-up, reserved capacity
  is still 8 standard rooms in each region, so of 5 large rooms the
  fifth doesn't wake.
- **After the 30 days**, each project has 32 rooms awake, and the
  account 32 standard rooms in each region across its projects, once
  it has topped up by card or subscribed. Two projects each at 32
  rooms in one region meet reserved capacity first.

To run more rooms than these allow, email
[hello@irt.io](mailto:hello@irt.io) before you need them, with the
number of rooms, their size and the regions.

## See also

- [Limits](/docs/hosting/limits), for every other number
- [Plans](/docs/hosting/plans), for free usage and each plan's limits
- [Errors and close codes](/docs/client/errors), for what a client sees
  at each close code
- [Stats and usage alerts](/docs/hosting/stats), for alerts before a
  spending cap
