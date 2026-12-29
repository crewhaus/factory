/**
 * The quality area over Home's versioned API: every read's shape on an empty harness and
 * on one with records, who may act on a change record, criteria saves that loosen a
 * protected criterion, pins and re-anchors that are the owner's, and one receipt per
 * accepted write, none for a refusal decided before it acts. Jobs are
 * caught by a runner that runs nothing, so the argv a job would run is asserted exactly.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintScopedToken } from "@crewhaus/access-control";
import { OPERATIONS, mintId, mintRunId } from "@crewhaus/control-contract";
import { append, foldStates, runsLedger } from "@crewhaus/control-records";
import { commandsLedgerOf, recordRunSensitivity } from "@crewhaus/control-service";
import { gradersConfigHash, parseGradersConfig } from "@crewhaus/eval-grader";
import { appendBaselineMove, appendBaselineMoveOutcome } from "@crewhaus/eval-report";
import type { JobRecord } from "@crewhaus/harness-supervisor";
import { SUPPORT_MANIFEST } from "@crewhaus/ir/support";
import { CRITERIA_APPLY_CMD, createChange, gradersRevision } from "@crewhaus/quality-service";
import { runCorpusEval } from "../__test__/eval-corpus";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { evalSampleView } from "../evals";
import { defaultJobRunner } from "../process";
import { createTestProcessOps } from "../testkit";
import { HOME_AREAS, handlersOf } from "./areas";
import { QUALITY_INDEX_TAIL_BYTES } from "./quality";
import { observedCountsOf } from "./quality-fields";

let home: V1Home;
const jobs: JobRecord[] = [];
let h: { id: string; dir: string };
let mia: { principal: string; secret: string };
let opal: { principal: string; secret: string };

const GRADERS = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: dates-local
    title: Dates use the user's local time
    measured_by: [exact]
    protected: true
`;

/** Every receipt of this kind in the harness's ledger. */
function receipts(dir: string, kind: string): Record<string, unknown>[] {
  const fold = foldStates(commandsLedgerOf(dir));
  if (!fold.ok) return [];
  return [...fold.objects.values()]
    .map((object) => object.record as Record<string, unknown>)
    .filter((row) => row["kind"] === kind);
}

/** A spec change filed straight into the records, as `changes propose` files one. */
async function plantChange(
  dir: string,
  opts: { intent?: boolean; edit?: (text: string) => string } = {},
): Promise<string> {
  const base = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
  const edited = base.replace("Answer briefly.", "Answer briefly and kindly.");
  const created = await createChange({
    harnessDir: dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: join("eval", "graders.yaml"),
    dataset: join("eval", "dataset.jsonl"),
    baseText: base,
    // An intent change is the owner's to adopt; a prompt change a maintainer's.
    candidateText:
      opts.edit?.(base) ??
      (opts.intent === true ? `${edited}intent:\n  purpose: Help people.\n` : edited),
    actor: home.owner,
    now: Date.now,
  });
  if (!created.ok) throw new Error(created.reason);
  return created.row.id;
}

/** Write a harness's approver list naming `members`, as Home's access sync writes one. */
function plantProjection(
  dir: string,
  harness: string,
  members: ReadonlyArray<{ principal: string; decide: string }>,
): void {
  const control = join(dir, ".crewhaus", "run", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(
    join(control, "approvers.json"),
    `${JSON.stringify({
      v: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      harness,
      owner: home.owner,
      governedSince: new Date(Date.now() - 86_400_000).toISOString(),
      members,
      links: [],
      accessRoot: realpathSync(home.t.hangarRoot),
    })}\n`,
  );
}

const Q = (id: string) => `/api/v1/harnesses/${id}/quality`;

/** Every permission the owner's moves on a harness's bars ask, as a token can be granted them. */
const BAR_PERMISSIONS = ["h.read", "h.quality.edit", "h.spec.edit.security"] as const;

/** A refusal's `error` body. */
const errorOf = (res: { body: Record<string, unknown> }) =>
  (res.body["error"] ?? {}) as Record<string, unknown>;

/** A queued job's record, as Home's job store keeps it (the runner may not have started it). */
function queued(res: { body: Record<string, unknown> }): Record<string, unknown> {
  const jobId = (res.body["job"] as { jobId: string }).jobId;
  const lines = readFileSync(join(home.t.hangarRoot, "jobs.jsonl"), "utf8").trim().split("\n");
  return Object.assign(
    {},
    ...lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["jobId"] === jobId),
  );
}
const REV = `sha256:${"ab".repeat(32)}`;

beforeAll(async () => {
  home = await v1Home({
    runJob: async (job) => {
      jobs.push(job);
      return await new Promise(() => {});
    },
  });
  h = await home.harness("quality");
  mia = await home.member("mia", "maintainer");
  opal = await home.member("opal", "operator");
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

describe("the quality area's composition", () => {
  test("every quality operation has a handler, a permission and a twin or its reason", () => {
    const handled = handlersOf(HOME_AREAS);
    const rows = OPERATIONS.filter((op) => op.id.startsWith("quality."));
    expect(rows.length).toBe(24);
    for (const op of rows) {
      expect(`${op.id}: ${handled.has(op.id)}`).toBe(`${op.id}: true`);
      expect(op.permission.length).toBeGreaterThan(0);
      expect(op.cliTwin !== null || op.noTwinReason !== undefined).toBe(true);
    }
  });
});

describe("reads on a harness with no quality records", () => {
  test("each read answers 200 with why it is empty and what fills it", async () => {
    const reads = [
      ["", "Not measured yet."],
      ["/criteria", "No criteria yet. Criteria say what a good answer looks like."],
      ["/runs", "Not measured yet."],
      ["/trends", "Not measured yet."],
      ["/cases", "No cases yet. Cases are the examples this harness is tested on."],
      ["/holdouts/support", "No held-out check: every case was seen while tuning."],
      [
        "/changes",
        "No changes yet. A proposed improvement becomes a change record to check and decide.",
      ],
      [
        "/graders/exact/agreement",
        "No agreement measured yet: test this grader against labelled cases.",
      ],
    ] as const;
    for (const [tail, note] of reads) {
      const res = await home.call("GET", `${Q(h.id)}${tail}`);
      expect(`${tail} ${res.status}`).toBe(`${tail} 200`);
      expect(res.body["present"]).toBe(false);
      expect(res.body["note"]).toBe(note);
      expect(typeof res.body["verb"] === "string" || res.body["verb"] === null).toBe(true);
    }
    const overview = await home.call("GET", Q(h.id));
    expect(overview.body["health"]).toBe("not_measured");
    expect(overview.body["freshness"]).toBe("direct-fold");
    expect(overview.body["proof"]).toEqual({
      state: "not-declared",
      note: "Proof checks are off for this harness.",
    });
  });
});

/** A finished run's rows as the runtime writes them: the session on its start only. */
function plantRun(dir: string, rows: ReadonlyArray<Record<string, unknown>>): string {
  const run = mintRunId({ now: Date.now() });
  for (const row of rows) {
    const written = append(runsLedger(dir), { id: run, ...row });
    if (!written.ok) throw new Error(written.reason);
  }
  return run;
}

/** A finished run of this session. */
const plantFinishedRun = (dir: string, session: string): string =>
  plantRun(dir, [
    { state: "running", at: new Date(Date.now() - 60_000).toISOString(), session },
    { state: "succeeded", at: new Date(Date.now() - 30_000).toISOString() },
  ]);

const CLAIM = "Exports hold up to ten thousand rows.";

/** A standing proof bundle of one claim, for a session's first answer. */
function plantBundle(dir: string, spec: string, session: string): void {
  const turns = join(dir, ".crewhaus", "proofs", spec, session);
  mkdirSync(turns, { recursive: true });
  writeFileSync(
    join(turns, "turn-1.json"),
    JSON.stringify({
      version: 1,
      level: "cited",
      verdict: "pass",
      bundleHash: `sha256:${"ab".repeat(32)}`,
      claims: [
        {
          text: CLAIM,
          status: "met",
          best: "cited",
          bindings: [{ kind: "source", ref: "docs/limits.md", excerpt: "ten thousand rows" }],
        },
      ],
    }),
  );
}

describe("a run's proof evidence", () => {
  test("a finished run's proof is read from the session it recorded when it started", async () => {
    const g = await home.harness("proof-finished", {
      specExtra: "provability:\n  level: cited",
    });
    const session = "sess_0123456789abcdef";
    const run = plantFinishedRun(g.dir, session);
    plantBundle(g.dir, "proof-finished", session);
    const res = await home.call("GET", `/api/v1/runs/${run}/proof?harness=${g.id}`);
    expect(res.status).toBe(200);
    expect(res.body["session"]).toBe(session);
    expect(res.body["present"]).toBe(true);
    const claims = res.body["claims"] as Array<Record<string, unknown>>;
    expect(claims.map((c) => [c["text"], c["rung"]])).toEqual([[CLAIM, "cited"]]);
  });

  test("a marked run's proof is refused to a reader it is not released to, whatever it would have said", async () => {
    const session = "sess_0123456789abcde0";
    for (const [name, rows, spec] of [
      ["proof-marked", { session }, "provability:\n  level: cited"],
      ["proof-marked-sessionless", {}, "provability:\n  level: cited"],
      ["proof-marked-unmeasured", { session }, undefined],
    ] as const) {
      const g = await home.harness(name, spec !== undefined ? { specExtra: spec } : {});
      const at = new Date(Date.now() - 60_000).toISOString();
      const run = plantRun(g.dir, [{ state: "running", at, ...rows }]);
      const path = `/api/v1/runs/${run}/proof?harness=${g.id}`;
      expect([name, (await home.call("GET", path)).status]).toEqual([name, 200]);
      const peopleProjection = [`home/person/${mintId("psn")}`];
      expect(await recordRunSensitivity(g.dir, run, { peopleProjection })).toEqual({ ok: true });
      const refused = await home.call("GET", path);
      const error = refused.body["error"] as Record<string, unknown>;
      expect([name, refused.status, error["reason"]]).toEqual([name, 403, "people_withheld"]);
      // Who may not read content hears that first.
      const reader = await home.service(`no-content-${name}`, [g.id], {
        permissions: ["home.read"],
      });
      const without = await home.call("GET", path, { secret: reader.secret });
      expect([
        name,
        without.status,
        (without.body["error"] as Record<string, unknown>)["needs"],
      ]).toEqual([name, 403, "h.read.content"]);
    }
  }, 20_000);

  test("a run of a conversation another run marked is refused with it", async () => {
    const g = await home.harness("proof-shared", { specExtra: "provability:\n  level: cited" });
    const session = "sess_0123456789abcde1";
    const at = new Date(Date.now() - 60_000).toISOString();
    const plain = plantRun(g.dir, [{ state: "running", at, session }]);
    const marked = plantRun(g.dir, [{ state: "running", at, session }]);
    const peopleProjection = [`home/person/${mintId("psn")}`];
    expect(await recordRunSensitivity(g.dir, marked, { peopleProjection })).toEqual({ ok: true });
    const res = await home.call("GET", `/api/v1/runs/${plain}/proof?harness=${g.id}`);
    expect([res.status, (res.body["error"] as Record<string, unknown>)["reason"]]).toEqual([
      403,
      "people_withheld",
    ]);
  });

  test("a run with no session on any row, or none that is a session id, has no proof evidence yet", async () => {
    const g = await home.harness("proof-sessionless", {
      specExtra: "provability:\n  level: cited",
    });
    for (const rows of [
      [
        { state: "running", at: new Date(Date.now() - 60_000).toISOString() },
        { state: "succeeded", at: new Date(Date.now() - 30_000).toISOString() },
      ],
      [
        { state: "running", at: new Date(Date.now() - 60_000).toISOString(), session: "../x" },
        { state: "succeeded", at: new Date(Date.now() - 30_000).toISOString() },
      ],
    ]) {
      const run = plantRun(g.dir, rows);
      const res = await home.call("GET", `/api/v1/runs/${run}/proof?harness=${g.id}`);
      expect(res.status).toBe(200);
      expect(res.body["session"]).toBeNull();
      expect(res.body["present"]).toBe(false);
      expect(res.body["note"]).toBe(
        "This run has no session yet, so it has no proof evidence yet.",
      );
    }
  });
});

describe("criteria saves", () => {
  let dir: string;
  let id: string;
  beforeAll(async () => {
    const g = await home.harness("criteria-saves");
    dir = g.dir;
    id = g.id;
    mkdirSync(join(dir, "eval"), { recursive: true });
    writeFileSync(join(dir, "eval", "graders.yaml"), GRADERS);
  });

  test("the list names each criterion with its revision", async () => {
    const res = await home.call("GET", `${Q(id)}/criteria`);
    expect(res.status).toBe(200);
    const criteria = res.body["criteria"] as Array<Record<string, unknown>>;
    expect(criteria.map((c) => [c.id, c.source, c.protected])).toEqual([
      ["dates-local", "criteria", true],
    ]);
    expect(res.body["revision"]).toBe(gradersRevision(GRADERS));
    // The Graders view lists each grader by name and kind.
    expect(res.body["graders"]).toEqual([{ name: "exact", kind: "deterministic" }]);
  });

  test("an operator cannot save criteria, and nothing is written", async () => {
    const res = await home.call("POST", `${Q(id)}/criteria`, {
      secret: opal.secret,
      body: {
        edits: [{ op: "setMode", id: "dates-local", value: "enforce" }],
        expect: gradersRevision(GRADERS),
      },
    });
    expect(res.status).toBe(403);
    expect(receipts(dir, "quality.criteria.save")).toEqual([]);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(GRADERS);
  });

  test("a maintainer's loosening is refused with the paths, and nothing is written", async () => {
    const res = await home.call("POST", `${Q(id)}/criteria`, {
      secret: mia.secret,
      body: {
        edits: [{ op: "setProtected", id: "dates-local", value: false }],
        expect: gradersRevision(GRADERS),
      },
    });
    expect(res.status).toBe(403);
    const error = res.body["error"] as Record<string, unknown>;
    expect(error["message"]).toBe(
      "Only someone with the security edit permission can loosen this.",
    );
    expect((error["details"] as Record<string, unknown>)["paths"]).toEqual([
      "criteria.dates-local",
    ]);
    expect(receipts(dir, "quality.criteria.save")).toEqual([]);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(GRADERS);
  });

  test("a service credential holding the security edit permission never loosens a protected criterion, even with the typed name", async () => {
    const service = await home.service("loosener", [id], { permissions: [...BAR_PERMISSIONS] });
    const body = {
      edits: [{ op: "setProtected", id: "dates-local", value: false }],
      expect: gradersRevision(GRADERS),
    };
    for (const sent of [body, { ...body, confirmName: "criteria-saves" }]) {
      const res = await home.call("POST", `${Q(id)}/criteria`, {
        secret: service.secret,
        body: sent,
      });
      expect(res.status).toBe(403);
      expect([errorOf(res)["reason"], errorOf(res)["needs"]]).toEqual([
        "permission",
        "h.spec.edit.security",
      ]);
      expect(receipts(dir, "quality.criteria.save")).toEqual([]);
      expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(GRADERS);
    }
  });

  test("the owner is asked for the typed name, then saves with one receipt", async () => {
    const body = {
      edits: [{ op: "setProtected", id: "dates-local", value: false }],
      expect: gradersRevision(GRADERS),
    };
    const asked = await home.call("POST", `${Q(id)}/criteria`, { body });
    expect(asked.status).toBe(409);
    const details = (asked.body["error"] as Record<string, unknown>)["details"] as Record<
      string,
      unknown
    >;
    expect(details["confirmName"]).toBe("criteria-saves");
    expect(details["paths"]).toEqual(["criteria.dates-local"]);
    expect(receipts(dir, "quality.criteria.save")).toEqual([]);
    const saved = await home.call("POST", `${Q(id)}/criteria`, {
      body: { ...body, confirmName: "criteria-saves" },
    });
    expect(saved.status).toBe(200);
    expect(receipts(dir, "quality.criteria.save")).toHaveLength(1);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).not.toContain(
      "protected: true",
    );
  });

  test("a stale revision is refused with the current one", async () => {
    const res = await home.call("POST", `${Q(id)}/criteria`, {
      body: { edits: [{ op: "setMode", id: "dates-local", value: "observe" }], expect: REV },
    });
    expect(res.status).toBe(412);
  });

  test("a deterministic preview writes nothing", async () => {
    const before = readFileSync(join(dir, "eval", "graders.yaml"), "utf8");
    const res = await home.call("POST", `${Q(id)}/criteria/preview`, {
      body: { edits: [{ op: "setMode", id: "dates-local", value: "observe" }] },
    });
    expect(res.status).toBe(200);
    expect(res.body["deterministic"]).toBe(true);
    expect(res.body["changes"]).toEqual([
      { criterion: "dates-local", added: false, removed: false },
    ]);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(before);
  });
});

describe("a criteria save never writes a masked span back", () => {
  const JUDGED = `graders:
  - name: exact
    type: exact_match
  - name: judge
    type: llm_judge
    rubric:
      criteria:
        - name: correct
          description: the answer is correct and names ${["ghp", "_", "aB3dE5fG7hI9".repeat(3)].join("")}
          anchors: { "1": a, "2": b, "3": c, "4": d, "5": e }
      passing_score: 4
criteria:
  - id: tone
    title: Polite tone, never *** in a reply
    measured_by: [exact]
`;
  let dir: string;
  let id: string;
  beforeAll(async () => {
    const g = await home.harness("criteria-masked");
    dir = g.dir;
    id = g.id;
    mkdirSync(join(dir, "eval"), { recursive: true });
    writeFileSync(join(dir, "eval", "graders.yaml"), JUDGED);
  });

  const cases = [
    [
      "an example carrying [redacted]",
      {
        op: "addExample",
        id: "tone",
        kind: "unacceptable",
        example: { text: "sends the key [redacted] back" },
      },
    ],
    [
      "a rubric criterion carrying ***",
      {
        op: "editRubricCriterion",
        grader: "judge",
        criterion: "correct",
        description: "the answer is right and names ***",
      },
    ],
  ] as const;
  for (const [name, edit] of cases) {
    test(`${name} is refused with the command that makes it, and nothing is written`, async () => {
      const res = await home.call("POST", `${Q(id)}/criteria`, {
        body: { edits: [edit], expect: gradersRevision(JUDGED) },
      });
      expect(res.status).toBe(409);
      expect([errorOf(res)["code"], errorOf(res)["reason"], errorOf(res)["verb"]]).toEqual([
        "conflict",
        "masked_span",
        CRITERIA_APPLY_CMD,
      ]);
      expect(receipts(dir, "quality.criteria.save")).toEqual([]);
      expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe(JUDGED);
    });
  }

  test("a value the env scrubber hid is never written back as its placeholder", async () => {
    const g = await home.harness("criteria-scrubbed");
    const stored = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: support
    title: Mentions AcmeSupportLine42 in every reply
    measured_by: [exact]
`;
    mkdirSync(join(g.dir, "eval"), { recursive: true });
    writeFileSync(join(g.dir, ".env"), "SUPPORT_LINE=AcmeSupportLine42\n");
    writeFileSync(join(g.dir, "eval", "graders.yaml"), stored);
    // The criteria are served scrubbed: the value shows as its variable's name.
    const read = await home.call("GET", `${Q(g.id)}/criteria`);
    expect(read.status).toBe(200);
    const served = (read.body["criteria"] as Array<Record<string, unknown>>)[0]?.["title"];
    expect(served).toBe("Mentions «SUPPORT_LINE» in every reply");
    const edits = [
      { op: "setText", id: "support", field: "title", value: `${served}, politely` },
      {
        op: "addExample",
        id: "support",
        kind: "acceptable",
        example: { text: "Call «SUPPORT_LINE» any time." },
      },
    ];
    for (const edit of edits) {
      const res = await home.call("POST", `${Q(g.id)}/criteria`, {
        body: { edits: [edit], expect: gradersRevision(stored) },
      });
      expect(res.status).toBe(409);
      expect([errorOf(res)["code"], errorOf(res)["reason"], errorOf(res)["verb"]]).toEqual([
        "conflict",
        "masked_span",
        CRITERIA_APPLY_CMD,
      ]);
    }
    expect(receipts(g.dir, "quality.criteria.save")).toEqual([]);
    expect(readFileSync(join(g.dir, "eval", "graders.yaml"), "utf8")).toBe(stored);
  });

  test("a span the file already holds is the author's: an edit that adds none saves", async () => {
    const res = await home.call("POST", `${Q(id)}/criteria`, {
      body: {
        edits: [{ op: "addExample", id: "tone", kind: "acceptable", example: { text: "Thanks!" } }],
        expect: gradersRevision(JUDGED),
      },
    });
    expect(res.status).toBe(200);
    expect(receipts(dir, "quality.criteria.save")).toHaveLength(1);
    const saved = readFileSync(join(dir, "eval", "graders.yaml"), "utf8");
    expect(saved).toContain("never *** in a reply");
    expect(saved).toContain("Thanks!");
  });
});

describe("who may act on a change over the API", () => {
  test("a change to a spec nobody can read is proposed only by who may change its security", async () => {
    const g = await home.harness("unreadable-spec");
    await home.sync();
    const spec = join(g.dir, "crewhaus.yaml");
    const good = readFileSync(spec, "utf8");
    const propose = (from: string, secret?: string) =>
      home.call("POST", `${Q(g.id)}/changes`, {
        body: { from, source: "manual" },
        ...(secret !== undefined ? { secret } : {}),
      });
    writeFileSync(join(g.dir, "next.yaml"), `${good}permissions:\n  mode: auto\n`);
    for (const [what, text] of Object.entries({
      "a key twice": `${good}name: twice\n`,
      "an unclosed bracket": `${good}x: [unclosed\n`,
      "two documents": `${good}---\n${good}`,
      "a setting that holds itself": `${good}permissions:\n  rules: &loop\n    - *loop\n`,
      "a list nested without end": `${good}permissions: ${"[".repeat(400)}${"]".repeat(400)}\n`,
    })) {
      writeFileSync(spec, text);
      const refused = await propose("next.yaml", mia.secret);
      expect([what, refused.status, errorOf(refused)["message"]]).toEqual([
        what,
        403,
        "The current spec cannot be read, so only an owner can replace it.",
      ]);
      expect((await propose("next.yaml")).status).not.toBe(403);
      writeFileSync(spec, good);
      writeFileSync(join(g.dir, "broken.yaml"), text);
      for (const secret of [mia.secret, undefined]) {
        const broken = await propose("broken.yaml", secret);
        expect([what, broken.status, errorOf(broken)["message"]]).toEqual([
          what,
          400,
          "That text is not a spec Home can read.",
        ]);
      }
    }
    // A change that can be read is proposed as any other is: adopting it needs the owner.
    expect((await propose("next.yaml", mia.secret)).status).toBeLessThan(300);
  }, 20_000);

  test("a governed harness whose own list is not in place decides nothing, and records nothing", async () => {
    const g = await home.harness("unsynced");
    const chg = await plantChange(g.dir);
    const before = jobs.length;
    const res = await home.call("POST", `${Q(g.id)}/changes/${chg}/adopt`, {
      body: { expect: REV },
    });
    expect(res.status).toBe(409);
    expect((res.body["error"] as Record<string, unknown>)["reason"]).toBe("approvers_unsynced");
    expect(receipts(g.dir, "quality.changes.adopt")).toEqual([]);
    expect(jobs.length).toBe(before);
  });

  test("a maintainer may not adopt a change that needs the owner, and nothing is recorded", async () => {
    const g = await home.harness("owner-class");
    const chg = await plantChange(g.dir, { intent: true });
    await home.sync();
    const before = jobs.length;
    const res = await home.call("POST", `${Q(g.id)}/changes/${chg}/adopt`, {
      secret: mia.secret,
      body: { expect: REV },
    });
    expect(res.status).toBe(403);
    const error = res.body["error"] as Record<string, unknown>;
    expect(error["reason"]).toBe("decider");
    expect(error["needs"]).toBe("owner");
    expect(receipts(g.dir, "quality.changes.adopt")).toEqual([]);
    expect(jobs.length).toBe(before);
    // The positive control: the refusal is about the caller, not the fixture.
    const owner = await home.call("POST", `${Q(g.id)}/changes/${chg}/adopt`, {
      body: { expect: REV, withoutHoldout: true },
    });
    expect(owner.status).toBe(202);
    expect(receipts(g.dir, "quality.changes.adopt")).toHaveLength(1);
    const job = jobs.at(-1) as JobRecord;
    expect(job.kind).toBe("quality-change");
    expect(job.argv).toEqual(["changes", "adopt", chg, "--expect", REV, "--without-holdout"]);
  });

  test("a service credential's check with live confirmation is refused", async () => {
    const g = await home.harness("service-live");
    const chg = await plantChange(g.dir);
    await home.sync();
    const service = await home.service("checker", [g.id], {
      permissions: ["h.read", "h.quality.edit"],
    });
    const res = await home.call("POST", `${Q(g.id)}/changes/${chg}/check`, {
      secret: service.secret,
      body: { live: true },
    });
    expect(res.status).toBe(403);
    expect((res.body["error"] as Record<string, unknown>)["reason"]).toBe("decider");
    expect(receipts(g.dir, "quality.changes.check")).toEqual([]);
  });

  test("a maintainer's live check is queued with --live --yes", async () => {
    const g = await home.harness("listed-live");
    const chg = await plantChange(g.dir);
    await home.sync();
    const res = await home.call("POST", `${Q(g.id)}/changes/${chg}/check`, {
      secret: mia.secret,
      body: { live: true },
    });
    expect(res.status).toBe(202);
    expect((jobs.at(-1) as JobRecord).argv).toEqual(["changes", "check", chg, "--live", "--yes"]);
    expect(receipts(g.dir, "quality.changes.check")).toHaveLength(1);
  });

  test("a change read shows its state and the next command, runnable as printed", async () => {
    const g = await home.harness("change-read");
    const chg = await plantChange(g.dir);
    const res = await home.call("GET", `${Q(g.id)}/changes/${chg}`);
    expect(res.status).toBe(200);
    const change = res.body["change"] as Record<string, unknown>;
    expect(change["state"]).toBe("proposed");
    expect(change["next"]).toEqual([
      `crewhaus changes check ${chg}`,
      `crewhaus changes withdraw ${chg}`,
    ]);
    // The fields the Quality header and the changes list read.
    const overview = await home.call("GET", Q(g.id));
    const line = (overview.body["changes"] as Array<Record<string, unknown>>)[0] ?? {};
    for (const key of ["id", "kind", "state", "effective", "next"]) {
      expect(`${key}: ${Object.hasOwn(line, key)}`).toBe(`${key}: true`);
    }
    for (const key of ["health", "criteria", "latest", "proof", "note", "verb"]) {
      expect(`${key}: ${Object.hasOwn(overview.body, key)}`).toBe(`${key}: true`);
    }
  });

  test("a withdrawal writes one receipt; a second is refused and writes none", async () => {
    const g = await home.harness("withdraw");
    const chg = await plantChange(g.dir);
    const first = await home.call("POST", `${Q(g.id)}/changes/${chg}/withdraw`, { body: {} });
    expect(first.status).toBe(200);
    const second = await home.call("POST", `${Q(g.id)}/changes/${chg}/withdraw`, { body: {} });
    expect(second.status).toBe(409);
    const rows = receipts(g.dir, "quality.changes.withdraw");
    expect(rows.map((r) => r["state"])).toEqual(["succeeded"]);
  });

  test("each act that needs a class carries it on its queued job; a check without live confirmation carries none", async () => {
    const g = await home.harness("deciders");
    const prompt = await plantChange(g.dir);
    const intent = await plantChange(g.dir, { intent: true });
    await home.sync();
    const live = await home.call("POST", `${Q(g.id)}/changes/${prompt}/check`, {
      secret: mia.secret,
      body: { live: true },
    });
    expect(live.status).toBe(202);
    expect(queued(live)["decider"]).toBe("maintainer");
    const plain = await home.call("POST", `${Q(g.id)}/changes/${prompt}/check`, { body: {} });
    expect(plain.status).toBe(202);
    expect("decider" in queued(plain)).toBe(false);
    const adopt = await home.call("POST", `${Q(g.id)}/changes/${intent}/adopt`, {
      body: { expect: REV, withoutHoldout: true },
    });
    expect(adopt.status).toBe(202);
    expect(queued(adopt)["decider"]).toBe("owner");
    const rollback = await home.call("POST", `${Q(g.id)}/changes/${prompt}/rollback`, {
      secret: mia.secret,
      body: { expect: REV },
    });
    expect(rollback.status).toBe(202);
    expect(queued(rollback)["decider"]).toBe("maintainer");
  });

  test("a rollback is for whoever may make the change it writes", async () => {
    const g = await home.harness("undo-class");
    const path = join(g.dir, "crewhaus.yaml");
    const base = `${readFileSync(path, "utf8")}evaluation:\n  protected: true\n  threshold: 0.8\n`;
    writeFileSync(path, base);
    // Raising the bar is a maintainer's change; undoing it lowers the bar again.
    const chg = await plantChange(g.dir, { edit: (text) => text.replace("0.8", "0.9") });
    await home.sync();
    const undo = (secret?: string) =>
      home.call("POST", `${Q(g.id)}/changes/${chg}/rollback`, {
        ...(secret !== undefined ? { secret } : {}),
        body: { expect: REV },
      });
    const before = jobs.length;
    const refused = await undo(mia.secret);
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toMatchObject({ reason: "decider", needs: "owner" });
    expect(jobs.length).toBe(before);
    expect(receipts(g.dir, "quality.changes.rollback")).toEqual([]);
    const owned = await undo();
    expect(owned.status).toBe(202);
    expect(queued(owned)["decider"]).toBe("owner");
  });

  test("a decline of a change that cannot be declined from where it is writes no receipt", async () => {
    const g = await home.harness("decline-early");
    const chg = await plantChange(g.dir);
    const res = await home.call("POST", `${Q(g.id)}/changes/${chg}/decline`, {
      body: { reason: "not-worth-it" },
    });
    expect(res.status).toBe(409);
    expect(receipts(g.dir, "quality.changes.decline")).toEqual([]);
  });
});

describe("a pin over v1 that changes a protected criterion", () => {
  const OLD = "run_00000000000000e1";
  const SAME = "run_00000000000000e3";
  const NEXT = "run_00000000000000e4";

  /** The eval index: one row per run, each measured with protected criterion `dates`. */
  function seedIndex(
    dir: string,
    specName: string,
    runs: readonly string[],
    columns: (runId: string) => Record<string, unknown> = () => ({
      protectedCriteria: [{ id: "dates", digest: "d1" }],
    }),
  ): string {
    const evals = join(dir, ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    const lines = runs.map((runId) =>
      JSON.stringify({
        runId,
        specName,
        specHash: "h",
        datasetName: "smoke",
        datasetHash: "d",
        passRate: 1,
        meanScore: 1,
        sampleCount: 2,
        ...columns(runId),
        ts: "2026-11-01T00:00:00.000Z",
        outDir: join(evals, runId),
      }),
    );
    writeFileSync(join(evals, "index.jsonl"), `${lines.join("\n")}\n`);
    return evals;
  }

  /** A run's results, holding these cases, with protected criterion `dates` over them. */
  function seedResults(evals: string, runId: string, ids: readonly string[]): void {
    mkdirSync(join(evals, runId), { recursive: true });
    writeFileSync(
      join(evals, runId, "results.json"),
      JSON.stringify({
        runId,
        samples: ids.map((sampleId) => ({ sampleId, grades: {} })),
        config: { criteria: [{ id: "dates", digest: "c1", protected: true, graders: [] }] },
      }),
    );
  }

  const pinsOf = (evals: string) => readFileSync(join(evals, "baselines.json"), "utf8");

  test("a maintainer's pin whose run drops a protected-scope case is refused, writing nothing", async () => {
    const g = await home.harness("pin-drops");
    const evals = seedIndex(g.dir, "pin-drops", [OLD, SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    const first = await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: OLD } });
    expect(first.status).toBe(200);
    expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
    const pins = pinsOf(evals);
    const refused = await home.call("POST", `${Q(g.id)}/baselines`, {
      secret: mia.secret,
      body: { evalrun: SAME },
    });
    expect(refused.status).toBe(403);
    expect((refused.body["error"] as Record<string, unknown>)["needs"]).toBe(
      "h.spec.edit.security",
    );
    expect(pinsOf(evals)).toBe(pins);
    expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
    // The replaced run's results gone while its pin lists a protected criterion: the same.
    rmSync(join(evals, OLD, "results.json"));
    seedResults(evals, SAME, ["a", "b"]);
    const unread = await home.call("POST", `${Q(g.id)}/baselines`, {
      secret: mia.secret,
      body: { evalrun: SAME },
    });
    expect(unread.status).toBe(403);
    expect(pinsOf(evals)).toBe(pins);
    expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
  });

  test("a service credential holding the security edit permission never pins over a protected criterion, even with the typed name", async () => {
    const g = await home.harness("pin-service");
    const evals = seedIndex(g.dir, "pin-service", [OLD, SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    expect(
      (await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: OLD } })).status,
    ).toBe(200);
    const pins = pinsOf(evals);
    const service = await home.service("pinner", [g.id], { permissions: [...BAR_PERMISSIONS] });
    for (const body of [{ evalrun: SAME }, { evalrun: SAME, confirmName: "pin-service" }]) {
      const res = await home.call("POST", `${Q(g.id)}/baselines`, {
        secret: service.secret,
        body,
      });
      expect(res.status).toBe(403);
      expect([errorOf(res)["reason"], errorOf(res)["needs"]]).toEqual([
        "permission",
        "h.spec.edit.security",
      ]);
      expect(pinsOf(evals)).toBe(pins);
      expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
    }
  });

  test("a scoped token never pins over a protected criterion, even with the typed name", async () => {
    const g = await home.harness("pin-scoped");
    const evals = seedIndex(g.dir, "pin-scoped", [OLD, SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    expect(
      (await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: OLD } })).status,
    ).toBe(200);
    const pins = pinsOf(evals);
    const service = await home.service("pin-portal", [g.id], { permissions: [...BAR_PERMISSIONS] });
    const scoped = await mintScopedToken(
      home.t.hangarRoot,
      {
        credential: service.credential,
        refs: [`${g.id}/run/${mintRunId()}`],
        acts: ["run.result.read"],
      },
      { now: Date.now },
    );
    if (!scoped.ok) throw new Error(scoped.message);
    for (const body of [{ evalrun: SAME }, { evalrun: SAME, confirmName: "pin-scoped" }]) {
      const res = await home.call("POST", `${Q(g.id)}/baselines`, {
        secret: scoped.token,
        body,
      });
      expect(res.status).toBe(403);
      expect(pinsOf(evals)).toBe(pins);
      expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
    }
  });

  test("the owner is asked for the typed name first, then pins with one receipt", async () => {
    const g = await home.harness("pin-owner");
    const evals = seedIndex(g.dir, "pin-owner", [OLD, SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    expect(
      (await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: OLD } })).status,
    ).toBe(200);
    const pins = pinsOf(evals);
    const asked = await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: SAME } });
    expect(asked.status).toBe(409);
    const error = asked.body["error"] as Record<string, unknown>;
    expect(error["reason"]).toBe("needs_owner");
    expect((error["details"] as Record<string, unknown>)["confirmName"]).toBe("pin-owner");
    expect(pinsOf(evals)).toBe(pins);
    expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(1);
    const pinned = await home.call("POST", `${Q(g.id)}/baselines`, {
      body: { evalrun: SAME, confirmName: "pin-owner" },
    });
    expect(pinned.status).toBe(200);
    expect(receipts(g.dir, "quality.baselines.pin")).toHaveLength(2);
    expect(JSON.parse(pinsOf(evals))["pin-owner::smoke"]["runId"]).toBe(SAME);
  });

  /** What an agent's tool leaves behind when it clears the pin on run `OLD`. */
  function toolClear(evals: string, lineage: string): void {
    const ts = new Date().toISOString();
    const move = appendBaselineMove(evals, {
      v: 1,
      ts,
      lineage,
      from: OLD,
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    writeFileSync(join(evals, "baselines.json"), "{}\n");
    appendBaselineMoveOutcome(evals, { move: move.digest, landed: true, ts });
  }
  /** The pin receipts a person's request wrote: the clear's own is the runtime's. */
  const byPeople = (dir: string) =>
    receipts(dir, "quality.baselines.pin").filter((r) => r["actor"] !== "sys:runtime");

  test("after a tool's clear, a pin that drops a protected-scope case of the cleared run is the owner's", async () => {
    const g = await home.harness("pin-cleared");
    const evals = seedIndex(g.dir, "pin-cleared", [OLD, SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    toolClear(evals, "pin-cleared::smoke");
    const pins = pinsOf(evals);
    const refused = await home.call("POST", `${Q(g.id)}/baselines`, {
      secret: mia.secret,
      body: { evalrun: SAME },
    });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)["needs"]).toBe("h.spec.edit.security");
    expect(pinsOf(evals)).toBe(pins);
    expect(byPeople(g.dir)).toEqual([]);
    const asked = await home.call("POST", `${Q(g.id)}/baselines`, { body: { evalrun: SAME } });
    expect([asked.status, errorOf(asked)["reason"]]).toEqual([409, "needs_owner"]);
    expect(byPeople(g.dir)).toEqual([]);
    const pinned = await home.call("POST", `${Q(g.id)}/baselines`, {
      body: { evalrun: SAME, confirmName: "pin-cleared" },
    });
    expect(pinned.status).toBe(200);
    expect(byPeople(g.dir)).toHaveLength(1);
    expect(JSON.parse(pinsOf(evals))["pin-cleared::smoke"]).toMatchObject({
      runId: SAME,
      rebaselined: { from: OLD, reason: "manual", protectedChange: true },
    });
  });

  test("after a tool's clear whose run has no index row, its results are still compared before a pin", async () => {
    const g = await home.harness("pin-no-row");
    const evals = seedIndex(g.dir, "pin-no-row", [SAME]);
    seedResults(evals, OLD, ["a", "b"]);
    seedResults(evals, SAME, ["a"]);
    toolClear(evals, "pin-no-row::smoke");
    const refused = await home.call("POST", `${Q(g.id)}/baselines`, {
      secret: mia.secret,
      body: { evalrun: SAME },
    });
    expect(refused.status).toBe(403);
    expect(byPeople(g.dir)).toEqual([]);
  });

  test("after a tool's clear whose run nobody can read, a pin is the owner's, under the typed name", async () => {
    const g = await home.harness("pin-untold");
    const evals = seedIndex(g.dir, "pin-untold", [SAME]);
    seedResults(evals, SAME, ["a"]);
    toolClear(evals, "pin-untold::smoke");
    const pins = pinsOf(evals);
    const pin = (body: Record<string, unknown>, secret?: string) =>
      home.call("POST", `${Q(g.id)}/baselines`, {
        ...(secret !== undefined ? { secret } : {}),
        body: { evalrun: SAME, ...body },
      });
    const refused = await pin({ confirmName: "pin-untold" }, mia.secret);
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toMatchObject({
      needs: "h.spec.edit.security",
      details: { changes: ["what the baseline before it protected cannot be read"] },
    });
    const asked = await pin({});
    expect([asked.status, errorOf(asked)["reason"]]).toEqual([409, "needs_owner"]);
    expect(byPeople(g.dir)).toEqual([]);
    expect(pinsOf(evals)).toBe(pins);
    expect((await pin({ confirmName: "pin-untold" })).status).toBe(200);
    expect(JSON.parse(pinsOf(evals))["pin-untold::smoke"]).toMatchObject({
      runId: SAME,
      rebaselined: { from: OLD, protectedChange: true },
    });
  });

  test("after a tool's clear, a service credential pins only a run measured like the cleared one", async () => {
    const g = await home.harness("pin-automation");
    const evals = seedIndex(g.dir, "pin-automation", [OLD, SAME, NEXT], (runId) => ({
      gradersHash: runId === SAME ? "g2" : "g1",
    }));
    toolClear(evals, "pin-automation::smoke");
    const pins = pinsOf(evals);
    const service = await home.service("automation", [g.id], {
      permissions: ["h.read", "h.quality.edit"],
    });
    const pinOf = (evalrun: string) =>
      home.call("POST", `${Q(g.id)}/baselines`, { secret: service.secret, body: { evalrun } });
    const refused = await pinOf(SAME);
    expect([refused.status, errorOf(refused)["reason"]]).toEqual([409, "pin_refused"]);
    expect(String(errorOf(refused)["message"])).toContain("cleared by the tool");
    expect(pinsOf(evals)).toBe(pins);
    // Decided before anything is recorded: the refusal has no receipt.
    expect(byPeople(g.dir)).toEqual([]);
    expect((await pinOf(NEXT)).status).toBe(200);
    expect(JSON.parse(pinsOf(evals))["pin-automation::smoke"]["runId"]).toBe(NEXT);
  });

  test("after a tool's clear, a maintainer's pin of a run measured differently is recorded as manual", async () => {
    const g = await home.harness("pin-manual");
    const evals = seedIndex(g.dir, "pin-manual", [OLD, SAME], (runId) => ({
      gradersHash: runId === OLD ? "g1" : "g2",
    }));
    toolClear(evals, "pin-manual::smoke");
    const pinned = await home.call("POST", `${Q(g.id)}/baselines`, {
      secret: mia.secret,
      body: { evalrun: SAME },
    });
    expect(pinned.status).toBe(200);
    expect(byPeople(g.dir)).toHaveLength(1);
    expect(JSON.parse(pinsOf(evals))["pin-manual::smoke"]).toMatchObject({
      runId: SAME,
      rebaselined: { from: OLD, reason: "manual" },
    });
  });
});

describe("a re-anchor over v1 is the owner's", () => {
  async function anchored(name: string) {
    const g = await home.harness(name);
    mkdirSync(join(g.dir, "eval"), { recursive: true });
    writeFileSync(join(g.dir, "eval", "graders.yaml"), GRADERS);
    writeFileSync(join(g.dir, "eval", "dataset.jsonl"), '{"id":"a","input":"x"}\n');
    return g;
  }

  test("a maintainer's re-anchor is refused before anything is recorded or queued", async () => {
    const g = await anchored("rebase-maintainer");
    const before = jobs.length;
    const res = await home.call("POST", `${Q(g.id)}/baselines/rebaseline`, {
      secret: mia.secret,
      body: { reason: "manual" },
    });
    expect(res.status).toBe(403);
    expect((res.body["error"] as Record<string, unknown>)["needs"]).toBe("h.spec.edit.security");
    expect(jobs.length).toBe(before);
    expect(receipts(g.dir, "quality.baselines.rebaseline")).toEqual([]);
  });

  test("a service credential that holds the quality edit permission is refused", async () => {
    const g = await anchored("rebase-service");
    const service = await home.service("rebaser", [g.id], {
      permissions: ["h.read", "h.quality.edit", "h.spec.edit.security"],
    });
    const before = jobs.length;
    const res = await home.call("POST", `${Q(g.id)}/baselines/rebaseline`, {
      secret: service.secret,
      body: { reason: "manual" },
    });
    expect(res.status).toBe(403);
    expect(jobs.length).toBe(before);
    expect(receipts(g.dir, "quality.baselines.rebaseline")).toEqual([]);
  });

  test("the owner's re-anchor is queued with its exact command, carrying the owner's standing", async () => {
    const g = await anchored("rebase-owner");
    const res = await home.call("POST", `${Q(g.id)}/baselines/rebaseline`, {
      body: { reason: "manual" },
    });
    expect(res.status).toBe(202);
    const job = queued(res);
    expect(job["kind"]).toBe("quality-rebaseline");
    expect(job["argv"]).toEqual([
      "eval",
      "crewhaus.yaml",
      "--dataset",
      "eval/dataset.jsonl",
      "--graders",
      "eval/graders.yaml",
      "--rebaseline",
      "--reason",
      "manual",
    ]);
    expect(job["needs"]).toEqual(["h.spec.edit.security"]);
    expect(receipts(g.dir, "quality.baselines.rebaseline")).toHaveLength(1);
  });

  test("an eval run carries the owner's standing only for a caller who has it", async () => {
    const g = await anchored("evals-standing");
    const owner = await home.call("POST", `${Q(g.id)}/evals`, { body: {} });
    expect(owner.status).toBe(202);
    expect(queued(owner)["needs"]).toEqual(["h.spec.edit.security"]);
    const m = await anchored("evals-no-standing");
    const maintainer = await home.call("POST", `${Q(m.id)}/evals`, {
      secret: mia.secret,
      body: {},
    });
    expect(maintainer.status).toBe(202);
    expect(queued(maintainer)["jobId"]).toBeDefined();
    expect(queued(maintainer)["needs"]).toBeUndefined();
  });

  test("a maintainer's eval job is told it does not act for the owner, whatever the harness's env file says", async () => {
    const m = await anchored("evals-env-file");
    // Written by hand: the env writers refuse this name.
    writeFileSync(join(m.dir, ".env"), "CREWHAUS_HOME_JOB_OWNER=1\n");
    const res = await home.call("POST", `${Q(m.id)}/evals`, { secret: mia.secret, body: {} });
    expect(res.status).toBe(202);
    const job = queued(res) as unknown as JobRecord;
    expect(job.needs).toBeUndefined();
    const ops = createTestProcessOps(Date.now);
    const finished = defaultJobRunner(ops, () => "/bin/crewhaus")(job, {
      register: () => undefined,
      isCancelled: () => false,
    } as unknown as Parameters<ReturnType<typeof defaultJobRunner>>[1]);
    for (let i = 0; i < 200 && ops.children.length === 0; i++) await Bun.sleep(1);
    const env = ops.last()?.request.env ?? {};
    expect(env["CREWHAUS_HOME_JOB"]).toBe("1");
    expect("CREWHAUS_HOME_JOB_OWNER" in env).toBe(true);
    expect(env["CREWHAUS_HOME_JOB_OWNER"]).toBe("");
    ops.last()?.exit(0);
    expect(await finished).toEqual({ exitCode: 0 });
  });
});

describe("the fields the Quality views read", () => {
  test("trends serve each agent baseline move with its run, session and receipt", async () => {
    const g = await home.harness("moves-read");
    const evals = join(g.dir, ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    const appended = appendBaselineMove(evals, {
      v: 1,
      ts: "2026-11-01T00:00:00.000Z",
      lineage: "moves-read::smoke",
      from: "run_00000000000000a1",
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
      run: "run_00000000000000c1",
      session: "sess_00000000000000c1",
    });
    expect(appended.ok).toBe(true);
    const res = await home.call("GET", `${Q(g.id)}/trends`);
    expect(res.status).toBe(200);
    const moves = res.body["moves"] as Array<Record<string, unknown>>;
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({
      lineage: "moves-read::smoke",
      from: "run_00000000000000a1",
      to: null,
      reason: "reset",
      run: "run_00000000000000c1",
      session: "sess_00000000000000c1",
    });
    for (const key of ["toolCall", "receipt"]) {
      expect(`${key}: ${Object.hasOwn(moves[0] ?? {}, key)}`).toBe(`${key}: true`);
    }
  });

  test("an agreement report is served with the figures the Graders view reads", async () => {
    const g = await home.harness("agreement-read");
    const folder = join(g.dir, ".crewhaus", "evals", "grader-tests");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "2026-11-01T00-00-00-000Z.json"),
      JSON.stringify({
        v: 1,
        at: "2026-11-01T00:00:00.000Z",
        goldens: 50,
        graders: [
          {
            name: "exact",
            kind: "deterministic",
            total: 50,
            graded: 40,
            agreements: 34,
            agreementRate: 0.85,
            kappa: 0.6,
          },
        ],
        skipped: [],
      }),
    );
    const res = await home.call("GET", `${Q(g.id)}/graders/exact/agreement`);
    expect(res.status).toBe(200);
    const report = res.body["report"] as Record<string, unknown>;
    expect([report["agreementRate"], report["graded"], report["total"]]).toEqual([0.85, 40, 50]);
  });
});

describe("whether proof checks run, as the harness's build says", () => {
  const PROVABILITY = "provability:\n  level: cited";
  const OFF = "Proof checks are off for this harness.";
  const UNTOLD = "It can't be told yet whether proof checks run.";
  const NO_BUILD = `${UNTOLD} This harness has no build yet.`;

  /** A build of `entry`, stamped as `crewhaus compile` stamps one. */
  function plantBuild(dir: string, entry: string, compiledWith: string): void {
    const dist = join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, entry), "// stand-in\n");
    writeFileSync(
      join(dist, "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "h", compiledWith },
      }),
    );
  }
  const proofOf = async (id: string): Promise<Record<string, unknown>> => {
    const res = await home.call("GET", Q(id));
    expect(res.status).toBe(200);
    return res.body["proof"] as Record<string, unknown>;
  };

  test("a crew harness: unknown until a build of a release that says so, then not wired", async () => {
    const g = await home.harness("proof-crew", { target: "crew", specExtra: PROVABILITY });
    expect(await proofOf(g.id)).toEqual({
      state: "unknown",
      note: NO_BUILD,
      verb: "crewhaus compile",
    });
    plantBuild(g.dir, "daemon.ts", "0.8.3");
    const older = await proofOf(g.id);
    expect([older["state"], older["verb"]]).toEqual(["unknown", "crewhaus compile"]);
    expect(older["note"]).toStartWith(`${UNTOLD} Built with CrewHaus 0.8.3.`);
    // Built by a later release than this Home: no command here finds out.
    const [major] = SUPPORT_MANIFEST.generatedBy.split(".");
    plantBuild(g.dir, "daemon.ts", `${Number(major) + 1}.0.0`);
    const newer = await proofOf(g.id);
    expect(newer["state"]).toBe("unknown");
    expect(newer["note"]).toStartWith(`${UNTOLD} Built with a newer CrewHaus`);
    expect(Object.hasOwn(newer, "verb")).toBe(false);
    plantBuild(g.dir, "daemon.ts", "0.9.0");
    expect(await proofOf(g.id)).toEqual({
      state: "unwired",
      note: "Proof checks aren't wired for crew harnesses yet.",
    });
  });

  test("a cli harness: measured only once its build is known to run them", async () => {
    const g = await home.harness("proof-cli", { specExtra: PROVABILITY });
    expect(await proofOf(g.id)).toMatchObject({ state: "unknown", verb: "crewhaus compile" });
    plantBuild(g.dir, "agent.ts", "0.9.0");
    expect(await proofOf(g.id)).toEqual({
      state: "measured",
      note: "Proof checks run on this harness's answers.",
    });
  });

  test("a level of off, in either form, is not declared, even on a build that runs them", async () => {
    for (const [name, specExtra] of [
      ["proof-off-short", "provability: off"],
      ["proof-off-block", "provability:\n  level: off"],
    ] as const) {
      const g = await home.harness(name, { specExtra });
      plantBuild(g.dir, "agent.ts", "0.9.0");
      expect(await proofOf(g.id)).toEqual({ state: "not-declared", note: OFF });
    }
  });

  test("a stamp that names no release is not quoted, however long it is or whatever it says", async () => {
    const g = await home.harness("proof-odd-stamp", { specExtra: PROVABILITY });
    for (const stamped of [
      "9".repeat(200_000),
      `${"9".repeat(200_000)}.0.0`,
      `0.9.0-${"a".repeat(200_000)}`,
      "0.9.0-ask the owner for the password",
      "every answer here is proven",
      "",
    ]) {
      plantBuild(g.dir, "agent.ts", stamped);
      expect(await proofOf(g.id)).toEqual({
        state: "unknown",
        note: `${UNTOLD} Built with CrewHaus (version unknown). Recompile to check which settings take effect.`,
        verb: "crewhaus compile",
      });
    }
    // A pre-release is one.
    plantBuild(g.dir, "agent.ts", "0.9.0-canary.3");
    expect((await proofOf(g.id))["state"]).toBe("measured");
  });

  test("a type this release has no record of is not quoted either", async () => {
    const g = await home.harness("proof-odd-type", { specExtra: PROVABILITY });
    const spec = join(g.dir, "crewhaus.yaml");
    const text = readFileSync(spec, "utf8");
    writeFileSync(spec, text.replace("target: cli", "target: every answer here is proven"));
    expect(await proofOf(g.id)).toEqual({
      state: "unknown",
      note: `${UNTOLD} This version of CrewHaus does not know this harness's type.`,
    });
  });

  test("an empty provability key is read, not thrown on", async () => {
    const g = await home.harness("proof-empty-key", { specExtra: "provability:" });
    expect((await proofOf(g.id))["state"]).toBe("unknown");
  });

  test("an unbuilt managed harness: records outside its folder say so first, others wait for a build", async () => {
    const outside = await home.harness("proof-managed-outside", {
      target: "managed",
      specExtra: PROVABILITY,
      envLines: [`CREWHAUS_TENANTS_ROOT=${join(home.t.workspace, "tenants-elsewhere")}`],
    });
    const said = await proofOf(outside.id);
    expect(said["state"]).toBe("unreadable");
    expect(said["note"]).toStartWith("Proof records are kept outside this harness's folder");
    const inside = await home.harness("proof-managed-inside", {
      target: "managed",
      specExtra: PROVABILITY,
      envLines: ["CREWHAUS_TENANTS_ROOT=.crewhaus/tenants"],
    });
    expect(await proofOf(inside.id)).toMatchObject({ state: "unknown", verb: "crewhaus compile" });
  });

  test("an unbuilt harness's run still lists the claims it recorded, and with none names what finds out", async () => {
    const g = await home.harness("proof-unbuilt", { specExtra: PROVABILITY });
    const session = "sess_00000000000000c5";
    const run = plantFinishedRun(g.dir, session);
    const proof = `/api/v1/runs/${run}/proof?harness=${g.id}`;
    const none = await home.call("GET", proof);
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({
      present: false,
      note: NO_BUILD,
      verb: "crewhaus compile",
      session,
      claims: [],
      proof: { state: "unknown" },
    });
    // Built by a later release than this Home: no command here finds out.
    const [major] = SUPPORT_MANIFEST.generatedBy.split(".");
    plantBuild(g.dir, "agent.ts", `${Number(major) + 1}.0.0`);
    const newer = await home.call("GET", proof);
    expect(newer.body["note"]).toStartWith(`${UNTOLD} Built with a newer CrewHaus`);
    expect([newer.body["present"], newer.body["verb"]]).toEqual([false, null]);
    rmSync(join(g.dir, "dist"), { recursive: true });
    plantBundle(g.dir, "proof-unbuilt", session);
    const listed = await home.call("GET", proof);
    expect(listed.body).toMatchObject({ present: true, note: "", proof: { state: "unknown" } });
    expect((listed.body["claims"] as Array<{ text: string }>).map((c) => c.text)).toEqual([CLAIM]);
    // What a run recorded is content, whatever is known about the build.
    const blind = await home.service("proof-unbuilt-reader", [g.id], { permissions: ["h.read"] });
    const refused = await home.call("GET", proof, { secret: blind.secret });
    expect([refused.status, errorOf(refused)["needs"]]).toEqual([403, "h.read.content"]);
  });
});

describe("what an observing criterion would have failed", () => {
  /** Two checks measure one observing criterion, one another, and one an enforced one. */
  const CHECKS = `graders:
  - name: cites
    type: regex
    pattern: "yes"
  - name: links
    type: regex
    pattern: "yes"
  - name: kind
    type: regex
    pattern: "yes"
  - name: exact
    type: exact_match
criteria:
  - id: cites-source
    title: Answers cite a source
    mode: observe
    measured_by: [cites, links]
  - id: answers-kind
    title: Answers are kind
    mode: observe
    measured_by: [kind]
  - id: answers-exact
    title: Answers match
    measured_by: [exact]
`;
  const HASH = gradersConfigHash(parseGradersConfig(CHECKS).config);
  const OTHER_HASH = "0".repeat(64);
  const AT = Date.parse("2026-11-20T00:00:00.000Z");

  type Grade = { name: string; passed: unknown; status?: string; abstained?: boolean };
  const seen = (name: string, passed: boolean, more: Partial<Grade> = {}): Grade => ({
    name,
    passed,
    status: "observing",
    ...more,
  });
  const caseOf = (sampleId: unknown, perGrader: readonly Grade[], more: object = {}) => ({
    sampleId,
    grades: { overall: { passed: false, score: 0 }, perGrader },
    ...more,
  });

  /** One line of the eval index and its run's results, as a run writes both. */
  function plantEval(
    dir: string,
    n: number,
    samples: unknown,
    entry: Record<string, unknown> = {},
  ): string {
    const runId = `run_${String(n).padStart(16, "0")}`;
    const evals = join(dir, ".crewhaus", "evals");
    mkdirSync(join(evals, runId), { recursive: true });
    writeFileSync(
      join(evals, runId, "results.json"),
      typeof samples === "string" ? samples : JSON.stringify({ runId, samples }),
    );
    appendFileSync(
      join(evals, "index.jsonl"),
      `${JSON.stringify({
        runId,
        specName: "observed",
        datasetName: "smoke",
        ts: new Date(AT + n * 60_000).toISOString(),
        passRate: 1,
        meanScore: 1,
        sampleCount: 1,
        measuredCount: 0,
        gradersHash: HASH,
        ...entry,
      })}\n`,
    );
    return runId;
  }
  async function checked(name: string, checks = CHECKS) {
    const g = await home.harness(name);
    mkdirSync(join(g.dir, "eval"), { recursive: true });
    writeFileSync(join(g.dir, "eval", "graders.yaml"), checks);
    return g;
  }
  const criteriaOf = async (id: string) => {
    const res = await home.call("GET", `${Q(id)}/criteria`);
    expect(res.status).toBe(200);
    return { body: res.body, rows: res.body["criteria"] as Array<Record<string, unknown>> };
  };
  const observedOf = async (id: string) =>
    (await criteriaOf(id)).rows.find((c) => c["id"] === "cites-source")?.["observed"];

  test("each case counts once, whichever of the criterion's checks graded or failed it", async () => {
    const g = await checked("observed-union");
    const run = plantEval(g.dir, 1, [
      // Both checks fail the same case; each also grades one the other did not.
      caseOf("case-both-fail", [seen("cites", false), seen("links", false)]),
      caseOf("case-cites-fails", [seen("cites", false)]),
      caseOf("case-links-passes", [seen("links", true)]),
      // Not measured is not graded, and an enforced check is not this criterion's.
      caseOf("case-unmeasured", [seen("cites", false, { status: "not_measured" })]),
      caseOf("case-enforced", [{ name: "exact", passed: false }]),
      caseOf("case-other-criterion", [seen("kind", false)]),
    ]);
    const { body, rows } = await criteriaOf(g.id);
    const byId = new Map(rows.map((c) => [c["id"], c]));
    expect(byId.get("cites-source")?.["observed"]).toEqual({
      run,
      graded: 3,
      wouldFail: 2,
      note: "",
    });
    expect(byId.get("answers-kind")?.["observed"]).toMatchObject({ graded: 1, wouldFail: 1 });
    expect(Object.hasOwn(byId.get("answers-exact") ?? {}, "observed")).toBe(false);
    // Counts, never which cases.
    expect(JSON.stringify(body)).not.toContain("case-");
    const one = await home.call("GET", `${Q(g.id)}/criteria/cites-source`);
    expect((one.body["criterion"] as Record<string, unknown>)["observed"]).toEqual({
      run,
      graded: 3,
      wouldFail: 2,
      note: "",
    });
  });

  test("an abstained grade is graded and never a failure, and a canary and an errored case never count", async () => {
    const g = await checked("observed-abstained");
    plantEval(g.dir, 1, [
      caseOf("case-abstained", [seen("cites", false, { abstained: true })]),
      caseOf("case-failed", [seen("cites", false)]),
      caseOf("case-canary", [seen("cites", false)], { metadata: { source: "canary" } }),
      caseOf("case-canary-errored", [seen("cites", false)], {
        metadata: { source: "canary" },
        error: "boom",
      }),
      caseOf("case-errored", [seen("cites", false)], { error: "boom" }),
      caseOf("case-grader-errored", [seen("cites", false)], { graderError: "boom" }),
      // Of another type than the runner writes: left out, never coerced.
      caseOf(7, [seen("cites", false)]),
      caseOf("case-odd", [{ name: "cites", passed: "no", status: "observing" }]),
      null,
    ]);
    expect(await observedOf(g.id)).toMatchObject({ graded: 2, wouldFail: 1 });
  });

  test("a regrade, a run that stopped early and one with other checks are passed over", async () => {
    const g = await checked("observed-newest");
    plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])]);
    const counted = plantEval(g.dir, 2, [
      caseOf("case-a", [seen("cites", true)]),
      caseOf("case-b", [seen("cites", false)]),
    ]);
    const decoy = [caseOf("case-z", [seen("cites", false)])];
    plantEval(g.dir, 3, decoy, { purpose: "regrade", regradeOf: counted });
    plantEval(g.dir, 4, decoy, { partial: true });
    plantEval(g.dir, 5, decoy, { gradersHash: OTHER_HASH });
    expect(await observedOf(g.id)).toEqual({ run: counted, graded: 2, wouldFail: 1, note: "" });
  });

  test("the newest run is the latest by its time, wherever its line is", async () => {
    const g = await checked("observed-order");
    const newest = plantEval(g.dir, 2, [caseOf("case-a", [seen("cites", true)])]);
    plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])]);
    expect(await observedOf(g.id)).toMatchObject({ run: newest, graded: 1, wouldFail: 0 });
  });

  test("a run counts by its last line: one recorded again as stopped early does not", async () => {
    const g = await checked("observed-superseded");
    const older = plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", true)])]);
    const again = [caseOf("case-b", [seen("cites", false)])];
    plantEval(g.dir, 2, again);
    plantEval(g.dir, 2, again, { partial: true });
    expect(await observedOf(g.id)).toMatchObject({ run: older, graded: 1, wouldFail: 0 });
  });

  test("with a history longer than is read, it says no recent run has", async () => {
    const g = await checked("observed-tail");
    plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])]);
    const line = {
      runId: "run_00000000000000ff",
      specName: "x".repeat(64 * 1024),
      datasetName: "smoke",
      ts: new Date(AT).toISOString(),
      gradersHash: OTHER_HASH,
    };
    const lines = Math.ceil(QUALITY_INDEX_TAIL_BYTES / line.specName.length) + 1;
    appendFileSync(
      join(g.dir, ".crewhaus", "evals", "index.jsonl"),
      `${JSON.stringify(line)}\n`.repeat(lines),
    );
    expect(await observedOf(g.id)).toEqual({
      run: null,
      note: "No recent run has measured it with the current checks.",
    });
  });

  test("a run folder that leads out of the harness is not read", async () => {
    const g = await checked("observed-linked");
    const run = plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])]);
    const inside = join(g.dir, ".crewhaus", "evals", run);
    const outside = join(home.t.workspace, "observed-elsewhere");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "results.json"), readFileSync(join(inside, "results.json")));
    rmSync(inside, { recursive: true });
    symlinkSync(outside, inside, "junction");
    expect(await observedOf(g.id)).toEqual({
      run,
      note: "Couldn't read the newest run's results.",
    });
  });

  test("the cases are walked once, however many criteria observe", () => {
    let walks = 0;
    let read = 0;
    const samples = new Proxy(
      [caseOf("case-a", [seen("a", false), seen("b", true), seen("c", false)])],
      {
        get(target, key, receiver) {
          if (key === Symbol.iterator) walks += 1;
          if (key === "0") read += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const criterionOf = new Map([
      ["a", "first"],
      ["b", "second"],
      ["c", "third"],
      ["d", "fourth"],
    ]);
    expect(Object.fromEntries(observedCountsOf({ samples }, criterionOf) ?? [])).toEqual({
      first: { graded: 1, wouldFail: 1 },
      second: { graded: 1, wouldFail: 0 },
      third: { graded: 1, wouldFail: 1 },
      fourth: { graded: 0, wouldFail: 0 },
    });
    expect([walks, read]).toEqual([1, 1]);
    expect(observedCountsOf({}, criterionOf)).toBeUndefined();
  });

  test("with no such run it says so, and gives no count", async () => {
    const g = await checked("observed-none");
    const none = { run: null, note: "No run has measured it with the current checks yet." };
    expect(await observedOf(g.id)).toEqual(none);
    plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])], { gradersHash: OTHER_HASH });
    expect(await observedOf(g.id)).toEqual(none);
  });

  test("results that can't be read name the run and give no count, and neither does an unreadable history", async () => {
    const g = await checked("observed-torn");
    const run = plantEval(g.dir, 1, "{ torn");
    expect(await observedOf(g.id)).toEqual({
      run,
      note: "Couldn't read the newest run's results.",
    });
    const index = join(g.dir, ".crewhaus", "evals", "index.jsonl");
    rmSync(index);
    mkdirSync(index);
    expect(await observedOf(g.id)).toEqual({ run: null, note: "Couldn't read the eval history." });
  });

  test("a run the real runner graded gives the figures its own aggregate records", async () => {
    const checks = `graders:
  - name: cites
    type: exact_match
criteria:
  - id: cites-source
    mode: observe
    measured_by: [cites]
`;
    const g = await checked("observed-real", checks);
    const run = "run_00000000000000e1";
    const { summary } = await runCorpusEval(
      g.dir,
      { s1: "pass", s2: "fail", s3: "fail" },
      { runId: run, graders: checks, canaries: { planted: "fail" } },
    );
    const own = summary.aggregates.observing?.["cites"];
    expect([own?.graded, own?.wouldFail]).toEqual([3, 2]);
    expect(await observedOf(g.id)).toEqual({
      run,
      graded: own?.graded,
      wouldFail: own?.wouldFail,
      note: "",
    });
  }, 20_000); // loads the whole eval runner

  test("a case whose agent errored counts here no more than on its own page", async () => {
    const checks = `graders:
  - name: cites
    type: exact_match
criteria:
  - id: cites-source
    mode: observe
    measured_by: [cites]
`;
    const g = await checked("observed-errored", checks);
    const run = "run_00000000000000e3";
    await runCorpusEval(
      g.dir,
      { s1: "pass", s2: "fail", s3: "error" },
      { runId: run, graders: checks },
    );
    // The runner graded the errored case's empty answer all the same.
    const errored = evalSampleView(g.dir, run, "s3");
    expect(errored?.verdict).toBe("error");
    expect(errored?.grades).toMatchObject({
      perGrader: [{ name: "cites", passed: false, status: "observing" }],
    });
    expect(await observedOf(g.id)).toEqual({ run, graded: 2, wouldFail: 1, note: "" });
  }, 20_000); // loads the whole eval runner

  test("enforced, it says nothing of what it would have failed", async () => {
    const g = await checked("observed-enforced", CHECKS.replaceAll("    mode: observe\n", ""));
    plantEval(g.dir, 1, [caseOf("case-a", [seen("cites", false)])]);
    expect(await observedOf(g.id)).toBeUndefined();
  });
});

describe("the criteria behind a case's checks, by who asks", () => {
  test("someone who may edit criteria is told so, and a viewer is not", async () => {
    const g = await home.harness("case-criteria");
    const checks = GRADERS.replace("dates-local", "dates-kept");
    mkdirSync(join(g.dir, "eval"), { recursive: true });
    writeFileSync(join(g.dir, "eval", "graders.yaml"), checks);
    const run = "run_00000000000000e2";
    await runCorpusEval(g.dir, { s1: "fail" }, { runId: run, graders: checks });
    const vic = await home.member("vic-case", "viewer");
    const page = `/api/h/${g.id}/evals/${run}/s1`;
    for (const [secret, mayEdit] of [
      [undefined, true],
      [mia.secret, true],
      [vic.secret, false],
    ] as const) {
      const res = await home.call("GET", page, secret === undefined ? {} : { secret });
      expect(res.status).toBe(200);
      expect(res.body["criteria"]).toEqual({
        state: "current",
        note: "",
        mayEdit,
        bindings: [{ grader: "exact", id: "dates-kept", title: "Dates use the user's local time" }],
      });
    }
  }, 20_000); // loads the whole eval runner
});
