import type { RoomClient } from "../client.js";
import type { PresenceEntry } from "../presence.js";

// Importing a UI module where there's no DOM, as during server rendering, defines nothing.
const HTMLBase = typeof HTMLElement === "undefined" ? (class {} as typeof HTMLElement) : HTMLElement;

/** Labels as `labels` takes them: any keys, and any keys of a nested group such as the lobby's `failed`. */
export type LabelsInput<L> = { [K in keyof L]?: L[K] extends string ? string : Partial<L[K]> };

/** Every element's text has a label for its dialog's close button. */
export interface BaseLabels {
  close: string;
}

const light = {
  bg: "#fff",
  fg: "#1a1a1a",
  muted: "#666",
  accent: "#2456d6",
  "accent-fg": "#fff",
  danger: "#b3261e",
  good: "#1e7a3c",
  warn: "#9a5b00",
};

const dark = {
  bg: "#1f1f22",
  fg: "#ececec",
  muted: "#a3a3a3",
  accent: "#8aadff",
  "accent-fg": "#0b1a3d",
  danger: "#ff8a80",
  good: "#6fd08c",
  warn: "#f2b84b",
};

// The page's --irt-* properties inherit into the shadow root; setting them on :host would hide
// a value set on an ancestor, so the defaults go into private --_* properties instead.
const colors = (c: typeof light) =>
  Object.entries(c)
    .map(([k, v]) => `--_${k}: var(--irt-${k}, ${v});`)
    .join(" ");

/** Styles every element shares: the theme, controls, the frame, the dialog and the irt.io link. */
export const baseStyle = `
:host {
  ${colors(light)}
  --_radius: var(--irt-radius, 8px);
  --_gap: var(--irt-gap, 12px);
  color-scheme: light dark;
  accent-color: var(--_accent);
  display: block;
  box-sizing: border-box;
  max-width: 100%;
  color: var(--_fg);
  font: var(--irt-font, 16px/1.4 system-ui, sans-serif);
}
@media (prefers-color-scheme: dark) { :host { ${colors(dark)} } }
:host([hidden]), [hidden] { display: none !important; }
* { box-sizing: border-box; }
p, ul { margin: 0; }
[part~="frame"] { display: flex; flex-direction: column; gap: var(--_gap); padding: var(--_gap); border-radius: var(--_radius); background: var(--_bg); color: var(--_fg); }
section, form { display: flex; flex-wrap: wrap; align-items: center; gap: var(--_gap); }
label { display: flex; flex-direction: column; gap: 4px; flex: 1 1 12em; min-width: 0; color: var(--_muted); font-size: 0.875em; }
input, select { min-width: 0; min-height: 44px; padding: 8px; border: 1px solid var(--_muted); border-radius: calc(var(--_radius) / 2); font: inherit; font-size: 16px; color: var(--_fg); background: var(--_bg); }
button { min-height: 44px; padding: 8px 16px; border: 0; border-radius: calc(var(--_radius) / 2); font: inherit; color: var(--_accent-fg); background: var(--_accent); cursor: pointer; }
button:disabled { opacity: 0.6; cursor: progress; }
:focus-visible { outline: 2px solid var(--_accent); outline-offset: 2px; }
[part~="error"] { color: var(--_danger); }
[part~="error"]:empty { display: none; }
[part~="close"] { align-self: flex-end; min-width: 44px; padding: 8px; color: var(--_fg); background: transparent; font-size: 1.25em; line-height: 1; }
[part~="link"] { align-self: flex-end; margin-top: calc(var(--_gap) / -2); font-size: 0.75em; color: var(--_muted); text-decoration: none; }
[part~="link"]:hover { text-decoration: underline; }
dialog { padding: 0; border: 0; border-radius: var(--_radius); background: transparent; color: inherit; width: min(32em, calc(100vw - 32px)); max-height: calc(100dvh - 32px); }
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
`;

/** The irt.io link every element carries, in its bottom-right corner. */
export const link = `<a part="link" href="https://irt.io" target="_blank" rel="noopener">irt.io</a>`;

/** An element's content in its frame, with the close button its dialog shows and the link. */
export function frame(content: string): string {
  return `<div part="frame"><button part="close" type="button" hidden>×</button>${content}${link}</div>`;
}

/**
 * The base of the kit's elements: a shadow root with the theme, labels replaced by key, renders
 * batched to a microtask, and the `dialog` attribute, which moves the frame into a modal
 * `<dialog>` closed until `show()`.
 */
export abstract class IrtElement<L extends BaseLabels> extends HTMLBase {
  static observedAttributes = ["dialog"];
  protected readonly root: ShadowRoot;
  #defaults: L;
  #labels: L;
  #scheduled = false;
  #opener: HTMLElement | null = null;
  readonly #watched = new Map<string, () => (() => void)[]>();
  readonly #unwatch = new Map<string, (() => void)[]>();

  constructor(style: string, html: string, defaults: L) {
    super();
    this.#defaults = defaults;
    this.#labels = defaults;
    this.root = this.attachShadow({ mode: "open" });
    this.root.innerHTML = `<style>${baseStyle}${style}</style>${html}`;
    this.root.querySelector('[part~="close"]')?.addEventListener("click", () => this.close());
  }

  /** Text to replace, by key; the rest stay English. */
  get labels(): L {
    return this.#labels;
  }
  set labels(labels: LabelsInput<L>) {
    this.#labels = mergeLabels(this.#defaults, labels);
    this.update();
  }

  connectedCallback(): void {
    for (const [key, start] of this.#watched) if (!this.#unwatch.has(key)) this.#unwatch.set(key, start());
    // What the watched sources did while the element was out of the page went unheard.
    if (this.#watched.size) this.update();
  }

  disconnectedCallback(): void {
    for (const offs of this.#unwatch.values()) for (const off of offs) off();
    this.#unwatch.clear();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === "dialog") this.#layout(value !== null);
  }

  /** Opens the dialog, with the `dialog` attribute; focus returns to where it was on close. */
  show(): void {
    const dialog = this.#dialog();
    if (!dialog || dialog.open) return;
    this.#opener = deepActiveElement();
    dialog.showModal();
  }

  close(): void {
    const dialog = this.#dialog();
    if (dialog?.open) dialog.close();
  }

  /** Renders on the next microtask, once however many changes come before it. */
  protected update(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.renderNow();
    });
  }

  protected renderNow(): void {
    const l = this.#labels as unknown as Record<string, unknown>;
    this.root.querySelectorAll<HTMLElement>("[data-label]").forEach((el) => {
      const text = l[el.dataset.label!];
      if (typeof text === "string") el.textContent = text;
    });
    this.root.querySelector('[part~="close"]')?.setAttribute("aria-label", this.#labels.close);
    this.render();
  }

  protected abstract render(): void;

  /**
   * Keeps the subscriptions `start` returns, under `key`, while the element is in the page:
   * they end when it leaves and `start` runs again when it comes back. A later call with the same
   * key replaces them, and one without `start` ends them.
   */
  protected watch(key: string, start?: () => (() => void)[]): void {
    for (const off of this.#unwatch.get(key) ?? []) off();
    this.#unwatch.delete(key);
    if (!start) {
      this.#watched.delete(key);
      return;
    }
    this.#watched.set(key, start);
    if (this.isConnected) this.#unwatch.set(key, start());
  }

  protected find<T extends Element = HTMLElement>(part: string): T {
    return this.root.querySelector(`[part~="${part}"]`) as T;
  }

  /** Fires an event that leaves the shadow root and bubbles, as the elements' events all do. */
  protected fire<T>(type: string, detail: T): void {
    this.dispatchEvent(new CustomEvent<T>(type, { detail, bubbles: true, composed: true }));
  }

  #dialog(): HTMLDialogElement | null {
    return this.root.querySelector("dialog");
  }

  #layout(dialog: boolean): void {
    const frame = this.find("frame");
    const current = this.#dialog();
    this.find("close").hidden = !dialog;
    if (dialog && !current) {
      const d = document.createElement("dialog");
      d.setAttribute("part", "dialog");
      d.addEventListener("close", () => {
        this.#opener?.focus();
        this.#opener = null;
        this.dispatchEvent(new Event("close"));
      });
      frame.replaceWith(d);
      d.append(frame);
    } else if (!dialog && current) {
      current.close();
      current.replaceWith(frame);
    }
  }
}

function deepActiveElement(): HTMLElement | null {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLElement ? el : null;
}

function mergeLabels<L>(defaults: L, labels: LabelsInput<L>): L {
  const out = { ...defaults } as Record<string, unknown>;
  for (const [k, v] of Object.entries(labels)) {
    const d = out[k];
    out[k] = isRecord(v) && isRecord(d) ? { ...d, ...v } : v;
  }
  return out as L;
}

/** A number in the page's language, as `Intl.NumberFormat` formats it with `opts`. */
export function formatNumber(value: number, opts: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(document.documentElement.lang || undefined, opts).format(value);
}

/** The longest player name the kit takes or shows. */
export const NAME_LIMIT = 64;

/**
 * The room's name for the player, else the name it gave in its presence status, else `unnamed`
 * and the end of its player ID, so players without names can still be told apart.
 */
export function displayName(p: PresenceEntry, unnamed: string): string {
  if (p.name) return p.name;
  const name = isRecord(p.status) ? p.status.name : undefined;
  if (typeof name === "string" && name) return name.slice(0, NAME_LIMIT);
  const tag = p.player.replace(/^(guest|bot):/, "").slice(-4);
  return tag ? `${unnamed} ${tag}` : unnamed;
}

export type AnyClient = RoomClient<any, any, any>;

/** Listens to events of `types` on a client, its presence or voice until the returned function is called, for `watch`. */
export function listen(target: EventTarget, types: readonly string[], fn: (event: Event) => void): () => void {
  const listening = new AbortController();
  for (const type of types) target.addEventListener(type, fn, { signal: listening.signal });
  return () => listening.abort();
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// <irt-network> opens its details in a popover, not a dialog, so it would never close and leave.
type IrtTag = Exclude<{ [K in keyof HTMLElementTagNameMap]: HTMLElementTagNameMap[K] extends IrtElement<any> ? K : never }[keyof HTMLElementTagNameMap], "irt-network">;

/**
 * Appends one of the kit's elements to the page as a dialog, with `props` set on it, and shows
 * it. It's removed when it closes. Not for `<irt-network>`, which has no dialog.
 */
export function open<K extends IrtTag>(tagName: K, props: Partial<HTMLElementTagNameMap[K]> = {}): HTMLElementTagNameMap[K] {
  const el = document.createElement(tagName) as unknown as IrtElement<BaseLabels>;
  el.setAttribute("dialog", "");
  Object.assign(el, props);
  el.addEventListener("close", () => el.remove(), { once: true });
  document.body.append(el);
  el.show();
  return el as unknown as HTMLElementTagNameMap[K];
}
