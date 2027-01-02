/**
 * HM-189 — the ⌘K index.
 *
 * Three properties are load-bearing and each is asserted here: the index is
 * built LAZILY (nothing before the first query), it is INCREMENTAL (a second
 * query re-walks nothing), and it is a READ (browsing a harness with expired
 * sessions deletes nothing — the invariant `SessionStore.list()` breaks).
 * Plus the scoring, which an operator has to be able to predict, and the
 * action proposals, which must never be executable from the search route.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalItemRef } from "@crewhaus/attention";
import { makeFixtureHarness } from "./fixture";
import { MENU_ACTION_PROVIDERS } from "./menu/actions";
import {
  type IndexHarness,
  type OmniEntry,
  buildHarnessEntries,
  createOmniIndex,
  harnessIndexToken,
  matchActions,
  rankEntries,
  scoreMatch,
} from "./omnibox";
import { resolveSessionRoot } from "./sessions";
import { bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");
const DAY = 86_400_000;

const entry = (over: Partial<OmniEntry>): OmniEntry => ({
  kind: "harness",
  id: "x",
  title: "x",
  subtitle: "",
  href: "#/",
  harnessId: null,
  source: "x",
  indexedAt: new Date(NOW).toISOString(),
  ...over,
});

/** One approvals-log line, pending unless `change` decides it. */
const approvalLine = (id: string, change: Record<string, unknown> = {}) => ({
  id,
  toolName: "SendMessage",
  inputHash: "hash-1",
  input: { channel: "ops", text: "ship it" },
  runId: "run_00000000000000b0",
  sessionId: "sess_00000000000000aa",
  surface: "daemon",
  createdAt: new Date(NOW - DAY).toISOString(),
  ...change,
});

describe("scoreMatch", () => {
  test("exact beats prefix beats word-start beats substring beats subsequence", () => {
    const scores = [
      scoreMatch("polymarket", "polymarket"),
      scoreMatch("polymarket-trader", "poly"),
      scoreMatch("my-poly-bot", "poly"),
      scoreMatch("apolyx", "poly"),
      scoreMatch("p-o-l-y", "poly"),
    ];
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores.every((s) => s > 0)).toBe(true);
  });

  test("case-insensitive, and a non-match is 0", () => {
    expect(scoreMatch("Polymarket", "poly")).toBeGreaterThan(0);
    expect(scoreMatch("polymarket", "zebra")).toBe(0);
    expect(scoreMatch("anything", "")).toBe(0);
  });

  test("a shorter title outranks a longer one at the same match class", () => {
    expect(scoreMatch("cli", "cli")).toBeGreaterThan(scoreMatch("cli-extended-example", "cli"));
  });

  test("a regex metacharacter in the query is matched literally, not compiled", () => {
    expect(scoreMatch("a.b", "a.b")).toBe(1000);
    expect(() => scoreMatch("anything", "(")).not.toThrow();
    expect(scoreMatch("axb", "a.b")).toBe(0);
  });
});

describe("rankEntries", () => {
  test("ranks by score, then kind order, then title — stable across identical queries", () => {
    const entries = [
      entry({ kind: "session", id: "s", title: "poly-session" }),
      entry({ kind: "harness", id: "h", title: "poly-session" }),
      entry({ kind: "wiki", id: "w", title: "unrelated" }),
    ];
    const first = rankEntries(entries, "poly-session");
    const second = rankEntries(entries, "poly-session");
    expect(first.map((e) => e.id)).toEqual(["h", "s"]);
    expect(second.map((e) => e.id)).toEqual(first.map((e) => e.id));
  });

  test("the subtitle is never matched, so a long path cannot outrank a title", () => {
    const entries = [
      entry({ id: "byPath", title: "unrelated", subtitle: "/home/op/polymarket" }),
      entry({ id: "byTitle", title: "polymarket" }),
    ];
    expect(rankEntries(entries, "polymarket").map((e) => e.id)).toEqual(["byTitle"]);
  });

  test("the limit is respected", () => {
    const many = Array.from({ length: 50 }, (_v, i) => entry({ id: `e${i}`, title: `poly${i}` }));
    expect(rankEntries(many, "poly", 5)).toHaveLength(5);
  });
});

describe("matchActions", () => {
  const harnesses = [
    { id: "hrn_1", specName: "polymarket-trader", dir: "/h/poly" },
    { id: "hrn_2", specName: "support-bot", dir: "/h/support" },
  ];

  test("a `<verb> <harness>` query proposes the matching harnesses, with a CLI twin", () => {
    const actions = matchActions("start poly", harnesses);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.route).toBe("procStart");
    expect(actions[0]?.params).toEqual({ id: "hrn_1" });
    // The EXACT string, not a prefix: `toContain("crewhaus daemon start")`
    // is satisfied by `crewhaus daemon start --dir /h/poly`, which every
    // daemon verb rejects. `apps/cli/src/cli-twins.test.ts` checks the whole
    // surface against the CLI's verb inventory; this pins the one row.
    // …and the path is quoted UNCONDITIONALLY, the convention `shellQuote`
    // exists for: a directory name is attacker-influenceable on a shared
    // mount, and a conditional quote leaves every expansion live.
    expect(actions[0]?.cliTwin).toBe("crewhaus daemon start '/h/poly'");
    // Every action must be confirmed before it runs — the search route
    // executes nothing.
    expect(actions.every((a) => a.confirm === true)).toBe(true);
  });

  test("a bare verb, an unknown verb, and a verb-shaped harness name propose nothing", () => {
    expect(matchActions("start", harnesses)).toEqual([]);
    expect(matchActions("delete poly", harnesses)).toEqual([]);
    // "restart-tests" typed as one word is a search, not an instruction.
    expect(matchActions("restart-tests", harnesses)).toEqual([]);
    expect(matchActions("start nothing-like-this", harnesses)).toEqual([]);
  });

  test("every supported verb maps to a real process route", () => {
    for (const verb of ["start", "stop", "restart", "drain"]) {
      const actions = matchActions(`${verb} support`, harnesses);
      expect(`${verb}:${actions[0]?.route ?? ""}`).toMatch(/proc/i);
    }
  });
});

describe("buildHarnessEntries", () => {
  test("indexes names and ids across the stores, never opening a transcript", () => {
    const root = mkdtempSync(join(tmpdir(), "hangar-omni-"));
    try {
      const dir = join(root, "indexed");
      makeFixtureHarness(dir, {
        specName: "indexed",
        sessions: [{ id: "sess_00000000000000aa" }],
        wikiArticles: { "how-to-deploy": "# How to deploy\n" },
        memories: { indexed: [{ id: "m1", text: "a fact" }] },
        evalIndex: [
          {
            runId: "run_00000000000000aa",
            specName: "indexed",
            datasetName: "smoke",
            passRate: 1,
            ts: "2026-08-01T00:00:00.000Z",
          },
          // No run, so no row of its own.
          { runId: "a run\nof two lines", datasetName: "smoke", passRate: 1, ts: "2026-08-01" },
        ],
      });
      const harness: IndexHarness = {
        id: "hrn_00000000000000a1",
        specName: "indexed",
        dir,
        groups: ["prod"],
        tags: ["canary"],
      };
      const entries = buildHarnessEntries(harness);
      const kinds = new Set(entries.map((e) => e.kind));
      for (const kind of ["harness", "group", "tag", "session", "fact", "eval-run"]) {
        expect(`${kind}:${kinds.has(kind as OmniEntry["kind"])}`).toBe(`${kind}:true`);
      }
      // A folder does not say which conversation an article came from, so it names none.
      expect(kinds.has("wiki")).toBe(false);
      // Deep links are console routes, and the harness id is in them.
      const session = entries.find((e) => e.kind === "session");
      expect(session?.href).toBe("#/h/hrn_00000000000000a1/work/sessions/sess_00000000000000aa");
      expect(entries.filter((e) => e.kind === "eval-run").map((e) => e.title)).toEqual([
        "run_00000000000000aa",
      ]);
      expect(entries.find((e) => e.kind === "eval-run")?.href).toBe(
        "#/h/hrn_00000000000000a1/quality/results/run_00000000000000aa",
      );
      expect(entries.find((e) => e.kind === "group")?.href).toBe("#/harnesses");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("where an entry comes from", () => {
  test("every entry names its harness and when that harness was indexed", () => {
    const root = mkdtempSync(join(tmpdir(), "hangar-omni-source-"));
    try {
      const dir = join(root, "h");
      makeFixtureHarness(dir, { specName: "sourced", sessions: [{ id: "sess_00000000000000aa" }] });
      const harness: IndexHarness = { id: "hrn_1", specName: "sourced", dir, groups: [], tags: [] };
      const entries = buildHarnessEntries(harness, NOW);
      expect(entries.length).toBeGreaterThan(1);
      for (const e of entries) {
        expect(`${e.kind}:${e.source}:${e.indexedAt}`).toBe(
          `${e.kind}:sourced:${new Date(NOW).toISOString()}`,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the index keeps each harness's stamp until that harness is built again", () => {
    let clock = NOW;
    let token = "t0";
    const index = createOmniIndex({
      build: (h, nowMs) => [
        entry({ id: h.id, title: h.specName, indexedAt: new Date(nowMs).toISOString() }),
      ],
      token: () => token,
      now: () => clock,
    });
    const h: IndexHarness = { id: "hrn_1", specName: "poly", dir: "/x", groups: [], tags: [] };
    expect(index.search("poly", [h]).entries[0]?.indexedAt).toBe(new Date(NOW).toISOString());
    clock = NOW + DAY;
    expect(index.search("poly", [h]).entries[0]?.indexedAt).toBe(new Date(NOW).toISOString());
    token = "t1";
    expect(index.search("poly", [h]).entries[0]?.indexedAt).toBe(new Date(NOW + DAY).toISOString());
  });
});

describe("the approvals the menu finds", () => {
  test("waiting ones and ones decided within their time to live, each opening its inbox item", () => {
    const root = mkdtempSync(join(tmpdir(), "hangar-omni-approvals-"));
    try {
      const dir = join(root, "h");
      makeFixtureHarness(dir, {
        specName: "asks",
        approvals: [
          approvalLine("appr_000000000000000a", { toolName: "Bash" }),
          approvalLine("appr_000000000000000b", {
            toolName: "Fetch",
            decision: "grant",
            decidedBy: "max",
            decidedAt: new Date(NOW).toISOString(),
          }),
          approvalLine("appr_000000000000000c", {
            toolName: "Glob",
            createdAt: new Date(NOW - 60 * DAY).toISOString(),
            decision: "deny",
            decidedBy: "max",
            decidedAt: new Date(NOW - 59 * DAY).toISOString(),
          }),
        ],
      });
      const harness: IndexHarness = { id: "hrn_1", specName: "asks", dir, groups: [], tags: [] };
      const approvals = buildHarnessEntries(harness, NOW).filter((e) => e.kind === "approval");
      const id = (fact: { id: string }) => {
        const ref = approvalItemRef("hrn_1", { ...fact, kind: "tool" });
        return ref.slice(ref.lastIndexOf("/") + 1);
      };
      const waiting = id({ id: "appr_000000000000000a" });
      const decided = id({ id: "appr_000000000000000b" });
      expect(
        approvals.map((e) => [e.id, e.title, e.subtitle]).sort((x, y) => (x[1] < y[1] ? -1 : 1)),
      ).toEqual([
        [waiting, "Bash", "waiting for a decision · asks"],
        [decided, "Fetch", "decided · asks"],
      ]);
      for (const e of approvals) expect(e.href).toBe(`#/home/needs-you?item=${e.id}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a request put off still waits, and is still found", () => {
    const root = mkdtempSync(join(tmpdir(), "hangar-omni-deferred-"));
    try {
      const dir = join(root, "h");
      makeFixtureHarness(dir, {
        specName: "asks",
        approvals: [
          approvalLine("appr_000000000000000a", {
            toolName: "Bash",
            expiresAt: new Date(NOW + DAY).toISOString(),
            deferredUntil: new Date(NOW + 2 * DAY).toISOString(),
            deferredAt: new Date(NOW).toISOString(),
            deferReason: "awaiting-information",
          }),
        ],
      });
      const harness: IndexHarness = { id: "hrn_1", specName: "asks", dir, groups: [], tags: [] };
      const found = buildHarnessEntries(harness, NOW).filter((e) => e.kind === "approval");
      expect(found.map((e) => e.subtitle)).toEqual(["deferred · asks"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createOmniIndex", () => {
  const harness: IndexHarness = {
    id: "hrn_1",
    specName: "polymarket",
    dir: "/does/not/matter",
    groups: [],
    tags: [],
  };

  test("builds nothing until the first query, then memoizes against the token", () => {
    let builds = 0;
    let token = "t0";
    const index = createOmniIndex({
      build: (h) => {
        builds += 1;
        return [entry({ id: h.id, title: h.specName, harnessId: h.id })];
      },
      token: () => token,
    });
    expect(index.size()).toBe(0);
    expect(builds).toBe(0);

    // An empty query must not build either — a focused-but-empty ⌘K box is
    // the most common state there is.
    index.search("", [harness]);
    expect(builds).toBe(0);

    const first = index.search("poly", [harness]);
    expect(builds).toBe(1);
    expect(first.indexed).toBe(1);
    expect(first.entries).toHaveLength(1);

    const second = index.search("poly", [harness]);
    expect(builds).toBe(1);
    expect(second.indexed).toBe(0);

    // The token moving (a session landed) rebuilds exactly that harness.
    token = "t1";
    const third = index.search("poly", [harness]);
    expect(builds).toBe(2);
    expect(third.indexed).toBe(1);
  });

  test("forget drops a harness's entries", () => {
    const index = createOmniIndex({
      build: (h) => [entry({ id: h.id, title: h.specName })],
      token: () => "t",
    });
    index.search("poly", [harness]);
    expect(index.size()).toBe(1);
    index.forget("hrn_1");
    expect(index.size()).toBe(0);
  });

  test("harnessIndexToken changes when an indexed store changes", () => {
    const root = mkdtempSync(join(tmpdir(), "hangar-omni-token-"));
    try {
      const dir = join(root, "h");
      makeFixtureHarness(dir, { specName: "h", sessions: [{ id: "sess_00000000000000aa" }] });
      // The approvals log lives beside the sessions, at the resolved session
      // root. Appending to it leaves the directory's own time alone, so only
      // the log's time can move the token.
      const log = join(resolveSessionRoot(dir).root, "approvals.jsonl");
      writeFileSync(log, "{}\n");
      const before = harnessIndexToken(dir);
      appendFileSync(log, "{}\n");
      const later = new Date(NOW + DAY);
      utimesSync(log, later, later);
      expect(harnessIndexToken(dir)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GET /api/search", () => {
  test("finds a harness by name and proposes an action, and boots without indexing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = join(t.harnessesRoot, "searchable");
      makeFixtureHarness(dir, {
        specName: "polymarket-trader",
        sessions: [{ id: "sess_00000000000000aa" }],
      });
      const added = await t.api("/api/harnesses", {
        method: "POST",
        body: JSON.stringify({ dir }),
      });
      const id = (added.body["entry"] as { id: string }).id;

      // An empty query costs nothing — the proof that boot is not paying.
      const empty = await t.api("/api/search?q=");
      expect(empty.body["entries"]).toEqual([]);
      expect(empty.body["size"]).toBe(0);

      const hit = await t.api("/api/search?q=polymarket");
      expect(hit.status).toBe(200);
      const entries = hit.body["entries"] as OmniEntry[];
      expect(entries[0]?.kind).toBe("harness");
      expect(entries[0]?.harnessId).toBe(id);
      expect(hit.body["indexed"]).toBe(1);

      const again = await t.api("/api/search?q=sess_00000000000000aa");
      expect((again.body["entries"] as OmniEntry[]).some((e) => e.kind === "session")).toBe(true);
      // Cached: the second query indexed nothing.
      expect(again.body["indexed"]).toBe(0);

      const action = await t.api("/api/search?q=start%20polymarket");
      const actions = action.body["actions"] as Array<{ confirm: boolean; route: string }>;
      expect(actions[0]?.route).toBe("procStart");
      expect(actions[0]?.confirm).toBe(true);
      // The search route PROPOSED it and did nothing: the daemon is stopped.
      expect((await t.api(`/api/h/${id}/proc`)).body["state"]).toBe("stopped");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("indexing a harness with expired sessions deletes nothing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = join(t.harnessesRoot, "aged");
      makeFixtureHarness(dir, {
        specName: "aged",
        sessions: [{ id: "sess_00000000000000ab", mtimeMs: NOW - 400 * DAY }],
      });
      const added = await t.api("/api/harnesses", {
        method: "POST",
        body: JSON.stringify({ dir }),
      });
      const id = (added.body["entry"] as { id: string }).id;
      const hit = await t.api("/api/search?q=sess_00000000000000ab");
      expect((hit.body["entries"] as OmniEntry[])[0]?.kind).toBe("session");
      const sessions = await t.api(`/api/h/${id}/sessions`);
      expect((sessions.body["sessions"] as Array<{ id: string }>).map((s) => s.id)).toContain(
        "sess_00000000000000ab",
      );
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("the controls the menu proposes", () => {
  test("pause and resume run the API's own controls, each with a twin that names the harness", () => {
    const harnesses = [{ id: "hrn_1", specName: "support-bot", dir: "/h/support" }];
    const holds = () => true;
    const pause = matchActions("pause support", harnesses, 5, holds);
    expect(pause).toHaveLength(1);
    expect(pause[0]?.operation).toBe("controls.pause");
    expect(pause[0]?.params).toEqual({ id: "hrn_1" });
    expect(pause[0]?.cliTwin).toBe("crewhaus daemon pause '/h/support'");
    const resume = matchActions("resume support", harnesses, 5, holds);
    expect(resume[0]?.operation).toBe("controls.resume");
    // Finishing current work stays the one process drain: one verb, one action.
    const drain = matchActions("drain support", harnesses);
    expect(drain.map((a) => [a.route, a.operation])).toEqual([["procDrain", undefined]]);
  });

  test("an action that needs a permission is offered only to someone known to hold it", () => {
    const harnesses = [
      { id: "hrn_1", specName: "support-bot", dir: "/h/support", groups: [], tags: [] },
    ];
    const guarded = MENU_ACTION_PROVIDERS.filter((action) => action.permission !== undefined);
    expect(guarded.length).toBeGreaterThan(1);
    const index = createOmniIndex({ build: () => [], token: () => "same" });
    for (const { verb } of guarded) {
      expect(matchActions(`${verb} support`, harnesses)).toEqual([]);
      expect(index.search(`${verb} support`, harnesses).actions).toEqual([]);
      expect(matchActions(`${verb} support`, harnesses, 5, () => true)).toHaveLength(1);
    }
    // An action that declares no permission is decided by its own route.
    expect(matchActions("start support", harnesses)).toHaveLength(1);
  });

  test("through search: offered only where the caller holds h.control", async () => {
    const { v1Home } = await import("./__test__/v1-home");
    const home = await v1Home();
    try {
      const a = await home.harness("paws-alpha");
      const b = await home.harness("paws-bravo");
      const operator = await home.member("Ozzie", "operator", { scope: `harness:${a.id}` });
      const viewer = await home.member("Vinnie", "viewer");
      const search = async (secret: string | undefined, q: string) => {
        const res = await home.call("GET", `/api/search?q=${encodeURIComponent(q)}`, {
          ...(secret !== undefined ? { secret } : {}),
        });
        expect(res.status).toBe(200);
        return res.body["actions"] as Array<{ operation?: string; params: { id: string } }>;
      };
      const operatorPause = await search(operator.secret, "pause paws");
      expect(operatorPause.map((x) => [x.operation, x.params.id])).toEqual([
        ["controls.pause", a.id],
      ]);
      expect(await search(viewer.secret, "pause paws")).toEqual([]);
      const ownerPause = await search(undefined, "pause paws");
      expect(ownerPause.map((x) => x.params.id).sort()).toEqual([a.id, b.id].sort());
      // The process verbs keep their own reach.
      expect((await search(operator.secret, "drain paws-alpha")).length).toBe(1);
    } finally {
      await home.t.stop();
    }
  }, 30_000); // two members' device sign-ins

  test("the assistant's row: last, only while it answers, and only for someone who may ask", async () => {
    const { assistantHome } = await import("./assistant/__test__/assistant-home");
    const home = await assistantHome({ off: true });
    try {
      const a = await home.harness("asks-alpha");
      await home.harness("asks-bravo");
      const operator = await home.member("Ozzie", "operator", { scope: `harness:${a.id}` });
      const viewer = await home.member("Vinnie", "viewer");
      const actions = async (secret: string | undefined, q: string) =>
        (
          await home.call("GET", `/api/search?q=${encodeURIComponent(q)}`, {
            ...(secret !== undefined ? { secret } : {}),
          })
        ).body["actions"] as Record<string, unknown>[];
      expect(await actions(undefined, "why is it slow")).toEqual([]);
      const on = await home.settings({ enabled: true, provider: "anthropic" });
      expect(on.status).toBe(200);
      const row = {
        id: "ask",
        label: "Ask the assistant: “why is it slow”",
        route: "assistant.ask",
        operation: "assistant.ask",
        params: {},
        cliTwin: null,
        confirm: false,
      };
      expect(await actions(undefined, "why is it slow")).toEqual([row]);
      expect(await actions(operator.secret, "why is it slow")).toEqual([row]);
      expect(await actions(viewer.secret, "why is it slow")).toEqual([]);
      const both = await actions(undefined, "pause asks-alpha");
      expect(both.map((action) => action["operation"])).toEqual([
        "controls.pause",
        "assistant.ask",
      ]);
      expect(both.map((action) => action["confirm"])).toEqual([true, false]);
      expect(await actions(undefined, "")).toEqual([]);
      expect(home.model.requests).toHaveLength(0);
    } finally {
      await home.t.stop();
    }
  }, 30_000); // two members' device sign-ins

  test("a harness row in the results names its owner when Home knows one", async () => {
    const { v1Home } = await import("./__test__/v1-home");
    const { mkdirSync, realpathSync } = await import("node:fs");
    const { loadAccessSnapshot } = await import("@crewhaus/access-control");
    const home = await v1Home();
    try {
      const owned = await home.harness("owned-row");
      const unowned = await home.harness("owned-not");
      const read = loadAccessSnapshot(home.t.hangarRoot);
      if (read.state !== "present") throw new Error(read.state);
      const ownerName = read.snapshot.subjects.principals[home.owner]?.displayName;
      expect(typeof ownerName).toBe("string");
      const control = join(owned.dir, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      writeFileSync(
        join(control, "approvers.json"),
        `${JSON.stringify({
          v: 1,
          epoch: 1,
          generatedAt: new Date().toISOString(),
          harness: owned.id,
          owner: home.owner,
          governedSince: new Date(Date.now() - DAY).toISOString(),
          members: [],
          links: [],
          accessRoot: realpathSync(home.t.hangarRoot),
        })}\n`,
      );
      const res = await home.call("GET", "/api/search?q=owned");
      const harnessRows = (res.body["entries"] as OmniEntry[]).filter((e) => e.kind === "harness");
      const byId = new Map(harnessRows.map((e) => [e.harnessId, e]));
      expect(byId.get(owned.id)?.owner).toBe(ownerName as string);
      expect(byId.has(unowned.id)).toBe(true);
      expect(byId.get(unowned.id)?.owner).toBeUndefined();
    } finally {
      await home.t.stop();
    }
  }, 30_000); // a booted Home and its owner's sign-in
});

describe("one caller's answer", () => {
  const SEEN = "sess_00000000000000a1";
  const PEOPLE = "sess_00000000000000a2";
  type Answer = {
    query: string;
    entries: OmniEntry[];
    actions: unknown[];
    indexed: number;
    size: number;
  };

  test("an index answers for what it holds, names for a harness without one, and nothing withheld", async () => {
    const { v1Home } = await import("./__test__/v1-home");
    const { openHangarRegistry } = await import("@crewhaus/harness-registry");
    const { append, appendTouchedRow, runsLedger } = await import("@crewhaus/control-records");
    const { mintId, mintRunId } = await import("@crewhaus/control-contract");
    const { recordRunSensitivity } = await import("@crewhaus/control-service");
    const { createMemoryStore } = await import("@crewhaus/memory-store");
    const { createWikiStore } = await import("@crewhaus/wiki-store");
    const { knowledgePass, _resetKnowledgePassesForTest } = await import(
      "./v1/knowledge-index-sweep"
    );
    _resetKnowledgePassesForTest();
    const home = await v1Home();
    try {
      const aboutSomeone = async (dir: string, session: string): Promise<void> => {
        const run = mintRunId();
        const written = append(runsLedger(dir), {
          id: run,
          state: "running",
          at: new Date().toISOString(),
          trigger: { kind: "api" },
          session,
        });
        if (!written.ok) throw new Error(written.reason);
        expect(
          await recordRunSensitivity(dir, run, {
            peopleProjection: [`home/person/${mintId("psn")}`],
          }),
        ).toEqual({ ok: true });
      };
      const make = async (name: string) => {
        const h = await home.harness(name, {
          sessions: [
            { id: SEEN, name: "Visiting hours" },
            { id: PEOPLE, name: "Pat's leave" },
          ],
        });
        await aboutSomeone(h.dir, PEOPLE);
        expect(
          await appendTouchedRow(
            h.dir,
            {
              at: new Date().toISOString(),
              session: PEOPLE,
              grant: mintId("pgr"),
              rev: 1,
              slot: "person",
              purpose: "support",
              domains: ["work"],
              claims: 1,
            },
            { sessionRoot: join(h.dir, ".crewhaus", "sessions") },
          ),
        ).toBe(true);
        const at = { specName: name, now: () => new Date() };
        const store = createMemoryStore({ ...at, rootDir: join(h.dir, ".crewhaus", "memories") });
        const old = await store.remember("Visits end at four");
        await store.remember("Visits end at five");
        await store.forget(old.id, { reason: "wrong" });
        await createWikiStore({ ...at, rootDir: join(h.dir, ".crewhaus", "wiki") }).write({
          slug: "front-desk",
          title: "Visitors",
          body: "Sign the book.",
        });
        // Written in the conversation about a person, and kept for the whole spec.
        await createWikiStore({ ...at, rootDir: join(h.dir, ".crewhaus", "wiki") }).write({
          slug: "pats-handover",
          title: "Handover",
          body: "While away.",
          createdBy: { sessionId: PEOPLE },
        });
        return h;
      };
      const indexed = await make("box-indexed");
      const named = await make("box-named");
      await knowledgePass({
        hangarRoot: home.t.hangarRoot,
        harnesses: [indexed],
        registered: [indexed.id, named.id],
        now: Date.now(),
        warn: (message) => {
          throw new Error(message);
        },
      });
      const reader = await home.service("box-names", [indexed.id, named.id], {
        permissions: ["home.read"],
      });
      const ask = async (q: string, secret?: string): Promise<Answer> => {
        const res = await home.call("GET", `/api/search?q=${encodeURIComponent(q)}`, {
          ...(secret !== undefined ? { secret } : {}),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("link")).toBe('</api/v1/search>; rel="successor-version"');
        expect(Object.keys(res.body).sort()).toEqual([
          "actions",
          "entries",
          "indexed",
          "query",
          "size",
        ]);
        return res.body as unknown as Answer;
      };
      const rows = (answer: Answer, h: { id: string }) =>
        answer.entries
          .filter((each) => each.harnessId === h.id)
          .map((each) => [each.kind, each.title])
          .sort();

      // As it is typed: a conversation's name, a live fact and an article's title.
      const found = await ask("visi");
      expect(rows(found, indexed)).toEqual([
        ["fact", "Visits end at five"],
        ["session", "Visiting hours"],
        ["wiki", "Visitors"],
      ]);
      for (const each of found.entries) {
        expect(Object.keys(each).sort()).toEqual([
          "harnessId",
          "href",
          "id",
          "indexedAt",
          "kind",
          "source",
          "subtitle",
          "title",
        ]);
      }
      expect(found.entries.find((each) => each.kind === "wiki")?.href).toBe(
        `#/h/${indexed.id}/knowledge/wiki/front-desk`,
      );
      // By its id or slug too, in both; the one without an index answers by name.
      const byId = await ask(SEEN);
      expect(rows(byId, indexed)).toEqual([["session", "Visiting hours"]]);
      expect(rows(byId, named)).toEqual([["session", SEEN]]);
      expect(rows(await ask("front desk"), indexed)).toEqual([["wiki", "Visitors"]]);
      expect(rows(await ask("front desk"), named)).toEqual([]);

      // A conversation about a person is nowhere, whoever asks and whichever way, nor counted.
      const held = [indexed, named].flatMap(({ id, dir }, i) =>
        buildHarnessEntries({
          id,
          dir,
          specName: ["box-indexed", "box-named"][i] as string,
          groups: [],
          tags: [],
        }),
      );
      expect(held.filter((each) => each.id === PEOPLE)).toHaveLength(2);
      expect((await ask("")).size).toBe(held.length - 2);
      for (const secret of [undefined, reader.secret]) {
        for (const q of [PEOPLE, "Pat's leave"]) {
          expect([q, JSON.stringify((await ask(q, secret)).entries)]).not.toEqual([
            q,
            expect.stringContaining(PEOPLE),
          ]);
        }
      }

      // Nor is an article it wrote: where nothing can say who wrote one, none is listed.
      for (const secret of [undefined, reader.secret]) {
        expect(JSON.stringify((await ask("pats handover", secret)).entries)).not.toContain("pats");
      }
      openHangarRegistry({
        root: home.t.registryRoot,
        env: { CREWHAUS_WATCHME_ROOT: join(home.t.workspace, "watchme") },
        now: Date.now,
        onWarn: () => {},
      }).archive(named.id, { at: new Date().toISOString(), by: "sam", cmd: "cmd_x" });
      for (const q of ["pats handover", "front desk"])
        expect(rows(await ask(q), named)).toEqual([]);

      // Without leave to read content: names, and no fact.
      expect(rows(await ask("visi", reader.secret), indexed)).toEqual([
        ["session", "Visiting hours"],
        ["wiki", "Visitors"],
      ]);

      // A mark newer than the index is kept too, with no pass since.
      const size = (await ask("")).size;
      await aboutSomeone(indexed.dir, SEEN);
      expect(rows(await ask(SEEN), indexed)).toEqual([]);
      expect(rows(await ask("visiting"), indexed)).toEqual([]);
      expect((await ask("")).size).toBe(size - 1);
    } finally {
      await home.t.stop();
      _resetKnowledgePassesForTest();
    }
  }, 60_000); // a booted Home, two harnesses and an index

  test("a waiting request is found by whoever may see it, and its decision's id is not served", async () => {
    const { v1Home } = await import("./__test__/v1-home");
    const home = await v1Home();
    try {
      const asked = "appr_00000000000000a1";
      const h = await home.harness("box-asks", {
        sessions: [{ id: SEEN, name: "Visiting hours" }],
        approvals: [
          {
            id: asked,
            toolName: "SendMessage",
            inputHash: "hash-1",
            input: { channel: "ops" },
            runId: "run_00000000000000a0",
            sessionId: SEEN,
            surface: "daemon",
            createdAt: new Date().toISOString(),
          },
        ],
      });
      const viewer = await home.member("Vera", "viewer");
      const reader = await home.service("box-asks-names", [h.id], { permissions: ["home.read"] });
      for (const secret of [undefined, viewer.secret, reader.secret]) {
        const { body } = await home.call("GET", "/api/search?q=sendmess", {
          ...(secret !== undefined ? { secret } : {}),
        });
        const entries = body["entries"] as OmniEntry[];
        expect(entries.map((each) => [each.kind, each.title])).toEqual([
          ["approval", "SendMessage"],
        ]);
        expect(JSON.stringify(body)).not.toContain(asked);
      }
    } finally {
      await home.t.stop();
    }
  }, 30_000); // a booted Home and a member's sign-in

  test("rebuilding search is offered to a caller who may run jobs there, and to no other", async () => {
    const { v1Home } = await import("./__test__/v1-home");
    const home = await v1Home();
    try {
      const h = await home.harness("menu-search");
      const viewer = await home.member("Vinnie", "viewer");
      const offered = async (secret?: string) =>
        (
          await home.call("GET", "/api/search?q=reindex%20menu", {
            ...(secret !== undefined ? { secret } : {}),
          })
        ).body["actions"];
      expect(await offered()).toEqual([
        {
          id: `reindex:${h.id}`,
          label: "Rebuild search for menu-search",
          route: "knowledge.reindex",
          operation: "knowledge.reindex",
          params: { id: h.id },
          cliTwin: `cd '${h.dir}' && crewhaus knowledge reindex`,
          confirm: true,
        },
      ]);
      expect(await offered(viewer.secret)).toEqual([]);
    } finally {
      await home.t.stop();
    }
  }, 30_000); // a booted Home and a member's sign-in
});
