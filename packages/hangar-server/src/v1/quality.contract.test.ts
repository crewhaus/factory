/**
 * The quality area over Home's versioned API: every read's shape on an empty harness and
 * on one with records, who may act on a change record, criteria saves that loosen a
 * protected criterion, pins and re-anchors that are the owner's, and one receipt per
 * accepted write, none for a refusal decided before it acts. Jobs are
 * caught by a runner that runs nothing, so the argv a job would run is asserted exactly.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintScopedToken } from "@crewhaus/access-control";
import { OPERATIONS, mintRunId } from "@crewhaus/control-contract";
import { append, foldStates, runsLedger } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { appendBaselineMove, appendBaselineMoveOutcome } from "@crewhaus/eval-report";
import type { JobRecord } from "@crewhaus/harness-supervisor";
import { CRITERIA_APPLY_CMD, createChange, gradersRevision } from "@crewhaus/quality-service";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { defaultJobRunner } from "../process";
import { createTestProcessOps } from "../testkit";
import { HOME_AREAS, handlersOf } from "./areas";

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
async function plantChange(dir: string, opts: { intent?: boolean } = {}): Promise<string> {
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
    candidateText: opts.intent === true ? `${edited}intent:\n  purpose: Help people.\n` : edited,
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

describe("a run's proof evidence", () => {
  /** A finished run's rows as the runtime writes them: the session on its start only. */
  function plantRun(dir: string, rows: ReadonlyArray<Record<string, unknown>>): string {
    const run = mintRunId({ now: Date.now() });
    for (const row of rows) {
      const written = append(runsLedger(dir), { id: run, ...row });
      if (!written.ok) throw new Error(written.reason);
    }
    return run;
  }
  const CLAIM = "Exports hold up to ten thousand rows.";

  test("a finished run's proof is read from the session it recorded when it started", async () => {
    const g = await home.harness("proof-finished", {
      specExtra: "provability:\n  level: cited",
    });
    const session = "sess_0123456789abcdef";
    const run = plantRun(g.dir, [
      { state: "running", at: new Date(Date.now() - 60_000).toISOString(), session },
      { state: "succeeded", at: new Date(Date.now() - 30_000).toISOString() },
    ]);
    const turns = join(g.dir, ".crewhaus", "proofs", "proof-finished", session);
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
    const res = await home.call("GET", `/api/v1/runs/${run}/proof?harness=${g.id}`);
    expect(res.status).toBe(200);
    expect(res.body["session"]).toBe(session);
    expect(res.body["present"]).toBe(true);
    const claims = res.body["claims"] as Array<Record<string, unknown>>;
    expect(claims.map((c) => [c["text"], c["rung"]])).toEqual([[CLAIM, "cited"]]);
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
          description: the answer is correct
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
        description: "the answer is correct and names ***",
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
