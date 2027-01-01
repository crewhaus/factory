/**
 * Every control service the command line makes for itself posts under Home's own address, as
 * `homeAddress` reads it: from the Home the shell names.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeAddress } from "./github-access";

const dir = mkdtempSync(join(tmpdir(), "crewhaus-home-address-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("each one is given it", () => {
  const made = readdirSync(import.meta.dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .flatMap((name) =>
      readFileSync(join(import.meta.dir, name), "utf8")
        .split(/\bwireControl\(/)
        .slice(1)
        .map((call) => [name, /^\s*\{[^}]*?\.\.\.homeAddress\(/.test(call)] as const),
    );
  expect(made.length).toBeGreaterThan(3);
  expect(made.filter(([, given]) => !given)).toEqual([]);
});

test("a .env file that says where Home is leaves no address", () => {
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ links: { baseUrl: "https://home.example.com" } }),
  );
  expect(homeAddress(dir, dir)).toEqual({ homeUrl: "https://home.example.com" });
  for (const name of ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"]) {
    writeFileSync(join(dir, ".env.local"), `${name}=/elsewhere\n`);
    expect([name, homeAddress(dir, dir)]).toEqual([name, {}]);
  }
});
