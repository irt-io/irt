---
title: HTTP API
description: The control server API at api.irt.io/v1 for projects, keys, secrets, builds, rooms, replays, logs and usage.
section: HTTP API
order: 1
---

`https://api.irt.io/v1` takes and returns JSON. The dashboard, the CLI and
your backend all use it.

## Authentication

| Credential | Sent as | Used by | Acts for |
|---|---|---|---|
| Session | cookie `__Host-irt_session` | The dashboard at `app.irt.io` | Your account |
| Personal token | `Authorization: Bearer irt_pat_...` | The CLI, after `irt login` | Your account |
| API key | `Authorization: Bearer irt_key_...` | Backends and CI | One project |

```sh
curl https://api.irt.io/v1/projects/my-game/rooms \
  -H "Authorization: Bearer $IRT_API_KEY"
```

Keep API keys on your backend. Never ship one in a client.

### Signing in

These endpoints start, end and read a session:

- `GET /auth/github?invite=...` and `GET /auth/google?invite=...` start
  signing in with GitHub or Google. The invite code is needed the first
  time only. The callback, `GET /auth/github/callback` or
  `GET /auth/google/callback`, sets the session and returns to the
  dashboard.
- The dashboard also signs in with a link emailed to you, or with an
  email and password. Sign-in methods that share a verified email are
  one account, so you can sign in to the same account with any of them.
- `POST /auth/logout` ends the session.
- `GET /me` returns the signed-in user, with their verified email and
  sign-in methods, their account, its credit balance, and whether the
  user is an IRT admin.

### Device flow

This is how `irt login` gets a personal token:

1. `POST /auth/device` returns `{deviceCode, userCode, verificationUrl,
   expiresIn, interval}`.
2. The user opens `https://app.irt.io/device`, signs in and enters
   `userCode`.
3. The CLI polls `POST /auth/device/token` with `{deviceCode}` every
   `interval` seconds. It answers `400` with the code `pending` until the
   user approves, then returns `{token}` once, and answers `400 expired`
   after that or once `expiresIn` seconds have passed.

## Errors

An error has an HTTP status and a body of type
`application/problem+json`, a problem as
[RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) defines it, with
IRT's `code` added:

```json
{
  "type": "about:blank",
  "title": "Not Found",
  "status": 404,
  "detail": "project not found",
  "code": "not_found"
}
```

`code` is a stable string to branch on, such as `not_found`, `invalid`,
`limit` or `unauthorized`; a data call's codes are `E_` codes. `detail`
is for people; branch on `code`, never on `detail` or `title`. `type` is
always `about:blank`, so `title` is the status's name and says nothing
`status` doesn't. A suspended account's uploads, make-live and new
projects get `403` with the code `suspended`. A few errors add members of their own, named where
they're described, such as a refused deploy's `roomType`.

Every endpoint answers errors this way, a malformed body or an unknown
path included. The one exception is a [room request](#room-requests),
whose response is the room's own.

## Projects

| Method | Path | Body | Does |
|---|---|---|---|
| GET | `/projects` | | Lists your projects |
| POST | `/projects` | `{slug, name}` | Creates a project |
| GET | `/projects/{p}` | | Gets a project and its settings |
| PATCH | `/projects/{p}` | `{name?, settings?}`, with only the settings to change | Updates a project |
| DELETE | `/projects/{p}` | | Deletes a project |

`{p}` is the project's slug.

## Project settings

| Setting | Default | Allowed | Meaning |
|---|---|---|---|
| `players.guests` | `true` | boolean | Clients may join with no player token |
| `players.createRooms` | `true` | boolean | Clients may create rooms and use join codes, and connecting to a room that doesn't exist creates it |
| `players.listPublic` | `true` | boolean | Clients may list active public rooms |
| `players.quickJoin` | `false` | boolean | Clients may join any public room with space, or a new one |
| `players.listPublicWithoutToken` | `false` | boolean | Anyone may list public rooms with no token, even with `players.guests` off |
| `players.readLeaderboardsWithoutToken` | `false` | boolean | Anyone may read leaderboards with `clientRead: true` with no token, even with `players.guests` off |
| `voice.enabled` | `false` | boolean | Connections get a voice token |
| `voice.maxSpeakers` | `64` | integer 1 to 64 | A ceiling on each room's own `voice.maxSpeakers`, applied from a room's next wake; see [Proximity voice](/docs/room/guides/voice#turning-it-on) |
| `rooms.size` | `"standard"` | `"standard"`, `"large"`, `"extra-large"` | Room size for new rooms |
| `rooms.retention` | `"7d"` | `"none"`, `"<n>h"`, `"<n>d"` up to 365 days, `"forever"` | How long a room is kept after it hibernates; `"none"` deletes it when it empties |
| `rooms.replayRetention` | `"7d"` | `"<n>h"` or `"<n>d"`, up to 30 days | How long a [replay](/docs/room/guides/replays) is kept after it ends; clips are kept until deleted, a room's newest 100 |
| `rooms.buildUpdate` | `"hibernate"` | `"restart"`, `"hibernate"` | Running rooms move to a new build at once, or on their next hibernate |
| `rooms.rollbackOnCrashLoop` | `true` | boolean | When a newly live build crash-loops, make the build it replaced live again, once per build; see [Builds](/docs/hosting/builds#automatic-rollback) |
| `data` | none | see [Player data](/docs/room/guides/player-data#declaring-it) | Player data keys clients may write, and the project's collections and leaderboards; normally declared in `irt.config.ts` |
| `limits.maxActiveRooms` | `32` | integer 1 to 10,000 | Spending cap: rooms active at once; never from code |
| `limits.maxRoomHoursPerDay` | `200` | integer 1 to 100,000 | Spending cap: room-hours per day; never from code |
| `limits.maxRooms` | `1000` | integer 1 to 1,000,000 | Rooms kept at once, active or hibernated; creating one more answers `429 limit`; never from code |
| `limits.maxSleepingConnections` | `10000` | integer, 0 to 1,000,000 | Connections the project's [sleeping rooms](/docs/room/guides/hibernation#sleeping-rooms) hold at once; never from code |
| `webhookUrl` | none | https URL | Where [webhook](/docs/http/webhooks) events go; never from code |

Settings go under `settings`, in the same nested shape as the table, and
`null` resets one to its default. Any other top-level field is a `400
invalid` that says so:

```sh
curl -X PATCH $IRT_API_URL/projects/my-game \
  -H "Authorization: Bearer $IRT_API_KEY" -H "Content-Type: application/json" \
  -d '{"settings": {"webhookUrl": "https://example.com/irt", "players": {"guests": false}}}'
```

A setting the live build declares in its
[`irt.config.ts`](/docs/tools/cli#irtconfigts) can't be changed here: a
`PATCH` of it answers 409 naming that build.

A project's client config, which the client SDK needs to connect, is its
project URL: `{project: "https://rooms.irt.io/my-game/"}`.

## Keys and secrets

| Method | Path | Body | Does |
|---|---|---|---|
| GET | `/projects/{p}/api-keys` | | Lists API keys |
| POST | `/projects/{p}/api-keys` | `{name}` | Creates an API key and returns it, once |
| DELETE | `/projects/{p}/api-keys/{id}` | | Deletes an API key |
| GET | `/projects/{p}/signing-keys` | | Lists signing keys: `{signingKeys: [{id, createdAt}]}` |
| POST | `/projects/{p}/signing-keys` | none | Creates a signing key and returns `{id, secret, createdAt}` with `201`; the secret is shown only this once |
| DELETE | `/projects/{p}/signing-keys/{id}` | | Deletes a signing key; `204` |
| POST | `/projects/{p}/webhook-secret` | | Rotates the webhook secret and returns it, once |
| GET | `/projects/{p}/secrets` | | Lists secret names |
| PUT | `/projects/{p}/secrets/{name}` | `{value}` | Sets a secret |
| DELETE | `/projects/{p}/secrets/{name}` | | Deletes a secret |

Signing keys sign [player tokens](/docs/http/player-tokens). Creating one
takes no request body; a body sent anyway, such as `{}`, is ignored. A
project has at most 5 signing keys, and creating a sixth answers `422`
with the code `limit`. Signing keys are managed with a login or personal
token, from the dashboard or `irt signing-keys`: an API key gets `403`.
Secrets reach room hosts as environment variables; their values are
never returned. `PATH`, `NODE_OPTIONS`, `HTTPS_PROXY`,
`NODE_USE_ENV_PROXY` and names starting with `IRT_` are reserved, and
setting one answers `400`. A secret's value is at most 32 KB; the other
limits on keys and secrets are in [Limits](/docs/hosting/limits#accounts-and-projects).

## Builds

| Method | Path | Body | Does |
|---|---|---|---|
| POST | `/projects/{p}/builds` | the build tarball, `application/gzip` | Uploads a build; returns it, with `id`, `types` and `createdAt` |
| GET | `/projects/{p}/builds` | | Lists builds, newest first, with which is live |
| POST | `/projects/{p}/builds/{id}/live` | | Makes a build live |
| POST | `/projects/{p}/schema-check` | `{type, schema, stateVersion}` | Compares a room type's schema with the live build's without making anything live; returns `{build, check}` |
| POST | `/projects/{p}/restart` | `{room?}` | Moves running rooms, or one, onto the live build now; returns `{rooms}` |

Making a build live switches the site at once and moves rooms to it
according to `buildUpdate`. The tarball's layout is in
[Builds and deploys](/docs/hosting/builds#whats-in-a-build).

A build's `types` are its [room types](/docs/guides/concepts#rooms) by
name, as its manifest declares them: each with `schemaHash`, and
`schema`, `stateVersion` and `entry` for a standard type, or `native`,
`schema`, `stateVersion` and `tickRate` for a native one, and its own `size`, `maxPlayers` and `retention` when it
sets them. Making a build live returns it with `schemaChecks`, each type
in both builds by name with its
[schema check](/docs/hosting/builds#schema-check-at-deploy), and
`schemaCheck`, the `default` type's or `null`, and `siteUrl`, the
address its site is served at, such as `https://my-game.irt-serve.com`,
or `null` for a build without a site. A refusal, `409` with
code `schema_change` or `type_removed`, names the type in `roomType`,
and a `schema_change` lists each change in `changes`.

Each change in a check is `{change, scope, kind, field?, from?, to?,
breaking, message}`: what changed, such as `field_removed` or
`type_changed`; where the kind's records are in a migration's room
state, `state`, `private` or `entity`; a field's type before and after,
a bounded string as `string(8)`; and whether room state from the live
build loads without a migration. `/schema-check` gives the same check
for one type's `schema` and `stateVersion` before you upload, with
`check` `null` when the live build has no such type, and `409`, code
`no_live_build`, when there's none. It reads no room records, so its
`result` can be `refused`, which a deploy turns into `no_room_state`
when no room holds room state at that version.

## Rooms

| Method | Path | Body or query | Returns |
|---|---|---|---|
| POST | `/projects/{p}/rooms` | `{id?, type?, size?, retention?, public?, joinCode?, meta?, maxPlayers?}` | the room |
| GET | `/projects/{p}/rooms` | `?public&cursor` | active rooms |
| GET | `/projects/{p}/rooms` | `?status=all&cursor` | every room the project keeps, hibernated ones included |
| GET | `/projects/{p}/rooms/{id}` | | the room, with its status |
| DELETE | `/projects/{p}/rooms/{id}` | | `204` |
| any | `/projects/{p}/rooms/{id}/fetch/*` | the request for the room | the room's response; see [Room requests](#room-requests) |
| any | `/projects/{p}/rooms/{id}/fetch` | the request for the room | the room's response to a request for its `/` |
| POST | `/projects/{p}/rooms/{id}/messages` | `{message}` | `null`; a native room sends `message` to every connection |
| GET | `/projects/{p}/rooms/{id}/state` | `?meta=1` | the room's `room.state`; with `meta=1`, `{state, tick, tickRate, savedAt}`, where `savedAt` is when room state was last written (RFC 3339), for computing time-derived values; a room whose build uses an `@irtio/room` older than `?meta=1` answers `422 room_error`, so rebuild and deploy to use it |
| GET | `/projects/{p}/rooms/{id}/profile` | | an active room's tick profile over its last second, `{window, profile}`, per phase `{count, total, p50, p95, max}` in milliseconds; `409 room_not_active` for a room that isn't active, which isn't woken for it; a build whose `@irtio/room` predates it answers `422 room_error` |
| POST | `/projects/{p}/rooms/{id}/kick` | `{player}` | `204`; closes the player's connection with 4006 |
| POST | `/projects/{p}/rooms/{id}/voice/mute` | `{player, muted}` | `204`; mutes or unmutes the player's voice |
| POST | `/projects/{p}/rooms/{id}/voice/remove` | `{player}` | `204`; disconnects the player from the room's voice |

A room looks like this:

```json
{
  "id": "forest-7",
  "url": "https://rooms.irt.io/my-game/forest-7",
  "status": "active",
  "build": "b_01J9Z3",
  "size": "standard",
  "public": true,
  "joinCode": "K7QX2M",
  "meta": { "mode": "coop" },
  "maxPlayers": 4,
  "players": 3,
  "createdAt": "2026-11-04T10:00:00Z",
  "stateBytes": 18342
}
```

`url` is the room's URL, `https://rooms.irt.io/<project>/<room ID>`,
which clients connect to; every room the API returns has it. `status`
is `active`, `waking` or `hibernated`. `stateBytes`, only on
`GET /projects/{p}/rooms/{id}`, is the size of the room's room state as
last saved to object storage, which trails a running room by up to 30
seconds; it's `null` before the room's first save. A room stops when its
room state passes 32 MB. Leaving out `id` on
create generates one. `type` is the room's [room type](/docs/guides/concepts#rooms), one of
the live build's, else the type named `default`; a build without one
answers `400 invalid` naming its types. A project with no live build has
one type, `default`, with no schema and no room code: its rooms relay
messages between players and keep presence and a leader, so a page can
use the project before its first deploy. Such a room's `build` is
`"empty"`, and it moves to your first build as rooms move to any new
live build. Without `size`, a room gets its
type's size, else the project's `rooms.size`, and the same for
`maxPlayers` and `retention`.

A room runs in one region, and a project's rooms can be in any. `region`
on create picks one, such as `"eu"`, for a match whose players you know
are near it; without it, the room goes in your project's default region.
A room created by a client goes in the region nearest that client. A
room never moves region, and its URL doesn't name one: clients connect to
whichever region holds it. Creating a room with an `id` that a room in
another region has answers `409`.

Creating a room doesn't start it. It's `hibernated`, with `build: null`,
until its first connection or API call, which starts it on the live
build like a wake: the client sees `waking` (the SDK's `waking` event), and the room runs `onCreate()`, not `onWake()`, since it
has no room state yet. `build` is set from then on. A room created by
connecting to an ID that doesn't exist starts the same way. `maxPlayers` caps the room's connections, from 1
to its size's connection limit; connecting past it closes with 4003. It's
`null` when the room is capped only by its size. `public` is set at
creation and changed by room code's `room.setPublic()`; it's what quick join
and the public list follow, and `?public` lists only active rooms where it's
true. `retention` gives the
room a retention of its own, with the same values as `rooms.retention`,
which wins over the project's: a game can keep its persistent rooms
`"forever"` and let throwaway ones go after a day. Rooms clients create
always follow the project's.

A list is `{rooms, cursor}`; pass `cursor` back for the next page until
it's `null`. With `?status=all` it lists every room the project keeps,
sorted by ID, 500 a page: active rooms as full room objects, and hibernated ones as
`{id, status: "hibernated", players: 0}`. `public` can't be combined with
`status=all`. A room deleted through this API leaves the list at once.
A room created moments ago by a client, or deleted by its retention, may
be missing from it, or still in it, for a few seconds. A request, a message or a state read wakes a
hibernated room, so the call may take as long as a wake, and the room
then stays up for 30 seconds of room-hours before it hibernates again.
There's no read of a hibernated room's stored state. To show a
room's data publicly without waking it on every view, keep a copy in a
backend of your own: read the room while `GET /projects/{p}/rooms/{id}`
says it's `active`, and between reads compute what time changes from
`?meta=1`'s `tick` and `savedAt`. A site alone can't do it, since it
can't hold an API key and `/api` on its domain is reserved. Don't
refresh on `room.hibernated`: that read wakes the room, which hibernates
and sends `room.hibernated` again.

### Room requests

A request to `/projects/{p}/rooms/{id}/fetch/*` goes to the room's
[`fetch()`](/docs/room/one-page#requests-from-your-backend), which answers it
with a `Response`, as a Worker takes HTTP. The path `/fetch/*` can't
collide with the room's other endpoints, so the room's own routes are
whatever comes after it:

```sh
curl -X POST https://api.irt.io/v1/projects/my-game/rooms/forest-7/fetch/grant \
  -H "Authorization: Bearer $IRT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"player": "u_42", "gems": 5}'
```

- **Methods.** `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`; any
  other answers `405`.
- **What the room gets.** A `Request` whose URL is `https://room.invalid`
  followed by the path below `/fetch` and the query, so the request
  above is `POST https://room.invalid/grant`. Its headers are only
  `Accept`, `Accept-Language`, `Content-Type`, `Idempotency-Key`,
  `If-Match`, `If-Modified-Since`, `If-None-Match`,
  `If-Unmodified-Since`, `User-Agent` and `X-` headers other than
  `X-Forwarded-*`, `X-IRT-*` and `X-Real-IP`, at most 32 of them, or the
  call answers `400 invalid`. `Authorization` and cookies never reach
  the room. The body is at most 1 MiB, or the call answers
  `413 too_large`.
- **What the caller gets.** The status and body of the room's response,
  the body at most 1 MiB, and of its headers only `Cache-Control`,
  `Content-Language`, `Content-Type`, `ETag`, `Last-Modified`,
  `Location`, `Retry-After` and `X-` headers other than those above. A
  response the API can't pass on, such as one with a larger body,
  answers `502 room_error`.
- **Errors in the room.** A `fetch()` that throws answers `500` with code
  `room_error` and the detail `fetch threw: ...`, and the room logs it
  at level `error`. One that throws `CallRejected`, for an expected
  refusal, answers `422 room_error` with `fetch rejected the request: ...`,
  and isn't logged. A room whose build has no `fetch()` answers
  `404 not_found`; with `rooms.buildUpdate` `"hibernate"`, an active room
  still runs the build it woke on, which may be older than the live one.
  These are problems, as the API's own errors are.

```json
{
  "type": "about:blank",
  "title": "Internal Server Error",
  "status": 500,
  "detail": "fetch threw: unknown player",
  "code": "room_error"
}
```

Any other status and body is the room's own response, passed on as it
is, so tell the API's errors from the room's by `code` and the
`application/problem+json` type, or have the room answer its own errors
as problems too.

`fetch()` may return a promise; the API waits for it, for up to 10
seconds. A room that hibernated or stopped before it answered, or didn't
answer in time, answers with an error; the request may or may not have
run.

`/messages` is for a [native room](/docs/guides/concepts#rooms): it sends
`message` to every connection, as a player's message is sent, with an
empty sender. A room with room code answers it `422 room_error`; send
it a request instead. A state read the room can't answer also answers
`422 room_error`.

A room that can't be woken answers `503 unavailable`; when the cause is
in the build, such as room code that throws on load or a room SDK the
host doesn't support, `irt logs` has a line saying why. A project over its
spending limit or out of credit answers `429 limit`, and a router that got no
answer in time `504 timeout`.

Kick answers `404` when the player isn't connected to the room, and the
voice calls when the player isn't in the room's voice. The voice calls
answer `409` with code `voice_off` when voice isn't available, and
`502 unavailable` when the voice server doesn't answer. See [Moderation](/docs/hosting/moderation).

## Bans

| Method | Path | Body | Does |
|---|---|---|---|
| GET | `/projects/{p}/bans` | | Lists the bans that haven't expired, newest first: `{bans}` |
| POST | `/projects/{p}/bans` | `{player, reason?, expiresAt?}` | Bans a player, or replaces their ban; returns the ban with `201` |
| DELETE | `/projects/{p}/bans/{player}` | | Unbans a player; `204`, or `404` when the player has no ban in force |

A ban is `{player, reason, expiresAt, createdAt}`; `expiresAt` is `null`
for a permanent ban, and must be in the future when given. A player ID is
1 to 134 bytes; URL-encode it in the path, so `guest:ab12` is
`guest%3Aab12`. A reason is at most 1000 bytes. A project can have 10,000
active bans; banning one more answers `422 limit`. The router closes a
banned player's connections with 4013 within a few seconds and refuses
new ones.

## Replays and clips

| Method | Path | Does |
|---|---|---|
| GET | `/projects/{p}/rooms/{id}/replays` | Lists the room's [replays](/docs/room/guides/replays), newest first: `{replays}` |
| GET | `/projects/{p}/rooms/{id}/replays/{replay}` | Gets one replay |
| GET | `/projects/{p}/rooms/{id}/replays/{replay}/file` | Downloads the replay's file |
| DELETE | `/projects/{p}/rooms/{id}/replays/{replay}` | Deletes the replay; `204` |
| GET | `/projects/{p}/rooms/{id}/clips` | Lists the room's clips, newest first: `{clips}` |
| GET | `/projects/{p}/rooms/{id}/clips/{clip}` | Gets one clip |
| GET | `/projects/{p}/rooms/{id}/clips/{clip}/file` | Downloads the clip's file |
| DELETE | `/projects/{p}/rooms/{id}/clips/{clip}` | Deletes the clip; `204` |

A replay looks like this:

```json
{
  "id": "match-42",
  "room": "arena-3",
  "generation": 7,
  "build": "b_01J9Z3",
  "tickRate": 20,
  "startedAt": "2026-11-04T10:00:00Z",
  "endedAt": "2026-11-04T10:06:40Z",
  "firstTick": 1,
  "lastTick": 8000,
  "bytes": 482113,
  "expiresAt": "2026-11-11T10:06:40Z"
}
```

`endedAt` is `null` while the room still records it, and `firstTick`
and `lastTick` are `null` until its first ticks are stored. A clip
looks like this:

```json
{
  "id": "final-2",
  "room": "arena-3",
  "replay": "match-42",
  "createdAt": "2026-11-04T10:06:39Z",
  "seconds": 12,
  "tickRate": 20,
  "fromTick": 7760,
  "toTick": 8000,
  "bytes": 7737,
  "shared": true
}
```

`shared` says whether the project's players may download the clip
themselves, from `rooms.irt.io`.

A clip has no `expiresAt`: it's kept until you delete it, the room is
deleted through the API, or the room has made 100 newer clips; a room
keeps its newest 20 replays too. See [Limits](/docs/hosting/limits#replays-and-clips). A file is `application/octet-stream`, the bytes
`loadReplay()` from `@irtio/client/replay` takes; a clip's file plays from
`fromTick`. A replay's file grows while the room records it. Each call
answers `404 not_found` for a replay or clip the room doesn't have,
deleted ones included.

These calls take any of the credentials in [Authentication](#authentication). Players watch a replay,
or a clip the room didn't share, when your backend downloads it and
serves it to them.

A clip the room made with `share: true` is also served to players at
`https://rooms.irt.io/v1/clips/{p}/{room}/{clip}`, with a player or
guest token as `Authorization: Bearer`, or none when the project lets
guests in. It answers the clip's file, or `404 not_found` for a clip the
room doesn't have or didn't share, at most 30 a minute per address. The
client SDK's `loadClip()` makes this call; see
[Replays and clips](/docs/room/guides/replays#sharing-clips-with-players).

## Data

| Method | Path | Body | Does |
|---|---|---|---|
| POST | `/projects/{p}/data` | one operation, at most 128 KB | Runs a player data, collection or leaderboard operation as the server |

The body is an operation, such as `{"op": "player.get", "player":
"ada", "key": "save"}`; the operations are those of the
[room SDK](/docs/room/one-page#player-data-collections-and-leaderboards),
named `player.get`, `player.set`, `player.increment`, `player.delete`,
`player.list`, `entry.get`, `entry.put`, `entry.list`, `entry.delete`,
`board.submit`, `board.top` and `board.around`, with their arguments as
fields and `null` meaning an optional one is left out. A backend may do
every operation, and also `player.purge`, which deletes a player's data
and every entry they own, leaderboard scores included, and answers
`{keys, entries}`, the numbers deleted: use it for a deletion request.

```sh
curl -X POST $IRT_API_URL/projects/my-game/data \
  -H "Authorization: Bearer $IRT_API_KEY" -H "Content-Type: application/json" \
  -d '{"op": "board.top", "collection": "highscores", "period": "week", "limit": 10}'
```

A body holds one operation, so a call succeeds or fails as a whole.
The answer is `200` with `{"ok": true, "result": ...}`, or a
[problem](#errors) whose `code` is an `E_` code, with that code's
status:

| Status | `code` |
|---|---|
| 400 | `E_INVALID` |
| 403 | `E_FORBIDDEN` |
| 404 | `E_UNKNOWN` |
| 409 | `E_VERSION`, `E_TYPE` |
| 429 | `E_QUOTA`, `E_LIMIT`, `E_SPENDING` |
| 503 | `E_UNAVAILABLE` |

```json
{
  "type": "about:blank",
  "title": "Conflict",
  "status": 409,
  "detail": "version didn't match",
  "code": "E_VERSION"
}
```

`E_UNAVAILABLE` comes when the data service can't be reached within 5
seconds; a write that timed out may or may not have happened, so retry
it with `version`. A `429` is worth retrying only for `E_LIMIT`. What
each code means is in [Errors](/docs/client/errors#data-calls).

Clients reach the same operations, with a client's rights, at
`https://rooms.irt.io/v1/data/{p}`, with `POST` and a player or
guest token as `Authorization: Bearer`, and `POST https://rooms.irt.io/v1/guest` with
`{project}` for a guest token, `{token, player}`, at most 30 a minute
per address for each project. With `players.readLeaderboardsWithoutToken`
on, `board.top` and `board.around` work with no `Authorization` header,
on boards with `clientRead: true`; every other call without a token is
`401` with code `unauthorized`. They answer as `/projects/{p}/data`
does, and the router's own limits answer `429 E_LIMIT`. The client
SDK's `dataClient()` makes these calls.

## Logs and usage

These calls read a project's logs, usage, stats and alerts:

- `GET /projects/{p}/logs?since=...&room=...&follow=1` returns room host
  output, as `{"lines": [...]}`, each line `{"at", "room", "roomType",
  "stream", "line"}`. `room` and `roomType` are the room that printed it
  and its type, such as `"default"`, or null for a line that belongs to
  no room. `room=` keeps only one room's lines; a malformed room ID is
  400. With `follow`, it's a stream of server-sent events, one line
  each. See [`irt logs`](/docs/tools/cli#irt-logs---follow---since-time---room-id)
  for which room a line belongs to.
- `GET /projects/{p}/usage?from=...&to=...` returns usage by day:
  room-hours by room size, traffic, voice-minutes and cost. `from` and
  `to` are UTC dates, `YYYY-MM-DD`, both included, by default the last 30
  days.
- `GET /projects/{p}/stats?from=...&to=...` returns each build's peak
  players and rooms, reconnects, and the errors and tick cost its rooms
  report, over a range of at most 14 days, by default the last 24 hours.
- `GET /projects/{p}/builds/{id}/stats?from=...&to=...` returns one
  build's per minute, over at most 24 hours, by default the last hour.
- `GET /projects/{p}/stats/minutes?from=...&to=...` returns every build
  added together per minute, over at most 24 hours, by default the last
  hour.
  For all three, `from` and `to` are RFC 3339 times, such as
  `2026-11-04T12:00:00Z`, or dates, such as `2026-11-04`, which mean
  midnight UTC at their start; anything else answers `400 invalid`. See
  [Stats and usage alerts](/docs/hosting/stats).
- `GET /projects/{p}/alerts` returns today's usage alerts.
