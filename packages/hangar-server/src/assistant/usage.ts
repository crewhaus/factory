/**
 * What the assistant was used for, and the daily caps: `<Home's folder>/assistant/usage/`,
 * readable only by its owner. Two lines a turn under one id: `started`, before the model is
 * asked, and `ended`, after. A line holds who asked, the object, the model, tokens, the cost
 * and counts; never a question, an answer, a reason or a record's text.
 *
 * A turn that started and never ended counts as one answer of unknown cost. A turn whose
 * line cannot be written, or a day whose lines cannot be read, asks no model.
 */
import type { AssistantCaps, AssistantUsedToday } from "@crewhaus/control-contract";
import { type Ledger, append, readPage } from "@crewhaus/control-records";
import type { Caller } from "../access";

/** Where the lines are, under Home's own folder. */
export const USAGE_DIR = "assistant/usage";

export const DEFAULT_CAPS: AssistantCaps = Object.freeze({ dailyCapUsd: 1, dailyCapAnswers: 20 });

/** How a turn ended. */
export type UsageOutcome = "answered" | "failed" | "stopped" | "capped";

/** What a line says of the turn it is about. */
export type UsageTurn = {
  /** `<conversation>/<turn>`. */
  readonly id: string;
  readonly principal: string;
  /** The ref of the object asked about. */
  readonly scope: string;
  readonly provider: string;
  readonly model: string;
};

export type UsageEnd = UsageTurn & {
  readonly usage: {
    readonly in: number;
    readonly out: number;
    /** `null`: unknown. */
    readonly costUsdMicros: number | null;
  };
  readonly pieces: number;
  readonly withheld: number;
  readonly warned: number;
  readonly toolCalls: number;
  readonly suggestions: number;
  readonly dropped: number;
  readonly outcome: UsageOutcome;
};

export type UsageLedger = {
  /** Record that a turn starts; `false` when it could not be. */
  started(turn: UsageTurn): boolean;
  /** Record how it ended; `false` when it could not be, and it then counts as unknown cost. */
  ended(turn: UsageEnd): boolean;
  /** What a member used today (UTC), or `undefined` when today's lines cannot be read. */
  usedToday(principal: string): AssistantUsedToday | undefined;
};

/** Whom a line names: the member, or `home` for Home's own key. Never this computer's user. */
export function usagePrincipal(caller: Caller): string {
  return caller.principal.startsWith("prn_") ? caller.principal : "home";
}

/** Whether a member may ask no more today. */
export function capReached(used: AssistantUsedToday, caps: AssistantCaps): boolean {
  return (
    used.costUsdMicros >= Math.round(caps.dailyCapUsd * 1_000_000) ||
    used.unpricedAnswers >= caps.dailyCapAnswers
  );
}

/** How many lines one read of the day takes at a time. */
const PAGE = 500;

const dayOf = (iso: string): string => iso.slice(0, 10);

/** The ledger of what the assistant was used for. A line is the record; nothing here is claimed. */
function assistantUsageLedger(hangarRoot: string): Ledger {
  return {
    root: hangarRoot,
    records: { dir: USAGE_DIR },
    lock: "assistant/usage.lock",
    claims: "assistant/claims",
  };
}

export function openUsageLedger(
  hangarRoot: string,
  deps: { readonly now: () => number; readonly onWarn: (message: string) => void },
): UsageLedger {
  const ledger = assistantUsageLedger(hangarRoot);
  const at = (): string => new Date(deps.now()).toISOString();
  const write = (line: Readonly<Record<string, unknown>>): boolean => {
    const answer = append(ledger, line);
    if (!answer.ok) {
      deps.onWarn(`hangar-server: the assistant's use could not be recorded: ${answer.reason}`);
    }
    return answer.ok;
  };
  return {
    started: ({ id, principal, scope, provider, model }) =>
      write({ v: 1, at: at(), id, state: "started", principal, scope, provider, model }),
    ended: (turn) => {
      const { id, principal, scope, provider, model, usage, outcome } = turn;
      const { pieces, withheld, warned, toolCalls, suggestions, dropped } = turn;
      return write({
        v: 1,
        at: at(),
        id,
        state: "ended",
        principal,
        scope,
        provider,
        model,
        usage: { in: usage.in, out: usage.out, costUsdMicros: usage.costUsdMicros },
        pieces,
        withheld,
        warned,
        toolCalls,
        suggestions,
        dropped,
        outcome,
      });
    },
    usedToday(principal) {
      const today = dayOf(at());
      /** Today's turns of this member, by id: the cost each ended with, `null` for unknown. */
      const turns = new Map<string, number | null>();
      let torn = 0;
      let before: Parameters<typeof readPage>[1]["before"];
      let earlier = false;
      for (;;) {
        const page = readPage(ledger, { limit: PAGE, ...(before !== undefined ? { before } : {}) });
        // Lines that could not be opened may be anyone's of today.
        if (page.gaps.some((gap) => gap.reason !== "unreadable" || gap.detail !== undefined)) {
          return undefined;
        }
        const lines = [
          ...page.items.map(({ record, at: place }) => ({
            record,
            seg: place.seg,
            off: place.off,
          })),
          ...page.gaps.map(({ seg, off }) => ({ record: undefined, seg, off })),
        ].sort((a, b) => b.seg - a.seg || b.off - a.off);
        let ofToday = false;
        for (const { record } of lines) {
          const said = record?.["at"];
          const day = typeof said === "string" ? dayOf(said) : undefined;
          const id = record?.["id"];
          if (record === undefined || day === undefined || typeof id !== "string") {
            // A line nothing can be read from, newer than any earlier day's, is one answer
            // whose cost is unknown.
            if (!earlier) torn += 1;
          } else if (day < today) earlier = true;
          else if (day === today) {
            ofToday = true;
            if (record["principal"] !== principal) continue;
            // Newest first: how a turn ended is met before that it started.
            if (record["state"] === "ended") turns.set(id, costOfLine(record));
            else if (!turns.has(id)) turns.set(id, null);
          }
        }
        if (page.next === undefined || (earlier && !ofToday)) break;
        before = page.next;
      }
      const costs = [...turns.values()];
      return {
        costUsdMicros: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
        unpricedAnswers: torn + costs.filter((cost) => cost === null).length,
      };
    },
  };
}

function costOfLine(record: Readonly<Record<string, unknown>>): number | null {
  const usage = record["usage"];
  const cost =
    typeof usage === "object" && usage !== null
      ? (usage as Record<string, unknown>)["costUsdMicros"]
      : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}
