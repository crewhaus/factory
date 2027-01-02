/**
 * Unit tests for the memory-fabric view's decisions. Everything this screen
 * DECIDES — whether a fact is past its TTL, which traffic light a folded
 * status gets, whether a wiki write came back stale or gated, whether the
 * dream lane is overdue, and (the one that must never regress) that unpriced
 * model spend is reported apart from priced spend rather than summed into it
 * — is a pure function in `views/memory-fabric.js`, so it is proven here
 * rather than in a browser. The exact file the browser loads is the file
 * under test.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as fabric from "../assets/js/views/memory-fabric.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as overview from "../assets/js/views/overview.js";

const DAY = 86_400_000;

describe("ttlLabel", () => {
  test("counts down, then counts up past the TTL", () => {
    expect(fabric.ttlLabel(3 * DAY)).toBe("expires in 3d");
    expect(fabric.ttlLabel(-2 * DAY)).toBe("past TTL by 2d");
    expect(fabric.ttlLabel(2 * 3_600_000)).toBe("expires in 2h");
  });

  test("a fact with no expiry has no countdown (absence, not zero)", () => {
    expect(fabric.ttlLabel(null)).toBe(null);
    expect(fabric.ttlLabel(undefined)).toBe(null);
  });
});

describe("factTone", () => {
  test("every folded status maps to a light — and superseded is not an alarm", () => {
    expect(fabric.factTone("live")).toBe("ok");
    expect(fabric.factTone("superseded")).toBe("off");
    expect(fabric.factTone("expired")).toBe("warn");
  });
});

describe("costSummary", () => {
  test("unpriced spend is its own bucket, never folded into the total", () => {
    const summary = fabric.costSummary({
      costUsdMicros: 1500,
      unpriced: {
        models: [{ wire: "local/experiment", turns: 4 }],
        turns: 4,
        note: "these models have no pricing entry — their spend is UNKNOWN",
      },
    });
    expect(summary.priced).toBe(1500);
    expect(summary.unpricedModels).toBe(1);
    expect(summary.unpricedTurns).toBe(4);
    expect(String(summary.note)).toContain("UNKNOWN");
  });

  test("with everything priced there is no unpriced line to draw", () => {
    const summary = fabric.costSummary({ costUsdMicros: 10, unpriced: { models: [], turns: 0 } });
    expect(summary.unpricedModels).toBe(0);
    expect(summary.note).toBe(null);
  });

  test("a missing payload degrades to zeros rather than throwing", () => {
    expect(fabric.costSummary(null)).toEqual({
      priced: 0,
      unpricedModels: 0,
      unpricedTurns: 0,
      note: null,
    });
  });
});

describe("writeOutcome", () => {
  test("a stale version is a retryable STATE carrying the version that moved", () => {
    const outcome = fabric.writeOutcome({
      ok: false,
      code: "stale_article_version",
      currentVersion: 4,
      current: { version: 4, body: "what is on disk now" },
      note: "the article moved under you",
    });
    expect(outcome.kind).toBe("stale");
    expect(outcome.retryVersion).toBe(4);
    expect(outcome.currentBody).toBe("what is on disk now");
  });

  test("the local `## Sources` gate is its own kind, not a generic failure", () => {
    expect(fabric.writeOutcome({ ok: false, code: "missing_sources" }).kind).toBe("gate");
  });

  test("success and everything else", () => {
    expect(fabric.writeOutcome({ ok: true, note: "version 2 written" })).toEqual({
      kind: "ok",
      message: "version 2 written",
      retryVersion: null,
    });
    expect(
      fabric.writeOutcome({ ok: false, code: "wiki_store_refused", note: "locked" }).kind,
    ).toBe("error");
  });
});

describe("dreamTone", () => {
  test("declared + overdue + off are three distinct, labelled states", () => {
    expect(fabric.dreamTone({ declared: true, cadence: "24h", overdue: false })).toEqual({
      state: "ok",
      label: "every 24h",
    });
    expect(fabric.dreamTone({ declared: true, cadence: "24h", overdue: true }).state).toBe("warn");
    expect(fabric.dreamTone({ declared: false }).state).toBe("off");
    // The label is never empty: a colour alone is not a status.
    for (const payload of [{ declared: false }, { declared: true, overdue: true }]) {
      expect(String(fabric.dreamTone(payload).label).length).toBeGreaterThan(0);
    }
  });
});

describe("ladderStatus", () => {
  // design/0.8.0 §6.3 — under `continuity.proof: off` a step or goal reaches
  // `proven` by assertion. The server says so beside `status`; the panel used
  // to render `status` alone, so nobody-checked read as a plain green proven.
  test("a step proven by assertion is amber and says unverified, naming the refs it cited", () => {
    const shown = fabric.ladderStatus({
      status: "proven",
      statusLabel: "[proven (unverified)]",
      provenByAssertion: true,
      unverified: [
        { toolUseId: "toolu_asserted01", sessionId: "sess_00000000000000aa", recordedAt: "x" },
        { toolUseId: "toolu_asserted02", sessionId: null, recordedAt: "x" },
      ],
    });
    expect(shown.tone).toBe("warn");
    expect(shown.text).toBe("proven (unverified)");
    expect(shown.title).toContain("continuity.proof: off");
    expect(shown.title).toContain("toolu_asserted01 (sess_00000000000000aa), toolu_asserted02");
    // The flag alone is enough: a label the server left out never turns it green.
    expect(fabric.ladderStatus({ status: "proven", provenByAssertion: true })).toMatchObject({
      tone: "warn",
      text: "proven (unverified)",
    });
  });

  test("a step the event log proves stays green; every other rung keeps its light", () => {
    expect(
      fabric.ladderStatus({ status: "proven", statusLabel: "[proven]", provenByAssertion: false }),
    ).toEqual({ tone: "ok", text: "proven", title: null });
    expect(fabric.ladderStatus({ status: "claimed", statusLabel: "[claimed]" }).tone).toBe("warn");
    expect(fabric.ladderStatus({ status: "open", statusLabel: "[open]" })).toEqual({
      tone: "off",
      text: "open",
      title: null,
    });
    // A server that predates the fields reads exactly as before.
    expect(fabric.ladderStatus({ status: "in_progress" })).toEqual({
      tone: "unknown",
      text: "in_progress",
      title: null,
    });
  });

  test("steps and goals both render through it, never through the bare status", async () => {
    const source = await Bun.file(
      new URL("../assets/js/views/memory-fabric.js", import.meta.url),
    ).text();
    expect(source).not.toMatch(/dot\(ladderTone\((?:step|g)\.status\)/);
    expect(source.match(/ladderDot\((?:step|g)\)/g)?.length).toBe(2);
  });
});

describe("staleLabel", () => {
  test("says how long since the last touch, and marks the stale ones", () => {
    expect(fabric.staleLabel({ staleMs: 45 * DAY, stale: true })).toBe(
      "stale — 45d since last touch",
    );
    expect(fabric.staleLabel({ staleMs: 2 * DAY, stale: false })).toBe("2d since last touch");
    expect(fabric.staleLabel({ staleMs: 3_600_000, stale: false })).toBe("touched today");
  });

  test("an article with no timestamp gets no invented freshness", () => {
    expect(fabric.staleLabel({ staleMs: null })).toBe(null);
    expect(fabric.staleLabel(null)).toBe(null);
  });
});

describe("the view module's own hygiene", () => {
  test("it reads every M3 memory route through the generated api wrappers", async () => {
    const source = await Bun.file(
      new URL("../assets/js/views/memory-fabric.js", import.meta.url),
    ).text();
    const routes = [
      "memoryFacts",
      "memoryForget",
      "memorySweep",
      "memoryRecall",
      "memoryMigrate",
      "continuity",
      "continuityTrash",
      "continuityRestore",
      "learning",
      "knowledge",
      "knowledgeSync",
      "dreamScaffold",
      "wikiWrite",
      "wikiVersions",
      "wikiVersion",
      "wikiLinks",
      "wikiSignals",
      "wikiArchive",
      "wikiReflect",
      "watchmeAnalytics",
      "watchmeReports",
      "watchmeReport",
      "watchmeIntents",
      "watchmeToggle",
      "watchmeSynthesized",
      "watchmeApply",
      "watchmePublish",
    ];
    for (const key of routes) {
      expect(`${key}:${source.includes(`api.${key}(`)}`).toBe(`${key}:true`);
    }
  });

  test("no destructive verb is offered: the fabric has no delete affordance", async () => {
    const source = await Bun.file(
      new URL("../assets/js/views/memory-fabric.js", import.meta.url),
    ).text();
    // Button labels are what an operator reads. "Forget", "Archive" and
    // "Restore" are reversible by construction; a "Delete" here would be a
    // promise the stores cannot keep.
    expect(source.includes('text: "Delete"')).toBe(false);
    expect(source.includes("Permanently")).toBe(false);
  });
});

describe("editorGate", () => {
  const article = { body: "the body", title: "A title", version: 2, truncated: false };

  test("a new article has nothing to lose", () => {
    expect(fabric.editorGate({ existing: false, article: null })).toEqual({
      canSave: true,
      status: null,
      why: null,
    });
  });

  test("an article that failed to load cannot be saved over", () => {
    const gate = fabric.editorGate({ existing: true, article: null });
    expect(gate.canSave).toBe(false);
    expect(gate.status).toBe("couldn't load");
    expect(gate.why).toBe(
      "Couldn't load this article, so it can't be edited here. Reload and try again.",
    );
    expect(fabric.editorGate({ existing: true, article: { title: "no body" } }).canSave).toBe(
      false,
    );
  });

  test("a cut-off read cannot be saved back", () => {
    const gate = fabric.editorGate({ existing: true, article: { ...article, truncated: true } });
    expect(gate.canSave).toBe(false);
    expect(gate.status).toBe("too long");
    expect(gate.why).toBe("This article is too long to edit here.");
  });

  const hiddenText = {
    canSave: false,
    status: "hidden text",
    why: "Part of this article is hidden because it looks like a credential or matches one of this harness's settings, so it is read-only here.",
  };

  test("a masked span in the body or the title cannot be saved back", () => {
    expect(
      fabric.editorGate({ existing: true, article: { ...article, body: "key sk-***" } }),
    ).toEqual(hiddenText);
    expect(
      fabric.editorGate({ existing: true, article: { ...article, title: "key sk-***" } }),
    ).toEqual(hiddenText);
  });

  test("an env value served as its name cannot be saved back", () => {
    for (const span of ["«BOT_TOKEN»", "«_x1»", "«ProgramFiles(x86)»", "«BASH_FUNC_x%%»"]) {
      expect(
        fabric.editorGate({ existing: true, article: { ...article, body: `use ${span} now` } }),
      ).toEqual(hiddenText);
      expect(
        fabric.editorGate({ existing: true, article: { ...article, title: `use ${span}` } }),
      ).toEqual(hiddenText);
    }
  });

  test("a value hidden for its name cannot be saved back either", () => {
    const body = `{"password": "${["[redac", "ted]"].join("")}"}`;
    expect(fabric.editorGate({ existing: true, article: { ...article, body } })).toEqual(
      hiddenText,
    );
  });

  test("the marks are the ones the server leaves, but for a space in a name", () => {
    const pattern = (path: string): string => {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      return /\nconst MARK_RE = (\/.+\/);\n/.exec(source)?.[1] ?? `no MARK_RE in ${path}`;
    };
    const server = pattern("../../hangar-server/src/masked-values.ts");
    expect(server).toContain("«[^«»]+»");
    expect(pattern("../assets/js/ui/marks.js")).toBe(server.replace("«[^«»]+»", "«[^«»\\s]+»"));
    expect(pattern("../assets/js/ui/marks.js")).toStartWith("/");
  });

  test("a quotation in spaced guillemets is ordinary text", () => {
    const body = "Elle a dit « bonjour » et «\u00a0merci\u00a0».";
    expect(fabric.editorGate({ existing: true, article: { ...article, body } }).canSave).toBe(true);
  });

  test("a whole, unmasked read can be saved", () => {
    expect(fabric.editorGate({ existing: true, article })).toEqual({
      canSave: true,
      status: null,
      why: null,
    });
  });
});

describe("wikiControls", () => {
  test("a local wiki keeps the editor and every row verb", () => {
    expect(fabric.wikiControls("local")).toEqual({
      editor: true,
      rowEdit: true,
      rowArchive: true,
      notice: null,
    });
  });

  test("a Thredz wiki gets the notice in their place", () => {
    expect(fabric.wikiControls("thredz")).toEqual({
      editor: false,
      rowEdit: false,
      rowArchive: false,
      notice: "thredz",
    });
  });

  test("an unknown owner is not treated as local, nor is a missing answer", () => {
    for (const authority of ["unknown", undefined]) {
      expect(fabric.wikiControls(authority)).toEqual({
        editor: false,
        rowEdit: false,
        rowArchive: false,
        notice: "unknown",
      });
    }
  });
});

describe("wikiNoticeCopy", () => {
  test("rows on a Thredz harness are called local copies, and the link stays", () => {
    const copy = fabric.wikiNoticeCopy("thredz", true);
    expect(copy.sentence).toBe("This harness keeps its wiki in Thredz.");
    expect(copy.rowsLine).toBe("Articles listed here are local copies, not the Thredz wiki.");
    expect(copy.linksToThredz).toBe(true);
  });

  test("with no rows there is nothing to explain", () => {
    expect(fabric.wikiNoticeCopy("thredz", false).rowsLine).toBe(null);
    expect(fabric.wikiNoticeCopy("unknown", false).rowsLine).toBe(null);
  });

  test("an unknown owner says what the rows are and links nowhere", () => {
    const copy = fabric.wikiNoticeCopy("unknown", true);
    expect(copy.rowsLine).toBe("Articles listed here come from this harness's local store.");
    expect(copy.linksToThredz).toBe(false);
  });
});

describe("the memory screens' layout at narrow widths", () => {
  const css = readFileSync(join(import.meta.dir, "..", "assets", "hangar.css"), "utf8");
  const rule = (selector: string): string => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start).toBeGreaterThan(-1);
    return css.slice(start, css.indexOf("}", start));
  };

  test("the bars that carry their fields and buttons wrap", () => {
    expect(rule(".filter-bar")).toContain("flex-wrap: wrap");
    expect(rule(".editor-actions")).toContain("flex-wrap: wrap");
  });

  test("the page header wraps, and an action never demands more than its card", () => {
    expect(rule(".app-header")).toContain("flex-wrap: wrap");
    expect(rule(".job-action")).toContain("max-width: 100%");
  });
});

describe("factCountLabel", () => {
  test("a count nobody could take is unknown, and zero is a count", () => {
    expect(overview.factCountLabel(null)).toBe("unknown");
    expect(overview.factCountLabel(0)).toBe("0");
    expect(overview.factCountLabel(12)).toBe("12");
  });
});

describe("the memory screens name only commands that run", () => {
  const VIEWS = join(import.meta.dir, "..", "assets", "js", "views");
  const source = [
    "knowledge-items.js",
    "knowledge-summary.js",
    "knowledge-wiki.js",
    "memory-fabric.js",
    "overview.js",
  ]
    .map((name) => readFileSync(join(VIEWS, name), "utf8"))
    .join("\n");

  test("no command that never existed, and no dream verb without its spec", () => {
    for (const fake of [
      "crewhaus remember",
      // `wiki write` exists, with its flags; a bare one never ran.
      'crewhaus wiki write"',
      "crewhaus wiki write <slug>\n",
      "crewhaus /focus",
      "crewhaus run (then",
      "crewhaus run (the agent",
      '"crewhaus dream run"',
      '"crewhaus dream init"',
    ]) {
      expect(`${fake}: ${source.includes(fake)}`).toBe(`${fake}: false`);
    }
  });

  test("the empty wiki names the real write command, flags and all", () => {
    expect(source).toContain('"crewhaus wiki write <slug> --body-file <file> --expect 0"');
  });

  test("the scan read the real views", () => {
    expect(source.split("crewhaus wiki write <slug>").length - 1).toBe(1);
    expect(source).toContain('jobButton("Run now", ctx.id, "dream-run"');
    expect(source.split('cliTwin("crewhaus compile")').length - 1).toBe(1);
  });
});
