/**
 * `crewhaus budget show|history|extend` (#516): a harness's spending period read from its
 * spec and its ledger, and raised by a person, through the control service, as a
 * receipted command that works with Home stopped.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  foldBudget,
  openBudgetLedger,
  periodOf,
  readBudgetState,
} from "@crewhaus/control-records/budget";
import { AREA_RUNTIMES, type ControlService, wireControl } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { atDispatch } from "./__test__/at-dispatch";
import { governedHome, linkMember, project, removeGovernedDirs } from "./__test__/governed";
import {
  optimizeEvalPeriodMeter,
  optimizeSpendLedger,
  readSpecPeriod,
  readSpecPeriodText,
  runBudgetCommand,
  runBudgetOptions,
  specPeriodOf,
} from "./budget-cmd";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  removeGovernedDirs();
});
const temp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `budget-cmd-${label}-`));
  roots.push(dir);
  return dir;
};

const IDENTITY = { username: "sam", hostname: "laptop" } as const;
const NOW = Date.parse("2026-11-18T12:00:00.000Z");

function harness(budget: string | undefined): string {
  const dir = temp("h");
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    `name: spend\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\n${budget ?? ""}`,
  );
  return dir;
}

function setup(budget: string | undefined) {
  const dir = harness(budget);
  const hangarRoot = temp("hangar");
  const service: ControlService = wireControl(
    {
      hangarRoot,
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
      identity: IDENTITY,
      probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
    },
    { mode: "direct", areas: AREA_RUNTIMES },
  );
  const env = {
    CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    HOME: hangarRoot,
  };
  const run = (argv: readonly string[], extra: Record<string, string> = {}) =>
    atDispatch(["budget", ...argv], { ...env, ...extra }, () =>
      runBudgetCommand(argv, {
        env: { ...env, ...extra },
        cwd: dir,
        now: () => NOW,
        control: () => service,
      }),
    );
  return { dir, run };
}

const PERIOD = "budget:\n  usd: 5\n  period: {every: month, usd: 10}\n";

describe("crewhaus budget", () => {
  test("without a period, show says why and extend refuses", async () => {
    const { run } = setup(undefined);
    const show = await run(["show"]);
    expect(show.exitCode).toBe(0);
    expect(show.lines.join("\n")).toContain("No spending limit for a period");
    const extend = await run(["extend", "--usd", "5", "--reason", "incident"]);
    expect(extend.exitCode).toBe(EXIT_FOR_ERROR.conflict);
  });

  test("a directory with no spec is not a harness: every verb refuses, never 'no limit'", async () => {
    const empty = temp("empty");
    const run = (argv: readonly string[]) =>
      runBudgetCommand(argv, { env: { HOME: empty }, cwd: empty, now: () => NOW });
    for (const argv of [["show"], ["history"], ["extend", "--usd", "5", "--reason", "other"]]) {
      const out = await run(argv);
      expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.not_found]);
      expect(out.lines.join("\n")).toContain("no harness here (no crewhaus.yaml)");
      expect(out.lines.join("\n")).not.toContain("No spending limit");
    }
  });

  test("a spec whose period cannot be used refuses naming the problem, never 'no limit'", async () => {
    for (const budget of [
      "budget:\n  usd: 5\n  period: {every: month, usd: 10, timezone: Mars/Olympus}\n",
      "budget: [unclosed\n",
    ]) {
      const { run } = setup(budget);
      for (const argv of [["show"], ["extend", "--usd", "5", "--reason", "other"]]) {
        const out = await run(argv);
        expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.invalid]);
        const text = out.lines.join("\n");
        expect(text).toContain("could not be read, so its spending limit is unknown");
        expect(text).toContain("crewhaus lint crewhaus.yaml");
        expect(text).not.toContain("No spending limit");
      }
    }
    // The optimizer's reader answers no ledger, as before.
    expect(
      specPeriodOf(
        harness("budget:\n  usd: 5\n  period: {every: month, usd: 10, timezone: Mars/Olympus}\n"),
      ),
    ).toBeUndefined();
  });

  test("the renewal day is read in the period's own zone", async () => {
    const { run } = setup(
      "budget:\n  usd: 5\n  period: {every: month, usd: 10, timezone: Europe/Berlin}\n",
    );
    const show = await run(["show"]);
    expect(show.exitCode).toBe(0);
    // A Berlin month renews at local midnight on 1 Dec (23:00 UTC on 30 Nov).
    expect(show.lines.join("\n")).toContain("It renews on 1 Dec 2026.");
  });

  test("show prints this period's spend, unknown calls and the renewal", async () => {
    const { dir, run } = setup(PERIOD);
    const def = specPeriodOf(dir);
    expect(def).toEqual({ every: "month", usdMicros: 10_000_000 });
    const ledger = openBudgetLedger(dir, def as NonNullable<typeof def>, { now: () => NOW });
    await ledger.reserve({ id: "rsv_a", usdMicros: 10 });
    await ledger.settle({ id: "rsv_a", usdMicros: 1_200_000 });
    await ledger.reserve({ id: "rsv_b", usdMicros: 10 });
    await ledger.settle({ id: "rsv_b", usdMicros: null });
    const out = await run(["show"]);
    expect(out.lines[0]).toBe("Spending limit this month: $1.20 + unknown of $10.00 used.");
    expect(out.lines.join("\n")).toContain("crewhaus models audit");
    expect(out.lines.join("\n")).toContain("It renews on 1 Dec 2026.");
    const json = JSON.parse((await run(["show", "--json"])).lines.join("\n"));
    expect(json.fold.unknownCalls).toBe(1);
    expect((await run(["history"])).lines).toEqual(["No period has closed yet."]);
  });

  test("extend raises the current period with a receipt, and clears a used-up period", async () => {
    const { dir, run } = setup(PERIOD);
    const def = specPeriodOf(dir) as NonNullable<ReturnType<typeof specPeriodOf>>;
    const ledger = openBudgetLedger(dir, def, { now: () => NOW });
    await ledger.reserve({ id: "rsv_a", usdMicros: 10 });
    await ledger.settle({ id: "rsv_a", usdMicros: 10_000_000 });
    expect((await ledger.reserve({ id: "rsv_b", usdMicros: 10 })).admit).toBe(false);
    expect(readBudgetState(dir).state).toBe("present");
    const out = await run(["extend", "--usd", "50", "--reason", "planned-work"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe("Raised by $50.00 for this month. It resets on 1 Dec 2026.");
    expect(out.lines[1]).toMatch(/^receipt cmd_/);
    expect(foldBudget(dir, def, NOW).extensionsUsdMicros).toBe(50_000_000);
    expect(readBudgetState(dir).state).toBe("absent");
  });

  test("extend refuses a stale period, a bad amount, an unknown reason and an agent's tool", async () => {
    const { dir, run } = setup(PERIOD);
    const def = specPeriodOf(dir) as NonNullable<ReturnType<typeof specPeriodOf>>;
    const stale = await run([
      "extend",
      "--usd",
      "5",
      "--reason",
      "incident",
      "--expect",
      "month-2026-10-01",
    ]);
    expect(stale.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(stale.lines[0]).toContain(periodOf(def, NOW).periodId);
    for (const usd of ["0", "-5", "1.234", "lots"]) {
      expect((await run(["extend", "--usd", usd, "--reason", "incident"])).exitCode).toBe(
        EXIT_FOR_ERROR.invalid,
      );
    }
    expect((await run(["extend", "--usd", "5", "--reason", "because"])).exitCode).toBe(
      EXIT_FOR_ERROR.invalid,
    );
    const agent = await run(["extend", "--usd", "5", "--reason", "incident"], {
      CREWHAUS_AGENT_TOOL: "Bash",
    });
    expect(agent.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    // So does a command Home runs for someone it did not decide is the owner.
    const job = await run(
      ["extend", "--usd", "5", "--reason", "incident"],
      homeSpawnEnv({}, undefined, {}),
    );
    expect(job.lines.join("\n")).toContain("run by Home for someone it did not decide");
    expect(job.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(foldBudget(dir, def, NOW).extensionsUsdMicros).toBe(0);
  });
});

describe("the optimizer's period ledger", () => {
  const FIXED = Date.UTC(2026, 5, 15, 12);
  const SPEC = (period: string) =>
    `name: spend\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\nbudget:\n  usd: 5\n  period: ${period}\n`;
  afterEach(() => {
    (Date.now as unknown as { mockRestore?: () => void }).mockRestore?.();
  });

  test("the period comes from the spec text given, never a sibling crewhaus.yaml", () => {
    const dir = temp("opt");
    writeFileSync(join(dir, "crewhaus.yaml"), SPEC("{every: week, usd: 1}"));
    const read = readSpecPeriodText(SPEC("{every: month, usd: 1}"));
    expect(read).toEqual({ kind: "period", def: { every: "month", usdMicros: 1_000_000 } });
    // `budget show|history|extend` still read the directory's crewhaus.yaml.
    const shown = readSpecPeriod(dir);
    expect(shown.kind === "period" && shown.def.every).toBe("week");
  });

  test("opens the period it is given at the directory it is given, whatever the spec there says now", () => {
    spyOn(Date, "now").mockReturnValue(FIXED);
    const dir = temp("opt-start");
    // The spec in the directory declares no period any more.
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      "name: spend\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\n",
    );
    const def = { every: "month" as const, usdMicros: 1_000_000 };
    const { spendLedger } = optimizeSpendLedger(def, dir);
    expect(spendLedger?.periodId).toBe(periodOf(def, FIXED).periodId);
  });

  test("no period, or one the runtime cannot use, opens nothing; unparseable text is unreadable", () => {
    const dir = temp("opt-bad");
    expect(optimizeSpendLedger(undefined, dir)).toEqual({});
    expect(optimizeSpendLedger({ every: "month", usdMicros: -1 }, dir)).toEqual({});
    expect(readSpecPeriodText("name: [unclosed\n").kind).toBe("unreadable");
    expect(
      readSpecPeriodText(SPEC("{every: month, usd: 1}").replace(/budget:[\s\S]*/, "")),
    ).toEqual({ kind: "none" });
  });
});

describe("the eval period meter of an optimize run", () => {
  test("reserves on the period given, under the spec's directory, and opens nothing without one", async () => {
    const dir = temp("opt-eval");
    expect(optimizeEvalPeriodMeter(undefined, undefined, dir)).toEqual({});
    expect(optimizeEvalPeriodMeter({ every: "month", usdMicros: -1 }, undefined, dir)).toEqual({});
    const { periodMeter } = optimizeEvalPeriodMeter(
      { every: "month", usdMicros: 1_000_000 },
      undefined,
      dir,
    );
    expect(await periodMeter?.reserve("call", 10)).toEqual({ admit: true });
    const budget = join(dir, ".crewhaus", "run", "control", "budget");
    const lines = readdirSync(budget)
      .filter((p) => p.startsWith("month-"))
      .flatMap((p) =>
        readdirSync(join(budget, p)).flatMap((seg) =>
          readFileSync(join(budget, p, seg), "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => JSON.parse(l) as Record<string, unknown>),
        ),
      );
    expect(lines).toMatchObject([{ op: "reserve", id: "call", usdMicros: 10, trigger: "eval" }]);
  });
});

describe("a run's budget options", () => {
  test("carry the cap, and the spec directory as the ledger root only when a period is declared", () => {
    const capOnly = { usdMicros: 5_000_000, onExceed: { kind: "stop" as const } };
    expect(runBudgetOptions(undefined, "/spec")).toEqual({});
    expect(runBudgetOptions(capOnly, "/spec")).toEqual({ budget: capOnly });
    const withPeriod = { ...capOnly, period: { every: "day" as const, usdMicros: 1 } };
    expect(runBudgetOptions(withPeriod, "/spec")).toEqual({
      budget: withPeriod,
      spendLedgerRoot: "/spec",
    });
  });
});

describe("what a spec holds prints with its controls escaped", () => {
  test("budget show, as text and as --json", async () => {
    const zone = JSON.stringify(`Zone${PLANTED_TEXT}`);
    const { run } = setup(
      `budget:\n  usd: 5\n  period: {every: month, usd: 10, timezone: ${zone}}\n`,
    );
    for (const argv of [["show"], ["show", "--json"]]) {
      const out = await run(argv);
      const text = out.lines.join("\n");
      expect(text).toContain("Zone");
      expect(rawMarks(text)).toEqual([...noneRaw]);
    }
  });
});

describe("a raise on a governed harness", () => {
  const OWNER_USER = { username: "owner", hostname: "laptop" } as const;
  const OPERATOR_USER = { username: "rae", hostname: "laptop" } as const;

  /** A grant row for `member`, as the access records hold one. */
  const grantRow = (member: string, role: string, scope: string, owner: string): string =>
    `${JSON.stringify({
      id: mintId("grt"),
      principal: member,
      role,
      scope,
      grantedBy: owner,
      state: "active",
      at: new Date(NOW - 1000).toISOString(),
      by: owner,
    })}\n`;

  async function governedSetup(role: "operator" | "maintainer") {
    const dir = harness(PERIOD);
    const home = await governedHome(OWNER_USER);
    const env = {
      CREWHAUS_REGISTRY_ROOT: join(home.hangarRoot, "registry"),
      CREWHAUS_HANGAR_ROOT: home.hangarRoot,
      HOME: home.hangarRoot,
    };
    const hrn = openHangarRegistry({ env, now: () => NOW }).upsert({
      dir,
      specName: "budgeted",
      target: "cli",
    }).id;
    const member = linkMember(home.hangarRoot, OPERATOR_USER, home.owner);
    project(dir, home.owner, [{ principal: member, decide: role }], home.hangarRoot);
    // The member's role on the registered harness, as the access records hold it.
    appendFileSync(
      join(home.hangarRoot, "access", "grants.jsonl"),
      grantRow(member, role, `harness:${hrn}`, home.owner),
    );
    const service: ControlService = wireControl(
      {
        hangarRoot: home.hangarRoot,
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity: OPERATOR_USER,
        probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
      },
      { mode: "direct", areas: AREA_RUNTIMES },
    );
    const run = (argv: readonly string[]) =>
      runBudgetCommand(argv, {
        env,
        cwd: dir,
        now: () => NOW,
        control: () => service,
        identity: OPERATOR_USER,
      });
    return { dir, run, member, home };
  }

  test("an operator is refused, naming h.budget.extend, and the budget ledger is unchanged", async () => {
    const { dir, run } = await governedSetup("operator");
    const before = readBudgetState(dir);
    const out = await run(["extend", "--usd", "5", "--reason", "incident"]);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(out.lines.join("\n")).toContain("h.budget.extend");
    expect(readBudgetState(dir)).toEqual(before);
  });

  test("a harness's own approver file never decides: deleted, or naming another harness", async () => {
    // Deleted: Home's records still govern the harness.
    const deleted = await governedSetup("operator");
    rmSync(join(deleted.dir, ".crewhaus", "run", "control", "approvers.json"));
    const before = readBudgetState(deleted.dir);
    const out = await deleted.run(["extend", "--usd", "5", "--reason", "incident"]);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(out.lines.join("\n")).toContain("h.budget.extend");
    expect(readBudgetState(deleted.dir)).toEqual(before);

    // Naming another harness, where the member is a maintainer: the check stays on this one.
    const other = await governedSetup("operator");
    const elsewhere = "hrn_00000000000000d2";
    appendFileSync(
      join(other.home.hangarRoot, "access", "grants.jsonl"),
      grantRow(other.member, "maintainer", `harness:${elsewhere}`, other.home.owner),
    );
    const file = join(other.dir, ".crewhaus", "run", "control", "approvers.json");
    writeFileSync(
      file,
      `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), harness: elsewhere })}\n`,
    );
    const moved = await other.run(["extend", "--usd", "5", "--reason", "incident"]);
    expect(moved.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(moved.lines.join("\n")).toContain("h.budget.extend");
  });

  test("a maintainer raises it, as themselves", async () => {
    const { run } = await governedSetup("maintainer");
    const out = await run(["extend", "--usd", "5", "--reason", "incident", "--json"]);
    expect(out.exitCode).toBe(0);
  });
});
