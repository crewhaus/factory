/**
 * The Evals tab, driven by payloads in the server's shape. `contract.test.ts`
 * proves the server sends that shape from real runner output; this proves the
 * screen reads it, and that every status has a word.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

/** Just enough DOM for the view code: it only builds nodes and reads them back. */
class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, Array<() => void>> = {};
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly classes = new Set<string>();
  ownText = "";
  disabled = false;
  parent: FakeNode | null = null;
  constructor(readonly tag: string) {}
  get className(): string {
    return [...this.classes].join(" ");
  }
  set className(value: string) {
    this.classes.clear();
    for (const c of value.split(/\s+/)) if (c !== "") this.classes.add(c);
  }
  readonly classList = {
    add: (c: string): void => void this.classes.add(c),
    remove: (c: string): void => void this.classes.delete(c),
  };
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = value;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  addEventListener(name: string, fn: () => void): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
  }
  /** Every descendant with this tag. */
  all(tag: string): FakeNode[] {
    const found: FakeNode[] = [];
    for (const child of this.children) {
      if (child.tag === tag) found.push(child);
      found.push(...child.all(tag));
    }
    return found;
  }
  querySelectorAll(tag: string): FakeNode[] {
    return this.all(tag);
  }
  click(): void {
    for (const fn of this.listeners["click"] ?? []) fn();
  }
}

const saved = {
  document: (globalThis as Record<string, unknown>)["document"],
  Node: (globalThis as Record<string, unknown>)["Node"],
};
beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g["Node"] = FakeNode;
  g["document"] = {
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (value: string) => {
      const node = new FakeNode("#text");
      node.ownText = value;
      return node;
    },
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
  };
});
afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  g["document"] = saved.document;
  g["Node"] = saved.Node;
});

// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const views = await import("../assets/js/views/evals.js");
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const lab = await import("../assets/js/views/evals-lab.js");
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const advisor = await import("../assets/js/views/advisor.js");
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const overview = await import("../assets/js/views/overview.js");
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const util = await import("../assets/js/util.js");

const CTX = { id: "hrn_0123456789abcdef", dir: "/h" };
const RUN = "run_00000000000000aa";

const row = (verdict: string, overrides: Record<string, unknown> = {}) => ({
  sampleId: `s-${verdict}`,
  dir: `s-${verdict}`,
  verdict,
  score: verdict === "pass" ? 1 : verdict === "fail" ? 0.5 : null,
  note: `why ${verdict}`,
  flaky: false,
  needsReview: false,
  ...overrides,
});

const RUN_PAYLOAD = {
  runId: RUN,
  summary: { aggregates: { passRate: 0.5 } },
  sampleIds: ["s-pass", "s-fail", "s-error", "s-abstained", "s-canary"],
  stats: {
    passRate: 0.5,
    meanScore: 0.75,
    sampleCount: 5,
    errorCount: 1,
    measuredCount: 2,
    costUsd: null,
    partial: false,
    replayed: false,
    flakyCount: 0,
  },
  rows: ["pass", "fail", "error", "abstained", "canary"].map((v) => row(v)),
};

describe("every verdict has a word", () => {
  test("in the words the screen promises", () => {
    expect(views.verdictFace("pass").word).toBe("pass");
    expect(views.verdictFace("fail").word).toBe("fail");
    expect(views.verdictFace("error").word).toBe("error");
    expect(views.verdictFace("abstained").word).toBe("needs a person");
    expect(views.verdictFace("canary").word).toBe("canary");
    expect(views.verdictFace("unknown").word).toBe("no result");
  });

  test("and nothing prints a question mark, however odd the input", () => {
    for (const verdict of [undefined, null, "", "toString", "constructor", 7]) {
      expect(views.verdictFace(verdict).word).toBe("no result");
    }
    for (const face of Object.values(views.VERDICT_FACES) as Array<{ word: string }>) {
      expect(face.word).not.toContain("?");
    }
    expect(views.gradeVerdict(undefined, false)).toBe("unknown");
  });

  test("a case without a verdict reads by its state, and only under no verdict", () => {
    expect(views.verdictFace("not_measured").word).toBe("not measured");
    expect(views.verdictFace("skipped").word).toBe("skipped");
    expect(views.verdictFace("observing").word).toBe("observing");
    const rows = ["pass", "fail", "not_measured", "skipped", "observing"].map((v) => row(v));
    expect(views.filterRows(rows, "fail").map((r: { verdict: string }) => r.verdict)).toEqual([
      "fail",
    ]);
    expect(views.filterRows(rows, "other").map((r: { verdict: string }) => r.verdict)).toEqual([
      "not_measured",
      "skipped",
      "observing",
    ]);
  });

  test("a grader's record reads by what it records", () => {
    expect(views.gradeVerdict(true, false)).toBe("pass");
    expect(views.gradeVerdict(false, false)).toBe("fail");
    expect(views.gradeVerdict(false, true)).toBe("abstained");
  });
});

describe("the history's pass rate", () => {
  test("a run that measured nothing shows that, never a bare 0%", () => {
    expect(util.passRateWord({ passRate: 0, measuredCount: 0 })).toBe("not measured");
    expect(util.passRateWord({ passRate: 0, sampleCount: 0 })).toBe("not measured");
    expect(views.passDotState({ passRate: 0, measuredCount: 0 })).toBe("unknown");
    expect(util.passRateWord({ passRate: 0, partial: true })).toBe("partial");
    expect(views.passDotState({ passRate: 0, partial: true })).toBe("warn");
  });

  test("a measured rate prints as itself, whatever a row once claimed about a gate", () => {
    expect(util.passRateWord({ passRate: 0.5 })).toBe("50%");
    expect(views.passDotState({ passRate: 0.5, gatePassed: true })).toBe("warn");
    expect(views.passDotState({ passRate: 1, gatePassed: false })).toBe("ok");
  });

  // An all-errored run's index row, as the real aggregate records it.
  const ALL_ERRORED = {
    runId: RUN,
    datasetName: "smoke",
    passRate: 0,
    meanScore: 0,
    sampleCount: 2,
    errorCount: 2,
    measuredCount: 0,
  };

  test("a run that measured nothing has no mean score either, not a bare zero", () => {
    expect(views.meanScoreWord(ALL_ERRORED)).toBe("—");
    expect(views.meanScoreWord({ meanScore: 0, sampleCount: 2 })).toBe("0.00");
    const root = new FakeNode("div");
    views.drawHistory(
      root,
      CTX,
      { runs: [ALL_ERRORED], baselines: {}, unreadable: null },
      () => {},
    );
    expect(root.textContent).toContain("not measured");
    expect(root.textContent).not.toContain("0.00");
    expect(root.textContent).not.toContain("0%");
  });

  test("nor does the run page print one", () => {
    const root = new FakeNode("div");
    views.drawRun(root, CTX, RUN, {
      ...RUN_PAYLOAD,
      stats: { ...RUN_PAYLOAD.stats, passRate: 0, meanScore: 0, measuredCount: 0 },
      rows: [row("error")],
    });
    expect(root.textContent).toContain("not measured");
    expect(root.textContent).not.toContain("0.00");
  });

  test("the row a replayed run gets is badged", () => {
    const root = new FakeNode("div");
    views.drawHistory(
      root,
      CTX,
      {
        runs: [{ runId: RUN, datasetName: "smoke", passRate: 1, meanScore: 1, replayed: true }],
        baselines: {},
        unreadable: null,
      },
      () => {},
    );
    expect(root.textContent).toContain("replayed");
  });
});

describe("the pin column", () => {
  test("a run that cannot be pinned gets its reason in words, and no button", () => {
    const reason = "in run r every case errored, so it says nothing about the spec";
    const cell = views.baselineCell(CTX.id, { pinRefusal: reason }, RUN, false, "/h", () => {});
    expect(cell.tag).toBe("span");
    expect(cell.classes.has("gated-why")).toBe(true);
    expect(cell.textContent).toBe(reason);
    expect(cell.all("button")).toEqual([]);
  });

  test("a run that can be pinned gets the button", () => {
    const cell = views.baselineCell(CTX.id, {}, RUN, false, "/h", () => {});
    expect(cell.all("button").map((b: FakeNode) => b.textContent)).toContain("Pin baseline");
  });

  test("the pinned run says so, whatever a later rule thinks of it", () => {
    const cell = views.baselineCell(CTX.id, { pinRefusal: "x" }, RUN, true, "/h", () => {});
    expect(cell.textContent).toBe("baseline");
  });
});

describe("the empty history", () => {
  const draw = (data: unknown): string => {
    const root = new FakeNode("div");
    views.drawHistory(root, CTX, data, () => {});
    return root.textContent;
  };

  test("an unreadable history is not 'no evals'", () => {
    const text = draw({
      runs: [],
      baselines: {},
      unreadable: "Couldn't read the eval history: .crewhaus/evals/index.jsonl is not readable.",
      launch: { offered: true, note: null, verb: "crewhaus x" },
    });
    expect(text).toContain("Couldn't read the eval history");
    expect(text).not.toContain("crewhaus x");
  });

  test("never run names the note and the command there is", () => {
    const text = draw({
      runs: [],
      baselines: {},
      unreadable: null,
      launch: {
        offered: false,
        note: "Checks for this harness type run inside its compiled test bundle.",
        verb: "crewhaus compile crewhaus.yaml --with-eval-harness",
      },
    });
    expect(text).toContain("Not measured yet.");
    expect(text).toContain("compiled test bundle");
    expect(text).toContain("crewhaus compile crewhaus.yaml --with-eval-harness");
    expect(text).not.toContain("crewhaus eval");
  });
});

describe("the run view", () => {
  const drawn = (payload: unknown = RUN_PAYLOAD): FakeNode => {
    const root = new FakeNode("div");
    views.drawRun(root, CTX, RUN, payload);
    return root;
  };

  test("the figures and the table come from stats and rows", () => {
    const root = drawn();
    const text = root.textContent;
    expect(text).toContain("50%");
    expect(text).toContain("0.75");
    expect(text).toContain("needs a person");
    expect(text).toContain("why error");
    // Unknown cost is a dash, never $0.
    expect(text).not.toContain("$0");
    expect(root.all("table")[0]?.parent?.classes.has("table-scroll")).toBe(true);
  });

  test("a row reads nothing from the raw summary", () => {
    const root = drawn({
      ...RUN_PAYLOAD,
      summary: { passRate: 0.9, results: [{ sampleId: "s-pass", pass: false }] },
    });
    expect(root.textContent).toContain("50%");
    expect(root.textContent).not.toContain("90%");
  });

  test("a sample with no directory gets no link", () => {
    const root = drawn({ ...RUN_PAYLOAD, rows: [row("pass", { dir: null })] });
    expect(root.all("a").filter((a: FakeNode) => a.textContent === "s-pass")).toEqual([]);
    expect(root.textContent).toContain("s-pass");
  });

  test("a link goes to the directory, not the raw id", () => {
    const root = drawn({ ...RUN_PAYLOAD, rows: [row("pass", { sampleId: "a/b", dir: "a_b" })] });
    const link = root.all("a").find((a: FakeNode) => a.textContent === "a/b");
    expect(link?.attrs["href"]).toContain("a_b");
  });

  test("the filter buttons say which is on, to a screen reader too", () => {
    const root = drawn();
    const buttons = root.all("button") as FakeNode[];
    expect(buttons.map((b) => [b.textContent, b.attrs["aria-pressed"]])).toEqual([
      ["all", "true"],
      ["pass", "false"],
      ["fail", "false"],
      ["no verdict", "false"],
    ]);
    buttons[2]?.click();
    expect(buttons.map((b) => b.attrs["aria-pressed"])).toEqual([
      "false",
      "false",
      "true",
      "false",
    ]);
    const text = root.textContent;
    expect(text).toContain("s-fail");
    expect(text).toContain("s-error");
    expect(text).not.toContain("s-pass");
  });

  test("each filter has its own sentence when it is empty", () => {
    const root = drawn({ ...RUN_PAYLOAD, rows: [row("pass")] });
    const buttons = root.all("button") as FakeNode[];
    buttons[2]?.click();
    expect(root.textContent).toContain("No case in this run failed or errored.");
    buttons[3]?.click();
    expect(root.textContent).toContain("Every case in this run has a verdict.");
    const sentences = (views.SAMPLE_FILTERS as Array<{ none: string }>).map((f) => f.none);
    expect(new Set(sentences).size).toBe(sentences.length);
  });

  test("a filter's result is announced from one node that outlives the redraw", () => {
    const root = drawn();
    const statuses = root.all("p").filter((p: FakeNode) => p.attrs["role"] === "status");
    expect(statuses.length).toBe(1);
    const status = statuses[0] as FakeNode;
    expect(status.textContent).toBe("5 of 5 cases shown");
    const buttons = root.all("button") as FakeNode[];
    buttons[1]?.click();
    expect(status.textContent).toBe("1 of 5 cases shown");
    expect(root.all("p").filter((p: FakeNode) => p.attrs["role"] === "status")).toEqual([status]);

    const none = drawn({ ...RUN_PAYLOAD, rows: [row("pass")] });
    (none.all("button") as FakeNode[])[2]?.click();
    const said = none.all("p").find((p: FakeNode) => p.attrs["role"] === "status");
    expect(said?.textContent).toBe("No case in this run failed or errored.");
    // Said once: the sentence is not also drawn beside the live region.
    expect(none.textContent.split("No case in this run failed").length).toBe(2);
  });

  test("no filters when no row has a verdict", () => {
    const root = drawn({ ...RUN_PAYLOAD, rows: [row("unknown")] });
    expect(root.all("button")).toEqual([]);
    expect(root.textContent).toContain("no result");
  });
});

describe("the sample view", () => {
  const GRADES = {
    overall: { passed: false, score: 0.5, rationale: "x" },
    perGrader: [
      { name: "exact", passed: true, score: 1, rationale: "matched" },
      { name: "judge", passed: false, score: 0, rationale: "unsure", abstained: true },
    ],
  };

  test("draws grades.overall and each grader, by the fields the runner writes", () => {
    const root = new FakeNode("div");
    views.drawSample(root, CTX, RUN, "s1", {
      grades: GRADES,
      transcript: [],
      transcriptTruncated: false,
    });
    const text = root.textContent;
    expect(text).toContain("exact");
    expect(text).toContain("matched");
    expect(text).toContain("needs a person");
    expect(text).not.toContain("?");
    expect(text).not.toContain("No grades recorded");
  });

  // The placeholders the runner really records for a sample that crashed.
  const ERRORED = {
    verdict: "error",
    note: "invoker failed on s1",
    grades: {
      overall: { passed: false, score: 0.5, rationale: "agent invocation error: invoker failed" },
      perGrader: [
        { name: "exact", passed: false, score: 0, rationale: "agent invocation error: x" },
        { name: "judge", passed: true, score: 1, rationale: "fine" },
      ],
    },
    meta: { error: "invoker failed on s1" },
    transcript: [],
    transcriptTruncated: false,
  };
  const draw = (data: unknown): FakeNode => {
    const root = new FakeNode("div");
    views.drawSample(root, CTX, RUN, "s1", data);
    return root;
  };

  test("an errored sample says error and why, as its run's table does", () => {
    const root = draw(ERRORED);
    const title = root.all("h3")[0] as FakeNode;
    expect(title.textContent).toContain("error");
    expect(title.textContent).not.toContain("fail");
    expect(root.textContent).toContain("invoker failed on s1");
    expect(root.textContent).toContain(views.GRADES_DO_NOT_COUNT.error);
  });

  test("the checks an errored case never really faced read as no verdict", () => {
    const text = draw(ERRORED).textContent;
    expect(text).toContain("judge");
    expect(text).not.toContain("1.00");
    expect(text).not.toContain("0.00");
    expect(text).not.toContain("pass");
    expect(text).not.toContain("fail ");
  });

  test("a canary is a canary, on its own page too", () => {
    const root = draw({
      ...ERRORED,
      verdict: "canary",
      note: "",
      grades: {
        overall: { passed: true, score: 1, rationale: "" },
        perGrader: [{ name: "exact", passed: true, score: 1, rationale: "" }],
      },
      meta: {},
    });
    expect((root.all("h3")[0] as FakeNode).textContent).toContain("canary");
    expect(root.textContent).toContain(views.GRADES_DO_NOT_COUNT.canary);
    expect(root.textContent).not.toContain("pass");
    expect(root.textContent).not.toContain("1.00");
  });

  test("a graded sample keeps its checks, and its run's word for it", () => {
    const root = draw({
      verdict: "fail",
      note: "one check missed",
      grades: GRADES,
      transcript: [],
      transcriptTruncated: false,
    });
    expect((root.all("h3")[0] as FakeNode).textContent).toContain("fail");
    expect(root.textContent).toContain("one check missed");
    expect(root.textContent).toContain("1.00");
    expect(root.textContent).not.toContain("don't count");
  });

  test("with no word from its run, a sample reads by its own grades", () => {
    expect(views.sampleVerdict({ verdict: null, grades: GRADES })).toBe("fail");
    expect(views.sampleVerdict({ grades: { overall: { passed: true } } })).toBe("pass");
    expect(views.sampleVerdict({ verdict: null, grades: null })).toBeNull();
  });

  test("a shape no writer emits reads as no grades", () => {
    expect(views.gradeRowsOf({ pass: true, grader: "x" })).toEqual([]);
    expect(views.gradeRowsOf(null)).toEqual([]);
  });

  describe("the criterion behind a failed check", () => {
    const CRITERIA = {
      state: "current",
      note: "",
      mayEdit: true,
      bindings: [
        { grader: "exact", id: "answers exact/1", title: "Answers match" },
        { grader: "cites", id: "cites-source", title: "Answers cite a source" },
      ],
    };
    const grade = (name: string, passed: boolean, more: Record<string, unknown> = {}) => ({
      name,
      passed,
      score: passed ? 1 : 0,
      rationale: `${name} says why`,
      ...more,
    });
    const page = (
      perGrader: readonly unknown[],
      criteria: unknown = CRITERIA,
      more: Record<string, unknown> = {},
    ): FakeNode =>
      draw({
        verdict: "fail",
        note: "",
        grades: { overall: { passed: false, score: 0, rationale: "" }, perGrader },
        transcript: [],
        transcriptTruncated: false,
        ...(criteria === null ? {} : { criteria }),
        ...more,
      });
    /** Every link of the page but the one back to the run. */
    const links = (root: FakeNode): FakeNode[] => root.all("a").slice(1);
    const items = (root: FakeNode): string[] => root.all("li").map((li) => li.textContent);

    test("is named beside it, with one link that opens it in the editor", () => {
      const root = page([grade("exact", false), grade("style", true)]);
      expect(items(root)[0]).toContain("Measures: Answers match");
      const [link, ...rest] = links(root);
      expect(rest).toEqual([]);
      expect(link?.textContent).toBe("Change this criterion");
      expect(link?.attrs["href"]).toBe(
        `#/h/${CTX.id}/quality/criteria?criterion=answers%20exact%2F1`,
      );
      // Its accessible name starts with the words it shows.
      expect(link?.attrs["aria-label"]).toBe("Change this criterion: Answers match");
    });

    test("is offered to see, not to change, to someone who may not change it", () => {
      const [link] = links(page([grade("exact", false)], { ...CRITERIA, mayEdit: false }));
      expect(link?.textContent).toBe("See this criterion");
      expect(link?.attrs["aria-label"]).toBe("See this criterion: Answers match");
      // To its row in the list, not to an editor whose save is refused.
      expect(link?.attrs["href"]).toBe(
        `#/h/${CTX.id}/quality/criteria?criterion=answers%20exact%2F1&view=1`,
      );
      // An answer that doesn't say is not a yes.
      const { mayEdit: _, ...unsaid } = CRITERIA;
      expect(links(page([grade("exact", false)], unsaid))[0]?.textContent).toBe(
        "See this criterion",
      );
    });

    test("with no criterion for the check, says so and links nowhere", () => {
      const root = page([grade("style", false)]);
      expect(items(root)[0]).toContain("No criterion yet.");
      expect(links(root)).toEqual([]);
    });

    test("that can't be told says why once, and offers no change", () => {
      for (const state of ["changed", "unrecorded", "unreadable"]) {
        const note = `why it is ${state}`;
        const root = page([grade("exact", false), grade("cites", false)], {
          state,
          note,
          mayEdit: false,
          bindings: [],
        });
        expect(root.textContent.split(note)).toHaveLength(2);
        expect(links(root)).toEqual([]);
        expect(root.textContent).not.toContain("criterion");
        // Every check passed: nothing asks which criterion it was.
        expect(
          page([grade("exact", true)], { state, note, bindings: [] }).textContent,
        ).not.toContain(note);
      }
    });

    test("is not named for a passed check, nor on a case whose checks don't count", () => {
      const passed = page([grade("exact", true)]);
      expect(links(passed)).toEqual([]);
      expect(passed.textContent).not.toContain("Answers match");
      for (const verdict of ["error", "canary"]) {
        const root = page(
          [grade("exact", false), grade("cites", false, { status: "observing" })],
          CRITERIA,
          {
            verdict,
          },
        );
        expect(links(root)).toEqual([]);
        expect(root.textContent).not.toContain("Measures:");
        expect(root.textContent).not.toContain("Would have failed.");
      }
    });

    test("an answer from before criteria were told draws none of it", () => {
      const root = page([grade("exact", false)], null);
      expect(items(root)[0]).toContain("exact says why");
      expect(root.textContent).not.toContain("criterion");
      expect(links(root)).toEqual([]);
      expect(links(page([grade("exact", false)], { state: "current" }))).toEqual([]);
    });

    test("an observing check says it is not enforced, and what it would have done only when it did not pass", () => {
      const failing = page([grade("cites", false, { status: "observing" })], CRITERIA, {
        verdict: "observing",
      });
      const [item] = items(failing);
      expect(item).toContain("observing");
      expect(item).toContain("Recorded, not enforced. Would have failed.");
      expect(item).toContain("0.00");
      expect(item).toContain("Measures: Answers cite a source");
      expect(links(failing)).toHaveLength(1);
      expect(failing.textContent).not.toMatch(/\bfail\b/);
      for (const more of [{ passed: true }, { abstained: true }]) {
        const root = page([grade("cites", false, { status: "observing", ...more })], CRITERIA, {
          verdict: "observing",
        });
        expect(items(root)[0]).toContain("Recorded, not enforced.");
        expect(root.textContent).not.toContain("Would have failed.");
        expect(links(root)).toEqual([]);
      }
    });

    test("a skipped and a not measured check read by their own word, with no score", () => {
      for (const [status, word] of [
        ["skipped", "skipped"],
        ["not_measured", "not measured"],
      ] as const) {
        const root = page([grade("exact", false, { status })], CRITERIA, { verdict: status });
        expect(items(root)[0]).toContain(word);
        expect(root.textContent).not.toContain("0.00");
        expect(root.textContent).not.toMatch(/\bfail\b/);
        expect(root.textContent).not.toContain("not enforced");
        expect(links(root)).toEqual([]);
      }
    });

    test("with no word from its run, a case reads by its own recorded state", () => {
      for (const status of ["observing", "skipped", "not_measured"]) {
        const overall = { passed: false, score: 0, status };
        expect(views.sampleVerdict({ verdict: null, grades: { overall } })).toBe(status);
      }
      // A status no runner writes is no verdict of its own.
      const odd = { passed: false, score: 0, status: "constructor" };
      expect(views.sampleVerdict({ verdict: null, grades: { overall: odd } })).toBe("fail");
    });
  });
});

describe("the lab's cards draw a control only where its job can start", () => {
  const CTX_LAB = { id: "hrn_0123456789abcdef" };
  const NOTE = "No checks yet: add eval/graders.yaml.";
  const COMPILE = "crewhaus compile crewhaus.yaml --with-eval-harness";
  const refused = { offered: false, shapeOk: true, note: NOTE, verb: null };
  const offered = { offered: true, shapeOk: true, note: null, verb: "crewhaus x" };
  const flywheelRes = (launches: Record<string, unknown>, extra: object = {}) => ({
    ok: true,
    status: 200,
    body: { present: true, note: null, workflows: [], datasetPrecedence: {}, launches, ...extra },
  });
  const quiet = { ok: true, status: 200, body: { present: true } };
  const buttons = (card: FakeNode): string[] =>
    card.all("button").map((b: FakeNode) => b.textContent);

  test("the eval launcher", () => {
    const no = lab.launcherCard(CTX_LAB, flywheelRes({ eval: refused }), () => {});
    expect(no.all("form")).toEqual([]);
    expect(no.textContent).toContain(NOTE);

    const shape = lab.launcherCard(
      CTX_LAB,
      flywheelRes({ eval: { ...refused, shapeOk: false, note: "not here", verb: COMPILE } }),
      () => {},
    );
    expect(shape.textContent).toContain(COMPILE);

    const yes = lab.launcherCard(CTX_LAB, flywheelRes({ eval: offered }), () => {});
    expect(yes.all("form").length).toBe(1);
    expect(buttons(yes)).toContain("Run eval");
    // Said plainly, and the same way everywhere: a run from here is counted.
    expect(yes.textContent).toContain("Use the held-out test cases (this use is counted)");
    expect(yes.textContent).toContain('Type "release" to confirm.');
    for (const word of ["burn", "gesture", "locked", "release flow"]) {
      expect(yes.textContent).not.toContain(word);
    }
  });

  test("the confirmation's sentence names its input, and it waits for the checkbox", () => {
    const card = lab.launcherCard(CTX_LAB, flywheelRes({ eval: offered }), () => {});
    const input = card
      .all("input")
      .find((i: FakeNode) => i.attrs["name"] === "releaseConfirm") as FakeNode;
    const label = input.parent as FakeNode & { hidden?: boolean };
    expect(label.tag).toBe("label");
    expect(label.textContent).toContain('Type "release" to confirm.');
    expect(label.hidden).toBe(true);

    const box = card
      .all("input")
      .find((i: FakeNode) => i.attrs["name"] === "allowTestSplit") as FakeNode & {
      checked?: boolean;
    };
    box.checked = true;
    for (const fn of box.listeners["change"] ?? []) fn();
    expect(label.hidden).toBe(false);
    // Next in tab order the moment it appears: nothing sits between the two.
    const order = card.all("input").map((i: FakeNode) => i.attrs["name"]);
    expect(order.indexOf("releaseConfirm")).toBe(order.indexOf("allowTestSplit") + 1);
  });

  test("the launcher warns of a shadowed dataset without falling over", () => {
    const card = lab.launcherCard(
      CTX_LAB,
      flywheelRes(
        { eval: offered },
        { datasetPrecedence: { shadowing: true, note: "that file shadows the ratings" } },
      ),
      () => {},
    );
    expect(card.textContent).toContain("that file shadows the ratings");
  });

  test("a failed read still draws the launcher: the server has the last word", () => {
    const card = lab.launcherCard(CTX_LAB, { ok: false, status: 0, body: {} }, () => {});
    expect(card.all("form").length).toBe(1);
  });

  test("the sentinel", () => {
    const no = lab.sentinelCard(CTX_LAB, quiet, () => {}, flywheelRes({ eval: refused }));
    expect(buttons(no)).not.toContain("Run sentinel");
    expect(no.textContent).toContain(NOTE);
    const yes = lab.sentinelCard(CTX_LAB, quiet, () => {}, flywheelRes({ eval: offered }));
    expect(buttons(yes)).toContain("Run sentinel");
  });

  test("the optimizer", () => {
    const no = lab.optimizerCard(CTX_LAB, quiet, () => {}, flywheelRes({ optimize: refused }));
    expect(no.all("form")).toEqual([]);
    expect(no.textContent).toContain(NOTE);
    const yes = lab.optimizerCard(CTX_LAB, quiet, () => {}, flywheelRes({ optimize: offered }));
    expect(buttons(yes)).toContain("Optimize");
  });

  test("a refused job whose empty read already says why does not say it twice", () => {
    const empty = { ok: true, status: 200, body: { present: false, note: NOTE, verb: null } };
    const sentinel = lab.sentinelCard(CTX_LAB, empty, () => {}, flywheelRes({ eval: refused }));
    expect(sentinel.textContent.split(NOTE).length).toBe(2);
    expect(buttons(sentinel)).toEqual([]);
    const optimizer = lab.optimizerCard(
      CTX_LAB,
      empty,
      () => {},
      flywheelRes({ optimize: refused }),
    );
    expect(optimizer.textContent.split(NOTE).length).toBe(2);
    expect(optimizer.all("form")).toEqual([]);
  });

  test("a read with data still gets the refusal beneath it", () => {
    const card = lab.sentinelCard(CTX_LAB, quiet, () => {}, flywheelRes({ eval: refused }));
    expect(card.textContent).toContain(NOTE);
  });

  test("the flywheel, whose scaffolding stays offered either way", () => {
    const no = lab.flywheelCard(CTX_LAB, flywheelRes({ flywheel: refused }), () => {});
    expect(buttons(no)).toEqual(["Scaffold workflows"]);
    expect(no.textContent).toContain(NOTE);
    const yes = lab.flywheelCard(CTX_LAB, flywheelRes({ flywheel: offered }), () => {});
    expect(buttons(yes)).toEqual(["Run the loop", "Scaffold workflows"]);
  });
});

describe("the lab's offers", () => {
  test("a job that cannot start is refused by the offer, and a failed read draws the control", () => {
    const refused = { offered: false, note: "No checks yet: add eval/graders.yaml.", verb: null };
    const res = { ok: true, status: 200, body: { launches: { eval: refused } } };
    expect(lab.launchOf(res, "eval")).toEqual(refused);
    expect(lab.launchRefused(lab.launchOf(res, "eval"))).toBe(true);
    expect(lab.launchOf({ ok: false, status: 0, body: {} }, "eval")).toBeNull();
    expect(lab.launchRefused(null)).toBe(false);
    expect(lab.launchRefused({ offered: true })).toBe(false);
  });
});

describe("the advisor's command twin", () => {
  const TWIN =
    "crewhaus eval crewhaus.yaml --dataset eval/dataset.jsonl --graders eval/graders.yaml";

  test("is in the row as text anyone can read, not in a tooltip", () => {
    const row = advisor.itemRow(
      {
        id: "evals-none",
        title: "no eval signal yet",
        action: { kind: "job", jobKind: "eval", label: "Queue an eval run", cliTwin: TWIN },
      },
      CTX,
      () => {},
    );
    const twin = row.all("span").find((s: FakeNode) => s.classes.has("adv-cli")) as FakeNode;
    expect(twin.textContent).toBe(TWIN);
    expect(twin.attrs["title"]).toBeUndefined();
  });
});

describe("the overview's eval trend", () => {
  const measured = (passRate: number) => ({ passRate, sampleCount: 2 });
  const NOTHING = { passRate: 0, sampleCount: 2, measuredCount: 0 };
  const PARTIAL = { passRate: 0.25, sampleCount: 4, partial: true };
  const pathOf = (card: FakeNode): string | undefined => card.all("path")[0]?.attrs["d"];

  // Changed deliberately: the trend is now a chart with a text summary and a
  // data table, so the card's text carries the measured rates too ("100%"
  // holds "0%"). What these hold is the same: the headline does not read
  // 0% or 25%, and the run that has no rate reads "unknown", never 0%.
  const headline = (card: FakeNode): string =>
    (card.all("span").find((s: FakeNode) => s.classes.has("stat-num")) as FakeNode).textContent;
  const cells = (card: FakeNode): string[] => card.all("td").map((td: FakeNode) => td.textContent);

  test("a newest run that measured nothing is not a 0% headline", () => {
    const card = overview.evalTrendCard({ runs: [NOTHING, measured(1), measured(0.5)] });
    expect(card.textContent).toContain("not measured latest run");
    expect(headline(card)).not.toContain("0%");
    expect(cells(card)).not.toContain("0%");
    expect(cells(card)).toContain("unknown");
  });

  test("a stopped run says partial", () => {
    const card = overview.evalTrendCard({ runs: [PARTIAL, measured(1), measured(0.5)] });
    expect(card.textContent).toContain("partial latest run");
    expect(headline(card)).not.toContain("25%");
    expect(cells(card)).not.toContain("25%");
    expect(cells(card)).toContain("unknown");
  });

  test("neither one is plotted", () => {
    const card = overview.evalTrendCard({ runs: [NOTHING, PARTIAL, measured(1), measured(0.5)] });
    expect(pathOf(card)).toBe(util.sparklinePath([0.5, 1], 220, 44));
  });

  test("a measured run is its rate", () => {
    const card = overview.evalTrendCard({ runs: [measured(1), measured(0.5)] });
    expect(card.textContent).toContain("100% latest pass rate · 2 runs");
    expect(pathOf(card)).toBe(util.sparklinePath([0.5, 1], 220, 44));
  });
});
