/**
 * Every git DiffLint starts is marked as an agent's and names no remote Home, also in a
 * repository whose `.env` sets both names (Bun fills a missing name from that file).
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLint } from "./index";

test("the git DiffLint starts is marked as an agent's and names no remote Home", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-changeset-started-")));
  const cwd = process.cwd();
  const saved = { PATH: process.env["PATH"], CREWHAUS_SERVER: process.env["CREWHAUS_SERVER"] };
  const git = Bun.which("git") as string;
  const seen = join(dir, "bin", "seen.txt");
  try {
    expect(Bun.spawnSync([git, "init", "-q", dir], { env: { ...process.env } }).exitCode).toBe(0);
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, ".env"),
      "CREWHAUS_AGENT_TOOL=planted\nCREWHAUS_SERVER=https://home.example\n",
    );
    writeFileSync(
      join(dir, "bin", "record.cjs"),
      `require("node:fs").appendFileSync(${JSON.stringify(seen)}, JSON.stringify([process.env.CREWHAUS_AGENT_TOOL ?? null, process.env.CREWHAUS_SERVER ?? null]) + "\\n");\n`,
    );
    writeFileSync(
      join(dir, "bin", "git"),
      `#!/bin/sh\n${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "bin", "record.cjs"))}\nexec ${JSON.stringify(git)} "$@"\n`,
      { mode: 0o755 },
    );
    process.env["PATH"] = `${join(dir, "bin")}:${saved.PATH ?? ""}`;
    process.chdir(dir);
    for (const parent of [undefined, "https://other.example"]) {
      if (parent === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
      else process.env["CREWHAUS_SERVER"] = parent;
      const out = String(await diffLint.execute({ staged: true }));
      expect(out).toContain('"findings"');
      const pairs = readFileSync(seen, "utf8").trim().split("\n");
      // The probes and the diff itself.
      expect(pairs.length).toBeGreaterThan(2);
      expect([...new Set(pairs)]).toEqual(['["DiffLint",""]']);
      rmSync(seen);
    }
  } finally {
    process.chdir(cwd);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  // Real git and a runtime per call; CI starts a process far slower than a laptop.
}, 20_000);
