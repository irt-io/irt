// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { aim, createInputs, key, keyAxis, keyboardDevice, mouseButton, pointerDevice } from "./index.js";

function makeTarget(): HTMLElement {
  const target = document.createElement("div");
  target.tabIndex = 0;
  document.body.append(target);
  return target;
}

const keyEvent = (type: string, code: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init });

const mouseEvent = (type: string, init: MouseEventInit = {}) =>
  new MouseEvent(type, { bubbles: true, cancelable: true, ...init });

/** jsdom does not carry `movementX/Y` through `MouseEventInit`, so set them on the instance. */
function moveEvent(x: number, y: number): MouseEvent {
  const event = mouseEvent("mousemove");
  Object.defineProperty(event, "movementX", { value: x });
  Object.defineProperty(event, "movementY", { value: y });
  return event;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("keyboard adapter", () => {
  it("reads bound keys on the target and prevents their default", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });

    const down = keyEvent("keydown", "Space");
    target.dispatchEvent(down);
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(down.defaultPrevented).toBe(true);

    target.dispatchEvent(keyEvent("keyup", "Space"));
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    inputs.dispose();
  });

  it("leaves unbound keys alone", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });
    const down = keyEvent("keydown", "KeyJ");
    target.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    inputs.dispose();
  });

  it("ignores keystrokes aimed at an editable element", () => {
    const target = makeTarget();
    const field = document.createElement("input");
    target.append(field);
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });
    field.dispatchEvent(keyEvent("keydown", "Space"));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    inputs.dispose();
  });

  it("treats auto-repeat as the same press", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });
    target.dispatchEvent(keyEvent("keydown", "Space"));
    inputs.update();
    target.dispatchEvent(keyEvent("keydown", "Space", { repeat: true }));
    target.dispatchEvent(keyEvent("keydown", "Space", { repeat: true }));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(false);
    expect(inputs.isDown.fire).toBe(true);
    inputs.dispose();
  });

  it("cancel-releases held keys on window blur, and a repeat afterwards does not revive them", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });
    target.dispatchEvent(keyEvent("keydown", "Space"));
    inputs.update();
    window.dispatchEvent(new Event("blur"));
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(true);
    expect(inputs.isDown.fire).toBe(false);

    target.dispatchEvent(keyEvent("keydown", "Space", { repeat: true }));
    inputs.update();
    expect(inputs.isDown.fire).toBe(false);

    target.dispatchEvent(keyEvent("keydown", "Space"));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    inputs.dispose();
  });

  it("drives a key axis from real key events", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: {},
      axes: { moveX: [keyAxis("KeyA", "KeyD")] },
    });
    target.dispatchEvent(keyEvent("keydown", "KeyD"));
    inputs.update();
    expect(inputs.axis.moveX).toBe(1);
    target.dispatchEvent(keyEvent("keyup", "KeyD"));
    target.dispatchEvent(keyEvent("keydown", "KeyA"));
    inputs.update();
    expect(inputs.axis.moveX).toBe(-1);
    inputs.dispose();
  });

  it("removes its listeners on dispose", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [keyboardDevice({ target })],
      actions: { fire: [key("Space")] },
    });
    inputs.dispose();
    const down = keyEvent("keydown", "Space");
    target.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
  });
});

describe("pointer adapter", () => {
  it("reads bound mouse buttons and accumulates movement", () => {
    const target = makeTarget();
    const inputs = createInputs({
      devices: [pointerDevice({ target })],
      actions: { fire: [mouseButton(0)] },
    });

    target.dispatchEvent(mouseEvent("mousedown", { button: 0 }));
    target.dispatchEvent(moveEvent(5, -3));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    expect(inputs.pointerDelta).toEqual({ x: 5, y: -3 });

    // Released outside the target: still a release.
    window.dispatchEvent(mouseEvent("mouseup", { button: 0 }));
    inputs.update();
    expect(inputs.wasReleased.fire).toBe(true);
    expect(inputs.wasCanceled.fire).toBe(false);
    inputs.dispose();
  });

  it("only prevents the context menu when the right button is bound", () => {
    const target = makeTarget();
    const plain = createInputs({
      devices: [pointerDevice({ target })],
      actions: { fire: [mouseButton(0)] },
    });
    const first = mouseEvent("contextmenu");
    target.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(false);
    plain.dispose();

    const bound = createInputs({
      devices: [pointerDevice({ target })],
      actions: { fire: [mouseButton(2)] },
    });
    const second = mouseEvent("contextmenu");
    target.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(true);
    bound.dispose();
  });
});

describe("pointer position", () => {
  let measures = 0;
  function placed(): HTMLElement {
    const target = makeTarget();
    target.getBoundingClientRect = () => {
      measures++;
      return { left: 10, top: 20, width: 200, height: 100 } as DOMRect;
    };
    return target;
  }
  const at = (x: number, y: number, pointerType = "mouse") =>
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y, pointerType, bubbles: true }));
  const lock = (element: Element | null) =>
    Object.defineProperty(document, "pointerLockElement", { value: element, configurable: true });

  beforeEach(() => {
    measures = 0;
    lock(null);
  });

  it("reports the pointer relative to the target and nothing outside it", () => {
    const target = placed();
    const inputs = createInputs({ devices: [pointerDevice({ target })], actions: {} });
    at(60, 70);
    inputs.update();
    expect(inputs.pointer).toEqual({ x: 50, y: 50, nx: -0.5, ny: 0 });

    at(5, 70);
    inputs.update();
    expect(inputs.pointer).toBeUndefined();

    at(210, 119);
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
    inputs.dispose();
  });

  it("never measures the target for a game that reads neither the pointer nor an aim", () => {
    const target = placed();
    const inputs = createInputs({ devices: [pointerDevice({ target })], actions: { fire: [mouseButton(0)] } });
    at(60, 70);
    inputs.update();
    at(61, 70);
    inputs.update();
    expect(measures).toBe(0);
    inputs.dispose();
  });

  it("ignores touch, whose compatibility events would take over the aim after a tap", () => {
    const target = placed();
    const inputs = createInputs({
      devices: [pointerDevice({ target })],
      actions: {},
      aims: { facing: aim({ stick: "right" }) },
    });
    at(60, 70, "touch");
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
    expect(inputs.aim.facing.from).toBe(null);
    at(60, 70, "pen");
    inputs.update();
    expect(inputs.aim.facing.from).toBe("pointer");
    inputs.dispose();
  });

  it("measures against the viewport without a target and forgets the pointer when it leaves the window", () => {
    const inputs = createInputs({ devices: [pointerDevice()], actions: {} });
    at(window.innerWidth / 2, 0);
    inputs.update();
    expect(inputs.pointer).toEqual({ x: window.innerWidth / 2, y: 0, nx: 0, ny: -1 });

    document.body.dispatchEvent(mouseEvent("mouseout", { relatedTarget: null }));
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
    inputs.dispose();
  });

  it("has no position while the pointer is locked, and neither locking nor unlocking counts as aiming", () => {
    const target = placed();
    const inputs = createInputs({
      devices: [pointerDevice({ target })],
      actions: {},
      aims: { facing: aim({ stick: "right" }) },
    });
    lock(target);
    at(60, 70);
    inputs.update();
    expect(inputs.pointer).toBeUndefined();
    expect(inputs.aim.facing.from).toBe(null);

    lock(null);
    inputs.update();
    expect(inputs.pointer?.x).toBe(50);
    expect(inputs.aim.facing.from).toBe(null);
    inputs.dispose();
  });

  it("aims at the pointer from the target's centre", () => {
    const target = placed();
    const inputs = createInputs({
      devices: [pointerDevice({ target })],
      actions: {},
      aims: { facing: aim({ stick: "right" }) },
    });
    at(10, 70);
    inputs.update();
    expect(inputs.aim.facing).toEqual({ x: -1, y: 0, from: "pointer" });
    inputs.dispose();
  });
});

describe("default devices", () => {
  it("attaches keyboard, pointer and gamepad when a target is given", () => {
    const target = makeTarget();
    const inputs = createInputs({ target, actions: { fire: [key("Space")] } });
    target.dispatchEvent(keyEvent("keydown", "Space"));
    inputs.update();
    expect(inputs.wasPressed.fire).toBe(true);
    inputs.dispose();
  });
});
