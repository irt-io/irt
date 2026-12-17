import { type HandoffFailure, isBot, type LobbyState } from "@irtio/protocol";
import type { Handoff, IrtError } from "../client.js";
import type { PresenceEntry } from "../presence.js";
import { type AnyClient, displayName, frame, IrtElement, listen } from "./base.js";
import { defaultInviteLabels, type Invite, type InviteLabels } from "./invite.js";
import "./invite.js";

/**
 * The lobby's text, with its invite's. `countdown` has `{n}` for the seconds left, and each
 * failure is shown after a failed handoff until the next countdown.
 */
export interface LobbyLabels extends InviteLabels {
  waiting: string;
  countdown: string;
  handingOff: string;
  ready: string;
  notReady: string;
  isReady: string;
  start: string;
  cancel: string;
  you: string;
  bot: string;
  leader: string;
  makeLeader: string;
  unnamed: string;
  moving: string;
  players: string;
  failed: Record<HandoffFailure, string>;
}

export const defaultLobbyLabels: LobbyLabels = {
  ...defaultInviteLabels,
  waiting: "Waiting for players",
  countdown: "Starting in {n}…",
  handingOff: "Starting…",
  ready: "Ready",
  notReady: "Not ready",
  isReady: "ready",
  start: "Start",
  cancel: "Cancel",
  you: "you",
  bot: "bot",
  leader: "leader",
  makeLeader: "Make leader",
  unnamed: "Player",
  moving: "Joining the game…",
  players: "Players",
  failed: {
    players: "Not enough players were still here to start.",
    limit: "The game couldn't start: the project is at its room limit. Try again soon.",
    spending: "The game couldn't start: the project is over its spending limit.",
    unavailable: "The game couldn't start. Try again.",
  },
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-lobby": LobbyPanel;
  }
  interface HTMLElementEventMap {
    handoff: CustomEvent<Handoff>;
  }
}

const style = `
irt-invite::part(frame) { padding: 0; background: none; }
irt-invite::part(link) { display: none; }
[part~="phase"] { font-weight: 600; }
[part~="lobby-players"] { list-style: none; padding: 0; }
[part~="lobby-player"] { display: flex; align-items: center; justify-content: space-between; gap: var(--_gap); padding: 4px 0; }
[part~="bot"] { color: var(--_muted); }
[part~="make-leader"] { min-height: 32px; padding: 4px 10px; font-size: 0.875em; color: var(--_accent); background: transparent; border: 1px solid currentColor; }
[part~="failed"] { color: var(--_danger); }
`;

const html = frame(`
<irt-invite part="invite" exportparts="room, code, share-link, copy, qr, error: invite-error"></irt-invite>
<section part="lobby" hidden>
  <p part="phase" role="status"></p>
  <p part="players-label" id="lobby-players-label"></p>
  <ul part="lobby-players" aria-labelledby="lobby-players-label"></ul>
  <button part="ready" type="button" aria-pressed="false"></button>
  <button part="start" type="button" data-label="start"></button>
  <button part="cancel" type="button" data-label="cancel"></button>
  <p part="failed" role="alert"></p>
</section>
`);

/**
 * `<irt-lobby>`: an `<irt-invite>` with a lobby's players, who is ready and who leads, ready,
 * start and cancel buttons, a button for the leader to pass the lead, the countdown and why a
 * handoff failed. It fires `handoff` when the client follows one; the project takes the new
 * client from it.
 */
export class LobbyPanel extends IrtElement<LobbyLabels> {
  static observedAttributes = [...IrtElement.observedAttributes, "project", "qr", "share-params"];
  #client: AnyClient | undefined;
  #ticker: ReturnType<typeof setInterval> | undefined;
  #error = "";
  #moving = false;
  #invitedLabels: LobbyLabels | undefined;
  readonly #rows = new Map<string, { li: HTMLLIElement; name: HTMLSpanElement; lead?: HTMLButtonElement }>();

  constructor() {
    super(style, html, defaultLobbyLabels);
    this.find("ready").addEventListener("click", () => void this.#act((c) => c.setLobbyReady(!this.#ready(c))));
    this.find("start").addEventListener("click", () => void this.#act((c) => c.startCountdown()));
    this.find("cancel").addEventListener("click", () => void this.#act((c) => c.cancelCountdown()));
    this.find("lobby-players").addEventListener("click", (e) => {
      const player = (e.target as HTMLElement).closest<HTMLElement>("[data-player]")?.dataset.player;
      if (player) void this.#act((c) => c.lead(player));
    });
    this.renderNow();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    super.attributeChangedCallback(name, old, value);
    if (name === "dialog") return;
    if (value === null) this.invite.removeAttribute(name);
    else this.invite.setAttribute(name, value);
  }

  /** The invite inside, for the room and code to share. */
  get invite(): Invite {
    return this.root.querySelector("irt-invite")!;
  }

  get project(): string {
    return this.getAttribute("project") ?? "";
  }
  set project(value: string) {
    this.setAttribute("project", value);
  }

  /** The client connected to the lobby. */
  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    this.#error = "";
    this.#moving = false;
    // A client's room has no join code it can read, so the share link falls back to ?room=
    // until whoever made the room sets the invite's code.
    if (client?.id && this.invite.room !== client.id) {
      if (this.invite.room !== undefined) this.invite.code = null;
      this.invite.room = client.id;
    }
    if (client) {
      const update = () => this.update();
      this.watch("client", () => [
        listen(client, ["lobby"], () => {
          // A party's client stays open through the match, so its lobby moving on again means the
          // players are back.
          if (this.#moving && this.#back(client)) this.#moving = false;
          update();
        }),
        listen(client, ["open", "close"], update),
        listen(client.presence, ["join", "change", "leave", "leader"], update),
        listen(client, ["handoff"], (e) => this.#handedOff(client, (e as CustomEvent<Handoff>).detail)),
      ]);
      client.ready.then(update, update);
    } else {
      this.watch("client");
    }
    this.update();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.#ticker);
    this.#ticker = undefined;
  }

  /** A party's client stays open through its match, and its lobby is past the handoff. */
  #back(client: AnyClient): boolean {
    return client.readyState === "open" && client.lobby !== null && client.lobby !== undefined && client.lobby.phase !== "handing-off";
  }

  #ready(client: AnyClient): boolean {
    return client.lobby?.ready.includes(client.player) ?? false;
  }

  async #act(fn: (client: AnyClient) => Promise<void>): Promise<void> {
    const client = this.#client;
    if (!client) return;
    this.#error = "";
    try {
      await fn(client);
    } catch (e) {
      // The message names the call, which players don't need; a call the room never answered has no reason.
      this.#error = (e as IrtError).reason || (e as IrtError).message;
    }
    this.update();
  }

  #handedOff(client: AnyClient, h: Handoff): void {
    if (this.#client !== client) return;
    this.#moving = !h.error && !this.#back(client);
    if (h.error) this.#error = h.error.message;
    this.update();
    this.fire<Handoff>("handoff", h);
  }

  protected render(): void {
    const l = this.labels;
    if (this.#invitedLabels !== l) {
      this.invite.labels = l;
      this.#invitedLabels = l;
    }
    const client = this.#client;
    const lobby: LobbyState | undefined = client?.readyState === "closed" ? undefined : client?.lobby;
    this.find("lobby").hidden = !lobby && !this.#moving;
    const counting = lobby?.phase === "countdown" && lobby.startsAt !== null;
    if (counting && this.#ticker === undefined) this.#ticker = setInterval(() => this.#renderPhase(), 250);
    if (!counting && this.#ticker !== undefined) {
      clearInterval(this.#ticker);
      this.#ticker = undefined;
    }
    this.#renderPhase();
    this.find("players-label").textContent = lobby ? `${l.players} (${this.#count(client!)}/${lobby.max})` : l.players;
    const leader = !!client && client.presence.leader === client.player;
    const ready = !!client && this.#ready(client);
    const readyButton = this.find("ready");
    readyButton.textContent = ready ? l.notReady : l.ready;
    readyButton.setAttribute("aria-pressed", String(ready));
    readyButton.hidden = !lobby;
    this.find("start").hidden = !lobby || !leader || lobby.phase !== "waiting";
    this.find("cancel").hidden = !lobby || !leader || lobby.phase !== "countdown";
    const failed = this.#error || (lobby?.failed ? l.failed[lobby.failed] : "");
    if (this.find("failed").textContent !== failed) this.find("failed").textContent = failed;
    if (client && lobby) this.#renderPlayers(client, lobby, leader);
    this.find("lobby").querySelectorAll("button").forEach((b) => (b.disabled = lobby?.phase === "handing-off"));
  }

  #renderPhase(): void {
    const l = this.labels;
    const client = this.#client;
    const lobby = client?.readyState === "closed" ? undefined : client?.lobby;
    let phase = l.waiting;
    if (this.#moving) phase = l.moving;
    else if (lobby?.phase === "handing-off") phase = l.handingOff;
    else if (lobby?.phase === "countdown" && lobby.startsAt !== null) {
      const now = client!.serverTime() ?? Date.now();
      phase = l.countdown.replace("{n}", String(Math.max(0, Math.ceil((lobby.startsAt - now) / 1000))));
    }
    const phaseEl = this.find("phase");
    phaseEl.dataset.phase = this.#moving ? "moving" : (lobby?.phase ?? "");
    if (phaseEl.textContent !== phase) phaseEl.textContent = phase;
  }

  #count(client: AnyClient): number {
    return [...client.presence].filter((p) => p.connected).length;
  }

  // Rows are kept and moved only when out of order, so focus on a row's button survives updates.
  #renderPlayers(client: AnyClient, lobby: LobbyState, leading: boolean): void {
    const l = this.labels;
    const list = this.find("lobby-players");
    const entries = [...client.presence];
    for (const [id, row] of this.#rows) {
      if (entries.some((p) => p.player === id)) continue;
      row.li.remove();
      this.#rows.delete(id);
    }
    entries.forEach((p: PresenceEntry, i) => {
      let row = this.#rows.get(p.player);
      if (!row) {
        const li = document.createElement("li");
        const name = document.createElement("span");
        li.append(name);
        row = { li, name };
        this.#rows.set(p.player, row);
      }
      const you = p.player === client.player;
      const bot = isBot(p.player);
      const ready = lobby.ready.includes(p.player);
      const leader = p.player === client.presence.leader;
      row.li.setAttribute("part", ["lobby-player", you && "you", bot && "bot", ready && "is-ready", leader && "leader"].filter(Boolean).join(" "));
      const notes = [you && l.you, bot && l.bot, leader && l.leader, ready && l.isReady].filter(Boolean);
      row.name.textContent = displayName(p, l.unnamed) + (notes.length ? ` (${notes.join(", ")})` : "");
      if (leading && !you && !bot && p.connected) {
        if (!row.lead) {
          row.lead = document.createElement("button");
          row.lead.type = "button";
          row.lead.setAttribute("part", "make-leader");
          row.lead.dataset.player = p.player;
          row.li.append(row.lead);
        }
        row.lead.textContent = l.makeLeader;
      } else if (row.lead) {
        row.lead.remove();
        delete row.lead;
      }
      const at = list.children[i];
      if (at !== row.li) list.insertBefore(row.li, at ?? null);
    });
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-lobby")) customElements.define("irt-lobby", LobbyPanel);
