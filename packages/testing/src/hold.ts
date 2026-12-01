import type { TestClock } from "./index.js";

interface Timer {
  inner: unknown;
  cancelled: boolean;
  /** When it falls due on the test clock, unthrottled. */
  at: number;
  due: () => void;
}

/**
 * Callbacks on a test clock that can be held back, as a blocked event loop holds them, and
 * timers that can be throttled, as a browser throttles a background tab's.
 */
export class Hold {
  private every = 0;
  /** Timers waiting for a multiple of `every`, which run as they would have once it's unset. */
  private readonly throttled = new Set<Timer>();
  private until = -Infinity;
  private readonly queue: (() => void)[] = [];
  private timer: unknown;

  constructor(private readonly inner: TestClock) {}

  /**
   * Makes timers of views made with `throttles` fire only on multiples of `ms`, or as they would
   * have when 0, as a browser does when a tab goes to the background and comes back.
   */
  throttle(ms: number): void {
    this.every = ms;
    if (ms > 0) return;
    for (const timer of this.throttled) {
      this.inner.clearTimeout(timer.inner);
      timer.inner = this.inner.setTimeout(timer.due, Math.max(0, timer.at - this.inner.now()));
    }
    this.throttled.clear();
  }

  /** Holds callbacks for `ms` from now, or longer if a hold already runs past then. */
  hold(ms: number): void {
    this.until = Math.max(this.until, this.inner.now() + ms);
  }

  /** Runs `fn` now, or once the hold is over, after those held before it. */
  defer(fn: () => void): void {
    if (this.inner.now() >= this.until && this.queue.length === 0) return fn();
    this.queue.push(fn);
    this.arm();
  }

  /**
   * A clock whose callbacks go through the hold. `rate` is how fast it runs against the test
   * clock; `throttles` makes its timers follow `every`.
   */
  view(opts: { rate?: number; throttles?: boolean } = {}): { now(): number; wall(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(timer: unknown): void } {
    const rate = opts.rate ?? 1;
    const inner = this.inner;
    return {
      now: () => inner.now() * rate,
      wall: () => inner.wall() + inner.now() * (rate - 1),
      setTimeout: (fn, ms) => {
        const due = () => {
          this.throttled.delete(timer);
          const now = inner.now();
          const at = opts.throttles && this.every > 0 ? Math.ceil(now / this.every) * this.every : now;
          if (at > now) {
            timer.inner = inner.setTimeout(due, at - now);
            this.throttled.add(timer);
          } else this.defer(() => timer.cancelled || fn());
        };
        const timer: Timer = { inner: undefined, cancelled: false, at: inner.now() + Math.max(0, ms) / rate, due };
        timer.inner = inner.setTimeout(due, Math.max(0, ms) / rate);
        return timer;
      },
      clearTimeout: (t) => {
        const timer = t as Timer | undefined;
        if (!timer) return;
        timer.cancelled = true;
        this.throttled.delete(timer);
        inner.clearTimeout(timer.inner);
      },
    };
  }

  private arm(): void {
    if (this.timer !== undefined) return;
    this.timer = this.inner.setTimeout(() => {
      this.timer = undefined;
      if (this.inner.now() < this.until) return this.arm();
      // A callback may start another hold; the rest then wait for it.
      while (this.queue.length > 0 && this.inner.now() >= this.until) this.queue.shift()!();
      if (this.queue.length > 0) this.arm();
    }, Math.max(0, this.until - this.inner.now()));
  }
}
