import { describe, expect, test } from "bun:test";
import type { EnvFileRef } from "@crewhaus/harness-supervisor";
import { droppedEnvLine, envChainLines } from "./env-chain-view";

const own = (declaredAs: string, present: boolean): EnvFileRef => ({
  declaredAs,
  path: `/h/${declaredAs}`,
  scope: "harness",
  present,
});
const shared = (present: boolean, pastLimit?: true): EnvFileRef => ({
  declaredAs: "../.env",
  path: "/fleet/.env",
  scope: "shared",
  present,
  ...(pastLimit ? { pastLimit } : {}),
});

describe("envChainLines", () => {
  test("no files, no section", () => {
    expect(envChainLines([])).toEqual([]);
  });

  test("a file that was read is a plain name; one that was not says so and what is used", () => {
    expect(envChainLines([shared(true), own(".env", true), own(".env.local", false)])).toEqual([
      "  env files (lowest precedence first, all UNDER process.env):",
      "    ../.env → /fleet/.env  [shared]",
      "    .env",
      "    .env.local  [NOT READ: only a regular, readable file of at most 1 MiB is used]",
    ]);
  });

  test("a shared file that was not read says so; the ones past the limit share one line", () => {
    const lines = envChainLines([shared(false), shared(false, true), shared(false, true)]);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("../.env → /fleet/.env  [shared, NOT READ: it is missing");
    expect(lines[2]).toBe(
      "    2 shared entries NOT READ: a start reads the first 32, holding at most 4 MiB together",
    );
  });
});

describe("droppedEnvLine", () => {
  test("says where a setting is taken from, and while an env file can't be read, that it is not", () => {
    expect(droppedEnvLine(["NODE_OPTIONS"], false)).toBe(
      "left out of a supervised start (taken only from the manager's own environment): NODE_OPTIONS",
    );
    const unread = droppedEnvLine(["NODE_OPTIONS"], true);
    expect(unread).toContain("NODE_OPTIONS");
    expect(unread).toContain("can't be read");
    expect(unread).not.toContain("taken only from the manager's own environment");
  });
});
