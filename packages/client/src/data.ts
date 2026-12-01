import {
  Collection,
  DataError,
  type DataOp,
  type DataErrorCode,
  type DataReply,
  Leaderboard,
  type Page,
  type PeriodArg,
  PlayerData,
  type RankedEntry,
  readProblem,
  type RequestOptions,
} from "@irtio/protocol";
import { resolveProject } from "./url.js";

export interface DataOptions {
  /** The project URL, such as `https://rooms.irt.io/my-game/`; the page's `irt-project` meta tag when left out. */
  project?: string | URL;
  /** A player token from the game's backend. Without one, the client is a guest, the same one as its room connections. */
  token?: string;
  /**
   * Where a guest's token is kept: `"tab"`, the default, keeps it in sessionStorage, so each tab
   * is its own player; `"browser"` keeps it in localStorage, so every tab of a browser is one
   * player. Unused with a `token`.
   */
  guest?: "browser" | "tab";
  /**
   * Aborts every request of this client, each then rejecting with a DataError E_UNAVAILABLE named
   * AbortError, or TimeoutError for `AbortSignal.timeout`. Each call also takes its own `signal`.
   */
  signal?: AbortSignal;
}

/** @internal What @irtio/testing adds to DataOptions: its own fetch. */
export interface TestDataOptions extends DataOptions {
  fetch?: typeof fetch;
}

/** Operations the router answers without a token when the project's `players.readLeaderboardsWithoutToken` is on. */
const BOARD_READS = ["board.top", "board.around"];

/** Where a guest token is kept, so a guest is one player across rooms and data calls. */
export interface GuestTokens {
  get(): string | undefined;
  keep(token: string): void;
  /**
   * The kept token, other than `stale`, or else the turn to mint a guest, which the minter ends
   * with `done` whether or not it kept a token. Callers sharing the storage wait while another
   * has the turn, so concurrent connects are one guest: in a tab, and for a browser's guest
   * across its tabs, with a Web Lock where the browser has them.
   */
  turn(stale?: string): Promise<{ token: string; done?: undefined } | { token?: undefined; done: () => void }>;
}

/** The mints in progress, by storage and key, each settling when its turn ends. */
const minting = new Map<string, Promise<void>>();

/**
 * The guest token in localStorage, or sessionStorage for a tab's guest, where `connect` keeps it
 * too, with a copy in memory when storage is blocked.
 * @internal
 */
export function storedGuestToken(project: string, guest: "browser" | "tab" = "tab"): GuestTokens {
  const key = `irt.guest.${project}`;
  const slot = `${guest}:${key}`;
  let memory: string | undefined;
  // Reading either storage throws where site data is blocked.
  const storage = (): Storage | undefined =>
    guest === "tab" ? (typeof sessionStorage === "undefined" ? undefined : sessionStorage) : typeof localStorage === "undefined" ? undefined : localStorage;
  const get = (): string | undefined => {
    try {
      const s = storage();
      if (s) return s.getItem(key) ?? memory;
    } catch {
      // Storage can be blocked; the token then lives as long as this page.
    }
    return memory;
  };
  const shared = (): boolean => {
    try {
      return storage() !== undefined;
    } catch {
      return false;
    }
  };
  const locks = guest === "browser" ? (globalThis.navigator as { locks?: LockManager } | undefined)?.locks : undefined;
  return {
    get,
    turn: async (stale) => {
      if (locks && shared()) {
        try {
          // The lock is held until the minter's done, so another tab's connect waits for its token.
          return await new Promise((resolve, reject) => {
            locks
              .request(key, () => {
                const token = get();
                if (token && token !== stale) return resolve({ token });
                return new Promise<void>((done) => resolve({ done }));
              })
              .catch(reject);
          });
        } catch {
          // Some documents can't take Web Locks, such as one with an opaque origin; the queue below still covers this tab.
        }
      }
      for (;;) {
        const token = get();
        if (token && token !== stale) return { token };
        // Without storage each client keeps its own guest in memory, as bots in Node do, so there's nothing to share.
        if (!shared()) return { done: () => {} };
        const other = minting.get(slot);
        if (!other) break;
        await other;
      }
      let end!: () => void;
      const mint = new Promise<void>((resolve) => (end = resolve));
      minting.set(slot, mint);
      return {
        done: () => {
          if (minting.get(slot) === mint) minting.delete(slot);
          end();
        },
      };
    },
    keep: (token) => {
      memory = token;
      try {
        storage()?.setItem(key, token);
      } catch {
        // Blocked storage; the copy in memory still covers this page.
      }
    },
  };
}

function subject(token: string): string {
  try {
    const part = token.split(".")[1] ?? "";
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")));
    if (typeof claims.sub === "string") return claims.sub;
  } catch {
    // Reported below.
  }
  throw new DataError("E_FORBIDDEN", "the player token isn't a JWT with a sub claim");
}

/** A leaderboard as a client sees it: it submits and finds its own player's score. */
export class ClientLeaderboard {
  /** @internal */
  constructor(
    private readonly board: Leaderboard,
    private readonly player: () => Promise<string>,
  ) {}

  get name(): string {
    return this.board.name;
  }

  /** Submits this player's score, which needs the board's `clientWrite: "own"`. Any player can fake a score sent from a client. */
  async submit(score: number, opts: { meta?: Record<string, string | number | boolean> } & RequestOptions = {}): Promise<{ period: string; score: number }[]> {
    return this.board.submit(await this.player(), score, opts);
  }

  top(opts: { period?: PeriodArg; limit?: number; after?: string | null } & RequestOptions = {}): Promise<Page<RankedEntry>> {
    return this.board.top(opts);
  }

  /** A player's rank and its neighbours, this player's by default, or undefined when it has no entry. */
  async around(opts: { player?: string; period?: PeriodArg; count?: number } & RequestOptions = {}): Promise<{ rank: number; entries: RankedEntry[] } | undefined> {
    const { player, ...rest } = opts;
    return this.board.around(player ?? (await this.player()), rest);
  }
}

/**
 * Player data, collections and leaderboards over the router's HTTP API, with no room
 * connection. Calls reject with DataError: E_UNAVAILABLE when the router or the data service
 * can't be reached or a signal aborts, E_LIMIT past the router's rate limits.
 */
export class DataClient {
  /** This player's data. A client writes only the keys in the project's `data.player.clientWrite`. */
  readonly playerData: PlayerData;
  private readonly fetch: typeof fetch;
  private minting: Promise<string> | undefined;
  private readonly target: { base: string; slug: string };
  private readonly guests: GuestTokens;

  /** @internal */
  constructor(
    private readonly opts: DataOptions,
    guests?: GuestTokens,
  ) {
    this.target = resolveProject(opts.project);
    this.guests = guests ?? storedGuestToken(this.target.slug, opts.guest);
    this.fetch = (opts as TestDataOptions).fetch ?? ((input, init) => fetch(input, init));
    this.playerData = new PlayerData((op, signal) => this.query(op, signal), () => this.player());
  }

  /** A collection declared in irt.config.ts; reads need `clientRead` (`"own"` for only this player's entries), writes `clientWrite: "own"`. */
  collection(name: string): Collection {
    return new Collection((op, signal) => this.query(op, signal), name);
  }

  leaderboard(name: string): ClientLeaderboard {
    return new ClientLeaderboard(new Leaderboard((op, signal) => this.query(op, signal), name), () => this.player());
  }

  /** The player ID data calls are made as, minting a guest first when there's no token. */
  async player(): Promise<string> {
    return subject(await this.token());
  }

  private async token(): Promise<string> {
    const given = this.opts.token ?? this.guests.get();
    if (given) return given;
    return this.mintGuest();
  }

  /** Mints a guest, unless another client kept a token other than `stale` first. */
  private mintGuest(stale?: string): Promise<string> {
    this.minting ??= (async () => {
      const { token: kept, done } = await this.guests.turn(stale);
      if (!done) return kept;
      try {
        const res = await this.post("/v1/guest", { project: this.target.slug });
        if (res.status === 429) throw new DataError("E_LIMIT", "the router mints at most 30 guests a minute per address for each project; try again later");
        if (res.status === 403) throw new DataError("E_FORBIDDEN", "the project doesn't allow guests; pass a player token");
        if (!res.ok) throw new DataError("E_UNAVAILABLE", `POST /v1/guest failed with ${res.status}`);
        const { token } = (await res.json()) as { token: string };
        this.guests.keep(token);
        return token;
      } finally {
        done();
      }
    })().finally(() => (this.minting = undefined));
    return this.minting;
  }

  private async post(path: string, body: unknown, token?: string, call?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const given = this.opts.signal;
    const signal = given && call ? AbortSignal.any([given, call]) : (given ?? call);
    try {
      return await this.fetch(`${this.target.base}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal?.aborted) {
        const timedOut = (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
        throw new DataError("E_UNAVAILABLE", `POST ${path} ${timedOut ? "timed out" : "was aborted"}; a write may or may not have happened`, {
          name: timedOut ? "TimeoutError" : "AbortError",
          cause: signal.reason,
        });
      }
      throw new DataError("E_UNAVAILABLE", `can't reach ${this.target.base}: ${(e as Error).message}`, { cause: e });
    }
  }

  private async query(op: DataOp, signal?: AbortSignal): Promise<unknown> {
    const path = `/v1/data/${encodeURIComponent(this.target.slug)}`;
    // A board read goes without a token until there is one, for a project that lets anyone read
    // its leaderboards; elsewhere the 401 mints a guest below.
    let token = BOARD_READS.includes(op.op) ? (this.opts.token ?? this.guests.get()) : await this.token();
    let res = await this.post(path, op, token, signal);
    // An expired guest token starts a new guest, as connecting to a room does.
    if (res.status === 401 && !this.opts.token) {
      token = await this.mintGuest(token);
      res = await this.post(path, op, token, signal);
    }
    if (res.status === 401) throw new DataError("E_FORBIDDEN", "the player token is invalid or expired");
    const body: unknown = await res.json().catch(() => undefined);
    // An older router or `irt dev` answers a refusal with 200 and `{ok: false, error}`.
    const reply = body as DataReply | undefined;
    if (res.ok && reply?.ok) return reply.result;
    const { code, detail } = readProblem(body);
    if (code?.startsWith("E_")) throw new DataError(code as DataErrorCode, detail ?? "no details");
    if (res.status === 403) throw new DataError("E_FORBIDDEN", detail ?? "the player may not make data calls");
    if (res.status === 404) throw new DataError("E_UNKNOWN", detail ?? "the project doesn't exist");
    if (res.status === 429) throw new DataError("E_LIMIT", detail ?? "over the router's limit of 10 data calls a second");
    throw new DataError("E_UNAVAILABLE", `the router answered ${res.status}${detail ? `: ${detail}` : ""}; a write may or may not have happened`);
  }
}

/** Player data, collections and leaderboards without connecting to a room. */
export function dataClient(init: DataOptions = {}): DataClient {
  return new DataClient(init);
}
