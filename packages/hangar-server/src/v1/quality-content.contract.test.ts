/**
 * What the Quality section serves of the files a harness holds, and to whom: typed figures to
 * anyone who may read the harness, recorded content only with content access, and a change
 * proposal read from a proposal file alone and refused without its text.
 *
 * The caller without content access is a service credential minted without `contentRead`: a
 * member's role, a viewer's too, carries it. Values the answers must not hold are built at
 * run time, opaque and unprefixed, so nothing but the reader itself keeps them out.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OPERATIONS, mintId, mintRunId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, foldStates, runsLedger } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { recordHeldOutUse } from "@crewhaus/dataset-registry";
import { createChange, gradersRevision, readChanges } from "@crewhaus/quality-service";
import { _setOpenHooksForTest } from "@crewhaus/tool-safety/fs";
import { runCorpusEval } from "../__test__/eval-corpus";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { pinBaseline } from "../actions";
import { DISTILL_GRADERS_OUT } from "../feedback-ops";
import { HOME_AREAS, handlersOf } from "./areas";
import { V1Error } from "./errors";

const token = (...parts: string[]) => parts.join("");
/** Held by the harness's `.env`, under this name. */
const HELD = token("Qq1Rr2", "Ss3Tt4", "Uu5Vv6");
/** Held nowhere: no scrubber knows it. */
const LOOSE = token("Hh7Jj8", "Kk9Mm1", "Nn2Pp3");

const GRADERS = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: dates-local
    title: Dates use the user's local time
    measured_by: [exact]
`;

let home: V1Home;
let h: { id: string; dir: string };
/** A service that may read the harness and none of its content. */
let blind: { secret: string };
let vic: { secret: string };
let opal: { secret: string };

type Answer = { status: number; body: Record<string, unknown> };
const Q = (id: string) => `/api/v1/harnesses/${id}/quality`;
const errorOf = (res: Answer) => (res.body["error"] ?? {}) as Record<string, unknown>;

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function receipts(dir: string, kind: string): Record<string, unknown>[] {
  const fold = foldStates(commandsLedgerOf(dir));
  if (!fold.ok) return [];
  return [...fold.objects.values()]
    .map((object) => object.record as Record<string, unknown>)
    .filter((row) => row["kind"] === kind);
}

const changeRows = (dir: string) => {
  const read = readChanges(dir);
  return read.state === "present" ? read.rows : [];
};

/** A grader-test report as `crewhaus graders test` keeps one, with these graders. */
function putReport(dir: string, file: string, graders: unknown[], at: unknown): void {
  put(
    dir,
    `.crewhaus/evals/grader-tests/${file}.json`,
    JSON.stringify({ v: 1, at, goldens: 50, graders, skipped: [] }),
  );
}

const AT = "2026-11-01T00:00:00.000Z";
const CASES = ["case-red", "case-blue"];
const FIGURES = {
  name: "exact",
  kind: "deterministic",
  total: 50,
  graded: 40,
  agreements: 34,
  agreementRate: 0.85,
  kappa: 0.6,
  scoreMae: { mae: 0.12, count: 9 },
};

/** A finished run in the runs ledger, whose first row names its session. */
function putRun(dir: string, session: string): string {
  const run = mintRunId({ now: Date.now() });
  for (const row of [
    { state: "running", at: new Date(Date.now() - 60_000).toISOString(), session },
    { state: "succeeded", at: new Date(Date.now() - 30_000).toISOString() },
  ]) {
    const written = append(runsLedger(dir), { id: run, ...row });
    if (!written.ok) throw new Error(written.reason);
  }
  return run;
}

/** One answer's proof bundle, where the provability gate keeps it. */
function putProof(dir: string, spec: string, session: string, excerpt: string): void {
  put(
    dir,
    `.crewhaus/proofs/${spec}/${session}/turn-1.json`,
    JSON.stringify({
      version: 1,
      level: "cited",
      verdict: "pass",
      bundleHash: `sha256:${"ab".repeat(32)}`,
      claims: [
        {
          text: "Exports hold up to ten thousand rows.",
          status: "met",
          best: "cited",
          bindings: [{ kind: "source", ref: "docs/limits.md", excerpt }],
        },
      ],
    }),
  );
}

const SESSION = "sess_0123456789abcdef";
const EVAL_RUN = "run_00000000000000e1";
/** What the eval's agent answered: recorded content, in the run's own results. */
const SAID = token("Ww4Xx5", "Yy6Zz7", "Aa8Bb9");
let run: string;
let chg: string;

beforeAll(async () => {
  home = await v1Home({ runJob: async () => await new Promise(() => {}) });
  h = await home.harness("content", {
    specExtra: "provability:\n  level: cited",
    envLines: [`QUALITY_HELD=${HELD}`],
  });
  blind = await home.service("blind", [h.id], { permissions: ["h.read"] });
  vic = await home.member("vic", "viewer");
  opal = await home.member("opal", "operator");
  put(h.dir, "eval/graders.yaml", GRADERS);
  putReport(
    h.dir,
    "2026-11-01T00-00-00-000Z",
    [
      {
        ...FIGURES,
        answer: LOOSE,
        falsePositives: { count: 4, exemplars: CASES, output: LOOSE },
        falseNegatives: { count: 2, exemplars: ["case-green"] },
        abstained: { count: 6, exemplars: [] },
        errors: { count: 4, exemplars: ["case-grey"] },
      },
    ],
    AT,
  );
  await runCorpusEval(
    h.dir,
    { s1: "pass", s2: "fail", s3: "abstain" },
    {
      runId: EVAL_RUN,
      specName: "content",
      opts: {
        invoker: async ({ sample }) =>
          ({
            agentOutput: sample.id === "s2" ? SAID : "yes",
            transcript: [],
            events: [],
          }) as never,
      },
    },
  );
  run = putRun(h.dir, SESSION);
  putProof(h.dir, "content", SESSION, `ten thousand rows, by ${HELD}`);
  const base = readFileSync(join(h.dir, "crewhaus.yaml"), "utf8");
  const created = await createChange({
    harnessDir: h.dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: join("eval", "graders.yaml"),
    dataset: join("eval", "dataset.jsonl"),
    baseText: base,
    candidateText: base.replace("Answer briefly.", "Answer briefly and kindly."),
    actor: home.owner,
    now: Date.now,
  });
  if (!created.ok) throw new Error(created.reason);
  chg = created.row.id;
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

/** A service that may read `id` and none of its content. */
const blindTo = async (id: string) =>
  (await home.service(`blind-${id}`, [id], { permissions: ["h.read"] })).secret;

const get = (path: string, secret?: string) =>
  home.call("GET", path, secret === undefined ? {} : { secret });

describe("a grader's agreement", () => {
  const path = () => `${Q(h.id)}/graders/exact/agreement`;
  const counts = {
    falsePositives: { count: 4 },
    falseNegatives: { count: 2 },
    abstained: { count: 6 },
    errors: { count: 4 },
  };

  test("a caller without content access gets the typed figures and every count, and no case id", async () => {
    const res = await get(path(), blind.secret);
    expect(res.status).toBe(200);
    expect(res.body["report"]).toEqual({
      ...FIGURES,
      ...counts,
      at: AT,
      note: "Agreement with people's labels, not accuracy.",
    });
    const text = JSON.stringify(res.body);
    for (const held of [...CASES, "case-green", "case-grey", "exemplars", LOOSE]) {
      expect(text).not.toContain(held);
    }
  });

  test("the owner and a viewer get the case ids too, and no field the figures do not name", async () => {
    for (const secret of [undefined, vic.secret]) {
      const res = await get(path(), secret);
      expect(res.status).toBe(200);
      expect(res.body["report"]).toEqual({
        ...FIGURES,
        falsePositives: { count: 4, exemplars: CASES },
        falseNegatives: { count: 2, exemplars: ["case-green"] },
        abstained: { count: 6, exemplars: [] },
        errors: { count: 4, exemplars: ["case-grey"] },
        at: AT,
        note: "Agreement with people's labels, not accuracy.",
      });
      expect(JSON.stringify(res.body)).not.toContain(LOOSE);
    }
  });

  test("a figure of another type is left out, and the answer keeps its shape", async () => {
    const g = await home.harness("agreement-types");
    const wrong = {
      name: "exact",
      kind: LOOSE,
      total: 50,
      graded: 1.5,
      agreementRate: "0.9",
      kappa: 7,
      scoreMae: { mae: 0.1 },
      agreementInterval: { lower: 0.2, upper: "1" },
      errors: 3,
      falsePositives: {
        count: 7,
        exemplars: [7, "x".repeat(300), "a", "b", "c", "d", "e", "f", "g"],
      },
      falseNegatives: { count: "2", exemplars: ["n"] },
      note: LOOSE,
    };
    for (const [file, at] of [
      ["2026-11-01T00-00-00-000Z", {}],
      ["2026-11-02T00-00-00-000Z", `Jan 1 2001 (${LOOSE})`],
    ] as const) {
      putReport(g.dir, file, [wrong], at);
      const res = await get(`${Q(g.id)}/graders/exact/agreement`);
      expect(res.status).toBe(200);
      expect(res.body["report"]).toEqual({
        name: "exact",
        total: 50,
        falsePositives: { count: 7, exemplars: ["a", "b", "c", "d", "e"] },
        at: null,
        note: "Agreement with people's labels, not accuracy.",
      });
      expect(SCHEMAS["qualityAgreement"]?.safeParse(res.body)?.success).toBe(true);
    }
  });
});

describe("the operations that say they withhold content", () => {
  /** What each such read leaves out for a caller without content access, taken from the owner's answer. */
  const WITHHELD: Readonly<
    Record<string, { path: () => string; without: (body: Record<string, unknown>) => unknown }>
  > = {
    "quality.agreement.get": {
      path: () => `${Q(h.id)}/graders/exact/agreement`,
      without: (body) =>
        JSON.parse(JSON.stringify(body, (key, value) => (key === "exemplars" ? undefined : value))),
    },
  };

  test("are exactly the ones whose answer differs by the withheld field", async () => {
    const claiming = OPERATIONS.filter(
      (op) =>
        op.id.startsWith("quality.") &&
        (op.qualifiers as readonly string[]).includes("content-fields"),
    ).map((op) => op.id as string);
    expect(claiming.sort()).toEqual(Object.keys(WITHHELD).sort());
    for (const [id, { path, without }] of Object.entries(WITHHELD)) {
      const owner = await get(path());
      const reader = await get(path(), blind.secret);
      expect([id, owner.status, reader.status]).toEqual([id, 200, 200]);
      expect(reader.body).not.toEqual(owner.body);
      expect(reader.body).toEqual(without(owner.body) as Record<string, unknown>);
    }
  });

  test("and a criterion, an eval run and a change answer every reader alike", async () => {
    for (const path of ["/criteria/dates-local", `/runs/${EVAL_RUN}`, `/changes/${chg}`]) {
      const owner = await get(`${Q(h.id)}${path}`);
      const reader = await get(`${Q(h.id)}${path}`, blind.secret);
      expect([path, owner.status, owner.body["present"]]).toEqual([path, 200, true]);
      expect(reader.body).toEqual(owner.body);
    }
  });
});

describe("what a change is proposed from", () => {
  const propose = (id: string, from: string) =>
    home.call("POST", `${Q(id)}/changes`, { body: { from, source: "manual" } }) as Promise<Answer>;

  test("a file that is no proposal file is refused, and nothing is recorded", async () => {
    const g = await home.harness("from-names");
    put(g.dir, "config/.env.production", "A=1\n");
    put(g.dir, "notes.txt", "name: notes\n");
    for (const from of ["config/.env.production", "notes.txt"]) {
      const res = await propose(g.id, from);
      expect([from, res.status]).toEqual([from, 400]);
    }
    expect(receipts(g.dir, "quality.changes.create")).toEqual([]);
    expect(changeRows(g.dir)).toEqual([]);
  });

  test("the graders file Home's distill writes is a proposal, and nothing else under a hidden folder is", async () => {
    const g = await home.harness("from-distilled");
    put(g.dir, "eval/graders.yaml", GRADERS);
    const proposed = GRADERS.replace("local time", "own time zone");
    put(g.dir, DISTILL_GRADERS_OUT, proposed);
    put(g.dir, ".crewhaus/distilled/other/graders.yaml", proposed);
    put(g.dir, ".crewhaus/graders.yaml", proposed);
    for (const from of [
      ".crewhaus/distilled/other/graders.yaml",
      ".crewhaus/graders.yaml",
      "./.crewhaus/distilled/graders.yaml",
    ]) {
      expect([from, (await propose(g.id, from)).status]).toEqual([from, 400]);
    }
    expect(changeRows(g.dir)).toEqual([]);
    const res = await propose(g.id, DISTILL_GRADERS_OUT);
    expect(res.status).toBe(200);
    expect(changeRows(g.dir).map((row) => [row.id, row.kind])).toEqual([
      [res.body["chg"] as string, "graders"],
    ]);
  });

  test("a proposal reached through a link at any part of its path is not read", async () => {
    const g = await home.harness("from-links");
    put(g.dir, "eval/graders.yaml", GRADERS);
    const base = readFileSync(join(g.dir, "crewhaus.yaml"), "utf8");
    const edited = base.replace("Answer briefly.", "Answer briefly and kindly.");
    put(g.dir, "real/p.yaml", edited);
    put(g.dir, "real/graders.yaml", GRADERS.replace("local time", "own time zone"));
    symlinkSync(join(g.dir, "real", "p.yaml"), join(g.dir, "proposal.yaml"));
    symlinkSync(join(g.dir, "real"), join(g.dir, "sub"));
    mkdirSync(join(g.dir, ".crewhaus"), { recursive: true });
    symlinkSync(join(g.dir, "real"), join(g.dir, ".crewhaus", "distilled"));
    for (const from of ["proposal.yaml", "sub/p.yaml", ".crewhaus/distilled/graders.yaml"]) {
      expect(existsSync(join(g.dir, from))).toBe(true);
      const res = await propose(g.id, from);
      expect([from, res.status, errorOf(res)["reason"]]).toEqual([from, 409, "unreadable"]);
    }
    expect(changeRows(g.dir)).toEqual([]);
    // The positive control: the same file by its own name is a proposal.
    expect((await propose(g.id, "real/p.yaml")).status).toBe(200);
  });

  test("a proposal with another name too is not read", async () => {
    const g = await home.harness("from-hard-link");
    const base = readFileSync(join(g.dir, "crewhaus.yaml"), "utf8");
    put(g.dir, ".hidden/p.yaml", base.replace("Answer briefly.", "Answer briefly and kindly."));
    linkSync(join(g.dir, ".hidden", "p.yaml"), join(g.dir, "hard.yaml"));
    const res = await propose(g.id, "hard.yaml");
    expect([res.status, errorOf(res)["reason"]]).toEqual([409, "unreadable"]);
    expect(changeRows(g.dir)).toEqual([]);
  });

  test("a folder replaced while its proposal is opened is not read, put back or not", async () => {
    for (const back of [false, true]) {
      const g = await home.harness(`from-swapped-${back ? "back" : "kept"}`);
      const base = readFileSync(join(g.dir, "crewhaus.yaml"), "utf8");
      put(g.dir, "sub/p.yaml", base.replace("Answer briefly.", "Answer kindly."));
      put(g.dir, ".hidden/p.yaml", base.replace("Answer briefly.", `Answer ${LOOSE}.`));
      const [sub, was] = [join(g.dir, "sub"), join(g.dir, "was")];
      let swaps = 0;
      _setOpenHooksForTest({
        beforeOpen: (real) => {
          if (!real.endsWith(join("sub", "p.yaml")) || swaps > 0) return;
          swaps += 1;
          renameSync(sub, was);
          symlinkSync(join(g.dir, ".hidden"), sub);
        },
        afterOpen: (real) => {
          if (!back || !real.endsWith(join("sub", "p.yaml"))) return;
          rmSync(sub);
          renameSync(was, sub);
        },
      });
      try {
        const res = await propose(g.id, "sub/p.yaml");
        expect(swaps).toBe(1);
        expect([back, res.status, errorOf(res)["reason"]]).toEqual([back, 409, "unreadable"]);
      } finally {
        _setOpenHooksForTest({});
      }
      expect(changeRows(g.dir)).toEqual([]);
    }
  });

  test("a file that does not parse is refused in one line, without its text", async () => {
    const g = await home.harness("from-broken", { envLines: [`DB_HELD=${HELD}`] });
    put(g.dir, "eval/graders.yaml", GRADERS);
    const broken = `DB_PASSWORD=${HELD}${LOOSE}\nfoo: [`;
    put(g.dir, "next/graders.yaml", broken);
    const graders = await propose(g.id, "next/graders.yaml");
    expect(graders.status).toBe(409);
    expect(errorOf(graders)["message"]).toBe(
      "the proposed graders file does not parse: Implicit keys need to be on a single line at line 1, column 1",
    );
    const rejected = receipts(g.dir, "quality.changes.create");
    expect(rejected.map((row) => row["state"])).toEqual(["rejected"]);
    // A spec nobody can read is refused before anything is recorded.
    put(g.dir, "bad.yaml", broken);
    const spec = await propose(g.id, "bad.yaml");
    expect([spec.status, errorOf(spec)["message"]]).toEqual([
      400,
      "That text is not a spec Home can read.",
    ]);
    expect(receipts(g.dir, "quality.changes.create")).toHaveLength(1);
    for (const text of [graders.body, spec.body, rejected].map((v) => JSON.stringify(v))) {
      expect(text).not.toContain(HELD);
      expect(text).not.toContain(LOOSE);
    }
    expect(changeRows(g.dir)).toEqual([]);
  });

  test("a graders file that is no graders config is refused in fixed words", async () => {
    const g = await home.harness("from-invalid");
    put(g.dir, "eval/graders.yaml", GRADERS);
    for (const [name, line] of [
      ["mode", `    mode: ${LOOSE}\n`],
      ["unknown", `    ${LOOSE}: 1\n`],
    ] as const) {
      put(g.dir, `${name}/graders.yaml`, `${GRADERS}${line}`);
      const res = await propose(g.id, `${name}/graders.yaml`);
      expect([name, res.status, errorOf(res)["message"]]).toEqual([
        name,
        409,
        "the proposed graders file is not a valid graders config",
      ]);
      expect(JSON.stringify(res.body)).not.toContain(LOOSE);
    }
    expect(changeRows(g.dir)).toEqual([]);
  });
});

describe("edits of a stored checks file", () => {
  /** A value of the harness's `.env` that JSON writes in another spelling. */
  const QUOTED = token("Bb1Cc2", '"', "Dd3Ee4", "Ff5Gg6");
  const FIXED = "Couldn't read the checks: eval/graders.yaml does not parse.";
  const edits = [{ op: "setText", id: "dates-local", field: "title", value: "Two" }];
  const previewed = (id: string, body: unknown, secret?: string) =>
    home.call("POST", `${Q(id)}/criteria/preview`, {
      body: body as Record<string, unknown>,
      ...(secret !== undefined ? { secret } : {}),
    }) as Promise<Answer>;
  const saved = (id: string, body: unknown) =>
    home.call("POST", `${Q(id)}/criteria`, {
      body: body as Record<string, unknown>,
    }) as Promise<Answer>;

  test("a file that is no checks file is refused in fixed words, to a preview and a save", async () => {
    const g = await home.harness("edits-invalid", { envLines: [`QUALITY_QUOTED='${QUOTED}'`] });
    const reader = await blindTo(g.id);
    for (const [what, text] of Object.entries({
      "a mode": `${GRADERS}    mode: ${LOOSE}\n`,
      "a key": `${GRADERS}    ${LOOSE}: 1\n`,
      "a held value": `${GRADERS}    mode: '${QUOTED}'\n`,
      "a grader twice": `graders:\n  - {name: ${LOOSE}, type: exact_match}\n  - {name: ${LOOSE}, type: exact_match}\ncriteria:\n  - {id: c1, measured_by: [${LOOSE}]}\n`,
      "no YAML": `KEY=${LOOSE}\nfoo: [`,
    })) {
      put(g.dir, "eval/graders.yaml", text);
      for (const res of [
        await previewed(g.id, { edits }, reader),
        await previewed(g.id, { edits }),
        await saved(g.id, { edits, expect: gradersRevision(text) }),
      ]) {
        const { reason, message } = errorOf(res);
        expect([what, res.status, reason, message]).toEqual([
          what,
          409,
          "graders_unreadable",
          FIXED,
        ]);
        const body = JSON.stringify(res.body);
        for (const held of [LOOSE, "Bb1Cc2", "Ff5Gg6"]) expect(body).not.toContain(held);
      }
      expect(readFileSync(join(g.dir, "eval/graders.yaml"), "utf8")).toBe(text);
    }
  });

  test("an edit is refused in one line, by its rule or in fixed words", async () => {
    const g = await home.harness("edits-refused");
    const reader = await blindTo(g.id);
    const text = `graders:
  - {name: one, type: exact_match}
  - {name: two, type: exact_match}
criteria:
  - id: first
    scope: &${LOOSE}
      metadata: { lang: [en] }
    measured_by: [one]
  - id: second
    scope: *${LOOSE}
    measured_by: [two]
`;
    put(g.dir, "eval/graders.yaml", text);
    for (const [edit, why] of [
      [{ op: "bind", id: "first", grader: "two" }, "a grader measures at most one criterion"],
      [{ op: "removeCriterion", id: "third" }, 'no criterion "third" in this file'],
      [{ op: "removeCriterion", id: "a\nb" }, 'no criterion "a b" in this file'],
      [{ op: "unbind", id: "first", grader: "one" }, "they would leave no valid checks file."],
      [{ op: "removeCriterion", id: "first" }, "they would leave no valid checks file."],
    ] as const) {
      for (const res of [
        await previewed(g.id, { edits: [edit] }, reader),
        await saved(g.id, { edits: [edit], expect: gradersRevision(text) }),
      ]) {
        expect([res.status, errorOf(res)["reason"]]).toEqual([400, "edits"]);
        const message = String(errorOf(res)["message"]);
        expect(message).toStartWith("The edits do not apply: ");
        expect(message).toEndWith(why);
        expect(message).not.toContain("\n");
        expect(JSON.stringify(res.body)).not.toContain(LOOSE);
      }
    }
  });
});

describe("a handler's own refusals, called without the router", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  /** Lower case, so a criterion can carry it as its id. */
  const MARK = token("mm3", "nn4", "pp5");
  const NAME = "«MARKED»";

  /** A Home with its owner and nobody else. */
  const OWNED = { owner: "prn_x", principals: [], grants: [], links: [], governed: [] };

  /** A context over a real folder whose submit answers `value`, and what it was asked. */
  function stub(op: string, body: Record<string, unknown>, value: unknown = {}, refuses?: string) {
    const dir = mkdtempSync(join(tmpdir(), "qua-content-"));
    roots.push(dir);
    put(dir, "crewhaus.yaml", "name: probe\ntarget: cli\n");
    const entry = {
      id: "hrn_0123456789abcdef",
      dir,
      missingSince: null,
      specName: "probe",
      target: "cli",
      groups: [],
    };
    let submits = 0;
    const scrubbed: string[] = [];
    const ctx = {
      params: { h: entry.id },
      query: {},
      body,
      op: { id: op },
      via: "session",
      access: {
        caller: { principal: "prn_x", actor: { principal: "prn_x" }, via: "session" },
        canRead: () => true,
        authorize: (permission: string) => ({ allow: permission !== refuses }),
      },
      deps: {
        now: () => Date.now(),
        hangarRoot: join(dir, "home"),
        registry: { get: () => entry, list: () => [entry] },
        harnessScrub: () => (text: string) => {
          scrubbed.push(text.replaceAll(MARK, NAME));
          return text.replaceAll(MARK, NAME);
        },
        submitItemJob: () => ({ jobId: "job_x", state: "pending" }),
        home: { signIn: { snapshot: () => ({ state: "present", snapshot: OWNED }) } },
        control: {
          approvers: () => ({ state: "absent" }),
          decisions: { principalOf: () => ({ principal: "prn_x" }) },
          commands: {
            submit: async (request: { target?: string }) => {
              submits += 1;
              return {
                ok: true,
                replayed: false,
                value,
                receipt: { id: "cmd_x", state: "rejected", target: request.target },
              };
            },
          },
        },
      },
    };
    return { dir, ctx, scrubbed, submits: () => submits };
  }

  async function refusalOf(op: string, ctx: unknown): Promise<V1Error["input"]> {
    const handler = handlersOf(HOME_AREAS).get(op);
    if (handler === undefined) throw new Error(`no handler for ${op}`);
    try {
      await handler(ctx as never);
    } catch (err) {
      if (err instanceof V1Error) return err.input;
      throw err;
    }
    throw new Error(`${op} did not refuse`);
  }

  test("a proposal's name is checked before anything is read or submitted", async () => {
    for (const from of ["config/.env.production", "notes.txt"]) {
      const { dir, ctx, submits } = stub("quality.changes.create", { from, source: "manual" });
      put(dir, from, "name: probe\n");
      const refused = await refusalOf("quality.changes.create", ctx);
      expect([refused.status, refused.code, refused.reason, refused.message]).toEqual([
        400,
        "invalid",
        "from",
        "Name a .yaml or .yml proposal file inside the harness.",
      ]);
      expect(submits()).toBe(0);
    }
  });

  const SECURITY = "h.spec.edit.security";
  const REVISION = `sha256:${"ab".repeat(32)}`;
  type Probe = ReturnType<typeof stub>;
  /** A checks file whose protected criterion is named for the marker. */
  const MARKED = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: ${MARK}
    title: One
    protected: true
    measured_by: [exact]
`;
  const withFile = (probe: Probe, path: string, text: string): Probe => {
    put(probe.dir, path, text);
    return probe;
  };
  const save = (text: string, edit: Record<string, unknown>, refuses?: string): Probe =>
    withFile(
      stub("quality.criteria.save", { edits: [edit], expect: gradersRevision(text) }, {}, refuses),
      "eval/graders.yaml",
      text,
    );
  /** A spec whose judged step is named for the marker. */
  const judged = (threshold: number): string =>
    `name: probe\ntarget: graph\nnodes:\n  ${MARK}:\n    judge:\n      protected: true\n      threshold: ${threshold}\n`;
  const ofChange = async (probe: Probe): Promise<Probe> => {
    const created = await createChange({
      harnessDir: probe.dir,
      kind: "spec",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: join("eval", "graders.yaml"),
      dataset: join("eval", "dataset.jsonl"),
      baseText: "name: probe\ntarget: cli\n",
      candidateText: "name: probe\ntarget: cli\ndescription: new\n",
      actor: home.owner,
      now: Date.now,
    });
    if (!created.ok) throw new Error(created.reason);
    Object.assign(probe.ctx.params, { chg: created.row.id });
    return probe;
  };
  /** A harness whose pinned run holds a protected criterion the newer run lost. */
  const pinned = (refuses?: string): Probe => {
    const probe = stub("quality.baselines.pin", { evalrun: "run_00000000000000e2" }, {}, refuses);
    const line = (runId: string, protectedCriteria?: unknown) =>
      JSON.stringify({
        runId,
        specName: "probe",
        specHash: "h",
        datasetName: "smoke",
        datasetHash: "d",
        passRate: 1,
        meanScore: 1,
        sampleCount: 1,
        ...(protectedCriteria !== undefined ? { protectedCriteria } : {}),
        ts: AT,
        outDir: runId,
      });
    put(
      probe.dir,
      ".crewhaus/evals/index.jsonl",
      `${line("run_00000000000000e1", [{ id: MARK, digest: "d1" }])}\n${line("run_00000000000000e2")}\n`,
    );
    const first = pinBaseline({
      person: true,
      harnessDir: probe.dir,
      runId: "run_00000000000000e1",
      nowIso: AT,
      authorize: () => ({ allow: false }),
    });
    expect(first.outcome).toBe("ok");
    return probe;
  };

  /** Each refusal made of words from a file or a service, and which of its parts hold them. */
  const REFUSALS: Readonly<
    Record<
      string,
      { op: string; probe: () => Probe | Promise<Probe>; reason?: string; parts: readonly string[] }
    >
  > = {
    "a preview's refused edit": {
      op: "quality.criteria.preview",
      probe: () =>
        withFile(
          stub("quality.criteria.preview", {
            edits: [{ op: "bind", id: MARK, grader: "exact" }],
          }),
          "eval/graders.yaml",
          MARKED,
        ),
      reason: "edits",
      parts: ["message"],
    },
    "a save's refused edit": {
      op: "quality.criteria.save",
      probe: () => save(MARKED, { op: "bind", id: MARK, grader: "exact" }),
      reason: "edits",
      parts: ["message"],
    },
    "a loosening's paths": {
      op: "quality.criteria.save",
      probe: () => save(MARKED, { op: "setProtected", id: MARK, value: false }, SECURITY),
      reason: "permission",
      parts: ["paths"],
    },
    "a loosening to confirm": {
      op: "quality.criteria.save",
      probe: () => save(MARKED, { op: "setProtected", id: MARK, value: false }),
      reason: "needs_owner",
      parts: ["message", "warning", "paths"],
    },
    "a proposal that cannot be read": {
      op: "quality.changes.create",
      probe: () => stub("quality.changes.create", { from: `${MARK}.yaml`, source: "manual" }),
      reason: "unreadable",
      parts: ["message"],
    },
    "a proposal's guarded settings": {
      op: "quality.changes.create",
      probe: () => {
        const probe = stub(
          "quality.changes.create",
          { from: "next.yaml", source: "manual" },
          {},
          SECURITY,
        );
        put(probe.dir, "crewhaus.yaml", judged(0.9));
        return withFile(probe, "next.yaml", judged(0.1));
      },
      reason: "permission",
      parts: ["paths"],
    },
    "a proposal the service refuses": {
      op: "quality.changes.create",
      probe: () =>
        withFile(
          stub("quality.changes.create", { from: "next.yaml", source: "manual" }, { reason: MARK }),
          "next.yaml",
          "name: probe\ntarget: cli\ndescription: new\n",
        ),
      reason: "refused",
      parts: ["message"],
    },
    "a pin's protected changes": {
      op: "quality.baselines.pin",
      probe: () => pinned(SECURITY),
      reason: "permission",
      parts: ["changes"],
    },
    "a pin to confirm": {
      op: "quality.baselines.pin",
      probe: () => pinned(),
      reason: "needs_owner",
      parts: ["message", "changes"],
    },
    "a pin the service wants confirmed": {
      op: "quality.baselines.pin",
      probe: () =>
        stub(
          "quality.baselines.pin",
          { evalrun: "run_00000000000000e2" },
          { outcome: "needs_owner", reason: MARK, confirmName: "probe" },
        ),
      reason: "needs_owner",
      parts: ["message"],
    },
    "a pin the service refuses": {
      op: "quality.baselines.pin",
      probe: () =>
        stub(
          "quality.baselines.pin",
          { evalrun: "run_00000000000000e2" },
          { outcome: "rejected", reason: MARK },
        ),
      reason: "pin_refused",
      parts: ["message"],
    },
    "a withdrawal the service refuses": {
      op: "quality.changes.withdraw",
      probe: () => ofChange(stub("quality.changes.withdraw", {}, { ok: false, reason: MARK })),
      reason: "stale",
      parts: ["message"],
    },
    "an adoption that cannot be queued": {
      op: "quality.changes.adopt",
      probe: () => ofChange(stub("quality.changes.adopt", { expect: REVISION }, { refused: MARK })),
      reason: "job_refused",
      parts: ["message"],
    },
    "a rollback that cannot be queued": {
      op: "quality.changes.rollback",
      probe: () =>
        ofChange(stub("quality.changes.rollback", { expect: REVISION }, { refused: MARK })),
      reason: "job_refused",
      parts: ["message"],
    },
    "a check that cannot be queued": {
      op: "quality.changes.check",
      probe: () => ofChange(stub("quality.changes.check", {}, { refused: MARK })),
      reason: "job_refused",
      parts: ["message"],
    },
  };

  for (const [what, { op, probe, reason, parts }] of Object.entries(REFUSALS)) {
    test(`${what}: its words are scrubbed`, async () => {
      const refused = await refusalOf(op, (await probe()).ctx);
      expect(refused.reason).toBe(reason);
      const all: Record<string, unknown> = { ...refused.details, message: refused.message };
      for (const part of parts) {
        expect([part, JSON.stringify(all[part])?.includes(NAME)]).toEqual([part, true]);
      }
      expect(JSON.stringify(all)).not.toContain(MARK);
    });
  }

  test("a refusal whose words are fixed today passes the scrubber too", async () => {
    const folder = (op: string, body: Record<string, unknown>): Probe => {
      const probe = stub(op, body);
      mkdirSync(join(probe.dir, "eval", "graders.yaml"), { recursive: true });
      return probe;
    };
    for (const [op, probe] of [
      ["quality.criteria.preview", folder("quality.criteria.preview", { edits: [] })],
      ["quality.criteria.save", folder("quality.criteria.save", { edits: [], expect: "x" })],
      [
        "quality.criteria.save",
        save(MARKED, { op: "setText", id: MARK, field: "title", value: "***" }),
      ],
      ["quality.evals.run", stub("quality.evals.run", {})],
      [
        "quality.changes.rollback",
        await ofChange(stub("quality.changes.rollback", { expect: "no revision" })),
      ],
    ] as const) {
      const refused = await refusalOf(op, probe.ctx);
      expect(probe.scrubbed).toContain(refused.message);
    }
  });

  test("a run's proof evidence asks for content access itself", async () => {
    const asked: string[] = [];
    const { dir, ctx } = stub("quality.proof.get", {});
    const runId = putRun(dir, SESSION);
    const refused = await refusalOf("quality.proof.get", {
      ...ctx,
      params: { run: runId },
      access: {
        ...ctx.access,
        authorize: (permission: string) => {
          asked.push(permission);
          return { allow: permission === "h.read" };
        },
      },
    });
    expect([refused.status, refused.needs]).toEqual([403, "h.read.content"]);
    expect(asked).toEqual(["h.read.content"]);
  });
});

describe("recorded content and who reads it", () => {
  const proof = () => `/api/v1/runs/${run}/proof?harness=${h.id}`;

  test("a run's proof evidence needs content access, which a viewer has", async () => {
    const refused = await get(proof(), blind.secret);
    expect([refused.status, errorOf(refused)["needs"]]).toEqual([403, "h.read.content"]);
    const viewer = await get(proof(), vic.secret);
    expect([viewer.status, viewer.body["present"]]).toEqual([200, true]);
  });

  test("a value the harness's env file holds shows as its name in a claim's evidence", async () => {
    const res = await get(proof());
    expect(res.status).toBe(200);
    const claims = res.body["claims"] as Array<{ evidence: Array<{ excerpt: string }> }>;
    expect(claims[0]?.evidence[0]?.excerpt).toBe("ten thousand rows, by «QUALITY_HELD»");
    expect(JSON.stringify(res.body)).not.toContain(HELD);
  });

  test("an eval run's counts are read without content access, and hold no answer", async () => {
    const results = join(h.dir, ".crewhaus", "evals", EVAL_RUN, "results.json");
    expect(readFileSync(results, "utf8")).toContain(SAID);
    const res = await get(`${Q(h.id)}/runs/${EVAL_RUN}`, blind.secret);
    expect(res.status).toBe(200);
    expect(res.body["run"]).toMatchObject({
      runId: EVAL_RUN,
      total: 3,
      passed: 1,
      failed: 1,
    });
    expect(JSON.stringify(res.body)).not.toContain(SAID);
    expect((await get(proof(), blind.secret)).status).toBe(403);
  });

  test("an operator's eval run is queued with its exact command", async () => {
    const g = await home.harness("operator-eval");
    put(g.dir, "eval/graders.yaml", GRADERS);
    put(g.dir, "eval/dataset.jsonl", '{"id":"a","input":"x"}\n');
    const res = await home.call("POST", `${Q(g.id)}/evals`, { secret: opal.secret, body: {} });
    expect(res.status).toBe(202);
    const { jobId } = res.body["job"] as { jobId: string };
    const job = Object.assign(
      {},
      ...readFileSync(join(home.t.hangarRoot, "jobs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => row["jobId"] === jobId),
    ) as Record<string, unknown>;
    expect(job["kind"]).toBe("quality-eval");
    expect(job["needs"]).toBeUndefined();
    expect(job["argv"]).toEqual([
      "eval",
      "crewhaus.yaml",
      "--dataset",
      "eval/dataset.jsonl",
      "--graders",
      "eval/graders.yaml",
    ]);
  });
});

describe("an eval run's figures", () => {
  /** A line of the eval index as `crewhaus eval` writes it. */
  const LINE = {
    specName: "typed",
    specHash: "h",
    datasetName: "smoke",
    datasetHash: "d",
    passRate: 1,
    meanScore: 1,
    sampleCount: 2,
    ts: AT,
    outDir: "out",
  };
  const runOf = (n: number) => `run_${n.toString(16).padStart(16, "0")}`;

  test("come from lines whose fields have their types; any other line is no run", async () => {
    const g = await home.harness("typed-runs");
    const nested = { answer: LOOSE };
    const broken: Record<string, unknown>[] = [
      {
        datasetName: nested,
        purpose: { note: LOOSE },
        sampleCount: [LOOSE],
        notMeasuredCount: nested,
      },
      { specName: [LOOSE] },
      { ts: `Jan 1 2001 (${LOOSE})` },
      { purpose: LOOSE },
      { armId: nested },
      { routing: nested },
      { judgeModel: nested },
      { gradersHash: nested },
      ...[
        "datasetName",
        "sampleCount",
        "measuredCount",
        "notMeasuredCount",
        "passRate",
        "meanScore",
        "p95LatencyMs",
        "flakyCount",
        "costUsd",
        "agentCostUsd",
        "judgeCostUsd",
      ].flatMap((name) => [{ [name]: nested }, { [name]: [LOOSE] }]),
      { sampleCount: LOOSE },
      { sampleCount: -1 },
      { costUsd: LOOSE },
    ];
    put(
      g.dir,
      ".crewhaus/evals/index.jsonl",
      `${[
        { ...LINE, runId: runOf(1), answer: LOOSE },
        ...broken.map((fields, i) => ({ ...LINE, runId: runOf(i + 2), ...fields })),
        { ...LINE, runId: `../${LOOSE}` },
        // A run that measured nothing: its averages are no number, which JSON writes as null.
        { ...LINE, runId: runOf(200), passRate: null, meanScore: null, measuredCount: 0 },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n")}\n`,
    );
    for (const secret of [undefined, await blindTo(g.id)]) {
      const list = await get(`${Q(g.id)}/runs`, secret);
      expect((list.body["runs"] as { runId: string }[]).map((r) => r.runId)).toEqual([
        runOf(200),
        runOf(1),
      ]);
      expect(SCHEMAS["qualityEvalRuns"]?.safeParse(list.body)?.success).toBe(true);
      const one = await get(`${Q(g.id)}/runs/${runOf(2)}`, secret);
      expect([one.status, one.body["present"], one.body["run"]]).toEqual([200, false, null]);
      const trends = await get(`${Q(g.id)}/trends`, secret);
      const series = trends.body["series"] as { points: { runId: string }[] }[];
      expect(series.map((x) => x.points.map((p) => p.runId))).toEqual([[runOf(1), runOf(200)]]);
      const overview = await get(Q(g.id), secret);
      expect((overview.body["latest"] as unknown[]).length).toBe(2);
      for (const res of [list, one, trends, overview]) {
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain(LOOSE);
      }
    }
  });
});

describe("the other reads that answer a harness file", () => {
  test("a held-out use holds only its typed fields, under the version its file is for", async () => {
    const folder = join(h.dir, ".crewhaus", "datasets", "support");
    mkdirSync(folder, { recursive: true });
    const change = mintId("chg");
    const typed = {
      split: "holdout",
      purpose: "release",
      via: "cli",
      runId: EVAL_RUN,
      change,
    } as const;
    recordHeldOutUse({
      rootDir: join(h.dir, ".crewhaus", "datasets"),
      name: "support",
      version: "v1",
      at: AT,
      ...typed,
    });
    const file = join(folder, "v1.uses.jsonl");
    writeFileSync(
      file,
      `${[
        readFileSync(file, "utf8").trim(),
        JSON.stringify({ v: 1, at: AT, ...typed, version: "other", answer: LOOSE }),
        JSON.stringify({
          at: AT,
          purpose: "x",
          via: 3,
          split: LOOSE,
          runId: "a b",
          change: "chg_1",
        }),
        JSON.stringify({ purpose: "x", at: `Jan 1 2001 (${LOOSE})`, split: "test" }),
        "[1]",
        '{"at":',
      ].join("\n")}\n`,
    );
    writeFileSync(join(folder, `${"v".repeat(129)}.uses.jsonl`), `${JSON.stringify({ at: AT })}\n`);
    for (const secret of [undefined, blind.secret]) {
      const res = await get(`${Q(h.id)}/holdouts/support`, secret);
      expect(res.status).toBe(200);
      expect(res.body["uses"]).toEqual([
        { version: "v1", at: AT, ...typed },
        { version: "v1", at: AT, ...typed },
        { version: "v1", at: AT },
      ]);
      expect(SCHEMAS["qualityHoldoutUses"]?.safeParse(res.body)?.success).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(LOOSE);
    }
  });

  test("the judge calibration holds each spec's figures, for every reader", async () => {
    put(
      h.dir,
      ".crewhaus/judge-calibration.json",
      JSON.stringify({
        version: 1,
        calibrations: {
          content: {
            minScore: 0.7,
            model: "judge-model",
            correlation: 0.9,
            bias: 0.1,
            pairCount: 12,
            updatedAt: AT,
            answer: LOOSE,
          },
        },
      }),
    );
    for (const secret of [undefined, vic.secret, blind.secret]) {
      const res = await get(`/api/h/${h.id}/evals/judge`, secret);
      expect(res.status).toBe(200);
      expect(res.body["specs"]).toEqual([
        { spec: "content", cut: 0.7, judgeModel: "judge-model", calibratedAt: AT, pairs: 12 },
      ]);
      expect(res.body["appliesTo"]).toBe("content");
      expect(JSON.stringify(res.body)).not.toContain(LOOSE);
    }
  });
});
