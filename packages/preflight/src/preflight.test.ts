import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPreflight } from "./preflight";
import { PREFLIGHT_SPEC_MAX_BYTES } from "./spec-file";
import type { PreflightItem } from "./types";

const FAKE_KEY = ["sk", "test", "not", "real"].join("-");

const CLI_SPEC = `
name: helper
target: cli
agent:
  model: claude-sonnet-4-5
  instructions: Help briefly.
`;

const CLI_SPEC_WITH_BUDGET = `${CLI_SPEC}budget:
  usd: 5
`;

const CLI_SPEC_WITH_MCP = `${CLI_SPEC}mcp_servers:
  thredz:
    transport: stdio
    command: bun
    args: [server.ts]
    env:
      THREDZ_API_KEY: $THREDZ_API_KEY
`;

const CHANNEL_SPEC = `
name: support-bot
target: channel
agent:
  model: claude-sonnet-4-5
  instructions: Answer briefly.
channels:
  slack:
    botToken: $SLACK_BOT_TOKEN
    signingSecret: $SLACK_SIGNING_SECRET
routing:
  sessionKey: channel
gateway:
  port: 47613
`;

const CHANNEL_ENV_OK = {
  ANTHROPIC_API_KEY: FAKE_KEY,
  SLACK_BOT_TOKEN: "xoxb-fixture",
  SLACK_SIGNING_SECRET: "fixture-signing",
};

const freePorts = () => (port: number) => Promise.resolve({ port, free: true });

function byId(items: readonly PreflightItem[], id: string): PreflightItem | undefined {
  return items.find((i) => i.id === id);
}

describe("runPreflight — spec area", () => {
  test("YAML syntax errors are blocking and stop spec-derived areas gracefully", async () => {
    const report = await runPreflight({ specYaml: ":::not yaml at all", env: {} });
    expect(report.ok).toBe(false);
    expect(report.blocking[0]?.area).toBe("spec");
    expect(report.blocking[0]?.message).toContain("spec does not compile");
    // No crash, no spurious items from areas that need a parsed spec.
    expect(report.items.filter((i) => i.area === "credentials")).toEqual([]);
  });

  test("schema failures are blocking and name the path", async () => {
    const report = await runPreflight({
      specYaml: "name: t\ntarget: cli\n",
      env: {},
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(false);
    expect(report.blocking.some((i) => i.message.includes("agent"))).toBe(true);
  });

  test("injected compiler warnings surface as warn items", async () => {
    const report = await runPreflight({
      specYaml: CLI_SPEC,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      compileWarnings: ["key `frobnicate` is accepted but not wired"],
      checkPort: freePorts(),
    });
    const warning = byId(report.items, "spec.compile-warning.0");
    expect(warning?.level).toBe("warn");
    expect(warning?.message).toContain("frobnicate");
    expect(report.ok).toBe(true);
  });

  test("neither specYaml nor harnessDir → blocking spec.missing", async () => {
    const report = await runPreflight({ env: {} });
    expect(report.ok).toBe(false);
    expect(report.blocking[0]?.id).toBe("spec.missing");
  });
});

describe("runPreflight — credentials + durability", () => {
  test("missing model creds block; satisfied creds + budget → ok with info matrix", async () => {
    const missing = await runPreflight({ specYaml: CLI_SPEC, env: {}, checkPort: freePorts() });
    expect(missing.ok).toBe(false);
    expect(byId(missing.blocking, "credentials.anthropic")?.message).toContain("will not boot");

    const ok = await runPreflight({
      specYaml: CLI_SPEC_WITH_BUDGET,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      checkPort: freePorts(),
    });
    expect(ok.ok).toBe(true);
    expect(byId(ok.items, "credentials.anthropic")?.level).toBe("info");
    // Budget declared → no uncapped-spend warning.
    expect(byId(ok.items, "durability.budget")).toBeUndefined();
  });

  test("live creds without a budget block warn (but never block)", async () => {
    const report = await runPreflight({
      specYaml: CLI_SPEC,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(true);
    const budget = byId(report.items, "durability.budget");
    expect(budget?.level).toBe("warn");
    expect(budget?.remediation).toContain("budget");
  });
});

describe("runPreflight — channel shape", () => {
  test('missing channel secret is blocking with the "will not boot: X unset" message', async () => {
    const report = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: { ANTHROPIC_API_KEY: FAKE_KEY, SLACK_BOT_TOKEN: "xoxb-fixture" },
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(false);
    const item = byId(report.blocking, "channels.channels.slack.signingSecret");
    expect(item?.message).toContain("will not boot: SLACK_SIGNING_SECRET unset");
    expect(item?.envVar).toBe("SLACK_SIGNING_SECRET");
  });

  test("channel daemon without CREWHAUS_DEDUP_STORE warns; with it, no warning", async () => {
    const without = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: CHANNEL_ENV_OK,
      checkPort: freePorts(),
    });
    expect(byId(without.items, "durability.dedup-store")?.level).toBe("warn");

    const withStore = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: { ...CHANNEL_ENV_OK, CREWHAUS_DEDUP_STORE: "sqlite:.crewhaus/dedup.sqlite" },
      checkPort: freePorts(),
    });
    expect(byId(withStore.items, "durability.dedup-store")).toBeUndefined();
  });

  test("gateway.port and env PORT are checked; a taken port blocks", async () => {
    const requested: number[] = [];
    const report = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: { ...CHANNEL_ENV_OK, PORT: "3000" },
      checkPort: (port) => {
        requested.push(port);
        return Promise.resolve({ port, free: port !== 47613 });
      },
    });
    expect(requested.sort()).toEqual([3000, 47613]);
    const taken = byId(report.blocking, "ports.47613");
    expect(taken?.message).toContain("spec gateway.port");
    expect(byId(report.items, "ports.3000")?.level).toBe("info");
  });

  test("fully provisioned channel harness is ok", async () => {
    const report = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: { ...CHANNEL_ENV_OK, CREWHAUS_DEDUP_STORE: "sqlite:.crewhaus/dedup.sqlite" },
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(true);
    expect(report.blocking).toEqual([]);
  });
});

describe("runPreflight — mcp dry-run", () => {
  test("unset MCP env ref blocks with the boot ConfigError text", async () => {
    const report = await runPreflight({
      specYaml: CLI_SPEC_WITH_MCP,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(false);
    const item = byId(report.blocking, "mcp.thredz.env.THREDZ_API_KEY");
    expect(item?.message).toContain("environment variable THREDZ_API_KEY is not set");
    expect(item?.envVar).toBe("THREDZ_API_KEY");
  });
});

describe("runPreflight — harnessDir + bundle freshness", () => {
  test("reads crewhaus.yaml from harnessDir and labels a stale bundle approximate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-harness-"));
    const specPath = join(dir, "crewhaus.yaml");
    writeFileSync(specPath, CLI_SPEC_WITH_BUDGET);
    mkdirSync(join(dir, "dist"), { recursive: true });
    const artifact = join(dir, "dist", "agent.ts");
    writeFileSync(artifact, "// generated\n");
    utimesSync(specPath, 2_000_000_000, 2_000_000_000);
    utimesSync(artifact, 1_000_000_000, 1_000_000_000);

    const report = await runPreflight({
      harnessDir: dir,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      checkPort: freePorts(),
    });
    expect(report.ok).toBe(true);
    const stale = byId(report.items, "bundle.stale");
    expect(stale?.level).toBe("warn");
    expect(stale?.message).toContain("approximate mtime heuristic");
  });

  test("missing crewhaus.yaml in harnessDir → blocking spec.missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-empty-"));
    const report = await runPreflight({ harnessDir: dir, env: {}, checkPort: freePorts() });
    expect(report.ok).toBe(false);
    expect(report.blocking[0]?.id).toBe("spec.missing");
  });

  test("the freshness comparator seam is injectable (spec-hash drop-in)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-seam-"));
    writeFileSync(join(dir, "crewhaus.yaml"), CLI_SPEC_WITH_BUDGET);
    const report = await runPreflight({
      harnessDir: dir,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      checkPort: freePorts(),
      freshness: () => ({ state: "fresh" }),
    });
    expect(byId(report.items, "bundle.fresh")?.level).toBe("info");
  });
});

describe("report shape", () => {
  test("blocking is exactly the blocking-level subset, in item order", async () => {
    const report = await runPreflight({
      specYaml: CHANNEL_SPEC,
      env: {},
      checkPort: freePorts(),
    });
    expect(report.blocking).toEqual(report.items.filter((i) => i.level === "blocking"));
    expect(report.ok).toBe(report.blocking.length === 0);
  });
});

describe("how crewhaus.yaml is read", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const harnessWith = (spec?: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-spec-read-"));
    dirs.push(dir);
    if (spec !== undefined) writeFileSync(join(dir, "crewhaus.yaml"), spec);
    return dir;
  };
  const run = (harnessDir: string) =>
    runPreflight({ harnessDir, env: { ANTHROPIC_API_KEY: FAKE_KEY }, checkPort: freePorts() });
  /** `spec`, then one comment line that brings the file to exactly `size` bytes. */
  const padded = (spec: string, size: number): string =>
    `${spec}#${"x".repeat(size - Buffer.byteLength(spec) - 2)}\n`;

  test("one past the cap is named as too large, and nothing in it is reported", async () => {
    const bad = `${CLI_SPEC}mcp_servers:\n  bad:\n    transport: stdio\n    command: 7\n`;
    const dir = harnessWith(padded(bad, PREFLIGHT_SPEC_MAX_BYTES + 1024 * 1024));
    const { items, ok } = await run(dir);
    expect(ok).toBe(false);
    const item = byId(items, "spec.missing");
    expect(item?.level).toBe("blocking");
    expect(item?.message).toContain("larger than 16 MiB");
    expect(item?.remediation).not.toContain("run preflight from");
    expect(items.filter((i) => i.id.startsWith("spec.")).map((i) => i.id)).toEqual([
      "spec.missing",
    ]);
    expect(items.filter((i) => i.area === "mcp" || i.area === "channels")).toEqual([]);
  }, 20_000); // writes a 17 MiB file

  test("one of exactly the cap is parsed", async () => {
    const { items } = await run(harnessWith(padded(CLI_SPEC, PREFLIGHT_SPEC_MAX_BYTES)));
    expect(byId(items, "spec.ok")).toBeDefined();
    expect(byId(items, "spec.missing")).toBeUndefined();
  }, 20_000); // parses a 16 MiB file

  test("none there is not found, and a directory there is not a regular file", async () => {
    const none = byId((await run(harnessWith())).items, "spec.missing");
    expect(none?.message).toContain("not found");
    expect(none?.remediation).toContain("run preflight from a harness root");
    const dir = harnessWith();
    mkdirSync(join(dir, "crewhaus.yaml"));
    const directory = byId((await run(dir)).items, "spec.missing");
    expect(directory?.level).toBe("blocking");
    // Windows refuses to open a directory, which reads as a file it may not open.
    expect(directory?.message).toMatch(
      process.platform === "win32" ? /not a regular file|unreadable/ : /not a regular file/,
    );
    expect(directory?.remediation).not.toContain("run preflight from");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "one this account may not read is unreadable",
    async () => {
      const dir = harnessWith(CLI_SPEC);
      chmodSync(join(dir, "crewhaus.yaml"), 0o200);
      const item = byId((await run(dir)).items, "spec.missing");
      expect(item?.message).toContain("unreadable");
      expect(item?.remediation).toContain("readable");
    },
  );

  // The run is in a child with a deadline: one that waited is killed and fails here.
  test.skipIf(process.platform === "win32")(
    "a named pipe is not a regular file, answered at once",
    () => {
      const dir = harnessWith();
      const made = Bun.spawnSync({
        cmd: ["mkfifo", join(dir, "crewhaus.yaml")],
        env: { ...process.env },
      });
      expect(made.exitCode).toBe(0);
      const script = join(harnessWith(), "probe.ts");
      writeFileSync(
        script,
        `import { runPreflight } from ${JSON.stringify(join(import.meta.dir, "preflight.ts"))};
const report = await runPreflight({ harnessDir: ${JSON.stringify(dir)}, env: {} });
console.log(JSON.stringify(report.items.filter((i) => i.area === "spec").map((i) => [i.id, i.level, i.message.includes("not a regular file")])));
`,
      );
      const child = Bun.spawnSync({
        cmd: [process.execPath, script],
        env: { ...process.env },
        timeout: 10_000,
      });
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString().trim())).toEqual([
        ["spec.missing", "blocking", true],
      ]);
    },
    20_000, // a child process, bounded by its own deadline
  );
});
