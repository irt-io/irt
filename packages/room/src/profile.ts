/**
 * What the tick profiler times. `tick` is a whole tick; `writes`, `bots`, `stepper`, `onTick` and
 * `flush` are its parts (`writes` applies owner writes, write handlers included; `flush` sends the
 * state update). `writes` also counts a connection's writes applied ahead of its call, message or
 * onLeave, between ticks. `interest` is the part of `flush` that works out views: interest
 * keys, `sees` and `priority`. `bots` is every bot behaviour's `tick`, before the stepper.
 * `timers` is housekeeping run by the clock rather than the tick: presence grace, alarms, mute
 * expiry, bot fill, bases and sleep, hooks it runs included. The rest are hooks, timed per call.
 */
export const PHASES = ["tick", "writes", "stepper", "onTick", "flush", "onJoin", "onLeave", "onMessage", "call", "onPlayerLeave", "interest", "bots", "onAlarm", "timers"] as const;
export type Phase = (typeof PHASES)[number];

export const TICK = 0;
export const WRITES = 1;
export const STEPPER = 2;
export const ON_TICK = 3;
export const FLUSH = 4;
export const ON_JOIN = 5;
export const ON_LEAVE = 6;
export const ON_MESSAGE = 7;
export const CALL = 8;
export const ON_PLAYER_LEAVE = 9;
export const INTEREST = 10;
export const BOTS = 11;
export const ON_ALARM = 12;
export const TIMERS = 13;

/**
 * Milliseconds a phase took over one window. Percentiles come from the window's last 256 samples.
 * `self` is `total` less the time of phases that ran inside it, so the `self` of every phase adds
 * up to the room's time without counting any of it twice.
 */
export interface PhaseSummary {
  count: number;
  total: number;
  self: number;
  p50: number;
  p95: number;
  max: number;
}

export type ProfileSummary = Partial<Record<Phase, PhaseSummary>>;

/** Samples kept per phase and window; count, total and max still cover every sample. */
const KEEP = 256;
/**
 * Finished phases kept for an enclosing phase to claim. Phases nest a few deep, so only an
 * enclosing phase with more phases inside it than this loses some of them from its `self`.
 */
const NEST = 256;

/**
 * Durations a room's code took, gathered between calls to `take`. `add` allocates nothing, so
 * it can sit in the tick loop.
 */
export class TickProfile {
  private readonly samples = new Float64Array(PHASES.length * KEEP);
  private readonly counts = new Uint32Array(PHASES.length);
  private readonly totals = new Float64Array(PHASES.length);
  private readonly selves = new Float64Array(PHASES.length);
  private readonly maxes = new Float64Array(PHASES.length);
  /** Finished phases no enclosing phase has claimed yet, oldest first, as a ring. */
  private readonly doneStarts = new Float64Array(NEST);
  private readonly doneMs = new Float64Array(NEST);
  private doneEnd = 0;
  private doneSize = 0;

  /**
   * Adds a phase that ran from `start` to `end`. A phase is added when it ends, so the phases
   * added before it that started no earlier than it ran inside it.
   */
  add(phase: number, start: number, end: number): void {
    const ms = end - start;
    let inner = 0;
    while (this.doneSize > 0) {
      const last = (this.doneEnd + NEST - 1) % NEST;
      if (this.doneStarts[last]! < start) break;
      inner += this.doneMs[last]!;
      this.doneEnd = last;
      this.doneSize--;
    }
    this.doneStarts[this.doneEnd] = start;
    this.doneMs[this.doneEnd] = ms;
    this.doneEnd = (this.doneEnd + 1) % NEST;
    this.doneSize = Math.min(this.doneSize + 1, NEST);

    const n = this.counts[phase]!;
    this.samples[phase * KEEP + (n % KEEP)] = ms;
    this.counts[phase] = n + 1;
    this.totals[phase]! += ms;
    this.selves[phase]! += Math.max(0, ms - inner);
    if (ms > this.maxes[phase]!) this.maxes[phase] = ms;
  }

  /** Summarizes the samples since the last call, leaving out phases that didn't run, and starts a new window. */
  take(): ProfileSummary {
    const out: ProfileSummary = {};
    for (let p = 0; p < PHASES.length; p++) {
      const count = this.counts[p]!;
      if (count === 0) continue;
      const kept = this.samples.slice(p * KEEP, p * KEEP + Math.min(count, KEEP)).sort();
      out[PHASES[p]!] = { count, total: round(this.totals[p]!), self: round(this.selves[p]!), p50: round(rank(kept, 0.5)), p95: round(rank(kept, 0.95)), max: round(this.maxes[p]!) };
    }
    this.counts.fill(0);
    this.totals.fill(0);
    this.selves.fill(0);
    this.maxes.fill(0);
    return out;
  }
}

function rank(sorted: Float64Array, q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

/** To the microsecond, which is finer than performance.now() promises anyway. */
function round(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}
