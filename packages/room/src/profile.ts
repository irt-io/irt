/**
 * What the tick profiler times. `tick` is a whole tick; `writes`, `bots`, `stepper`, `onTick` and
 * `flush` are its parts (`writes` applies owner writes, write handlers included; `flush` sends the
 * state update). `writes` also counts a connection's writes applied ahead of its call, message or
 * onLeave, between ticks. `store`, `assemble`, `pack` and `send` are parts of `flush`: encoding
 * the changes, hidden kinds' included, and appending them to the store; working out what each
 * connection is sent; packing those ops into parts and compressing them; and handing the parts
 * and acks to the room host's socket. `interest` is the part of `assemble` that works out views:
 * interest keys, `sees` and `priority`. `bots` is every bot behaviour's `tick`, before the
 * stepper. `timers` is housekeeping run by the clock rather than the tick: presence grace,
 * alarms, mute expiry, bot fill, bases and sleep, hooks it runs included. The rest are hooks,
 * timed per call.
 */
export const PHASES = ["tick", "writes", "stepper", "onTick", "flush", "onJoin", "onLeave", "onMessage", "call", "onPlayerLeave", "interest", "bots", "onAlarm", "timers", "assemble", "pack", "send", "store"] as const;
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
export const ASSEMBLE = 14;
export const PACK = 15;
export const SEND = 16;
export const STORE = 17;

/**
 * Milliseconds a phase took over one window, or over a recording. A window's percentiles come
 * from its last 256 samples, a recording's from its histogram.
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
  /** What outlives this runtime, which a parent that keeps it across hibernations gives the room host. */
  kept = new KeptProfile();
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

    const self = Math.max(0, ms - inner);
    const n = this.counts[phase]!;
    this.samples[phase * KEEP + (n % KEEP)] = ms;
    this.counts[phase] = n + 1;
    this.totals[phase]! += ms;
    this.selves[phase]! += self;
    if (ms > this.maxes[phase]!) this.maxes[phase] = ms;
    this.kept.recording?.add(phase, ms, self);
  }

  /**
   * Adds a run of onCreate, onWake or onHibernate, which goes to the room's `kept` rather than
   * the window: they run once a start or a hibernation, which a window would show for a second.
   */
  addHook(hook: LifecycleHook, start: number, end: number): void {
    const ms = end - start;
    this.kept.hooks[hook] = round(ms);
    this.kept.recording?.add(PHASES.length + HOOKS.indexOf(hook), ms, ms);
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

/** The hooks the profile gives the last duration of, in milliseconds, apart from its windows. */
export const HOOKS = ["onCreate", "onWake", "onHibernate"] as const;
export type LifecycleHook = (typeof HOOKS)[number];

/**
 * A room's profile that outlives the runtime: its lifecycle hooks' last durations, and the
 * recording in progress. `irt dev` keeps one per room through hibernations, so onHibernate shows
 * once the room is hibernated and a recording goes on when it wakes; a room host on its own
 * keeps one per runtime.
 */
export class KeptProfile {
  hooks: Partial<Record<LifecycleHook, number>> = {};
  recording: ProfileRecording | undefined;
}

/** A recording's summary: its phases and lifecycle hooks over the whole recording. */
export interface RecordingSummary {
  startedAt: string;
  /** Wall-clock milliseconds from its start to the summary. */
  duration: number;
  profile: Partial<Record<Phase | LifecycleHook, PhaseSummary>>;
}

/**
 * Buckets per doubling of a recording's histogram. A percentile is its bucket's upper bound, so
 * it's at most 2^(1/16), about 4.4%, over the true one, and never over the phase's max.
 */
const PER_DOUBLING = 16;
/**
 * Doublings above a microsecond the histogram covers. The last bucket holds every run from about
 * 128.6 s up, so a percentile that falls in it is the phase's max.
 */
const DOUBLINGS = 27;
const BUCKETS = DOUBLINGS * PER_DOUBLING + 1;
const SLOTS = PHASES.length + HOOKS.length;

/**
 * The tick profile over a recording of any length, in fixed memory: count, total, self and max
 * exactly, and percentiles from a log-scaled histogram of each phase's durations.
 */
export class ProfileRecording {
  private readonly buckets = new Uint32Array(SLOTS * BUCKETS);
  private readonly counts = new Float64Array(SLOTS);
  private readonly totals = new Float64Array(SLOTS);
  private readonly selves = new Float64Array(SLOTS);
  private readonly maxes = new Float64Array(SLOTS);

  /** `startedAt` is in wall-clock milliseconds. */
  constructor(readonly startedAt: number) {}

  add(slot: number, ms: number, self: number): void {
    const us = ms * 1000;
    const bucket = us <= 1 ? 0 : Math.min(BUCKETS - 1, Math.ceil(Math.log2(us) * PER_DOUBLING));
    this.buckets[slot * BUCKETS + bucket]!++;
    this.counts[slot]!++;
    this.totals[slot]! += ms;
    this.selves[slot]! += self;
    if (ms > this.maxes[slot]!) this.maxes[slot] = ms;
  }

  /** The recording so far, at `now` in wall-clock milliseconds, leaving out phases that didn't run. */
  summary(now: number): RecordingSummary {
    const profile: RecordingSummary["profile"] = {};
    const names = [...PHASES, ...HOOKS];
    for (let slot = 0; slot < SLOTS; slot++) {
      const count = this.counts[slot]!;
      if (count === 0) continue;
      const max = this.maxes[slot]!;
      const at = (q: number) => Math.min(max, this.upTo(slot, Math.max(1, Math.ceil(q * count))));
      profile[names[slot]!] = { count, total: round(this.totals[slot]!), self: round(this.selves[slot]!), p50: round(at(0.5)), p95: round(at(0.95)), max: round(max) };
    }
    return { startedAt: new Date(this.startedAt).toISOString(), duration: Math.max(0, Math.round(now - this.startedAt)), profile };
  }

  /** The upper bound, in milliseconds, of the bucket that holds a slot's `rank`th shortest duration. */
  private upTo(slot: number, rank: number): number {
    let seen = 0;
    for (let b = 0; b < BUCKETS; b++) {
      seen += this.buckets[slot * BUCKETS + b]!;
      // The last bucket has no upper bound but the max.
      if (seen >= rank) return b === BUCKETS - 1 ? Infinity : 2 ** (b / PER_DOUBLING) / 1000;
    }
    return Infinity;
  }
}

/** `irt dev`'s kept profiles, one a room, which it gives the room host for each room it starts. */
export class KeptProfiles {
  private readonly rooms = new Map<string, KeptProfile>();

  of(project: string, id: string): KeptProfile {
    const key = `${project}/${id}`;
    let kept = this.rooms.get(key);
    if (!kept) this.rooms.set(key, (kept = new KeptProfile()));
    return kept;
  }

  forget(project: string, id: string): void {
    this.rooms.delete(`${project}/${id}`);
  }

  /** Forgets every room's, as a restart of the room host loses them. */
  clear(): void {
    this.rooms.clear();
  }
}
