import { IrtError } from "./client.js";
import { type Clock, type Dial, defaultDial, httpBase, systemClock, type Transport } from "./transport.js";
import { resolveConnect } from "./url.js";

/** Network conditions for `simulateNetwork`, each way between the client and the router. */
export interface NetworkConditions {
  /** Round-trip time to add in milliseconds, split each way by `upShare`. */
  rttMs: number;
  /** Each one-way delay is up to this many milliseconds above or below half the RTT, never below zero. */
  jitterMs?: number;
  /** The fraction of unreliable messages to drop each way, from 0 to 1. Reliable ones are only delayed. */
  loss?: number;
  /**
   * The share of the round trip spent on the way to the room, from 0 to 1; 0.5 when left out.
   * Home and mobile links are often slower up than down.
   */
  upShare?: number;
}

export interface SimulateOptions {
  /** The dial to wrap; the default dials WebTransport or WebSocket as `connect` does. */
  dial?: Dial;
  clock?: Clock;
  /** Uniform in [0, 1), for jitter and loss. */
  random?: () => number;
  /** Allows rooms on hosts other than localhost, a subdomain of it, 127.0.0.1 or ::1, such as a staging region. */
  allowRemote?: boolean;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Server message types 3 and 5, unreliable messages and pongs, are the ones the router sends as
// datagrams; the rest go on the stream.
const UNRELIABLE = 3;
const PONG = 5;

/**
 * A `dial` for `connect` that delays and drops messages as a slow network would. Reliable
 * messages arrive in order; unreliable ones can be dropped and overtake each other. For
 * development: it refuses rooms that aren't local unless `allowRemote` is set. Changes to
 * `conditions`' fields take effect from the next message, so a test can raise latency mid-game.
 */
export function simulateNetwork(conditions: NetworkConditions, opts: SimulateOptions = {}): SimulatedDial {
  const read = () => {
    const { rttMs, jitterMs = 0, loss = 0, upShare = 0.5 } = conditions;
    if (!(rttMs >= 0) || !(jitterMs >= 0)) throw new RangeError(`rttMs and jitterMs must be 0 or more; got ${rttMs} and ${jitterMs}`);
    if (!(loss >= 0 && loss <= 1)) throw new RangeError(`loss is a fraction from 0 to 1; got ${loss}`);
    if (!(upShare >= 0 && upShare <= 1)) throw new RangeError(`upShare is a fraction from 0 to 1; got ${upShare}`);
    return { rttMs, jitterMs, loss, upShare };
  };
  read();
  const links = new Set<SimulatedLink>();
  return Object.assign(simulatedDial(read, opts, links), {
    drop() {
      for (const link of [...links]) link.drop();
    },
  });
}

export interface SimulatedDial extends Dial {
  /**
   * Drops every connection open through this dial, as a failing network would: the client
   * reconnects by itself, and the room sees a drop, not a leave. A connection still opening
   * isn't dropped.
   */
  drop(): void;
}

/** @internal A simulated link's transport, which can be dropped as a failing network would drop it. */
export interface SimulatedLink {
  drop(): void;
}

/**
 * @internal `simulateNetwork` with conditions read for each message, so they can change while
 * connected. Each open link is in `links` until it closes.
 */
export function simulatedDial(conditions: () => Required<Omit<NetworkConditions, "upShare">> & Pick<NetworkConditions, "upShare">, opts: SimulateOptions = {}, links?: Set<SimulatedLink>): Dial {
  const dial = opts.dial ?? defaultDial;
  const clock = opts.clock ?? systemClock;
  const random = opts.random ?? Math.random;
  const delay = (up: boolean) => {
    const { rttMs, jitterMs, upShare = 0.5 } = conditions();
    const base = rttMs * (up ? upShare : 1 - upShare);
    return jitterMs === 0 ? base : Math.max(0, base + (random() * 2 - 1) * jitterMs);
  };
  const lost = () => {
    const { loss } = conditions();
    return loss > 0 && random() < loss;
  };

  return async (room) => {
    let host: string;
    try {
      host = new URL(httpBase(room)).hostname;
    } catch {
      host = "";
    }
    // Names under .localhost always resolve to loopback (RFC 6761).
    const local = LOCAL.has(host) || host.endsWith(".localhost");
    if (!local && !opts.allowRemote) {
      throw new IrtError(0, `simulateNetwork is for development and won't run against ${room}; use a room under irt dev, or pass allowRemote: true`);
    }
    // connect skips its resolver for a custom dial, and rooms.irt.io refuses to carry a room. A
    // wrapped dial, such as @irtio/testing's in-memory one, reaches its rooms as they are named.
    const inner = await dial(local || opts.dial ? room : await resolveConnect(httpBase(room)));
    const up = new Lane(clock);
    const down = new Lane(clock);
    const timers = new Set<unknown>();
    const later = (up: boolean, fn: () => void) => {
      const ms = delay(up);
      if (ms === 0) return fn();
      const timer = clock.setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
    };
    const stop = () => {
      links?.delete(link);
      up.clear();
      down.clear();
      for (const timer of timers) clock.clearTimeout(timer);
    };
    const link: SimulatedLink = {
      drop: () => {
        stop();
        inner.onclose = () => {};
        // Not 1000, which tells the room the player left on purpose.
        inner.close(3000, "dropped by the simulated network");
        t.onclose(1006, "dropped by the simulated network");
      },
    };
    const t: Transport = {
      kind: inner.kind,
      send: (data, unreliable) => {
        if (!unreliable) up.push(clock.now() + delay(true), () => inner.send(data, false));
        else if (!lost()) later(true, () => inner.send(data, true));
      },
      backedUp: () => inner.backedUp?.() ?? false,
      close: (code, reason) => {
        stop();
        inner.close(code, reason);
      },
      onmessage: () => {},
      onclose: () => {},
    };
    inner.onmessage = (data) => {
      if (data[0] !== UNRELIABLE && data[0] !== PONG) down.push(clock.now() + delay(false), () => t.onmessage(data));
      else if (!lost()) later(false, () => t.onmessage(data));
    };
    inner.onclose = (code, reason) =>
      down.push(clock.now() + delay(false), () => {
        links?.delete(link);
        t.onclose(code, reason);
      });
    links?.add(link);
    return t;
  };
}

/** Runs each pushed function at its time or after the one pushed before it, whichever is later. */
class Lane {
  private readonly queue: { at: number; run: () => void }[] = [];
  private timer: unknown;

  constructor(private readonly clock: Clock) {}

  push(at: number, run: () => void): void {
    if (this.queue.length === 0 && at <= this.clock.now()) return run();
    const last = this.queue.at(-1);
    this.queue.push({ at: Math.max(at, last?.at ?? at), run });
    if (this.queue.length === 1) this.arm();
  }

  clear(): void {
    this.queue.length = 0;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    const head = this.queue[0];
    this.timer = head && this.clock.setTimeout(() => this.drain(), Math.max(0, head.at - this.clock.now()));
  }

  private drain(): void {
    const now = this.clock.now();
    while (this.queue.length > 0 && this.queue[0]!.at <= now) this.queue.shift()!.run();
    this.arm();
  }
}
