/**
 * A `crewhaus` command an agent's tool starts is refused what a person decides: a write to
 * a Home, and an approval on this computer. Driven for real: a driver process runs the
 * `RunBuild` tool, which starts the CLI's entry point.
 *
 * The driver's folder has no `.env` and its environment holds neither name, so the only
 * thing that can mark the command is the tool itself.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { createPendingApprovalStore, hashApprovalInput } from "@crewhaus/session-store";

const CLI = join(import.meta.dir, "index.ts");
const TOOL_CODE = Bun.resolveSync("@crewhaus/tool-code", import.meta.dir);

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-agent-started-")));
  mkdirSync(join(dir, "work"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Built = { readonly exitCode?: number; readonly rawTail?: string };

/** What RunBuild answers when an agent has it run `crewhaus <args>` in the folder. */
async function runBuildRuns(args: readonly string[]): Promise<Built> {
  const driver = [
    `import { runBuild } from ${JSON.stringify(TOOL_CODE)};`,
    `const command = ${JSON.stringify([process.execPath, CLI, ...args])};`,
    "console.log(String(await runBuild.execute({ command, includeRawOutput: true })));",
  ].join("\n");
  const proc = Bun.spawn([process.execPath, "-e", driver], {
    cwd: join(dir, "work"),
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      CREWHAUS_HANGAR_ROOT: join(dir, "home"),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`the driver exited ${exitCode}: ${stderr}`);
  return JSON.parse(stdout) as Built;
}

/** Every file beneath `root` with its bytes, by relative path. */
function bytesUnder(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path.slice(root.length)] = readFileSync(path, "base64");
  }
  return out;
}

const REFUSED = "started by an agent's tool";
// A driver, the tool and the CLI, each a process; CI starts one far slower than a laptop.
const SLOW = 60_000;

describe("a crewhaus command an agent's tool starts", () => {
  test(
    "work accept --server is refused with 51, and nothing is sent",
    async () => {
      let requests = 0;
      const listener = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          requests++;
          return Response.json({});
        },
      });
      try {
        const built = await runBuildRuns([
          "work",
          "accept",
          mintId("wi"),
          "--expect",
          "4",
          "--harness",
          "hrn_0123456789abcdef",
          "--server",
          `http://127.0.0.1:${listener.port}`,
        ]);
        expect(JSON.stringify(built.rawTail)).toContain(REFUSED);
        expect(built.exitCode).toBe(51);
        expect(requests).toBe(0);
      } finally {
        await listener.stop(true);
      }
    },
    SLOW,
  );

  test(
    "approvals grant is refused with 51, and no decision is recorded",
    async () => {
      const id = "appr_00000000deadbeef";
      const state = join(dir, "work", ".crewhaus");
      const store = createPendingApprovalStore({ rootDir: join(state, "sessions") });
      const input = { command: "ls -la" };
      await store.persist({
        id,
        toolName: "Bash",
        inputHash: hashApprovalInput("Bash", input),
        input,
        runId: "run_1",
        sessionId: "sess_00000000deadbeef",
        surface: "single-turn",
        createdAt: new Date().toISOString(),
      });
      writeFileSync(join(dir, "work", "package.json"), "{}");
      const before = bytesUnder(state);
      expect(Object.keys(before).length).toBeGreaterThan(0);
      const built = await runBuildRuns(["approvals", "grant", id]);
      expect(JSON.stringify(built.rawTail)).toContain(REFUSED);
      expect(built.exitCode).toBe(51);
      expect(bytesUnder(state)).toEqual(before);
    },
    SLOW,
  );
});
