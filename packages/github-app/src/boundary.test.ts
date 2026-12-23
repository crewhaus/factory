/**
 * The app's key stays Home's: this package reaches no Home server package, and no compiled
 * bundle names it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PKG = join(import.meta.dir, "..");
const PACKAGES = join(PKG, "..");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else if (/\.(ts|js|json|txt|snap)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("where the key's package reaches", () => {
  test("it names neither Home's server nor its control service", () => {
    const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
    const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(deps).not.toContain("@crewhaus/hangar-server");
    expect(deps).not.toContain("@crewhaus/control-service");
  });

  test("no compiler source or byte-pin fixture names it", () => {
    const scanned = files(join(PACKAGES, "compiler", "src"));
    expect(scanned.length).toBeGreaterThan(0);
    const naming = scanned.filter((f) => readFileSync(f, "utf8").includes("@crewhaus/github-app"));
    expect(naming).toEqual([]);
  });
});
