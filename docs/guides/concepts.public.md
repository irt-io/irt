---
title: Concepts
description: The terms IRT uses for accounts, projects, rooms and how players reach them.
section: Guides
order: 4
---

IRT uses these words consistently in the docs, the dashboard, the API and
logs. Two rules matter most: **hibernate** and **wake** are things rooms
do, and a room's saved data is its **room state**.

## Your account

**Account.** What owns your projects and pays for them. Your rooms run
isolated from other accounts' rooms.

**Project.** One game or app, with its own settings, secrets, keys and
builds. A project has a slug, unique across IRT, used in URLs and in its
site's address: `my-game` is served at `my-game.irt-serve.com`. There are
no environments inside a project; use a separate project for staging.

**Build.** A deployable version of a project: its bundled room code and,
optionally, its site. One build is live at a time. Making a build live
switches the site at once and moves rooms to it according to the
project's `rooms.buildUpdate` setting.

**Site.** A project's static files, such as its web client, served from
`<project>.irt-serve.com`. Your content is never served from `irt.io`.

**Backend.** Your own server-side code outside rooms, if you have one. It
talks to IRT through the [HTTP API](/docs/http) and
[webhooks](/docs/http/webhooks), and signs [player tokens](/docs/http/player-tokens).

## Rooms

**Room.** One running game instance, addressed by a room ID that is 1 to
64 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`, unique within the
project. Rooms are the unit of pricing.

**Room URL.** A room's address, `https://rooms.irt.io/<project>/<room ID>`,
such as `https://rooms.irt.io/dots/forest-7`, which clients connect to.
It's for connecting only: opening one in a browser gets an error, not
the game. A game's share links are its own page's URLs, such as
`https://dots.irt-serve.com/?room=forest-7`.

**Project URL.** `https://rooms.irt.io/<project>/`, which the project's
room URLs go under: `new URL("forest-7", "https://rooms.irt.io/dots/")`
is `https://rooms.irt.io/dots/forest-7`. The client's calls about a
project's rooms rather than one room, such as creating a room, take it.
Under `irt dev`, it's `http://127.0.0.1:7350/<project>/`. A game keeps it
in one constant, as the `project.js` that `irt init` writes does. See
[Hosting your page](/docs/hosting/pages).

**Room type.** One of the named room definitions a build declares in
`irt.config.ts`'s `rooms`, such as a `lobby` and a `match`, each with its
own room module, schema, room state version and migrations, or with a
lobby's or party's settings. The rooms of one project share its players
and player data. A room's type is
set when it's created and never changes. A create, quick join or
connection that names no type gets the type named `default`, which a
project with `room` instead of `rooms` has as its only type; a build
without one needs a type named every time. A connection for another type
than its room's closes with 4015. The room types are the live build's,
so a project has none until its first deploy. A type may set its own
room size, `maxPlayers` and retention.

**Lobby and party.** Room types IRT runs from settings in
`irt.config.ts`, with no room code of yours. A **lobby** gathers
players, keeps their presence, who's ready and a leader, and when its
start rule holds hands them all off to a new room of a type with room
code. A **party** does the same, but its players stay connected to it
while they play, so it keeps them together from one match to the next.
Neither takes messages from players. See [Lobbies and
parties](/docs/room/guides/lobbies).

**Room host.** A Node process, isolated to your account, that runs one or more rooms of
the same build, of any of its room types with room code. Rooms in a room host start, hibernate and stop
independently. An exception in one room stops only that room.

**Room size.** A room's class: standard, large or extra large. It sets
the room's connection limit, memory, CPU and price.

**Room-hour.** The unit rooms are billed in: an hour of a room from the
start of a wake until it has hibernated or stopped, priced by room size.
It's counted by IRT, outside the room host.

**Room state.** The serialized state of a room, kept in object storage
while it hibernates. Entities, `room.state` and private state are room
state, saved and restored without any code of yours.

**Managed store.** How the IRT SDK saves room state: each state
update's changes are streamed out of the room host as they happen, so a crashed room host
restarts its rooms with nothing lost.

**Checkpoint.** Saving room state while the room keeps running, for crash
safety.

**Hibernate.** A room saves its room state and is removed from its room
host. It happens 30 seconds after the last connection leaves, or when
the room asks. The room host keeps running its other rooms.

**Wake.** Starting a hibernated room again, in any room host of the same
build, and restoring its room state. A connection or an API call to a
hibernated room wakes it.

## Room lifecycle

```text
starting -> active -> hibernating -> hibernated -> waking -> active
                \                                              |
                 +------------------> stopped <----------------+
```

`stopped` means the room was deleted and its room state may be removed.
The API reports a room's `status` as `active`, `waking` or `hibernated`.
A room created through the API is `hibernated` until its first
connection, and that first start shows as `waking` to the client, though
it runs `onCreate()`.

## Connections and sync

**Connection.** One client's WebTransport or WebSocket session with a
room. A player has one connection per room: connecting again closes the
older connection.

**Ready state.** A client's connection state, its `readyState`:
`"connecting"`, `"waking"` while the room starts, `"open"`,
`"reconnecting"` after a dropped connection, and `"closed"`.

**Close.** What a client does to leave a room on purpose, with
`room.close()` and close code 1000. A player whose client closes has
left, so their presence ends at once, where a dropped connection keeps
it for 10 seconds in case it reconnects.

**Player token.** A short-lived JWT your backend signs to say who a player
is. Projects that allow guests can skip it. See
[Player tokens](/docs/http/player-tokens).

**Unreliable message.** A message that may be dropped or arrive out of
order, for data where only the newest value matters. Sent as a
WebTransport datagram, or over WebSocket in order with stale messages
dropped when the socket backs up.

**Tick.** One fixed-timestep step of a room's simulation, run by the IRT
SDK's tick scheduler. Only a room that declares a tick rate has ticks; a
room without one, such as a turn-based game, sends its changes as they
happen.

**Entity.** A synced object of a declared kind in a room, with typed
fields such as `f32`, `u8`, `string` and `bytes`.

**State update.** A message from a room telling a client what changed:
which entities entered its view, which changed, which left. A room with
ticks sends one per tick, one without as its code changes things. Each
has an update number. A client applies each update atomically.

**Interest key.** A value, such as a grid cell, a team or a chunk, that
entities have and connections subscribe to. A connection sees the
entities that share a key with it.

**Stepper.** A simulation step shared by a room and its clients. The room
runs it every tick; the prediction library runs the same step on the
client to predict the local player.

## How players reach rooms

**Router.** The edge behind room URLs, which clients connect to. It
authenticates connections, enforces limits, holds connections while a
room wakes and forwards them to the room, which runs isolated from other
accounts' rooms.

**Voice server.** What forwards audio between a room's connections,
outside your rooms. It runs no code of yours.
