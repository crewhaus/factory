import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  CREATION_COMMAND_KINDS,
  CREATION_STEP_MACHINE,
  CREATION_STEP_STATES,
  type CreationStepState,
  mintId,
} from "@crewhaus/control-contract";
import { HOME_ACCESS_REL, openHangarRegistry } from "@crewhaus/harness-registry";
import { createSpecFile } from "@crewhaus/spec-patch/commit";
import { PROJECT_TOOLS } from "../catalog";
import { generateHarness } from "../generation";
import { planGeneration } from "../plan";
import { readAgreement, readIntent } from "./drafts";
import { recordInitSession, recordMadeHarness } from "./init";
import { runCreationJob } from "./jobs";
import { runMadeStep } from "./making";
import {
  type HarnessChecks,
  cleanup,
  cleanupPlan,
  harnessRemoved,
  pathReconcilers,
  registryReconciler,
  resume,
} from "./resume";
import {
  addToTray,
  answerQuestion,
  cancelSession,
  editAgreement,
  editIntent,
  leaveOut,
  uploadToTray,
} from "./steps";
import {
  type SessionCommandKind,
  SessionError,
  type SessionFs,
  UPLOAD_CAPS,
  _setAfterStepAppendForTest,
  addUpload,
  foldSteps,
  moveSession,
  openSession,
  readFinishedCommands,
  readResources,
  readSession,
  readSources,
  readSteps,
  recordResource,
  sessionHolder,
  sessionPaths,
  transition,
  underLease,
  writeDraft,
} from "./store";

const ROOTS: string[] = [];
const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `creation-session-${name}-`)));
  ROOTS.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => _setAfterStepAppendForTest(undefined));

/** A head whose caller may remove the harness, while it does not run. */
const MAY: HarnessChecks = {
  registered: () => true,
  mayRemove: () => true,
  running: () => false,
};

/** A Home's creation folder: the sessions live under it, and nothing a person picks does. */
const home = (name: string): string => join(temp(name), "creation");
/** The placeholder check, where a test is not about it. */
const check = () => [];

const open = (root: string) =>
  openSession({ root, outcome: "something-else", createdBy: null, from: "cli" });

describe("the step machine", () => {
  test("every state that is not done can reach a done one", () => {
    const terminal = new Set<string>(CREATION_STEP_MACHINE.terminal);
    const transitions = CREATION_STEP_MACHINE.transitions as Record<string, readonly string[]>;
    for (const start of CREATION_STEP_STATES) {
      if (terminal.has(start)) continue;
      const seen = new Set<string>([start]);
      const queue = [start as string];
      let reaches = false;
      while (queue.length > 0) {
        const at = queue.shift() as string;
        for (const next of transitions[at] ?? []) {
          if (terminal.has(next)) reaches = true;
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(`${start}:${reaches}`).toBe(`${start}:true`);
    }
  });

  test("a move it does not allow is refused and nothing is written; in a fold it is an anomaly", () => {
    const root = home("illegal");
    const head = open(root);
    expect(() => transition(root, head.crs, "discover", "succeeded")).toThrow(SessionError);
    expect(readSteps(root, head.crs)).toHaveLength(1);
    const fold = foldSteps([
      { at: "t", step: "discover", from: "pending", to: "succeeded" },
      { at: "t", step: "discover", from: "pending", to: "working" },
    ]);
    expect(fold.steps["discover"]).toBe("working");
    expect(fold.anomalies).toHaveLength(1);
  });

  test("a step waiting for a person names what it needs", () => {
    const root = home("remedy");
    const head = open(root);
    transition(root, head.crs, "reflect", "working");
    expect(() => transition(root, head.crs, "reflect", "needs-user-action")).toThrow(SessionError);
    const next = transition(root, head.crs, "reflect", "needs-user-action", {
      remedy: "set-model-credential",
    });
    expect(next.remedies).toEqual({ reflect: "set-model-credential" });
  });
});

describe("the session's records", () => {
  test("live under the root, folders 0700 and files 0600", () => {
    const root = home("modes");
    const head = open(root);
    const dir = join(root, head.crs);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "session.json")).mode & 0o777).toBe(0o600);
    expect(head.crs).toMatch(/^crs_[0-9a-z]{26}$/);
  });

  test("a step is written before it is answered: a crash after the row leaves the row to resume from", () => {
    const root = home("persist");
    const head = open(root);
    _setAfterStepAppendForTest(() => {
      throw new Error("crashed");
    });
    expect(() => transition(root, head.crs, "discover", "working")).toThrow("crashed");
    _setAfterStepAppendForTest(undefined);
    const read = readSession(root, head.crs);
    expect(read.lastStep).toEqual(expect.objectContaining({ step: "discover", to: "working" }));
    expect(foldSteps(readSteps(root, head.crs)).steps["discover"]).toBe("working");
  });

  test("the head is compare-and-set: a second writer on the same revision gets a conflict", () => {
    const root = home("cas");
    const head = open(root);
    transition(root, head.crs, "context", "working", { expectedRev: head.rev });
    expect(() =>
      transition(root, head.crs, "discover", "working", { expectedRev: head.rev }),
    ).toThrow(expect.objectContaining({ code: "conflict" }));
  });

  test("reading a session opens at most two files", () => {
    const root = home("reads");
    const head = open(root);
    for (let i = 0; i < 5; i++) {
      transition(root, head.crs, "discover", "working");
      transition(root, head.crs, "discover", "succeeded");
    }
    const opened: string[] = [];
    const fs: SessionFs = {
      readFileSync: (path, encoding) => {
        opened.push(path);
        return readFileSync(path, encoding);
      },
      readdirSync: (path) => readdirSync(path),
    };
    const read = readSession(root, head.crs, fs);
    expect(opened.length).toBeLessThanOrEqual(2);
    expect(read.lastStep?.to).toBe("succeeded");
  });

  test("an answer must be one the question offers", () => {
    const root = home("answers");
    const head = openSession({ root, outcome: "research-topic", createdBy: null, from: "cli" });
    expect(() => answerQuestion(root, head.crs, "cadence", { choice: "yearly" })).toThrow(
      SessionError,
    );
    const wrote = answerQuestion(root, head.crs, "cadence", { choice: "weekly" });
    expect(wrote.value).toEqual({ cadence: "weekly" });
    expect(answerQuestion(root, head.crs, "budget", { unknown: true }).value).toEqual({
      cadence: "weekly",
      budget: "unknown",
    });
  });
});

describe("an edit that cannot be used", () => {
  const started = (name: string) => {
    const root = home(name);
    const { crs } = openSession({
      root,
      outcome: "maintain-project",
      createdBy: null,
      from: "cli",
    });
    answerQuestion(root, crs, "name", { text: "steward" });
    answerQuestion(root, crs, "repo", { text: "acme/widgets" });
    editAgreement(root, crs, { rows: { budget: 35 } });
    editIntent(root, crs, { outcomes: ["Fewer bugs"] });
    const kept = () =>
      readdirSync(join(root, crs, "drafts"))
        .filter((file) => file.endsWith(".json"))
        .sort()
        .map((file) => [file, readFileSync(join(root, crs, "drafts", file), "utf8")]);
    return { root, crs, kept };
  };

  test("an answer is refused with what would do, and every draft keeps its bytes", () => {
    const { root, crs, kept } = started("refused-answers");
    const before = kept();
    expect(before.length).toBe(3);
    for (const [question, text, said] of [
      ["name", "My Harness!", "Use letters, digits, spaces, dots, dashes or underscores"],
      ["repo", "acme", "Give the repository as owner/name"],
      ["budget", "lots", "Give an amount in dollars, like 20."],
      ["budget", "", "Give an amount in dollars, like 20."],
      ["purpose", "x".repeat(501), "Keep it to 500 characters."],
      ["checks", "npm test && x", "Give one plain command"],
    ] as const) {
      for (const given of [{ text }, { answer: text }]) {
        expect(() => answerQuestion(root, crs, question, given)).toThrow(
          expect.objectContaining({ code: "invalid", message: expect.stringContaining(said) }),
        );
      }
    }
    expect(kept()).toEqual(before);
  });

  test("a row is refused by its name, whatever else the edit sets", () => {
    const { root, crs, kept } = started("refused-rows");
    const before = kept();
    const refused: readonly [Record<string, unknown>, string][] = [
      [{ budget: "lots" }, "Spending limit: "],
      [{ budget: -1 }, "Spending limit: "],
      [{ tools: ["Read"] }, "Tools: There is no tool called Read. Write read."],
      [{ tools: "read" }, "Tools: "],
      [{ schedule: [null] }, "When it runs on its own: "],
      [{ schedule: [{ name: "x", kind: "cron", cron: "soon", instructions: "Go." }] }, "When it"],
      [{ "local-checks": "somewhere" }, ": Choose this-computer, or leave it unset."],
      [{ publish: { policy: "always" } }, ": Name where it may publish on its own"],
      [{ checks: { project: { host: "github" } } }, "Checks before a pull request: "],
      [{ intent: { purpose: "" } }, "What it is for: "],
      [{ budget: 20, tools: ["nothing-like-it"] }, "Tools: There is no tool called"],
    ];
    for (const [rows, said] of refused) {
      let thrown: unknown;
      try {
        editAgreement(root, crs, { rows });
      } catch (err) {
        thrown = err;
      }
      // The row that cannot be used is the last one each edit sets.
      const field = Object.keys(rows).at(-1);
      expect([rows, thrown]).toEqual([rows, expect.objectContaining({ code: "invalid", field })]);
      const { message } = thrown as Error;
      expect([rows, message.includes(said), message]).toEqual([rows, true, message]);
      expect(message).not.toMatch(/YAML|validation/);
    }
    expect(() => editAgreement(root, crs, { checks: [["bash", "-c", "x"]] })).toThrow(
      "Give one plain command",
    );
    expect(kept()).toEqual(before);
  });

  test("what it is for is refused when one line is both wanted and left alone", () => {
    const { root, crs, kept } = started("refused-intent");
    const before = kept();
    expect(() => editIntent(root, crs, { excludes: ["fewer bugs"] })).toThrow("Keep it in one");
    expect(() => editIntent(root, crs, { purpose: "x".repeat(501) })).toThrow("500");
    expect(kept()).toEqual(before);
    expect(readIntent(root, crs)).toMatchObject({ rev: 1 });
  });

  test("a good one is kept in the form the spec takes, and a row can be unset again", () => {
    const { root, crs } = started("kept-edits");
    expect(answerQuestion(root, crs, "budget", { answer: "$50" }).value["budget"]).toBe("50");
    editAgreement(root, crs, { rows: { tools: [...PROJECT_TOOLS, "webFetch"] } });
    expect(planGeneration(root, crs, { owner: true }).yaml).toContain("usd: 50");
    editAgreement(root, crs, { rows: { budget: null } });
    expect(planGeneration(root, crs, { owner: true }).yaml).not.toContain("usd:");
    const answered = home("kept-budget");
    const { crs: other } = open(answered);
    answerQuestion(answered, other, "budget", { text: "$50" });
    expect(planGeneration(answered, other, { owner: true }).yaml).toContain("usd: 50");
  });

  test("while the saved drafts make no harness, an edit is kept so they can be repaired", () => {
    const { root, crs } = started("repair");
    writeDraft(root, crs, "agreement", { rows: { budget: "lots", tools: ["Read"] } });
    editAgreement(root, crs, { rows: { budget: 20 } });
    editAgreement(root, crs, { rows: { tools: ["read"] } });
    expect(planGeneration(root, crs, { owner: true }).yaml).toContain("usd: 20");
  });
});

describe("uploads", () => {
  test("are stored by their digest, and a file, a count or a session past its cap is refused with nothing stored", () => {
    const root = home("uploads");
    const head = open(root);
    const row = addUpload(root, head.crs, {
      name: "notes.md",
      bytes: new TextEncoder().encode("# Notes\n"),
    });
    expect(row.target).toMatch(/^[0-9a-f]{64}\.md$/);
    const uploads = join(root, head.crs, "context", "uploads");
    expect(statSync(join(uploads, row.target)).mode & 0o777).toBe(0o600);

    const big = new Uint8Array(UPLOAD_CAPS.fileBytes + 1);
    expect(() => addUpload(root, head.crs, { name: "big.pdf", bytes: big })).toThrow(
      expect.objectContaining({ code: "too_large", message: "A file may be at most 10 MB." }),
    );
    const files = () => readdirSync(uploads).length;
    expect(files()).toBe(1);

    const many = open(root);
    for (let i = 0; i < UPLOAD_CAPS.files; i++) {
      addUpload(root, many.crs, {
        name: `f${i}.txt`,
        bytes: new TextEncoder().encode(`file ${i}`),
      });
    }
    expect(() =>
      addUpload(root, many.crs, { name: "one-more.txt", bytes: new TextEncoder().encode("201") }),
    ).toThrow(expect.objectContaining({ code: "too_large" }));
    expect(readSources(root, many.crs)).toHaveLength(UPLOAD_CAPS.files);

    const full = open(root);
    const chunk = (n: number) => {
      const bytes = new Uint8Array(UPLOAD_CAPS.fileBytes);
      bytes[0] = n;
      return bytes;
    };
    for (let i = 0; i < 5; i++)
      addUpload(root, full.crs, { name: `c${i}.bin`, bytes: chunk(i + 1) });
    expect(() =>
      addUpload(root, full.crs, { name: "last.bin", bytes: new Uint8Array([9]) }),
    ).toThrow(expect.objectContaining({ code: "too_large" }));
    expect(readSources(root, full.crs)).toHaveLength(5);
  });
});

describe("generation, interrupted and resumed", () => {
  const registryAt = (root: string) =>
    openHangarRegistry({
      root: join(root, "..", "registry"),
      watchmeRoot: join(root, "..", "watchme"),
      env: {},
    });

  test("a crash after the spec and before the registry entry resumes into one spec and one entry", async () => {
    const root = home("resume");
    const head = open(root);
    answerQuestion(root, head.crs, "name", { text: "helper" });
    answerQuestion(root, head.crs, "purpose", { text: "Answer questions." });
    const registry = registryAt(root);
    const dir = join(temp("harnesses"), "helper");
    let creates = 0;
    const counted: typeof createSpecFile = (path, text) => {
      creates += 1;
      return createSpecFile(path, text);
    };
    await expect(
      generateHarness(root, head.crs, {
        dir,
        owner: true,
        registry,
        check,
        createSpecFile: counted,
        afterResource: (k) => {
          if (k === "spec-file:finished") throw new Error("crashed");
        },
      }),
    ).rejects.toThrow("crashed");
    expect(registry.list()).toHaveLength(0);

    const plan = await resume(root, head.crs, [...pathReconcilers(), registryReconciler(registry)]);
    expect(plan.retry).toBe("generate");
    const done = await generateHarness(root, head.crs, {
      owner: true,
      registry,
      check,
      createSpecFile: counted,
    });
    expect(done.ok).toBe(true);
    expect(creates).toBe(1);
    expect(registry.list().map((e) => e.dir)).toEqual([dir]);
    expect(registry.list()[0]?.originDetail).toBe("creation");
    expect(readSession(root, head.crs).head.state).toBe("generated");
    expect(readSession(root, head.crs).head.harness?.dir).toBe(dir);
  });

  test("a resource that is there is reused; one that is not is left to its step", async () => {
    const root = home("reuse");
    const head = open(root);
    const clone = join(root, head.crs, "work", "clone-a");
    mkdirSync(clone, { recursive: true });
    recordResource(root, head.crs, { kind: "clone", path: clone, state: "created" });
    recordResource(root, head.crs, { kind: "clone", path: join(root, "gone"), state: "created" });
    const plan = await resume(root, head.crs, pathReconcilers());
    expect(plan.reused.map((r) => r.path)).toEqual([clone]);
    expect(plan.absent.map((r) => r.path)).toEqual([join(root, "gone")]);
    expect(readResources(root, head.crs).find((r) => r.path === clone)?.state).toBe("finished");
  });
});

/** Writes the session's lease as another process would have left it. */
function holdAs(root: string, crs: string, pid: number): void {
  writeFileSync(
    join(root, crs, "lease.json"),
    JSON.stringify({ pid, host: hostname(), what: "reading your sources", at: "", token: "t" }),
  );
}
/** A process that has exited, so its pid names nothing alive. */
function gonePid(): number {
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", "0"], env: {} });
  return child.pid;
}

describe("one command at a time", () => {
  test("a command is refused while another process holds the session, and runs once it is gone", () => {
    const root = home("held");
    const head = open(root);
    holdAs(root, head.crs, process.ppid);
    expect(() => answerQuestion(root, head.crs, "name", { text: "helper" })).toThrow(
      expect.objectContaining({ code: "busy" }),
    );
    expect(() => answerQuestion(root, head.crs, "name", { text: "helper" })).toThrow(
      "This setup is busy: reading your sources. Try again when it is done.",
    );
    expect(() => cancelSession(root, head.crs)).toThrow(
      "This setup is busy: reading your sources. Wait for it, or stop it there, then cancel.",
    );
    expect(readSession(root, head.crs).head.rev).toBe(head.rev);
    holdAs(root, head.crs, gonePid());
    expect(answerQuestion(root, head.crs, "name", { text: "helper" }).value).toEqual({
      name: "helper",
    });
    expect(existsSync(join(root, head.crs, "lease.json"))).toBe(false);
  });

  test("a step whose command died is picked up again, and never while its command lives", async () => {
    const root = home("stuck");
    const head = open(root);
    addToTray(root, head.crs, { kind: "url", url: "https://docs.example.com/a" });
    transition(root, head.crs, "discover", "working");
    holdAs(root, head.crs, process.ppid);
    await expect(resume(root, head.crs, pathReconcilers())).rejects.toThrow(
      expect.objectContaining({ code: "busy" }),
    );
    expect(readSession(root, head.crs).head.steps["discover"]).toBe("working");
    holdAs(root, head.crs, gonePid());
    const plan = await resume(root, head.crs, pathReconcilers());
    expect(plan.head.steps["discover"]).toBe("unknown");
    expect(plan.retry).toBe("discover");
    const answer = await runCreationJob(root, head.crs, "discover", {
      env: {},
      by: "sys:creation",
      fetchLink: async () => ({
        ok: true,
        url: "https://docs.example.com/a",
        status: 200,
        contentType: "text/plain",
        text: "Widgets.",
      }),
    });
    expect(answer.state).toBe("succeeded");
  });

  test("a head left behind its step rows is brought back in line before anything else runs", async () => {
    const root = home("behind");
    const head = open(root);
    _setAfterStepAppendForTest(() => {
      throw new Error("crashed");
    });
    expect(() => transition(root, head.crs, "reflect", "working")).toThrow("crashed");
    _setAfterStepAppendForTest(undefined);
    expect(readSession(root, head.crs).head.steps["reflect"]).toBe("pending");
    const plan = await resume(root, head.crs, pathReconcilers());
    expect(plan.head.steps["reflect"]).toBe("unknown");
    expect(foldSteps(readSteps(root, head.crs)).steps["reflect"]).toBe("unknown");
  });
});

describe("a finished command", () => {
  const LINK = { kind: "url", url: "https://docs.example.com/a" } as const;
  const page = async () => ({
    ok: true as const,
    url: LINK.url,
    status: 200,
    contentType: "text/plain",
    text: "Widgets.",
  });
  const job = { env: {}, by: "sys:creation", fetchLink: page };

  type Run = (root: string, crs: string, cmd: string) => unknown;
  /** Every command that changes a session, but starting one, with what it needs done first. */
  const COMMANDS: Readonly<
    Record<Exclude<SessionCommandKind, "creation.start">, { first?: Run; run: Run }>
  > = {
    ...(Object.fromEntries(
      (["build", "rehearse", "activate"] as const).map((step) => [
        `creation.${step}`,
        {
          first: (root: string, crs: string) =>
            moveSession(root, crs, "generated", { harness: { id: null, dir: temp("made") } }),
          run: (root: string, crs: string, cmd: string) =>
            runMadeStep(root, crs, step, { cmd }, async () => ({ state: "succeeded" })),
        },
      ]),
    ) as Record<`creation.${"build" | "rehearse" | "activate"}`, { first: Run; run: Run }>),
    "creation.sources.add": { run: (root, crs, cmd) => addToTray(root, crs, LINK, { cmd }) },
    "creation.sources.exclude": {
      first: (root, crs) => addToTray(root, crs, LINK),
      run: (root, crs, cmd) =>
        leaveOut(root, crs, readSources(root, crs)[0]?.id ?? "csrc_none", { cmd }),
    },
    "creation.uploads.add": {
      run: (root, crs, cmd) =>
        uploadToTray(root, crs, { name: "a.txt", bytes: new Uint8Array([97]) }, { cmd }),
    },
    "creation.discover": {
      first: (root, crs) => addToTray(root, crs, LINK),
      run: (root, crs, cmd) => runCreationJob(root, crs, "discover", { ...job, cmd }),
    },
    "creation.reflect": {
      run: (root, crs, cmd) => runCreationJob(root, crs, "reflect", { ...job, cmd }),
    },
    "creation.intent.edit": {
      run: (root, crs, cmd) => editIntent(root, crs, { purpose: "Keep notes." }, { cmd }),
    },
    "creation.answer": {
      run: (root, crs, cmd) => answerQuestion(root, crs, "name", { text: "helper" }, { cmd }),
    },
    "creation.agreement.edit": {
      run: (root, crs, cmd) => editAgreement(root, crs, { preset: "prepare" }, { cmd }),
    },
    "creation.generate": {
      first: (root, crs) => {
        answerQuestion(root, crs, "name", { text: "helper" });
        answerQuestion(root, crs, "purpose", { text: "Keep my notes tidy." });
      },
      run: async (root, crs, cmd) => {
        const registry = openHangarRegistry({
          root: join(root, "..", "registry"),
          watchmeRoot: join(root, "..", "watchme"),
          env: {},
        });
        const dir = join(temp("made"), "helper");
        const made = await generateHarness(root, crs, { dir, owner: true, registry, check, cmd });
        expect(made.ok).toBe(true);
      },
    },
    "creation.resume": {
      run: (root, crs, cmd) => resume(root, crs, pathReconcilers(), { cmd }),
    },
    "creation.cancel": { run: (root, crs, cmd) => cancelSession(root, crs, { cmd }) },
    "creation.cleanup": { run: (root, crs, cmd) => cleanup(root, crs, [], { cmd }) },
  };

  test("each command leaves one row naming its receipt, with no content, and none when refused", async () => {
    const kinds = CREATION_COMMAND_KINDS.map((row) => row.id as string).filter(
      (id) =>
        id.startsWith("creation.") &&
        !["creation.model.set", "creation.corrections.add"].includes(id),
    );
    expect([...Object.keys(COMMANDS), "creation.start"].sort()).toEqual([...kinds].sort());
    expect(kinds).toHaveLength(16);
    for (const [kind, { first, run }] of Object.entries(COMMANDS)) {
      const root = home(`finished-${kind.replaceAll(".", "-")}`);
      const { crs } = open(root);
      first?.(root, crs);
      const [refused, cmd] = [mintId("cmd"), mintId("cmd")];
      holdAs(root, crs, process.ppid);
      await expect((async () => run(root, crs, refused))()).rejects.toThrow(
        expect.objectContaining({ code: "busy" }),
      );
      holdAs(root, crs, gonePid());
      expect([kind, readFinishedCommands(root, crs)]).toEqual([kind, []]);
      await run(root, crs, cmd);
      const rows = readFinishedCommands(root, crs);
      expect(rows).toEqual([{ at: expect.any(String), cmd, kind }] as never);
    }
  }, 30_000);

  test("starting leaves one too, and a start that was refused leaves no session", () => {
    const root = home("finished-start");
    const start = { root, outcome: "something-else", from: "cli" } as const;
    const cmd = mintId("cmd");
    const { crs } = openSession({ ...start, createdBy: null, cmd });
    expect(readFinishedCommands(root, crs).map((row) => [row.kind, row.cmd])).toEqual([
      ["creation.start", cmd],
    ]);
    expect(statSync(join(root, crs, "commands.jsonl")).mode & 0o777).toBe(0o600);
    expect(() => openSession({ ...start, createdBy: "sam@laptop", cmd: mintId("cmd") })).toThrow(
      SessionError,
    );
    expect(readdirSync(root)).toEqual([crs]);
  });

  test("a command that ended failed, waiting for a person or with a problem leaves none", async () => {
    const root = home("finished-not");
    const { crs } = open(root);
    const cmd = mintId("cmd");
    addToTray(root, crs, {
      kind: "repo",
      connection: mintId("con"),
      binding: "project",
      provider: "github",
      target: "acme/widgets",
    });
    const needs = await runCreationJob(root, crs, "discover", {
      ...job,
      cmd,
      credentialOf: () => ({ ok: false, remedy: "connect-github" }),
    });
    expect(needs.state).toBe("needs-user-action");
    const failed = await runCreationJob(root, crs, "reflect", {
      ...job,
      cmd,
      released: true,
      complete: async () => {
        throw new Error("the model could not be reached");
      },
    });
    expect(failed.state).toBe("failed");
    answerQuestion(root, crs, "name", { text: "helper" });
    answerQuestion(root, crs, "purpose", { text: "Keep my notes tidy." });
    const made = await generateHarness(root, crs, {
      dir: join(temp("not-made"), "helper"),
      owner: true,
      registry: openHangarRegistry({ root: join(root, "..", "registry"), env: {} }),
      check: () => [{ path: [], message: "a hidden value", code: "invalid" }],
      cmd,
    });
    expect(made.ok).toBe(false);
    expect(readFinishedCommands(root, crs)).toEqual([]);
  });

  test("the row is the last thing written before the session is let go, and a cut-off row costs only itself", () => {
    const root = home("finished-last");
    const { crs } = open(root);
    const cmd = mintId("cmd");
    const path = join(root, crs, "commands.jsonl");
    writeFileSync(path, `{"at":"2026-01-01T00:00:00.000Z","cmd":"cmd_`);
    underLease(root, crs, { what: "a", command: { kind: "creation.answer", cmd } }, () => {
      expect(readFinishedCommands(root, crs)).toEqual([]);
      expect(sessionHolder(root, crs)?.what).toBe("a");
    });
    expect(readFinishedCommands(root, crs).map((row) => row.cmd)).toEqual([cmd]);
  });
});

describe("after the harness is generated, or the session is cancelled", () => {
  test("nothing more is written: not an answer, a row, a purpose or a source", () => {
    for (const to of ["generated", "cancelled"] as const) {
      const root = home(`frozen-${to}`);
      const head = open(root);
      moveSession(root, head.crs, to);
      const before = readFileSync(join(root, head.crs, "session.json"), "utf8");
      const writes: (() => unknown)[] = [
        () => answerQuestion(root, head.crs, "name", { text: "other" }),
        () => editAgreement(root, head.crs, { preset: "operate" }),
        () => editIntent(root, head.crs, { purpose: "Something else." }),
        () => addToTray(root, head.crs, { kind: "url", url: "https://docs.example.com/a" }),
        () => uploadToTray(root, head.crs, { name: "a.txt", bytes: new Uint8Array([97]) }),
        () => writeDraft(root, head.crs, "answers", {}),
      ];
      for (const write of writes) {
        expect(write).toThrow(expect.objectContaining({ code: "illegal" }));
      }
      expect(readFileSync(join(root, head.crs, "session.json"), "utf8")).toBe(before);
      expect(readSources(root, head.crs)).toEqual([]);
    }
  });
});

describe("the agreement", () => {
  test("an edit keeps what it does not name, and a row set to nothing is unset", () => {
    const root = home("agreement-merge");
    const { crs } = open(root);
    editAgreement(root, crs, { preset: "observe", rows: { budget: 35 } });
    editAgreement(root, crs, { checks: [["bun", "test"]] });
    editAgreement(root, crs, { rows: { schedule: null } });
    expect(readAgreement(root, crs)).toMatchObject({
      rev: 3,
      value: {
        preset: "observe",
        checks: [["bun", "test"]],
        rows: { budget: 35, schedule: null },
      },
    });
  });
});

describe("the discovery step", () => {
  const page = async (url: string) => ({
    ok: true as const,
    url,
    status: 200,
    contentType: "text/plain" as const,
    text: "Widgets.",
  });

  test("reading the links alone leaves it unfinished while another source waits", async () => {
    const root = home("links-only");
    const head = open(root);
    const deps = { env: {}, by: "sys:creation", fetchLink: page };
    addToTray(root, head.crs, { kind: "url", url: "https://docs.example.com/a" });
    uploadToTray(root, head.crs, { name: "a.txt", bytes: new TextEncoder().encode("Notes.") });
    expect((await runCreationJob(root, head.crs, "fetch", deps)).state).toBe("pending");
    expect(readSession(root, head.crs).head.steps["discover"]).toBe("pending");
    expect((await runCreationJob(root, head.crs, "discover", deps)).state).toBe("succeeded");
  });

  test("a source added after it finished reopens it", async () => {
    const root = home("reopened");
    const head = open(root);
    const deps = { env: {}, by: "sys:creation", fetchLink: page };
    addToTray(root, head.crs, { kind: "url", url: "https://docs.example.com/a" });
    await runCreationJob(root, head.crs, "discover", deps);
    addToTray(root, head.crs, { kind: "url", url: "https://docs.example.com/b" });
    expect(readSession(root, head.crs).head.steps["discover"]).toBe("pending");
  });
});

describe("cleanup", () => {
  test("lists only what the session made, keeps a file it did not make, and needs the folder's name", async () => {
    const root = home("cleanup");
    const head = open(root);
    answerQuestion(root, head.crs, "name", { text: "helper" });
    answerQuestion(root, head.crs, "purpose", { text: "Answer questions." });
    const registry = openHangarRegistry({
      root: join(root, "..", "registry"),
      watchmeRoot: join(root, "..", "watchme"),
      env: {},
    });
    const dir = join(temp("harnesses"), "helper");
    const made = await generateHarness(root, head.crs, { dir, owner: true, registry, check });
    expect(made.ok).toBe(true);
    writeFileSync(join(dir, "notes.txt"), "mine");

    const plan = cleanupPlan(root, head.crs);
    expect(plan.map((i) => [i.kind, i.confirmName])).toEqual([
      ["eval-file", "helper"],
      ["eval-file", "helper"],
      ["spec-file", "helper"],
      ["registry-entry", "helper"],
    ]);
    // Each thing of the harness needs the name, however few are asked for.
    for (const item of plan) {
      await expect(
        cleanup(root, head.crs, [item], { confirm: true, harness: MAY }),
      ).rejects.toThrow("Type the folder's name (helper) to remove it.");
    }
    const dry = await cleanup(root, head.crs, plan);
    expect(dry).toMatchObject({ dryRun: true, removed: plan });
    expect(dry.kept.map((k) => [k.item.kind, k.why])).toEqual([
      ["harness-dir", "it holds files this setup did not make"],
    ]);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);

    const done = await cleanup(root, head.crs, plan, {
      confirm: true,
      confirmName: "helper",
      unregister: (key) => {
        registry.remove(key);
      },
      harness: MAY,
    });
    expect(done.removed.map((i) => i.kind)).toEqual([
      "eval-file",
      "eval-file",
      "spec-file",
      "registry-entry",
    ]);
    expect(cleanupPlan(root, head.crs)).toEqual([]);
    expect(existsSync(join(dir, "eval"))).toBe(false);
    expect(done.kept.map((k) => k.item.kind)).toEqual(["harness-dir"]);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(false);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
    expect(registry.list()).toHaveLength(0);
  });

  /** A harness made and registered, in a Home of its own. */
  const made = async (name: string) => {
    const root = home(name);
    const { crs } = open(root);
    answerQuestion(root, crs, "name", { text: "helper" });
    answerQuestion(root, crs, "purpose", { text: "Answer questions." });
    const registry = openHangarRegistry({
      root: join(root, "..", "registry"),
      watchmeRoot: join(root, "..", "watchme"),
      env: {},
    });
    const dir = join(temp(`${name}-harness`), "helper");
    const got = await generateHarness(root, crs, { dir, owner: true, registry, check });
    expect(got.ok).toBe(true);
    const unregister = (key: string) => {
      registry.remove(key);
    };
    const clean = (harness?: Partial<HarnessChecks>) =>
      cleanup(root, crs, cleanupPlan(root, crs), {
        confirm: true,
        confirmName: "helper",
        unregister,
        ...(harness !== undefined ? { harness: { ...MAY, ...harness } } : {}),
      });
    return { root, crs, registry, dir, clean };
  };

  test("a registered harness goes only for who may remove it, and not while it runs", async () => {
    const h = await made("guarded");
    const before = readdirSync(h.dir, { recursive: true });
    for (const checks of [undefined, { mayRemove: () => false }]) {
      await expect(h.clean(checks)).rejects.toMatchObject({
        code: "forbidden",
        message: "Only this harness's owner can remove it.",
      });
    }
    await expect(h.clean({ running: () => true })).rejects.toMatchObject({
      code: "conflict",
      message: "It is running. Stop it first.",
    });
    expect(readdirSync(h.dir, { recursive: true })).toEqual(before);
    expect(h.registry.list()).toHaveLength(1);
    expect((await h.clean({})).kept).toEqual([]);
    expect([existsSync(h.dir), h.registry.list()]).toEqual([false, []]);
    expect(harnessRemoved(h.root, h.crs)).toBe(true);
  }, 20_000);

  /** Record GitHub access for the one harness on the list; answers what takes it back. */
  const bound = (h: Awaited<ReturnType<typeof made>>) => {
    const [row] = h.registry.list();
    const file = join(h.root, "..", "registry", "hangar", HOME_ACCESS_REL);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, bindings: { [row?.id ?? ""]: { app: {} } } }));
    return { row, end: () => rmSync(file) };
  };

  test("a harness with GitHub access keeps everything, the plan says so and why, and it goes once that ends", async () => {
    const h = await made("held");
    const { row, end } = bound(h);
    // The session's own folder holds a clone, which goes when the harness can.
    const clone = join(sessionPaths(h.root, h.crs).work, "clone");
    mkdirSync(clone, { recursive: true });
    recordResource(h.root, h.crs, { kind: "clone", path: clone, state: "finished" });
    const held = (dir: string) => h.registry.heldBy(dir, { forAnyone: true });
    const why = held(h.dir) ?? "none";
    expect(why).toEndWith(`crewhaus repo unbind app --harness ${row?.id}`);
    const before = readdirSync(h.dir, { recursive: true });
    const harness = { ...MAY, held };
    const dry = await cleanup(h.root, h.crs, cleanupPlan(h.root, h.crs), { harness });
    expect([dry.dryRun, dry.blocked, dry.removed]).toEqual([true, true, []]);
    const stays = "it stays as long as the harness keeps its place on Home's list";
    expect(dry.kept.map((k) => [k.item.kind, k.why])).toEqual([
      ["clone", "it goes when the harness can be removed"],
      ["eval-file", stays],
      ["eval-file", stays],
      ["spec-file", stays],
      ["harness-dir", stays],
      ["registry-entry", why],
    ]);
    const refused = { code: "conflict", message: why };
    await expect(h.clean({ held })).rejects.toMatchObject(refused);
    // Who may not remove it is told that, and one thing asked for by itself says why too.
    await expect(h.clean({ held, mayRemove: () => false })).rejects.toMatchObject({
      code: "forbidden",
    });
    const spec = cleanupPlan(h.root, h.crs).filter((item) => item.kind === "spec-file");
    const one = await cleanup(h.root, h.crs, spec, { harness });
    expect([one.blocked, one.removed, one.kept.map((k) => k.why)]).toEqual([true, [], [why]]);
    await expect(
      cleanup(h.root, h.crs, spec, { confirm: true, confirmName: "helper", harness }),
    ).rejects.toMatchObject(refused);
    expect(readdirSync(h.dir, { recursive: true })).toEqual(before);
    expect([existsSync(clone), h.registry.list().map((e) => e.id)]).toEqual([
      true,
      [row?.id ?? "none"],
    ]);
    expect(harnessRemoved(h.root, h.crs)).toBe(false);

    end();
    expect((await h.clean({ held })).kept).toEqual([]);
    expect([existsSync(h.dir), existsSync(clone), h.registry.list()]).toEqual([false, false, []]);
  }, 20_000);

  test("access recorded after a cleanup looked keeps the harness's place, and what ends it is said", async () => {
    const h = await made("bound");
    const { row } = bound(h);
    const { kept } = await h.clean({ held: () => undefined });
    expect(kept.find((k) => k.item.kind === "registry-entry")?.why).toContain(
      `crewhaus repo unbind app --harness ${row?.id}`,
    );
    expect(h.registry.list().map((e) => e.id)).toEqual([row?.id ?? "none"]);
  }, 20_000);

  test("nothing is removed through a link, in the harness folder or in place of it", async () => {
    const h = await made("linked");
    const other = temp("elsewhere");
    for (const file of readdirSync(join(h.dir, "eval"))) {
      writeFileSync(join(other, file), readFileSync(join(h.dir, "eval", file)));
    }
    const files = readdirSync(other).sort();
    expect(files.length).toBeGreaterThan(0);
    rmSync(join(h.dir, "eval"), { recursive: true });
    symlinkSync(other, join(h.dir, "eval"));
    const whole = join(temp("moved"), "helper");
    renameSync(h.dir, whole);
    symlinkSync(whole, h.dir);
    const all = await h.clean({});
    expect(all.removed).toEqual([]);
    expect(new Set(all.kept.slice(0, 4).map((k) => k.why))).toEqual(
      new Set(["a folder on the way to it is a link"]),
    );
    expect(existsSync(join(whole, "crewhaus.yaml"))).toBe(true);
    renameSync(h.dir, join(temp("link"), "helper"));
    renameSync(whole, h.dir);
    const some = await h.clean({});
    expect(some.kept.map((k) => [k.item.kind, k.why])).toEqual([
      ["eval-file", "a folder on the way to it is a link"],
      ["eval-file", "a folder on the way to it is a link"],
      ["harness-dir", "it holds files this setup did not make"],
    ]);
    expect(readdirSync(other).sort()).toEqual(files);
  }, 20_000);

  test("refuses anything the ledger does not name", async () => {
    const root = home("unknown");
    const head = open(root);
    await expect(
      cleanup(root, head.crs, [{ kind: "spec-file", path: join(root, "elsewhere.yaml") }], {
        confirm: true,
      }),
    ).rejects.toThrow("only what the session made");
  });
});

describe("what crewhaus init records", () => {
  test("a generated session with the folder and the spec, and no registry entry", () => {
    const hangar = temp("init-root");
    const dir = temp("init-dir");
    const got = recordInitSession({
      dir,
      specFile: "crewhaus.yaml",
      specText: "name: helper\n",
      madeDir: true,
      env: { CREWHAUS_HANGAR_ROOT: hangar },
    });
    expect(got.recorded).toBe(true);
    if (!got.recorded) return;
    const root = join(hangar, "creation");
    expect(readSession(root, got.crs).head.state).toBe("generated");
    expect(readResources(root, got.crs).map((r) => r.kind)).toEqual(["harness-dir", "spec-file"]);
  });

  test("a registry entry is the session's only when it was made with it", () => {
    for (const newEntry of [true, false]) {
      const root = home("made-home");
      const dir = temp("made-harness");
      const crs = recordMadeHarness(root, {
        from: "demo",
        harness: { id: "hns_0123456789ab", dir },
        newEntry,
        createdBy: null,
        madeDir: false,
        files: [],
      });
      const kinds = readResources(root, crs).map((row) => row.kind);
      expect([newEntry, kinds.includes("registry-entry")]).toEqual([newEntry, newEntry]);
    }
  });

  test("cleaning up after init keeps a spec edited since, and a folder that was there before", async () => {
    const hangar = temp("init-clean-root");
    const env = { CREWHAUS_HANGAR_ROOT: hangar };
    const root = join(hangar, "creation");
    const record = (dir: string) => {
      writeFileSync(join(dir, "crewhaus.yaml"), "name: helper\n");
      const got = recordInitSession({
        dir,
        specFile: "crewhaus.yaml",
        specText: "name: helper\n",
        madeDir: false,
        env,
      });
      if (!got.recorded) throw new Error(got.why);
      return got.crs;
    };
    const edited = temp("init-edited");
    const one = record(edited);
    writeFileSync(join(edited, "crewhaus.yaml"), "name: mine\n");
    expect(cleanupPlan(root, one)).toEqual([]);
    const kept = await cleanup(root, one, cleanupPlan(root, one), { confirm: true });
    expect(kept.removed).toEqual([]);
    expect(kept.kept.map((k) => k.why)).toEqual(["it was edited after the session wrote it"]);
    expect(readFileSync(join(edited, "crewhaus.yaml"), "utf8")).toBe("name: mine\n");

    const plain = temp("init-plain");
    const two = record(plain);
    const plan = cleanupPlan(root, two);
    expect(plan.map((i) => i.kind)).toEqual(["spec-file"]);
    await cleanup(root, two, plan, { confirm: true, confirmName: basename(plain) });
    expect(existsSync(join(plain, "crewhaus.yaml"))).toBe(false);
    expect(existsSync(plain)).toBe(true);
  });

  test("nothing when the registry is turned off, or for a temporary folder under the default root", () => {
    const hangar = temp("init-off");
    expect(
      recordInitSession({
        dir: temp("init-dir"),
        specFile: "crewhaus.yaml",
        specText: "name: helper\n",
        madeDir: true,
        env: { CREWHAUS_HANGAR_ROOT: hangar, CREWHAUS_NO_REGISTRY: "1" },
      }),
    ).toEqual({ recorded: false, why: "opted-out" });
    expect(existsSync(join(hangar, "creation"))).toBe(false);
    expect(
      recordInitSession({
        dir: temp("init-dir"),
        specFile: "crewhaus.yaml",
        specText: "name: helper\n",
        madeDir: true,
        env: {},
      }),
    ).toEqual({
      recorded: false,
      why: "temporary",
    });
  });
});

const _states: readonly CreationStepState[] = CREATION_STEP_STATES;
void _states;

test("the sessions entry reaches no agent loop, model, compiler, memory, skill or interview", () => {
  const packages = join(import.meta.dir, "..", "..", "..");
  const entryOf = (spec: string): string | undefined => {
    const [, name = "", ...rest] = spec.split("/");
    const file = join(packages, name, "package.json");
    if (!existsSync(file)) return undefined;
    const { exports, main } = JSON.parse(readFileSync(file, "utf8"));
    const key = rest.length === 0 ? "." : `./${rest.join("/")}`;
    const found = exports?.[key] ?? (key === "." ? main : undefined);
    if (found === undefined) return undefined;
    return join(packages, name, typeof found === "string" ? found : found.default);
  };
  const seen = new Set<string>();
  const reached = new Set<string>();
  const walk = (from: string): void => {
    const path = [from, `${from}.ts`, join(from, "index.ts")].find(
      (p) => p.endsWith(".ts") && existsSync(p),
    );
    if (path === undefined || seen.has(path)) return;
    seen.add(path);
    const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // Static imports only; a type import loads nothing.
    for (const [, spec = ""] of source.matchAll(
      /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm,
    )) {
      if (spec.startsWith(".")) walk(join(path, "..", spec));
      else if (spec.startsWith("@crewhaus/")) {
        reached.add(spec.split("/").slice(0, 2).join("/"));
        const entry = entryOf(spec);
        if (entry !== undefined) walk(entry);
      }
    }
  };
  walk(join(import.meta.dir, "index.ts"));
  // It got as far as the plan and what the plan needs, so an empty walk cannot pass.
  expect([...seen].some((p) => p.endsWith("creation-engine/src/plan.ts"))).toBe(true);
  expect(reached.has("@crewhaus/spec-patch")).toBe(true);
  for (const heavy of [
    "@crewhaus/runtime-core",
    "@crewhaus/memory-service",
    "@crewhaus/skills-registry",
    "@crewhaus/model-service",
    "@crewhaus/compiler",
  ]) {
    expect([heavy, reached.has(heavy)]).toEqual([heavy, false]);
  }
  expect([...seen].filter((p) => p.endsWith("creation-engine/src/interview.ts"))).toEqual([]);
});
