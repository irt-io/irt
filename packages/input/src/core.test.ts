import { describe, expect, it } from "vitest";
import {
  type AimBinding,
  type DeviceHost,
  type GamepadLike,
  aim,
  createInputs,
  gamepadAxis,
  gamepadButton,
  gamepadDevice,
  key,
  keyAxis,
  mouseButton,
  virtualAxis,
  validateAimBinding,
  virtualButton,
} from "./index.js";

/**
 * Everything here runs with no DOM: the instance is driven by virtual sources and an injected
 * gamepad reader, as a game's own tests would drive it.
 */
const headless = () =>
  createInputs({
    devices: [],
    actions: {
      fire: [virtualButton("pad", "fire")],
      jump: [virtualButton("pad", "jump"), virtualButton("touch", "jump")],
    },
    axes: {
      moveX: [virtualAxis("pad", "x")],
    },
  });

describe("snapshots and edges", () => {
  it("publishes one stable snapshot per update that repeated reads agree on", () => {
    const inputs = headless();
    const source = inputs.createSource("pad");
    source.button("fire", true);
    inputs.update();

    const first = inputs.wasPressed;
    expect(first.fire).toBe(true);
    // Reading does not consume: two systems in the same cycle see the same thing.
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(true);

    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    expect(inputs.isDown.fire).toBe(true);
    // The snapshot a system captured last cycle is still the values it saw.
    expect(first.fire).toBe(true);
  });

  it("sets both edges for a tap that opens and closes between updates", () => {
    const inputs = headless();
    const source = inputs.createSource("pad");
    source.button("fire", true);
    source.button("fire", false);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);
    expect(inputs.wasCanceled.fire).toBe(false);
  });

  it("coalesces several complete taps into one press and one release", () => {
    const inputs = headless();
    const source = inputs.createSource("pad");
    for (let i = 0; i < 3; i++) {
      source.button("fire", true);
      source.button("fire", false);
    }
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);
  });

  it("produces no new press when a repeated down arrives for a held source", () => {
    const inputs = headless();
    const source = inputs.createSource("pad");
    source.button("fire", true);
    inputs.update();
    source.button("fire", true);
    source.button("fire", true);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    expect(inputs.isDown.fire).toBe(true);
  });
});

describe("source aggregation", () => {
  it("does not re-press when a second source joins a held action", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    const touch = inputs.createSource("touch");
    pad.button("jump", true);
    inputs.update();
    expect(inputs.wasPressed.jump).toBe(true);

    touch.button("jump", true);
    inputs.update();
    expect(inputs.wasPressed.jump).toBe(false);
    expect(inputs.isDown.jump).toBe(true);

    pad.button("jump", false);
    inputs.update();
    expect(inputs.wasReleased.jump).toBe(false);
    expect(inputs.isDown.jump).toBe(true);

    touch.button("jump", false);
    inputs.update();
    expect(inputs.wasReleased.jump).toBe(true);
    expect(inputs.isDown.jump).toBe(false);
  });

  it("disposes a virtual source with a cancellation release", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.update();
    pad.dispose();
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);
    // A disposed source is inert.
    pad.button("fire", true);
    inputs.update();
    expect(inputs.isDown.fire).toBe(false);
  });
});

describe("cancellation and suspension", () => {
  it("marks suspension releases as canceled and never sticks an action down", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.update();
    expect(inputs.isDown.fire).toBe(true);

    const resume = inputs.suspend();
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);

    resume();
    inputs.update();
    // Still held, but blocked: neutral first.
    expect(inputs.isDown.fire).toBe(false);
    pad.button("fire", true);
    inputs.update();
    expect(inputs.isDown.fire).toBe(false);

    pad.button("fire", false);
    pad.button("fire", true);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(true);
  });

  it("drops a press that was queued just before the suspension", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    // The press is queued but not yet drained when the menu opens.
    pad.button("fire", true);
    const resume = inputs.suspend();
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    expect(inputs.isDown.fire).toBe(false);

    resume();
    inputs.update();
    // Still held, so still blocked.
    expect(inputs.isDown.fire).toBe(false);

    pad.button("fire", false);
    pad.button("fire", true);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(true);
  });

  it("drops a press that was queued just before a binding edit touched its source", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.replaceActionBinding("fire", 0, virtualButton("pad", "fire"));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    expect(inputs.isDown.fire).toBe(false);

    pad.button("fire", false);
    pad.button("fire", true);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
  });

  it("never sets wasCanceled on a deliberate release", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.update();
    pad.button("fire", false);
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(false);
  });

  it("composes nested suspensions so one menu closing does not resume gameplay", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    const outer = inputs.suspend();
    const inner = inputs.suspend();
    expect(inputs.suspended).toBe(true);
    inner();
    expect(inputs.suspended).toBe(true);
    pad.button("fire", true);
    inputs.update();
    expect(inputs.isDown.fire).toBe(false);
    outer();
    expect(inputs.suspended).toBe(false);
    // Idempotent: releasing twice does not cancel someone else's suspension.
    inner();
    inner();
    expect(inputs.suspended).toBe(false);
  });

  it("cancels a held control when its binding is remapped", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.update();
    inputs.replaceActionBinding("fire", 0, virtualButton("pad", "other"));
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);
  });

  it("does not fire a guarded charge release on a cancellation", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    const shots: string[] = [];
    const frame = () => {
      inputs.update();
      if (inputs.wasReleased.fire && !inputs.wasCanceled.fire) shots.push("shot");
    };
    pad.button("fire", true);
    frame();
    const resume = inputs.suspend();
    frame();
    expect(shots).toEqual([]);
    resume();
    pad.button("fire", false);
    pad.button("fire", true);
    frame();
    pad.button("fire", false);
    frame();
    expect(shots).toEqual(["shot"]);
  });
});

describe("analog", () => {
  it("drives a key pair to -1/+1 and cancels opposing keys to zero", () => {
    let host!: DeviceHost;
    const inputs = createInputs({
      devices: [
        (h) => {
          host = h;
          return { dispose() {} };
        },
      ],
      actions: {},
      axes: { moveX: [keyAxis("KeyA", "KeyD")] },
    });

    host.press("key:KeyD");
    inputs.update();
    expect(inputs.axis.moveX).toBe(1);

    // The first key drives -1, matching a gamepad's +1 = right.
    host.press("key:KeyA");
    inputs.update();
    expect(inputs.axis.moveX).toBe(0);

    host.release("key:KeyD");
    inputs.update();
    expect(inputs.axis.moveX).toBe(-1);

    host.release("key:KeyA");
    inputs.update();
    expect(inputs.axis.moveX).toBe(0);
  });

  it("reads zero on every axis while suspended", () => {
    let host!: DeviceHost;
    const inputs = createInputs({
      devices: [
        (h) => {
          host = h;
          return { dispose() {} };
        },
      ],
      actions: {},
      axes: { moveX: [keyAxis("KeyA", "KeyD")] },
    });
    host.press("key:KeyD");
    inputs.update();
    expect(inputs.axis.moveX).toBe(1);
    const resume = inputs.suspend();
    inputs.update();
    expect(inputs.axis.moveX).toBe(0);
    resume();
    inputs.update();
    // Still physically held, so still neutral until it is released and pressed again.
    expect(inputs.axis.moveX).toBe(0);
    host.release("key:KeyD");
    host.press("key:KeyD");
    inputs.update();
    expect(inputs.axis.moveX).toBe(1);
  });

  it("accumulates pointer movement per update and clears it on cancellation", () => {
    let host!: DeviceHost;
    const inputs = createInputs({
      devices: [
        (h) => {
          host = h;
          return { dispose() {} };
        },
      ],
      actions: {},
    });
    host.addPointerDelta(3, -2);
    host.addPointerDelta(1, 1);
    inputs.update();
    expect(inputs.pointerDelta).toEqual({ x: 4, y: -1 });
    inputs.update();
    expect(inputs.pointerDelta).toEqual({ x: 0, y: 0 });

    host.addPointerDelta(10, 10);
    const resume = inputs.suspend();
    inputs.update();
    expect(inputs.pointerDelta).toEqual({ x: 0, y: 0 });
    // Movement while suspended is not banked for later either.
    host.addPointerDelta(10, 10);
    resume();
    inputs.update();
    expect(inputs.pointerDelta).toEqual({ x: 0, y: 0 });
  });

  it("picks the greatest magnitude and breaks ties by declaration order", () => {
    const inputs = createInputs({
      devices: [],
      actions: {},
      axes: { moveX: [virtualAxis("a", "x"), virtualAxis("b", "x")] },
    });
    const a = inputs.createSource("a");
    const b = inputs.createSource("b");
    a.axis("x", 0.4);
    b.axis("x", -0.9);
    inputs.update();
    expect(inputs.axis.moveX).toBeCloseTo(-0.9);

    a.axis("x", 0.9);
    b.axis("x", -0.9);
    inputs.update();
    expect(inputs.axis.moveX).toBeCloseTo(0.9);
  });

  it("clamps virtual axis values outside the unit range", () => {
    const inputs = createInputs({
      devices: [],
      actions: {},
      axes: { moveX: [virtualAxis("a", "x")] },
    });
    const a = inputs.createSource("a");
    a.axis("x", 7);
    inputs.update();
    expect(inputs.axis.moveX).toBe(1);
    a.axis("x", -7);
    inputs.update();
    expect(inputs.axis.moveX).toBe(-1);
  });
});



function pad(overrides: Partial<GamepadLike> = {}): GamepadLike {
  return {
    connected: true,
    mapping: "standard",
    buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
    axes: [0, 0, 0, 0],
    ...overrides,
  };
}

function padRig() {
  let pads: (GamepadLike | null)[] = [pad()];
  const inputs = createInputs({
    devices: [gamepadDevice({ getGamepads: () => pads })],
    actions: {
      fire: [gamepadButton(7, { press: 0.6, release: 0.3 })],
      jump: [gamepadButton(0)],
    },
    axes: {
      moveX: [gamepadAxis(0, { deadZone: 0.2 })],
      moveY: [gamepadAxis(1, { invert: true, deadZone: 0.2 })],
    },
  });
  const set = (next: (GamepadLike | null)[]) => {
    pads = next;
  };
  return { inputs, set, pad };
}

describe("gamepad", () => {
  it("applies press/release thresholds with hysteresis on an analog button", () => {
    const rig = padRig();
    const buttons = () => Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));

    const half = buttons();
    half[7] = { pressed: true, value: 0.45 };
    rig.set([pad({ buttons: half })]);
    rig.inputs.update();
    expect(rig.inputs.isDown.fire).toBe(false);

    const deep = buttons();
    deep[7] = { pressed: true, value: 0.8 };
    rig.set([pad({ buttons: deep })]);
    rig.inputs.update();
    expect(rig.inputs.wasPressed.fire).toBe(true);

    // Between the thresholds: state holds.
    rig.set([pad({ buttons: half })]);
    rig.inputs.update();
    expect(rig.inputs.isDown.fire).toBe(true);
    expect(rig.inputs.wasReleased.fire).toBe(false);

    const light = buttons();
    light[7] = { pressed: false, value: 0.1 };
    rig.set([pad({ buttons: light })]);
    rig.inputs.update();
    expect(rig.inputs.wasReleased.fire).toBe(true);
    expect(rig.inputs.wasCanceled.fire).toBe(false);
  });

  it("rescales the dead zone and honours inversion", () => {
    const rig = padRig();
    rig.set([pad({ axes: [0.2, 0.6, 0, 0] })]);
    rig.inputs.update();
    // Exactly at the dead zone edge is still neutral.
    expect(rig.inputs.axis.moveX).toBe(0);
    // (0.6 - 0.2) / (1 - 0.2) = 0.5, inverted.
    expect(rig.inputs.axis.moveY).toBeCloseTo(-0.5);

    rig.set([pad({ axes: [1, -1, 0, 0] })]);
    rig.inputs.update();
    expect(rig.inputs.axis.moveX).toBeCloseTo(1);
    expect(rig.inputs.axis.moveY).toBeCloseTo(1);
  });

  it("cancels held buttons and zeroes axes on disconnect, and waits for neutral after", () => {
    const rig = padRig();
    const held = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
    held[0] = { pressed: true, value: 1 };
    rig.set([pad({ buttons: held, axes: [1, 0, 0, 0] })]);
    rig.inputs.update();
    expect(rig.inputs.isDown.jump).toBe(true);

    rig.set([null]);
    rig.inputs.update();
    expect(rig.inputs.wasReleased.jump).toBe(true);
    expect(rig.inputs.wasCanceled.jump).toBe(true);
    expect(rig.inputs.axis.moveX).toBe(0);

    // Reconnects with the button still held: neutral first.
    rig.set([pad({ buttons: held, axes: [1, 0, 0, 0] })]);
    rig.inputs.update();
    expect(rig.inputs.isDown.jump).toBe(false);
    expect(rig.inputs.axis.moveX).toBe(0);

    rig.set([pad()]);
    rig.inputs.update();
    rig.set([pad({ buttons: held, axes: [1, 0, 0, 0] })]);
    rig.inputs.update();
    expect(rig.inputs.wasPressed.jump).toBe(true);
    expect(rig.inputs.axis.moveX).toBeCloseTo(1);
  });
});

describe("bindings", () => {
  const build = () =>
    createInputs({
      devices: [],
      actions: { fire: [key("Space")], jump: [key("KeyW")] },
      axes: { moveY: [keyAxis("KeyS", "KeyW")] },
    });

  it("reports every binding that shares a physical source, including one half of a key pair", () => {
    const inputs = build();
    const conflicts = inputs.findConflicts(key("KeyW"), { scope: "action", name: "fire" });
    expect(conflicts.map((c) => `${c.scope}:${c.name}`).sort()).toEqual(["action:jump", "axis:moveY"]);
  });

  it("reports a binding that collides on several sources exactly once", () => {
    const inputs = createInputs({
      devices: [],
      actions: {},
      axes: { moveX: [keyAxis("KeyA", "KeyD")], moveY: [] },
    });
    const conflicts = inputs.findConflicts(keyAxis("KeyA", "KeyD"), {
      scope: "axis",
      name: "moveY",
    });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ scope: "axis", name: "moveX", index: 0 });
  });

  it("excludes the binding being edited from its own conflicts", () => {
    const inputs = build();
    expect(inputs.findConflicts(key("KeyW"), { scope: "action", name: "jump", index: 0 }).map((c) => c.name)).toEqual([
      "moveY",
    ]);
  });

  it("notifies subscribers on every binding change and stops after unsubscribe", () => {
    const inputs = build();
    let changes = 0;
    const off = inputs.onChange(() => changes++);
    inputs.addActionBinding("fire", mouseButton(0));
    expect(changes).toBe(1);
    inputs.resetAll();
    expect(changes).toBe(2);
    off();
    inputs.addActionBinding("fire", mouseButton(1));
    expect(changes).toBe(2);
  });

  it("resets one row and everything without touching defaults the caller passed in", () => {
    const defaults = [key("Space")];
    const inputs = createInputs({ devices: [], actions: { fire: defaults } });
    inputs.addActionBinding("fire", mouseButton(0));
    expect(inputs.getActionBindings("fire")).toHaveLength(2);
    // The caller's array was copied, not adopted.
    expect(defaults).toHaveLength(1);
    inputs.resetAction("fire");
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
  });
});

describe("export and import", () => {
  const build = () =>
    createInputs({
      devices: [],
      actions: { fire: [key("Space")], jump: [key("KeyW")] },
      axes: { moveX: [keyAxis("KeyA", "KeyD")] },
    });

  it("round-trips through JSON", () => {
    const inputs = build();
    inputs.replaceActionBinding("fire", 0, mouseButton(0));
    const saved = JSON.parse(JSON.stringify(inputs.exportBindings()));

    const restored = build();
    expect(restored.importBindings(saved)).toEqual({
      ok: true,
      obsoleteActions: [],
      obsoleteAxes: [],
      obsoleteAims: [],
    });
    expect(restored.getActionBindings("fire")).toEqual([mouseButton(0)]);
  });

  it("leaves bindings untouched when any part of the payload is malformed", () => {
    const inputs = build();
    const before = inputs.exportBindings();
    const result = inputs.importBindings({
      version: 1,
      actions: { fire: [mouseButton(0)], jump: [{ kind: "key" }] },
      axes: {},
    });
    expect(result.ok).toBe(false);
    expect(inputs.exportBindings()).toEqual(before);
  });

  it("rejects an unsupported version and a non-object payload", () => {
    const inputs = build();
    expect(inputs.importBindings({ version: 99, actions: {}, axes: {} }).ok).toBe(false);
    expect(inputs.importBindings(null).ok).toBe(false);
    expect(inputs.importBindings("nope").ok).toBe(false);
  });

  it("keeps defaults for actions an old save never heard of, and reports obsolete ids", () => {
    const inputs = build();
    const result = inputs.importBindings({
      version: 1,
      actions: { fire: [mouseButton(0)], sprint: [key("ShiftLeft")] },
      axes: { moveZ: [] },
    });
    expect(result).toEqual({ ok: true, obsoleteActions: ["sprint"], obsoleteAxes: ["moveZ"], obsoleteAims: [] });
    // `jump` was absent from the save and kept its default.
    expect(inputs.getActionBindings("jump")).toEqual([key("KeyW")]);
    expect(inputs.getActionBindings("fire")).toEqual([mouseButton(0)]);
  });
});

describe("pointer and aim", () => {
  function rig(options: { aimOrigin?: () => { x: number; y: number }; facing?: AimBinding } = {}) {
    let host!: DeviceHost;
    let at: { x: number; y: number; width: number; height: number } | undefined;
    let measured = 0;
    const inputs = createInputs({
      devices: [
        (h) => {
          host = h;
          h.trackPointer?.(() => {
            measured++;
            return at;
          });
          return { dispose() {} };
        },
      ],
      actions: {},
      axes: { moveX: [gamepadAxis(0)] },
      aims: { facing: options.facing ?? aim({ stick: "right" }) },
      ...(options.aimOrigin ? { aimOrigin: options.aimOrigin } : {}),
    });
    const stick = (x: number, y: number) => {
      host.setAxisRaw("pad0:a2", x);
      host.setAxisRaw("pad0:a3", y);
    };
    // A real mouse move: the position changes and the device reports the move.
    const point = (x: number, y: number) => {
      at = { x, y, width: 200, height: 100 };
      host.pointerMoved?.();
    };
    const place = (next: typeof at) => {
      at = next;
    };
    return { inputs, host, stick, point, place, measured: () => measured };
  }

  it("reports the pointer over the target in CSS pixels and from -1 to 1, and nothing outside it", () => {
    const { inputs, point, place } = rig();
    inputs.update();
    expect(inputs.pointer).toBeUndefined();

    point(30, 75);
    inputs.update();
    expect(inputs.pointer).toEqual({ x: 30, y: 75, nx: -0.7, ny: 0.5 });
    point(200 - 1e-9, 0);
    inputs.update();
    expect(inputs.pointer?.nx).toBeCloseTo(1);
    expect(inputs.pointer?.ny).toBe(-1);

    place(undefined);
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
  });

  it("measures the pointer only when the game reads it or an aim needs it", () => {
    const { inputs, measured, point } = rig({ facing: aim({ pointer: false, stick: "right" }) });
    point(30, 75);
    inputs.update();
    inputs.update();
    expect(measured()).toBe(0);
    void inputs.pointer;
    void inputs.pointer;
    expect(measured()).toBe(1);
  });

  it("aims with whichever of the pointer and the stick was used last", () => {
    const { inputs, stick, point } = rig();
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: null });

    // From the target's centre, (100, 50), to the right.
    point(150, 50);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 1, y: 0, from: "pointer" });

    stick(0, -1);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: -1, from: "stick" });

    // A mouse move beats a stick held still.
    point(100, 0);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: -1, from: "pointer" });

    // Moving the held stick takes the aim back.
    stick(0.6, -0.8);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
    expect(inputs.aim.facing.x).toBeCloseTo(0.6);

    // A stick at rest stays the source, with no direction, until the pointer moves.
    stick(0, 0);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: "stick" });

    point(100, 90);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 1, from: "pointer" });
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 1, from: "pointer" });
  });

  it("does not let a worn stick resting past its dead zone lock out the mouse", () => {
    const { inputs, stick, point } = rig();
    stick(0.16, 0);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
    point(150, 50);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 1, y: 0, from: "pointer" });
    stick(0.16 + 0.01, 0);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("pointer");
  });

  it("counts only a reported move as using the pointer, not a target that moves under it", () => {
    const { inputs, stick, place } = rig();
    stick(1, 0);
    inputs.update();
    // The target scrolls under a still mouse, or pointer lock ends: no move is reported.
    place({ x: 150, y: 50, width: 200, height: 100 });
    inputs.update();
    place({ x: 20, y: 50, width: 200, height: 100 });
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
  });

  it("ignores a move outside the target", () => {
    const { inputs, host } = rig();
    host.pointerMoved?.();
    inputs.update();
    expect(inputs.aim.facing.from).toBe(null);
  });

  it("measures pointer aim from the origin the game gives", () => {
    let origin = { x: 0, y: 0 };
    const { inputs, point } = rig({ aimOrigin: () => origin });
    point(30, 40);
    inputs.update();
    expect(inputs.aim.facing.x).toBeCloseTo(0.6);
    expect(inputs.aim.facing.y).toBeCloseTo(0.8);

    origin = { x: 30, y: 80 };
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: -1, from: "pointer" });

    // On the origin itself there is no direction.
    origin = { x: 30, y: 40 };
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: "pointer" });
  });

  it("applies a radial dead zone to the stick and keeps its magnitude", () => {
    const { inputs, stick } = rig();
    stick(0.1, 0.1);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: null });

    // Length 0.5, rescaled to (0.5 - 0.15) / 0.85.
    stick(0.3, 0.4);
    inputs.update();
    const length = Math.hypot(inputs.aim.facing.x, inputs.aim.facing.y);
    expect(length).toBeCloseTo(0.35 / 0.85);
    expect(inputs.aim.facing.x / length).toBeCloseTo(0.6);

    stick(1, 1);
    inputs.update();
    expect(Math.hypot(inputs.aim.facing.x, inputs.aim.facing.y)).toBeCloseTo(1);
  });

  it("reads no pointer and a resting aim while suspended, and waits for the stick to go neutral", () => {
    const { inputs, stick, point } = rig();
    stick(1, 0);
    point(10, 10);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");

    const resume = inputs.suspend();
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: null });
    resume();

    stick(1, 0);
    inputs.update();
    expect(inputs.pointer).toEqual({ x: 10, y: 10, nx: -0.9, ny: -0.8 });
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: "stick" });
    stick(0, 0);
    inputs.update();
    stick(1, 0);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 1, y: 0, from: "stick" });
  });

  it("waits for the stick's radius, not each axis, to come back to neutral", () => {
    const { inputs, stick } = rig();
    stick(0.15, 0.15);
    inputs.suspend()();
    // Each axis is inside the neutral threshold of 0.2, but the stick is 0.21 from centre.
    stick(0.15, 0.15);
    stick(0.6, 0.6);
    inputs.update();
    expect(inputs.aim.facing.from).toBe(null);
    stick(0.1, 0.1);
    inputs.update();
    stick(0.6, 0.6);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
  });

  it("falls back to the other source when the one used last is unbound", () => {
    const { inputs, stick, point } = rig();
    point(150, 50);
    stick(0, 1);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
    inputs.replaceAimBinding("facing", aim());
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 1, y: 0, from: "pointer" });

    // A binding edit blocks a stick pushed past neutral, so this one rests just past its dead zone.
    inputs.replaceAimBinding("facing", aim({ stick: "right" }));
    stick(0, 0.18);
    inputs.update();
    point(150, 60);
    inputs.update();
    expect(inputs.aim.facing.from).toBe("pointer");
    inputs.replaceAimBinding("facing", aim({ pointer: false, stick: "right" }));
    inputs.update();
    expect(inputs.aim.facing.from).toBe("stick");
    expect(inputs.aim.facing.y).toBeGreaterThan(0);
  });

  it("drops to no source when the other one is not in use either", () => {
    const { inputs, point } = rig();
    point(150, 50);
    inputs.update();
    inputs.replaceAimBinding("facing", aim({ pointer: false, stick: "right" }));
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: 0, y: 0, from: null });
  });

  it("polls each aim's stick on its own gamepad", () => {
    let pads: (GamepadLike | null)[] = [];
    const inputs = createInputs({
      devices: [gamepadDevice({ getGamepads: () => pads })],
      actions: {},
      aims: {
        facing: aim({ stick: "right", pointer: false }),
        second: aim({ stick: "left", pointer: false, gamepad: 1 }),
      },
    });
    pads = [
      { connected: true, buttons: [], axes: [0, 0, -1, 0] },
      { connected: true, buttons: [], axes: [0, 1, 0, 0] },
    ];
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: -1, y: 0, from: "stick" });
    expect(inputs.aim.second).toEqual({ x: 0, y: 1, from: "stick" });
  });

  it("reports an axis on the aim's stick as a conflict with the aim", () => {
    const { inputs } = rig();
    expect(inputs.findConflicts(gamepadAxis(3), { scope: "axis", name: "moveX" })).toEqual([
      { scope: "aim", name: "facing", index: 0, binding: aim({ stick: "right" }), source: "pad0:a3" },
    ]);
    expect(inputs.findConflicts(aim({ stick: "left" }), { scope: "aim", name: "facing" })).toMatchObject([
      { scope: "axis", name: "moveX", index: 0 },
    ]);
  });

  it("validates aim bindings in aim(), in the config, on replace and in an import", () => {
    expect(validateAimBinding(aim())).toBe(true);
    expect(validateAimBinding({ kind: "aim", pointer: false, stick: "left", deadZone: 0, gamepad: 1 })).toBe(true);
    expect(validateAimBinding({ kind: "aim" })).toBe(false);
    expect(validateAimBinding({ kind: "aim", pointer: false })).toBe(false);
    expect(validateAimBinding({ kind: "aim", pointer: true, stick: "middle" })).toBe(false);
    expect(validateAimBinding({ kind: "aim", pointer: true, deadZone: 1 })).toBe(false);
    expect(validateAimBinding({ kind: "aim", pointer: true, deadZone: -0.1 })).toBe(false);
    expect(validateAimBinding({ kind: "gamepadAxis", axis: 2 })).toBe(false);

    expect(() => aim({ deadZone: 1 })).toThrow(TypeError);
    expect(() => aim({ pointer: false })).toThrow(TypeError);
    const bad = { kind: "aim", pointer: true, deadZone: 1 } as const;
    expect(() => createInputs({ devices: [], actions: {}, aims: { facing: bad } })).toThrow(TypeError);
    const { inputs } = rig();
    expect(() => inputs.replaceAimBinding("facing", bad)).toThrow(TypeError);
    const result = inputs.importBindings({ version: 1, actions: {}, axes: {}, aims: { facing: bad } });
    expect(result).toEqual({ ok: false, errors: ["aims.facing is not an aim binding"] });
    expect(inputs.getAimBinding("facing")).toEqual(aim({ stick: "right" }));
  });

  it("round-trips aims through JSON and reports aims the game no longer has", () => {
    const { inputs } = rig();
    inputs.replaceAimBinding("facing", aim({ pointer: false, stick: "left", gamepad: 1 }));
    const saved = JSON.parse(JSON.stringify(inputs.exportBindings()));
    expect(saved.aims).toEqual({ facing: { kind: "aim", pointer: false, stick: "left", gamepad: 1 } });

    const restored = rig().inputs;
    expect(restored.importBindings({ ...saved, aims: { ...saved.aims, steer: aim() } })).toEqual({
      ok: true,
      obsoleteActions: [],
      obsoleteAxes: [],
      obsoleteAims: ["steer"],
    });
    expect(restored.getAimBinding("facing")).toEqual(saved.aims.facing);
  });

  it("loads a save with no aims and leaves the aims as they were", () => {
    const { inputs } = rig();
    inputs.replaceAimBinding("facing", aim());
    expect(inputs.importBindings({ version: 1, actions: {}, axes: { moveX: [gamepadAxis(1)] } })).toEqual({
      ok: true,
      obsoleteActions: [],
      obsoleteAxes: [],
      obsoleteAims: [],
    });
    expect(inputs.getAimBinding("facing")).toEqual(aim());
    inputs.resetAim("facing");
    expect(inputs.getAimBinding("facing")).toEqual(aim({ stick: "right" }));
  });

  it("leaves aims out of a game's export when it has none", () => {
    const inputs = createInputs({ devices: [], actions: { fire: [key("Space")] } });
    expect(Object.keys(inputs.exportBindings())).toEqual(["version", "actions", "axes"]);
  });
});

describe("lifecycle", () => {
  it("stops updating after dispose and tolerates a second dispose", () => {
    const inputs = headless();
    const pad = inputs.createSource("pad");
    pad.button("fire", true);
    inputs.update();
    inputs.dispose();
    inputs.dispose();
    pad.button("fire", true);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true); // last published snapshot, unchanged
  });

  it("throws on an unknown action or axis name at runtime", () => {
    const inputs = headless();
    expect(() => inputs.getActionBindings("nope" as "fire")).toThrow(/Unknown action/);
    expect(() => inputs.getAxisBindings("nope" as "moveX")).toThrow(/Unknown axis/);
  });
});
