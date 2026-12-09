import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREATION_STEP_MACHINE,
  CREATION_STEP_STATES,
  type CreationStepState,
} from "@crewhaus/control-contract";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { createSpecFile } from "@crewhaus/spec-patch/commit";
import { generateHarness } from "../generation";
import { recordInitSession } from "./init";
import { cleanup, cleanupPlan, pathReconcilers, registryReconciler, resume } from "./resume";
import { answerQuestion } from "./steps";
import {
  SessionError,
  type SessionFs,
  UPLOAD_CAPS,
  _setAfterStepAppendForTest,
  addUpload,
  foldSteps,
  openSession,
  readResources,
  readSession,
  readSources,
  readSteps,
  recordResource,
  transition,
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
    const root = temp("illegal");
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
    const root = temp("remedy");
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
    const root = temp("modes");
    const head = open(root);
    const dir = join(root, head.crs);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "session.json")).mode & 0o777).toBe(0o600);
    expect(head.crs).toMatch(/^crs_[0-9a-z]{26}$/);
  });

  test("a step is written before it is answered: a crash after the row leaves the row to resume from", () => {
    const root = temp("persist");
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
    const root = temp("cas");
    const head = open(root);
    transition(root, head.crs, "context", "working", { expectedRev: head.rev });
    expect(() =>
      transition(root, head.crs, "discover", "working", { expectedRev: head.rev }),
    ).toThrow(expect.objectContaining({ code: "conflict" }));
  });

  test("reading a session opens at most two files", () => {
    const root = temp("reads");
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
    const root = temp("answers");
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

describe("uploads", () => {
  test("are stored by their digest, and a file, a count or a session past its cap is refused with nothing stored", () => {
    const root = temp("uploads");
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
      expect.objectContaining({ code: "too_large" }),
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
      root: join(root, "registry"),
      watchmeRoot: join(root, "watchme"),
      env: {},
    });

  test("a crash after the spec and before the registry entry resumes into one spec and one entry", async () => {
    const root = temp("resume");
    const head = open(root);
    answerQuestion(root, head.crs, "name", { text: "helper" });
    answerQuestion(root, head.crs, "purpose", { text: "Answer questions." });
    const registry = registryAt(root);
    const dir = join(root, "harnesses", "helper");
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
        createSpecFile: counted,
        afterResource: (k) => {
          if (k === "spec-file:finished") throw new Error("crashed");
        },
      }),
    ).rejects.toThrow("crashed");
    expect(registry.list()).toHaveLength(0);

    const plan = await resume(root, head.crs, [...pathReconcilers(), registryReconciler(registry)]);
    expect(plan.retry).toBe("context");
    const done = await generateHarness(root, head.crs, {
      dir,
      owner: true,
      registry,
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
    const root = temp("reuse");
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

describe("cleanup", () => {
  test("lists only what the session made, keeps a file it did not make, and needs the folder's name", async () => {
    const root = temp("cleanup");
    const head = open(root);
    answerQuestion(root, head.crs, "name", { text: "helper" });
    const registry = openHangarRegistry({
      root: join(root, "registry"),
      watchmeRoot: join(root, "watchme"),
      env: {},
    });
    const dir = join(root, "harnesses", "helper");
    const made = await generateHarness(root, head.crs, { dir, owner: true, registry });
    expect(made.ok).toBe(true);
    writeFileSync(join(dir, "notes.txt"), "mine");

    const plan = cleanupPlan(root, head.crs);
    expect(plan.map((i) => i.kind)).toEqual(["registry-entry", "spec-file", "harness-dir"]);
    await expect(cleanup(root, head.crs, plan, { confirm: true })).rejects.toThrow(
      "Type the folder's name",
    );
    const dry = await cleanup(root, head.crs, plan, { confirmName: "helper" });
    expect(dry.dryRun).toBe(true);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);

    const done = await cleanup(root, head.crs, plan, {
      confirm: true,
      confirmName: "helper",
      unregister: (key) => {
        registry.remove(key);
      },
    });
    expect(done.removed.map((i) => i.kind)).toEqual(["registry-entry", "spec-file"]);
    expect(done.kept.map((k) => k.item.kind)).toEqual(["harness-dir"]);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(false);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
    expect(registry.list()).toHaveLength(0);
  });

  test("refuses anything the ledger does not name", async () => {
    const root = temp("unknown");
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
      env: { CREWHAUS_HANGAR_ROOT: hangar },
    });
    expect(got.recorded).toBe(true);
    if (!got.recorded) return;
    const root = join(hangar, "creation");
    expect(readSession(root, got.crs).head.state).toBe("generated");
    expect(readResources(root, got.crs).map((r) => r.kind)).toEqual(["harness-dir", "spec-file"]);
  });

  test("nothing when the registry is turned off, or for a temporary folder under the default root", () => {
    const hangar = temp("init-off");
    expect(
      recordInitSession({
        dir: temp("init-dir"),
        specFile: "crewhaus.yaml",
        env: { CREWHAUS_HANGAR_ROOT: hangar, CREWHAUS_NO_REGISTRY: "1" },
      }),
    ).toEqual({ recorded: false, why: "opted-out" });
    expect(existsSync(join(hangar, "creation"))).toBe(false);
    expect(
      recordInitSession({ dir: temp("init-dir"), specFile: "crewhaus.yaml", env: {} }),
    ).toEqual({
      recorded: false,
      why: "temporary",
    });
  });
});

const _states: readonly CreationStepState[] = CREATION_STEP_STATES;
void _states;
