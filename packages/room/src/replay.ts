import { CHUNK_FULL, ENTRY_MESSAGE, ENTRY_OP, ENTRY_PRIVATE, Writer } from "@irtio/protocol";

export interface RecordOptions {
  /**
   * The replay's ID: 1 to 64 of A-Z, a-z, 0-9, _ and -. A random one by default. The host
   * refuses an ID the room has recorded under before, and the recording then keeps nothing.
   */
  id?: string;
  /**
   * Records each player's private state too. Off by default: whoever can watch a replay sees
   * everything in it, such as every player's hand of cards.
   */
  private?: boolean;
  /** Records what the room broadcasts to every connection. Messages to one connection never are. */
  messages?: boolean;
}

export interface ClipOptions {
  /** How many of the last seconds of the recording to keep, 1 to MAX_CLIP_SECONDS. */
  seconds: number;
  /**
   * The clip's ID, as for a replay's; a random one by default. A shared clip's ID is this
   * followed by `-` and a random suffix, so it can't be guessed: this is at most
   * MAX_SHARED_CLIP_LABEL characters, and `clip` returns the whole ID.
   */
  id?: string;
  /**
   * Lets the project's players download the clip from the router with `loadClip`, with a guest
   * or player token, until it expires a day after it's made. Off by default: only the project's
   * API key and dashboard download it. A clip of a recording with `private` can't be shared, and
   * a shared clip over MAX_SHARED_CLIP_BYTES is kept but not shared.
   */
  share?: boolean;
}

/** A replay's recorded size at most, after which recording stops. */
export const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
/** How long a replay records at most. */
export const MAX_REPLAY_MS = 2 * 3600 * 1000;
/** The records of one tick at most; a tick over it stops recording. */
export const MAX_REPLAY_CHUNK = 4 * 1024 * 1024;
/** The least time between the starts of two recordings in a room. */
export const RECORD_INTERVAL = 10_000;
export const MAX_CLIP_SECONDS = 60;
/** The longest `id` a shared clip takes, leaving room for `-` and randomReplayId's 12 characters. */
export const MAX_SHARED_CLIP_LABEL = 51;
/** The least time between two clips of a room. */
export const CLIP_INTERVAL = 10_000;
export const MAX_CLIPS_PER_REPLAY = 20;
/** A shared clip's size at most; the host keeps a bigger one but doesn't share it. */
export const MAX_SHARED_CLIP_BYTES = 8 * 1024 * 1024;
/** How often a recording writes the full state, which playback seeks from. */
export const FULL_STATE_INTERVAL = 10_000;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function checkReplayId(id: string, what: string): void {
  if (!ID.test(id)) throw new RangeError(`${what} ${JSON.stringify(id)} isn't 1 to 64 of A-Z, a-z, 0-9, _ and -`);
}

export function randomReplayId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
}

/** What a tick changed, as the recorder needs it. */
export interface TickOps {
  /** Ops of the shared state, entities and presence, in the order a client applies them. */
  room: readonly Uint8Array[];
  /** Each player's private state: its enter, and its change this tick if it changed. */
  privates: readonly { player: string; enter: () => Uint8Array; change: Uint8Array | undefined }[];
  /** Enters of the shared state, every entity and presence: the full state without private state. */
  full: () => Uint8Array[];
}

/** A recording in progress in a room. */
export class Recorder {
  bytes = 0;
  clips = 0;
  clipAt = -Infinity;
  private fullAt = -Infinity;
  private messages: Uint8Array[] = [];
  /** Players whose private state the replay has entered. */
  private readonly seen = new Set<string>();

  constructor(
    readonly id: string,
    readonly withPrivate: boolean,
    readonly withMessages: boolean,
    readonly startedAt: number,
  ) {}

  message(payload: Uint8Array): void {
    if (this.withMessages) this.messages.push(payload);
  }

  /**
   * One tick's records, or undefined when it recorded nothing. A full state, every
   * FULL_STATE_INTERVAL and first, comes before the tick's own changes, which playback applies
   * when it plays through the tick and skips when it seeks to it.
   */
  chunk(now: number, ops: TickOps): { flags: number; records: Uint8Array } | undefined {
    const delta = new Writer(1024);
    for (const m of this.messages) delta.u8(ENTRY_MESSAGE).bytes(m);
    this.messages = [];
    for (const op of ops.room) delta.u8(ENTRY_OP).raw(op);
    if (this.withPrivate) {
      for (const p of ops.privates) {
        if (!this.seen.has(p.player)) {
          delta.u8(ENTRY_PRIVATE).string(p.player).raw(p.enter());
          this.seen.add(p.player);
        } else if (p.change) {
          delta.u8(ENTRY_PRIVATE).string(p.player).raw(p.change);
        }
      }
    }
    if (now - this.fullAt < FULL_STATE_INTERVAL) return delta.length === 0 ? undefined : { flags: 0, records: delta.finish() };
    this.fullAt = now;
    const full = new Writer(4096);
    for (const op of ops.full()) full.u8(ENTRY_OP).raw(op);
    if (this.withPrivate) for (const p of ops.privates) full.u8(ENTRY_PRIVATE).string(p.player).raw(p.enter());
    return { flags: CHUNK_FULL, records: new Writer(full.length + delta.length + 8).bytes(full.finish()).raw(delta.finish()).finish() };
  }
}
