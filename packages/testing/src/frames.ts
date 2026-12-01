export interface FrameOptions {
  /** Frames a second the screen draws at, such as 60 or 144. */
  fps: number;
  /** How far a frame's time strays from `1000 / fps`, as a share of it: 0.5 gives frames from half to one and a half as long. 0 by default. */
  uneven?: number;
  /** The share of frames that miss their slot and take twice as long, as when drawing overruns. 0 by default. */
  missed?: number;
  /** Uniform in [0, 1), for `uneven` and `missed`. Defaults to Math.random. */
  random?: () => number;
}

/** The times between the frames a screen draws, steady or uneven, for a test to move its clock by. */
export class Frames {
  private readonly ms: number;
  private readonly random: () => number;

  constructor(private readonly opts: FrameOptions) {
    if (!(opts.fps > 0)) throw new RangeError("fps must be positive");
    const uneven = opts.uneven ?? 0;
    if (!(uneven >= 0 && uneven < 1)) throw new RangeError("uneven must be at least 0 and less than 1");
    this.ms = 1000 / opts.fps;
    this.random = opts.random ?? Math.random;
  }

  /** The time to the next frame, in ms. */
  next(): number {
    const uneven = this.opts.uneven ? 1 + this.opts.uneven * (2 * this.random() - 1) : 1;
    const missed = this.opts.missed && this.random() < this.opts.missed ? 2 : 1;
    return this.ms * uneven * missed;
  }
}

/** The `clockRate` of a clock that gains `parts` per million against the room's, or loses them when negative. */
export function ppm(parts: number): number {
  return 1 + parts / 1e6;
}
