import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Manifest = {
  name: string;
  private: boolean;
  version: string;
  publishConfig?: unknown;
  files?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const manifestOf = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "..", dir, "package.json"), "utf8"));
const manifest = manifestOf("service-fakes");

/** Every package a manifest names, in whichever block. */
const named = (m: Manifest): string[] =>
  [m.dependencies, m.devDependencies, m.peerDependencies, m.optionalDependencies].flatMap((block) =>
    Object.keys(block ?? {}),
  );

test("its one dependency needs no package at run time, so any package's tests may use the fakes", () => {
  expect(named(manifest)).toEqual(["@crewhaus/tool-safety"]);
  expect(manifestOf("tool-safety").dependencies ?? {}).toEqual({});
  // tool-safety itself, and the one package its tests use, are the two that may not.
  expect(named(manifestOf("tool-safety"))).toEqual(["@crewhaus/tool-categories"]);
  expect(named(manifestOf("tool-categories"))).not.toContain("service-fakes");
});

test("the manifest is private, at 0.0.0, with nothing that would publish it", () => {
  expect(manifest.name).toBe("service-fakes");
  expect(manifest.private).toBe(true);
  expect(manifest.version).toBe("0.0.0");
  expect(manifest.publishConfig).toBeUndefined();
  expect(manifest.files).toBeUndefined();
});
