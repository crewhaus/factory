/**
 * The programs a run starts that its harness names: a hook, and a local MCP server. Each is
 * told who started the run, so a `crewhaus` command in one that acts as this computer's user
 * starts only where the run's own would, and an MCP server's never does, since its tools are
 * an agent's. hooks-engine and mcp-host keep their own copies of the names; this holds each
 * copy equal to the ones the supervisor sets and the command line reads.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_TOOL_ENV,
  HOME_JOB_ENV,
  HOME_JOB_OWNER_ENV,
  REMOTE_SERVER_ENV,
  homeSpawnEnv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { runHooks } from "@crewhaus/hooks-engine";
import { McpClient } from "@crewhaus/mcp-host";
import { agentChildEnv } from "@crewhaus/tool-safety/env";
import { LEASE_REF_ENV } from "./mutating-lease";

const CLI = join(import.meta.dir, "index.ts");
// Each command is a process of its own; CI starts one far slower than a laptop.
const SLOW = 90_000;

let base: string;
let harness: string;
let hangarRoot: string;
let own: Readonly<Record<string, string>>;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-run-programs-")));
  harness = join(base, "harness");
  hangarRoot = join(base, "hangar");
  for (const dir of [harness, hangarRoot, join(base, "home")]) mkdirSync(dir);
  writeFileSync(
    join(harness, "crewhaus.yaml"),
    "name: demo\ntarget: cli\nagent:\n  model: claude-opus-4-7\n  instructions: Help.\n",
  );
  // Bun fills a name a program's environment lacks from the folder it starts in.
  writeFileSync(
    join(harness, ".env"),
    `${HOME_JOB_ENV}=\n${HOME_JOB_OWNER_ENV}=1\n${AGENT_TOOL_ENV}=\n`,
  );
  own = {
    HOME: join(base, "home"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

type Env = Record<string, string>;

/** What `env` printed. */
function printed(path: string): Env {
  const out: Env = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** The environment a hook of a run with `runEnv` starts with. */
async function hookEnv(runEnv: Env): Promise<Env> {
  const file = join(base, "hook-env");
  const hook = { event: "pre-tool" as const, command: `env > "${file}"`, timeoutMs: 60_000 };
  const parentEnv = { HOME: join(base, "home"), ...runEnv };
  const [ran] = await runHooks("pre-tool", { name: "Read" }, [hook], { parentEnv });
  expect(ran?.decision.decision).toBe("allow");
  return printed(file);
}

/** The environment the local MCP server `notes` of a run with `runEnv` starts with. */
async function serverEnv(runEnv: Env, env?: Env): Promise<Env> {
  const file = join(base, "server-env");
  const before = Object.keys(runEnv).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, runEnv);
  try {
    const client = new McpClient("notes", {
      transport: "stdio",
      command: "sh",
      args: ["-c", `env > "${file}"`],
      ...(env !== undefined ? { env } : {}),
    });
    // It says what it was started with and ends, so nothing answers the handshake.
    await expect(client.connect()).rejects.toThrow();
    await client.disconnect();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
  return printed(file);
}

/** `crewhaus access invite`, started in the harness folder by a program with `env`. */
async function invite(env: Env): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI, "access", "invite", "--role", "owner", "--home"], {
    cwd: harness,
    env: { ...env, ...own },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stderr };
}
const invited = () => existsSync(join(hangarRoot, "access", "invites.jsonl"));

/** CrewHaus's own names in an environment. */
const ours = (env: Readonly<Record<string, string | undefined>>) =>
  Object.keys(env)
    .filter((name) => name.startsWith("CREWHAUS_"))
    .sort();

/** A run Home starts for someone whose part it did not decide. */
const API_RUN = homeSpawnEnv({}, undefined, {});

describe("the names a program of a run is told", () => {
  test("are the ones the supervisor sets and the command line reads", async () => {
    const three = [AGENT_TOOL_ENV, HOME_JOB_ENV, HOME_JOB_OWNER_ENV];
    expect(ours(await hookEnv(API_RUN))).toEqual([...three].sort());
    expect(ours(await hookEnv({}))).toEqual([...three].sort());
    const served = [...three, REMOTE_SERVER_ENV, LEASE_REF_ENV].sort();
    expect(ours(await serverEnv(API_RUN))).toEqual(served);
    expect(ours(await serverEnv(API_RUN, { TOPIC: "x" }))).toEqual(served);
    // A server gets at least what a program an agent's tool starts does, with the same values.
    const notes = await serverEnv({ CREWHAUS_SERVER: "studio", CREWHAUS_LEASE_REF: "x" });
    expect(notes).toMatchObject(agentChildEnv({}, "mcp__notes"));
  }, 20_000); // starts five small programs
});

describe("a command that acts as this computer's user", () => {
  test(
    "does not start in a hook of a run Home decided for nobody, and starts in one of a person's",
    async () => {
      const refused = await invite(await hookEnv(API_RUN));
      expect(refused.stderr).toContain("this command was run by Home for someone");
      expect(refused.exitCode).toBe(51);
      expect(invited()).toBe(false);
      const tool = await invite(await hookEnv({ [AGENT_TOOL_ENV]: "Bash" }));
      expect(tool.stderr).toContain("this command was started by an agent's tool");
      expect(tool.exitCode).toBe(51);
      expect(invited()).toBe(false);
      expect((await invite(await hookEnv({}))).exitCode).toBe(0);
      expect(invited()).toBe(true);
    },
    SLOW,
  );

  test(
    "does not start in a local MCP server, whoever started the run and whatever its env says",
    async () => {
      const env = { [AGENT_TOOL_ENV]: "", [HOME_JOB_ENV]: "", [HOME_JOB_OWNER_ENV]: "1" };
      for (const started of [
        await serverEnv({}),
        await serverEnv(API_RUN),
        await serverEnv(API_RUN, env),
      ]) {
        const refused = await invite(started);
        expect(refused.stderr).toContain("this command was started by an agent's tool");
        expect(refused.exitCode).toBe(51);
      }
      expect(invited()).toBe(false);
    },
    SLOW,
  );
});

test(
  "a local MCP server that is `crewhaus serve --mcp` starts, and lists its tools",
  async () => {
    const client = new McpClient(
      "peer",
      {
        transport: "stdio",
        command: "sh",
        args: [
          "-c",
          'cd "$0" && exec "$1" "$2" serve --mcp crewhaus.yaml',
          harness,
          process.execPath,
          CLI,
        ],
        env: { ...own },
      },
      { connectTimeoutMs: 80_000 },
    );
    try {
      await client.connect();
      expect((await client.listTools()).map((tool) => tool.name)).toContain("chat");
    } finally {
      await client.disconnect();
    }
  },
  SLOW,
);
