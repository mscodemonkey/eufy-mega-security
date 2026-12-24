/**
 * Measures completed video-command and output intervals without retaining media.
 * Each PPCS session owns one clock and counter set. Its provider consumes a
 * detached snapshot when logging closure, independently of playback decisions.
 */

/** Session-local timing observations, excluding startup and the terminal idle tail. */
export interface PpcsVideoTimingSnapshot {
  readonly maximumCommandGapMs: number | null;

  /** The longest interval between output writes, or null before two writes. */
  readonly outputGap: {
    readonly milliseconds: number;
    readonly startMs: number;
    readonly endMs: number;

    /** Includes the command producing the ending output, when it arrived in this interval. */
    readonly commands: number;
  } | null;
}

/**
 * Keeps constant-size monotonic timing for one session, without I/O or timers.
 * Input means a complete accepted video command, before assembly and framing.
 * Output means normalized bytes written by that session, not a displayed frame.
 * Snapshots cannot mutate the retained longest interval. Retirement adds no
 * artificial gap while a viewer is no longer reading.
 */
export class PpcsVideoTiming {
  private readonly started: number;
  private lastCommand: number | undefined;
  private lastOutput: number | undefined;
  private commandCount = 0;
  private commandsAtOutput = 0;
  private maximumCommandGapMs: number | null = null;
  private outputGap: PpcsVideoTimingSnapshot["outputGap"] = null;

  /** The owner supplies a monotonic clock. Tests can control it without waiting. */
  constructor(private readonly now: () => number = () => performance.now()) {
    this.started = now();
  }

  /** Observe an accepted video command, including commands that produce no output. */
  command(): void {
    const elapsed = this.now() - this.started;
    if (this.lastCommand !== undefined) {
      this.maximumCommandGapMs = Math.max(this.maximumCommandGapMs ?? 0,
        Math.round(elapsed - this.lastCommand));
    }
    this.lastCommand = elapsed;
    this.commandCount++;
  }

  /** Observe a successful output write, preserving the first longest interval on ties. */
  output(): void {
    const elapsed = this.now() - this.started;
    if (this.lastOutput !== undefined) {
      const milliseconds = Math.round(elapsed - this.lastOutput);
      if (this.outputGap === null || milliseconds > this.outputGap.milliseconds) {
        this.outputGap = { milliseconds, startMs: Math.round(this.lastOutput), endMs: Math.round(elapsed),
          commands: this.commandCount - this.commandsAtOutput };
      }
    }
    this.lastOutput = elapsed;
    this.commandsAtOutput = this.commandCount;
  }

  /** Copy numeric observations without sampling the clock or counting an unfinished gap. */
  snapshot(): PpcsVideoTimingSnapshot {
    return { maximumCommandGapMs: this.maximumCommandGapMs,
      outputGap: this.outputGap === null ? null : { ...this.outputGap } };
  }
}
