/**
 * Where the engine may be used: Home and the command line. A compiled harness never runs it,
 * so nothing that writes a bundle, and nothing a bundle loads, may import it. The control
 * service judges a build by the engine's own checks before it is activated, and a channel's
 * adapter resolves approvals through one module of that service, which loads none of this.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadedBy, packageOf } from "./test-helpers";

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
  test("Home's packages only, and the one a bundle carries that is built on the control service", () => {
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
    expect([...reaches].sort()).toEqual([
      "@crewhaus/attention",
      "@crewhaus/channel-adapter-base",
      "@crewhaus/control-service",
      ENGINE,
      "@crewhaus/hangar-server",
    ]);
  });

  test("a compiled channel harness loads none of it, nor the compiler", () => {
    const loaded = loadedBy(join(PACKAGES, "channel-adapter-base", "src", "index.ts"));
    const packages = new Set([...loaded].map(packageOf));
    // The walk goes through the control service, so it would see what that loads.
    expect(packages.has("control-service")).toBe(true);
    for (const name of ["creation-engine", "compiler", "hangar-server", "attention"]) {
      expect([name, packages.has(name)]).toEqual([name, false]);
    }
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
