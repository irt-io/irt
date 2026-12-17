---
title: Replays and clips
description: Record a room tick by tick, keep its best moments as clips, and play either back in the browser with the code that renders the live game.
section: Room API
order: 14
---

A **replay** is a recording of a room's synced state, tick by tick: what
a client that sees every entity would have seen. A **clip** is the last
few seconds of a replay. Both are kept for a day, for players to watch
or download what they just played. You play
both with `@irtio/client/replay`, into an entity store with the same
events as a live room, so the code that renders your game renders its
replays too. A room without a `tickRate` is recorded on a clock of 20
ticks a second, so its replays seek and play the same way.

Nothing is recorded unless the room asks. Your backend downloads replays
and clips with its API key and decides who may watch. A clip the room
shares, players download themselves, so a game without a backend can
show its best moments.

## Recording

This room records from its start, and again after each wake:

```ts nocheck
import { defineRoom } from "@irtio/room";
import { schema } from "./schema.js";

export default defineRoom({
  tickRate: 20,
  schema,
  onCreate({ room }) {
    room.data.replay = room.record();
  },
  onWake(_wake, { room }) {
    room.data.replay = room.record();
  },
  onTick({ room }) {
    // Run the match
  },
});
```

`room.record()` starts recording from the room's next tick, or its next
state update in a room without ticks, and returns the replay's ID. Recording stops with `room.stopRecording()`, when the
room hibernates or stops, and when the replay reaches 64 MB or 2 hours.
A recording isn't room state, so a room that always records calls
`record()` in `onWake()` as well as `onCreate()`; after a hibernation, or a
crash of its room host, it's a new replay. `room.recording` is the ID
being recorded, or undefined.

`room.record()` takes these options:

- `id`: your own ID, such as a match ID, 1 to 64 of `A-Z`, `a-z`, `0-9`,
  `_` and `-`. A room uses an ID once; recording under an ID it has used
  keeps nothing, and the project's logs say so. Without one you get a
  random ID.
- `private`: also record each player's private state. **Off by
  default.** Whoever can watch a replay sees everything in it, so turn
  this on only for replays that only you or the player see, or after a
  game where hands no longer matter.
- `messages`: also record what the room broadcasts to every connection,
  such as chat or kill feed events. Messages to one connection are never
  recorded.

A match records its broadcasts under its own ID:

```ts nocheck
room.record({ id: `match-${matchId}`, messages: true });
```

`record()` throws when the room is already recording, and when it started
a recording less than 10 seconds ago.

## What a replay holds

The shared state, every entity and presence, every tick that changed
any of them, and a full state every 10 seconds so playback can seek.
Interest doesn't apply: a replay sees everything, whoever could see it
at the time. Replays and clips are the whole room state, with nothing
hidden: kinds that interest keeps from players, every restricted field,
and each player's private state when recorded with `private: true`. A
game with secrets shares a clip once the secret no longer matters. Owner writes appear as the changes they made; corrections,
inputs and client messages aren't recorded.

A replay carries the kinds and fields it was recorded with, as room
state does, so it plays after you change your schema.

## Clips

This room clips the last 15 seconds when a player scores an ace:

```ts nocheck
onMessage(message, { room }) {
  if (message.type === "ace") room.clip({ seconds: 15 });
},
```

`room.clip({ seconds })` keeps the last 1 to 60 seconds of the current
recording and returns the clip's ID. A room makes at most one clip every
10 seconds and 20 per replay. A clip is kept for a day after it's made,
or until you delete it or the room has made 100 newer ones.
`share: true` lets players download it; see
[Sharing clips with players](#sharing-clips-with-players).

To clip from your backend, send the room a request and call `clip()` in
`fetch()`, returning the ID:

```ts nocheck
async fetch(request, { room }) {
  const { seconds } = await request.json();
  return Response.json({ clip: room.clip({ seconds }) });
},
```

## Downloading

Your backend lists a room's replays and clips and downloads their files
with the project's API key:

```sh
curl -H "Authorization: Bearer $IRT_API_KEY" \
  https://api.irt.io/v1/projects/my-game/rooms/match-42/replays
curl -H "Authorization: Bearer $IRT_API_KEY" -o match.irtr \
  https://api.irt.io/v1/projects/my-game/rooms/match-42/replays/match-42/file
```

Clips are under `/clips` the same way:
`/v1/projects/my-game/rooms/match-42/clips` lists them, and
`/clips/{clip}/file` downloads one. The listing says when each replay
started and ended, its ticks, tick rate, size and when it expires. A
file grows while its replay records. Serve it to the players you
choose, from your own backend or storage. Every call, and deleting, is
in the [HTTP API](/docs/http#replays-and-clips).

## Sharing clips with players

A clip made with `share: true` can be downloaded by any of your
project's players, guests included. The room
tells its players the clip's ID and room:

```ts nocheck
onTick({ room }) {
  if (matchJustEnded(room)) {
    const clip = room.clip({ seconds: 12, id: "final", share: true });
    room.broadcast({ type: "clip", room: room.id, clip });
  }
},
```

and a player loads it with `loadClip()`, with the room's whole URL,
built from its ID under the project URL, and the token they connect
with, or no token as a guest:

```ts nocheck
import { loadClip } from "@irtio/client/replay";

client.addEventListener("message", async ({ data: m }) => {
  if (m.type !== "clip") return;
  const replay = await loadClip({ room: new URL(m.room, client.project), clip: m.clip, token }, { schema });
  replay.play();
});
```

The room's broadcast names the room because players often watch from
another one, such as the lobby they go back to after a match.

- A shared clip's ID is the `id` you give, at most 51 characters,
  then `-` and 12 random characters, such as `final-Qm3x_9aLp2Vd`, so
  it can't be guessed from the room. `clip` returns the whole ID; send
  it to the players who should have it.
- Anyone who can get a token for your project, which is anyone when
  guests are on, and who has the room and clip IDs can download a
  shared clip, until it expires. It shows every entity and every
  [restricted field](/docs/room/guides/state-sync#restricted-fields),
  whoever could see them in the room, so share only what every player
  may see. In a game of hidden information, such as cards in hand,
  share a clip only once its match has ended.
- A clip of a recording with `private: true` can't be shared: `clip()`
  throws.
- A shared clip is at most 8 MB. A bigger one is kept but not shared.
- A project on the Hobby plan has at most 10 shared clips at a time,
  counting those made in the last day. A clip past them is kept but
  not shared, a few seconds after it's made; see
  [Limits](/docs/hosting/limits#replays-and-clips).
- `clip()` returns the clip's ID whether or not the clip ends up
  shared, so room code can't tell. Your project's logs say why a clip
  wasn't shared, as `irt logs` prints them, and a deployed room's
  `loadClip()` rejects with code `403` and the same reason; see
  [Clips that aren't shared](/docs/room/room/clip#clips-that-arent-shared).
- A clip is shared only when it's made. One that wasn't can't be shared
  later, and making an unshared clip under an ID the room has used
  before keeps nothing.
- A clip is written a moment after `clip()` returns, so `loadClip()` tries
  a `404` again after a quarter, half, one and two seconds. Then it
  rejects with an `IrtError` whose `code` is the HTTP status: `404` for
  a clip that doesn't exist or that the room didn't ask to share, `403`
  for one it asked to share that was kept unshared, and `429` past 30
  downloads a minute from one address.
- A shared clip is kept and deleted like any other clip, and the HTTP
  API's listing says which clips are `shared`.

## Playing back

A page loads a replay from your backend, follows its entities and
controls playback:

```ts nocheck
import { loadReplay } from "@irtio/client/replay";
import { Ball, schema } from "./schema.js";

const bytes = new Uint8Array(await (await fetch("/my-backend/replays/match-42")).arrayBuffer());
const replay = loadReplay(bytes, { schema });

replay.entities.onEnter(Ball, (b) => scene.add(b.id));
replay.entities.onChange(Ball, (b) => scene.move(b.id, b.x, b.y));
replay.entities.onLeave(Ball, (b) => scene.remove(b.id));
replay.addEventListener("message", (e) => feed.push(e.data));

replay.play();         // at the room's tick rate
replay.speed = 2;      // twice as fast
replay.pause();
replay.seek(1200);     // any tick from replay.firstTick to replay.lastTick
replay.step();         // the next tick; false at the end
```

- `replay.entities` is an `EntityStore`, as `room.entities` is on a live
  client, and `replay.state` and `replay.presence` work the same way.
  Entities are read-only.
- A seek starts from the full state at or before the tick, so it's fast
  anywhere in a replay. Entities shown before leave and those at the tick
  enter, without the changes between. Recorded messages fire only while
  playing through their tick.
- With `schema`, a kind whose fields are as recorded is your kind, so
  `entities.all(Ball)` finds its entities. A kind you've changed since is
  read from the replay: `replay.kind("ball")` returns it.
- `replay.privateOf(player)` is a player's private state, when the replay
  recorded it.
- A clip loads the same way and starts at its first second.

`@irtio/client/replay` is a separate entry, so a game that doesn't play
replays doesn't carry it.

## Retention and cost

A replay is deleted a day after it ends, and a clip a day after it's
made. Download what you want to keep before then. A room keeps its
newest 20 replays and 100 clips. Deleting a
room through the API deletes its replays and clips; a room deleted by
its own retention keeps them until they expire or you delete them.

Replays and clips are billed as storage, by what IRT writes, never by
anything your room reports. See [Limits](/docs/hosting/limits#replays-and-clips).

## Testing

`@irtio/testing` keeps replays in memory:

```ts nocheck
const room = testRoom(game);
const alice = await room.connect({ player: "alice" });
await room.host.tick(100);
const replay = room.replay(room.live.recording!);
replay.seek(50);
expect([...replay.entities.all(Ball)]).toHaveLength(3);
```

`room.replays()` and `room.clips()` list IDs, and `room.clip(id)` loads
a clip. `await room.loadClip(id, { player })` downloads a clip as a
player would, as a guest without `player`, and rejects with code 404
when the room didn't share it. `irt dev` keeps replays on disk next to
room state and serves shared clips as the router does.
