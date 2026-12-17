---
title: Exporting your data
description: What the HTTP API reads out of a project's rooms, player data, collections, replays and clips, and the whole-project export IRT makes on request.
section: Hosting
order: 11
---

A project's data can be read out with the [HTTP API](/docs/http) and a
project API key, a piece at a time: each room's `room.state`, each
player's data, each collection's entries, leaderboards, and each room's
replays and clips. A whole project, stored room state, entities and
files included, is exported on request; see
[Whole-project export](#whole-project-export). This page lists what
each read gives you and what it leaves out, so you can plan an export
before you need one.

Your code, site and room types are in your own build, so they need no
export. To move a project to the [open-source room host](/docs/tools/self-hosting),
whose code is in IRT's [public repository](https://github.com/irt-io/irt),
you run the same build there and point clients at its project URL; the
data below is what you bring with you.

## Before you start

Every read takes an API key, made with `irt api-keys create` or on the
dashboard, sent as `Authorization: Bearer <key>`. The examples here use
`IRT_API_URL`, `https://api.irt.io/v1`, and `IRT_API_KEY`.

Reads keep working while your account is in good standing. Two things
stop them:

- **Running out of credit.** Once the grace period ends, the server
  API answers `429 limit` and rooms don't wake, so reading room state
  needs credit; see [Credit](/docs/hosting/limits#credit).
- **Being over a plan's storage for 7 days**, as after a subscription
  ends. Every data call but deletes is `E_QUOTA` until the project is
  back under, so read your data out within those 7 days; see
  [When a subscription ends](/docs/hosting/plans#when-a-subscription-ends).

An account that's closed has its content deleted within 30 days, as
the [terms of service](/legal/terms) say, so export first.

## Rooms

`GET /projects/{p}/rooms?status=all` lists every room the project
keeps, hibernated ones included, 500 a page: pass `cursor` back until
it's `null`. For each room, `GET /projects/{p}/rooms/{id}/state` gives
its `room.state` as JSON, and `?meta=1` adds its tick and when it was
last saved. See [Rooms](/docs/http#rooms).

What this leaves out:

- **Entities and private state.** The read gives `room.state` only, not
  the room's entities or players' private state. A game that needs them
  out can return them from a [room request](/docs/http#room-requests),
  its own `fetch()` handler that room code answers. A
  [whole-project export](#whole-project-export) includes entities.
- **Rooms that are asleep.** A state read wakes a hibernated room, so
  it takes as long as a wake and the room then runs for 30 seconds of
  room-hours. Reading a thousand rooms costs a thousand wakes, and
  wakes count toward the project's [room caps](/docs/hosting/room-limits).

## Player data, collections and leaderboards

`POST /projects/{p}/data` runs one data operation as the server, with
the same operations room code has; see [Data](/docs/http#data):

- `player.list` gives every key of one player's data, with its value
  and version.
- `entry.list` gives a collection's entries 100 at a time, with a
  `player` for a player-scoped collection and a `room` for a
  room-scoped one.
- `board.top` gives a leaderboard's entries 100 at a time, for each
  period it keeps.

There's no list of a project's players. To read every player's data,
keep their IDs yourself: your backend has them if it signs player
tokens, or room code can record them in a collection as players join.
Guests' player data and player-scoped entries are deleted 90 days after
the guest last wrote either.

```sh
curl -X POST $IRT_API_URL/projects/my-game/data \
  -H "Authorization: Bearer $IRT_API_KEY" -H "Content-Type: application/json" \
  -d '{"op": "player.list", "player": "ada"}'
```

## Files

Only room code reads a collection's [files](/docs/room/guides/player-data#files).
`entry.list` gives each file's key, size and SHA-256, and a file in a
[public field](/docs/room/guides/player-data#public-files) its
`publicUrl`, which anyone can download. To export files in other
fields, have room code get each one's URL with `url()` and pass it on,
as the [Handing a file to players](/docs/room/guides/player-data#handing-a-file-to-players)
section of Player data shows; each URL works for up to 10 minutes.

## Replays and clips

`GET /projects/{p}/rooms/{id}/replays/{replay}/file` and
`GET /projects/{p}/rooms/{id}/clips/{clip}/file` download a replay's or
a clip's file. They're kept for a day after a replay ends or a clip is
made, so download one you want to keep within that day. See
[Replays and clips](/docs/http#replays-and-clips).

## Whole-project export

IRT exports a whole project on request, including what the HTTP API
doesn't read out: every room's stored room state, its entities and the
project's files. Email [hello@irt.io](mailto:hello@irt.io) and name
the project.

## Your account's personal data

To get a copy of the personal data IRT holds about you as a tenant,
email [hello@irt.io](mailto:hello@irt.io), as the
[privacy policy](/legal/privacy) describes.

## See also

- [HTTP API](/docs/http), for every route the export uses
- [Self-hosting](/docs/tools/self-hosting), for running a build on
  your own machine
- [Who runs IRT](/docs/hosting/service), for what's promised about
  your data
