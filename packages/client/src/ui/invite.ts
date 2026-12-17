import { encodeQr } from "../qr.js";
import { projectUrl, roomUrl } from "../url.js";
import { type BaseLabels, frame, IrtElement } from "./base.js";
import { failure, findByCode, type RoomJoinDetail, target } from "./find.js";

export interface InviteLabels extends BaseLabels {
  code: string;
  link: string;
  copy: string;
  copied: string;
  copyFailed: string;
  qr: string;
}

export const defaultInviteLabels: InviteLabels = {
  close: "Close",
  code: "Room code",
  link: "Share link",
  copy: "Copy link",
  copied: "Copied",
  copyFailed: "Couldn't copy",
  qr: "QR code for the share link",
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-invite": Invite;
  }
}

const style = `
:host { --_qr-fg: var(--irt-qr-fg, #000); --_qr-bg: var(--irt-qr-bg, #fff); }
[part~="code"] { font: 600 1.5em/1 ui-monospace, monospace; letter-spacing: 0.1em; color: var(--_fg); }
[part~="qr"] { display: block; width: min(100%, 12em); height: auto; }
`;

const html = frame(`
<section part="room" hidden>
  <p part="code-row"><span data-label="code"></span> <strong part="code"></strong></p>
  <label><span data-label="link"></span><input part="share-link" readonly></label>
  <button part="copy" type="button"></button>
  <svg part="qr" role="img" xmlns="http://www.w3.org/2000/svg" hidden><rect fill="var(--_qr-bg)"/><path fill="var(--_qr-fg)"/></svg>
</section>
<p part="error" role="alert"></p>
`);

/**
 * `<irt-invite>`: a room's join code and share link, with a copy button and, with the `qr`
 * attribute, a QR code for the link. The link is the current page's origin and path with `?code=`,
 * or `?room=` for a room without a code, plus the page's query parameters named in `share-params`;
 * when the page opens with `?code=` or `?room=`, the invite looks the room up and fires
 * `room-join`, so a friend who follows it lands in the room.
 */
export class Invite extends IrtElement<InviteLabels> {
  static observedAttributes = [...IrtElement.observedAttributes, "qr", "share-params"];
  #room: string | undefined;
  #code: string | null = null;
  #copied: "copied" | "failed" | undefined;
  #linkChecked = false;
  #error = "";
  #lastQr = "";

  constructor() {
    super(style, html, defaultInviteLabels);
    this.find("copy").addEventListener("click", () => void this.#copy());
    this.find("share-link").addEventListener("focus", (e) => (e.target as HTMLInputElement).select());
    this.renderNow();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    super.attributeChangedCallback(name, old, value);
    this.update();
  }

  /** The room shown and linked to. */
  get room(): string | undefined {
    return this.#room;
  }
  set room(room: string | undefined) {
    this.#room = room;
    this.#copied = undefined;
    this.update();
  }

  /** The room's join code; the share link uses it rather than the room ID when it's set. */
  get code(): string | null {
    return this.#code;
  }
  set code(code: string | null) {
    this.#code = code;
    this.#copied = undefined;
    this.update();
  }

  get link(): string {
    if (!this.#room) return "";
    // The page's other parameters are its own, such as a TV page's resume parameter, which would
    // make every phone that follows the link think it's the TV.
    const page = new URLSearchParams(location.search);
    const url = new URL(location.href);
    url.search = "";
    url.hash = "";
    for (const name of new Set(this.getAttribute("share-params")?.split(/\s+/))) {
      if (!name || name === "room" || name === "code") continue;
      for (const value of page.getAll(name)) url.searchParams.append(name, value);
    }
    if (this.#code) url.searchParams.set("code", this.#code);
    else url.searchParams.set("room", this.#room);
    return url.href;
  }

  connectedCallback(): void {
    super.connectedCallback();
    if (this.#linkChecked) return;
    this.#linkChecked = true;
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    const room = params.get("room");
    // Later, so a listener the page adds right after the element still hears room-join.
    setTimeout(() => {
      if (this.#room) return;
      if (code) void this.#joinCode(code);
      else if (room) this.#joinRoom(room);
    });
  }

  #joinRoom(room: string): void {
    try {
      this.#joined({ room, url: roomUrl(projectUrl(target(this)).href, room), joinCode: null });
    } catch (e) {
      this.#error = (e as Error).message;
      this.update();
    }
  }

  async #joinCode(code: string): Promise<void> {
    try {
      this.#joined(await findByCode(this, code));
    } catch (e) {
      this.#error = failure(e);
      this.update();
    }
  }

  #joined(found: RoomJoinDetail): void {
    this.#room = found.room;
    this.#code = found.joinCode;
    this.#error = "";
    this.update();
    this.fire<RoomJoinDetail>("room-join", found);
  }

  async #copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.link);
      this.#copied = "copied";
    } catch {
      // Refused without a recent click, by a permissions policy, or with no clipboard at all.
      this.#copied = "failed";
    }
    this.update();
  }

  protected render(): void {
    const l = this.labels;
    this.find("copy").textContent = this.#copied === "copied" ? l.copied : this.#copied === "failed" ? l.copyFailed : l.copy;
    this.find("room").hidden = !this.#room;
    const error = this.find("error");
    if (error.textContent !== this.#error) error.textContent = this.#error;
    if (!this.#room) return;
    // A room ID isn't a code anyone can type into joinByCode, so a room without one shows only its link.
    this.find("code-row").hidden = !this.#code;
    this.find("code").textContent = this.#code ?? "";
    const link = this.link;
    this.find<HTMLInputElement>("share-link").value = link;
    const qr = this.find<SVGSVGElement>("qr");
    qr.toggleAttribute("hidden", !this.hasAttribute("qr"));
    qr.setAttribute("aria-label", l.qr);
    if (this.hasAttribute("qr")) this.#drawQr(qr, link);
  }

  #drawQr(svg: SVGSVGElement, link: string): void {
    if (link === this.#lastQr) return;
    this.#lastQr = link;
    const modules = encodeQr(link);
    const n = modules.length;
    svg.setAttribute("viewBox", `-4 -4 ${n + 8} ${n + 8}`);
    const rect = svg.querySelector("rect")!;
    for (const [k, v] of [["x", -4], ["y", -4], ["width", n + 8], ["height", n + 8]] as const) rect.setAttribute(k, String(v));
    let d = "";
    for (const [y, row] of modules.entries()) for (const [x, dark] of row.entries()) if (dark) d += `M${x} ${y}h1v1h-1z`;
    svg.querySelector("path")!.setAttribute("d", d);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-invite")) customElements.define("irt-invite", Invite);
