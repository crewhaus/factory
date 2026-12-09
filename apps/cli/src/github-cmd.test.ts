import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runGithubCommand } from "./github-cmd";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "github-cmd-"));
  made.push(root);
  return { CREWHAUS_HANGAR_ROOT: join(root, "hangar"), HOME: root, ...extra };
}

describe("crewhaus github", () => {
  test("status on a Home with no app says how to connect one", async () => {
    const out = await runGithubCommand(["status"], { env: env() });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("crewhaus github connect");
    const json = await runGithubCommand(["status", "--json"], { env: env() });
    expect(JSON.parse(json.lines[0] ?? "{}")).toEqual({ apps: [] });
  });

  test("connect and install point to Home's own pages", async () => {
    for (const verb of ["connect", "install"]) {
      const out = await runGithubCommand([verb], { env: env() });
      expect(out.exitCode).toBe(0);
      expect(out.lines.join("\n")).toContain("crewhaus hangar");
    }
  });

  test("an agent's tool cannot run the writes", async () => {
    for (const argv of [["sync", "con_x"], ["refresh"], ["disconnect", "con_x"]]) {
      const out = await runGithubCommand(argv, { env: env({ [AGENT_TOOL_ENV]: "1" }) });
      expect(out.exitCode).not.toBe(0);
      expect(out.lines.join("\n")).toContain("a person does this");
    }
  });

  test("disconnect without the app's name typed is refused before anything is written", async () => {
    const out = await runGithubCommand(["disconnect", "con_01hzx3k8m2v7q9w4r6t1y5z0ab"], {
      env: env(),
    });
    expect(out.exitCode).not.toBe(0);
  });
});
