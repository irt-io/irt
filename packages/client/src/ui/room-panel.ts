import type { IrtError } from "../client.js";
import type { RoomCloseEvent, RoomOpenEvent } from "../events.js";
import type { PresenceEntry } from "../presence.js";
import { resolveProject } from "../url.js";
import { type AnyClient, displayName, frame, IrtElement, isRecord, listen, NAME_LIMIT } from "./base.js";
import { defaultFindLabels, type FindLabels, findActions, RoomFinder, type RoomJoinDetail } from "./find.js";
import { defaultInviteLabels, type Invite, type InviteLabels } from "./invite.js";
import "./invite.js";

/** The panel's text, with its invite's and buttons'. `closed` is followed by the reason. */
export interface RoomPanelLabels extends InviteLabels, FindLabels {
  idle: string;
  connecting: string;
  waking: string;
  open: string;
  reconnecting: string;
  closed: string;
  name: string;
  saveName: string;
  players: string;
  you: string;
  away: string;
  unnamed: string;
}

export const defaultRoomPanelLabels: RoomPanelLabels = {
  ...defaultInviteLabels,
  ...defaultFindLabels,
  idle: "Not in a room",
  connecting: "Connecting…",
  waking: "Starting the room…",
  open: "Connected",
  reconnecting: "Reconnecting…",
  closed: "Disconnected",
  name: "Your name",
  saveName: "Save",
  players: "Players",
  you: "you",
  away: "away",
  unnamed: "Player",
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-room-panel": RoomPanel;
  }
  interface HTMLElementEventMap {
    "name-change": CustomEvent<{ name: string }>;
  }
}

const style = `
irt-invite::part(frame) { padding: 0; background: none; }
irt-invite::part(link) { display: none; }
[part~="players"] { list-style: none; padding: 0; width: 100%; }
[part~="player"] { padding: 4px 0; }
[part~="away"] { color: var(--_muted); }
`;

const html = frame(`
<p part="status" role="status" data-status="idle"></p>
<irt-invite part="invite" exportparts="room, code, share-link, copy, qr"></irt-invite>
<form part="name-form">
  <label><span data-label="name"></span><input part="name" name="name" maxlength="${NAME_LIMIT}" autocomplete="nickname"></label>
  <button part="save-name" data-label="saveName"></button>
</form>
<section part="players-section" hidden>
  <p part="players-label" id="players-label" data-label="players"></p>
  <ul part="players" aria-labelledby="players-label"></ul>
</section>
${findActions}
`);

/**
 * `<irt-room-panel>`: an `<irt-invite>`, connection status, players and name entry, with buttons
 * to create, join by code and quick join. The panel finds the room; the project connects to the
 * room `room-join` names and sets `client`.
 */
export class RoomPanel extends IrtElement<RoomPanelLabels> {
  static observedAttributes = [...IrtElement.observedAttributes, "project", "qr", "share-params"];
  #client: AnyClient | undefined;
  #reason = "";
  /** The name submitted here, which outlives blocked storage until the page reloads. */
  #savedName = "";
  #invitedLabels: RoomPanelLabels | undefined;
  readonly #finder: RoomFinder;

  constructor() {
    super(style, html, defaultRoomPanelLabels);
    this.#finder = new RoomFinder(this, this.root, (found) => this.#show(found), () => this.renderNow());
    this.invite.addEventListener("room-join", (e) => this.#show(e.detail));
    this.find("name-form").addEventListener("submit", (e) => {
      e.preventDefault();
      this.#saveName(this.find<HTMLInputElement>("name").value);
    });
    this.renderNow();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    super.attributeChangedCallback(name, old, value);
    if (name === "dialog") return;
    if (value === null) this.invite.removeAttribute(name);
    else this.invite.setAttribute(name, value);
    if (name === "project") this.find<HTMLInputElement>("name").value = this.playerName;
  }

  /** The invite inside, which shows the room's code, share link and QR code. */
  get invite(): Invite {
    return this.root.querySelector("irt-invite")!;
  }

  get project(): string {
    return this.getAttribute("project") ?? "";
  }
  set project(value: string) {
    this.setAttribute("project", value);
  }

  /** The client the panel shows the status and players of. */
  get client(): AnyClient | undefined {
    return this.#client;
  }
  set client(client: AnyClient | undefined) {
    this.#client = client;
    this.#reason = "";
    if (client) {
      const update = () => this.update();
      const restored = () => {
        this.#applyName();
        update();
      };
      const presence = client.presence;
      this.watch("client", () => [
        listen(client, ["waking", "reconnecting"], update),
        // The first open is the ready below, which also covers a client that was open already.
        listen(client, ["open"], (e) => (e as RoomOpenEvent).reconnected && restored()),
        listen(client, ["close"], (e) => this.#closed(client, (e as RoomCloseEvent).error)),
        listen(presence, ["join", "change", "leave"], update),
      ]);
      client.ready.then(
        () => this.#client === client && restored(),
        (e: IrtError) => this.#closed(client, e),
      );
    } else {
      this.watch("client");
    }
    this.update();
  }

  /** The room shown and linked to, as the invite's. Set by the panel's buttons and share links, or by the project. */
  get room(): string | undefined {
    return this.invite.room;
  }
  set room(room: string | undefined) {
    this.invite.room = room;
  }

  get code(): string | null {
    return this.invite.code;
  }
  set code(code: string | null) {
    this.invite.code = code;
  }

  get link(): string {
    return this.invite.link;
  }

  /**
   * The local player's name, kept per project. Each tab keeps its own in sessionStorage, so a name
   * typed in another tab doesn't rename this tab's player; the last one typed in any tab, kept in
   * localStorage, is a new tab's.
   */
  get playerName(): string {
    try {
      const key = this.#nameKey();
      return sessionStorage.getItem(key) ?? localStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.find<HTMLInputElement>("name").value = this.playerName;
  }

  /** Keyed by the project's slug, from the panel's project URL, else its client's. */
  #nameKey(): string {
    const project = this.getAttribute("project") ?? this.#client?.project;
    let slug = "";
    try {
      if (project) slug = resolveProject(project).slug;
    } catch {
      // A project attribute that isn't a URL keeps the name unkeyed until it's fixed.
    }
    return `irt.name.${slug}`;
  }

  #show(found: RoomJoinDetail): void {
    this.invite.room = found.room;
    this.invite.code = found.joinCode;
  }

  #closed(client: AnyClient, e: IrtError | undefined): void {
    if (this.#client !== client) return;
    this.#reason = e?.message ?? "";
    this.update();
  }

  #saveName(value: string): void {
    const name = value.trim().slice(0, NAME_LIMIT);
    this.find<HTMLInputElement>("name").value = name;
    this.#savedName = name;
    try {
      sessionStorage.setItem(this.#nameKey(), name);
      localStorage.setItem(this.#nameKey(), name);
    } catch {
      // Blocked storage; #savedName still reaches the room through presence, until a reload.
    }
    this.#applyName(name);
    this.fire("name-change", { name });
  }

  /**
   * Presence names are the room's to set, so the player's chosen name goes in its presence
   * status as `name`, beside whatever else the project keeps there, and is shown until the room
   * sets a name of its own. Status doesn't outlive a connection's presence, so it's sent again
   * after every resync.
   */
  #applyName(name = this.playerName || this.#savedName): void {
    const me = this.#client?.presence.me;
    if (!me || !name) return;
    const status = isRecord(me.status) ? me.status : {};
    if (status.name === name) return;
    this.#client!.presence.setStatus({ ...status, name });
    this.update();
  }

  protected render(): void {
    const l = this.labels;
    if (this.#invitedLabels !== l) {
      this.invite.labels = l;
      this.#invitedLabels = l;
    }
    const client = this.#client;
    const status = client?.readyState ?? "idle";
    const text = !client ? l.idle : status === "closed" ? (this.#reason ? `${l.closed}: ${this.#reason}` : l.closed) : l[status];
    const statusEl = this.find("status");
    statusEl.dataset.status = status;
    // Rewriting the same text would make screen readers announce it again.
    if (statusEl.textContent !== text) statusEl.textContent = text;

    const inRoom = !!client && status !== "closed";
    this.find("players-section").hidden = !client;
    this.find("actions").hidden = inRoom;
    this.#finder.render();
    if (client) this.#renderPlayers(client);
  }

  #renderPlayers(client: AnyClient): void {
    const l = this.labels;
    const items = [...client.presence].map((p: PresenceEntry) => {
      const li = document.createElement("li");
      const you = p.player === client.player;
      li.setAttribute("part", ["player", you && "you", !p.connected && "away"].filter(Boolean).join(" "));
      const notes = [you && l.you, !p.connected && l.away].filter(Boolean);
      li.textContent = displayName(p, l.unnamed) + (notes.length ? ` (${notes.join(", ")})` : "");
      return li;
    });
    this.find("players").replaceChildren(...items);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-room-panel")) customElements.define("irt-room-panel", RoomPanel);
