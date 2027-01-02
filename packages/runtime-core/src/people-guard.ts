/**
 * What a conversation is held to once it used a person's profile notes, from its first
 * model call when it is resumed and until it ends:
 *
 * - its fence: its models, its sub-agents' and its side calls' stay where every grant it
 *   used lets the notes go;
 * - its tools: one that every grant the conversation used names may send notes out. At any
 *   other external tool, a payload that carries the words of a note this invocation was
 *   sent is blocked, and the call is refused outright under a grant that keeps the notes on
 *   this computer, and in a resumed conversation until this invocation was sent every note
 *   the conversation was sent before (a note is known by its id, so one that was corrected
 *   since is recognized by its new words only);
 * - the programs of the project its tools start: only in the sandbox
 *   ({@link startsProgramHere}), whichever tools a grant names;
 * - its audit records: the text of a justification is sealed, or left out;
 * - its sub-agents: each is recorded as part of it before anything of it is written, and so
 *   is a run that carries it on.
 *
 * The rule travels in the ambient scope (run-context's `PeopleRule`), so it binds a
 * sub-agent, a sub-agent's sub-agent and a side call alike, and none of them is handed a
 * people field.
 *
 * Whether a resumed conversation used notes is read from the harness's own records (its
 * `touched.jsonl` rows and its own log), with or without a people seam and whatever became
 * of the grant since. A record that cannot be read counts as having used them. A
 * conversation that used none runs as one in a harness with no profiles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type PeopleUse,
  type TouchedConversation,
  appendCarriedRun,
  appendTouchedChildren,
  readTouchedConversation,
  subAgentsStartedBy,
  touchedUndetermined,
} from "@crewhaus/control-records";
import { type Logger, createLogger } from "@crewhaus/logging";
import {
  type LocalityFence,
  type PeopleRule,
  currentLocality,
  currentPeopleRule,
  intersectFences,
  runWithScope,
} from "@crewhaus/run-context";
import type { PeopleSeam, PeopleUseRecords, SealedAuditText } from "./people-seam";

/** What the model reads when a call to an external tool is refused in such a conversation. */
export const PEOPLE_TOOL_REFUSED =
  "This conversation uses private profile notes that may not leave through this tool, so it can't be used now.";

/** What the model reads when such a conversation asks for a program on this computer. */
export const PEOPLE_PROGRAM_REFUSED =
  "This conversation used private profile notes, so it can't start programs on this computer: what they write can't be kept out of the harness's backups. Use the file tools instead.";

/** Why, for the records of the call. */
export const PROGRAM_REFUSAL_REASON =
  "the conversation used private profile notes, and what a program on this computer writes can't be kept out of the harness's backups";

/**
 * The tools that start a fixed program of the system, with arguments of their own making, and
 * write only where their own check looks. Any other tool that writes and declares
 * `ioCapability: "process"` is one that may run a program of the project; one that is new counts
 * as such until somebody has read it.
 */
export const STARTS_NO_CODE_OF_THE_PROJECT: ReadonlySet<string> = new Set([
  // `tar` or `zip`, into the archive the call names.
  "ArchiveCreate",
  // `tar` or `unzip`, into a staging folder; what lands is looked at member by member.
  "ArchiveExtract",
  // The clipboard's program, which is handed the text and writes no file.
  "ClipboardWrite",
  // The notifier's program, which is handed the text and writes no file.
  "DesktopNotify",
  // Starts none: it signals one that runs.
  "ProcessStop",
]);

/**
 * Whether a call of `tool` runs a program on this computer that could write anywhere in the
 * harness: a tool that writes and starts programs, or one that needs a sandbox in a run that
 * would not ask whether there is one (`unsandboxed`: `bypass`, with none).
 */
export function startsProgramHere(
  tool: {
    readonly name: string;
    readonly readOnly: boolean;
    readonly requiresSandbox: boolean;
    readonly ioCapability?: string;
  },
  unsandboxed: boolean,
): boolean {
  if (tool.requiresSandbox && unsandboxed) return true;
  return (
    !tool.readOnly &&
    tool.ioCapability === "process" &&
    !STARTS_NO_CODE_OF_THE_PROJECT.has(tool.name)
  );
}

const THIS_COMPUTER: LocalityFence = { mode: "this-computer" };

const NOT_TOUCHED: TouchedConversation = {
  touched: false,
  undetermined: false,
  uses: [],
  notes: new Map(),
};

/** The loop options the guard reads. */
export type PeopleGuardOptions = {
  readonly people?: PeopleSeam;
  readonly resume?: { readonly sessionId: string };
  readonly runContext?: { readonly logger?: Logger };
};

/** Where the conversation's records are, both absolute. */
export type PeopleGuardPlaces = {
  /** The harness directory that holds the loop's control records (`ledgerRoot`). */
  readonly harnessDir: string;
  readonly sessionRoot: string;
};

/** The audit sink the guard wraps, by the one method it has. */
type AuditSink<K extends string> = {
  append(input: { readonly kind: K; readonly payload: unknown }): Promise<unknown>;
};

export type PeopleGuard = {
  /** What the records said of the conversation when the guard was made. */
  readonly before: TouchedConversation;
  /** The fence to arm for the loop, or `undefined` for none. */
  readonly locality: LocalityFence | undefined;
  readonly rule: PeopleRule;
  /** What the people seam reports as it records a use (`createPeopleTurns`). */
  readonly records: PeopleUseRecords;
  /**
   * `sink`, with the words of a justification sealed while the conversation is touched.
   * Every other record, and every record of an untouched conversation, passes as it is.
   */
  readonly auditSink: <K extends string>(sink: AuditSink<K>, logger: Logger) => AuditSink<K>;
};

const guards = new AsyncLocalStorage<{ readonly opts: object; readonly guard: PeopleGuard }>();

/**
 * The guard this `runChatLoop` invocation runs under, or `undefined` with none. A loop it
 * starts has options of its own, and so none of its guard: the rule reaches it through the
 * scope.
 */
export function peopleGuardFor(opts: object): PeopleGuard | undefined {
  const current = guards.getStore();
  return current?.opts === opts ? current.guard : undefined;
}

/** Whether this invocation still has to ask {@link peopleGuardOf}. */
export function mayNeedPeopleGuard(opts: PeopleGuardOptions): boolean {
  return (
    (opts.people !== undefined || opts.resume !== undefined) && peopleGuardFor(opts) === undefined
  );
}

/** Run `fn`, this invocation's loop, under `guard`: its fence and its rule armed. */
export function underPeopleGuard<T>(opts: object, guard: PeopleGuard, fn: () => T): T {
  return guards.run({ opts, guard }, () =>
    runWithScope(
      {
        peopleRule: guard.rule,
        ...(guard.locality !== undefined ? { locality: guard.locality } : {}),
      },
      fn,
    ),
  );
}

const undeterminedWarned = new Set<string>();

/**
 * Say once per process and harness why a conversation is kept to this computer. Said
 * before a model is resolved: the fence may refuse the one the harness names.
 */
function warnUndetermined(harnessDir: string, logger: Logger): void {
  if (undeterminedWarned.has(harnessDir)) return;
  undeterminedWarned.add(harnessDir);
  logger.warn(
    "people: the record of which conversations used profile notes could not be read whole, so this conversation is kept to this computer",
    { record: ".crewhaus/run/control/people/touched.jsonl" },
  );
}

/** What the records say of the conversation `opts` resumes. */
function recordedBefore(
  opts: PeopleGuardOptions,
  { harnessDir, sessionRoot }: PeopleGuardPlaces,
): TouchedConversation {
  if (opts.resume === undefined) return NOT_TOUCHED;
  return readTouchedConversation(harnessDir, opts.resume.sessionId, { sessionRoot });
}

/**
 * Whether this invocation's guard still covers all the records say of the conversation it
 * resumes. Asked once its messages are read: another process may have used notes in it since
 * the guard was made, and a use is on record before anything can quote its notes.
 */
export function peopleGuardCovers(opts: PeopleGuardOptions, places: PeopleGuardPlaces): boolean {
  const { undetermined, uses, notes } = peopleGuardFor(opts)?.before ?? NOT_TOUCHED;
  // Held to the strictest rule there is already.
  if (undetermined) return true;
  const now = recordedBefore(opts, places);
  if (now.undetermined) return false;
  return now.uses.every(({ grant }) => {
    if (!uses.some((use) => use.grant === grant)) return false;
    const known = grant !== undefined ? notes.get(grant) : undefined;
    if (grant === undefined || known === undefined) return true;
    const sent = now.notes.get(grant);
    return sent !== undefined && [...sent].every((ref) => known.has(ref));
  });
}

/**
 * Put `run`, which carries on the conversation `opts` resumes, on record as one of its runs,
 * under every grant it used before. Answers whether it is on record. For a conversation that
 * used no notes there is nothing to record, nor for one whose records could not be read and
 * name no use: every reader takes each conversation as one that did then.
 */
export async function recordCarriedOn(
  opts: PeopleGuardOptions,
  { harnessDir, sessionRoot }: PeopleGuardPlaces,
  run: { readonly run: string; readonly parent?: string },
): Promise<boolean> {
  const uses = peopleGuardFor(opts)?.before.uses ?? [];
  if (opts.resume === undefined || uses.length === 0) return true;
  const carried = { session: opts.resume.sessionId, ...run };
  return appendCarriedRun(harnessDir, uses, carried, { sessionRoot });
}

/** `answer` when it is a fence, else the narrowest one. */
function fenceOr(answer: LocalityFence | undefined): LocalityFence {
  const listed =
    answer?.mode === "listed" && Array.isArray(answer.providers) && Array.isArray(answer.hosts);
  return listed ? answer : THIS_COMPUTER;
}

/**
 * Where every grant `before` names lets its notes go. This computer when a grant can't be
 * told, or its record can't be read.
 */
async function keptFence(
  seam: PeopleSeam | undefined,
  before: TouchedConversation,
): Promise<LocalityFence> {
  if (seam?.grantProcessing === undefined || before.undetermined) return THIS_COMPUTER;
  let fence: LocalityFence | undefined;
  for (const { grant } of before.uses) {
    if (grant === undefined) return THIS_COMPUTER;
    let answer: LocalityFence | undefined;
    try {
      answer = await seam.grantProcessing(grant);
    } catch {
      return THIS_COMPUTER;
    }
    fence = intersectFences(fence, fenceOr(answer));
  }
  return fence ?? THIS_COMPUTER;
}

/** Whether `fence` allows nothing but this computer. */
function keepsHere(fence: LocalityFence | undefined): boolean {
  if (fence === undefined) return false;
  return (
    fence.mode === "this-computer" || (fence.providers.length === 0 && fence.hosts.length === 0)
  );
}

/** `answer` when it has a sealed text's shape, and nothing else it carries. */
function sealedOf(answer: SealedAuditText | undefined): SealedAuditText | undefined {
  const { alg, kid, iv, ct } = (answer?.sealed ?? {}) as Partial<SealedAuditText["sealed"]>;
  if (alg !== "A256GCM") return undefined;
  if (typeof kid !== "string" || typeof iv !== "string" || typeof ct !== "string") return undefined;
  return { sealed: { alg, kid, iv, ct } };
}

/**
 * The guard for one `runChatLoop` invocation: made for a loop with a people seam, and for
 * one that resumes a conversation that used notes. Any other gets none, and nothing is
 * armed for it.
 */
export async function peopleGuardOf(
  opts: PeopleGuardOptions,
  places: PeopleGuardPlaces,
): Promise<PeopleGuard | undefined> {
  const { harnessDir, sessionRoot } = places;
  const seam = opts.people;
  const before = recordedBefore(opts, places);
  if (seam === undefined && !before.touched) return undefined;
  const { undetermined } = before;
  if (undetermined) warnUndetermined(harnessDir, opts.runContext?.logger ?? createLogger());

  let touched = before.touched;
  const uses = new Map(before.uses.map((use) => [use.grant, use] as const));
  // The notes the conversation was sent before and this invocation was not, by grant:
  // `undefined` for a grant whose notes can't be told. The conversation's own words may
  // quote them, and the egress check knows only the notes this invocation was sent.
  const unseen = new Map(
    before.uses.map(({ grant }) => {
      const sent = grant !== undefined ? before.notes.get(grant) : undefined;
      return [grant, sent !== undefined ? new Set(sent) : undefined] as const;
    }),
  );
  const allSeen = (): boolean =>
    !undetermined && [...unseen.values()].every((refs) => refs?.size === 0);
  // A conversation this one descends from has uses of its own, which are not told here.
  const outer = currentPeopleRule();

  /** Every grant the conversation used, or `undefined` when they can't all be told. */
  const grants = (): readonly string[] | undefined => {
    if (undetermined || uses.size === 0) return undefined;
    const known = [...uses.keys()].filter((grant) => grant !== undefined);
    return known.length === uses.size ? known : undefined;
  };

  /** Whether every grant the conversation used names `tool`. */
  const named = (tool: string): boolean => {
    try {
      return (
        grants()?.every((grant) => seam?.sinkOverride?.({ tool, grant })?.people === "warn") ===
        true
      );
    } catch {
      return false;
    }
  };

  const rule: PeopleRule = {
    touched: () => touched,
    externalTool: (tool) => {
      if (!touched) return undefined;
      if (named(tool)) return "warn";
      return keepsHere(currentLocality()) || !allSeen() ? "refuse" : "block";
    },
    childStarts: async (child) =>
      !touched ||
      (await appendTouchedChildren(harnessDir, [...uses.values()], [child], { sessionRoot })),
  };

  let sealWarned = false;
  /** `text` sealed for the grants used so far, or no text at all. */
  const sealed = async (text: string, logger: Logger): Promise<unknown> => {
    const under = outer?.touched() === true ? undefined : grants();
    try {
      if (under !== undefined) {
        const answer = sealedOf(await seam?.sealAuditText?.({ text, grants: under }));
        if (answer !== undefined) return answer;
      }
    } catch {
      // Left out below: the error could quote the text.
    }
    if (!sealWarned) {
      sealWarned = true;
      logger.warn(
        "people: a justification could not be sealed, so its text is left out of the audit log",
      );
    }
    return { sealed: null };
  };

  return {
    before,
    locality: before.touched
      ? intersectFences(await keptFence(seam, before), seam?.fence)
      : seam?.fence,
    rule,
    records: {
      used: (use) => {
        uses.set(use.grant, use);
        touched = true;
      },
      sent: (grant, refs) => {
        for (const ref of refs) unseen.get(grant)?.delete(ref);
      },
      subAgentsBefore: async (use, session) => {
        const { started, ...read } = subAgentsStartedBy(sessionRoot, session);
        if (touchedUndetermined(read)) return false;
        return appendTouchedChildren(harnessDir, [use], started, { sessionRoot });
      },
    },
    auditSink: (sink, logger) => ({
      append: async (input) => {
        const kind: string = input.kind;
        if (
          kind !== "permission_justification_evaluated" ||
          currentPeopleRule()?.touched() !== true
        )
          return sink.append(input);
        const payload = { ...(input.payload as Readonly<Record<string, unknown>>) };
        for (const field of ["justification", "reason"]) {
          const text = payload[field];
          if (typeof text === "string") payload[field] = await sealed(text, logger);
        }
        return sink.append({ ...input, payload });
      },
    }),
  };
}

/** Test-only: forget which harnesses were warned about. */
export function _resetPeopleGuardForTest(): void {
  undeterminedWarned.clear();
}
