import {
  type ActionBinding,
  type AimBinding,
  type AnyBinding,
  type AxisBinding,
  type SourceId,
  actionSources,
  aimSources,
  axisSources,
  bindingSources,
  cloneBinding,
  padAxisSource,
  stickAxes,
  validateActionBinding,
  validateAimBinding,
  validateAxisBinding,
  virtualSource,
} from "./bindings.js";
import { defaultDevices } from "./devices/index.js";

/**
 * Everything a device adapter is allowed to do to the core. Adapters never touch snapshots: they
 * queue ordered transitions, which `update()` drains in arrival order.
 */
export interface DeviceHost {
  press(source: SourceId): void;
  /** Queue a release. `canceled` marks it as involuntary (blur, disconnect, suspension, rebind). */
  release(source: SourceId, canceled?: boolean): void;
  /** Report a raw analog reading for an axis source, before dead zone or inversion. */
  setAxisRaw(source: SourceId, value: number): void;
  /** Cancel-release the given sources. `block` requires them to go neutral before reactivating. */
  cancel(sources: Iterable<SourceId>, block: boolean): void;
  cancelAll(block: boolean): void;
  /** Is this source referenced by any current binding? Adapters use it to scope preventDefault. */
  isBound(source: SourceId): boolean;
  /** Accumulate relative pointer movement. Ignored while suspended. */
  addPointerDelta(x: number, y: number): void;
  /**
   * Give the core a way to measure the pointer, which it calls only when a game reads the pointer
   * or an aim needs it. Optional so hosts written against older versions still type-check.
   */
  trackPointer?(measure: () => PointerReading | undefined): void;
  /** The mouse or pen moved over the page, which counts as using the pointer to aim. */
  pointerMoved?(): void;
  suspended(): boolean;
  /** Gamepad controls referenced by current bindings, so polling stays proportional to bindings. */
  gamepadTargets(): GamepadTargets;
}

/**
 * The pointer in CSS pixels from the target's top-left corner, with the target's size. A measure
 * returns undefined while the pointer is outside the target or locked.
 */
export interface PointerReading {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GamepadTargets {
  buttons: { gamepad: number; button: number; press: number; release: number }[];
  axes: { gamepad: number; axis: number }[];
}

export interface DeviceAdapter {
  /** Called once at the start of every `update()`, and by a capture session's own loop. */
  poll?(): void;
  dispose(): void;
}

export type DeviceFactory = (host: DeviceHost) => DeviceAdapter;

export interface InputsConfig<A extends string, X extends string = never, D extends string = never> {
  /** Named actions and the button bindings that can trigger them. */
  actions: Record<A, ActionBinding[]>;
  /** Named analog axes. Omit for a button-only game. */
  axes?: Record<X, AxisBinding[]>;
  /** Named aims, each a direction from the pointer or a stick. Throws a `TypeError` for an invalid one. */
  aims?: Record<D, AimBinding>;
  /**
   * The point pointer aim is measured from, in CSS pixels from the target's top-left corner, called
   * during an `update()` whose aim comes from the pointer. Defaults to the target's centre.
   */
  aimOrigin?: () => { x: number; y: number };
  /**
   * Element that owns gameplay keyboard and pointer input. Make it focusable; input is read only
   * while it has focus, so typing in the rebinding panel never moves the player.
   */
  target?: HTMLElement | null;
  /** Device adapters. Defaults to keyboard + pointer + gamepad in a browser, none in Node. */
  devices?: DeviceFactory[];
  /** Default press/release thresholds for analog buttons. */
  buttonThreshold?: { press: number; release: number };
  /** Default rescaled dead zone for gamepad axes. */
  deadZone?: number;
  /** Magnitude under which a blocked analog control counts as neutral again. */
  neutralThreshold?: number;
}

export type BindingScope = "action" | "axis" | "aim";

export interface BindingConflict {
  scope: BindingScope;
  /** The action, axis or aim name holding the conflicting binding. */
  name: string;
  /** The binding's index in its list; always 0 for an aim, which has one binding. */
  index: number;
  binding: AnyBinding;
  /** The shared physical source that makes these two bindings collide. */
  source: SourceId;
}

export interface BindingsExport {
  version: 1;
  actions: Record<string, ActionBinding[]>;
  axes: Record<string, AxisBinding[]>;
  /** Present when the game declares aims. */
  aims?: Record<string, AimBinding>;
}

export type ImportResult =
  | {
      ok: true;
      obsoleteActions: string[];
      obsoleteAxes: string[];
      obsoleteAims: string[];
    }
  | { ok: false; errors: string[] };

/** Where the pointer is over the target: `x` and `y` in CSS pixels, `nx` and `ny` from -1 to 1. */
export interface PointerPosition {
  x: number;
  y: number;
  nx: number;
  ny: number;
}

/**
 * An aim's direction, y down as on the screen and the stick. It has length 1 from the pointer and
 * up to 1 from a stick, and is zero when the one used last is at rest or the pointer has left the
 * target. `from` is null until the player has used either, and while suspended.
 */
export interface Aim {
  x: number;
  y: number;
  from: "pointer" | "stick" | null;
}

/** A virtual device: touch buttons, accessibility controls, or a deterministic test rig. */
export interface VirtualSource {
  readonly name: string;
  /** Set a virtual button's state. Goes through the same aggregation as a real key. */
  button(control: string, down: boolean): void;
  /** Set a virtual axis value, clamped to [-1, 1]. */
  axis(control: string, value: number): void;
  /** Cancel-release everything this source holds and detach it. */
  dispose(): void;
}

export interface Inputs<A extends string, X extends string = never, D extends string = never> {
  /** Poll devices, drain queued transitions in order, publish one snapshot. */
  update(): void;
  readonly wasPressed: Readonly<Record<A, boolean>>;
  readonly wasReleased: Readonly<Record<A, boolean>>;
  readonly isDown: Readonly<Record<A, boolean>>;
  /** Set alongside `wasReleased` when the release was involuntary. Guard charge releases with it. */
  readonly wasCanceled: Readonly<Record<A, boolean>>;
  readonly axis: Readonly<Record<X, number>>;
  /** Relative pointer movement accumulated since the previous `update()`. */
  readonly pointerDelta: Readonly<{ x: number; y: number }>;
  /** The pointer over the target, or undefined outside it, while locked, or while suspended. */
  readonly pointer: Readonly<PointerPosition> | undefined;
  readonly aim: Readonly<Record<D, Readonly<Aim>>>;
  readonly actionNames: readonly A[];
  readonly axisNames: readonly X[];
  readonly aimNames: readonly D[];

  /** Suspend gameplay input. Returns an idempotent release; nested suspensions compose. */
  suspend(): () => void;
  readonly suspended: boolean;

  getActionBindings(action: A): readonly ActionBinding[];
  getAxisBindings(axis: X): readonly AxisBinding[];
  addActionBinding(action: A, binding: ActionBinding): void;
  replaceActionBinding(action: A, index: number, binding: ActionBinding): void;
  removeActionBinding(action: A, index: number): void;
  addAxisBinding(axis: X, binding: AxisBinding): void;
  replaceAxisBinding(axis: X, index: number, binding: AxisBinding): void;
  removeAxisBinding(axis: X, index: number): void;
  getAimBinding(aim: D): AimBinding;
  /** Throws a `TypeError` for an invalid binding. */
  replaceAimBinding(aim: D, binding: AimBinding): void;
  resetAction(action: A): void;
  resetAxis(axis: X): void;
  resetAim(aim: D): void;
  resetAll(): void;

  /**
   * Bindings that share a physical source with `binding`, one entry per conflicting binding. The
   * panel and the core call this same detector, so what the panel shows is what the core would do.
   */
  findConflicts(
    binding: AnyBinding,
    exclude?: { scope: BindingScope; name: string; index?: number },
  ): BindingConflict[];

  /** Called after any binding change. */
  onChange(listener: () => void): () => void;

  exportBindings(): BindingsExport;
  importBindings(data: unknown): ImportResult;

  createSource(name?: string): VirtualSource;

  dispose(): void;
}

type Transition = { source: SourceId; down: boolean; canceled: boolean };

const DEFAULT_THRESHOLD = { press: 0.5, release: 0.35 };
const DEFAULT_DEAD_ZONE = 0.15;
const DEFAULT_NEUTRAL = 0.2;

const clamp = (v: number) => (v > 1 ? 1 : v < -1 ? -1 : v);
type Vector = { x: number; y: number };
const RESTING_AIM: Aim = Object.freeze({ x: 0, y: 0, from: null });
/** How far a stick past its dead zone must move between updates to count as used again. */
const STICK_MOVED = 0.05;

export function createInputs<A extends string, X extends string = never, D extends string = never>(
  config: InputsConfig<A, X, D>,
): Inputs<A, X, D> {
  const actionNames = Object.keys(config.actions) as A[];
  const axisNames = Object.keys(config.axes ?? {}) as X[];
  const aimNames = Object.keys(config.aims ?? {}) as D[];
  const threshold = config.buttonThreshold ?? DEFAULT_THRESHOLD;
  const deadZone = config.deadZone ?? DEFAULT_DEAD_ZONE;
  const neutral = config.neutralThreshold ?? DEFAULT_NEUTRAL;

  const defaultActions = new Map<A, ActionBinding[]>(actionNames.map((n) => [n, config.actions[n].map(cloneBinding)]));
  const defaultAxes = new Map<X, AxisBinding[]>(
    axisNames.map((n) => [n, (config.axes as Record<X, AxisBinding[]>)[n].map(cloneBinding)]),
  );
  const liveActions = new Map<A, ActionBinding[]>(actionNames.map((n) => [n, config.actions[n].map(cloneBinding)]));
  const liveAxes = new Map<X, AxisBinding[]>(
    axisNames.map((n) => [n, (config.axes as Record<X, AxisBinding[]>)[n].map(cloneBinding)]),
  );
  for (const name of aimNames) requireValidAim(name, (config.aims as Record<D, unknown>)[name]);
  const defaultAims = new Map<D, AimBinding>(
    aimNames.map((n) => [n, cloneBinding((config.aims as Record<D, AimBinding>)[n])]),
  );
  const liveAims = new Map<D, AimBinding>(
    aimNames.map((n) => [n, cloneBinding((config.aims as Record<D, AimBinding>)[n])]),
  );
  const aimFrom = new Map<D, "pointer" | "stick">();
  /** Each aim's raw stick reading at the previous update, null inside the dead zone. */
  const lastStick = new Map<D, { x: number; y: number } | null>();
  /** Aim sticks, by their joined sources, that must come back inside the neutral radius. */
  const blockedSticks = new Set<string>();

  /** Sources the device says are physically held. */
  const physical = new Set<SourceId>();
  /** Sources that count toward an action. A blocked source is physical but not logical. */
  const logical = new Set<SourceId>();
  /** Sources that must return to neutral before they can activate again. */
  const blocked = new Set<SourceId>();
  /** Raw analog readings, before dead zone and inversion. */
  const axisRaw = new Map<SourceId, number>();

  const queue: Transition[] = [];
  let suspensions = 0;
  let disposed = false;
  let bindingsDirty = false;
  let pointerX = 0;
  let pointerY = 0;
  let measurePointer: (() => PointerReading | undefined) | undefined;
  let pointerMovedSinceUpdate = false;
  /** This update's pointer reading, measured on first use; null until then. */
  let pointerReading: PointerReading | undefined | null = null;
  let suspendedAtUpdate = false;

  let sourceToActions = new Map<SourceId, Set<A>>();
  let boundSources = new Set<SourceId>();

  function reindex() {
    sourceToActions = new Map();
    boundSources = new Set();
    for (const [name, bindings] of liveActions) {
      for (const binding of bindings) {
        for (const source of actionSources(binding)) {
          boundSources.add(source);
          let set = sourceToActions.get(source);
          if (!set) sourceToActions.set(source, (set = new Set()));
          set.add(name);
        }
      }
    }
    for (const bindings of liveAxes.values()) {
      for (const binding of bindings) for (const s of axisSources(binding)) boundSources.add(s);
    }
    for (const binding of liveAims.values()) for (const s of aimSources(binding)) boundSources.add(s);
  }
  reindex();

  const blankActions = () => Object.fromEntries(actionNames.map((n) => [n, false])) as Record<A, boolean>;
  const blankAxes = () => Object.fromEntries(axisNames.map((n) => [n, 0])) as Record<X, number>;

  const aggregate = blankActions();
  let snapPressed: Record<A, boolean> = Object.freeze(blankActions());
  let snapReleased: Record<A, boolean> = Object.freeze(blankActions());
  let snapCanceled: Record<A, boolean> = Object.freeze(blankActions());
  let snapDown: Record<A, boolean> = Object.freeze(blankActions());
  let snapAxis: Record<X, number> = Object.freeze(blankAxes());
  let snapPointer: { x: number; y: number } = Object.freeze({ x: 0, y: 0 });
  let snapPointerAt: PointerPosition | undefined | null = null;
  const restingAims = () => Object.freeze(Object.fromEntries(aimNames.map((n) => [n, RESTING_AIM])) as Record<D, Aim>);
  let snapAim: Record<D, Aim> = restingAims();

  const listeners = new Set<() => void>();
  const emitChange = () => {
    for (const l of [...listeners]) l();
  };

  function enqueue(source: SourceId, down: boolean, canceled: boolean) {
    queue.push({ source, down, canceled });
  }

  function cancelSources(sourceList: Iterable<SourceId>, block: boolean) {
    const sources = new Set(sourceList);
    // Before the loop below zeroes them: a stick blocks on its radius, as its dead zone is round.
    for (const binding of liveAims.values()) {
      const ids = aimSources(binding);
      if (!ids.some((id) => sources.has(id))) continue;
      const key = ids.join();
      const radius = Math.hypot(axisRaw.get(ids[0]!) ?? 0, axisRaw.get(ids[1]!) ?? 0);
      if (block && radius > neutral) blockedSticks.add(key);
      if (!block) blockedSticks.delete(key);
    }
    for (const source of sources) {
      if (logical.has(source)) enqueue(source, false, true);
      if (block && physical.has(source)) blocked.add(source);
      if (!block) {
        physical.delete(source);
        blocked.delete(source);
      }
      const raw = axisRaw.get(source);
      if (block && raw !== undefined && Math.abs(raw) > neutral) blocked.add(source);
      if (!block && raw !== undefined) axisRaw.set(source, 0);
    }
    pointerX = 0;
    pointerY = 0;
  }

  const host: DeviceHost = {
    press(source) {
      physical.add(source);
      if (suspensions > 0 || blocked.has(source)) {
        blocked.add(source);
        return;
      }
      if (logical.has(source)) return;
      enqueue(source, true, false);
    },
    release(source, canceled = false) {
      physical.delete(source);
      blocked.delete(source);
      enqueue(source, false, canceled);
    },
    setAxisRaw(source, value) {
      const v = clamp(value);
      axisRaw.set(source, v);
      if (blocked.has(source) && Math.abs(v) <= neutral) blocked.delete(source);
    },
    cancel: cancelSources,
    cancelAll(block) {
      cancelSources(new Set([...physical, ...logical, ...axisRaw.keys()]), block);
    },
    isBound: (source) => boundSources.has(source),
    addPointerDelta(x, y) {
      if (suspensions > 0) return;
      pointerX += x;
      pointerY += y;
    },
    trackPointer(measure) {
      measurePointer = measure;
    },
    pointerMoved() {
      if (suspensions > 0) return;
      pointerMovedSinceUpdate = true;
    },
    suspended: () => suspensions > 0,
    gamepadTargets() {
      const targets: GamepadTargets = { buttons: [], axes: [] };
      for (const bindings of liveActions.values()) {
        for (const b of bindings) {
          if (b.kind !== "gamepadButton") continue;
          targets.buttons.push({
            gamepad: b.gamepad ?? 0,
            button: b.button,
            press: b.press ?? threshold.press,
            release: b.release ?? threshold.release,
          });
        }
      }
      for (const bindings of liveAxes.values()) {
        for (const b of bindings) {
          if (b.kind !== "gamepadAxis") continue;
          targets.axes.push({ gamepad: b.gamepad ?? 0, axis: b.axis });
        }
      }
      for (const b of liveAims.values()) {
        if (b.stick === undefined) continue;
        for (const axis of stickAxes(b.stick)) targets.axes.push({ gamepad: b.gamepad ?? 0, axis });
      }
      return targets;
    },
  };

  const adapters: DeviceAdapter[] = (config.devices ?? defaultDevices(config.target)).map((factory) => factory(host));

  function axisBindingValue(binding: AxisBinding): number {
    switch (binding.kind) {
      case "keyAxis": {
        const neg = logical.has(`key:${binding.negative}`) ? 1 : 0;
        const pos = logical.has(`key:${binding.positive}`) ? 1 : 0;
        return pos - neg;
      }
      case "gamepadAxis": {
        const source = padAxisSource(binding.gamepad ?? 0, binding.axis);
        if (blocked.has(source)) return 0;
        const raw = axisRaw.get(source) ?? 0;
        const dz = binding.deadZone ?? deadZone;
        const magnitude = Math.abs(raw);
        if (magnitude <= dz) return 0;
        const rescaled = ((magnitude - dz) / (1 - dz)) * Math.sign(raw);
        return clamp(binding.invert ? -rescaled : rescaled);
      }
      case "virtualAxis": {
        const source = virtualSource(binding.source, binding.control);
        if (blocked.has(source)) return 0;
        return clamp(axisRaw.get(source) ?? 0);
      }
    }
  }

  /** Greatest absolute magnitude wins; ties go to the earlier declaration. */
  function axisValue(name: X): number {
    if (suspensions > 0) return 0;
    let best = 0;
    for (const binding of liveAxes.get(name) ?? []) {
      const value = axisBindingValue(binding);
      if (Math.abs(value) > Math.abs(best)) best = value;
    }
    return clamp(best);
  }

  function readPointer(): PointerReading | undefined {
    if (pointerReading === null) pointerReading = measurePointer?.();
    return pointerReading;
  }

  /** The stick's raw reading and its value after the dead zone, or null inside it or blocked. */
  function stickReading(binding: AimBinding): { raw: Vector; value: Vector } | null {
    const ids = aimSources(binding);
    if (ids.length === 0) return null;
    const raw = { x: axisRaw.get(ids[0]!) ?? 0, y: axisRaw.get(ids[1]!) ?? 0 };
    const magnitude = Math.hypot(raw.x, raw.y);
    const key = ids.join();
    if (blockedSticks.has(key)) {
      if (magnitude > neutral) return null;
      blockedSticks.delete(key);
    }
    const dz = binding.deadZone ?? deadZone;
    if (magnitude <= dz) return null;
    const scale = (Math.min(magnitude, 1) - dz) / (1 - dz) / magnitude;
    return { raw, value: { x: raw.x * scale, y: raw.y * scale } };
  }

  /**
   * A stick counts as used when it leaves its dead zone or moves, so a worn stick resting just past
   * it never locks the mouse out. The pointer counts as used when the mouse moves over the target.
   * Losing the source used last falls back to the other one if it is in use, or to nothing.
   */
  function aimValue(name: D, pointerMoved: boolean): Aim {
    const binding = liveAims.get(name)!;
    const stick = stickReading(binding);
    const previous = lastStick.get(name) ?? null;
    lastStick.set(name, stick && stick.raw);
    const stickUsed =
      stick !== null &&
      (previous === null || Math.hypot(stick.raw.x - previous.x, stick.raw.y - previous.y) > STICK_MOVED);

    let from = aimFrom.get(name) ?? null;
    if (stickUsed) from = "stick";
    else if (pointerMoved && binding.pointer && readPointer()) from = "pointer";
    else if (from === "stick" && binding.stick === undefined) {
      from = binding.pointer && readPointer() ? "pointer" : null;
    }
    else if (from === "pointer" && !binding.pointer) from = stick ? "stick" : null;
    if (from) aimFrom.set(name, from);
    else aimFrom.delete(name);

    if (from === "stick") return { x: stick?.value.x ?? 0, y: stick?.value.y ?? 0, from };
    const at = from === "pointer" ? readPointer() : undefined;
    if (!at) return { x: 0, y: 0, from };
    const origin = config.aimOrigin?.() ?? { x: at.width / 2, y: at.height / 2 };
    const dx = at.x - origin.x;
    const dy = at.y - origin.y;
    const length = Math.hypot(dx, dy);
    return length > 0 ? { x: dx / length, y: dy / length, from } : { x: 0, y: 0, from };
  }

  function update() {
    if (disposed) return;
    for (const adapter of adapters) adapter.poll?.();

    const pressed = blankActions();
    const released = blankActions();
    const canceled = blankActions();

    for (const transition of queue) {
      // A press queued just before a suspension or a binding edit is still in the queue when the
      // source gets blocked. It must not be drained: the control has to go neutral first.
      if (transition.down && blocked.has(transition.source)) continue;
      const affected = sourceToActions.get(transition.source);
      if (transition.down) logical.add(transition.source);
      else logical.delete(transition.source);
      if (!affected) continue;
      for (const name of affected) {
        const now = (liveActions.get(name) ?? []).some((b) => actionSources(b).some((s) => logical.has(s)));
        if (now === aggregate[name]) continue;
        aggregate[name] = now;
        if (now) pressed[name] = true;
        else {
          released[name] = true;
          if (transition.canceled) canceled[name] = true;
        }
      }
    }
    queue.length = 0;

    // A binding edit can strip the last held source off an action without producing a transition
    // the loop above can attribute (the source is no longer indexed under that action). Reconcile
    // so a remapped control can never leave an action stuck down.
    if (bindingsDirty) {
      bindingsDirty = false;
      for (const name of actionNames) {
        const now = (liveActions.get(name) ?? []).some((b) => actionSources(b).some((s) => logical.has(s)));
        if (now === aggregate[name]) continue;
        aggregate[name] = now;
        if (now) pressed[name] = true;
        else {
          released[name] = true;
          canceled[name] = true;
        }
      }
    }

    snapPressed = Object.freeze(pressed);
    snapReleased = Object.freeze(released);
    snapCanceled = Object.freeze(canceled);
    snapDown = Object.freeze({ ...aggregate });
    snapAxis = Object.freeze(Object.fromEntries(axisNames.map((n) => [n, axisValue(n)])) as Record<X, number>);
    snapPointer = Object.freeze({ x: pointerX, y: pointerY });
    pointerX = 0;
    pointerY = 0;

    const pointerMoved = pointerMovedSinceUpdate;
    pointerMovedSinceUpdate = false;
    pointerReading = null;
    snapPointerAt = null;
    suspendedAtUpdate = suspensions > 0;
    if (suspendedAtUpdate) {
      snapAim = restingAims();
      return;
    }
    snapAim = Object.freeze(
      Object.fromEntries(aimNames.map((n) => [n, Object.freeze(aimValue(n, pointerMoved))])) as Record<D, Aim>,
    );
  }

  /**
   * A binding edit cancel-releases whatever the old and new bindings touch, so a held control
   * being remapped cannot leave an action stuck down.
   */
  function afterBindingEdit(touched: SourceId[]) {
    bindingsDirty = true;
    cancelSources(touched, true);
    reindex();
    emitChange();
  }

  function requireAction(action: A) {
    if (!liveActions.has(action)) throw new Error(`Unknown action "${String(action)}"`);
  }
  function requireAxis(axis: X) {
    if (!liveAxes.has(axis)) throw new Error(`Unknown axis "${String(axis)}"`);
  }
  function requireAim(aim: D) {
    if (!liveAims.has(aim)) throw new Error(`Unknown aim "${String(aim)}"`);
  }
  function requireValidAim(aim: D, binding: unknown) {
    if (!validateAimBinding(binding)) throw new TypeError(`Invalid binding for aim "${String(aim)}"`);
  }

  function findConflicts(
    binding: AnyBinding,
    exclude?: { scope: BindingScope; name: string; index?: number },
  ): BindingConflict[] {
    const wanted = new Set(bindingSources(binding));
    const out: BindingConflict[] = [];
    const skip = (scope: BindingScope, name: string, index: number) =>
      exclude !== undefined &&
      exclude.scope === scope &&
      exclude.name === name &&
      (exclude.index === undefined || exclude.index === index);

    for (const [name, bindings] of liveActions) {
      bindings.forEach((existing, index) => {
        if (skip("action", name, index)) return;
        // One entry per conflicting binding, not per shared source: a key pair that collides on
        // both keys is still one binding to keep or move.
        const source = actionSources(existing).find((s) => wanted.has(s));
        if (source !== undefined) out.push({ scope: "action", name, index, binding: existing, source });
      });
    }
    for (const [name, bindings] of liveAxes) {
      bindings.forEach((existing, index) => {
        if (skip("axis", name, index)) return;
        const source = axisSources(existing).find((s) => wanted.has(s));
        if (source !== undefined) out.push({ scope: "axis", name, index, binding: existing, source });
      });
    }
    for (const [name, existing] of liveAims) {
      if (skip("aim", name, 0)) continue;
      const source = aimSources(existing).find((s) => wanted.has(s));
      if (source !== undefined) out.push({ scope: "aim", name, index: 0, binding: existing, source });
    }
    return out;
  }

  let virtualCounter = 0;
  const virtualSources = new Set<VirtualSource>();

  function createSource(name = `source${++virtualCounter}`): VirtualSource {
    const held = new Set<SourceId>();
    const axes = new Set<SourceId>();
    let sourceDisposed = false;
    const source: VirtualSource = {
      name,
      button(control, down) {
        if (sourceDisposed) return;
        const id = virtualSource(name, control);
        if (down) {
          held.add(id);
          host.press(id);
        } else {
          held.delete(id);
          host.release(id);
        }
      },
      axis(control, value) {
        if (sourceDisposed) return;
        const id = virtualSource(name, control);
        axes.add(id);
        host.setAxisRaw(id, value);
      },
      dispose() {
        if (sourceDisposed) return;
        sourceDisposed = true;
        cancelSources([...held, ...axes], false);
        for (const id of axes) axisRaw.delete(id);
        held.clear();
        virtualSources.delete(source);
      },
    };
    virtualSources.add(source);
    return source;
  }

  const inputs: Inputs<A, X, D> = {
    update,
    get wasPressed() {
      return snapPressed;
    },
    get wasReleased() {
      return snapReleased;
    },
    get isDown() {
      return snapDown;
    },
    get wasCanceled() {
      return snapCanceled;
    },
    get axis() {
      return snapAxis;
    },
    get pointerDelta() {
      return snapPointer;
    },
    get pointer() {
      if (suspendedAtUpdate) return undefined;
      if (snapPointerAt === null) {
        const at = readPointer();
        snapPointerAt =
          at &&
          Object.freeze({ x: at.x, y: at.y, nx: (at.x / at.width) * 2 - 1, ny: (at.y / at.height) * 2 - 1 });
      }
      return snapPointerAt;
    },
    get aim() {
      return snapAim;
    },
    actionNames,
    axisNames,
    aimNames,

    suspend() {
      suspensions++;
      host.cancelAll(true);
      let releasedToken = false;
      return () => {
        if (releasedToken) return;
        releasedToken = true;
        suspensions = Math.max(0, suspensions - 1);
      };
    },
    get suspended() {
      return suspensions > 0;
    },

    getActionBindings: (action) => {
      requireAction(action);
      return liveActions.get(action) as ActionBinding[];
    },
    getAxisBindings: (axis) => {
      requireAxis(axis);
      return liveAxes.get(axis) as AxisBinding[];
    },
    addActionBinding(action, binding) {
      requireAction(action);
      liveActions.get(action)!.push(cloneBinding(binding));
      afterBindingEdit(actionSources(binding));
    },
    replaceActionBinding(action, index, binding) {
      requireAction(action);
      const list = liveActions.get(action)!;
      const old = list[index];
      if (!old) throw new Error(`No binding ${index} on action "${String(action)}"`);
      list[index] = cloneBinding(binding);
      afterBindingEdit([...actionSources(old), ...actionSources(binding)]);
    },
    removeActionBinding(action, index) {
      requireAction(action);
      const list = liveActions.get(action)!;
      const old = list[index];
      if (!old) throw new Error(`No binding ${index} on action "${String(action)}"`);
      list.splice(index, 1);
      afterBindingEdit(actionSources(old));
    },
    addAxisBinding(axis, binding) {
      requireAxis(axis);
      liveAxes.get(axis)!.push(cloneBinding(binding));
      afterBindingEdit(axisSources(binding));
    },
    replaceAxisBinding(axis, index, binding) {
      requireAxis(axis);
      const list = liveAxes.get(axis)!;
      const old = list[index];
      if (!old) throw new Error(`No binding ${index} on axis "${String(axis)}"`);
      list[index] = cloneBinding(binding);
      afterBindingEdit([...axisSources(old), ...axisSources(binding)]);
    },
    removeAxisBinding(axis, index) {
      requireAxis(axis);
      const list = liveAxes.get(axis)!;
      const old = list[index];
      if (!old) throw new Error(`No binding ${index} on axis "${String(axis)}"`);
      list.splice(index, 1);
      afterBindingEdit(axisSources(old));
    },
    getAimBinding: (aim) => {
      requireAim(aim);
      return liveAims.get(aim)!;
    },
    replaceAimBinding(aim, binding) {
      requireAim(aim);
      requireValidAim(aim, binding);
      const old = liveAims.get(aim)!;
      liveAims.set(aim, cloneBinding(binding));
      afterBindingEdit([...aimSources(old), ...aimSources(binding)]);
    },
    resetAction(action) {
      requireAction(action);
      const old = liveActions.get(action)!;
      const touched = old.flatMap(actionSources);
      const next = (defaultActions.get(action) ?? []).map(cloneBinding);
      liveActions.set(action, next);
      afterBindingEdit([...touched, ...next.flatMap(actionSources)]);
    },
    resetAxis(axis) {
      requireAxis(axis);
      const old = liveAxes.get(axis)!;
      const touched = old.flatMap(axisSources);
      const next = (defaultAxes.get(axis) ?? []).map(cloneBinding);
      liveAxes.set(axis, next);
      afterBindingEdit([...touched, ...next.flatMap(axisSources)]);
    },
    resetAim(aim) {
      requireAim(aim);
      const old = liveAims.get(aim)!;
      const next = cloneBinding(defaultAims.get(aim)!);
      liveAims.set(aim, next);
      afterBindingEdit([...aimSources(old), ...aimSources(next)]);
    },
    resetAll() {
      const touched: SourceId[] = [];
      for (const [name, list] of liveActions) {
        touched.push(...list.flatMap(actionSources));
        liveActions.set(name, (defaultActions.get(name) ?? []).map(cloneBinding));
      }
      for (const [name, list] of liveAxes) {
        touched.push(...list.flatMap(axisSources));
        liveAxes.set(name, (defaultAxes.get(name) ?? []).map(cloneBinding));
      }
      for (const [name, binding] of liveAims) {
        touched.push(...aimSources(binding));
        liveAims.set(name, cloneBinding(defaultAims.get(name)!));
      }
      afterBindingEdit(touched);
    },

    findConflicts,

    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    exportBindings() {
      const data: BindingsExport = {
        version: 1,
        actions: Object.fromEntries([...liveActions].map(([n, list]) => [n, list.map(cloneBinding)])),
        axes: Object.fromEntries([...liveAxes].map(([n, list]) => [n, list.map(cloneBinding)])),
      };
      if (aimNames.length > 0) {
        data.aims = Object.fromEntries([...liveAims].map(([n, binding]) => [n, cloneBinding(binding)]));
      }
      return data;
    },

    /**
     * Validate everything before mutating anything: a malformed payload leaves the current
     * bindings exactly as they were. Names the file does not mention keep their defaults, and
     * names the game no longer has are reported rather than silently dropped.
     */
    importBindings(data) {
      const errors: string[] = [];
      if (typeof data !== "object" || data === null) return { ok: false, errors: ["not an object"] };
      const payload = data as Record<string, unknown>;
      if (payload.version !== 1) errors.push(`unsupported version ${String(payload.version)}`);

      const actionsIn = (payload.actions ?? {}) as Record<string, unknown>;
      const axesIn = (payload.axes ?? {}) as Record<string, unknown>;
      const aimsIn = (payload.aims ?? {}) as Record<string, unknown>;
      if (typeof actionsIn !== "object" || actionsIn === null) errors.push("actions is not an object");
      if (typeof axesIn !== "object" || axesIn === null) errors.push("axes is not an object");
      if (typeof aimsIn !== "object" || aimsIn === null) errors.push("aims is not an object");
      if (errors.length > 0) return { ok: false, errors };

      const obsoleteActions: string[] = [];
      const obsoleteAxes: string[] = [];
      const obsoleteAims: string[] = [];
      const nextActions = new Map<A, ActionBinding[]>();
      const nextAxes = new Map<X, AxisBinding[]>();
      const nextAims = new Map<D, AimBinding>();

      for (const [name, value] of Object.entries(actionsIn)) {
        if (!liveActions.has(name as A)) {
          obsoleteActions.push(name);
          continue;
        }
        if (!Array.isArray(value)) {
          errors.push(`actions.${name} is not an array`);
          continue;
        }
        for (const [i, entry] of value.entries()) {
          if (!validateActionBinding(entry)) errors.push(`actions.${name}[${i}] is not a binding`);
        }
        nextActions.set(name as A, (value as ActionBinding[]).map(cloneBinding));
      }
      for (const [name, value] of Object.entries(axesIn)) {
        if (!liveAxes.has(name as X)) {
          obsoleteAxes.push(name);
          continue;
        }
        if (!Array.isArray(value)) {
          errors.push(`axes.${name} is not an array`);
          continue;
        }
        for (const [i, entry] of value.entries()) {
          if (!validateAxisBinding(entry)) errors.push(`axes.${name}[${i}] is not a binding`);
        }
        nextAxes.set(name as X, (value as AxisBinding[]).map(cloneBinding));
      }
      for (const [name, value] of Object.entries(aimsIn)) {
        if (!liveAims.has(name as D)) {
          obsoleteAims.push(name);
          continue;
        }
        if (!validateAimBinding(value)) {
          errors.push(`aims.${name} is not an aim binding`);
          continue;
        }
        nextAims.set(name as D, cloneBinding(value));
      }
      if (errors.length > 0) return { ok: false, errors };

      const touched: SourceId[] = [];
      for (const [name, list] of nextActions) {
        touched.push(...(liveActions.get(name) ?? []).flatMap(actionSources));
        touched.push(...list.flatMap(actionSources));
        liveActions.set(name, list);
      }
      for (const [name, list] of nextAxes) {
        touched.push(...(liveAxes.get(name) ?? []).flatMap(axisSources));
        touched.push(...list.flatMap(axisSources));
        liveAxes.set(name, list);
      }
      for (const [name, binding] of nextAims) {
        touched.push(...aimSources(liveAims.get(name)!), ...aimSources(binding));
        liveAims.set(name, binding);
      }
      afterBindingEdit(touched);
      return { ok: true, obsoleteActions, obsoleteAxes, obsoleteAims };
    },

    createSource,

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const source of [...virtualSources]) source.dispose();
      for (const adapter of adapters) adapter.dispose();
      adapters.length = 0;
      listeners.clear();
      queue.length = 0;
      physical.clear();
      logical.clear();
      blocked.clear();
      axisRaw.clear();
      measurePointer = undefined;
    },
  };

  return inputs;
}
