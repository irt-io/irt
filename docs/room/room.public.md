---
title: Room
description: The Room interface of the Room API is one running room, in the context every hook gets.
section: Room API
order: 1
api: Room API
interface: Room
kind: interface
since: "5.0"
---

The **`Room`** interface of the [Room API](/docs/room) is one running room: who is connected to it, the state it keeps, and the methods that send messages, remove players and schedule work. Every hook of a room definition receives it as `room` in the context it gets last, so hooks destructure it: `onJoin(connection, { room })`.

Room code never constructs a `Room`. The room host makes one when the room is created or wakes.

> [!NOTE]
> `Room<S, P, D>` takes the room's kinds, not its schema. `RoomOf<typeof schema>` is the same type from the schema itself; see [Room API on one page](/docs/room/one-page#room).

## Instance properties

All are read only. `data` is an object the room code fills in.

[`Room.project`](/docs/room/room/project)
: The project the room belongs to.

[`Room.id`](/docs/room/room/id)
: The room ID.

[`Room.joinCode`](/docs/room/room/joincode)
: The join code the room was created with, or `null`.

[`Room.meta`](/docs/room/room/meta)
: The meta the room was created with, or `null`. Fixed for the room's life.

[`Room.creator`](/docs/room/room/creator)
: The player whose client created the room, or `null`.

[`Room.from`](/docs/room/room/from)
: The handoff that created the room, or `null`.

[`Room.tick`](/docs/room/room/tick)
: The number of ticks the room has run, kept across hibernation.

[`Room.tickRate`](/docs/room/room/tickrate)
: Ticks per second, or 0 in a room without ticks.

[`Room.state`](/docs/room/room/state)
: The shared state every connection sees.

[`Room.entities`](/docs/room/room/entities)
: The room's entities: create, find, delete and give them owners.

[`Room.presence`](/docs/room/room/presence)
: Who is in the room, connected or within their grace.

[`Room.bots`](/docs/room/room/bots)
: The bots playing in the room.

[`Room.maxPlayers`](/docs/room/room/maxplayers)
: The number of seats, which people and bots fill together.

[`Room.stateSize`](/docs/room/room/statesize)
: Room state's encoded size in bytes.

[`Room.stateLimit`](/docs/room/room/statelimit)
: The room state bytes the room's size holds; writes that would grow room state past it throw.

[`Room.connections`](/docs/room/room/connections)
: A read-only `Map` of the open connections, by connection ID.

[`Room.data`](/docs/room/room/data)
: An object for the room's own use. It isn't synced and isn't saved in room state.

[`Room.alarm`](/docs/room/room/alarm)
: The time the room's unnamed alarm is set to, or `undefined`.

[`Room.alarms`](/docs/room/room/alarms)
: A read-only array of every alarm the room has set, with its name and time, earliest first.

[`Room.recording`](/docs/room/room/recording)
: The ID of the replay being recorded, or `undefined`.

## Instance methods

[`Room.now()`](/docs/room/room/now)
: Returns the wall-clock time in milliseconds, following the test clock under `@irtio/testing`.

[`Room.private()`](/docs/room/room/private)
: Returns a player's private state, by connection or player ID.

[`Room.privatePlayers()`](/docs/room/room/privateplayers)
: Returns the IDs of the players that have private state.

[`Room.send()`](/docs/room/room/send)
: Sends a message to one connection.

[`Room.broadcast()`](/docs/room/room/broadcast)
: Sends a message to every connection, or to those that see an entity.

[`Room.sees()`](/docs/room/room/sees)
: Says whether the last state update sent to a connection showed it an entity.

[`Room.kick()`](/docs/room/room/kick)
: Closes a connection with close code 4006.

[`Room.ban()`](/docs/room/room/ban)
: Bans a player from this room.

[`Room.unban()`](/docs/room/room/unban)
: Lifts a player's ban.

[`Room.bans()`](/docs/room/room/bans)
: Returns the room's unexpired bans.

[`Room.muteVoice()`](/docs/room/room/mutevoice)
: Mutes a player's voice in this room.

[`Room.unmuteVoice()`](/docs/room/room/unmutevoice)
: Lifts a player's voice mute.

[`Room.voiceMutes()`](/docs/room/room/voicemutes)
: Returns the room's unexpired voice mutes.

[`Room.setPublic()`](/docs/room/room/setpublic)
: Puts the room on quick join and the public room list, or takes it off them.

[`Room.hibernate()`](/docs/room/room/hibernate)
: Hibernates the room now, closing its connections, or with `keepConnections` while the router holds them.

[`Room.setAlarm()`](/docs/room/room/setalarm)
: Sets an alarm, by name or the unnamed one: a time at which `onAlarm` runs, whether the room is active or hibernated then.

[`Room.clearAlarm()`](/docs/room/room/clearalarm)
: Drops one of the room's alarms.

[`Room.handoff()`](/docs/room/room/handoff)
: Moves people connected to this room into another room.

[`Room.rewind()`](/docs/room/room/rewind)
: Returns a kind's entities as an earlier tick's state update sent them.

[`Room.record()`](/docs/room/room/record)
: Starts recording a replay.

[`Room.stopRecording()`](/docs/room/room/stoprecording)
: Stops the replay being recorded.

[`Room.clip()`](/docs/room/room/clip)
: Keeps the last seconds of the recording as a clip.

[`Room.playerData()`](/docs/room/room/playerdata)
: Returns a player's data, kept across every room of the project.

[`Room.collection()`](/docs/room/room/collection)
: Returns one of the project's collections.

[`Room.leaderboard()`](/docs/room/room/leaderboard)
: Returns one of the project's leaderboards.

## Hooks

Hooks are members of the [room definition](/docs/room/room-definition), not of `Room`, and each is called with the `Room`. [`onJoin()`](/docs/room/room-definition/onjoin), for example, runs when a connection opens.

## Examples

### Greeting a player

```ts
// greet.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  onJoin(connection, { room }) {
    room.send(connection, { type: "welcome", tick: room.tick });
    room.broadcast({ type: "joined", player: connection.player }, { except: connection });
  },
});
```

## See also

- [`RoomDefinition`](/docs/room/room-definition), whose hooks receive the `Room`
- [Room API on one page](/docs/room/one-page#room), the whole of `@irtio/room` on one page
- [State sync](/docs/room/guides/state-sync)
