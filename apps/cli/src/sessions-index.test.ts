import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "@crewhaus/session-store";
import { parseSessionLog, summarizeSessionIntoIndex } from "./sessions-index";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sessions-index-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const S = "sess_00000000000000c9";

function writeLog(events: unknown[]): string {
  const logPath = join(tmp, `${S}.jsonl`);
  writeFileSync(logPath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return logPath;
}

describe("summarizeSessionIntoIndex (#57)", () => {
  test("writes a durable index entry with outcome/tools/ratings", () => {
    const logPath = writeLog([
      { kind: "user_message", payload: { content: "list files" } },
      {
        kind: "assistant_message",
        payload: {
          content: [
            { type: "tool_use", name: "Bash" },
            { type: "text", text: "listed" },
          ],
        },
      },
      { kind: "user_feedback", payload: { rating: { thumbs: "up" } } },
    ]);
    const indexDir = join(tmp, "sessions-index");
    const summary = summarizeSessionIntoIndex(
      S,
      logPath,
      indexDir,
      () => new Date("2026-07-02T00:00:00Z"),
    );
    expect(summary).toBeDefined();
    const file = join(indexDir, `${S}.json`);
    expect(existsSync(file)).toBe(true);
    const written = JSON.parse(readFileSync(file, "utf-8")) as SessionSummary;
    expect(written.sessionId).toBe(S);
    expect(written.turnCount).toBe(1);
    expect(written.toolsUsed).toEqual(["Bash"]);
    expect(written.ratings.positive).toBe(1);
    expect(written.outcome).toBe("listed");
  });

  test("is idempotent: re-summarizing overwrites, never duplicates", () => {
    const logPath = writeLog([
      { kind: "user_message", payload: { content: "q" } },
      { kind: "assistant_message", payload: { content: [{ type: "text", text: "a" }] } },
    ]);
    const indexDir = join(tmp, "sessions-index");
    summarizeSessionIntoIndex(S, logPath, indexDir);
    summarizeSessionIntoIndex(S, logPath, indexDir);
    const written = JSON.parse(readFileSync(join(indexDir, `${S}.json`), "utf-8"));
    expect(written.sessionId).toBe(S);
  });

  test("returns undefined for a missing or empty log", () => {
    const indexDir = join(tmp, "sessions-index");
    expect(summarizeSessionIntoIndex(S, join(tmp, "nope.jsonl"), indexDir)).toBeUndefined();
    const empty = join(tmp, `${S}.jsonl`);
    writeFileSync(empty, "\n\n");
    expect(summarizeSessionIntoIndex(S, empty, indexDir)).toBeUndefined();
  });

  test("parseSessionLog skips malformed lines", () => {
    const events = parseSessionLog('{"kind":"a"}\nnot json\n{"kind":"b"}\n');
    expect(events.map((e) => e.kind)).toEqual(["a", "b"]);
  });
});

describe("crewhaus sessions summarize --evicted", () => {
  test("writes no summary of what a conversation that used a profile started, though that goes first", async () => {
    const root = mkdtempSync(join(tmpdir(), "sessions-evicted-"));
    try {
      const sessions = join(root, ".crewhaus", "sessions");
      const people = join(root, ".crewhaus", "run", "control", "people");
      for (const dir of [sessions, people]) mkdirSync(dir, { recursive: true });
      const [parent, child, plain] = ["a1", "a2", "a3"].map((end) => `sess_00000000000000${end}`);
      const jsonl = (values: readonly unknown[]) =>
        values.map((value) => `${JSON.stringify(value)}\n`).join("");
      const old = "2026-01-01T00:00:00.000Z";
      for (const id of [parent, child, plain]) {
        const lines: unknown[] = [
          { kind: "user_message", payload: { content: "hello" } },
          { kind: "assistant_message", payload: { content: [{ type: "text", text: "done" }] } },
        ];
        if (id === parent) {
          lines.push({ kind: "sub_agent_start", payload: { name: "h", childSessionId: child } });
        }
        writeFileSync(join(sessions, `${id}.jsonl`), jsonl(lines));
        const meta = { id, name: "talk", target: "cli", model: "m", lastTurnIndex: 1 };
        writeFileSync(
          join(sessions, `${id}.json`),
          JSON.stringify({ ...meta, createdAt: old, updatedAt: old }),
        );
        for (const ext of ["json", "jsonl"]) {
          await utimes(join(sessions, `${id}.${ext}`), new Date(old), new Date(old));
        }
      }
      writeFileSync(join(people, "touched.jsonl"), jsonl([{ v: 1, at: old, session: parent }]));
      const cli = join(import.meta.dir.replace(/([/\\])dist$/, "$1src"), "index.ts");
      const proc = Bun.spawn([process.execPath, cli, "sessions", "summarize", "--evicted"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: root },
      });
      const said = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(said).toContain("evicted 3 expired session(s); indexed 1 into");
      const summaries = join(root, ".crewhaus", "sessions-index");
      expect([parent, child, plain].map((id) => existsSync(join(summaries, `${id}.json`)))).toEqual(
        [false, false, true],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000); // one command, which a busy computer starts slowly
});
