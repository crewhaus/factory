/**
 * What carries notices out of Home while its tick goes on: one lane per outside sink, side by
 * side, each sending one notice at a time. A tick hands over the notices it planned and waits
 * for them only as long as its budget; a slow receiver holds up its own lane and nothing else.
 *
 * - A notice waits in its lane as a plan, not a promise: nothing is claimed until its own send
 *   starts, and the next tick drops what has not started and plans it afresh.
 * - What a send does (asking again who may hear of it, its claim, the request, its line) is
 *   the job's own `run`. A job that throws ends its turn, never its lane.
 * - A send a person waits for in their own request (a test notice) takes no lane, and is
 *   tracked here so that a stop covers it too.
 * - Once stopped, no send starts. The ones on their way out are waited for up to a bound, then
 *   told they were left: a send left writes nothing more.
 *
 * In memory only: what a restart needs is on the delivery ledger.
 */
import type { NoticeSink } from "./records";

/** A sink outside Home's own list. */
export type OutsideSink = Exclude<NoticeSink, "in-app">;

/** How long a tick waits for the sends it handed over, so a healthy one is in its report. */
export const SEND_BUDGET_MS = 1_000;
/** How long one send may take before it counts as failed; the mail client gives up at 20 s. */
export const SEND_CAP_MS = 30_000;
/** How long a stop waits for the sends on their way out. */
export const STOP_WAIT_MS = 3_000;

/** One notice to send: `run` claims it, sends it and keeps its line. */
export type SendJob = {
  readonly sink: OutsideSink;
  readonly notice: string;
  /** The condition it tells of, for a notice deduplicated while that holds. */
  readonly stateKey?: string;
  /** `left` aborts when a stopping Home stops waiting: nothing is written after it. */
  run(left: AbortSignal): Promise<void>;
};

export type NoticeSender = {
  /** Drop every job that has not started. */
  dropWaiting(): void;
  /**
   * Take these jobs, each into its sink's lane, and wait until every one has ended, or was
   * dropped, or `budgetMs` passed, or the sender was stopped.
   */
  offer(jobs: readonly SendJob[], budgetMs: number): Promise<void>;
  /**
   * Run a send outside the lanes, at once: a stop waits for it as for the others, and `left`
   * tells it when nobody does any more. `undefined`, and nothing runs, once stopped.
   */
  track<T>(run: (left: AbortSignal) => Promise<T>): Promise<T> | undefined;
  /** Whether this notice is on its way out now. */
  sending(notice: string): boolean;
  /** The conditions a notice on its way out tells of. */
  sendingStates(): readonly string[];
  /**
   * Start nothing from now on. Resolves once every send on its way out has ended, or after
   * `waitMs`, whichever comes first.
   */
  stop(waitMs: number): Promise<void>;
  stopped(): boolean;
};

type Waiting = { readonly job: SendJob; readonly ended: () => void };
type Lane = { waiting: Waiting[]; open?: SendJob };

/** Resolves when `done` does, after `ms`, or when `ended` aborts; leaves no timer or listener. */
async function atMost(done: Promise<unknown>, ms: number, ended?: AbortSignal): Promise<void> {
  let release: () => void = () => {};
  const late = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(release, ms);
  ended?.addEventListener("abort", release, { once: true });
  try {
    await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
    ended?.removeEventListener("abort", release);
  }
}

export function createNoticeSender(): NoticeSender {
  const lanes = new Map<OutsideSink, Lane>();
  /** One promise per send on its way out, in a lane or tracked; none rejects. */
  const open = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  const ended = new AbortController();
  const left = new AbortController();

  const startNext = (lane: Lane): void => {
    if (lane.open !== undefined) return;
    const next = lane.waiting.shift();
    if (next === undefined) return;
    lane.open = next.job;
    const turn = (async () => {
      try {
        await next.job.run(left.signal);
      } catch {
        // A job reports its own failure; its lane goes on.
      }
    })().then(() => {
      open.delete(turn);
      lane.open = undefined;
      next.ended();
      startNext(lane);
    });
    open.add(turn);
  };

  const dropWaiting = (): void => {
    for (const lane of lanes.values()) {
      for (const dropped of lane.waiting.splice(0)) dropped.ended();
    }
  };

  const openJobs = (): SendJob[] =>
    [...lanes.values()].flatMap((lane) => (lane.open !== undefined ? [lane.open] : []));

  return {
    dropWaiting,
    offer: async (jobs, budgetMs) => {
      if (stopping !== undefined || jobs.length === 0) return;
      const ends = jobs.map((job) => {
        let lane = lanes.get(job.sink);
        if (lane === undefined) {
          lane = { waiting: [] };
          lanes.set(job.sink, lane);
        }
        const into = lane;
        return new Promise<void>((resolve) => into.waiting.push({ job, ended: resolve }));
      });
      for (const lane of lanes.values()) startNext(lane);
      await atMost(Promise.all(ends), budgetMs, ended.signal);
    },
    track: (run) => {
      if (stopping !== undefined) return undefined;
      const sent = run(left.signal);
      const turn: Promise<void> = sent.then(
        () => void open.delete(turn),
        () => void open.delete(turn),
      );
      open.add(turn);
      return sent;
    },
    sending: (notice) => openJobs().some((job) => job.notice === notice),
    sendingStates: () =>
      openJobs().flatMap((job) => (job.stateKey !== undefined ? [job.stateKey] : [])),
    stop: (waitMs) => {
      if (stopping === undefined) {
        dropWaiting();
        const waited = open.size === 0 ? Promise.resolve() : atMost(Promise.all(open), waitMs);
        stopping = waited.then(() => left.abort());
        ended.abort();
      }
      return stopping;
    },
    stopped: () => stopping !== undefined,
  };
}
