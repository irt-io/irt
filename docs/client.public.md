---
title: Client API
description: The interfaces and functions a game's page or a Node script connects to rooms with, one page each.
section: Client API
order: 1
api: Client API
kind: landing
since: "5.0"
---

The **Client API** is what a game's page or a Node script uses to talk to rooms: it connects to a room by its URL, holds the room's state as it syncs and sends the room messages and calls. It's exported by `@irtio/client`, which runs in browsers and in Node 24 or later.

A connection starts with [`connect()`](/docs/client/connect), which resolves to a [`RoomClient`](/docs/client/room-client), the object the rest of the API hangs from.

## Concepts and usage

Every room has a URL under its project's URL: the room `main` of the project at `https://rooms.irt.io/my-game/` is `https://rooms.irt.io/my-game/main`. Client code connects to a room by its whole URL, and passes the project URL to the requests about the project's rooms rather than one room, such as creating one. The client connects over WebTransport where the platform has it and over WebSocket otherwise, and it doesn't draw anything, so it works with any engine or framework; see [Engines and frameworks](/docs/client/guides/engines). Node scripts, bots and load tests use the same package; see [Node clients and bots](/docs/client/guides/node).

The room sends state updates, and the client applies each one whole to its entity store: the room's shared state, the player's private state, who is in the room and the entities in the player's view. The client writes only the fields of entities its player owns. To change anything else, it sends a message or makes one of the calls the room's schema declares.

When the connection drops, the client reconnects by itself and syncs again, unless the close code says that reconnecting can't help; [Errors and close codes](/docs/client/errors) lists each code. A room that nobody is connected to hibernates, and the next connection wakes it while the client waits.

For movement that feels instant, the client runs the room's stepper to predict the local player and draws remote entities between updates; see [Client prediction](/docs/client/guides/prediction). A game without a backend creates, finds and joins rooms with the room-wide requests, and keeps player data, collections and leaderboards with [`dataClient()`](/docs/client/dataclient). The [UI kit](/docs/client/ui-kit) builds the screens most games need on top of the API.

## Interfaces

[`RoomClient`](/docs/client/room-client)
: One connection to a room: its state, its events and the methods that send messages and calls.

[`RoomOpenEvent`](/docs/client/room-open-event)
: The event a `RoomClient` fires when it holds the room's full state after having no connection.

[`RoomMessageEvent`](/docs/client/room-message-event)
: The event a `RoomClient` fires when a message from the room arrives.

[`RoomCloseEvent`](/docs/client/room-close-event)
: The event a `RoomClient` fires when its connection drops or ends.

[`EntityStore`](/docs/client/entity-store)
: The entities the client holds, reached as `room.entities`, with callbacks for their changes.

[`ClientEntity`](/docs/client/client-entity)
: One entity as the client sees it, with its fields as read-only properties.

[`OwnedEntity`](/docs/client/owned-entity)
: An entity the local player owns, whose writable fields the client can set.

[`PresenceList`](/docs/client/presence-list)
: Who is in the room, reached as `room.presence`.

[`PresenceEntry`](/docs/client/presence-entry)
: One player's presence: their name, status and whether they're connected.

[`PresenceEvent`](/docs/client/presence-event)
: The event a `PresenceList` fires when a player joins, changes or leaves.

[`Prediction`](/docs/client/prediction)
: The entities the local player's input drives, stepped ahead of the room with the room's stepper.

[`Interpolator`](/docs/client/interpolator)
: Remote entities' fields drawn between state updates.

[`Reckoner`](/docs/client/reckoner)
: Remote entities' fields carried on by the stepper of a prediction.

[`Drawer`](/docs/client/drawer)
: Entities' fields drawn each on its own timeline: the local player's in a prediction's bubble, the room's outside it.

[`DataClient`](/docs/client/data-client)
: Player data, collections and leaderboards without a room connection.

[`ClientLeaderboard`](/docs/client/client-leaderboard)
: One of the project's leaderboards, as a client submits to and reads it.

[`WireStats`](/docs/client/wire-stats)
: The messages and bytes a client sent and received, reached as `room.stats`.

[`Voice`](/docs/client/voice)
: The player's connection to the voice server, from `@irtio/client/voice`.

[`Replay`](/docs/client/replay)
: A replay or clip being played back, from `@irtio/client/replay`.

## Functions

[`connect()`](/docs/client/connect)
: Connects to a room and resolves once the client holds its full state.

[`createRoom()`](/docs/client/createroom)
: Creates a room and returns its URL and join code.

[`joinByCode()`](/docs/client/joinbycode)
: Returns the URL of the room a join code names.

[`listPublic()`](/docs/client/listpublic)
: Lists the project's public rooms.

[`quickJoin()`](/docs/client/quickjoin)
: Picks a public room with space, or creates one, and returns its URL.

[`dataClient()`](/docs/client/dataclient)
: Returns a `DataClient` for the player's data, collections and leaderboards.

[`fetchFile()`](/docs/client/fetchfile)
: Downloads an entry's file through a URL room code handed out, and checks its size and SHA-256.

[`reloadForNewBuild()`](/docs/client/reloadfornewbuild)
: Reloads the page once after a 4004, so the browser loads the live build's site.

[`dialWebSocket()`](/docs/client/dialwebsocket)
: Dials a room over WebSocket, for a custom transport to wrap, from `@irtio/client/dev`.

[`joinVoice()`](/docs/client/joinvoice)
: Joins the voice server of a room's project, from `@irtio/client/voice`.

[`loadReplay()`](/docs/client/loadreplay)
: Loads a replay or clip file to play back, from `@irtio/client/replay`.

[`loadClip()`](/docs/client/loadclip)
: Downloads a clip its room shared and loads it to play back, from `@irtio/client/replay`.

[`simulateNetwork()`](/docs/client/simulatenetwork)
: Adds latency, jitter and loss to a client's connection, from `@irtio/client/dev`.

## Errors

[`IrtError`](/docs/client/irt-error)
: What `connect()`, calls and the room-wide requests reject with, and what a `close` event carries.

[Errors and close codes](/docs/client/errors) gives every close code a connection can end with, and whether the client reconnects after it.

## Shared with the Room API

`@irtio/client` also exports what a room and its clients share, so that a schema module imports from either package. The Room API documents them:

[`defineSchema()`](/docs/room/defineschema)
: Declares the room's shared and private state, entity kinds, calls and inputs.

[`entity()`](/docs/room/entity)
: Declares an entity kind and its fields.

[`json()`](/docs/room/json)
: Declares a JSON field with a type.

[`string()`](/docs/room/string)
: Declares a string field with a maximum length.

[`defineCalls()`](/docs/room/definecalls)
: Declares the calls clients can make.

[`call()`](/docs/room/call)
: Declares one call and its args.

[`defineStepper()`](/docs/room/definestepper)
: Declares the step the room and client prediction share.

[`Schema`](/docs/room/schema)
: The room's kinds and calls, shared by the room and its clients.

[`CallDeclaration`](/docs/room/call-declaration)
: One call a schema declares, with its args and reply.

[`PlayerData`](/docs/room/player-data)
: One player's data, kept across every room of the project. A client reaches only its own player's.

[`Collection`](/docs/room/collection)
: A collection of the project's entries, such as levels or saved games.

[`DataError`](/docs/room/data-error)
: What player data, collection and leaderboard calls reject with.

[`isBot()`](/docs/room/bot)
: Tells a bot's player ID from a person's.

A client's `PlayerData` and `Collection` do less than room code's: they cache nothing, reach only the client's own player data, read and write entries as the collection's `clientRead` and `clientWrite` allow, have the router's rate limits and can't use `once`. [`DataClient`](/docs/client/data-client), [`RoomClient.playerData`](/docs/client/room-client/playerdata), [`RoomClient.collection()`](/docs/client/room-client/collection) and [`RoomClient.leaderboard()`](/docs/client/room-client/leaderboard) say what a client may do.

`CloseCode` names the close codes that [Errors and close codes](/docs/client/errors) lists, such as `CloseCode.RoomHibernated` for 4011.

## Examples

### Joining the chat

This client connects to the room `main` of the project `my-game`, logs every message the room sends and says hello.

```ts
// chat.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/main");
room.addEventListener("message", ({ data }) => console.log(data));
room.send({ type: "chat", text: "hello" });
```

## See also

- [Client API on one page](/docs/client/one-page), the whole of `@irtio/client` on one page, for reading straight through
- [Client API guides](/docs/client/guides), a guide to each part of the API
- [Errors and close codes](/docs/client/errors), for what each close code means and whether the client reconnects
- [UI kit](/docs/client/ui-kit), for invites, a room browser, a lobby and voice chat
- [Room API](/docs/room), the other end of every connection
