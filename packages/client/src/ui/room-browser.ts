import { listPublic, type PublicRoom } from "../http.js";
import { type BaseLabels, formatNumber, frame, IrtElement, isRecord } from "./base.js";
import { defaultFindLabels, failure, type FindLabels, findActions, RoomFinder, target } from "./find.js";

/** The room browser's text, with its buttons'. `players` has `{n}` and `{max}`. */
export interface RoomBrowserLabels extends BaseLabels, FindLabels {
  title: string;
  refresh: string;
  loading: string;
  empty: string;
  players: string;
  joinRoom: string;
  full: string;
}

export const defaultRoomBrowserLabels: RoomBrowserLabels = {
  ...defaultFindLabels,
  close: "Close",
  title: "Public rooms",
  refresh: "Refresh",
  loading: "Loading…",
  empty: "No public rooms right now",
  players: "{n}/{max}",
  joinRoom: "Join",
  full: "Full",
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-room-browser": RoomBrowser;
  }
}

const style = `
[part~="header"] { justify-content: space-between; }
[part~="title"] { font-weight: 600; }
[part~="refresh"] { color: var(--_accent); background: transparent; border: 1px solid currentColor; }
[part~="rooms"] { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; max-height: 50vh; overflow-y: auto; }
[part~="room"] { display: flex; align-items: center; gap: var(--_gap); padding: 4px 0; }
[part~="room-name"] { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[part~="room-players"] { color: var(--_muted); font-variant-numeric: tabular-nums; }
[part~="empty"] { color: var(--_muted); }
`;

const html = frame(`
<section part="header">
  <p part="title" id="rooms-title" data-label="title"></p>
  <button part="refresh" type="button" data-label="refresh"></button>
</section>
<p part="empty" role="status"></p>
<ul part="rooms" aria-labelledby="rooms-title"></ul>
${findActions}
`);

/**
 * `<irt-room-browser>`: the project's public rooms of its `type` attribute, else every type, each
 * with its players out of its maximum and a join button, with refresh, create, join by code and
 * quick join. A room's `meta.name`, when it's a string, labels it, else its ID. The list is
 * fetched when the browser is added to the page or its dialog opens, and on refresh; the
 * router limits how often. Joining fires `room-join`.
 */
export class RoomBrowser extends IrtElement<RoomBrowserLabels> {
  static observedAttributes = [...IrtElement.observedAttributes, "type"];
  #rooms: PublicRoom[] | undefined;
  #loading = false;
  #error = "";
  readonly #finder: RoomFinder;

  constructor() {
    super(style, html, defaultRoomBrowserLabels);
    this.#finder = new RoomFinder(this, this.root, () => {}, () => this.renderNow(), true);
    this.find("refresh").addEventListener("click", () => void this.refresh());
    this.find("rooms").addEventListener("click", (e) => {
      const room = (e.target as HTMLElement).closest<HTMLElement>("[data-room]")?.dataset.room;
      const url = this.#rooms?.find((r) => r.id === room)?.url;
      if (room && url) void this.#finder.find(async () => ({ room, url, joinCode: null }));
    });
    this.renderNow();
  }

  get project(): string {
    return this.getAttribute("project") ?? "";
  }
  set project(value: string) {
    this.setAttribute("project", value);
  }

  /** The rooms last listed; undefined before the first list. */
  get rooms(): readonly PublicRoom[] | undefined {
    return this.#rooms;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (!this.hasAttribute("dialog")) void this.refresh();
  }

  show(): void {
    super.show();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.#loading) return;
    this.#loading = true;
    this.#error = "";
    this.update();
    try {
      this.#rooms = await listPublic({ ...target(this), type: this.getAttribute("type") ?? undefined });
    } catch (e) {
      this.#error = failure(e);
    } finally {
      this.#loading = false;
      this.update();
    }
  }

  protected render(): void {
    const l = this.labels;
    const rooms = this.#rooms ?? [];
    this.find("rooms").setAttribute("aria-busy", String(this.#loading));
    const empty = this.#loading ? l.loading : this.#rooms && rooms.length === 0 ? l.empty : "";
    if (this.find("empty").textContent !== empty) this.find("empty").textContent = empty;
    const count = (n: number) => formatNumber(n, {});
    const items = rooms.map((r) => {
      const li = document.createElement("li");
      li.setAttribute("part", "room");
      const name = document.createElement("span");
      name.setAttribute("part", "room-name");
      name.textContent = isRecord(r.meta) && typeof r.meta.name === "string" && r.meta.name ? r.meta.name : r.id;
      const players = document.createElement("span");
      players.setAttribute("part", "room-players");
      players.textContent = l.players.replace("{n}", count(r.players)).replace("{max}", count(r.maxPlayers));
      const join = document.createElement("button");
      join.type = "button";
      join.setAttribute("part", "join-room");
      join.dataset.room = r.id;
      const full = r.players >= r.maxPlayers;
      if (full) join.dataset.full = "";
      join.textContent = full ? l.full : l.joinRoom;
      li.append(name, players, join);
      return li;
    });
    this.find("rooms").replaceChildren(...items);
    this.find<HTMLButtonElement>("refresh").disabled = this.#loading;
    this.#finder.render(this.#error);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-room-browser")) customElements.define("irt-room-browser", RoomBrowser);
