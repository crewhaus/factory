/**
 * Unit tests for the `crewhaus harness` verb family (Hangar M1).
 *
 * Every test runs against a temp registry root injected through the module's
 * `env` option (the registry reads CREWHAUS_REGISTRY_ROOT /
 * CREWHAUS_WATCHME_ROOT / CREWHAUS_NO_REGISTRY from the INJECTED env
 * exclusively), so nothing here can touch the real `~/.crewhaus`. No
 * subprocesses, no network; the preflight verb runs against the same
 * injected env so its credential checks are deterministic.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RunIndexEntry,
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendRunIndex,
  baselineKeyFor,
  lineageOfEntry,
} from "@crewhaus/eval-report";
import { type HarnessCommandResult, readEvalHealth, runHarnessCommand } from "./harness-cmd";

let root: string;
let regRoot: string;
let watchmeRoot: string;
let env: Record<string, string | undefined>;

const FIXED_NOW = Date.parse("2026-08-01T00:00:00.000Z");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crewhaus-harness-cmd-"));
  regRoot = join(root, "registry-root");
  watchmeRoot = join(root, "watchme-root");
  env = { CREWHAUS_REGISTRY_ROOT: regRoot, CREWHAUS_WATCHME_ROOT: watchmeRoot };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(argv: readonly string[]): Promise<HarnessCommandResult> {
  return runHarnessCommand(argv, { env, now: () => FIXED_NOW });
}

/** Seed a harness dir carrying a parseable cli spec. */
function seedHarness(rel: string, name = "alpha", model = "claude-sonnet-4-6"): string {
  const dir = join(root, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    `name: ${name}\ntarget: cli\nagent:\n  model: ${model}\n  instructions: help\n`,
  );
  return dir;
}

/** The registered entry's id, fished out of `list --json`. */
async function idOf(dir: string): Promise<string> {
  const out = await run(["list", "--json"]);
  const rows = JSON.parse(out.lines.join("\n")) as Array<{ id: string; dir: string }>;
  const row = rows.find((r) => r.dir === dir);
  if (row === undefined) throw new Error(`no registry row for ${dir}`);
  return row.id;
}

describe("harness dispatch + help", () => {
  test("no verb / --help print usage, exit 0", async () => {
    for (const argv of [[], ["--help"], ["-h"]]) {
      const out = await run(argv);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toBe("usage:");
      expect(out.lines.join("\n")).toContain("harness preflight");
    }
  });

  test("unknown verb throws with the verb list", () => {
    expect(run(["bogus"])).rejects.toThrow(/unknown harness verb "bogus".*list \| show \| add/);
  });

  test("unknown flag and missing positional throw", async () => {
    expect(run(["list", "--nope"])).rejects.toThrow(/unknown flag "--nope"/);
    expect(run(["show"])).rejects.toThrow(/a <dir\|hrn_id> argument is required/);
  });
});

describe("harness add / list / remove", () => {
  test("add registers with origin manual and list joins the spec header", async () => {
    const dir = seedHarness("alpha");
    const added = await run(["add", dir]);
    expect(added.exitCode).toBe(0);
    expect(added.lines.join("\n")).toMatch(/registered alpha \(hrn_[0-9a-f]{16}\) at /);

    const list = await run(["list"]);
    const text = list.lines.join("\n");
    expect(text).toContain("1 registered harness(es)");
    expect(text).toContain(`• alpha  (${dir})`);
    expect(text).toContain("shape=cli model=claude-sonnet-4-6");
    expect(text).toContain("origin=manual/harness add");

    const json = JSON.parse((await run(["list", "--json"])).lines.join("\n")) as Array<{
      specName: string;
      origin: string;
      header: { model?: string } | null;
    }>;
    expect(json).toHaveLength(1);
    expect(json[0]?.specName).toBe("alpha");
    expect(json[0]?.origin).toBe("manual");
    expect(json[0]?.header?.model).toBe("claude-sonnet-4-6");
  });

  test("re-adding refreshes instead of duplicating", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    const again = await run(["add", dir]);
    expect(again.lines.join("\n")).toMatch(/^refreshed alpha /);
    const json = JSON.parse((await run(["list", "--json"])).lines.join("\n")) as unknown[];
    expect(json).toHaveLength(1);
  });

  test("add without a readable spec warns but registers (warn-not-fail)", async () => {
    const dir = join(root, "specless");
    mkdirSync(dir, { recursive: true });
    const out = await run(["add", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toContain("⚠ no readable crewhaus.yaml");
    expect(out.lines.join("\n")).toMatch(/registered specless \(hrn_/);
  });

  test("add refuses a non-directory", () => {
    expect(run(["add", join(root, "nope")])).rejects.toThrow(/no directory at /);
  });

  test("empty list points at add/scan", async () => {
    const out = await run(["list"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toContain("no harnesses registered");
    expect(out.lines[0]).toContain("harness scan --root");
  });

  test("remove by id drops the row only and says so; unknown key throws", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    const id = await idOf(dir);
    const out = await run(["remove", id]);
    expect(out.lines[0]).toContain("removed alpha");
    expect(out.lines[0]).toContain("the directory itself is untouched");
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
    expect((await run(["list"])).lines[0]).toContain("no harnesses registered");
    expect(run(["remove", id])).rejects.toThrow(/no registered harness matches/);
  });

  test("a vanished dir renders the missing note, never auto-prunes", async () => {
    const dir = seedHarness("gone", "gone");
    await run(["add", dir]);
    rmSync(dir, { recursive: true, force: true });
    const text = (await run(["list"])).lines.join("\n");
    expect(text).toContain("• gone");
    expect(text).toMatch(/⚠ missing since .* — relocate or remove/);
  });
});

describe("harness show", () => {
  test("renders entry + inventory + health for a live harness", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    const out = await run(["show", dir]);
    const text = out.lines.join("\n");
    expect(out.exitCode).toBe(0);
    expect(text).toContain(`• alpha  (${dir})`);
    expect(text).toContain("registry=unregistered  pins: no pins");
    expect(text).toContain("last eval: none recorded");
    expect(text).toContain("sessions=0  feedback=0");
    expect(text).toContain("health ✓: unregistered  eval:ok");
    expect(text).toContain("eval: no runs recorded");

    const json = JSON.parse((await run(["show", dir, "--json"])).lines.join("\n")) as {
      entry: { specName: string };
      inventory: { specName: string } | null;
      health: { evalHealthy: boolean } | null;
    };
    expect(json.entry.specName).toBe("alpha");
    expect(json.inventory?.specName).toBe("alpha");
    expect(json.health?.evalHealthy).toBe(true);
  });

  test("names the env files the harness reads, shared ones with their resolved path", async () => {
    const dir = seedHarness("fleet/member", "member");
    writeFileSync(join(root, "fleet", ".env"), "SHARED=1\n");
    writeFileSync(join(dir, ".env"), "LOCAL=1\n");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../.env"] } }),
    );
    await run(["add", dir]);
    const text = (await run(["show", dir])).lines.join("\n");
    expect(text).toContain("env files (lowest precedence first");
    expect(text).toContain(`../.env → ${join(root, "fleet", ".env")}  [shared]`);
    // The file list, never a value.
    expect(text).not.toContain("SHARED=1");

    const json = JSON.parse((await run(["show", dir, "--json"])).lines.join("\n")) as {
      envFiles: Array<{ declaredAs: string; scope: string }>;
    };
    expect(json.envFiles.map((r) => r.declaredAs)).toEqual(["../.env", ".env"]);
  });

  test("an env file that can't be read: show and preflight say so, and what it leaves out", async () => {
    const dir = seedHarness("unread", "unread");
    mkdirSync(join(dir, ".env"));
    await run(["add", dir]);
    const before = process.env["NODE_OPTIONS"];
    process.env["NODE_OPTIONS"] = "--max-old-space-size=4096";
    env["NODE_OPTIONS"] = "--max-old-space-size=4096";
    try {
      const shown = (await run(["show", dir])).lines.join("\n");
      expect(shown).toContain(".env  [NOT READ: only a regular, readable file of at most 1 MiB");
      for (const text of [shown, (await run(["preflight", dir])).lines.join("\n")]) {
        expect(text).toMatch(/left out of a supervised start: .*NODE_OPTIONS.*can't be read/);
        expect(text).not.toContain("taken only from the manager's own environment");
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "NODE_OPTIONS");
      else process.env["NODE_OPTIONS"] = before;
    }
  });

  test("one in the directory crewhaus runs from counts the same, in the text and in --json", async () => {
    const dir = seedHarness("fine", "fine");
    await run(["add", dir]);
    const from = join(root, "manager");
    mkdirSync(join(from, ".env"), { recursive: true });
    const before = { cwd: process.cwd(), options: process.env["NODE_OPTIONS"] };
    process.env["NODE_OPTIONS"] = "--max-old-space-size=4096";
    env["NODE_OPTIONS"] = "--max-old-space-size=4096";
    process.chdir(from);
    try {
      for (const verb of ["show", "preflight"]) {
        const text = (await run([verb, dir])).lines.join("\n");
        expect(text).toMatch(/left out of a supervised start: .*NODE_OPTIONS.*can't be read/);
        const json = JSON.parse((await run([verb, dir, "--json"])).lines.join("\n"));
        expect(json.loaderFileUnread).toBe(true);
        expect(json.droppedEnv).toContain("NODE_OPTIONS");
      }
      process.chdir(before.cwd);
      const json = JSON.parse((await run(["show", dir, "--json"])).lines.join("\n"));
      expect(json.loaderFileUnread).toBe(false);
    } finally {
      process.chdir(before.cwd);
      if (before.options === undefined) Reflect.deleteProperty(process.env, "NODE_OPTIONS");
      else process.env["NODE_OPTIONS"] = before.options;
    }
  });

  test("names the operator hooks a supervised start will run", async () => {
    const dir = seedHarness("alpha");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { preSpawn: "./prep.sh" } } }),
    );
    await run(["add", dir]);
    const text = (await run(["show", dir])).lines.join("\n");
    expect(text).toContain("hook preSpawn: `./prep.sh` · never run");

    const json = JSON.parse((await run(["show", dir, "--json"])).lines.join("\n")) as {
      hooks: Array<{ name: string; declaredAs: string }>;
    };
    expect(json.hooks).toEqual([{ name: "preSpawn", declaredAs: "./prep.sh" }]);
  });

  test("a harness with no env files grows no env section", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    expect((await run(["show", dir])).lines.join("\n")).not.toContain("env files (");
  });

  test("a missing-dir entry shows without inventory/health", async () => {
    const dir = seedHarness("gone", "gone");
    await run(["add", dir]);
    rmSync(dir, { recursive: true, force: true });
    const text = (await run(["show", dir])).lines.join("\n");
    expect(text).toContain("relocate or remove");
    expect(text).not.toContain("last eval:");
  });
});

describe("harness relocate", () => {
  test("points the same id at the new dir", async () => {
    const dirA = seedHarness("alpha");
    await run(["add", dirA]);
    const id = await idOf(dirA);
    const dirB = seedHarness("moved/alpha");
    const out = await run(["relocate", id, dirB]);
    expect(out.lines[0]).toBe(`relocated alpha (${id}): ${dirA} → ${dirB}`);
    expect(await idOf(dirB)).toBe(id);
  });

  test("refuses a dir already registered to another entry", async () => {
    const dirA = seedHarness("alpha");
    const dirB = seedHarness("beta", "beta");
    await run(["add", dirA]);
    await run(["add", dirB]);
    const id = await idOf(dirA);
    expect(run(["relocate", id, dirB])).rejects.toThrow(/already registered/);
  });

  test("refuses a nonexistent target dir", async () => {
    const dirA = seedHarness("alpha");
    await run(["add", dirA]);
    const id = await idOf(dirA);
    expect(run(["relocate", id, join(root, "void")])).rejects.toThrow(/no directory at /);
  });
});

describe("harness group member ordering", () => {
  test("--member-order declares a boot position, and --list prints the walk", async () => {
    const chief = seedHarness("chief", "chief");
    const secretary = seedHarness("secretary", "secretary");
    await run(["add", chief]);
    await run(["add", secretary]);
    await run(["group", "crew", "--add", chief, "--member-order", "2"]);
    await run(["group", "crew", "--add", secretary, "--member-order", "1"]);

    const listed = (await run(["group", "crew", "--list"])).lines.join("\n");
    expect(listed).toContain("boots in this order (stop reverses it)");
    expect(listed.indexOf("secretary")).toBeLessThan(listed.indexOf("chief"));
    expect(listed).toContain("order 1");
  });

  test("--add on an existing member CHANGES its order — no second verb to learn", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    await run(["group", "crew", "--add", dir, "--member-order", "5"]);
    const out = await run(["group", "crew", "--add", dir, "--member-order", "1"]);
    expect(out.lines.join("\n")).toContain("boots at position 1");
    expect((await run(["group", "crew", "--list"])).lines.join("\n")).toContain("order 1");
  });

  test("removing a member drops its order, so a re-add does not resurrect it", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    await run(["group", "crew", "--add", dir, "--member-order", "3"]);
    await run(["group", "crew", "--remove", dir]);
    await run(["group", "crew", "--add", dir]);
    expect((await run(["group", "crew", "--list"])).lines.join("\n")).toContain(
      "no declared order",
    );
  });

  test("--member-order needs --add, and rejects a non-positive value", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    await expect(run(["group", "crew", "--member-order", "1"])).rejects.toThrow(
      /needs --add <dir\|id>/,
    );
    await expect(run(["group", "crew", "--add", dir, "--member-order", "0"])).rejects.toThrow(
      /must be a positive integer/,
    );
    await expect(run(["group", "crew", "--add", dir, "--member-order", "2x"])).rejects.toThrow(
      /must be a positive integer/,
    );
  });

  test("an empty group says so rather than printing an empty list", async () => {
    expect((await run(["group", "crew", "--list"])).lines.join("\n")).toContain(
      "group crew has no members",
    );
  });
});

describe("harness group / tag / pin", () => {
  test("bare group creates; membership add/remove; list --group filters", async () => {
    const dirA = seedHarness("alpha");
    const dirB = seedHarness("beta", "beta");
    await run(["add", dirA]);
    await run(["add", dirB]);

    const created = await run(["group", "blue", "--color", "#00f"]);
    expect(created.lines[0]).toBe("group blue created (order 1, color #00f)");

    await run(["group", "blue", "--add", dirA]);
    const scoped = (await run(["list", "--group", "blue"])).lines.join("\n");
    expect(scoped).toContain("• alpha");
    expect(scoped).not.toContain("• beta");
    expect(scoped).toContain("groups: blue");

    const removed = await run(["group", "blue", "--remove", dirA]);
    expect(removed.lines.join("\n")).toContain("removed alpha");
    expect((await run(["list", "--group", "blue"])).lines[0]).toContain(
      'no harnesses registered in group "blue"',
    );
  });

  test("--add and --remove together are refused; --order reorders", async () => {
    expect(run(["group", "g", "--add", "x", "--remove", "y"])).rejects.toThrow(
      /--add and --remove are mutually exclusive/,
    );
    await run(["group", "blue"]);
    await run(["group", "green"]);
    const moved = await run(["group", "green", "--order", "1"]);
    expect(moved.lines.join("\n")).toContain("group green moved to position 1");
    expect(run(["group", "blue", "--order", "zero"])).rejects.toThrow(/positive integer/);
  });

  test("tag add/remove round-trips and requires exactly one direction", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    expect(run(["tag", dir])).rejects.toThrow(/exactly one of --add/);
    await run(["tag", dir, "--add", "prod"]);
    expect((await run(["list"])).lines.join("\n")).toContain("tags: prod");
    const dup = await run(["tag", dir, "--add", "prod"]);
    expect(dup.lines[0]).toContain("already carries tag prod");
    await run(["tag", dir, "--remove", "prod"]);
    expect((await run(["list"])).lines.join("\n")).not.toContain("tags: prod");
  });

  test("pin / pin --off toggle the flag", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    await run(["pin", dir]);
    expect((await run(["list"])).lines.join("\n")).toContain("pinned");
    await run(["pin", dir, "--off"]);
    expect((await run(["list"])).lines.join("\n")).not.toContain("pinned");
  });
});

describe("harness scan", () => {
  test("--root discovers + upserts (origin scan), remembers the root, counts", async () => {
    seedHarness("fleet/a");
    seedHarness("fleet/nested/b", "beta");
    const scanRoot = join(root, "fleet");

    const first = await run(["scan", "--root", scanRoot]);
    expect(first.lines.join("\n")).toContain("scan: 2 added, 0 refreshed, 0 missing (1 root(s))");
    const json = JSON.parse((await run(["list", "--json"])).lines.join("\n")) as Array<{
      origin: string;
      originDetail: string;
    }>;
    expect(json).toHaveLength(2);
    expect(json.every((e) => e.origin === "scan" && e.originDetail === scanRoot)).toBe(true);

    // The root was remembered as a scan root: a bare re-scan covers it.
    const second = await run(["scan"]);
    expect(second.lines.join("\n")).toContain("scan: 0 added, 2 refreshed, 0 missing");

    // A vanished registered dir counts as missing (stamped, never pruned).
    rmSync(join(scanRoot, "nested"), { recursive: true, force: true });
    const third = await run(["scan"]);
    expect(third.lines.join("\n")).toContain("scan: 0 added, 1 refreshed, 1 missing");
  });

  test("bare scan with no configured roots is loud", () => {
    expect(run(["scan"])).rejects.toThrow(/no scan roots configured — pass --root/);
  });
});

describe("harness preflight", () => {
  test("missing provider credentials block: ✗ rendering + exit 1", async () => {
    const dir = seedHarness("alpha");
    await run(["add", dir]);
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(1);
    const text = out.lines.join("\n");
    expect(text).toContain(`preflight alpha (${dir}):`);
    expect(text).toContain("✓ crewhaus.yaml parses cleanly");
    expect(text).toMatch(/✗ will not boot: no Anthropic credentials/);
    expect(text).toContain("fix: set ANTHROPIC_AUTH_TOKEN");
    expect(text).toMatch(/\d+ check\(s\), 1 blocking — fix the ✗ items/);
  });

  test("satisfied credentials pass: exit 0 + json shape", async () => {
    const dir = seedHarness("alpha");
    env["ANTHROPIC_API_KEY"] = "unit-test-credential";
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("no blocking findings");

    const json = JSON.parse((await run(["preflight", dir, "--json"])).lines.join("\n")) as {
      ok: boolean;
      blocking: unknown[];
    };
    expect(json.ok).toBe(true);
    expect(json.blocking).toHaveLength(0);
  });

  test("checks the MERGED spawn env: a credential in the harness .env satisfies it", async () => {
    // The verb used to check `process.env` alone, so a key the daemon reads
    // from `.env` was reported as missing — preflight disagreeing with the
    // spawn, in the direction that cries wolf.
    const dir = seedHarness("alpha");
    writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=from-env-file\n");
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("harness env file .env");
  });

  test("a shared fleet env file satisfies credentials and is named in the report", async () => {
    const dir = seedHarness("fleet/member", "member");
    writeFileSync(join(root, "fleet", ".env"), "ANTHROPIC_API_KEY=fleet-key\n");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../.env"] } }),
    );
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain('shared env file "../.env"');
  });

  test("a declared-but-absent shared env file warns without blocking the spawn", async () => {
    const dir = seedHarness("fleet/member", "member");
    env["ANTHROPIC_API_KEY"] = "unit-test-credential";
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../.env"] } }),
    );
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toMatch(/⚠ shared env file "\.\.\/\.env" is declared/);
  });

  test("discloses the operator hooks the spawn will run", async () => {
    const dir = seedHarness("alpha");
    env["ANTHROPIC_API_KEY"] = "unit-test-credential";
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { preSpawn: ["bun", "run", "prep.ts"] } } }),
    );
    const out = await run(["preflight", dir]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("preSpawn hook will run: `bun run prep.ts`");
  });

  test("an unregistered key that is not a directory throws", () => {
    expect(run(["preflight", "hrn_0000000000000000"])).rejects.toThrow(
      /no registered harness \(or directory\) matches/,
    );
  });
});

describe("CREWHAUS_NO_REGISTRY", () => {
  test("mutating verbs say writes are disabled and persist nothing", async () => {
    const dir = seedHarness("alpha");
    env["CREWHAUS_NO_REGISTRY"] = "1";
    const out = await run(["add", dir]);
    expect(out.lines.join("\n")).toContain("CREWHAUS_NO_REGISTRY is set");
    expect(existsSync(join(regRoot, "harnesses.json"))).toBe(false);
    expect((await run(["list"])).lines[0]).toContain("no harnesses registered");
  });
});

describe("harness capabilities", () => {
  /** A managed harness declaring watchme and curation, with a bundle stamped `compiledWith`. */
  function seedManaged(compiledWith: string | undefined): string {
    const dir = join(root, "steward");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      [
        "name: support-steward",
        "target: managed",
        "agent: {model: claude-opus-4-7, instructions: Serve tenants.}",
        "tenants:",
        "  - {id: acme, budget: {maxInputTokens: 100000, maxOutputTokens: 20000}}",
        "watchme: {enabled: true}",
        "compaction: {curate: true}",
        "",
      ].join("\n"),
    );
    if (compiledWith !== undefined) {
      writeFileSync(join(dir, "dist", "daemon.ts"), "// compiled\n");
      writeFileSync(
        join(dir, "dist", "package.json"),
        JSON.stringify({
          name: "crewhaus-compiled-bundle",
          version: "0.0.0",
          crewhaus: { specHash: "0".repeat(64), compiledWith },
        }),
      );
    }
    return dir;
  }

  test("--json prints what each declared setting does, and writes nothing", async () => {
    const dir = seedManaged("0.9.0");
    const out = await run(["capabilities", dir, "--json"]);
    expect(out.exitCode).toBe(0);
    const support = JSON.parse(out.lines.join("\n"));
    expect(support.schema).toBe(1);
    expect(support.shape).toBe("managed");
    expect(support.basis).toBe("manifest");
    expect(support.compiledWith).toBe("0.9.0");
    const byFeature = Object.fromEntries(
      (support.features as Array<{ feature: string; status: string }>).map((f) => [
        f.feature,
        f.status,
      ]),
    );
    expect(byFeature["watchme"]).toBe("unwired");
    expect(byFeature["compaction.curate"]).toBe("wired");
    expect(existsSync(regRoot)).toBe(false);
  });

  test("the text answer says what takes effect, what is not used and why, and what needs a recompile", async () => {
    const out = await run(["capabilities", seedManaged("0.9.0")]);
    expect(out.lines[0]).toBe("support-steward (managed) · built with crewhaus 0.9.0");
    expect(out.lines.find((l) => l.startsWith("  Takes effect:"))).toContain("compaction.curate");
    const unused = out.lines.find((l) => l.startsWith("  Not used here:"));
    expect(unused).toContain("watchme — ");
    expect(unused).toContain("managed");
    expect(out.lines.at(-1)).toBe("  Recompile for:  —");
  });

  test("a build from before the manifest reads unknown, and names crewhaus compile", async () => {
    const old = await run(["capabilities", seedManaged("0.8.4")]);
    expect(old.lines).toEqual([
      "support-steward (managed) · built with crewhaus 0.8.4",
      "  Built with CrewHaus 0.8.4. Recompile to check which settings take effect.",
      "  run: crewhaus compile",
    ]);
  });

  test("a build by a newer CrewHaus reads unknown, and names no command to run", async () => {
    const newer = await run(["capabilities", seedManaged("0.10.0")]);
    expect(newer.lines).toEqual([
      "support-steward (managed) · built with crewhaus 0.10.0",
      "  Built with a newer CrewHaus (0.10.0) than this one (0.9.0). Update this CrewHaus to check which settings take effect.",
    ]);
  });

  test("--shape lists every setting's cell for a shape, without a harness", async () => {
    const out = await run(["capabilities", "--shape", "managed"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toContain("managed harnesses");
    expect(out.lines.find((l) => l.trimStart().startsWith("watchme"))).toContain("unwired");
    const json = JSON.parse(
      (await run(["capabilities", "--shape", "cli", "--json"])).lines.join("\n"),
    );
    expect(json.shape).toBe("cli");
    expect(
      (json.features as Array<{ feature: string; status: string }>).find(
        (f) => f.feature === "compaction.curate",
      )?.status,
    ).toBe("wired");
  });

  test("an unknown shape exits 2, naming the shapes", async () => {
    const out = await run(["capabilities", "--shape", "spaceship"]);
    expect(out.exitCode).toBe(2);
    expect(out.lines[0]).toContain('unknown shape "spaceship"');
    expect(out.lines[0]).toContain("managed");
  });

  test("a directory with no spec is refused", async () => {
    await expect(run(["capabilities", join(root, "nowhere")])).rejects.toThrow("no crewhaus.yaml");
  });
});

describe("eval health with no live pin", () => {
  const row = (runId: string, passRate: number, more: Partial<RunIndexEntry> = {}) =>
    ({
      runId,
      specName: "shop",
      specHash: "h",
      datasetName: "smoke",
      datasetHash: "d",
      passRate,
      meanScore: passRate,
      sampleCount: 2,
      ts: `2026-11-0${runId.length}T00:00:00.000Z`,
      outDir: `/abs/${runId}`,
      ...more,
    }) satisfies RunIndexEntry;

  test("a lineage is measured against what an agent's tool cleared, on its own arm", () => {
    for (const arm of [{}, { armId: "fast", routing: "candidate:$fast" as const }]) {
      const evals = join(root, `evals-${Object.keys(arm).length}`);
      const first = row("r1", 1, arm);
      appendRunIndex(first, evals);
      appendRunIndex(row("r22", 0, arm), evals);
      expect(readEvalHealth(evals, "shop")).toEqual({
        healthy: true,
        note: "2 run(s), no baseline pinned",
      });
      const ts = "2026-11-05T00:00:00.000Z";
      const move = appendBaselineMove(evals, {
        v: 1,
        ts,
        lineage: baselineKeyFor(lineageOfEntry(first)),
        from: "r1",
        to: null,
        reason: "reset",
        cmd: "EvalBaselinePin",
      });
      if (!move.ok) throw new Error(move.reason);
      appendBaselineMoveOutcome(evals, { move: move.digest, landed: true, ts });
      const name = "armId" in arm ? "smoke#fast" : "smoke";
      expect(readEvalHealth(evals, "shop")).toEqual({
        healthy: false,
        note: `below baseline: ${name} 0% < baseline 100%`,
      });
      // What it is held to cannot be told: said, and never shown as healthy.
      writeFileSync(join(evals, "baseline-moves.jsonl"), "{ not json\n");
      expect(readEvalHealth(evals, "shop")).toEqual({
        healthy: false,
        note: `cannot tell what ${name} is held to (baseline-moves.jsonl could not be read whole)`,
        state: "not_measured",
      });
    }
  });
});
