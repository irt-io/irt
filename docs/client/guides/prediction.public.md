---
title: Client prediction
description: Make movement feel instant with a stepper shared by the room and the client.
section: Client API
order: 2
---

The room is the authority, so a client that waits for the room to move
its player feels a round trip of lag. Prediction runs the room's own
simulation step on the client for the local player, sends the input it
used and reconciles when the room's state arrives. Everything else on
screen is [interpolated](/docs/room/guides/state-sync#on-the-client) or,
for things that move on their own such as projectiles,
[reckoned](#reckoning-remote-entities) ahead with the same step. In a
room that shares its players' inputs, other players are reckoned too,
stepped with the input they last held; see
[Predicting other players](#predicting-other-players).

## Writing the stepper

A **stepper** is a simulation step the room and its clients share, in a
module both import:

```ts nocheck
function defineStepper<I>(stepper: {
  step(world: World, inputs: ReadonlyMap<string, I>, dt: number, tick: number): void;
  parseInput?(raw: unknown): I;
  save?(world: World): unknown;
  load?(saved: unknown, world: World): void;
  release?(world: World): void;
  status?(world: World): string | undefined;   // a line for <irt-drift>
}): Stepper<I>;

interface World {
  all<K extends Kind>(kind: K): Iterable<WorldEntity<K>>;
  get(id: number): WorldEntity | undefined;
  readonly predicted?: WorldEntity;   // on a client's prediction world only
  readonly stateTick?: number;        // on a client's prediction world only
  readonly live?: boolean;            // on a client's prediction world only
  readonly held?: ReadonlySet<string>; // on a client's prediction world in a room whose schema declares held
  emit<K extends Kind>(event: K, values: Partial<ValuesOf<K>>, opts: { by: string }): void;
}

type WorldEntity<K> = ValuesOf<K> & {
  readonly id: number;
  readonly kind: K;
  patch(field: BytesField<K>, offset: number, bytes: Uint8Array): void;
};
type BytesField<K> = /* the names of K's bytes fields */;
```

- `world` is the room's entities, read and written in place; on the
  client it's the client's view. `world.get(id)` is a map lookup;
  `world.all(kind)` visits every entity of the kind on each call, so
  reach static data, such as voxel chunks, by computed IDs; see
  [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups).
  The shared state is in it on both sides, as `world.get(SHARED_ID)`
  (0, exported by `@irtio/room` and `@irtio/client`) and in
  `world.all(schema.state)`, so a stepper can read a race's
  start tick from it. Private state isn't: the room has one per player.
- `inputs` maps player IDs to this tick's input. On the room it holds
  every player that sent one for this tick. On the client it holds the
  local player's, and in a room whose schema declares `held`, each other
  player's held input.
- `dt` is the fixed timestep in seconds, `1 / tickRate`. A room with a
  stepper needs a `tickRate`; `client.predict()` throws in a room without one.
- `tick` is the room tick being stepped: `room.tick` on the room, and
  on the client the tick of the input being stepped, which is the tick
  the room runs that input at. A rule that depends on time, such as
  holding cars on the grid until `tick` reaches the start, predicts
  exactly.
- `world.predicted` is the predicted entity on a client and undefined on
  the room, for a stepper that simulates only that entity on the client.
- `world.stateTick` is the room tick of the state the client holds, and
  undefined on the room.
- `world.live` is true on the client's first step of a tick and false
  when the prediction replays it, and undefined on the room. Branch on
  it for an effect the room has no say in, such as camera shake:
  `if (world.live && landed) shake()`. For sounds and hit markers that
  the room should confirm, emit an event; see [Predicted events](#predicted-events).
- `world.held` is the set of other players whose held inputs `inputs`
  carries, on a client's prediction world in a room whose schema
  declares `held`, and undefined otherwise.
- `world.emit(event, values, { by })` emits an event of a kind in the
  schema's `events` for player `by`; see [Predicted events](#predicted-events).
- `parseInput()` runs on the room only. Inputs arrive as JSON from the
  client, or as the schema's input kind's fields (see
  [Compact inputs](#compact-inputs)); without `parseInput()` the room
  passes the decoded input as is, so validate it here and throw to drop
  a bad one. It must only validate: the room steps with what it returns
  and the prediction with the input as sent, so transform input inside
  `step()`, which both sides run. Against a room under `irt dev` or
  `@irtio/testing`, the client warns once if `parseInput()` changes an
  input it sends.
- `save()` and `load()` are for caches of the stepper's own, such as a
  physics engine's world. They run on the room only, on hibernate, at
  checkpoints and on wake, never per tick. One stepper serves every room
  in a room host, so they get the room's `world`, the object `step()` gets;
  key caches by it. See [Steppers](/docs/room/guides/room-state#steppers).
- `release()` frees what a stepper keeps for a `world` that's gone: on the
  room when the room leaves its room host, and on the client when the
  prediction stops. Only caches the garbage collector can't free
  promptly need it, such as a physics engine's WebAssembly memory.
- For rigid bodies and characters, [`@irtio/physics`](/docs/room/guides/physics)
  is a stepper built on Rapier.

```ts
// shared.ts
import { defineSchema, defineStepper, entity } from "@irtio/room";

export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32" });
export const schema = defineSchema({ entities: [Runner] });

export interface Input {
  dx: number;
  dy: number;
}

const SPEED = 6;

export const stepper = defineStepper<Input>({
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || typeof i.dy !== "number" || Math.abs(i.dx) > 1 || Math.abs(i.dy) > 1) {
      throw new TypeError("input is { dx, dy } with each from -1 to 1");
    }
    return { dx: i.dx, dy: i.dy };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (!input) continue;
      r.x += input.dx * SPEED * dt;
      r.y += input.dy * SPEED * dt;
    }
  },
});
```

## Running it in the room

The room passes the stepper to `defineRoom()` and keeps the rules the client can't predict in `onTick()`:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Runner, schema, stepper } from "./shared.js";

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onJoin(conn, { room }) {
    // After a crash or a wake the player's runner is still here, and onJoin runs again
    const existing = [...room.entities.all(Runner)].find((r) => r.owner === conn.player);
    conn.data.runner = existing ?? room.entities.create(Runner, { owner: conn.player });
  },
  onTick({ room }) {
    // Rules only the room knows; the client reconciles with them
    for (const r of room.entities.all(Runner)) r.x = Math.min(r.x, 50);
  },
  onPlayerLeave(player, { room }) {
    for (const r of room.entities.all(Runner)) if (r.owner === player) room.entities.delete(r);
  },
});
```

`onJoin()` reuses the player's runner rather than creating one each time:
after a room host crash it runs again with no `onLeave()` or
`onPlayerLeave()` first. The runner goes in `onPlayerLeave()`, which runs
10 seconds after the player's last connection dropped with no new one,
or at once after they leave, so a dropped network and a
reconnect keep it, and before every
hibernation; see [State sync](/docs/room/guides/state-sync).

Each tick the room runs the stepper with each player's input for that
tick, then the handlers for the [events](#hearing-events-in-the-room) the
step emitted, then `onTick()`, then sends the state update, then
acknowledges the inputs it applied.

## Predicting on the client

The client predicts its own runner and interpolates the others:

```ts
// client.ts
import { connect } from "@irtio/client";
import { type Input, Runner, schema, stepper } from "./shared.js";

const room = await connect("https://rooms.irt.io/my-game/track-1", { schema });

const keys = new Set<string>();
// A tap released between two samples is never held at one, so presses wait for the next sample.
const pressed = new Set<string>();
addEventListener("keydown", (e) => {
  keys.add(e.key);
  pressed.add(e.key);
});
addEventListener("keyup", (e) => keys.delete(e.key));
const held = (key: string) => keys.has(key) || pressed.has(key);

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
  sample: (): Input => {
    const input: Input = {
      dx: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0),
      dy: (held("ArrowDown") ? 1 : 0) - (held("ArrowUp") ? 1 : 0),
    };
    pressed.clear();
    return input;
  },
});
const others = room.interpolate(Runner, ["x", "y"]);

function frame() {
  const local = me.render(["x", "y"]);
  for (const r of room.entities.all(Runner)) {
    const at = r.owner === room.player ? local : others.get(r);
    console.log(r.owner, at.x, at.y);
  }
  requestAnimationFrame(frame);
}
frame();
```

`room.predict(stepper, { find, sample })` returns a `Prediction`, typed
by the kind `find` returns:

| Member | Meaning |
|---|---|
| `entity` | The predicted entity: the room's last state plus the inputs it hasn't acknowledged, or `undefined` until `find` finds it. Use it for game logic |
| `render(fields, opts?)` | The predicted numeric fields a tick behind the newest step, between the steps either side, so the entity moves smoothly at any frame rate, plus a decaying share of recent mispredictions, as `Record<field, number>`. Before the first input it's the room's state of the entity, and `NaN` for each field while `find` finds nothing. Use it for drawing. With `{ snapDistance }`, a misprediction of these fields longer than that is dropped instead of smoothed; see [Respawns and teleports](#respawns-and-teleports) |
| `snap()` | Drops every misprediction `render()` is smoothing, so it draws `entity` as it is |
| `tick` | The room tick of the last input, which `entity` has been stepped through: the local player's own timeline. With `sample` it advances every tick, [the lead](#the-lead) ahead of `serverTick()`, even in a room where nothing changes. `0` before the first input and after a reconnect until the next one |
| `pending` | Ticks stepped ahead of the room's state: inputs sent and not yet acknowledged, and [idle](#idle-inputs) ticks not sent. With `sample` this stays at about [the lead](#the-lead), never 0, because inputs are sent ahead of the room's clock. Idle ticks are dropped only when a state update arrives, so in a room where nothing changes it climbs to 64 and stays there |
| `settled` | `true` when the prediction agrees with the room: `entity` equals the room's last state, so the pending inputs move nothing. `render()` may still be smoothing away an earlier misprediction |
| `mispredictions` | How many replays found the room's state different from the prediction in a field the stepper writes |
| `onEvent(event, handlers)` | Handles an event kind for the local player: `predict` when the step first emits it, then `confirm`, `reject` or `unpredicted` as the room's state shows; see [Predicted events](#predicted-events). Returns an unsubscribe |
| `mispredict` event | A `CustomEvent` fired after each such replay, with `{ tick, fields, delta }` in `detail`: the room tick it replayed from, the fields that differed and for numeric ones the prediction's value less the replayed one, which `render()` smooths away. A prediction is an `EventTarget`, so `prediction.addEventListener("mispredict", fn, { signal })` |
| `drift` | A summary of recent mispredictions and a verdict on them: `matched`, `jitter` or `diverging`. See [Drift](#drift) |
| `stepperStatus` | The stepper's `status(world)` line for this prediction, such as a physics stepper's contacts, or `undefined` when it has none |
| `reckon(kind, fields)` | A `Reckoner` whose `get(entity)` draws remote entities of the kind where the stepper moves them on the local player's timeline; see [Reckoning remote entities](#reckoning-remote-entities) |
| `push(input)` | Sends an input for the next tick and steps the prediction. Only without `sample` |
| `stop()` | Stops sampling and pushing |

A client runs one prediction at a time: inputs are numbered per client,
so `predict()` throws while another prediction on the client hasn't been
stopped. To predict with a new stepper or `sample`, `stop()` the old one
first.

How it works:

1. Once per room tick, by the client's estimate of the room's clock, the
   prediction calls `sample()`, steps the predicted entity with the
   input and sends it tagged with the room tick it is for. `sample`
   receives the `Prediction` it belongs to, so it can steer by
   `entity`, which is set before each call whenever `find` finds the
   entity. It's undefined only while `find` finds nothing: before the
   entity enters the client's view, while the room has deleted it and
   after a reconnect until the full state arrives, so read it as
   `p.entity?.x ?? 0`. The first call is at the next room tick after
   `predict()` returns, never during it. It steps every tick in
   order: after the page was paused it calls `sample` for the last 4
   ticks it missed and steps the ticks before them with no input, as
   the room steps a player who sent none, up to 64. The ticks a rise of
   the lead adds, still to come on the room, are all sampled. Its first input, and
   the first after a reconnect, starts the local player's timeline: the
   ticks from the room's state up to it are stepped with no input too.
   It sends inputs
   [the lead](#the-lead) ahead of the room's clock, so they arrive in
   time. Each message repeats the last 4 inputs, so a lost one costs
   nothing; see [Compact inputs](#compact-inputs) for what that costs.
   While the connection is backed up, as in a stall that leaves it open,
   the client holds input messages back rather than queue them to
   arrive together too late, and the next carries every input held back
   for a tick the room hasn't run.
2. The room holds each input until the tick it names and applies it
   then. An input for a tick that already ran is dropped, and so is one
   more than 32 ticks ahead (`INPUT_WINDOW`). One input per player per
   tick: a later one for the same tick replaces the earlier.
3. After each tick's state update the room sends an ack with the highest
   input it applied or dropped, once no input before it is still
   waiting for its tick. On each state update the client resets
   the predicted entity to the room's state and replays the inputs for
   the ticks after it, and on an ack drops the inputs it covers and
   replays again if that changed anything. A field
   that a step has written and that came out different is a
   misprediction, and the difference goes into what `render()` smooths
   away, 20% per tick. A field no step writes, such as a lap counter
   only `onTick()` sets, is the room's: its changes are taken as they
   come, never counted or smoothed.
4. On a reconnect or a new room generation, prediction state is dropped
   and starts again from the room's state.

### The lead

The **lead** is how many ticks ahead of the room's estimated clock an
input is sent for: 2 plus half the longest round trip of the last 4
pings in ticks, or the lead the client's inputs lately needed, whichever
is more. Acks tell an input that arrived after the room had run its
tick: the room acks, in order, at the end of each tick it got inputs in,
so every input since the last ack arrived in the tick of the new one,
and one for an earlier tick was late. The lead it needed is the lead it
was sent with plus a tick for each tick it was late, and one more. An
input whose message was lost before the player stood still, and that
went again only as a repeat once the player moved, counts from then. That
is held 10 seconds, so inputs held up every few seconds, as on bursty
wifi, find it still there, and then falls a tick every 2 seconds.

When the estimate of the room's clock jumps, as when a stalled room host
skips ticks or the first ping after a restart answers, the lead takes
the jump, so inputs and drawing carry on from where they were, and then
falls back a tick in each 10 ticks of time, the pace at which `render()`
eases the player back, rather than once a second: a room host that
stalled half a second costs presses no extra delay after about 5
seconds, at any tick rate. It takes it no
further than 32 ticks, the inputs the room holds; past that, the
prediction waits for the room's clock and the player is drawn at its
newest step meanwhile.

The lead rises at once, so after latency rises only the inputs already
on their way arrive late. It falls a tick at a time, at most once a
second, so a round trip that wavers doesn't move it back and forth.
`render()` eases toward a change of lead by up to a tenth of real time,
so a rise or fall speeds up or slows down how the player is drawn
rather than jumping it a tick; at once while the player stands still,
since then nothing drawn jumps. While the lead waits to fall, the player
is drawn a tick behind its newest step, and two in the 10 ticks before
it falls, which a press then shows. Inputs that arrive late are still
mispredictions: the room ran their ticks without them, and `render()`
smooths the correction away over the next half second or so. After a
reconnect, the prediction starts again from the room's state, and
`render()` holds the entity where it was drawn until the new prediction
draws, then smooths the difference away too.

### Compact inputs

Inputs are JSON unless the schema declares their fields. Each message
repeats the last 4 inputs, so JSON inputs can cost more upstream than
the state a client receives: a shooter's
`{"mx":1,"my":0,"aim":0.1234567,"fire":true,"rocket":false}` is 200
to 300 bytes a message, 6 to 9 KB/s at 30 ticks a second. Declare the input as
a kind, with `entity()`, and pass it to `defineSchema()` as `input`; inputs
then go as binary, each field encoded as in a state update, with the
repeats' ticks as differences:

```ts
// compact.ts
import { defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";

export const Ship = entity("ship", { owner: "string", x: "f32", aim: "f32" });
export const ShipInput = entity("input", { mx: "i8", aim: "f32", fire: "bool" });
export type ShipInput = ValuesOf<typeof ShipInput>;
export const compactSchema = defineSchema({ entities: [Ship], input: ShipInput });

export const shipStepper = defineStepper<ShipInput>({
  parseInput(raw) {
    const i = raw as ShipInput;
    if (Math.abs(i.mx) > 1) throw new RangeError("mx is -1, 0 or 1");
    return i;
  },
  step(world, inputs, dt) {
    for (const s of world.all(Ship)) {
      const input = inputs.get(s.owner);
      if (!input) continue;
      s.x += input.mx * 100 * dt;
      s.aim = input.aim;
    }
  },
});
```

That shooter's input is then 56 bytes a message, about 1.7 KB/s. `sample`
returns the same object as before. Fields it returns that the kind
doesn't declare are dropped, on the client as on the room. An input
that isn't an object, or with a field missing or of the wrong type,
throws a `TypeError` naming the input kind, the field, its value and
whether `sample()` or `push()` gave it. From `sample()` it also stops
the prediction, as `stop()` does; call `predict()` again once `sample`
is fixed. A missing
field isn't read as its zero value: a `bool` field is `true` or `false`,
so `locked && keys.has("Space")` throws while `locked` is `undefined`,
and `!!` makes it a boolean. `f32` fields are
rounded with `Math.fround()` before the client steps with them, as the
room will see them, so the prediction stays exact. `parseInput()` gets an
object of the kind's fields with their types, so check ranges and
leave types to the encoding. The input kind is part of the schema hash,
so a site built with a different input layout fails to connect with
4004, as for any other schema change. `room.stats.sent` shows what
inputs cost, under `typedInput` for these and `input` for JSON ones.

### Idle inputs

A predicting client sends an input message every tick, even standing
still. Pass `idle` to say which inputs mean the same as none:

```ts nocheck
const me = room.predict(stepper, { find, sample, idle: (i) => i.dx === 0 && i.dy === 0 });
```

Once the room has acknowledged every input that wasn't idle, an idle
input isn't sent, and both sides step that tick with no input: the room
because none arrived, the client because it skipped it. That holds only
if the stepper treats a missing input as the idle one, as the runner's
`if (!input) continue` does. While an earlier input awaits its ack,
idle inputs are still sent, so the repeats in each message carry the
inputs from right before the player stopped past a lost message. A
standing player then sends only pings.

### Hidden tabs

Browsers run a hidden tab's timers about once a second, or less often,
and a prediction samples on a timer, so a predicting client in a
background tab samples and sends about once a second too. Each time it
runs, it samples the last 4 ticks it missed and steps the ticks before
them with no input. The room applies the sampled inputs that arrive
before their ticks and steps the player with no input for every other
tick, as it does for any input that doesn't arrive in time. So a player
who switches to another tab mid-match acts for a few ticks a second and
otherwise does what the stepper does with no input, such as standing
still. State updates keep arriving and are applied, so the prediction
is up to date when the tab is shown again. To drive a game from a
script or a test page, keep its tab in front, and to test two players
by hand, open them in two windows side by side rather than two tabs of
one window.

### Timers on the player's timeline

A rule the stepper times by `tick`, such as a bomb's fuse that ends at
`explodeAt`, runs for the predicted player at `prediction.tick`, a few
ticks ahead of the room. Draw such a timer against `prediction.tick`, so
the player sees it end on the tick their own moves are stepped at:

```ts nocheck
const now = me.tick || Math.floor(room.serverTick());      // 0 before the first input and while reconnecting
const left = (bomb.explodeAt - now) / room.tickRate;       // seconds, on this player's timeline
```

`prediction.tick` is 0 until the player's first input is stepped, and
again from a reconnect until the first input after it, including the
reconnect after a room moves or restarts and a wake. Fall back to the
room's clock for that stretch, as the example does, or the timer shows the whole
fuse.

Don't use `room.tick + me.pending` for it. `room.tick` is the tick of
the last state update, and a room where nothing changes sends none, so
it stops while `pending` stops at 64.

### Synchronized starts

A race or a round that starts for everyone at once keeps its start tick
in the shared state, and the stepper holds every player until `tick`
reaches it, so the start predicts exactly. The client steps the start
tick [the lead](#the-lead) ahead of the room, a few ticks before
`serverTick()` reaches it. So draw the countdown on `prediction.tick`,
as a timer on the player's timeline:

```ts nocheck
const now = me.tick || Math.floor(room.serverTick());
const left = Math.max(0, (room.state.startTick - now) / room.tickRate);
```

Then the countdown ends on the tick the player's kart is released, and
a key pressed as it ends is in the input for the start tick, for every
player alike. Keep sampling input through the countdown, so a key held
through it counts from the start tick too.

Drawn on `room.serverTick()` instead, the countdown ends at the same
moment on every screen, within about a tick, but the player's own kart
moves a few ticks before it shows zero, and a key pressed at zero is
stepped a few ticks after the start, more on a slower link.

A countdown that ends at a time rather than a tick, such as a lobby's
`startsAt`, is drawn on [`serverTime()`](/docs/client/room-client/servertime),
the room's wall clock, which a room without ticks has too.

### Respawns and teleports

A respawn or a teleport that room code does in `onTick()` is a rule the
stepper can't predict, so it arrives as a misprediction, and `render()`
would slide the player from the old spot to the new one over half a
second. Pass a `snapDistance` to `render()`, longer than any misprediction
of ordinary play, and one longer than that is drawn at once:

```ts nocheck
const local = me.render(["x", "y"], { snapDistance: 64 });
```

Where the entity itself says it jumped, call `me.snap()` instead; it
drops whatever `render()` is smoothing. The misprediction lands when the
room's ack arrives, after the tick's state update and any message the
room sent in that tick, so watch a field the room sets with the jump,
such as a `spawns` counter, and snap in the frame where `me.entity`
shows the new value:

```ts nocheck
if (me.entity && me.entity.spawns !== lastSpawns) {
  lastSpawns = me.entity.spawns;
  me.snap();
}
```

### Prediction world

On the client the stepper runs on a prediction world. The predicted
entity is writable. Every other entity is a copy whose writes last
until the prediction next replays from the room's state, at the next
ack, so a step's effect on another entity holds exactly as long as the
input that caused it is unacknowledged; once the room acks it, the
room's state has the effect, or doesn't if the room rejected it. Don't
mutate a `bytes` value in place in a stepper; on the client it's the
client's own copy of room state. Use `entity.patch(field, offset,
bytes)`, which works on both sides.

The prediction world holds what the client holds. That includes the
[restricted fields](/docs/room/guides/state-sync#restricted-fields) of
the predicted entity, which the player owns, but another entity's
restricted fields only where the client has access to them; elsewhere
they're at their defaults. A step that reads another entity's restricted
fields predicts with the defaults on a client without access, and
mispredicts when the result matters. Read restricted fields only of
entities the player owns or has access to.

The prediction world is one object for the life of the `Prediction`,
so a cache a stepper keys by `world` lasts across its steps and replays.
A replay starts from the room's state, but such a cache doesn't rewind
with it, so keep only data derived from static entities in it, such as
a voxel chunk's collision shapes, never state a step advances.
`@irtio/physics` keeps its Rapier world this way, and makes a body's
colliders again when its kind's
[`shapeKey`](/docs/room/guides/physics#shapes-that-change) changes.

### Reckoning remote entities

[Interpolation](/docs/room/guides/state-sync#on-the-client) draws remote
entities a little behind the room's clock, and the local player is
predicted a little ahead of it, so a rocket the player dodges on screen
is drawn half a round trip and 4 ticks or more behind where the room
has it when the player's input arrives. For things that move on their
own, by rules the stepper knows, such as projectiles, falling crates
and trains, draw them with `prediction.reckon()` instead:

```ts nocheck
const Rocket = entity("rocket", { x: "f32", y: "f32", vx: "f32", vy: "f32" });

// In the shared stepper, which moves rockets on the room and on the prediction world alike
step(world, inputs, dt) {
  for (const r of world.all(Rocket)) {
    r.x += r.vx * dt;
    r.y += r.vy * dt;
  }
  // Then move the players by their inputs
}
```

```ts nocheck
const me = room.predict(stepper, { find, sample });
const rockets = me.reckon(Rocket, ["x", "y"]);
const others = room.interpolate(Player, ["x", "y"]);

function frame() {
  for (const r of room.entities.all(Rocket)) draw(rockets.get(r));
  // Draw the players from others
}
```

The prediction world steps every entity the stepper moves, from the
room's last state through the inputs the room hasn't acknowledged, so
after each step it holds the rocket where the room will have it at
`prediction.tick`, the tick of the local player's last input, walls and
all. `get(entity)` draws it a tick behind that, between the steps either
side, as `render()` draws the local player, so it moves smoothly between
steps, never past where a step stops it, and level with the local
player. It takes the fields `interpolate()` takes: numeric, `angle` and
`quat`.

- **What the stepper can't know.** A rocket the room turns or stops in
  `onTick()` is drawn on its old path until the room's state arrives, and
  then eased onto the new one, by 20% for each tick's worth of time, as
  `render()` eases a misprediction.
- **What the stepper doesn't move.** A field no step wrote is the
  room's last state of it, as `entity` holds it. Other players move only
  by their inputs, so in a room without held inputs, which the client
  doesn't have, reckoning them shows the room's latest state with each
  update's jump; interpolate them. With held inputs, reckon them.
- **Before the prediction steps,** and for an entity that entered the
  client's view since its last step, `get()` gives the room's state.
  Once the prediction steps the entity, it eases from where it was
  drawn onto the prediction's timeline. Across a reconnect it holds
  the entity where it was drawn until the prediction steps again.
- **Physics.** With [`@irtio/physics`](/docs/room/guides/physics), dynamic
  bodies other than the predicted one are carried on by the steps, so
  reckoning draws them falling and bouncing as Rapier steps them.
  Kinematic bodies with no player, such as platforms, run their
  `control` on the client, and so do other players' bodies with a held
  input; other characters and kinematic bodies don't move there.
- **When [the lead](#the-lead) changes,** as right after connecting or
  when the round trip grows, reckoned entities are drawn on the lead
  `render()` eases toward it, so they speed up or slow down a little
  rather than jumping a tick.

Each input carries when reckoned entities were last drawn, so the room
can rewind a reckoned kind to exactly that time, `connection.reckonTick`,
not to the view tick; see
[Lag compensation](/docs/room/guides/lag-compensation#reckoned-targets).

### Riding moving platforms

A platform the player rides, such as a lift or a floating ledge, has to
be where the room will have it when the player's input arrives, or
every tick the player stands on it mispredicts. Move it in the stepper,
from `tick`, and carry whoever stands on it by how far it moved that
tick:

```ts nocheck
const Ledge = entity("ledge", { x: "f32", y: "f32", w: "f32", x0: "f32", span: "f32" });
const ledgeX = (l: { x0: number; span: number }, tick: number, dt: number) =>
  l.x0 + (l.span * (1 - Math.cos((2 * Math.PI * tick * dt) / 4))) / 2;

step(world, inputs, dt, tick) {
  for (const l of world.all(Ledge)) l.x = ledgeX(l, tick, dt);
  const players = world.predicted ? [world.predicted] : world.all(Player);
  for (const p of players) {
    const ledge = p.on ? world.get(p.on) : undefined;
    // Carried by the ledge's move this tick
    if (ledge && p.grounded) p.x += ledge.x - ledgeX(ledge, tick - 1, dt);
    // Then move by the input, land on the ground or a ledge's top, and set p.on and p.grounded
  }
}
```

The client's prediction world steps every ledge from the room's last
state, so the player's prediction rides it on the player's own
timeline. With `@irtio/physics`, a ledge is a kinematic body moved by
its `control`; see
[Riding moving platforms](/docs/room/guides/physics#riding-moving-platforms)
in the physics guide. A ledge that starts when someone lands on it, by a field the
step sets, starts in the prediction when the local player lands on it;
one another player starts is drawn on its old path until the room's
state arrives, then eased onto the new one. Draw ledges with
[`reckon()`](#reckoning-remote-entities), on that timeline, and the
local player with `render()`. Both draw a tick behind the newest step,
so the player is drawn standing where it stands on the ledge.

In a schema that [holds their inputs](#predicting-other-players),
reckon other players too, and they ride the ledge as the room has them.
Interpolated, they're drawn behind the room's clock while the ledge is
reckoned ahead of it, so drawn plainly they slide along it by the
ledge's movement over the round trip. Move a player who stands on a
ledge by how far the reckoned ledge is ahead of the interpolated one,
easing that in and out as it lands and leaves, since the room's latest
state says it stands there a little before the interpolated player gets
there:

```ts nocheck
const players = room.interpolate(Player, ["x", "y"]);
const ledges = room.interpolate(Ledge, ["x", "y"]);
const reckoned = me.reckon(Ledge, ["x", "y"]);

function drawOther(p: ClientEntity<typeof Player>, riding: number) {
  const at = players.get(p);
  const ledge = p.on ? room.entities.get(p.on) : undefined;
  if (!ledge) return at;
  // The game eases riding from 0 to 1 over a fifth of a second while p.grounded and p.on hold
  const ahead = reckoned.get(ledge);
  const behind = ledges.get(ledge);
  return { x: at.x + riding * (ahead.x - behind.x), y: at.y + riding * (ahead.y - behind.y) };
}
```

Both interpolations draw the same time between the same states, so the
other player stays where the room has it on the ledge, and stands still
on it through late updates and a stalled room as well. With
[`@irtio/physics`](/docs/room/guides/physics), a kinematic body other
than the predicted one stays at the pose the client last received, a
few ticks behind, so a character riding one is predicted against where
it was.

### Predicted edits

An edit the player makes next to its own entity, such as digging the
block under its feet, mispredicts if it goes as a message: the room
applies it when it arrives, while the prediction has already stepped
past with the old blocks. Send it as fields of the input instead, and
apply it in the stepper:

```ts nocheck
const DigInput = entity("input", { dx: "i8", edit: "u8", ex: "i16", ey: "u8", ez: "i16", eb: "u8" });

step(world, inputs) {
  for (const p of world.all(Player)) {
    const i = inputs.get(p.owner);
    if (i?.edit && inReach(p, i) && p.editsLeft > 0) {
      chunkAt(world, i.ex, i.ez)?.patch("blocks", blockIndex(i.ex, i.ey, i.ez), new Uint8Array([i.eb]));
      p.editsLeft--;
    }
    // Movement goes here, and sees the edited block
  }
}
```

The room applies the edit at the input's tick and the client predicts
it at the same tick, so an edit the room accepts mispredicts nothing.
Checks the room makes, such as reach and a rate limit, go in the
stepper too, with the rate limit's state in an entity field, as
`editsLeft` is, so the client predicts it.

Inputs are best-effort, unlike messages. The room drops an input that
arrives after its tick has run or more than 32 ticks ahead, and
acknowledges it as handled; each message repeats only the last 4
inputs; and the client keeps at most 64 unacknowledged ones. Under lag
or loss an edit sent as an input can be lost without an error, and the
player sees the block come back when the prediction replays. A message
arrives in order or the connection drops. Use inputs for edits a player
makes while moving next to them, where a lost edit costs a retry, and
messages or calls for edits that must land: rare or costly ones, ones
not tied to the player's movement, and anything the game records, such
as a build placed from an inventory.

## Predicted events

A sound, a muzzle flash or a hit marker played from `step()` plays again
each time the prediction replays that step, a few times per tick. Emit
it as an event instead. Declare its payload as a kind, list it in the
schema's `events`, and call `world.emit()` in the step; the room and the
client both run it:

```ts
// events.ts
import { defineSchema, defineStepper, entity } from "@irtio/room";

export const Gunner = entity("gunner", { owner: "string", x: "f32", cooldown: "u8" });
export const Shot = entity("shot", { x: "f32" });
export const gunSchema = defineSchema({ entities: [Gunner], events: [Shot] });

export const gunStepper = defineStepper<{ fire: boolean }>({
  step(world, inputs) {
    for (const g of world.all(Gunner)) {
      if (g.cooldown > 0) g.cooldown--;
      if (inputs.get(g.owner)?.fire && g.cooldown === 0) {
        world.emit(Shot, { x: g.x }, { by: g.owner });
        g.cooldown = 10;
      }
    }
  },
});
```

On the client, handle it on the prediction:

```ts nocheck
const me = room.predict(gunStepper, { find, sample });
me.onEvent(Shot, {
  predict: (shot) => playSound("shot", shot.x),
  confirm: (predicted, shot) => moveMarker(shot.x),
  reject: () => removeMarker(),
  unpredicted: (shot) => playSound("shot", shot.x),
});
```

- **`predict`** runs once, on the step that sends the input, the moment
  the player acts. Replays of that step don't run it again.
- **`confirm`** runs when the room's step emitted the same kind within
  2 ticks of the predicted one, with both payloads, so a game can move
  a marker to where the room put the hit.
- **`reject`** runs when the room's state for the predicted tick plus 2
  has arrived without the room's emit: the room saw something the
  client didn't, such as a wall or a cooldown `onTick()` set. Undo what
  `predict` showed, if anything. In a room that sends no state updates,
  it runs once the prediction is 64 ticks past the event.
- **`unpredicted`** runs for an event the room emitted that the
  prediction didn't, such as one the client predicted with different
  timing. Play it late.

Pass `window` to match the room's emit further from the predicted tick
than 2, such as for an event whose timing often slips with a
misprediction; with several handlers for one kind, the widest window
holds.

`by` is the player the event is for, and the room sends it to that
player's connections only. It needn't be in `inputs`: an event such as
landing can come from a tick with no input, including an [idle](#idle-inputs)
one. On the client, an event by another player does nothing, held
input or not; to tell other players, send a message from the event's
[handler in the room](#hearing-events-in-the-room). `world.emit()` works only in a step: room code that
calls it throws. Events are dropped, with no handler called, on a
reconnect.

An event kind is never created as an entity, so it can't have
writable, restricted or key fields, and its `json` fields can't have
initial values. Listing events changes the schema hash, as any schema
change does. Each event costs its
fields plus 2 bytes, to one player.

## Hearing events in the room

The room can act on an event too, such as to score a goal, tell the
other players about a shot or log a lap. Give the room definition's
[`events`](/docs/room/room-definition/events) a handler for the event's
kind, by its name. The room runs it once for each event its step emits,
with the event's values and the player it's for:

```ts
// gun-room.ts
import { defineRoom } from "@irtio/room";
import { Gunner, gunSchema, gunStepper } from "./events.js";

export default defineRoom({
  schema: gunSchema,
  tickRate: 30,
  stepper: gunStepper,
  onJoin(connection, { room }) {
    room.entities.create(Gunner, { owner: connection.player });
  },
  events: {
    shot(shot, { room, player, connection }) {
      // The shooter's client predicted the shot; everyone else hears it from the room
      room.broadcast({ type: "shot", by: player, x: shot.x }, { except: connection });
    },
  },
});
```

The room steps every player at once, then runs the handlers in the
order the step emitted the events, then `onTick()`. So a handler sees
every player's state after the whole step, and the stepper sees what a
handler writes on the next tick. The room steps each tick once, so each
event runs its handler once, however many times a client replays the
step. Physics bodies' `emit()` in `control` reaches the handlers too.
A handler that writes what the player's prediction steps, such as their
own position, causes a misprediction, as `onTick()` would.

`connection` is the player's [`Connection`](/docs/room/connection): the
one whose input the room stepped for them this tick, or their open
connection for an event from a tick they sent no input for, such as
landing while idle. It's `undefined` for a bot and for a player with no
open connection; `player` is always set. A handler that throws stops
the room, as `onTick()` does.

## Acting on inputs in `onTick()`

Not every rule belongs in the stepper. `onTick()` can read each
player's input for the tick from
[`connection.input`](/docs/room/connection/input), which is set from the
stepper until `onTick()` returns, and act on it there. That's fine for a
result the client doesn't predict:

- rules only the room knows, such as ammo, damage, a pickup's reward or
  a score
- writes to the shared state, private state or entities outside the
  player's prediction, which the player sees with the state update
- checks against the past with [lag compensation](/docs/room/guides/lag-compensation),
  which `onTick()` runs after the stepper has moved everything

Keep in the stepper whatever the player's prediction steps: moving the
predicted entity in `onTick()` mispredicts every tick. When a rule
depends on what the step did, such as whether a shot fired after its
cooldown, emit an event from the step and act on it in its handler
rather than working it out again from `connection.input`. A handler
also hears bots' events, whose inputs no connection carries.

## Predicted spawns

Dropping a bomb, placing a block or firing a projectile should show the
moment the player acts, not a round trip later. Create the entity in
the step with `world.create()`, naming the player whose input made it
as `by`, and delete entities with `world.delete()`. The room and the
client's prediction both run it:

```ts
// bombs.ts
import { defineSchema, defineStepper, entity, type World } from "@irtio/room";

export const Bomber = entity("bomber", { owner: "string", cx: "u8", cy: "u8", bombs: "u8" });
export const Bomb = entity("bomb", { cx: "u8", cy: "u8", explodeAt: "u32" });
export const bombSchema = defineSchema({ entities: [Bomber, Bomb] });

const FUSE = 60;
const bombAt = (world: World, cx: number, cy: number) => [...world.all(Bomb)].some((b) => b.cx === cx && b.cy === cy);

export const bombStepper = defineStepper<{ drop: boolean }>({
  step(world, inputs, _dt, tick) {
    for (const p of world.all(Bomber)) {
      if (inputs.get(p.owner)?.drop && p.bombs > 0 && !bombAt(world, p.cx, p.cy)) {
        world.create(Bomb, { cx: p.cx, cy: p.cy, explodeAt: tick + FUSE }, { by: p.owner });
        p.bombs--;
      }
      // Movement goes here, and sees the bomb.
    }
  },
});
```

On the client the new bomb is a predicted spawn: an entity in the
prediction world with a stand-in ID, from `FIRST_PROVISIONAL_ID`
(`0xFFF0_0000`) up, until the room's state shows the bomb the room made
from the same input. Draw what the prediction has, each frame, rather
than the room's entities:

```ts nocheck
const me = room.predict(bombStepper, { find, sample });
me.onSpawnResolved(({ predicted, id }) => moveSprite(predicted, id));

function frame() {
  for (const bomb of me.all(Bomb)) drawBomb(bomb.id, bomb.cx, bomb.cy);
  requestAnimationFrame(frame);
}
```

- **`prediction.all(kind)`** lists the room's entities of the kind, less
  those a step deleted, then predicted spawns, with the steps' writes.
  Other players' bombs come through it too, from the room's state.
  `prediction.get(id)` finds one by ID or stand-in ID.
- **Replays** make a spawn again with the same stand-in ID and the
  same object, so a sprite keyed by it stays put.
- **`onSpawnResolved`** runs once the room's state shows what became of
  a spawn: `predicted` is its stand-in ID, `id` the room's entity's,
  and `entity` the room's entity when the client sees it. The spawn
  leaves the prediction world and the room's entity takes its place in
  the same update, so the two are never listed together. With no `id`,
  the room made none, as when it saw a wall or a cooldown the client
  didn't, and the spawn disappears.
- **Events**: `client.entities.onEnter` fires for the room's entity when
  it arrives, at resolution, not when the prediction made the spawn.
  Play effects from `onEvent`, or when the spawn first appears in
  `prediction.all`.

The room and the client match a spawn by the input's sequence number,
its kind and its number among that input's creations of that kind in
the step. A spawn of one kind still matches when the two sides disagree
about another kind in the same step.

Refer to a spawn by something both sides compute, such as its cell,
not by its ID: a step that writes a spawn's ID into a field writes the
stand-in ID on the client and the room's on the room, a
misprediction of that field at every ack. `client.entities.get()` of a
stand-in ID is `undefined`.

A spawn the player should keep seeing after resolution should be one it
owns, `world.create(Shot, values, { by, owner: by })`, since a player
always sees what it owns. Otherwise, with [interest](/docs/room/guides/state-sync#interest),
it disappears at resolution if it's out of view, and `onSpawnResolved`
says so with an `id` and no `entity`.

A [reckoner](#reckoning-remote-entities) of the spawn's kind reckons it
like any remote entity: pass it the spawn from `prediction.all`, and at
resolution it carries the spawn's track over to the room's entity, so a
moving shot doesn't jump. `render()` smooths only the predicted entity.

A step's `world.delete()` of a room entity hides it from the prediction
world until the next replay, which deletes it again while its input is
unacknowledged. Once the room acknowledges the input, the entity is gone
from the room's state, or it's back and the misprediction lists it.
Deleting `world.predicted` makes `prediction.entity` undefined until a
replay finds it again.

`by` must be in the step's `inputs`, or `create` throws: on the room
the error stops the room, as any stepper error does, and on the client
the prediction stops. So create only in answer to an input, by looping
over `inputs` or looking a player's input up, and create from timers,
which nothing predicts, in `onTick()`. Both sides also refuse an `id`,
a [hidden kind](/docs/room/guides/state-sync#hidden-entities), which no
client holds, and a 65th creation by one input in a step. Room code
outside a step can't pass `by`. An [idle](#idle-inputs) input that
wasn't sent has no sequence number, so both sides step that tick with
no input for the player and nothing can be created by it.

A predicted spawn is a misprediction when the room didn't make it: the
`mispredict` event lists its stand-in ID in `entities`, with `fields`
empty when nothing else differed. So are an entity the room made from
the player's input that the prediction didn't, listed by the room's ID,
and an entity a step deleted that the room kept. `settled` is false
while any spawn is unresolved. On a reconnect, pending spawns resolve
with no `id` and no misprediction, and the room's entities come in the
full update.

Each spawn costs the room a record and 5 to 8 bytes to its player, and
the client a lookup per replay. The room sends spawns only to clients of
client protocol 10 or later, which any `@irtio/client` with
`onSpawnResolved` speaks.

## Prediction bubble

The **prediction bubble** is what a prediction steps and draws on the
local player's timeline: its **roots**, the entities the local player's
input drives, and its **members**, the entities the roots touched
lately. A crate the player pushes is in the bubble, so it moves on
screen the moment the player reaches it, rather than a round trip later
as `interpolate()` would draw it. Everything else stays on the room's
timeline, where other players' pushes are right.

### Driving several roots

`find` returns the entity the player's input drives, or several of them,
such as a tank's hull and its turret. The first is the primary root,
which `prediction.entity` and `render()` give:

```ts nocheck
const tank = room.predict(stepper, {
  find: (r) => [r.entities.get(Hull, r.player), r.entities.get(Turret, r.player)],
  sample,
});

function frame() {
  drawHull(tank.render(["x", "y", "angle"]));
  const turret = tank.roots[1];
  if (turret) drawTurret(tank.render(["angle"], { root: turret }));
}
```

An entity the client doesn't hold yet, `undefined` in the list, is left
out until it arrives. Every root runs the stepper's code for the local
input on the client, has its own smoothing and counts in `drift` and
`mispredictions`; [`mispredict`](/docs/client/prediction/mispredict-event)
names the roots other than the primary that differed. In a stepper,
`world.roots` lists their IDs, primary first.

With [`@irtio/physics`](/docs/room/guides/physics), a body whose `player`
is the local player and which isn't a root runs its `control` only on
the room, so it mispredicts; the physics stepper warns once in the
console, naming the body, so you can return it from `find`.

### Joining and leaving

After each live step, the prediction asks the stepper's `touching()`
what the roots touched. The physics stepper answers with the bodies in
contact with a root, hit by a character's `move()`, pushed or pulled by
a root's `control` or joined to a root, and the bodies those touched in
turn, never another player's. A stepper without `touching()` gets the
entities the live step wrote. Bodies attached to a root and the local
input's [predicted spawns](#predicted-spawns) are always members.

A member leaves the bubble:

- a second after the roots last touched it, once it rests in the same
  place on both timelines, so leaving changes nothing drawn
- at once, if it touches something the client doesn't predict, such as
  another player's body, which `disturbed()` on the stepper reports,
  unless the roots touched it in the same step
- at the latest after `memberTime`, 5 seconds by default, even while it
  moves

At most `memberLimit` entities are members, 32 by default; past it, a
body that would join stays on the room's timeline, and no member is
made to leave for another. Bodies attached to a root and spawns don't
count. `members` in `predict()`'s options changes the set after each
live step: it gets the IDs the rules chose and returns the IDs to have,
so it can add the player's own rockets or remove a body the game wants
drawn on the room's timeline:

```ts nocheck
const me = room.predict(stepper, {
  find,
  sample,
  members: (auto, p) => auto.filter((id) => !drawnByRoom(id)),
});
```

Add only what the stepper moves: an entity no step moves is drawn where
the room last sent it.

### Drawing members

`prediction.draw(kind, fields)` draws each entity of a kind on its own
timeline: a root as `render()` draws it, a member as `reckon()` would,
and everything else as `interpolate()` would. With
[`@irtio/physics`](/docs/room/guides/physics), other players' bodies
never join the bubble, so `draw()` draws them interpolated, a round trip
and more behind; draw them with `reckon()`, as in
[Predicting other players](#predicting-other-players). In a room whose
schema declares `held`, `draw()` warns once in the console when it draws
an entity of a root's kind on the room's timeline. With a stepper
without `touching()`, another player's entity that a live step moved,
such as by their held input, is a member like any other.

```ts nocheck
const crates = me.draw(Crate, ["x", "y", "z", "q"]);

function frame() {
  for (const c of room.entities.all(Crate)) meshOf(c.id).set(crates.get(c));
}
```

Each entity has one history: the room's states up to the room's tick,
then the prediction's steps from there on, since every replay starts
from the room's state for that tick. A member that leaves at rest is in
the same place on both timelines. One that leaves while moving, such as
a ball kicked away that hits another player, slides back along that
history at half speed, over about half a second at a 100 ms round
trip: it's drawn at half speed, never jumping or going backwards.
`reckon()` and `interpolate()` stay for kinds you want on one timeline.

### Counting members' mispredictions

Members are counted apart from the roots. A crate the player pushes
mispredicts a few times a second by millimetres whenever another player
or a moving body touches it, which this client can't foresee, so it isn't
counted in `drift` or `mispredictions`, and a replay that moved only
members fires no `mispredict` event.
[`bubbleDrift`](/docs/client/prediction/bubbledrift) summarizes them,
with the bubble's size and a verdict by size: `diverging` when a member
was drawn more than `bubbleTolerance` off lately, 0.05 by default. Physics
fields are in metres, so that's 5 cm; a game whose stepper works in
pixels sets it in its pixels, such as 1.6 at 32 pixels a metre:

```ts nocheck
const me = room.predict(stepper, { find, sample, bubbleTolerance: 1.6 });
```

`<irt-drift>` shows a line on the bubble under each prediction that has
had members.

## Predicting other players

Without more, a client steps other players with no input: their bodies
coast from the room's last state, and are drawn short of where the room
will have them, the further the longer the round trip. List the input
fields a player keeps holding, such as a throttle and steering, in the
schema's [`held`](/docs/room/defineschema), and every client's
prediction steps other players as if still holding them:

```ts
// karts.ts
import { defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";

export const Kart = entity("kart", { owner: "string", x: "f32", y: "f32", heading: "f32" });
export const Drive = entity("drive", { throttle: "f32", steer: "f32", horn: "bool" });
type Drive = ValuesOf<typeof Drive>;
// The horn is a one-shot, so it isn't held
export const kartSchema = defineSchema({ entities: [Kart], input: Drive, held: ["throttle", "steer"] });

export const kartStepper = defineStepper<Drive>({
  parseInput(raw) {
    const i = raw as Drive;
    if (Math.abs(i.throttle) > 1 || Math.abs(i.steer) > 1) throw new RangeError("throttle and steer are from -1 to 1");
    return i;
  },
  step(world, inputs, dt) {
    for (const k of world.all(Kart)) {
      const input = inputs.get(k.owner);
      if (!input) continue;
      k.heading += input.steer * 2 * dt;
      k.x += Math.cos(k.heading) * input.throttle * 8 * dt;
      k.y += Math.sin(k.heading) * input.throttle * 8 * dt;
    }
  },
});
```

After each tick, the room sends every client each player's held fields
whenever they change. A client's prediction keeps each other player's
newest held input and passes it in `inputs` with the local player's, on
every step and replay, from the tick of the room's state on. Draw other
players with [`reckon()`](#reckoning-remote-entities), on the local
player's timeline, where the room will have them rather than where it
last had them. Not with [`draw()`](#drawing-members): with the physics
stepper, or any stepper whose `touching()` leaves them out, other
players never join the bubble, so `draw()` draws them interpolated, and
contact with them mispredicts on screen.

```ts nocheck
const me = room.predict(kartStepper, { find, sample });
const karts = me.reckon(Kart, ["x", "y", "heading"]);
const local = me.render(["x", "y", "heading"]);
// Draw your own kart from local, and every other kart from karts.get(kart)
```

What's left is the ticks after a player changes their input, which no
client can know in time: the room's next state shows the change, and
the reckoner eases the kart onto its new path. Measured with another
player roaming at 3.3 m/s and a 200 ms round trip, they're drawn 0.23 m
off on average without held inputs, and 0.045 m off with them.

### Held fields

A held input is the listed fields, with every other field at its type's
zero value: `0`, `false` or `""`. Hold what a player keeps doing from
tick to tick, such as moving, steering or aiming. Leave out:

- one-shots, such as a jump, a shot or a horn, which would repeat on
  every tick another client predicts
- anything other players mustn't see, such as a cursor over a hidden
  unit, since the room sends held fields to every client

A stepper reads a held input as it reads any input, so a held jump
field reads `false` for other players, and they don't jump in the
prediction until the room's state shows it.

### Late, idle and leaving players

A held input lasts until the room sends another:

- **Late inputs.** A tick a player sends no input for keeps their last
  held input, so a late input doesn't stop them on other clients.
- **Idle players.** A player whose client goes idle with
  [`idle`](#idle-inputs) still has idle inputs run before their inputs
  stop, so their held input becomes the idle one.
- **Leaving players.** A player who leaves holds nothing, and other
  clients step them with no input.

### Held players in the stepper

Only the local player's input makes predicted spawns and events. On a
client, `world.create(kind, values, { by })` for a held player returns
an entity outside the world, which the step may write and nothing
draws; the spawn shows when the room's state does. `world.emit()` for a
held player does nothing. A stepper that wants to tell held players
from the local one, such as to skip work only the local player needs,
checks `world.held`:

```ts nocheck
for (const [player, input] of inputs) {
  if (world.held?.has(player)) continue;
  // Aim assist for the local player only
}
```

With [`@irtio/physics`](/docs/room/guides/physics), other players'
bodies run `control` with their held input, and a pull in `control`,
such as a drag's spring, is predicted by every client when the input
fields it reads are held; see
[Dragging with a spring](/docs/room/guides/physics#dragging-with-a-spring).

### Sudden actions by other players

A one-shot, such as a dash, a burst or a knockback, isn't held, so no
other client can predict it. Another client learns of it from the
room's state, half its round trip after the room ran it, and draws on
its own timeline, its lead ahead of the room, so the action first shows
there already its round trip and 2 ticks under way: 217 ms at 30 Hz on
a 150 ms link. The reckoner eases the body there, so a fast dash looks
late and jumpy.

Make the action start with a fixed wind-up that the step counts down in
a field, and act when it reaches zero. The wind-up reaches other
clients in the room's state while it still has ticks to run, and their
predictions step the rest, so the action itself is drawn on time on
every client whose round trip and 2 ticks are shorter than the wind-up,
and the wind-up is the tell other players react to:

```ts
// dash.ts
import { defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";

export const Fighter = entity("fighter", { owner: "string", x: "f32", vx: "f32", facing: "i8", windup: "u8" });
export const Move = entity("move", { dx: "f32", dash: "bool" });
type Move = ValuesOf<typeof Move>;
export const fighterSchema = defineSchema({ entities: [Fighter], input: Move, held: ["dx"] });

// 267 ms at 30 Hz, covering round trips up to 200 ms; draw the fighter crouching while it runs.
const WINDUP = 8;

export const fighterStepper = defineStepper<Move>({
  step(world, inputs, dt) {
    for (const f of world.all(Fighter)) {
      const input = inputs.get(f.owner);
      if (input?.dx) f.facing = Math.sign(input.dx);
      if (input?.dash && f.windup === 0 && f.vx === 0) f.windup = WINDUP;
      else if (f.windup > 0 && --f.windup === 0) f.vx = 20 * f.facing;
      f.x += ((input?.dx ?? 0) * 4 + f.vx) * dt;
      f.vx *= 0.8;
      if (Math.abs(f.vx) < 0.1) f.vx = 0;
    }
  },
});
```

Keep the wind-up fixed rather than scaling it by players' round trips:
everyone learns one timing, and [`rtt`](/docs/client/room-client/rtt)
includes how late the page's main thread answered, so a busy page reads
a round trip several times the network's.

## Drift

`prediction.drift` summarizes the mispredictions of about the last
second, so you can tell a stepper that disagrees with the room from a
few late inputs:

| Field | Meaning |
|---|---|
| `rate` | The share of replays that mispredicted, from 0 to 1 |
| `average` | The size of mispredictions, with matched replays counting 0 |
| `peak` | The largest recent misprediction, falling to a tenth within a second |
| `last` | The size of the last misprediction, kept until the next one |
| `fields` | The fields of the last misprediction |
| `verdict` | `matched`, `jitter` or `diverging`, from `rate` |

A replay of an ordinary stepper is exact, so any misprediction is a
real disagreement with the room. [Physics](/docs/room/guides/physics#accurate-contacts)
is the exception: Rapier's contact state isn't in the entities, so
replays around contacts can mispredict, less so with
`contacts: "accurate"`.

A misprediction's size is the largest of its numeric fields' deltas,
as the `mispredict` event reports them, and the angle in radians a `quat` field
was off by. Fields of other types, and [entities](#predicted-spawns) the
prediction got wrong, count toward `rate` with no size.

| Verdict | When | What it usually means |
|---|---|---|
| `matched` | `rate` under 1% | The prediction ran what the room ran. |
| `jitter` | `rate` from 1% to under 50% | Occasional mispredictions, which `render()` smooths: an input that reached the room after its tick, a remote entity the stepper reads that moved, a rule the room ran once or a physics body's contact. |
| `diverging` | `rate` 50% or more | Most ticks mispredict, so the stepper and the room disagree: a step that reads something besides `world`, `inputs`, `dt` and `tick`, room code that moves the predicted entity outside the stepper, or a rule only `onTick()` applies. A physics body pushing or resting against others can read `diverging` too. |

The averages are kept per room tick with a half-second time constant,
whatever the tick rate, so they settle in the same time at 10 ticks a
second as at 60. Ticks with no state update, because nothing changed,
count as matched once half a second has passed, so the verdict returns
to `matched` in a room that goes quiet. `snap()`, a misprediction
`render()` drops for `snapDistance`, a reconnect and a new room generation
zero it, since a respawn or a teleport isn't drift. Keeping it costs a
few multiplications per replay.

The room on this page reads `diverging` while the player pushes into
its wall: `onTick()` moves the runner back on every tick, which the
stepper doesn't predict. A rule the room applies every tick belongs in
the stepper.

Pass `warnOnDivergence: true` to `predict()` to log a console warning
when the verdict turns `diverging`, naming the fields. It logs again
only after the verdict has been back to `matched`. To watch every
prediction on screen, use the [drift panel](/docs/tools/dev-tools#prediction-drift).

```ts
// drift.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Runner, stepper } from "./shared.js";

test("pushing into the wall reads as diverging, and stopping clears it", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  let dx = 1;
  const me = alice.predict(stepper, {
    find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
    sample: () => ({ dx, dy: 0 }),
  });
  await t.host.tick(600);
  expect(me.drift.verdict).toBe("diverging");
  expect(me.drift.fields).toEqual(["x"]);
  dx = 0;
  await t.host.tick(90);
  expect(me.drift.verdict).toBe("matched");
});
```

## Shooting and lag compensation

A player aims at remote players drawn by
[`interpolate()`](/docs/room/guides/state-sync#on-the-client), which shows them
a little in the past, while the room resolves the shot at its own
current tick. Checking the shot against where targets are now misses
anything that moves. Rewind the targets to what the shooter saw, as
[Lag compensation](/docs/room/guides/lag-compensation) shows with
`defineHistory()` and `room.rewind()`. The ticks involved:

- **Values at tick T** are an entity's fields at the end of tick T,
  after the stepper and `onTick()`: what the state update for tick T
  carries, and what `room.rewind(history, T)` returns.
- **`interpolate()`** draws remote entities at a render time behind
  `serverTick()` by how late state updates lately arrived, plus a tick
  and 50 ms (see [State sync](/docs/room/guides/state-sync#on-the-client)), between the updates for the
  tick before that time and the tick after it.
- **`conn.viewTick`** is the render time of the last frame
  `interpolate()` drew before the client sampled the input the room
  applies this tick, to 1/256 of a tick and never past the last update
  the client has. A client that drew nothing in the last render delay
  sends the render time when it samples. During the stepper and
  `onTick()` it's the view tick of this tick's input, or of the last one
  applied, and at most `MAX_REWIND_MS` (1000 ms) behind the room.
  `room.rewind()` interpolates between the ticks either side of it, as
  `interpolate()` did, so it gives what the shooter saw.
- Don't rewind the shooter. Its input moved it in this tick's step, as
  its prediction did on its screen.
- Don't rewind targets drawn with [`reckon()`](#reckoning-remote-entities)
  to `viewTick`. They're drawn on the shooter's own timeline: rewind
  them to `conn.reckonTick`, or check them against the room's present.
- A kind drawn with [`draw()`](#drawing-members) is on two timelines:
  its members on the shooter's, the rest on the room's. The room
  rewinds a kind one way, so choose by which a shot at that kind
  usually hits. Rewound to `viewTick`, a member is off by about a round
  trip; rewound to `reckonTick`, an entity outside the bubble is. Most
  games shoot what the player isn't touching, so `viewTick` suits them.
- On a link slower one way than the other, the client's estimate of
  the room's tick is off by half the difference, so `viewTick` is too.
  See [`RoomClient`](/docs/client/one-page#roomclient) for how accurate `serverTick()` is.

## Testing

`TestClient.predict()` samples once per room tick as the test moves the
clock. Since `pending` never reaches 0 while sampling, wait for `settled`
to know the prediction has caught up with the room:

```ts
// prediction.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Runner, stepper } from "./shared.js";

test("the client's prediction converges on the room's wall", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  let dx = 1;
  const me = alice.predict(stepper, {
    find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
    sample: () => ({ dx, dy: 0 }),
  });
  await t.host.tick(300);
  expect(me.settled).toBe(false);
  dx = 0;
  await t.host.tick(30);
  expect(me.mispredictions).toBeGreaterThan(0);
  expect(me.settled).toBe(true);
  expect(me.entity!.x).toBe(50);
  // render() is still smoothing the last misprediction away, by 20% a tick
  expect(me.render(["x"]).x).toBeCloseTo(50, 1);
});

test("sample can steer by the prediction it belongs to", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const me = alice.predict(stepper, {
    find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
    sample: (p) => ({ dx: (p.entity?.x ?? 0) < 10 ? 1 : 0, dy: 0 }),
  });
  await t.host.tick(120);
  expect(me.settled).toBe(true);
  expect(me.entity!.x).toBeGreaterThanOrEqual(10);
});
```

To find where a stepper's prediction differs from the room, run
[`checkDeterminism()`](/docs/tools/testing#determinism-check), which
steps the client and the room with the same inputs and names the first
tick and field that differ, and the likely cause. It compares every
root, and every entity the stepper's `attached()` or `pulled()` lists,
such as a body attached to a root or a crate only the player drags;
members that touch the roots can differ around contacts, so they aren't
compared.

## Common mistakes

- **Steppers that depend on anything but `world`, `inputs`, `dt` and
  `tick`.** `Math.random()`, `Date.now()` or module state make the
  client's replay differ from the room, and every tick becomes a
  misprediction. `checkDeterminism()` finds them.
- **Moving the predicted entity outside the stepper.** Room code in
  `onTick()` that moves it produces a misprediction each tick, and
  `drift.verdict` reads `diverging`; put movement in the stepper and
  keep `onTick()` for rules the client can't predict.
- **Playing effects from `step()`.** A replay runs the step again, so the
  effect plays again. Emit an [event](#predicted-events), or branch on
  `world.live` for effects the room has no say in.
- **Calling `push()` and passing `sample`.** With `sample` the prediction
  pushes for you; pushing as well sends two inputs per tick.
- **Waiting for `pending` to reach 0 in a test.** With `sample` it
  doesn't; assert on `settled`.
- **Drawing `entity` instead of `render(...)`.** `entity` jumps on a
  misprediction; `render()` smooths it.
- **Trusting inputs in the room.** Without `parseInput()`, `step()` receives
  whatever the client sent: any JSON, or with an input kind any value
  its field types hold.
- **Reckoning other players without held inputs.** Without `held`, the
  client steps without other players' inputs, so reckoning them shows
  each update's jump. Interpolate them, or list the input fields they
  keep holding in the schema's `held` and reckon them.
- **Holding a one-shot.** A jump or a shot listed in `held` repeats on
  every tick other clients predict; leave it out.
- **Drawing other players with `draw()` in a physics game.** Their
  bodies never join the bubble, so `draw()` interpolates them and
  contact with them mispredicts on screen; reckon them.
- **Leaving a body the player drives out of `find`.** A second body the
  same input drives, such as a turret, runs its `control` only on the
  room and mispredicts; return every such body from `find`.
- **Letting every moved entity into the bubble.** With a stepper
  without `touching()`, every entity a live step writes joins, such as
  each rocket in flight, up to `memberLimit`. Give the stepper
  `touching()`, or filter with `members`.
- **Drawing other players plainly on a reckoned platform.** They're
  interpolated behind the room's clock and the platform is reckoned
  ahead of it, so they slide along it. Move them with the platform; see
  [Riding moving platforms](#riding-moving-platforms).
