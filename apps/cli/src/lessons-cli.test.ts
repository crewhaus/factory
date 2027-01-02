/**
 * CLI integration test for `crewhaus lessons update` (#56). Asserts on exit
 * codes + on-disk LESSONS.md / preference-file state and idempotent re-runs.
 * No model / credentials needed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLANTED, noneRaw, rawMarks } from "./__fixtures__/display-controls";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-cli-lessons-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

async function runCli(
  args: ReadonlyArray<string>,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const S1 = "sess_00000000000000f1";

// A credential-shaped token built at RUNTIME from parts (GitHub push-protection
// blocks committing a literal secret, even a fake one). Matches
// SECRET_KEY_DETECTOR's `sk-…` rule, so redaction masks it.
const FAKE_SECRET = ["sk", "-", "A".repeat(40)].join("");

/** A session with a correction (from rater "max") + a runtime error signal that
 *  carries a pasted credential in its message (#56 F3 — must be redacted). */
function writeSession(root: string): void {
  const sessionsDir = join(root, ".crewhaus", "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const lines = [
    { kind: "user_message", payload: { content: "how do I deploy?" } },
    { kind: "assistant_message", payload: { content: [{ type: "text", text: "wrong" }] } },
    {
      kind: "error",
      payload: { name: "Error", message: `connection refused using key ${FAKE_SECRET}` },
    },
    {
      kind: "user_feedback",
      payload: {
        schemaVersion: 1,
        id: "fb_1",
        sessionId: S1,
        turnNumber: 1,
        modality: "comment",
        rating: {},
        correction: "use crewhaus deploy",
        rater: "max",
        source: "cli",
        ts: "2026-07-01T00:00:01.000Z",
      },
    },
  ];
  writeFileSync(
    join(sessionsDir, `${S1}.jsonl`),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
  );
}

function writeMinimalSpec(root: string): void {
  writeFileSync(
    join(root, "crewhaus.yaml"),
    "name: lessons-demo\ntarget: cli\nagent:\n  model: m\n  instructions: be helpful\n",
  );
}

describe("crewhaus lessons update (#56)", () => {
  test("writes a deduped LESSONS.md + per-user prefs; re-run is idempotent", async () => {
    const root = newTempRoot();
    writeSession(root);
    writeMinimalSpec(root);
    // The failure lesson comes from the session's runtime error, not a rating.
    const first = await runCli(["lessons", "update", "--sessions", "all", "--yes"], root);
    expect(first.exitCode).toBe(0);

    const lessonsFile = join(root, "LESSONS.md");
    expect(existsSync(lessonsFile)).toBe(true);
    const md1 = readFileSync(lessonsFile, "utf-8");
    expect(md1).toContain("crewhaus deploy"); // correction lesson
    // #56 F3 — the failure-fix reason is auto-injected into future prompts, so
    // a pasted credential in the raw error message is redacted, not written raw.
    expect(md1).toContain("runtime error"); // failure-fix lesson still present
    expect(md1).not.toContain(FAKE_SECRET); // the credential is masked
    expect(md1).toContain("[REDACTED:secret]");
    expect(md1).toContain("<!-- crewhaus:lessons -->");

    // Per-user prefs for rater "max".
    const prefsFile = join(root, ".crewhaus", "preferences", "max.md");
    expect(existsSync(prefsFile)).toBe(true);
    expect(readFileSync(prefsFile, "utf-8")).toContain("crewhaus deploy");

    // Re-running produces a byte-identical LESSONS.md (idempotent merge).
    const second = await runCli(["lessons", "update", "--sessions", "all", "--yes"], root);
    expect(second.exitCode).toBe(0);
    expect(readFileSync(lessonsFile, "utf-8")).toBe(md1);
  }, 20_000);

  test("preserves a human-authored preamble across updates", async () => {
    const root = newTempRoot();
    writeSession(root);
    writeMinimalSpec(root);
    // Seed a LESSONS.md with a hand-written preamble above the marker.
    writeFileSync(
      join(root, "LESSONS.md"),
      "# LESSONS\n\nHand-written intro that must survive.\n\n<!-- crewhaus:lessons -->\n",
    );
    const result = await runCli(["lessons", "update", "--sessions", "all", "--yes"], root);
    expect(result.exitCode).toBe(0);
    const md = readFileSync(join(root, "LESSONS.md"), "utf-8");
    expect(md).toContain("Hand-written intro that must survive.");
    expect(md).toContain("crewhaus deploy");
  }, 20_000);
});

const S2 = "sess_00000000000000f2";

/** A session holding one exchange and, when given, the operator's own correction on it. */
function writeRatedSession(root: string, correction?: string): void {
  const sessionsDir = join(root, ".crewhaus", "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const lines: unknown[] = [
    { kind: "user_message", payload: { content: "which branch do releases come from?" } },
    { kind: "assistant_message", payload: { content: [{ type: "text", text: "develop" }] } },
  ];
  if (correction !== undefined) {
    lines.push({
      kind: "user_feedback",
      payload: {
        schemaVersion: 1,
        id: "fb_op",
        sessionId: S2,
        turnNumber: 1,
        modality: "comment",
        rating: {},
        correction,
        rater: "ops",
        source: "cli",
        ts: "2026-07-01T00:00:01.000Z",
      },
    });
  }
  writeFileSync(
    join(sessionsDir, `${S2}.jsonl`),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
  );
}

/** A `.crewhaus/feedback` record. */
function writeFiledRecord(root: string, correction: string, sessionId = S2): void {
  const dir = join(root, ".crewhaus", "feedback");
  mkdirSync(dir, { recursive: true });
  const record = {
    schemaVersion: 1,
    id: "fb_filed",
    sessionId,
    turnNumber: 1,
    modality: "comment",
    rating: {},
    correction,
    rater: "guest",
    source: "cli",
    ts: "2026-07-01T00:00:02.000Z",
  };
  writeFileSync(join(dir, "ui.jsonl"), `${JSON.stringify(record)}\n`);
}

describe("crewhaus lessons update shows what it writes, and asks for --yes", () => {
  test("a candidate from a feedback-file record is printed, nothing is written, and the twin is named", async () => {
    const root = newTempRoot();
    writeMinimalSpec(root);
    writeRatedSession(root);
    writeFiledRecord(root, "releases come from the main branch");
    const result = await runCli(["lessons", "update", "--sessions", "all"], root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("lessons update refused");
    expect(result.stderr).toContain("Nothing was written");
    expect(result.stderr).toContain("crewhaus lessons update --yes");
    // Every new lesson and preference note is shown exactly as it would be written.
    expect(result.stdout).toContain(
      '- For "which branch do releases come from?": prefer this answer — releases come from the main branch',
    );
    expect(result.stdout).toContain("- prefers answers like: releases come from the main branch");
    expect(existsSync(join(root, "LESSONS.md"))).toBe(false);
    expect(existsSync(join(root, ".crewhaus", "preferences"))).toBe(false);
    expect(existsSync(join(root, ".crewhaus", "lessons"))).toBe(false);
  }, 20_000);

  test("with --yes the same candidates are written", async () => {
    const root = newTempRoot();
    writeMinimalSpec(root);
    writeRatedSession(root);
    writeFiledRecord(root, "releases come from the main branch");
    const result = await runCli(["lessons", "update", "--sessions", "all", "--yes"], root);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(root, "LESSONS.md"), "utf-8")).toContain(
      "releases come from the main branch",
    );
    expect(existsSync(join(root, ".crewhaus", "preferences", "guest.md"))).toBe(true);
  }, 20_000);

  test("the operator's own session-log rating is written without --yes", async () => {
    const root = newTempRoot();
    writeMinimalSpec(root);
    writeRatedSession(root, "releases come from the main branch");
    const result = await runCli(["lessons", "update", "--sessions", "all"], root);
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
    expect(result.stdout).toContain("[lessons] new in");
    expect(readFileSync(join(root, "LESSONS.md"), "utf-8")).toContain(
      "releases come from the main branch",
    );
    expect(existsSync(join(root, ".crewhaus", "preferences", "ops.md"))).toBe(true);
  }, 20_000);
});

describe("lessons update shows mined text with its controls escaped", () => {
  test("a correction holding controls prints as escapes", async () => {
    const root = newTempRoot();
    writeMinimalSpec(root);
    const sessionsDir = join(root, ".crewhaus", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const correction = `use crewhaus deploy ${PLANTED[2]}${PLANTED[3]}${PLANTED[4]}${PLANTED[5]}`;
    const lines = [
      { kind: "user_message", payload: { content: "how do I deploy?" } },
      { kind: "assistant_message", payload: { content: [{ type: "text", text: "wrong" }] } },
      {
        kind: "user_feedback",
        payload: {
          schemaVersion: 1,
          id: "fb_1",
          sessionId: S1,
          turnNumber: 1,
          modality: "comment",
          rating: {},
          correction,
          rater: "max",
          source: "cli",
          ts: "2026-07-01T00:00:01.000Z",
        },
      },
    ];
    writeFileSync(
      join(sessionsDir, `${S1}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
    const run = await runCli(["lessons", "update", "--sessions", "all", "--yes"], root);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("use crewhaus deploy \\u009b31m\\u202e\\u200b\\u034f");
    expect(rawMarks(run.stdout)).toEqual([...noneRaw]);

    // Retiring lists the lessons it knows, then names the one it retired.
    const unknown = await runCli(["lessons", "retire", `l${"0".repeat(16)}`], root);
    expect(unknown.exitCode).not.toBe(0);
    expect(rawMarks(unknown.stderr)).toEqual([...noneRaw]);
    const id =
      [...unknown.stderr.matchAll(/\b(l[0-9a-f]{16})\b/g)]
        .map((m) => m[1] ?? "")
        .find((found) => found !== `l${"0".repeat(16)}`) ?? "";
    expect(id).not.toBe("");
    const retired = await runCli(["lessons", "retire", id], root);
    expect(retired.exitCode).toBe(0);
    expect(retired.stdout).toContain(`[lessons] retired ${id}: For`);
    expect(rawMarks(retired.stdout)).toEqual([...noneRaw]);
  }, 20_000);
});

describe.skipIf(process.platform === "win32")(
  "lessons and preferences stay inside the harness",
  () => {
    const S3 = "sess_00000000000000f3";
    const LEARNED = "releases come from the main branch";
    /** A harness whose operator "ops" and a filed "guest" each left a correction. */
    const learned = (): { root: string; kept: string; prefs: string; lessons: string } => {
      const root = newTempRoot();
      writeMinimalSpec(root);
      writeRatedSession(root, LEARNED);
      writeFileSync(
        join(root, ".crewhaus", "sessions", `${S3}.jsonl`),
        `${[
          { kind: "user_message", payload: { content: "what is the port?" } },
          { kind: "assistant_message", payload: { content: [{ type: "text", text: "80" }] } },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n")}\n`,
      );
      writeFiledRecord(root, "the port is 8080", S3);
      const outside = newTempRoot();
      const kept = join(outside, "kept.md");
      writeFileSync(kept, "kept\n");
      return {
        root,
        kept,
        prefs: join(root, ".crewhaus", "preferences"),
        lessons: join(root, "LESSONS.md"),
      };
    };
    const update = (root: string, ...more: string[]) =>
      runCli(["lessons", "update", "--sessions", "all", ...more], root);

    test("a preference file that is a link is left as it is and counted, and the rest is written", async () => {
      const h = learned();
      mkdirSync(h.prefs, { recursive: true });
      symlinkSync(h.kept, join(h.prefs, "guest.md"));
      const run = await update(h.root, "--yes");
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("[lessons] 1 preference file left as it is:\n");
      expect(run.stderr).toMatch(/guest\.md" .*link/);
      expect(run.stdout).not.toMatch(/new in .*guest\.md/);
      expect(run.stdout).toContain("[lessons] wrote 1 per-user preference file(s)");
      expect(readFileSync(h.kept, "utf-8")).toBe("kept\n");
      expect(readFileSync(h.lessons, "utf-8")).toContain(LEARNED);
      expect(readFileSync(join(h.prefs, "ops.md"), "utf-8")).toContain(LEARNED);
    }, 30_000);

    test("the count that --yes is asked for holds nothing of a file that is left out", async () => {
      const both = await update(learned().root);
      const h = learned();
      mkdirSync(h.prefs, { recursive: true });
      symlinkSync(h.kept, join(h.prefs, "guest.md"));
      const one = await update(h.root);
      const count = (said: string): number => Number(/refused: (\d+) of/.exec(said)?.[1]);
      expect(count(both.stderr)).toBeGreaterThan(0);
      expect(count(one.stderr)).toBe(count(both.stderr) - 1);
    }, 90_000); // starts the command line twice

    test("a FIFO in the place of a preference file ends nothing early and is waited for by nobody", async () => {
      const h = learned();
      mkdirSync(h.prefs, { recursive: true });
      expect(await Bun.spawn(["mkfifo", join(h.prefs, "ops.md")]).exited).toBe(0);
      const run = await update(h.root, "--yes");
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("[lessons] 1 preference file left as it is:");
      expect(readFileSync(join(h.prefs, "guest.md"), "utf-8")).toContain("8080");
    }, 30_000); // a command that waited for the pipe would run out of this

    test("a folder of preferences that leads out is refused for each file in it", async () => {
      const h = learned();
      symlinkSync(join(h.kept, ".."), h.prefs);
      const run = await update(h.root, "--yes");
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("[lessons] 2 preference files left as they are:");
      expect(existsSync(join(h.kept, "..", "ops.md"))).toBe(false);
      expect(readFileSync(h.lessons, "utf-8")).toContain(LEARNED);
    }, 30_000);

    for (const [what, place] of [
      ["LESSONS.md", "LESSONS.md"],
      ["the list of retired lessons", join(".crewhaus", "lessons", "retired.jsonl")],
    ] as const) {
      test(`${what} that is a link ends the command, and nothing is written`, async () => {
        const h = learned();
        mkdirSync(join(h.root, ".crewhaus", "lessons"), { recursive: true });
        symlinkSync(h.kept, join(h.root, place));
        const run = await update(h.root, "--yes");
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toMatch(/link.*Nothing was written\./);
        expect(run.stdout).not.toContain("new in");
        expect(readFileSync(h.kept, "utf-8")).toBe("kept\n");
        expect(existsSync(join(h.root, ".crewhaus", "lessons", "provenance.jsonl"))).toBe(false);
        expect(existsSync(h.prefs)).toBe(false);
        if (place !== "LESSONS.md") expect(existsSync(h.lessons)).toBe(false);
      }, 30_000);
    }

    test("retire takes a lesson out of a regular file only, and records nothing otherwise", async () => {
      const h = learned();
      expect((await update(h.root, "--yes")).exitCode).toBe(0);
      const before = readFileSync(h.lessons, "utf-8");
      const unknown = await runCli(["lessons", "retire", `l${"0".repeat(16)}`], h.root);
      const id = /\n {2}(l[0-9a-f]{16}) /.exec(unknown.stderr)?.[1] ?? "";
      const named = join(h.root, "named.md");
      symlinkSync("LESSONS.md", named);
      const byName = await runCli(["lessons", "retire", id, "-o", named], h.root);
      expect([byName.exitCode, byName.stderr]).toEqual([1, expect.stringContaining("link")]);
      const retired = join(h.root, ".crewhaus", "lessons", "retired.jsonl");
      expect(existsSync(retired)).toBe(false);
      symlinkSync(h.kept, retired);
      const noList = await runCli(["lessons", "retire", id], h.root);
      expect([noList.exitCode, noList.stderr]).toEqual([1, expect.stringContaining("link")]);
      expect(readFileSync(h.lessons, "utf-8")).toBe(before);
      expect(readFileSync(h.kept, "utf-8")).toBe("kept\n");
    }, 90_000); // starts the command line four times

    test("-o names a file elsewhere", async () => {
      const h = learned();
      const out = join(h.kept, "..", "new", "lessons.md");
      const run = await update(h.root, "--yes", "-o", out);
      expect([run.exitCode, run.stderr]).toEqual([0, ""]);
      expect(readFileSync(out, "utf-8")).toContain(LEARNED);
      expect(existsSync(h.lessons)).toBe(false);
    }, 30_000);
  },
);
