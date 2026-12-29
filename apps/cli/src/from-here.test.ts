import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAKES_HARNESS, fromHere } from "./from-here";

const root = realpathSync(mkdtempSync(join(tmpdir(), "from-here-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a command names the harness a person named, or runs in its folder", () => {
  const dir = join(root, "a harness");
  mkdirSync(dir);
  const here = fromHere(dir, "hrn_0123456789abcdef", root);
  expect(here("crewhaus rehearse run --deployment dep_1")).toBe(
    "crewhaus rehearse run --deployment dep_1 --harness hrn_0123456789abcdef",
  );
  expect(fromHere(dir, "a harness", root)("crewhaus deploy gates")).toBe(
    "crewhaus deploy gates --harness 'a harness'",
  );
  for (const command of [
    "crewhaus compile crewhaus.yaml --stage",
    "crewhaus daemon restart",
    "crewhaus approvals show dec_1",
    "bun install --cwd dist",
  ]) {
    expect(here(command)).toBe(`cd '${dir}' && ${command}`);
  }
  // In the harness, or with none named, it is printed as it is.
  for (const same of [fromHere(dir, ".", dir), fromHere(dir, undefined, root)]) {
    expect(same("crewhaus daemon restart")).toBe("crewhaus daemon restart");
  }
  if (process.platform === "win32") return;
  symlinkSync(dir, join(root, "linked"));
  expect(fromHere(dir, "x", join(root, "linked"))("bun install")).toBe("bun install");
});

test("each verb said to take --harness does", () => {
  const { verbs } = JSON.parse(readFileSync(join(import.meta.dir, "..", "verbs.json"), "utf8")) as {
    verbs: { verb: string; sub: Record<string, { flags: { name: string }[] }> | null }[];
  };
  for (const [verb, sub] of TAKES_HARNESS) {
    const flags = verbs.find((row) => row.verb === verb)?.sub?.[sub]?.flags ?? [];
    expect([verb, sub, flags.some((flag) => flag.name === "harness")]).toEqual([verb, sub, true]);
  }
});
