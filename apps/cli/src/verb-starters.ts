/**
 * Who may start each verb of the command line, and the one question the dispatch asks
 * before it runs one ({@link startRefusal}).
 *
 * Home runs its jobs and its API runs as this computer's user, and an agent's tool starts
 * its programs as that user too. A verb that acts as a person starts only for one: in a
 * person's own terminal, or in a job whose owner's part Home decided. Which of these a
 * command is, `notAPerson` (./owner-check) answers from the markers in its environment.
 * They are markers, not a boundary.
 *
 * {@link VERB_STARTERS} has a word for every verb and sub-verb of the inventory
 * (`verbs.ts`; `verb-starters.test.ts` holds the two equal):
 *
 *  - `person`: acts as this computer's user, so it starts only for a person;
 *  - `reads`: changes nothing;
 *  - `anyone`: may change something, and the dispatch asks nothing about who started it;
 *  - `itself`: the command asks, because the answer needs what only it reads (the class a
 *    job's lease records, whether a criterion is protected, an operation's method). The row
 *    names the file that asks and what it calls.
 *
 * An act that is a person's is one in every form that does it, so a verb that does it only
 * with some flag is `person` too, and its cell names the forms that start for anyone.
 *
 * A verb or a sub-verb with no word starts only for a person.
 *
 * Side-effect-free on import. A person's command looks nothing up here and loads nothing.
 */
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { type ParsedArgs, parseArgs } from "@crewhaus/infra-utils";
import { type FamilyArgs, parseFamilyArgs } from "./family-args";
import { notAPerson } from "./owner-check";
import { printable } from "./printable";
import type { SchemaName, VerbFlagSpec } from "./verbs";

export type Starter = "person" | "reads" | "anyone" | "itself";

/**
 * A `person` verb with more to say about how its tokens are read. Without one, a family's:
 * it answers its usage when `--help` or `-h` is anywhere after it, and does nothing else
 * that only reads.
 */
export type PersonCell = {
  readonly starter: "person";
  /** A legacy verb's schema: the dispatch parses the same tokens with it. */
  readonly schema?: SchemaName;
  /** The parsed flags with which a legacy verb does no act of a person's. */
  readonly opensWhen?: (args: ParsedArgs) => boolean;
  /** Whether a family's tokens only read. It throws on tokens the verb does not take. */
  readonly reads?: (tail: readonly string[]) => Promise<boolean>;
};

export type ItselfCell = {
  readonly starter: "itself";
  /** The file of this folder that asks. */
  readonly asks: string;
  /** The names of what that file calls, or reads, to ask. */
  readonly by: readonly string[];
};

/** Who may start one verb or sub-verb. */
export type Cell = Exclude<Starter, "itself"> | PersonCell | ItselfCell;

/**
 * One verb: a cell for whatever follows it, or one for each sub-verb. `""` is the bare
 * verb, and `other` a first token that is the verb's own positional (`eval <spec>`).
 */
export type Row =
  | Cell
  | { readonly sub: Readonly<Record<string, Cell>>; readonly other?: Cell | undefined };

/** The word of a cell. */
export const starterOf = (cell: Cell): Starter => (typeof cell === "string" ? cell : cell.starter);

const asks = (file: string, ...by: readonly string[]): ItselfCell => ({
  starter: "itself",
  asks: file,
  by,
});

/** A legacy verb that acts as a person, with the schema its tokens parse under. */
const legacy = (schema: SchemaName, opensWhen?: PersonCell["opensWhen"]): PersonCell => ({
  starter: "person",
  schema,
  ...(opensWhen !== undefined ? { opensWhen } : {}),
});

/** A family's verb that acts as a person, but for the tokens `readsWhen` answers yes to. */
const family = (
  label: string,
  flags: () => Promise<VerbFlagSpec>,
  readsWhen: (args: FamilyArgs, tail: readonly string[]) => boolean | Promise<boolean>,
): PersonCell => ({
  starter: "person",
  reads: async (tail) => readsWhen(parseFamilyArgs(label, tail, await flags()), tail),
});

const people = (
  sub: "keys" | "review" | "export" | "erase",
  readsWhen: (args: FamilyArgs) => boolean,
): PersonCell =>
  family(
    `people ${sub}`,
    async () => (await import("./people-cmd")).CLI_FAMILY.sub[sub].flags,
    readsWhen,
  );

/** Settling what raters disagree on is a person's; a rating of one's own is anyone's. */
const unlessAdjudicating = (args: ParsedArgs): boolean => args.flags["adjudicate"] !== true;

/**
 * Starting Home, which signs this computer's user in, invites with `--lan` and may ask nobody
 * to sign in with `--no-auth`. `--smoke` only checks itself and ends.
 */
const HOME_START: PersonCell = {
  starter: "person",
  reads: async (tail) => (await import("./hangar-cmd")).onlySmokes(tail),
};

const dryRun = (args: FamilyArgs): boolean => args.booleans.has("dry-run");

const APPROVALS = legacy("APPROVALS_SCHEMA");
const PLUGINS = legacy("PLUGINS_SCHEMA");
// `next` asks for a verdict at a terminal, and records it in that person's name.
const REVIEW = legacy("REVIEW_SCHEMA");
const CHANGES = asks("changes-cmd.ts", "agentToolRefusal", "homeJobRefusal");
const EVALS = asks("index.ts", "notAPerson", "ownerCheck");
const SPEC_EDIT = asks("spec-cmd.ts", "AGENT_TOOL_ENV", "specOwnerCheck");

/** Freeze a table and everything in it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Every verb and sub-verb, by who may start it. `reads` is a claim, so a verb is `anyone`
 * where in doubt: the two are answered alike.
 */
export const VERB_STARTERS: Readonly<Record<string, Row>> = deepFreeze<Record<string, Row>>({
  access: {
    sub: {
      members: "reads",
      tokens: "reads",
      invite: "person",
      grant: "person",
      // `--dry-run` too: it sets this Home's access records up when there are none.
      revoke: "person",
      link: "person",
      unlink: "person",
      mint: "person",
      sync: "person",
      approve: "person",
      proxy: "person",
    },
  },
  advise: "anyone",
  // What follows is an operation of Home's API; all but the reading ones ask.
  api: asks("api-cmd.ts", "writeMarkerRefusal"),
  approvals: {
    sub: {
      "": "reads",
      list: "reads",
      show: "reads",
      grant: APPROVALS,
      deny: APPROVALS,
      supersede: APPROVALS,
      defer: APPROVALS,
      rules: "reads",
      revoke: APPROVALS,
    },
  },
  audit: { sub: { verify: "reads" } },
  budget: { sub: { show: "reads", history: "reads", extend: "person" } },
  "build-image": "anyone",
  changes: {
    sub: {
      list: "reads",
      show: "reads",
      propose: "anyone",
      check: CHANGES,
      adopt: CHANGES,
      decline: "person",
      withdraw: "person",
      rollback: CHANGES,
    },
  },
  channel: { sub: { provision: "anyone", verify: "anyone" } },
  cloud: { sub: { deploy: "anyone", teardown: "anyone" } },
  commands: { sub: { list: "reads", show: "reads" } },
  compile: "anyone",
  compliance: { sub: { evidence: "anyone" } },
  context: "anyone",
  "cost-summary": "reads",
  create: {
    sub: {
      catalog: "reads",
      list: "reads",
      show: "reads",
      start: "person",
      add: "person",
      exclude: "person",
      discover: "person",
      reflect: "person",
      answer: "person",
      agree: "person",
      generate: "person",
      build: "person",
      rehearse: "person",
      gates: "reads",
      activate: "person",
      resume: "person",
      cancel: "person",
      cleanup: "person",
      // Alone it says which model Home may ask.
      model: family(
        "create model",
        async () => (await import("./create-cmd")).CLI_FAMILY.sub.model.flags,
        (args) => args.positional.length === 0 && !args.booleans.has("clear"),
      ),
      // The job Home runs for a session, in no inventory: a person never types it.
      _job: asks("create-job.ts", "agentToolRefusal"),
    },
  },
  criteria: {
    sub: {
      list: "reads",
      show: "reads",
      lint: "reads",
      apply: asks("criteria-cmd.ts", "ownerCheck"),
      preview: "anyone",
    },
  },
  daemon: {
    sub: {
      start: "anyone",
      submit: "anyone",
      stop: "anyone",
      restart: "anyone",
      status: "anyone",
      logs: "reads",
      wake: "anyone",
      drain: "anyone",
      pause: "person",
      resume: "person",
      disable: "person",
      enable: "person",
    },
  },
  dataset: {
    sub: {
      mine: "anyone",
      synthesize: "anyone",
      "refresh-goldens": "anyone",
      audit: "anyone",
      lint: "anyone",
    },
  },
  datasets: {
    sub: {
      list: "anyone",
      get: "anyone",
      put: "anyone",
      verify: "anyone",
      status: "anyone",
      release: EVALS,
      card: "anyone",
      holdout: "anyone",
      uses: "anyone",
    },
  },
  delegations: {
    sub: {
      list: "reads",
      show: "reads",
      preview: "anyone",
      enable: "person",
      propose: "person",
      change: "person",
      pause: "person",
      resume: "person",
      revoke: "person",
      // Carries out the rules that stand, for Home or a cron line; an agent's tool may not.
      apply: asks("delegations-cmd.ts", "fromAgentTool"),
    },
  },
  deploy: {
    sub: {
      fly: "anyone",
      render: "anyone",
      railway: "anyone",
      heroku: "anyone",
      promote: "anyone",
      // With `--to` it runs an earlier build again, and asks for itself.
      rollback: asks("deploy-rollback-cmd.ts", "agentToolRefusal"),
      canary: "anyone",
      approve: legacy("DEPLOY_APPROVE_SCHEMA"),
      // Home queues it once a version is approved; an agent's tool may not.
      activate: asks("deploy-activate-cmd.ts", "agentToolRefusal"),
      gates: "anyone",
      // The job Home runs for an activated build, in no inventory: a person never types it.
      _install: asks("deploy-install-cmd.ts", "agentToolRefusal"),
      list: "reads",
    },
  },
  dev: "anyone",
  distill: "anyone",
  doctor: "anyone",
  dream: { sub: { run: "anyone", status: "anyone", init: "anyone" }, other: "anyone" },
  egress: { sub: { review: "anyone" } },
  eval: {
    sub: {
      coverage: "anyone",
      suite: EVALS,
      plan: "reads",
      leaderboard: "anyone",
      history: "anyone",
      baseline: EVALS,
      baselines: EVALS,
      diff: "anyone",
    },
    other: EVALS,
  },
  "eval-report": {
    sub: {
      diff: "anyone",
      history: "anyone",
      trends: "anyone",
      export: "anyone",
      baseline: EVALS,
    },
  },
  experiment: { sub: { "": "reads", status: "anyone", record: "anyone", assign: "anyone" } },
  export: { sub: { "claude-plugin": "anyone" } },
  failures: { sub: { report: "anyone" } },
  faq: { sub: { distill: "anyone" } },
  federation: { sub: { discover: "anyone" } },
  feedback: legacy("FEEDBACK_SCHEMA", unlessAdjudicating),
  fewshot: { sub: { harvest: "anyone", show: "anyone" } },
  // `run <verb>` starts this command line again for each harness, which asks there.
  fleet: { sub: { "": "anyone", list: "anyone", status: "anyone", run: "anyone" } },
  flywheel: { sub: { init: "anyone", run: "anyone" } },
  github: {
    sub: {
      status: "reads",
      // Each says where Home connects GitHub, and does nothing else.
      connect: "reads",
      install: "reads",
      sync: "person",
      refresh: "person",
      disconnect: "person",
    },
  },
  graders: { sub: { suggest: "anyone", test: "anyone", card: "anyone" } },
  hangar: {
    sub: {
      "": HOME_START,
      serve: HOME_START,
      status: "anyone",
      open: "person",
      qr: "person",
      "rotate-token": "person",
      // Opening Home's public address and closing it: either is its owner's.
      expose: "person",
      install: "person",
      uninstall: "person",
    },
  },
  harness: {
    sub: {
      list: "anyone",
      show: "anyone",
      add: "anyone",
      remove: "person",
      relocate: "person",
      group: "anyone",
      tag: "anyone",
      pin: "anyone",
      scan: "anyone",
      preflight: "anyone",
      adopt: "person",
      fork: "person",
      capabilities: "anyone",
    },
  },
  inbox: {
    sub: {
      "": "reads",
      list: "reads",
      show: "reads",
      stats: "reads",
      decide: "person",
      assign: "person",
      unassign: "person",
      defer: "person",
      undefer: "person",
      snooze: "person",
      dismiss: "person",
      reopen: "person",
      acknowledge: "person",
      discuss: "person",
    },
  },
  incident: { sub: { collect: "anyone" } },
  init: "anyone",
  intents: "anyone",
  // A preview is anyone's; applying is the owner's while a criterion it could move is protected.
  judge: { sub: { calibrate: asks("judge-calibrate.ts", "ownerCheck") } },
  justification: { sub: { calibrate: "anyone", preflight: "anyone" } },
  knowledge: {
    sub: {
      "": "anyone",
      sync: "anyone",
      status: "reads",
      list: "reads",
      show: "reads",
      why: "reads",
      usage: "reads",
      search: "reads",
      reindex: legacy("KNOWLEDGE_REINDEX_SCHEMA"),
      erase: asks("knowledge-cmd.ts", "io.owner"),
    },
  },
  lessons: { sub: { update: "anyone", retire: "anyone" } },
  lint: "anyone",
  loadtest: "anyone",
  // One act each: the sub-verb the inventory names is what the bare verb does.
  login: "person",
  logout: "person",
  mcp: { sub: { doctor: "anyone" } },
  memory: {
    sub: {
      list: "anyone",
      show: "anyone",
      forget: "anyone",
      sweep: "anyone",
      correct: "anyone",
      mark: "anyone",
    },
  },
  migrate: { sub: { memories: "anyone" } },
  "migrate-all": "anyone",
  model: { sub: { "right-size": "anyone" } },
  "model-scan": "anyone",
  models: {
    sub: { "": "reads", list: "reads", explain: "reads", audit: "anyone", propose: "anyone" },
  },
  notify: { sub: { "": "reads", status: "reads", test: "anyone", digest: "anyone" } },
  onchain: { sub: { tune: "anyone", sentinel: "anyone" } },
  optimize: "anyone",
  people: {
    sub: {
      init: "person",
      keys: people("keys", (args) => !args.booleans.has("rotate")),
      list: "reads",
      add: "person",
      show: "reads",
      set: "person",
      note: "person",
      edit: "person",
      // Without a verdict it lists what waits for one.
      review: people("review", (args) => !args.values.has("as")),
      export: people("export", dryRun),
      activity: "reads",
      erase: people("erase", dryRun),
      grant: "person",
      grants: "reads",
      revoke: "person",
      manifest: "reads",
    },
  },
  permissions: { sub: { suggest: "anyone", classes: "reads", preview: "reads" } },
  pii: { sub: { tune: "anyone" } },
  plugins: {
    sub: {
      "": "reads",
      list: "anyone",
      search: "anyone",
      install: "anyone",
      uninstall: "anyone",
      outdated: "anyone",
      publish: "anyone",
      grants: "reads",
      grant: PLUGINS,
      revoke: PLUGINS,
    },
  },
  pricing: { sub: { sync: "anyone", show: "anyone" } },
  project: {
    sub: {
      discover: "person",
      sources: "reads",
      exclude: "person",
      outcomes: "reads",
      reports: "reads",
      report: "anyone",
      // Without `connect` or `disconnect` it says whether usage is known.
      usage: family(
        "project usage",
        async () => (await import("./project-cmd")).CLI_FAMILY.sub.usage.flags,
        async (_args, tail) => !(await import("./project-cmd")).changes("usage", tail),
      ),
    },
  },
  propose: "anyone",
  provability: {
    sub: {
      "": "reads",
      show: "anyone",
      check: "anyone",
      audit: "anyone",
      checkers: "anyone",
      prune: "anyone",
    },
  },
  rate: legacy("RATE_SCHEMA", unlessAdjudicating),
  redteam: { sub: { "": "reads", generate: "anyone", report: "anyone" } },
  rehearse: {
    sub: {
      // The process it runs the job in (`_run`) has no word: its environment holds no marker.
      run: asks("rehearse-cmd.ts", "agentToolRefusal"),
      list: "reads",
      show: "reads",
    },
  },
  repo: {
    sub: {
      list: "reads",
      show: "reads",
      add: "person",
      remove: "person",
      bind: "person",
      unbind: "person",
      sync: "person",
      grant: "person",
      ungrant: "person",
    },
  },
  retention: { sub: { sweep: "anyone", export: "anyone", purge: "anyone" } },
  retire: legacy("RETIRE_SCHEMA", (args) => args.flags["dry-run"] === true),
  review: {
    sub: { "": "reads", list: "reads", next: REVIEW, resolve: REVIEW },
  },
  route: {
    sub: {
      status: "anyone",
      reset: "anyone",
      explain: "anyone",
      freeze: "anyone",
      promote: "anyone",
      propose: "anyone",
    },
  },
  run: "anyone",
  runs: {
    sub: {
      list: "reads",
      show: "reads",
      create: "person",
      cancel: "person",
      // Home queues it for a decision a person made: the lease it holds says so.
      resume: asks("graph-resume.ts", "fromAgentTool", "notDeciding"),
      inspect: "reads",
      retry: "person",
    },
  },
  sandbox: { sub: { doctor: "anyone" } },
  "scaffold-evals": "anyone",
  schedule: { sub: { "": "reads", generate: "anyone" } },
  secrets: { sub: { doctor: "anyone", rotate: "anyone" } },
  security: { sub: { digest: "anyone", corpus: "anyone" } },
  serve: "anyone",
  services: { sub: { setup: "anyone" } },
  sessions: { sub: { summarize: "anyone", export: "anyone", tail: "anyone" } },
  spec: {
    sub: {
      put: "anyone",
      list: "anyone",
      get: "anyone",
      // Home queues it once a version is approved; it keeps its own check.
      pin: "anyone",
      alias: "anyone",
      log: "anyone",
      set: SPEC_EDIT,
      unset: SPEC_EDIT,
      replace: SPEC_EDIT,
      rev: "reads",
      drafts: "reads",
    },
  },
  state: { sub: { backup: "anyone", restore: "anyone", clear: "anyone", trash: "anyone" } },
  templates: { sub: { "": "reads", list: "anyone", search: "anyone", use: "anyone" } },
  tools: {
    sub: {
      list: "reads",
      categories: "reads",
      show: "reads",
      search: "reads",
      suggest: "anyone",
      audit: "anyone",
    },
  },
  upgrade: "anyone",
  version: "reads",
  watchme: {
    sub: {
      "": "reads",
      start: "anyone",
      stop: "anyone",
      status: "anyone",
      report: "anyone",
      intents: "anyone",
      synthesize: "anyone",
      publish: "anyone",
    },
  },
  wiki: {
    sub: {
      list: "anyone",
      show: "anyone",
      search: "anyone",
      stats: "anyone",
      write: "anyone",
      archive: "anyone",
      rollback: "anyone",
    },
  },
  work: {
    sub: {
      list: "reads",
      show: "reads",
      add: "person",
      edit: "person",
      accept: "person",
      decline: "person",
      cancel: "person",
      reopen: "person",
      start: "person",
      adopt: "person",
      rank: "person",
      publish: "person",
      merge: "person",
      revert: "person",
      "decline-reason": "person",
    },
  },
  workspace: { sub: { list: "reads", show: "reads" } },
});

/** What asks about the command line itself: no verb runs. */
const ABOUT: ReadonlySet<string> = new Set(["", "-h", "--help", "-v", "--version"]);

/** What a refused verb's next step is. */
const NEXT_STEP = "  Make this change in Home, or run the command in your own terminal.";

/** One command line as the table reads it. */
type Found = {
  /** `<verb>`, or `<verb> <sub>`, as it was typed. */
  readonly named: string;
  /** `undefined` when the table has no word for it. */
  readonly cell: Cell | undefined;
  /** The tokens after the verb, and after its sub-verb when it has one. */
  readonly tail: readonly string[];
};

/**
 * The cell a command line falls under, or `"starts"` when it runs no sub-verb: a bare verb
 * the inventory knows no bare form of, one whose first token is a flag, or its help. Each
 * prints the verb's usage, or refuses the flag; every verb with a sub-verb that is a
 * person's reads it from its first token only.
 */
function find(argv: readonly string[]): Found | "starts" {
  const verb = argv[0] ?? "";
  const row = Object.hasOwn(VERB_STARTERS, verb) ? VERB_STARTERS[verb] : undefined;
  if (row === undefined) return { named: verb, cell: undefined, tail: argv.slice(1) };
  if (typeof row === "string" || !("sub" in row)) {
    return { named: verb, cell: row, tail: argv.slice(1) };
  }
  const first = argv[1] ?? "";
  const bare = first.startsWith("-") || (first === "help" && row.other === undefined);
  const sub = bare ? "" : first;
  const cell = Object.hasOwn(row.sub, sub) ? row.sub[sub] : undefined;
  if (cell === undefined && sub === "") return "starts";
  return {
    named: sub === "" ? verb : `${verb} ${sub}`,
    cell: cell ?? row.other,
    tail: argv.slice(sub === "" ? 1 : 2),
  };
}

/**
 * Whether the tokens after a person's verb ask for its help, or are a form that is no act of
 * a person's, as the command itself reads them. Tokens the command would refuse are neither.
 */
async function startsForAnyone(cell: Cell, tail: readonly string[]): Promise<boolean> {
  const { schema, opensWhen, reads }: Partial<PersonCell> =
    typeof cell === "object" && cell.starter === "person" ? cell : {};
  try {
    if (schema !== undefined) {
      // The flag another flag takes as its value is no `--help`: only the schema tells.
      const args = parseArgs(tail, (await import("./arg-schemas"))[schema]);
      return args.flags["help"] === true || opensWhen?.(args) === true;
    }
    if (tail.includes("--help") || tail.includes("-h")) return true;
    return (await reads?.(tail)) === true;
  } catch {
    return false;
  }
}

/**
 * Why the command line `argv` does not start here, with the exit code for it, or `undefined`
 * when it does. Asked once, by the dispatch in `index.ts`, before a verb reads or writes
 * anything.
 */
export async function startRefusal(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly line: string; readonly exitCode: number } | undefined> {
  const reason = notAPerson(env);
  if (reason === undefined || ABOUT.has(argv[0] ?? "")) return undefined;
  const found = find(argv);
  if (found === "starts") return undefined;
  const { cell, tail } = found;
  const label = printable(`crewhaus ${found.named}`);
  const exitCode = EXIT_FOR_ERROR.forbidden;
  if (cell === undefined) {
    return {
      line: `${label}: only a person starts a command this version does not know`,
      exitCode,
    };
  }
  if (starterOf(cell) !== "person" || (await startsForAnyone(cell, tail))) return undefined;
  return { line: `${label}: ${reason}\n${NEXT_STEP}`, exitCode };
}
