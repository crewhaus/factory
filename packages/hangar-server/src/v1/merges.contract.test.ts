/**
 * A person's merge through Home's versioned API, and what Home's decision reads say about
 * merges and quorums: `work.merge` decides the item's merge decision as the caller and then
 * merges at that exact head, once; the workspace read carries the merge the Work card shows;
 * a quorum waiting for a vote is a request that waits; a decisions ledger Home cannot read
 * names its harness; and who decided reads each harness's rules once per request.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IDEMPOTENCY_HEADER, mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  append,
  casAppend,
  decisionsLedger,
  deploymentsLedger,
  readActionDecisions,
  readDelegations,
  segmentRel,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { raiseMergeDecisions } from "@crewhaus/control-service";
import { NOT_ACTIVE_BINDINGS, writeBindings } from "../../../tool-work/src/workspace/bindings";
// The tool-work package's own test set-up: a fake code host with a real git server half.
import {
  type Bench,
  HARNESS,
  MERGE_CEILING,
  OTHER_SPEC_HASH,
  REPO,
  SPEC_HASH,
  TOKEN_VARIABLE,
  bench,
  bindActiveBuild,
  deployCeiling,
} from "../../../tool-work/src/workspace/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { decidedByReader } from "./decided-by";

const TOOLS = "tools: [read, workList, workGet, workspaceOpen, workspaceCheck, workspacePublish]";
const SLOW = 90_000; // real git children, a loopback host and a live server

let home: V1Home;
let h: { id: string; dir: string };
let b: Bench;

const BUILTIN = [".github/**", "CODEOWNERS", ".crewhaus/**"];

beforeAll(async () => {
  home = await v1Home();
  h = await home.harness("merge-a", { specExtra: TOOLS });
  b = await bench(h.dir);
  b.bindings = {
    ...b.bindings,
    repositories: [b.binding({ pullRequests: { draft: false } as never })],
  };
  writeBindings(h.dir, { ...b.bindings, specHash: SPEC_HASH });
  writeFileSync(join(h.dir, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
  // The active build's ceiling lets a merge be decided here.
  const id = mintId("dep");
  const row = {
    id,
    harness: h.id,
    artifact: {
      digest: "d".repeat(64),
      specHash: SPEC_HASH,
      shape: "cli",
      entry: "dist/agent.ts",
    },
    policyRevision: `sha256:${"1".repeat(64)}`,
    delegation: {
      maxDays: 30,
      merge: {
        repositories: ["app"],
        method: "squash",
        maxFiles: 20,
        maxLines: 800,
        mayChange: ["src/**/*.ts"],
        protectedPaths: BUILTIN,
        heldOutChecks: [],
        watchMs: 86_400_000,
      },
    },
  };
  await casAppend(deploymentsLedger(h.dir), id, null, { ...row, state: "prepared" });
  await casAppend(deploymentsLedger(h.dir), id, "prepared", {
    ...row,
    state: "active",
    activatedAt: new Date().toISOString(),
  });
}, SLOW);

afterAll(async () => {
  await b?.stop();
  await home?.t.stop();
});

function problemsOf(schema: string, body: unknown): readonly string[] {
  const read = SCHEMAS[schema]?.safeParse(body);
  if (read === undefined) return [`no schema is called ${schema}`];
  return read.success ? [] : read.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

describe("a person's merge", () => {
  test(
    "an item with no pull request is refused, and one ready to merge merges once, at its head",
    async () => {
      const engine = b.engine({ bindings: () => b.bindings });
      const wi = await b.item({ title: "Merge from Home" });
      const none = await home.call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
        body: {},
        headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") },
      });
      expect(none.status).toBe(409);
      expect(problemsOf("errorEnvelope", none.body)).toEqual([]);
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 9;\n");
      const published = await b.publish(engine, wi);
      if (!published.ok) throw new Error(published.message);
      const head = (b.fake.pullOf(REPO, published.pr as number)?.["head"] as { sha: string }).sha;
      b.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
      // Home's sweep names the harness by its registered id.
      expect(await raiseMergeDecisions(h.dir, { harnessId: h.id })).toMatchObject({ raised: 1 });
      const ready = await home.call("GET", `/api/v1/work/${h.id}/work/${wi}/workspace`);
      expect(problemsOf("workspaceAnswer", ready.body)).toEqual([]);
      expect((ready.body["workspace"] as Record<string, unknown>)["merge"]).toMatchObject({
        state: "ready",
      });
      const key = mintId("cmd");
      // Root writes a file whatever its mode says.
      if (process.getuid?.() !== 0) {
        const file = join(h.dir, segmentRel(decisionsLedger(h.dir).records, 1));
        chmodSync(file, 0o400);
        const refused = await home
          .call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
            body: {},
            headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") },
          })
          .finally(() => chmodSync(file, 0o600));
        expect(refused.status).toBe(503);
        expect(problemsOf("errorEnvelope", refused.body)).toEqual([]);
        expect(JSON.stringify(refused.body)).toContain("nothing was changed");
        // Granted already: the approval is kept, and the receipt's effect says which file.
        const read = readActionDecisions(h.dir);
        const row = read.state === "present" ? read.rows.at(-1) : undefined;
        if (row === undefined) throw new Error("no decision");
        const granted = await home.call(
          "POST",
          `/api/v1/decisions/${h.id}/decision/${row.id}/resolve`,
          { body: { choice: "grant" }, headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") } },
        );
        expect(granted.status).toBe(200);
        chmodSync(file, 0o400);
        const kept = await home
          .call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
            body: {},
            headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") },
          })
          .finally(() => chmodSync(file, 0o600));
        expect(problemsOf("workMergeAnswer", kept.body)).toEqual([]);
        expect(kept.body["receipt"]).toMatchObject({
          state: "failed",
          outcome: { code: "unavailable" },
          effects: [{ kind: "work.merge", status: "failed" }],
        });
        expect(JSON.stringify(kept.body)).toContain("the approval is not used up by this");
        expect(JSON.stringify(kept.body)).toContain("000001.jsonl");
        expect(JSON.stringify(kept.body)).not.toContain(h.dir);
      }
      // While the code host does not allow it, the answer and the item say until when it goes by itself.
      b.fake.setMergeableState(REPO, published.pr as number, "blocked");
      const waits = await home.call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
        body: {},
        headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") },
      });
      expect(problemsOf("workMergeAnswer", waits.body)).toEqual([]);
      expect(waits.body["receipt"]).toMatchObject({ outcome: { code: "precondition_failed" } });
      const until = waits.body["mergesUntil"];
      expect(Date.parse(String(until))).toBeGreaterThan(Date.now());
      const waiting = await home.call("GET", `/api/v1/work/${h.id}/work/${wi}/workspace`);
      expect(problemsOf("workspaceAnswer", waiting.body)).toEqual([]);
      expect((waiting.body["workspace"] as Record<string, unknown>)["merge"]).toMatchObject({
        state: "ready",
        mergesUntil: until,
      });
      b.fake.setMergeableState(REPO, published.pr as number, "clean");
      const merged = await home.call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
        body: {},
        headers: { [IDEMPOTENCY_HEADER]: key },
      });
      expect(merged.status).toBe(200);
      expect(merged.body).not.toHaveProperty("mergesUntil");
      expect(problemsOf("workMergeAnswer", merged.body)).toEqual([]);
      expect(merged.body["receipt"]).toMatchObject({ kind: "work.merge", state: "succeeded" });
      expect(merged.body["pr"]).toBe(published.pr);
      const puts = () => b.fake.requests().filter((r) => r.startsWith("PUT ")).length;
      expect(puts()).toBe(1);
      // The same request again answers its receipt; nothing merges twice.
      const again = await home.call("POST", `/api/v1/work/${h.id}/work/${wi}/merge`, {
        body: {},
        headers: { [IDEMPOTENCY_HEADER]: key },
      });
      expect(again.status).toBe(200);
      expect(puts()).toBe(1);
      const after = await home.call("GET", `/api/v1/work/${h.id}/work/${wi}/workspace`);
      expect((after.body["workspace"] as Record<string, unknown>)["merge"]).toMatchObject({
        state: "merged",
        by: "person",
      });
    },
    SLOW,
  );
});

describe("a merge from Home, by the active build's bindings and under Home's own address", () => {
  /** A Home at a configured address, with one published pull request ready to merge. */
  async function ready() {
    const own = await v1Home({
      prepare: ({ hangarRoot }) =>
        writeFileSync(
          join(hangarRoot, "settings.json"),
          JSON.stringify({ links: { baseUrl: "https://home.example.com" } }),
        ),
    });
    const { id, dir } = await own.harness("merge-linked", { specExtra: TOOLS });
    writeHarnessIdentity(dir, { id, slug: "merge-linked" });
    const at = await bench(dir);
    const stop = async () => {
      await at.stop();
      await own.t.stop();
    };
    at.bindings = {
      ...at.bindings,
      repositories: [at.binding({ pullRequests: { draft: false } as never })],
    };
    await bindActiveBuild(dir, at.bindings);
    await deployCeiling(dir, { ...MERGE_CEILING, heldOutChecks: [] });
    writeFileSync(join(dir, ".env"), `${TOKEN_VARIABLE}=${at.token}\n`, { mode: 0o600 });
    const engine = at.engine();
    const wi = await at.item();
    const opened = await engine.open(wi, { actor: HARNESS });
    if (!opened.ok) throw new Error(opened.message);
    at.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
    const published = await at.publish(engine, wi);
    if (!published.ok) throw new Error(published.message);
    const head = (at.fake.pullOf(REPO, 1)?.["head"] as { sha: string }).sha;
    at.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
    expect(await raiseMergeDecisions(dir, { harnessId: id })).toMatchObject({ raised: 1 });
    const ask = (verb: "merge" | "revert") =>
      own.call("POST", `/api/v1/work/${id}/work/${wi}/${verb}`, {
        body: {},
        headers: { [IDEMPOTENCY_HEADER]: mintId("cmd"), host: "localhost" },
      });
    return { own, id, dir, at, wi, ask, stop };
  }

  test(
    "another build's bindings: a merge and a revert are refused before anything is decided; the active build's merge links to Home",
    async () => {
      const t = await ready();
      try {
        const states = () => {
          const read = readActionDecisions(t.dir);
          return read.state === "present" ? read.rows.map((r) => r.state) : [];
        };
        writeBindings(t.dir, { ...t.at.bindings, specHash: OTHER_SPEC_HASH });
        for (const verb of ["merge", "revert"] as const) {
          const refused = await t.ask(verb);
          expect([verb, refused.status]).toEqual([verb, 503]);
          expect(problemsOf("errorEnvelope", refused.body)).toEqual([]);
          expect(refused.body["error"]).toMatchObject({
            code: "unavailable",
            reason: "no_bindings",
            message: NOT_ACTIVE_BINDINGS,
          });
          expect(states()).toEqual(["pending"]);
        }
        writeBindings(t.dir, { ...t.at.bindings, specHash: SPEC_HASH });
        const merged = await t.ask("merge");
        expect(merged.body["receipt"]).toMatchObject({ state: "succeeded" });
        expect(states()).toEqual(["consumed"]);
        expect(t.at.fake.commentsOn(REPO, 1)).toEqual([
          `Merged from CrewHaus Home. https://home.example.com/#/h/${t.id}/work/items/${t.wi}\n`,
        ]);
      } finally {
        await t.stop();
      }
    },
    SLOW,
  );
});

describe("what waits, as Home's reads say it", () => {
  test(
    "a quorum waiting for a vote is a pending request, and counts in what needs you",
    async () => {
      const q = await home.harness("quorum-a");
      append(decisionsLedger(q.dir), {
        id: mintId("dec"),
        kind: "deploy-quorum",
        state: "pending",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        requiredClass: "maintainer",
        subject: {
          spec: "quorum-a",
          environment: "production",
          version: "v3",
          specHash: `sha256:${"b".repeat(64)}`,
        },
      });
      const list = await home.call("GET", `/api/v1/decisions?harness=${q.id}&state=pending`);
      expect(list.status).toBe(200);
      expect(problemsOf("decisionList", list.body)).toEqual([]);
      expect(list.body["items"]).toMatchObject([
        { kind: "deploy-quorum", state: "pending", requiredClass: "maintainer" },
      ]);
      expect(list.body["empty"]).toBeUndefined();
      // Every pending item the list serves can be read by its ref; a quorum's vote is cast
      // in the inbox, so deciding it here says where instead.
      for (const item of list.body["items"] as { ref: string }[]) {
        const got = await home.call("GET", `/api/v1/decisions/${item.ref}`);
        expect([item.ref, got.status]).toEqual([item.ref, 200]);
        expect(got.body).toMatchObject({ kind: "deploy-quorum", state: "pending" });
        expect(String(got.body["voteAt"])).toContain("kind=deploy-approval");
        const link = await home.call("GET", `/api/v1/refs/${item.ref}`);
        expect(link.body).toMatchObject({ summary: "A pending vote on a deployment" });
        const resolved = await home.call("POST", `/api/v1/decisions/${item.ref}/resolve`, {
          body: { choice: "grant" },
          headers: { [IDEMPOTENCY_HEADER]: mintId("cmd") },
        });
        expect(resolved.status).toBe(409);
        expect(resolved.body).toMatchObject({ error: { reason: "vote_in_inbox" } });
      }
      const status = await home.call("GET", "/api/v1/home/status");
      expect(status.status).toBe(200);
      expect((status.body["counts"] as Record<string, unknown>)["needsYou"]).toBeGreaterThanOrEqual(
        1,
      );
    },
    SLOW,
  );

  test(
    "a decisions ledger Home cannot read names its harness",
    async () => {
      const c = await home.harness("corrupt-a");
      // A ledger whose folder is a file cannot be listed at all.
      const control = join(c.dir, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      writeFileSync(join(control, "decisions"), "not a folder\n");
      const list = await home.call("GET", `/api/v1/decisions?harness=${c.id}`);
      expect(list.status).toBe(200);
      expect(problemsOf("decisionList", list.body)).toEqual([]);
      // Named apart from a harness whose sessions folder is out of reach: another cause.
      expect(list.body["unreadable"]).toEqual([c.id]);
      expect(list.body["unreachable"]).toBeUndefined();
    },
    SLOW,
  );
});

describe("who decided", () => {
  test("a harness's rules are read once per request, however many rows name them", () => {
    let reads = 0;
    let histories = 0;
    const reader = decidedByReader(
      {
        deps: {
          home: { signIn: { snapshot: () => ({ state: "absent" }) } },
          now: () => Date.now(),
        },
      } as never,
      {
        readDelegations: (dir) => {
          reads += 1;
          return readDelegations(dir);
        },
        history: () => {
          histories += 1;
          return [];
        },
      },
    );
    const entry = { id: h.id, groups: [] } as never;
    for (let i = 0; i < 5; i += 1) {
      reader.textOf(entry, h.dir, {
        id: mintId("dec"),
        kind: "merge",
        resolvedBy: "delegation",
        decision: "grant",
        delegation: { rule: mintId("rule"), revision: 1 },
      } as never);
    }
    expect(reads).toBe(1);
    expect(histories).toBe(1);
  });
});
