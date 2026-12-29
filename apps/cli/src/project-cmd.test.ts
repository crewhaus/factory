/**
 * `crewhaus project` over what discovery recorded: when each source happened and when it was
 * read, a connection that could not be checked and for how long, the usage file a person
 * connects, and a weekly report's preview, which reads the budget the saved spec declares.
 * The command Home names when there is no report is run here as it is written.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  foldConnections,
  readConnectionBindings,
  readProjectUsage,
  readSubjects,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { openBudgetLedger } from "@crewhaus/control-records/budget";
import { AREA_RUNTIMES, type ControlService, wireControl } from "@crewhaus/control-service";
import { discoverProject } from "@crewhaus/tool-project/repo-discovery";
import { v1Home } from "../../../packages/hangar-server/src/__test__/v1-home";
import { atDispatch } from "./__test__/at-dispatch";
import { shellWords } from "./__test__/twin-check";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runProjectCommand } from "./project-cmd";
import { runRepoCommand } from "./repo-cmd";

const HRN = "hrn_00000000000000e3";
const SPEC =
  "name: steward\ntarget: cli\nagent:\n  model: claude-opus-4-8\n  instructions: Help.\ntools: [read]\n";
const MONTH = { every: "month", usdMicros: 50_000_000 } as const;
const HOUR = 3_600_000;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

function world(spec = SPEC) {
  const hangarRoot = tmp("project-cmd-home-");
  const harness = tmp("project-cmd-harness-");
  writeFileSync(join(harness, "crewhaus.yaml"), spec);
  const written = writeHarnessIdentity(harness, { id: HRN, slug: "steward" });
  if (!written.ok) throw new Error(written.reason);
  const service: ControlService = wireControl(
    {
      hangarRoot,
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
      identity: { username: "sam", hostname: "laptop" },
      probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
    },
    { mode: "direct", areas: AREA_RUNTIMES },
  );
  const deps = (extra: Record<string, string>, now?: () => number) => ({
    env: {
      CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
      CREWHAUS_HANGAR_ROOT: hangarRoot,
      HOME: hangarRoot,
      ...extra,
    },
    cwd: harness,
    control: () => service,
    ...(now !== undefined ? { now } : {}),
  });
  return {
    harness,
    hangarRoot,
    repo: (argv: readonly string[]) => runRepoCommand(argv, deps({})),
    /** Run from the harness's own directory, as a person does. */
    project: (argv: readonly string[], extra: Record<string, string> = {}, now?: () => number) =>
      atDispatch(["project", ...argv], deps(extra).env, () =>
        runProjectCommand(argv, deps(extra, now)),
      ),
  };
}

type World = ReturnType<typeof world>;

/** Add a folder, bind it as `notes`, and answer the connection's id. */
async function bound(w: World, folder: string): Promise<string> {
  const added = await w.repo(["add", folder]);
  const con = /\b(con_[0-9a-z]{26})\b/.exec(added.lines.join("\n"))?.[1] ?? "";
  expect((await w.repo(["bind", "notes", con, "--harness", w.harness])).exitCode).toBe(0);
  return con;
}
const text = (out: { readonly lines: readonly string[] }) => out.lines.join("\n");

describe("crewhaus project sources", () => {
  test("each source says when it happened and was seen, and a copy names the first with its text", async () => {
    const w = world();
    const folder = tmp("project-cmd-folder-");
    writeFileSync(join(folder, "README.md"), "# Notes\nKeep it short.\n");
    writeFileSync(join(folder, "AGENTS.md"), "# Notes\nKeep it short.\n");
    await bound(w, folder);
    expect((await w.project(["discover"])).exitCode).toBe(0);
    const out = await w.project(["sources"]);
    expect(out.lines[0]).toMatch(/^notes {2}local {2}.*Read in place$/);
    expect(out.lines[1]).toBe("Usage unknown: no usage data is connected.");
    expect(out.lines.filter((l) => / {4}happened not known {2}seen \d{4}-/.test(l))).toHaveLength(
      2,
    );
    const ids = [...text(out).matchAll(/^(src_[0-9a-z]{26}) /gm)].map((m) => m[1] as string);
    expect(ids).toHaveLength(2);
    const copies = [...text(out).matchAll(/same text as (src_[0-9a-z]{26})/g)].map((m) => m[1]);
    expect(copies).toHaveLength(1);
    expect(ids).toContain(copies[0] as string);
    const json = JSON.parse(text(await w.project(["sources", "--json"])));
    expect(json.usage).toEqual({ present: false, note: expect.stringContaining("Usage unknown") });
    expect(json.readAt).toEqual(expect.any(String));
    const sameAs = (json.rows as { id: string; sameAs: string | null }[]).map((r) => r.sameAs);
    expect(sameAs.filter((id) => id !== null)).toEqual([copies[0] as string]);
    const copy = (json.rows as { id: string; sameAs: string | null }[]).find(
      (r) => r.sameAs !== null,
    );
    expect(text(await w.project(["sources", copy?.id as string]))).toContain(
      `same text as ${copies[0]}`,
    );
  });

  test("a connection that cannot be checked says since when it was last good, or that it never was", async () => {
    const w = world();
    const folder = tmp("project-cmd-gone-");
    writeFileSync(join(folder, "README.md"), "# Notes\n");
    await bound(w, folder);
    const moved = `${folder}-moved`;
    dirs.push(moved);
    renameSync(folder, moved);
    await w.project(["discover"]);
    const never = (await w.project(["sources"])).lines;
    const at = never.findIndex((line) =>
      line.includes("Never checked: The folder is not the one that was added"),
    );
    // The next lines say what fixes it: checking again would not.
    expect(never.slice(at + 1, at + 5)).toEqual([
      "    Put the folder back and read the project again. Or connect the new folder, then point notes at it:",
      "      crewhaus repo add <folder>",
      "      crewhaus repo unbind notes",
      "      crewhaus repo bind notes <connection>",
    ]);
    expect(text(await w.project(["sources", "--harness", w.harness]))).toContain(
      `crewhaus repo unbind notes --harness ${w.harness}`,
    );
    renameSync(moved, folder);
    await w.project(["discover"]);
    expect(text(await w.project(["sources"]))).toContain("Read in place");
    renameSync(folder, moved);
    await w.project(["discover"]);
    const read = readConnectionBindings(w.harness);
    const okAt = Date.parse(
      (read.state === "present" && read.file.bindings["notes"]?.okAt) || "never",
    );
    for (const [later, words] of [
      [1, "less than an hour"],
      [HOUR, "1 hour"],
      [5 * HOUR, "5 hours"],
      [24 * HOUR, "1 day"],
      [3 * 24 * HOUR + 5, "3 days"],
    ] as const) {
      const out = await w.project(["sources"], {}, () => okAt + later);
      expect(out.lines[0]).toContain(
        `Not checked for ${words}: The folder is not the one that was added`,
      );
    }
  });
});

describe("what fixes a failed read, as the command prints it", () => {
  /** The commands printed under a failure, with what a person puts in for each `<...>`. */
  const printed = (lines: readonly string[], fill: Readonly<Record<string, string>>) =>
    lines
      .filter((line) => /^ +crewhaus /.test(line))
      .map((line) =>
        line
          .trim()
          .split(" ")
          .map((word) => fill[word] ?? word),
      );

  test("a folder that moved: each command in turn, and the next read is of the new one", async () => {
    const w = world();
    const folder = tmp("project-cmd-was-");
    writeFileSync(join(folder, "README.md"), "# Notes\n");
    await bound(w, folder);
    await w.project(["discover"]);
    const moved = `${folder}-moved`;
    dirs.push(moved);
    renameSync(folder, moved);
    await w.project(["discover"]);
    const fill: Record<string, string> = { "<folder>": moved };
    const steps = (await w.project(["sources"])).lines;
    expect(printed(steps, fill)).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const [, group, ...argv] = printed(steps, fill)[i] ?? [];
      expect(group).toBe("repo");
      const out = await w.repo(argv);
      expect([argv, out.exitCode]).toEqual([argv, 0]);
      const con = /\b(con_[0-9a-z]{26})\b/.exec(text(out))?.[1];
      if (argv[0] === "add") fill["<connection>"] = con as string;
    }
    expect((await w.project(["discover"])).exitCode).toBe(0);
    const after = await w.project(["sources"]);
    expect(after.lines[0]).toContain("Read in place");
    expect(printed(after.lines, {})).toEqual([]);
  });

  test("a usage file that is gone: the command connects another, and it is read", async () => {
    const w = world();
    const dir = tmp("project-cmd-usage-gone-");
    const [first, second] = [join(dir, "a.csv"), join(dir, "b.csv")];
    for (const path of [first, second]) writeFileSync(path, "event,date\nopened,2026-11-24\n");
    await w.project(["usage", "connect", first]);
    rmSync(first);
    await w.project(["discover"]);
    const failed = await w.project(["usage"]);
    expect(failed.lines[1]).toBe(
      "  Put the file back and read the project again, or connect another:",
    );
    const step = JSON.parse(text(await w.project(["usage", "--json"])))["nextStep"];
    expect(step.commands).toEqual(["crewhaus project usage connect <file>"]);
    const [command] = printed(failed.lines, { "<file>": second });
    expect((await w.project(command?.slice(2) ?? [])).exitCode).toBe(0);
    await w.project(["discover"]);
    const read = await w.project(["usage"]);
    expect(read.lines[0]).toBe("Observed: 1 event, newest 2026-11-24.");
    expect(printed(read.lines, {})).toEqual([]);
  });
});

test("a source that was kept is listed before any left out, however many those are", async () => {
  const w = world();
  const folder = tmp("project-cmd-links-");
  writeFileSync(join(folder, "README.md"), "# Notes\n");
  mkdirSync(join(folder, "docs"));
  for (let i = 0; i < 230; i++) symlinkSync("../README.md", join(folder, "docs", `${i}.md`));
  await bound(w, folder);
  await w.project(["discover"]);
  const out = await w.project(["sources"]);
  expect(out.lines.filter((line) => /^src_/.test(line))).toHaveLength(200);
  expect(out.lines.find((line) => /^src_/.test(line))).toContain("README.md");
  expect(out.lines).toContain("(31 more. Those kept are listed first)");
}, 20_000); // makes and records 230 sources

describe("what a discovery did not read", () => {
  const ACTOR = { by: mintId("prn") };

  test("a part past a cap is listed after the sources, in words and in the JSON", async () => {
    const w = world();
    const folder = tmp("project-cmd-wide-");
    for (const name of ["README.md", "a.txt", "b.txt", "c.txt"]) {
      writeFileSync(join(folder, name), "x\n");
    }
    await bound(w, folder);
    await discoverProject(w.harness, {
      env: {},
      build: undefined,
      actor: ACTOR,
      caps: { treeEntries: 2 },
    });
    const out = await w.project(["sources"]);
    expect(text(out)).toMatch(/^src_/m);
    expect(out.lines.at(-1)).toBe(
      "Not read: the rest of the tree of notes: it was past the most Home reads at once",
    );
    expect(JSON.parse(text(await w.project(["sources", "--json"])))["unread"]).toEqual([
      { binding: "notes", part: "the rest of the tree", reason: "cap-reached" },
    ]);
  });

  test("a discovery that ran out of time is not one that never ran", async () => {
    const w = world();
    const folder = tmp("project-cmd-late-");
    writeFileSync(join(folder, "README.md"), "x\n");
    await bound(w, folder);
    expect((await w.project(["sources"])).lines[0]).toStartWith(
      "The project has not been read yet.",
    );
    const ended = AbortSignal.abort();
    await discoverProject(w.harness, {
      env: {},
      build: undefined,
      actor: ACTOR,
      deadlineSignal: ended,
    });
    const out = await w.project(["sources"]);
    expect(out.lines[0]).toMatch(
      /^The last time it was read, at \d{4}-.+, no source was kept\. Read again/,
    );
    expect(out.lines.at(-1)).toBe(
      "Not read: the folder of notes: it was not reached before the read ran out of time",
    );
  });
});

describe("crewhaus project usage", () => {
  test("connect a file by a relative path, read it, and disconnect it", async () => {
    const w = world();
    const feed = tmp("project-cmd-feed-");
    const file = join(feed, "usage.csv");
    writeFileSync(file, "event,count,date,email\nreport exported,4,2026-11-24,u@planted.test\n");
    expect((await w.project(["usage"])).lines).toEqual([
      "Usage unknown: no usage data is connected.",
      "Connect a file with: crewhaus project usage connect <file>",
    ]);
    const relative = join("..", basename(feed), "usage.csv");
    const connected = await w.project(["usage", "connect", relative]);
    expect(connected.exitCode).toBe(0);
    expect(connected.lines[0]).toBe(
      "The usage file is connected. Read it with: crewhaus project discover",
    );
    const record = readProjectUsage(w.harness);
    expect(record.state === "present" && record.file.path).toBe(file);
    expect(text(await w.project(["usage"]))).toContain("the usage file has not been read");
    // Nothing is bound: the usage file alone is read.
    expect((await w.project(["sources"])).lines[0]).toContain("The project has not been read yet");
    expect((await w.project(["discover"])).exitCode).toBe(0);
    const read = await w.project(["usage"]);
    expect(read.lines[0]).toBe("Observed: 4 events, newest 2026-11-24.");
    expect(read.lines).toContain(
      "  Left out: 1 field that is not an event name, count, date or version (email)",
    );
    const sources = text(await w.project(["sources"]));
    expect(sources).toContain("report exported");
    expect(sources).toMatch(/happened 2026-11-24/);
    const all = `${text(read)}${sources}${text(await w.project(["usage", "--json"]))}`;
    expect(all).not.toContain("planted.test");
    expect((await w.project(["usage", "disconnect"])).exitCode).toBe(0);
    expect((await w.project(["usage"])).lines[0]).toContain("no usage data is connected");
    expect((await w.project(["usage", "disconnect"])).exitCode).toBe(EXIT_FOR_ERROR.not_found);
  });

  test("an agent's tool may read it, and neither connects nor disconnects it", async () => {
    const w = world();
    const file = join(tmp("project-cmd-agent-"), "usage.jsonl");
    writeFileSync(file, "");
    const agent = { [AGENT_TOOL_ENV]: "Bash" };
    const refused = await w.project(["usage", "connect", file], agent);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(refused.lines[0]).toContain("started by an agent's tool");
    expect(readProjectUsage(w.harness).state).toBe("absent");
    expect((await w.project(["usage", "connect", file])).exitCode).toBe(0);
    for (const argv of [
      ["usage", "disconnect"],
      ["usage", "--harness", w.harness, "disconnect"],
    ]) {
      expect((await w.project(argv, agent)).exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    }
    expect(readProjectUsage(w.harness).state).toBe("present");
    expect((await w.project(["usage"], agent)).exitCode).toBe(0);
  });

  test("a wrong word or a file that cannot be used is refused, and says what is wrong", async () => {
    const w = world();
    const inside = join(w.harness, "usage.jsonl");
    writeFileSync(inside, "");
    for (const [argv, words] of [
      [["usage", "attach", "x"], "connect <file>, or disconnect"],
      [["usage", "connect"], "name one file"],
      [["usage", "disconnect", "x"], "unexpected argument"],
      [["usage", "connect", inside], "The file is inside the harness"],
    ] as const) {
      const out = await w.project(argv);
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(text(out)).toContain(words);
    }
    expect(readProjectUsage(w.harness).state).toBe("absent");
  });
});

describe("crewhaus project report --preview", () => {
  const PERIOD = "budget:\n  usd: 5\n  period:\n    every: month\n    usd: 50\n";

  test("says what the declared budget period has spent so far, and what it could not price", async () => {
    const w = world(`${SPEC}${PERIOD}`);
    expect(text(await w.project(["report", "--preview"]))).toContain(
      "Nothing recorded for this period yet",
    );
    const ledger = openBudgetLedger(w.harness, MONTH);
    await ledger.reserve({ id: "a", usdMicros: 2_500_000 });
    await ledger.settle({ id: "a", usdMicros: 2_500_000 });
    expect(text(await w.project(["report", "--preview"]))).toContain(
      "$2.50 spent so far of $50.00",
    );
    await ledger.reserve({ id: "b", usdMicros: 0 });
    await ledger.settle({ id: "b", usdMicros: null });
    expect(text(await w.project(["report", "--preview"]))).toContain(
      "Cost unknown (1 call could not be priced)",
    );
  });

  test("a spec that cannot be read is not a harness without a budget", async () => {
    const broken = world("name: steward\ntarget: cli\ntools: {\n");
    expect(text(await broken.project(["report", "--preview"]))).toContain(
      "The budget could not be read",
    );
    const none = await world().project(["report", "--preview"]);
    expect(text(none)).toContain("this harness keeps no budget period");
    expect(text(none)).not.toContain("could not be read");
  });

  test("the commands Home names when there is no report and no usage file run", async () => {
    const home = await v1Home();
    try {
      const h = await home.harness("project-cmd-absent", { specExtra: "tools: [read]" });
      const path = `/api/v1/harnesses/${h.id}/project/reports`;
      for (const at of [path, `${path}/2026-W48`]) {
        const absent = (await home.call("GET", at)).body;
        expect(absent["present"]).toBe(false);
        const words = shellWords(String(absent["verb"]))[0] ?? [];
        expect(words.slice(0, 2)).toEqual(["crewhaus", "project"]);
        const out = await runProjectCommand(words.slice(2), {
          env: {
            CREWHAUS_REGISTRY_ROOT: home.t.registryRoot,
            CREWHAUS_HANGAR_ROOT: home.t.hangarRoot,
          },
          cwd: tmp("project-cmd-elsewhere-"),
        });
        expect(out.exitCode).toBe(0);
        expect(out.lines[0]).toMatch(
          at === path ? /^# Project report, \d{4}-W\d{2}$/ : /^# Project report, 2026-W48$/,
        );
      }
      const usage = (await home.call("GET", `/api/v1/harnesses/${h.id}/project/usage`)).body;
      expect(usage["present"]).toBe(false);
      const words = shellWords(String(usage["verb"]))[0] ?? [];
      const out = await runProjectCommand(words.slice(2), {
        env: {
          CREWHAUS_REGISTRY_ROOT: home.t.registryRoot,
          CREWHAUS_HANGAR_ROOT: home.t.hangarRoot,
        },
        cwd: tmp("project-cmd-elsewhere-"),
      });
      expect(out.exitCode).toBe(0);
      expect(out.lines).toEqual([
        `${usage["note"]}.`,
        `Connect a file with: crewhaus project usage connect <file> --harness ${h.id}`,
      ]);
    } finally {
      await home.t.stop();
    }
  }, 20_000); // boots a Home

  test("a missing report's line names the harness the caller named", async () => {
    const w = world();
    const named = await w.project(["report", "--week", "2026-W48", "--harness", w.harness]);
    expect(named.lines[0]).toContain(
      `crewhaus project report --week 2026-W48 --preview --harness ${w.harness}`,
    );
    const here = await w.project(["report", "--week", "2026-W48"]);
    expect(here.lines[0]).toEndWith("crewhaus project report --week 2026-W48 --preview");
    expect((await w.project(["reports", "--harness", w.harness])).lines[0]).toEndWith(
      `--preview --harness ${w.harness}`,
    );
  });
});

describe("crewhaus repo add", () => {
  test("a link to a folder is recorded as the folder it leads to", async () => {
    const w = world();
    const folder = tmp("project-cmd-real-");
    const link = join(tmp("project-cmd-link-"), "here");
    symlinkSync(folder, link);
    expect((await w.repo(["add", link])).exitCode).toBe(0);
    const fold = foldConnections(w.hangarRoot, { cap: 10 });
    const con = fold.ok ? fold.connections[0]?.id : undefined;
    const subjects = readSubjects(w.hangarRoot);
    expect(con).toBeDefined();
    expect(subjects.state === "present" && subjects.subjects[con as string]?.path).toBe(folder);
  });
});
