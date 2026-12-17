import { createRoom, joinByCode, quickJoin } from "../http.js";

export interface RoomJoinDetail {
  room: string;
  /** The room's URL, which `connect` takes. */
  url: string;
  /** The room's join code, or null when it has none or was joined by ID. */
  joinCode: string | null;
}

declare global {
  interface HTMLElementEventMap {
    "room-join": CustomEvent<RoomJoinDetail>;
  }
}

/** The text of the create, join by code and quick join buttons. */
export interface FindLabels {
  create: string;
  joinCode: string;
  join: string;
  quickJoin: string;
}

export const defaultFindLabels: FindLabels = {
  create: "Create room",
  joinCode: "Room code",
  join: "Join",
  quickJoin: "Quick join",
};

export const findActions = `
<section part="actions">
  <button part="create" type="button" data-label="create"></button>
  <form part="join-form">
    <label><span data-label="joinCode"></span><input part="join-code" name="code" required autocapitalize="characters" autocomplete="off" spellcheck="false"></label>
    <button part="join" data-label="join"></button>
  </form>
  <button part="quick-join" type="button" data-label="quickJoin"></button>
</section>
<p part="error" role="alert"></p>
`;

/** The host's `project` attribute, its project URL. Throws a TypeError without one. */
export function target(host: Element): string {
  const project = host.getAttribute("project");
  if (!project) throw new TypeError(`<${host.localName}> needs a project attribute, the project URL, such as https://rooms.irt.io/my-game/`);
  return project;
}

/** The router's message for a failed request, without the request the HTTP helpers prefix it with. */
export function failure(e: unknown): string {
  return (e as Error).message.replace(/^\w+ \S+ failed with \d+: /, "");
}

export async function findByCode(host: Element, code: string): Promise<RoomJoinDetail> {
  const url = await joinByCode(target(host), code);
  return { room: decodeURIComponent(new URL(url).pathname.split("/").pop()!), url, joinCode: code.trim().toUpperCase() };
}

/**
 * The create, join by code and quick join buttons of the room panel and room browser, from
 * `findActions` in the element's shadow root. Rooms are created and quick joined of the host's
 * `type` attribute, and public when `publicRooms`.
 */
export class RoomFinder {
  busy = false;
  error = "";

  constructor(
    private readonly host: HTMLElement,
    private readonly root: ShadowRoot,
    private readonly found: (detail: RoomJoinDetail) => void,
    private readonly changed: () => void,
    private readonly publicRooms = false,
  ) {
    const el = (part: string) => root.querySelector(`[part~="${part}"]`)!;
    el("create").addEventListener("click", () =>
      void this.find(() => createRoom(target(host), { type: this.#type(), public: publicRooms || undefined, joinCode: true }).then(detail)),
    );
    el("join-form").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.find(() => findByCode(host, (el("join-code") as HTMLInputElement).value));
    });
    el("quick-join").addEventListener("click", () => void this.find(() => quickJoin(target(host), { type: this.#type() }).then(detail)));
  }

  /** Runs one request at a time, showing its failure, and fires `room-join` with what it finds. */
  async find(fn: () => Promise<RoomJoinDetail>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.changed();
    try {
      const found = await fn();
      this.found(found);
      this.host.dispatchEvent(new CustomEvent<RoomJoinDetail>("room-join", { detail: found, bubbles: true, composed: true }));
    } catch (e) {
      this.error = failure(e);
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  /** Disables the buttons while a request runs, and shows its failure, else `otherError`. */
  render(otherError = ""): void {
    const actions = this.root.querySelector('[part~="actions"]')!;
    actions.setAttribute("aria-busy", String(this.busy));
    this.root.querySelectorAll<HTMLButtonElement>('[part~="actions"] button, [part~="join-room"]').forEach((b) => (b.disabled = this.busy || b.dataset.full !== undefined));
    const text = this.error || otherError;
    const error = this.root.querySelector('[part~="error"]')!;
    if (error.textContent !== text) error.textContent = text;
  }

  #type(): string | undefined {
    return this.host.getAttribute("type") ?? undefined;
  }
}

function detail(r: { id: string; url: string; joinCode: string | null }): RoomJoinDetail {
  return { room: r.id, url: r.url, joinCode: r.joinCode };
}
