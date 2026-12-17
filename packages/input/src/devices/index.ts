import type { DeviceFactory } from "../core.js";
import { type GamepadOptions, gamepadDevice } from "./gamepad.js";
import { type KeyboardOptions, keyboardDevice } from "./keyboard.js";
import { type PointerOptions, pointerDevice } from "./pointer.js";

export { gamepadDevice, keyboardDevice, pointerDevice };
export type { GamepadLike, GamepadOptions } from "./gamepad.js";
export type { KeyboardOptions } from "./keyboard.js";
export type { PointerOptions } from "./pointer.js";

export interface BrowserDeviceOptions extends KeyboardOptions, PointerOptions, GamepadOptions {}

/** Keyboard, pointer and gamepad, scoped to one target element. */
export function browserDevices(options: BrowserDeviceOptions = {}): DeviceFactory[] {
  return [keyboardDevice(options), pointerDevice(options), gamepadDevice(options)];
}

/**
 * What `createInputs` attaches when the caller does not pass `devices`. In Node there is no
 * document, so nothing attaches and the instance is driven entirely by virtual sources.
 */
export function defaultDevices(target?: HTMLElement | null): DeviceFactory[] {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return [];
  return browserDevices(target ? { target } : {});
}
