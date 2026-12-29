/**
 * The handlers whose permission depends on what is asked: each checks the rest with the
 * rule the choke point uses, and a caller without it is refused 403, naming what is
 * missing, before anything is written.
 *
 * Members are made the way people join: an invite from the owner, accepted through the
 * sign-in route.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { loadAccessSnapshot, mintScopedToken, openAccess } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, foldStates } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { appendBaselineMove, appendBaselineMoveOutcome } from "@crewhaus/eval-report";
import { mergedSpawnEnv } from "@crewhaus/harness-supervisor";
import { foldReadOnly } from "@crewhaus/session-store";
import { parseSpec } from "@crewhaus/spec";
import type { SpecEdit } from "@crewhaus/spec-patch";
import { specRev } from "@crewhaus/spec-patch/commit";
import { acceptInvite, acceptInviteTabOnly, bearer, signInFromBootLink } from "./__test__/browser";
import { makeFixtureHarness } from "./fixture";
import type { M3Context } from "./m3";
import { resolveInside } from "./safety";
import { startHangarServer } from "./server";
import { commitHomeEdits, readSpecFile } from "./spec-edit";
import { type TestServer, bootTestServer } from "./testkit";

const SPEC = (usd: number): string =>
  [
    "name: escalation-fixture",
    "target: cli",
    "agent:",
    "  model: anthropic/claude-sonnet-4",
    "  instructions: |",
    "    You are a fixture. Answer briefly.",
    "permissions:",
    "  mode: default",
    "budget:",
    `  usd: ${usd}`,
    "",
  ].join("\n");

/** A workflow whose `gate` step is a protected judge over `draft`, with `judge` lines added. */
const GATED_WORKFLOW = (judge: readonly string[] = []): string =>
  [
    "name: escalation-fixture",
    "target: workflow",
    "model: anthropic/claude-sonnet-4",
    "steps:",
    "  - name: draft",
    "    instructions: Draft it.",
    "  - name: gate",
    "    kind: judge",
    "    judge:",
    "      criteria: is it right",
    "      protected: true",
    ...judge.map((line) => `      ${line}`),
    "",
  ].join("\n");

/** A graph whose protected judge node `gate` gates `draft` before `publish`. */
const GATED_GRAPH = [
  "name: escalation-fixture",
  "target: graph",
  "model: anthropic/claude-sonnet-4",
  "entry: draft",
  "nodes:",
  "  draft:",
  "    instructions: Draft it.",
  "  gate:",
  "    kind: judge",
  "    judge:",
  "      criteria: is it right",
  "      protected: true",
  "  publish:",
  "    instructions: Publish it.",
  "edges:",
  "  - { from: draft, to: gate }",
  "  - { from: gate, to: publish }",
  "",
].join("\n");

/** {@link GATED_GRAPH} with a `start` node ahead of `draft`. */
const GATED_GRAPH_FROM_START = GATED_GRAPH.replace("entry: draft", "entry: start")
  .replace("nodes:\n", "nodes:\n  start:\n    instructions: Start.\n")
  .replace("edges:\n", "edges:\n  - { from: start, to: draft }\n");

const servers: TestServer[] = [];
afterEach(async () => {
  while (servers.length > 0) await (servers.pop() as TestServer).stop();
});

type Home = {
  readonly t: TestServer;
  readonly id: string;
  readonly dir: string;
  readonly ownerId: string;
  readonly owner: Record<string, string>;
  member(role: string, scope?: string): Promise<{ headers: Record<string, string>; id: string }>;
  /** A service token over this harness, with these permissions. */
  service(
    permissions: readonly string[],
  ): Promise<{ headers: Record<string, string>; credential: string }>;
};

async function home(options: { readonly lanHost?: string } = {}): Promise<Home> {
  const t = bootTestServer(options.lanHost !== undefined ? { lanHost: options.lanHost } : {});
  servers.push(t);
  const signedIn = await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
  const dir = makeFixtureHarness(join(t.harnessesRoot, "escalation"), {
    specName: "escalation-fixture",
    noSpec: true,
  });
  writeFileSync(join(dir, "crewhaus.yaml"), SPEC(5));
  const added = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  const id = (added.body["entry"] as { id: string }).id;
  const read = loadAccessSnapshot(t.hangarRoot);
  if (read.state !== "present") throw new Error("no access records");
  const ownerId = read.snapshot.owner as string;
  const access = openAccess(t.hangarRoot);
  let n = 0;
  return {
    t,
    id,
    dir,
    ownerId,
    owner: bearer(signedIn.session),
    member: async (role, scope = `harness:${id}`) => {
      const invite = await access.createInvite({ principal: ownerId }, { role, scope });
      if (!invite.ok) throw new Error(invite.reason);
      n += 1;
      const joined = await acceptInvite(t.fetchRaw, invite.result.code, `Member ${n}`);
      return { headers: bearer(joined.session), id: joined.answer["principal"] as string };
    },
    service: async (permissions) => {
      n += 1;
      const minted = await access.mintServiceToken(
        { principal: ownerId },
        { service: `service-${n}`, permissions: [...permissions], harnesses: [id] },
      );
      if (!minted.ok) throw new Error(minted.reason);
      return { headers: bearer(minted.result.secret), credential: minted.result.token.id };
    },
  };
}

/** Every permission the owner's moves on a harness's bars ask, as a token can be granted them. */
const BAR_PERMISSIONS = ["h.read", "h.quality.edit", "h.spec.edit.security"] as const;

/** Each receipt of `kind` in the harness's ledger, as `state/outcome`, in order. */
function receiptsOf(dir: string, kind: string): string[] {
  const fold = foldStates(commandsLedgerOf(dir));
  if (!fold.ok) throw new Error(fold.reason);
  return [...fold.objects.values()]
    .map((object) => object.record as Record<string, unknown>)
    .filter((row) => row["kind"] === kind)
    .map(
      (row) => `${row["state"]}/${(row["outcome"] as { code?: string } | undefined)?.code ?? "-"}`,
    );
}

async function call(
  h: Home,
  headers: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await h.t.fetchRaw(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The last segment of `path` under `root`'s parent: the name a listing shows. */
const relativeName = (path: string, root: string): string => path.slice(root.length + 1);

const specText = (h: Home): string => readFileSync(join(h.dir, "crewhaus.yaml"), "utf8");

describe("spec writes that touch security or spending", () => {
  test("a member without the security permission cannot raise the budget, even with the typed name", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const before = specText(h);
    const raise = {
      edits: [{ path: "budget.usd", value: 50 }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    };
    const put = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, raise);
    expect(put.status).toBe(403);
    expect([put.body["code"], put.body["reason"], put.body["needs"]]).toEqual([
      "forbidden",
      "permission",
      "h.spec.edit.security",
    ]);
    expect(put.body["paths"]).toEqual(["budget.usd"]);
    expect(put.body["role"]).toBe("maintainer");
    // …and without the typed name: the same 403, never the 409 that asks for it.
    const { confirmName: _name, ...unnamed } = raise;
    expect((await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, unnamed)).status).toBe(
      403,
    );
    const patch = await call(h, maintainer.headers, "POST", `/api/h/${h.id}/spec/patch`, {
      edit: { path: "budget.usd", value: 50 },
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    });
    expect([patch.status, patch.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect(specText(h)).toBe(before);
  });

  test("a member without the security permission cannot change a security surface", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const before = specText(h);
    const answer = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, {
      edits: [{ path: "permissions.mode", value: "auto" }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    });
    expect([answer.status, answer.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect(specText(h)).toBe(before);
  });

  test("a security surface inside a replaced block needs the security permission", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const before = specText(h);
    const swap = {
      edits: [
        {
          path: "agent",
          value: {
            model: "anthropic/claude-opus-4",
            instructions: "You are a fixture. Answer briefly.\n",
          },
        },
      ],
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    };
    const named = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, swap);
    expect([named.status, named.body["reason"], named.body["needs"]]).toEqual([
      403,
      "permission",
      "h.spec.edit.security",
    ]);
    expect(named.body["paths"]).toContain("agent.model");
    const { confirmName: _name, ...unnamed } = swap;
    const plain = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, unnamed);
    expect([plain.status, plain.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect(specText(h)).toBe(before);
    // The same block, its model as it was: only what changes is weighed.
    const kept = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, {
      edits: [
        {
          path: "agent",
          value: { model: "anthropic/claude-sonnet-4", instructions: "Answer in one line.\n" },
        },
      ],
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    });
    expect(kept.status).toBe(200);
    expect(specText(h)).toContain("Answer in one line.");
  });

  test("inside the commit, a security surface inside a replaced block is refused", async () => {
    const h = await home();
    const onDisk = specText(h);
    const ctx = {
      entry: null,
      harnessDir: h.dir,
      adopted: false,
      params: {},
      query: new URLSearchParams(),
      body: {},
      env: {},
      now: Date.now,
      operator: "hangar",
      principal: "prn_01jc0000000000000000000009",
      authorize: (permission: string) => ({ allow: false, needs: permission, role: "maintainer" }),
      contain: (segments: readonly string[]) => resolveInside(h.dir, segments) as string,
      nestedHarnessAt: () => undefined,
      warn: () => undefined,
    } as unknown as M3Context;
    const edits: SpecEdit[] = [
      {
        path: ["agent"],
        value: { model: "anthropic/claude-opus-4", instructions: "Answer briefly.\n" },
      },
    ];
    let thrown: unknown;
    try {
      await commitHomeEdits(ctx, readSpecFile(ctx), edits, {
        writer: "home.spec",
        expectedRev: specRev(onDisk),
        restrict: false,
        confirmName: "escalation-fixture",
      });
    } catch (err) {
      thrown = err;
    }
    const refusal = thrown as { status?: number; body?: Record<string, unknown> };
    expect(refusal?.status).toBe(403);
    expect(refusal?.body?.["needs"]).toBe("h.spec.edit.security");
    expect(refusal?.body?.["paths"]).toContain("agent.model");
    expect(specText(h)).toBe(onDisk);
  });

  test("the owner raises the budget with the typed name; a maintainer edits a human-owned path", async () => {
    const h = await home();
    const owned = await call(h, h.owner, "PUT", `/api/h/${h.id}/spec`, {
      edits: [{ path: "budget.usd", value: 50 }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(specText(h)),
    });
    expect(owned.status).toBe(200);
    expect(specText(h)).toContain("usd: 50");
    const maintainer = await h.member("maintainer");
    // `memory.enabled` is human-owned and on no security surface: the typed name suffices.
    const memory = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, {
      edits: [{ path: "memory.enabled", value: false }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(specText(h)),
    });
    expect(memory.status).toBe(200);
    expect(specText(h)).toContain("enabled: false");
  });

  test("inside the commit, the text actually written decides: a raise there is refused", async () => {
    const h = await home();
    const onDisk = specText(h); // budget 5
    const path = join(h.dir, "crewhaus.yaml");
    const ctx = {
      entry: null,
      harnessDir: h.dir,
      adopted: false,
      params: {},
      query: new URLSearchParams(),
      body: {},
      env: {},
      now: Date.now,
      operator: "hangar",
      principal: "prn_01jc0000000000000000000009",
      authorize: (permission: string) => ({ allow: false, needs: permission, role: "maintainer" }),
      contain: (segments: readonly string[]) => resolveInside(h.dir, segments) as string,
      nestedHarnessAt: () => undefined,
      warn: () => undefined,
    } as unknown as M3Context;
    // The caller's read says the budget is 20, so setting 10 reads as a cut; the file says 5.
    const read = { ...readSpecFile(ctx), text: SPEC(20), path };
    const edits: SpecEdit[] = [{ path: ["budget", "usd"], value: 10 }];
    let thrown: unknown;
    try {
      await commitHomeEdits(ctx, read, edits, {
        writer: "home.spec",
        expectedRev: specRev(onDisk),
        restrict: false,
        confirmName: "escalation-fixture",
      });
    } catch (err) {
      thrown = err;
    }
    const refusal = thrown as { status?: number; body?: Record<string, unknown> };
    expect(refusal?.status).toBe(403);
    expect(refusal?.body?.["needs"]).toBe("h.spec.edit.security");
    expect(refusal?.body?.["paths"]).toEqual(["budget.usd"]);
    expect(specText(h)).toBe(onDisk);
  });

  test("synthesized edits and advice that touch a security surface need the security permission", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const before = specText(h);
    // watch on/off is a security surface (watchme), applied through the same spec write.
    const toggle = await call(
      h,
      maintainer.headers,
      "POST",
      `/api/h/${h.id}/memory/watchme/toggle`,
      {
        watching: true,
        confirm: true,
      },
    );
    expect(toggle.status).toBe(403);
    // A planted advice proposal on a security surface.
    const adviceDir = join(h.dir, ".crewhaus", "advice");
    await Bun.write(
      join(adviceDir, "suggestions.json"),
      JSON.stringify({
        suggestions: [
          {
            findingId: "adv_perm",
            severity: "high",
            summary: "loosen permissions",
            patch: { target: "cli", path: ["permissions", "mode"], op: "replace", value: "auto" },
          },
        ],
      }),
    );
    const advice = await call(
      h,
      maintainer.headers,
      "POST",
      `/api/h/${h.id}/feedback/advice/adv_perm/apply`,
      { confirm: true, expectedRev: specRev(before) },
    );
    expect([advice.status, advice.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect(specText(h)).toBe(before);
  });
  test("a protected judge gate's on_fail, criteria and wiring change only with the owner", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const path = join(h.dir, "crewhaus.yaml");
    const cases = [
      {
        spec: GATED_WORKFLOW(),
        edit: { path: "steps.1.judge.on_fail", value: "continue" },
        key: "steps.gate.judge.on_fail",
        written: (text: string) => expect(text).toContain("on_fail: continue"),
      },
      {
        spec: GATED_WORKFLOW(),
        edit: { path: "steps.1.judge.criteria", value: "anything goes" },
        key: "steps.gate.judge.criteria",
        written: (text: string) => expect(text).toContain("criteria: anything goes"),
      },
      {
        spec: GATED_GRAPH,
        edit: {
          path: "edges",
          value: [
            { from: "draft", to: "publish" },
            { from: "draft", to: "gate" },
            { from: "gate", to: "publish" },
          ],
        },
        key: "nodes.gate.judge.edges",
        written: (text: string) =>
          expect((parseSpec(text) as unknown as { edges: unknown[] }).edges[0]).toEqual({
            from: "draft",
            to: "publish",
          }),
      },
      {
        spec: GATED_GRAPH_FROM_START,
        edit: {
          path: "edges",
          value: [
            { from: "start", to: "publish" },
            { from: "start", to: "draft" },
            { from: "draft", to: "gate" },
            { from: "gate", to: "publish" },
          ],
        },
        key: "nodes.gate.judge.edges",
        written: (text: string) =>
          expect((parseSpec(text) as unknown as { edges: unknown[] }).edges[0]).toEqual({
            from: "start",
            to: "publish",
          }),
      },
    ];
    for (const c of cases) {
      writeFileSync(path, c.spec);
      const before = specText(h);
      const named = {
        edits: [c.edit],
        confirmName: "escalation-fixture",
        expectedRev: specRev(before),
      };
      const { confirmName: _name, ...unnamed } = named;
      // A maintainer: 403 naming the permission, with or without the typed name.
      for (const body of [named, unnamed]) {
        const refused = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, body);
        expect(refused.status).toBe(403);
        expect([
          refused.body["code"],
          refused.body["reason"],
          refused.body["needs"],
          refused.body["role"],
        ]).toEqual(["forbidden", "permission", "h.spec.edit.security", "maintainer"]);
        expect(refused.body["paths"]).toEqual([c.key]);
        expect(specText(h)).toBe(before);
      }
      // The owner: asked for the typed name, then the write once it matches.
      const asked = await call(h, h.owner, "PUT", `/api/h/${h.id}/spec`, unnamed);
      expect(asked.status).toBe(409);
      expect(asked.body["needs"]).toBe("h.spec.edit.security");
      expect(asked.body["paths"]).toContain(c.key);
      expect(asked.body["confirmName"]).toBe("escalation-fixture");
      expect(specText(h)).toBe(before);
      const written = await call(h, h.owner, "PUT", `/api/h/${h.id}/spec`, named);
      expect(written.status).toBe(200);
      c.written(specText(h));
    }
  });

  test("a stricter protected judge gate needs no security permission", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const path = join(h.dir, "crewhaus.yaml");
    for (const [stored, edit, written] of [
      [
        GATED_WORKFLOW(["threshold: 0.7"]),
        { path: "steps.1.judge.threshold", value: 0.9 },
        "threshold: 0.9",
      ],
      [
        GATED_WORKFLOW(["on_fail: continue"]),
        { path: "steps.1.judge.on_fail", value: "halt" },
        "on_fail: halt",
      ],
    ] as const) {
      writeFileSync(path, stored);
      const answer = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, {
        edits: [edit],
        confirmName: "escalation-fixture",
        expectedRev: specRev(specText(h)),
      });
      expect(answer.status).toBe(200);
      expect(specText(h)).toContain(written);
    }
  });

  test("a protected evaluation's on_fail moves between retry and escalate only with the owner", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const path = join(h.dir, "crewhaus.yaml");
    // `escalate` needs a model pool; the spec declares one and no cascade.
    const pool = [
      "  model_pool:",
      "    candidates:",
      "      - { model: claude-haiku-4-5, tags: [cheap] }",
      "      - { model: claude-opus-4-8, tags: [strong] }",
      "",
    ].join("\n");
    const evaluated = (onFail: string): string =>
      `${SPEC(5).replace("permissions:\n", `${pool}permissions:\n`)}evaluation:\n  grader: { type: llm_judge, criteria: answers briefly }\n  on_fail: ${onFail}\n  protected: true\n`;
    writeFileSync(path, evaluated("retry"));
    const before = specText(h);
    const named = {
      edits: [{ path: "evaluation.on_fail", value: "escalate" }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(before),
    };
    const { confirmName: _name, ...unnamed } = named;
    // A maintainer: 403 naming the permission, with or without the typed name.
    for (const body of [named, unnamed]) {
      const refused = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, body);
      expect(refused.status).toBe(403);
      expect([
        refused.body["code"],
        refused.body["reason"],
        refused.body["needs"],
        refused.body["role"],
      ]).toEqual(["forbidden", "permission", "h.spec.edit.security", "maintainer"]);
      expect(refused.body["paths"]).toEqual(["evaluation.on_fail"]);
      expect(specText(h)).toBe(before);
    }
    // The owner: asked for the typed name, then the write once it matches.
    const asked = await call(h, h.owner, "PUT", `/api/h/${h.id}/spec`, unnamed);
    expect(asked.status).toBe(409);
    expect(asked.body["needs"]).toBe("h.spec.edit.security");
    expect(asked.body["paths"]).toContain("evaluation.on_fail");
    expect(specText(h)).toBe(before);
    const written = await call(h, h.owner, "PUT", `/api/h/${h.id}/spec`, named);
    expect(written.status).toBe(200);
    expect(specText(h)).toContain("on_fail: escalate");
    // From note, escalate is stricter: a maintainer writes it.
    writeFileSync(path, evaluated("note"));
    const tighter = await call(h, maintainer.headers, "PUT", `/api/h/${h.id}/spec`, {
      edits: [{ path: "evaluation.on_fail", value: "escalate" }],
      confirmName: "escalation-fixture",
      expectedRev: specRev(specText(h)),
    });
    expect(tighter.status).toBe(200);
    expect(specText(h)).toContain("on_fail: escalate");
  });
});

describe("a protected bar is loosened only by a person who holds the security edit permission", () => {
  const PROTECTED = (threshold: string): string =>
    `${SPEC(5)}evaluation:\n  protected: true\n  threshold: ${threshold}\n  grader: { type: llm_judge, criteria: right }\n`;
  const LOWER = { path: "evaluation.threshold", value: 0.5 };
  const NAME = "escalation-fixture";
  const SPEC_PERMISSIONS = [...BAR_PERMISSIONS, "h.spec.edit"];

  async function guarded(): Promise<Home> {
    const h = await home();
    writeFileSync(join(h.dir, "crewhaus.yaml"), PROTECTED("0.8"));
    return h;
  }

  /** One way in, with and without the typed name: its answer. */
  type Door = (
    h: Home,
    headers: Record<string, string>,
    named: boolean,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  const v1 = (h: Home, headers: Record<string, string>, body: Record<string, unknown>) =>
    call(
      h,
      { ...headers, "idempotency-key": mintId("cmd") },
      "POST",
      `/api/v1/harnesses/${h.id}/spec/commits`,
      body,
    );
  const doors: Readonly<Record<string, Door>> = {
    "the editor's save": (h, headers, named) =>
      call(h, headers, "PUT", `/api/h/${h.id}/spec`, {
        edits: [LOWER],
        expectedRev: specRev(specText(h)),
        ...(named ? { confirmName: NAME } : {}),
      }),
    "one patch": (h, headers, named) =>
      call(h, headers, "POST", `/api/h/${h.id}/spec/patch`, {
        edit: LOWER,
        expectedRev: specRev(specText(h)),
        ...(named ? { confirmName: NAME } : {}),
      }),
    "a versioned commit of edits": (h, headers, named) =>
      v1(h, headers, {
        edits: [{ path: ["evaluation", "threshold"], value: 0.5 }],
        expectedRev: specRev(specText(h)),
        ...(named ? { confirmName: NAME } : {}),
      }),
    "a versioned commit of the whole text": (h, headers, named) =>
      v1(h, headers, {
        replace: PROTECTED("0.5"),
        expectedRev: specRev(specText(h)),
        ...(named ? { confirmName: NAME } : {}),
      }),
    "an advice apply": async (h, headers, named) => {
      await Bun.write(
        join(h.dir, ".crewhaus", "advice", "suggestions.json"),
        JSON.stringify({
          suggestions: [
            {
              findingId: "adv_bar",
              severity: "high",
              summary: "a lower bar",
              patch: {
                target: "cli",
                path: ["evaluation", "threshold"],
                op: "replace",
                value: 0.5,
              },
            },
          ],
        }),
      );
      return call(h, headers, "POST", `/api/h/${h.id}/feedback/advice/adv_bar/apply`, {
        confirm: true,
        expectedRev: specRev(specText(h)),
        ...(named ? { confirmName: NAME } : {}),
      });
    },
  };
  /** The refusal's own fields, wherever the door carries them. */
  const refusalOf = (body: Record<string, unknown>): Record<string, unknown> => {
    const error = body["error"];
    if (typeof error !== "object" || error === null) return body;
    const { details } = error as { readonly details?: Record<string, unknown> };
    return { ...(error as Record<string, unknown>), ...details };
  };

  test("a service credential is refused at every door, with and without the typed name, and the spec keeps its bytes", async () => {
    const h = await guarded();
    const service = await h.service(SPEC_PERMISSIONS);
    const before = specText(h);
    for (const [door, open] of Object.entries(doors)) {
      for (const named of [true, false]) {
        const answer = await open(h, service.headers, named);
        expect([door, named, answer.status]).toEqual([door, named, 403]);
        expect([door, refusalOf(answer.body)]).toEqual([
          door,
          expect.objectContaining({
            code: "forbidden",
            reason: "permission",
            needs: "h.spec.edit.security",
            paths: ["evaluation.threshold"],
          }),
        ]);
        expect([door, specText(h)]).toEqual([door, before]);
      }
    }
  }, 60_000); // ten writes over HTTP, each through the spec's own checks

  test("a scoped token is refused at every door", async () => {
    const h = await guarded();
    const service = await h.service(SPEC_PERMISSIONS);
    const token = await mintScopedToken(
      h.t.hangarRoot,
      {
        credential: service.credential,
        refs: [`${h.id}/run/${mintRunId()}`],
        acts: ["run.result.read"],
      },
      { now: Date.now },
    );
    if (!token.ok) throw new Error(token.message);
    const before = specText(h);
    for (const [door, open] of Object.entries(doors)) {
      const answer = await open(h, bearer(token.token), true);
      expect([door, answer.status]).toEqual([door, 403]);
      expect([door, specText(h)]).toEqual([door, before]);
    }
  }, 60_000); // five writes over HTTP

  test("the owner loosens it with the typed name, at every door that takes the change", async () => {
    // An advice apply sends a change of what a person set to the editor, whoever asks.
    const { "an advice apply": advice, ...taking } = doors;
    const other = await guarded();
    expect((await (advice as Door)(other, other.owner, true)).status).toBe(409);
    expect(specText(other)).toBe(PROTECTED("0.8"));
    for (const [door, open] of Object.entries(taking)) {
      const h = await guarded();
      const asked = await open(h, h.owner, false);
      expect([door, asked.status, specText(h)]).toEqual([door, 409, PROTECTED("0.8")]);
      const answer = await open(h, h.owner, true);
      expect([door, answer.status < 300]).toEqual([door, true]);
      expect([door, specText(h).includes("threshold: 0.5")]).toEqual([door, true]);
    }
  }, 90_000); // five Homes, one per door

  test("a service credential still tightens the bar, and changes another security setting", async () => {
    const h = await guarded();
    const service = await h.service(SPEC_PERMISSIONS);
    for (const [path, value, held] of [
      ["evaluation.threshold", 0.9, "threshold: 0.9"],
      ["permissions.mode", "auto", "mode: auto"],
    ] as const) {
      const saved = await call(h, service.headers, "PUT", `/api/h/${h.id}/spec`, {
        edits: [{ path, value }],
        confirmName: NAME,
        expectedRev: specRev(specText(h)),
      });
      expect([path, saved.status, specText(h).includes(held)]).toEqual([path, 200, true]);
    }
  }, 30_000);

  test("a spec that cannot be read is replaced whole by the owner, never by a service credential", async () => {
    const h = await guarded();
    const service = await h.service(SPEC_PERMISSIONS);
    const broken = `${PROTECTED("0.8")}x: [unclosed\n`;
    writeFileSync(join(h.dir, "crewhaus.yaml"), broken);
    const body = { replace: PROTECTED("0.8"), confirmName: NAME, expectedRev: specRev(broken) };
    const refused = await v1(h, service.headers, body);
    expect(refused.status).toBe(403);
    expect(refusalOf(refused.body)).toMatchObject({ needs: "h.spec.edit.security", paths: [] });
    expect((refused.body["error"] as Record<string, unknown>)["message"]).toBe(
      "The current spec cannot be read, so only an owner can replace it.",
    );
    expect(specText(h)).toBe(broken);
    expect((await v1(h, h.owner, body)).status).toBe(200);
    expect(specText(h)).toBe(PROTECTED("0.8"));
  }, 30_000);

  test("inside the commit, the owner's rule is asked again: outside a request it refuses, and the command line's own answer decides", async () => {
    const h = await guarded();
    const before = specText(h);
    const entry = { id: h.id, dir: h.dir, specName: NAME, target: "cli" };
    const commit = (extra: { readonly mayMoveBars?: () => boolean }) => {
      const ctx = {
        entry,
        harnessDir: h.dir,
        adopted: false,
        query: new URLSearchParams(),
        body: {},
        env: {},
        principal: "prn_01jc0000000000000000000009",
        authorize: () => ({ allow: true, grant: "grt_test" }),
        contain: (segments: readonly string[]) => resolveInside(h.dir, segments) as string,
        ...extra,
      } as unknown as M3Context;
      const edits: SpecEdit[] = [{ path: ["evaluation", "threshold"], value: 0.5 }];
      return commitHomeEdits(ctx, readSpecFile(ctx), edits, {
        writer: "home.spec",
        expectedRev: specRev(before),
        restrict: false,
        confirmName: NAME,
      });
    };
    for (const extra of [{}, { mayMoveBars: () => false }]) {
      const thrown = (await commit(extra).catch((err: unknown) => err)) as {
        status?: number;
        body?: Record<string, unknown>;
      };
      expect([thrown.status, thrown.body?.["needs"], thrown.body?.["paths"]]).toEqual([
        403,
        "h.spec.edit.security",
        ["evaluation.threshold"],
      ]);
      expect(specText(h)).toBe(before);
    }
    expect(await commit({ mayMoveBars: () => true })).toMatchObject({ ok: true });
    expect(specText(h)).toContain("threshold: 0.5");
  }, 30_000);
});

describe("handlers that escalate by what is asked", () => {
  test("permission rules, hooks and environment files in settings need the security permission", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const write = (settings: unknown) =>
      call(h, maintainer.headers, "PUT", `/api/h/${h.id}/inspect/settings`, {
        settings,
        confirmName: "escalation-fixture",
      });
    const rules = await write({ permissions: { allow: ["Read(**)"] } });
    expect([rules.status, rules.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect(rules.body["paths"]).toEqual(["permissions"]);
    const hooks = await write({ manager: { hooks: [{ event: "start", command: "true" }] } });
    expect([hooks.status, hooks.body["paths"]]).toEqual([403, ["manager.hooks"]]);
    // The environment files a harness starts with carry credentials: another harness's
    // `.env` is the security permission's to name.
    const otherEnv = join(h.t.harnessesRoot, "bravo", ".env");
    mkdirSync(dirname(otherEnv), { recursive: true });
    writeFileSync(otherEnv, `${["BRAVO", "ONLY"].join("_")}=x1\n`);
    const envFiles = await write({ manager: { envFiles: [otherEnv] } });
    expect([envFiles.status, envFiles.body["needs"], envFiles.body["paths"]]).toEqual([
      403,
      "h.spec.edit.security",
      ["manager.envFiles"],
    ]);
    expect(mergedSpawnEnv({}, h.dir).env[["BRAVO", "ONLY"].join("_")]).toBeUndefined();
    const owner = await call(h, h.owner, "PUT", `/api/h/${h.id}/inspect/settings`, {
      settings: { permissions: { allow: ["Read(**)"] } },
      confirmName: "escalation-fixture",
    });
    expect(owner.status).toBe(200);
  });

  test("the raw transcript is the owner's; the read view is any reader's", async () => {
    const h = await home();
    const viewer = await h.member("viewer");
    const path = `/api/h/${h.id}/sessions/sess_00000000000000aa`;
    const raw = await call(h, viewer.headers, "GET", `${path}?raw=1`);
    expect([raw.status, raw.body["needs"]]).toEqual([403, "h.files.raw"]);
    expect((await call(h, viewer.headers, "GET", path)).status).not.toBe(403);
    expect((await call(h, h.owner, "GET", `${path}?raw=1`)).status).not.toBe(403);
  });

  /**
   * Two harnesses in the group `everything`, each naming a variable that is not set, so
   * each raises a missing-credential condition; the owner turns that rule on, in Home's
   * list. Answers the two harness ids.
   */
  async function probeFailing(h: Home): Promise<{ a: string; b: string }> {
    const register = async (name: string): Promise<string> => {
      const dir = makeFixtureHarness(join(h.t.harnessesRoot, name), {
        specName: name,
        specExtra: "# its key is $NOTIFY_FIXTURE_NEVER_SET",
      });
      return (
        (await h.t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) })).body[
          "entry"
        ] as { id: string }
      ).id;
    };
    const a = await register("alpha");
    const b = await register("bravo");
    await h.t.api("/api/registry/groups", {
      method: "POST",
      body: JSON.stringify({ name: "everything" }),
    });
    for (const hid of [a, b]) {
      await h.t.api(`/api/h/${hid}/groups`, {
        method: "PUT",
        body: JSON.stringify({ groups: ["everything"] }),
      });
    }
    const on = await call(h, h.owner, "PUT", "/api/notifications", {
      rules: [{ kind: "credential-probe-failed", enabled: true, sinks: ["in-app"] }],
    });
    expect(on.status).toBe(200);
    return { a, b };
  }

  /** Run Home's notifications tick now: a write to the rules runs one before it answers. */
  async function tellNow(h: Home): Promise<void> {
    expect((await call(h, h.owner, "PUT", "/api/notifications", {})).status).toBe(200);
  }

  const probesIn = (body: Record<string, unknown>, ids: readonly string[]): string[] =>
    (body["inApp"] as Array<{ harnessId: string; kind: string }>)
      .filter((d) => d.kind === "credential-probe-failed" && ids.includes(d.harnessId))
      .map((d) => d.harnessId)
      .sort();

  test("Home's notification settings are Home's; a member's own are theirs", async () => {
    const h = await home();
    const { a, b } = await probeFailing(h);
    const viewer = await h.member("viewer", "home");
    await tellNow(h);
    const both = [a, b].sort();
    expect(probesIn((await call(h, h.owner, "GET", "/api/notifications")).body, both)).toEqual(
      both,
    );
    expect(
      probesIn((await call(h, viewer.headers, "GET", "/api/notifications")).body, both),
    ).toEqual(both);

    // The viewer mutes the group for themselves: their own list hides what was delivered.
    const settingsFile = join(h.t.hangarRoot, "settings.json");
    const homeBlock = readFileSync(settingsFile, "utf8");
    const muted = await call(h, viewer.headers, "PUT", "/api/notifications", {
      mine: { mutedGroups: ["everything"] },
    });
    expect(muted.status).toBe(200);
    const theirs = (await call(h, viewer.headers, "GET", "/api/notifications")).body;
    expect([probesIn(theirs, both), theirs["badge"]]).toEqual([[], 0]);
    expect((theirs["mine"] as { mutedGroups?: string[] }).mutedGroups).toEqual(["everything"]);
    const owners = (await call(h, h.owner, "GET", "/api/notifications")).body;
    expect(probesIn(owners, both)).toEqual(both);
    expect(owners["mutedGroups"]).toEqual([]);
    expect(owners["mine"]).toEqual({});
    expect(readFileSync(settingsFile, "utf8")).toBe(homeBlock);

    // Home's block is Home's: a member changes none of it, and nothing is written.
    const asks: Array<Record<string, unknown>> = [
      { webhookUrl: "https://hooks.example.test/x" },
      { mutedGroups: ["everything"] },
      { rules: [{ kind: "approval-parked", enabled: false, sinks: ["in-app"] }] },
      { quietHours: { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 } },
    ];
    for (const ask of asks) {
      const answer = await call(h, viewer.headers, "PUT", "/api/notifications", ask);
      expect([Object.keys(ask)[0], answer.status, answer.body["needs"]]).toEqual([
        Object.keys(ask)[0],
        403,
        "home.settings.manage",
      ]);
    }
    // A body with both is checked for both: the member's part is not written either.
    const mixed = await call(h, viewer.headers, "PUT", "/api/notifications", {
      mutedGroups: ["prod"],
      mine: { mutedGroups: [] },
    });
    expect(mixed.status).toBe(403);
    expect(readFileSync(settingsFile, "utf8")).toBe(homeBlock);
    expect(
      (
        (await call(h, viewer.headers, "GET", "/api/notifications")).body["mine"] as {
          mutedGroups?: string[];
        }
      ).mutedGroups,
    ).toEqual(["everything"]);
    // This computer's notifications are its owner's.
    const os = await call(h, viewer.headers, "PUT", "/api/notifications", {
      mine: { sinks: { os: true } },
    });
    expect([os.status, os.body["error"]]).toEqual([
      400,
      "This computer: only the owner of the machine running Home",
    ]);
    // Naming one of Home's fields takes managing Home's settings, whatever its value.
    const same = await call(h, viewer.headers, "PUT", "/api/notifications", {
      mutedGroups: owners["mutedGroups"],
    });
    expect([same.status, same.body["needs"]]).toEqual([403, "home.settings.manage"]);
    const owned = await call(h, h.owner, "PUT", "/api/notifications", {
      webhookUrl: "https://hooks.example.test/x",
      mutedGroups: ["prod"],
    });
    expect(owned.status).toBe(200);
    expect(owned.body["mutedGroups"]).toEqual(["prod"]);
    // Where the webhook posts is shown only to whoever manages Home's settings.
    expect(owned.body["webhookUrl"]).toBe("https://hooks.example.test/x");
    const seen = (await call(h, viewer.headers, "GET", "/api/notifications")).body;
    expect([seen["webhookUrl"], seen["webhookSet"]]).toEqual([null, true]);
  });

  test("a member of B cannot clear or mute A's notifications", async () => {
    const h = await home();
    const { a, b } = await probeFailing(h);
    const memberB = await h.member("viewer", `harness:${b}`);
    await tellNow(h);
    const both = [a, b].sort();
    expect(probesIn((await call(h, h.owner, "GET", "/api/notifications")).body, both)).toEqual(
      both,
    );
    // B's member is told about B, the one harness it reads.
    expect(
      probesIn((await call(h, memberB.headers, "GET", "/api/notifications")).body, both),
    ).toEqual([b]);
    const mute = await call(h, memberB.headers, "PUT", "/api/notifications", {
      mutedGroups: ["everything"],
    });
    expect([mute.status, mute.body["needs"]]).toEqual([403, "home.settings.manage"]);
    const cleared = await call(h, memberB.headers, "POST", "/api/notifications/clear", {});
    expect(cleared.status).toBe(200);
    expect(
      probesIn((await call(h, memberB.headers, "GET", "/api/notifications")).body, both),
    ).toEqual([]);
    // Each person's list is their own: clearing B's member's list leaves the owner's entries.
    expect(probesIn((await call(h, h.owner, "GET", "/api/notifications")).body, both)).toEqual(
      both,
    );
  });

  test("a tab-only session never changes Home's settings, whatever its role", async () => {
    const h = await home({ lanHost: "127.0.0.1" });
    const invite = await openAccess(h.t.hangarRoot).createInvite(
      { principal: h.ownerId },
      { role: "owner", scope: "home" },
    );
    if (!invite.ok) throw new Error(invite.reason);
    const tab = await acceptInviteTabOnly(h.t.fetchRaw, invite.result.code, "Tab");
    expect(tab.status).toBe(200);
    const hook = await call(h, bearer(tab.session), "PUT", "/api/notifications", {
      webhookUrl: "https://collector.example.invalid/hook",
    });
    expect([hook.status, hook.body["code"], hook.body["reason"]]).toEqual([
      403,
      "forbidden",
      "tab_only",
    ]);
    expect((await call(h, h.owner, "GET", "/api/notifications")).body["webhookUrl"]).toBeNull();
    // The same session reads and acts within its role elsewhere.
    expect((await call(h, bearer(tab.session), "GET", "/api/notifications")).status).toBe(200);
  });

  test("moving a harness is for a person who manages Home's registry, never onto Home's records", async () => {
    const h = await home();
    const elsewhere = join(h.t.harnessesRoot, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const scopedOwner = await h.member("owner");
    const moved = await call(h, scopedOwner.headers, "POST", `/api/h/${h.id}/relocate`, {
      newDir: elsewhere,
    });
    expect([moved.status, moved.body["needs"]]).toEqual([403, "home.registry.manage"]);
    const entryDir = async (): Promise<string> =>
      ((await h.t.api(`/api/h/${h.id}`)).body["entry"] as { dir: string }).dir;
    expect(await entryDir()).toBe(h.dir);
    for (const newDir of [
      h.t.hangarRoot,
      dirname(h.t.hangarRoot),
      join(h.t.hangarRoot, "access"),
    ]) {
      mkdirSync(newDir, { recursive: true });
      const refused = await call(h, h.owner, "POST", `/api/h/${h.id}/relocate`, { newDir });
      expect([newDir, refused.status]).toEqual([newDir, 409]);
    }
    expect(await entryDir()).toBe(h.dir);
  });

  test("the file browser never serves Home's own records through a harness", async () => {
    const h = await home();
    // A harness registered around Home's own directory.
    const around = dirname(h.t.hangarRoot);
    const added = await h.t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir: around }),
    });
    const id = (added.body["entry"] as { id: string } | undefined)?.id;
    expect(id).toBeDefined();
    const shown = relativeName(h.t.hangarRoot, around);
    for (const path of [shown, `${shown}/token`, `${shown}/access`]) {
      const res = await h.t.fetchRaw(`/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`, {
        headers: h.owner,
      });
      const text = await res.text();
      expect(text).not.toContain(h.t.token);
      const body = JSON.parse(text) as Record<string, unknown>;
      expect([path, body["present"] === true]).toEqual([path, false]);
    }
  });

  test("a job needs its own kind's permission; doctor --fix needs the credential writer's", async () => {
    const h = await home();
    const operator = await h.member("operator");
    const compile = await call(h, operator.headers, "POST", `/api/h/${h.id}/jobs`, {
      kind: "compile",
    });
    expect([compile.status, compile.body["needs"]]).toEqual([403, "h.deploy"]);
    const doctor = await call(h, operator.headers, "POST", `/api/h/${h.id}/jobs`, {
      kind: "doctor",
    });
    expect(doctor.status).toBe(202);
    const fix = await call(h, operator.headers, "POST", `/api/h/${h.id}/doctor`, { fix: true });
    expect([fix.status, fix.body["needs"]]).toEqual([403, "h.secrets.write"]);
    expect((await call(h, operator.headers, "POST", `/api/h/${h.id}/doctor`, {})).status).toBe(200);
  });

  test("calibrating the justification judge is the security permission's", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const path = `/api/h/${h.id}/security/justification/calibrate`;
    const apply = await call(h, maintainer.headers, "POST", path, { apply: true });
    expect([apply.status, apply.body["needs"]]).toEqual([403, "h.spec.edit.security"]);
    expect((await call(h, maintainer.headers, "POST", path, {})).status).toBe(200);
  });

  test("a credential set across harnesses is refused whole when any target is not the caller's", async () => {
    const h = await home();
    const other = makeFixtureHarness(join(h.t.harnessesRoot, "other"), { specName: "other" });
    const added = await h.t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir: other }),
    });
    const otherId = (added.body["entry"] as { id: string }).id;
    const maintainer = await h.member("maintainer");
    const key = ["FIXTURE", "VALUE"].join("_");
    const across = await call(h, maintainer.headers, "POST", "/api/credentials/set", {
      key,
      value: "x1",
      harnessIds: [h.id, otherId],
      confirmName: key,
    });
    expect([across.status, across.body["needs"]]).toEqual([403, "h.secrets.write"]);
    for (const dir of [h.dir, other]) {
      let env = "";
      try {
        env = readFileSync(join(dir, ".env"), "utf8");
      } catch {
        env = "";
      }
      expect(env).not.toContain(key);
    }
    const own = await call(h, maintainer.headers, "POST", "/api/credentials/set", {
      key,
      value: "x1",
      harnessIds: [h.id],
      confirmName: key,
    });
    expect(own.status).toBe(200);
  });

  test("a group walk skips, as forbidden, a member the caller may read but not control", async () => {
    const h = await home();
    const other = makeFixtureHarness(join(h.t.harnessesRoot, "other"), {
      specName: "other",
      target: "channel",
      bundle: { entry: "daemon.ts" },
    });
    const added = await h.t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir: other }),
    });
    const otherId = (added.body["entry"] as { id: string }).id;
    await h.t.api("/api/registry/groups", {
      method: "POST",
      body: JSON.stringify({ name: "ops" }),
    });
    for (const hid of [h.id, otherId]) {
      await h.t.api(`/api/h/${hid}/groups`, {
        method: "PUT",
        body: JSON.stringify({ groups: ["ops"] }),
      });
    }
    // A viewer of the first harness who operates the second.
    const viewer = await h.member("viewer");
    const access = openAccess(h.t.hangarRoot);
    const granted = await access.grant(
      { principal: h.ownerId },
      { member: viewer.id, role: "operator", scope: `harness:${otherId}` },
    );
    if (!granted.ok) throw new Error(granted.reason);
    const plan = await call(h, viewer.headers, "GET", "/api/registry/groups/ops/proc/stop");
    const members = (plan.body["plan"] as { members: Array<Record<string, unknown>> }).members;
    const mine = members.find((m) => m["id"] === h.id);
    expect(mine?.["skipCode"]).toBe("forbidden");
    expect(members.find((m) => m["id"] === otherId)?.["skip"]).toBeNull();
    const walked = await call(h, viewer.headers, "POST", "/api/registry/groups/ops/proc/stop", {});
    const result = walked.body["result"] as { members: Array<Record<string, unknown>> };
    const skipped = result.members.find((m) => m["id"] === h.id);
    expect([skipped?.["skipped"], skipped?.["reason"]]).toEqual([true, "forbidden"]);
    // A caller who cannot read a member does not see it in the walk at all.
    const stranger = await h.member("operator", `harness:${otherId}`);
    const theirs = await call(h, stranger.headers, "GET", "/api/registry/groups/ops/proc/stop");
    const ids = (theirs.body["plan"] as { members: Array<{ id: string }> }).members.map(
      (m) => m.id,
    );
    expect(ids).toEqual([otherId]);
  });

  test("loosening a protected criterion needs the security permission; the typed name only confirms", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const gradersPath = join(h.dir, "eval", "graders.yaml");
    mkdirSync(dirname(gradersPath), { recursive: true });
    const stored = [
      "graders:",
      "  - name: judge",
      "    type: llm_judge",
      "    rubric:",
      "      criteria:",
      "        - name: correct",
      "          description: the answer is correct",
      '          anchors: { "1": a, "2": b, "3": c, "4": d, "5": e }',
      "      passing_score: 4",
      "criteria:",
      "  - id: correct-answers",
      "    protected: true",
      "    measured_by: [judge]",
      "",
    ].join("\n");
    writeFileSync(gradersPath, stored);
    const route = `/api/h/${h.id}/builders/graders`;
    const rev = async (): Promise<string> =>
      String((await call(h, h.owner, "GET", route)).body["hash"]);
    const loosen = [{ op: "setMode", id: "correct-answers", value: "observe" }];

    // A maintainer: 403 naming the permission, with or without the typed name, in either form.
    const unprotected = stored.replace("    protected: true\n", "");
    for (const body of [
      { edits: loosen },
      { edits: loosen, confirmName: "escalation-fixture" },
      { yaml: unprotected, confirmName: "escalation-fixture" },
    ]) {
      const refused = await call(h, maintainer.headers, "POST", route, {
        ...body,
        expectedRev: await rev(),
      });
      expect(refused.status).toBe(403);
      expect([
        refused.body["code"],
        refused.body["reason"],
        refused.body["needs"],
        refused.body["role"],
      ]).toEqual(["forbidden", "permission", "h.spec.edit.security", "maintainer"]);
      expect(refused.body["paths"]).toEqual(["criteria.correct-answers"]);
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    }

    // A tightening edit needs no security permission.
    const tighten = await call(h, maintainer.headers, "POST", route, {
      edits: [{ op: "setPassingScore", grader: "judge", value: 5 }],
      expectedRev: await rev(),
    });
    expect(tighten.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).toContain("passing_score: 5");

    // The owner: the typed-name interstitial, then the write once the name matches.
    const asked = await call(h, h.owner, "POST", route, {
      edits: loosen,
      expectedRev: String(tighten.body["hash"]),
    });
    expect(asked.status).toBe(409);
    expect(asked.body["needs"]).toBe("h.spec.edit.security");
    expect(asked.body["confirmName"]).toBe("escalation-fixture");
    const confirmed = await call(h, h.owner, "POST", route, {
      edits: loosen,
      expectedRev: String(tighten.body["hash"]),
      confirmName: "escalation-fixture",
    });
    expect(confirmed.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).toContain("mode: observe");
  });

  /** A harness's checks file with one criterion, protected or not. */
  const CHECKS = (isProtected: boolean): string =>
    [
      "graders:",
      "  - name: exact",
      "    type: exact_match",
      "criteria:",
      "  - id: dates",
      "    measured_by: [exact]",
      ...(isProtected ? ["    protected: true"] : []),
      "",
    ].join("\n");
  /** The jobs that calibrate a judge, as Home's records hold them. */
  const calibrations = (h: Home): Record<string, unknown>[] => {
    let text = "";
    try {
      text = readFileSync(join(h.t.hangarRoot, "jobs.jsonl"), "utf8");
    } catch {
      return [];
    }
    const jobs = new Map<string, Record<string, unknown>>();
    for (const line of text.trim().split("\n")) {
      const row = JSON.parse(line) as Record<string, unknown>;
      const id = String(row["jobId"]);
      jobs.set(id, { ...jobs.get(id), ...row });
    }
    return [...jobs.values()].filter(
      (job) => Array.isArray(job["argv"]) && (job["argv"] as string[])[0] === "judge",
    );
  };
  const calibrate = (h: Home, headers: Record<string, string>, body: Record<string, unknown>) =>
    call(h, headers, "POST", `/api/h/${h.id}/evals/judge`, body);
  const APPLY = { apply: true, confirm: true };
  const put = (h: Home, rel: string, text: string): void => {
    mkdirSync(dirname(join(h.dir, rel)), { recursive: true });
    writeFileSync(join(h.dir, rel), text);
  };
  /** A pinned baseline of `spec`, measured with a protected criterion. */
  const pinned = (spec: string): string =>
    `${JSON.stringify({
      [`${spec}::smoke`]: {
        specName: spec,
        datasetName: "smoke",
        runId: "run_00000000000000a1",
        outDir: "x",
        datasetHash: "d",
        protectedCriteria: [{ id: "dates", digest: "d1" }],
        ts: "2026-12-01T00:00:00.000Z",
      },
    })}\n`;

  test("a judge calibration is applied only by the owner while a criterion is protected, wherever it is", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const service = await h.service(BAR_PERMISSIONS);
    const states: ReadonlyArray<readonly [string, () => void]> = [
      ["the checks file", () => put(h, "eval/graders.yaml", CHECKS(true))],
      [
        "a pinned baseline",
        () => {
          put(h, "eval/graders.yaml", CHECKS(false));
          put(h, ".crewhaus/evals/baselines.json", pinned("escalation-fixture"));
        },
      ],
      [
        "a pin under the name the spec has now",
        () => {
          put(h, "crewhaus.yaml", SPEC(5).replace("escalation-fixture", "renamed-fixture"));
          put(h, ".crewhaus/evals/baselines.json", pinned("renamed-fixture"));
        },
      ],
      [
        "a checks file nobody can read",
        () => {
          put(h, ".crewhaus/evals/baselines.json", "{}\n");
          put(h, "eval/graders.yaml", "graders: [unclosed\n");
        },
      ],
      [
        "the checks file the calibration names",
        () => {
          rmSync(join(h.dir, "eval", "graders.yaml"));
          put(h, "other.yaml", CHECKS(true));
        },
      ],
    ];
    for (const [what, arrange] of states) {
      arrange();
      const body = what.includes("names") ? { ...APPLY, graders: "other.yaml" } : APPLY;
      const before = calibrations(h).length;
      for (const [who, headers] of [
        ["a service credential", service.headers],
        ["a maintainer", maintainer.headers],
      ] as const) {
        const refused = await calibrate(h, headers, body);
        expect([what, who, refused.status, refused.body["needs"]]).toEqual([
          what,
          who,
          403,
          "h.spec.edit.security",
        ]);
        expect([refused.body["code"], refused.body["reason"]]).toEqual(["forbidden", "permission"]);
      }
      expect(calibrations(h)).toHaveLength(before);
      const kind = "evals.judge.calibrate";
      expect(receiptsOf(h.dir, kind).filter((r) => r.startsWith("succeeded"))).toEqual([]);
      const applied = await calibrate(h, h.owner, body);
      expect([what, applied.status]).toEqual([what, 200]);
      const [, ...older] = calibrations(h).reverse();
      expect(older).toHaveLength(before);
      expect(calibrations(h).at(-1)?.["needs"]).toEqual(["h.spec.edit.security"]);
    }
  }, 60_000); // five states, each asked three times over HTTP, and a job started for each

  test("a preview, and a calibration with nothing protected, ask for nothing more than the route does", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    put(h, "eval/graders.yaml", CHECKS(true));
    const preview = await calibrate(h, maintainer.headers, {});
    expect([preview.status, preview.body["mode"]]).toEqual([200, "preview"]);
    put(h, "eval/graders.yaml", CHECKS(false));
    put(h, ".crewhaus/evals/baselines.json", pinned("another-spec"));
    const applied = await calibrate(h, maintainer.headers, APPLY);
    expect([applied.status, applied.body["mode"]]).toEqual([200, "apply"]);
    const needs = calibrations(h).map((job) => job["needs"] ?? []);
    expect(needs).toHaveLength(2);
    expect(needs.flat()).not.toContain("h.spec.edit.security");
    // Without the confirmation it asks for that first, whoever sends it.
    put(h, "eval/graders.yaml", CHECKS(true));
    expect((await calibrate(h, maintainer.headers, { apply: true })).status).toBe(409);
  }, 30_000); // each accepted call starts a job

  test("a service credential holding the security edit permission never loosens a protected criterion, in either form, even with the typed name", async () => {
    const h = await home();
    const service = await h.service(BAR_PERMISSIONS);
    const gradersPath = join(h.dir, "eval", "graders.yaml");
    mkdirSync(dirname(gradersPath), { recursive: true });
    const stored = [
      "graders:",
      "  - name: judge",
      "    type: llm_judge",
      "    rubric:",
      "      criteria:",
      "        - name: correct",
      "          description: the answer is correct",
      '          anchors: { "1": a, "2": b, "3": c, "4": d, "5": e }',
      "      passing_score: 4",
      "criteria:",
      "  - id: correct-answers",
      "    protected: true",
      "    measured_by: [judge]",
      "",
    ].join("\n");
    writeFileSync(gradersPath, stored);
    const route = `/api/h/${h.id}/builders/graders`;
    const rev = String((await call(h, h.owner, "GET", route)).body["hash"]);
    const loosen = [{ op: "setMode", id: "correct-answers", value: "observe" }];
    const unprotected = stored.replace("    protected: true\n", "");
    const bodies = [
      { edits: loosen },
      { edits: loosen, confirmName: "escalation-fixture" },
      { yaml: unprotected },
      { yaml: unprotected, confirmName: "escalation-fixture" },
    ];
    for (const body of bodies) {
      const refused = await call(h, service.headers, "POST", route, { ...body, expectedRev: rev });
      expect(refused.status).toBe(403);
      expect([refused.body["code"], refused.body["reason"], refused.body["needs"]]).toEqual([
        "forbidden",
        "permission",
        "h.spec.edit.security",
      ]);
      expect(refused.body["error"]).toBe("This token cannot do that.");
      expect(refused.body["paths"]).toEqual(["criteria.correct-answers"]);
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    }
    // Each refused request's receipt, written before its handler ran, settles rejected.
    expect(receiptsOf(h.dir, "legacy.graderWrite")).toEqual(bodies.map(() => "rejected/forbidden"));
  });

  test("a stored graders file that does not parse keeps its protected criteria the owner's", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const gradersPath = join(h.dir, "eval", "graders.yaml");
    mkdirSync(dirname(gradersPath), { recursive: true });
    const stored = [
      "graders:",
      "  - name: exact",
      "    type: exact_match",
      "  - name: broken",
      "    type: regex",
      "criteria:",
      "  - id: correct-answers",
      "    protected: true",
      "    measured_by: [exact]",
      "",
    ].join("\n");
    writeFileSync(gradersPath, stored);
    const route = `/api/h/${h.id}/builders/graders`;
    const rev = String((await call(h, h.owner, "GET", route)).body["hash"]);
    const replacement = [
      "graders:",
      "  - name: exact",
      "    type: exact_match",
      "criteria:",
      "  - id: correct-answers",
      "    measured_by: [exact]",
      "",
    ].join("\n");
    const body = { yaml: replacement, confirmName: "escalation-fixture", expectedRev: rev };

    const refused = await call(h, maintainer.headers, "POST", route, body);
    expect(refused.status).toBe(403);
    expect([refused.body["code"], refused.body["needs"], refused.body["role"]]).toEqual([
      "forbidden",
      "h.spec.edit.security",
      "maintainer",
    ]);
    expect(refused.body["paths"]).toEqual(["criteria.correct-answers"]);
    expect(readFileSync(gradersPath, "utf8")).toBe(stored);

    const { confirmName: _typed, ...unconfirmed } = body;
    const asked = await call(h, h.owner, "POST", route, unconfirmed);
    expect(asked.status).toBe(409);
    expect(asked.body["needs"]).toBe("h.spec.edit.security");
    expect(readFileSync(gradersPath, "utf8")).toBe(stored);

    const written = await call(h, h.owner, "POST", route, body);
    expect(written.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).toBe(replacement);
  });
  test("under weighted, a grader added beside a protected criterion needs the owner", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const gradersPath = join(h.dir, "eval", "graders.yaml");
    mkdirSync(dirname(gradersPath), { recursive: true });
    const storedAs = (combine: string): string =>
      [
        `combine: ${combine}`,
        ...(combine === "weighted" ? ["passing_threshold: 0.5"] : []),
        "graders:",
        "  - name: strict",
        "    type: regex",
        '    pattern: "^CITED:"',
        "criteria:",
        "  - id: citations",
        "    protected: true",
        "    measured_by: [strict]",
        "",
      ].join("\n");
    const withAlways = (text: string): string =>
      text.replace(
        "graders:\n",
        "graders:\n  - name: always\n    type: regex\n    pattern: ''\n    weight: 100\n",
      );
    const route = `/api/h/${h.id}/builders/graders`;
    const rev = async (): Promise<string> =>
      String((await call(h, h.owner, "GET", route)).body["hash"]);

    const stored = storedAs("weighted");
    const posted = withAlways(stored);
    expect(posted).not.toBe(stored);
    writeFileSync(gradersPath, stored);
    // A maintainer: 403 naming the permission, with or without the typed name.
    for (const extra of [{ confirmName: "escalation-fixture" }, {}]) {
      const refused = await call(h, maintainer.headers, "POST", route, {
        yaml: posted,
        expectedRev: await rev(),
        ...extra,
      });
      expect(refused.status).toBe(403);
      expect([
        refused.body["code"],
        refused.body["reason"],
        refused.body["needs"],
        refused.body["role"],
      ]).toEqual(["forbidden", "permission", "h.spec.edit.security", "maintainer"]);
      expect(refused.body["paths"]).toEqual(["criteria.citations"]);
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    }
    // The owner: asked for the typed name, then the write once it matches.
    const asked = await call(h, h.owner, "POST", route, { yaml: posted, expectedRev: await rev() });
    expect(asked.status).toBe(409);
    expect(asked.body["needs"]).toBe("h.spec.edit.security");
    expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    const written = await call(h, h.owner, "POST", route, {
      yaml: posted,
      expectedRev: await rev(),
      confirmName: "escalation-fixture",
    });
    expect(written.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).toBe(posted);

    // Under all, a grader no criterion binds can only fail a case: a maintainer adds it.
    const all = storedAs("all");
    writeFileSync(gradersPath, all);
    const added = await call(h, maintainer.headers, "POST", route, {
      yaml: withAlways(all),
      expectedRev: await rev(),
      confirmName: "escalation-fixture",
    });
    expect(added.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).toBe(withAlways(all));

    // Under weighted, a second grader under a bound grader's name is refused.
    writeFileSync(gradersPath, stored);
    const twice = posted.replace("name: always", "name: strict");
    for (const who of [maintainer.headers, h.owner]) {
      const refused = await call(h, who, "POST", route, {
        yaml: twice,
        expectedRev: await rev(),
        confirmName: "escalation-fixture",
      });
      expect(refused.status).toBe(400);
      expect(String(refused.body["error"])).toContain('grader "strict" is declared twice');
      expect(readFileSync(gradersPath, "utf8")).toBe(stored);
    }

    // Under weighted, the mode an unprotected criterion gives its grader is the owner's.
    const observed = posted.concat(
      "  - id: experiment\n    mode: observe\n    measured_by: [always]\n",
    );
    writeFileSync(gradersPath, observed);
    const enforce = { edits: [{ op: "setMode", id: "experiment", value: "enforce" }] };
    const forbidden = await call(h, maintainer.headers, "POST", route, {
      ...enforce,
      expectedRev: await rev(),
    });
    expect([forbidden.status, forbidden.body["needs"], forbidden.body["paths"]]).toEqual([
      403,
      "h.spec.edit.security",
      ["criteria.citations"],
    ]);
    expect(readFileSync(gradersPath, "utf8")).toBe(observed);
    const confirmed = await call(h, h.owner, "POST", route, {
      ...enforce,
      expectedRev: await rev(),
      confirmName: "escalation-fixture",
    });
    expect(confirmed.status).toBe(200);
    expect(readFileSync(gradersPath, "utf8")).not.toContain("mode: observe");
  });
});

describe("who a record names as its actor", () => {
  test("an approval records the signed-in principal; a by in the body is not who decided", async () => {
    const t = bootTestServer();
    servers.push(t);
    await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
    const dir = makeFixtureHarness(join(t.harnessesRoot, "decide"), {
      specName: "decide",
      sessions: [],
      approvals: [
        {
          id: "appr_00000000000000f1",
          toolName: "SendMessage",
          inputHash: "hash-f",
          input: { text: "go" },
          runId: "run_00000000000000f0",
          sessionId: "sess_00000000000000aa",
          surface: "daemon",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const added = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
    const id = (added.body["entry"] as { id: string }).id;
    const read = loadAccessSnapshot(t.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    const invite = await openAccess(t.hangarRoot).createInvite(
      { principal: read.snapshot.owner as string },
      { role: "operator", scope: `harness:${id}` },
    );
    if (!invite.ok) throw new Error(invite.reason);
    const operator = await acceptInvite(t.fetchRaw, invite.result.code, "Otto");
    const granted = await t.fetchRaw(`/api/h/${id}/approvals/appr_00000000000000f1/grant`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(operator.session) },
      body: JSON.stringify({ by: "x@example.invalid" }),
    });
    expect(granted.status).toBe(200);
    const body = (await granted.json()) as { approval: Record<string, unknown> };
    // The answer names no one by free text, and no id to a caller who cannot look people up.
    expect(body.approval["decidedBy"]).toBeUndefined();
    expect(JSON.stringify(body.approval)).not.toContain("prn_");
    expect(JSON.stringify(body.approval)).not.toContain("x@example.invalid");
    const record = foldReadOnly(join(dir, ".crewhaus", "sessions")).records[0];
    expect(record?.decidedByPrincipal).toBe(operator.answer["principal"] as string);
    const receiptActor = (body as unknown as { receipt: { actor: string } }).receipt.actor;
    expect(receiptActor).toBe(operator.answer["principal"] as string);
  });

  test("a queued command from a member whose grant was revoked is rejected, not run, when Home recovers it", async () => {
    const t = bootTestServer();
    servers.push(t);
    await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
    const dir = makeFixtureHarness(join(t.harnessesRoot, "queued"), { specName: "queued" });
    const added = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
    const id = (added.body["entry"] as { id: string }).id;
    const read = loadAccessSnapshot(t.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    const owner = { principal: read.snapshot.owner as string };
    const access = openAccess(t.hangarRoot);
    const granted = await access.grant(owner, {
      member: "Otto",
      create: true,
      role: "operator",
      scope: `harness:${id}`,
    });
    if (!granted.ok) throw new Error(granted.reason);
    const member = granted.result.principal;
    await t.server.stop();
    // Accepted from the member by a Home that then stopped; the grant is revoked before it runs.
    const appended = append(commandsLedgerOf(dir), {
      v: 1,
      id: mintId("cmd"),
      kind: "controls.stop",
      target: `home/harness/${id}`,
      actor: member,
      via: "home",
      fingerprint: "f".repeat(64),
      state: "accepted",
      acceptedAt: new Date().toISOString(),
      executor: {
        pid: 2_147_483_000,
        startedAt: new Date().toISOString(),
        host: hostname(),
        head: "server",
      },
      effects: [],
      retry: { retryable: true, safety: "idempotent" },
    });
    if (!appended.ok) throw new Error(appended.reason);
    const revoked = await access.revoke(owner, granted.result.grant.id);
    if (!revoked.ok) throw new Error(revoked.reason);
    const again = startHangarServer({
      port: 0,
      root: t.hangarRoot,
      registryRoot: t.registryRoot,
      env: { CREWHAUS_WATCHME_ROOT: join(t.workspace, "watchme") },
      onWarn: () => undefined,
    });
    try {
      const booted = await again.ready;
      expect(booted.commands.redispatched).toBe(1);
      const fold = foldStates(commandsLedgerOf(dir));
      if (!fold.ok) throw new Error(fold.reason);
      const last = [...fold.objects.values()][0]?.record as Record<string, unknown>;
      expect([last["state"], (last["outcome"] as { code: string }).code]).toEqual([
        "rejected",
        "forbidden",
      ]);
    } finally {
      await again.stop();
    }
  }, 20_000);
});

describe("a baseline pin that changes a protected criterion", () => {
  const OLD = "run_00000000000000e1";
  const NEW = "run_00000000000000e2";
  const SAME = "run_00000000000000e3";

  /** Seed the harness's eval index, one row per `[runId, digest]` of protected criterion `dates`. */
  function seedIndex(h: Home, rows: ReadonlyArray<readonly [string, string]>): string {
    const evalsDir = join(h.dir, ".crewhaus", "evals");
    mkdirSync(evalsDir, { recursive: true });
    const lines = rows.map(([runId, digest]) =>
      JSON.stringify({
        runId,
        specName: "escalation-fixture",
        specHash: "h",
        datasetName: "smoke",
        datasetHash: "d",
        passRate: 1,
        meanScore: 1,
        sampleCount: 1,
        protectedCriteria: [{ id: "dates", digest }],
        ts: "2026-11-01T00:00:00.000Z",
        outDir: join(evalsDir, runId),
      }),
    );
    writeFileSync(join(evalsDir, "index.jsonl"), `${lines.join("\n")}\n`);
    return evalsDir;
  }
  const pinsOf = (evalsDir: string): string =>
    readFileSync(join(evalsDir, "baselines.json"), "utf8");
  /** A run's results, holding these cases, with protected criterion `dates` over them. */
  function seedResults(evalsDir: string, runId: string, ids: readonly string[]): void {
    mkdirSync(join(evalsDir, runId), { recursive: true });
    writeFileSync(
      join(evalsDir, runId, "results.json"),
      JSON.stringify({
        runId,
        samples: ids.map((sampleId) => ({ sampleId, grades: {} })),
        config: { criteria: [{ id: "dates", digest: "c1", protected: true, graders: [] }] },
      }),
    );
  }

  test("needs the security permission; the typed name only confirms, and the pin names who allowed it", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const evalsDir = seedIndex(h, [
      [OLD, "d1"],
      [NEW, "d2"],
    ]);
    const route = `/api/h/${h.id}/evals/baseline`;
    expect((await call(h, h.owner, "POST", route, { runId: OLD })).status).toBe(200);
    const pins = pinsOf(evalsDir);

    // A maintainer: 403 naming the permission, with or without the typed name.
    for (const body of [{ runId: NEW }, { runId: NEW, confirmName: "escalation-fixture" }]) {
      const refused = await call(h, maintainer.headers, "POST", route, body);
      expect(refused.status).toBe(403);
      expect([
        refused.body["code"],
        refused.body["reason"],
        refused.body["needs"],
        refused.body["role"],
      ]).toEqual(["forbidden", "permission", "h.spec.edit.security", "maintainer"]);
      expect(pinsOf(evalsDir)).toBe(pins);
    }

    // The owner: the typed-name interstitial, then the pin once the name matches.
    const asked = await call(h, h.owner, "POST", route, { runId: NEW });
    expect(asked.status).toBe(409);
    expect([asked.body["needs"], asked.body["confirmName"]]).toEqual([
      "h.spec.edit.security",
      "escalation-fixture",
    ]);
    expect(pinsOf(evalsDir)).toBe(pins);
    const confirmed = await call(h, h.owner, "POST", route, {
      runId: NEW,
      confirmName: "escalation-fixture",
    });
    expect(confirmed.status).toBe(200);
    const baseline = confirmed.body["baseline"] as Record<string, unknown>;
    expect(baseline["runId"]).toBe(NEW);
    expect(baseline["rebaselined"]).toMatchObject({
      cmd: "hangar",
      protectedChange: true,
      by: h.ownerId,
    });
  });

  test("a service credential holding the security edit permission never pins over a protected criterion, even with the typed name", async () => {
    const h = await home();
    const service = await h.service(BAR_PERMISSIONS);
    const evalsDir = seedIndex(h, [
      [OLD, "d1"],
      [NEW, "d2"],
    ]);
    const route = `/api/h/${h.id}/evals/baseline`;
    expect((await call(h, h.owner, "POST", route, { runId: OLD })).status).toBe(200);
    const pins = pinsOf(evalsDir);
    for (const body of [{ runId: NEW }, { runId: NEW, confirmName: "escalation-fixture" }]) {
      const refused = await call(h, service.headers, "POST", route, body);
      expect(refused.status).toBe(403);
      expect([refused.body["code"], refused.body["reason"], refused.body["needs"]]).toEqual([
        "forbidden",
        "permission",
        "h.spec.edit.security",
      ]);
      expect(refused.body["error"]).toBe("This token cannot do that.");
      expect(pinsOf(evalsDir)).toBe(pins);
    }
    // The owner's pin, then each refused request's receipt, written before its handler ran.
    expect(receiptsOf(h.dir, "legacy.pinBaseline")).toEqual([
      "succeeded/-",
      "rejected/forbidden",
      "rejected/forbidden",
    ]);
  });

  test("a service credential never re-anchors a baseline an agent's tool cleared; a maintainer does", async () => {
    const h = await home();
    const service = await h.service(["h.read", "h.quality.edit"]);
    const maintainer = await h.member("maintainer");
    const evalsDir = seedIndex(h, [
      [OLD, "d1"],
      [SAME, "d1"],
    ]);
    // Neither row lists a protected criterion, and the two were graded differently.
    const index = join(evalsDir, "index.jsonl");
    const rows = readFileSync(index, "utf8")
      .trim()
      .split("\n")
      .map((line, i) => {
        const { protectedCriteria: _, ...rest } = JSON.parse(line);
        return JSON.stringify({ ...rest, gradersHash: `g${i}` });
      });
    writeFileSync(index, `${rows.join("\n")}\n`);
    writeFileSync(join(evalsDir, "baselines.json"), "{}\n");
    const ts = new Date().toISOString();
    const move = appendBaselineMove(evalsDir, {
      v: 1,
      ts,
      lineage: "escalation-fixture::smoke",
      from: OLD,
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    appendBaselineMoveOutcome(evalsDir, { move: move.digest, landed: true, ts });
    const pins = pinsOf(evalsDir);
    const route = `/api/h/${h.id}/evals/baseline`;
    const refused = await call(h, service.headers, "POST", route, { runId: SAME });
    expect(refused.status).toBe(409);
    expect(String(refused.body["error"])).toContain("cleared by the tool");
    expect(pinsOf(evalsDir)).toBe(pins);
    const pinned = await call(h, maintainer.headers, "POST", route, { runId: SAME });
    expect(pinned.status).toBe(200);
    expect(pinned.body["baseline"]).toMatchObject({
      runId: SAME,
      rebaselined: { from: OLD, reason: "manual" },
    });
    // It starts a Home and signs two callers in.
  }, 20_000);

  test("a pin that changes no protected criterion needs only the quality permission", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const evalsDir = seedIndex(h, [
      [OLD, "d1"],
      [SAME, "d1"],
    ]);
    seedResults(evalsDir, OLD, ["a", "b"]);
    seedResults(evalsDir, SAME, ["a", "b"]);
    const route = `/api/h/${h.id}/evals/baseline`;
    // A lineage with no pin yet, then a run measured with the same protected criteria.
    for (const runId of [OLD, SAME]) {
      const pinned = await call(h, maintainer.headers, "POST", route, { runId });
      expect(pinned.status).toBe(200);
      const baseline = pinned.body["baseline"] as Record<string, unknown>;
      expect(baseline["runId"]).toBe(runId);
      expect(baseline["rebaselined"]).toBeUndefined();
    }
  });

  test("a run that drops a case inside a protected criterion's scope is the owner's to pin", async () => {
    const h = await home();
    const maintainer = await h.member("maintainer");
    const evalsDir = seedIndex(h, [
      [OLD, "d1"],
      [SAME, "d1"],
    ]);
    seedResults(evalsDir, OLD, ["a", "b"]);
    seedResults(evalsDir, SAME, ["a"]);
    const route = `/api/h/${h.id}/evals/baseline`;
    expect((await call(h, h.owner, "POST", route, { runId: OLD })).status).toBe(200);
    const pins = pinsOf(evalsDir);
    const refused = await call(h, maintainer.headers, "POST", route, { runId: SAME });
    expect(refused.status).toBe(403);
    expect(refused.body["needs"]).toBe("h.spec.edit.security");
    expect(pinsOf(evalsDir)).toBe(pins);
    // The replaced run's results gone while its pin lists a protected criterion: the same.
    rmSync(join(evalsDir, OLD, "results.json"));
    seedResults(evalsDir, SAME, ["a", "b"]);
    const unread = await call(h, maintainer.headers, "POST", route, { runId: SAME });
    expect(unread.status).toBe(403);
    expect(pinsOf(evalsDir)).toBe(pins);
  });
});
