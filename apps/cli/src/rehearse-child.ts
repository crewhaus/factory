/**
 * `crewhaus rehearse _run <rh>`: the process a rehearsal's job runs in, started by
 * `crewhaus rehearse run` in the scratch copy it made. It reads the job from the copy, runs it
 * on the build's own spec, and leaves what it showed in the copy, as it was. The parent
 * knows every secret of the harness, those this process was never given included: it takes
 * them out before any of it is kept, however this process ends.
 *
 * It refuses without the marker its parent sets, and in any folder but the copy the marker
 * names. The job comes on its standard input, with the revision of the spec and of the
 * settings the copy was made with, and a word only the two processes know: it runs nothing
 * when the copy holds others, and its answer is signed with that word.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lower } from "@crewhaus/compiler";
import { type RehearsalCode, isId } from "@crewhaus/control-contract";
import {
  type RehearsableShape,
  type RehearsalChecks,
  type RehearseAnswer,
  isRehearsable,
  rehearse,
} from "@crewhaus/eval-runner/rehearsal";
import type { IrNode, IrSecurity } from "@crewhaus/ir";
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { parseSpec } from "@crewhaus/spec";
import type { ToolPackageImporter } from "@crewhaus/tool-categories";
import {
  appendRegularFile,
  readRegularFile,
  readRegularText,
} from "@crewhaus/tool-safety/regular-file";
import { activeBindings, createWorkspaceEngine } from "@crewhaus/tool-work/workspace";
import {
  DEFAULT_EGRESS_EMBEDDER_MODEL,
  createEgressMatcher,
  resolveEgressMatcherChoice,
} from "./egress-matcher";
import { createJustificationJudge, resolveJudgeChoice } from "./justification-gate";
import { REHEARSAL_WORK_DIR, envFilesOf } from "./rehearse-scratch";
import { importToolPackage } from "./tool-packages";

/** Set, to the rehearsal's id, on the process that runs its job. */
export const REHEARSAL_ENV = "CREWHAUS_REHEARSAL";

/** Where the child leaves its answer, relative to the scratch copy. */
export const OUTCOME_FILE = join(".crewhaus", "run", "rehearsal-outcome.json");
/** What it recorded, one line each: calls recorded instead of done, questions, and changes. */
export const EFFECTS_FILE = join(".crewhaus", "run", "rehearsal-effects.jsonl");
export const ASKS_FILE = join(".crewhaus", "run", "rehearsal-asks.jsonl");
export const DIFFS_FILE = join(".crewhaus", "run", "rehearsal-diffs.jsonl");
/** The job's conversation, in the copy: the parent keeps it masked, however the job ends. */
export const SESSION_DIR = join(".crewhaus", "sessions");

const JOB_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The most of one value, and of all of them, that waits in the copy: far more than is kept,
 * so nothing is cut where a secret stands.
 */
const RAW_MAX = 1024 * 1024;
const RAW_TOTAL_MAX = 64 * 1024 * 1024;
const SOURCES_MAX = 100;

export type RehearsalJob = {
  readonly v: 1;
  readonly rh: string;
  /** The live harness, by its real path. */
  readonly live: string;
  readonly input: string;
  readonly code: RehearsalCode;
  /** The revision of the build's own spec, and of the settings the copy was made with. */
  readonly specHash: string;
  readonly settings: string;
  /** Where the harness keeps its records beside `.crewhaus/`. */
  readonly records: readonly string[];
  /** What the answer is signed with. Nothing but this process and its parent holds it. */
  readonly seal: string;
};

/** The revision of a copy's settings file; one that is not there has its own. */
export function settingsRevision(scratch: string): string {
  const path = join(scratch, ".crewhaus", "settings.json");
  const file = readRegularFile(path, JOB_MAX_BYTES, { followLinks: false });
  const text = file.kind === "read" ? file.text : `none: ${file.kind}`;
  return createHash("sha256").update(text).digest("hex");
}

/** What a signed answer's file holds: the signature, and the answer's text. */
export const signed = (text: string, seal: string): string =>
  `${createHmac("sha256", seal).update(text).digest("hex")}\n${text}`;

export type RehearsalOutcome = RehearseAnswer & {
  readonly v: 1;
  readonly rh: string;
  /** What it read, each once: the tool, and the address, path or question it was given. */
  readonly sources: readonly { readonly tool: string; readonly what: string }[];
};

/** What a reading call was asked for: its first address, path or question. */
function askedFor(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const named = input as Readonly<Record<string, unknown>>;
  const fields = ["url", "path", "query", "pattern", "repo", "source", "work"];
  const field = fields.find((name) => typeof named[name] === "string" && named[name] !== "");
  return field === undefined ? undefined : String(named[field]);
}

/** The justification judge and the egress matcher the build names, made as `run` makes them. */
export async function checksFor(
  ir: IrNode,
  env: Readonly<Record<string, string | undefined>>,
): Promise<RehearsalChecks> {
  const { security } = ir as { readonly security?: IrSecurity };
  const slot = security?.justification;
  const justificationJudge = await createJustificationJudge(
    resolveJudgeChoice(undefined, slot),
    slot?.model,
    slot?.params,
  );
  const egressMatcher = await createEgressMatcher(
    resolveEgressMatcherChoice(undefined, security?.egressMatcher),
    { embedderModel: env["CREWHAUS_EGRESS_EMBEDDER"] ?? DEFAULT_EGRESS_EMBEDDER_MODEL },
  );
  return {
    ...(justificationJudge !== undefined ? { justificationJudge } : {}),
    ...(egressMatcher !== undefined ? { egressMatcher } : {}),
  };
}

/**
 * How a rehearsal loads a tool's package: as `run` does, and the one more a harness that
 * answers in a channel may name, whose message is recorded and never sent.
 */
export const importRehearsedTool: ToolPackageImporter = (pkg) =>
  pkg === "@crewhaus/tool-message-channel"
    ? import("@crewhaus/tool-message-channel")
    : importToolPackage(pkg);

type Output = { readonly lines: readonly string[]; readonly exitCode: number };

export async function runRehearsalChild(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  readJob: () => Promise<string> = () => Bun.stdin.text(),
): Promise<Output> {
  const [rh, ...rest] = argv;
  const scratch = realpathSync(process.cwd());
  const mine =
    rh !== undefined &&
    rest.length === 0 &&
    isId("rh", rh) &&
    env[REHEARSAL_ENV] === rh &&
    basename(scratch) === rh &&
    scratch.endsWith(join(REHEARSAL_WORK_DIR, rh));
  if (!mine) {
    return {
      lines: ["rehearse _run: `crewhaus rehearse run` starts this for you"],
      exitCode: 1,
    };
  }
  const job = JSON.parse(await readJob()) as RehearsalJob;
  const specFile = join(scratch, "crewhaus.yaml");
  const specText = readRegularText(specFile, JOB_MAX_BYTES);
  if (!sameRevision(specRevision(specText), job.specHash)) {
    throw new Error("the spec in the copy is not the build's own any more, so nothing was run");
  }
  if (settingsRevision(scratch) !== job.settings) {
    throw new Error("the settings in the copy changed since it was made, so nothing was run");
  }
  const ir = lower(parseSpec(specText), { specFile }) as IrNode;
  if (job.rh !== rh || !isRehearsable(ir.target)) throw new Error("this job is not one to run");

  let left = RAW_TOTAL_MAX;
  /** A value whole, or its text up to the limit. */
  const raw = (value: unknown): unknown => {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return text.length <= RAW_MAX ? value : text.slice(0, RAW_MAX);
  };
  const line = (file: string, row: Readonly<Record<string, unknown>>): void => {
    const at = new Date().toISOString();
    const whole = JSON.stringify({ at, ...row });
    // Past the limit a call is still counted, without what it was given.
    const text =
      whole.length <= left ? whole : JSON.stringify({ at, tool: row["tool"], why: row["why"] });
    left -= whole.length <= left ? whole.length : 0;
    appendRegularFile(join(scratch, file), `${text}\n`, { mode: 0o600, followLinks: false });
  };
  const sources = new Map<string, { readonly tool: string; readonly what: string }>();

  const answer = await rehearse(ir as Extract<IrNode, { target: RehearsableShape }>, {
    places: { scratch, live: job.live, envFiles: envFilesOf(job.live), records: job.records },
    input: job.input,
    code: job.code,
    sessionRootDir: join(scratch, SESSION_DIR),
    importToolPackage: importRehearsedTool,
    checks: () => checksFor(ir, env),
    record: {
      ask: ({ tool, input }) =>
        line(ASKS_FILE, { tool, ...(input !== undefined ? { input: raw(input) } : {}) }),
      effect: ({ tool, input, why, diff }) => {
        line(EFFECTS_FILE, { tool, why, input: raw(input) });
        if (diff !== undefined) line(DIFFS_FILE, { diff });
      },
      ran: ({ tool, input, readOnly }) => {
        const what = readOnly ? askedFor(input) : undefined;
        if (what === undefined || sources.size >= SOURCES_MAX) return;
        const source = { tool, what: String(raw(what)) };
        sources.set(JSON.stringify(source), source);
      },
    },
    diffOf: async ({ work }) => {
      const engine = createWorkspaceEngine({ harnessDir: scratch, bindings: activeBindings });
      const change = await engine.preview(work);
      if (!change.ok) return undefined;
      return change.truncated ? `${change.diff}\n# The change is longer than this.\n` : change.diff;
    },
  });
  const outcome: RehearsalOutcome = {
    v: 1,
    rh,
    ...answer,
    answer: String(raw(answer.answer)),
    sources: [...sources.values()],
  };
  const file = join(scratch, OUTCOME_FILE);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, signed(JSON.stringify(outcome), job.seal), { mode: 0o600 });
  return { lines: [], exitCode: 0 };
}
