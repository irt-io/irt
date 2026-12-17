import type { PresenceEntry } from "../presence.js";
import type { Voice } from "../voice.js";
import { type AnyClient, type BaseLabels, displayName, formatNumber, frame, IrtElement, listen } from "./base.js";

/** The voice chat's text, for translating it. */
export interface VoiceChatLabels extends BaseLabels {
  title: string;
  empty: string;
  unnamed: string;
  speaking: string;
  muted: string;
  volume: string;
  block: string;
  unblock: string;
  report: string;
  play: string;
}

export const defaultVoiceChatLabels: VoiceChatLabels = {
  close: "Close",
  title: "Voice chat",
  empty: "No one else is in voice",
  unnamed: "Player",
  speaking: "speaking",
  muted: "microphone off",
  volume: "Volume",
  block: "Mute",
  unblock: "Unmute",
  report: "Report",
  play: "Tap to hear voice chat",
};

/** The `report` event's detail: who the player reported, by ID and presence name. */
export interface VoiceReportDetail {
  player: string;
  name: string;
}

declare global {
  interface HTMLElementTagNameMap {
    "irt-voice-chat": VoiceChat;
  }
  interface HTMLElementEventMap {
    report: CustomEvent<VoiceReportDetail>;
  }
}

const style = `
ul { list-style: none; padding: 0; display: flex; flex-direction: column; gap: calc(var(--_gap) / 2); }
li { display: flex; flex-wrap: wrap; align-items: center; gap: calc(var(--_gap) / 2) var(--_gap); }
li + li { padding-top: calc(var(--_gap) / 2); border-top: 1px solid color-mix(in srgb, var(--_muted) 30%, transparent); }
[part~="speaking"] { flex: none; width: 10px; height: 10px; border-radius: 50%; background: color-mix(in srgb, var(--_muted) 40%, transparent); }
[part~="player"][data-speaking] [part~="speaking"] { background: var(--_good); box-shadow: 0 0 0 3px color-mix(in srgb, var(--_good) 35%, transparent); }
[part~="name"] { flex: 1 1 8em; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[part~="player"][data-muted] [part~="name"], [part~="player"][data-blocked] [part~="name"] { color: var(--_muted); }
[part~="volume"] { flex: 1 1 6em; min-height: 44px; padding: 0; border: 0; background: transparent; }
[part~="block"], [part~="report"] { padding: 8px 12px; color: var(--_fg); background: transparent; border: 1px solid var(--_muted); }
[part~="block"][aria-pressed="true"] { color: var(--_accent-fg); background: var(--_danger); border-color: var(--_danger); }
[part~="report"] { color: var(--_danger); }
[part~="empty"] { color: var(--_muted); }
[part~="play"] { align-self: flex-start; }
`;

const html = frame(`
<h2 part="title" data-label="title" style="margin:0;font-size:1.125em"></h2>
<button part="play" type="button" data-label="play" hidden></button>
<ul part="players"></ul>
<p part="empty" data-label="empty"></p>
`);

interface Row {
  li: HTMLLIElement;
  state: HTMLElement;
  name: HTMLElement;
  volume: HTMLInputElement;
  block: HTMLButtonElement;
  report: HTMLButtonElement;
}

/**
 * `<irt-voice-chat>`: the other players on the voice server, each with a speaking indicator, a volume
 * slider and a mute button, which blocks them for this player only. A report button shows only
 * while the page listens for `report` on the element, and a button asking the player to tap shows
 * while the browser blocks voice until they do.
 */
export class VoiceChat extends IrtElement<VoiceChatLabels> {
  #client: AnyClient | undefined;
  #voice: Voice | undefined;
  readonly #rows = new Map<string, Row>();
  readonly #reportListeners = new Set<unknown>();

  constructor() {
    super(style, html, defaultVoiceChatLabels);
    this.renderNow();
  }

  /** The client whose presence names the players and orders them. */
  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    const update = () => this.update();
    this.watch("client", client && (() => [listen(client.presence, ["join", "change", "leave"], update)]));
    this.update();
  }

  /** The voice whose participants are listed, with their volumes, mutes and speaking indicators; from `joinVoice`. */
  get voice(): Voice | undefined {
    return this.#voice;
  }
  set voice(voice: Voice | undefined) {
    this.#voice = voice;
    const update = () => this.update();
    this.watch("voice", voice && (() => [listen(voice, ["participants", "speaking", "mutedPlayers", "canPlayAudio"], update)]));
    this.update();
  }

  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: VoiceChat, ev: HTMLElementEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void {
    super.addEventListener(type, listener, options);
    if (type === "report") {
      this.#reportListeners.add(listener);
      this.update();
    }
  }

  removeEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: VoiceChat, ev: HTMLElementEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void {
    super.removeEventListener(type, listener, options);
    if (type === "report") {
      this.#reportListeners.delete(listener);
      this.update();
    }
  }

  protected render(): void {
    const l = this.labels;
    const client = this.#client;
    const voice = this.#voice;
    const others = client && voice ? [...client.presence].filter((p: PresenceEntry) => p.player !== client.player && p.connected && voice.participants.has(p.player)) : [];
    for (const [id, row] of this.#rows) {
      if (others.some((p) => p.player === id)) continue;
      row.li.remove();
      this.#rows.delete(id);
    }
    const list = this.find("players");
    others.forEach((p, i) => {
      const row = this.#rows.get(p.player) ?? this.#row(p.player);
      const name = displayName(p, l.unnamed);
      const speaking = !!voice?.speaking.has(p.player);
      const muted = !!voice?.mutedPlayers.has(p.player);
      const blocked = !!voice?.blocked.has(p.player);
      row.li.toggleAttribute("data-speaking", speaking && !blocked);
      row.li.toggleAttribute("data-muted", muted);
      row.li.toggleAttribute("data-blocked", blocked);
      row.li.dataset.player = p.player;
      row.name.textContent = name;
      const state = blocked ? "" : speaking ? l.speaking : muted ? l.muted : "";
      row.state.setAttribute("aria-label", state);
      row.state.toggleAttribute("aria-hidden", !state);
      const volume = voice?.volume(p.player) ?? 1;
      // Rewriting a slider's value while it's dragged makes it jump back.
      if (this.root.activeElement !== row.volume) row.volume.value = String(Math.round(volume * 100));
      row.volume.setAttribute("aria-label", `${l.volume}: ${name}`);
      row.volume.setAttribute("aria-valuetext", formatNumber(volume, { style: "percent" }));
      row.volume.disabled = !voice || blocked;
      row.block.textContent = blocked ? l.unblock : l.block;
      row.block.setAttribute("aria-pressed", String(blocked));
      row.block.setAttribute("aria-label", `${blocked ? l.unblock : l.block}: ${name}`);
      row.block.disabled = !voice;
      row.report.textContent = l.report;
      row.report.setAttribute("aria-label", `${l.report}: ${name}`);
      row.report.hidden = this.#reportListeners.size === 0;
      // Moving a row that's in place would blur its focused slider or button.
      const at = list.children[i];
      if (at !== row.li) list.insertBefore(row.li, at ?? null);
    });
    this.find("empty").hidden = others.length > 0;
    // Voice plays on any gesture in the page, this button's click included. A Voice from before
    // canPlayAudio has it undefined.
    this.find("play").hidden = voice?.canPlayAudio !== false;
  }

  #row(player: string): Row {
    const li = document.createElement("li");
    li.setAttribute("part", "player");
    li.innerHTML = `<span part="speaking" role="img"></span><span part="name"></span><input part="volume" type="range" min="0" max="100" step="1"><button part="block" type="button"></button><button part="report" type="button"></button>`;
    const row: Row = {
      li,
      state: li.querySelector('[part~="speaking"]')!,
      name: li.querySelector('[part~="name"]')!,
      volume: li.querySelector('[part~="volume"]')!,
      block: li.querySelector('[part~="block"]')!,
      report: li.querySelector('[part~="report"]')!,
    };
    row.volume.addEventListener("input", () => {
      this.#voice?.setVolume(player, Number(row.volume.value) / 100, false);
      row.volume.setAttribute("aria-valuetext", formatNumber(Number(row.volume.value) / 100, { style: "percent" }));
    });
    row.volume.addEventListener("change", () => this.#voice?.setVolume(player, Number(row.volume.value) / 100));
    row.block.addEventListener("click", () => {
      const voice = this.#voice;
      if (!voice) return;
      voice.setBlocked(player, !voice.blocked.has(player));
      this.update();
    });
    row.report.addEventListener("click", () => {
      const p = [...(this.#client?.presence ?? [])].find((e: PresenceEntry) => e.player === player);
      this.fire<VoiceReportDetail>("report", { player, name: p ? displayName(p, this.labels.unnamed) : this.labels.unnamed });
    });
    this.#rows.set(player, row);
    return row;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-voice-chat")) customElements.define("irt-voice-chat", VoiceChat);
