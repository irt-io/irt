import { type AnyClient, type BaseLabels, formatNumber, frame, IrtElement, listen } from "./base.js";

/** The join loader's text. `joined` and `started` have `{time}` for how long it took. */
export interface JoinLoaderLabels extends BaseLabels {
  connecting: string;
  waking: string;
  reconnecting: string;
  joined: string;
  started: string;
}

export const defaultJoinLoaderLabels: JoinLoaderLabels = {
  close: "Close",
  connecting: "Joining…",
  waking: "Starting the room…",
  reconnecting: "Reconnecting…",
  joined: "Joined in {time}",
  started: "Room started in {time}",
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-join-loader": JoinLoader;
  }
}

/** How long the time it took stays up before it fades. */
const SHOWN_FOR = 3000;

const style = `
:host { display: inline-block; }
[part~="frame"] { flex-direction: row; flex-wrap: wrap; align-items: center; transition: opacity 0.4s, visibility 0s; }
[part~="frame"][data-state="faded"] { opacity: 0; visibility: hidden; transition: opacity 0.4s, visibility 0s 0.4s; }
[part~="frame"][data-state="idle"] { display: none; }
[part~="link"] { margin: 0 0 0 auto; }
[part~="spinner"] { width: 1em; height: 1em; border: 2px solid var(--_muted); border-top-color: var(--_accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
[part~="frame"]:not([data-state="joining"]) [part~="spinner"] { display: none; }
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { [part~="spinner"] { animation-duration: 2.4s; } [part~="frame"] { transition: none; } }
`;

/** A time in milliseconds under a second, else in seconds to one decimal, in the page's language. */
function duration(ms: number): string {
  if (ms < 1000) return formatNumber(Math.round(ms), { style: "unit", unit: "millisecond", unitDisplay: "short" });
  return formatNumber(ms / 1000, { style: "unit", unit: "second", unitDisplay: "short", maximumFractionDigits: 1 });
}

/**
 * `<irt-join-loader>`: a small animation while its client connects, reconnects or waits for the
 * room to start, then how long joining took, which fades after a few seconds.
 */
export class JoinLoader extends IrtElement<JoinLoaderLabels> {
  #client: AnyClient | undefined;
  #joined = false;
  #fade: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    super(style, frame(`<span part="spinner" aria-hidden="true"></span><p part="text" role="status"></p>`), defaultJoinLoaderLabels);
    this.renderNow();
  }

  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    clearTimeout(this.#fade);
    this.#client = client;
    this.#joined = false;
    if (client) {
      const update = () => this.update();
      const joined = () => {
        if (this.#client !== client) return;
        this.#joined = true;
        clearTimeout(this.#fade);
        this.#fade = setTimeout(() => {
          this.#joined = false;
          this.update();
        }, SHOWN_FOR);
        this.update();
      };
      this.watch("client", () => [listen(client, ["waking", "reconnecting", "close"], update), listen(client, ["open"], joined)]);
      client.ready.then(joined, update);
    } else {
      this.watch("client");
    }
    this.update();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.#fade);
  }

  protected render(): void {
    const l = this.labels;
    const client = this.#client;
    const status = client?.readyState;
    const joining = status === "connecting" || status === "waking" || status === "reconnecting";
    const joinTime = client?.joinTime;
    let state = "idle";
    let text = "";
    if (joining) {
      state = "joining";
      text = l[status];
    } else if (status === "open" && joinTime) {
      state = this.#joined ? "joined" : "faded";
      text = (joinTime.started ? l.started : l.joined).replace("{time}", duration(joinTime.ms));
    }
    this.find("frame").dataset.state = state;
    const el = this.find("text");
    if (el.textContent !== text) el.textContent = text;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-join-loader")) customElements.define("irt-join-loader", JoinLoader);
