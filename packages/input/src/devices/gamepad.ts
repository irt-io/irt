import { padAxisSource, padButtonSource } from "../bindings.js";
import type { DeviceFactory } from "../core.js";

/** Just enough of the Gamepad API to poll, and small enough for tests to implement by hand. */
export interface GamepadLike {
  connected?: boolean;
  mapping?: string;
  buttons: readonly { pressed: boolean; value: number }[];
  axes: readonly number[];
}

export interface GamepadOptions {
  /**
   * Source of gamepad state. Defaults to `navigator.getGamepads()`. Tests pass their own.
   */
  getGamepads?: () => readonly (GamepadLike | null)[];
}

/**
 * Gamepads are polled, not evented: a press and release that both happen between two polls cannot
 * be recovered.
 */
export function gamepadDevice(options: GamepadOptions = {}): DeviceFactory {
  return (host) => {
    const nav = (globalThis as { navigator?: { getGamepads?: () => (GamepadLike | null)[] } }).navigator;
    const read = options.getGamepads ?? (nav?.getGamepads ? () => nav.getGamepads!() : () => [] as never[]);

    const held = new Set<string>();
    const connected = new Set<number>();

    function dropPad(index: number) {
      connected.delete(index);
      const sources = [...held].filter((s) => s.startsWith(`pad${index}:`));
      for (const s of sources) held.delete(s);
      // Sticks go with the device: a pad that vanishes mid-push must not leave an axis pinned.
      for (const t of host.gamepadTargets().axes) {
        if (t.gamepad === index) sources.push(padAxisSource(index, t.axis));
      }
      // Disconnect is a cancellation, and the device must be neutral again before it counts.
      host.cancel(sources, true);
    }

    return {
      poll() {
        const pads = read();
        const targets = host.gamepadTargets();
        const wanted = new Set<number>();
        for (const t of targets.buttons) wanted.add(t.gamepad);
        for (const t of targets.axes) wanted.add(t.gamepad);

        for (const index of wanted) {
          const pad = pads[index];
          const live = !!pad && pad.connected !== false;
          if (!live) {
            if (connected.has(index)) dropPad(index);
            continue;
          }
          connected.add(index);
        }
        for (const index of [...connected]) if (!wanted.has(index)) dropPad(index);

        for (const t of targets.buttons) {
          const pad = pads[t.gamepad];
          if (!pad || pad.connected === false) continue;
          const source = padButtonSource(t.gamepad, t.button);
          const button = pad.buttons[t.button];
          const value = button ? (button.value ?? (button.pressed ? 1 : 0)) : 0;
          // Hysteresis: a trigger resting between the two thresholds keeps its current state.
          if (!held.has(source) && value >= t.press) {
            held.add(source);
            host.press(source);
          } else if (held.has(source) && value <= t.release) {
            held.delete(source);
            host.release(source);
          }
        }

        for (const t of targets.axes) {
          const pad = pads[t.gamepad];
          if (!pad || pad.connected === false) continue;
          host.setAxisRaw(padAxisSource(t.gamepad, t.axis), pad.axes[t.axis] ?? 0);
        }
      },
      dispose() {
        for (const index of [...connected]) dropPad(index);
        held.clear();
      },
    };
  };
}
