/** What a prediction's drift says to do: nothing, nothing much, or find the disagreement. */
export type DriftVerdict = "matched" | "jitter" | "diverging";

/** A running summary of a prediction's mispredictions, over about the last second of room ticks. */
export interface Drift {
  /** The share of replays that mispredicted, from 0 to 1, ticks without a replay counting as matched. */
  rate: number;
  /** The size of mispredictions, matched replays counting 0. */
  average: number;
  /** The largest recent misprediction, falling to a tenth within a second. */
  peak: number;
  /** The size of the last misprediction, 0 before the first. */
  last: number;
  /** The fields of the last misprediction. */
  fields: readonly string[];
  /** `matched` with no recent mispredictions, `diverging` when half or more replays mispredict, else `jitter`. */
  verdict: DriftVerdict;
}

/** A running summary of the mispredictions of a prediction's bubble's members, with its size. */
export interface BubbleDrift extends Drift {
  /** The bubble's members now, roots aside. */
  members: number;
  /** The most members over about the last second of live steps. */
  membersPeak: number;
  /**
   * `diverging` when a member was drawn more than `bubbleTolerance` off lately, that is when
   * `peak` is over it; `jitter` when members mispredicted by less; `matched` when they didn't.
   */
  verdict: DriftVerdict;
}

/** Seconds over which `rate` and `average` forget. */
const TIME_CONSTANT = 0.5;
/** What's left of `peak` after a second. */
const PEAK_PER_SECOND = 0.1;
/**
 * Seconds of the room's clock past the last replay that reading drift doesn't count as matched
 * ticks: the next ack is still on its way for that long under any usual round trip.
 */
const GRACE = 0.5;
const MATCHED_BELOW = 0.01;
const DIVERGING_FROM = 0.5;

export function verdict(rate: number): DriftVerdict {
  return rate < MATCHED_BELOW ? "matched" : rate < DIVERGING_FROM ? "jitter" : "diverging";
}

/** Folds each replay's misprediction into a `Drift`, decayed by the room ticks between them. */
export class DriftTracker {
  private rate = 0;
  private average = 0;
  private peak = 0;
  private last = 0;
  private fields: readonly string[] = [];
  /** The room tick the rest were folded or decayed to; 0 before the first replay. */
  private tick = 0;

  /**
   * Adds a replay of `tick` that found `fields` different, the largest by `size`; none for a
   * match. `missed` is a miss with no fields, as of entities alone.
   */
  fold(tick: number, tickRate: number, fields: readonly string[], size: number, missed = fields.length > 0): void {
    // The ticks since the last replay, before this one, were matched.
    if (this.tick > 0) [this.rate, this.average, this.peak] = this.decayed(tick - 1, tickRate);
    this.tick = Math.max(this.tick, tick);
    const alpha = 1 - Math.exp(-1 / (TIME_CONSTANT * tickRate));
    this.rate += ((missed ? 1 : 0) - this.rate) * alpha;
    this.average += (size - this.average) * alpha;
    this.peak = Math.max(size, this.peak * PEAK_PER_SECOND ** (1 / tickRate));
    if (missed) {
      this.last = size;
      this.fields = fields;
    }
  }

  /**
   * The drift as of room tick `tick`, without changing what's kept. Ticks more than GRACE past
   * the last replay count as matched, as in a room that sends no updates because nothing changes.
   */
  read(tick: number, tickRate: number): Drift {
    const quiet = tick - Math.ceil(GRACE * tickRate);
    const [rate, average, peak] = tickRate > 0 && this.tick > 0 ? this.decayed(quiet, tickRate) : [this.rate, this.average, this.peak];
    return { rate, average, peak, last: this.last, fields: this.fields, verdict: verdict(rate) };
  }

  reset(): void {
    this.rate = this.average = this.peak = this.last = this.tick = 0;
    this.fields = [];
  }

  private decayed(tick: number, tickRate: number): [number, number, number] {
    const n = Math.max(0, tick - this.tick);
    const keep = Math.exp(-n / (TIME_CONSTANT * tickRate));
    return [this.rate * keep, this.average * keep, this.peak * PEAK_PER_SECOND ** (n / tickRate)];
  }
}
