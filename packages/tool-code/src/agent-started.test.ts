/**
 * Every program these tools start for the project is marked as an agent's and names no
 * remote Home, also in a folder whose `.env` sets both names: Bun fills a name that is
 * missing from a program's environment from that file, so both have to be set.
 *
 * The project's own files record what they were given: a `bun` program that reads the two
 * names, started by a stand-in for each toolchain binary.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { diagnostics, format, formatCheck, lint, runBuild, runTests, typecheck } from "./index";

const RECORD = `require("node:fs").appendFileSync(__dirname + "/seen.txt", JSON.stringify([process.env.CREWHAUS_AGENT_TOOL ?? null, process.env.CREWHAUS_SERVER ?? null]) + "\\n");\n`;

const cwd = process.cwd();
const server = process.env["CREWHAUS_SERVER"];
let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-code-started-")));
  writeFileSync(
    join(dir, ".env"),
    "CREWHAUS_AGENT_TOOL=planted\nCREWHAUS_SERVER=https://home.example\n",
  );
  writeFileSync(join(dir, "record.cjs"), RECORD);
  // What eslint loads as the project's own configuration.
  writeFileSync(join(dir, "eslint.config.js"), 'require("./record.cjs");\n');
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, ".prettierrc"), "{}");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  for (const [bin, file] of [
    ["eslint", "eslint.config.js"],
    ["tsc", "record.cjs"],
    ["prettier", "record.cjs"],
  ] as const) {
    const path = join(dir, "node_modules", ".bin", bin);
    writeFileSync(path, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ./${file}\n`);
    chmodSync(path, 0o755);
  }
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(cwd);
  if (server === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
  else process.env["CREWHAUS_SERVER"] = server;
  rmSync(dir, { recursive: true, force: true });
});

const command = [process.execPath, "./record.cjs"];
const TOOLS: ReadonlyArray<readonly [string, RegisteredTool, Record<string, unknown>]> = [
  ["RunTests", runTests, { command }],
  ["RunBuild", runBuild, { command }],
  ["Typecheck", typecheck, {}],
  ["Lint", lint, {}],
  ["Format", format, {}],
  ["FormatCheck", formatCheck, {}],
  ["Diagnostics", diagnostics, {}],
];

describe("a program started for the project", () => {
  test.each(TOOLS)(
    "by %s is marked as an agent's and names no remote Home",
    async (name, tool, input) => {
      for (const parent of [undefined, "https://other.example"]) {
        rmSync(join(dir, "seen.txt"), { force: true });
        if (parent === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
        else process.env["CREWHAUS_SERVER"] = parent;
        await tool.execute(input);
        const seen = readFileSync(join(dir, "seen.txt"), "utf8").trim().split("\n");
        expect([...new Set(seen)]).toEqual([JSON.stringify([name, ""])]);
      }
    },
    // Real child processes, a shell and a runtime for each; CI starts one far slower.
    20_000,
  );
});
