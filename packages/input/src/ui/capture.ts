import { type ActionBinding, type AnyBinding, gamepadAxis, gamepadButton, key, mouseButton } from "../bindings.js";
import type { GamepadLike } from "../devices/gamepad.js";

export type CaptureMode = "button" | "axis";

export interface CaptureOptions {
  document: Document;
  mode: CaptureMode;
  /** The panel's own root. Clicks on its controls are never captured as bindings. */
  panelRoot: HTMLElement;
  /** The event that opened capture, so it cannot bind itself. */
  openedWith?: Event | undefined;
  getGamepads?: (() => readonly (GamepadLike | null)[]) | undefined;
  /** Called once with the proposed binding. The session stops itself first. */
  onProposal: (binding: AnyBinding) => void;
  onCancel: () => void;
  /** Progress text for the panel's aria-live region. */
  onStatus?: ((text: string) => void) | undefined;
  strings: { waitNeutral: string; ready: string };
  /** Poll interval for the session's private loop, in milliseconds. */
  pollMs?: number;
}

export interface CaptureSession {
  /** True once every control is neutral and a fresh press will be taken. */
  readonly armed: boolean;
  /** Drive one poll tick by hand. The session also runs this on its own timer. */
  poll(): void;
  stop(): void;
}

const AXIS_CAPTURE_THRESHOLD = 0.6;
const NEUTRAL = 0.2;
const PAD_NEUTRAL_BUTTON = 0.35;

/**
 * One capture session. It owns its own listeners and its own polling loop, so a game whose frame
 * loop is paused behind the settings menu can still capture a controller button.
 */
export function startCapture(options: CaptureOptions): CaptureSession {
  const doc = options.document;
  const view = doc.defaultView;
  const heldKeys = new Set<string>();
  const heldMouse = new Set<number>();
  let armed = false;
  let finished = false;

  // Seed with whatever opened capture so the opening press cannot bind itself.
  const opening = options.openedWith as MouseEvent | undefined;
  if (opening && typeof opening.button === "number" && opening.detail > 0) {
    heldMouse.add(opening.button);
  } else if (opening) {
    // Keyboard activation of a button: only these keys can have done it.
    for (const code of ["Enter", "NumpadEnter", "Space"]) heldKeys.add(code);
  }

  const readPads = options.getGamepads ?? gamepadReader();

  function padNeutral(): boolean {
    for (const pad of readPads()) {
      if (!pad || pad.connected === false) continue;
      for (const button of pad.buttons) if ((button?.value ?? 0) > PAD_NEUTRAL_BUTTON) return false;
      for (const value of pad.axes) if (Math.abs(value) > NEUTRAL) return false;
    }
    return true;
  }

  function finish(binding: AnyBinding) {
    if (finished) return;
    stop();
    options.onProposal(binding);
  }

  function cancel() {
    if (finished) return;
    stop();
    options.onCancel();
  }

  /** Pointer events on the panel's own controls belong to the panel, not to the binding. */
  function fromPanelControl(event: Event): boolean {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return false;
    if (!options.panelRoot.contains(target)) return false;
    return target.closest("button, select, input, textarea, a") !== null;
  }

  const onKeyDown = (event: Event) => {
    const e = event as KeyboardEvent;
    if (e.code === "Escape") {
      e.preventDefault();
      cancel();
      return;
    }
    if (!armed) {
      heldKeys.add(e.code);
      return;
    }
    // Axis capture wants a stick. Key pairs are captured one side at a time in button mode.
    if (options.mode !== "button") return;
    e.preventDefault();
    finish(key(e.code));
  };

  const onKeyUp = (event: Event) => {
    heldKeys.delete((event as KeyboardEvent).code);
  };

  const onMouseDown = (event: Event) => {
    const e = event as MouseEvent;
    if (fromPanelControl(e)) return;
    if (!armed) {
      heldMouse.add(e.button);
      return;
    }
    if (options.mode !== "button") return;
    e.preventDefault();
    finish(mouseButton(e.button) as ActionBinding);
  };

  const onMouseUp = (event: Event) => {
    heldMouse.delete((event as MouseEvent).button);
  };

  function poll() {
    if (finished) return;
    if (!armed) {
      if (heldKeys.size === 0 && heldMouse.size === 0 && padNeutral()) {
        armed = true;
        options.onStatus?.(options.strings.ready);
      } else {
        options.onStatus?.(options.strings.waitNeutral);
      }
      return;
    }
    const pads = readPads();
    for (const [index, pad] of pads.entries()) {
      if (!pad || pad.connected === false) continue;
      if (options.mode === "button") {
        for (const [button, state] of pad.buttons.entries()) {
          if ((state?.value ?? 0) >= 0.6) {
            finish(index === 0 ? gamepadButton(button) : gamepadButton(button, { gamepad: index }));
            return;
          }
        }
      } else {
        for (const [axis, value] of pad.axes.entries()) {
          // Deliberate threshold crossing only: resting stick drift never captures.
          if (Math.abs(value) >= AXIS_CAPTURE_THRESHOLD) {
            finish(index === 0 ? gamepadAxis(axis) : gamepadAxis(axis, { gamepad: index }));
            return;
          }
        }
      }
    }
  }

  function stop() {
    if (finished) return;
    finished = true;
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("keyup", onKeyUp, true);
    doc.removeEventListener("mousedown", onMouseDown, true);
    doc.removeEventListener("mouseup", onMouseUp, true);
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("keyup", onKeyUp, true);
  doc.addEventListener("mousedown", onMouseDown, true);
  doc.addEventListener("mouseup", onMouseUp, true);

  let timer: ReturnType<typeof setInterval> | undefined = (view ?? globalThis).setInterval(
    poll,
    options.pollMs ?? 60,
  ) as ReturnType<typeof setInterval>;

  poll();

  return {
    get armed() {
      return armed;
    },
    poll,
    stop,
  };
}

function gamepadReader(): () => readonly (GamepadLike | null)[] {
  const nav = (globalThis as { navigator?: { getGamepads?: () => (GamepadLike | null)[] } }).navigator;
  if (!nav?.getGamepads) return () => [];
  return () => nav.getGamepads!();
}
