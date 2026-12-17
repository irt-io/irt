---
title: Migrating from a realtime database
description: Turn a game on Firebase Realtime Database, Firestore or Supabase Realtime, whose clients write the database under security rules, into room code, with a concept map and a checklist that ends in tests.
section: Guides
order: 12
---

A game on Firebase Realtime Database, Firestore or Supabase Realtime
often has no server of its own: each client writes the database, and
security rules decide which writes stand. In IRT a **room** takes that
place: room code you write in TypeScript, which owns the game state.
Clients ask it to change something with a call, and the room changes
its state, so there's nothing for a client to write that the room
didn't allow. Read [Rooms](/docs/guides/concepts) first.

## Concept map

The left column is in Firebase Realtime Database's terms. Firestore's
`allow write: if` rules and `serverTimestamp()`, and Supabase's
row-level security policies, map the same way.

| Realtime database | IRT |
|---|---|
| A client's `set()`, `update()` or `push()`, checked by a rule's `validate` | A [call](/docs/room/guides/calls), such as `call({ x: "u8", y: "u8", color: "u8" })`. Its field types check what `validate` checked, and its handler decides what the rule's write condition decided, throwing `CallRejected` to refuse |
| `ref.on("value")` or a realtime subscription | `room.state` and entities on the client, with `room.entities.onChange()` or the `update` event. Only what changed is sent |
| A large value, such as a canvas, read whole on each change | A `bytes` field written with `patch()`, which sends only the changed bytes |
| `ServerValue.TIMESTAMP` | `room.now()` in the room; on the client, `room.serverTime()` estimates it |
| A rule that hides data from some users | A [hidden kind](/docs/room/guides/state-sync#hidden-entities), which no client is sent, or private state, which only its player is |
| `auth.uid` in rules | `connection.player`, from the player's token or IRT's guest ID |
| A Cloud Function the client calls | A call on the room |
| A Cloud Function on HTTP that your backend or a webhook calls | The room's [`fetch()`](/docs/room/room-definition/fetch) handler, reached through the [HTTP API](/docs/http) |
| The one shared database | One room with a fixed ID, created with `irt rooms create` or by its first player when `players.createRooms` is on |

## What has no direct equivalent

**Queries across everything.** A database query over every game or
player has no counterpart in room code, which sees only its own room.
Keep what you query across rooms, such as profiles and scores, in
[player data, collections and leaderboards](/docs/room/guides/player-data),
or in a database your backend owns.

**Offline writes.** A realtime database client queues writes while
offline and applies them later. An IRT client keeps up to 64 messages
and calls made while it reconnects and sends them once open, and a call
fails if its timeout passes first. The room's state is what the client
gets when it's back.

## Checklist

1. Write `schema.ts`: each node or table clients subscribe to becomes
   `state`, an entity kind, or private state for what one player alone
   reads. Import it from both the room and the client.
2. Turn each client write into a call, and move its rule into the
   call's field types and handler.
3. Replace each listener with the client's entity callbacks or the
   `update` event.
4. Move data the rules hid into hidden kinds or private state.
5. Key players by `connection.player`.
6. Write tests with `@irtio/testing` for each call, including the
   writes the rules refused. [Testing rooms](/docs/guides/testing) has a
   pattern for each.
7. Run it with `npx irt dev`, then `npx irt deploy`.
