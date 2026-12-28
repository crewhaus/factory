/**
 * Home's own log for the installed service: opened only as a regular file with one name that
 * belongs to this user, everything else set aside unwritten, and the process's output sent
 * there. Each case looks at every byte outside the log before and after.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setRegularFileHooksForTest } from "@crewhaus/tool-safety/regular-file";
import {
  openResidentLog,
  outputIsDiscarded,
  residentLogLines,
  residentLogReport,
} from "./resident-log";

// `tsc -b` also compiles this file into `dist/`; the fixture runs from the source tree.
const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const NOW = Date.parse("2026-12-25T07:50:12.345Z");
const ASIDE = `resident.log.aside-20261225T075012345Z-${process.pid}`;

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

type Rig = {
  readonly hangarRoot: string;
  readonly service: string;
  readonly log: string;
  /** A file of this user's outside Home's directory. */
  readonly target: string;
};

function rig(withService = true): Rig {
  const root = mkdtempSync(join(tmpdir(), "resident-log-"));
  roots.push(root);
  const hangarRoot = join(root, "home", "hangar");
  const service = join(hangarRoot, "service");
  if (withService) mkdirSync(service, { recursive: true });
  const target = join(root, "profile");
  writeFileSync(target, "# shell profile\n");
  return { hangarRoot, service, log: join(service, "resident.log"), target };
}

/** Open the log, write one line to it, and close it. */
function openAndWrite(r: Rig, options: Parameters<typeof openResidentLog>[1] = {}) {
  const opened = openResidentLog(r.hangarRoot, { now: () => NOW, ...options });
  if (opened.ok) {
    writeSync(opened.fd, "a line of Home's\n");
    closeSync(opened.fd);
  }
  return opened;
}

const modeOf = (path: string) => lstatSync(path).mode & 0o777;

/** Whatever was at the log's name is now the aside, and a new log of Home's holds the line. */
function expectNewLogBeside(r: Rig, opened: ReturnType<typeof openResidentLog>): void {
  expect(opened).toMatchObject({ ok: true, movedAside: join(r.service, ASIDE) });
  expect(readdirSync(r.service).sort()).toEqual(["resident.log", ASIDE]);
  const st = lstatSync(r.log);
  expect([st.isFile(), st.nlink, modeOf(r.log)]).toEqual([true, 1, 0o600]);
  expect(readFileSync(r.log, "utf8")).toBe("a line of Home's\n");
  expect(readFileSync(r.target, "utf8")).toBe("# shell profile\n");
}

describe.skipIf(process.platform === "win32")("opening Home's own log", () => {
  test("a new Home gets an owner-only directory and an owner-only file", () => {
    const r = rig(false);
    const opened = openAndWrite(r);
    expect(opened.ok && "movedAside" in opened).toBe(false);
    expect(opened.ok).toBe(true);
    expect([modeOf(r.service), modeOf(r.log)]).toEqual([0o700, 0o600]);
    expect(readdirSync(r.service)).toEqual(["resident.log"]);
  });

  test("a log Home wrote before is added to", () => {
    const r = rig();
    writeFileSync(r.log, "earlier\n");
    const opened = openAndWrite(r);
    expect(opened.ok && "movedAside" in opened).toBe(false);
    expect(readFileSync(r.log, "utf8")).toBe("earlier\na line of Home's\n");
    expect(readdirSync(r.service)).toEqual(["resident.log"]);
  });

  test("a log others could read or write becomes owner-only, and is added to", () => {
    for (const mode of [0o644, 0o666]) {
      const r = rig();
      writeFileSync(r.log, "earlier\n");
      chmodSync(r.log, mode);
      const opened = openAndWrite(r);
      expect(opened.ok && "movedAside" in opened).toBe(false);
      expect(modeOf(r.log)).toBe(0o600);
      expect(readFileSync(r.log, "utf8")).toBe("earlier\na line of Home's\n");
    }
  });

  // Root may write to any file.
  test.skipIf(process.getuid?.() === 0)("a file this user may not write is set aside", () => {
    const r = rig();
    writeFileSync(r.log, "earlier\n");
    chmodSync(r.log, 0o400);
    expectNewLogBeside(r, openAndWrite(r));
    expect(readFileSync(join(r.service, ASIDE), "utf8")).toBe("earlier\n");
  });

  test("an open that fails for a reason that is not the file's leaves the log in place", () => {
    for (const code of ["EMFILE", "EIO"]) {
      const r = rig();
      writeFileSync(r.log, "earlier\n");
      _setRegularFileHooksForTest({
        beforeOpen: () => {
          throw Object.assign(new Error(`${code}: made by the test`), { code });
        },
      });
      try {
        expect(openAndWrite(r)).toEqual({ ok: false, reason: `${code}: made by the test` });
      } finally {
        _setRegularFileHooksForTest({});
      }
      expect(readdirSync(r.service)).toEqual(["resident.log"]);
      expect(readFileSync(r.log, "utf8")).toBe("earlier\n");
    }
  });

  test("a file with a second name is set aside, and the other name keeps its bytes", () => {
    const r = rig();
    linkSync(r.target, r.log);
    expectNewLogBeside(r, openAndWrite(r));
    // The same file under its aside name: only the name moved.
    expect(lstatSync(join(r.service, ASIDE)).ino).toBe(lstatSync(r.target).ino);
  });

  test("a link is set aside as a link, and what it leads to keeps its bytes", () => {
    const r = rig();
    symlinkSync(r.target, r.log);
    expectNewLogBeside(r, openAndWrite(r));
    expect(readlinkSync(join(r.service, ASIDE))).toBe(r.target);
  });

  test("a link to nothing is set aside, and nothing is made where it leads", () => {
    const r = rig();
    const nowhere = join(r.hangarRoot, "nowhere");
    symlinkSync(nowhere, r.log);
    expectNewLogBeside(r, openAndWrite(r));
    expect(existsSync(nowhere)).toBe(false);
  });

  test("a directory is set aside with what it holds", () => {
    const r = rig();
    mkdirSync(r.log);
    writeFileSync(join(r.log, "note"), "kept\n");
    expectNewLogBeside(r, openAndWrite(r));
    expect(readFileSync(join(r.service, ASIDE, "note"), "utf8")).toBe("kept\n");
  });

  test("a pipe is set aside without waiting for its reader", () => {
    const r = rig();
    expect(spawnSync("mkfifo", [r.log]).status).toBe(0);
    expectNewLogBeside(r, openAndWrite(r));
    expect(lstatSync(join(r.service, ASIDE)).isFIFO()).toBe(true);
  });

  test("a service directory that is a link gives no log, and nothing is made where it leads", () => {
    const r = rig(false);
    const elsewhere = join(r.hangarRoot, "..", "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(r.hangarRoot, { recursive: true });
    symlinkSync(elsewhere, r.service);
    expect(openAndWrite(r).ok).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("another user's file is set aside unwritten; when the new one is no better, there is no log", () => {
    const r = rig();
    writeFileSync(r.log, "theirs\n");
    // Every file made here belongs to this user, so to another uid each of them is foreign:
    // the first is set aside, and the second attempt is the last.
    const opened = openAndWrite(r, { uid: lstatSync(r.log).uid + 1 });
    expect(opened).toEqual({ ok: false, reason: `${r.log} belongs to another user` });
    expect(readFileSync(join(r.service, ASIDE), "utf8")).toBe("theirs\n");
    expect(readFileSync(r.log, "utf8")).toBe("");
    expect(readdirSync(r.service).sort()).toEqual(["resident.log", ASIDE]);
  });

  // Root may write in any directory.
  test.skipIf(process.getuid?.() === 0)(
    "a name that cannot be set aside gives no log, and is left as it was",
    () => {
      const r = rig();
      linkSync(r.target, r.log);
      chmodSync(r.service, 0o500);
      try {
        expect(openAndWrite(r).ok).toBe(false);
        expect(readdirSync(r.service)).toEqual(["resident.log"]);
      } finally {
        chmodSync(r.service, 0o700);
      }
      expect(readFileSync(r.target, "utf8")).toBe("# shell profile\n");
    },
  );
});

describe.skipIf(process.platform === "win32")("sending the output to it", () => {
  const child = (r: Rig, stdio: "ignore" | "pipe") =>
    spawnSync(
      process.execPath,
      [join(SRC_DIR, "__fixtures__", "resident-log-child.ts"), r.hangarRoot],
      { stdio: ["ignore", stdio, stdio], encoding: "utf8" },
    );

  test("console, both streams, a child and an uncaught error all land there, in order", () => {
    const r = rig();
    const ran = child(r, "ignore");
    expect(ran.status).toBe(1);
    const text = readFileSync(r.log, "utf8");
    expect(text.split("\n").slice(0, 6)).toEqual([
      "from console.log 2",
      "from console.warn",
      "from stdout.write",
      "from stderr.write",
      "from a child",
      "from a child, aside",
    ]);
    expect(text).toContain("from an uncaught error");
    // Starts a process that starts another; CI runners are far slower than a laptop.
  }, 60_000);

  test("output that goes anywhere but /dev/null is not discarded", () => {
    const r = rig();
    const ran = child(r, "pipe");
    expect(ran.status).toBe(3);
    expect(existsSync(r.log)).toBe(false);
  }, 60_000);

  test("one stream alone at /dev/null is not discarded output", () => {
    const script = `import { outputIsDiscarded } from ${JSON.stringify(join(SRC_DIR, "resident-log.ts"))};
process.exit(outputIsDiscarded() ? 0 : 7);`;
    const status = (out: "ignore" | "pipe", err: "ignore" | "pipe") =>
      spawnSync(process.execPath, ["-e", script], { stdio: ["ignore", out, err] }).status;
    expect([
      status("ignore", "ignore"),
      status("ignore", "pipe"),
      status("pipe", "ignore"),
    ]).toEqual([0, 7, 7]);
    expect(typeof outputIsDiscarded()).toBe("boolean");
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("what status says about it", () => {
  test("nothing for a good log, for no service directory, and for a stopped service", () => {
    const none = rig(false);
    expect(residentLogReport(none.hangarRoot, true)).toBeUndefined();
    expect(residentLogLines(undefined)).toEqual([]);
    const good = rig();
    openAndWrite(good);
    expect(residentLogReport(good.hangarRoot, true)).toBeUndefined();
    const stopped = rig();
    linkSync(stopped.target, stopped.log);
    expect(residentLogReport(stopped.hangarRoot, false)).toBeUndefined();
  });

  test("while the service runs: a log that is not Home's, and one that is not there", () => {
    const linked = rig();
    linkSync(linked.target, linked.log);
    expect(residentLogReport(linked.hangarRoot, true)).toEqual({
      problem: `${linked.log} is linked to another file, so the service's output cannot go there`,
    });
    const gone = rig();
    const report = residentLogReport(gone.hangarRoot, true);
    expect(report).toEqual({ problem: `${gone.log} is not there` });
    expect(residentLogLines(report)).toEqual([
      `log: Home may be running without a log: ${gone.log} is not there.`,
    ]);
    // Home says where it listens as it starts, so a log of its own is never empty.
    const empty = rig();
    writeFileSync(empty.log, "");
    expect(residentLogReport(empty.hangarRoot, true)).toEqual({
      problem: `${empty.log} is empty`,
    });
    expect(residentLogReport(empty.hangarRoot, false)).toBeUndefined();
  });

  // Root may look anywhere.
  test.skipIf(process.getuid?.() === 0)(
    "while the service runs: a service directory that cannot be looked into is the problem",
    () => {
      for (const mode of [0o600, 0o000]) {
        const r = rig();
        writeFileSync(r.log, "a line\n");
        chmodSync(r.service, mode);
        try {
          expect(residentLogReport(r.hangarRoot, true)).toEqual({
            problem: `${r.log} cannot be looked at (EACCES)`,
          });
          expect(residentLogReport(r.hangarRoot, false)).toBeUndefined();
        } finally {
          chmodSync(r.service, 0o700);
        }
      }
    },
  );

  test("each file Home set aside, newest first, five by name and the rest counted; no other name", () => {
    const r = rig();
    writeFileSync(r.log, "");
    const names = Array.from(
      { length: 7 },
      (_, i) => `resident.log.aside-2026122${i}T075012345Z-42`,
    );
    for (const name of [
      ...names,
      "resident.log.aside-\u001b[2J",
      "resident.log.aside-notes",
      "recovery.json",
    ]) {
      writeFileSync(join(r.service, name), "");
    }
    const report = residentLogReport(r.hangarRoot, false);
    expect(report).toEqual({
      movedAside: [...names].reverse().map((name) => join(r.service, name)),
    });
    const lines = residentLogLines(report);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe(
      `log: service/resident.log was not a file only Home writes, so Home moved it to ${join(r.service, names[6] as string)} and started a new one. Look at it, then delete it.`,
    );
    expect(lines[5]).toBe("log: and 2 more moved aside beside it");
  });

  test("names nothing from a service directory that leads outside Home's", () => {
    const r = rig(false);
    const elsewhere = join(r.hangarRoot, "..", "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(r.hangarRoot, { recursive: true });
    writeFileSync(join(elsewhere, ASIDE), "");
    symlinkSync(elsewhere, r.service);
    expect(residentLogReport(r.hangarRoot, false)).toBeUndefined();
  });
});
