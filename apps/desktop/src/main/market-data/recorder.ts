import type { ClockPort } from '@cslytics/ports';
import type { RecordOutcome } from './portfolio.js';

/**
 * The hourly valuation record (valuation history plan D7, §5.3): every account's worth, written once
 * an hour while the app runs, whether or not anyone opens the Portfolio.
 *
 * Its first pass waits three minutes, so sessions, walks and the first price fetch have had their
 * turn. A pass in which every account got its point, already had one, had nothing to record, or
 * holds more kinds than the engine summarises is done with the hour, and the next comes two minutes
 * into the next UTC hour, after the hourly price snapshot has had its turn too: neither of the last
 * two answers changes within the hour, and asking again every five minutes would ask it for good.
 * Otherwise the refused accounts are tried again five minutes on: a missing point is a gap the graph
 * runs straight across, and a point over half the books would be a fall that never happened. A pass
 * that throws (the engine not up yet, a host out of reach) is reported and tried again five minutes
 * on as well.
 *
 * The recorder runs only while main would answer `portfolio.valuation` at all: the sign-in wall and
 * the stop switch hold for it as for the page, and `permitted` is how main says so. What a pass
 * reads, and that it reads no price from a network, is `recordValuation`'s.
 *
 * Time comes from a `ClockPort`, so the unit test drives it on a virtual clock.
 */

export type RecorderPassOutcome =
  /** Every account is done with this hour. */
  | 'recorded'
  /** Some account was refused, and is tried again soon. */
  | 'pending'
  /** Main would refuse `portfolio.valuation` now; nothing was asked. */
  | 'not-permitted'
  | 'failed';

export type RecorderStatus = {
  lastPassAt: string | null;
  lastOutcome: RecorderPassOutcome | null;
  nextAt: string | null;
  /** What each account came to on the last pass that reached the engine. */
  accounts: RecordOutcome[];
};

export type ValuationRecorderOptions = {
  /** After `start`, before the first pass. */
  firstPassMs: number;
  /** How far into the next UTC hour a pass that finished the hour comes. */
  hourOffsetMs: number;
  /** After a pass that left an account refused, threw, or was not permitted. */
  retryMs: number;
};

export const DEFAULT_RECORDER_OPTIONS: ValuationRecorderOptions = { firstPassMs: 3 * 60_000, hourOffsetMs: 2 * 60_000, retryMs: 5 * 60_000 };

const HOUR_MS = 60 * 60_000;

export class ValuationRecorder {
  private readonly options: ValuationRecorderOptions;
  private running = false;
  private nextAtMs = 0;
  private inflight: Promise<RecorderPassOutcome> | null = null;
  private wake: (() => void) | null = null;
  private lastPassAt: string | null = null;
  private lastOutcome: RecorderPassOutcome | null = null;
  private accounts: RecordOutcome[] = [];

  constructor(
    private readonly deps: {
      /** One pass over every account at `now`: `recordValuation` in main. */
      record: (now: Date) => Promise<RecordOutcome[]>;
      /** Whether main would answer `portfolio.valuation` now. */
      permitted: () => boolean;
      clock: ClockPort;
      log?: (message: string, detail?: unknown) => void;
    },
    options: Partial<ValuationRecorderOptions> = {}
  ) {
    this.options = { ...DEFAULT_RECORDER_OPTIONS, ...options };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextAtMs = this.deps.clock.now().getTime() + this.options.firstPassMs;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.wake?.();
  }

  status(): RecorderStatus {
    return {
      lastPassAt: this.lastPassAt,
      lastOutcome: this.lastOutcome,
      nextAt: this.running ? new Date(this.nextAtMs).toISOString() : null,
      accounts: [...this.accounts]
    };
  }

  /** One pass, now; a second call while one is running joins it, so two passes never overlap. */
  pass(): Promise<RecorderPassOutcome> {
    this.inflight ??= this.once().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /**
   * Resolves once no pass is in the air: at once when none is, else when the one running ends,
   * however it ends. A pass reads its accounts before it writes their points, so one that was
   * running when an account went may still write that account's point; this is what the removal
   * waits on before it forgets the account once more.
   */
  async idle(): Promise<void> {
    // A pass never rejects (`once` settles every outcome), and one started meanwhile is waited for too.
    while (this.inflight !== null) await this.inflight;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      if (this.deps.clock.now().getTime() >= this.nextAtMs) await this.pass();
      if (!this.running) break;
      const wait = Math.max(1_000, this.nextAtMs - this.deps.clock.now().getTime());
      await Promise.race([this.deps.clock.sleep(wait), new Promise<void>((resolve) => { this.wake = resolve; })]);
      this.wake = null;
    }
  }

  private async once(): Promise<RecorderPassOutcome> {
    const started = this.deps.clock.now();
    this.lastPassAt = started.toISOString();
    try {
      if (!this.deps.permitted()) return this.settle('not-permitted', this.retryAt());
      const outcomes = await this.deps.record(started);
      this.accounts = outcomes;
      // Nothing to record, and more kinds than the engine summarises, are answers for the hour;
      // every other refusal is asked again soon.
      const done = outcomes.every((outcome) => outcome.refusal === null || outcome.refusal === 'nothing-observed' || outcome.refusal === 'too-many-kinds');
      if (!done) return this.settle('pending', this.retryAt());
      const nextHour = Math.floor(started.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS;
      return this.settle('recorded', nextHour + this.options.hourOffsetMs);
    } catch (error) {
      // Say so and keep the loop, which is the only thing that will try again.
      this.deps.log?.('valuation record pass failed', error);
      return this.settle('failed', this.retryAt());
    }
  }

  private retryAt(): number {
    return this.deps.clock.now().getTime() + this.options.retryMs;
  }

  private settle(outcome: RecorderPassOutcome, nextAtMs: number): RecorderPassOutcome {
    this.lastOutcome = outcome;
    this.nextAtMs = nextAtMs;
    // A pass called from outside the loop moves the next one: the loop's wait is measured again.
    this.wake?.();
    return outcome;
  }
}
