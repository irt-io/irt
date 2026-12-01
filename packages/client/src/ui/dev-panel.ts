import { type NetworkConditions, type SimulatedLink, simulatedDial } from "../simulate.js";
import { type Dial, httpBase } from "../transport.js";
import { type AnyClient, type BaseLabels, formatNumber, IrtElement, isRecord, listen } from "./base.js";
import "./drift.js";

declare global {
  interface HTMLElementTagNameMap {
    "irt-dev-panel": DevPanel;
  }
}

/** A control's value, and its default. */
export interface DevControl<T> {
  value: T;
  readonly default: T;
  /** Sets the value back to the default. */
  reset(): void;
  remove(): void;
}

export interface ControlOptions<T> {
  value?: T;
  /** Runs whenever the value changes: by the person, a restore, or setting `value`. */
  onChange?: (value: T) => void;
}

export interface SliderOptions extends ControlOptions<number> {
  min: number;
  max: number;
  /** Defaults to a hundredth of the range. */
  step?: number;
}

export interface NumberOptions extends ControlOptions<number> {
  min?: number;
  max?: number;
  step?: number;
}

export interface TextOptions extends ControlOptions<string> {
  multiline?: boolean;
}

export type Choice<T extends string | number> = T | { value: T; label: string };

export interface ChoiceOptions<T extends string | number> extends ControlOptions<T> {
  options: readonly Choice<T>[];
}

export interface ButtonOptions {
  /** The button's text, with the label as a caption above it; without it the button shows the label. */
  text?: string;
  /**
   * A key that presses the button while the panel is open or closed, as `KeyboardEvent.key`
   * gives it, such as `"1"`; not while a field has focus or with Ctrl, Alt or Meta held.
   */
  key?: string;
  onClick: () => void | Promise<void>;
}

/** What a monitor shows: a number to three decimals, a string or boolean as it is, anything else as JSON. */
export type MonitorRead = () => unknown;

/** A control, button or monitor as `DevPanel.controls()` lists it, for code and agents that drive the panel. */
export interface DevControlInfo {
  /** Its menus' labels and its own, joined by `/`, such as `Camera/Zoom`. */
  key: string;
  kind: "slider" | "number" | "text" | "select" | "radio" | "checkbox" | "button" | "monitor";
  value?: string | number | boolean;
  default?: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: (string | number)[];
  /** A button's text, or a monitor's value as it shows. */
  text?: string;
}

/** How `bind()` picks a control: a slider with `min` and `max`, a select with `options`, a radio group with `radio` too. */
export interface BindOptions {
  label?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: readonly Choice<string | number>[];
  radio?: boolean;
  multiline?: boolean;
}

type Value = string | number | boolean;

interface Entry {
  key: string;
  row: HTMLElement;
  control?: Control;
  menu?: DevMenu;
  button?: { text: string; press: () => void | Promise<void>; hotkey?: string };
  monitor?: { read: MonitorRead; output: HTMLElement; shown: string };
}

/** One of the panel's menus: its own controls, and submenus that replace it while open. */
export class DevMenu {
  /** @internal */
  readonly entries: Entry[] = [];
  /** @internal */
  readonly view: HTMLElement;

  /** @internal */
  constructor(
    private readonly panel: DevPanel,
    readonly label: string,
    readonly parent: DevMenu | undefined,
  ) {
    this.view = element("div", { part: "menu", role: "group", "aria-label": label || "Dev" });
    this.view.hidden = parent !== undefined;
  }

  /** What its controls' keys start with: the labels of the menus down to it, each followed by `/`. */
  get path(): string {
    return this.parent ? `${this.parent.path}${this.label}/` : "";
  }

  slider(label: string, opts: SliderOptions): DevControl<number> {
    const { min, max } = opts;
    if (!(max > min)) throw new RangeError(`slider ${label} needs max above min; got ${min} and ${max}`);
    const step = opts.step ?? (max - min) / 100;
    const input = element("input", { type: "range", min: String(min), max: String(max), step: String(step) });
    const output = element("output", { part: "output" });
    return this.add(label, opts.value ?? min, opts.onChange, {
      input,
      read: () => Number(input.value),
      write: (v) => {
        input.value = String(v);
        output.textContent = formatNumber(v as number, { maximumFractionDigits: decimals(step) });
        input.style.setProperty("--fill", `${(((v as number) - min) / (max - min)) * 100}%`);
      },
      accepts: (v) => typeof v === "number" && v >= min && v <= max,
      row: field(label, input, output),
      info: { kind: "slider", min, max, step },
    });
  }

  number(label: string, opts: NumberOptions = {}): DevControl<number> {
    const { min, max } = opts;
    const input = element("input", { type: "number", step: opts.step === undefined ? "any" : String(opts.step) });
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    const accepts = (v: unknown) => typeof v === "number" && Number.isFinite(v) && (min === undefined || v >= min) && (max === undefined || v <= max);
    return this.add(label, opts.value ?? Math.max(0, min ?? 0), opts.onChange, {
      input,
      read: () => (input.value !== "" && accepts(Number(input.value)) ? Number(input.value) : undefined),
      write: (v) => (input.value = String(v)),
      accepts,
      row: field(label, input),
      info: { kind: "number", min, max, step: opts.step },
    });
  }

  text(label: string, opts: TextOptions = {}): DevControl<string> {
    const input = opts.multiline ? element("textarea", { rows: "3" }) : element("input", { type: "text" });
    return this.add(label, opts.value ?? "", opts.onChange, {
      input,
      read: () => input.value,
      write: (v) => (input.value = v as string),
      accepts: (v) => typeof v === "string",
      row: field(label, input),
      info: { kind: "text" },
    });
  }

  select<T extends string | number>(label: string, opts: ChoiceOptions<T>): DevControl<T> {
    const choices = opts.options.map(choice);
    if (choices.length === 0) throw new RangeError(`select ${label} needs options`);
    const input = element("select", {});
    choices.forEach((c, i) => input.append(element("option", { value: String(i) }, c.label)));
    const index = (v: unknown) => choices.findIndex((c) => c.value === v);
    const trigger = element("span", { part: "select" });
    trigger.append(input);
    trigger.insertAdjacentHTML("beforeend", icon(CHEVRON_DOWN));
    return this.add(label, opts.value ?? choices[0]!.value, opts.onChange, {
      input,
      read: () => choices[Number(input.value)]!.value,
      write: (v) => (input.value = String(index(v))),
      accepts: (v) => index(v) >= 0,
      row: field(label, trigger),
      info: { kind: "select", options: choices.map((c) => c.value) },
    });
  }

  radio<T extends string | number>(label: string, opts: ChoiceOptions<T>): DevControl<T> {
    const choices = opts.options.map(choice);
    if (choices.length === 0) throw new RangeError(`radio ${label} needs options`);
    const name = `radio-${++radios}`;
    const set = element("fieldset", { part: "radios" });
    set.append(element("legend", { part: "label" }, label));
    const inputs = choices.map((c, i) => {
      const input = element("input", { type: "radio", name, value: String(i) });
      const option = element("label", { part: "radio" });
      option.append(input, c.label);
      set.append(option);
      return input;
    });
    const index = (v: unknown) => choices.findIndex((c) => c.value === v);
    return this.add(label, opts.value ?? choices[0]!.value, opts.onChange, {
      input: set,
      read: () => choices[inputs.findIndex((i) => i.checked)]!.value,
      write: (v) => inputs.forEach((input, i) => (input.checked = i === index(v))),
      accepts: (v) => index(v) >= 0,
      row: set,
      info: { kind: "radio", options: choices.map((c) => c.value) },
    });
  }

  checkbox(label: string, opts: ControlOptions<boolean> = {}): DevControl<boolean> {
    const input = element("input", { type: "checkbox" });
    const row = element("label", { part: "check" });
    row.append(input, element("span", { part: "label" }, label));
    return this.add(label, opts.value ?? false, opts.onChange, {
      input,
      read: () => input.checked,
      write: (v) => (input.checked = v as boolean),
      accepts: (v) => typeof v === "boolean",
      row,
      info: { kind: "checkbox" },
    });
  }

  /** A button, with the label as a caption above it when `text` is given, as for each item of a list. */
  button(label: string, opts: ButtonOptions): { remove(): void } {
    const row = opts.text === undefined ? element("div", { part: "button" }) : item(label);
    const button = element("button", { type: "button", part: opts.text === undefined ? "action wide" : "action" }, opts.text ?? label);
    button.addEventListener("click", () => void opts.onClick());
    if (opts.key !== undefined) {
      const kbd = element("kbd", { part: "hotkey", title: `Press ${opts.key} to press it` }, opts.key);
      if (opts.text === undefined) button.append(kbd);
      else row.querySelector('[part~="label"]')!.append(kbd);
    }
    row.append(button);
    const key = this.path + label;
    this.place({ key, row, button: { text: opts.text ?? label, press: opts.onClick, hotkey: opts.key } });
    return { remove: () => this.drop(key) };
  }

  /**
   * A row showing what `read` returns, read again each frame while it shows, for a value to
   * watch while tuning another, such as a player's speed.
   */
  monitor(label: string, read: MonitorRead): { remove(): void } {
    const output = element("output", { part: "reading" });
    const row = element("div", { part: "monitor" });
    row.append(element("span", { part: "label" }, label), output);
    const key = this.path + label;
    const monitor = { read, output, shown: "" };
    this.place({ key, row, monitor });
    this.panel.refreshMonitor(monitor);
    return { remove: () => this.drop(key) };
  }

  /** A submenu, opened by a row of this menu; while it's open nothing else shows but its back button. */
  menu(label: string): DevMenu {
    const key = `${this.path + label}/`;
    const existing = this.entries.find((e) => e.key === key)?.menu;
    if (existing) return existing;
    const menu = new DevMenu(this.panel, label, this);
    const row = element("button", { type: "button", part: "submenu" });
    row.append(element("span", {}, label));
    row.insertAdjacentHTML("beforeend", icon(CHEVRON_RIGHT));
    row.addEventListener("click", () => this.panel.openMenu(menu));
    this.place({ key, row, menu });
    this.panel.addView(menu);
    return menu;
  }

  /**
   * A control for `obj[key]`, which it keeps up to date: a checkbox for a boolean, a slider for a
   * number with `min` and `max`, else a number field, and for a string or number with `options` a
   * select, or a radio group with `radio`, else a text field. Its default is the value `obj[key]`
   * holds now, and its label `key` unless `label` is given.
   */
  bind<O extends object, K extends keyof O & string>(obj: O, key: K, opts: BindOptions = {}): DevControl<O[K]> {
    const value = obj[key] as unknown;
    const label = opts.label ?? key;
    const onChange = (v: unknown) => (obj[key] = v as O[K]);
    let control: DevControl<unknown>;
    if (typeof value === "boolean") control = this.checkbox(label, { value, onChange });
    else if (opts.options && (typeof value === "string" || typeof value === "number")) {
      const choices = { options: opts.options, value, onChange };
      control = opts.radio ? this.radio(label, choices) : this.select(label, choices);
    } else if (typeof value === "number") {
      const { min, max, step } = opts;
      control = min !== undefined && max !== undefined ? this.slider(label, { min, max, step, value, onChange }) : this.number(label, { min, max, step, value, onChange });
    } else if (typeof value === "string") control = this.text(label, { value, multiline: opts.multiline, onChange });
    else throw new TypeError(`bind takes a boolean, number or string; ${key} is ${typeof value}`);
    return control as DevControl<O[K]>;
  }

  /** Removes every control and submenu, as before building a list again. */
  clear(): void {
    for (const e of [...this.entries]) this.drop(e.key);
  }

  private add<T extends Value>(label: string, value: Value, onChange: ((value: T) => void) | undefined, binding: Binding): DevControl<T> {
    const control = new Control(this.panel, this.path + label, value, onChange as ((value: Value) => void) | undefined, binding);
    control.remove = () => this.drop(control.key);
    this.place({ key: control.key, row: binding.row, control });
    return control as unknown as DevControl<T>;
  }

  /** @internal Adds a row, in place of one with the same key, as a page that runs its setup again makes. */
  place(entry: Entry): void {
    entry.row.setAttribute("part", `${entry.row.getAttribute("part") ?? ""} row`.trim());
    const at = this.entries.findIndex((e) => e.key === entry.key);
    if (at >= 0) {
      this.entries[at]!.row.replaceWith(entry.row);
      this.forget(this.entries[at]!);
      this.entries[at] = entry;
    } else {
      this.entries.push(entry);
      this.view.append(entry.row);
    }
    if (entry.control) this.panel.track(entry.control);
  }

  /** @internal */
  drop(key: string): void {
    const at = this.entries.findIndex((e) => e.key === key);
    if (at < 0) return;
    const [entry] = this.entries.splice(at, 1);
    entry!.row.remove();
    this.forget(entry!);
  }

  private forget(entry: Entry): void {
    if (entry.control) this.panel.untrack(entry.control);
    if (entry.menu) {
      entry.menu.clear();
      this.panel.removeView(entry.menu);
    }
  }
}

let radios = 0;

interface Binding {
  input: HTMLElement;
  /** The value the input shows, or undefined while it holds one the control doesn't take. */
  read(): Value | undefined;
  write(value: Value): void;
  accepts(value: unknown): boolean;
  row: HTMLElement;
  info: Pick<DevControlInfo, "kind" | "min" | "max" | "step" | "options">;
}

class Control implements DevControl<Value> {
  #value: Value;
  readonly row: HTMLElement;
  remove = () => {};

  constructor(
    private readonly panel: DevPanel,
    readonly key: string,
    readonly fallback: Value,
    private readonly onChange: ((value: Value) => void) | undefined,
    private readonly binding: Binding,
  ) {
    if (!binding.accepts(fallback)) throw new RangeError(`${key} doesn't take its own value ${JSON.stringify(fallback)}`);
    this.#value = fallback;
    this.row = binding.row;
    binding.write(fallback);
    binding.input.addEventListener("input", () => {
      const v = binding.read();
      if (v !== undefined) this.set(v);
    });
    // A number field left holding what it doesn't take shows the value again.
    binding.input.addEventListener("change", () => binding.write(this.#value));
    // Out of the arrow keys' order: Delete resets the focused control.
    const reset = element("button", { type: "button", part: "reset ghost", tabindex: "-1", title: "Reset to default (Delete)", "aria-label": `Reset ${key} to default` });
    reset.innerHTML = icon(ROTATE_CCW);
    reset.addEventListener("click", (e) => {
      e.preventDefault();
      this.reset();
    });
    const row = binding.row;
    const head = row.querySelector('[part~="field"]') ?? (row.matches('[part~="check"]') ? row : row.querySelector("legend"));
    head!.append(reset);
  }

  info(): DevControlInfo {
    return { key: this.key, ...this.binding.info, value: this.#value, default: this.fallback };
  }

  get default(): Value {
    return this.fallback;
  }

  get value(): Value {
    return this.#value;
  }
  set value(v: Value) {
    if (!this.binding.accepts(v)) throw new RangeError(`${this.key} doesn't take ${JSON.stringify(v)}`);
    this.set(v);
  }

  reset(): void {
    this.set(this.fallback);
  }

  /** Takes a kept value, if it's one this control still takes. */
  restore(v: unknown): void {
    if (this.binding.accepts(v)) this.set(v as Value);
  }

  private set(v: Value): void {
    if (Object.is(v, this.#value)) return;
    this.#value = v;
    this.binding.write(v);
    this.binding.row.toggleAttribute("data-changed", !Object.is(v, this.fallback));
    this.panel.edited(this);
    this.onChange?.(v);
  }
}

/** The values a session edited, by key, as the dev panel keeps them in `localStorage`. */
export interface DevSession {
  /** When the session started, in milliseconds since the epoch. */
  started: number;
  values: Record<string, string | number | boolean>;
}

/** How many sessions before this one the panel keeps the edited values of. */
export const PREVIOUS_SESSIONS = 5;
const STORAGE_KEY = "irt.dev-panel.sessions";

export type NetworkPreset = "off" | "lan" | "good" | "mobile" | "poor" | "custom";

const PRESETS: Record<Exclude<NetworkPreset, "custom">, { label: string; conditions: Required<Omit<NetworkConditions, "upShare">> }> = {
  off: { label: "Off", conditions: { rttMs: 0, jitterMs: 0, loss: 0 } },
  lan: { label: "LAN", conditions: { rttMs: 10, jitterMs: 2, loss: 0 } },
  good: { label: "Good broadband", conditions: { rttMs: 50, jitterMs: 10, loss: 0.005 } },
  mobile: { label: "Mobile", conditions: { rttMs: 150, jitterMs: 40, loss: 0.02 } },
  poor: { label: "Poor wifi", conditions: { rttMs: 300, jitterMs: 120, loss: 0.08 } },
};

const LOGO = `<svg part="logo" viewBox="0 0 100 100" aria-hidden="true"><path d="M40 0H100V100H0V40A40 40 0 0 1 40 0Z" fill="#455DFF"/><path d="M17 40H26V49H17ZM17 53H26V80H17ZM34 80V62A9 9 0 0 1 43 53H53V62H43V80ZM68 40H77V53H83V62H77V71H83V80H77A9 9 0 0 1 68 71V62H61V53H68Z" fill="#fff"/></svg>`;

// Icons from Lucide, which shadcn/ui uses, under its ISC license (copyright Lucide Contributors).
const SETTINGS = `<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>`;
const X = `<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`;
const CHEVRON_LEFT = `<path d="m15 18-6-6 6-6"/>`;
const CHEVRON_RIGHT = `<path d="m9 18 6-6-6-6"/>`;
const CHEVRON_DOWN = `<path d="m6 9 6 6 6-6"/>`;
const TIMER = `<line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/>`;
const ACTIVITY = `<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>`;
const PACKAGE_X = `<path d="M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14"/><path d="m7.5 4.27 9 5.15"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/><path d="m17 13 5 5m-5 0 5-5"/>`;
const WIFI_OFF = `<path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>`;

function icon(paths: string): string {
  return `<svg part="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const RECORD = `<circle cx="12" cy="12" r="10"/>`;
const PLAY = `<polygon points="6 3 20 12 6 21 6 3"/>`;
const ROTATE_CCW = `<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>`;
const SEARCH = `<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>`;

const SHORTCUT = "Ctrl+`";

// shadcn/ui's zinc theme and its components' styles, for a panel without React or Tailwind.
const zinc = {
  light: { background: "#ffffff", foreground: "#09090b", muted: "#f4f4f5", "muted-foreground": "#71717a", accent: "#f4f4f5", border: "#e4e4e7", input: "#e4e4e7", ring: "#a1a1aa", primary: "#18181b", "primary-foreground": "#fafafa", destructive: "#dc2626", warning: "#b45309" },
  dark: { background: "#09090b", foreground: "#fafafa", muted: "#27272a", "muted-foreground": "#a1a1aa", accent: "#27272a", border: "#ffffff1a", input: "#ffffff26", ring: "#71717a", primary: "#e4e4e7", "primary-foreground": "#18181b", destructive: "#f87171", warning: "#fbbf24" },
};
const tokens = (t: Record<string, string>) =>
  Object.entries(t)
    .map(([k, v]) => `--${k}: ${v};`)
    .join(" ");
const check = (color: string) =>
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23${color.slice(1)}' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`;

const style = `
:host { ${tokens(zinc.light)} --check: ${check(zinc.light["primary-foreground"])}; --radius: 0.625rem; display: contents; color: var(--foreground); font: var(--irt-font, 14px/1.43 ui-sans-serif, system-ui, sans-serif); }
@media (prefers-color-scheme: dark) { :host { ${tokens(zinc.dark)} --check: ${check(zinc.dark["primary-foreground"])}; } }
* { outline: none; }
:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 50%, transparent); }
[part~="icon"] { width: 16px; height: 16px; flex: none; }
[part~="logo"] { width: 18px; height: 18px; flex: none; border-radius: 4px; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 0; height: 36px; padding: 0 16px; border: 1px solid transparent; border-radius: calc(var(--radius) - 2px); color: var(--primary-foreground); background: var(--primary); font: inherit; font-size: 14px; font-weight: 500; white-space: nowrap; cursor: pointer; box-shadow: 0 1px 2px rgb(0 0 0 / 0.05); transition: background-color 0.15s, box-shadow 0.15s; }
button:hover { background: color-mix(in srgb, var(--primary) 90%, transparent); }
button:focus-visible { border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 50%, transparent); }
[part~="action"]:not([part~="primary"]) { height: 32px; padding: 0 12px; border-color: var(--border); color: var(--foreground); background: var(--background); }
[part~="action"]:not([part~="primary"]):hover { background: var(--accent); }
[part~="wide"], [part~="primary"] { width: 100%; }
[part~="ghost"] { height: 32px; padding: 0 8px; color: var(--foreground); background: transparent; box-shadow: none; }
[part~="ghost"]:hover { background: var(--accent); }
[part~="close"] { width: 32px; padding: 0; color: var(--muted-foreground); }
input, select, textarea { width: 100%; min-height: 0; height: 36px; margin: 0; padding: 4px 12px; border: 1px solid var(--input); border-radius: calc(var(--radius) - 2px); color: var(--foreground); background: transparent; font: inherit; font-size: 14px; box-shadow: 0 1px 2px rgb(0 0 0 / 0.05); transition: border-color 0.15s, box-shadow 0.15s; }
@media (prefers-color-scheme: dark) { input, select, textarea { background: color-mix(in srgb, var(--input) 30%, transparent); } }
input:focus-visible, select:focus-visible, textarea:focus-visible { border-color: var(--ring); }
textarea { height: auto; min-height: 64px; padding: 8px 12px; resize: vertical; }
[part~="select"] { position: relative; display: block; }
select { appearance: none; padding-right: 32px; cursor: pointer; }
select option { color: var(--foreground); background: var(--background); }
[part~="select"] [part~="icon"] { position: absolute; top: 10px; right: 10px; color: var(--muted-foreground); opacity: 0.5; pointer-events: none; }
input[type="range"] { --fill: 0%; appearance: none; height: 16px; padding: 0; border: 0; background: transparent; box-shadow: none; cursor: pointer; }
input[type="range"]::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; background: linear-gradient(to right, var(--primary) var(--fill), var(--muted) var(--fill)); }
input[type="range"]::-moz-range-track { height: 6px; border-radius: 999px; background: var(--muted); }
input[type="range"]::-moz-range-progress { height: 6px; border-radius: 999px; background: var(--primary); }
input[type="range"]::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; margin-top: -5px; border: 1px solid var(--primary); border-radius: 50%; background: var(--background); box-shadow: 0 1px 3px rgb(0 0 0 / 0.1); transition: box-shadow 0.15s; }
input[type="range"]::-moz-range-thumb { width: 14px; height: 14px; border: 1px solid var(--primary); border-radius: 50%; background: var(--background); }
input[type="range"]:hover::-webkit-slider-thumb, input[type="range"]:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 4px color-mix(in srgb, var(--ring) 50%, transparent); }
input[type="range"]:focus-visible { box-shadow: none; }
input[type="checkbox"], input[type="radio"] { appearance: none; flex: none; width: 16px; height: 16px; padding: 0; border: 1px solid var(--input); cursor: pointer; }
input[type="checkbox"] { border-radius: 4px; }
input[type="checkbox"]:checked { border-color: var(--primary); background: var(--check) center / 14px no-repeat, var(--primary); }
input[type="radio"] { border-radius: 50%; }
input[type="radio"]:checked { background: radial-gradient(circle, var(--primary) 0 3.5px, transparent 4px); }
kbd { display: inline-flex; align-items: center; height: 20px; min-width: 20px; padding: 0 4px; border-radius: 4px; color: var(--muted-foreground); background: var(--muted); font: 500 12px/1 ui-sans-serif, system-ui, sans-serif; }
[part~="badge"] { position: fixed; right: 12px; bottom: 12px; z-index: 2147483000; height: 36px; padding: 0 6px 0 9px; gap: 8px; border-color: var(--border); border-radius: var(--radius); color: var(--foreground); background: color-mix(in srgb, var(--background) 95%, transparent); backdrop-filter: blur(8px); box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1); }
[part~="badge"]:hover { background: var(--background); }
[part~="cog"] { color: var(--muted-foreground); }
[part~="effects"] { display: inline-flex; gap: 4px; }
[part~="effects"]:empty { display: none; }
[part~="effect"] { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; border: 1px solid color-mix(in srgb, var(--warning) 35%, transparent); border-radius: calc(var(--radius) - 4px); color: var(--warning); background: color-mix(in srgb, var(--warning) 10%, transparent); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; }
[part~="effect"] [part~="icon"] { width: 12px; height: 12px; }
[part~="effect"][data-effect="recording"] [part~="icon"] { fill: currentColor; animation: pulse 1s ease-in-out infinite alternate; }
@keyframes pulse { to { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { [part~="effect"] [part~="icon"] { animation: none; } }
[part~="effect"][data-effect="playing"] [part~="icon"] { fill: currentColor; }
[part~="effect"][data-effect="offline"], [part~="effect"][data-effect="recording"] { border-color: color-mix(in srgb, var(--destructive) 35%, transparent); color: var(--destructive); background: color-mix(in srgb, var(--destructive) 10%, transparent); }
[part~="panel"] { position: fixed; top: 0; right: 0; bottom: 0; z-index: 2147483001; display: flex; flex-direction: column; width: min(360px, 100vw); border-left: 1px solid var(--border); color: var(--foreground); background: var(--background); box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1); animation: slide-in 0.2s ease-out; }
@keyframes slide-in { from { transform: translateX(100%); } }
@media (prefers-reduced-motion: reduce) { [part~="panel"] { animation: none; } }
[part~="header"] { display: flex; align-items: center; gap: 8px; padding: 12px 12px 12px 16px; border-bottom: 1px solid var(--border); }
[part~="title"] { flex: 1; overflow: hidden; font-size: 15px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
[part~="views"] { display: flex; flex-direction: column; gap: 12px; flex: 1; overflow-y: auto; padding: 12px 16px 24px; }
[part~="views"] > *, [part~="menu"] > * { flex-shrink: 0; }
[part~="menu"] { display: flex; flex-direction: column; gap: 16px; }
[part~="back"] { align-self: flex-start; margin: 0 0 0 -8px; }
[part~="row"] { display: flex; flex-direction: column; gap: 8px; flex: none; min-width: 0; margin: 0; font-size: 14px; }
[part~="field"] { display: flex; justify-content: space-between; gap: 8px; }
[part~="field"] [part~="label"], legend[part~="label"] { color: var(--foreground); font-size: 14px; font-weight: 500; line-height: 1; }
[part~="output"] { color: var(--muted-foreground); font-size: 13px; font-variant-numeric: tabular-nums; line-height: 1; }
[part~="label"] { color: var(--muted-foreground); font-size: 13px; }
[part~="note"] { margin: 0; color: var(--muted-foreground); font-size: 13px; }
[part~="note"]:empty { display: none; }
[part~="check"], [part~="radio"] { flex: none; display: flex; flex-direction: row; align-items: center; gap: 8px; color: var(--foreground); font-weight: 500; line-height: 1; cursor: pointer; }
[part~="check"] [part~="label"] { color: var(--foreground); font-size: 14px; }
fieldset { gap: 12px; padding: 0; border: 0; }
legend { margin-bottom: 12px; padding: 0; }
[part~="radio"] { font-weight: 400; }
[part~="submenu"] { flex-direction: row; justify-content: space-between; height: 40px; padding: 0 8px 0 12px; border-color: var(--border); color: var(--foreground); background: transparent; box-shadow: none; }
[part~="submenu"]:hover { background: var(--accent); }
[part~="submenu"] [part~="icon"] { color: var(--muted-foreground); }
[part~="item"] { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 8px 8px 12px; border: 1px solid var(--border); border-radius: calc(var(--radius) - 2px); }
[part~="item"] [part~="label"] { min-width: 0; color: var(--foreground); font-weight: 500; }
[part~="session"], [part~="group"] { padding: 12px; border: 1px solid var(--border); border-radius: calc(var(--radius) - 2px); }
[part~="session"] > [part~="label"], [part~="group"] > [part~="label"] { color: var(--foreground); font-weight: 500; }
[part~="actions"] { display: flex; gap: 8px; }
[part~="actions"] button { flex: 1; }
[part~="error"] { margin: 0; padding: 8px 12px; border: 1px solid color-mix(in srgb, var(--destructive) 40%, transparent); border-radius: calc(var(--radius) - 2px); color: var(--destructive); font-size: 13px; }
[part~="error"]:empty { display: none; }
[part~="status"] { display: flex; align-items: center; gap: 8px; }
[part~="status"]::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--muted-foreground); }
[part~="status"][data-state="open"]::before { background: #22c55e; }
[part~="status"][data-state="reconnecting"]::before, [part~="status"][data-state="connecting"]::before { background: var(--warning); }
[part~="values"] { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0; padding: 8px; border-radius: calc(var(--radius) - 4px); background: color-mix(in srgb, var(--muted) 50%, transparent); font-size: 12px; }
[part~="values"] dt { color: var(--muted-foreground); }
[part~="values"] dd { margin: 0; overflow-wrap: anywhere; font-family: ui-monospace, monospace; }
hr { width: 100%; height: 1px; margin: 0; border: 0; background: var(--border); }
[part~="search"] { position: relative; display: flex; align-items: center; padding: 12px 16px 0; }
[part~="search"] [part~="icon"] { position: absolute; left: 27px; color: var(--muted-foreground); pointer-events: none; }
[part~="search"] input { padding-left: 34px; padding-right: 40px; }
[part~="search"] input::-webkit-search-cancel-button { display: none; }
[part~="search"] kbd { position: absolute; right: 24px; }
[data-filtered], [data-searching] > :not([part~="row"]) { display: none !important; }
[part~="reset"] { width: 24px; height: 20px; margin: -4px 0 -4px auto; padding: 0; visibility: hidden; color: var(--muted-foreground); }
[part~="reset"] [part~="icon"] { width: 14px; height: 14px; }
[data-changed] [part~="reset"] { visibility: visible; }
[data-unmarked] [part~="reset"] { display: none; }
[data-unmarked] [part~="label"]::after { display: none !important; }
[part~="item"] [part~="actions"] { flex: none; }
[part~="check"] [part~="reset"], legend [part~="reset"] { margin-left: 4px; vertical-align: middle; }
legend { display: flex; align-items: center; width: 100%; }
[part~="field"] { align-items: center; }
[part~="field"] [part~="output"] { margin-left: auto; }
[part~="field"] [part~="reset"] { margin-left: 0; }
[data-changed] > [part~="field"] [part~="label"]::after, [data-changed][part~="check"] > [part~="label"]::after, [data-changed] > legend::after { content: ""; display: inline-block; width: 6px; height: 6px; margin-left: 6px; border-radius: 50%; background: var(--warning); vertical-align: middle; }
[data-changed] > legend::after { order: 1; margin-left: 6px; }
[data-changed] > legend [part~="reset"] { order: 2; }
[part~="monitor"] { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; }
[part~="monitor"] [part~="label"] { color: var(--foreground); font-size: 14px; font-weight: 500; }
[part~="reading"] { min-width: 0; overflow: hidden; color: var(--muted-foreground); font: 12px/1.4 ui-monospace, monospace; text-align: end; text-overflow: ellipsis; white-space: nowrap; }
[part~="hotkey"] { margin-left: 6px; }
button [part~="hotkey"] { background: color-mix(in srgb, var(--muted) 70%, transparent); }
[part~="json"] { margin: 0; padding: 10px 12px; overflow: auto; max-height: 60vh; border-radius: calc(var(--radius) - 2px); background: color-mix(in srgb, var(--muted) 50%, transparent); font: 12px/1.5 ui-monospace, monospace; white-space: pre; }
[part~="json"]:empty { display: none; }
[part~="list"] { display: flex; flex-direction: column; gap: 8px; }
[part~="list"]:empty { display: none; }
[part~="note"] { white-space: pre-wrap; }
[part~="drift"] { --irt-bg: transparent; --irt-font: 13px/1.4 ui-sans-serif, system-ui, sans-serif; margin: 0 -12px; }
`;

const html = `
<button part="badge" type="button">${LOGO}<span part="effects"></span><span part="cog">${icon(SETTINGS)}</span><kbd>${SHORTCUT}</kbd></button>
<aside part="panel" hidden>
  <div part="header">${LOGO}<span part="title"></span><kbd>${SHORTCUT}</kbd><button part="close ghost" type="button">${icon(X)}</button></div>
  <div part="search">${icon(SEARCH)}<input type="search" placeholder="Search this menu" aria-label="Search this menu"><kbd>/</kbd></div>
  <div part="views"><button part="back ghost" type="button" hidden>${icon(CHEVRON_LEFT)}Back</button></div>
</aside>
`;

/** What the arrow keys move between, leaving out the reset buttons, which Delete stands for. */
const FOCUSABLE = 'input, select, textarea, button:not([part~="reset"])';
const VIEW_KEY = "irt.dev-panel.view";
const PRESETS_KEY = "irt.dev-panel.presets";

/** A set of values saved under a name, as the Saved values menu keeps them in `localStorage`. */
interface ValuesPreset {
  name: string;
  values: Record<string, Value>;
}

/** What `DevPanel.room()` does with the client's room under `irt dev`. */
export type DevRoomAction =
  | "save"
  | "saves"
  | "restore"
  | "sleep"
  | "hibernate"
  | "wake"
  | "crash"
  | "inspect"
  | "bots"
  | "add-bot"
  | "remove-bot"
  | "record"
  | "stop-recording"
  | "recordings"
  | "play"
  | "play-from-start"
  | "playback"
  | "stop-playback";

type Endpoint = Exclude<DevRoomAction, "record" | "stop-recording" | "play" | "play-from-start"> | "keep-recording" | "play-recording" | "play-recording-from-start";

const ENDPOINTS: Record<Endpoint, { method: "GET" | "POST"; path: (arg: string) => string; host?: true }> = {
  save: { method: "POST", path: () => "/saves" },
  saves: { method: "GET", path: () => "/saves" },
  restore: { method: "POST", path: (id) => `/saves/${encodeURIComponent(id)}/restore` },
  sleep: { method: "POST", path: () => "/sleep" },
  hibernate: { method: "POST", path: () => "/hibernate" },
  wake: { method: "POST", path: () => "/wake" },
  crash: { method: "POST", path: () => "/v1/dev/host/restart", host: true },
  inspect: { method: "GET", path: () => "" },
  bots: { method: "GET", path: () => "/bots" },
  "add-bot": { method: "POST", path: (behaviour) => `/bots?behaviour=${encodeURIComponent(behaviour)}` },
  "remove-bot": { method: "POST", path: (player) => `/bots/${encodeURIComponent(player)}/remove` },
  recordings: { method: "GET", path: () => "/recordings" },
  "keep-recording": { method: "POST", path: () => "/recordings" },
  "play-recording": { method: "POST", path: (id) => `/recordings/${encodeURIComponent(id)}/play` },
  "play-recording-from-start": { method: "POST", path: (id) => `/recordings/${encodeURIComponent(id)}/play?from=start` },
  playback: { method: "GET", path: () => "/playback" },
  "stop-playback": { method: "POST", path: () => "/playback/stop" },
};

/** The client messages a recording keeps, by type byte: messages, unreliable messages, inputs, writes, calls and typed inputs. */
const RECORDED = new Set([2, 3, 4, 6, 7, 8]);
/** The longest recording `irt dev` takes, in milliseconds; recording stops there. */
const MAX_RECORDING_MS = 10 * 60 * 1000;

/** A recording as it's being made, before it's sent to `irt dev`. */
interface Capture {
  started: number;
  startTick: number;
  save: string;
  player: string;
  frames: { t: number; data: string }[];
}

interface RecordingInfo {
  id: string;
  at: number;
  duration: number;
  frames: number;
  player: string;
  save: string | null;
}

/**
 * `<irt-dev-panel>`: for development, a bar in the page's bottom-right corner that opens a
 * panel down its right side, with Ctrl+` or a click. The panel simulates network conditions,
 * drives the room under `irt dev`, sends its calls, shows stats, and holds controls a game adds
 * for values it's tuning, whose edits it keeps for later sessions.
 */
export class DevPanel extends IrtElement<BaseLabels> {
  /** A `dial` for `connect` that the panel's network settings slow down, drop and take offline. */
  readonly dial: Dial;
  #client: AnyClient | undefined;
  readonly #root: DevMenu;
  #current: DevMenu;
  #opener: HTMLElement | null = null;
  /** The game's controls, by key; the panel's own aren't kept for later sessions. */
  readonly #controls = new Map<string, Control>();
  readonly #builtIn = new Set<Control>();
  readonly #builtInMenus = new Set<DevMenu>();
  #building = true;
  readonly #started = Date.now();
  #edits: Record<string, Value> = {};
  #pending: Record<string, Value> = {};
  #storeTimer: ReturnType<typeof setTimeout> | undefined;
  #statusTimer: ReturnType<typeof setInterval> | undefined;
  #frame: ReturnType<typeof setTimeout> | number | undefined;
  readonly #frames: number[] = [];
  readonly #conditions: Required<Omit<NetworkConditions, "upShare">> = { ...PRESETS.off.conditions };
  readonly #links = new Set<SimulatedLink>();
  #offline = false;
  /** The menu to show again once the game adds it, from before a reload. */
  #restorePath: string | undefined;
  #wire = { at: 0, bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0 };
  #rates = { bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0 };
  #profile: Record<string, { p95: number; max: number }> | undefined;
  readonly #status: HTMLElement;
  readonly #roomMenu: DevMenu;
  readonly #roomError: HTMLElement;
  readonly #savedList: HTMLElement;
  readonly #inspectMenu: DevMenu;
  readonly #inspectView: HTMLElement;
  readonly #botsMenu: DevMenu;
  readonly #botsList: HTMLElement;
  readonly #callsMenu: DevMenu;
  readonly #callNames: HTMLDataListElement;
  readonly #statsMenu: DevMenu;
  readonly #drift: HTMLElementTagNameMap["irt-drift"];
  readonly #valuesMenu: DevMenu;
  readonly #recorderMenu: DevMenu;
  readonly #recorderStatus: HTMLElement;
  readonly #recorderError: HTMLElement;
  readonly #recordButton: HTMLButtonElement;
  readonly #stopPlayback: HTMLElement;
  readonly #recordingList: HTMLElement;
  #recording: Capture | undefined;
  /** The recording playing in the room, from irt dev's last answer. */
  #playing: { recording: string; elapsed: number; duration: number } | undefined;
  /** Whether this tab dropped its connection so a recording could play as its player. */
  #steppedAside = false;
  #recorderTimer: ReturnType<typeof setInterval> | undefined;
  readonly #valuesNote: HTMLElement;
  readonly #presetList: HTMLElement;
  readonly #sessionList: HTMLElement;

  constructor() {
    super(style, html, { close: "Close" });
    this.#root = new DevMenu(this, "", undefined);
    this.#current = this.#root;
    this.addView(this.#root);
    const simulated = simulatedDial(() => this.#conditions, {}, this.#links);
    this.dial = async (url) => {
      if (this.#offline) throw new Error("offline in the dev panel");
      if (this.#steppedAside) throw new Error("stepped aside in the dev panel while a recording plays as this player");
      const t = await simulated(url);
      const send = t.send;
      t.send = (data, unreliable) => {
        this.#capture(data);
        send(data, unreliable);
      };
      return t;
    };
    this.find("badge").addEventListener("click", () => this.open());
    this.find("close").addEventListener("click", () => this.close());
    this.find("back").addEventListener("click", () => this.back());
    this.find("panel").addEventListener("keydown", (e) => this.#key(e));
    this.#search.addEventListener("input", () => this.#filter());
    // The game's own listeners on the window shouldn't take what's typed or clicked in the panel.
    for (const type of ["keydown", "keyup", "keypress", "pointerdown", "pointerup", "mousedown", "mouseup", "click", "wheel", "touchstart", "contextmenu"]) {
      this.addEventListener(type, (e) => e.stopPropagation());
    }

    const net = this.#builtInMenu("Network");
    this.#status = note(net, "note status");
    const sliders: DevControl<number>[] = [];
    let applying = false;
    const preset = net.select<NetworkPreset>("Preset", {
      options: [...Object.entries(PRESETS).map(([value, p]) => ({ value: value as NetworkPreset, label: p.label })), { value: "custom", label: "Custom" }],
      onChange: (p) => {
        if (p === "custom") return;
        const c = PRESETS[p].conditions;
        applying = true;
        [sliders[0]!.value, sliders[1]!.value, sliders[2]!.value] = [c.rttMs, c.jitterMs, c.loss * 100];
        applying = false;
      },
    });
    const custom = () => {
      Object.assign(this.#conditions, { rttMs: sliders[0]!.value, jitterMs: sliders[1]!.value, loss: sliders[2]!.value / 100 });
      if (!applying) preset.value = "custom";
      this.update();
    };
    sliders.push(
      net.slider("Latency, round trip (ms)", { min: 0, max: 1000, step: 10, onChange: custom }),
      net.slider("Jitter (ms)", { min: 0, max: 300, step: 5, onChange: custom }),
      net.slider("Packet loss (%)", { min: 0, max: 50, step: 0.5, onChange: custom }),
    );
    net.checkbox("Offline", {
      onChange: (on) => {
        this.#offline = on;
        if (on) this.#drop();
        this.update();
      },
    });
    net.button("Connection", { text: "Drop connection", onClick: () => this.#drop() });

    const room = (this.#roomMenu = this.#builtInMenu("Room"));
    this.#roomError = note(room, "error");
    this.#inspectMenu = room.menu("Inspect");
    note(this.#inspectMenu, "error");
    this.#inspectView = element("pre", { part: "json" });
    this.#inspectMenu.view.append(this.#inspectView);
    this.#botsMenu = room.menu("Bots");
    note(this.#botsMenu, "error");
    this.#botsList = list(this.#botsMenu, "bots");
    const lifecycle: [DevRoomAction, string, string][] = [
      ["sleep", "Sleep: holds connections, and the next message wakes it", "Sleep"],
      ["hibernate", "Hibernate: closes connections", "Hibernate"],
      ["wake", "Wake a hibernated room", "Wake"],
      ["crash", "Crash the room host: rooms restart from their state", "Crash"],
    ];
    for (const [action, label, text] of lifecycle) room.button(label, { text, onClick: () => void this.#roomAction(action, "", this.#roomError) });
    room.button("Save room state", { onClick: () => this.#saveState() });
    room.entries.at(-1)!.row.querySelector("button")!.setAttribute("part", "action primary");
    note(room).textContent = "Saved states, newest first";
    this.#savedList = list(room, "saved");

    const calls = (this.#callsMenu = this.#builtInMenu("Calls"));
    note(calls, "error");
    const name = calls.text("Call");
    this.#callNames = element("datalist", { id: "call-names" });
    calls.view.append(this.#callNames);
    calls.entries.at(-1)!.row.querySelector("input")!.setAttribute("list", "call-names");
    const callArgs = calls.text("Args, as JSON", { multiline: true });
    const reply = element("pre", { part: "json" });
    calls.button("Send", { onClick: () => this.#send(name.value, callArgs.value, reply) });
    calls.entries.at(-1)!.row.querySelector("button")!.setAttribute("part", "action primary");
    calls.view.append(reply);

    const stats = (this.#statsMenu = this.#builtInMenu("Stats"));
    const fixed = (v: number, unit: string) => `${formatNumber(v, { maximumFractionDigits: 0 })} ${unit}`;
    const kb = (bytes: number) => (bytes < 1024 ? `${formatNumber(bytes, { maximumFractionDigits: 0 })} B/s` : `${formatNumber(bytes / 1024, { maximumFractionDigits: 1 })} KB/s`);
    stats.monitor("Frame rate", () => fixed(Math.max(0, this.#frames.length - 1), "fps"));
    stats.monitor("Round trip", () => (this.#client ? fixed(this.#client.rtt, "ms") : "No client"));
    stats.monitor("Jitter", () => (this.#client ? fixed(this.#client.jitter, "ms") : "No client"));
    stats.monitor("Received", () => `${kb(this.#rates.bytesIn)} · ${fixed(this.#rates.messagesIn, "msg/s")}`);
    stats.monitor("Sent", () => `${kb(this.#rates.bytesOut)} · ${fixed(this.#rates.messagesOut, "msg/s")}`);
    const phase = (name: string) => () => {
      const p = this.#profile?.[name];
      return p ? `p95 ${formatNumber(p.p95, { maximumFractionDigits: 2 })} ms · max ${formatNumber(p.max, { maximumFractionDigits: 2 })} ms` : this.#profile ? "Didn't run in the last second" : "Not measured yet";
    };
    stats.monitor("Room tick", phase("tick"));
    stats.monitor("Room flush", phase("flush"));
    this.#drift = document.createElement("irt-drift");
    this.#drift.setAttribute("part", "drift");
    stats.view.append(this.#drift);

    const recorder = (this.#recorderMenu = this.#builtInMenu("Recorder"));
    this.#recorderStatus = note(recorder, "note recorder-status");
    this.#recorderError = note(recorder, "error");
    recorder.button("Record", { onClick: () => void this.#toggleRecording() });
    this.#recordButton = recorder.entries.at(-1)!.row.querySelector("button")!;
    this.#recordButton.setAttribute("part", "action primary");
    recorder.button("Stop playback", { onClick: () => void this.#recorderAction(() => this.room("stop-playback")) });
    this.#stopPlayback = recorder.entries.at(-1)!.row;
    this.#stopPlayback.hidden = true;
    note(recorder).textContent =
      "Record saves the room's state, then records what this tab sends the room: inputs, calls, messages and writes. irt dev plays a recording as this tab's player, so it runs with this tab in the background; this tab steps aside while it plays. From start first puts the room back to the state saved as recording began.";
    note(recorder).textContent = "Input recordings, newest first";
    this.#recordingList = list(recorder, "recordings");

    const values = (this.#valuesMenu = this.#builtInMenu("Saved values"));
    this.#valuesNote = note(values);
    actions(values, "values/session", "This session's edited values", [
      ["Copy as code", () => void this.#copyAsCode()],
      ["Download", () => this.download()],
    ]);
    values.button("Every value", { text: "Reset to defaults", onClick: () => this.#controls.forEach((c) => c.reset()) });
    const file = element("input", { type: "file", accept: "application/json,.json", hidden: "" });
    file.addEventListener("change", () => void this.#import(file));
    values.view.append(file);
    values.button("A values file, as Download saves it", { text: "Import", onClick: () => file.click() });
    note(values).textContent = "Presets";
    const presetName = values.text("Preset name");
    values.button("This session's values", { text: "Save as preset", onClick: () => this.#savePreset(presetName.value) });
    this.#presetList = list(values, "presets");
    note(values).textContent = "Previous sessions, newest first";
    this.#sessionList = list(values, "sessions");
    this.#root.view.append(element("hr", {}));
    this.#building = false;

    const view = readView();
    if (view?.open) this.#restorePath = view.path;
    this.renderNow();
  }

  /** The room client whose network status shows, whose calls the panel sends, and whose room the panel drives. */
  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    this.#drift.client = client;
    this.watch("client", client && (() => [listen(client, ["open", "reconnecting", "close"], () => this.update())]));
    this.update();
  }

  get isOpen(): boolean {
    return !this.find("panel").hidden;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("keydown", this.#shortcut, true);
    // Opened before a reload, it opens again, without taking the keyboard from the game.
    if (this.#restorePath !== undefined && !this.isOpen) {
      this.#show(false);
      const path = this.#restorePath;
      const find = (menu: DevMenu): DevMenu | undefined => (menu.path === path ? menu : menu.entries.map((e) => e.menu && find(e.menu)).find(Boolean));
      const menu = find(this.#root);
      if (menu) this.#reopen(menu);
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener("keydown", this.#shortcut, true);
    this.#stopTimers();
    clearInterval(this.#recorderTimer);
    this.#recorderTimer = undefined;
  }

  /** Opens the panel at the menu it last showed, focusing its first row; focus returns to where it was on close. */
  open(): void {
    if (this.isOpen) return;
    this.#show(true);
  }

  override close(): void {
    if (!this.isOpen) return;
    this.find("panel").hidden = true;
    this.find("badge").hidden = false;
    this.#stopTimers();
    this.#remember();
    this.#opener?.focus();
    this.#opener = null;
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** @internal Shows a menu in place of the one showing, focusing its first row. */
  openMenu(menu: DevMenu, focus = true): void {
    this.#current.view.hidden = true;
    this.#current = menu;
    menu.view.hidden = false;
    this.#search.value = "";
    this.#filter();
    this.#showing(menu);
    this.#remember();
    if (focus) this.#focusFirst();
  }

  /** Goes back to the menu that opened the one showing, focusing the row that opened it. */
  back(): void {
    const from = this.#current;
    if (!from.parent) return;
    this.openMenu(from.parent);
    focusIn(from.parent.entries.find((e) => e.menu === from)?.row);
  }

  slider(label: string, opts: SliderOptions): DevControl<number> {
    return this.#root.slider(label, opts);
  }
  number(label: string, opts?: NumberOptions): DevControl<number> {
    return this.#root.number(label, opts);
  }
  text(label: string, opts?: TextOptions): DevControl<string> {
    return this.#root.text(label, opts);
  }
  select<T extends string | number>(label: string, opts: ChoiceOptions<T>): DevControl<T> {
    return this.#root.select(label, opts);
  }
  radio<T extends string | number>(label: string, opts: ChoiceOptions<T>): DevControl<T> {
    return this.#root.radio(label, opts);
  }
  checkbox(label: string, opts?: ControlOptions<boolean>): DevControl<boolean> {
    return this.#root.checkbox(label, opts);
  }
  button(label: string, opts: ButtonOptions): { remove(): void } {
    return this.#root.button(label, opts);
  }
  monitor(label: string, read: MonitorRead): { remove(): void } {
    return this.#root.monitor(label, read);
  }
  menu(label: string): DevMenu {
    return this.#root.menu(label);
  }
  bind<O extends object, K extends keyof O & string>(obj: O, key: K, opts?: BindOptions): DevControl<O[K]> {
    return this.#root.bind(obj, key, opts);
  }

  /** Every control, button and monitor the game added, in menu order, with its value. */
  controls(): DevControlInfo[] {
    const out: DevControlInfo[] = [];
    this.#walk(this.#root, (e) => {
      if (e.control && this.#controls.get(e.control.key) === e.control) out.push(e.control.info());
      else if (e.button) out.push({ key: e.key, kind: "button", text: e.button.text });
      else if (e.monitor) out.push({ key: e.key, kind: "monitor", text: shown(e.monitor.read) });
    });
    return out;
  }

  /** Sets the game's control with that key, as `controls()` names it; throws for an unknown key or a value it doesn't take. */
  set(key: string, value: string | number | boolean): void {
    const control = this.#controls.get(key);
    if (!control) throw new RangeError(`the dev panel has no control ${key}; its controls are ${[...this.#controls.keys()].join(", ") || "none"}`);
    control.value = value;
  }

  /** Presses the game's button with that key, as `controls()` names it, resolving once its `onClick` has. */
  async press(key: string): Promise<void> {
    let found: Entry["button"];
    this.#walk(this.#root, (e) => {
      if (e.key === key && e.button) found = e.button;
    });
    if (!found) throw new RangeError(`the dev panel has no button ${key}`);
    await found.press();
  }

  /**
   * Drives the client's room under `irt dev`, resolving to `irt dev`'s answer: `save` saves its
   * state, `saves` lists the saved states, `restore` puts it back to the saved state `arg`,
   * `sleep`, `hibernate` and `wake` do as they say, `crash` restarts the room host, `inspect`
   * gives what the inspector shows, and `bots`, `add-bot` with a behaviour and `remove-bot` with a
   * player manage its bots. Rejects with what went wrong.
   */
  async room(action: DevRoomAction, arg = ""): Promise<unknown> {
    if (action === "record") return this.#startRecording();
    if (action === "stop-recording") return this.#stopRecording();
    if (action === "play" || action === "play-from-start") return this.#play(arg, action === "play-from-start");
    return this.#dev(action, arg);
  }

  /** Whether the panel is recording what this tab sends. */
  get recording(): boolean {
    return this.#recording !== undefined;
  }

  async #dev(endpoint: Endpoint, arg = "", body?: unknown): Promise<unknown> {
    const client = this.#client;
    if (!client) throw new Error("the dev panel has no room client; set its client");
    const { method, path, host } = ENDPOINTS[endpoint];
    const url = new URL(httpBase(client.url));
    const [project, room] = url.pathname.split("/").filter(Boolean).slice(-2);
    let res: Response;
    try {
      const init: RequestInit = body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
      res = await fetch(host ? `${url.origin}${path(arg)}` : `${url.origin}/v1/dev/rooms/${project}/${room}${path(arg)}`, init);
    } catch (e) {
      throw new Error(`couldn't reach irt dev at ${url.origin}, which only rooms under irt dev have: ${(e as Error).message}`);
    }
    const answer = (await res.json().catch(() => ({}))) as { detail?: string };
    if (!res.ok) throw new Error(answer.detail ?? `irt dev answered ${res.status}`);
    return answer;
  }

  /** Saves the room's state and starts recording what this tab sends from it. */
  async #startRecording(): Promise<unknown> {
    if (this.#recording) throw new Error("the dev panel is already recording");
    const client = this.#client;
    if (!client) throw new Error("the dev panel has no room client; set its client");
    if (this.#links.size === 0) throw new Error("the dev panel records through its dial: pass dev.dial to connect");
    if (client.readyState !== "open") throw new Error(`the client is ${client.readyState}, not open`);
    const save = (await this.#dev("save")) as { id: string; tick: number };
    this.#recording = { started: performance.now(), startTick: save.tick, save: save.id, player: client.player, frames: [] };
    this.#watchRecorder();
    this.update();
    return { recording: true, save: save.id };
  }

  /** Stops recording and keeps the recording in `irt dev`, resolving to its details. */
  async #stopRecording(): Promise<unknown> {
    const r = this.#recording;
    if (!r) throw new Error("the dev panel isn't recording");
    this.#recording = undefined;
    this.update();
    const duration = Math.min(MAX_RECORDING_MS, Math.round(performance.now() - r.started));
    const kept = await this.#dev("keep-recording", "", { player: r.player, startTick: r.startTick, save: r.save, duration, frames: r.frames.filter((f) => f.t <= duration) });
    if (this.#current === this.#recorderMenu) void this.#listRecordings();
    return kept;
  }

  /** Plays a recording, stepping this tab aside first when it plays as this tab's player. */
  async #play(id: string, fromStart: boolean): Promise<unknown> {
    const recordings = ((await this.#dev("recordings")) as { recordings: RecordingInfo[] }).recordings;
    const recording = recordings.find((r) => r.id === id);
    if (!recording) throw new Error(`irt dev has no recording ${id}`);
    if (recording.player === this.#client?.player) {
      this.#steppedAside = true;
      this.#drop();
    }
    try {
      const playing = await this.#dev(fromStart ? "play-recording-from-start" : "play-recording", id);
      this.#playing = { recording: id, elapsed: 0, duration: recording.duration };
      this.#watchRecorder();
      this.update();
      return playing;
    } catch (e) {
      this.#steppedAside = false;
      throw e;
    }
  }

  #capture(data: Uint8Array): void {
    const r = this.#recording;
    if (!r || !RECORDED.has(data[0]!)) return;
    const t = performance.now() - r.started;
    if (t > MAX_RECORDING_MS) return void this.#recorderAction(() => this.#stopRecording());
    let bin = "";
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    r.frames.push({ t: Math.round(t), data: btoa(bin) });
  }

  /** Keeps the bar's recording and playback status current, and notices when a playback ends, while the panel is closed too. */
  #watchRecorder(): void {
    this.#recorderTimer ??= setInterval(() => void this.#checkRecorder(), 500);
  }

  async #checkRecorder(): Promise<void> {
    if (this.#playing) {
      const status = (await this.#dev("playback").catch(() => ({ ended: "irt dev didn't answer" }))) as { recording?: string; elapsed?: number; duration?: number; ended?: string | null };
      if (status.recording !== undefined) this.#playing = { recording: status.recording, elapsed: status.elapsed!, duration: status.duration! };
      else {
        this.#playing = undefined;
        this.#steppedAside = false;
        if (status.ended) this.#recorderError.textContent = `The playback ended early: ${status.ended}`;
      }
    }
    if (!this.#recording && !this.#playing) {
      clearInterval(this.#recorderTimer);
      this.#recorderTimer = undefined;
    }
    this.update();
  }

  async #toggleRecording(): Promise<void> {
    await this.#recorderAction(() => (this.#recording ? this.#stopRecording() : this.#startRecording()));
  }

  async #recorderAction(run: () => Promise<unknown>): Promise<void> {
    this.#recorderError.textContent = "";
    try {
      await run();
      if (!this.#playing) this.#steppedAside = false;
    } catch (e) {
      this.#recorderError.textContent = (e as Error).message;
    }
    await this.#checkRecorder();
  }

  async #listRecordings(): Promise<void> {
    let recordings: RecordingInfo[];
    try {
      recordings = ((await this.#dev("recordings")) as { recordings: RecordingInfo[] }).recordings.slice().reverse();
    } catch (e) {
      this.#recorderError.textContent = (e as Error).message;
      return this.#recordingList.replaceChildren();
    }
    const seconds = (ms: number) => `${formatNumber(ms / 1000, { maximumFractionDigits: 1 })} s`;
    this.#recordingList.replaceChildren(
      ...(recordings.length === 0
        ? [element("p", { part: "note row" }, "None yet")]
        : recordings.map((r) =>
            listItem(`#${Number(r.id)} · ${seconds(r.duration)} · ${r.frames} messages · ${time(r.at)}`, [
              ["Play", () => void this.#recorderAction(() => this.#play(r.id, false))],
              ...(r.save === null ? [] : ([["From start", () => void this.#recorderAction(() => this.#play(r.id, true))]] as [string, () => void][])),
            ]),
          )),
    );
  }

  /** The values this session edited, by key, leaving out those set back to their defaults. */
  get edits(): Record<string, string | number | boolean> {
    return { ...this.#edits };
  }

  /** The edited values of the sessions before this one, newest first. */
  previousSessions(): DevSession[] {
    return this.#stored()
      .filter((s) => s.started !== this.#started)
      .slice(0, PREVIOUS_SESSIONS);
  }

  /**
   * Sets each control to a session's value for it, and a control added later to its value once
   * it's added. Values a control doesn't take, such as one past a slider's new max, are skipped.
   */
  restoreSession(session: DevSession): void {
    this.#pending = {};
    for (const [key, v] of Object.entries(session.values)) {
      const control = this.#controls.get(key);
      if (control) control.restore(v);
      else this.#pending[key] = v;
    }
  }

  /** Saves a session's edited values, by default this one's, as a JSON file through the browser's download. */
  download(session: DevSession = { started: this.#started, values: this.edits }): void {
    const started = new Date(session.started).toISOString();
    const blob = new Blob([JSON.stringify({ started, values: session.values }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `irt-dev-values-${started.slice(0, 16).replace(/[T:]/g, "-")}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 0);
  }

  /** This session's edited values as a JavaScript object, nested by menu, to paste back as defaults. */
  valuesAsCode(): string {
    const nested: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(this.#edits)) {
      const path = key.split("/");
      let at = nested;
      for (const part of path.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>;
      at[path.at(-1)!] = v;
    }
    return JSON.stringify(nested, null, 2).replace(/^(\s*)"([A-Za-z_$][\w$]*)":/gm, "$1$2:");
  }

  /** @internal */
  addView(menu: DevMenu): void {
    this.find("views").append(menu.view);
    if (this.#restorePath !== undefined && this.isOpen) this.#reopen(menu);
  }

  /** @internal */
  removeView(menu: DevMenu): void {
    for (let m: DevMenu | undefined = this.#current; m; m = m.parent) {
      if (m === menu) {
        this.openMenu(menu.parent!);
        break;
      }
    }
    menu.view.remove();
  }

  /** @internal */
  track(control: Control): void {
    if (this.#building) {
      this.#builtIn.add(control);
      // The panel's own fields, such as a call's name, aren't values being tuned.
      if (control.info().kind === "text") control.row.setAttribute("data-unmarked", "");
      return;
    }
    this.#controls.set(control.key, control);
    if (control.key in this.#pending) {
      const v = this.#pending[control.key];
      delete this.#pending[control.key];
      control.restore(v);
    }
  }

  /** @internal */
  untrack(control: Control): void {
    if (this.#controls.get(control.key) === control) this.#controls.delete(control.key);
  }

  /** @internal */
  edited(control: Control): void {
    if (this.#builtIn.has(control)) return;
    if (Object.is(control.value, control.default)) delete this.#edits[control.key];
    else this.#edits[control.key] = control.value;
    clearTimeout(this.#storeTimer);
    this.#storeTimer = setTimeout(() => this.#store(), 250);
  }

  /** @internal */
  refreshMonitor(m: NonNullable<Entry["monitor"]>): void {
    const text = shown(m.read);
    if (text === m.shown) return;
    m.shown = text;
    m.output.textContent = text;
  }

  protected render(): void {
    const { rttMs, jitterMs, loss } = this.#conditions;
    const ms = (v: number) => formatNumber(v, { maximumFractionDigits: 0 });
    const effects: [string, string, string, string][] = [];
    const seconds = (ms: number) => `${formatNumber(ms / 1000, { maximumFractionDigits: 0 })} s`;
    if (this.#recording) effects.push(["recording", RECORD, `Rec ${seconds(performance.now() - this.#recording.started)}`, "recording what this tab sends"]);
    if (this.#playing) effects.push(["playing", PLAY, `Playing ${seconds(this.#playing.elapsed)} / ${seconds(this.#playing.duration)}`, `playing recording #${Number(this.#playing.recording)}`]);
    if (this.#offline) effects.push(["offline", WIFI_OFF, "Offline", "offline"]);
    if (rttMs > 0) effects.push(["latency", TIMER, `${ms(rttMs)} ms`, `${ms(rttMs)} ms added round trip`]);
    if (jitterMs > 0) effects.push(["jitter", ACTIVITY, `±${ms(jitterMs)}`, `${ms(jitterMs)} ms jitter`]);
    if (loss > 0) effects.push(["loss", PACKAGE_X, formatNumber(loss, { style: "percent", maximumFractionDigits: 1 }), `${formatNumber(loss, { style: "percent", maximumFractionDigits: 1 })} packet loss`]);
    const chips = effects.map(([name, paths, text]) => `<span part="effect" data-effect="${name}">${icon(paths)}<span>${text}</span></span>`).join("");
    const effectList = this.find("effects");
    if (effectList.innerHTML !== chips) effectList.innerHTML = chips;
    const simulated = effects.length > 0 ? `; simulating ${effects.map((e) => e[3]).join(", ")}` : "";
    this.find("badge").setAttribute("aria-label", `Open the dev panel (${SHORTCUT})${simulated}`);
    this.find("badge").title = effects.length > 0 ? `Simulating ${effects.map((e) => e[3]).join(", ")}` : "";
    this.find("close").setAttribute("aria-label", this.labels.close);
    this.find("title").textContent = this.#current.parent ? this.#current.path.slice(0, -1).replaceAll("/", " › ") : "Dev";
    const c = this.#client;
    const readyState = c && { connecting: "Connecting", waking: "Waking the room", open: "Open", reconnecting: "Reconnecting", closed: "Closed" }[c.readyState];
    this.#status.dataset.state = c?.readyState ?? "none";
    this.#status.textContent = c
      ? [readyState, c.transportKind, c.readyState === "open" ? `${formatNumber(c.rtt, { maximumFractionDigits: 0 })} ms round trip` : ""].filter(Boolean).join(" · ")
      : "No room client: set the panel's client to see the connection.";
    for (const e of this.#current.entries) if (e.monitor) this.refreshMonitor(e.monitor);
    this.#recordButton.textContent = this.#recording ? "Stop recording" : "Record";
    this.#stopPlayback.hidden = !this.#playing;
    this.#recorderStatus.textContent = this.#recording
      ? `Recording: ${formatNumber((performance.now() - this.#recording.started) / 1000, { maximumFractionDigits: 1 })} s, ${this.#recording.frames.length} messages`
      : this.#playing
        ? `Playing recording #${Number(this.#playing.recording)}${this.#steppedAside ? "; this tab rejoins when it ends" : ""}`
        : "";
  }

  get #search(): HTMLInputElement {
    return this.root.querySelector('[part~="search"] input')!;
  }

  #builtInMenu(label: string): DevMenu {
    const menu = this.#root.menu(label);
    this.#builtInMenus.add(menu);
    return menu;
  }

  #walk(menu: DevMenu, fn: (e: Entry) => void): void {
    for (const e of menu.entries) {
      if (e.menu) {
        if (!this.#builtInMenus.has(e.menu)) this.#walk(e.menu, fn);
      } else fn(e);
    }
  }

  #show(focus: boolean): void {
    this.#opener = focus ? deepActive() : null;
    document.exitPointerLock?.();
    this.find("panel").hidden = false;
    this.find("badge").hidden = true;
    this.#statusTimer ??= setInterval(() => this.#everyHalfSecond(), 500);
    this.#frame ??= nextFrame(this.#tick);
    this.#showing(this.#current);
    this.#remember();
    if (focus) this.#focusFirst();
  }

  /** Shows the menu from before a reload if it's `menu`, now that it's there. */
  #reopen(menu: DevMenu): void {
    if (menu.path !== this.#restorePath) return;
    this.#restorePath = undefined;
    if (menu !== this.#current) this.openMenu(menu, false);
  }

  #remember(): void {
    try {
      sessionStorage.setItem(VIEW_KEY, JSON.stringify({ open: this.isOpen, path: this.#current.path }));
    } catch {
      // Without session storage, a reload starts the panel closed.
    }
  }

  #stopTimers(): void {
    clearInterval(this.#statusTimer);
    this.#statusTimer = undefined;
    if (this.#frame !== undefined) cancelFrame(this.#frame);
    this.#frame = undefined;
    this.#frames.length = 0;
  }

  readonly #tick = (t: number) => {
    this.#frames.push(t);
    while (this.#frames[0]! < t - 1000) this.#frames.shift();
    for (const e of this.#current.entries) if (e.monitor) this.refreshMonitor(e.monitor);
    this.#frame = nextFrame(this.#tick);
  };

  #everyHalfSecond(): void {
    const now = Date.now();
    const stats = this.#client?.stats;
    if (stats && now - this.#wire.at >= 1000) {
      const seconds = this.#wire.at === 0 ? 0 : (now - this.#wire.at) / 1000;
      if (seconds > 0) {
        this.#rates = {
          bytesIn: (stats.bytesIn - this.#wire.bytesIn) / seconds,
          bytesOut: (stats.bytesOut - this.#wire.bytesOut) / seconds,
          messagesIn: (stats.messagesIn - this.#wire.messagesIn) / seconds,
          messagesOut: (stats.messagesOut - this.#wire.messagesOut) / seconds,
        };
      }
      this.#wire = { at: now, bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, messagesIn: stats.messagesIn, messagesOut: stats.messagesOut };
      if (this.#current === this.#statsMenu || this.#current === this.#inspectMenu) void this.#refreshInspection();
    }
    this.update();
  }

  #showing(menu: DevMenu): void {
    this.find("back").hidden = !menu.parent;
    if (menu === this.#roomMenu) void this.#listSaved();
    if (menu === this.#inspectMenu) void this.#refreshInspection();
    if (menu === this.#botsMenu) void this.#listBots();
    if (menu === this.#callsMenu) this.#listCalls();
    if (menu === this.#valuesMenu) this.#listValues();
    if (menu === this.#recorderMenu) void this.#listRecordings();
    this.renderNow();
  }

  #drop(): void {
    for (const link of [...this.#links]) link.drop();
  }

  /** Runs a room action from a menu, showing what went wrong in `error`. */
  async #roomAction(action: DevRoomAction, arg: string, error: HTMLElement): Promise<unknown> {
    error.textContent = "";
    try {
      return await this.room(action, arg);
    } catch (e) {
      error.textContent = (e as Error).message;
      return undefined;
    }
  }

  async #saveState(): Promise<void> {
    if (await this.#roomAction("save", "", this.#roomError)) await this.#listSaved();
  }

  async #listSaved(): Promise<void> {
    const body = (await this.#roomAction("saves", "", this.#roomError)) as { saves: { id: string; at: number; tick: number; auto: boolean }[] } | undefined;
    if (!body) return this.#savedList.replaceChildren();
    const saves = body.saves.slice().reverse();
    this.#savedList.replaceChildren(
      ...(saves.length === 0
        ? [element("p", { part: "note row" }, "None yet")]
        : saves.map((s) => {
            const tick = s.tick > 0 ? ` at tick ${formatNumber(s.tick, {})}` : "";
            return listItem(`#${Number(s.id)}${s.auto ? " (auto)" : ""}${tick} · ${time(s.at)}`, [["Restore", () => void this.#roomAction("restore", s.id, this.#roomError)]]);
          })),
    );
  }

  async #refreshInspection(): Promise<void> {
    const showing = this.#current;
    const error = this.#inspectMenu.view.querySelector<HTMLElement>('[part~="error"]')!;
    const inspection = (await this.#roomAction("inspect", "", showing === this.#inspectMenu ? error : element("p", {}))) as
      | { status: string; tick: number; state: unknown; private: Record<string, unknown>; entities: { id: number; kind: string; owner: string; values: unknown }[]; connections: unknown[]; profile: Record<string, { p95: number; max: number }> | null }
      | undefined;
    this.#profile = inspection?.profile ?? undefined;
    if (!inspection || showing !== this.#inspectMenu) return;
    const player = this.#client?.player;
    const shownState = {
      status: inspection.status,
      tick: inspection.tick,
      state: inspection.state,
      private: player === undefined ? null : (inspection.private[player] ?? null),
      entities: inspection.entities.map((e) => ({ id: e.id, kind: e.kind, owner: e.owner, ...(e.values as object) })),
      connections: inspection.connections,
    };
    const text = JSON.stringify(shownState, null, 2);
    if (this.#inspectView.textContent !== text) this.#inspectView.textContent = text;
  }

  async #listBots(): Promise<void> {
    const error = this.#botsMenu.view.querySelector<HTMLElement>('[part~="error"]')!;
    const body = (await this.#roomAction("bots", "", error)) as { behaviours: string[]; bots: { player: string; behaviour: string; name: string | null }[] } | undefined;
    if (!body) return this.#botsList.replaceChildren();
    const act = async (action: DevRoomAction, arg: string) => {
      if ((await this.#roomAction(action, arg, error)) !== undefined) await this.#listBots();
    };
    this.#botsList.replaceChildren(
      ...(body.behaviours.length === 0 ? [element("p", { part: "note row" }, "The room's definition declares no bots")] : []),
      ...body.behaviours.map((b) => listItem(`Add a ${b} bot`, [["Add", () => void act("add-bot", b)]])),
      ...body.bots.map((b) => listItem(`${b.name ?? b.player} · ${b.behaviour}`, [["Remove", () => void act("remove-bot", b.player)]])),
    );
  }

  #listCalls(): void {
    const names = this.#client ? Object.keys((this.#client.schema.calls as { parse?: object }).parse ?? {}) : [];
    this.#callNames.replaceChildren(...names.map((n) => element("option", { value: n })));
  }

  async #send(name: string, args: string, reply: HTMLElement): Promise<void> {
    const error = this.#callsMenu.view.querySelector<HTMLElement>('[part~="error"]')!;
    error.textContent = "";
    reply.textContent = "";
    const client = this.#client;
    if (!client) {
      error.textContent = "No room client: set the panel's client to send its calls.";
      return;
    }
    let parsed: unknown;
    try {
      parsed = args.trim() === "" ? undefined : JSON.parse(args);
    } catch (e) {
      error.textContent = `The args aren't JSON: ${(e as Error).message}`;
      return;
    }
    try {
      const calls = client.calls as Record<string, (args?: unknown) => Promise<unknown>>;
      const result = await calls[name.trim()]!(parsed);
      reply.textContent = result === undefined ? "Done, with no reply" : JSON.stringify(result, null, 2);
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  }

  async #copyAsCode(): Promise<void> {
    const code = this.valuesAsCode();
    try {
      await navigator.clipboard.writeText(code);
      this.#valuesNote.textContent = `Copied ${Object.keys(this.#edits).length} values as code`;
    } catch {
      this.#valuesNote.textContent = `The clipboard refused; here they are:\n${code}`;
    }
  }

  async #import(input: HTMLInputElement): Promise<void> {
    const f = input.files?.[0];
    input.value = "";
    if (!f) return;
    try {
      const parsed = JSON.parse(await f.text()) as unknown;
      const held = isRecord(parsed) && isRecord(parsed.values) ? parsed.values : parsed;
      if (!isRecord(held)) throw new Error("it holds no object of values");
      const values = flatten(held);
      this.restoreSession({ started: Date.now(), values });
      this.#valuesNote.textContent = `Imported ${Object.keys(values).length} values from ${f.name}`;
    } catch (e) {
      this.#valuesNote.textContent = `Couldn't import ${f.name}: ${(e as Error).message}`;
    }
  }

  #presets(): ValuesPreset[] {
    try {
      const raw = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]") as unknown;
      return Array.isArray(raw) ? raw.filter((p): p is ValuesPreset => typeof p?.name === "string" && isRecord(p.values)) : [];
    } catch {
      return [];
    }
  }

  #writePresets(presets: ValuesPreset[]): void {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
    } catch {
      // Storage that's full or blocked keeps nothing; the panel works without it.
    }
    this.#listValues();
  }

  #savePreset(name: string): void {
    if (Object.keys(this.#edits).length === 0) {
      this.#valuesNote.textContent = "Nothing edited yet, so there's nothing to save";
      return;
    }
    const presets = this.#presets();
    const named = name.trim() || `Preset ${presets.length + 1}`;
    this.#writePresets([{ name: named, values: this.edits }, ...presets.filter((p) => p.name !== named)]);
    this.#valuesNote.textContent = `Saved ${Object.keys(this.#edits).length} values as ${named}`;
  }

  #listValues(): void {
    const presets = this.#presets();
    this.#presetList.replaceChildren(
      ...(presets.length === 0
        ? [element("p", { part: "note row" }, "None yet")]
        : presets.map((p) =>
            listItem(`${p.name} · ${Object.keys(p.values).length} values`, [
              ["Apply", () => this.restoreSession({ started: Date.now(), values: p.values })],
              ["Delete", () => this.#writePresets(this.#presets().filter((q) => q.name !== p.name))],
            ]),
          )),
    );
    const sessions = this.previousSessions();
    this.#sessionList.replaceChildren(
      ...(sessions.length === 0
        ? [element("p", { part: "note row" }, "None edited a value yet")]
        : sessions.map((s) => {
            const row = element("div", { part: "session row" });
            row.append(element("span", { part: "label" }, time(s.started)));
            const dl = element("dl", { part: "values" });
            for (const [key, v] of Object.entries(s.values)) dl.append(element("dt", {}, key.replaceAll("/", " › ")), element("dd", {}, JSON.stringify(v)));
            row.append(dl, buttons([
              ["Restore", () => this.restoreSession(s)],
              ["Download", () => this.download(s)],
            ]));
            return row;
          })),
    );
  }

  #stored(): DevSession[] {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as unknown;
      return Array.isArray(raw) ? raw.filter((s): s is DevSession => typeof s?.started === "number" && isRecord(s.values)) : [];
    } catch {
      return [];
    }
  }

  #store(): void {
    const earlier = this.previousSessions();
    const sessions = Object.keys(this.#edits).length > 0 ? [{ started: this.#started, values: this.#edits }, ...earlier] : earlier;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
    } catch {
      // Storage that's full or blocked keeps nothing; the panel works without it.
    }
  }

  readonly #shortcut = (e: KeyboardEvent) => {
    if (e.code === "Backquote" && e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      this.toggle();
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat || editable(e.composedPath()[0])) return;
    let hit: Entry["button"];
    this.#walk(this.#root, (entry) => {
      if (entry.button?.hotkey === e.key) hit = entry.button;
    });
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    void hit.press();
  };

  #filter(): void {
    const q = this.#search.value.trim().toLowerCase();
    const view = this.#current.view;
    view.toggleAttribute("data-searching", q !== "");
    const text = (e: Entry): string => {
      const own = e.row.textContent ?? "";
      if (!e.menu) return own;
      return [own, ...e.menu.entries.map(text)].join(" ");
    };
    for (const e of this.#current.entries) e.row.toggleAttribute("data-filtered", q !== "" && !text(e).toLowerCase().includes(q));
  }

  /** What the arrow keys move between: the back button and each row's controls, a radio group's checked radio standing for it. */
  #rows(): HTMLElement[] {
    const back = this.find("back");
    const inputs = Array.from(this.#current.view.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => {
      if (el.closest("[data-filtered], [hidden]")) return false;
      if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.checked) return true;
      const group = Array.from(el.closest("fieldset")!.querySelectorAll("input"));
      return !group.some((r) => r.checked) && group[0] === el;
    });
    return back.hidden ? inputs : [back, ...inputs];
  }

  #focusFirst(): void {
    const rows = this.#rows();
    (rows.find((el) => el !== this.find("back")) ?? rows[0])?.focus();
  }

  #key(e: KeyboardEvent): void {
    const target = e.composedPath()[0] as HTMLElement;
    const caret = editable(target);
    const search = target === this.#search;
    const rows = this.#rows();
    const at = rows.indexOf(target);
    const go = (i: number) => {
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
    };
    if (e.key === "/" && !caret) {
      e.preventDefault();
      this.#search.focus();
      return;
    }
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        if (search && this.#search.value !== "") {
          this.#search.value = "";
          this.#filter();
        } else if (this.#current.parent) this.back();
        else this.close();
        break;
      case "ArrowDown":
      case "ArrowUp":
        if (search && e.key === "ArrowDown") go(rows.findIndex((r) => r !== this.find("back")));
        else if (!(target instanceof HTMLTextAreaElement)) go(at + (e.key === "ArrowDown" ? 1 : -1));
        break;
      case "Home":
      case "End":
        if (!caret && !(target instanceof HTMLInputElement && target.type === "range")) go(e.key === "Home" ? 0 : rows.length - 1);
        break;
      case "Delete":
        if (!caret) {
          const row = target.closest('[part~="row"]');
          this.#current.entries.find((entry) => entry.row === row)?.control?.reset();
        }
        break;
      case "ArrowLeft":
      case "ArrowRight": {
        const forward = e.key === "ArrowRight";
        if (target instanceof HTMLSelectElement) {
          e.preventDefault();
          const i = target.selectedIndex + (forward ? 1 : -1);
          if (i < 0 || i >= target.options.length) break;
          target.selectedIndex = i;
          target.dispatchEvent(new Event("input", { bubbles: true }));
        } else if (target.matches('[part~="submenu"]') && forward) {
          e.preventDefault();
          target.click();
        } else if (target instanceof HTMLButtonElement && !forward && this.#current.parent) {
          e.preventDefault();
          this.back();
        }
        break;
      }
      case "Enter":
        if (target instanceof HTMLInputElement && target.type === "checkbox") {
          e.preventDefault();
          target.click();
        }
        break;
    }
  }
}

function readView(): { open: boolean; path: string } | undefined {
  try {
    const raw = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "null") as unknown;
    return isRecord(raw) && typeof raw.open === "boolean" && typeof raw.path === "string" ? { open: raw.open, path: raw.path } : undefined;
  } catch {
    return undefined;
  }
}

function shown(read: MonitorRead): string {
  try {
    const v = read();
    if (typeof v === "number") return formatNumber(v, { maximumFractionDigits: 3 });
    if (typeof v === "string") return v;
    if (typeof v === "boolean" || v === undefined || v === null) return String(v);
    return JSON.stringify(v);
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

/** A values file's or preset's values, with nested objects, as copy as code writes them, flattened to keys. */
function flatten(values: Record<string, unknown>, prefix = ""): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(values)) {
    if (isRecord(v)) Object.assign(out, flatten(v, `${prefix}${k}/`));
    else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[`${prefix}${k}`] = v;
  }
  return out;
}

function editable(target: EventTarget | undefined): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return !["range", "checkbox", "radio", "button", "submit", "file"].includes(target.type);
  return target instanceof HTMLElement && target.isContentEditable;
}

function nextFrame(fn: (t: number) => void): ReturnType<typeof setTimeout> | number {
  return typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(() => fn(performance.now()), 16);
}

function cancelFrame(id: ReturnType<typeof setTimeout> | number): void {
  if (typeof cancelAnimationFrame === "function" && typeof id === "number") cancelAnimationFrame(id);
  else clearTimeout(id);
}

/** An empty container row in a menu, for a list the panel fills. */
function list(menu: DevMenu, key: string): HTMLElement {
  const container = element("div", { part: "list" });
  menu.place({ key: `list/${key}`, row: container });
  return container;
}

function buttons(actions: [string, () => void][]): HTMLElement {
  const row = element("div", { part: "actions" });
  for (const [text, run] of actions) {
    const b = element("button", { type: "button", part: "action" }, text);
    b.addEventListener("click", run);
    row.append(b);
  }
  return row;
}

/** A list's row: a label, and its buttons on the right. */
function listItem(label: string, actions: [string, () => void][]): HTMLElement {
  const row = item(label);
  row.setAttribute("part", "item row");
  row.append(buttons(actions));
  return row;
}

/** A menu's row of a label and buttons beneath it. */
function actions(menu: DevMenu, key: string, label: string, actions: [string, () => void][]): void {
  const row = element("div", { part: "group" });
  row.append(element("span", { part: "label" }, label), buttons(actions));
  menu.place({ key, row });
}

/**
 * Adds an `<irt-dev-panel>` to the page, or returns the one there. Pass its `dial` to `connect`
 * for its network settings, and set its `client` for its status and the room's saved states.
 */
export function devPanel(): DevPanel {
  let panel = document.querySelector("irt-dev-panel");
  if (!panel) {
    panel = document.createElement("irt-dev-panel");
    document.body.append(panel);
  }
  return panel;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string>, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text !== undefined) el.textContent = text;
  return el;
}

/** A row with its label on the left and a button the caller adds on the right. */
function item(label: string): HTMLElement {
  const row = element("div", { part: "item" });
  row.append(element("span", { part: "label" }, label));
  return row;
}

function field(label: string, input: HTMLElement, output?: HTMLElement): HTMLElement {
  const row = element("label", {});
  const head = element("span", { part: "field" });
  head.append(element("span", { part: "label" }, label));
  if (output) head.append(output);
  row.append(head, input);
  return row;
}

function note(menu: DevMenu, part = "note"): HTMLElement {
  const p = element("p", { part });
  menu.view.append(p);
  return p;
}

function choice<T extends string | number>(c: Choice<T>): { value: T; label: string } {
  return typeof c === "object" ? c : { value: c, label: String(c) };
}

function decimals(step: number): number {
  const s = String(step);
  return s.includes(".") ? s.length - s.indexOf(".") - 1 : 0;
}

function time(ms: number): string {
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "medium" }).format(ms);
}

function focusIn(row: HTMLElement | undefined): void {
  (row?.matches(FOCUSABLE) ? row : row?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
}

function deepActive(): HTMLElement | null {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLElement ? el : null;
}

if (typeof customElements !== "undefined" && !customElements.get("irt-dev-panel")) customElements.define("irt-dev-panel", DevPanel);
