/** The project store: one id per source, content-free lines, and a person's exclusion holding. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { projectDirOf } from "@crewhaus/control-records";
import type { Collected } from "./collect";
import { projectStore } from "./store";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-project-store-")));
  dirs.push(dir);
  return dir;
}

const ACTOR = { by: mintId("prn") };
const TEXT = "The planted-readme-text-4417 lives here.";

function collected(text = TEXT): Collected {
  return {
    included: [{ kind: "file", binding: "app", ref: "README.md" }],
    omitted: [{ kind: "file", binding: "app", ref: ".env", reason: "secret-shaped", words: "x" }],
    excerpts: [
      {
        kind: "file",
        binding: "app",
        ref: "README.md",
        title: "README.md",
        state: "included",
        chunks: [{ span: [0, text.length], text, verdict: "clean" }],
        suspicious: 0,
        digestText: text,
      },
    ],
  };
}

describe("the project store", () => {
  test("a source keeps its id across collections, and its lines hold no text", async () => {
    const dir = harness();
    const store = projectStore(dir);
    expect((await store.record(collected(), ACTOR)).ok).toBe(true);
    const first = store
      .sources()
      .rows.map((r) => r.id)
      .sort();
    expect((await store.record(collected("Changed text."), ACTOR)).ok).toBe(true);
    const second = store
      .sources()
      .rows.map((r) => r.id)
      .sort();
    expect(second).toEqual(first);
    const readme = store.sources({ state: "included" }).rows[0];
    expect(store.history(readme?.id as string)).toHaveLength(2);
    const log = join(dir, projectDirOf(dir), "sources");
    for (const name of readdirSync(log).filter((n) => n.endsWith(".jsonl"))) {
      const text = readFileSync(join(log, name), "utf8");
      expect(text).not.toContain("planted-readme-text-4417");
      expect(text).not.toContain("README");
    }
    const body = join(dir, projectDirOf(dir), "bodies", `${readme?.id}.json`);
    if (process.platform !== "win32") expect(statSync(body).mode & 0o777).toBe(0o600);
  });

  test("an excluded source loses its body and stays excluded when it is collected again; undo restores the state", async () => {
    const dir = harness();
    const store = projectStore(dir);
    await store.record(collected(), ACTOR);
    const readme = store.sources({ state: "included" }).rows[0]?.id as string;
    expect((await store.exclude(readme, true, ACTOR)).ok).toBe(true);
    expect(store.body(readme)).toBeUndefined();
    expect(existsSync(join(dir, projectDirOf(dir), "bodies", `${readme}.json`))).toBe(false);
    expect(await store.isExcluded({ kind: "file", binding: "app", ref: "README.md" })).toBe(true);
    await store.record(collected(), ACTOR);
    expect(store.source(readme)).toMatchObject({
      state: "excluded",
      reason: "excluded",
      chunks: 0,
    });
    expect(store.body(readme)).toBeUndefined();
    expect((await store.exclude(readme, false, ACTOR)).ok).toBe(true);
    expect(store.source(readme)?.state).toBe("included");
    await store.record(collected(), ACTOR);
    expect(store.body(readme)?.chunks[0]?.text).toBe(TEXT);
    expect(await store.exclude(mintId("src"), true, ACTOR)).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });
});
