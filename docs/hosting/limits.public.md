---
title: Limits
description: Sizes, rates, timeouts and spending caps that rooms, connections and projects work within.
section: Hosting
order: 6
---

Going over a
connection limit closes the connection with the close code listed in
[Close codes](#close-codes). [Room limits](/docs/hosting/room-limits)
puts every cap on rooms awake and players in a room in one table.

## Rooms

| Limit | Value |
|---|---|
| Room state | 8 MB for `standard`, 16 MB for `large`, 32 MB for `extra-large`, counted as the room state is saved, without the changes since; a write that would grow room state past it throws a `RangeError`, and a room more than an eighth past it stops. Between saves, room state and the changes since can reach twice the limit, at most 38 MB, before the room stops; it then wakes from its last save within the limit, or within an eighth past it for a room already over |
| Tick rate | 1 to 120 ticks per second; a room without one has no ticks |
| Private state of a player who left | kept 24 hours by default; a room's `privateRetention` sets it |
| Room ID | 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_`, `-` |
| Connections per room | 64 for `standard`, 256 for `large`, 512 for `extra-large`; a room's `maxPlayers` caps it lower, and so does [free usage](/docs/hosting/plans#free-usage), to 4 |
| CPU per room | a quarter of a core for `standard`, half a core for `large` and a core for `extra-large`. This is a quota, not a core of its own: a VM gets the sum of its active rooms' reservations, which the build's rooms in it share, so a room can use time its neighbours don't, and hosts are shared, so no room is promised more than its reservation. A quarter of a core is about 8 ms of work a tick at 30 ticks a second, or 12 ms at 20. A room that needs more runs fewer ticks a second, so its game runs slow, and the project's logs say so; see [Stats](/docs/hosting/stats#per-room) |
| Memory per room | about 50 MB of heap for `standard`, 100 MB for `large` and 350 MB for `extra-large`; rooms of a build share their room host's heap, and a room host whose heap fills stops with all its rooms, which restart from their room state |
| Alarms | 1000 set at once per room, the unnamed one included; a name is at most 100 characters, and a time at most 365 days ahead |
| Hibernate after the last connection leaves | 30 seconds |
| Wake timeout before held connections are closed | 10 seconds |
| Room state written to object storage | every 30 seconds when changed, and on hibernate |
| Handoffs | a handoff that creates or wakes a room (one hibernated, sleeping or waking) may move each person at most 3 times a minute; once such handoffs moved 30 people from one client address in a minute, for a project, people from it wait, though a single handoff may move more than 30. A handoff into a room that's already active, by quick join or by its ID, may move each person at most 60 times a minute, counted apart from the 3 and not by address. Each person's `data` is at most 4 KB of JSON, and a handoff's people with their names, statuses and data at most 64 KB |

## Replays and clips

| Limit | Value |
|---|---|
| A replay's records | 64 MB, then recording stops |
| A replay's length | 2 hours, then recording stops |
| One tick's records | 4 MB, or recording stops |
| Recordings a room starts | one every 10 seconds |
| A clip | 1 to 60 seconds |
| Clips | one every 10 seconds, 20 per replay |
| Replays and clips a room keeps | its newest 20 replays and 100 clips |
| A shared clip | 8 MB; a bigger one is kept but not shared |
| Shared clips | 10 at once per project on [Hobby](/docs/hosting/plans), counting those made in the last day; past that, a clip is kept but not shared |
| Shared clip downloads | 30 a minute per client address; one still going after 60 seconds is cut off |
| Replay and clip retention | a day after a replay ends or a clip is made |
| Replay and clip IDs | 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_`, `-`; a shared clip's own part 1 to 51, before its random suffix |

## Player data, collections and leaderboards

| Limit | Value |
|---|---|
| A value | 64 KB of JSON or bytes |
| A player's data | 256 keys and 1 MB |
| Keys and entry IDs | 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_`, `.`, `:`, `-` |
| An entry's `meta` | 1 KB, flat strings, numbers and booleans |
| A collection | 1,000,000 entries, per player or per room in a scoped one; `maxOwn` per player from clients, default 100 |
| A project's stored data | global and player data, and room-scoped entries in each region, 10 MB each on Hobby, 1 MB on [free usage](/docs/hosting/plans#free-usage), 1 GB on Indie and 5 GB on Pro, counting values and entries' `meta`; past either, a write that adds bytes is `E_QUOTA`, and deletes still work. A project over either for 7 days, as after a subscription ends, gets `E_QUOTA` on every call to that data but deletes until it's back under: to its global and player data, or to its room-scoped entries in that region |
| Collections | 3 per project on Hobby, 32 on Indie and 64 on Pro |
| A file | 32 MB, or its field's `maxBytes`; 4 file fields per collection. Only room code writes and reads files, and it can hand a player a URL that reads one for up to 10 minutes. Anyone can read a file in a public field at its `publicUrl` |
| A project's files | 10 MB in each region on Hobby, 1 MB on free usage, 20 GB on Indie and 40 GB on Pro, counted from when a file is put until it's deleted, an hour after its entry replaced or dropped it, or 5 minutes after a put that failed; past it, a put of a new file is `E_QUOTA`. A project over it for 7 days gets `E_QUOTA` on every file call in that region but aborting an upload, until it's back under |
| A `list()` or `top()` page | 100 entries, 20 by default |
| Leaderboard periods kept | the current one and the three before it |
| Calls | 200 a second and 64 at once per room; 10 a second per client address and per player; per project in each region, 50 a second on Hobby, 2000 on Indie and 4000 on Pro. File calls also have a lower rate of their own, and an account's file uploads and downloads in a month are held to fair use for its plan; past either, a file call is `E_LIMIT` or `E_QUOTA` |
| Public file reads | served from a cache at the edge, which fetches a file at most once an hour in each place it's asked for, and a missing one once a minute. Each fetch that finds the file is one read; it takes none of the call rates and isn't one of the month's downloads. 100 fetches a second per project, and from each of the cache's addresses 600 a minute of files that are there and 6000 of names that aren't; past either, a fetch answers 429. While a project is over its stored data or files for 7 days or over its spending limit, a public file answers 503 for half a minute |
| Guests minted with `POST /v1/guest` | 30 a minute per client address for each project, with those connecting mints |
| Leaderboard reads without a token | 60 a minute per client address for each project; past that, a client gets a guest, or with guests off `E_LIMIT` |
| A request | 128 KB |
| Deadline | 5 seconds, then `E_UNAVAILABLE`; 60 seconds for storage to take or give a file |
| Guests' player data and player-scoped entries | deleted 90 days after the guest last wrote either |
| A deleted room's room-scoped entries | deleted about a day after the room, or when a room is created again with its ID |
| `player.purge` | 1,000 keys and entries a call; repeat it until `done` |

Reads and writes are metered and free within these limits. See
[Player data, collections and leaderboards](/docs/room/guides/player-data).

## Messages and connections

| Limit | Value |
|---|---|
| Message size | 64 KB |
| Messages per connection | 240 per second, in bursts of up to 240 |
| Traffic | none per room or per connection; what a room sends is bounded by the CPU it takes to send it |
| Connections per player per room | 1; a new one closes the old one |
| WebTransport connect before falling back to WebSocket | 3 seconds |

One state update can span several messages, so a client
entering a large view isn't bound by the message size.

Every message a client sends counts toward its 240 a second: `send()`,
calls, owner writes, prediction inputs and the client's own pings,
which go every 2 seconds and a few more while it connects. Each
connection has an allowance of 240 messages. Each message uses one, and
the allowance refills at 240 a second, up to 240. A message past the
allowance closes the connection with 4005, and the client reconnects
with backoff. What that means for a game:

- A steady pace passes only below 240 a second: a steady 240 of the
  game's own messages, with the pings on top, closes the connection in
  time.
- Bursts pass while the allowance lasts: 160 calls sent together each
  second pass even when network jitter moves a batch by a few hundred
  milliseconds.
- A backlog over the allowance doesn't pass: at 160 a second, a stall of
  2 seconds delivers 320 messages at once, and the connection closes.
- A predicting client sends an input every tick, so in a room with a
  `tickRate` of 120 its inputs alone use half the allowance.

## Outbound calls from rooms

| Limit | Value |
|---|---|
| Protocols and ports | `fetch()` to `https://` on port 443 only, by host name |
| Addresses | public only; names resolving to private, loopback or link-local addresses are refused |
| Connections open at once | 64 per VM |
| Bandwidth | 10 MB a second per VM, both directions together, including entries' files, which rooms move straight to and from storage |
| Idle connection | closed after 5 minutes |

See [Calling your backend](/docs/room/one-page#calling-your-backend).

## State sync

| Limit | Value |
|---|---|
| A `bytes` field | 48 KB |
| A `string` field | 16 KB of UTF-8 |
| A `json` field | 16 KB serialized |
| An entity, encoded with every field | 61,376 bytes (60 KB minus 64) |
| Prediction inputs held ahead of the room | 32 ticks |
| How far a view tick, and `room.rewind()`, reach back | 1000 ms (`MAX_REWIND_MS`), plus two ticks kept |
| Lag compensation history | 8 MB per room (`MAX_HISTORY`); 8 bytes per field per kept tick per entity, plus 128 bytes |
| Interest keys a connection subscribes to | 4096 |
| Entities a connection sees, presence entries included | 16,384 |
| Presence entries in a room | 1024 |
| A presence name | 64 characters |
| A presence status | 1 KB serialized |

Going over a state sync cap is an error in the room's log; the extra
keys, or the newest entities, are left out, keeping a player's own
entities first. The entity cap logs when the room goes over it, at most
once a minute. A room without `interest` leaves the same entities out
of every connection, keeping those owned by a player who is present
first.

## Player tokens

| Limit | Value |
|---|---|
| Lifetime (`exp` after `iat`) | at most 24 hours |
| Player ID (`sub`) | 1 to 128 bytes, not starting with `guest:` |
| `meta` | JSON, up to 1 KB |

## Join codes

4 to 8 characters of `A-H`, `J-N`, `P-Z` and `2-9`, so codes have no `I`, `O`,
`0` or `1`. A random code is 6 characters unless its room type sets
`joinCode.length`, and is longer when the project's rooms hold most codes
of that length.

## Accounts and projects

| Limit | Value |
|---|---|
| Projects | 2 per account on Hobby, 8 on Indie and 50 on Pro, and more on Pro if you ask us; delete one with `irt projects delete` to make room |
| API keys | 20 per project |
| Signing keys | 5 per project |
| Secrets | 100 per project, each at most 32 KB |
| Reserved capacity | Rooms awake at once across an account's projects in a region: 8 standard rooms until the account's first card top-up or subscription, then 32. A large room counts as 2, an extra-large room as 4 and a small room as none. Ask us for more |
| Project slug | 3 to 40 lowercase letters, digits and single hyphens, starting with a letter. A few names, such as `app` and `www`, and words such as `login`, `admin` and well-known brands, even between hyphens, are reserved |

## Project settings with limits

| Setting | Default | Meaning |
|---|---|---|
| `limits.maxActiveRooms` | 32 | Rooms active at once. For 30 days from an account's first credit, its projects together also run at most 5; see [New accounts](/docs/hosting/plans#new-accounts). On [free usage](/docs/hosting/plans#free-usage), they run 1 |
| `limits.maxRoomHoursPerDay` | 200 | Room-hours per day |
| `limits.maxRooms` | 1000 | Rooms that exist at once, hibernated or not |
| `limits.maxSleepingConnections` | 10,000 | Connections the project's [sleeping rooms](/docs/room/guides/hibernation#sleeping-rooms) hold at once; past it, a room that sleeps closes its connections with 4011 |
| `voice.maxSpeakers` | 64 | Speakers each listener hears, 1 to 64, a ceiling on each room's own, which defaults to 8 for proximity voice; see [Voice chat](/docs/room/guides/voice#turning-it-on) |
| `rooms.retention` | `"7d"` | How long a hibernated room is kept: `"none"`, `"<n>h"`, `"<n>d"` up to 365 days, or `"forever"` |

The `limits` are spending caps, set only in the dashboard, never from
`irt.config.ts`. Reaching one doesn't stop running rooms: their players
keep playing. A project at `maxActiveRooms` can't wake another room
until one goes idle, but players can still join rooms that are running.
A project over `maxRoomHoursPerDay` refuses every new connection until
the UTC day ends or you raise the cap. Running rooms' time counts toward
it every 5 minutes, so a project can pass the cap by up to 5 minutes of
each running room. Either way a refused client
gets close code 4009, and so does a player in a
[sleeping room](/docs/room/guides/hibernation#sleeping-rooms) when the
room would need to wake. At 80% of either,
IRT sends a [usage alert](/docs/hosting/stats#usage-alerts) first. A project at
`maxRooms` can't create more until rooms expire or are deleted. A project
can have 10,000 active [bans](/docs/hosting/moderation), and 1,000
active [network bans](/docs/hosting/moderation#network-bans), which
last at most 3 days; a room can make 30 network bans and lift 60 a minute,
and a project 60 network bans and lifts a minute through each of our
servers its players connect to.

Reserved capacity is a limit on the account, set by us rather than in
the dashboard. Reaching it works as reaching `maxActiveRooms` does: no
more rooms wake, with close code 4009, until rooms go idle. There's no
usage alert before it.

## Credit

Usage is paid from your account's prepaid credit, which you top up on
the dashboard's Billing page, after what [your plan
includes](/docs/hosting/plans#daily-allowance) each day or
[month](/docs/hosting/plans#included-usage). A new account has no
credit, and runs on [free usage](/docs/hosting/plans#free-usage) until
you add some or subscribe.
Below a low-balance threshold the dashboard shows a banner and each
project with a webhook gets a `billing.low_balance` event. On Hobby,
when the balance reaches zero, your account goes back to free usage at
once. On Indie and Pro,
when it goes below zero, your projects keep running for 24 hours, and their
usage takes the balance further below zero; your next top-up pays it
first. After that they can't wake rooms, their players are disconnected
with close code 4009, the server API answers `429 limit`, and running
rooms hibernate. Topping up undoes this at once. Running out never
deletes a room.

## Close codes

| Code | Meaning | Client |
|---|---|---|
| 4000 | Protocol version not supported | Fails; the site needs a newer SDK |
| 4001 | Token invalid or expired | Fails |
| 4002 | Room not found, and `players.createRooms` is off or `"createRoom"` | Fails |
| 4003 | Room full: at its size's connection limit or its `maxPlayers` | Fails |
| 4004 | Schema differs from the room's build | Fails; rebuild and redeploy the client and room together, or reload the site |
| 4005 | Rate or size limit exceeded | Reconnects after backoff |
| 4006 | Kicked by the room, or its `onJoin()` threw | Fails |
| 4007 | Room stopped | Fails |
| 4008 | Room moved or restarted | Reconnects at once |
| 4009 | Project over its spending limit, out of credit, or at its account's reserved capacity | Fails |
| 4010 | Wake timed out | Reconnects after backoff |
| 4011 | The room hibernated by its own request, or went to sleep past `limits.maxSleepingConnections` | Fails; the game can offer to rejoin |
| 4012 | The same player connected again elsewhere | Fails |
| 4013 | The player is [banned](/docs/hosting/moderation) from the project | Fails |
| 4014 | The room banned the player | Fails |
| 4015 | The room isn't of the client's `type`, or the live build has no such type | Fails; connect with the room's type |
| 4016 | The account is on [free usage](/docs/hosting/plans#free-usage) and at one of its limits, which the reason names | Fails |

Any other close reconnects with backoff. See [Errors and close
codes](/docs/client/errors) for what causes each and what to do.
