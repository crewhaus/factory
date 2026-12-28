/**
 * Loop contract 0.4 (Batch C, G11) — `crewhaus approvals list|show|grant|deny`.
 * Unit tests for the pure formatters, plus an end-to-end CLI drive over a real
 * file-backed approvals store seeded in a tmp cwd.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingApproval } from "@crewhaus/session-store";
import { PLANTED, PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import {
  alreadyDecidedMessage,
  approvalStatus,
  formatApprovalAge,
  formatApprovalDetail,
  formatApprovalsTable,
  withdrawnMessage,
} from "./approvals-cli";

function approval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: "appr_00000000deadbeef",
    toolName: "Bash",
    inputHash: "a".repeat(64),
    input: { command: "ls -la" },
    runId: "run_1",
    sessionId: "sess_00000000deadbeef",
    surface: "single-turn",
    createdAt: "2026-07-17T00:00:00.000Z",
    ...overrides,
  };
}

describe("approvalStatus", () => {
  test("derives from decision + consumedAt", () => {
    expect(approvalStatus(approval())).toBe("pending");
    expect(approvalStatus(approval({ decision: "grant" }))).toBe("granted");
    expect(approvalStatus(approval({ decision: "deny" }))).toBe("denied");
    expect(
      approvalStatus(approval({ decision: "grant", consumedAt: "2026-07-17T01:00:00.000Z" })),
    ).toBe("consumed");
  });

  test("a replaced request is superseded, whatever it said before", () => {
    expect(
      approvalStatus(
        approval({ decision: "grant", always: true, supersededBy: "appr_00000000000000f1" }),
      ),
    ).toBe("superseded");
  });
});

describe("formatApprovalAge", () => {
  const now = Date.parse("2026-07-17T00:00:00.000Z");
  test("renders coarse relative ages", () => {
    expect(formatApprovalAge("2026-07-17T00:00:00.000Z", now)).toBe("0s");
    expect(formatApprovalAge("2026-07-16T23:59:30.000Z", now)).toBe("30s");
    expect(formatApprovalAge("2026-07-16T23:55:00.000Z", now)).toBe("5m");
    expect(formatApprovalAge("2026-07-16T21:00:00.000Z", now)).toBe("3h");
    expect(formatApprovalAge("2026-07-14T00:00:00.000Z", now)).toBe("3d");
    expect(formatApprovalAge("not-a-date", now)).toBe("?");
  });
});

describe("formatApprovalsTable", () => {
  test("empty → friendly line", () => {
    expect(formatApprovalsTable([])).toContain("no approvals recorded");
  });

  test("renders a header + row + resolve hint", () => {
    const out = formatApprovalsTable([approval()], Date.parse("2026-07-17T00:00:00.000Z"));
    expect(out).toContain("ID");
    expect(out).toContain("STATUS");
    expect(out).toContain("appr_00000000deadbeef");
    expect(out).toContain("pending");
    expect(out).toContain("Bash");
    expect(out).toContain("crewhaus approvals grant|deny <id>");
  });
});

describe("formatApprovalDetail", () => {
  test("includes the verbatim input and resolution fields", () => {
    const out = formatApprovalDetail(
      approval({ decision: "grant", decidedBy: "max", decidedAt: "2026-07-17T00:05:00.000Z" }),
      Date.parse("2026-07-17T00:10:00.000Z"),
    );
    expect(out).toContain("id:");
    expect(out).toContain("appr_00000000deadbeef");
    expect(out).toContain("status:");
    expect(out).toContain("granted");
    expect(out).toContain("decidedBy:");
    expect(out).toContain("max");
    expect(out).toContain("input:");
    expect(out).toContain("ls -la");
  });

  test("shows what replaced it, a deferral, and the lines that tried to change it", () => {
    const out = formatApprovalDetail(
      approval({
        decision: "deny",
        supersededBy: "appr_00000000000000f1",
        supersededReason: "decided-in-error",
        deferredUntil: "2026-07-18T09:00:00.000Z",
      }),
      Date.parse("2026-07-17T00:10:00.000Z"),
      { ignored: 2 },
    );
    expect(out).toContain("replacedBy: appr_00000000000000f1 (decided-in-error)");
    expect(out).toContain("deferred:   until 2026-07-18T09:00:00.000Z");
    expect(out).toContain("2 later lines tried to change this decision and were ignored");
    expect(formatApprovalDetail(approval())).not.toContain("ignored");
  });

  test("a request withdrawn because its run was cancelled says so, and names no request to decide", () => {
    const run = "run_01m7703cs8jjkenyccysbb1s7v";
    const withdrawn = approval({
      decision: "grant",
      supersededBy: run,
      supersededReason: "run-cancelled",
    });
    const out = formatApprovalDetail(withdrawn);
    expect(out).toContain(`withdrawn:  run ${run} was cancelled`);
    expect(out).not.toContain("replacedBy");
    const message = alreadyDecidedMessage(withdrawn.id, withdrawn);
    expect(message).toContain("withdrawn when its run was cancelled");
    expect(message).not.toContain("crewhaus approvals");
    expect(message).not.toContain(run);
    expect(withdrawnMessage(withdrawn.id, withdrawn)).toBe(message);
    // A replaced request still names the one to decide instead.
    const replaced = approval({ supersededBy: "appr_00000000000000f1", supersededReason: "other" });
    expect(withdrawnMessage(replaced.id, replaced)).toBeUndefined();
    expect(alreadyDecidedMessage(replaced.id, replaced)).toContain(
      "crewhaus approvals grant|deny appr_00000000000000f1",
    );
  });

  test("notes a missing input", () => {
    const out = formatApprovalDetail(approval({ input: undefined }));
    expect(out).toContain("(not recorded)");
  });

  test("shows where the call lands, which is what a grant covers", () => {
    const out = formatApprovalDetail(
      approval({
        toolName: "Write",
        input: { path: "pub/link/x.md", content: "x" },
        places: [{ path: "pub/link/x.md", at: ["/ws/public/x.md"] }],
      }),
    );
    expect(out).toContain("lands at:\n  pub/link/x.md -> /ws/public/x.md\n");
    // A record written before 0.7.1 bound approvals has no places to show.
    expect(formatApprovalDetail(approval())).not.toContain("lands at:");
  });

  test("a park asked again names the approval it stands in for, and where that one landed", () => {
    const out = formatApprovalDetail(
      approval({
        toolName: "Write",
        input: { path: "pub/link/x.md", content: "x" },
        places: [{ path: "pub/link/x.md", at: ["/ws/secrets/x.md"] }],
        supersedes: {
          id: "appr_00000000000000aa",
          decision: "grant",
          places: [{ path: "pub/link/x.md", at: ["/ws/public/x.md"] }],
        },
      }),
    );
    expect(out).toContain(
      "lands at:\n  pub/link/x.md -> /ws/secrets/x.md\nasked again: approval appr_00000000000000aa was granted where the call landed at:\n  pub/link/x.md -> /ws/public/x.md\n",
    );
    // Standing in for a park still waiting, made before places were recorded.
    expect(
      formatApprovalDetail(approval({ supersedes: { id: "appr_00000000000000aa" } })),
    ).toContain(
      "asked again: approval appr_00000000000000aa was requested for the input as written\n",
    );
    expect(formatApprovalDetail(approval())).not.toContain("asked again");
  });
});

// ---------- CLI integration ----------

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

let cwd = "";
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "approvals-cli-test-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

async function runCli(args: ReadonlyArray<string>): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** Persist a pending approval through the real store so the CLI reads it back. */
async function seedApproval(id: string, toolName = "Bash"): Promise<void> {
  const { createPendingApprovalStore, hashApprovalInput } = await import("@crewhaus/session-store");
  const store = createPendingApprovalStore({ rootDir: join(cwd, ".crewhaus", "sessions") });
  const input = { command: "ls -la" };
  await store.persist({
    id,
    toolName,
    inputHash: hashApprovalInput(toolName, input),
    input,
    runId: "run_1",
    sessionId: "sess_00000000deadbeef",
    surface: "single-turn",
    createdAt: new Date().toISOString(),
  });
}

// Each of these starts the command line, most of them several times:
// the limit is only a guard against a hang.
describe("crewhaus approvals (CLI)", () => {
  const ID = "appr_00000000deadbeef";

  test("list shows a seeded pending approval; empty is friendly", async () => {
    const empty = await runCli(["approvals", "list"]);
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toContain("no approvals recorded");

    await seedApproval(ID);
    const listed = await runCli(["approvals", "list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain(ID);
    expect(listed.stdout).toContain("pending");
  }, 90_000);

  test("show prints detail incl. the tool input; --json is machine-readable", async () => {
    await seedApproval(ID);
    const shown = await runCli(["approvals", "show", ID]);
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toContain("ls -la");

    const asJson = await runCli(["approvals", "show", ID, "--json"]);
    const parsed = JSON.parse(asJson.stdout) as PendingApproval;
    expect(parsed.id).toBe(ID);
    expect(parsed.toolName).toBe("Bash");
  }, 90_000);

  test("grant records a one-shot decision surfaced on the next list", async () => {
    await seedApproval(ID);
    const granted = await runCli(["approvals", "grant", ID, "--by", "max"]);
    expect(granted.exitCode).toBe(0);
    expect(granted.stdout).toContain("granted");
    expect(granted.stdout).toContain("one-shot");

    const listed = await runCli(["approvals", "list"]);
    expect(listed.stdout).toContain("granted");
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    const parsed = JSON.parse(shown.stdout) as PendingApproval;
    expect(parsed.decision).toBe("grant");
    expect(parsed.decidedBy).toBe("max");
  }, 90_000);

  test("the first decision wins: a deny after a grant is refused and names the way to change it", async () => {
    await seedApproval(ID);
    expect((await runCli(["approvals", "grant", ID, "--by", "max"])).exitCode).toBe(0);
    const denied = await runCli(["approvals", "deny", ID, "--by", "eve"]);
    expect(denied.exitCode).toBe(55);
    expect(denied.stderr).toContain(`${ID} was already granted`);
    expect(denied.stderr).toContain(`crewhaus approvals supersede ${ID} --reason <code>`);
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    const parsed = JSON.parse(shown.stdout) as PendingApproval;
    expect(parsed.decision).toBe("grant");
    expect(parsed.decidedBy).toBe("max");
    expect(parsed.decidedVia).toBe("cli");
  }, 90_000);

  test("supersede replaces a decision with a fresh request, which is then decided", async () => {
    await seedApproval(ID);
    await runCli(["approvals", "deny", ID]);
    const bad = await runCli(["approvals", "supersede", ID, "--reason", "because"]);
    expect(bad.exitCode).toBe(55);
    expect(bad.stderr).toContain("decided-in-error, policy-changed, other");
    const replaced = await runCli([
      "approvals",
      "supersede",
      ID,
      "--reason",
      "decided-in-error",
      "--json",
    ]);
    expect(replaced.exitCode).toBe(0);
    const { record, fresh } = JSON.parse(replaced.stdout) as {
      record: PendingApproval;
      fresh: PendingApproval;
    };
    expect(record.supersededBy).toBe(fresh.id);
    expect(fresh.supersedes).toEqual({ id: ID, decision: "deny" });
    const listed = await runCli(["approvals", "list"]);
    expect(listed.stdout).toContain("superseded");
    expect((await runCli(["approvals", "grant", fresh.id])).exitCode).toBe(0);
    const again = await runCli(["approvals", "supersede", ID, "--reason", "other"]);
    expect(again.exitCode).toBe(55);
    expect(again.stderr).toContain("cannot be replaced");
    // Six starts of the CLI, one after another.
  }, 90_000);

  test("a request withdrawn by its run's cancel: grant and supersede refuse it, and name no verb", async () => {
    await seedApproval(ID);
    const { createPendingApprovalStore } = await import("@crewhaus/session-store");
    const { mintRunId } = await import("@crewhaus/control-contract");
    const store = createPendingApprovalStore({ rootDir: join(cwd, ".crewhaus", "sessions") });
    const run = mintRunId();
    expect(
      (await store.supersedeRun([run, "run_1"], { reason: "run-cancelled" })).superseded,
    ).toEqual([ID]);
    const shown = await runCli(["approvals", "show", ID]);
    expect(shown.stdout).toContain(`withdrawn:  run ${run} was cancelled`);
    const granted = await runCli(["approvals", "grant", ID]);
    expect(granted.exitCode).toBe(55);
    expect(granted.stderr).toContain("withdrawn when its run was cancelled");
    expect(granted.stderr).not.toContain("approvals grant|deny");
    const replaced = await runCli(["approvals", "supersede", ID, "--reason", "other"]);
    expect(replaced.exitCode).toBe(55);
    expect(replaced.stderr).toContain("withdrawn when its run was cancelled");
    expect(replaced.stderr).not.toContain(run);
  }, 90_000);

  test("defer marks a waiting request, and refuses a time without an offset", async () => {
    await seedApproval(ID);
    const offsetless = await runCli([
      "approvals",
      "defer",
      ID,
      "--until",
      "2099-01-01T09:00:00",
      "--reason",
      "scheduled",
    ]);
    expect(offsetless.exitCode).toBe(1);
    expect(offsetless.stderr).toContain("no UTC offset");
    const badReason = await runCli([
      "approvals",
      "defer",
      ID,
      "--until",
      "2099-01-01T09:00:00Z",
      "--reason",
      "busy",
    ]);
    expect(badReason.exitCode).toBe(1);
    expect(badReason.stderr).toContain("awaiting-information");
    const deferred = await runCli([
      "approvals",
      "defer",
      ID,
      "--until",
      "2099-01-01T09:00:00Z",
      "--reason",
      "scheduled",
    ]);
    expect(deferred.exitCode).toBe(0);
    expect(deferred.stdout).toContain("deferred");
    const shown = await runCli(["approvals", "show", ID]);
    expect(shown.stdout).toContain("until 2099-01-01T09:00:00.000Z");
    expect(shown.stdout).toContain("pending");
  }, 90_000);

  test("list and show leave the approvals file byte-identical", async () => {
    await seedApproval(ID);
    await runCli(["approvals", "grant", ID]);
    const file = join(cwd, ".crewhaus", "sessions", "approvals.jsonl");
    const before = readFileSync(file);
    await runCli(["approvals", "list"]);
    await runCli(["approvals", "show", ID]);
    expect(readFileSync(file).equals(before)).toBe(true);
  }, 90_000);

  test("deny records a deny decision", async () => {
    await seedApproval(ID);
    const denied = await runCli(["approvals", "deny", ID]);
    expect(denied.exitCode).toBe(0);
    expect(denied.stdout).toContain("denied");
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    expect((JSON.parse(shown.stdout) as PendingApproval).decision).toBe("deny");
  }, 90_000);

  test("grant/deny/show of an unknown id fails cleanly", async () => {
    const unknown = "appr_0000000000000000";
    const grant = await runCli(["approvals", "grant", unknown]);
    expect(grant.exitCode).toBe(55);
    expect(grant.stderr).toContain(`no approval "${unknown}"`);
    const show = await runCli(["approvals", "show", unknown]);
    expect(show.exitCode).toBe(1);
  }, 90_000);

  test("a malformed id is rejected with the store's message", async () => {
    const { exitCode, stderr } = await runCli(["approvals", "grant", "not-an-id"]);
    expect(exitCode).toBe(55);
    expect(stderr).toContain("invalid approvalId");
  }, 90_000);

  test("an unknown action is rejected", async () => {
    const { exitCode, stderr } = await runCli(["approvals", "bogus"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("approvals action must be one of");
  }, 90_000);

  test("bare and --help both print usage (exit 0)", async () => {
    for (const args of [["approvals"], ["approvals", "--help"]]) {
      const { exitCode, stdout } = await runCli(args);
      expect(exitCode).toBe(0);
      expect(stdout).toContain("usage: crewhaus approvals list|show|grant|deny|supersede|defer");
    }
  }, 90_000);

  test("--dir points at another harness root", async () => {
    await seedApproval(ID);
    // Run from a sibling dir, pointing --dir back at the seeded harness.
    const sibling = mkdtempSync(join(tmpdir(), "approvals-sibling-"));
    try {
      const proc = Bun.spawn([process.execPath, CLI_PATH, "approvals", "list", "--dir", cwd], {
        cwd: sibling,
        env: { PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      expect(stdout).toContain(ID);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  }, 90_000);

  test("grant --always records the grant and the narrow standing rule for the call", async () => {
    await seedApproval(ID);
    const granted = await runCli(["approvals", "grant", ID, "--always", "--by", "max"]);
    expect(granted.exitCode).toBe(0);
    expect(granted.stdout).toContain("granted");
    expect(granted.stdout).toContain("standing rule rule_");
    expect(granted.stdout).toContain("crewhaus approvals revoke rule_");
    expect(granted.stdout).not.toContain("one-shot");

    // The settings file carries exactly the approved call, in the shape buildRuleSet reads.
    const settings = JSON.parse(readFileSync(join(cwd, ".crewhaus", "settings.json"), "utf8")) as {
      permissions: { rules: Array<{ type: string; pattern: string }> };
    };
    expect(settings.permissions.rules).toEqual([{ type: "alwaysAllow", pattern: "Bash(ls -la)" }]);

    // The record carries always, and the display status says so.
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    const parsed = JSON.parse(shown.stdout) as PendingApproval;
    expect(parsed.decision).toBe("grant");
    expect(parsed.always).toBe(true);
    const listed = await runCli(["approvals", "list"]);
    expect(listed.stdout).toContain("granted-always");
    const rules = await runCli(["approvals", "rules"]);
    expect(rules.exitCode).toBe(0);
    expect(rules.stdout).toContain("Bash(ls -la)");
  }, 90_000);

  test("a second grant --always for the same call shares its settings entry", async () => {
    await seedApproval(ID);
    const other = "appr_00000000feedface";
    await seedApproval(other);
    expect((await runCli(["approvals", "grant", ID, "--always"])).exitCode).toBe(0);
    const second = await runCli(["approvals", "grant", other, "--always"]);
    expect(second.exitCode).toBe(0);
    const settings = JSON.parse(readFileSync(join(cwd, ".crewhaus", "settings.json"), "utf8")) as {
      permissions: { rules: unknown[] };
    };
    expect(settings.permissions.rules).toHaveLength(1);
    const listed = JSON.parse((await runCli(["approvals", "rules", "--json"])).stdout) as {
      rules: unknown[];
    };
    expect(listed.rules).toHaveLength(2);
  }, 90_000);

  test("--always keeps unrelated settings.json keys", async () => {
    mkdirSync(join(cwd, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(cwd, ".crewhaus", "settings.json"),
      `${JSON.stringify({ hooks: { "pre-tool": [] } }, null, 2)}\n`,
    );
    await seedApproval(ID);
    const granted = await runCli(["approvals", "grant", ID, "--always"]);
    expect(granted.exitCode).toBe(0);
    const settings = JSON.parse(readFileSync(join(cwd, ".crewhaus", "settings.json"), "utf8")) as {
      hooks: unknown;
      permissions: { rules: Array<{ pattern: string }> };
    };
    expect(settings.hooks).toEqual({ "pre-tool": [] });
    expect(settings.permissions.rules[0]?.pattern).toBe("Bash(ls -la)");
  }, 90_000);

  test("--always on a call no rule can name decides nothing", async () => {
    await seedApproval(ID, "log_knowledge_gap");
    const refused = await runCli(["approvals", "grant", ID, "--always"]);
    expect(refused.exitCode).toBe(55);
    expect(refused.stderr).toContain("no standing rule can name this call");
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    expect((JSON.parse(shown.stdout) as PendingApproval).decision).toBeUndefined();
    expect(existsSync(join(cwd, ".crewhaus", "settings.json"))).toBe(false);
  }, 90_000);

  test("--days outside 1-365 is refused before anything is decided", async () => {
    await seedApproval(ID);
    for (const days of ["0", "366", "two"]) {
      const refused = await runCli(["approvals", "grant", ID, "--always", "--days", days]);
      expect(refused.exitCode).toBe(55);
    }
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    expect((JSON.parse(shown.stdout) as PendingApproval).decision).toBeUndefined();
  }, 90_000);

  test("#383 — --always with a CREWHAUS_SESSION_DIR-located store and no harness here fails closed", async () => {
    // Seed the store in a RELOCATED root — the env var finds it, but the
    // operator's cwd is not a harness, so there is none to keep the rule in.
    const relocated = mkdtempSync(join(tmpdir(), "approvals-relocated-"));
    try {
      const { createPendingApprovalStore, hashApprovalInput } = await import(
        "@crewhaus/session-store"
      );
      const relocatedStore = createPendingApprovalStore({ rootDir: relocated });
      await relocatedStore.persist({
        id: ID,
        toolName: "log_knowledge_gap",
        inputHash: hashApprovalInput("log_knowledge_gap", { gap: "x" }),
        input: { gap: "x" },
        runId: "run_1",
        sessionId: "sess_00000000deadbeef",
        surface: "channel",
        createdAt: new Date().toISOString(),
      });
      const proc = Bun.spawn([process.execPath, CLI_PATH, "approvals", "grant", ID, "--always"], {
        cwd,
        env: { PATH: process.env["PATH"] ?? "", CREWHAUS_SESSION_DIR: relocated },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(exitCode).toBe(55);
      expect(stderr).toContain("Run this in the harness's folder");
      // Fails BEFORE recording anything: still pending, and no rule written.
      const record = (await relocatedStore.list()).find((a) => a.id === ID);
      expect(record?.decision).toBeUndefined();
      expect(existsSync(join(cwd, ".crewhaus", "settings.json"))).toBe(false);
    } finally {
      rmSync(relocated, { recursive: true, force: true });
    }
  }, 90_000);

  test("#383 — deny --always is rejected", async () => {
    await seedApproval(ID);
    const { exitCode, stderr } = await runCli(["approvals", "deny", ID, "--always"]);
    expect(exitCode).toBe(55);
    expect(stderr).toContain("--always applies only");
    // Nothing was decided or written.
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    expect((JSON.parse(shown.stdout) as PendingApproval).decision).toBeUndefined();
    expect(existsSync(join(cwd, ".crewhaus", "settings.json"))).toBe(false);
  }, 90_000);

  test("a malformed settings.json refuses --always before anything is decided", async () => {
    mkdirSync(join(cwd, ".crewhaus"), { recursive: true });
    writeFileSync(join(cwd, ".crewhaus", "settings.json"), "{broken");
    await seedApproval(ID);
    const { exitCode, stderr } = await runCli(["approvals", "grant", ID, "--always"]);
    expect(exitCode).toBe(55);
    expect(stderr).toContain("settings");
    // Nothing was decided, and the unparseable file is untouched.
    const shown = await runCli(["approvals", "show", ID, "--json"]);
    expect((JSON.parse(shown.stdout) as PendingApproval).decision).toBeUndefined();
    expect(readFileSync(join(cwd, ".crewhaus", "settings.json"), "utf8")).toBe("{broken");
  }, 90_000);
});

describe("what an approval holds prints with its controls escaped", () => {
  const planted = approval({
    toolName: `Write${PLANTED[0]}${PLANTED[3]}`,
    sessionId: `sess_${PLANTED[1]}${PLANTED[4]}`,
    input: { path: PLANTED_TEXT, note: "two\nlines" },
    places: [{ path: `notes/${PLANTED[2]}${PLANTED[5]}`, at: [`/tmp/${PLANTED[6]}`] }],
  } as Partial<PendingApproval>);

  test("formatApprovalsTable: no raw control, and the columns still line up", () => {
    const table = formatApprovalsTable(
      [planted, approval({ id: "appr_00000000feedface" })],
      Date.parse("2026-07-17T00:05:00.000Z"),
    );
    expect(rawMarks(table)).toEqual([...noneRaw]);
    const [header, first, second] = table.split("\n");
    expect(first).toContain("Write\\u001b]52;c;Y2xpcA==\\u0007\\u202e");
    // Every column starts where the header's does.
    for (const column of ["STATUS", "TOOL", "SURFACE", "AGE", "SESSION"]) {
      const at = header?.indexOf(column) ?? -1;
      expect(at).toBeGreaterThan(-1);
      expect(first?.[at - 1]).toBe(" ");
      expect(first?.[at]).not.toBe(" ");
      expect(second?.[at]).not.toBe(" ");
    }
  });

  test("formatApprovalDetail: no raw control, and one field per line", () => {
    const detail = formatApprovalDetail(planted, Date.parse("2026-07-17T00:05:00.000Z"));
    expect(rawMarks(detail)).toEqual([...noneRaw]);
    const lines = detail.trimEnd().split("\n");
    expect(lines.filter((l) => l.startsWith("tool:"))).toEqual([
      "tool:       Write\\u001b]52;c;Y2xpcA==\\u0007\\u202e",
    ]);
    expect(lines.filter((l) => l.startsWith("session:"))).toEqual([
      "session:    sess_\\u001b]0;pwned\\u0007\\u200b",
    ]);
    expect(lines).toContain("  notes/\\u009b31m\\u034f -> /tmp/\\u{e0041}");
    // The input is still printed as indented JSON, one key per line.
    expect(lines.some((l) => l.startsWith('    "path": "start\\u001b]52'))).toBe(true);
    expect(lines).toContain('    "note": "two\\nlines"');
  });
});
