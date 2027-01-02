/**
 * One booted Home over one harness with five conditions that hold: an open incident, an eval
 * below its baseline, an overdue dream, spend past 80% of its budget, and a variable its spec
 * names that nothing sets. Each way a file or folder of it can be unreadable lasts one tick,
 * and then it is as it was. What is answered for each way is how often each condition has
 * been told by then, and how often Home said that it could not read something.
 *
 * `told-once.test.ts` runs it as this system answers, and through `told-once-windows.ts` as
 * Windows does.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { NotificationKind } from "@crewhaus/attention/notifications";
import { type BudgetPeriodDef, openBudgetLedger, periodOf } from "@crewhaus/control-records/budget";
import { appendRunIndex, pinRun } from "@crewhaus/eval-report";
import { makeFixtureHarness } from "../fixture";
import { bootTestServer } from "../testkit";

export const CONDITIONS: readonly NotificationKind[] = [
  "budget-80",
  "credential-probe-failed",
  "dream-overdue",
  "eval-gate-failed",
  "incident-opened",
];

/** What one way left behind: its name, the kinds told so far, and the warnings it made. */
export type Row = { readonly way: string; readonly told: string[]; readonly said: number };

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const SPEC = "odd";
/** Longer than a budget's fold is reused for, so each tick reads the records. */
const TICK_MS = 60_000;
const PERIOD: BudgetPeriodDef = { every: "month", usdMicros: 10_000_000 };
const SPEC_EXTRA = [
  "budget:",
  "  usd: 5",
  "  period: {every: month, usd: 10}",
  "memory:",
  "  dream:",
  "    every: 1h",
  "# needs $TOLD_ONCE_TEST_UNSET_NAME",
].join("\n");
/** Modes hold neither on Windows nor for root. */
const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;

export async function toldOnce(): Promise<Row[]> {
  let clock = NOW;
  const t = bootTestServer({ now: () => clock });
  try {
    const dir = join(t.harnessesRoot, SPEC);
    const aside = join(t.workspace, "aside");
    mkdirSync(aside);
    const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
    makeFixtureHarness(dir, {
      specName: SPEC,
      specExtra: SPEC_EXTRA,
      dreamState: { [SPEC]: { lastRunAt: day(3), lastOutcome: "ok" } },
    });
    const at = (...names: string[]) => join(dir, ".crewhaus", ...names);
    mkdirSync(at("incidents"));
    writeFileSync(at("incidents", "inc_1.json"), "{}\n");
    const run = (runId: string, passRate: number, ts: string) => ({
      runId,
      specName: SPEC,
      specHash: "h",
      datasetName: "smoke",
      datasetHash: "d",
      passRate,
      meanScore: passRate,
      sampleCount: 2,
      ts,
      outDir: "gone",
    });
    const base = run("run_base", 0.8, day(5));
    appendRunIndex(base, at("evals"));
    appendRunIndex(run("run_later", 0.5, day(4)), at("evals"));
    if (!pinRun(base, base.ts, at("evals"), { clearedPin: "replace" }).ok) {
      throw new Error("the baseline was not pinned");
    }
    const spending = openBudgetLedger(dir, PERIOD, { now: () => NOW });
    await spending.reserve({ id: "rsv_a", usdMicros: 9_100_000 });
    await spending.settle({ id: "rsv_a", usdMicros: 9_100_000 });
    const api = async (path: string, method: string, body?: unknown) => {
      const answer = await t.api(path, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status}`);
      return answer.body;
    };
    await api("/api/harnesses", "POST", { dir });
    await api("/api/notifications", "PUT", {
      rules: CONDITIONS.map((kind) => ({ kind, enabled: true, sinks: ["in-app"] })),
    });

    const row = async (way: string, ticks: () => Promise<void>): Promise<Row> => {
      const before = t.warnings.length;
      await ticks();
      const { inApp } = await api("/api/notifications", "GET");
      const told = (inApp as Array<{ kind: string }>).map(({ kind }) => kind).sort();
      const said = t.warnings.slice(before).filter((w) => w.includes("not everything about"));
      return { way, told, said: said.length };
    };
    const tick = async () => {
      clock += TICK_MS;
      await t.server.scheduler.tick();
    };
    const rows = [await row("nothing", tick)];
    let moved = 0;
    /** `path` away for one tick, with what `put` makes in its place. */
    const replaced = async (name: string, path: string, how: string, put?: () => void) => {
      const kept = join(aside, `kept-${++moved}`);
      const ticks = async () => {
        renameSync(path, kept);
        put?.();
        await tick();
        // Moved, not removed: a link to a folder cannot be removed everywhere.
        if (put !== undefined) renameSync(path, join(aside, `put-${moved}`));
        renameSync(kept, path);
        await tick();
      };
      rows.push(await row(`${name}: ${how}`, ticks));
    };

    const budget = ["run", "control", "budget"];
    const { periodId } = periodOf(PERIOD, NOW);
    const folders: ReadonlyArray<readonly [string, string]> = [
      ["the harness", dir],
      [".crewhaus", at()],
      ["run", at("run")],
      ["control", at("run", "control")],
      ["the budget", at(...budget)],
      ["its period", at(...budget, periodId)],
      ["incidents", at("incidents")],
      ["evals", at("evals")],
      ["dreams", at("dream")],
      ["one dream", at("dream", SPEC)],
    ];
    const files: ReadonlyArray<readonly [string, string]> = [
      ["the spec", join(dir, "crewhaus.yaml")],
      ["the index", at("evals", "index.jsonl")],
      ["the baselines", at("evals", "baselines.json")],
      ["a dream's state", at("dream", SPEC, "state.json")],
      ["the spending", at(...budget, periodId, "000001.jsonl")],
    ];
    for (const [name, path] of [...folders, ...files]) {
      if (path === dir || name === "the spec") await replaced(name, path, "away");
      await replaced(name, path, "a link to itself", () => symlinkSync(path, path));
      await replaced(name, path, "a link whose target is away", () =>
        symlinkSync(join(aside, "nobody"), path),
      );
      if (!modesHold) continue;
      const shutForATick = async () => {
        chmodSync(path, 0o000);
        try {
          await tick();
        } finally {
          chmodSync(path, 0o700);
        }
        await tick();
      };
      rows.push(await row(`${name}: shut`, shutForATick));
    }
    for (const [name, path] of folders) {
      await replaced(name, path, "a file", () => writeFileSync(path, ""));
    }
    for (const [name, path] of files) await replaced(name, path, "a folder", () => mkdirSync(path));

    const cut = (text: string, upTo: string) => text.slice(0, text.indexOf(upTo) + upTo.length);
    const texts: ReadonlyArray<readonly [string, string, (whole: string) => string]> = [
      ["the spec", "cut in half", (whole) => cut(whole, "{every: mon")],
      ["the spec", "with a tab", (whole) => whole.replace("  usd: 5", "\tusd: 5")],
      ["the spec", "empty", () => ""],
      ["the spec", "a comment alone", () => "# back in a minute\n"],
      ["the spec", "a period that is none", (whole) => whole.replace("month", "fortnight")],
      ["the baselines", "cut in half", (whole) => cut(whole, "runId")],
      ["the baselines", "empty", () => ""],
      ["the index", "cut in its first run", (whole) => cut(whole, "runId")],
      ["the index", "cut in its last run", (whole) => whole.slice(0, -20)],
      ["the index", "without its last brace", (whole) => whole.trimEnd().slice(0, -1)],
      ["the index", "with a run half written", (whole) => `${whole}{"runId":"ru`],
      ["a dream's state", "cut in half", (whole) => cut(whole, "lastRunAt")],
      ["a dream's state", "empty", () => ""],
    ];
    for (const [name, how, change] of texts) {
      const path = new Map(files).get(name) as string;
      const whole = readFileSync(path, "utf8");
      const changed = change(whole);
      if (changed === whole) throw new Error(`${name}: ${how} changed nothing`);
      await replaced(name, path, how, () => writeFileSync(path, changed));
    }
    return rows;
  } finally {
    await t.stop();
  }
}
