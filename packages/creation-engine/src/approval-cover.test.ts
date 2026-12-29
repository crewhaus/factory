/**
 * An approval as this engine freezes it, held against what the check of a build before it is
 * activated makes of it; and the shapes this engine offers, against those that can be rehearsed.
 */
import { describe, expect, test } from "bun:test";
import { REHEARSABLE_SHAPES } from "@crewhaus/control-contract";
import {
  agreementRows,
  agreementToEdits,
  changesOutside,
  ownersChanges,
  ownersSettings,
  withValues,
} from "@crewhaus/control-service/agreement-view";
import { applySpecEdits } from "@crewhaus/spec-patch";
import { approvalRefOf, approvalText } from "./approval";
import { OUTCOMES } from "./catalog";

test("what an owner approves in a setup covers the spec that approving it writes", () => {
  const base =
    "name: s\ntarget: cli\nagent:\n  model: claude-sonnet-4-6\n  instructions: x\nbudget:\n  usd: 5\npermissions:\n  authority: { preset: observe }\n";
  const wanted = withValues(agreementRows(base), {
    preset: "operate",
    budget: 40,
    intent: { purpose: "Keep it well.", outcomes: ["Fewer bugs"] },
  });
  const { yaml } = applySpecEdits(base, agreementToEdits(wanted));
  // A setup freezes the rows of the spec it chose, as the agreement reads them.
  const pending = ["preset", "budget", "intent"] as const;
  const ref = approvalRefOf(approvalText("crs_1", base, pending, agreementRows(yaml)));
  if (ref === undefined) throw new Error("no approval");
  const changes = ownersChanges(base, yaml);
  expect(changes).toEqual(expect.arrayContaining(["budget.usd", "intent.purpose"]));
  // Each value that changed, and no place that only holds one.
  const uncovered = changesOutside(changes, yaml, []);
  expect(uncovered).toEqual(expect.arrayContaining(["budget.usd", "intent.purpose"]));
  expect(uncovered).not.toContain("intent");
  expect(changesOutside(changes, yaml, [ref])).toEqual([]);
  expect(changesOutside(ownersSettings(yaml), yaml, [ref])).toEqual([]);
  const edited = yaml.replace("Keep it well.", "Do more.");
  expect(changesOutside(ownersSettings(edited), edited, [ref])).toContain("intent.purpose");
});

describe("an approval covers its own rows and nothing beside them", () => {
  /** An approval of these rows, with the values this spec gives them. */
  const approve = (yaml: string, rows: readonly string[]) => {
    const text = approvalText("crs_1", yaml, rows as never, agreementRows(yaml));
    const ref = approvalRefOf(text);
    if (ref === undefined) throw new Error("no approval");
    return ref;
  };

  test("a row above a setting, or beside it, says nothing of it", () => {
    const draft = (more: string) =>
      `name: s\ntarget: cli\nagent: { model: m/x, instructions: x }\npermissions:\n  authority:\n    preset: prepare\n    classes:\n      draft: { commands: [make]${more} }\n`;
    const [before, after] = [draft(""), draft(", checks_on: this-computer")];
    const row = "as-written:permissions.authority.classes.draft";
    const ref = approve(after, [row]);
    // The row shows the draft's other keys, and not where its checks run.
    expect(changesOutside(ownersChanges(before, after), after, [ref])).toEqual([
      "permissions.authority.classes.draft.checks_on",
    ]);
    expect(
      changesOutside(ownersChanges(before, after), after, [approve(after, [row, "local-checks"])]),
    ).toEqual([]);
    // What it does show, it covers.
    const more = before.replace("[make]", "[make, lint]");
    const changed = ownersChanges(before, more);
    expect(
      changed.some((path) => path.startsWith("permissions.authority.classes.draft.commands")),
    ).toBe(true);
    expect(changesOutside(changed, more, [approve(more, [row])])).toEqual([]);
    // A setting no row shows is nobody's to have approved.
    const shown = agreementRows(after).map((r) => r.id);
    expect(changesOutside(["hooks.0.command"], after, [approve(after, shown)])).toEqual([
      "hooks.0.command",
    ]);
  });

  test("the same tool in another step is another value", () => {
    const steps = (first: string, second: string) =>
      `name: w\ntarget: workflow\nmodel: m/x\nsteps:\n  - { name: s, instructions: Go., tools: [${first}] }\n  - { name: t, instructions: Go., tools: [${second}] }\n`;
    const [before, approved, moved] = [
      steps("read", "read"),
      steps("read, bash", "read"),
      steps("read", "read, bash"),
    ];
    const ref = approve(approved, ["tools"]);
    expect(changesOutside(ownersChanges(before, approved), approved, [ref])).toEqual([]);
    const left = changesOutside(ownersChanges(before, moved), moved, [ref]);
    expect(left.some((path) => path.startsWith("steps.1.tools"))).toBe(true);
  });
});

test("no outcome a person can choose is of a shape that cannot be rehearsed", () => {
  const shapes = OUTCOMES.flatMap((o) => o.shapes.map((shape) => [o.id, shape] as const));
  expect(shapes.length).toBeGreaterThanOrEqual(OUTCOMES.length);
  for (const [id, shape] of shapes) {
    expect([id, (REHEARSABLE_SHAPES as readonly string[]).includes(shape)]).toEqual([id, true]);
  }
});
