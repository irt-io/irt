import type { Calls, Kind } from "@irtio/protocol";
import type { ConnectInit, DevConnectInit, IrtError, RoomClient } from "../client.js";
import { PresenceEvent, RoomCloseEvent, RoomOpenEvent } from "../events.js";
import type { PresenceEntry, PresenceField } from "../presence.js";

/** `init` as `connect` and `RoomClient` take it, with the dev hooks tests pass. */
export function dev<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, C extends Calls<any> = Calls>(init: DevConnectInit<S, P, C>): ConnectInit<S, P, C> {
  return init;
}

/** jsdom has no modal dialogs or popovers; these follow the attributes and events the elements use. */
export function stubDialog(): void {
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  dialog.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
  const el = HTMLElement.prototype;
  el.showPopover = function (this: HTMLElement) {
    this.dataset.popoverOpen = "";
  };
  el.hidePopover = function (this: HTMLElement) {
    delete this.dataset.popoverOpen;
  };
  // A button's popovertarget toggles the popover with that ID in the button's own tree.
  document.addEventListener("click", (e) => {
    const button = (e.composedPath()[0] as Element).closest?.("[popovertarget]");
    const root = button?.getRootNode() as Document | ShadowRoot | undefined;
    const target = root?.getElementById(button!.getAttribute("popovertarget")!);
    if (!target) return;
    if (target.dataset.popoverOpen === undefined) target.showPopover();
    else target.hidePopover();
  });
}

/** An EventTarget that counts the listeners added to it and not yet removed. */
export class CountingTarget extends EventTarget {
  private readonly added = new Set<{ type: string; listener: EventListenerOrEventListenerObject }>();

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void {
    super.addEventListener(type, listener, options);
    if (!listener) return;
    const entry = { type, listener };
    this.added.add(entry);
    if (typeof options === "object") options.signal?.addEventListener("abort", () => this.added.delete(entry), { once: true });
  }

  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void {
    super.removeEventListener(type, listener, options);
    for (const entry of this.added) if (entry.type === type && entry.listener === listener) this.added.delete(entry);
  }

  listenerCount(): number {
    return this.added.size;
  }
}

class FakePresence extends CountingTarget {
  constructor(private readonly client: FakeClient) {
    super();
  }

  [Symbol.iterator](): IterableIterator<PresenceEntry> {
    return this.client.entries[Symbol.iterator]();
  }

  get me(): PresenceEntry | undefined {
    return this.client.entries.find((e) => e.player === this.client.player);
  }

  get leader(): string {
    return this.client.leader;
  }

  setStatus(s: unknown): void {
    this.client.statuses.push(s);
  }
}

/**
 * A client whose ready state, presence and connection details a test moves by hand. Each method
 * that moves the ready state fires the event the client would.
 */
export class FakeClient extends CountingTarget {
  readyState: RoomClient["readyState"] = "connecting";
  id = "r1";
  player = "alice";
  rtt = 0;
  jitter = 0;
  transportKind: RoomClient["transportKind"] = "websocket";
  joinTime: RoomClient["joinTime"];
  lobby: RoomClient["lobby"];
  stats = { bytesIn: 0, bytesOut: 0 };
  entries: PresenceEntry[] = [];
  statuses: unknown[] = [];
  leader = "";
  calls: [string, unknown][] = [];
  readonly ready: Promise<void>;
  open!: () => void;
  fail!: (e: IrtError) => void;
  readonly presence = new FakePresence(this);

  constructor() {
    super();
    this.ready = new Promise((resolve, reject) => {
      this.open = () => {
        this.readyState = "open";
        this.dispatchEvent(new RoomOpenEvent(false));
        resolve();
      };
      this.fail = (e) => {
        this.closed(e);
        reject(e);
      };
    });
    this.ready.catch(() => {});
  }

  waking(): void {
    this.readyState = "waking";
    this.dispatchEvent(new Event("waking"));
  }

  drop(code = 1006): void {
    this.readyState = "reconnecting";
    this.dispatchEvent(new RoomCloseEvent("reconnecting", code, "", false));
  }

  reopen(): void {
    this.readyState = "open";
    this.dispatchEvent(new RoomOpenEvent(true));
  }

  /** Closes for good: with `error` as the room or router ending it, without as `close()`. */
  closed(error?: IrtError): void {
    this.readyState = "closed";
    this.dispatchEvent(new RoomCloseEvent("close", error?.code ?? 1000, error?.reason ?? "", !error, error));
  }

  /** How many listeners the client has across all events, presence's included. */
  override listenerCount(): number {
    return super.listenerCount() + this.presence.listenerCount();
  }

  /** Fires a presence event: `join`, `change` or `leave` with an entry and changed fields, or `leader`. */
  emit(event: "join" | "change" | "leave" | "leader", entry?: Partial<PresenceEntry>, changed: PresenceField[] = []): void {
    this.presence.dispatchEvent(event === "leader" ? new Event("leader") : new PresenceEvent(event, (entry ?? {}) as PresenceEntry, changed));
  }

  async lead(player: string): Promise<void> {
    this.calls.push(["lead", player]);
  }

  asClient(): RoomClient {
    return this as unknown as RoomClient;
  }
}

export function part<T extends Element = HTMLElement>(el: Element, name: string): T {
  return el.shadowRoot!.querySelector(`[part~="${name}"]`) as T;
}

export const settle = () => new Promise((r) => setTimeout(r, 0));
