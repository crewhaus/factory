/**
 * `crewhaus approvals`, driven in-process through `runApprovalsCommand`: who a decision
 * is recorded as, which harness's approver list applies when the store was found
 * through the environment, standing rules and the requests that ask the owner for one,
 * and the refusal under an agent's tool.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type LocalIdentity, ensureAccessSetUp, localActorOf } from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import {
  foldStates,
  readApproverProjection,
  readProposals,
  readStandingRules,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { parseManagerHook, resolveHookCommand } from "@crewhaus/harness-supervisor";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import {
  NO_PRINCIPAL_REASON,
  type PendingApproval,
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
  principalAuthorizer,
} from "@crewhaus/session-store";
import { bootTestServer } from "../../../packages/hangar-server/src/testkit";
import { managerHookArgv } from "../../../packages/runtime-core/src/hook-targets";
import { _setApprovalSeamsForTest } from "../../../packages/session-store/src/approvals/decide";
import { PLANTED, PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import {
  type ApprovalsDeps,
  NO_HARNESS_FOLDER_LINE,
  NO_HARNESS_LINE,
  decidedHereLine,
  displayPattern,
  isKnownHarness,
  masked,
  runApprovalsCommand,
  settingsApplyGate,
} from "./approvals-cmd";
import { directControl, harnessIdOf, liveHarnessDirs } from "./daemon-cmd";
import { startRefusal } from "./verb-starters";

const TMP: string[] = [];
afterAll(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => _setApprovalSeamsForTest(undefined));

function tmp(prefix = "approvals-cmd-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  TMP.push(dir);
  return dir;
}

const OWNER_USER: LocalIdentity = { username: "owner", hostname: "laptop" };
const MEMBER_USER: LocalIdentity = { username: "rae", hostname: "laptop" };
const STRANGER: LocalIdentity = { username: "zed", hostname: "laptop" };

/** A Home whose access records link `OWNER_USER` as the owner. */
async function home(): Promise<{ readonly hangarRoot: string; readonly owner: string }> {
  const hangarRoot = join(tmp("approvals-home-"), "hangar");
  const done = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(OWNER_USER) });
  if (!done.ok) throw new Error(done.reason);
  return { hangarRoot, owner: done.result.owner };
}

/** Plant a member whose active `local` link is `identity`, as the access records hold one. */
function linkMember(hangarRoot: string, identity: LocalIdentity, by: string): string {
  const principal = mintId("prn");
  const link = mintId("lnk");
  const at = new Date().toISOString();
  const dir = join(hangarRoot, "access");
  appendFileSync(
    join(dir, "principals.jsonl"),
    `${JSON.stringify({ id: principal, kind: "member", state: "active", at, by })}\n`,
  );
  appendFileSync(
    join(dir, "links.jsonl"),
    `${JSON.stringify({
      id: link,
      principal,
      provider: "local",
      subjectRef: "d".repeat(64),
      verifiedVia: "owner",
      state: "active",
      at,
      by,
    })}\n`,
  );
  const file = join(dir, "subjects.json");
  const subjects = JSON.parse(readFileSync(file, "utf8")) as { links: Record<string, string> };
  subjects.links[link] = localActorOf(identity);
  writeFileSync(file, `${JSON.stringify(subjects, null, 2)}\n`);
  return principal;
}

/**
 * Write a harness's approver list as Home's access records would: its owner, its members
 * by class, and the real path of the Hangar root that wrote it (`accessRoot`), when given.
 */
function project(
  harness: string,
  owner: string,
  members: ReadonlyArray<{ readonly principal: string; readonly decide: string }> = [],
  accessRoot?: string,
): void {
  const control = join(harness, ".crewhaus", "run", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(
    join(control, "approvers.json"),
    `${JSON.stringify({
      v: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      harness: "hrn_00000000000000d1",
      owner,
      governedSince: new Date(Date.now() - 86_400_000).toISOString(),
      members,
      links: [],
      ...(accessRoot !== undefined ? { accessRoot: realpathSync(accessRoot) } : {}),
    })}\n`,
  );
}

async function park(
  rootDir: string,
  toolName = "Write",
  input: unknown = { path: "notes/a.md" },
): Promise<PendingApproval> {
  const record: PendingApproval = {
    id: generateApprovalId(),
    toolName,
    inputHash: hashApprovalInput(toolName, input),
    input,
    runId: "run_1",
    sessionId: "sess_00000000deadbeef",
    surface: "single-turn",
    createdAt: new Date().toISOString(),
  };
  await createPendingApprovalStore({ rootDir }).persist(record);
  return record;
}

type Run = { readonly code: number; readonly stdout: string; readonly stderr: string };

type Rig = {
  readonly harness: string;
  readonly hangarRoot: string;
  readonly env: Record<string, string>;
  run(argv: readonly string[], over?: Partial<ApprovalsDeps>): Promise<Run>;
};

function rig(hangarRoot: string, harness = tmp("approvals-harness-")): Rig {
  const env = {
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: tmp("approvals-registry-"),
  };
  return {
    harness,
    hangarRoot,
    env,
    async run(argv, over = {}) {
      let stdout = "";
      let stderr = "";
      const identity = over.identity ?? OWNER_USER;
      const [action = "", ...rest] = argv;
      const BOOLEAN = new Set(["always", "json", "once", "help"]);
      const flags: Record<string, string | boolean> = {};
      const words: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const word = rest[i] as string;
        if (!word.startsWith("--")) {
          words.push(word);
          continue;
        }
        const name = word.slice(2);
        if (BOOLEAN.has(name)) {
          flags[name] = true;
        } else {
          flags[name] = rest[i + 1] ?? "";
          i += 1;
        }
      }
      const refused = await startRefusal(["approvals", ...argv], over.env ?? env);
      if (refused !== undefined) {
        return { code: refused.exitCode, stdout, stderr: `${refused.line}\n` };
      }
      const code = await runApprovalsCommand({ positional: words, flags }, action, {
        env,
        cwd: harness,
        identity,
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        scopedSessionRoot: () => undefined,
        isTTY: () => false,
        ask: async () => "",
        control: directControl({ env, identity }),
        registryDirs: () => liveHarnessDirs({ env }),
        harnessIdOf: (dir) => harnessIdOf(dir, { env }),
        ...over,
      });
      return { code, stdout, stderr };
    },
  };
}

const sessionsOf = (harness: string): string => join(harness, ".crewhaus", "sessions");
const decisionClaims = (root: string): string[] => {
  const dir = join(root, "approvals.d", "claims", "decision");
  return existsSync(dir) ? readdirSync(dir) : [];
};
const decideLines = (root: string, id: string): number => {
  const dir = join(root, "approvals.d", "decisions");
  if (!existsSync(dir)) return 0;
  return readdirSync(dir)
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.includes('"event":"decide"') && line.includes(id)).length;
};
const receipts = (harness: string) => {
  const fold = foldStates(commandsLedgerOf(harness));
  return fold.ok ? [...fold.objects.values()].map((o) => o.record) : [];
};

describe("who a CLI decision is recorded as", () => {
  test("a linked local user decides as their member; an unlinked one is refused; --by is a label", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "operator" }], hangarRoot);
    const root = sessionsOf(r.harness);

    const a = await park(root);
    const linked = await r.run(["grant", a.id, "--by", "mallory"], { identity: MEMBER_USER });
    expect(linked.code).toBe(0);
    const decided = foldReadOnly(root).records.find((x) => x.id === a.id);
    expect(decided?.decidedByPrincipal).toBe(member);
    expect(decided?.decidedBy).toBe("mallory");
    const grantReceipt = receipts(r.harness).find((x) => x["kind"] === "decisions.resolve");
    expect(grantReceipt?.["actor"]).toBe(member);
    expect(grantReceipt?.["state"]).toBe("succeeded");

    const b = await park(root);
    const unlinked = await r.run(["grant", b.id], { identity: STRANGER });
    expect(unlinked.code).toBe(51);
    expect(unlinked.stderr).toContain("Sign in to Home, or ask its owner.");
    expect(decisionClaims(root)).toEqual([`${a.id}.json`]);
    const refused = receipts(r.harness).filter(
      (x) => x["kind"] === "decisions.resolve" && x["state"] !== "succeeded",
    );
    expect(refused.map((x) => x["state"])).toEqual(["rejected"]);
  }, 30_000);
});

describe("finding the harness when the store was found through the environment", () => {
  function harnessWith(sessionDir: string): string {
    const dir = tmp("approvals-found-");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${sessionDir}\n`);
    return dir;
  }

  test("a registered harness whose own root it is decides by its own approver list", async () => {
    const { hangarRoot, owner } = await home();
    const h = harnessWith("custom");
    project(h, owner, [], hangarRoot);
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    openHangarRegistry({ env: r.env }).upsert({ dir: h, specName: "h", target: "cli" });
    const root = join(h, "custom");
    const p = await park(root);
    const stranger = await r.run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => root,
    });
    expect(stranger.code).toBe(51);
    const ownerRun = await r.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(ownerRun.code).toBe(0);
    expect(foldReadOnly(root).records[0]?.decidedByPrincipal).toBe(owner);
  }, 30_000);

  test("a root inside a harness nested in another is the nested harness's, decided by its approver list", async () => {
    const { hangarRoot, owner } = await home();
    const outer = harnessWith(join("inner", "s"));
    const inner = join(outer, "inner");
    mkdirSync(join(inner, ".crewhaus"), { recursive: true });
    writeFileSync(join(inner, ".env"), "CREWHAUS_SESSION_DIR=s\n");
    project(inner, owner, [], hangarRoot);
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const root = join(inner, "s");
    const p = await park(root);
    const stranger = await r.run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => root,
    });
    expect(stranger.code).toBe(51);
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    const answer = await r.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(answer.code).toBe(0);
    expect(foldReadOnly(root).records[0]?.decidedByPrincipal).toBe(owner);
  }, 30_000);

  test("a root inside a nested harness with no approver list is that harness's alone", async () => {
    const { hangarRoot } = await home();
    const outer = harnessWith(join("inner", "s"));
    const inner = join(outer, "inner");
    mkdirSync(join(inner, ".crewhaus"), { recursive: true });
    writeFileSync(join(inner, ".env"), "CREWHAUS_SESSION_DIR=s\n");
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const root = join(inner, "s");
    const p = await park(root);
    const once = await r.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(once.code).toBe(0);
    expect(once.stderr).not.toContain(NO_HARNESS_LINE);
    expect(foldReadOnly(root).records[0]?.decision).toBe("grant");
  }, 30_000);

  test("a root no harness names: decided once, with the line that says where to run it", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const root = join(tmp("approvals-loose-"), "s");
    const p = await park(root);
    // No harness to keep a rule in: nothing is decided, and the way out is named.
    const always = await r.run(["grant", p.id, "--always"], { scopedSessionRoot: () => root });
    expect(always.code).toBe(55);
    expect(always.stderr).toContain("Run this in the harness's folder");
    expect(always.stderr).not.toContain("--dir");
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    const answer = await r.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(answer.code).toBe(0);
    expect(answer.stderr).toContain(NO_HARNESS_FOLDER_LINE);
    // No harness decided it, so nothing is kept in the working directory.
    expect(existsSync(join(r.harness, ".crewhaus"))).toBe(false);
  }, 30_000);

  test("a root no harness names, from a harness's folder: that harness decides it, and keeps the rule", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    mkdirSync(join(r.harness, ".crewhaus"));
    const root = join(tmp("approvals-tenants-"), "tenant-a", "sessions");
    const p = await park(root);
    const answer = await r.run(["grant", p.id, "--always"], { scopedSessionRoot: () => root });
    expect([answer.code, answer.stderr]).toEqual([0, `${decidedHereLine(r.harness)}\n`]);
    const record = foldReadOnly(root).records[0];
    expect([record?.decision, record?.always]).toEqual(["grant", true]);
    expect(
      JSON.parse(readFileSync(join(r.harness, ".crewhaus", "settings.json"), "utf8")),
    ).toMatchObject({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a.md)" }] },
    });
    expect(readStandingRules(r.harness).state).toBe("present");
  }, 30_000);

  test("from a governed harness's folder, its approver list decides such a root, with --always too", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "operator" }], hangarRoot);
    const settings = join(r.harness, ".crewhaus", "settings.json");
    const root = join(tmp("approvals-tenants-"), "tenant-a", "sessions");
    const scoped = { scopedSessionRoot: () => root };
    const p = await park(root);
    for (const argv of [
      ["grant", p.id],
      ["grant", p.id, "--always"],
    ]) {
      const stranger = await r.run(argv, { ...scoped, identity: STRANGER });
      expect([argv.join(" "), stranger.code]).toEqual([argv.join(" "), 51]);
    }
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    // A member's grant is for this call; the rule is the owner's to make.
    const asked = await r.run(["grant", p.id, "--always"], { ...scoped, identity: MEMBER_USER });
    expect(asked.code).toBe(0);
    expect(foldReadOnly(root).records[0]?.decidedByPrincipal).toBe(member);
    expect(readStandingRules(r.harness).state).toBe("absent");
    expect(existsSync(settings)).toBe(false);
    // The owner answers with the command the list shows, from any folder.
    const listed = await r.run(["rules"]);
    expect(listed.stdout).toContain(`asked for an approval kept in ${root}`);
    const [, verb = ""] = listed.stdout.match(/crewhaus approvals (grant dec_.*)/) ?? [];
    expect(verb).toEndWith(` --dir ${r.harness}`);
    const answered = await rig(hangarRoot, tmp("approvals-elsewhere-")).run(verb.split(" "));
    expect([answered.code, answered.stderr]).toEqual([0, ""]);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a.md)" }] },
    });
    const q = await park(root, "Write", { path: "notes/b.md" });
    expect((await r.run(["grant", q.id, "--always"], scoped)).code).toBe(0);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({
      permissions: {
        rules: [
          { type: "alwaysAllow", pattern: "Write(notes/a.md)" },
          { type: "alwaysAllow", pattern: "Write(notes/b.md)" },
        ],
      },
    });
  }, 30_000);

  describe("a tenants root under another folder's `.crewhaus/tenants`", () => {
    /** Folders that hold only a `.crewhaus/`, and where each keeps the root of `tenant-a`. */
    const LAYOUTS = [
      { name: "the user's own, a folder per harness", user: true, below: ["fleet"] },
      { name: "the user's own, used as it is", user: true, below: [] },
      { name: "any folder's, a folder per harness", user: false, below: ["fleet"] },
      { name: "any folder's, used as it is", user: false, below: [] },
    ] as const;

    async function layout({ user, below }: (typeof LAYOUTS)[number]) {
      const { hangarRoot, owner } = await home();
      const above = tmp("approvals-above-");
      const root = join(above, ".crewhaus", "tenants", ...below, "tenant-a", "sessions");
      const p = await park(root);
      const env = {
        CREWHAUS_HANGAR_ROOT: hangarRoot,
        CREWHAUS_REGISTRY_ROOT: user ? join(above, ".crewhaus") : tmp("approvals-registry-"),
      };
      return { hangarRoot, owner, above, root, p, over: { env, scopedSessionRoot: () => root } };
    }
    const kept = (dir: string): string[] => readdirSync(join(dir, ".crewhaus"));

    for (const one of LAYOUTS) {
      test(`${one.name}: the harness in the working directory decides, and keeps the rule`, async () => {
        const { hangarRoot, owner, above, root, p, over } = await layout(one);
        const governed = rig(hangarRoot);
        project(governed.harness, owner, [], hangarRoot);
        for (const flags of [[], ["--always"]]) {
          const stranger = await governed.run(["grant", p.id, ...flags], {
            ...over,
            identity: STRANGER,
          });
          expect([flags, stranger.code]).toEqual([flags, 51]);
        }
        expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
        const open = rig(hangarRoot);
        mkdirSync(join(open.harness, ".crewhaus"));
        for (const r of [governed, open]) {
          const q = await park(root);
          const answer = await r.run(["grant", q.id, "--always"], over);
          expect([answer.code, answer.stderr]).toEqual([0, `${decidedHereLine(r.harness)}\n`]);
          expect(
            JSON.parse(readFileSync(join(r.harness, ".crewhaus", "settings.json"), "utf8")),
          ).toMatchObject({
            permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a.md)" }] },
          });
        }
        expect(kept(above)).toEqual(["tenants"]);
      }, 30_000);
    }

    test("the user's own folder keeps no rule for one, wherever the command is run", async () => {
      for (const one of LAYOUTS.filter((l) => l.user)) {
        const { hangarRoot, above, root, p, over } = await layout(one);
        for (const cwd of [above, tmp("approvals-elsewhere-")]) {
          const answer = await rig(hangarRoot, cwd).run(["grant", p.id, "--always"], over);
          expect([one.name, answer.code]).toEqual([one.name, 55]);
          expect(answer.stderr).toContain("Run this in the harness's folder");
        }
        expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
        expect(kept(above)).toEqual(["tenants"]);
      }
    }, 30_000);

    test("a harness the user keeps in that folder too leaves it to the one in the working directory", async () => {
      const { hangarRoot, above, p, over } = await layout(LAYOUTS[1]);
      const r = rig(hangarRoot);
      mkdirSync(join(r.harness, ".crewhaus"));
      const registryDirs = () => [above, r.harness];
      const answer = await r.run(["grant", p.id, "--always"], { ...over, registryDirs });
      expect(answer.code).toBe(0);
      expect(readStandingRules(r.harness).state).toBe("present");
      expect(kept(above)).toEqual(["tenants"]);
    }, 30_000);

    test("a harness answers for its own tenants from any folder", async () => {
      const { hangarRoot, above, p, over } = await layout(LAYOUTS[3]);
      writeFileSync(join(above, "crewhaus.yaml"), "name: above\n");
      const r = rig(hangarRoot);
      mkdirSync(join(r.harness, ".crewhaus"));
      const answer = await r.run(["grant", p.id, "--always"], over);
      expect([answer.code, answer.stderr]).toEqual([0, ""]);
      expect(readStandingRules(above).state).toBe("present");
      expect(readStandingRules(r.harness).state).toBe("absent");
    }, 30_000);
  });

  test("a tenants root kept inside a governed harness: its approver list decides, in its folder", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    for (const tenants of ["tenants", join("data", "tenants"), join(".crewhaus", "tenants", "x")]) {
      const root = join(r.harness, tenants, "tenant-a", "sessions");
      const scoped = { scopedSessionRoot: () => root };
      const p = await park(root, "Write", { path: `${tenants}.md` });
      for (const flags of [[], ["--always"]]) {
        const stranger = await r.run(["grant", p.id, ...flags], { ...scoped, identity: STRANGER });
        expect([tenants, stranger.code]).toEqual([tenants, 51]);
        const away = await rig(hangarRoot, tmp("approvals-elsewhere-")).run(
          ["grant", p.id, ...flags],
          scoped,
        );
        expect([tenants, away.code]).toEqual([tenants, 55]);
        expect(away.stderr).toContain(`run this in ${r.harness} without --dir`);
      }
      const always = await r.run(["grant", p.id, "--always"], scoped);
      expect([tenants, always.code]).toEqual([tenants, 0]);
      const q = await park(root);
      expect((await r.run(["grant", q.id], scoped)).code).toBe(0);
      expect(foldReadOnly(root).records.map((x) => x.decidedByPrincipal)).toEqual([owner, owner]);
    }
    const rules = readStandingRules(r.harness);
    expect(rules.state === "present" && rules.rows).toHaveLength(3);
  }, 30_000);

  test("a root inside a governed harness that names no harness is decided only in its folder", async () => {
    const { hangarRoot, owner } = await home();
    const g = tmp("approvals-governed-");
    project(g, owner, [], hangarRoot);
    const root = join(g, "elsewhere", "sessions");
    const p = await park(root);
    const plain = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const fromPlain = await plain.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(fromPlain.code).toBe(55);
    expect(fromPlain.stderr).toContain("--dir");
    expect(fromPlain.stderr).toContain(g);
    // A known harness as the working directory, with no approver list of its own: the same.
    const known = tmp("approvals-known-");
    mkdirSync(join(known, ".crewhaus"), { recursive: true });
    for (const flags of [[], ["--always"]]) {
      const fromKnown = await rig(hangarRoot, known).run(["grant", p.id, ...flags], {
        scopedSessionRoot: () => root,
      });
      expect(fromKnown.code).toBe(55);
      expect(fromKnown.stderr).toContain(`--dir ${g}`);
    }
    expect(readStandingRules(known).state).toBe("absent");
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    expect(receipts(known)).toEqual([]);
  }, 30_000);

  test("a working directory that only names the root in its .env decides nothing", async () => {
    const { hangarRoot, owner } = await home();
    const g = tmp("approvals-governed-");
    project(g, owner, [], hangarRoot);
    const cwd = join(g, "elsewhere");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, ".env"), "CREWHAUS_SESSION_DIR=sessions\n");
    const root = join(cwd, "sessions");
    const p = await park(root);
    const answer = await rig(hangarRoot, cwd).run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => root,
    });
    expect(answer.code).toBe(55);
    expect(answer.stderr).toContain("--dir");
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    expect(existsSync(join(cwd, ".crewhaus"))).toBe(false);
  }, 30_000);

  /** Governed harness `g`, holding a harness `g/elsewhere` whose own session root is the root. */
  async function nestedIn(governed: boolean) {
    const { hangarRoot, owner } = await home();
    const g = tmp("approvals-governed-");
    if (governed) project(g, owner, [], hangarRoot);
    const nested = join(g, "elsewhere");
    mkdirSync(join(nested, ".crewhaus"), { recursive: true });
    writeFileSync(join(nested, ".env"), "CREWHAUS_SESSION_DIR=sessions\n");
    const root = join(nested, "sessions");
    const p = await park(root);
    return { hangarRoot, g, nested, root, p };
  }

  test("a harness nested in a governed harness does not decide the governed harness's roots", async () => {
    const { hangarRoot, g, nested, root, p } = await nestedIn(true);
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    for (const argv of [
      ["grant", p.id],
      ["grant", p.id, "--always"],
    ]) {
      const answer = await r.run(argv, { identity: STRANGER, scopedSessionRoot: () => root });
      expect([argv.join(" "), answer.code]).toEqual([argv.join(" "), 55]);
      expect(answer.stderr).toContain("--dir");
      expect(answer.stderr).toContain(g);
    }
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    expect(receipts(nested)).toEqual([]);
    expect(receipts(g)).toEqual([]);
    expect(readStandingRules(nested).state).toBe("absent");
    expect(existsSync(join(nested, ".crewhaus", "settings.json"))).toBe(false);
  }, 30_000);

  test("a harness nested in an ungoverned directory decides its own roots", async () => {
    const { hangarRoot, root, p } = await nestedIn(false);
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const answer = await r.run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => root,
    });
    expect(answer.code).toBe(0);
    expect(foldReadOnly(root).records[0]?.decision).toBe("grant");
  }, 30_000);

  test("two ungoverned harnesses inside a governed one: refused", async () => {
    const { hangarRoot, owner } = await home();
    const g = tmp("approvals-governed-");
    project(g, owner, [], hangarRoot);
    const outer = join(g, "outer");
    mkdirSync(join(outer, ".crewhaus"), { recursive: true });
    writeFileSync(join(outer, ".env"), `CREWHAUS_SESSION_DIR=${join("inner", "s")}\n`);
    const inner = join(outer, "inner");
    mkdirSync(join(inner, ".crewhaus"), { recursive: true });
    writeFileSync(join(inner, ".env"), "CREWHAUS_SESSION_DIR=s\n");
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const root = join(inner, "s");
    const p = await park(root);
    const answer = await r.run(["grant", p.id], { scopedSessionRoot: () => root });
    expect(answer.code).toBe(55);
    expect(answer.stderr).toContain(g);
    expect(answer.stderr).toContain("--dir");
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
  }, 30_000);

  test("a --dir or working directory whose sessions link into a governed harness decides nothing", async () => {
    const { hangarRoot, owner } = await home();
    const g = tmp("approvals-governed-");
    project(g, owner, [], hangarRoot);
    const p = await park(sessionsOf(g));
    const evil = tmp("approvals-evil-");
    mkdirSync(join(evil, ".crewhaus"), { recursive: true });
    try {
      symlinkSync(sessionsOf(g), sessionsOf(evil), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const r = rig(hangarRoot, evil);
    // `--dir g` names the governed harness: the stranger is refused by its list.
    expect((await r.run(["grant", p.id, "--dir", g], { identity: STRANGER })).code).toBe(51);
    for (const argv of [
      ["grant", p.id, "--dir", evil],
      ["grant", p.id],
      ["grant", p.id, "--always"],
    ]) {
      const answer = await r.run(argv, { identity: STRANGER });
      expect([argv.join(" "), answer.code]).toEqual([argv.join(" "), 55]);
      expect(answer.stderr).toContain(`--dir ${g}`);
    }
    expect(foldReadOnly(sessionsOf(g)).records[0]?.decision).toBeUndefined();
    expect(receipts(evil)).toEqual([]);
    expect(readStandingRules(evil).state).toBe("absent");
    expect(existsSync(join(evil, ".crewhaus", "settings.json"))).toBe(false);
    // The owner, through the governed harness itself, decides.
    const ownerRun = await r.run(["grant", p.id, "--dir", g]);
    expect(ownerRun.code).toBe(0);
    expect(foldReadOnly(sessionsOf(g)).records[0]?.decidedByPrincipal).toBe(owner);
  }, 30_000);

  test("--dir naming a harness nested in a governed harness decides nothing", async () => {
    const { hangarRoot, g, nested } = await nestedIn(true);
    const p = await park(sessionsOf(nested));
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    for (const identity of [STRANGER, OWNER_USER]) {
      const answer = await r.run(["grant", p.id, "--dir", nested], { identity });
      expect([identity.username, answer.code]).toEqual([identity.username, 55]);
      expect(answer.stderr).toContain(`--dir ${g}`);
    }
    expect(foldReadOnly(sessionsOf(nested)).records[0]?.decision).toBeUndefined();
    expect(receipts(nested)).toEqual([]);
    // An ungoverned harness that lies inside no governed one decides with --dir.
    const free = await nestedIn(false);
    const q = await park(sessionsOf(free.nested));
    const decided = await rig(free.hangarRoot, tmp("approvals-elsewhere-")).run([
      "grant",
      q.id,
      "--dir",
      free.nested,
    ]);
    expect(decided.code).toBe(0);
    expect(foldReadOnly(sessionsOf(free.nested)).records[0]?.decision).toBe("grant");
  }, 30_000);

  test("a nested approver list another Home wrote does not decide a governed harness's roots", async () => {
    const { hangarRoot, g, nested, root, p } = await nestedIn(true);
    const b = join(tmp("approvals-other-home-"), "hangar");
    const setUp = await ensureAccessSetUp(b, { localActor: localActorOf(STRANGER) });
    if (!setUp.ok) throw new Error(setUp.reason);
    project(nested, setUp.result.owner, [], b);
    const r = rig(b, tmp("approvals-elsewhere-"));
    for (const argv of [
      ["grant", p.id],
      ["grant", p.id, "--dir", nested],
    ]) {
      const answer = await r.run(argv, { identity: STRANGER, scopedSessionRoot: () => root });
      expect([argv.join(" "), answer.code]).toEqual([argv.join(" "), 55]);
      expect(answer.stderr).toContain(`--dir ${g}`);
    }
    expect(foldReadOnly(root).records[0]?.decision).toBeUndefined();
    expect(receipts(nested)).toEqual([]);
    expect(receipts(g)).toEqual([]);
    expect(readStandingRules(nested).state).toBe("absent");
    // A nested list written for the enclosing list's own Home root decides, by that Home.
    const same = await nestedIn(true);
    const enclosing = readApproverProjection(same.g);
    if (enclosing.state !== "present") throw new Error("no enclosing list");
    project(same.nested, enclosing.projection.owner, [], same.hangarRoot);
    const decided = await rig(same.hangarRoot, tmp("approvals-elsewhere-")).run(
      ["grant", same.p.id],
      { scopedSessionRoot: () => same.root },
    );
    expect(decided.code).toBe(0);
    expect(foldReadOnly(same.root).records[0]?.decidedByPrincipal).toBe(enclosing.projection.owner);
  }, 30_000);

  test("a session root reached through a link is decided by the harness it lies in", async () => {
    const { hangarRoot, owner } = await home();
    const h = tmp("approvals-linked-");
    project(h, owner, [], hangarRoot);
    const p = await park(sessionsOf(h));
    const link = join(tmp("approvals-link-"), "sessions");
    try {
      symlinkSync(sessionsOf(h), link, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    const stranger = await r.run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => link,
    });
    expect(stranger.code).toBe(51);
    expect(stranger.stderr).toContain(NO_PRINCIPAL_REASON);
    expect(foldReadOnly(sessionsOf(h)).records[0]?.decision).toBeUndefined();
    const ownerRun = await r.run(["grant", p.id], { scopedSessionRoot: () => link });
    expect(ownerRun.code).toBe(0);
    expect(foldReadOnly(sessionsOf(h)).records[0]?.decidedByPrincipal).toBe(owner);
  }, 30_000);
});

describe("a sessions folder that lies outside the harness whose folder it is", () => {
  /** A registered harness whose `.crewhaus/sessions` links to a folder outside every harness. */
  function linkedOut(hangarRoot: string): { g: string; outside: string; r: Rig } | undefined {
    const g = tmp("approvals-linked-out-");
    mkdirSync(join(g, ".crewhaus"), { recursive: true });
    const outside = join(tmp("approvals-outside-"), "sessions");
    mkdirSync(outside, { recursive: true });
    try {
      symlinkSync(outside, sessionsOf(g), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return undefined;
      throw err;
    }
    const r = rig(hangarRoot, tmp("approvals-elsewhere-"));
    openHangarRegistry({ env: r.env }).upsert({ dir: g, specName: "g", target: "cli" });
    return { g, outside, r };
  }

  test("named through the environment, a governed harness's approvals there are decided only with --dir", async () => {
    const { hangarRoot, owner } = await home();
    const at = linkedOut(hangarRoot);
    if (at === undefined) return;
    project(at.g, owner, [], hangarRoot);
    const p = await park(at.outside);
    const stranger = await at.r.run(["grant", p.id], {
      identity: STRANGER,
      scopedSessionRoot: () => at.outside,
    });
    expect(stranger.code).toBe(55);
    expect(stranger.stderr).toContain("--dir");
    const ownerRun = await at.r.run(["grant", p.id], { scopedSessionRoot: () => at.outside });
    expect(ownerRun.code).toBe(55);
    expect(foldReadOnly(at.outside).records[0]?.decision).toBeUndefined();
    expect(receipts(at.g)).toEqual([]);
    // Through --dir, the harness's own approver list decides: a stranger is refused.
    const viaDir = await at.r.run(["grant", p.id, "--dir", at.g], { identity: STRANGER });
    expect(viaDir.code).toBe(51);
    expect(foldReadOnly(at.outside).records[0]?.decision).toBeUndefined();
  }, 30_000);

  test("an ungoverned harness's approvals there are decided as that harness's, and --always is refused", async () => {
    const { hangarRoot } = await home();
    const at = linkedOut(hangarRoot);
    if (at === undefined) return;
    const p = await park(at.outside);
    const always = await at.r.run(["grant", p.id, "--always"], {
      scopedSessionRoot: () => at.outside,
    });
    expect(always.code).toBe(55);
    expect(foldReadOnly(at.outside).records[0]?.decision).toBeUndefined();
    const once = await at.r.run(["grant", p.id], { scopedSessionRoot: () => at.outside });
    expect(once.code).toBe(0);
    expect(once.stderr).not.toContain(NO_HARNESS_LINE);
    expect(foldReadOnly(at.outside).records[0]?.decision).toBe("grant");
    expect(receipts(at.g).map((row) => row["kind"])).toEqual(["decisions.resolve"]);
  }, 30_000);
});

describe("receipts and control state are kept only in a known harness", () => {
  test("in a plain directory, a change answers without creating .crewhaus/", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot, tmp("approvals-plain-"));
    const id = generateApprovalId();
    const grant = await r.run(["grant", id]);
    expect(grant.code).toBe(55);
    expect(grant.stderr).toContain("no approval");
    for (const argv of [
      ["supersede", id, "--reason", "other"],
      ["revoke", "--legacy", "Bash"],
      ["revoke", mintId("rule")],
    ]) {
      const answer = await r.run(argv);
      expect([argv[0], answer.code]).toEqual([argv[0], 55]);
    }
    expect(existsSync(join(r.harness, ".crewhaus"))).toBe(false);
    expect(isKnownHarness(r.harness, { registryDirs: () => [] })).toBe(false);
  }, 30_000);

  test("a harness with its own harness.json keeps the receipt of each refusal", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot, tmp("approvals-identified-"));
    const written = writeHarnessIdentity(r.harness, { id: "hrn_00000000000000e1" });
    expect(written.ok).toBe(true);
    expect((await r.run(["grant", generateApprovalId()])).code).toBe(55);
    expect((await r.run(["revoke", "--legacy", "Bash"])).code).toBe(55);
    expect(receipts(r.harness).map((x) => [x["kind"], x["state"]])).toEqual([
      ["decisions.resolve", "rejected"],
      ["rules.revoke", "rejected"],
    ]);
  }, 30_000);

  test("a registry row alone is a known harness", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot, tmp("approvals-registered-"));
    openHangarRegistry({ env: r.env }).upsert({ dir: r.harness, specName: "h", target: "cli" });
    expect(existsSync(join(r.harness, ".crewhaus"))).toBe(false);
    expect(isKnownHarness(r.harness, { registryDirs: () => liveHarnessDirs({ env: r.env }) })).toBe(
      true,
    );
    expect((await r.run(["grant", generateApprovalId()])).code).toBe(55);
    expect(receipts(r.harness).map((x) => [x["kind"], x["state"]])).toEqual([
      ["decisions.resolve", "rejected"],
    ]);
  }, 30_000);
});

describe("a local user's authority comes from the Home that wrote the approver list", () => {
  /** Plant an active `local` link from `identity` to `principal`, an active member of `hangarRoot`'s records. */
  function linkTo(
    hangarRoot: string,
    identity: LocalIdentity,
    principal: string,
    by: string,
  ): void {
    const link = mintId("lnk");
    const at = new Date().toISOString();
    const dir = join(hangarRoot, "access");
    appendFileSync(
      join(dir, "principals.jsonl"),
      `${JSON.stringify({ id: principal, kind: "member", state: "active", at, by })}\n`,
    );
    appendFileSync(
      join(dir, "links.jsonl"),
      `${JSON.stringify({
        id: link,
        principal,
        provider: "local",
        subjectRef: "e".repeat(64),
        verifiedVia: "owner",
        state: "active",
        at,
        by,
      })}\n`,
    );
    const file = join(dir, "subjects.json");
    const subjects = JSON.parse(readFileSync(file, "utf8")) as { links: Record<string, string> };
    subjects.links[link] = localActorOf(identity);
    writeFileSync(file, `${JSON.stringify(subjects, null, 2)}\n`);
  }

  test("another Home root that links the user to the owner decides nothing on this harness", async () => {
    const a = await home();
    const r = rig(a.hangarRoot);
    project(r.harness, a.owner, [], a.hangarRoot);
    const b = join(tmp("approvals-other-home-"), "hangar");
    const setUp = await ensureAccessSetUp(b, {
      localActor: localActorOf({ username: "eve", hostname: "laptop" }),
    });
    if (!setUp.ok) throw new Error(setUp.reason);
    linkTo(b, STRANGER, a.owner, setUp.result.owner);
    const env = { ...r.env, CREWHAUS_HANGAR_ROOT: b };
    const fromB = { identity: STRANGER, env, control: directControl({ env, identity: STRANGER }) };
    // Under B's records, the stranger is A's owner.
    expect(fromB.control.decisions.principalOf({ kind: "local", identity: STRANGER })).toEqual({
      principal: a.owner,
    });
    const p = await park(sessionsOf(r.harness));
    const once = await r.run(["grant", p.id], fromB);
    expect(once.code).toBe(51);
    expect(once.stderr).toContain(NO_PRINCIPAL_REASON);
    const always = await r.run(["grant", p.id, "--always"], fromB);
    expect(always.code).toBe(51);
    expect(foldReadOnly(sessionsOf(r.harness)).records[0]?.decision).toBeUndefined();
    // Its receipts name the keyed local actor: B's link names nobody on this harness.
    const refused = receipts(r.harness).filter((x) => x["kind"] === "decisions.resolve");
    expect(refused.map((x) => x["state"])).toEqual(["rejected", "rejected"]);
    for (const receipt of refused) expect(receipt["actor"]).toMatch(/^local:#[0-9a-f]{64}$/);
    expect(readStandingRules(r.harness).state).toBe("absent");
    // From A, the owner decides.
    const ownerRun = await r.run(["grant", p.id]);
    expect(ownerRun.code).toBe(0);
    expect(foldReadOnly(sessionsOf(r.harness)).records[0]?.decidedByPrincipal).toBe(a.owner);
  }, 30_000);

  test("an approver list that names no Home root asks for crewhaus access sync", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner);
    const p = await park(sessionsOf(r.harness));
    const answer = await r.run(["grant", p.id]);
    expect(answer.code).toBe(51);
    expect(answer.stderr).toContain("crewhaus access sync");
    expect(foldReadOnly(sessionsOf(r.harness)).records[0]?.decision).toBeUndefined();
  }, 30_000);
});

describe("what an approval holds prints with its controls escaped", () => {
  test("approvals list and show, as text and as --json", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const toolName = `Write${PLANTED[0]}${PLANTED[3]}`;
    const input = { path: PLANTED_TEXT };
    const p = await park(sessionsOf(r.harness), toolName, input);
    for (const argv of [["list"], ["show", p.id]]) {
      const text = (await r.run(argv)).stdout;
      expect(rawMarks(text)).toEqual([...noneRaw]);
      expect(text).toContain("Write\\u001b]52;c;Y2xpcA==\\u0007\\u202e");
    }
    const listed = (await r.run(["list", "--json"])).stdout;
    expect(rawMarks(listed)).toEqual([...noneRaw]);
    expect((JSON.parse(listed) as PendingApproval[])[0]?.toolName).toBe(toolName);
    const shown = (await r.run(["show", p.id, "--json"])).stdout;
    expect(rawMarks(shown)).toEqual([...noneRaw]);
    expect((JSON.parse(shown) as PendingApproval).input).toEqual(input);
  }, 30_000);
});

describe("masked", () => {
  test("a flag's value, a URL's password and a named query value in a tool input are masked", () => {
    const value = ["plain", "value", "1"].join("");
    const input = (shown: string) => ({
      command: `run --auth-type bearer --api-key ${shown}`,
      url: `https://x.test/a?api_key=${shown}&b=c`,
      lines: [`https://user:${shown}@x.test/a`, "kept"],
    });
    expect(masked(input(value))).toEqual(input("***"));
  });
});

describe("a rule's pattern prints as it is held", () => {
  test("displayPattern: a plain pattern as it is, one with a control character as an escaped string", () => {
    expect(displayPattern("Write(notes/a.md)")).toBe("Write(notes/a.md)");
    expect(displayPattern("a\u0085b")).toBe('"a\\u0085b"');
    expect(displayPattern("a\u001b[2Jb")).toBe('"a\\u001b[2Jb"');
    expect(displayPattern("a\u202eb\u2066")).toBe('"a\\u202eb\\u2066"');
    expect(displayPattern("a\u2028b")).toBe('"a\\u2028b"');
    expect(displayPattern("a\u{E0041}b")).toBe('"a\\u{e0041}b"');
    expect(displayPattern("a\u200bb")).toBe('"a\\u200bb"');
    expect(displayPattern("a\u{E0100}b")).toBe('"a\\u{e0100}b"');
    expect(displayPattern("a\u3164b")).toBe('"a\\u3164b"');
    expect(displayPattern("a\u034Fb")).toBe('"a\\u034fb"');
    expect(displayPattern("a\ufe0fb")).toBe("a\ufe0fb");
  });

  test("a hand-written allow holding a zero-width space lists escaped", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    mkdirSync(join(r.harness, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(r.harness, ".crewhaus", "settings.json"),
      `${JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: "Write\u200b" }] } })}\n`,
    );
    const listed = await r.run(["rules"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout.indexOf("Write\\u200b")).toBeGreaterThan(-1);
    expect(listed.stdout.includes("\u200b")).toBe(false);
  }, 30_000);

  test("a hand-written allow holding a bidirectional override lists escaped", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    mkdirSync(join(r.harness, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(r.harness, ".crewhaus", "settings.json"),
      `${JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: "Write\u202e" }] } })}\n`,
    );
    const listed = await r.run(["rules"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout.indexOf("Write\\u202e")).toBeGreaterThan(-1);
    expect(listed.stdout.includes("\u202e")).toBe(false);
  }, 30_000);

  test("a wider pattern's preview prints an approval's input escaped", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    await park(root, "Write", { path: "notes/a\u202eb.md" });
    const done = await r.run(["grant", p.id, "--always", "--pattern", "Write(notes/**)"], {
      isTTY: () => true,
      ask: async () => "",
    });
    expect(done.stdout).toContain("also covers 2 approval(s)");
    expect(done.stdout.indexOf("notes/a\\u202eb.md")).toBeGreaterThan(-1);
    expect(done.stdout.includes("\u202e")).toBe(false);
  }, 30_000);

  test("rules prints a rule's verb and a reading note with their controls as escapes", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot, tmp(`approvals-harness-${PLANTED_TEXT}-`));
    project(r.harness, owner, [], hangarRoot);
    const p = await park(sessionsOf(r.harness));
    expect((await r.run(["grant", p.id, "--always"])).code).toBe(0);
    const file = join(r.harness, ".crewhaus", "run", "control", "standing-rules.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}{ torn ${PLANTED_TEXT}\n`);
    const listed = await r.run(["rules"]);
    expect(listed.stdout).toContain("crewhaus approvals revoke ");
    expect(listed.stdout).toContain("approvals-harness-start\\u001b]52;c;Y2xpcA==\\u0007mid");
    expect(rawMarks(listed.stdout)).toEqual([...noneRaw]);
    const json = await r.run(["rules", "--json"]);
    expect(rawMarks(json.stdout)).toEqual([...noneRaw]);
  }, 30_000);

  test("a rule record with a line that cannot be read: listed with a note, exit 1", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    expect((await r.run(["grant", p.id, "--always"])).code).toBe(0);
    const file = join(r.harness, ".crewhaus", "run", "control", "standing-rules.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}{ torn\n`);
    const listed = await r.run(["rules"]);
    expect(listed.code).toBe(1);
    expect(listed.stdout).toContain("a settings allow no readable rule names is not loaded");
    // A supersede stands, names what it ended, and says the record needs a look.
    const sup = await r.run(["supersede", p.id, "--reason", "decided-in-error"]);
    expect(sup.stdout).toContain("ended");
    expect(sup.stderr).toContain("crewhaus approvals rules");
    expect(sup.code).toBe(1);
  }, 30_000);

  test("a supersede names the standing rule it ended, or the one still standing", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    expect((await r.run(["grant", p.id, "--always"])).code).toBe(0);
    const rules = readStandingRules(r.harness);
    const first = rules.state === "present" ? (rules.rows[0]?.id ?? "") : "";
    const ended = await r.run(["supersede", p.id, "--reason", "decided-in-error"]);
    expect(ended.code).toBe(0);
    expect(ended.stdout).toContain(`standing rule ${first} ended`);
    const q = await park(root, "Write", { path: "notes/b.md" });
    expect((await r.run(["grant", q.id, "--always"])).code).toBe(0);
    const after = readStandingRules(r.harness);
    const second =
      after.state === "present" ? (after.rows.find((row) => row.id !== first)?.id ?? "") : "";
    const kept = await r.run(["supersede", q.id, "--reason", "policy-changed", "--json"]);
    expect(kept.code).toBe(0);
    expect((JSON.parse(kept.stdout) as { derivedRules?: unknown }).derivedRules).toEqual([
      {
        id: second,
        revoked: false,
        verb: `crewhaus approvals revoke ${second} --dir ${r.harness}`,
      },
    ]);
  }, 30_000);
});

describe("standing rules and requests to the owner", () => {
  test("a member's --always grants once and asks the owner, who answers it once", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "maintainer" }], hangarRoot);
    const p = await park(sessionsOf(r.harness));
    const asked = await r.run(["grant", p.id, "--always"], { identity: MEMBER_USER });
    expect(asked.code).toBe(0);
    expect(asked.stdout).toContain("asked the owner for Write(notes/a.md)");
    const record = foldReadOnly(sessionsOf(r.harness)).records[0];
    expect(record?.decision).toBe("grant");
    expect(record?.always).toBeUndefined();
    expect(existsSync(join(r.harness, ".crewhaus", "settings.json"))).toBe(false);
    const proposals = readProposals(r.harness);
    if (proposals.state !== "present") throw new Error(proposals.state);
    const proposal = proposals.rows[0];
    expect(proposal?.requiredClass).toBe("owner");
    expect(proposal?.terms.pattern).toBe("Write(notes/a.md)");
    const id = proposal?.id ?? "";

    const byMember = await r.run(["grant", id], { identity: MEMBER_USER });
    expect(byMember.code).toBe(51);
    const byOwner = await r.run(["grant", id]);
    expect(byOwner.code).toBe(0);
    const rules = readStandingRules(r.harness);
    expect(rules.state === "present" ? rules.rows.map((row) => row.pattern) : []).toEqual([
      "Write(notes/a.md)",
    ]);
    expect(rules.state === "present" ? rules.rows[0]?.cmd : undefined).toMatch(/^cmd_/);
    expect(JSON.parse(readFileSync(join(r.harness, ".crewhaus", "settings.json"), "utf8"))).toEqual(
      { permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/a.md)" }] } },
    );
    const again = await r.run(["grant", id]);
    expect(again.code).toBe(55);
    expect(receipts(r.harness).some((x) => x["kind"] === "rules.create")).toBe(true);
  }, 30_000);

  test("a wider glob is the owner's, at a terminal, confirmed by the tool's name", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    await park(root, "Write", { path: "notes/b.md" });
    const off = await r.run(["grant", p.id, "--always", "--pattern", "Write(notes/**)"]);
    expect(off.code).toBe(55);
    let asked = "";
    const done = await r.run(["grant", p.id, "--always", "--pattern", "Write(notes/**)"], {
      isTTY: () => true,
      ask: async (question) => {
        asked = question;
        return "Write";
      },
    });
    expect(done.code).toBe(0);
    expect(asked).toContain("Write");
    expect(done.stdout).toContain("also covers 2 approval(s)");
    expect(JSON.parse(readFileSync(join(r.harness, ".crewhaus", "settings.json"), "utf8"))).toEqual(
      { permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(notes/**)" }] } },
    );
  }, 30_000);

  test("the question for a wider rule prints the tool's name with controls as escapes", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    project(r.harness, owner, [], hangarRoot);
    const p = await park(sessionsOf(r.harness), `Write${PLANTED_TEXT}`);
    let asked = "";
    await r.run(["grant", p.id, "--always", "--pattern", "Write(notes/**)"], {
      isTTY: () => true,
      ask: async (question) => {
        asked = question;
        return "";
      },
    });
    expect(asked).toStartWith("Type the tool's name (Writestart\\u001b]52;c;");
    expect(asked).toEndWith("\\u{e0041}end) to make this wider rule: ");
    expect(rawMarks(asked)).toEqual([...noneRaw]);
  }, 30_000);

  test("revoking a rule is the owner's, and ends it", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "maintainer" }], hangarRoot);
    const p = await park(sessionsOf(r.harness));
    expect((await r.run(["grant", p.id, "--always"])).code).toBe(0);
    const rules = readStandingRules(r.harness);
    const id = rules.state === "present" ? (rules.rows[0]?.id ?? "") : "";
    expect((await r.run(["revoke", id], { identity: MEMBER_USER })).code).toBe(51);
    const revoked = await r.run(["revoke", id]);
    expect(revoked.code).toBe(0);
    const after = readStandingRules(r.harness);
    expect(after.state === "present" ? after.rows[0]?.state : undefined).toBe("revoked");
  }, 30_000);
});

describe("whole-tool allows no record keeps", () => {
  function tree(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (at: string): void => {
      for (const name of readdirSync(at)) {
        const path = join(at, name);
        if (statSync(path).isDirectory()) walk(path);
        else
          out[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
      }
    };
    walk(dir);
    return out;
  }

  test("rules lists one with its verb and writes nothing; only the owner removes it", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "maintainer" }], hangarRoot);
    writeFileSync(
      join(r.harness, ".crewhaus", "settings.json"),
      `${JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: "Bash" }] } })}\n`,
    );
    const before = tree(r.harness);
    const listed = await r.run(["rules"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("legacy broad allow: make it narrow, or remove it");
    expect(listed.stdout).toContain(`crewhaus approvals revoke --legacy Bash --dir ${r.harness}`);
    expect(tree(r.harness)).toEqual(before);
    expect((await r.run(["revoke", "--legacy", "Bash"], { identity: MEMBER_USER })).code).toBe(51);
    expect((await r.run(["revoke", "--legacy", "Bash"])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(r.harness, ".crewhaus", "settings.json"), "utf8"))).toEqual(
      { permissions: { rules: [] } },
    );
  }, 30_000);
});

// A folder's mode stops no one on Windows, and root writes whatever a mode says.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "while the approvals can't be locked, each act says so and changes nothing",
  async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    const folder = join(root, "approvals.d");
    const acts = [
      ["defer", p.id, "--until", "2099-01-01T00:00:00Z", "--reason", "scheduled"],
      ["supersede", p.id, "--reason", "other"],
    ];
    chmodSync(folder, 0o500);
    for (const argv of [["grant", p.id], ["deny", p.id], ...acts]) {
      const refused = await r.run(argv);
      expect([argv[0], refused.code, refused.stdout]).toEqual([argv[0], 52, ""]);
      expect(refused.stderr).toContain("this can't be written down now, so nothing was changed");
      expect(refused.stderr).toContain(".crewhaus/sessions/approvals.d/lock");
      expect(refused.stderr).not.toContain(r.harness);
    }
    chmodSync(folder, 0o700);
    expect(decisionClaims(root)).toEqual([]);
    for (const argv of acts) expect([argv[0], (await r.run(argv)).code]).toEqual([argv[0], 0]);
  },
  30_000,
);

describe("a command an agent's tool started", () => {
  test("decides nothing, and still lists", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    const before = readFileSync(join(root, "approvals.jsonl"));
    const env = { ...r.env, CREWHAUS_AGENT_TOOL: "Bash" };
    for (const argv of [
      ["grant", p.id],
      ["deny", p.id],
      ["supersede", p.id, "--reason", "other"],
      ["defer", p.id, "--until", "2099-01-01T00:00:00Z", "--reason", "scheduled"],
      ["revoke", mintId("rule")],
    ]) {
      const refused = await r.run(argv, { env });
      expect([argv[0], refused.code]).toEqual([argv[0], 51]);
      expect(refused.stderr).toContain("started by an agent's tool");
    }
    expect(readFileSync(join(root, "approvals.jsonl")).equals(before)).toBe(true);
    expect(decisionClaims(root)).toEqual([]);
    expect(receipts(r.harness)).toEqual([]);
    expect((await r.run(["list"], { env })).code).toBe(0);
    expect((await r.run(["rules"], { env })).code).toBe(0);
  }, 30_000);
});

describe("a command Home runs for someone it did not decide is the owner", () => {
  test("decides nothing and ends no rule, and still lists; one Home decided is the owner's decides", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    const before = readFileSync(join(root, "approvals.jsonl"));
    // What a run started through the API is told.
    const env = { ...r.env, ...homeSpawnEnv({}, undefined, {}) };
    for (const argv of [
      ["grant", p.id],
      ["grant", p.id, "--always"],
      ["deny", p.id],
      ["supersede", p.id, "--reason", "other"],
      ["defer", p.id, "--until", "2099-01-01T00:00:00Z", "--reason", "scheduled"],
      ["revoke", mintId("rule")],
      ["revoke", "--legacy", "Bash"],
    ]) {
      const refused = await r.run(argv, { env });
      expect([argv.join(" "), refused.code]).toEqual([argv.join(" "), 51]);
      expect(refused.stderr).toContain("run by Home for someone it did not decide is the owner");
    }
    expect(readFileSync(join(root, "approvals.jsonl")).equals(before)).toBe(true);
    expect(decisionClaims(root)).toEqual([]);
    expect(receipts(r.harness)).toEqual([]);
    expect((await r.run(["list"], { env })).code).toBe(0);
    expect((await r.run(["rules"], { env })).code).toBe(0);
    const owners = homeSpawnEnv({ needs: ["h.spec.edit.security"] }, undefined, {});
    expect((await r.run(["deny", p.id], { env: { ...r.env, ...owners } })).code).toBe(0);
  }, 30_000);
});

describe("one decision wins on every surface", () => {
  test("Home, the CLI and a daemon's own path on one approval: one decision, one claim, one line", async () => {
    const t = bootTestServer();
    try {
      const harness = join(t.harnessesRoot, "contested");
      mkdirSync(harness, { recursive: true });
      writeFileSync(join(harness, "crewhaus.yaml"), "name: contested\ntarget: cli\n");
      const reg = await t.api("/api/harnesses", {
        method: "POST",
        body: JSON.stringify({ dir: harness }),
      });
      const hrn = (reg.body["entry"] as { id: string }).id;
      const root = sessionsOf(harness);
      const p = await park(root);
      const r = rig(join(tmp("approvals-cli-home-"), "hangar"), harness);
      let others: Promise<readonly [number, string]> | undefined;
      let fired = false;
      _setApprovalSeamsForTest({
        afterFold: () => {
          if (fired) return;
          fired = true;
          others = Promise.all([
            t
              .api(`/api/h/${hrn}/approvals/${p.id}/deny`, { method: "POST", body: "{}" })
              .then((res) => res.status),
            createPendingApprovalStore({ rootDir: root })
              .decide(
                p.id,
                { choice: "deny", actor: {}, via: "slack" },
                { authorize: principalAuthorizer(harness, {}) },
              )
              .then((answer) => answer.outcome),
          ]);
        },
      });
      const cli = await r.run(["grant", p.id]);
      const [home, daemon] = (await others) ?? [0, ""];
      expect(cli.code).toBe(0);
      expect(home).toBe(409);
      expect(daemon).toBe("already-decided");
      expect(decisionClaims(root)).toEqual([`${p.id}.json`]);
      expect(decideLines(root, p.id)).toBe(1);
      expect(foldReadOnly(root).records[0]?.decision).toBe("grant");
    } finally {
      await t.stop();
    }
  }, 40_000);
});

describe("the manager-hook reading the floor uses", () => {
  test("equals harness-supervisor's parse and resolve, declaration by declaration", () => {
    const harness = tmp("approvals-hooks-");
    const table: unknown[] = [
      "./prep.sh",
      "  ./prep.sh --flag  ",
      "../tools/prep.sh",
      "/abs/prep.sh",
      "make",
      "bun scripts/post.ts",
      ["bun", "scripts/post.ts"],
      ["./bin/x", " a ", "", 3, "b"],
      ["  ", ""],
      [],
      "",
      "   ",
      7,
      null,
      { argv: ["x"] },
    ];
    for (const declared of table) {
      const parsed = parseManagerHook(declared);
      const expected =
        parsed === undefined
          ? undefined
          : [resolveHookCommand(harness, parsed.argv[0] as string), ...parsed.argv.slice(1)];
      expect([declared, managerHookArgv(declared, harness)]).toEqual([declared, expected]);
    }
  });
});

describe("permissions suggest --apply on a harness with an approver list", () => {
  test("is the owner's: a linked maintainer is refused and the file stays as it was", async () => {
    const { hangarRoot, owner } = await home();
    const r = rig(hangarRoot);
    const member = linkMember(hangarRoot, MEMBER_USER, owner);
    project(r.harness, owner, [{ principal: member, decide: "maintainer" }], hangarRoot);
    const settings = join(r.harness, ".crewhaus", "settings.json");
    writeFileSync(settings, `${JSON.stringify({ hooks: [] })}\n`);
    const before = readFileSync(settings);
    let said = "";
    const deps = (identity: LocalIdentity) => ({
      control: directControl({ env: r.env, identity }),
      identity,
      stderr: (text: string) => {
        said += text;
      },
    });
    expect(settingsApplyGate(r.harness, deps(MEMBER_USER))).toBe(51);
    expect(said).toContain("Needs the owner.");
    expect(settingsApplyGate(r.harness, deps(OWNER_USER))).toBeUndefined();
    expect(readFileSync(settings).equals(before)).toBe(true);
  }, 30_000);

  test("with no list it is the Home's owner's, and the file keeps its bytes for anyone else", async () => {
    const { hangarRoot, owner } = await home();
    linkMember(hangarRoot, MEMBER_USER, owner);
    const r = rig(hangarRoot);
    const settings = join(r.harness, ".crewhaus", "settings.json");
    mkdirSync(join(r.harness, ".crewhaus"), { recursive: true });
    writeFileSync(settings, "{}\n");
    const gate = (at: string, identity: LocalIdentity) =>
      settingsApplyGate(r.harness, {
        control: directControl({ env: { ...r.env, CREWHAUS_HANGAR_ROOT: at }, identity }),
        identity,
        stderr: () => {},
      });
    expect(gate(hangarRoot, OWNER_USER)).toBeUndefined();
    for (const other of [MEMBER_USER, STRANGER]) expect(gate(hangarRoot, other)).toBe(51);
    // A computer whose Home knows nobody is its local user's.
    expect(gate(join(tmp("approvals-nobody-"), "hangar"), STRANGER)).toBeUndefined();

    // The same for a rule made from a request.
    const p = await park(sessionsOf(r.harness));
    const asked = await r.run(["grant", p.id, "--always"], { identity: MEMBER_USER });
    expect(asked.code).toBe(0);
    expect(readFileSync(settings, "utf8")).toBe("{}\n");
    const rules = readStandingRules(r.harness);
    expect(rules.state === "present" ? rules.rows : []).toEqual([]);
    const proposals = readProposals(r.harness);
    expect(proposals.state === "present" && proposals.rows.length).toBe(1);

    writeFileSync(join(hangarRoot, "access", "grants.jsonl"), "{not json\n");
    expect(gate(hangarRoot, OWNER_USER)).toBe(51);
  }, 30_000);
});

describe("a deferral is a receipted command", () => {
  const lines = (harness: string, id: string): Record<string, unknown>[] => {
    const dir = commandsLedgerOf(harness).records;
    const base = join(harness, "dir" in dir ? dir.dir : "");
    if (!existsSync(base)) return [];
    return readdirSync(base)
      .sort()
      .flatMap((name) => readFileSync(join(base, name), "utf8").split("\n"))
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row["id"] === id);
  };
  const deferLines = (root: string, id: string): number => {
    const dir = join(root, "approvals.d", "decisions");
    if (!existsSync(dir)) return 0;
    return readdirSync(dir)
      .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
      .filter((line) => line.includes('"event":"defer"') && line.includes(id)).length;
  };

  test("a defer writes one receipt, accepted then succeeded, beside its decision-log line", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    const done = await r.run([
      "defer",
      p.id,
      "--until",
      "2099-01-01T00:00:00Z",
      "--reason",
      "scheduled",
      "--dir",
      r.harness,
    ]);
    expect(done.code).toBe(0);
    const deferReceipts = receipts(r.harness).filter((x) => x["kind"] === "decisions.defer");
    expect(deferReceipts).toHaveLength(1);
    const id = String(deferReceipts[0]?.["id"]);
    expect(lines(r.harness, id).map((row) => row["state"])).toEqual(["accepted", "succeeded"]);
    expect(deferLines(root, p.id)).toBe(1);
  }, 30_000);

  test("a refused defer (an expired request) writes one rejected receipt and exits 55", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const root = sessionsOf(r.harness);
    const p = await park(root);
    // The request's own deadline has passed.
    await createPendingApprovalStore({ rootDir: root }).persist({
      ...p,
      id: generateApprovalId(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    } as PendingApproval);
    const expired = foldReadOnly(root).records.find((x) => x.id !== p.id);
    if (expired === undefined) throw new Error("no expired request");
    const refused = await r.run([
      "defer",
      expired.id,
      "--until",
      "2099-01-01T00:00:00Z",
      "--reason",
      "scheduled",
      "--dir",
      r.harness,
    ]);
    expect(refused.code).toBe(55);
    const rows = receipts(r.harness).filter((x) => x["kind"] === "decisions.defer");
    expect(rows.map((x) => x["state"])).toEqual(["rejected"]);
    expect(lines(r.harness, String(rows[0]?.["id"])).map((row) => row["state"])).toEqual([
      "accepted",
      "rejected",
    ]);
    expect(deferLines(root, expired.id)).toBe(0);
  }, 30_000);

  test("argument errors write nothing and keep their exit", async () => {
    const { hangarRoot } = await home();
    const r = rig(hangarRoot);
    const p = await park(sessionsOf(r.harness));
    const missing = await r.run(["defer", p.id, "--reason", "scheduled", "--dir", r.harness]);
    expect(missing.code).toBe(1);
    const badReason = await r.run([
      "defer",
      p.id,
      "--until",
      "2099-01-01T00:00:00Z",
      "--reason",
      "because",
      "--dir",
      r.harness,
    ]);
    expect(badReason.code).toBe(1);
    expect(receipts(r.harness)).toEqual([]);
  }, 30_000);
});
