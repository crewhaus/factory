/**
 * A setup is never stuck with a folder: one that cannot be made is refused on the folder and
 * let go, and one that a person changed or moved is kept for them by a cleanup, after which the
 * setup makes its harness somewhere else. One that a person closed stays whole: the setup makes
 * its harness somewhere else without a cleanup.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  casAppend,
  commandsLedgerOf,
  decisionsLedger,
  segmentRel,
} from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { commitSpec, specRev } from "@crewhaus/spec-patch/commit";
import { generateHarness, newFolderProblem } from "./generation";
import {
  RECORDS_UNREADABLE,
  heldByRecords,
  ownFolders,
  startedFolder,
} from "./session/harness-folder";
import { runCreationJob } from "./session/jobs";
import {
  type HarnessChecks,
  cleanup,
  cleanupKept,
  cleanupPlan,
  nextStep,
  pathReconcilers,
  resume,
} from "./session/resume";
import { addToTray, answerQuestion, cancelSession, leaveOut, uploadToTray } from "./session/steps";
import {
  type ResourceRow,
  type SessionError,
  openSession,
  readResources,
  readSession,
  recordResource,
  sessionPaths,
  transition,
  writeExcerpts,
} from "./session/store";
import { sessionSummary, sessionView } from "./view";
import { windowsTakesName } from "./windows-name";

const ROOTS: string[] = [];
const CLOSED: string[] = [];
const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `creation-way-out-${name}-`)));
  ROOTS.push(dir);
  return dir;
};
/** Take every permission from a folder until the test ends. */
const closeFolder = (dir: string, mode = 0o000): void => {
  chmodSync(dir, mode);
  CLOSED.push(dir);
};
afterEach(() => {
  for (const dir of CLOSED.splice(0).reverse()) if (existsSync(dir)) chmodSync(dir, 0o755);
});
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

/** Permissions stop nobody who runs as root, and a mode closes no folder on Windows. */
const asPerson = test.skipIf(process.platform === "win32" || process.getuid?.() === 0);
/** The ways to close a folder so that nobody can look at what is in it. */
const SHUT = [
  ["to everything", 0o000],
  ["but for its names", 0o444],
  ["without the right to enter it", 0o666],
] as const;
const MAY_BE_YOURS = "this setup stopped while it was making it, so it may be yours";
const NO_FOLDER = "A folder cannot be made there. Pick another one.";
const ME = { managesHome: true, managesRegistry: true, owner: true };
const MAY: HarnessChecks = { registered: () => true, mayRemove: () => true, running: () => false };

function setup(name: string) {
  const root = join(temp(name), "creation");
  const registry = openHangarRegistry({
    root: join(root, "..", "registry"),
    watchmeRoot: join(root, "..", "watchme"),
    env: {},
  });
  const { crs } = openSession({ root, outcome: "something-else", createdBy: null, from: "cli" });
  answerQuestion(root, crs, "purpose", { text: "Answer questions." });
  const generate = (more: object = {}) =>
    generateHarness(root, crs, { owner: true, registry, check: () => [], ...more });
  /** Generate until `moment`, then stop as a process that died would. */
  const stopAt = (moment: string, more: object) =>
    expect(
      generate({
        ...more,
        afterResource: (kind: string) => {
          if (kind === moment) throw new Error("crashed");
        },
      }),
    ).rejects.toThrow("crashed");
  const clean = (confirmName: string, checks: Partial<HarnessChecks> = {}) =>
    cleanup(root, crs, cleanupPlan(root, crs), {
      confirm: true,
      confirmName,
      harness: { ...MAY, ...checks },
      unregister: (key) => {
        registry.remove(key);
      },
    });
  const view = () => sessionView(root, crs, ME, { model: null });
  /** What a generate answers: where it was made, or the refusal and the field it is about. */
  const said = async (more: object = {}): Promise<readonly unknown[]> => {
    try {
      const got = await generate(more);
      return got.ok ? ["made", got.harness.dir] : [got.field, got.issues[0]?.message];
    } catch (err) {
      const { code, field, message } = err as { code?: string; field?: string; message: string };
      return [field, message, code];
    }
  };
  return { root, crs, registry, generate, stopAt, clean, view, said };
}

/** The longest path this computer takes, its closing NUL included. */
const LONGEST_PATH = process.platform === "linux" ? 4096 : 1024;

/** A path of exactly `length` below `base`, in names short enough for any file system. */
const ofLength = (base: string, length: number): string => {
  let path = base;
  while (length - path.length > 101) path = join(path, "z".repeat(90));
  return join(path, "z".repeat(length - path.length - 1));
};

describe("a folder that cannot be used", () => {
  asPerson(
    "is refused on the folder, whatever is in its way, and the next one works",
    async () => {
      const s = setup("refused");
      const base = temp("places");
      const readOnly = join(base, "read-only");
      const shut = join(base, "shut");
      const empty = join(base, "empty");
      for (const dir of [readOnly, shut, empty]) mkdirSync(dir);
      closeFolder(readOnly, 0o555);
      closeFolder(shut);
      closeFolder(empty, 0o555);
      const places = [
        join(readOnly, "helper"),
        join(readOnly, "a", "b", "helper"),
        join(shut, "helper"),
        join(shut, "a", "helper"),
        empty,
        join(base, "x".repeat(300)),
        ofLength(base, LONGEST_PATH + 100),
        // The folder itself would fit, and the files that go in it would not.
        ofLength(base, LONGEST_PATH - 74),
      ];
      for (const dir of places) {
        const [field, message] = await s.said({ dir });
        expect([dir, field, message]).toEqual([dir, "dir", NO_FOLDER]);
        expect([dir, newFolderProblem(s.root, dir)]).toEqual([
          dir,
          { code: "not_allowed", message: NO_FOLDER },
        ]);
        expect([dir, startedFolder(s.root, s.crs)]).toEqual([dir, undefined]);
      }
      const good = join(base, "helper");
      expect(await s.said({ dir: good })).toEqual(["made", good]);
    },
    20_000,
  );

  test("is refused on Windows by a name it does not take, which it says only when one is made", async () => {
    for (const name of [
      "x".repeat(256),
      "what?",
      "a:b",
      "a|b",
      'say "hi"',
      "a\tb",
      "ends.",
      "ends ",
      "NUL",
      "con.d",
      "aux .d",
      "Com1",
      "lpt\u00b2",
    ]) {
      expect([name, windowsTakesName(name)]).toEqual([name, false]);
    }
    const good = ["x".repeat(255), "helper", ".helper", "a b", "console", "com", "com10", "nul-1"];
    for (const name of good) expect([name, windowsTakesName(name)]).toEqual([name, true]);

    const s = setup("windows");
    const base = temp("windows-in");
    const there = join(base, "is it there?");
    mkdirSync(there);
    const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      for (const dir of [
        join(base, "what?"),
        join(base, "what?", "helper"),
        join(base, "nul", "helper"),
      ]) {
        expect([dir, newFolderProblem(s.root, dir)]).toEqual([
          dir,
          { code: "not_allowed", message: NO_FOLDER },
        ]);
        expect([dir, ...(await s.said({ dir }))]).toEqual([dir, "dir", NO_FOLDER]);
        expect(readResources(s.root, s.crs)).toEqual([]);
      }
      // Only what has to be made is asked about: a folder that is there has its name already.
      for (const dir of [there, join(there, "helper")]) {
        expect([dir, newFolderProblem(s.root, dir)]).toEqual([dir, undefined]);
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    const dir = join(base, "helper");
    expect(await s.said({ dir })).toEqual(["made", dir]);
  });

  asPerson("is let go when making it is what fails", async () => {
    const s = setup("mkdir");
    const base = temp("raced");
    const dir = join(base, "late", "helper");
    mkdirSync(dirname(dir));
    // Closed between the look and the making, as another program might.
    const got = await s.generate({
      dir,
      afterResource: (kind: string) => {
        if (kind === "harness-dir:created") closeFolder(dirname(dir), 0o555);
      },
    });
    expect(got).toMatchObject({ ok: false, field: "dir", issues: [{ message: NO_FOLDER }] });
    expect(readResources(s.root, s.crs).map((r) => [r.kind, r.state])).toEqual([
      ["harness-dir", "removed"],
    ]);
    const good = join(base, "helper");
    expect(await s.said({ dir: good })).toEqual(["made", good]);
  });

  test("that somebody else made is theirs, though the setup was about to make one there", async () => {
    const s = setup("theirs");
    const base = temp("theirs-in");
    const dir = join(base, "helper");
    await s.stopAt("harness-dir:created", { dir });
    mkdirSync(dir);
    writeFileSync(join(dir, "notes.txt"), "mine");
    expect(await s.said({ dir })).toEqual([
      "dir",
      "That folder already has files in it. Pick an empty one.",
    ]);
    rmSync(join(dir, "notes.txt"));
    // Picking the setup up again looks at the folder, and that makes it no more the setup's.
    expect((await resume(s.root, s.crs, pathReconcilers())).reused).toEqual([]);
    expect(await s.said({ dir })).toEqual(["made", dir]);
    const done = await s.clean("helper");
    expect(done.kept.map((k) => [k.item.path, k.why])).toEqual([[dir, MAY_BE_YOURS]]);
    expect([existsSync(dir), readdirSync(dir)]).toEqual([true, []]);
    // One that appears between the look and the making is refused, not taken.
    const raced = setup("raced-made");
    const late = join(base, "late");
    const got = await raced.generate({
      dir: late,
      afterResource: (kind: string) => {
        if (kind === "harness-dir:created") mkdirSync(late);
      },
    });
    expect(got).toMatchObject({ ok: false, field: "dir" });
    expect(startedFolder(raced.root, raced.crs)).toBeUndefined();
  }, 20_000);

  test("that was only about to be made ties the setup to nothing, even once it is there", async () => {
    const s = setup("about-to");
    const base = temp("two");
    const [first, second] = [join(base, "first"), join(base, "second")];
    await s.stopAt("harness-dir:created", { dir: first });
    expect(startedFolder(s.root, s.crs)).toBeUndefined();
    const kept = () => cleanupKept(s.root, s.crs).map((k) => [k.item.path, k.why]);
    expect(kept()).toEqual([]);
    mkdirSync(first);
    await s.stopAt("harness-dir:finished", { dir: second });
    // A cleanup names it, and never removes it.
    expect(kept()).toEqual([[first, MAY_BE_YOURS]]);
    const dry = await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs));
    expect(dry.removed.map((i) => i.path)).toEqual([second]);
    expect(dry.kept.map((k) => [k.item.path, k.why])).toEqual([[first, MAY_BE_YOURS]]);
    expect(startedFolder(s.root, s.crs)).toBe(second);
    expect(await s.said()).toEqual(["made", second]);
    expect(kept()).toEqual([[first, MAY_BE_YOURS]]);
    const done = await s.clean("second");
    expect(done.kept.map((k) => [k.item.path, k.why])).toEqual([[first, MAY_BE_YOURS]]);
    expect([existsSync(first), existsSync(second)]).toEqual([true, false]);
    // Gone by the person's own hand, there is nothing left to name.
    rmSync(first, { recursive: true });
    expect(kept()).toEqual([]);
  }, 20_000);

  test("that a stop left never keeps a later cleanup from the harness, wherever it was made", async () => {
    const s = setup("about-to-then-edited");
    const base = temp("about-to-then-edited-in");
    const [first, second] = [join(base, "first"), join(base, "second")];
    await s.stopAt("harness-dir:created", { dir: first });
    mkdirSync(first);
    expect(await s.said({ dir: second })).toEqual(["made", second]);
    writeFileSync(join(second, "crewhaus.yaml"), "name: mine\n");
    await s.clean("second");
    expect([existsSync(second), s.registry.list().length]).toEqual([true, 1]);
    // Once the person's edit is gone, what the first cleanup had to leave goes too.
    rmSync(join(second, "crewhaus.yaml"));
    await s.clean("second");
    expect([existsSync(second), s.registry.list(), existsSync(first)]).toEqual([false, [], true]);
  }, 20_000);

  test("that a stop left gives its name to no harness made inside it, and is named once", async () => {
    const s = setup("about-to-around");
    const outer = join(temp("about-to-around-in"), "outer");
    const inner = join(outer, "inner");
    await s.stopAt("harness-dir:created", { dir: outer });
    mkdirSync(outer);
    expect(await s.said({ dir: inner })).toEqual(["made", inner]);
    const names = new Set(cleanupPlan(s.root, s.crs).map((item) => item.confirmName));
    expect([...names]).toEqual(["inner"]);
    const done = await s.clean("inner");
    expect(done.kept.map((k) => [k.item.path, k.why])).toEqual([[outer, MAY_BE_YOURS]]);
    expect([existsSync(inner), s.registry.list(), readdirSync(outer)]).toEqual([false, [], []]);
  }, 20_000);

  test("that this setup used although it was only about to make it loses its records alone", async () => {
    const s = setup("about-to-used");
    const dir = join(temp("about-to-used-in"), "helper");
    await s.stopAt("harness-dir:created", { dir });
    mkdirSync(dir);
    const rows: ResourceRow[] = [
      ...readResources(s.root, s.crs),
      { kind: "spec-file", path: join(dir, "crewhaus.yaml"), state: "finished", at: "x" },
    ];
    // Nobody can say who made it, so it is a person's own and never this setup's to remove.
    expect(ownFolders(rows)).toEqual([dir]);
    const made = rows.map((r) => (r.kind === "harness-dir" ? { ...r, state: "finished" } : r));
    expect(ownFolders(made as ResourceRow[])).toEqual([]);
  });

  test("that a stop left as the only thing the setup may have made is named, with nothing to remove", async () => {
    const s = setup("only-that");
    const dir = join(temp("only-that-in"), "helper");
    await s.stopAt("harness-dir:created", { dir });
    mkdirSync(dir);
    for (const confirm of [false, true]) {
      const done = await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), { confirm });
      expect(done.removed).toEqual([]);
      expect(done.kept.map((k) => [k.item.kind, k.item.path, k.why])).toEqual([
        ["harness-dir", dir, MAY_BE_YOURS],
      ]);
      expect(existsSync(dir)).toBe(true);
    }
    // Once the setup is cancelled no cleanup is offered, so the setup names it by itself.
    expect(s.view()).toMatchObject({ made: 0, kept: [] });
    cancelSession(s.root, s.crs);
    expect(s.view()).toMatchObject({ made: 0, removed: false });
    expect(s.view().kept.map((k) => [k.kind, k.label, k.kept])).toEqual([
      ["harness-dir", dir, MAY_BE_YOURS],
    ]);
  });
});

describe("a setup that stopped on its own folder", () => {
  const WAY_OUT = (crs: string) =>
    `Clean up with crewhaus create cleanup ${crs}, then pick another folder.`;
  /** A cleanup leaves a closed folder alone, so another one is named right away. */
  const PAST_A_CLOSED_ONE = (crs: string) =>
    `Check the folder's permissions, or use another one with crewhaus create generate ${crs} --dir <an empty folder>.`;

  test("after a file was changed: the change is kept, and another folder is taken", async () => {
    const s = setup("edited");
    const base = temp("edited-in");
    const [dir, next] = [join(base, "helper"), join(base, "other")];
    await s.stopAt("registry-entry:created", { dir });
    const mine = `${readFileSync(join(dir, "eval/graders.yaml"), "utf8")}# mine\n`;
    writeFileSync(join(dir, "eval/graders.yaml"), mine);
    const [field, message] = await s.said();
    expect([field, String(message).endsWith(WAY_OUT(s.crs))]).toEqual([undefined, true]);
    expect((await s.clean("helper")).kept.map((k) => k.item.kind)).toEqual([
      "eval-file",
      "harness-dir",
    ]);
    expect(startedFolder(s.root, s.crs)).toBeUndefined();
    const left = () => s.view().kept.map((k) => [k.kind, k.kept]);
    const kept = [
      ["eval-file", "it was edited after the session wrote it"],
      ["harness-dir", "a file this setup wrote is still in it"],
    ];
    expect(left()).toEqual(kept);
    expect(await s.said({ dir: next })).toEqual(["made", next]);
    expect(readFileSync(join(dir, "eval/graders.yaml"), "utf8")).toBe(mine);
    expect([left(), s.view().removed]).toEqual([kept, false]);

    // A second cleanup is about the harness there is now, and asks for its name alone.
    const items = cleanupPlan(s.root, s.crs);
    expect(new Set(items.map((i) => i.confirmName))).toEqual(new Set(["other"]));
    await s.clean("other");
    expect([existsSync(next), readFileSync(join(dir, "eval/graders.yaml"), "utf8")]).toEqual([
      false,
      mine,
    ]);
    expect(s.view().removed).toBe(true);
    // With its change gone, what was left of the first one can go too.
    rmSync(join(dir, "eval"), { recursive: true });
    await s.clean("helper");
    expect([existsSync(dir), cleanupKept(s.root, s.crs)]).toEqual([false, []]);
  }, 20_000);

  test("after its spec was changed, in two folders: each is let go and each has its own name", async () => {
    const s = setup("twice");
    const base = temp("twice-in");
    for (const name of ["one", "two"]) {
      const dir = join(base, name);
      await s.stopAt("registry-entry:created", { dir });
      writeFileSync(join(dir, "crewhaus.yaml"), "name: mine\n");
      await s.said();
      await s.clean(name);
      expect(startedFolder(s.root, s.crs)).toBeUndefined();
    }
    for (const name of ["one", "two"]) {
      rmSync(join(base, name, "crewhaus.yaml"));
    }
    // One that is kept as it is stops its own removal, by its own name, and not the other's.
    const held = (dir: string) => (dir === join(base, "two") ? "It is held." : undefined);
    const dry = await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), {
      harness: { ...MAY, held },
    });
    expect(dry.blocked).toBeUndefined();
    expect(new Set(dry.removed.map((item) => item.confirmName))).toEqual(new Set(["one"]));
    expect(dry.kept.every((k) => k.item.confirmName === "two")).toBe(true);
    await expect(s.clean("two", { held })).rejects.toMatchObject({
      code: "conflict",
      message: "It is held.",
    });
    const done = await s.clean("one", { held });
    expect(existsSync(join(base, "one"))).toBe(false);
    expect(existsSync(join(base, "two"))).toBe(true);
    expect(done.kept.map((k) => k.item.confirmName)).toEqual(done.kept.map(() => "two"));
    await s.clean("two");
    expect(readdirSync(base)).toEqual([]);
    const last = join(base, "three");
    expect(await s.said({ dir: last })).toEqual(["made", last]);
    expect(s.view()).toMatchObject({ removed: false, folder: last });
  }, 20_000);

  test("after its spec was changed, the harness made in another folder is removed whole", async () => {
    const s = setup("changed-then-made");
    const base = temp("changed-then-made-in");
    const [first, next] = [join(base, "first"), join(base, "next")];
    await s.stopAt("registry-entry:created", { dir: first });
    writeFileSync(join(first, "crewhaus.yaml"), "name: mine\n");
    await s.clean("first");
    expect(await s.said({ dir: next })).toEqual(["made", next]);
    expect(s.registry.list().map((entry) => entry.dir)).toEqual([next]);
    await s.clean("next");
    expect([existsSync(next), s.registry.list(), s.view().removed]).toEqual([false, [], true]);
    expect(readFileSync(join(first, "crewhaus.yaml"), "utf8")).toBe("name: mine\n");
  }, 20_000);

  test("a folder a cleanup let go is the setup's again once it goes on there", async () => {
    const s = setup("used-again");
    const dir = join(temp("used-again-in"), "helper");
    await s.stopAt("registry-entry:finished", { dir });
    const graders = join(dir, "eval/graders.yaml");
    writeFileSync(graders, "mine\n");
    await s.clean("helper");
    const rowOf = (kind: string) =>
      readResources(s.root, s.crs).find((r) => r.kind === kind && r.path === dir)?.state;
    expect([startedFolder(s.root, s.crs), rowOf("harness-dir")]).toEqual([undefined, "released"]);
    rmSync(join(dir, "eval"), { recursive: true });
    await s.stopAt("spec-file:created", { dir });
    expect([startedFolder(s.root, s.crs), rowOf("harness-dir")]).toEqual([dir, "finished"]);
    expect(await s.said()).toEqual(["made", dir]);
    await s.clean("helper");
    expect([existsSync(dir), s.registry.list(), s.view().removed]).toEqual([false, [], true]);
  }, 20_000);

  test("a Library entry a cleanup let go is the setup's again too, and goes with it", async () => {
    const s = setup("entry-again");
    const dir = join(temp("entry-again-in"), "helper");
    await s.stopAt("registry-entry:finished", { dir });
    writeFileSync(join(dir, "crewhaus.yaml"), "name: mine\n");
    await s.clean("helper");
    const entries = () => s.registry.list().map((entry) => entry.dir);
    expect([startedFolder(s.root, s.crs), entries()]).toEqual([undefined, [dir]]);
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true });
    await s.stopAt("registry-entry:finished", { dir });
    expect(await s.said()).toEqual(["made", dir]);
    await s.clean("helper");
    expect([existsSync(dir), entries(), s.view().removed]).toEqual([false, [], true]);
  }, 20_000);

  test("half way through writing a file: the cleanup names what the stop left, wherever it is", async () => {
    const left = ".crewhaus.yaml.0123456789abcdef.tmp";
    const why = "this setup stopped while it was writing it";
    const base = temp("half-in");
    // In a folder the setup made, and in one that was the person's.
    for (const own of [false, true]) {
      const s = setup(`half-${own}`);
      const dir = join(base, `helper-${own}`);
      if (own) mkdirSync(dir);
      await s.stopAt("spec-file:created", { dir });
      writeFileSync(join(dir, left), "name: ha");
      // Another program's file of that shape is not the setup's.
      writeFileSync(join(dir, ".notes.md.0123456789abcdef.tmp"), "");
      const expected = [
        ["harness-dir", dir, "it holds files this setup did not make"],
        ["spec-file", join(dir, left), why],
      ];
      const said = (kept: readonly { item: { kind: string; path?: string }; why: string }[]) =>
        kept.map((k) => [k.item.kind, k.item.path, k.why]).sort();
      expect([own, said(cleanupKept(s.root, s.crs))]).toEqual([own, expected]);
      const done = await s.clean(`helper-${own}`);
      expect([own, said(done.kept)]).toEqual([own, expected]);
      expect(existsSync(join(dir, left))).toBe(true);
    }
  }, 20_000);

  test("a file of the person's in their own folder is why it is not left empty", async () => {
    const s = setup("own-with-file");
    const dir = temp("own-with-file-in");
    await s.stopAt("registry-entry:created", { dir });
    writeFileSync(join(dir, "notes.txt"), "mine");
    const done = await s.clean(dir.split("/").at(-1) as string);
    expect(done.kept.map((k) => [k.item.path, k.why])).toEqual([
      [dir, "it holds files this setup did not make"],
    ]);
    expect(readdirSync(dir)).toEqual(["notes.txt"]);
  });

  asPerson(
    "a file that cannot be written, removed or looked at half way is named with the way out",
    async () => {
      const write = setup("no-write");
      const at = join(temp("no-write-in"), "helper");
      const afterResource = (kind: string) => {
        if (kind === "spec-file:created") closeFolder(at, 0o555);
      };
      expect((await write.said({ dir: at, afterResource }))[1]).toBe(
        `crewhaus.yaml could not be written there. ${WAY_OUT(write.crs)}`,
      );

      // Closed so that not even what is in it can be looked at: said the same way.
      const throws = setup("write-throws");
      const shut = join(temp("write-throws-in"), "helper");
      const close = (kind: string) => {
        if (kind === "spec-file:finished") closeFolder(shut, 0o444);
      };
      const [, refused] = await throws.said({ dir: shut, afterResource: close });
      expect(refused).toMatch(/^eval\/\S+ could not be written there\. /);
      expect(refused).toEndWith(PAST_A_CLOSED_ONE(throws.crs));

      const look = setup("no-look");
      const seen = join(temp("no-look-in"), "helper");
      await look.stopAt("registry-entry:created", { dir: seen });
      closeFolder(join(seen, "eval"));
      const [, message] = await look.said();
      expect(message).toMatch(/^eval\/\S+ cannot be read now\. /);
      expect(message).toEndWith(WAY_OUT(look.crs));

      // A background file whose source was left out since has to go, and cannot.
      const s = setup("no-removal");
      const dir = join(temp("no-removal-in"), "helper");
      const bytes = new TextEncoder().encode("Background.");
      const { id } = uploadToTray(s.root, s.crs, { name: "notes.md", bytes });
      await runCreationJob(s.root, s.crs, "discover", { env: {}, by: "sys:creation" });
      await s.stopAt("registry-entry:created", { dir });
      const kept = readResources(s.root, s.crs).find((r) => r.kind === "knowledge-file")?.path;
      if (kept === undefined) throw new Error("no background file was written");
      leaveOut(s.root, s.crs, id);
      closeFolder(dirname(kept), 0o555);
      expect((await s.said())[1]).toBe(
        `${relative(dir, kept)} could not be removed. ${WAY_OUT(s.crs)}`,
      );
      chmodSync(dirname(kept), 0o755);
      expect(await s.said()).toEqual(["made", dir]);
      expect(existsSync(kept)).toBe(false);
    },
    20_000,
  );

  test("after the folder was moved and linked back: the moved one is untouched", async () => {
    const s = setup("moved");
    const base = temp("moved-in");
    const [dir, away, next] = [join(base, "helper"), join(base, "away"), join(base, "next")];
    await s.stopAt("spec-file:finished", { dir });
    renameSync(dir, away);
    symlinkSync(away, dir);
    const before = readdirSync(away, { recursive: true });
    expect((await s.said())[1]).toBe(
      `The folder this setup started in was replaced. ${WAY_OUT(s.crs)}`,
    );
    await s.clean("helper");
    expect(await s.said({ dir: next })).toEqual(["made", next]);
    expect(readdirSync(away, { recursive: true })).toEqual(before);
  });

  for (const [how, mode] of SHUT) {
    asPerson(
      `after the folder was closed ${how}: nothing of it goes, and another is taken`,
      async () => {
        for (const own of [false, true]) {
          const s = setup("shut");
          const base = temp("shut-in");
          const [dir, next] = [join(base, "helper"), join(base, "next")];
          if (own) mkdirSync(dir);
          await s.stopAt("registry-entry:created", { dir });
          const before = readdirSync(dir, { recursive: true });
          closeFolder(dir, mode);
          // Whether it holds a build that was activated is not known.
          expect(heldByRecords(dir)).toBe(RECORDS_UNREADABLE);
          expect((await s.said())[1]).toEndWith(PAST_A_CLOSED_ONE(s.crs));
          await expect(s.clean("helper")).rejects.toThrow(RECORDS_UNREADABLE);
          // One that cannot be used either changes nothing: the setup still has the first.
          const taken = join(base, "taken");
          mkdirSync(taken);
          writeFileSync(join(taken, "notes.txt"), "mine");
          expect((await s.said({ dir: taken }))[0]).toBe("dir");
          expect(startedFolder(s.root, s.crs)).toBe(dir);
          expect(await s.said({ dir: next })).toEqual(["made", next]);
          expect(startedFolder(s.root, s.crs)).toBe(next);
          expect(s.view().kept.map((k) => k.label)).toContain(dir);
          chmodSync(dir, 0o755);
          expect(readdirSync(dir, { recursive: true })).toEqual(before);
          // The harness made elsewhere goes by itself, and the first folder still has its files.
          expect((await s.clean("next")).removed.length).toBeGreaterThan(0);
          expect([existsSync(next), readdirSync(dir, { recursive: true })]).toEqual([
            false,
            before,
          ]);
        }
      },
    );
  }

  test("a folder that can be read is kept: another one is refused", async () => {
    const s = setup("readable");
    const base = temp("readable-in");
    const dir = join(base, "helper");
    await s.stopAt("registry-entry:created", { dir });
    expect((await s.said({ dir: join(base, "next") }))[1]).toStartWith(
      "This setup already started in ",
    );
    expect(existsSync(join(base, "next"))).toBe(false);
  });

  test("with a file it did not make in the way, the message names the way out", async () => {
    const s = setup("in-the-way");
    const dir = join(temp("way"), "helper");
    await s.stopAt("spec-file:created", { dir });
    writeFileSync(join(dir, "crewhaus.yaml"), "name: theirs\n");
    expect((await s.said())[1]).toBe(
      `crewhaus.yaml is already there and is not the one this setup wrote. ${WAY_OUT(s.crs)}`,
    );
  });

  test("goes on there when no folder is given, whoever made the folder", async () => {
    const s = setup("own-resumed");
    const dir = temp("own");
    await s.stopAt("spec-file:finished", { dir });
    expect(readResources(s.root, s.crs).map((r) => r.kind)).toEqual(["spec-file"]);
    expect(startedFolder(s.root, s.crs)).toBe(dir);
    expect(await s.said()).toEqual(["made", dir]);
  });
});

describe("a folder that cannot be read", () => {
  for (const [what, place, mode] of [
    ...SHUT.map(([how, bits]) => [`the harness's folder ${how}`, ".", bits] as const),
    ["one inside it", "eval", 0o000],
    ["the one CrewHaus keeps its records in", ".crewhaus", 0o000],
  ] as const) {
    asPerson(`${what}: the setup is listed, shown and cleaned up as far as it can be`, async () => {
      const s = setup("unreadable");
      const dir = join(temp("unreadable-in"), "helper");
      expect(await s.said({ dir })).toEqual(["made", dir]);
      mkdirSync(join(dir, ".crewhaus"), { recursive: true });
      closeFolder(join(dir, place), mode);
      const { head } = readSession(s.root, s.crs);
      expect(sessionSummary(s.root, head, ME).id).toBe(s.crs);
      expect(s.view().id).toBe(s.crs);
      const plan = cleanupPlan(s.root, s.crs);
      const dry = await cleanup(s.root, s.crs, plan);
      if (place !== "eval") {
        // Nobody can say that no build of it was activated, so nothing of it goes.
        expect([dry.blocked, dry.removed]).toEqual([true, []]);
        await expect(s.clean("helper")).rejects.toThrow(RECORDS_UNREADABLE);
        chmodSync(join(dir, place), 0o755);
        expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
        return;
      }
      const why = new Map(dry.kept.map((k) => [k.item.kind, k.why]));
      expect(why.get("harness-dir")).toBe("it cannot be read now");
      expect(why.get("eval-file")).toBe("it cannot be read now");
      const done = await s.clean("helper");
      expect(done.kept.map((k) => k.item.kind)).toContain("harness-dir");
    });
  }

  asPerson("a file whose bytes cannot be read is not said to be edited", async () => {
    const s = setup("unreadable-file");
    const dir = join(temp("unreadable-file-in"), "helper");
    await s.said({ dir });
    closeFolder(join(dir, "eval", "graders.yaml"));
    expect(cleanupKept(s.root, s.crs).find((k) => k.item.kind === "eval-file")?.why).toBe(
      "it cannot be read now",
    );
  });
});

describe("what CrewHaus kept in the folder", () => {
  /** The receipt of a command that has ended. */
  const receipt = async (dir: string, kind: string, id: string) => {
    const row = { id, kind, target: "home/creation", at: new Date().toISOString() };
    const ledger = commandsLedgerOf(dir);
    await casAppend(ledger, id, null, { ...row, state: "accepted" } as unknown as LedgerRecord);
    return casAppend(ledger, id, "accepted", {
      ...row,
      state: "rejected",
    } as unknown as LedgerRecord);
  };

  test("goes with the harness from a folder that was the person's, which stays and takes another", async () => {
    const s = setup("own-cleared");
    const dir = temp("own-cleared-in");
    expect(await s.said({ dir })).toEqual(["made", dir]);
    expect((await receipt(dir, "creation.generate", "cmd_01m9d71tf97bs89yc8be9e9zsg")).ok).toBe(
      true,
    );
    expect(readdirSync(dir)).toContain(".crewhaus");
    expect((await s.clean(dir.split("/").at(-1) as string)).kept).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(await setup("own-second").said({ dir })).toEqual(["made", dir]);
  }, 20_000);

  test("stays when it is the harness's history, and the folder is named with that reason", async () => {
    const s = setup("own-kept");
    const dir = temp("own-kept-in");
    await s.said({ dir });
    await receipt(dir, "run.start", "cmd_01m9d71tf97bs89yc8be9e9zsg");
    const history = [["harness-dir", "it holds this harness's history"]];
    const said = (kept: readonly { item: { kind: string }; why: string }[]) =>
      kept.map((k) => [k.item.kind, k.why]);
    expect(said((await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs))).kept)).toEqual(history);
    expect(said((await s.clean(dir.split("/").at(-1) as string)).kept)).toEqual(history);
    expect(readdirSync(dir)).toEqual([".crewhaus"]);
    expect(s.view().kept.map((k) => [k.kind, k.kept])).toEqual(history);
    // The folder is the person's: nothing ever offers to remove it.
    expect(cleanupPlan(s.root, s.crs)).toEqual([]);
  });

  test("a person's own folder, which a stopped try was about to make again, is named once", async () => {
    const s = setup("raced-kept");
    const dir = join(temp("raced-kept-in"), "helper");
    mkdirSync(dir);
    expect(await s.said({ dir })).toEqual(["made", dir]);
    await receipt(dir, "run.start", "cmd_01m9d71tf97bs89yc8be9e9zsg");
    // The spec's row says it is theirs; the folder's own row stopped before it said anything.
    recordResource(s.root, s.crs, { kind: "harness-dir", path: dir, state: "created" });
    const once = (kept: ReturnType<typeof cleanupKept>) =>
      expect(
        kept.filter((k) => k.item.kind === "harness-dir").map((k) => [k.item.path, k.why]),
      ).toEqual([[dir, "it holds this harness's history"]]);
    once(cleanupKept(s.root, s.crs));
    once((await s.clean("helper")).kept);
  }, 20_000);

  test("a receipt of another kind keeps a folder the setup made", async () => {
    const s = setup("other-receipt");
    const dir = join(temp("other-receipt-in"), "helper");
    await s.said({ dir });
    await receipt(dir, "run.start", "cmd_01m9d71tf97bs89yc8be9e9zsg");
    const done = await s.clean("helper");
    expect(done.kept.map((k) => k.why)).toEqual(["it holds this harness's history"]);
    expect(existsSync(dir)).toBe(true);
  });

  asPerson("an owner's grant keeps the folder also while its line is missing", async () => {
    for (const state of ["denied", "granted", "unread"] as const) {
      const s = setup(`owner-${state}`);
      const dir = join(temp(`owner-${state}-in`), "helper");
      await s.said({ dir });
      const ledger = decisionsLedger(dir);
      const id = mintId("dec");
      const row = { kind: "agreement-approval", subject: { crs: s.crs } };
      await casAppend(ledger, id, null, { ...row, state: "pending" });
      const claim = join(dir, ledger.claims, "gen", id, "2.json");
      if (state === "unread") writeFileSync(claim, "{");
      else {
        const file = join(dir, segmentRel(ledger.records, 1));
        chmodSync(file, 0o400);
        const decision = state === "granted" ? "grant" : "deny";
        const cas = await casAppend(ledger, id, "pending", { ...row, state, decision });
        chmodSync(file, 0o600);
        expect(cas).toMatchObject({ ok: false, claimed: true });
      }
      const done = await s.clean("helper");
      expect([state, done.kept.map((k) => k.why)]).toEqual([
        state,
        state === "denied" ? [] : ["it holds this harness's history"],
      ]);
      expect(existsSync(dir)).toBe(state !== "denied");
    }
  });

  test("a later change to the spec keeps the folder, even once it was undone", async () => {
    const s = setup("later-change");
    const dir = join(temp("later-change-in"), "helper");
    await s.said({ dir });
    const specPath = join(dir, "crewhaus.yaml");
    const first = readFileSync(specPath, "utf8");
    for (const text of [`${first}# later\n`, first]) {
      const wrote = await commitSpec(
        { specPath },
        { kind: "text", text },
        {
          expectedRev: specRev(readFileSync(specPath, "utf8")),
          writer: "home.spec-editor",
          actor: { kind: "person" },
        },
      );
      expect(wrote.ok).toBe(true);
    }
    const done = await s.clean("helper");
    expect(done.kept.map((k) => [k.item.kind, k.why])).toEqual([
      ["harness-dir", "it holds this harness's history"],
    ]);
  });
});

/** What the setup keeps for itself, by the name of the file that holds it. */
const KEPT_FILES = ["sources", "excerpts", "resources"] as const;

describe("what the setup keeps, when it cannot be read", () => {
  const link = { kind: "url", url: "https://docs.example.com/a" } as const;
  const CANNOT = "What this setup keeps cannot be read now.";
  /** Put a folder where the file is: nobody can read that, whoever runs this. */
  const inItsPlace = (path: string) => {
    rmSync(path, { force: true });
    mkdirSync(path);
  };
  for (const [how, spoil] of [
    ["is a folder", inItsPlace],
    ["is closed", (path: string) => closeFolder(path)],
  ] as const) {
    const run = how === "is closed" ? asPerson : test;
    run(
      `is never taken for nothing, and stays as it is: a file that ${how}`,
      async () => {
        for (const name of KEPT_FILES) {
          const s = setup(`kept-${name}`);
          const first = addToTray(s.root, s.crs, link);
          writeExcerpts(s.root, s.crs, []);
          const dir = join(temp(`kept-${name}-in`), "helper");
          await s.stopAt("harness-dir:finished", { dir });
          const path = sessionPaths(s.root, s.crs)[name];
          const bytes = readFileSync(path, "utf8");
          spoil(path);
          const refused = { code: "unavailable", message: CANNOT };
          const code = (run: () => unknown) => {
            try {
              run();
              return "nothing said";
            } catch (err) {
              return { code: (err as SessionError).code, message: (err as Error).message };
            }
          };
          expect([name, code(() => s.view())]).toEqual([name, refused]);
          if (name === "sources") {
            const other = { kind: "url", url: "https://docs.example.com/b" } as const;
            expect(code(() => addToTray(s.root, s.crs, other))).toEqual(refused);
            expect(code(() => leaveOut(s.root, s.crs, first.id))).toEqual(refused);
          }
          await expect(s.generate({ dir })).rejects.toMatchObject(refused);
          if (name === "resources") {
            await expect(cleanup(s.root, s.crs, [], { confirm: true })).rejects.toMatchObject(
              refused,
            );
          }
          if (how === "is closed") {
            chmodSync(path, 0o600);
            expect([name, readFileSync(path, "utf8")]).toEqual([name, bytes]);
          } else expect(readdirSync(path)).toEqual([]);
        }
      },
      20_000,
    );
  }

  test("damaged text is not read as an empty tray either", () => {
    const s = setup("kept-damaged");
    addToTray(s.root, s.crs, link);
    const { sources } = sessionPaths(s.root, s.crs);
    writeFileSync(sources, "[{");
    expect(() => s.view()).toThrow(CANNOT);
    expect(readFileSync(sources, "utf8")).toBe("[{");
  });
});

describe("the next step", () => {
  test("is to make the harness once that was started and did not finish", () => {
    for (const [states, next] of [
      [["working"], "generate"],
      [["working", "unknown"], "generate"],
      [["working", "failed"], "generate"],
      [["working", "needs-user-action"], "generate"],
      [[], "context"],
    ] as const) {
      const s = setup("next");
      for (const state of states) transition(s.root, s.crs, "generate", state, REMEDY(state));
      expect(nextStep(s.root, s.crs, readSession(s.root, s.crs).head)).toBe(next);
    }
  });
  const REMEDY = (state: string) =>
    state === "needs-user-action" ? { remedy: "resolve-conflict" as const } : {};
});

test("a folder named by a row of another kind is no folder the setup started", () => {
  const s = setup("rows");
  recordResource(s.root, s.crs, { kind: "registry-entry", path: "/x", state: "created" });
  expect(startedFolder(s.root, s.crs)).toBeUndefined();
});
