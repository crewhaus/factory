/**
 * What the five gates are judged by, from a harness's own files and Home's records, and what
 * an activation does with their answers.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGREEMENT_APPROVAL_KIND, mintId } from "@crewhaus/control-contract";
import {
  type AgreementApprovalRow,
  append,
  appendConnection,
  casAppend,
  decisionsLedger,
  deploymentsLedger,
  readDeployments,
  standingRulesLedger,
  writeConnectionBindings,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { specRevision } from "@crewhaus/ir/policy";
import { loadSettingsRules } from "@crewhaus/permission-engine";
import { agreementRows, approvalSnapshotText } from "./agreement-view";
import { AREA_RUNTIMES, activationGates } from "./areas";
import {
  type ActivationRequest,
  activateDeployment,
  activationGateLines,
  gatesOf,
} from "./deployments";
import {
  READY_SPEC,
  type ReadyBuild,
  plantRehearsal,
  readyBuild,
  removeTempDirs,
  tempDir,
  treeBytes,
} from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = `local:#${"a".repeat(64)}`;
const CMD = "cmd_01aaaaaaaaaaaaaaaaaaaaaaaa";
const HRN = "hrn_0123456789abcdef";
const gates = activationGates(AREA_RUNTIMES);

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

type Over = Partial<ActivationRequest>;
/** What each gate that is not passed says of a build, by its name. */
async function missing(dir: string, dep: string, over: Over = {}): Promise<Record<string, string>> {
  const asked = await activationGateLines({
    harnessDir: dir,
    dep,
    actor: ACTOR,
    hangarRoot: join(dir, "..", "no-home"),
    ...over,
    gates,
  } as never);
  if (!asked.ok) throw new Error(asked.message);
  return Object.fromEntries(
    asked.lines.filter((l) => l.result !== "passed").map((l) => [l.gate, `${l.result}:${l.code}`]),
  );
}
const activate = (dir: string, build: ReadyBuild, over: Over = {}) =>
  activateDeployment({
    harnessDir: dir,
    dep: build.dep,
    actor: ACTOR,
    cmd: CMD,
    gates,
    hangarRoot: join(dir, "..", "no-home"),
    ...over,
  });
const activeOf = (dir: string) => {
  const read = readDeployments(dir);
  return read.state === "present" ? read.active : undefined;
};
const withTools = (tools: string, more = "") =>
  READY_SPEC.replace("  instructions: Answer.\n", `  instructions: Answer.\n  tools: ${tools}\n`) +
  more;

describe("an activation and its gates", () => {
  test("a build with all of its evidence runs, and its record says how each gate stood", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir);
    const answer = await activate(dir, build);
    if (!answer.ok) throw new Error(answer.message);
    expect(gatesOf(answer.record)).toBe("passed");
    expect(answer.record["gateResults"]).toEqual(
      ["protected-environment", "rehearsal", "connections", "authority", "decisions", "spend"].map(
        (gate) => ({ gate, result: "passed" }),
      ),
    );
    expect(answer.record["kept"]).toBe(true);
  });

  test("a refusal names every gate that is not passed, and the first gives the message", async () => {
    const dir = tempDir();
    const text =
      "name: demo\ntarget: channel\nagent:\n  model: claude-sonnet-4-6\n  instructions: x\n";
    const build = await readyBuild(dir, { specText: text, rehearsal: null });
    rmSync(join(dir, ".env"));
    put(dir, ".crewhaus/settings.json", "not json");
    put(dir, ".crewhaus/run/control/approvers.json", "not json");
    const before = treeBytes(dir);
    const answer = await activate(dir, build, { actorIsOwner: true });
    if (answer.ok) throw new Error("activated");
    expect(answer.code).toBe("conflict");
    expect(answer.message).toBe("This build was not rehearsed.");
    expect(answer.verb).toBe(`crewhaus rehearse run --deployment ${build.dep}`);
    expect((answer.gates ?? []).map((l) => [l.gate, l.result, l.code])).toEqual([
      ["protected-environment", "passed", undefined],
      ["rehearsal", "not-run", "missing"],
      ["connections", "failed", "model-key-missing"],
      ["authority", "failed", "settings-unreadable"],
      ["decisions", "failed", "approvers-unreadable"],
      ["spend", "needs-owner", "unbounded-spend"],
    ]);
    // Nothing moved: only the harness's own key was made.
    const after = treeBytes(dir);
    for (const [path, text] of before) expect([path, after.get(path)]).toEqual([path, text]);
    expect(activeOf(dir)).toBeUndefined();
  });

  test("a rehearsal passes exactly the build it ran", async () => {
    const dir = tempDir();
    const first = await readyBuild(dir, { line: "first" });
    const second = await readyBuild(dir, { line: "second", rehearsal: null });
    expect(await missing(dir, first.dep)).toEqual({});
    expect(await missing(dir, second.dep)).toEqual({ rehearsal: "not-run:missing" });
    for (const state of ["failed", "cancelled", "skipped", "running"] as const) {
      plantRehearsal(dir, { deployment: second.dep, digest: second.digest, state });
      expect(Object.keys(await missing(dir, second.dep))).toEqual(["rehearsal"]);
    }
    plantRehearsal(dir, { deployment: first.dep, digest: second.digest, state: "completed" });
    expect(await missing(dir, second.dep)).toEqual({});
  });

  test("the owner accepts what is missing by name; anyone else is refused before a thing is written", async () => {
    const dir = tempDir();
    const text = READY_SPEC.replace("budget:\n  usd: 5\n", "").replace(
      "target: channel",
      "target: crew",
    );
    const build = await readyBuild(dir, { specText: text, shape: "crew", rehearsal: "skipped" });
    const acknowledge = ["rehearsal-unsupported", "unbounded-spend", "cost-unknown"] as const;
    const before = treeBytes(dir);
    const refused = await activate(dir, build, { acknowledge });
    expect(refused).toMatchObject({ ok: false, code: "forbidden" });
    expect(treeBytes(dir)).toEqual(before);
    const service = await activate(dir, build, {
      acknowledge,
      actorIsOwner: true,
      actorIsService: true,
    });
    expect(service).toMatchObject({ ok: false, code: "forbidden" });
    expect(treeBytes(dir)).toEqual(before);
    expect(await missing(dir, build.dep, { actorIsOwner: true })).toEqual({
      rehearsal: "needs-owner:rehearsal-unsupported",
      spend: "needs-owner:unbounded-spend",
    });
    const answer = await activate(dir, build, { acknowledge, actorIsOwner: true });
    if (!answer.ok) throw new Error(answer.message);
    expect(gatesOf(answer.record)).toBe("acknowledged");
    // What nothing needed is not recorded: every model here has a price.
    expect(JSON.stringify(answer.record)).not.toContain("cost-unknown");
    expect(answer.record["gateResults"]).toContainEqual({
      gate: "spend",
      result: "acknowledged",
      code: "unbounded-spend",
    });
  });

  test("what several gates read is read once for one activation", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir);
    let reads = 0;
    const gate = (name: string) => ({
      name,
      check: async (ctx: { facts?: <T>(name: string, f: () => Promise<T>) => Promise<T> }) => {
        const seen = await ctx.facts?.("shared", async () => ++reads);
        return seen === 1 ? { ok: true as const } : { ok: false as const, reason: "read again" };
      },
    });
    const answer = await activate(dir, build, { gates: [gate("one"), gate("two")] });
    expect([answer.ok, reads]).toEqual([true, 1]);
  });

  test("an older record's list of checks reads as not run, and one never activated as nothing", () => {
    expect(gatesOf({ gates: ["protected-environment"] })).toBe("not-run");
    expect(gatesOf({ gates: "not-run" })).toBe("not-run");
    expect(gatesOf({ gates: "acknowledged" })).toBe("acknowledged");
    expect(gatesOf({})).toBeUndefined();
  });

  test("where it runs is kept, and says whether a reboot starts it", async () => {
    for (const [over, autostart, host] of [
      [{}, true, undefined],
      [{ host: "here" }, false, "here"],
      [{ host: "service" }, true, "service"],
      [{ host: "service", autostart: false }, false, "service"],
    ] as const) {
      const dir = tempDir();
      const answer = await activate(dir, await readyBuild(dir), over);
      if (!answer.ok) throw new Error(answer.message);
      expect([over, answer.record["autostart"], answer.record["host"]]).toEqual([
        over,
        autostart,
        host,
      ] as never);
    }
  });
});

describe("the build an activation puts in place", () => {
  const bundle = (dir: string) => readFileSync(join(dir, "dist/daemon.ts"), "utf8");

  test("is the kept one, whatever the bundle directory holds", async () => {
    const dir = tempDir();
    const first = await readyBuild(dir, { line: "first" });
    await readyBuild(dir, { line: "second" });
    expect(bundle(dir)).toBe("// second\n");
    expect((await activate(dir, first)).ok).toBe(true);
    expect(bundle(dir)).toBe("// first\n");
  });

  test("goes on from the directory when no copy is kept, and is kept then; else it is refused", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir, { line: "here" });
    const other = await readyBuild(dir, { line: "gone" });
    rmSync(join(dir, ".crewhaus/run/artifacts"), { recursive: true });
    put(dir, "dist/daemon.ts", "// here\n");
    put(dir, "crewhaus.yaml", READY_SPEC);
    const gone = await activate(dir, other);
    expect(gone).toMatchObject({
      ok: false,
      code: "conflict",
      message: "This build isn't kept any more. Build it again.",
      verb: "crewhaus compile crewhaus.yaml --stage",
    });
    expect([activeOf(dir), bundle(dir)]).toEqual([undefined, "// here\n"]);
    const answer = await activate(dir, build);
    expect([answer.ok, answer.ok && answer.record["kept"]]).toEqual([true, true]);
  });

  test("is the winner's when another activation lands first", async () => {
    const dir = tempDir();
    const [winner, loser] = [
      await readyBuild(dir, { line: "winner" }),
      await readyBuild(dir, { line: "loser" }),
    ];
    // The other activation lands while this one asks its last gate.
    const lands = {
      name: "last",
      check: async () => {
        await activate(dir, winner);
        return { ok: true as const };
      },
    };
    const answer = await activate(dir, loser, { gates: [...gates, lands] });
    expect(answer).toMatchObject({ ok: false, code: "conflict" });
    expect([activeOf(dir)?.["id"], bundle(dir)]).toEqual([winner.dep, "// winner\n"]);
  });
});

describe("the connections gate", () => {
  const steward = withTools(
    "[workspacePublish]",
    "repositories:\n  app: { host: github, repo: acme/app, base: main }\n",
  );
  const said = async (dir: string, dep: string, hangarRoot: string) =>
    (await missing(dir, dep, { hangarRoot }))["connections"];

  test("each key the build needs is set, by the harness's own files", async () => {
    const dir = tempDir();
    const text = `${READY_SPEC}channels:\n  slack: { signingSecret: $SLACK_A, botToken: $SLACK_B }\nrouting: { sessionKey: thread }\n`;
    const build = await readyBuild(dir, { specText: text });
    expect((await missing(dir, build.dep))["connections"]).toBe("failed:channel-key-missing");
    put(dir, ".env", "ANTHROPIC_API_KEY=x\nSLACK_A=x\nSLACK_B=x\n");
    expect(await missing(dir, build.dep)).toEqual({});
  });

  test("a repository it opens pull requests in is connected for that, in Home's own record too", async () => {
    const home = tempDir();
    const dir = tempDir();
    const build = await readyBuild(dir, { specText: steward, over: { harness: HRN } });
    expect(await said(dir, build.dep, home)).toBe("failed:repository-not-connected");
    const con = mintId("con");
    const app = mintId("con");
    const line = (state: "pending" | "connected") => ({
      v: 1 as const,
      at: "2026-11-01T00:00:00.000Z",
      id: con,
      event: state === "pending" ? ("added" as const) : ("state" as const),
      state,
      kind: "repository" as const,
      provider: "github" as const,
      owner: ACTOR,
      subjectDigest: "c".repeat(64),
      credentialRef: { kind: "installation" as const, connection: app, repoId: 7 },
    });
    const bind = async (scope: "read" | "propose") => {
      const written = await writeConnectionBindings(dir, {
        set: "app",
        binding: {
          connection: con,
          kind: "repository",
          provider: "github",
          scope,
          repo: "acme/app",
          credentialRef: { kind: "installation", connection: app, repoId: 7 },
          boundAt: "2026-11-01T00:00:00.000Z",
          boundBy: ACTOR,
        },
      });
      if (!written.ok) throw new Error(written.reason);
    };
    await bind("read");
    expect(await said(dir, build.dep, home)).toBe("failed:repository-read-only");
    await bind("propose");
    expect(await said(dir, build.dep, home)).toBe("failed:repository-not-connected");
    for (const state of ["pending", "connected"] as const) {
      const written = await appendConnection(home, line(state));
      if (!written.ok) throw new Error(written.reason);
      expect([state, await said(dir, build.dep, home)]).toEqual([
        state,
        state === "pending" ? "failed:repository-not-connected" : "failed:repository-not-on-record",
      ]);
    }
    const recorded = await writeHomeInstallationBinding(home, {
      harness: HRN,
      name: "app",
      binding: {
        connection: con,
        repoId: 7,
        repo: "acme/app",
        scope: "propose",
      },
    });
    if (!recorded.ok) throw new Error(recorded.reason);
    expect(await said(dir, build.dep, home)).toBeUndefined();
  });

  test("a harness that only reads needs no write access, and one with its own token no connection", async () => {
    const home = tempDir();
    const dir = tempDir();
    const reads = await readyBuild(dir, {
      specText: steward.replace("[workspacePublish]", "[workspaceOpen]"),
    });
    expect(await said(dir, reads.dep, home)).toBeUndefined();
    const own = steward.replace(
      "  tools: [workspacePublish]\n",
      "  tools: [workspacePublish]\n  tool_config:\n    codehost: { token_env: MY_HOST }\n",
    );
    const build = await readyBuild(dir, { specText: own });
    expect(await said(dir, build.dep, home)).toBe("failed:repository-not-connected");
    put(dir, ".env", "ANTHROPIC_API_KEY=x\nMY_HOST=x\n");
    expect(await said(dir, build.dep, home)).toBeUndefined();
  });
});

describe("the authority gate", () => {
  const PUBLISHES = "[workspacePublish, httpRequest, write]";
  const rules = (...list: (readonly [string, string])[]) =>
    `permissions:\n  rules:\n${list.map(([type, pattern]) => `    - { type: ${type}, pattern: "${pattern}" }\n`).join("")}`;
  const settings = (dir: string, ...allow: string[]) =>
    put(
      dir,
      ".crewhaus/settings.json",
      JSON.stringify({
        permissions: { rules: allow.map((pattern) => ({ type: "alwaysAllow", pattern })) },
      }),
    );
  const lineOf = async (dir: string, dep: string, over: Over = {}) => {
    const asked = await activationGateLines({
      harnessDir: dir,
      dep,
      actor: ACTOR,
      gates,
      hangarRoot: join(dir, "..", "no-home"),
      ...over,
    } as never);
    const line = asked.ok ? asked.lines.find((l) => l.gate === "authority") : undefined;
    return [line?.result, line?.code, line?.say ?? ""] as const;
  };

  test("a tool that changes something outside is never allowed on anything, by the spec or the settings", async () => {
    for (const [pattern, passes] of [
      ["WorkspacePublish", false],
      ["WorkspacePublish(*)", false],
      ["WorkspacePublish(**)", false],
      ["WorkspacePublish(*/**)", false],
      ["WorkspacePublish(?*)", false],
      ["WorkspacePublish(*?**)", false],
      ["WorkspacePublish(*@*)", false],
      ["HttpRequest(https://**)", false],
      ["HttpRequest(https://*/api/**)", false],
      ["HttpRequest(*)", false],
      ["Workspace*", false],
      ["*", false],
      ["WorkspacePublish(wi_*)", false],
      ["WorkspacePublish(wi_01m9d71tf97bs89yc8be9e9zsg)", true],
      ["HttpRequest(https://*.com/**)", false],
      ["HttpRequest(http**)", false],
      ["HttpRequest(https://api.example.com/**)", true],
      ["HttpRequest(https://*.example.com/**)", true],
      ["Write", true],
      ["Fetch", true],
    ] as const) {
      const dir = tempDir();
      const spec = withTools(PUBLISHES, rules(["alwaysAllow", pattern]));
      const inSpec = await lineOf(dir, (await readyBuild(dir, { specText: spec })).dep, {
        actorIsOwner: true,
      });
      expect([pattern, inSpec[0]]).toEqual([pattern, passes ? "passed" : "failed"]);
      const plain = await readyBuild(dir, { specText: withTools(PUBLISHES) });
      settings(dir, pattern);
      const inSettings = await lineOf(dir, plain.dep, { actorIsOwner: true });
      expect([pattern, inSettings[0]]).toEqual([pattern, passes ? "passed" : "failed"]);
      if (!passes) {
        expect(inSettings[1]).toBe("unscoped-allow");
        expect(inSettings[2]).toContain(`"${pattern}"`);
        expect(inSettings[2]).toContain("settings.json");
      }
    }
    // Every tool of a server nobody named is as wide.
    const dir = tempDir();
    const mcp = `${READY_SPEC}mcp_servers:\n  crm: { transport: sse, url: "https://example.com" }\n`;
    for (const [pattern, passes] of [
      ["mcp__crm__*", true],
      ["mcp__crm__find", true],
      ["crm__*", true],
      ["mcp__*", false],
      ["mcp__*__find", false],
      ["*__*", false],
      ["*", false],
    ] as const) {
      const build = await readyBuild(dir, { specText: mcp + rules(["alwaysAllow", pattern]) });
      expect([pattern, (await lineOf(dir, build.dep, { actorIsOwner: true }))[1]]).toEqual([
        pattern,
        passes ? undefined : "unscoped-allow",
      ]);
    }
  }, 20_000);

  test("a tool counts however the spec grants it: a category, one shape's own, a server a block brings", async () => {
    const BROWSER = READY_SPEC.replace("channel", "browser");
    const root = (tools: string) => `${READY_SPEC}tools: ${tools}\n`.replace("channel", "cli");
    const rows: readonly (readonly [string, string, boolean])[] = [
      [root("[issueCreate]"), "IssueCreate", false],
      [root("[all-codehost]"), "IssueCreate", false],
      [root("[all-codehost]"), "IssueCreate(acme/*)", true],
      [root("[all-codehost, -issueCreate]"), "IssueCreate", true],
      [root("[all-codehost, -issueCreate]"), "*", false],
      [root("[bash]"), "Bash", false],
      [root("[all-process]"), "Bash", false],
      [root("[all-process]"), "Bash(git push *)", true],
      [root("[all-process]"), "Bash(bash *)", false],
      [withTools("[sendMessage]"), "SendMessage", false],
      [withTools("[sendMessage]"), "*", false],
      [withTools("[sendMessage]"), "SendMessage(slack:T1:C1)", true],
      [withTools("[chatPost]"), "ChatPost(#*)", false],
      [withTools("[chatPost]"), "ChatPost(*#*)", false],
      [withTools("[chatPost]"), "ChatPost(C*)", false],
      [withTools("[chatPost]"), "ChatPost(#releases)", true],
      [`${READY_SPEC}thredz: true\n`, "*", false],
      [`${READY_SPEC}plugins: [helper]\n`, "mcp__*", false],
      [READY_SPEC, "*", true],
      // What a browser does it does with no list.
      [BROWSER, "*", false],
      [BROWSER, "Click", false],
      [BROWSER, "Type(*)", false],
      [BROWSER, "Key", false],
      [BROWSER, "Navigate", false],
      [BROWSER, "Navigate(https:/**)", false],
      [BROWSER, "Navigate(https://*.example.com/**)", true],
      [READY_SPEC, "Click", true],
      [root("[bash]"), "Bash(! *)", false],
      [root("[bash]"), "Bash($SHELL *)", false],
      [root("[bash]"), "Bash(npx -y prettier *)", true],
      // A tool that takes a folder as well as an address or a command.
      [root("[downloadFile]"), "DownloadFile(https:/**)", false],
      [root("[downloadFile]"), "DownloadFile(https://files.example.com/**)", true],
      [root("[format]"), "Format(env /**)", false],
      [root("[format]"), "Format(prettier *)", true],
      [withTools(PUBLISHES), "HttpRequest(https:/**)", false],
      // Read as the compiler reads it: a mark at its start is no part of the first key.
      [`\uFEFFtools: [bash]\n${READY_SPEC.replace("channel", "cli")}`, "*", false],
    ];
    for (const [text, pattern, passes] of rows) {
      const dir = tempDir();
      const { dep } = await readyBuild(dir, { specText: text });
      settings(dir, pattern);
      const [result, code] = await lineOf(dir, dep, { actorIsOwner: true });
      expect([text, pattern, result, code]).toEqual([
        text,
        pattern,
        passes ? "passed" : "failed",
        passes ? undefined : "unscoped-allow",
      ]);
      const inSpec = tempDir();
      const own = await readyBuild(inSpec, { specText: text + rules(["alwaysAllow", pattern]) });
      const [stands] = await lineOf(inSpec, own.dep, { actorIsOwner: true });
      expect([text, pattern, stands]).toEqual([text, pattern, passes ? "passed" : "failed"]);
    }
  }, 30_000);

  test("a tool nobody knows, or a category there is not, is a finding and never passed over", async () => {
    for (const tools of ["[noSuchTool]", "[all-nothing]"]) {
      const dir = tempDir();
      const build = await readyBuild(dir, { specText: withTools(tools) });
      const [result, code] = await lineOf(dir, build.dep, { actorIsOwner: true });
      expect([tools, result, code]).toEqual([tools, "failed", "tools-unknown"]);
    }
    // One in a list that only narrows adds nothing, and asks nobody for anything.
    const helper = (tools: string) =>
      withTools("[read]", "").replace(
        "  tools: [read]\n",
        `  tools: [read]\n  sub_agents:\n    helper: { description: d, instructions: i, tools: ${tools} }\n`,
      );
    for (const [text, actorIsOwner] of [
      [helper("[read, wiki_search]"), false],
      [`${READY_SPEC}plugins: [{ name: x, tools: [Skill] }]\n`, true],
    ] as const) {
      const dir = tempDir();
      const build = await readyBuild(dir, { specText: text });
      const found = (await lineOf(dir, build.dep, { actorIsOwner })).slice(0, 2);
      expect([text, found]).toEqual([text, ["passed", undefined]]);
    }
  });

  test("no settings rule allows what the build asks about or denies; the owner's own standing rule may", async () => {
    const dir = tempDir();
    const text = withTools(
      "[write, read]",
      rules(["alwaysAsk", "Write(reports/**)"], ["alwaysDeny", "Read(secrets/**)"]),
    );
    const build = await readyBuild(dir, {
      specText: text,
      over: { decisionPolicy: { ask: ["Edit"], raises: {} } },
    });
    for (const [pattern, word] of [
      ["Write", "asks about"],
      ["Write(reports/2026/**)", "asks about"],
      ["Read(**)", "denies"],
      ["Edit(notes.md)", "asks about"],
      ["Write(notes/**)", undefined],
    ] as const) {
      settings(dir, pattern);
      const [result, code, say] = await lineOf(dir, build.dep, { actorIsOwner: true });
      expect([pattern, result, code]).toEqual([
        pattern,
        word === undefined ? "passed" : "failed",
        word === undefined ? undefined : "settings-widen",
      ]);
      if (word !== undefined) expect(say).toContain(word);
    }
    // A rule the owner made of a decision of theirs is narrow, on record, and ends by itself.
    const standing = (pattern: string) => ({
      id: mintId("rule"),
      kind: "allow",
      tool: pattern.split("(")[0] as string,
      pattern,
      createdBy: ACTOR,
      reason: "approval",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      state: "active",
    });
    for (const pattern of ["Write(reports/a.md)", "Read(secrets/a.md)"]) {
      const written = append(standingRulesLedger(dir), standing(pattern) as never);
      if (!written.ok) throw new Error(written.reason);
    }
    settings(dir, "Write(reports/a.md)");
    expect(loadSettingsRules(dir).map((rule) => rule.pattern)).toEqual(["Write(reports/a.md)"]);
    expect((await lineOf(dir, build.dep, { actorIsOwner: true }))[0]).toBe("passed");
    settings(dir, "Read(secrets/a.md)");
    expect((await lineOf(dir, build.dep))[1]).toBe("settings-widen");
  });

  test("a build another CrewHaus made, or whose settings are not known, is built again", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir);
    expect((await lineOf(dir, build.dep, { version: "0.0.1" }))[1]).toBe("built-elsewhere");
    // The kept text is the build's; without it the saved one is, only while it is the same.
    rmSync(join(dir, ".crewhaus/run/artifacts"), { recursive: true });
    expect((await lineOf(dir, build.dep))[0]).toBe("passed");
    put(dir, "crewhaus.yaml", `${READY_SPEC}# edited\n`);
    expect((await lineOf(dir, build.dep))[1]).toBe("spec-unknown");
  });

  test("a decision that waits holds the owner too, and names it", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir);
    const id = await ask(dir, "pending");
    for (const actorIsOwner of [false, true]) {
      const [result, code, say] = await lineOf(dir, build.dep, { actorIsOwner });
      expect([result, code]).toEqual(["needs-owner", "decision-waits"]);
      expect(say).toContain(id);
    }
    const denied = tempDir();
    const other = await readyBuild(denied);
    await ask(denied, "denied");
    expect((await lineOf(denied, other.dep))[0]).toBe("passed");
  });

  test("what only the owner may change since the active build needs the owner, or their approval of it", async () => {
    const dir = tempDir();
    expect((await activate(dir, await readyBuild(dir))).ok).toBe(true);
    // Raised: the owner's. Lowered: anybody's.
    const lower = await readyBuild(dir, { line: "l", specText: READY_SPEC.replace("5", "4") });
    expect((await lineOf(dir, lower.dep))[0]).toBe("passed");
    const raised = await readyBuild(dir, { line: "r", specText: READY_SPEC.replace("5", "50") });
    const [result, code, say] = await lineOf(dir, raised.dep);
    expect([result, code]).toEqual(["needs-owner", "owner-settings"]);
    expect(say).toContain("budget");
    expect((await lineOf(dir, raised.dep, { actorIsOwner: true }))[0]).toBe("passed");
    const wider = await readyBuild(dir, { line: "w", specText: withTools("[workspacePublish]") });
    expect((await lineOf(dir, wider.dep))[1]).toBe("owner-settings");
    // The active build's own settings cannot be read: nobody can say what changed.
    const digest = String((activeOf(dir)?.["artifact"] as { digest: string }).digest).slice(7);
    rmSync(join(dir, ".crewhaus/run/artifacts", digest), { recursive: true });
    const [unread, why, told] = await lineOf(dir, lower.dep);
    expect([unread, why]).toEqual(["needs-owner", "owner-settings"]);
    expect(told).toContain("Ask the owner to activate this build");
    // The owner goes on, and what runs then has settings the next one is held against.
    const owned = await activate(dir, lower, { actorIsOwner: true });
    expect(owned.ok).toBe(true);
    const next = await readyBuild(dir, { line: "n", specText: READY_SPEC.replace("5", "3") });
    expect((await lineOf(dir, next.dep))[0]).toBe("passed");
  });

  test("a build that was recorded with no word on its spec is followed by one its owner activates", async () => {
    const dir = tempDir();
    const first = await readyBuild(dir);
    // As a first start of an older bundle records it: which spec it came from is not known.
    const read = readDeployments(dir);
    const row = (read.state === "present" ? read.records[0] : {}) as {
      artifact: Record<string, unknown>;
    };
    const { specHash: _, ...artifact } = row.artifact;
    const older = mintId("dep");
    const added = await casAppend(deploymentsLedger(dir), older, null, {
      ...(row as object),
      id: older,
      artifact,
    } as never);
    expect(added.ok).toBe(true);
    const started = await activate(dir, { ...first, dep: older }, { gates: "not-run" });
    expect(started.ok).toBe(true);
    const next = await readyBuild(dir, { line: "next" });
    expect((await lineOf(dir, next.dep))[1]).toBe("owner-settings");
    expect((await activate(dir, next)).ok).toBe(false);
    expect((await activate(dir, next, { actorIsOwner: true })).ok).toBe(true);
  });

  test("an approval the owner gave since covers the very values it was given for", async () => {
    const dir = tempDir();
    expect((await activate(dir, await readyBuild(dir))).ok).toBe(true);
    const text = READY_SPEC.replace("5", "50");
    const raised = await readyBuild(dir, { line: "r", specText: text });
    const budget = { rows: ["budget"], specText: text };
    await ask(dir, "consumed", { ...budget, consumedAt: "2020-01-01T00:00:00.000Z" });
    expect((await lineOf(dir, raised.dep))[1]).toBe("owner-settings");
    await ask(dir, "consumed", { ...budget, consumedAt: "2099-01-01T00:00:00.000Z" });
    expect((await lineOf(dir, raised.dep))[0]).toBe("passed");
    // Changed after it was approved: it is another value, and is named.
    const more = await readyBuild(dir, { line: "m", specText: READY_SPEC.replace("5", "500") });
    const [result, , say] = await lineOf(dir, more.dep);
    expect([result, say.includes("budget.usd")]).toEqual(["needs-owner", true]);
    // And it says nothing of another setting.
    const both = await readyBuild(dir, {
      line: "b",
      specText: withTools("[workspacePublish]").replace("5", "50"),
    });
    const [, code, other] = await lineOf(dir, both.dep);
    expect([code, other.includes("tools"), other.includes("budget")]).toEqual([
      "owner-settings",
      true,
      false,
    ]);
  });

  test("a first activation is held against the safest start: what an owner decides needs the owner", async () => {
    const agreed = `${READY_SPEC}intent:\n  purpose: Keep the project well.\npermissions:\n  authority: { preset: operate }\n`;
    const dir = tempDir();
    const build = await readyBuild(dir, { specText: agreed });
    const [result, code, say] = await lineOf(dir, build.dep);
    expect([result, code]).toEqual(["needs-owner", "owner-settings"]);
    for (const name of ["intent", "permissions.authority.preset"]) expect(say).toContain(name);
    expect((await lineOf(dir, build.dep, { actorIsOwner: true }))[0]).toBe("passed");
    // Said no to, it is not approved; said yes to, it is.
    const rows = ["preset", "intent"];
    await ask(dir, "denied", { rows, specText: agreed });
    expect((await lineOf(dir, build.dep))[1]).toBe("owner-settings");
    await ask(dir, "consumed", { rows, specText: agreed, consumedAt: "2026-11-02T00:00:00.000Z" });
    expect((await lineOf(dir, build.dep))[0]).toBe("passed");

    // With nothing of an owner's in it, anybody who may deploy activates it.
    for (const text of [
      READY_SPEC,
      `${READY_SPEC}permissions:\n  authority: { preset: observe }\n`,
      `${READY_SPEC}permissions:\n  mode: plan\n`,
      withTools("[read, write]"),
    ]) {
      const plain = tempDir();
      const own = await readyBuild(plain, { specText: text });
      expect([text, (await lineOf(plain, own.dep))[0]]).toEqual([text, "passed"]);
    }
    // An allow is the owner's wherever it stands, and so is a tool that reaches outside.
    const helper = (permissions: string) =>
      READY_SPEC.replace(
        "  instructions: Answer.\n",
        `  instructions: Answer.\n  tools: [write]\n  sub_agents:\n    helper: { description: d, instructions: i, tools: [write], permissions: ${permissions} }\n`,
      );
    for (const [text, stands] of [
      [withTools("[workspacePublish]"), "needs-owner"],
      [helper("{ allow: ['Write(reports/**)'], deny: [] }"), "needs-owner"],
      [helper("inherit"), "passed"],
      [READY_SPEC.replace("usd: 5", "usd: 5000"), "needs-owner"],
      [`${READY_SPEC}security:\n  egress_matcher: none\n`, "needs-owner"],
    ] as const) {
      const at = tempDir();
      const own = await readyBuild(at, { specText: text });
      expect([text, (await lineOf(at, own.dep))[0]]).toEqual([text, stands]);
      expect((await lineOf(at, own.dep, { actorIsOwner: true }))[0]).toBe("passed");
    }
    const allows = tempDir();
    const rule = rules(["alwaysAllow", "Write"]);
    const wide = await readyBuild(allows, { specText: withTools("[write]", rule) });
    expect((await lineOf(allows, wide.dep))[1]).toBe("owner-settings");
  });

  /** A request to the owner about this harness's settings, as it stands. */
  async function ask(
    dir: string,
    state: "pending" | "denied" | "consumed",
    of: {
      readonly rows?: readonly string[];
      readonly consumedAt?: string;
      /** The spec whose values were approved. */
      readonly specText?: string;
    } = {},
  ): Promise<string> {
    const id = mintId("dec");
    const crs = mintId("crs");
    const chosen = agreementRows(of.specText ?? READY_SPEC);
    const rows = of.rows ?? ["publish"];
    const specRev = specRevision(READY_SPEC);
    // Frozen as the creation engine freezes a request; that package's tests hold its own text to
    // the same check.
    const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const rowsDigest = digest(
      approvalSnapshotText({
        v: 1,
        crs,
        specRev,
        rows: rows.map((rowId) => ({
          id: rowId,
          value: chosen.find((r) => r.id === rowId)?.value ?? null,
        })),
      }),
    );
    const row = {
      id,
      kind: AGREEMENT_APPROVAL_KIND,
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      requiredClass: "owner",
      subject: { crs, specRev, rows, rowsDigest },
      bindingDigest: digest(JSON.stringify(["agreement-approval", crs, specRev, rows, rowsDigest])),
      proposedBy: ACTOR,
      state: "pending",
    } as unknown as AgreementApprovalRow;
    const ledger = decisionsLedger(dir);
    const at = { decidedAt: "2026-11-02T00:00:00.000Z", decidedBy: ACTOR };
    const moves: AgreementApprovalRow[] = [row];
    if (state === "denied") moves.push({ ...row, ...at, state: "denied" } as never);
    if (state === "consumed") {
      moves.push({ ...row, ...at, state: "granted" } as never);
      moves.push({ ...row, ...at, state: "consumed", consumedAt: of.consumedAt } as never);
    }
    let from: string | null = null;
    for (const next of moves) {
      const done = await casAppend(ledger, id, from as never, next as never);
      if (!done.ok || !done.applied) throw new Error(`not planted: ${JSON.stringify(done)}`);
      from = next.state;
    }
    return id;
  }
});

describe("the decisions and spend gates", () => {
  test("a list of who decides is read, and one owner needs none", async () => {
    const dir = tempDir();
    const build = await readyBuild(dir, {
      over: { decisionPolicy: { ask: [], raises: { ship: "maintainer", govern: "owner" } } },
    });
    expect(await missing(dir, build.dep)).toEqual({});
    const owner = mintId("prn");
    const list = {
      v: 1,
      epoch: 1,
      generatedAt: "2026-11-01T00:00:00.000Z",
      governedSince: "2026-11-01T00:00:00.000Z",
      harness: HRN,
      owner,
      members: [],
      links: [],
    };
    put(dir, ".crewhaus/run/control/approvers.json", JSON.stringify(list));
    expect(await missing(dir, build.dep)).toEqual({});
    put(dir, ".crewhaus/run/control/approvers.json", JSON.stringify({ ...list, owner: "x" }));
    expect(await missing(dir, build.dep)).toEqual({ decisions: "failed:approvers-unreadable" });
  });

  test("a model with no price needs the owner; one the spec prices does not", async () => {
    const dir = tempDir();
    const model = "openai/nobody-knows-1";
    const text = READY_SPEC.replace("claude-sonnet-4-6", model);
    const build = await readyBuild(dir, { specText: text });
    put(dir, ".env", "OPENAI_API_KEY=x\n");
    expect(await missing(dir, build.dep)).toEqual({ spend: "needs-owner:cost-unknown" });
    const priced = `${text}models:\n  own: { model: ${model}, price: { input_per_mtok: 1, output_per_mtok: 2 } }\n`;
    const other = await readyBuild(dir, { line: "p", specText: priced });
    put(dir, ".env", "OPENAI_API_KEY=x\n");
    expect(await missing(dir, other.dep, { actorIsOwner: true })).toEqual({});
  });

  test("a limit nothing would ever reach is no limit", async () => {
    for (const usd of [".inf", "1e308", "2000000", ".nan", "-1", "0"]) {
      const dir = tempDir();
      const build = await readyBuild(dir, {
        specText: READY_SPEC.replace("usd: 5", `usd: ${usd}`),
      });
      expect([usd, (await missing(dir, build.dep, { actorIsOwner: true }))["spend"]]).toEqual([
        usd,
        "needs-owner:unbounded-spend",
      ]);
    }
  });
});

test("what an earlier activation's checks said is not said of a start that ran none", async () => {
  const dir = tempDir();
  const gateResults = [{ gate: "rehearsal", result: "passed" }];
  const build = await readyBuild(dir, { over: { gates: "passed", gateResults } });
  const answer = await activate(dir, build, { gates: "not-run" });
  if (!answer.ok) throw new Error(answer.message);
  expect([answer.record["gates"], answer.record["gateResults"]]).toEqual(["not-run", undefined]);
});
