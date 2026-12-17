import {
  type ActionBinding,
  type AimBinding,
  type AnyBinding,
  type AxisBinding,
  type KeyAxisBinding,
  aim,
  describeBinding,
  gamepadAxis,
  gamepadButton,
  isAxisBinding,
  key,
  keyAxis,
  keyLabel,
  mouseButton,
  reservedWarning,
} from "../bindings.js";
import type { BindingConflict, Inputs } from "../core.js";
import type { GamepadLike } from "../devices/gamepad.js";
import { type CaptureSession, startCapture } from "./capture.js";
import { type PanelStrings, mergeStrings } from "./strings.js";

export interface VirtualSourceEntry {
  /** Shown as the row label, for example "Touch". */
  label: string;
  /** What the control does, for example "Left half of the screen moves". */
  description: string;
}

export interface BindingsPanelOptions<A extends string, X extends string, D extends string = never> {
  inputs: Inputs<A, X, D>;
  labels?: {
    actions?: Partial<Record<A, string>>;
    axes?: Partial<Record<X, string>>;
    aims?: Partial<Record<D, string>>;
  };
  order?: { actions?: readonly A[]; axes?: readonly X[]; aims?: readonly D[] };
  strings?: Partial<PanelStrings>;
  /** Read-only rows describing on-screen or accessibility controls the game provides. */
  virtualSources?: readonly VirtualSourceEntry[];
  document?: Document;
  getGamepads?: () => readonly (GamepadLike | null)[];
  /** Extra class on the owned root, for a game's own CSS. */
  className?: string;
  /** Poll interval for capture sessions, in milliseconds. */
  capturePollMs?: number;
}

export interface BindingsPanel {
  /** The single element this panel appended to the host. */
  readonly root: HTMLElement;
  /** Remove only this panel's DOM, listeners, subscription and suspension token. */
  dispose(): void;
}

type EditTarget =
  | { scope: "action"; name: string; index: number | null }
  | { scope: "axis"; name: string; index: number | null; part?: "negative" | "positive" }
  | { scope: "aim"; name: string; index: null };

type Pending =
  | { phase: "capture"; target: EditTarget; mode: "button" | "axis"; pairNegative?: string }
  | { phase: "confirm"; target: EditTarget; binding: AnyBinding; conflicts: BindingConflict[] };

const MANUAL_KEYS = [
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyE",
  "KeyQ",
  "KeyR",
  "KeyF",
  "Space",
  "Escape",
  "Enter",
  "Tab",
  "ShiftLeft",
  "ControlLeft",
  "AltLeft",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Digit1",
  "Digit2",
  "Digit3",
];

const CLASS = "irt-input";

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  // Labels are always inserted as text. A game's label string is never parsed as HTML.
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Mount the rebinding panel into a caller-owned element. One owned root is appended; existing
 * children are left alone. The panel has no binding store of its own — it reads and writes the
 * inputs instance, and re-renders from `onChange`, so several panels stay in step.
 */
export function mountBindings<A extends string, X extends string, D extends string = never>(
  host: HTMLElement,
  options: BindingsPanelOptions<A, X, D>,
): BindingsPanel {
  const inputs = options.inputs;
  const doc = options.document ?? host.ownerDocument;
  const strings = mergeStrings(options.strings);
  const root = element(doc, "div", options.className ? `${CLASS} ${options.className}` : CLASS);

  const status = element(doc, "p", `${CLASS}__status`);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const body = element(doc, "div", `${CLASS}__body`);
  const captureArea = element(doc, "div", `${CLASS}__capture-area`);

  const heading = element(doc, "h2", `${CLASS}__heading`, strings.heading);
  const help = element(doc, "p", `${CLASS}__help`, strings.help);
  root.append(heading, help, status, captureArea, body);
  host.append(root);

  let pending: Pending | null = null;
  let session: CaptureSession | null = null;
  let releaseSuspension: (() => void) | null = null;
  let disposed = false;
  /** Rendering replaces every control, so one the player just used is focused again after. */
  let focusAfterRender: string | null = null;

  const say = (text: string) => {
    status.textContent = text;
  };

  const actionLabel = (name: A) => options.labels?.actions?.[name] ?? name;
  const axisLabel = (name: X) => options.labels?.axes?.[name] ?? name;
  const aimLabel = (name: D) => options.labels?.aims?.[name] ?? name;
  const scopeLabel = (scope: EditTarget["scope"], name: string) =>
    scope === "action" ? actionLabel(name as A) : scope === "axis" ? axisLabel(name as X) : aimLabel(name as D);

  const orderedActions = (): A[] => {
    const wanted = options.order?.actions;
    if (!wanted) return [...inputs.actionNames];
    const rest = inputs.actionNames.filter((n) => !wanted.includes(n));
    return [...wanted.filter((n) => inputs.actionNames.includes(n)), ...rest];
  };
  const orderedAxes = (): X[] => {
    const wanted = options.order?.axes;
    if (!wanted) return [...inputs.axisNames];
    const rest = inputs.axisNames.filter((n) => !wanted.includes(n));
    return [...wanted.filter((n) => inputs.axisNames.includes(n)), ...rest];
  };
  const orderedAims = (): D[] => {
    const wanted = options.order?.aims;
    if (!wanted) return [...inputs.aimNames];
    const rest = inputs.aimNames.filter((n) => !wanted.includes(n));
    return [...wanted.filter((n) => inputs.aimNames.includes(n)), ...rest];
  };

  const conflictWhere = (conflict: BindingConflict) => scopeLabel(conflict.scope, conflict.name);
  const stickName = (stick: "left" | "right") => (stick === "left" ? strings.leftStick : strings.rightStick);
  // Only an aim's stick is captured or can collide, so its pointer stays out of these messages.
  const bindingLabel = (binding: AnyBinding) =>
    binding.kind === "aim" && binding.stick !== undefined ? stickName(binding.stick) : describeBinding(binding);
  const conflictLabel = ({ binding }: BindingConflict) => bindingLabel(binding);

  /**
   * The capture session owns Escape while it is listening. Once a proposal is on screen the
   * session has stopped, so the panel takes Escape over for the confirm step.
   */
  const onConfirmEscape = (event: Event) => {
    if ((event as KeyboardEvent).code !== "Escape") return;
    event.preventDefault();
    cancelPending();
  };
  let confirmEscapeBound = false;

  function bindConfirmEscape(bind: boolean) {
    if (bind === confirmEscapeBound) return;
    confirmEscapeBound = bind;
    if (bind) doc.addEventListener("keydown", onConfirmEscape, true);
    else doc.removeEventListener("keydown", onConfirmEscape, true);
  }

  function endCapture() {
    session?.stop();
    session = null;
    bindConfirmEscape(false);
    releaseSuspension?.();
    releaseSuspension = null;
  }

  function cancelPending(announce = true) {
    if (!pending) return;
    pending = null;
    endCapture();
    if (announce) say(strings.canceled);
    render();
  }

  function beginCapture(target: EditTarget, mode: "button" | "axis", openedWith?: Event) {
    // Only one capture session at a time; opening a second replaces the first.
    cancelPending(false);
    pending = { phase: "capture", target, mode };
    releaseSuspension = inputs.suspend();
    say(mode === "button" ? strings.captureButtonPrompt : strings.captureAxisPrompt);
    render();
    session = startCapture({
      document: doc,
      mode,
      panelRoot: root,
      openedWith,
      getGamepads: options.getGamepads,
      onStatus: say,
      strings: { waitNeutral: strings.captureWaitNeutral, ready: strings.captureReady },
      pollMs: options.capturePollMs ?? 60,
      onProposal: (binding) => propose(binding),
      onCancel: () => cancelPending(),
    });
  }

  function continueKeyPair(target: EditTarget, negative: string) {
    cancelPending(false);
    pending = { phase: "capture", target, mode: "button", pairNegative: negative };
    releaseSuspension = inputs.suspend();
    say(`${strings.positiveKey}: ${strings.captureButtonPrompt}`);
    render();
    session = startCapture({
      document: doc,
      mode: "button",
      panelRoot: root,
      getGamepads: options.getGamepads,
      onStatus: say,
      strings: { waitNeutral: strings.captureWaitNeutral, ready: strings.captureReady },
      pollMs: options.capturePollMs ?? 60,
      onProposal: (binding) => propose(binding),
      onCancel: () => cancelPending(),
    });
  }

  /** Turn a captured control into the binding the edited row actually needs. */
  function shapeBinding(target: EditTarget, captured: AnyBinding, pairNegative?: string): AnyBinding | null {
    if (target.scope === "action") return isAxisBinding(captured) ? null : captured;
    if (target.scope === "aim") {
      // Standard-mapping sticks are axes 0 and 1, and 2 and 3: either axis names its stick.
      if (captured.kind !== "gamepadAxis" || captured.axis > 3) return null;
      const current = inputs.getAimBinding(target.name as D);
      return aim({
        pointer: current.pointer,
        stick: captured.axis < 2 ? "left" : "right",
        ...(current.deadZone === undefined ? {} : { deadZone: current.deadZone }),
        ...(captured.gamepad === undefined ? {} : { gamepad: captured.gamepad }),
      });
    }
    if (target.part) {
      if (captured.kind !== "key") return null;
      const current =
        target.index !== null
          ? (inputs.getAxisBindings(target.name as X)[target.index] as KeyAxisBinding | undefined)
          : undefined;
      const base: KeyAxisBinding = current?.kind === "keyAxis" ? current : keyAxis("", "");
      return target.part === "negative" ? keyAxis(captured.code, base.positive) : keyAxis(base.negative, captured.code);
    }
    if (pairNegative !== undefined) {
      if (captured.kind !== "key") return null;
      return keyAxis(pairNegative, captured.code);
    }
    return isAxisBinding(captured) ? captured : null;
  }

  /** An aim must keep a source, so one that loses its stick falls back to the pointer. */
  function withoutStick(binding: AimBinding): AimBinding {
    return aim({ pointer: true, ...(binding.deadZone === undefined ? {} : { deadZone: binding.deadZone }) });
  }

  function propose(captured: AnyBinding) {
    if (!pending || pending.phase !== "capture") return;
    const { target, pairNegative } = pending;

    // A key pair is captured one side at a time; the first key only opens the second capture.
    if (target.scope === "axis" && target.index === null && !target.part && pairNegative === undefined) {
      if (captured.kind === "key") {
        continueKeyPair(target, captured.code);
        return;
      }
    }

    const binding = shapeBinding(target, captured, pairNegative);
    if (!binding) {
      // Wrong kind of control for this row (a pad button offered for a key pair). Keep listening.
      const mode = pending.mode;
      cancelPending(false);
      beginCapture(target, mode);
      return;
    }
    session?.stop();
    session = null;
    const exclude =
      target.index === null
        ? { scope: target.scope, name: target.name }
        : { scope: target.scope, name: target.name, index: target.index };
    pending = {
      phase: "confirm",
      target,
      binding,
      conflicts: inputs.findConflicts(binding, exclude),
    };
    bindConfirmEscape(true);
    say(strings.proposed(bindingLabel(binding)));
    render();
  }

  /** Apply the proposed binding, then optionally take it away from whoever else had it. */
  function applyPending(move: boolean) {
    if (!pending || pending.phase !== "confirm") return;
    const { target, binding } = pending;
    let index: number;
    if (target.scope === "aim") {
      inputs.replaceAimBinding(target.name as D, binding as AimBinding);
      index = 0;
    } else if (target.scope === "action") {
      const b = binding as ActionBinding;
      if (target.index === null) {
        inputs.addActionBinding(target.name as A, b);
        index = inputs.getActionBindings(target.name as A).length - 1;
      } else {
        inputs.replaceActionBinding(target.name as A, target.index, b);
        index = target.index;
      }
    } else {
      const b = binding as AxisBinding;
      if (target.index === null) {
        inputs.addAxisBinding(target.name as X, b);
        index = inputs.getAxisBindings(target.name as X).length - 1;
      } else {
        inputs.replaceAxisBinding(target.name as X, target.index, b);
        index = target.index;
      }
    }

    if (move) {
      // Recomputed after the write, so the indices being removed are the current ones.
      const remaining = inputs.findConflicts(binding, {
        scope: target.scope,
        name: target.name,
        index,
      });
      const byHolder = new Map<string, BindingConflict[]>();
      for (const conflict of remaining) {
        const key = `${conflict.scope}:${conflict.name}`;
        const list = byHolder.get(key) ?? [];
        list.push(conflict);
        byHolder.set(key, list);
      }
      for (const list of byHolder.values()) {
        for (const conflict of list.sort((a, b) => b.index - a.index)) {
          if (conflict.scope === "action") inputs.removeActionBinding(conflict.name as A, conflict.index);
          else if (conflict.scope === "axis") inputs.removeAxisBinding(conflict.name as X, conflict.index);
          // Moving a stick away from an aim keeps the aim's pointer.
          else inputs.replaceAimBinding(conflict.name as D, withoutStick(conflict.binding as AimBinding));
        }
      }
    }

    const where = scopeLabel(target.scope, target.name);
    pending = null;
    endCapture();
    say(strings.applied(bindingLabel(binding), where));
    render();
  }

  function renderCaptureArea() {
    captureArea.replaceChildren();
    if (!pending) return;
    const box = element(doc, "div", `${CLASS}__capture`);
    box.setAttribute("role", "group");

    if (pending.phase === "capture") {
      const mode = pending.mode;
      box.append(
        element(
          doc,
          "p",
          `${CLASS}__prompt`,
          mode === "button" ? strings.captureButtonPrompt : strings.captureAxisPrompt,
        ),
      );

      // Accessible fallback: nothing here requires being able to press the control.
      const manualRow = element(doc, "div", `${CLASS}__row`);
      const select = element(doc, "select", `${CLASS}__select`);
      select.setAttribute("aria-label", strings.manualPrompt);
      const add = (value: string, label: string) => {
        const option = element(doc, "option", undefined, label);
        option.value = value;
        select.append(option);
      };
      if (mode === "button") {
        for (const code of MANUAL_KEYS) add(`key:${code}`, keyLabel(code));
        for (const button of [0, 1, 2]) add(`mouse:${button}`, describeBinding(mouseButton(button)));
        for (let button = 0; button < 16; button++) add(`pad:${button}`, describeBinding(gamepadButton(button)));
      } else if (pending.target.scope === "aim") {
        add("axis:0", strings.leftStick);
        add("axis:2", strings.rightStick);
      } else {
        for (let axis = 0; axis < 4; axis++) add(`axis:${axis}`, describeBinding(gamepadAxis(axis)));
      }
      const manualButton = element(doc, "button", `${CLASS}__button`, strings.chooseManually);
      manualButton.type = "button";
      manualButton.addEventListener("click", () => {
        const [kind, value] = select.value.split(":") as [string, string];
        if (kind === "key") propose(key(value));
        else if (kind === "mouse") propose(mouseButton(Number(value)));
        else if (kind === "pad") propose(gamepadButton(Number(value)));
        else if (kind === "axis") propose(gamepadAxis(Number(value)));
      });
      manualRow.append(select, manualButton);
      box.append(manualRow);
    } else {
      box.append(element(doc, "p", `${CLASS}__prompt`, strings.proposed(bindingLabel(pending.binding))));
      const warning = reservedWarning(pending.binding);
      if (warning) box.append(element(doc, "p", `${CLASS}__warning`, warning));

      const row = element(doc, "div", `${CLASS}__row`);
      if (pending.conflicts.length === 0) {
        box.append(element(doc, "p", `${CLASS}__note`, strings.noConflict));
        const apply = element(doc, "button", `${CLASS}__button ${CLASS}__button--primary`, strings.apply);
        apply.type = "button";
        apply.addEventListener("click", () => applyPending(false));
        row.append(apply);
      } else {
        const list = element(doc, "ul", `${CLASS}__conflicts`);
        for (const conflict of pending.conflicts) {
          list.append(
            element(doc, "li", undefined, strings.conflict(conflictLabel(conflict), conflictWhere(conflict))),
          );
        }
        box.append(list);
        const keepBoth = element(doc, "button", `${CLASS}__button`, strings.keepBoth);
        keepBoth.type = "button";
        keepBoth.addEventListener("click", () => applyPending(false));
        const move = element(doc, "button", `${CLASS}__button ${CLASS}__button--primary`, strings.moveBinding);
        move.type = "button";
        move.addEventListener("click", () => applyPending(true));
        row.append(keepBoth, move);
      }
      box.append(row);
    }

    const cancel = element(doc, "button", `${CLASS}__button ${CLASS}__button--cancel`, strings.cancel);
    cancel.type = "button";
    cancel.addEventListener("click", () => cancelPending());
    box.append(cancel);
    captureArea.append(box);
  }

  function bindingControls(
    target: EditTarget,
    label: string,
    onRemove: (() => void) | null,
    mode: "button" | "axis",
    accessibleLabel = label,
  ): HTMLElement {
    const row = element(doc, "div", `${CLASS}__binding`);
    row.append(element(doc, "span", `${CLASS}__binding-label`, label));
    const replace = element(doc, "button", `${CLASS}__button`, strings.replace);
    replace.type = "button";
    replace.setAttribute("aria-label", `${strings.replace}: ${accessibleLabel}`);
    replace.addEventListener("click", (event) => beginCapture(target, mode, event));
    row.append(replace);
    if (onRemove) {
      const remove = element(doc, "button", `${CLASS}__button`, strings.remove);
      remove.type = "button";
      remove.setAttribute("aria-label", `${strings.remove}: ${accessibleLabel}`);
      remove.addEventListener("click", onRemove);
      row.append(remove);
    }
    return row;
  }

  function renderActions(): HTMLElement {
    const section = element(doc, "section", `${CLASS}__section`);
    section.append(element(doc, "h3", `${CLASS}__subheading`, strings.actionsHeading));
    for (const name of orderedActions()) {
      const bindings = inputs.getActionBindings(name);
      const row = element(doc, "div", `${CLASS}__entry`);
      row.append(element(doc, "div", `${CLASS}__name`, actionLabel(name)));
      const list = element(doc, "div", `${CLASS}__bindings`);
      if (bindings.length === 0) list.append(element(doc, "span", `${CLASS}__empty`, strings.unbound));
      bindings.forEach((binding, index) => {
        list.append(
          bindingControls(
            { scope: "action", name, index },
            describeBinding(binding),
            () => {
              inputs.removeActionBinding(name, index);
              say(strings.removed(describeBinding(binding), actionLabel(name)));
            },
            "button",
          ),
        );
      });
      const actions = element(doc, "div", `${CLASS}__row`);
      const add = element(doc, "button", `${CLASS}__button`, strings.add);
      add.type = "button";
      add.setAttribute("aria-label", `${strings.add}: ${actionLabel(name)}`);
      add.addEventListener("click", (event) => beginCapture({ scope: "action", name, index: null }, "button", event));
      const reset = element(doc, "button", `${CLASS}__button`, strings.reset);
      reset.type = "button";
      reset.setAttribute("aria-label", `${strings.reset}: ${actionLabel(name)}`);
      reset.addEventListener("click", () => {
        inputs.resetAction(name);
        say(strings.didReset(actionLabel(name)));
      });
      actions.append(add, reset);
      row.append(list, actions);
      section.append(row);
    }
    return section;
  }

  function renderAxes(): HTMLElement | null {
    const names = orderedAxes();
    if (names.length === 0) return null;
    const section = element(doc, "section", `${CLASS}__section`);
    section.append(element(doc, "h3", `${CLASS}__subheading`, strings.axesHeading));
    for (const name of names) {
      const bindings = inputs.getAxisBindings(name);
      const row = element(doc, "div", `${CLASS}__entry`);
      row.append(element(doc, "div", `${CLASS}__name`, axisLabel(name)));
      const list = element(doc, "div", `${CLASS}__bindings`);
      if (bindings.length === 0) list.append(element(doc, "span", `${CLASS}__empty`, strings.unbound));

      bindings.forEach((binding, index) => {
        const remove = () => {
          inputs.removeAxisBinding(name, index);
          say(strings.removed(describeBinding(binding), axisLabel(name)));
        };
        if (binding.kind === "keyAxis") {
          // Both halves of a key pair are separately editable.
          list.append(
            bindingControls(
              { scope: "axis", name, index, part: "negative" },
              `${strings.negativeKey}: ${keyLabel(binding.negative)}`,
              null,
              "button",
            ),
            bindingControls(
              { scope: "axis", name, index, part: "positive" },
              `${strings.positiveKey}: ${keyLabel(binding.positive)}`,
              remove,
              "button",
            ),
          );
        } else if (binding.kind === "gamepadAxis") {
          const controls = bindingControls({ scope: "axis", name, index }, describeBinding(binding), remove, "axis");
          const invert = element(doc, "input", `${CLASS}__checkbox`);
          invert.type = "checkbox";
          invert.checked = binding.invert === true;
          invert.addEventListener("change", () => {
            inputs.replaceAxisBinding(
              name,
              index,
              gamepadAxis(binding.axis, {
                invert: invert.checked,
                ...(binding.deadZone === undefined ? {} : { deadZone: binding.deadZone }),
                ...(binding.gamepad === undefined ? {} : { gamepad: binding.gamepad }),
              }),
            );
          });
          controls.append(checkboxLabel(invert, strings.invert));
          list.append(controls);
        } else {
          const readOnly = element(doc, "div", `${CLASS}__binding`);
          readOnly.append(element(doc, "span", `${CLASS}__binding-label`, describeBinding(binding)));
          const removeButton = element(doc, "button", `${CLASS}__button`, strings.remove);
          removeButton.type = "button";
          removeButton.addEventListener("click", remove);
          readOnly.append(removeButton);
          list.append(readOnly);
        }
      });

      const actions = element(doc, "div", `${CLASS}__row`);
      const addPair = element(doc, "button", `${CLASS}__button`, strings.addKeyPair);
      addPair.type = "button";
      addPair.setAttribute("aria-label", `${strings.addKeyPair}: ${axisLabel(name)}`);
      addPair.addEventListener("click", (event) => beginCapture({ scope: "axis", name, index: null }, "button", event));
      const addAxis = element(doc, "button", `${CLASS}__button`, strings.addGamepadAxis);
      addAxis.type = "button";
      addAxis.setAttribute("aria-label", `${strings.addGamepadAxis}: ${axisLabel(name)}`);
      addAxis.addEventListener("click", (event) => beginCapture({ scope: "axis", name, index: null }, "axis", event));
      const reset = element(doc, "button", `${CLASS}__button`, strings.reset);
      reset.type = "button";
      reset.setAttribute("aria-label", `${strings.reset}: ${axisLabel(name)}`);
      reset.addEventListener("click", () => {
        inputs.resetAxis(name);
        say(strings.didReset(axisLabel(name)));
      });
      actions.append(addPair, addAxis, reset);
      row.append(list, actions);
      section.append(row);
    }
    return section;
  }

  /** The label wraps its checkbox, so no id is needed and two panels never share one. */
  function checkboxLabel(box: HTMLInputElement, text: string): HTMLLabelElement {
    const label = element(doc, "label", `${CLASS}__checkbox-label`);
    label.append(box, doc.createTextNode(text));
    return label;
  }

  function renderAims(): HTMLElement | null {
    const names = orderedAims();
    if (names.length === 0) return null;
    const section = element(doc, "section", `${CLASS}__section`);
    section.append(element(doc, "h3", `${CLASS}__subheading`, strings.aimsHeading));
    for (const name of names) {
      const binding = inputs.getAimBinding(name);
      const where = aimLabel(name);
      const row = element(doc, "div", `${CLASS}__entry`);
      row.append(element(doc, "div", `${CLASS}__name`, where));
      const list = element(doc, "div", `${CLASS}__bindings`);

      const pointerRow = element(doc, "div", `${CLASS}__binding`);
      const pointer = element(doc, "input", `${CLASS}__checkbox`);
      pointer.type = "checkbox";
      pointer.checked = binding.pointer;
      pointer.setAttribute("aria-label", `${where}: ${strings.aimPointer}`);
      pointer.dataset.focusKey = `pointer:${name}`;
      // An aim keeps at least one source, so the pointer stays on while there is no stick.
      pointer.disabled = binding.pointer && binding.stick === undefined;
      pointer.addEventListener("change", () => {
        focusAfterRender = `pointer:${name}`;
        inputs.replaceAimBinding(name, { ...binding, pointer: pointer.checked });
        say(pointer.checked ? strings.pointerOn(where) : strings.pointerOff(where));
      });
      pointerRow.append(checkboxLabel(pointer, strings.aimPointer));
      list.append(pointerRow);

      const target: EditTarget = { scope: "aim", name, index: null };
      if (binding.stick === undefined) {
        const stickRow = element(doc, "div", `${CLASS}__binding`);
        stickRow.append(element(doc, "span", `${CLASS}__binding-label`, `${strings.aimStick}: ${strings.unbound}`));
        const add = element(doc, "button", `${CLASS}__button`, strings.add);
        add.type = "button";
        add.setAttribute("aria-label", `${strings.add}: ${where}: ${strings.aimStick}`);
        add.addEventListener("click", (event) => beginCapture(target, "axis", event));
        stickRow.append(add);
        list.append(stickRow);
      } else {
        const stick = stickName(binding.stick);
        const removeStick = binding.pointer
          ? () => {
              inputs.replaceAimBinding(name, withoutStick(binding));
              say(strings.removed(stick, where));
            }
          : null;
        list.append(bindingControls(target, stick, removeStick, "axis", `${where}: ${stick}`));
      }

      const actions = element(doc, "div", `${CLASS}__row`);
      const reset = element(doc, "button", `${CLASS}__button`, strings.reset);
      reset.type = "button";
      reset.setAttribute("aria-label", `${strings.reset}: ${where}`);
      reset.addEventListener("click", () => {
        inputs.resetAim(name);
        say(strings.didReset(where));
      });
      actions.append(reset);
      row.append(list, actions);
      section.append(row);
    }
    return section;
  }

  function renderVirtual(): HTMLElement | null {
    const entries = options.virtualSources;
    if (!entries || entries.length === 0) return null;
    const section = element(doc, "section", `${CLASS}__section`);
    section.append(element(doc, "h3", `${CLASS}__subheading`, strings.virtualHeading));
    for (const entry of entries) {
      const row = element(doc, "div", `${CLASS}__entry`);
      row.append(
        element(doc, "div", `${CLASS}__name`, entry.label),
        element(doc, "div", `${CLASS}__bindings`, entry.description),
      );
      section.append(row);
    }
    return section;
  }

  function render() {
    if (disposed) return;
    renderCaptureArea();
    body.replaceChildren();
    body.append(renderActions());
    const axes = renderAxes();
    if (axes) body.append(axes);
    const aims = renderAims();
    if (aims) body.append(aims);
    const virtual = renderVirtual();
    if (virtual) body.append(virtual);

    const footer = element(doc, "div", `${CLASS}__footer`);
    const resetAll = element(doc, "button", `${CLASS}__button`, strings.resetAll);
    resetAll.type = "button";
    resetAll.addEventListener("click", () => {
      inputs.resetAll();
      say(strings.didResetAll);
    });
    footer.append(resetAll);
    body.append(footer);

    if (focusAfterRender !== null) {
      const key = focusAfterRender;
      focusAfterRender = null;
      Array.from(root.querySelectorAll<HTMLElement>("[data-focus-key]"))
        .find((e) => e.dataset.focusKey === key)
        ?.focus();
    }
  }

  // A second panel on the same inputs re-renders from this subscription, so both stay in step.
  const unsubscribe = inputs.onChange(render);
  render();

  return {
    root,
    dispose() {
      if (disposed) return;
      disposed = true;
      pending = null;
      endCapture();
      unsubscribe();
      root.remove();
    },
  };
}
