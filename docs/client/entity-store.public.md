---
title: EntityStore
description: The EntityStore interface of the Client API holds the entities a client sees, finds them and runs callbacks as they enter, change and leave.
section: Client API
order: 1
api: Client API
interface: EntityStore
kind: interface
since: "5.0"
---

The **`EntityStore`** interface of the [Client API](/docs/client) holds the entities a client sees: it finds them by ID, key or kind, lists the ones the local player owns and runs callbacks as they enter, change, get a new owner and leave. Each client has one, as [`room.entities`](/docs/client/room-client/entities).

Game code never constructs an `EntityStore`. The client makes one when it's constructed, and a replay has one too, as `replay.entities` on a [`Replay`](/docs/client/replay).

## Instance properties

[`EntityStore.count`](/docs/client/entity-store/count)
: The number of entities the client holds, the shared state, private state and presence entries included. Read only.

## Instance methods

[`EntityStore.get()`](/docs/client/entity-store/get)
: Returns the entity with an ID, or the entity of a kind with a key.

[`EntityStore.all()`](/docs/client/entity-store/all)
: Returns an iterator over the entities of a kind in the client's view.

[`EntityStore.mine()`](/docs/client/entity-store/mine)
: Returns an iterator over the entities of a kind the local player owns.

[`EntityStore.ownerOf()`](/docs/client/entity-store/ownerof)
: Returns the player who owns an entity, or `undefined` for the room.

[`EntityStore.onEnter()`](/docs/client/entity-store/onenter)
: Calls a function when an entity of a kind enters the client's view.

[`EntityStore.onChange()`](/docs/client/entity-store/onchange)
: Calls a function when fields of an entity of a kind change, with the fields that changed.

[`EntityStore.onCorrect()`](/docs/client/entity-store/oncorrect)
: Calls a function when the room overrules the local player's writes to an entity of a kind.

[`EntityStore.onOwner()`](/docs/client/entity-store/onowner)
: Calls a function when an entity of a kind gets a new owner.

[`EntityStore.onLeave()`](/docs/client/entity-store/onleave)
: Calls a function when an entity of a kind leaves the client's view.

## Description

The store holds every entity the room sends the client: the shared state as entity 0, its private state as entity 1, a presence entry for each player in the room, and the room's entities in the client's view. Each is a [`ClientEntity`](/docs/client/client-entity), and each the local player owns is an [`OwnedEntity`](/docs/client/owned-entity) too. Entities of a [hidden kind](/docs/room/guides/state-sync#hidden-entities) never arrive.

The client applies a state update whole, then runs the callbacks in the order the changes happened: leaves, enters, changes, owner changes and corrections. The callbacks of [`room.presence`](/docs/client/room-client/presence) run next, then the client's [`update` event](/docs/client/room-client/update-event). A callback that throws is reported as an uncaught error, with [`reportError()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/reportError), and the rest of the update still applies.

On a change of the room's generation, or a reconnect the room can't resume, every entity leaves and the full state enters again as new objects. On a reconnect the room resumes, the entities that changed while the client was away and every entity the player owns are new objects, so owner writes not yet sent when the connection dropped are dropped. Look entities up again after the [`open` event](/docs/client/room-client/open-event), or keep them from `onEnter()`, rather than holding on to them. An entity sent again on a reconnect keeps the objects of its json values that didn't change, and of their unchanged parts; one that leaves the client's view and enters again later doesn't.

## Examples

### Keeping a scene in step with the room

A board game adds a sprite for each piece that comes into view, moves it when the piece moves and removes it when the piece leaves.

```ts
// board.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Piece = entity("piece", { x: "u8", y: "u8", color: "u8" });
const schema = defineSchema({ entities: [Piece] });

const room = await connect("https://rooms.irt.io/my-game/board-1", { schema });
const sprites = new Map<number, { x: number; y: number }>();

room.entities.onEnter(Piece, (piece) => sprites.set(piece.id, { x: piece.x, y: piece.y }));
room.entities.onChange(Piece, (piece) => sprites.set(piece.id, { x: piece.x, y: piece.y }));
room.entities.onLeave(Piece, (piece) => sprites.delete(piece.id));
```

`onEnter()` runs at once for the pieces already in view when it's added, so the scene starts with every piece of the state `connect()` resolved with.

## See also

- [`ClientEntity`](/docs/client/client-entity)
- [`Entities`](/docs/room/entities), the room's side
- [State sync](/docs/room/guides/state-sync#on-the-client), for how state reaches the client
- [Ownership](/docs/room/guides/ownership), for writing entities the player owns
