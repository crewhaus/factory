/**
 * `crewhaus deploy activate|list`, and the protected-environment gate on `deploy canary`.
 * Activation is a receipted command in the harness's own ledger; a refused gate exits 55
 * with a rejected receipt; a canary into a protected environment without a quorum moves
 * nothing and registers nothing.
 */
import { afterAll, describe, expect, test } from "bun:test";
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
import { dirname, join } from "node:path";
import { ensureAccessSetUp } from "@crewhaus/access-control";
import { foldStates, readDeployments, readHarnessIdentity } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { specRevision } from "@crewhaus/ir/policy";
import {
  READY_SPEC,
  readyBuild,
  treeBytes,
} from "../../../packages/control-service/src/test-helpers";
import { beginInstall } from "../../../packages/harness-supervisor/src/artifacts";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import {
  DEPLOY_ACTIVATE_USAGE,
  deployActivate,
  deployGates,
  deployList,
} from "./deploy-activate-cmd";
import { deployRollback, isBuildRollback } from "./deploy-rollback-cmd";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function harness(): { dir: string; env: Record<string, string> } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-activate-")));
  roots.push(root);
  const dir = join(root, "harness");
  put(dir, "crewhaus.yaml", READY_SPEC);
  put(dir, "dist/daemon.ts", "// bundle\n");
  return {
    dir,
    env: {
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
      CREWHAUS_HANGAR_ROOT: join(root, "hangar"),
      CREWHAUS_NO_REGISTRY: "1",
    },
  };
}

/** A build nothing stands in the way of, under a chosen id. */
async function prepare(dir: string, id: string, specText = READY_SPEC) {
  await readyBuild(dir, { dep: id, line: id, specText });
}

function receipts(dir: string): Record<string, unknown>[] {
  const fold = foldStates(commandsLedgerOf(dir));
  return fold.ok ? [...fold.objects.values()].map((o) => o.record as Record<string, unknown>) : [];
}

const DEP_A = "dep_01m76e6f05hp514w9j4v3qymka";
const DEP_B = "dep_01m76e6f05hp514w9j4v3qymkb";

describe("crewhaus deploy activate", () => {
  test("activates the newest prepared build through one receipt naming it", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    await prepare(dir, DEP_B);
    const result = await deployActivate([], { cwd: dir, env });
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toContain(`activated ${DEP_B}`);
    const read = readDeployments(dir);
    expect(read.state === "present" && read.active?.["id"]).toBe(DEP_B);
    const identity = readHarnessIdentity(dir);
    if (identity.state !== "present") throw new Error("no harness.json");
    const [receipt] = receipts(dir);
    expect(receipt?.["kind"]).toBe("deployments.activate");
    expect(receipt?.["state"]).toBe("succeeded");
    expect(receipt?.["target"]).toBe(`${identity.identity.id}/deployment/${DEP_B}`);
    expect(read.state === "present" && read.active?.["cmd"]).toBe(receipt?.["id"]);
  });

  test("says to install its packages when they are not there, or an install was begun and none succeeded", async () => {
    const { dir, env } = harness();
    const pins = { dependencies: { "@crewhaus/demo-package": "1.0.0" } };
    const inPlace = "dist/node_modules/@crewhaus/demo-package/package.json";
    put(dir, "dist/package.json", JSON.stringify(pins));
    const said = async (id: string): Promise<string | undefined> => {
      await prepare(dir, id);
      const { lines } = await deployActivate([], { cwd: dir, env });
      return lines.find((line) => line.includes("bun install"))?.trim();
    };
    expect(await said(DEP_A)).toBe("its packages are not installed: bun install --cwd dist");
    put(dir, inPlace, '{ "version": "1.0.0" }');
    expect(await said(DEP_B)).toBeUndefined();
    expect(await beginInstall(dir, "")).toEqual({ frozen: false });
    // They are there: a person who ran the command is not told that they are not.
    expect(await said("dep_01m76e6f05hp514w9j4v3qymkc")).toBe(
      "the last install in dist/ did not finish, or was another build's. An automatic start runs it again; to do that now: bun install --cwd dist",
    );
  });

  test("a refused gate exits 55 with a rejected receipt, and nothing moves", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    put(
      dir,
      ".crewhaus/environments.json",
      JSON.stringify({ environments: { prod: { requireApproval: true } } }),
    );
    const result = await deployActivate([DEP_A, "--environment", "prod"], { cwd: dir, env });
    expect(result.exitCode).toBe(55);
    expect(result.lines.join("\n")).toContain("protected environment");
    expect(receipts(dir).map((r) => r["state"])).toEqual(["rejected"]);
    const read = readDeployments(dir);
    expect(read.state === "present" && read.active).toBeUndefined();
  });

  test("an activation that names no environment takes the active build's protected one", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    put(
      dir,
      ".crewhaus/environments.json",
      JSON.stringify({ environments: { prod: { requireApproval: true } } }),
    );
    put(
      dir,
      ".crewhaus/approvals/demo__prod.json",
      JSON.stringify([{ approver: "a", ts: "t", specHash: specRevision(READY_SPEC) }]),
    );
    const intoProd = await deployActivate([DEP_A, "--environment", "prod"], { cwd: dir, env });
    expect(intoProd.exitCode).toBe(0);
    await prepare(dir, DEP_B, READY_SPEC.replace("Answer.", "Answer briefly."));
    const unnamed = await deployActivate([DEP_B], { cwd: dir, env });
    expect(unnamed.exitCode).toBe(55);
    expect(unnamed.lines.join("\n")).toContain("protected environment");
    const intoStaging = await deployActivate([DEP_B, "--environment", "staging"], {
      cwd: dir,
      env,
    });
    expect(intoStaging.exitCode).toBe(55);
    const read = readDeployments(dir);
    expect(read.state === "present" && read.active?.["id"]).toBe(DEP_A);
    expect(read.state === "present" && read.active?.["environment"]).toBe("prod");
  });

  test("nothing prepared: says so and writes nothing", async () => {
    const { dir, env } = harness();
    const result = await deployActivate([], { cwd: dir, env });
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(dir, ".crewhaus"))).toBe(false);
  });

  test("an unknown flag is refused", async () => {
    const { dir, env } = harness();
    await expect(deployActivate(["--bogus"], { cwd: dir, env })).rejects.toThrow("unknown flag");
  });
});

/** A build of a crew with no budget: what its owner may accept, and nobody else can show. */
async function unshown(dir: string, id: string) {
  const specText = READY_SPEC.replace("target: channel", "target: crew").replace(
    "budget:\n  usd: 5\n",
    "",
  );
  await readyBuild(dir, { dep: id, line: id, specText, shape: "crew", rehearsal: null });
}

describe("what an activation still needs", () => {
  test("is listed whole, with the command for each, and changes nothing", async () => {
    const { dir, env } = harness();
    await readyBuild(dir, { dep: DEP_A, rehearsal: null });
    rmSync(join(dir, ".env"));
    const before = treeBytes(dir);
    const asked = await deployGates([], { cwd: dir, env });
    expect(asked.exitCode).toBe(1);
    const text = asked.lines.join("\n");
    expect(text).toContain("rehearsal              not done yet");
    expect(text).toContain(`crewhaus rehearse run --deployment ${DEP_A}`);
    expect(text).toContain("connections            failed");
    expect(text).toContain("ANTHROPIC_API_KEY");
    expect(text).toContain("spend                  passed");
    const json = JSON.parse(
      (await deployGates([DEP_A, "--json"], { cwd: dir, env })).lines.join("\n"),
    ) as { deployment: string; gates: { gate: string; result: string }[] };
    expect([json.deployment, json.gates.map((g) => g.result)]).toEqual([
      DEP_A,
      ["passed", "not-run", "failed", "passed", "passed", "passed"],
    ]);
    expect(treeBytes(dir)).toEqual(before);
    // The refused activation says the same.
    const refused = await deployActivate([], { cwd: dir, env });
    expect(refused.exitCode).toBe(55);
    expect(refused.lines.join("\n")).toContain(`crewhaus rehearse run --deployment ${DEP_A}`);
    expect(refused.lines.join("\n")).toContain("connections            failed");
  });

  test("nothing missing answers 0, and a build that is not there is said", async () => {
    const { dir, env } = harness();
    expect((await deployGates([], { cwd: dir, env })).lines[0]).toContain("No build here yet");
    await prepare(dir, DEP_A);
    expect((await deployGates([], { cwd: dir, env })).exitCode).toBe(0);
    const other = await deployGates([DEP_B], { cwd: dir, env });
    expect([other.exitCode, other.lines[0]]).toEqual([
      56,
      `no deployment ${DEP_B} in this harness`,
    ]);
  });

  test("its owner accepts by name what cannot be shown, and the record says so", async () => {
    const { dir, env } = harness();
    await unshown(dir, DEP_A);
    const refused = await deployActivate([], { cwd: dir, env });
    expect(refused.exitCode).toBe(55);
    const said = refused.lines.join("\n");
    expect(said).toContain("Its owner accepts it with --ack rehearsal-unsupported");
    expect(said).toContain("Its owner accepts it with --ack unbounded-spend");
    await expect(deployActivate(["--ack", "anything"], { cwd: dir, env })).rejects.toThrow(
      "--ack is one of",
    );
    const acks = ["--ack", "rehearsal-unsupported", "--ack", "unbounded-spend"];
    // An agent's own command is not its owner's word.
    const tool = await deployActivate(acks, {
      cwd: dir,
      env: { ...env, [AGENT_TOOL_ENV]: "Bash" },
    });
    expect([tool.exitCode, tool.lines[0]]).toEqual([51, expect.stringContaining("a person does")]);
    const answer = await deployActivate(acks, { cwd: dir, env });
    if (answer.exitCode !== 0) throw new Error(answer.lines.join("\n"));
    expect(deployList([], { cwd: dir, env }).lines[1]).toContain("checks acknowledged");
  });

  test("the one command it prints accepts all of it, as it was asked, from any folder", async () => {
    for (const given of [
      [],
      ["--ack", "unbounded-spend"],
      ["--host", "here", "--environment", "staging"],
      ["--host", "service", "--no-autostart"],
    ]) {
      const { dir, env } = harness();
      await unshown(dir, DEP_A);
      const away = { cwd: join(dir, ".."), env };
      const refused = await deployActivate([...given, "--harness", dir], away);
      expect([given, refused.exitCode]).toEqual([given, 55]);
      const printed = refused.lines.filter((l) => l.trim().startsWith("crewhaus deploy activate"));
      expect([given, printed.length]).toEqual([given, 1]);
      const [, , , ...again] = (printed[0] as string).trim().split(" ");
      const answer = await deployActivate(again, away);
      expect([given, answer.exitCode, answer.lines]).toEqual([given, 0, answer.lines]);
      const read = readDeployments(dir);
      const active = read.state === "present" ? read.active : undefined;
      expect([given, active?.["host"], active?.["environment"], active?.["autostart"]]).toEqual([
        given,
        given.includes("--host") ? given[1] : undefined,
        given.includes("--environment") ? "staging" : undefined,
        !(given.includes("here") || given.includes("--no-autostart")),
      ]);
    }
  });

  test("a gate with several problems prints each with its own command", async () => {
    const { dir, env } = harness();
    const specText = READY_SPEC.replace(
      "  instructions: Answer.\n",
      "  instructions: Answer.\n  tools: [workspacePublish]\n",
    ).concat(
      "repositories:\n  web: { host: github, repo: acme/web }\n  api: { host: github, repo: acme/api }\n",
    );
    await readyBuild(dir, { dep: DEP_A, specText });
    const { lines } = await deployGates([], { cwd: dir, env });
    for (const name of ["web", "api"]) {
      const at = lines.indexOf(`      The repository ${name} is not connected.`);
      expect([name, at > -1, lines[at + 1]?.trim()]).toEqual([name, true, "crewhaus repo list"]);
    }
  });

  test("someone Home knows who is not the owner accepts nothing", async () => {
    const { dir, env } = harness();
    await unshown(dir, DEP_A);
    // Home has an owner, and it is not the person at this terminal.
    const owned = await ensureAccessSetUp(env["CREWHAUS_HANGAR_ROOT"] as string, {
      localActor: "local:someone@elsewhere",
    });
    if (!owned.ok) throw new Error(owned.reason);
    const acks = ["--ack", "rehearsal-unsupported", "--ack", "unbounded-spend"];
    const answer = await deployActivate(acks, { cwd: dir, env });
    expect(answer.exitCode).not.toBe(0);
    const read = readDeployments(dir);
    expect(read.state === "present" && read.active).toBeUndefined();
  });
});

describe("where a person runs it", () => {
  test("here stays stopped after a restart; as a service it starts again, once that is installed", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    const here = await deployActivate(["--host", "here"], { cwd: dir, env });
    expect(here.lines[0]).toContain("it stays stopped after a restart until you start it");
    await prepare(dir, DEP_B);
    const service = await deployActivate(["--host", "service"], { cwd: dir, env });
    expect(service.lines.join("\n")).toContain(
      "this needs Home's service. If it is not installed yet: crewhaus hangar install",
    );
    expect(DEPLOY_ACTIVATE_USAGE.join("\n")).toContain("--host server");
    const read = readDeployments(dir);
    const rows = read.state === "present" ? read.records : [];
    expect(rows.map((r) => [r["host"], r["autostart"]])).toEqual([
      ["here", false],
      ["service", true],
    ]);
  });

  test("on a server is explained, and does nothing", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    const before = treeBytes(dir);
    const answer = await deployActivate(["--host", "server"], { cwd: dir, env });
    expect([answer.exitCode, answer.lines[0]]).toEqual([
      54,
      expect.stringContaining("always-on Linux or macOS computer"),
    ]);
    expect(treeBytes(dir)).toEqual(before);
    await expect(deployActivate(["--host", "moon"], { cwd: dir, env })).rejects.toThrow(
      "here, service or server",
    );
  });
});

describe("crewhaus deploy rollback --to", () => {
  test("runs the build before under one receipt, and says when the saved spec is another", async () => {
    const { dir, env } = harness();
    await prepare(dir, DEP_A);
    expect((await deployActivate([], { cwd: dir, env })).exitCode).toBe(0);
    await prepare(dir, DEP_B, READY_SPEC.replace("Answer.", "Answer briefly."));
    expect((await deployActivate([], { cwd: dir, env })).exitCode).toBe(0);
    const answer = await deployRollback(["--to", "previous"], { cwd: dir, env });
    if (answer.exitCode !== 0) throw new Error(answer.lines.join("\n"));
    expect(answer.lines[0]).toContain(`runs the build of ${DEP_A} again`);
    expect(answer.lines.join("\n")).toContain("crewhaus.yaml is not the spec of this build");
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe(`// ${DEP_A}\n`);
    const identity = readHarnessIdentity(dir);
    const last = receipts(dir).at(-1);
    expect(last).toMatchObject({
      kind: "deployments.rollback",
      state: "succeeded",
      target: `home/harness/${identity.state === "present" ? identity.identity.id : ""}`,
    });
    const [active] = deployList([], { cwd: dir, env }).lines.slice(1);
    expect(active).toContain(`restores ${DEP_A}`);
    // Nothing whole to go back to: refused under its receipt too, and nothing moves.
    rmSync(join(dir, ".crewhaus/run/artifacts"), { recursive: true });
    const refused = await deployRollback(["--to", DEP_B], { cwd: dir, env });
    expect([refused.exitCode, refused.lines[0]]).toEqual([
      55,
      "not rolled back: This build isn't kept any more. Build it again.",
    ]);
  });

  test("is not the registry's rollback, and the two are never mixed", async () => {
    expect(isBuildRollback(["--to", "previous"])).toBe(true);
    expect(isBuildRollback(["--to=previous"])).toBe(true);
    expect(isBuildRollback(["demo", "prod", "v1"])).toBe(false);
    const { dir, env } = harness();
    const at = { cwd: dir, env };
    await expect(deployRollback(["demo", "prod", "v1", "--to", "previous"], at)).rejects.toThrow(
      "Give one or the other",
    );
    await expect(deployRollback(["--to", "last-week"], at)).rejects.toThrow("--to is previous");
  });
});

describe("crewhaus deploy list", () => {
  test("lists newest first, as text and as JSON, and writes nothing", async () => {
    const { dir, env } = harness();
    expect(deployList([], { cwd: dir, env }).lines[0]).toContain("No deployments here yet");
    await prepare(dir, DEP_A);
    await prepare(dir, DEP_B);
    const text = deployList([], { cwd: dir, env });
    expect(text.lines[1]).toContain(DEP_B);
    expect(text.lines[2]).toContain(DEP_A);
    const json = JSON.parse(deployList(["--json"], { cwd: dir, env }).lines.join("\n")) as {
      records: Array<{ id: string }>;
    };
    expect(json.records.map((r) => r.id)).toEqual([DEP_B, DEP_A]);
    expect(existsSync(join(dir, ".crewhaus", "run", "control", "harness.json"))).toBe(false);
  });
});

describe("crewhaus deploy canary into a protected environment", () => {
  test("refuses before anything is registered", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-canary-gate-")));
    roots.push(root);
    put(
      root,
      "spec.yaml",
      "name: canary-demo\ntarget: cli\nagent:\n  model: anthropic/claude-sonnet-4\n  instructions: hi\n",
    );
    put(
      root,
      ".crewhaus/environments.json",
      JSON.stringify({ environments: { prod: { requireApproval: true } } }),
    );
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        CLI_PATH,
        "deploy",
        "canary",
        "spec.yaml",
        "v2",
        "--from",
        "v1",
        "--dataset",
        "missing.jsonl",
        "--graders",
        "missing.yaml",
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
          CREWHAUS_NO_REGISTRY: "1",
        },
      },
    );
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(await proc.exited).not.toBe(0);
    expect(`${out}${err}`).toContain('to protected env "prod" is blocked');
    expect(existsSync(join(root, ".crewhaus", "specs"))).toBe(false);
  }, 60_000);
});
