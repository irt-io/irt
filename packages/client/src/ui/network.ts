import type { TransportKind } from "../transport.js";
import { type AnyClient, type BaseLabels, formatNumber, IrtElement, link, listen } from "./base.js";

/** The network indicator's text. `signal` names the bars for screen readers, with `{n}` of 4. */
export interface NetworkLabels extends BaseLabels {
  signal: string;
  details: string;
  transport: string;
  rtt: string;
  jitter: string;
  in: string;
  out: string;
  offline: string;
  kinds: Record<TransportKind | "unknown", string>;
}

export const defaultNetworkLabels: NetworkLabels = {
  close: "Close",
  signal: "Connection {n} of 4",
  details: "Connection",
  transport: "Transport",
  rtt: "Round trip",
  jitter: "Jitter",
  in: "In",
  out: "Out",
  offline: "Reconnecting",
  kinds: { webtransport: "WebTransport", websocket: "WebSocket", unknown: "Other" },
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-network": NetworkIndicator;
  }
}

const style = `
:host { display: inline-block; }
[part~="indicator"] { display: inline-flex; align-items: flex-end; gap: 6px; min-height: 32px; padding: 4px 8px; color: var(--_fg); background: var(--_bg); font-size: 0.75em; font-variant-numeric: tabular-nums; }
[part~="bars"] { display: inline-flex; align-items: flex-end; gap: 2px; height: 14px; }
[part~="bar"] { width: 3px; border-radius: 1px; background: var(--_muted); opacity: 0.35; }
[part~="bar"]:nth-child(1) { height: 25%; }
[part~="bar"]:nth-child(2) { height: 50%; }
[part~="bar"]:nth-child(3) { height: 75%; }
[part~="bar"]:nth-child(4) { height: 100%; }
[part~="lit"] { opacity: 1; }
[data-signal="4"] [part~="lit"], [data-signal="3"] [part~="lit"] { background: var(--_good); }
[data-signal="2"] [part~="lit"] { background: var(--_warn); }
[data-signal="1"] [part~="lit"] { background: var(--_danger); }
[part~="details"] { margin: 0; border: 0; padding: var(--_gap); border-radius: var(--_radius); background: var(--_bg); color: var(--_fg); box-shadow: 0 4px 24px rgb(0 0 0 / 0.25); min-width: 14em; }
[part~="details"]:popover-open { display: flex; flex-direction: column; gap: calc(var(--_gap) / 2); }
dl { display: grid; grid-template-columns: auto auto; gap: 4px var(--_gap); margin: 0; font-variant-numeric: tabular-nums; }
dt { color: var(--_muted); }
dd { margin: 0; text-align: end; }
[part~="details"] [part~="close"] { position: absolute; top: 4px; right: 4px; }
`;

const html = `
<button part="indicator" type="button" data-signal="0" popovertarget="details">
  <span part="bars" aria-hidden="true"><span part="bar"></span><span part="bar"></span><span part="bar"></span><span part="bar"></span></span>
  <span part="rtt-short"></span>
</button>
<div part="details" popover id="details">
  <button part="close" type="button">×</button>
  <p part="title" data-label="details"></p>
  <dl>
    <dt data-label="transport"></dt><dd part="transport"></dd>
    <dt data-label="rtt"></dt><dd part="rtt"></dd>
    <dt data-label="jitter"></dt><dd part="jitter"></dd>
    <dt data-label="in"></dt><dd part="in"></dd>
    <dt data-label="out"></dt><dd part="out"></dd>
  </dl>
  ${link}
</div>
`;

/** Signal bars for a round trip: 4 under 80 ms, 3 under 150, 2 under 250, else 1. */
export function signalBars(rtt: number): number {
  return rtt < 80 ? 4 : rtt < 150 ? 3 : rtt < 250 ? 2 : 1;
}

/**
 * `<irt-network>`: signal bars and the round trip, small enough for a corner of the canvas.
 * Clicking it opens the transport, round trip, jitter and traffic per second in a popover;
 * `show()` and `close()` open and close that popover rather than a dialog.
 */
export class NetworkIndicator extends IrtElement<NetworkLabels> {
  static observedAttributes: string[] = [];
  #client: AnyClient | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #last = { at: 0, in: 0, out: 0 };
  #rate = { in: 0, out: 0 };
  readonly #onMove = () => this.#place();

  constructor() {
    super(style, html, defaultNetworkLabels);
    // A popover opens in the middle of the window, or at its corner once its margin is set,
    // rather than beside what opened it; anchor positioning isn't in every browser.
    this.find("details").addEventListener("toggle", (e) => {
      const open = (e as ToggleEvent).newState === "open";
      if (open) this.#place();
      this.#follow(open);
    });
    this.renderNow();
  }

  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    this.#rate = { in: 0, out: 0 };
    if (client) {
      this.#mark(client);
      const update = () => this.update();
      this.watch("client", () => [listen(client, ["waking", "reconnecting", "open", "close"], update)]);
      client.ready.then(update, update);
    } else {
      this.watch("client");
    }
    this.update();
  }

  connectedCallback(): void {
    super.connectedCallback();
    // Traffic is counted over one-second windows, which also refresh the round trip shown.
    this.#timer ??= setInterval(() => this.#sample(), 1000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#follow(false);
  }

  show(): void {
    this.find("details").showPopover();
  }

  close(): void {
    this.find("details").hidePopover();
  }

  /** Puts the details below the indicator, or above it when there's no room below, inside the window. */
  #place(): void {
    const details = this.find("details");
    const at = this.find("indicator").getBoundingClientRect();
    const size = details.getBoundingClientRect();
    const gap = 4;
    const edge = 8;
    const below = at.bottom + gap;
    const top = below + size.height <= innerHeight - edge ? below : Math.max(edge, at.top - gap - size.height);
    const left = Math.max(edge, Math.min(at.right - size.width, innerWidth - edge - size.width));
    details.style.inset = "auto";
    details.style.top = `${top}px`;
    details.style.left = `${left}px`;
  }

  #follow(on: boolean): void {
    if (on) {
      addEventListener("resize", this.#onMove);
      addEventListener("scroll", this.#onMove, { capture: true, passive: true });
    } else {
      removeEventListener("resize", this.#onMove);
      removeEventListener("scroll", this.#onMove, { capture: true });
    }
  }

  #mark(client: AnyClient): void {
    this.#last = { at: performance.now(), in: client.stats.bytesIn, out: client.stats.bytesOut };
  }

  #sample(): void {
    const client = this.#client;
    if (!client) return;
    const prev = this.#last;
    this.#mark(client);
    const seconds = (this.#last.at - prev.at) / 1000;
    if (seconds > 0) this.#rate = { in: (this.#last.in - prev.in) / seconds, out: (this.#last.out - prev.out) / seconds };
    this.update();
  }

  protected render(): void {
    const l = this.labels;
    const client = this.#client;
    const open = client?.readyState === "open";
    const bars = open ? signalBars(client.rtt) : 0;
    const indicator = this.find("indicator");
    indicator.dataset.signal = String(bars);
    indicator.setAttribute("aria-label", open ? l.signal.replace("{n}", String(bars)) : l.offline);
    this.root.querySelectorAll('[part~="bar"]').forEach((bar, i) => bar.setAttribute("part", i < bars ? "bar lit" : "bar"));
    const ms = (v: number) => formatNumber(Math.round(v), { style: "unit", unit: "millisecond", unitDisplay: "short" });
    const kbps = (v: number) => formatNumber(v / 1000, { style: "unit", unit: "kilobyte-per-second", unitDisplay: "short", maximumFractionDigits: 1 });
    this.find("rtt-short").textContent = open ? ms(client.rtt) : "";
    this.find("transport").textContent = client ? l.kinds[client.transportKind ?? "unknown"] : "";
    this.find("rtt").textContent = open ? ms(client.rtt) : "";
    this.find("jitter").textContent = open ? ms(client.jitter) : "";
    this.find("in").textContent = client ? kbps(this.#rate.in) : "";
    this.find("out").textContent = client ? kbps(this.#rate.out) : "";
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-network")) customElements.define("irt-network", NetworkIndicator);
