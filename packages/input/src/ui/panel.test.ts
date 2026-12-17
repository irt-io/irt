// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GamepadLike } from "../index.js";
import { aim, createInputs, gamepadAxis, key, keyAxis, mouseButton } from "../index.js";
import { mountBindings } from "./index.js";

function buttons(root: HTMLElement, text: string): HTMLButtonElement[] {
  return [...root.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() === text);
}
function button(root: HTMLElement, text: string): HTMLButtonElement {
  const found = buttons(root, text);
  if (found.length === 0) throw new Error(`no button "${text}" in:\n${root.textContent}`);
  return found[0]!;
}

const click = (target: HTMLElement, detail = 1) =>
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail, button: 0 }));
const mouse = (type: string, init: MouseEventInit = {}) =>
  document.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
const keyDown = (code: string) =>
  document.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }));
const keyUp = (code: string) =>
  document.dispatchEvent(new KeyboardEvent("keyup", { code, bubbles: true, cancelable: true }));

function game() {
  return createInputs({
    devices: [],
    actions: { fire: [key("Space")], jump: [key("KeyW")] },
    axes: { moveX: [keyAxis("KeyA", "KeyD")] },
  });
}

function host(): HTMLElement {
  const element = document.createElement("div");
  const existing = document.createElement("p");
  existing.id = "existing";
  existing.textContent = "game settings";
  element.append(existing);
  document.body.append(element);
  return element;
}

/** Open a capture session the way a mouse user does, then bring it to the armed state. */
function openCapture(root: HTMLElement, label: string) {
  mouse("mousedown", { button: 0 });
  click(button(root, label));
  mouse("mouseup", { button: 0 });
  vi.advanceTimersByTime(120);
}

let pads: (GamepadLike | null)[] = [];
const neutralPad = (): GamepadLike => ({
  connected: true,
  buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
  axes: [0, 0, 0, 0],
});

beforeEach(() => {
  vi.useFakeTimers();
  pads = [];
  document.body.replaceChildren();
});
afterEach(() => {
  vi.useRealTimers();
});

const mount = (element: HTMLElement, inputs: ReturnType<typeof game>) =>
  mountBindings(element, {
    inputs,
    labels: { actions: { fire: "Fire", jump: "Jump" }, axes: { moveX: "Move horizontally" } },
    getGamepads: () => pads,
    capturePollMs: 60,
  });

describe("mounting", () => {
  it("appends one owned root and leaves the host children alone", () => {
    const element = host();
    const inputs = game();
    const panel = mount(element, inputs);
    expect(element.querySelector("#existing")).not.toBeNull();
    expect(element.children).toHaveLength(2);
    expect(panel.root.parentElement).toBe(element);
    expect(panel.root.textContent).toContain("Fire");
    expect(panel.root.textContent).toContain("Move horizontally");

    panel.dispose();
    expect(element.children).toHaveLength(1);
    expect(element.querySelector("#existing")).not.toBeNull();
    expect(inputs.suspended).toBe(false);

    // Mounting again works and does not resurrect the old root.
    const second = mount(element, inputs);
    expect(element.children).toHaveLength(2);
    second.dispose();
  });

  it("falls back to identifiers when a label is missing", () => {
    const element = host();
    const inputs = game();
    const panel = mountBindings(element, { inputs });
    expect(panel.root.textContent).toContain("fire");
    panel.dispose();
  });

  it("inserts labels as text, never as markup", () => {
    const element = host();
    const inputs = game();
    const panel = mountBindings(element, {
      inputs,
      labels: { actions: { fire: "<img src=x onerror=alert(1)>" } },
    });
    expect(panel.root.querySelector("img")).toBeNull();
    expect(panel.root.textContent).toContain("<img src=x onerror=alert(1)>");
    panel.dispose();
  });

  it("keeps two panels on one inputs instance in step", () => {
    const inputs = game();
    const a = mount(host(), inputs);
    const b = mount(host(), inputs);
    inputs.replaceActionBinding("fire", 0, mouseButton(0));
    expect(a.root.textContent).toContain("Left mouse");
    expect(b.root.textContent).toContain("Left mouse");
    // Disposing one leaves the other working and does not leave gameplay suspended.
    a.dispose();
    inputs.replaceActionBinding("fire", 0, key("KeyF"));
    expect(b.root.textContent).toContain("F (physical key)");
    expect(inputs.suspended).toBe(false);
    b.dispose();
  });

  it("shows read-only rows for game-provided virtual sources", () => {
    const inputs = game();
    const panel = mountBindings(host(), {
      inputs,
      virtualSources: [{ label: "Touch", description: "Left half of the screen moves" }],
    });
    expect(panel.root.textContent).toContain("Left half of the screen moves");
    panel.dispose();
  });

  it("uses overridden strings", () => {
    const inputs = game();
    const panel = mountBindings(host(), { inputs, strings: { resetAll: "Tout réinitialiser" } });
    expect(panel.root.textContent).toContain("Tout réinitialiser");
    panel.dispose();
  });
});

describe("capture", () => {
  it("suspends gameplay while capturing and does not bind the click that opened it", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    mouse("mousedown", { button: 0 });
    click(button(panel.root, "Add binding"));
    expect(inputs.suspended).toBe(true);
    // The opening press is still down, so nothing can be captured yet.
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Release the controls you are holding first");
    expect(inputs.getActionBindings("fire")).toHaveLength(1);

    mouse("mouseup", { button: 0 });
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Listening");
    panel.dispose();
    expect(inputs.suspended).toBe(false);
  });

  it("waits for a key held at open time to be released", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    // detail 0 is keyboard activation of the button.
    click(button(panel.root, "Add binding"), 0);
    keyDown("KeyQ");
    vi.advanceTimersByTime(120);
    // Neither the activating key nor the key held during the wait is captured.
    expect(panel.root.textContent).not.toContain("Proposed");
    keyUp("Enter");
    keyUp("Space");
    keyUp("NumpadEnter");
    keyUp("KeyQ");
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Listening");
    panel.dispose();
  });

  it("proposes a key, reports no conflict, and applies it", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    keyDown("KeyR");
    expect(panel.root.textContent).toContain("Proposed: R (physical key)");
    expect(panel.root.textContent).toContain("No conflicts");
    click(button(panel.root, "Apply"));
    expect(inputs.getActionBindings("fire")).toEqual([key("Space"), key("KeyR")]);
    expect(inputs.suspended).toBe(false);
    panel.dispose();
  });

  it("never applies without an explicit choice when a binding conflicts", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    keyDown("KeyW"); // already on Jump
    expect(panel.root.textContent).toContain("is already used by Jump");
    expect(buttons(panel.root, "Apply")).toHaveLength(0);
    expect(buttons(panel.root, "Keep both")).toHaveLength(1);
    expect(buttons(panel.root, "Move binding")).toHaveLength(1);
    // Cancel changes nothing.
    click(button(panel.root, "Cancel"));
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
    expect(inputs.getActionBindings("jump")).toEqual([key("KeyW")]);
    expect(inputs.suspended).toBe(false);
    panel.dispose();
  });

  it("keeps both bindings or moves the binding, as chosen", () => {
    const keep = game();
    const keepPanel = mount(host(), keep);
    openCapture(keepPanel.root, "Add binding");
    keyDown("KeyW");
    click(button(keepPanel.root, "Keep both"));
    expect(keep.getActionBindings("fire")).toEqual([key("Space"), key("KeyW")]);
    expect(keep.getActionBindings("jump")).toEqual([key("KeyW")]);
    keepPanel.dispose();

    const move = game();
    const movePanel = mount(host(), move);
    openCapture(movePanel.root, "Add binding");
    keyDown("KeyW");
    click(button(movePanel.root, "Move binding"));
    expect(move.getActionBindings("fire")).toEqual([key("Space"), key("KeyW")]);
    expect(move.getActionBindings("jump")).toEqual([]);
    // The key half of the axis pair loses it too: it was the same physical control.
    expect(move.getAxisBindings("moveX")).toEqual([{ kind: "keyAxis", negative: "KeyA", positive: "KeyD" }]);
    movePanel.dispose();
  });

  it("moves a key pair that collides on both of its keys", () => {
    const inputs = createInputs({
      devices: [],
      actions: { fire: [key("Space")] },
      axes: { moveX: [keyAxis("KeyA", "KeyD")], moveY: [] },
    });
    const panel = mountBindings(host(), {
      inputs,
      labels: { axes: { moveX: "Move X", moveY: "Move Y" } },
      capturePollMs: 60,
    });
    const add = buttons(panel.root, "Add key pair").find((b) =>
      (b.getAttribute("aria-label") ?? "").includes("Move Y"),
    )!;
    mouse("mousedown", { button: 0 });
    click(add);
    mouse("mouseup", { button: 0 });
    vi.advanceTimersByTime(120);
    keyDown("KeyA");
    keyDown("KeyD");

    // The colliding pair is one binding to move, not one per shared key.
    expect(panel.root.querySelectorAll(`.${"irt-input"}__conflicts li`)).toHaveLength(1);
    click(button(panel.root, "Move binding"));
    expect(inputs.getAxisBindings("moveY")).toEqual([{ kind: "keyAxis", negative: "KeyA", positive: "KeyD" }]);
    expect(inputs.getAxisBindings("moveX")).toEqual([]);
    panel.dispose();
  });

  it("cancels the confirm step on Escape", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    keyDown("KeyR");
    expect(panel.root.textContent).toContain("Proposed: R (physical key)");
    keyDown("Escape");
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
    expect(panel.root.textContent).toContain("Nothing changed");
    expect(inputs.suspended).toBe(false);
    panel.dispose();
  });

  it("does not bind the Cancel button own click", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    const cancel = button(panel.root, "Cancel");
    cancel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    click(cancel);
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
    expect(panel.root.textContent).toContain("Nothing changed");
    expect(inputs.suspended).toBe(false);
    panel.dispose();
  });

  it("cancels on Escape but still allows binding Escape from the manual list", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    keyDown("Escape");
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
    expect(panel.root.textContent).toContain("Nothing changed");

    openCapture(panel.root, "Add binding");
    const select = panel.root.querySelector("select") as HTMLSelectElement;
    select.value = "key:Escape";
    click(button(panel.root, "Choose manually"));
    expect(panel.root.textContent).toContain("Proposed: Escape");
    expect(panel.root.textContent).toContain("pointer lock");
    click(button(panel.root, "Apply"));
    expect(inputs.getActionBindings("fire")).toEqual([key("Space"), key("Escape")]);
    panel.dispose();
  });

  it("ignores stick drift and captures a deliberate axis push", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    pads = [neutralPad()];
    openCapture(panel.root, "Add controller axis");
    expect(panel.root.textContent).toContain("Listening");

    pads = [{ ...neutralPad(), axes: [0.3, 0, 0, 0] }];
    vi.advanceTimersByTime(300);
    expect(panel.root.textContent).not.toContain("Proposed");

    pads = [{ ...neutralPad(), axes: [0.85, 0, 0, 0] }];
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Proposed: Left stick X");
    click(button(panel.root, "Apply"));
    expect(inputs.getAxisBindings("moveX")).toContainEqual({ kind: "gamepadAxis", axis: 0 });
    panel.dispose();
  });

  it("captures a controller button while the game loop is never stepped", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    pads = [neutralPad()];
    openCapture(panel.root, "Add binding");
    const pressed = neutralPad();
    (pressed.buttons as { pressed: boolean; value: number }[])[3] = { pressed: true, value: 1 };
    pads = [pressed];
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Proposed: Pad Y / top");
    click(button(panel.root, "Apply"));
    // `inputs.update()` was never called: capture runs on its own loop.
    expect(inputs.getActionBindings("fire")).toContainEqual({ kind: "gamepadButton", button: 3 });
    panel.dispose();
  });

  it("edits one half of a key pair and leaves the other alone", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    const replace = buttons(panel.root, "Replace").find((b) =>
      (b.getAttribute("aria-label") ?? "").includes("Positive key"),
    )!;
    mouse("mousedown", { button: 0 });
    click(replace);
    mouse("mouseup", { button: 0 });
    vi.advanceTimersByTime(120);
    keyDown("KeyL");
    click(button(panel.root, "Apply"));
    expect(inputs.getAxisBindings("moveX")).toEqual([{ kind: "keyAxis", negative: "KeyA", positive: "KeyL" }]);
    panel.dispose();
  });

  it("stops the capture session when the panel is disposed mid-capture", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    openCapture(panel.root, "Add binding");
    panel.dispose();
    expect(inputs.suspended).toBe(false);
    keyDown("KeyR");
    vi.advanceTimersByTime(300);
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);
  });
});

describe("aims", () => {
  const aiming = () =>
    createInputs({
      devices: [],
      actions: { fire: [mouseButton(0)] },
      axes: { moveX: [gamepadAxis(0)] },
      aims: { facing: aim({ stick: "right" }) },
    });
  const mountAiming = (inputs: ReturnType<typeof aiming>) =>
    mountBindings(host(), {
      inputs,
      labels: { aims: { facing: "Facing" } },
      getGamepads: () => pads,
      capturePollMs: 60,
    });
  const labelled = (root: HTMLElement, label: string) => {
    const found = root.querySelector<HTMLElement>(`[aria-label="${label}"]`);
    if (!found) throw new Error(`nothing labelled "${label}"`);
    return found;
  };
  const pointerBox = (root: HTMLElement) => labelled(root, "Facing: Mouse pointer") as HTMLInputElement;

  it("shows one row with the pointer and the stick", () => {
    const inputs = aiming();
    const panel = mountAiming(inputs);
    const rows = [...panel.root.querySelectorAll(".irt-input__entry")].filter(
      (row) => row.querySelector(".irt-input__name")?.textContent === "Facing",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Mouse pointer");
    expect(rows[0]!.textContent).toContain("Right stick");
    expect(pointerBox(panel.root).checked).toBe(true);
    expect(pointerBox(panel.root).closest("label")?.textContent).toBe("Mouse pointer");
    labelled(panel.root, "Replace: Facing: Right stick");
    labelled(panel.root, "Remove: Facing: Right stick");
    panel.dispose();
  });

  it("keeps focus on the pointer checkbox and announces the change", () => {
    const inputs = aiming();
    const panel = mountAiming(inputs);
    const before = pointerBox(panel.root);
    before.focus();
    before.checked = false;
    before.dispatchEvent(new Event("change"));
    expect(inputs.getAimBinding("facing")).toEqual(aim({ pointer: false, stick: "right" }));
    const after = pointerBox(panel.root);
    expect(after).not.toBe(before);
    expect(document.activeElement).toBe(after);
    expect(panel.root.querySelector('[aria-live="polite"]')?.textContent).toBe(
      "Facing no longer aims with the mouse pointer.",
    );
    // With the pointer off, the stick is the only source and cannot be removed.
    expect(buttons(panel.root, "Remove").some((b) => b.getAttribute("aria-label")?.includes("Facing"))).toBe(false);
    panel.dispose();
  });

  it("rebinds the stick by pushing it and names only the stick", () => {
    const inputs = aiming();
    const panel = mountAiming(inputs);
    pads = [neutralPad()];
    mouse("mousedown", { button: 0 });
    click(labelled(panel.root, "Replace: Facing: Right stick"));
    mouse("mouseup", { button: 0 });
    vi.advanceTimersByTime(120);
    const options = [...panel.root.querySelectorAll("option")].map((o) => o.textContent);
    expect(options).toEqual(["Left stick", "Right stick"]);

    // The left stick's y names the whole left stick, which the moveX axis already uses.
    pads = [{ ...neutralPad(), axes: [0, -0.9, 0, 0] }];
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Proposed: Left stick.");
    expect(panel.root.textContent).toContain("Left stick X is already used by moveX");
    click(button(panel.root, "Move binding"));
    expect(inputs.getAimBinding("facing")).toEqual(aim({ stick: "left" }));
    expect(inputs.getAxisBindings("moveX")).toEqual([]);
    expect(panel.root.textContent).toContain("Left stick bound to Facing.");
    panel.dispose();
  });

  it("moves a stick off an aim without dropping the aim's pointer", () => {
    const inputs = aiming();
    const panel = mountAiming(inputs);
    pads = [neutralPad()];
    openCapture(panel.root, "Add controller axis");
    pads = [{ ...neutralPad(), axes: [0, 0, 0.9, 0] }];
    vi.advanceTimersByTime(120);
    expect(panel.root.textContent).toContain("Right stick is already used by Facing.");
    click(button(panel.root, "Move binding"));
    expect(inputs.getAimBinding("facing")).toEqual(aim());
    expect(panel.root.textContent).toContain("Stick: Not bound");
    panel.dispose();
  });

  it("removes the stick, offers Add for it, and resets the aim", () => {
    const inputs = aiming();
    const panel = mountAiming(inputs);
    click(labelled(panel.root, "Remove: Facing: Right stick"));
    expect(inputs.getAimBinding("facing")).toEqual(aim());
    expect(panel.root.textContent).not.toContain("Replace: Not bound");
    // The pointer is now the only source, so it cannot be turned off.
    expect(pointerBox(panel.root).disabled).toBe(true);

    mouse("mousedown", { button: 0 });
    click(labelled(panel.root, "Add binding: Facing: Stick"));
    mouse("mouseup", { button: 0 });
    vi.advanceTimersByTime(120);
    const select = panel.root.querySelector("select") as HTMLSelectElement;
    select.value = "axis:2";
    click(button(panel.root, "Choose manually"));
    click(button(panel.root, "Apply"));
    expect(inputs.getAimBinding("facing")).toEqual(aim({ stick: "right" }));

    inputs.replaceAimBinding("facing", aim({ stick: "left" }));
    click(labelled(panel.root, "Reset: Facing"));
    expect(inputs.getAimBinding("facing")).toEqual(aim({ stick: "right" }));
    panel.dispose();
  });

  it("wraps checkboxes in their labels instead of giving them ids", () => {
    const inputs = aiming();
    const a = mountAiming(inputs);
    const b = mountAiming(inputs);
    expect(document.querySelectorAll(".irt-input [id]")).toHaveLength(0);
    const invert = a.root.querySelector<HTMLInputElement>('input[type="checkbox"]:not([aria-label*="Mouse"])')!;
    expect(invert.closest("label")?.textContent).toBe("Invert");
    a.dispose();
    b.dispose();
  });
});

describe("editing without capture", () => {
  it("removes a binding and resets rows", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    const remove = buttons(panel.root, "Remove").find((b) => (b.getAttribute("aria-label") ?? "").includes("Space"))!;
    click(remove);
    expect(inputs.getActionBindings("fire")).toEqual([]);
    expect(panel.root.textContent).toContain("Not bound");

    const reset = buttons(panel.root, "Reset").find((b) => (b.getAttribute("aria-label") ?? "").includes("Fire"))!;
    click(reset);
    expect(inputs.getActionBindings("fire")).toEqual([key("Space")]);

    inputs.addActionBinding("jump", mouseButton(1));
    click(button(panel.root, "Reset all"));
    expect(inputs.getActionBindings("jump")).toEqual([key("KeyW")]);
    panel.dispose();
  });

  it("announces what happened in a live region", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    const live = panel.root.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live.getAttribute("role")).toBe("status");
    click(button(panel.root, "Reset all"));
    expect(live.textContent).toContain("All controls reset");
    panel.dispose();
  });

  it("gives every control an accessible name", () => {
    const inputs = game();
    const panel = mount(host(), inputs);
    for (const control of panel.root.querySelectorAll("button")) {
      const name = control.getAttribute("aria-label") ?? control.textContent ?? "";
      expect(name.trim().length).toBeGreaterThan(0);
    }
    panel.dispose();
  });
});
