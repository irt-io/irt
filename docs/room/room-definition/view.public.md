---
title: "RoomDefinition: view() hook"
description: The view() hook of a room definition publishes what a room shows of itself, for pages, backends and other rooms to read without waking it.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.6"
---

The **`view()`** hook of a [room definition](/docs/room/room-definition) publishes what a room shows of itself: its entry, under its room ID, in the collection the project flags for views, which pages, backends and other rooms read without waking it.

## Syntax

```ts nocheck
defineRoom({
  view({ room }) {
    return { value, meta, score, owner };
  },
});
```

### Parameters

`context`
: A [`HookContext`](/docs/room/hook-context): `room`, the [`Room`](/docs/room/room), and `env` and `signal`.

### Return value

The room's entry, as an object with any of these fields, each left out being empty, as for a collection's [`put()`](/docs/room/collection/put):

`value` (optional)
: Any JSON value, or bytes, of at most 64 KB. Defaults to `null`.

`meta` (optional)
: A flat object of strings, numbers and booleans, of at most 1 KB, which lists return and filter on with `where`.

`score` (optional)
: A number lists sort on, or `null`.

`owner` (optional)
: A player ID, so that under `clientRead: "own"` only that player's clients read the entry, or `null`.

Or `null`, for the room to have no entry: one it had is deleted.

### Exceptions

If `view()` throws, or returns anything else, the error is logged and that view isn't written. The room keeps running, and the next change runs `view()` again. A room whose project flags no collection for views logs that once, and writes none.

## Description

The room runs `view()` as it starts or wakes, after its state, entities or presence change, at most once a second, and once more as it hibernates, after [`onHibernate()`](/docs/room/room-definition/onhibernate). The first view after a start or wake is written whatever it returns; after that, the room writes the entry only when what `view()` returns differs from what it last wrote, so a change the view doesn't show writes nothing. `view()` must be synchronous: it reads the room as it is and returns.

Only state, entities and presence run `view()`. A change to [`room.data`](/docs/room/room/data), [`setPublic()`](/docs/room/room/setpublic) or the time doesn't, so a view that reads them is stale until something else changes.

The room writes one view at a time: a change while a write is in flight is written once that write is answered. The view as the room hibernates isn't sent while a write is in flight, since the two could land in either order; the room's next wake writes it.

The project flags one collection for views in `irt.config.ts`'s `settings.data.collections`, with `views: true` and `clientRead`, which says who reads the entries: every client with `true`, only the owner's with `"own"`, or only room code and the server API with `false`. These docs call it `rooms`:

```ts nocheck
export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  settings: {
    data: { collections: { rooms: { views: true, clientRead: true } } },
  },
});
```

Rooms read the flag from their build, so it's set in `irt.config.ts` and deployed, not in the dashboard. A collection flagged for views takes no other settings: no `clientWrite`, `maxOwn`, `files` or `leaderboard`, and only the `global` scope. Reading it is as for any collection: [`room.collection("rooms")`](/docs/room/room/collection) in room code, [`collection("rooms")`](/docs/client/data-client/collection) from a client and the [server API](/docs/http#data). Room code's `put()` and `delete()` on it reject with `E_FORBIDDEN`, and clients can't write it. A collection without the flag is like any other, whatever its name.

Each write is a data write, metered and counted toward the project's calls a second, as [Limits](/docs/room/guides/player-data#limits) gives them: 50 a second in each region on Hobby. A room whose view changes all the time writes once a second, so on Hobby, 50 such rooms use all of it. A write the data service refuses, or doesn't answer, is tried again: the room waits 1 second more than usual, then 2, 4 and so on, up to 60 seconds more, until one is taken, and then goes back to once a second. Show what changes less often, rather than a timer or positions.

When a room is deleted, its entry is deleted too, and each delete is one write for the project. A room deleted for its [retention](/docs/room/guides/hibernation#retention) has its entry deleted as it's deleted, as far as a few minutes' sweep gets, about 90 rooms of a project at a time, and again about a day later, so two writes. A room deleted any other way, such as through the server API or by a `retention: "none"` room type when the room empties, has its entry deleted about a day later, and one with replays or clips only once they're gone. Return `null` from `view()` when a room is done, such as a finished game, so its entry goes at once.

A room type without `view()` writes nothing, and an entry it wrote before stays.
