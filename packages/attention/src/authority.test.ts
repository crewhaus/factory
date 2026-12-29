/**
 * The agreement in the inbox (#517): the avoidable-ask count read from each park's stamps,
 * the snapshot Home's sweep keeps, and the two owner producers that read it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AttentionItem, mintId } from "@crewhaus/control-contract";
import { casAppend, deploymentsLedger, writeIndexRecord } from "@crewhaus/control-records";
import { createDecisions } from "@crewhaus/control-service";
import type { PendingApproval } from "@crewhaus/session-store";
import { harnessDir, tempRoot, testFacts, withMembers } from "./__test__/fleet";
import { type ActDeps, resolveItem } from "./act";
import { approvalFactOf } from "./adapters/approvals";
import {
  _resetAuthorityProducersForTest,
  conflictItems,
  growthItems,
  registerAuthorityProducers,
} from "./authority-producers";
import {
  type AuthoritySnapshot,
  authoritySnapshotRecord,
  authoritySnapshotRel,
  gatherAuthority,
  parseAuthoritySnapshot,
  readAuthoritySnapshot,
} from "./authority-snapshot";
import { assembleInbox, foldHarness } from "./fold";
import { metricsOf } from "./metrics";
import { _resetProducersForTest } from "./producers";
import type { ItemContext, MetricDecision } from "./types";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const window = { since: NOW - 86_400_000, now: NOW };

describe("asks the agreement would have allowed", () => {
  const REV = `sha256:${"3".repeat(64)}`;
  const ask = (over: Partial<MetricDecision>): MetricDecision => ({
    kind: "permission",
    createdAt: at(NOW - 60_000),
    ...over,
  });

  test("a stamped ask its own allows cover is counted; one they do not cover is not", () => {
    const body = metricsOf(
      {
        items: [],
        decisions: [
          ask({ actionClass: "draft", classAllows: true, agreementRevision: REV }),
          ask({ actionClass: "publish", agreementRevision: REV }),
        ],
      },
      window,
    );
    expect(body.avoidableAsks).toBe(1);
  });

  test("no stamped ask in the window is not measured, never zero", () => {
    expect(metricsOf({ items: [], decisions: [ask({})] }, window).avoidableAsks).toBeNull();
    expect(
      metricsOf(
        {
          items: [],
          decisions: [
            ask({
              actionClass: "draft",
              classAllows: true,
              agreementRevision: REV,
              createdAt: at(NOW - 2 * 86_400_000),
            }),
          ],
        },
        window,
      ).avoidableAsks,
    ).toBeNull();
    // A class alone is stamped on every park, agreement or not: with no agreement it is
    // not measured.
    expect(
      metricsOf({ items: [], decisions: [ask({ actionClass: "draft" })] }, window).avoidableAsks,
    ).toBeNull();
    expect(
      metricsOf(
        { items: [], decisions: [ask({ actionClass: "draft", agreementRevision: REV })] },
        window,
      ).avoidableAsks,
    ).toBe(0);
  });

  test("the approvals adapter reads both stamps from the parked record", () => {
    const record = {
      id: "appr_0123456789abcdef",
      toolName: "Write",
      inputHash: "0".repeat(64),
      runId: "run_abcd1234",
      sessionId: "sess_00000000000000aa",
      surface: "single-turn",
      createdAt: at(NOW),
      actionClass: "draft",
      classAllows: true,
      agreementRevision: `sha256:${"4".repeat(64)}`,
    } as unknown as PendingApproval;
    expect(approvalFactOf(record)).toMatchObject({
      actionClass: "draft",
      classAllows: true,
      agreementRevision: `sha256:${"4".repeat(64)}`,
    });
    const plain = approvalFactOf({
      ...record,
      actionClass: "nonsense",
      classAllows: "yes",
      agreementRevision: "not a revision",
    } as never);
    expect(plain).not.toHaveProperty("actionClass");
    expect(plain).not.toHaveProperty("classAllows");
    expect(plain).not.toHaveProperty("agreementRevision");
  });
});

const SNAPSHOT: AuthoritySnapshot = {
  at: at(NOW),
  conflicts: [
    {
      setting: "Bash",
      agreement: "Bash(**gh** merge**)",
      class: "ship",
      policyRevision: "sha256:a",
    },
    { setting: "Bash", agreement: "Bash", class: "publish", policyRevision: "sha256:a" },
  ],
  proposals: [
    {
      class: "draft",
      toolName: "Bash",
      limit: { kind: "command", value: "bun test" },
      approvals: 12,
      lastAt: at(NOW - 1000),
      patch: {
        path: ["permissions", "authority", "classes", "draft", "commands"],
        add: "bun test",
      },
      patchDigest: `sha256:${"a".repeat(64)}`,
    },
    {
      class: "ship",
      toolName: "DeployRollback",
      limit: { kind: "destination", value: "x" },
      approvals: 20,
      lastAt: at(NOW - 1000),
      patch: { path: ["permissions"], add: "x" },
      patchDigest: `sha256:${"b".repeat(64)}`,
    },
  ],
};

const ctx: ItemContext = {
  harness: "hrn_0123456789abcdef",
  dir: "/nowhere",
  now: NOW,
  content: false,
  freshness: { asOf: at(NOW), mode: "projection" },
};

describe("the producers", () => {
  test("one owner item per setting and class; keep-agreement opens Setup, keep-setting is the owner's", () => {
    const items = conflictItems(SNAPSHOT, ctx);
    expect(items).toHaveLength(2);
    for (const { item } of items) {
      expect(item.kind).toBe("policy-conflict");
      expect(item.requiredClass).toBe("owner");
      expect(item.choices.map((c) => [c.id, c.needs])).toEqual([
        ["keep-agreement", "owner"],
        ["keep-setting", "owner"],
      ]);
      expect(item.choices[0]?.cliTwin).toBeNull();
    }
    expect(new Set(items.map((i) => i.key)).size).toBe(2);
    expect(conflictItems(undefined, ctx)).toEqual([]);
  });

  test("a proposal for each narrow limit, never for ship or govern, carrying its patch digest", () => {
    const items = growthItems(SNAPSHOT, ctx);
    expect(items.map((i) => i.item.kind)).toEqual(["authority-proposal"]);
    const [proposal] = items;
    expect(proposal?.item.requiredClass).toBe("owner");
    expect(proposal?.item.choices.map((c) => [c.id, c.needs])).toEqual([
      ["apply", "owner"],
      ["decline", "owner"],
    ]);
    expect(proposal?.item.body).toMatchObject({ patchDigest: `sha256:${"a".repeat(64)}` });
    expect(growthItems(undefined, ctx)).toEqual([]);
  });
});

describe("keeping the setting", () => {
  test("is settled by the inbox's own line, for that setting and no other", async () => {
    const t = tempRoot();
    _resetProducersForTest();
    _resetAuthorityProducersForTest();
    registerAuthorityProducers();
    try {
      const dir = harnessDir(t.root, "bot");
      const hangarRoot = join(t.root, "hangar");
      mkdirSync(hangarRoot, { recursive: true });
      const hrn = ctx.harness;
      const members = await withMembers(hangarRoot, { id: hrn, dir });
      const now = () => NOW;
      const open = (): AttentionItem[] =>
        (
          assembleInbox(
            [
              foldHarness(dir, { ...testFacts(), authoritySnapshot: () => SNAPSHOT }, NOW, {
                harness: hrn,
                content: false,
              }),
            ],
            NOW,
            { state: "open" },
          ).items as AttentionItem[]
        ).filter((each) => each.kind === "policy-conflict");
      const [first, second] = open();
      const answer = await resolveItem(
        {
          dir,
          item: first as AttentionItem,
          actor: { kind: "principal", principal: members.owner },
          via: "home",
          choice: "keep-setting",
        },
        {
          decisions: createDecisions({
            hangarRoot,
            identity: { username: "sam", hostname: "laptop" },
            now,
          }),
          now,
          members: { hangarRoot, harness: { id: hrn, dir, groups: [] } },
        } as ActDeps,
        mintId("cmd"),
      );
      expect(answer).toMatchObject({ ok: true });
      expect(open().map((each) => each.ref)).toEqual([(second as AttentionItem).ref]);
    } finally {
      _resetProducersForTest();
      _resetAuthorityProducersForTest();
      t.cleanup();
    }
  });
});

describe("the snapshot in Home's index", () => {
  test("a settings allow that covers a file the active agreement asks about is a conflict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "authority-gather-"));
    try {
      const id = mintId("dep");
      const row = {
        id,
        harness: "hrn_0123456789abcdef",
        artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts", bootInputs: [] },
        policyRevision: `sha256:${"2".repeat(64)}`,
        decisionPolicy: {
          classOf: {},
          raises: {},
          classPolicy: {},
          allow: ["Write(**)"],
          ask: ["Write(data/eval/graders.yaml)"],
          setupFiles: ["data/eval/graders.yaml"],
        },
      };
      await casAppend(deploymentsLedger(dir), id, null, { ...row, state: "prepared" });
      await casAppend(deploymentsLedger(dir), id, "prepared", {
        ...row,
        state: "active",
        activatedAt: at(NOW),
      });
      mkdirSync(join(dir, ".crewhaus"), { recursive: true });
      const settle = (...patterns: string[]) =>
        writeFileSync(
          join(dir, ".crewhaus", "settings.json"),
          JSON.stringify({
            permissions: { rules: patterns.map((pattern) => ({ type: "alwaysAllow", pattern })) },
          }),
        );
      settle("Write(data/**)", "Write(src/**)");
      expect(gatherAuthority(dir).conflicts).toEqual([
        {
          setting: "Write(data/**)",
          agreement: "Write(data/eval/graders.yaml)",
          class: "govern",
          policyRevision: row.policyRevision,
        },
      ]);
      // A setting written as an absolute path is read at the harness's real directory.
      const absolute = `Write(${realpathSync(dir)}/data/**)`;
      settle(absolute, `Write(${realpathSync(dir)}-other/data/**)`);
      const alias = join(mkdtempSync(join(tmpdir(), "authority-gather-alias-")), "h");
      symlinkSync(dir, alias);
      try {
        for (const at of [dir, alias]) {
          expect(gatherAuthority(at).conflicts.map((c) => c.setting)).toEqual([absolute]);
        }
      } finally {
        rmSync(dirname(alias), { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("round-trips through its record, and a malformed row is dropped", () => {
    const record = authoritySnapshotRecord(SNAPSHOT.at, SNAPSHOT);
    expect(parseAuthoritySnapshot(JSON.parse(JSON.stringify(record)))).toEqual(SNAPSHOT);
    const broken = parseAuthoritySnapshot({
      ...record,
      conflicts: [{ setting: "Bash" }, ...record.conflicts],
      proposals: [{ class: "draft", approvals: 0 }],
    });
    expect(broken?.conflicts).toHaveLength(2);
    expect(broken?.proposals).toEqual([]);
    expect(parseAuthoritySnapshot({ v: 2, at: SNAPSHOT.at })).toBeUndefined();
  });

  test("read from the index, and absent before Home has checked the harness", () => {
    const root = mkdtempSync(join(tmpdir(), "authority-snapshot-"));
    try {
      expect(readAuthoritySnapshot(root, "hrn_0123456789abcdef")).toBeUndefined();
      const written = writeIndexRecord(
        root,
        authoritySnapshotRel("hrn_0123456789abcdef"),
        authoritySnapshotRecord(SNAPSHOT.at, SNAPSHOT),
      );
      expect(written.ok).toBe(true);
      expect(readAuthoritySnapshot(root, "hrn_0123456789abcdef")).toEqual(SNAPSHOT);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
