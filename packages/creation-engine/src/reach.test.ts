/**
 * Where the engine may be used: Home and the command line. A compiled harness never carries
 * it, so nothing that writes a bundle, and nothing a bundle runs, may import it.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PACKAGES = join(import.meta.dir, "..", "..");
const ENGINE = "@crewhaus/creation-engine";

type Manifest = {
  readonly name: string;
  readonly dependencies?: Readonly<Record<string, string>>;
};

function manifests(): ReadonlyMap<
  string,
  { readonly dir: string; readonly deps: readonly string[] }
> {
  const found = new Map<string, { dir: string; deps: string[] }>();
  for (const dir of readdirSync(PACKAGES)) {
    const file = join(PACKAGES, dir, "package.json");
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    found.set(manifest.name, { dir, deps: Object.keys(manifest.dependencies ?? {}) });
  }
  return found;
}

function sources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => join(dir, name));
}

describe("who may use the engine", () => {
  test("Home's server only, among the packages, and nothing that depends on Home is in a bundle", () => {
    const all = manifests();
    expect(all.size).toBeGreaterThan(150);
    const reaches = new Set<string>([ENGINE]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [name, { deps }] of all) {
        if (reaches.has(name) || !deps.some((dep) => reaches.has(dep))) continue;
        reaches.add(name);
        grew = true;
      }
    }
    expect([...reaches].sort()).toEqual([ENGINE, "@crewhaus/hangar-server"]);
  });

  test("no emitter and no runtime names it, in an import or in what it writes", () => {
    const writers = readdirSync(PACKAGES).filter(
      (dir) => /^(target|runtime|compiler|compile)(-|$)/.test(dir) || dir === "bundle-manifest",
    );
    const files = writers.flatMap((dir) => sources(join(PACKAGES, dir, "src")));
    expect(writers.length).toBeGreaterThan(12);
    expect(files.length).toBeGreaterThan(60);
    expect(files.filter((file) => readFileSync(file, "utf8").includes("creation-engine"))).toEqual(
      [],
    );
  });
});
