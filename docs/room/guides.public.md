---
title: Room API guides
description: Guides to the parts of the Room API, from state sync, calls and ownership to hibernation, player data, physics, bots, replays, lobbies and voice.
section: Room API
order: 2
---

Each guide explains one part of the [Room API](/docs/room) with a working room: when to use it, how it behaves and its limits. The reference pages give every member's exact signature. If you're new to the Room API, start with State sync and interest.

## Pages

[State sync and interest](/docs/room/guides/state-sync)
: Declare entities, sync them as binary deltas and send each connection only what it should see.

[Calls](/docs/room/guides/calls)
: Ask the room to do something and get its answer, typed from one declaration.

[Ownership](/docs/room/guides/ownership)
: Let players write the values they control while the room decides what everyone sees.

[Presence](/docs/room/guides/presence)
: Show who's in the room, with a name and a small status per player.

[How rooms hibernate and wake](/docs/room/guides/hibernation)
: Find out what is saved when a room hibernates, and what happens when a player wakes it.

[Room state and the managed store](/docs/room/guides/room-state)
: Find out what IRT saves for a room, when it's written and what a crash loses.

[Player data, collections and leaderboards](/docs/room/guides/player-data)
: Keep a player's progress across rooms, store what players make and rank players.

[Lag compensation](/docs/room/guides/lag-compensation)
: Check a shot against where the target was on the shooter's screen.

[Physics](/docs/room/guides/physics)
: Simulate rigid bodies and characters with Rapier 2D or 3D, stepped by the room and predicted on the client.

[Many moving entities](/docs/room/guides/many-entities)
: Measure what thousands of moving entities cost, and sync what they intend rather than where they are to fit a room's CPU and each client's bandwidth.

[Bots](/docs/room/guides/bots)
: Add players the room drives itself, which give their seat to a person who joins a full room.

[Spectators](/docs/room/guides/spectators)
: Seat the first players to join and let everyone after them watch, from a link with the room's ID.

[Replays and clips](/docs/room/guides/replays)
: Record a room tick by tick, keep its best moments as clips and play them back.

[Lobbies and parties](/docs/room/guides/lobbies)
: Gather players in a lobby, hand them off to a room of another type and keep a party together.

[Voice chat](/docs/room/guides/voice)
: Let each listener hear the closest speakers they can see.
