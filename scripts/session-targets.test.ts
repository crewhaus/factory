/**
 * Every kind of session that is created is in session-store's `SESSION_TARGETS`: the target of
 * each spec, as the IR has it, and each word a run is given as its `sessionTarget`.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_TARGETS } from "../packages/session-store/src/index";

const ROOT = join(import.meta.dir, "..");
const WHAT_TO_DO =
  "a kind of session that SESSION_TARGETS (packages/session-store/src/index.ts) does not have. " +
  "Add it there, so its rows in Sessions keep their kind and name. First ask whether a session " +
  "of this kind is named for a person: only a channel conversation's name is kept from a reader " +
  "without content access.";

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => join(dir, name));
}

const wordsIn = (files: readonly string[], pattern: RegExp): string[] =>
  files.flatMap((file) =>
    [...readFileSync(join(ROOT, file), "utf8").matchAll(pattern)].map((m) => String(m[1])),
  );

test("the closed list of session kinds holds each one that is created, and no other", () => {
  const targets = wordsIn(["packages/ir/src/index.ts"], /^ {2}readonly target: "([^"]+)";/gm);
  expect(targets).toHaveLength(14);
  const folders = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join("packages", entry.name, "src"));
  const files = [...folders, join("apps", "cli", "src")].flatMap((dir) => {
    try {
      return sources(dir);
    } catch {
      return [];
    }
  });
  const given = new Set(wordsIn(files, /\bsessionTarget["']?\s*:\s*["']([^"']+)["']/g));
  // The scan finds something: a new kind changes this count too.
  expect(given.size).toBe(18);
  const created = [...new Set([...targets, ...given])];
  const missing = created.filter((kind) => !(SESSION_TARGETS as readonly string[]).includes(kind));
  expect(missing.map((kind) => `"${kind}" is ${WHAT_TO_DO}`)).toEqual([]);
  expect([...SESSION_TARGETS].sort()).toEqual(created.sort());
}, 20_000); // reads every source file once
