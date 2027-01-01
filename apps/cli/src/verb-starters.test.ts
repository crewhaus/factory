/**
 * Who may start each verb (`verb-starters.ts`): the table is the inventory, a verb that acts
 * as a person starts only for one, the reading forms of such a verb still answer, what Home
 * starts starts, and the dispatch asks once, before a verb runs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  JOB_KINDS,
  WORKSPACE_JOB_KINDS,
  exportHarnessArgv,
  homeSpawnEnv,
  jobArgv,
  qualityChangeArgv,
  runsResumeArgv,
  workspaceJobArgv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { CLI_SRC, loadFamilies } from "./__test__/families";
import { runAccessCommand } from "./access-cmd";
import { runBudgetCommand } from "./budget-cmd";
import { runChangesCommand } from "./changes-cmd";
import { runCreateCommand } from "./create-cmd";
import { runDaemonCommand } from "./daemon-cmd";
import { runDelegationsCommand } from "./delegations-cmd";
import { runGithubCommand } from "./github-cmd";
import { runHangarCommand } from "./hangar-cmd";
import { runHarnessCommand } from "./harness-cmd";
import { runInboxCommand } from "./inbox-cmd";
import { notAPerson } from "./owner-check";
import { runPeopleCommand } from "./people-cmd";
import { runProjectCommand } from "./project-cmd";
import { runRepoCommand } from "./repo-cmd";
import { runRunsCommand } from "./runs-cmd";
import {
  type Cell,
  type ItselfCell,
  type Row,
  type Starter,
  VERB_STARTERS,
  startRefusal,
  starterOf,
} from "./verb-starters";
import { type Inventory, composeInventory } from "./verbs";
import { runWorkCommand } from "./work-cmd";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function scratch(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `verb-starters-${name}-`)));
  made.push(dir);
  return dir;
}

const TERMINAL = {};
const TOOL = { CREWHAUS_AGENT_TOOL: "Bash" };
/** A job of Home's, or an API run, whose owner's part nobody decided. */
const JOB = homeSpawnEnv({}, undefined, {});
const OWNERS_JOB = homeSpawnEnv({ needs: ["h.spec.edit.security"] }, undefined, {});
const MARKED = [TOOL, JOB] as const;

const isCell = (row: Row): row is Cell => typeof row === "string" || !("sub" in row);

/** Every cell of the table, by the words that reach it: `*` is a verb's own positional. */
function cells(): ReadonlyArray<{ readonly argv: readonly string[]; readonly cell: Cell }> {
  return Object.entries(VERB_STARTERS).flatMap(([verb, row]) =>
    isCell(row)
      ? [{ argv: [verb], cell: row }]
      : [
          ...Object.entries(row.sub).map(([sub, cell]) => ({
            argv: sub === "" ? [verb] : [verb, sub],
            cell,
          })),
          ...(row.other !== undefined ? [{ argv: [verb, "*"], cell: row.other }] : []),
        ],
  );
}
const ofWord = (word: Starter) => cells().filter(({ cell }) => starterOf(cell) === word);
const wordOf = (command: string): Starter | undefined => {
  const cell = cells().find(({ argv }) => argv.join(" ") === command)?.cell;
  return cell === undefined ? undefined : starterOf(cell);
};

/** One act of a verb whose sub-verbs nobody types, or whose words after it are not sub-verbs. */
const ONE_WORD = new Set(["login", "logout", "api"]);

/** How a table differs from the inventory, each difference by the words it is about. */
function drift(inv: Inventory, table: Readonly<Record<string, Row>>): string[] {
  const out: string[] = [];
  const verbs = new Set(inv.entries.map((e) => e.verb));
  for (const verb of Object.keys(table)) if (!verbs.has(verb)) out.push(`left over: ${verb}`);
  for (const entry of inv.entries) {
    const row = table[entry.verb];
    if (row === undefined) {
      out.push(`no row: ${entry.verb}`);
      continue;
    }
    const subs = new Set(Object.keys(entry.sub ?? {}));
    if (entry.kind === "family" && entry.bare !== undefined) subs.add("");
    // The dispatch takes `help` for a verb's usage, so no sub-verb has that name.
    if (subs.has("help")) out.push(`a sub-verb called help: ${entry.verb}`);
    if (isCell(row)) {
      if (subs.size > 0 && !ONE_WORD.has(entry.verb)) out.push(`one word: ${entry.verb}`);
      continue;
    }
    for (const sub of subs) {
      if (!Object.hasOwn(row.sub, sub)) out.push(`no row: ${entry.verb} ${sub || "(bare)"}`);
    }
    for (const sub of Object.keys(row.sub)) {
      if (!subs.has(sub)) out.push(`left over: ${entry.verb} ${sub || "(bare)"}`);
    }
    const positional = entry.kind === "legacy" && entry.positionalFirst === true;
    if (positional !== (row.other !== undefined)) out.push(`other: ${entry.verb}`);
  }
  return out.sort();
}

describe("the table is the inventory", () => {
  const real = async (): Promise<Inventory> => composeInventory(await loadFamilies());
  // The jobs Home runs for a setup and an activated build are in no inventory: nobody types them.
  const HIDDEN = ["left over: create _job", "left over: deploy _install"];

  test("every verb, sub-verb, bare form and positional has a word, and no row is left over", async () => {
    const inv = await real();
    expect(inv.entries.length).toBeGreaterThanOrEqual(99);
    expect(cells().length).toBeGreaterThanOrEqual(387);
    expect(drift(inv, VERB_STARTERS)).toEqual(HIDDEN);
  });

  test("a verb or a sub-verb nobody classified is reported by its name", async () => {
    const inv = await real();
    const sub = (verb: string, name: string): Inventory => ({
      entries: inv.entries.map((e) =>
        e.verb !== verb
          ? e
          : e.kind === "family"
            ? { ...e, sub: { ...e.sub, [name]: { flags: {} } } }
            : { ...e, sub: { ...e.sub, [name]: null } },
      ),
    });
    const added: Inventory = {
      entries: [...inv.entries, { kind: "legacy", verb: "frobnicate", since: "0.9.0" }],
    };
    const with_ = (line: string) => [...HIDDEN, line].sort();
    expect(drift(added, VERB_STARTERS)).toEqual(with_("no row: frobnicate"));
    expect(drift(sub("access", "impersonate"), VERB_STARTERS)).toEqual(
      with_("no row: access impersonate"),
    );
    // Also to a verb whose every other sub-verb only reads.
    expect(drift(sub("commands", "replay"), VERB_STARTERS)).toEqual(
      with_("no row: commands replay"),
    );
    // And to one that had none.
    expect(drift(sub("retire", "undo"), VERB_STARTERS)).toEqual(with_("one word: retire"));
    expect(drift(sub("plugins", "help"), VERB_STARTERS)).toEqual(
      ["a sub-verb called help: plugins", ...HIDDEN, "no row: plugins help"].sort(),
    );
    const { retire, ...without } = VERB_STARTERS;
    expect(retire).toBeDefined();
    expect(drift(inv, without)).toEqual(with_("no row: retire"));
    const { dream, ...rest } = VERB_STARTERS;
    expect(drift(inv, { ...rest, dream: { sub: (dream as { sub: never }).sub } })).toEqual(
      with_("other: dream"),
    );
  });

  test("nothing changes a row once the module is loaded", () => {
    const rows = VERB_STARTERS as Record<string, Row>;
    expect(() => {
      rows["access"] = "anyone";
    }).toThrow();
    expect(() => {
      (rows["access"] as { sub: Record<string, Cell> }).sub["invite"] = "anyone";
    }).toThrow();
    expect(() => {
      (rows["retire"] as { starter: string }).starter = "anyone";
    }).toThrow();
  });
});

/** The argv that acts, of the verbs that only read with nothing after them. */
const ACTS: Readonly<Record<string, readonly string[]>> = {
  "create model": ["--clear"],
  "people keys": ["--rotate"],
  "people review": ["pcl_x", "--as", "keep"],
  "project usage": ["disconnect"],
  // A rating of one's own is anyone's; settling what raters disagree on is a person's.
  rate: ["--session", "s", "--turn", "1", "--thumbs", "up", "--adjudicate"],
  feedback: ["--session", "s", "--text", "x", "--adjudicate"],
};

/** Every verb that acts as a person, by its name: one leaves this list on purpose only. */
const PERSONS: readonly string[] = [
  "access approve",
  "access grant",
  "access invite",
  "access link",
  "access mint",
  "access proxy",
  "access revoke",
  "access sync",
  "access unlink",
  "approvals defer",
  "approvals deny",
  "approvals grant",
  "approvals revoke",
  "approvals supersede",
  "budget extend",
  "changes decline",
  "changes withdraw",
  "create activate",
  "create add",
  "create agree",
  "create answer",
  "create build",
  "create cancel",
  "create cleanup",
  "create discover",
  "create exclude",
  "create generate",
  "create model",
  "create reflect",
  "create rehearse",
  "create resume",
  "create start",
  "daemon disable",
  "daemon enable",
  "daemon pause",
  "daemon resume",
  "delegations change",
  "delegations enable",
  "delegations pause",
  "delegations propose",
  "delegations resume",
  "delegations revoke",
  "deploy approve",
  "feedback",
  "github disconnect",
  "github refresh",
  "github sync",
  "hangar",
  "hangar expose",
  "hangar install",
  "hangar open",
  "hangar qr",
  "hangar rotate-token",
  "hangar serve",
  "hangar uninstall",
  "harness adopt",
  "harness fork",
  "harness relocate",
  "harness remove",
  "inbox acknowledge",
  "inbox assign",
  "inbox decide",
  "inbox defer",
  "inbox discuss",
  "inbox dismiss",
  "inbox reopen",
  "inbox snooze",
  "inbox unassign",
  "inbox undefer",
  "knowledge reindex",
  "login",
  "logout",
  "people add",
  "people edit",
  "people erase",
  "people export",
  "people grant",
  "people init",
  "people keys",
  "people note",
  "people review",
  "people revoke",
  "people set",
  "plugins grant",
  "plugins revoke",
  "project discover",
  "project exclude",
  "project usage",
  "rate",
  "repo add",
  "repo bind",
  "repo grant",
  "repo remove",
  "repo sync",
  "repo unbind",
  "repo ungrant",
  "retire",
  "review next",
  "review resolve",
  "runs cancel",
  "runs create",
  "runs retry",
  "work accept",
  "work add",
  "work adopt",
  "work cancel",
  "work decline",
  "work decline-reason",
  "work edit",
  "work merge",
  "work publish",
  "work rank",
  "work reopen",
  "work revert",
  "work start",
];

describe("a verb that acts as a person", () => {
  test("starts only for one: a person's terminal, or a job whose owner's part Home decided", async () => {
    const rows = ofWord("person");
    expect(rows.map(({ argv }) => argv.join(" ")).sort()).toEqual([...PERSONS]);
    for (const { argv } of rows) {
      const command = argv.join(" ");
      const acting = [...argv, ...(ACTS[command] ?? [])];
      for (const env of MARKED) {
        expect([command, await startRefusal(acting, env)]).toEqual([
          command,
          {
            line: `crewhaus ${command}: ${notAPerson(env)}\n  Make this change in Home, or run the command in your own terminal.`,
            exitCode: 51,
          },
        ]);
      }
      expect([command, await startRefusal(acting, TERMINAL)]).toEqual([command, undefined]);
      expect([command, await startRefusal(acting, OWNERS_JOB)]).toEqual([command, undefined]);
    }
  });

  test("still answers its help and what it only reads", async () => {
    for (const argv of [
      ["retire", "--dry-run", "crewhaus.yaml"],
      ["retire", "crewhaus.yaml", "--archive", "out", "--dry-run"],
      ["people", "export", "psn_x", "--dry-run"],
      ["people", "export", "psn_x", "--out", "file", "--dry-run"],
      ["people", "erase", "psn_x", "--dry-run"],
      ["people", "keys"],
      ["people", "keys", "--json"],
      ["people", "review", "psn_x"],
      ["create", "model"],
      ["create", "model", "--json"],
      ["project", "usage"],
      ["project", "usage", "--harness", "h", "--json"],
      // Home checks itself on a throwaway console, and ends.
      ["hangar", "--smoke"],
      ["hangar", "serve", "--smoke"],
      ["hangar", "serve", "--no-open", "--smoke"],
      ["review"],
      ["review", "list"],
      // A rating of one's own.
      ["rate", "--session", "s", "--turn", "1", "--thumbs", "up"],
      ["rate", "--session", "s", "--stars", "4", "--comment", "--adjudicate"],
      ["feedback", "--session", "s", "--text", "x", "--correction", "y"],
      // Help.
      ["hangar", "--help"],
      ["hangar", "serve", "--lan", "-h"],
      ["rate", "--help"],
      ["feedback", "--adjudicate", "--help"],
      ["review", "next", "--help"],
      ["access"],
      ["access", "--help"],
      ["access", "help"],
      ["access", "invite", "--help"],
      ["access", "revoke", "x", "-h"],
      ["approvals"],
      ["approvals", "--help"],
      ["approvals", "grant", "--help"],
      ["deploy", "approve", "-h"],
      ["hangar", "open", "--help"],
      ["hangar", "expose", "--help"],
      ["hangar", "expose", "--off", "-h"],
      ["knowledge", "reindex", "--help"],
      ["plugins", "grant", "-h"],
      ["retire", "--help"],
      ["review", "resolve", "x", "--help"],
      ["login", "--help"],
      ["logout", "-h"],
      ["datasets", "--help"],
      ["datasets", "--root", "x", "list"],
      ["memory", "--help"],
      ["wiki", "--help"],
      // About the command line itself.
      [],
      [""],
      ["-h"],
      ["--help"],
      ["-v"],
      ["--version"],
      // An operation of Home's API, which asks by its method.
      ["api", "harnesses.list"],
      ["api"],
    ]) {
      for (const env of MARKED) {
        expect([argv.join(" "), await startRefusal(argv, env)]).toEqual([
          argv.join(" "),
          undefined,
        ]);
      }
    }
  });

  test("a word another flag takes as its value is neither help nor a dry run", async () => {
    for (const argv of [
      ["approvals", "grant", "appr_x", "--by", "--help"],
      ["approvals", "grant", "appr_x", "--by", "-h"],
      ["deploy", "approve", "demo", "--env", "--help"],
      ["plugins", "grant", "x", "--panes", "--help"],
      ["plugins", "revoke", "x", "--", "--help"],
      ["review", "resolve", "x", "--note", "--help"],
      ["retire", "--archive", "--dry-run", "crewhaus.yaml"],
      ["retire", "--archive", "--help", "crewhaus.yaml"],
      ["retire", "crewhaus.yaml", "--", "--dry-run"],
      ["review", "next", "--kind", "--help"],
      ["rate", "--session", "s", "--thumbs", "up", "--comment", "--help", "--adjudicate"],
      ["feedback", "--session", "s", "--text", "--help", "--adjudicate"],
      ["hangar", "--lan", "--lan-role", "owner"],
      ["hangar", "serve", "--lan", "--lan-role", "owner"],
      ["hangar", "serve", "--no-auth"],
      ["hangar", "--no-open"],
      ["hangar", "serve", "--resident"],
      ["hangar", "serve", "--allow-host", "--smoke"],
      ["people", "export", "psn_x", "--out", "--dry-run"],
      ["people", "erase", "psn_x", "--expect", "--dry-run"],
      // Its access records may be set up on the way.
      ["access", "revoke", "x", "--dry-run"],
      ["project", "usage", "--harness", "h", "disconnect"],
      ["project", "usage", "connect", "file.csv"],
      ["create", "model", "set", "anthropic/claude-opus-4-7"],
      ["create", "model", "--key-variable", "NAME", "--clear"],
      // Tokens the command itself refuses are no reading form.
      ["retire", "--dry-run", "--frobnicate", "crewhaus.yaml"],
      ["people", "export", "psn_x", "--dry-run", "--frobnicate"],
      ["people", "erase", "psn_x", "--dry-run", "--expect"],
      ["people", "keys", "--frobnicate"],
      ["project", "usage", "--frobnicate"],
      ["hangar", "--smoke", "--lan"],
      ["hangar", "serve", "--smoke", "--no-auth"],
      ["hangar", "serve", "--smoke", "x"],
      // Every form of it: opening, closing, and one it would refuse itself.
      ["hangar", "expose", "--hostname", "hooks.example.com", "--zone", "example.com"],
      ["hangar", "expose", "--off"],
      ["hangar", "expose", "--off", "--json"],
      ["hangar", "expose"],
      ["rate", "--session", "s", "--frobnicate"],
      ["create", "model", "--frobnicate"],
    ]) {
      for (const env of MARKED) {
        const refused = await startRefusal(argv, env);
        expect([argv.join(" "), refused?.exitCode]).toEqual([
          argv.join(" "),
          EXIT_FOR_ERROR.forbidden,
        ]);
        expect(refused?.line).toContain(notAPerson(env) as string);
      }
    }
  });
});

describe("a verb the table has no word for", () => {
  test("starts only for a person", async () => {
    for (const [argv, named] of [
      [["frobnicate"], "frobnicate"],
      [["frobnicate", "--help"], "frobnicate"],
      [["toString"], "toString"],
      [["__proto__", "sub"], "__proto__"],
      [["access", "frobnicate"], "access frobnicate"],
      [["access", "constructor"], "access constructor"],
      [["access", "__proto__"], "access __proto__"],
      [["commands", "replay", "--help"], "commands replay"],
      [["access", "a\u001b[2Jb\nc"], "access a\\u001b[2Jb\\u000ac"],
    ] as const) {
      for (const env of MARKED) {
        expect(await startRefusal(argv, env)).toEqual({
          line: `crewhaus ${named}: only a person starts a command this version does not know`,
          exitCode: 51,
        });
      }
      expect(await startRefusal(argv, TERMINAL)).toBeUndefined();
      expect(await startRefusal(argv, OWNERS_JOB)).toBeUndefined();
    }
  });
});

/** A source file with its comments left out, so a name in prose is no call. */
const code = (path: string): string =>
  readFileSync(path, "utf8")
    .replace(/^\s*(?:\/\*\*?|\*).*$/gm, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("a verb that asks for itself", () => {
  test("is one of these, and the file its row names asks", () => {
    const rows = ofWord("itself");
    expect(
      rows.map(({ argv, cell }) => `${argv.join(" ")}: ${(cell as ItselfCell).asks}`).sort(),
    ).toEqual([
      "api: api-cmd.ts",
      "changes adopt: changes-cmd.ts",
      "changes check: changes-cmd.ts",
      "changes rollback: changes-cmd.ts",
      "create _job: create-job.ts",
      "criteria apply: criteria-cmd.ts",
      "datasets release: index.ts",
      "delegations apply: delegations-cmd.ts",
      "deploy _install: deploy-install-cmd.ts",
      "deploy activate: deploy-activate-cmd.ts",
      "deploy rollback: deploy-rollback-cmd.ts",
      "eval *: index.ts",
      "eval baseline: index.ts",
      "eval baselines: index.ts",
      "eval suite: index.ts",
      "eval-report baseline: index.ts",
      "judge calibrate: judge-calibrate.ts",
      "knowledge erase: knowledge-cmd.ts",
      "rehearse run: rehearse-cmd.ts",
      "runs resume: graph-resume.ts",
      "spec replace: spec-cmd.ts",
      "spec set: spec-cmd.ts",
      "spec unset: spec-cmd.ts",
    ]);
    for (const { argv, cell } of rows) {
      const { asks, by } = cell as ItselfCell;
      const text = code(join(CLI_SRC, asks));
      expect(by.length).toBeGreaterThan(0);
      for (const name of by) {
        // Called, or read off the environment; its own definition is neither.
        const used = [...text.matchAll(new RegExp(`(function )?\\b${name}(?:\\(|\\])`, "g"))];
        expect([argv.join(" "), name, used.some((m) => m[1] === undefined)]).toEqual([
          argv.join(" "),
          name,
          true,
        ]);
      }
    }
  });
});

const INDEX = readFileSync(join(CLI_SRC, "index.ts"), "utf8");

/** The `case` block of one top-level verb in `index.ts`. */
function caseBlock(verb: string): string {
  const at = INDEX.indexOf(`\n  case "${verb}":`, INDEX.indexOf("switch (subcommand) {"));
  if (at === -1) return "";
  const rest = INDEX.slice(at + 1);
  const next = rest.slice(1).search(/^ {2}(case "|default:)/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

type Ran = { readonly lines: readonly string[]; readonly exitCode: number };
type Family = (
  argv: readonly string[],
  opts: { readonly env: Record<string, string>; readonly cwd: string },
) => Promise<Ran>;

describe("a verb with a sub-verb that is a person's reads it from its first token only", () => {
  const FAMILIES: Readonly<Record<string, Family>> = {
    access: runAccessCommand,
    budget: runBudgetCommand,
    changes: runChangesCommand,
    create: runCreateCommand,
    daemon: runDaemonCommand,
    delegations: runDelegationsCommand,
    github: runGithubCommand,
    hangar: runHangarCommand,
    harness: runHarnessCommand,
    inbox: runInboxCommand,
    people: runPeopleCommand,
    project: runProjectCommand,
    repo: runRepoCommand,
    runs: runRunsCommand,
    work: runWorkCommand,
  };
  /** Verbs whose `case` block in `index.ts` picks the sub-verb. */
  const LEGACY = ["approvals", "deploy", "knowledge", "plugins", "review"];

  /** Each verb that has them, with its sub-verbs that are a person's. */
  const persons = new Map<string, string[]>();
  for (const { argv } of ofWord("person")) {
    const [verb, sub] = argv as [string, string | undefined];
    if (sub !== undefined) persons.set(verb, [...(persons.get(verb) ?? []), sub]);
  }

  test("every such verb is walked here", () => {
    expect([...persons.keys()].sort()).toEqual([...Object.keys(FAMILIES), ...LEGACY].sort());
    expect(persons.size).toBe(20);
  });

  test("a family given a flag first runs none of them, and writes nothing", async () => {
    const root = scratch("flag-first");
    const cwd = join(root, "work");
    mkdirSync(cwd);
    const env = {
      HOME: root,
      CREWHAUS_HANGAR_ROOT: join(root, "hangar"),
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
    };
    let ran = 0;
    for (const [verb, run] of Object.entries(FAMILIES)) {
      for (const sub of persons.get(verb) ?? []) {
        const argv = ["--json", sub, "x"];
        const out = await run(argv, { env, cwd }).catch((err: unknown) => String(err));
        ran += 1;
        if (verb === "inbox") {
          // The list, which takes no notice of a word.
          expect([sub, (out as Ran).exitCode]).toEqual([sub, 0]);
          expect(JSON.parse((out as Ran).lines.join("\n"))).toHaveProperty("items");
          continue;
        }
        // `hangar` reads its `serve`'s flags, and starts no server on these.
        const says = verb === "hangar" ? /unexpected argument|unknown flag/ : /unknown .*"--json"/;
        expect([verb, sub, typeof out]).toEqual([verb, sub, "string"]);
        expect(out as string).toMatch(says);
      }
    }
    expect(ran).toBeGreaterThan(90);
    expect(readdirSync(root, { recursive: true })).toEqual(["work"]);
  });

  test("a legacy verb's dispatch takes the sub-verb from the first token", () => {
    for (const verb of LEGACY) {
      const block = caseBlock(verb);
      expect([verb, /const (?:action|first) = rest\[0\] \?\? "";/.test(block)]).toEqual([
        verb,
        true,
      ]);
      // Nothing else in the block picks a sub-verb out of the tokens.
      expect([verb, /rest\[[1-9]\]|positional\[0\]|rest\.(?:find|includes)/.test(block)]).toEqual([
        verb,
        false,
      ]);
    }
  });
});

const REPO = join(CLI_SRC, "..", "..", "..");
const sourcesOf = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
    .map((e) => join(e.parentPath, e.name));

/** The command lines a source spells as a literal that begins with a verb and its sub-verb. */
function commandsIn(source: string): string[] {
  return [...source.matchAll(/\[\s*"([a-z][a-z-]*)",\s*"([a-z_][a-z_-]*)"/g)]
    .map((m) => `${m[1]} ${m[2]}`)
    .filter((command) => wordOf(command) !== undefined);
}
/** Those of `source` only a person starts, and the ones of that kind with no sub-verb. */
const personsIn = (source: string): string[] => [
  ...commandsIn(source).filter((command) => wordOf(command) === "person"),
  ...[
    /\[\s*"(retire|login|logout)"/g,
    /\[\s*"(hangar)"\s*(?:,\s*)?(?:\]|"-)/g,
    /\[\s*"(rate|feedback)"[^\]]*"--adjudicate"/g,
  ].flatMap((shape) => [...source.matchAll(shape)].map((m) => m[1] as string)),
];

describe("what Home starts for someone whose part it did not decide", () => {
  test("starts, as each job kind and run spells it", async () => {
    const chg = mintId("chg");
    const crs = mintId("crs");
    const expected = `sha256:${"a".repeat(64)}`;
    const argvs = [
      ...JOB_KINDS.map((kind) => jobArgv(kind)),
      exportHarnessArgv(join(REPO, "out.tar")),
      runsResumeArgv("grun_0123456789abcdef", "ckpt_0123456789abcdef", "approve"),
      qualityChangeArgv({ verb: "check", chg, live: true }),
      qualityChangeArgv({ verb: "adopt", chg, expect: expected }),
      qualityChangeArgv({ verb: "rollback", chg, expect: expected }),
      ...WORKSPACE_JOB_KINDS.map((kind) => workspaceJobArgv(kind, crs)),
      ["run", "crewhaus.yaml", "--input-file", "input.json"],
      ["compile", "crewhaus.yaml", "-o", "dist"],
      ["serve", "crewhaus.yaml", "--mcp"],
    ];
    expect(argvs.length).toBeGreaterThanOrEqual(15);
    for (const argv of argvs) {
      expect([argv.join(" "), await startRefusal(argv, JOB)]).toEqual([argv.join(" "), undefined]);
    }
  });

  test("is spelled nowhere in Home or its supervisor as a verb only a person starts", () => {
    for (const [pkg, least] of [
      ["hangar-server", 30],
      ["harness-supervisor", 5],
    ] as const) {
      const texts = sourcesOf(join(REPO, "packages", pkg, "src")).map((path) =>
        readFileSync(path, "utf8"),
      );
      expect(texts.flatMap(commandsIn).length).toBeGreaterThanOrEqual(least);
      expect([pkg, texts.flatMap(personsIn)]).toEqual([pkg, []]);
    }
  });

  test("and one that were would be found, in each shape a command line is spelled in", () => {
    for (const [source, found] of [
      ['queue({ kind: "x", argv: ["access", "sync"] });', ["access sync"]],
      ['submitJob("adopt", [\n  "harness",\n  "adopt",\n  dir,\n]);', ["harness adopt"]],
      ['function pinArgv() {\n  return ["plugins", "grant", name];\n}', ["plugins grant"]],
      ['spawn(["retire", "crewhaus.yaml"]);', ["retire"]],
      ['spawn(["hangar"]);', ["hangar"]],
      ['spawn(["hangar", "--lan"]);', ["hangar"]],
      ['spawn(["hangar", "serve", "--resident"]);', ["hangar serve"]],
      ['spawn(["hangar", "status"]);', []],
      ['argv: ["rate", "--session", id,\n  "--adjudicate"]', ["rate"]],
      ['argv: ["feedback", "--session", id]', []],
      ['submitJob("x", ["justification", "calibrate"]);', []],
    ] as const) {
      expect(personsIn(source)).toEqual([...found]);
    }
  });
});

describe("the question is asked in one place", () => {
  test("the dispatch asks once, after a command for another Home left and before a verb runs", () => {
    const calls = [...INDEX.matchAll(/startRefusal\(/g)];
    expect(calls.length).toBe(1);
    const asked = calls[0]?.index ?? -1;
    const remote = INDEX.indexOf("remoteGuard(argv)");
    const gate = INDEX.indexOf("  gateEntryPoint(subcommand");
    const dispatch = INDEX.indexOf("switch (subcommand) {");
    for (const at of [asked, remote, gate, dispatch]) expect(at).toBeGreaterThan(-1);
    expect(remote).toBeLessThan(asked);
    expect(asked).toBeLessThan(gate);
    expect(gate).toBeLessThan(dispatch);
    // Its answer ends the process, and is waited for.
    expect(INDEX.slice(asked, gate)).toMatch(/refused !== undefined[\s\S]*process\.exit\(/);
    expect(INDEX.slice(asked - 6, asked)).toBe("await ");
  });

  const files = () =>
    readdirSync(CLI_SRC)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .sort()
      .map((name) => ({ name, text: code(join(CLI_SRC, name)) }));

  test("no command asks whether a person started it but the ones that ask for themselves", () => {
    const counts = files()
      .map(({ name, text }) => [name, [...text.matchAll(/\bnotAPerson\(/g)].length] as const)
      .filter(([, count]) => count > 0);
    expect(Object.fromEntries(counts)).toEqual({
      "graph-resume.ts": 1,
      "index.ts": 2,
      // Whether `--ignore-pause` counts, for each verb that takes it.
      "operator-gate.ts": 1,
      // Its definition, and the two checks of who owns.
      "owner-check.ts": 3,
      "verb-starters.ts": 1,
    });
  });

  test("every verb that decides a request or changes a delegation is a person's, or asks", () => {
    const decides =
      /\bdecisions\s*\.\s*(?:resolve|supersede|defer)\(|\bdelegations\s*\.\s*(?:enable|update|resume|propose|pause|revoke)\(|\bgraphResume: \{/;
    // The writers that decide through another module.
    const through = /\bapplyBudgetExtend\(|\brecordQuorumVote\(|\bawait actIn\(/;
    /** Which verbs reach the call in each file. */
    const REACHED: Readonly<Record<string, readonly string[]>> = {
      "approvals-cmd.ts": [
        "approvals grant",
        "approvals deny",
        "approvals supersede",
        "approvals defer",
        "approvals revoke",
      ],
      "delegations-cmd.ts": [
        "delegations enable",
        "delegations propose",
        "delegations change",
        "delegations pause",
        "delegations resume",
        "delegations revoke",
      ],
      "graph-resume.ts": ["runs resume"],
      "work-cmd.ts": ["work merge", "work revert"],
      "budget-cmd.ts": ["budget extend"],
      "deploy-approve-cmd.ts": ["deploy approve"],
      "inbox-cmd.ts": ["inbox decide", "inbox defer", "inbox undefer"],
    };
    const matching = (calls: RegExp) =>
      files()
        .filter(({ text }) => calls.test(text))
        .map(({ name }) => name);
    expect(matching(decides)).toEqual([
      "approvals-cmd.ts",
      "delegations-cmd.ts",
      "graph-resume.ts",
      "work-cmd.ts",
    ]);
    expect(matching(through)).toEqual(["budget-cmd.ts", "deploy-approve-cmd.ts", "inbox-cmd.ts"]);
    expect([...matching(decides), ...matching(through)].sort()).toEqual(
      Object.keys(REACHED).sort(),
    );
    for (const command of Object.values(REACHED).flat()) {
      expect([command, ["person", "itself"].includes(wordOf(command) ?? "")]).toEqual([
        command,
        true,
      ]);
    }
  });

  test("every verb that reaches an act of a person's is a person's, in each of its forms", () => {
    const CALLS: Readonly<Record<string, RegExp>> = {
      invites: /(?<!function )\binviteAsLocalUser\(/g,
      "signs in": /(?<!function )\bhangarOpen\(/g,
      "settles a review": /\b(?:resolve|claim)ReviewEntry\(/g,
      adjudicates: /\badjudicate: true\b/g,
      "writes the owner's settings": /(?<!function )\bwriteOwnerBlock\(/g,
    };
    /** Who reaches the calls of each file, and how many there are: a new one is looked at. */
    const REACHED: Readonly<Record<string, readonly [number, ...string[]]>> = {
      // `serve` with `--lan`, and `qr`, through one function.
      "hangar-cmd.ts: invites": [1, "hangar", "hangar serve", "hangar qr"],
      // `serve` where the installed service runs.
      "hangar-cmd.ts: signs in": [2, "hangar", "hangar serve", "hangar open"],
      // `proxy`, on and `--off`.
      "access-cmd.ts: writes the owner's settings": [3, "access proxy"],
      "create-cmd.ts: writes the owner's settings": [1, "create model"],
      // Opening, and `--off`.
      "hangar-expose.ts: writes the owner's settings": [2, "hangar expose"],
      "index.ts: settles a review": [4, "review next", "review resolve"],
      "index.ts: adjudicates": [3, "rate", "feedback", "review next"],
    };
    const found = files().flatMap(({ name, text }) =>
      Object.entries(CALLS)
        .map(([act, call]) => [`${name}: ${act}`, [...text.matchAll(call)].length] as const)
        .filter(([, count]) => count > 0),
    );
    expect(Object.fromEntries(found)).toEqual(
      Object.fromEntries(Object.entries(REACHED).map(([at, [count]]) => [at, count])),
    );
    for (const [, ...commands] of Object.values(REACHED)) {
      for (const command of commands) {
        expect([command, wordOf(command)]).toEqual([command, "person"]);
      }
    }
  });
});
