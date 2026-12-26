/**
 * Quality's views: the header answers "how do we know it is good?" in every state
 * (empty, populated, error), every status chip carries a word, a regressed change names
 * its run, a holdout verdict says what was checked, a refused loosening says who may make
 * it and with which paths, a confirmable one asks for the typed name, a proof claim
 * carries its rung's limitation, and a trend has a table with its breaks and hollow runs.
 * The models are pure, so these tests read them with no DOM; what a view draws from them,
 * and where it puts focus, is read from just enough of one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  criterionEditor,
  draftEdits,
  renderCriteria,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/quality-criteria.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { agreementWords } from "../assets/js/views/quality-graders.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderQualityIndex } from "../assets/js/views/quality-index.js";
import {
  CHANGE_WORDS,
  HEALTH_WORDS,
  QUALITY_COPY,
  RUNG_WORDS,
  badgeModel,
  changeRowModel,
  claimModel,
  costWords,
  criterionModel,
  holdoutWords,
  moveWords,
  overviewModel,
  saveRefusalModel,
  trendRows,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/quality-models.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderProof } from "../assets/js/views/quality-proof.js";

const VIEWS = join(import.meta.dir, "..", "assets", "js", "views");
const CHG = "chg_01m76e6f05hp514w9j4v3qymka";
const RUN = "run_00000000000000f5";

const OVERVIEW = {
  present: true,
  note: "",
  verb: null,
  harness: "hrn_0123456789abcdef",
  health: "regressed",
  criteria: { total: 5, protected: 2, observing: 1 },
  latest: [
    {
      runId: RUN,
      ts: "2026-11-30T00:00:00Z",
      dataset: "cases",
      passed: 42,
      failed: 2,
      notMeasured: 1,
      total: 45,
    },
  ],
  changes: [
    {
      id: CHG,
      kind: "spec",
      source: "optimize",
      state: "monitoring",
      effective: `regressed (run ${RUN})`,
      at: "2026-11-30T00:00:00Z",
      regressedRun: RUN,
      holdout: "absent",
      next: [`crewhaus changes rollback ${CHG} --expect sha256:${"e".repeat(64)}`],
    },
  ],
  proof: { state: "not-declared", note: QUALITY_COPY.proofOff },
  freshness: "direct-fold",
  asOf: "2026-11-30T00:00:00Z",
};

describe("the Quality header", () => {
  test("populated: criteria, the latest check in words, the health word and the changes", () => {
    const m = overviewModel(OVERVIEW);
    expect(m.state).toBe("populated");
    expect(m.criteria).toBe("5 criteria · 2 protected · 1 observing");
    expect(m.latest).toBe("42 of 45 passed · 2 failed · 1 not measured");
    expect(m.health).toEqual({ tone: "bad", word: "Regressed" });
    expect(m.proof).toBe(QUALITY_COPY.proofOff);
    expect(m.badge).toBeNull();
  });

  test("empty: not measured yet, with the command that fills it", () => {
    const m = overviewModel({
      ...OVERVIEW,
      health: "not_measured",
      latest: [],
      changes: [],
      criteria: null,
      present: false,
      note: "Not measured yet.",
      verb: "crewhaus eval crewhaus.yaml",
    });
    expect(m.state).toBe("empty");
    expect(m.criteria).toBe(QUALITY_COPY.noCriteria);
    expect(m.latest).toBe(QUALITY_COPY.notMeasured);
    expect(m.health.word).toBe("Not measured yet");
    expect(m.verb).toBe("crewhaus eval crewhaus.yaml");
  });

  test("error: says it could not read, and why", () => {
    const m = overviewModel(null, "Home could not be reached.");
    expect(m).toEqual({
      state: "error",
      words: "Couldn't read this harness's quality: Home could not be reached.",
    });
  });

  test("a stopped-early run is never shown as a score, and a stale one says so", () => {
    expect(
      overviewModel({ ...OVERVIEW, latest: [{ ...OVERVIEW.latest[0], partial: true }] }).latest,
    ).toBe(QUALITY_COPY.partial);
    expect(
      overviewModel({ ...OVERVIEW, latest: [{ ...OVERVIEW.latest[0], stale: true }] }).stale,
    ).toBe(QUALITY_COPY.stale);
  });

  test("proof checks it can't tell of yet name the command that finds out, when there is one", () => {
    const proof = { state: "unknown", note: "It can't be told yet.", verb: "crewhaus compile" };
    const m = overviewModel({ ...OVERVIEW, proof });
    expect([m.proof, m.proofVerb, m.badge]).toEqual([proof.note, "crewhaus compile", null]);
    expect(overviewModel(OVERVIEW).proofVerb).toBeNull();
  });

  test("the badge shows only where proof checks are known to run", () => {
    expect(badgeModel({ state: "measured", note: "" })).toEqual({
      tone: "info",
      word: "Proof checks on",
    });
    for (const state of ["not-declared", "unwired", "rejected", "unreadable", "unknown", "none"]) {
      expect(badgeModel({ state, note: "" })).toBeNull();
    }
  });
});

describe("every status chip carries a word", () => {
  test("health, change states and criterion chips each have a non-empty word", () => {
    for (const [tone, word] of Object.values(HEALTH_WORDS) as [string, string][]) {
      expect(`${tone}:${word.trim().length > 0}`).toBe(`${tone}:true`);
    }
    for (const [state, word] of Object.entries(CHANGE_WORDS) as [string, string][]) {
      expect(`${state}:${word.trim().length > 0}`).toBe(`${state}:true`);
      const row = changeRowModel({ id: CHG, state, kind: "spec", next: [] });
      expect(`${state}:${row.word.trim().length > 0}`).toBe(`${state}:true`);
    }
    const chips = criterionModel({
      id: "dates-local",
      title: "Dates",
      source: "in-loop",
      mode: "observe",
      protected: true,
    }).chips as [string, string][];
    expect(chips.map(([, word]) => word)).toEqual([
      "Protected",
      "Observing",
      "Checked during every run",
    ]);
  });

  test("a chip without its word is caught", () => {
    const broken = { ...CHANGE_WORDS, monitoring: "" };
    const empty = Object.entries(broken).filter(([, word]) => String(word).trim() === "");
    expect(empty.map(([state]) => state)).toEqual(["monitoring"]);
  });
});

describe("a change row", () => {
  test("a regression names its run, and its next command is the rollback, as printed", () => {
    const m = changeRowModel(OVERVIEW.changes[0]);
    expect(m.word).toBe("Regressed");
    expect(m.tone).toBe("bad");
    expect(m.regressed).toBe(`Regressed: run ${RUN}`);
    expect(m.next).toEqual(OVERVIEW.changes[0]?.next);
  });

  test("a holdout verdict says what was checked, as a chip with its word", () => {
    // quality-service's HoldoutVerdict values, as the server serves them.
    expect(holdoutWords("pass", "spec")).toEqual({ tone: "ok", word: "Held-out check passed" });
    expect(holdoutWords("fail", "spec")).toEqual({ tone: "bad", word: "Held-out check failed" });
    expect(holdoutWords("not-applicable", "graders")?.word).toBe(
      "No held-out check: not needed for a checks change",
    );
    expect(holdoutWords("not-applicable", "dataset")?.word).toBe(
      "No held-out check: not needed for a cases change",
    );
    expect(holdoutWords("absent", "spec")?.word).toBe(
      "No held-out check: every case was seen while tuning",
    );
    expect(holdoutWords(undefined, "spec")).toBeNull();
    // A failed held-out check reaches the row.
    expect(
      changeRowModel({ id: CHG, state: "checked", kind: "spec", holdout: "fail" }).holdout,
    ).toEqual({ tone: "bad", word: "Held-out check failed" });
  });

  test("each effective state reads as its own word on a chip", () => {
    const cases = [
      ["awaiting-decision", "granted, ready to adopt", "Approved, ready to adopt"],
      ["awaiting-decision", "denied", "Declined by the approver"],
      ["awaiting-decision", "decision expired", "Decision expired"],
      ["awaiting-decision", "ready to decide", "Ready to decide"],
      ["adopted", "active, not yet recorded", "Active"],
      ["adopted", "adopted, not active yet", "Adopted, not active yet"],
      ["monitoring", "watch ended", "Watch ended"],
      ["monitoring", "watching", "Active, watching"],
    ] as const;
    for (const [state, effective, word] of cases) {
      const m = changeRowModel({ id: CHG, state, effective, kind: "spec", next: [] });
      expect(`${effective}: ${m.word}`).toBe(`${effective}: ${word}`);
      expect(m.tone.length).toBeGreaterThan(0);
    }
    // No effective display: the recorded state's word.
    expect(changeRowModel({ id: CHG, state: "kept", kind: "spec" }).word).toBe("Kept");
  });

  test("the cost of checking is said in dollars, and an unpriced part as unknown, never $0", () => {
    expect(costWords({ agentUsd: 0.1, judgeUsd: 0.05 })).toBe(
      "Cost of checking: $0.15 (answers $0.10, grading $0.05)",
    );
    expect(costWords({ agentUsd: 0.1, judgeUsd: "cost unknown" })).toBe(
      "Cost of checking: answers $0.10, grading unknown",
    );
    expect(costWords({ agentUsd: "cost unknown", judgeUsd: "cost unknown" })).toBe(
      "Cost of checking: unknown",
    );
    expect(costWords(undefined)).toBeNull();
  });
});

describe("a criteria save that was refused", () => {
  test("403 on a loosening: only someone with the security edit permission, with the paths", () => {
    expect(
      saveRefusalModel({
        ok: false,
        status: 403,
        error: {
          message: "x",
          needs: "h.spec.edit.security",
          details: { paths: ["criteria.dates-local"] },
        },
      }),
    ).toEqual({
      kind: "forbidden",
      words: "Only someone with the security edit permission can loosen this.",
      paths: ["criteria.dates-local"],
    });
  });

  test("403 for lacking the quality edit permission is not called a loosening", () => {
    expect(
      saveRefusalModel({
        ok: false,
        status: 403,
        error: { message: "x", needs: "h.quality.edit" },
      }),
    ).toEqual({
      kind: "forbidden",
      words:
        "You can't change criteria on this harness. It needs the quality edit permission; ask an owner.",
      paths: [],
    });
  });

  test("409: the typed confirmation, with the harness's name and the warning", () => {
    const m = saveRefusalModel({
      ok: false,
      status: 409,
      error: {
        message: "loosens",
        details: { confirmName: "support", warning: "dates-local: unprotected", paths: [] },
      },
    });
    expect(m).toMatchObject({
      kind: "confirm",
      words: "Needs the owner",
      confirmName: "support",
      warning: "dates-local: unprotected",
    });
  });

  test("412: the checks moved", () => {
    expect(saveRefusalModel({ ok: false, status: 412, error: { message: "" } }).kind).toBe("stale");
  });
});

describe("the criterion editor's drafts", () => {
  test("prose, an example and raw edits each make their edits; an empty draft says why", () => {
    expect(
      draftEdits({ mode: "prose", criterion: "dates-local", prose: "Use local time." }),
    ).toEqual({
      edits: [{ op: "setText", id: "dates-local", field: "description", value: "Use local time." }],
    });
    expect(
      draftEdits({
        mode: "example",
        criterion: "dates-local",
        example: "1 March",
        kind: "unacceptable",
      }),
    ).toEqual({
      edits: [
        { op: "addExample", id: "dates-local", kind: "unacceptable", example: { text: "1 March" } },
      ],
    });
    expect(draftEdits({ mode: "raw", raw: '[{"op":"setMode"}]' })).toEqual({
      edits: [{ op: "setMode" }],
    });
    expect(draftEdits({ mode: "raw", raw: "{" })).toEqual({ why: "The raw edits are not JSON." });
    expect(draftEdits({ mode: "prose", criterion: "", prose: "x" })).toEqual({
      why: "Pick a criterion.",
    });
  });
});

describe("the criterion editor shows only the way a person chose", () => {
  /** Just enough of a DOM for the editor's fields. */
  class FakeNode {
    childNodes: FakeNode[] = [];
    readonly attrs: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    readonly listeners: Record<string, Array<() => void>> = {};
    className = "";
    textContent = "";
    hidden = false;
    value = "";
    constructor(readonly tag: string) {}
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    setAttribute(name: string, value: string): void {
      this.attrs[name] = value;
      // An option's value, and a select's first option, as a browser reads them.
      if (name === "value") this.value = value;
    }
    addEventListener(type: string, fn: () => void): void {
      this.listeners[type] = [...(this.listeners[type] ?? []), fn];
    }
    appendChild(child: FakeNode): FakeNode {
      this.childNodes.push(child);
      if (this.tag === "select" && this.childNodes.length === 1) this.value = child.value;
      return child;
    }
    removeChild(child: FakeNode): FakeNode {
      this.childNodes = this.childNodes.filter((c) => c !== child);
      return child;
    }
  }
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"] };

  test("switching ways hides the other fields and keeps what was typed in them", () => {
    g["Node"] = FakeNode;
    g["document"] = {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (value: string) =>
        Object.assign(new FakeNode("#text"), { textContent: value }),
    };
    try {
      const editor = criterionEditor(() => [
        { id: "dates-local", title: "Dates use local time", source: "criteria" },
      ]);
      const { mode, criterion, prose, raw } = editor.controls;
      // The criterion is picked by its title; its value is the id.
      expect(criterion.childNodes.map((o: FakeNode) => [o.value, o.textContent])).toEqual([
        ["dates-local", "Dates use local time"],
      ]);
      expect(criterion.value).toBe("dates-local");
      // The select is labelled with the question.
      expect(editor.fields[0].childNodes[0].textContent).toBe("How do you want to change it?");
      expect([
        editor.groups.prose.hidden,
        editor.groups.example.hidden,
        editor.groups.raw.hidden,
      ]).toEqual([false, true, true]);
      prose.value = "Use the user's local time.";
      mode.value = "raw";
      for (const fn of mode.listeners["change"] ?? []) fn();
      expect([
        editor.groups.prose.hidden,
        editor.groups.example.hidden,
        editor.groups.raw.hidden,
      ]).toEqual([true, true, false]);
      expect(editor.criterionField.hidden).toBe(true);
      raw.value = "[]";
      mode.value = "prose";
      for (const fn of mode.listeners["change"] ?? []) fn();
      expect(editor.groups.prose.hidden).toBe(false);
      expect(prose.value).toBe("Use the user's local time.");
      expect(raw.value).toBe("[]");
      // Each way's fields sit in a fieldset with its legend.
      for (const group of Object.values(editor.groups) as FakeNode[]) {
        expect(`${group.tag}:${group.childNodes[0]?.tag}`).toBe("fieldset:legend");
      }
      expect(editor.form()).toMatchObject({ mode: "prose", criterion: "dates-local" });
    } finally {
      g["document"] = saved.document;
      g["Node"] = saved.Node;
    }
  });
});

describe("proof evidence and trends", () => {
  test("each rung has its word and its fixed limitation", () => {
    expect(
      claimModel({
        text: "Paris",
        rung: "grounded",
        evidence: [{ kind: "url", ref: "https://x" }],
      }),
    ).toEqual({
      text: "Paris",
      rung: "Grounded",
      limitation: "A source match doesn't make a claim true.",
      assumption: false,
      evidence: ["url · https://x"],
      assumptions: [],
    });
    expect(claimModel({ text: "2+2", rung: "checked" }).limitation).toBe(
      "A replayed computation doesn't show the right inputs were chosen.",
    );
    expect(claimModel({ text: "t", rung: "proven" }).limitation).toBe(
      "A proof depends on its statement and assumptions.",
    );
    for (const [word, limit] of Object.values(RUNG_WORDS) as [string, string][]) {
      expect(word.length > 0 && limit.length > 0).toBe(true);
    }
  });

  test("a trend's table marks the break where the checks changed and the hollow runs", () => {
    // eval-report's break boundary and the served points: see hangar-server's
    // quality-served test, which builds them with the real trend cut.
    const rows = trendRows({
      dataset: "cases",
      points: [
        { runId: "run_a", passRate: 0.9 },
        { runId: "run_b", passRate: 0.5, partial: true },
        { runId: "run_d", passRate: 0, measured: false },
        { runId: "run_c", passRate: 0.8 },
      ],
      boundaries: [
        {
          fromRunId: "run_d",
          toRunId: "run_c",
          kind: "break",
          changed: [{ field: "gradersHash", from: "g1", fromRunId: "run_a", to: "g2" }],
          unverified: [],
          notes: [],
          reason: "gradersHash g1 -> g2",
        },
      ],
    });
    expect(rows.map((r: { words: string }) => r.words)).toEqual([
      "Measured",
      "Stopped early: not counted",
      "Measured nothing: not counted",
      "Measured",
    ]);
    expect(rows[3]?.breakBefore).toBe("Measured differently from here on: the checks changed");
    expect(rows[1]?.hollow).toBe(true);
    expect(rows[2]?.hollow).toBe(true);
    expect(rows[2]?.passRate).toBe("not measured");
  });

  test("an agent's baseline move says what moved, why and whether its receipt is written", () => {
    const m = moveWords({
      lineage: "shop::smoke",
      from: "run_00000000000000a1",
      to: "run_00000000000000a2",
      reason: "instrument-changed",
      run: "run_00000000000000c1",
      session: "sess_00000000000000c1",
      toolCall: "toolu_1",
      receipt: "cmd_01m76e6f05hp514w9j4v3qymka",
    });
    expect(m.words).toBe(
      "Baseline moved by an agent's tool: shop::smoke, run run_00000000000000a1 to run run_00000000000000a2; reason instrument-changed, agent run run_00000000000000c1, tool call toolu_1",
    );
    expect([m.tone, m.chip]).toEqual(["info", "Recorded"]);
    expect(moveWords({ lineage: "l", from: null, to: null, reason: "reset" }).chip).toBe(
      "Not recorded yet",
    );
  });

  test("agreement is said as agreement, not accuracy, and none says why", () => {
    // eval-ops' GraderTestReport, as `graders test` keeps it.
    expect(
      agreementWords({
        report: { name: "exact", total: 50, graded: 40, agreements: 34, agreementRate: 0.85 },
      }),
    ).toBe(
      "Agrees with people on 85% of 40 labelled cases. 10 could not be graded. This is agreement, not accuracy.",
    );
    expect(
      agreementWords({ report: { total: 40, graded: 40, agreements: 40, agreementRate: 1 } }),
    ).toBe("Agrees with people on 100% of 40 labelled cases. This is agreement, not accuracy.");
    expect(agreementWords({ report: { total: 3, graded: 0, agreementRate: 0 } })).toBe(
      "No labelled case could be graded. This is agreement, not accuracy.",
    );
    expect(agreementWords({ report: null, note: "No agreement measured yet." })).toBe(
      "No agreement measured yet.",
    );
  });
});

describe("an observing criterion says what it would have failed", () => {
  const words = (observed: unknown): string | null =>
    criterionModel({ id: "cites-source", source: "criteria", mode: "observe", observed }).observed;

  test("as a count of cases, in the singular too, and never as a bare zero", () => {
    expect(words({ run: RUN, graded: 2, wouldFail: 2, note: "" })).toBe(
      "Recorded, not enforced. Would have failed 2 of 2 cases.",
    );
    expect(words({ run: RUN, graded: 1, wouldFail: 1, note: "" })).toBe(
      "Recorded, not enforced. Would have failed 1 of 1 case.",
    );
    expect(words({ run: RUN, graded: 3, wouldFail: 0, note: "" })).toBe(
      "Recorded, not enforced. Would have failed 0 of 3 cases.",
    );
    expect(words({ run: RUN, graded: 0, wouldFail: 0, note: "" })).toBe(
      "Recorded, not enforced. The newest run measured no case with it.",
    );
  });

  test("or why that can't be told", () => {
    const note = "No run has measured it with the current checks yet.";
    expect(words({ run: null, note })).toBe(`Recorded, not enforced. ${note}`);
    expect(words({ run: null, note: "" })).toBeNull();
    expect(words(undefined)).toBeNull();
    expect(words(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The views, rendered against just enough DOM to read their words and follow focus
// ---------------------------------------------------------------------------

describe("the Quality views, rendered", () => {
  class Drawn {
    readonly children: Drawn[] = [];
    readonly attrs: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    readonly style: Record<string, string> = {};
    className = "";
    ownText = "";
    hidden = false;
    value = "";
    parentNode: Drawn | null = null;
    constructor(readonly tag: string) {}
    get textContent(): string {
      return this.ownText + this.children.map((c) => c.textContent).join("");
    }
    set textContent(value: string) {
      this.children.length = 0;
      this.ownText = value;
    }
    get firstChild(): Drawn | null {
      return this.children[0] ?? null;
    }
    setAttribute(name: string, value: string): void {
      this.attrs[name] = value;
      if (name === "value") this.value = value;
    }
    addEventListener(): void {}
    appendChild(child: Drawn): Drawn {
      child.parentNode = this;
      this.children.push(child);
      if (this.tag === "select" && this.children.length === 1) this.value = child.value;
      return child;
    }
    append(...nodes: Drawn[]): void {
      for (const node of nodes) this.appendChild(node);
    }
    removeChild(child: Drawn): void {
      this.children.splice(this.children.indexOf(child), 1);
    }
    /** As in a browser, only what is on the page can hold focus. */
    focus(): void {
      let at: Drawn | null = this;
      while (at !== null && at !== page) at = at.parentNode;
      if (at === page) focused = this;
    }
    all(tag: string): Drawn[] {
      return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.all(tag)]);
    }
  }
  let page = new Drawn("main");
  let focused: Drawn | null = null;
  /** What each operation answers, by its id. */
  let answers: Record<string, unknown> = {};

  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  beforeAll(() => {
    g["Node"] = Drawn;
    g["document"] = {
      createElement: (tag: string) => new Drawn(tag),
      createTextNode: (value: string) => Object.assign(new Drawn("#text"), { ownText: value }),
    };
    g["fetch"] = async (url: string) => {
      if (url === "/api/v1") {
        return Response.json({
          protocol: "crewhaus.hangar.v1",
          operations: Object.keys(answers).map((id) => ({
            id,
            method: "GET",
            path: `/api/v1/${id}`,
          })),
        });
      }
      return Response.json(answers[(url.split("?")[0] ?? "").slice("/api/v1/".length)]);
    };
  });
  afterAll(() => {
    g["document"] = saved.document;
    g["Node"] = saved.Node;
    g["fetch"] = saved.fetch;
  });
  beforeEach(() => {
    resetDiscovery();
    page = new Drawn("main");
    focused = null;
  });

  const HARNESS = "hrn_0123456789abcdef";
  const UNTOLD = {
    state: "unknown",
    note: "It can't be told yet whether proof checks run. This harness has no build yet.",
    verb: "crewhaus compile",
  };
  const codes = (root: Drawn): string[] => root.all("code").map((c) => c.textContent);

  test("the header draws the command that tells whether proof checks run, and no badge", async () => {
    const draw = async (proof: unknown): Promise<Drawn> => {
      page = new Drawn("main");
      answers = {
        "quality.overview.get": { ...OVERVIEW, proof },
        "quality.trends.get": { series: [], moves: [] },
        "quality.changes.list": { changes: [], note: "" },
      };
      await renderQualityIndex(page, { id: HARNESS });
      return page.children[0] as Drawn;
    };
    const untold = await draw(UNTOLD);
    expect(untold.textContent).toContain(UNTOLD.note);
    expect(untold.textContent).toContain("Run crewhaus compile to find out.");
    expect(codes(untold)).toEqual(["crewhaus compile"]);
    expect(untold.textContent).not.toContain("Proof checks on");
    const { verb: _, ...noVerb } = UNTOLD;
    const silent = await draw(noVerb);
    expect(silent.textContent).toContain(UNTOLD.note);
    expect(silent.textContent).not.toContain("to find out");
    const on = await draw({
      state: "measured",
      note: "Proof checks run on this harness's answers.",
    });
    expect(on.textContent).toContain("Proof checks on");
    expect(on.textContent).not.toContain("to find out");
  });

  test("a run's proof names the same command when it has nothing to show, and none for a run with no session", async () => {
    const draw = async (read: Record<string, unknown>): Promise<Drawn> => {
      page = new Drawn("main");
      answers = { "quality.proof.get": { claims: [], ...read } };
      await renderProof(page, { id: HARNESS, route: { runId: `run_${"0".repeat(26)}` } });
      return page;
    };
    const untold = await draw({ note: UNTOLD.note, verb: UNTOLD.verb, proof: UNTOLD });
    expect(untold.textContent).toContain(UNTOLD.note);
    expect(untold.textContent).toContain("Run crewhaus compile to find out.");
    expect(untold.textContent).not.toContain("to create it");
    const waiting = "This run has no session yet, so it has no proof evidence yet.";
    const sessionless = await draw({ note: waiting, verb: null, proof: UNTOLD });
    expect(sessionless.textContent).toContain(waiting);
    expect(codes(sessionless)).toEqual([]);
    // Known to run them: the command shows what the session recorded.
    const known = await draw({
      note: "No proof records for this run's session.",
      verb: "crewhaus provability show --session s --json",
      proof: { state: "measured", note: "" },
    });
    expect(known.textContent).toContain("to create it");
  });

  const ROWS = [
    { id: "answers-exact", source: "criteria", title: "Answers match", mode: "enforce" },
    {
      id: "cites-source",
      source: "criteria",
      title: "Answers cite a source",
      mode: "observe",
      observed: { run: RUN, graded: 2, wouldFail: 2, note: "" },
    },
    // A check no criterion binds, whose name is a criterion's id.
    { id: "cites-source", source: "grader", title: "No description yet", mode: "enforce" },
    {
      id: "spec:provability",
      source: "in-loop",
      title: "Checked during every run",
      mode: "enforce",
    },
  ];
  const drawCriteria = async (query: Record<string, string> | undefined) => {
    page = new Drawn("main");
    focused = null;
    answers = { "quality.criteria.list": { criteria: ROWS, revision: null } };
    await renderCriteria(page, { id: HARNESS, ...(query ? { route: { query } } : {}) });
    const [way, criterion] = page.all("select");
    return { way, criterion, rows: page.all("tr").map((tr) => tr.textContent) };
  };

  test("the list says beside an observing criterion what it would have failed", async () => {
    const { rows } = await drawCriteria(undefined);
    const observing = rows.find((row) => row.includes("cites-source"));
    expect(observing).toContain("Observing");
    expect(observing).toContain("Recorded, not enforced. Would have failed 2 of 2 cases.");
    expect(rows.find((row) => row.includes("answers-exact"))).not.toContain("not enforced");
  });

  test("an address that names a listed criterion opens with it picked and focused", async () => {
    const { criterion } = await drawCriteria({ criterion: "cites-source" });
    expect(criterion?.value).toBe("cites-source");
    expect(focused).not.toBeNull();
    expect(focused).toBe(criterion ?? null);
  });

  test("an address that asks to see one puts focus on it in the list, not in the editor", async () => {
    const { criterion } = await drawCriteria({ criterion: "cites-source", view: "1" });
    const title = page.all("strong").find((node) => node.textContent === "Answers cite a source");
    expect(focused).not.toBeNull();
    expect(focused).toBe(title ?? null);
    // Focus can be put there, and Tab never stops there.
    expect(title?.attrs["tabindex"]).toBe("-1");
    expect(page.all("strong").filter((node) => "tabindex" in node.attrs)).toHaveLength(1);
    expect(criterion?.value).toBe("cites-source");
  });

  test("any other address leaves the editor and the focus alone", async () => {
    for (const query of [
      undefined,
      {},
      { criterion: "" },
      { criterion: "no-such-criterion" },
      { criterion: "no-such-criterion", view: "1" },
      { view: "1" },
      // The editor can't change what the spec sets.
      { criterion: "spec:provability" },
    ] as const) {
      const { criterion } = await drawCriteria(query as Record<string, string> | undefined);
      expect(criterion?.value).toBe("answers-exact");
      expect(focused).toBeNull();
      expect(page.textContent).not.toContain("no-such-criterion");
    }
  });
});

describe("the Quality modules build DOM only by createElement", () => {
  test("no innerHTML, outerHTML, insertAdjacentHTML or document.write", () => {
    const files = readdirSync(VIEWS).filter((f) => f.startsWith("quality-"));
    expect(files.sort()).toEqual([
      "quality-criteria.js",
      "quality-graders.js",
      "quality-index.js",
      "quality-models.js",
      "quality-proof.js",
    ]);
    for (const file of files) {
      const source = readFileSync(join(VIEWS, file), "utf8");
      expect(
        `${file}:${/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source)}`,
      ).toBe(`${file}:false`);
    }
  });
});
