import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AREA_RUNTIMES,
  activationGates,
  compositionProblems,
  delegatedActions,
  retireRevokers,
} from "./areas";
import { CORE_RUNTIME } from "./core-runtime";
import type {
  ActivationGate,
  AreaRuntime,
  DelegatedAction,
  Executor,
  RetireRevoker,
} from "./executor";
import { IDENTITY, fakeProbe, removeTempDirs, tempDir } from "./test-helpers";
import { wireControl } from "./wire";

afterAll(removeTempDirs);

const noop: Executor = async () => ({ state: "succeeded" });

function wireWith(areas: readonly AreaRuntime[]) {
  return () =>
    wireControl(
      {
        hangarRoot: tempDir(),
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity: IDENTITY,
        probe: fakeProbe(),
      },
      { mode: "direct", areas },
    );
}

describe("the composition", () => {
  test("the shipped composition passes, and the core registers daemon control, activation and decisions", () => {
    expect(compositionProblems(AREA_RUNTIMES)).toEqual([]);
    expect(AREA_RUNTIMES.map((runtime) => runtime.area)).toEqual([
      "core",
      "creation",
      "delegation",
      "integrations",
      "knowledge",
      "runtime",
    ]);
    expect(Object.keys(CORE_RUNTIME.executors ?? {}).sort()).toEqual([
      "controls.disable",
      "controls.drain",
      "controls.enable",
      "controls.pause",
      "controls.restart",
      "controls.resume",
      "controls.start",
      "controls.stop",
      "decisions.defer",
      "decisions.resolve",
      "decisions.supersede",
      "deployments.activate",
      "rules.create",
      "rules.revoke",
    ]);
    expect(Object.keys(CORE_RUNTIME.reconcilers ?? {}).sort()).toEqual([
      "auth.device.decide",
      "controls.disable",
      "controls.enable",
      "controls.pause",
      "controls.restart",
      "controls.resume",
      "controls.retire",
      "controls.start",
      // Asked by the reconcile sweep only: recovery runs a resolve again instead.
      "decisions.resolve",
      "decisions.supersede",
      "deployments.activate",
      "deployments.prepare",
      "deployments.rollback",
      "rules.create",
      // The run commands run inline; the sweep reads the run ledger.
      "runs.cancel",
      "runs.create",
      "runs.resume",
    ]);
    // The decision kinds and the operator controls act on records alone: dispatched with
    // no supervisor.
    expect([...(CORE_RUNTIME.unsupervised ?? [])].sort()).toEqual([
      "controls.disable",
      "controls.enable",
      "controls.pause",
      "controls.resume",
      "decisions.defer",
      "decisions.resolve",
      "decisions.supersede",
      "rules.create",
      "rules.revoke",
    ]);
    expect(activationGates(AREA_RUNTIMES).map((gate) => gate.name)).toEqual([
      "protected-environment",
      "rehearsal",
      "connections",
      "authority",
      "decisions",
      "spend",
    ]);
    // The creation area's revoker ends the harness's repository bindings, the delegation
    // area's every rule with the harness, the integrations area's its GitHub leases, and the
    // runtime area's closes its worktrees; the next area to register one changes this on
    // purpose.
    expect(retireRevokers(AREA_RUNTIMES).map((revoker) => revoker.name)).toEqual([
      "repository-bindings",
      "delegations",
      "github-leases",
      "workspaces",
    ]);
    // The runtime area registers merging a harness's own pull requests, and nothing else is
    // delegable yet; its decision kind, claim and gates are the vocabulary's own.
    expect(delegatedActions(AREA_RUNTIMES).map((a) => a.action)).toEqual(["merge"]);
    const [merge] = delegatedActions(AREA_RUNTIMES);
    expect(merge?.decisionKind).toBe("merge");
    expect(merge?.executeKind).toBe("work.merge");
    expect(merge?.rollbackKind).toBe("work.revert");
    expect(merge?.requiredGates).toEqual([
      "scope",
      "host",
      "acceptance",
      "held_out",
      "one_at_a_time",
    ]);
    expect(wireWith(AREA_RUNTIMES)).not.toThrow();
  });

  test("a retire revoker name registered twice is refused, naming both areas", () => {
    const revoker: RetireRevoker = {
      name: "delegation-rules",
      plan: async () => [],
      revoke: async () => [],
    };
    expect(
      compositionProblems([
        CORE_RUNTIME,
        { area: "people", retireRevokers: [revoker] },
        { area: "quality", retireRevokers: [revoker] },
      ]),
    ).toEqual([
      'retire revoker "delegation-rules" registered twice (areas "people" and "quality")',
    ]);
    expect(
      retireRevokers([CORE_RUNTIME, { area: "people", retireRevokers: [revoker] }]).map(
        (r) => r.name,
      ),
    ).toEqual(["delegation-rules"]);
  });

  test("an activation gate registered twice is refused, naming it", () => {
    const gate: ActivationGate = { name: "quality", check: async () => ({ ok: true }) };
    expect(
      compositionProblems([
        CORE_RUNTIME,
        { area: "core", activationGates: [gate] },
        { area: "core", activationGates: [gate] },
      ]),
    ).toEqual(['activation gate "quality" registered twice (areas "core" and "core")']);
  });

  test("the core's protected-environment gate must run first", () => {
    const early: ActivationGate = { name: "quality", check: async () => ({ ok: true }) };
    expect(compositionProblems([{ area: "core", activationGates: [early] }, CORE_RUNTIME])).toEqual(
      ['the core\'s "protected-environment" activation gate is not first'],
    );
  });

  test("a composition without the core's protected-environment gate is refused, naming it", () => {
    const missing = 'the core\'s "protected-environment" activation gate is missing';
    const quality: ActivationGate = { name: "quality", check: async () => ({ ok: true }) };
    const { activationGates: _gates, ...coreWithoutGate } = CORE_RUNTIME;
    expect(compositionProblems([coreWithoutGate])).toEqual([missing]);
    expect(compositionProblems([{ ...coreWithoutGate, activationGates: [quality] }])).toEqual([
      missing,
    ]);
    // A gate of that name from another area is not the core's.
    const lookalike: ActivationGate = {
      name: "protected-environment",
      check: async () => ({ ok: true }),
    };
    expect(
      compositionProblems([coreWithoutGate, { area: "quality", activationGates: [lookalike] }]),
    ).toContain(missing);
    expect(wireWith([coreWithoutGate])).toThrow(missing);
  });

  test("a kind registered twice is refused, naming it", () => {
    const twice: AreaRuntime = { area: "core", executors: { "controls.stop": noop } };
    expect(wireWith([CORE_RUNTIME, twice])).toThrow(
      'executor for "controls.stop" registered twice (areas "core" and "core")',
    );
  });

  test("a kind no area module declares is refused, naming it", () => {
    expect(wireWith([{ area: "core", executors: { "controls.nope": noop } }])).toThrow(
      'executor for unknown command kind "controls.nope"',
    );
    expect(wireWith([{ area: "core", executors: { "legacy.setPin": noop } }])).toThrow(
      'unknown command kind "legacy.setPin"',
    );
  });

  test("an area with no module is refused, naming it", () => {
    expect(wireWith([CORE_RUNTIME, { area: "nowhere" }])).toThrow('area "nowhere" has no module');
  });

  test("a kind not safe to repeat with an executor and no reconciler is refused, naming it", () => {
    expect(wireWith([{ area: "core", executors: { "controls.start": noop } }])).toThrow(
      '"controls.start" is not safe to repeat and has an executor but no reconciler',
    );
    // A kind that is safe to repeat needs none.
    expect(
      wireWith([
        {
          area: "core",
          executors: { "controls.stop": noop },
          activationGates: CORE_RUNTIME.activationGates ?? [],
        },
      ]),
    ).not.toThrow();
  });

  test("a delegated action named twice, resolving another kind, or acting through a kind with no executor is refused", () => {
    const action: DelegatedAction = {
      action: "merge",
      decisionKind: "merge",
      gates: {},
      requiredGates: [],
      scopeOf: () => undefined,
      inScope: () => false,
      oneAtATime: () => true,
      planRollback: async () => undefined,
      currentRevision: async () => undefined,
      signals: async () => "unknown",
      signalIds: [],
      watchMs: () => 0,
      previewTerms: async () => [],
      executeKind: "quality.changes.withdraw",
      rollbackKind: "quality.changes.decline",
    };
    const served: AreaRuntime = {
      area: "quality",
      executors: { "quality.changes.withdraw": noop, "quality.changes.decline": noop },
    };
    // The shipped merge action stands aside: the planted one is checked on its own.
    const shipped = AREA_RUNTIMES.map((area) =>
      area.delegatedActions === undefined ? area : { ...area, delegatedActions: [] },
    );
    expect(
      compositionProblems([...shipped, served, { area: "quality", delegatedActions: [action] }]),
    ).toEqual([]);
    expect(
      compositionProblems([
        ...shipped,
        served,
        { area: "quality", delegatedActions: [action] },
        { area: "people", delegatedActions: [action] },
      ]),
    ).toEqual(['delegated action "merge" registered twice (areas "quality" and "people")']);
    expect(
      compositionProblems([
        ...shipped,
        served,
        {
          area: "quality",
          delegatedActions: [{ ...action, decisionKind: "change-adoption" as never }],
        },
      ]),
    ).toEqual([
      'delegated action "merge" resolves "change-adoption", which no rule may resolve (area "quality")',
    ]);
    expect(
      compositionProblems([
        ...shipped,
        served,
        { area: "quality", delegatedActions: [{ ...action, decisionKind: "rollout" }] },
      ]),
    ).toEqual(['delegated action "merge" does not claim "rollout" (area "quality")']);
    expect(
      compositionProblems([
        ...shipped,
        { area: "quality", delegatedActions: [{ ...action, rollbackKind: "quality.nope" }] },
      ]),
    ).toEqual([
      'delegated action "merge" acts through "quality.changes.withdraw", which has no executor (area "quality")',
      'delegated action "merge" acts through "quality.nope", which no module declares (area "quality")',
    ]);
  });

  test("every problem is named in one error", () => {
    const problems = compositionProblems([
      { area: "nowhere", executors: { "controls.nope": noop, "controls.start": noop } },
    ]);
    expect(problems).toHaveLength(4);
    expect(problems).toContain('the core\'s "protected-environment" activation gate is missing');
  });
});

describe("areas.ts keeps one guarded placeholder per area", () => {
  const AREAS = [
    "ATTENTION",
    "COMPILER",
    "HOME",
    "INSPECTION",
    "PEOPLE",
    "QUALITY",
    "VERIFICATION",
  ];
  // A Windows checkout may carry CRLF line ends.
  const lines = readFileSync(join(import.meta.dir, "areas.ts"), "utf8").split(/\r?\n/);

  test("seven commented imports and seven commented list entries, each between blank lines", () => {
    const imports = lines
      .map((line, at) => ({ line, at }))
      .filter(({ line }) =>
        /^\/\/ import \{ [A-Z]+_RUNTIME \} from "\.\/areas\/[a-z]+";$/.test(line),
      );
    const entries = lines
      .map((line, at) => ({ line, at }))
      .filter(({ line }) => /^ {2}\/\/ [A-Z]+_RUNTIME,$/.test(line));
    expect(imports).toHaveLength(7);
    expect(entries).toHaveLength(7);
    expect(imports.map(({ line }) => line.split(" ")[3])).toEqual(AREAS.map((a) => `${a}_RUNTIME`));
    expect(entries.map(({ line }) => line.trim().slice(3, -1))).toEqual(
      AREAS.map((a) => `${a}_RUNTIME`),
    );
    for (const { at } of [...imports, ...entries]) {
      expect(lines[at - 1]?.trim()).toBe("");
      // The list's last placeholder closes it.
      expect(lines[at + 1]?.trim()).toMatch(/^(\]|$)/);
    }
  });
});
