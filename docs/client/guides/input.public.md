---
title: Input
description: Read keyboard, mouse, gamepad and touch as named actions, axes and aims with @irtio/input, read the pointer's position, and let players rebind them.
section: Client API
order: 3
---

`@irtio/input` turns keyboard, mouse, gamepad and on-screen controls
into named **actions**, which are buttons such as `jump`, **axes**,
which run from -1 to 1, such as `moveX`, and **aims**, which are
directions from the mouse pointer or a stick, such as `facing`. Your
game reads `jump`, `moveX` and `facing` and never a key code, so a
player can rebind them, and a gamepad works alongside the keys and
mouse. `inputs.pointer` gives the mouse's position over your canvas.
It's a separate package from
`@irtio/client` and needs nothing from IRT, so it works in any web
game. This guide assumes you've read
[Client prediction](/docs/client/guides/prediction), whose `sample()`
function is where a game usually reads its input.

```sh
npm install @irtio/input
```

A page with no build step imports it from irt.io instead, as it does
[the client](/docs/client/one-page#loading-from-irtio):
`https://irt.io/client/5/input.js` is `@irtio/input`,
`https://irt.io/client/5/input-ui.js` is `@irtio/input/ui` and
`https://irt.io/client/5/input-ui.css` is `@irtio/input/ui.css`. Each
release after 5.5.1 is kept at its exact version too, as
`https://irt.io/client/<version>/input.js` and so on, listed with its
integrity hashes beside the client's. Add them to the page's import map, beside
`@irtio/client`:

```html
<link rel="stylesheet" href="https://irt.io/client/5/input-ui.css" />
<script type="importmap">
  {
    "imports": {
      "@irtio/client": "https://irt.io/client/5.js",
      "@irtio/input": "https://irt.io/client/5/input.js",
      "@irtio/input/ui": "https://irt.io/client/5/input-ui.js"
    }
  }
</script>
```

Each file stands alone, so `input-ui.js` has its own copy of what it
shares with `input.js`. `mountBindings()` takes the `inputs` you
created with either, since it reads them only through their methods.

## Declaring actions, axes and aims

`createInputs()` takes each action's and axis's bindings. The first one
listed for a name is its default, and a player's rebinding replaces or
adds to them. An aim, under `aims`, has one binding with both its
sources; see
[Aiming with the mouse or a stick](#aiming-with-the-mouse-or-a-stick).

```ts
// controls.ts
import { createInputs, gamepadAxis, gamepadButton, key, keyAxis } from "@irtio/input";

const canvas = document.querySelector("canvas")!;

export const inputs = createInputs({
  actions: {
    dash: [key("Space"), gamepadButton(0)],
  },
  axes: {
    moveX: [keyAxis("ArrowLeft", "ArrowRight"), keyAxis("KeyA", "KeyD"), gamepadAxis(0)],
    moveY: [keyAxis("ArrowUp", "ArrowDown"), keyAxis("KeyW", "KeyS"), gamepadAxis(1)],
  },
  target: canvas,
});
```

The bindings are:

`key(code)`
: A key by its `KeyboardEvent.code`, which is its position, so `KeyW` is
  the same key on a French keyboard, where it's printed Z.

`keyAxis(negative, positive)`
: Two keys making one axis: -1 while `negative` is held, 1 while
  `positive` is, and 0 for both or neither.

`mouseButton(button)`
: A mouse button by `MouseEvent.button`; 0 is the primary button.

`gamepadButton(button, { press, release, gamepad })`
: A button in the standard gamepad layout; 0 is the bottom face button.
  An analog trigger counts as pressed at `press` (0.5) and released at
  `release` (0.35).

`gamepadAxis(axis, { invert, deadZone, gamepad })`
: A stick axis in the standard layout: 0 and 1 are the left stick's x
  and y, where y is -1 pushed up. Readings inside `deadZone` (0.15) are
  0, and the rest are scaled to fill -1 to 1.

`virtualButton(source, control)`, `virtualAxis(source, control)`
: A control on a virtual source; see
  [Touch and other sources](#adding-touch-and-other-sources).

`aim({ pointer, stick, deadZone, gamepad })`
: An aim's binding, given as the aim itself under `aims` rather than
  in a list: a direction from the pointer, or from the `"left"` or
  `"right"` stick, whichever the player used last. `pointer` defaults
  to `true`; leave out `stick` for mouse aim alone. It throws a
  `TypeError` for an aim with neither, or a `deadZone` outside 0 to 1.

Keys and mouse buttons are read only while `target` has focus, so give
the canvas `tabindex="0"`. Typing in a text field never moves the
player, and arrow keys still scroll the page while the game isn't
focused. Without `target`, the whole document is read. Gamepads are
read whatever has focus.

When an axis has several bindings, the one pushed furthest wins, so the
arrows, WASD and the stick all steer without adding up to more than 1.

## Reading input each step

`inputs.update()` reads the devices and publishes what changed since
the last call. Call it once where you read input, such as at the top of
a prediction's `sample()`, then read:

- `inputs.axis.moveX`, from -1 to 1.
- `inputs.isDown.dash`, whether the action is held.
- `inputs.wasPressed.dash` and `inputs.wasReleased.dash`, true for the
  one update in which it was pressed or released.
- `inputs.wasCanceled.dash`, true alongside `wasReleased` when the
  release wasn't the player's, such as when the page lost focus.
- `inputs.pointerDelta`, the mouse movement since the last update, for
  a game with pointer lock.
- `inputs.pointer`, the **pointer position**, where the mouse or pen
  is over `target`: `x` and `y` in CSS pixels from its top-left corner,
  and `nx` and `ny` from -1 at its left and top edges to 1 at its right
  and bottom edges. They're measured on `target`'s bounding box, so a
  CSS transform that rotates or skews `target` skews them too. It's
  `undefined` while the pointer is outside `target`, while the pointer
  is locked and while input is suspended. Without `target` it's
  measured over the window. Touch doesn't move it.
- `inputs.aim.facing`, the direction of an aim; see
  [Aiming with the mouse or a stick](#aiming-with-the-mouse-or-a-stick).

```ts
// client.ts
import { connect } from "@irtio/client";
import { inputs } from "./controls.js";
import { type Input, Runner, schema, stepper } from "./shared.js";

const room = await connect("https://rooms.irt.io/my-game/track-1", { schema });

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
  sample: (): Input => {
    inputs.update();
    // A diagonal on keys is as fast as a straight line; a stick part-way over is slower
    const { moveX, moveY } = inputs.axis;
    const length = Math.max(1, Math.hypot(moveX, moveY));
    return { dx: moveX / length, dy: moveY / length, dash: inputs.wasPressed.dash };
  },
});
```

A tap that's pressed and released between two updates still sets both
`wasPressed` and `wasReleased`, so a quick tap of the dash key isn't
lost between samples. `isDown` is false for it.

The rest of the game is as in
[Client prediction](/docs/client/guides/prediction), with a `dash`
field on the input:

```ts
// shared.ts
import { defineSchema, defineStepper, entity } from "@irtio/room";

export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32" });
export const schema = defineSchema({ entities: [Runner] });

export interface Input {
  dx: number;
  dy: number;
  dash: boolean;
}

export const stepper = defineStepper<Input>({
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || typeof i.dy !== "number" || Math.abs(i.dx) > 1 || Math.abs(i.dy) > 1) {
      throw new TypeError("input is { dx, dy, dash } with dx and dy from -1 to 1");
    }
    return { dx: i.dx, dy: i.dy, dash: i.dash === true };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (!input) continue;
      const speed = input.dash ? 60 : 6;
      r.x += input.dx * speed * dt;
      r.y += input.dy * speed * dt;
    }
  },
});
```

## Aiming with the mouse or a stick

A top-down game aims where the mouse is, or where a gamepad's right
stick points. An aim under `aims` reads both as one direction, so the
game doesn't merge them itself, and a player can turn either off in
the settings panel:

```ts
// facing.ts
import { aim, createInputs, gamepadButton, mouseButton } from "@irtio/input";

const canvas = document.querySelector("canvas")!;
// Where the renderer drew the player this frame, in CSS pixels on the canvas
export const playerOnScreen = { x: 0, y: 0 };

export const inputs = createInputs({
  actions: { fire: [mouseButton(0), gamepadButton(7)] },
  aims: { facing: aim({ stick: "right" }) },
  aimOrigin: () => playerOnScreen,
  target: canvas,
});

let facing = { x: 0, y: -1 };

export function sample() {
  inputs.update();
  const { x, y } = inputs.aim.facing;
  // A stick at rest has no direction, so the player keeps facing the same way
  if (x !== 0 || y !== 0) facing = { x, y };
  return { facing, fire: inputs.wasPressed.fire };
}
```

`inputs.aim.facing` has these properties:

`x`, `y`
: The direction, with y down as on the screen and the stick. From the
  pointer it's the direction from `aimOrigin` to the mouse, of length 1.
  From the stick it's the stick's position, of length up to 1. It's 0
  until the player aims, while the stick last used is at rest, while the
  mouse last used is outside `target`, and while input is suspended.

`from`
: `"pointer"` or `"stick"`, whichever the player used last. It's
  `null` before the player has used either, and while input is
  suspended.

The stick counts as used when it leaves its dead zone or moves, so a
stick resting a little off centre doesn't keep the mouse from aiming.
Its dead zone defaults to 0.15 and is round, so a diagonal isn't cut
short. The mouse counts as used when it moves over `target`. When a
player unbinds the one used last, the aim moves to the other if it's
in use. `aimOrigin` returns the point the pointer is measured from, in
CSS pixels from `target`'s top-left corner, and is called during an
`update()` whose aim comes from the pointer; it defaults to the centre
of `target`. Change an aim's binding with `inputs.replaceAimBinding()`
and read it with `inputs.getAimBinding()`.

To aim at the ground point under the mouse instead of a direction, cast
a ray from the camera through `inputs.pointer.nx` and `inputs.pointer.ny`.
Three.js puts y up, so its `Raycaster` takes `-ny`.

## Letting players rebind

`mountBindings()` from `@irtio/input/ui` adds a settings panel to an
element: each action and axis with its bindings, and buttons to add,
replace, remove and reset them. To bind a control, the player clicks
**Add** and presses it, or picks a key from a list if they can't press
it. An aim shows a **Mouse pointer** checkbox and its stick, which the
player replaces by pushing a stick or picking one from a list. A
binding that another action already uses is shown with the choice to
keep both or move it.

```ts
// settings.ts
import { mountBindings } from "@irtio/input/ui";
import "@irtio/input/ui.css";
import { inputs } from "./controls.js";

const SAVED = "controls";

const saved = localStorage.getItem(SAVED);
if (saved) inputs.importBindings(JSON.parse(saved));
inputs.onChange(() => localStorage.setItem(SAVED, JSON.stringify(inputs.exportBindings())));

const panel = mountBindings(document.querySelector<HTMLElement>("#settings")!, {
  inputs,
  labels: { actions: { dash: "Dash" }, axes: { moveX: "Move left and right", moveY: "Move up and down" } },
});

// When the settings screen closes
panel.dispose();
```

`labels` gives each row its name, under `actions`, `axes` and `aims`,
and a row without one shows its key. `order` lists names under the same
three keys in the order to show them, and names it leaves out come
after.

`exportBindings()` returns plain JSON. `importBindings()` checks all of
it before changing anything: it returns `{ ok: false, errors }` and
keeps the current bindings for a file it can't read. Actions and axes
the saved file doesn't name keep their defaults, so adding an action
to your game doesn't break a player's saved controls, and names your
game no longer has come back in `obsoleteActions`, `obsoleteAxes` and
`obsoleteAims`.

The panel's text is in English, and `strings` replaces any of it.
`ui.css` styles it with the [UI kit](/docs/client/ui-kit)'s `--irt-*`
custom properties, so one theme covers both; leave it out to style the
panel's `irt-input` classes yourself.

While the panel waits for a control, and whenever you call
`inputs.suspend()`, the game reads every action as up and every axis as
0. A key held when that starts must be let go before it counts again,
so the key that closes a menu doesn't also jump. `suspend()` returns a
function that ends that suspension:

```ts nocheck
const resume = inputs.suspend();
// When the pause menu closes
resume();
```

## Adding touch and other sources

A virtual source drives bindings from your own code, such as on-screen
buttons and a touch stick:

```ts
// touch.ts
import { inputs } from "./controls.js";

const touch = inputs.createSource("touch");
const dash = document.querySelector<HTMLButtonElement>("#dash")!;
dash.addEventListener("pointerdown", () => touch.button("dash", true));
dash.addEventListener("pointerup", () => touch.button("dash", false));
```

Bind it with `virtualButton("touch", "dash")` in the action's list, and
an axis with `virtualAxis("touch", "stickX")` and
`touch.axis("stickX", value)`. A virtual control is pressed and
released like a key, so a touch and a key held at once are one press.

## Testing

In Node there's no document, so `createInputs()` attaches no devices,
and a test drives the game through a virtual source:

```ts
// controls.test.ts
import { createInputs, keyAxis, virtualAxis } from "@irtio/input";
import { expect, it } from "vitest";

it("steers right", () => {
  const inputs = createInputs({
    actions: {},
    axes: { moveX: [keyAxis("KeyA", "KeyD"), virtualAxis("test", "x")] },
  });
  inputs.createSource("test").axis("x", 1);
  inputs.update();
  expect(inputs.axis.moveX).toBe(1);
});
```

## Common mistakes

- **Calling `update()` in more than one place.** Each call starts a new
  update, so `wasPressed` set in one is gone by the next. Call it once
  where you sample input.
- **Reading `isDown` for a one-off action.** A tap between two updates
  is never down at either. Read `wasPressed` for jumps and shots.
- **A canvas that can't take focus.** With `target`, keys are read only
  while it has focus. Give it `tabindex="0"` and focus it when the game
  starts or on a click.

## See also

- [Client prediction](/docs/client/guides/prediction), for the `sample()` function that reads input
- [UI kit](/docs/client/ui-kit), for the theme the panel shares
