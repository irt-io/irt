import type { IrtError } from "./error.js";
import type { PresenceEntry, PresenceField } from "./presence.js";

/** @internal A listener as `addEventListener` takes it, typed by the event it gets. */
export type Listener<T, E> = ((this: T, event: E) => unknown) | { handleEvent(event: E): unknown };

/**
 * An `EventTarget` whose `addEventListener` and `removeEventListener` are typed by the event map
 * `M`, as `lib.dom.d.ts` types `WebSocket`'s.
 */
export interface TypedEventTarget<M> {
  addEventListener<K extends keyof M & string>(type: K, listener: Listener<this, M[K]> | null, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof M & string>(type: K, listener: Listener<this, M[K]> | null, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void;
}
// Only the types differ from EventTarget's, so the class adds no code.
export class TypedEventTarget<M> extends EventTarget {}

/** `open`: the client holds the room's full state after having no connection. */
export class RoomOpenEvent extends Event {
  constructor(
    /** False for the first open, before `connect` resolves; true after each reconnect. */
    readonly reconnected: boolean,
  ) {
    super("open");
  }
}

/** `message`: a message from the room, shaped like the web's `MessageEvent`. */
export class RoomMessageEvent extends Event {
  constructor(
    /** The message: what the room sent as JSON, parsed, or a Uint8Array for bytes. */
    readonly data: unknown,
    readonly unreliable: boolean,
    /** The sender's player ID in a native room, or "" from the server API; undefined from room code and in a replay. */
    readonly from: string | undefined,
  ) {
    super("message");
  }
}

/**
 * `close`, when the client's connection ended for good, and `reconnecting`, when it dropped and
 * the client is reconnecting; shaped like the web's `CloseEvent`.
 */
export class RoomCloseEvent extends Event {
  constructor(
    type: "close" | "reconnecting",
    readonly code: number,
    readonly reason: string,
    /** True when this client closed with `close()`. */
    readonly wasClean: boolean,
    /** On `close`, what ended the connection, unless the client closed it itself. */
    readonly error?: IrtError,
  ) {
    super(type);
  }
}

/** `join`, `change` and `leave` on a room's presence: a player's presence entry, and what changed. */
export class PresenceEvent extends Event {
  constructor(
    type: "join" | "change" | "leave",
    readonly entry: PresenceEntry,
    /** On `change`, the fields that changed; empty on `join` and `leave`. */
    readonly changed: readonly PresenceField[] = [],
  ) {
    super(type);
  }
}
