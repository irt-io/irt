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
import { apiBase } from "./http.js";
import { resolveProject } from "./url.js";

export interface DataOptions {
  /**
   * A player token from the game's backend, or a function that returns one, called for every
   * request that sends a token. Without one, the client is a guest, the same one as its room connections.
   */
  token?: string | (() => string | Promise<string>);
  /**
   * Where a guest's token is kept: `"tab"`, the default, keeps it in sessionStorage, so each tab
   * is its own player, a duplicated one included; `"browser"` keeps it in localStorage, so every tab of a browser is one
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

/** Operations the router answers without a token when the project has guests or `players.readLeaderboardsWithoutToken` on. */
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

/** Guest tokens minted on this page. One the router refuses at once isn't replaced by another. */
const mintedHere = new Set<string>();

/** The mints in progress, by storage and key, each settling when its turn ends. */
const minting = new Map<string, Promise<void>>();

/** Whether this page holds each tab guest token it has used, by lock name. */
const claims = new Map<string, Promise<boolean>>();

/**
 * Whether this page is the only live one using a tab's guest token. Browsers copy sessionStorage
 * into a duplicated tab and a window opened without noopener, so two tabs can start with one
 * token, and the room would then close the older connection with 4012. Each page holds a Web Lock
 * named by the token for as long as it lives, and a page that finds it held mints its own guest.
 */
function claim(locks: LockManager | undefined, key: string, token: string): Promise<boolean> {
  const name = `${key}#${token}`;
  let owned = claims.get(name);
  if (owned) return owned;
  owned = new Promise<boolean>((resolve) => {
    if (!locks) return resolve(true);
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return lock === null ? undefined : new Promise<void>(() => {});
      })
      .catch(() => resolve(true));
  });
  claims.set(name, owned);
  return owned;
}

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
  const navigatorLocks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
  const locks = guest === "browser" ? navigatorLocks : undefined;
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
        if (token && token !== stale) {
          if (guest === "browser" || !shared() || (await claim(navigatorLocks, key, token))) return { token };
          try {
            if (storage()?.getItem(key) === token) storage()?.removeItem(key);
          } catch {
            // Storage blocked since it was read can't forget the copy, so the tabs stay one player.
            return { token };
          }
          continue;
        }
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
      if (guest === "tab") void claim(navigatorLocks, key, token);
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
    // Room code's around() takes the player first, and a string here would read as no options.
    if (typeof opts === "string") throw new TypeError(`a client's around() takes { player }, not a player ID: use around({ player: ${JSON.stringify(opts)} })`);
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
  /**
   * The token function's token, shared by the steps of one operation, such as a player data
   * get's player ID and its request, until the task after it settles.
   */
  private shared: Promise<string> | undefined;

  /** @internal */
  constructor(
    project: string | URL,
    private readonly opts: DataOptions,
    guests?: GuestTokens,
  ) {
    checkToken("dataClient", opts.token);
    this.target = resolveProject(project);
    this.guests = guests ?? storedGuestToken(this.target.slug, opts.guest);
    this.fetch = (opts as TestDataOptions).fetch ?? ((input, init) => fetch(input, init));
    this.playerData = new PlayerData((op, signal) => this.query(op, signal), () => this.player());
  }

  /**
   * A collection declared in irt.config.ts; reads need `clientRead` (`"own"` for only this
   * player's entries), writes `clientWrite: "own"`. A player-scoped one's are this player's, and
   * `.of(player)` reads another's with `clientRead: true`; a room-scoped one is out of reach.
   */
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

  private async token(signal?: AbortSignal): Promise<string> {
    const token = this.opts.token;
    const given = typeof token === "function" ? await this.fromFunction(token, signal) : token;
    // mintGuest takes the kept guest when there is one, once it's sure the token is this tab's own.
    return given || this.mintGuest();
  }

  private fromFunction(token: () => string | Promise<string>, call?: AbortSignal): Promise<string> {
    if (!this.shared) {
      const shared = called(token).finally(() =>
        setTimeout(() => {
          if (this.shared === shared) this.shared = undefined;
        }, 0),
      );
      this.shared = shared;
    }
    const given = this.opts.signal;
    const signal = AbortSignal.any([AbortSignal.timeout(TOKEN_TIMEOUT), ...(given ? [given] : []), ...(call ? [call] : [])]);
    return new Promise((resolve, reject) => {
      const abort = () => {
        const timedOut = (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
        reject(new DataError("E_UNAVAILABLE", timedOut ? `the token function didn't return within ${TOKEN_TIMEOUT / 1000} seconds` : "the call was aborted while the token function ran", { name: timedOut ? "TimeoutError" : "AbortError", cause: signal.reason }));
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      this.shared!.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /** Mints a guest, unless a token other than `stale` is kept. */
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
        mintedHere.add(token);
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
      const base = await apiBase(this.target.base, this.fetch);
      return await this.fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal });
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
    // its leaderboards. The client can't see the project's settings, so elsewhere, or past the
    // router's budget for reads without a token, the 401 mints a guest below.
    const given = this.opts.token;
    let token = BOARD_READS.includes(op.op) && typeof given !== "function" ? (given ?? this.guests.get()) : await this.token(signal);
    let res = await this.post(path, op, token, signal);
    // An expired guest token starts a new guest, as connecting to a room does. A guest minted on
    // this page and refused is refused for another reason, and minting more would only spend
    // the address's 30 guests a minute.
    if (res.status === 401 && !this.opts.token && !(token && mintedHere.has(token))) {
      token = await this.mintGuest(token);
      res = await this.post(path, op, token, signal);
    }
    if (res.status === 401) {
      const fresh = token && mintedHere.has(token);
      throw new DataError("E_FORBIDDEN", fresh ? "the router refused the guest token this page was given" : "the player token is invalid or expired");
    }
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

/** How long a data call waits for the token function. */
const TOKEN_TIMEOUT = 10_000;

async function called(token: () => string | Promise<string>): Promise<string> {
  let fresh: unknown;
  try {
    fresh = await token();
  } catch (e) {
    throw new DataError("E_UNAVAILABLE", `the token function failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const why = tokenProblem(fresh);
  if (why) throw new DataError("E_UNAVAILABLE", `the token function ${why}`);
  return fresh as string;
}

/** Why a token function's result isn't a token, or undefined when it is one. @internal */
export function tokenProblem(token: unknown): string | undefined {
  if (typeof token !== "string") return `resolved with ${token === null ? "null" : typeof token}, not a string`;
  if (token === "") return "resolved with an empty string";
  return undefined;
}

/** Throws a TypeError for a `token` option that is neither a string nor a function. @internal */
export function checkToken(what: string, token: unknown): void {
  if (token === undefined || typeof token === "string" || typeof token === "function") return;
  const kind = token instanceof Promise ? "a Promise; pass a function that returns it" : token === null ? "null" : typeof token;
  throw new TypeError(`${what}: token must be a string or a function that returns one, not ${kind}`);
}

/**
 * Player data, collections and leaderboards of the project at `project`, such as
 * `https://rooms.irt.io/my-game/`, without connecting to a room.
 */
export function dataClient(project: string | URL, init: DataOptions = {}): DataClient {
  return new DataClient(project, init);
}
