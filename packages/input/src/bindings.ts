/**
 * Bindings are plain serializable data, never closures: the panel edits them, `exportBindings`
 * writes them, and `importBindings` validates them back. Everything the core needs to aggregate a
 * binding is derivable from the descriptor alone.
 */

/** A key identified by its physical `KeyboardEvent.code`, so layout does not move the control. */
export type KeyBinding = { kind: "key"; code: string };
/** A mouse button by `MouseEvent.button` (0 = primary). */
export type MouseButtonBinding = { kind: "mouseButton"; button: number };
/**
 * A gamepad button by standard-mapping index. Analog buttons (triggers) use the press/release
 * thresholds with hysteresis; digital buttons cross both at once.
 */
export type GamepadButtonBinding = {
  kind: "gamepadButton";
  button: number;
  press?: number;
  release?: number;
  gamepad?: number;
};
/** A button on a virtual source created with `inputs.createSource()` (touch, accessibility, tests). */
export type VirtualButtonBinding = { kind: "virtualButton"; source: string; control: string };

export type ActionBinding = KeyBinding | MouseButtonBinding | GamepadButtonBinding | VirtualButtonBinding;

/** Two keys forming one axis: `negative` drives -1, `positive` drives +1. */
export type KeyAxisBinding = { kind: "keyAxis"; negative: string; positive: string };
/** A gamepad stick axis by standard-mapping index, with optional inversion and dead zone. */
export type GamepadAxisBinding = {
  kind: "gamepadAxis";
  axis: number;
  invert?: boolean;
  deadZone?: number;
  gamepad?: number;
};
/** An axis on a virtual source created with `inputs.createSource()`. */
export type VirtualAxisBinding = { kind: "virtualAxis"; source: string; control: string };

export type AxisBinding = KeyAxisBinding | GamepadAxisBinding | VirtualAxisBinding;

/**
 * A direction from the pointer, relative to the aim origin, or from a standard-mapping stick,
 * whichever the player used last. It has at least one of the two; the dead zone is radial.
 */
export type AimBinding = {
  kind: "aim";
  pointer: boolean;
  stick?: "left" | "right";
  deadZone?: number;
  gamepad?: number;
};

export type AnyBinding = ActionBinding | AxisBinding | AimBinding;

export const key = (code: string): KeyBinding => ({ kind: "key", code });

export const mouseButton = (button: number): MouseButtonBinding => ({
  kind: "mouseButton",
  button,
});

export const gamepadButton = (
  button: number,
  options: { press?: number; release?: number; gamepad?: number } = {},
): GamepadButtonBinding => ({ kind: "gamepadButton", button, ...options });

export const virtualButton = (source: string, control: string): VirtualButtonBinding => ({
  kind: "virtualButton",
  source,
  control,
});

export const keyAxis = (negative: string, positive: string): KeyAxisBinding => ({
  kind: "keyAxis",
  negative,
  positive,
});

export const gamepadAxis = (
  axis: number,
  options: { invert?: boolean; deadZone?: number; gamepad?: number } = {},
): GamepadAxisBinding => ({ kind: "gamepadAxis", axis, ...options });

export const virtualAxis = (source: string, control: string): VirtualAxisBinding => ({
  kind: "virtualAxis",
  source,
  control,
});

/** Throws a `TypeError` for an aim with neither source, or a dead zone outside 0 to 1. */
export function aim(
  options: { pointer?: boolean; stick?: "left" | "right"; deadZone?: number; gamepad?: number } = {},
): AimBinding {
  const binding: AimBinding = { kind: "aim", pointer: options.pointer ?? true };
  if (options.stick !== undefined) binding.stick = options.stick;
  if (options.deadZone !== undefined) binding.deadZone = options.deadZone;
  if (options.gamepad !== undefined) binding.gamepad = options.gamepad;
  if (!validateAimBinding(binding)) throw new TypeError(`invalid aim binding ${JSON.stringify(binding)}`);
  return binding;
}

/**
 * Stable identity for one physical control. Aggregation is by source, not by binding, so two
 * bindings on the same key cannot double-count and a second source pressed while the first is
 * held produces no new press.
 */
export type SourceId = string;

export const keySource = (code: string): SourceId => `key:${code}`;
export const mouseSource = (button: number): SourceId => `mouse:${button}`;
export const padButtonSource = (gamepad: number, button: number): SourceId => `pad${gamepad}:b${button}`;
export const padAxisSource = (gamepad: number, axis: number): SourceId => `pad${gamepad}:a${axis}`;
export const virtualSource = (source: string, control: string): SourceId => `virtual:${source}:${control}`;

/** Every source a button binding can hold down. */
export function actionSources(binding: ActionBinding): SourceId[] {
  switch (binding.kind) {
    case "key":
      return [keySource(binding.code)];
    case "mouseButton":
      return [mouseSource(binding.button)];
    case "gamepadButton":
      return [padButtonSource(binding.gamepad ?? 0, binding.button)];
    case "virtualButton":
      return [virtualSource(binding.source, binding.control)];
  }
}

/**
 * Every source an axis binding reads. A key-axis pair reads two button sources, which is why a
 * plain key binding can conflict with one side of a key axis.
 */
export function axisSources(binding: AxisBinding): SourceId[] {
  switch (binding.kind) {
    case "keyAxis":
      return [keySource(binding.negative), keySource(binding.positive)];
    case "gamepadAxis":
      return [padAxisSource(binding.gamepad ?? 0, binding.axis)];
    case "virtualAxis":
      return [virtualSource(binding.source, binding.control)];
  }
}

/** A standard-mapping stick's x and y axis indexes. */
export const stickAxes = (stick: "left" | "right"): [number, number] => (stick === "left" ? [0, 1] : [2, 3]);

/** The stick's two axis sources. The pointer is no source: nothing else can bind it. */
export function aimSources(binding: AimBinding): SourceId[] {
  if (binding.stick === undefined) return [];
  const gamepad = binding.gamepad ?? 0;
  return stickAxes(binding.stick).map((axis) => padAxisSource(gamepad, axis));
}

export function bindingSources(binding: AnyBinding): SourceId[] {
  if (binding.kind === "aim") return aimSources(binding);
  return isAxisBinding(binding) ? axisSources(binding) : actionSources(binding);
}

export function isAxisBinding(binding: AnyBinding): binding is AxisBinding {
  return binding.kind === "keyAxis" || binding.kind === "gamepadAxis" || binding.kind === "virtualAxis";
}

const NAMED_KEYS: Record<string, string> = {
  Space: "Space",
  Escape: "Escape",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  ArrowUp: "Up arrow",
  ArrowDown: "Down arrow",
  ArrowLeft: "Left arrow",
  ArrowRight: "Right arrow",
  ShiftLeft: "Left shift",
  ShiftRight: "Right shift",
  ControlLeft: "Left control",
  ControlRight: "Right control",
  AltLeft: "Left alt",
  AltRight: "Right alt",
  MetaLeft: "Left meta",
  MetaRight: "Right meta",
};

/**
 * A readable name for a physical key code. Codes describe positions on a US layout, so the label
 * says "(physical key)" rather than pretending to know what is printed on the reader's keycap.
 */
export function keyLabel(code: string): string {
  const named = NAMED_KEYS[code];
  if (named) return named;
  if (/^Key[A-Z]$/.test(code)) return `${code.slice(3)} (physical key)`;
  if (/^Digit[0-9]$/.test(code)) return `${code.slice(5)} (physical key)`;
  if (/^Numpad/.test(code)) return `Numpad ${code.slice(6)}`;
  if (/^F[0-9]{1,2}$/.test(code)) return code;
  return `${code} (physical key)`;
}

const MOUSE_LABELS = ["Left mouse", "Middle mouse", "Right mouse", "Mouse 4", "Mouse 5"];

/** Standard-mapping button names. Nonstandard pads get a generic numeric label instead. */
const PAD_BUTTONS = [
  "Pad A / bottom",
  "Pad B / right",
  "Pad X / left",
  "Pad Y / top",
  "Left bumper",
  "Right bumper",
  "Left trigger",
  "Right trigger",
  "Pad select",
  "Pad start",
  "Left stick press",
  "Right stick press",
  "D-pad up",
  "D-pad down",
  "D-pad left",
  "D-pad right",
];

const PAD_AXES = ["Left stick X", "Left stick Y", "Right stick X", "Right stick Y"];

/** A human label for a binding. Used by the panel and safe to show anywhere. */
export function describeBinding(binding: AnyBinding): string {
  switch (binding.kind) {
    case "key":
      return keyLabel(binding.code);
    case "mouseButton":
      return MOUSE_LABELS[binding.button] ?? `Mouse button ${binding.button}`;
    case "gamepadButton":
      return PAD_BUTTONS[binding.button] ?? `Pad button ${binding.button}`;
    case "virtualButton":
      return `${binding.source}: ${binding.control}`;
    case "keyAxis":
      return `${keyLabel(binding.negative)} / ${keyLabel(binding.positive)}`;
    case "gamepadAxis": {
      const name = PAD_AXES[binding.axis] ?? `Pad axis ${binding.axis}`;
      return binding.invert ? `${name} (inverted)` : name;
    }
    case "virtualAxis":
      return `${binding.source}: ${binding.control}`;
    case "aim": {
      const stick = binding.stick === undefined ? null : binding.stick === "left" ? "Left stick" : "Right stick";
      return [binding.pointer ? "Mouse pointer" : null, stick].filter((p) => p !== null).join(" or ");
    }
  }
}

const RESERVED_KEYS: Record<string, string> = {
  Escape: "Escape is taken by the browser while pointer lock is active and cannot be prevented.",
  Tab: "Tab moves browser focus and cannot be reliably prevented in every context.",
  F5: "F5 reloads the page in most browsers.",
  F11: "F11 toggles browser fullscreen.",
  F12: "F12 opens browser developer tools.",
  ContextMenu: "The context menu key is handled by the operating system.",
  MetaLeft: "The meta/command key is handled by the operating system.",
  MetaRight: "The meta/command key is handled by the operating system.",
};

/**
 * A warning for controls the page cannot reliably keep to itself. It never blocks the binding.
 */
export function reservedWarning(binding: AnyBinding): string | null {
  if (binding.kind === "key") return RESERVED_KEYS[binding.code] ?? null;
  if (binding.kind === "keyAxis") {
    return RESERVED_KEYS[binding.negative] ?? RESERVED_KEYS[binding.positive] ?? null;
  }
  if (binding.kind === "mouseButton" && binding.button === 2) {
    return "The right mouse button opens the context menu unless the page prevents it.";
  }
  return null;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIndex = (v: unknown): v is number => isFiniteNumber(v) && v >= 0 && Number.isInteger(v);
const isCode = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Structural validation for untrusted (imported) descriptors. */
export function validateActionBinding(value: unknown): value is ActionBinding {
  if (typeof value !== "object" || value === null) return false;
  const b = value as Record<string, unknown>;
  switch (b.kind) {
    case "key":
      return isCode(b.code);
    case "mouseButton":
      return isIndex(b.button);
    case "gamepadButton":
      return (
        isIndex(b.button) &&
        (b.press === undefined || isFiniteNumber(b.press)) &&
        (b.release === undefined || isFiniteNumber(b.release)) &&
        (b.gamepad === undefined || isIndex(b.gamepad))
      );
    case "virtualButton":
      return isCode(b.source) && isCode(b.control);
    default:
      return false;
  }
}

export function validateAxisBinding(value: unknown): value is AxisBinding {
  if (typeof value !== "object" || value === null) return false;
  const b = value as Record<string, unknown>;
  switch (b.kind) {
    case "keyAxis":
      return isCode(b.negative) && isCode(b.positive);
    case "gamepadAxis":
      return (
        isIndex(b.axis) &&
        (b.invert === undefined || typeof b.invert === "boolean") &&
        (b.deadZone === undefined || (isFiniteNumber(b.deadZone) && b.deadZone >= 0)) &&
        (b.gamepad === undefined || isIndex(b.gamepad))
      );
    case "virtualAxis":
      return isCode(b.source) && isCode(b.control);
    default:
      return false;
  }
}

export function validateAimBinding(value: unknown): value is AimBinding {
  if (typeof value !== "object" || value === null) return false;
  const b = value as Record<string, unknown>;
  return (
    b.kind === "aim" &&
    typeof b.pointer === "boolean" &&
    (b.stick === undefined || b.stick === "left" || b.stick === "right") &&
    (b.pointer || b.stick !== undefined) &&
    (b.deadZone === undefined || (isFiniteNumber(b.deadZone) && b.deadZone >= 0 && b.deadZone < 1)) &&
    (b.gamepad === undefined || isIndex(b.gamepad))
  );
}

/** Structural equality, used to detect "this exact binding is already here". */
export function sameBinding(a: AnyBinding, b: AnyBinding): boolean {
  return stableString(a) === stableString(b);
}

function stableString(binding: AnyBinding): string {
  const record = binding as unknown as Record<string, unknown>;
  return Object.keys(record)
    .sort()
    .map((k) => `${k}=${String(record[k])}`)
    .join("|");
}

/** Defensive copy, so a caller's default array is never aliased into live state. */
export const cloneBinding = <T extends AnyBinding>(binding: T): T => ({ ...binding });
