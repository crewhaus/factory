/**
 * A child-process probe for files that must not hold Home up: a named pipe with no other
 * end, or a file far past every limit. It boots a Home, plants what the scenario names in a
 * registered harness, makes the requests that reach it, prints one JSON line of
 * `{label: status}`, and exits. A call that waited on a pipe would never print, and a read of
 * a whole huge file ends the process or takes minutes, so the parent test, which kills this
 * process at its deadline, fails instead of freezing its own runner.
 *
 * Usage: `bun fifo-reads.ts <runfile|ledger|capped|settings-beside|documents|spec|env|
 * quality-history|quality-pins|agreements|records|views|writes|huge>`.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Ledger } from "@crewhaus/control-records";
import { bearer } from "./browser";
import { type V1Home, v1Home } from "./v1-home";

const SPEC = "pipes";
/** After this long every sweep is due again. */
const HOUR_MS = 61 * 60_000;

/** Make a named pipe at `path`, replacing whatever is there. */
function fifo(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  rmSync(path, { force: true });
  const made = Bun.spawnSync(["mkfifo", path]);
  if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
}

async function statuses(
  home: V1Home,
  requests: ReadonlyArray<readonly [string, string, string, unknown?]>,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, method, path, body] of requests) {
    out[label] = (await home.call(method, path, body === undefined ? {} : { body })).status;
  }
  return out;
}

/**
 * The JSON documents Home reads beside the routes: an eval run's results, a memory
 * state document (both memory readers) and a session's metadata, each a named pipe.
 * Each reader is called directly; `1` means it answered absent, `0` anything else.
 */
async function documents(): Promise<Record<string, number>> {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { evalRunView } = await import("../evals");
  const { watchmeView } = await import("../memory");
  const { readJsonSafe } = await import("../memory-ops");
  const { listSessions } = await import("../sessions");
  const dir = mkdtempSync(join(tmpdir(), "hangar-fifo-docs-"));
  try {
    const ch = join(dir, ".crewhaus");
    const run = "run_00000000000000f1";
    fifo(join(ch, "evals", run, "results.json"));
    fifo(join(ch, "watchme", "state.json"));
    fifo(join(ch, "knowledge.json"));
    fifo(join(ch, "sessions", "sess_00000000000000f1.json"));
    const view = evalRunView(dir, run);
    const sessions = listSessions(dir, Date.now());
    const session = sessions.sessions.find((row) => row.id === "sess_00000000000000f1");
    return {
      evalRun: view?.stats.passRate === null && view.rows.length === 0 ? 1 : 0,
      memory: watchmeView(dir).state === null ? 1 : 0,
      memoryOps: readJsonSafe(join(ch, "knowledge.json")) === undefined ? 1 : 0,
      // The row is listed with its defaults: the metadata reads as absent.
      session:
        session !== undefined && "name" in session && session.name === "" && session.model === ""
          ? 1
          : 0,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `1` when the read answered `absent`, `0` for anything else it answered or threw. */
const says = (absent: () => boolean): number => {
  try {
    return absent() ? 1 : 0;
  } catch {
    return 0;
  }
};
/** The code of what a call threw, or `"answered"`. */
const threw = async (call: () => unknown): Promise<string> => {
  try {
    await call();
    return "answered";
  } catch (err) {
    const { code, name } = err as { code?: unknown; name?: unknown };
    return typeof code === "string" && code.startsWith("E") ? code : String(name);
  }
};

/**
 * A harness's own records, each a named pipe, read by the function Home reads it with. One
 * that is looked at before it is opened is swapped for the pipe at the open instead.
 */
async function records(): Promise<Record<string, number | string>> {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { _setRegularFileHooksForTest } = await import("@crewhaus/tool-safety/regular-file");
  const continuity = await import("@crewhaus/continuity-store");
  const { admitExplicitStart, legacyBroadAllows } = await import("@crewhaus/control-service");
  const { recordAgreementRevision } = await import("@crewhaus/creation-engine");
  const { agreementRevisionsFileOf } = await import("@crewhaus/control-records");
  const { managedCloneProblem } = await import("@crewhaus/tool-work/workspace");
  const session = await import("@crewhaus/creation-engine/session");
  const { loadRetentionConfig } = await import("@crewhaus/data-retention-engine");
  const { createFileBackedRegistry: createDatasets, readHeldOutUses } = await import(
    "@crewhaus/dataset-registry"
  );
  const { readDistillState, readReviewQueue } = await import("@crewhaus/feedback-distill");
  const { createControlClient } = await import("@crewhaus/gateway-protocol/control-client");
  const { HARNESS_IDENTITY_REL, readHarnessIdentityFile } = await import(
    "@crewhaus/harness-registry"
  );
  const supervisor = await import("@crewhaus/harness-supervisor");
  const { loadSettingsRules } = await import("@crewhaus/permission-engine");
  const routing = await import("@crewhaus/routing-store");
  const { appendChangelogEntry } = await import("@crewhaus/spec-changelog");
  const { readSpecDraft, specDraftPath } = await import("@crewhaus/spec-patch/commit");
  const { createFileBackedRegistry } = await import("@crewhaus/spec-registry");
  const { recordStarter } = await import("../onboarding");
  const { dreamStates } = await import("../schedulers");

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hangar-fifo-records-")));
  const ch = join(dir, ".crewhaus");
  const at = (...parts: string[]): string => {
    const path = join(ch, ...parts);
    fifo(path);
    return path;
  };
  /**
   * `1` when `read` answers a regular file at `path`, and answers absent once the file is
   * swapped for a named pipe right before it is opened.
   */
  const swapped = async (
    path: string,
    text: string,
    read: () => unknown,
  ): Promise<number | string> => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    if (!(await read())) return "the regular file was not read";
    _setRegularFileHooksForTest({
      beforeOpen: (opened) => {
        if (opened === path) fifo(path);
      },
    });
    const absent = !(await read());
    _setRegularFileHooksForTest({});
    return absent ? 1 : 0;
  };
  /**
   * Run `call` once for each time it reads `path`, with the file swapped for a named pipe
   * right after that read: the next open finds the pipe. Answers `1` once every read was one.
   */
  const afterEachRead = async (
    path: string,
    call: (round: number) => Promise<() => Promise<unknown>>,
  ): Promise<number> => {
    for (let round = 1; ; round += 1) {
      const run = await call(round);
      let reads = 0;
      let opening = false;
      _setRegularFileHooksForTest({
        beforeOpen: (opened) => {
          opening = opened === path;
        },
        beforeRead: () => {
          if (!opening) return;
          opening = false;
          reads += 1;
          if (reads === round) fifo(path);
        },
      });
      // What it answers is another test's: here it has to answer.
      await threw(run);
      _setRegularFileHooksForTest({});
      if (reads < round) return reads > 0 ? 1 : 0;
    }
  };
  try {
    const out: Record<string, number | string> = {};
    at("routing", "arms.jsonl");
    out["scoreboard"] = await threw(() => routing.openScoreboard(ch));
    out["shadowLane"] = await threw(() => routing.readShadowLaneSides(ch));
    out["promoteLanes"] = await threw(() => routing.promoteLanes(ch));
    at("routing", "freeze.json");
    out["routeFreeze"] = says(() => routing.readRouteFreeze(ch) === undefined);
    fifo(routing.routingPriorsPath(ch));
    out["routingPriors"] = says(() => {
      const priors = routing.readRoutingPriorsRaw(ch);
      return priors !== undefined && !priors.ok;
    });
    at("review", "queue.jsonl");
    out["reviewQueue"] = await threw(() => readReviewQueue(dir));
    const distill = at("distill.json");
    out["distillState"] = says(() => readDistillState(distill) === undefined);
    at("retention.json");
    out["retention"] = await threw(() => loadRetentionConfig(dir));
    at("settings.json");
    out["settingsRules"] = await threw(() => loadSettingsRules(dir));
    out["broadAllows"] = says(() => legacyBroadAllows(dir).length === 0);
    at("datasets", "cases", "v1.json");
    const datasets = join(ch, "datasets");
    out["datasetRecord"] = await threw(() =>
      createDatasets({ rootDir: datasets }).getRecord("cases", "v1"),
    );
    out["heldOut"] = says(() =>
      (readHeldOutUses(datasets, "cases", "v1").note ?? "").includes("could not be read"),
    );
    const specs = createFileBackedRegistry({ rootDir: join(ch, "specs") });
    at("specs", SPEC, "manifest.json");
    out["specManifest"] = await threw(() => specs.manifest(SPEC));
    at("specs", SPEC, "v1.yaml");
    out["specVersion"] = await threw(() => specs.get(SPEC, "v1"));
    at("specs", SPEC, "CHANGELOG.md");
    out["specChangelog"] = await threw(() =>
      appendChangelogEntry({
        registryRootDir: join(ch, "specs"),
        name: SPEC,
        version: "v2",
        yaml: "name: pipes\n",
      } as Parameters<typeof appendChangelogEntry>[0]),
    );
    at("dream", SPEC, "state.json");
    out["dreamState"] = says(() => dreamStates(dir).length === 0);
    fifo(supervisor.hookLogPath(dir));
    out["hookLog"] = says(() => Object.keys(supervisor.readHookRunLog(dir)).length === 0);
    fifo(supervisor.startLockPath(dir));
    out["startLock"] = says(() => supervisor.readStartLock(dir) === undefined);
    fifo(join(dir, "dist", "package.json"));
    out["bundleStamp"] = says(() => supervisor.readBundleStamp(join(dir, "dist")) === undefined);
    const log = at("run", "logs", "run.log");
    out["runLog"] = says(() => supervisor.readLogTail(log).length === 0);
    out["runEvents"] = says(() => supervisor.replayRunEvents(log).length === 0);
    out["stdinFile"] = await threw(() =>
      supervisor.createProcessOps().spawn({
        argv: [process.execPath, "--version"],
        cwd: dir,
        env: {},
        stdio: { mode: "file", path: join(dir, "out.log") },
        stdinFile: log,
        detached: false,
      }),
    );
    at("run", "control-token");
    const control = await createControlClient().status({ harnessDir: dir, controlPort: 9 });
    out["controlToken"] = control.ok ? "answered" : control.code;

    out["identity"] = await swapped(
      join(dir, HARNESS_IDENTITY_REL),
      `{"v":1,"id":"hrn_${"0".repeat(16)}"}`,
      () => readHarnessIdentityFile(dir),
    );
    const spec = join(dir, "crewhaus.yaml");
    writeFileSync(spec, "name: pipes\n");
    const draft = `20261201T101112Z-${"0".repeat(8)}`;
    out["specDraft"] = await swapped(specDraftPath(spec, draft) as string, "{}", () =>
      readSpecDraft(spec, draft),
    );
    const made = join(dir, "made.txt");
    out["madeFile"] = await swapped(made, "made", () => session.fileDigest(made));
    out["restored"] = await swapped(join(ch, "trash", "restored.jsonl"), '{"cmd":"c1"}\n', () =>
      continuity.restoredBy("c1", ch),
    );

    const clone = join(dir, "clone.git");
    out["alternates"] = await swapped(
      join(clone, "objects", "info", "alternates"),
      "",
      () => managedCloneProblem(dir, clone) === undefined,
    );

    const starter = join(dir, "starter");
    writeFileSync(spec, "name: pipes\n");
    mkdirSync(starter);
    writeFileSync(join(starter, "crewhaus.yaml"), "name: starter\n");
    out["starterFile"] = await swapped(join(starter, "notes.md"), "notes", () => {
      const crs = recordStarter(join(dir, "home"), { dir: starter } as never, {
        id: `hrn_${"0".repeat(16)}`,
        newEntry: false,
        madeDir: false,
        createdBy: null,
        now: () => new Date(),
      });
      return session
        .readResources(join(dir, "home", "creation"), crs)
        .some((row) => row.path?.endsWith("notes.md"));
    });

    // An agreement revision reads the revisions before it and the spec it names.
    const revised = {
      specDir: dir,
      fromRev: `sha256:${"0".repeat(64)}`,
      toRev: `sha256:${"1".repeat(64)}`,
      paths: ["budget"],
      writer: "home.creation",
      actor: { kind: "person" },
    } as const;
    fifo(join(dir, agreementRevisionsFileOf(dir)));
    out["revisionsBefore"] = (await threw(() => recordAgreementRevision(revised))) === "" ? 0 : 1;
    rmSync(join(dir, agreementRevisionsFileOf(dir)));
    fifo(spec);
    out["revisionSpec"] = await threw(() => recordAgreementRevision(revised));

    // A start reads the build's manifest for its files, its stamp and its compiler.
    out["buildManifest"] = await afterEachRead(
      join(dir, "built", "dist", "package.json"),
      async () => {
        const built = join(dir, "built");
        rmSync(built, { recursive: true, force: true });
        mkdirSync(join(built, "dist"), { recursive: true });
        writeFileSync(join(built, "crewhaus.yaml"), "name: built\ntarget: channel\n");
        writeFileSync(join(built, "dist", "daemon.ts"), "// built\n");
        writeFileSync(
          join(built, "dist", "package.json"),
          JSON.stringify({ crewhaus: { compiledWith: "0.9.0" } }),
        );
        return () =>
          admitExplicitStart(built, "channel", {
            head: "home",
            actor: `sys:${"probe"}`,
            decideOnly: true,
          });
      },
    );
    Object.assign(out, await generationReads(afterEachRead));
    return out;
  } finally {
    _setRegularFileHooksForTest({});
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A setup generated again reads the spec it wrote before: to write a changed one over it,
 * and to keep one an owner granted.
 */
async function generationReads(
  afterEachRead: (
    path: string,
    call: (round: number) => Promise<() => Promise<unknown>>,
  ) => Promise<number>,
): Promise<Record<string, number>> {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { agreementCommitPort, generateHarness } = await import("@crewhaus/creation-engine");
  const { answerQuestion, openSession } = await import("@crewhaus/creation-engine/session");
  const { openHangarRegistry } = await import("@crewhaus/harness-registry");
  const top = realpathSync(mkdtempSync(join(tmpdir(), "hangar-fifo-generation-")));
  const harness = join(top, "harness");
  const setUp = async (round: number, owner: boolean) => {
    const hangarRoot = join(top, `home-${owner ? "own" : "asked"}-${round}`);
    const root = join(hangarRoot, "creation");
    rmSync(harness, { recursive: true, force: true });
    const { crs } = openSession({
      root,
      outcome: "maintain-project",
      createdBy: null,
      from: "cli",
    });
    const answers = {
      name: "steward",
      purpose: "Keep the dependencies fresh.",
      repo: "acme/widgets",
      checks: "bun test",
    };
    for (const [question, text] of Object.entries(answers)) {
      answerQuestion(root, crs, question, { text });
    }
    const asked: unknown[] = [];
    const generate = (stopAt?: string) =>
      generateHarness(root, crs, {
        dir: harness,
        owner,
        registry: openHangarRegistry({
          root: join(hangarRoot, "registry"),
          watchmeRoot: join(hangarRoot, "watchme"),
          env: {},
        }),
        check: () => [],
        ...(stopAt !== undefined
          ? {
              afterResource: (kind: string) => {
                if (kind === stopAt) throw new Error("stopped");
              },
            }
          : {}),
        fileApproval: async (ref) => {
          asked.push(ref);
          return "dec_01m9d71tf97bs89yc8be9e9zsg";
        },
      });
    // The first run stops once its request is sent, or its spec is written: the next goes on.
    await generate(owner ? "spec-file:finished" : "approval:filed").then(
      () => {
        throw new Error("the setup was not stopped");
      },
      (err: Error) => {
        if (err.message !== "stopped") throw err;
      },
    );
    return { hangarRoot, root, crs, asked, generate };
  };
  const spec = join(harness, "crewhaus.yaml");
  try {
    return {
      specWrittenOver: await afterEachRead(spec, async (round) => {
        const { root, crs, generate } = await setUp(round, true);
        answerQuestion(root, crs, "purpose", { text: "Keep the documents fresh." });
        return generate;
      }),
      specGranted: await afterEachRead(spec, async (round) => {
        const { hangarRoot, asked, generate } = await setUp(round, false);
        const port = agreementCommitPort({
          hangarRoot,
          writer: "home.creation",
          check: () => [],
        });
        const done = await port.commit(harness, { subject: asked[0] } as never);
        if (done.state !== "applied") throw new Error(`not granted: ${done.state}`);
        return generate;
      }),
    };
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** Every file under `dir`, one that is a link or special left out. */
async function filesUnder(dir: string): Promise<string[]> {
  const { readdirSync } = await import("node:fs");
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Every ledger Home keeps in a harness. */
async function harnessLedgers(dir: string): Promise<Ledger[]> {
  const records = await import("@crewhaus/control-records");
  const work = await import("@crewhaus/tool-work/work-items");
  const { changesLedger } = await import("@crewhaus/quality-service");
  return [
    records.attentionActionsLedger,
    records.commandsLedgerOf,
    records.decisionsLedger,
    records.delegationLogLedger,
    records.delegationsLedger,
    records.deploymentsLedger,
    records.projectSourcesLedger,
    records.runsLedger,
    records.standingRulesLedger,
    changesLedger,
    work.outcomesLedger,
    work.publishLedger,
    work.workLedger,
    work.workspacesLedger,
  ].map((ledgerOf) => ledgerOf(dir));
}

/** The control records that are one file each, and a first segment of each that rolls. */
async function controlFiles(dir: string): Promise<string[]> {
  const { controlPaths } = await import("@crewhaus/control-records");
  const { root: _root, lockFile, budgetLockFile, ...paths } = controlPaths(dir);
  return Object.entries(paths).map(([name, rel]) =>
    name.endsWith("Dir") ? join(rel, "000001.jsonl") : rel,
  );
}

const DRAFT = "20260804T120000Z-00000000";
const WEEK = "2026-W32";

/** What a harness keeps beside the records the fixture and the ledgers make: `{path: text}`. */
const MORE_RECORDS = (run: string, sess: string): Readonly<Record<string, string>> => ({
  // Beside the state folder.
  ".env.local": "GREETING=hi",
  ".github/workflows/watch.yml": "on: push",
  "LESSONS.md": "# lessons",
  "coverage.json": "{}",
  "eval/dataset.jsonl": "{}",
  "eval/graders.yaml": "graders: []",
  "eval/sentinel-baseline/run.json": "{}",
  "graders.yaml": "graders: []",
  "node_modules/@crewhaus/spec/package.json": "{}",
  "package.json": "{}",
  "tsconfig.json": "{}",
  ...Object.fromEntries(
    Object.entries({
      "advice/suggestions.json": "{}",
      "advisor/decisions.jsonl": "{}",
      "advisor/issues.jsonl": "{}",
      "advisor/reports/x.json": "{}",
      "audit/2026-08-04.jsonl": "{}",
      "compliance/soc2.json": "{}",
      "coverage/coverage.json": "{}",
      "datasets/_quarantine/cases.jsonl": "{}",
      "datasets/cases/v1.json": "{}",
      "datasets/cases/v1.uses.jsonl": "{}",
      [`datasets/${SPEC}-ratings/v1.json`]: "{}",
      [`datasets/${SPEC}-redteam/v1.json`]: "{}",
      [`dream/${SPEC}/idempotency.json`]: "{}",
      "egress-review/triage.jsonl": "{}",
      "environments.json": "{}",
      "evals/baseline-moves.jsonl": "{}",
      "evals/baseline-moves.receipts.jsonl": "{}",
      "evals/coverage.json": "{}",
      [`evals/${run}/s1/annotations.jsonl`]: "{}",
      "experiments/e1.assignment.json": "{}",
      "experiments/e1.jsonl": "{}",
      "feedback/.distill-state.json": "{}",
      "feedback/hangar-annotations.jsonl": "{}",
      [`fewshot/${SPEC}.jsonl`]: "{}",
      "flywheel/state.json": "{}",
      "graders/own.ts": "export {};",
      "graders.yaml": "graders: []",
      "identity.json": "{}",
      "judge-calibration.json": "{}",
      "knowledge.json": "{}",
      "lessons/provenance.jsonl": "{}",
      "lessons/retired.jsonl": "{}",
      [`memories/archive/${SPEC}/000001.jsonl`]: "{}",
      "memories/shared.jsonl": "{}",
      "meta.json": "{}",
      "metrics/sessions.jsonl": "{}",
      "onchain/receipts.jsonl": "{}",
      "optimize/opt_c1/advice/decisions.json": "{}",
      "optimize/opt_c1/advice/patched.yaml": "name: x",
      "optimize/opt_c1/patch.json": "{}",
      "pii-policy.json": "{}",
      "preferences/tone.md": "short",
      "prompt-cache/stats.json": "{}",
      [`proofs/${SPEC}/${sess}/turn-1.json`]: "{}",
      "research/run_00000000000000c1/proof.json": "{}",
      "routing/priors.json": "{}",
      "run/control-token": "t",
      "run/control/connections.json": "{}",
      "run/control/quality/criteria-history.jsonl": "{}",
      "run/control/usage.json": "{}",
      "run/control/work/bindings.json": "{}",
      "run/daemon.json": "{}",
      "run/hooks.json": "{}",
      "run/knowledge/corpus.json": "{}",
      "run/knowledge/usage/000001.jsonl": "{}",
      [`run/logs/${run}.cursor`]: "{}",
      [`run/logs/${run}.runs.jsonl`]: "{}",
      "run/project/manifest.json": "{}",
      [`run/project/reports/${WEEK}.md`]: "# r",
      "run/pruned.jsonl": "{}",
      "run/spec/commits.jsonl": "{}",
      [`run/spec/drafts/${DRAFT}.json`]: "{}",
      "run/supervision.json": "{}",
      "scope-audit/baseline.json": "{}",
      "security-corpus/candidate-rules.json": "{}",
      "security-corpus/corpus.json": "{}",
      "settings.json": "{}",
      "skills/faq/SKILL.md": "# faq",
      "state/handoff.md": "h",
      "state/plans/p1.md": "p",
      [`state/${SPEC}/handoff.md`]: "h",
      [`state/${SPEC}/plans/p1.md`]: "p",
      "tenants/t1/meta.json": "{}",
      [`tenants/t1/proofs/${SPEC}/${sess}/turn-1.json`]: "{}",
      "trash/restored.jsonl": "{}",
      "trash/2026-08-04T12-00-00-000Z/handoff.md": "h",
      "watchme/judgments.jsonl": "{}",
      "watchme/reports/x/report.json": "{}",
      "watchme/reports/x/report.md": "# r",
      "watchme/synthesized/x.yaml": "name: x",
      "wiki/versions/a/1.md": "a",
    }).map(([rel, text]) => [`.crewhaus/${rel}`, text]),
  ),
});

/**
 * A Home with one harness that has every record a harness holds, and all the requests that
 * only read. The harness is adopted here, so its own schema package is looked for too.
 */
async function everyRecord(now?: () => number): Promise<{
  readonly home: V1Home;
  readonly h: Awaited<ReturnType<V1Home["harness"]>>;
  /** Every file of the harness. */
  readonly planted: readonly string[];
  /** The owner's token: the sweeps are run for longer than a session lasts. */
  readonly secret: string;
  /** Ask every route of a harness and of the fleet that writes nothing, legacy and versioned: how many, and how many failed. */
  readonly askAll: () => Promise<{ asked: number; failed: number }>;
}> {
  const { OPERATIONS, mintId, mintRunId } = await import("@crewhaus/control-contract");
  const { append, runsLedger, segmentRel } = await import("@crewhaus/control-records");
  const { openHangarRegistry } = await import("@crewhaus/harness-registry");
  const { ROUTE_TABLE } = await import("../route-table");
  const sess = "sess_00000000000000c1";
  const run = "run_00000000000000c1";
  const ownRun = mintRunId();
  const at = "2026-08-04T12:00:00.000Z";
  const home = await v1Home(now !== undefined ? { now } : {});
  try {
    const h = await home.harness(SPEC, {
      target: "channel",
      envLines: ["GREETING=hi"],
      sessions: [{ id: sess, meta: { model: "m" }, log: [{ kind: "user_message" }] }],
      sessionIndex: { sess_00000000000000c2: { turns: 1 } },
      evalIndex: [{ runId: run, specName: SPEC, datasetName: "cases", ts: at }],
      baselines: {},
      evalRuns: [{ runId: run, results: {}, samples: { s1: { grades: [], meta: {} } } }],
      memories: { [SPEC]: [{ id: "m1" }] },
      wikiIndex: {},
      wikiArticles: { a: "a" },
      focus: "f",
      goals: "g",
      dreamState: { [SPEC]: {} },
      watchmeState: {},
      watchmeObservations: [{}],
      feedback: { local: [{}] },
      runLedger: [{ runId: run }],
      runLogs: [{ runId: run, log: "hi\n", events: [{ kind: "x" }] }],
      approvals: [{}],
      reviewQueue: [{}],
      deployments: {},
      retention: {},
      incidents: ["i1"],
      specChangelogs: { [SPEC]: "# x\n" },
      routingArms: [{}],
      routingFreeze: {},
      specRegistry: { dirName: SPEC, manifest: {}, versions: { v1: "name: x\n" } },
      bundle: { entry: "daemon.ts", specHash: `sha256:${"0".repeat(64)}` },
    } as never);
    openHangarRegistry({ root: home.t.registryRoot, env: {} }).adopt(h.id, "prn_test");
    for (const [rel, text] of Object.entries(MORE_RECORDS(run, sess))) {
      mkdirSync(join(h.dir, rel, ".."), { recursive: true });
      writeFileSync(join(h.dir, rel), text);
    }
    // Every control record of a harness, but for the locks: one of those is waited for.
    for (const rel of [
      ...(await harnessLedgers(h.dir)).map((ledger) => segmentRel(ledger.records, 1)),
      ...(await controlFiles(h.dir)),
    ]) {
      mkdirSync(join(h.dir, rel, ".."), { recursive: true });
      writeFileSync(join(h.dir, rel), "{}");
    }
    // One run that names its session and its execution.
    const runs = runsLedger(h.dir);
    rmSync(join(h.dir, segmentRel(runs.records, 1)));
    const row = { id: ownRun, state: "succeeded", at, trigger: { kind: "api" }, session: sess };
    if (!append(runs, { ...row, execution: run }).ok) throw new Error("the run is not recorded");
    const planted = (await filesUnder(h.dir)).filter((path) => !path.endsWith("/lock"));
    const secret = await home.ownToken();

    const fill: Readonly<Record<string, string>> = {
      id: h.id,
      h: h.id,
      runId: run,
      run,
      sess: "sess_00000000000000c2",
      sessionId: sess,
      sampleId: "s1",
      area: "facts",
      channel: "slack",
      draft: DRAFT,
      optRunId: "opt_c1",
      store: "skills",
      name: SPEC,
      specName: SPEC,
      dataset: "cases",
      version: "v1",
      slug: "a",
    };
    // The ids a versioned path names. A run is looked for in this harness.
    const named: Readonly<Record<string, string>> = {
      ...fill,
      ...Object.fromEntries(
        (["dep", "cmd", "con", "src", "crs", "chg", "psn", "rule"] as const).map((kind) => [
          kind,
          mintId(kind),
        ]),
      ),
      ref: mintId("dec"),
      run: ownRun,
      week: WEEK,
      call: "1",
      item: `wiki~${SPEC}~-~a`,
      criterion: "c1",
    };
    const inHarness = /^\/api\/v1\/(?:runs|work|decisions|attention|commands)\/\{/;
    const requests = [
      ...ROUTE_TABLE.filter((row) => row.receipt === "none" && row.path.startsWith("/api/")).map(
        (row) => ({
          method: row.method,
          path: row.path.replace(/:([A-Za-z]+)/g, (_m, name: string) => fill[name] ?? "x"),
        }),
      ),
      ...OPERATIONS.filter((op) => op.method === "GET").map((op) => {
        const ids = op.path.includes("/evalruns/") ? fill : named;
        const path = op.path.replace(/\{([A-Za-z]+)\}/g, (_m, name: string) => ids[name] ?? "x");
        return {
          method: op.method,
          path: inHarness.test(op.path) ? `${path}?harness=${h.id}` : path,
        };
      }),
    ];
    // What the requests that carry a body ask about.
    const body = JSON.stringify({
      edits: [{ path: ["agent", "instructions"], value: "x" }],
      dataset: "cases",
      name: "cases",
      version: "v1",
      query: "m",
      spec: SPEC,
      targetDelta: 0.05,
      tool: "Read",
    });
    const askAll = async () => {
      let failed = 0;
      for (const { method, path } of requests) {
        const controller = new AbortController();
        const res = await fetch(`${home.t.base}${path}`, {
          method,
          headers: bearer(secret),
          signal: controller.signal,
          ...(method === "GET" ? {} : { body }),
        });
        // One who is no longer signed in learns nothing about a view.
        if (res.status === 401) throw new Error(`signed out: ${method} ${path}`);
        const type = res.headers.get("content-type") ?? "";
        if (type.includes("text/event-stream")) controller.abort();
        else await res.arrayBuffer();
        // A 501 and a 503 say why they don't answer.
        if (res.status === 500) {
          failed += 1;
          process.stderr.write(`${res.status} ${method} ${path}\n`);
        }
      }
      return { asked: requests.length, failed };
    };
    return { home, h, planted, secret, askAll };
  } catch (err) {
    await home.t.stop();
    throw err;
  }
}

/**
 * Spoil each record of the harness, then ask everything, run every sweep and do what the end
 * of a run does. A record is often reached only through another that can be read, so it is
 * done again with the spec left as it was, and again with the lists that name other records
 * left too. `evicted` counts the times the end of a run removed the files of an older one.
 */
async function inPasses(
  { home, h, planted, askAll }: Awaited<ReturnType<typeof everyRecord>>,
  spoil: (path: string) => void,
  nextHour: () => void,
): Promise<{ failed: number; lists: number; evicted: number }> {
  const { pruneRuns } = await import("@crewhaus/harness-supervisor");
  const texts = new Map(planted.map((path) => [path, readFileSync(path)]));
  const spec = [join(h.dir, "crewhaus.yaml")];
  // The child that checks a spec with the harness's own schema reads tsconfig.json too, for
  // as long as it may take: it is left where that child is started.
  const lists = planted.filter((path) =>
    /(?:index|manifest|package|runs|tsconfig)\.jsonl?$|\/control\/runs\/\d+\.jsonl$/.test(path),
  );
  let failed = 0;
  let evicted = 0;
  for (const left of [[], spec, [...spec, ...lists]]) {
    for (const [path, text] of texts) {
      rmSync(path, { force: true });
      if (left.includes(path)) writeFileSync(path, text);
      else spoil(path);
    }
    failed += (await askAll()).failed;
    // Each sweep is due again.
    nextHour();
    await home.t.server.scheduler.tick();
    await home.t.server.scheduler.idle();
    evicted += pruneRuns(h.dir).removedRuns.length;
  }
  for (const [path, text] of texts) {
    rmSync(path, { force: true });
    writeFileSync(path, text);
  }
  return { failed, lists: lists.length, evicted };
}

/**
 * Each record of a harness is a named pipe, or a link to one in the harness: every view,
 * every sweep and a start answer.
 */
async function views(): Promise<Record<string, number>> {
  let ahead = 0;
  const all = await everyRecord(() => Date.now() + ahead);
  const { home, h, planted, secret, askAll } = all;
  const nextHour = () => {
    ahead += HOUR_MS;
  };
  try {
    // The links first and the files as they were last: what this process has once read of a
    // package it may keep, and then it never opens a spoiled one.
    const pipe = join(h.dir, ".crewhaus", "pipe");
    fifo(pipe);
    const linked = await inPasses(all, (path) => symlinkSync(pipe, path), nextHour);
    const piped = await inPasses(all, fifo, nextHour);
    const { asked, failed } = await askAll();
    for (const path of planted) fifo(path);
    const start = await home.call("POST", `/api/h/${h.id}/proc/start`, { body: {}, secret });
    return {
      files: planted.length >= 120 ? 1 : planted.length,
      asked: asked >= 200 ? 1 : asked,
      unspoiled: failed,
      piped: piped.failed,
      linked: linked.failed,
      start: start.status,
    };
  } finally {
    await home.t.stop();
  }
}

/** What each file of the harness says, but for empty ones and Home's note of each request. */
async function textsUnder(dir: string): Promise<string> {
  const note = /\/run\/control\/(?:commands\/|claims\/gen\/cmd_)/;
  const texts = (await filesUnder(dir))
    .filter((path) => !note.test(path))
    .map((path) => [path, readFileSync(path, "utf8")]);
  return JSON.stringify(texts.filter(([, text]) => text !== "").sort());
}

/**
 * What a person's requests add: each file Home adds to, or writes on the way to one, is a
 * named pipe while its request is made. The request answers, one that wrote nothing says so,
 * and it did nothing else either: no other file is changed and no job is queued.
 */
async function writes(): Promise<Record<string, number>> {
  const { specRev } = await import("@crewhaus/spec-patch/commit");
  const sess = "sess_00000000000000c1";
  const sample = "run_00000000000000c1/s1";
  const item = "rev_quarantine_smoke_s9";
  const parked = "appr_00000000000000b1";
  const home = await v1Home();
  try {
    const h = await home.harness(SPEC, {
      target: "channel",
      specExtra:
        "channels:\n  slack:\n    botToken: $SLACK_BOT_TOKEN\n    signingSecret: $SLACK_SIGNING_SECRET\nrouting:\n  sessionKey: thread",
      bundle: { entry: "daemon.ts" },
      controlToken: "stub",
      sessions: [{ id: sess, log: [{ kind: "user_message" }] }],
      approvals: [
        {
          id: parked,
          toolName: "Write",
          inputHash: "hash-1",
          input: { path: "a.md" },
          runId: "run_00000000000000b0",
          sessionId: sess,
          surface: "daemon",
          createdAt: new Date().toISOString(),
        },
      ],
      evalRuns: [
        {
          runId: sample.split("/")[0],
          results: {},
          samples: { s1: { grades: [], meta: { sessionId: sess, turnNumber: 1 } } },
        },
      ],
      reviewQueue: [
        {
          schemaVersion: 1,
          id: item,
          kind: "quarantine",
          sourceRef: { dataset: "smoke", sampleId: "s9" },
          ts: "2026-08-04T12:00:00.000Z",
          status: "open",
        },
      ],
    } as never);
    const ch = join(h.dir, ".crewhaus");
    mkdirSync(join(ch, "audit"), { recursive: true });
    const sent = { ts: 0, version: 1, kind: "egress_decision", seq: 0, payload: {} };
    writeFileSync(join(ch, "audit", "2026-08-04.jsonl"), `${JSON.stringify(sent)}\n`);
    const spec = readFileSync(join(h.dir, "crewhaus.yaml"), "utf8");
    const edit = {
      edits: [{ path: ["agent", "instructions"], value: "Answer briefly." }],
      confirmName: SPEC,
      expectedRev: specRev(spec),
    };
    const feed = await home.call("GET", `/api/h/${h.id}/advisor`);
    const items = feed.body["items"] as Array<{ id: string; action?: { kind: string } }>;
    const proposed = items.find((item) => item.action?.kind === "job");
    if (proposed === undefined) throw new Error("the advisor proposes no job here");
    // A sweep puts the advice in the inbox, which notes what is done about it too.
    await home.t.server.scheduler.tick();
    await home.t.server.scheduler.idle();
    const advice = `/advisor/${encodeURIComponent(proposed.id)}`;
    const decisions = "advisor/decisions.jsonl";
    const asked: ReadonlyArray<readonly [string, string, string, unknown]> = [
      ["pin", `retention.json.${process.pid}.tmp`, `/sessions/${sess}/pin`, { pinned: true }],
      ["act", decisions, `${advice}/act`, {}],
      ["dismissal", decisions, `${advice}/dismiss`, { reason: "known" }],
      ["reopening", decisions, `${advice}/reopen`, {}],
      ["issue", "advisor/issues.jsonl", "/advisor/issues", { title: "t", kind: "doctor" }],
      ["egress", "egress-review/triage.jsonl", "/security/egress/egr_0", { verdict: "allow" }],
      [
        "annotation",
        `evals/${sample}/annotations.jsonl`,
        `/evals/${sample}/annotate`,
        { verdict: "pass" },
      ],
      [
        "feedback",
        "feedback/hangar-annotations.jsonl",
        `/evals/${sample}/annotate`,
        { verdict: "pass" },
      ],
      ["review", "review/queue.jsonl", `/review/${item}`, { verdict: "pass" }],
      ["approval", "sessions/approvals.jsonl", `/approvals/${parked}/grant`, {}],
      ["spec", "run/spec/commits.jsonl", "/spec", edit],
      ["start", "run/runs.jsonl", "/proc/start", {}],
    ];
    const out: Record<string, number> = {};
    for (const [label, file, path, body] of asked) {
      const place = join(ch, file);
      const was = existsSync(place) ? readFileSync(place) : undefined;
      fifo(place);
      const method = label === "spec" ? "PUT" : "POST";
      const before = await textsUnder(h.dir);
      const answered = await home.call(method, `/api/h/${h.id}${path}`, { body });
      out[label] = answered.status;
      // What was refused names the file, by its place in the harness only.
      const said = JSON.stringify(answered.body);
      if (label !== "pin" && !said.includes(file.split("/").at(-1) as string)) {
        out[`${label}Unnamed`] = 1;
      }
      if (said.includes(h.dir)) out[`${label}ShowsWhere`] = 1;
      // A pin is written all the same, and a start is prepared before it is refused.
      if (label !== "pin" && label !== "start" && (await textsUnder(h.dir)) !== before) {
        out[`${label}Changed`] = 1;
      }
      if (label === "spec") {
        out["specNotWritable"] = answered.body["code"] === "not_writable" ? 1 : 0;
      }
      rmSync(place);
      if (was !== undefined) writeFileSync(place, was);
    }
    const queue = (await home.call("GET", "/api/jobs")).body as Record<string, unknown[]>;
    return { ...out, jobs: [queue["running"], queue["pending"]].flat().length };
  } finally {
    await home.t.stop();
  }
}

/** One byte more than a string can be long, and far more than can be read in time. */
const HUGE_BYTES = [2 ** 31, 2 ** 40];

/** Each record of a harness is far past every limit: every view and every sweep answer. */
async function huge(): Promise<Record<string, number>> {
  let ahead = 0;
  const all = await everyRecord(() => Date.now() + ahead);
  const nextHour = () => {
    ahead += HOUR_MS;
  };
  try {
    let failed = 0;
    let lists = 0;
    let evicted = 0;
    for (const bytes of HUGE_BYTES) {
      const done = await inPasses(
        all,
        (path) => {
          writeFileSync(path, "");
          truncateSync(path, bytes);
        },
        nextHour,
      );
      failed += done.failed;
      lists = done.lists;
      evicted += done.evicted;
    }
    const files = all.planted.length >= 120 ? 1 : all.planted.length;
    return { files, lists, failed, evicted };
  } finally {
    await all.home.t.stop();
  }
}

async function main(scenario: string): Promise<Record<string, number | string>> {
  if (scenario === "documents") return await documents();
  if (scenario === "records") return await records();
  if (scenario === "views") return await views();
  if (scenario === "writes") return await writes();
  if (scenario === "huge") return await huge();
  let ahead = 0;
  const home = await v1Home({ now: () => Date.now() + ahead });
  try {
    const h = await home.harness(SPEC);
    const run = join(h.dir, ".crewhaus", "run");
    const harnessRoutes = [
      ["harness", "GET", `/api/v1/harnesses/${h.id}`],
      ["capabilities", "GET", `/api/v1/harnesses/${h.id}/capabilities`],
    ] as const;
    if (scenario === "runfile") {
      fifo(join(run, "daemon.json"));
      return await statuses(home, harnessRoutes);
    }
    if (scenario === "ledger") {
      mkdirSync(run, { recursive: true });
      writeFileSync(
        join(run, "daemon.json"),
        `${JSON.stringify({
          v: 1,
          pid: process.pid,
          pidStartTimeMs: Date.now(),
          argvFingerprint: "0".repeat(64),
          runId: "run_00000000000000c1",
          startedAt: new Date().toISOString(),
        })}\n`,
      );
      fifo(join(run, "runs.jsonl"));
      return await statuses(home, harnessRoutes);
    }
    if (scenario === "capped") {
      const ch = join(h.dir, ".crewhaus");
      fifo(join(ch, "wiki", SPEC, "articles", "piped.md"));
      fifo(join(ch, "state", SPEC, "focus.md"));
      fifo(join(ch, "settings.json"));
      return await statuses(home, [
        ["wiki", "GET", `/api/h/${h.id}/memory/wiki/piped/versions`],
        ["continuity", "GET", `/api/h/${h.id}/memory/continuity`],
        [
          "settings",
          "PUT",
          `/api/h/${h.id}/inspect/settings`,
          { settings: { permissions: { allow: ["Read"] } }, dryRun: true },
        ],
      ]);
    }
    if (scenario === "spec") {
      // The spec itself is a named pipe: the lists, the status line, the spend, the
      // harness's stream, its views and a spec edit still answer.
      fifo(join(h.dir, "crewhaus.yaml"));
      const out = await statuses(home, [
        ["harnesses", "GET", "/api/v1/harnesses"],
        ["status", "GET", "/api/v1/home/status"],
        ["spend", "GET", "/api/v1/spend"],
      ]);
      const controller = new AbortController();
      const res = await fetch(`${home.t.base}/api/v1/harnesses/${h.id}/events`, {
        headers: bearer(home.session),
        signal: controller.signal,
      });
      out["stream"] = res.status;
      controller.abort();
      // One tick of every sweep (the notifications and the Advisor's among them) reads
      // the spec too, and the legacy health and spec routes answer after it.
      await home.t.server.scheduler.tick();
      await home.t.server.scheduler.idle();
      out["tick"] = 1;
      Object.assign(
        out,
        await statuses(home, [
          ["legacySpec", "GET", `/api/h/${h.id}/spec`],
          ["legacyHealth", "GET", `/api/h/${h.id}/health`],
          ["channels", "GET", `/api/h/${h.id}/channels`],
          ["pii", "GET", `/api/h/${h.id}/security/pii`],
          ["wiki", "GET", `/api/h/${h.id}/memory/wiki`],
          ["thredz", "GET", `/api/h/${h.id}/thredz`],
          ["thredzFleet", "GET", "/api/thredz"],
          ["afterTick", "GET", "/api/v1/harnesses"],
        ]),
      );
      const edit = await home.call("PUT", `/api/h/${h.id}/spec`, {
        body: {
          edits: [{ path: ["agent", "instructions"], value: "Answer briefly." }],
          confirmName: SPEC,
          expectedRev: `sha256:${"0".repeat(64)}`,
        },
      });
      out["edit"] = edit.status;
      out["editNotWritable"] =
        edit.body["ok"] === false && edit.body["code"] === "not_writable" ? 1 : 0;
      return out;
    }
    if (scenario === "env") {
      // The harness's own env file and a shared one outside it are named pipes: the lists,
      // the decisions, the harness's views, the fleet's credentials, one tick of every sweep
      // and a write to the env file answer.
      fifo(join(h.dir, ".env"));
      fifo(join(home.t.workspace, "shared.env"));
      mkdirSync(join(h.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(h.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { envFiles: [join(home.t.workspace, "shared.env")] } }),
      );
      const out = await statuses(home, [
        ["harnesses", "GET", "/api/v1/harnesses"],
        ["status", "GET", "/api/v1/home/status"],
        ["decisions", "GET", "/api/v1/decisions"],
        ["spec", "GET", `/api/h/${h.id}/spec`],
        ["health", "GET", `/api/h/${h.id}/health`],
        ["thredz", "GET", `/api/h/${h.id}/thredz`],
        ["credentials", "GET", "/api/credentials"],
      ]);
      await home.t.server.scheduler.tick();
      await home.t.server.scheduler.idle();
      out["tick"] = 1;
      const env = await home.call("GET", `/api/h/${h.id}/env`);
      out["env"] = env.status;
      out["envListed"] = (env.body["files"] as string[]).includes(".env") ? 1 : 0;
      const unread = [join(home.t.workspace, "shared.env"), ".env"];
      out["envUnread"] = (env.body["unread"] as string[]).join() === unread.join() ? 1 : 0;
      out["envSaysWhy"] = String(env.body["note"]).includes(".env were not read") ? 1 : 0;
      const preflight = await home.call("GET", `/api/h/${h.id}/preflight`);
      out["preflight"] = preflight.status;
      const { items } = preflight.body["report"] as { items: Array<{ id: string }> };
      const said = items.map((item) => item.id).filter((id) => id.startsWith("env."));
      out["preflightSaysWhy"] =
        said.join() === "env.shared-missing.0,env.file-unreadable.1" ? 1 : 0;
      const write = await home.call("POST", `/api/h/${h.id}/env`, {
        body: { key: "GREETING", value: "hi" },
      });
      out["write"] = write.status;
      out["writeSaysWhy"] = JSON.stringify(write.body).includes("not a regular file") ? 1 : 0;
      return out;
    }
    if (scenario === "agreements") {
      // An owner's agreement approval reads the harness's spec, here a named pipe: the
      // decisions, one decision and the sweep that finishes a granted one answer.
      const { mintId } = await import("@crewhaus/control-contract");
      const { casAppend, decisionsLedger, readAgreementApprovals } = await import(
        "@crewhaus/control-records"
      );
      const { fileAgreementApproval } = await import("@crewhaus/control-service");
      const digest = (of: string) => `sha256:${of.repeat(64)}`;
      const file = (binding: string) =>
        fileAgreementApproval(h.dir, {
          subject: {
            crs: mintId("crs"),
            specRev: digest("0"),
            rows: ["publish"],
            rowsDigest: digest("0"),
          },
          bindingDigest: digest(binding),
          proposedBy: mintId("prn"),
          now: Date.now(),
          applied: false,
        });
      const rowOf = (id: string) => {
        const read = readAgreementApprovals(h.dir);
        return read.state === "present" ? read.rows.find((row) => row.id === id) : undefined;
      };
      const pending = await file("1");
      const granted = await file("2");
      const move = await casAppend(decisionsLedger(h.dir), granted, "pending", {
        ...rowOf(granted),
        state: "granted",
        decidedAt: new Date().toISOString(),
        decidedBy: mintId("prn"),
      } as never);
      if (!move.ok || rowOf(granted)?.state !== "granted") throw new Error("not granted");
      const spec = join(h.dir, "crewhaus.yaml");
      const text = readFileSync(spec, "utf8");
      fifo(spec);
      const out = await statuses(home, [
        ["decisions", "GET", "/api/v1/decisions"],
        ["pending", "GET", `/api/v1/decisions/${pending}?harness=${h.id}`],
        ["granted", "GET", `/api/v1/decisions/${granted}?harness=${h.id}`],
      ]);
      const tick = async () => {
        // Each sweep is due again.
        ahead += 60_000;
        await home.t.server.scheduler.tick();
        await home.t.server.scheduler.idle();
        return rowOf(granted)?.state === "granted" ? 1 : 0;
      };
      // What can't be read decides nothing. Once it can, the same sweep settles the row.
      out["keptByTick"] = await tick();
      rmSync(spec);
      writeFileSync(spec, text);
      out["settledByTick"] = 1 - (await tick());
      return out;
    }
    if (scenario === "quality-history" || scenario === "quality-pins") {
      mkdirSync(join(h.dir, "eval"), { recursive: true });
      writeFileSync(
        join(h.dir, "eval", "graders.yaml"),
        "graders:\n  - name: exact\n    type: exact_match\ncriteria:\n  - id: c1\n    title: T\n    measured_by: [exact]\n",
      );
      if (scenario === "quality-history") {
        fifo(join(h.dir, ".crewhaus", "run", "control", "quality", "criteria-history.jsonl"));
        return await statuses(home, [
          ["criteria", "GET", `/api/v1/harnesses/${h.id}/quality/criteria`],
          ["criterion", "GET", `/api/v1/harnesses/${h.id}/quality/criteria/c1`],
        ]);
      }
      // A named pipe for the pinned baselines: the trends, the eval history views and
      // the fleet card answer.
      fifo(join(h.dir, ".crewhaus", "evals", "baselines.json"));
      return await statuses(home, [
        ["trends", "GET", `/api/v1/harnesses/${h.id}/quality/trends`],
        ["evals", "GET", `/api/h/${h.id}/evals`],
        ["overview", "GET", `/api/v1/harnesses/${h.id}/quality`],
      ]);
    }
    if (scenario === "settings-beside") {
      // A named pipe beside the settings file: the write neither opens it nor waits on it.
      fifo(join(h.dir, ".crewhaus", "settings.json.hangar-tmp"));
      return await statuses(home, [
        [
          "settings",
          "PUT",
          `/api/h/${h.id}/inspect/settings`,
          { settings: { permissions: { allow: ["Read"] } }, confirmName: SPEC },
        ],
      ]);
    }
    throw new Error(`unknown scenario ${scenario}`);
  } finally {
    await home.t.stop();
  }
}

const result = await main(process.argv[2] ?? "");
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
