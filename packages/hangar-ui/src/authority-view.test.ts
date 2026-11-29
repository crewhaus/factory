/**
 * Setup › Authority (#517): the five rows with the agreement's own words, the ship row's
 * link to Setup › Delegations, the "on this computer" line only the owner can change, the
 * preview table in its own scroll container, and the module embedded through the attention
 * area's embed file. DOM only by `createElement` and `textContent`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { SETUP } from "../assets/js/sections/setup.js";
import {
  AUTHORITY_COPY,
  PRESET_WORDS,
  authorityModel,
  checksEdit,
  conflictLines,
  previewRows,
  previewSummary,
  savedChecksLine,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/authority.js";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "authority.js"),
  "utf8",
);
const EMBED = readFileSync(join(import.meta.dir, "embed", "attention.ts"), "utf8");
// The agreement's own words, where the server takes them from.
const AGREEMENT = readFileSync(
  join(import.meta.dir, "..", "..", "permission-engine", "src", "authority", "index.ts"),
  "utf8",
);
const SHIP_ROW = {
  merge: "Merge or deploy — Asks a person, unless the owner delegates it",
  spend: "Spend more — Always asks",
};

const BODY = {
  present: true,
  note: "The active agreement.",
  verb: "crewhaus permissions classes --harness hrn_0123456789abcdef",
  preset: { id: "prepare", label: "Prepare", describe: "Also drafts." },
  rows: [
    {
      class: "research",
      label: "Research and read",
      policy: "auto",
      policyText: "Runs on its own",
      limits: ["Only this workspace"],
      otherwise: "Anything else asks",
    },
    {
      class: "draft",
      label: "Draft and build",
      policy: "auto",
      policyText: "Runs on its own",
      limits: ["Only inside a sandbox"],
      otherwise: "Anything else asks",
    },
    {
      class: "publish",
      label: "Open pull requests and post updates",
      policy: "ask",
      policyText: "Asks first",
      limits: ["Nowhere on its own"],
      otherwise: "Anything else asks",
    },
    {
      class: "ship",
      label: "Merge, deploy or spend more",
      policy: "ask",
      policyText: "Always asks",
      limits: [SHIP_ROW.merge, SHIP_ROW.spend],
      otherwise: "Asks a person",
    },
    {
      class: "govern",
      label: "Change purpose, permissions or protected checks",
      policy: "owner",
      policyText: "Owner only",
      limits: ["Only the owner changes these"],
      otherwise: "Asks the owner",
    },
  ],
  decisions: [{ class: "ship", text: "Decide within 4 hours. If no one does: refuse it." }],
  checksOnThisComputer: true,
  conflicts: [{ setting: "alwaysAllow Bash", agreement: "alwaysAsk Bash", class: "publish" }],
  fallbackNote:
    "Fallbacks apply while Home is running, and whenever someone acts on the request after its deadline.",
};

describe("the model", () => {
  test("five rows in order; the ship row reads the agreement's words and links to Delegations", () => {
    const model = authorityModel({ ...BODY, you: { edit: true } });
    expect(model.rows.map((r: { id: string }) => r.id)).toEqual([
      "research",
      "draft",
      "publish",
      "ship",
      "govern",
    ]);
    const ship = model.rows.find((r: { id: string }) => r.id === "ship");
    expect(ship.limits).toEqual([
      "Merge or deploy — Asks a person, unless the owner delegates it",
      "Spend more — Always asks",
    ]);
    expect(ship.delegations).toBe(true);
    expect(SOURCE).toContain('hrefHarness(ctx.id, "setup", "delegations")');
    expect(model.rows.filter((r: { delegations: boolean }) => r.delegations)).toHaveLength(1);
    // Status is never colour alone: each policy has a mark and words.
    for (const row of model.rows) expect(row.mark).not.toBe("");
    expect(model.decisions).toEqual([
      {
        label: "Merge, deploy or spend more",
        text: "Decide within 4 hours. If no one does: refuse it.",
      },
    ]);
    expect(model.conflicts).toEqual([
      "The setting alwaysAllow Bash decides before the agreement's alwaysAsk Bash.",
    ]);
  });

  test("the 'on this computer' line is disabled for anyone but the owner", () => {
    expect(authorityModel({ ...BODY, you: { edit: true } }).checks).toEqual({
      checked: true,
      known: true,
      disabled: false,
    });
    expect(authorityModel({ ...BODY, you: { edit: false } }).checks.disabled).toBe(true);
    expect(authorityModel(BODY).checks.disabled).toBe(true);
    expect(AUTHORITY_COPY.checksLine).toBe("Runs your project's checks on this computer");
  });

  test("the line's edit is one leaf of the agreement, through the spec's guarded edit", () => {
    expect(checksEdit(true)).toEqual([
      {
        path: ["permissions", "authority", "classes", "draft", "checks_on"],
        value: "this-computer",
      },
    ]);
    expect(checksEdit(false)[0].value).toBe("sandbox");
    expect(SOURCE).toContain("api.specDiff");
    expect(SOURCE).toContain("api.specEdit");
    expect(SOURCE).toContain('level: "typed"');
  });

  test("the presets say what the agreement says", () => {
    expect(PRESET_WORDS.map((p: { id: string }) => p.id)).toEqual([
      "observe",
      "prepare",
      "operate",
    ]);
    for (const preset of PRESET_WORDS) {
      expect(AGREEMENT).toContain(`label: "${preset.label}"`);
      // The server's copy may wrap; its words are the same.
      expect(AGREEMENT.replace(/"\s*\+?\s*\n\s*"/g, "").replace(/\s+/g, " ")).toContain(
        preset.describe,
      );
    }
    expect(AGREEMENT).toContain(`merge: "${SHIP_ROW.merge}"`);
    expect(AGREEMENT).toContain(`spend: "${SHIP_ROW.spend}"`);
  });

  test("the preview's rows say what each rule does and what decides first", () => {
    const rows = previewRows({
      rows: [
        {
          rule: { type: "alwaysAllow", pattern: "Bash(bun test *)" },
          class: "draft",
          source: "agreement",
          allows: "Runs bun test on its own",
          overriddenBy: ["alwaysDeny Bash(bun test *) (yaml)"],
        },
      ],
    });
    expect(rows).toEqual([
      {
        rule: "alwaysAllow Bash(bun test *)",
        kind: "draft",
        allows: "Runs bun test on its own",
        outranks: "Decided first by alwaysDeny Bash(bun test *) (yaml)",
      },
    ]);
    expect(previewRows({})).toEqual([]);
  });

  test("an agreement that cannot be read leaves the line unknown, never off", () => {
    const model = authorityModel({ ...BODY, present: false, checksOnThisComputer: null });
    expect(model.checks).toMatchObject({ checked: false, known: false });
    expect(AUTHORITY_COPY.unknown).toContain("unknown");
    // With nothing in force, the screen shows the note and no rows or box.
    expect(SOURCE).toContain("if (!model.present) {");
  });

  test("a saved line says so until the active build holds it, and the redraw keeps it", () => {
    expect(savedChecksLine(true, false)).toBe(AUTHORITY_COPY.savedOn);
    expect(savedChecksLine(false, true)).toBe(AUTHORITY_COPY.savedOff);
    expect(savedChecksLine(true, true)).toBeNull();
    expect(savedChecksLine(null, false)).toBeNull();
    // The message goes into the redrawn status region, and focus back to the box.
    expect(SOURCE).toContain("await redraw({ saved: wanted })");
    expect(SOURCE).toContain("box.focus({ preventScroll: true })");
  });

  test("the preview says the server's own reason when there is nothing to preview", () => {
    const note = "The spec does not compile, so there is nothing to preview (bad).";
    expect(previewSummary({ present: false, note, rows: [] })).toEqual({ text: note, rows: [] });
    expect(previewSummary({ present: false, rows: [] }).text).toBe(AUTHORITY_COPY.previewNone);
    const some = previewSummary({
      present: true,
      rows: [{ rule: { type: "alwaysAllow", pattern: "Read(**)" }, class: "research" }],
    });
    expect(some.text).toBe("1 permission.");
    expect(some.rows).toHaveLength(1);
    expect(
      conflictLines([
        {
          setting: { type: "alwaysAllow", pattern: "Bash", source: "settings" },
          agreement: { type: "alwaysAsk", pattern: "Bash" },
        },
      ]),
    ).toEqual(["The setting alwaysAllow Bash decides before the agreement's alwaysAsk Bash."]);
  });

  test("nothing present says so, and offers no edit", () => {
    const model = authorityModel({ present: false, note: "No agreement is active.", rows: [] });
    expect(model).toMatchObject({
      present: false,
      note: "No agreement is active.",
      canEdit: false,
    });
  });
});

describe("the module", () => {
  test("builds DOM by createElement and textContent only, with labelled controls", () => {
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE).not.toContain(banned);
    }
    // The wide table scrolls inside its own region; results are announced politely.
    expect(SOURCE).toContain('class: "table-scroll"');
    expect(SOURCE).toContain('"aria-label": "Permissions this creates"');
    expect(SOURCE).toContain('"aria-live": "polite"');
    expect(SOURCE).toContain('el("legend"');
    expect(SOURCE.match(/el\("label", \{ for: id/g)?.length).toBe(2);
  });

  test("Setup lists it under Limits, before Delegations, and it ships through the attention embed", () => {
    const views = SETUP.views as readonly { id: string; group: string; rest?: boolean }[];
    const at = views.findIndex((v) => v.id === "authority");
    expect(at).toBeGreaterThan(-1);
    expect(views[at + 1]?.id).toBe("delegations");
    expect(views[at]).toMatchObject({ group: "Limits", rest: true });
    expect(EMBED).toContain(
      'import authorityViewJs from "../../assets/js/views/authority.js" with { type: "text" }',
    );
    expect(EMBED).toContain('"/assets/js/views/authority.js"');
  });
});
