import type { DriftVerdict } from "../drift.js";
import { type AnyClient, type BaseLabels, formatNumber, IrtElement } from "./base.js";

export interface DriftLabels extends BaseLabels {
  title: string;
  none: string;
  /** Shown for a prediction whose `find` hasn't found its entity. */
  waiting: string;
  rate: string;
  average: string;
  peak: string;
  last: string;
  mispredictions: string;
  /**
   * The line on the prediction's bubble: its members now and their peak, and `bubbleDrift`'s
   * verdict, its share of replays that moved a member, and the largest move lately.
   */
  bubble: (b: { members: string; membersPeak: string; verdict: string; rate: string; peak: string }) => string;
  verdicts: Record<DriftVerdict, string>;
  /** What a verdict usually means; `matched` has none. */
  hints: Record<Exclude<DriftVerdict, "matched">, string>;
}

export const defaultDriftLabels: DriftLabels = {
  close: "Close",
  title: "Prediction drift",
  none: "No predictions",
  waiting: "Waiting for the entity",
  rate: "Mispredicted",
  average: "Average",
  peak: "Peak",
  last: "Last",
  mispredictions: "Mispredictions",
  bubble: (b) => `Bubble: ${b.members} members (peak ${b.membersPeak}), ${b.verdict}, ${b.rate} moved, peak ${b.peak}`,
  verdicts: { matched: "Matched", jitter: "Jitter", diverging: "Diverging" },
  hints: {
    jitter: "Occasional mispredictions that render smooths: a late input, a remote entity the stepper reads that moved, a rule the room ran once or a physics contact.",
    diverging:
      "Most ticks mispredict, so the stepper and the room disagree: a step that reads something besides world, inputs, dt and tick, room code that moves the entity outside the stepper, or a rule only onTick applies. Physics bodies pushing or resting against others can mispredict too.",
  },
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-drift": DriftPanel;
  }
}

const style = `
[part~="frame"] { font-size: 0.875em; min-width: 16em; }
[part~="title"] { font-weight: 600; }
[part~="row"] { display: flex; flex-direction: column; gap: 4px; padding-left: 8px; border-left: 3px solid var(--_muted); }
[part~="row"][data-verdict="matched"] { border-color: var(--_good); }
[part~="row"][data-verdict="jitter"] { border-color: var(--_warn); }
[part~="row"][data-verdict="diverging"] { border-color: var(--_danger); }
[part~="verdict"] { font-weight: 600; }
[data-verdict="matched"] [part~="verdict"] { color: var(--_good); }
[data-verdict="jitter"] [part~="verdict"] { color: var(--_warn); }
[data-verdict="diverging"] [part~="verdict"] { color: var(--_danger); }
[part~="entity"], [part~="hint"], [part~="stepper"], [part~="bubble"] { color: var(--_muted); }
[part~="bubble"][data-verdict="diverging"] { color: var(--_danger); }
dl { display: grid; grid-template-columns: auto auto; gap: 2px var(--_gap); margin: 0; font-variant-numeric: tabular-nums; }
dt { color: var(--_muted); }
dd { margin: 0; text-align: end; }
`;

const html = `
<div part="frame">
  <button part="close" type="button" hidden>×</button>
  <p part="title" data-label="title"></p>
  <div part="rows"></div>
</div>
`;

/**
 * `<irt-drift>`: for development, the drift of each prediction a room client runs, with its
 * verdict, what that usually means, a line on its bubble, and its stepper's status line. Refreshes four times a second while it's in the page.
 */
export class DriftPanel extends IrtElement<DriftLabels> {
  #client: AnyClient | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor() {
    super(style, html, defaultDriftLabels);
    this.renderNow();
  }

  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    this.update();
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.#timer ??= setInterval(() => this.update(), 250);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  protected render(): void {
    const l = this.labels;
    const predictions = [...(this.#client?.predictions ?? [])];
    const rows = this.find("rows");
    if (predictions.length === 0) {
      const none = document.createElement("p");
      none.setAttribute("part", "none");
      none.textContent = l.none;
      rows.replaceChildren(none);
      return;
    }
    const num = (v: number) => formatNumber(v, { maximumSignificantDigits: 3 });
    rows.replaceChildren(
      ...predictions.map((p) => {
        const d = p.drift;
        const e = p.entity;
        const row = document.createElement("section");
        row.setAttribute("part", "row");
        row.dataset.verdict = d.verdict;
        const head = document.createElement("p");
        const verdict = document.createElement("span");
        verdict.setAttribute("part", "verdict");
        verdict.textContent = l.verdicts[d.verdict];
        const entity = document.createElement("span");
        entity.setAttribute("part", "entity");
        entity.textContent = e ? ` ${e.kind.name} ${e.id}` : ` ${l.waiting}`;
        head.append(verdict, entity);
        const list = document.createElement("dl");
        const pairs: [string, string, string][] = [
          ["rate", l.rate, formatNumber(d.rate, { style: "percent" })],
          ["average", l.average, num(d.average)],
          ["peak", l.peak, num(d.peak)],
          ["last", l.last, d.fields.length ? `${num(d.last)} (${d.fields.join(", ")})` : num(d.last)],
          ["mispredictions", l.mispredictions, formatNumber(p.mispredictions, {})],
        ];
        for (const [part, label, value] of pairs) {
          const dt = document.createElement("dt");
          dt.textContent = label;
          const dd = document.createElement("dd");
          dd.setAttribute("part", part);
          dd.textContent = value;
          list.append(dt, dd);
        }
        row.append(head, list);
        const b = p.bubbleDrift;
        // A game whose prediction never had members has no bubble to report.
        if (b && (b.membersPeak > 0 || b.peak > 0)) {
          const line = document.createElement("p");
          line.setAttribute("part", "bubble");
          line.dataset.verdict = b.verdict;
          line.textContent = l.bubble({
            members: formatNumber(b.members, {}),
            membersPeak: formatNumber(b.membersPeak, {}),
            verdict: l.verdicts[b.verdict],
            rate: formatNumber(b.rate, { style: "percent" }),
            peak: num(b.peak),
          });
          row.append(line);
        }
        const status = p.stepperStatus;
        if (status) {
          const line = document.createElement("p");
          line.setAttribute("part", "stepper");
          line.textContent = status;
          row.append(line);
        }
        if (d.verdict !== "matched") {
          const hint = document.createElement("p");
          hint.setAttribute("part", "hint");
          hint.textContent = l.hints[d.verdict];
          row.append(hint);
        }
        return row;
      }),
    );
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-drift")) customElements.define("irt-drift", DriftPanel);
