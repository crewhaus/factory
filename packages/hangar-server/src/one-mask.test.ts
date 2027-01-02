/**
 * An answer about a harness goes through one mask (`homeAnswer`): a page, a refusal with fields
 * and one with words alone, a start that is refused, a receipt, a diff, the jobs, and each frame
 * of a run's stream. Each row sends a text that function hides through one exit. What is not that
 * function's stands in a table below, with the reason.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { SupervisorEvent } from "@crewhaus/harness-supervisor";
import { Glob } from "bun";
import { makeFixtureHarness } from "./fixture";
import { HttpError, refusalAnswer } from "./http";
import { homeAnswer } from "./mask";
import { runEventStream } from "./runs";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.UTC(2026, 7, 5, 12, 0, 0);
const iso = (at: number): string => new Date(at).toISOString();

/** A value only the harness's environment knows, and the same with a character nobody sees in it. */
const LINE = ["quiet", "harbor", "lantern", "42"].join("-");
const SPLIT_LINE = `${LINE.slice(0, 14)}\u200B${LINE.slice(14)}`;
const PASSWORD = ["correct", "horse", "battery"].join("-");
/** A token known by its shape, with such a character in it. */
const TOKEN = ["sk", "ant", "api03", "qwertzuiop1234567890ASDF"].join("-");
const SPLIT_TOKEN = `${TOKEN.slice(0, 18)}\u200B${TOKEN.slice(18)}`;
const SAID = `the tool said {"password": "${PASSWORD}"} and then ${SPLIT_LINE} twice, ${SPLIT_TOKEN}`;
/** No part of any, in an answer as JSON or as text. */
const PARTS = [
  PASSWORD,
  "horse",
  LINE.slice(0, 14),
  LINE.slice(14),
  TOKEN.slice(0, 18),
  TOKEN.slice(18),
] as const;
const scrub = (text: string): string => text.replaceAll(LINE, "«REPORT_LINE»");

const partsIn = (text: string): string[] => PARTS.filter((part) => text.includes(part));

const SESS = "sess_00000000000000aa";
const EVAL = "run_00000000000000aa";
const RUN = "run_00000000000000cc";

test("the function hides each of these texts whole, and keeps what stands around them", () => {
  const shown = String(homeAnswer(SAID, scrub));
  expect([partsIn(SAID), partsIn(shown)]).toEqual([[...PARTS], []]);
  expect(shown).toMatch(/^the tool said .* and then «REPORT_LINE» twice, \*\*\*$/);
});

describe("at a running Home", () => {
  let t: TestServer;
  let id = "";
  let dir = "";
  beforeAll(async () => {
    t = bootTestServer({ now: () => NOW });
    dir = makeFixtureHarness(join(t.harnessesRoot, "one-mask"), {
      specName: "one-mask",
      wikiArticles: { note: `# Note\n\n${SAID}\n` },
      envLines: [`REPORT_LINE=${LINE}`],
      evalIndex: [
        { runId: EVAL, specName: "one-mask", datasetName: "d", passRate: 1, ts: iso(NOW) },
      ],
      evalRuns: [
        {
          runId: EVAL,
          results: { passRate: 1 },
          samples: { s1: { grades: { pass: true, rationale: SAID }, meta: {}, transcript: [] } },
        },
      ],
      runLedger: [
        { runId: RUN, kind: "daemon", startedAt: iso(NOW), logFile: `logs/${RUN}.log` },
        { runId: RUN, endedAt: iso(NOW), exitCode: 0 },
      ],
      runLogs: [{ runId: RUN, log: `${SAID}\nready\n`, events: [{ kind: "note", said: SAID }] }],
    });
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    const said = {
      kind: "assistant_message",
      payload: { content: [{ type: "text", text: SAID }] },
    };
    const nudge = (content: string) => ({
      kind: "user_message",
      payload: { synthetic: true, content },
    });
    // One whose only secret stands behind a name with a character nobody sees in it.
    const named = `it said {"pass\u200Bword": "${PASSWORD}"}`;
    put(
      `.crewhaus/sessions/${SESS}.jsonl`,
      [said, nudge(SAID), nudge(named)]
        .map((row, i) => `${JSON.stringify({ seq: i, ts: iso(NOW), ...row })}\n`)
        .join(""),
    );
    put(`.crewhaus/sessions/${SESS}.json`, JSON.stringify({ id: SESS, name: SAID }));
    put(".crewhaus/sessions-index/sess_00000000000000bb.json", JSON.stringify({ summary: SAID }));
    const reg = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
    id = (reg.body["entry"] as { id: string }).id;
  }, 60_000); // boots a Home
  afterAll(async () => {
    await t.stop();
  }, 20_000);

  test("a transcript and its raw lines, a memory, an eval and a run show what it leaves", async () => {
    for (const page of [
      "sessions",
      "sessions/sess_00000000000000bb",
      `sessions/${SESS}`,
      `sessions/${SESS}?raw=1`,
      "memory/wiki/note",
      `evals/${EVAL}/s1`,
      `runs/${RUN}`,
    ]) {
      const { status, text } = await t.apiText(`/api/h/${id}/${page}`);
      // The text is there, and it says where something is hidden.
      expect([page, status, text.includes("the tool said"), partsIn(text)]).toEqual([
        page,
        200,
        true,
        [],
      ]);
      expect([page, text.includes("[redacted]"), text.includes("«REPORT_LINE»")]).toEqual([
        page,
        true,
        true,
      ]);
    }
  });

  test("a text that is shown on one line is masked before it is put on one", async () => {
    const { body } = await t.api(`/api/h/${id}/sessions/${SESS}`);
    const markers = (body["markers"] as { text: string }[]).map((marker) => marker.text);
    expect(markers).toEqual([
      'the tool said {"password": "[redacted]"} and then «REPORT_LINE» twice, ***',
      'it said {"password": "[redacted]"}',
    ]);
  });

  test("a run's stream opens with the very object its page answers", async () => {
    const page = await t.api(`/api/h/${id}/runs/${RUN}`);
    const stream = await t.apiText(`/api/h/${id}/runs/${RUN}/events`);
    const replay = /^event: replay\ndata: (.*)$/m.exec(stream.text)?.[1];
    expect(JSON.parse(String(replay))).toEqual(page.body);
    expect(partsIn(stream.text)).toEqual([]);
    expect(stream.text).toContain("«REPORT_LINE»");
  });

  test("a receipt is masked as the rest of its answer is, and so is one that is sent again", async () => {
    // What a receipt names is the harness, so here the environment knows that name.
    const env = join(dir, ".env");
    const before = readFileSync(env, "utf8");
    writeFileSync(env, `${before}THIS_ONE=${id}\n`);
    try {
      for (const sent of ["first", "again"]) {
        const { body } = await t.api(`/api/h/${id}/channels/nowhere/probe`, {
          method: "POST",
          headers: { "Idempotency-Key": "one-mask" },
          body: "{}",
        });
        const receipt = JSON.stringify(body["receipt"]);
        expect([sent, receipt.includes(id), receipt.includes("«THIS_ONE»")]).toEqual([
          sent,
          false,
          true,
        ]);
      }
    } finally {
      writeFileSync(env, before);
    }
  });

  test("a preview, a save, a suggestion and a version hide a value in their diff whole before it is cut", async () => {
    const post = (path: string, body: unknown) =>
      t.api(`/api/h/${id}/${path}`, { method: "POST", body: JSON.stringify(body) });
    const specPath = join(dir, "crewhaus.yaml");
    const live = readFileSync(specPath, "utf8");
    const path = ["agent", "instructions"];
    // The differ shows 72 characters of a value: each of these is cut inside what is hidden.
    for (const before of [50, 60]) {
      const value = `${"x".repeat(before)} ${LINE} and more`;
      const shown = async (what: string, answer: Promise<{ body: Record<string, unknown> }>) => {
        const text = JSON.stringify((await answer).body);
        expect([before, what, text.includes("xxx «REP"), partsIn(text)]).toEqual([
          before,
          what,
          true,
          [],
        ]);
      };
      const edits = [{ path, value }];
      await shown("a preview", post("spec/diff", { edits }));
      // What a suggestion would write is shown whole, so the spec holds the value it takes out.
      const patch = { target: "cli", path, op: "replace", value: "Answer briefly." };
      const suggestions = [{ findingId: "adv_one", severity: "warn", summary: "s", patch }];
      mkdirSync(join(dir, ".crewhaus", "advice"), { recursive: true });
      writeFileSync(
        join(dir, ".crewhaus", "advice", "suggestions.json"),
        JSON.stringify({ suggestions }),
      );
      const { rev } = (await post("spec/diff", { edits })).body as { rev: string };
      const save = await post("spec/patch", { edit: edits[0], expectedRev: rev });
      await shown("a save", Promise.resolve(save));
      await shown("a suggestion", post("feedback/advice/adv_one/apply", {}));
      writeFileSync(specPath, live);
      const version = String(save.body["registered"]);
      await shown("a version", t.api(`/api/h/${id}/spec/versions/${version}/diff`));
    }
  }, 30_000); // saves a spec twice, a version each time

  test("a token the spec writes with an escape in it is hidden on its page", async () => {
    const specPath = join(dir, "crewhaus.yaml");
    const live = readFileSync(specPath, "utf8");
    for (const written of ["\\u200B", "\\x1b", "\\e"]) {
      const split = `${TOKEN.slice(0, 18)}${written}${TOKEN.slice(18)}`;
      writeFileSync(specPath, `${live}notes: "use ${split} here"\n`);
      const { text } = await t.apiText(`/api/h/${id}/spec`);
      expect([written, partsIn(text), text.includes("use *** here")]).toEqual([written, [], true]);
    }
    writeFileSync(specPath, live);
  });

  test("a refusal in words alone is masked as a page is", async () => {
    const refused = await t.api(`/api/h/${id}/channels/${LINE}/probe`, {
      method: "POST",
      body: "{}",
    });
    expect([refused.status, String(refused.body["error"])]).toEqual([
      400,
      expect.stringContaining('"«REPORT_LINE»" is not a channel platform'),
    ]);
  });
});

test("a job, a start and a sweep of a group that are refused say so masked", async () => {
  const home = join(
    realpathSync(mkdtempSync(join(tmpdir(), "hangar-one-mask-"))),
    process.platform === "win32" ? `at ${SPLIT_LINE}` : `{"password": "${PASSWORD}"} ${SPLIT_LINE}`,
  );
  mkdirSync(home);
  const t = bootTestServer({
    now: () => NOW,
    preflight: true,
    env: { HOME: home, REPORT_LINE: LINE },
  });
  try {
    makeFixtureHarness(home, {
      specName: "one-mask-home",
      target: "channel",
      bundle: { entry: "daemon.ts" },
    });
    const reg = await t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir: home }),
    });
    const { id } = reg.body["entry"] as { id: string };
    for (const [route, body] of [
      ["doctor", {}],
      ["jobs", { kind: "doctor" }],
      ["proc/start", {}],
      ["proc/restart", {}],
    ] as const) {
      const refused = await t.api(`/api/h/${id}/${route}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect([route, refused.status, refused.body["reason"]]).toEqual([
        route,
        409,
        "preflight-blocked",
      ]);
      const said = JSON.stringify(refused.body);
      expect([route, partsIn(said), said.includes("«REPORT_LINE»")]).toEqual([route, [], true]);
    }
    await t.api("/api/registry/groups", { method: "POST", body: JSON.stringify({ name: "g" }) });
    await t.api(`/api/h/${id}/groups`, {
      method: "PUT",
      body: JSON.stringify({ groups: ["g"] }),
    });
    openHangarRegistry({ root: t.registryRoot, env: {} }).adopt(id, "prn_test");
    for (const verb of ["start", "restart"]) {
      const swept = await t.api(`/api/registry/groups/g/proc/${verb}`, {
        method: "POST",
        body: "{}",
      });
      const { members } = swept.body["result"] as { members: Record<string, unknown>[] };
      expect([verb, swept.status, members.map((m) => m["reason"])]).toEqual([
        verb,
        207,
        ["preflight-blocked"],
      ]);
      const said = JSON.stringify(members[0]?.["message"]);
      expect([verb, partsIn(said), said.includes("«REPORT_LINE»")]).toEqual([verb, [], true]);
    }
  } finally {
    await t.stop();
    rmSync(dirname(home), { recursive: true, force: true });
  }
}, 60_000); // boots a Home

test("the jobs, the answer to adding a harness, the costs and a group's plan go through it", async () => {
  const t = bootTestServer({
    now: () => NOW,
    runJob: () => Promise.resolve({ exitCode: 1, error: SAID }),
  });
  try {
    // Its name is a word the harness's environment knows.
    const dir = makeFixtureHarness(join(t.harnessesRoot, "one-mask-jobs"), {
      specName: LINE,
      envLines: [`REPORT_LINE=${LINE}`],
    });
    const added = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
    const entry = added.body["entry"] as { id: string; specName: string };
    expect([added.status, entry.specName]).toEqual([201, "«REPORT_LINE»"]);
    await t.api("/api/registry/groups", { method: "POST", body: JSON.stringify({ name: "g" }) });
    await t.api(`/api/h/${entry.id}/groups`, {
      method: "PUT",
      body: JSON.stringify({ groups: ["g"] }),
    });
    for (const page of ["costs", "registry/groups/g/proc/start"]) {
      const { status, text } = await t.apiText(`/api/${page}`);
      expect([page, status, text.includes("«REPORT_LINE»"), partsIn(text)]).toEqual([
        page,
        200,
        true,
        [],
      ]);
    }
    const sent = await t.api(`/api/h/${entry.id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ kind: "doctor" }),
    });
    expect(sent.status).toBeLessThan(300);
    let failed: { state: string; error?: string } | undefined;
    while (failed === undefined) {
      const { body } = await t.api("/api/jobs");
      const recent = body["recent"] as { state: string; error?: string }[];
      failed = recent.find((job) => job.state === "failed");
      if (failed === undefined) await Bun.sleep(5);
    }
    expect(failed.error).toBe(String(homeAnswer(SAID, scrub)));
  } finally {
    await t.stop();
  }
}, 60_000); // boots a Home

test("a refusal keeps its words, its fields and its challenge, all of them masked", async () => {
  const words = refusalAnswer(new HttpError(409, SAID), scrub);
  const fields = refusalAnswer(new HttpError(412, "moved", { current: { diff: SAID } }), scrub);
  for (const [answer, status] of [
    [words, 409],
    [fields, 412],
  ] as const) {
    const text = await answer.text();
    expect([answer.status, partsIn(text), text.includes("the tool said")]).toEqual([
      status,
      [],
      true,
    ]);
  }
  const unknown = refusalAnswer(new HttpError(401, "sign in"), scrub);
  expect([unknown.headers.get("www-authenticate"), await unknown.json()]).toEqual([
    "Bearer",
    { error: "sign in" },
  ]);
});

test("each frame of a live run is masked as its page is", async () => {
  let listener: ((event: SupervisorEvent) => void) | undefined;
  const replay = {
    runId: RUN,
    entry: null,
    live: true,
    events: [{ kind: "note", said: SAID }],
    eventsTruncated: false,
    proseTail: [SAID],
  };
  const stream = runEventStream({
    harnessDir: "/nowhere",
    runId: RUN,
    replay,
    live: true,
    scrub,
    subscribe: (fn) => {
      listener = fn;
      return () => {};
    },
  });
  const say = (event: unknown): void => listener?.(event as SupervisorEvent);
  say({ type: "output", runId: RUN, prose: SAID, events: [{ kind: "note", said: SAID }] });
  say({ type: "state", snapshot: { state: "stopped", runId: RUN, lastError: SAID } });
  const text = await stream.text();
  const frames = new Map(
    [...text.matchAll(/^event: (\w+)\ndata: (.*)$/gm)].map(([, name, data]) => [
      name,
      JSON.parse(String(data)) as Record<string, unknown>,
    ]),
  );
  expect(frames.get("replay")).toEqual(homeAnswer(replay, scrub) as Record<string, unknown>);
  expect(frames.get("output")?.["prose"]).toBe(homeAnswer(SAID, scrub));
  for (const name of ["replay", "output", "state"]) {
    const said = JSON.stringify(frames.get(name));
    expect([name, said.includes("the tool said"), partsIn(said)]).toEqual([name, true, []]);
  }
});

// ---------------------------------------------------------------------------
// The sources
// ---------------------------------------------------------------------------

const REPO = join(import.meta.dir, "..", "..", "..");
const isSource = (name: string): boolean =>
  name.endsWith(".ts") && !/\.test\.ts$|__test__|__fixtures__|(?:^|\/)testkit\.ts$/.test(name);
/** A file's source without the lines that are comment. */
const source = (name: string): string =>
  readFileSync(join(REPO, name), "utf8").replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
const between = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  expect([from, start > -1, to, end > start]).toEqual([from, true, to, true]);
  return text.slice(start, end);
};
/** What a call that begins at `open`, its bracket, is given. */
function givenAt(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    else if (text[at] === ")") depth -= 1;
    if (depth === 0) return text.slice(open + 1, at);
  }
  return text.slice(open + 1);
}
/** What each call of `name` in a piece of source is given, on one line. */
const given = (text: string, name: string): string[] =>
  [...text.matchAll(new RegExp(`(?<![\\w.])(?<!function )${name}\\(`, "g"))].map((call) =>
    givenAt(text, call.index + call[0].length - 1)
      .replace(/\s+/g, " ")
      .trim(),
  );
/** The same, without the calls that are given `homeAnswer`'s answer. */
const others = (text: string, name = "json"): string[] =>
  given(text, name).filter((what) => !/^homeAnswer\(/.test(what));

/** The `json(...)` that is given something else, by its file, and why that holds no text of a harness. */
const NO_TEXT: ReadonlyArray<readonly [file: string, given: RegExp, why: string]> = [
  [
    "access.ts",
    /^\{ error: refusal\.message/,
    "who may do what, in the words of the permission table",
  ],
  [
    "http.ts",
    /^\{ error: message \}/,
    "fixed words: each caller gives a literal, as is asked below",
  ],
  ["ingress-listener.ts", /^\{ error: "/, "fixed words"],
  [
    "ingress.ts",
    /^\{ (?:error|health|duplicate|ok):/,
    "the sender of a webhook hears fixed words and a receipt's id",
  ],
  ["server.ts", /^\{ \.\.\.masked, envRefs: /, "its answer, and the names of a spec's variables"],
  ["server.ts", /^\{ hangar: version,/, "the version of this Home"],
  ["server.ts", /^\{ notes: twinNotesOf\(\) \}$/, "fixed words"],
  ["server.ts", /^\{ error: "Only Home's own key,/, "fixed words"],
  ["server.ts", /^\{ bootPath: /, "a link into this Home, for who holds its key"],
  [
    "server.ts",
    /^\{ (?:groups?[: ]|removed: registry\.removeGroup\()/,
    "the groups a person made in Home: their names, colours and members' ids",
  ],
  [
    "server.ts",
    /^(?:gateScanRoots\(|\{ scanRoot: |\{ removed: registry\.removeScanRoot\()/,
    "the folders a person told Home to look in",
  ],
  [
    "server.ts",
    /^discoverView\(\)$/,
    "harnesses Home does not hold yet, by folder and name: a folder goes back as it is to add one",
  ],
  ["server.ts", /^scanAll\(\)$/, "counts, and which folder could not be read"],
  [
    "server.ts",
    /^(?:gateOnboarding\(|\{ ok: false, reason: "(?:no-demos-checkout|refused)",)/,
    "the first steps and the demos, before there is a harness",
  ],
  ["server.ts", /^\{ ok: true(?:, badge: 0)? \}$/, "a yes"],
  [
    "server.ts",
    /^(?:\{ enabled: readOnlyNow\(\)|\{ ok: false, reason: "locked"|\{ ok: true, enabled: |readOnlyRefusal\()/,
    "whether Home is read-only, in fixed words",
  ],
  ["server.ts", /^\{ \.\.\.doc, src: /, "a plugin's own page, for its frame"],
  ["server.ts", /^\{ removed: registry\.remove\(entry\.id\) \}$/, "a yes or no"],
  [
    "server.ts",
    /^maskDeep\( ?(?:harnessRows|\{ harnesses: rows|answer|notificationsView|pluginsNow|approvalsInbox|reviewInbox|activityDigest|masked)\b/,
    "the lists over the whole Home, masked by `maskDeep` with what every harness hides",
  ],
  ["receipts.ts", /^\{ error: `\$\{IDEMPOTENCY_HEADER\} must be/, "fixed words"],
  ["sign-in-routes.ts", /^maskDeep\(body\)/, "who is signed in, and how"],
  ["v1/errors.ts", /^v1ErrorBody\(input\)/, "a refusal before a handler ran, in fixed words"],
];

test("an answer about a harness leaves through that function", () => {
  const server = source("packages/hangar-server/src/server.ts");
  const perHarness = between(server, "  const startProc = ", "\n  const api = async (");
  expect(perHarness.length).toBeGreaterThan(20_000);
  expect(/\bmaskDeep\(/.test(perHarness)).toBe(false);
  expect(given(server, "json").length).toBeGreaterThan(40);

  const files = [...new Glob("**/*.ts").scanSync(import.meta.dir)]
    .map((name) => name.replaceAll("\\", "/"))
    .filter(isSource);
  expect(files.length).toBeGreaterThan(50);
  const used = new Set<number>();
  const bare: string[] = [];
  for (const name of files) {
    const text = source(`packages/hangar-server/src/${name}`);
    for (const what of others(text)) {
      const row = NO_TEXT.findIndex(([file, of]) => file === name && of.test(what));
      if (row === -1) bare.push(`${name}: json(${what})`);
      else used.add(row);
    }
  }
  expect(bare).toEqual([]);
  expect(NO_TEXT.filter((_, row) => !used.has(row))).toEqual([]);
  for (const name of files) {
    const said = others(source(`packages/hangar-server/src/${name}`), "errResponse");
    const words = said.filter((text) => !/^\d{3}, "/.test(text));
    expect([name, words]).toEqual([name, []]);
  }
  for (const name of ["runs.ts", "receipts.ts", "http.ts"]) {
    const text = source(`packages/hangar-server/src/${name}`);
    expect([name, /\bmask(?:Deep|Text)\(/.test(text)]).toEqual([name, false]);
  }
});

test("a stream writes what that function answers, its keep-alive and how it ended", () => {
  const stream = (name: string) => source(`packages/hangar-server/src/${name}`);
  expect(others(stream("runs.ts"), "controller\\.enqueue").sort()).toEqual([
    'encoder.encode(": ping\\n\\n")',
    'encoder.encode(frame("done", { runId: options.runId, reason }))',
    "encoder.encode(frame(event, homeAnswer(data, scrub)))",
    "encoder.encode(frame(reason as SseEventName, {}))",
  ]);
  expect(others(stream("v1/stream.ts"), "controller\\.enqueue")).toEqual(["encoder.encode(text)"]);
  const send = between(stream("v1/stream.ts"), "const send = ", "};");
  expect(send).toContain("const masked = homeAnswer(frame.data, options.scrub);");
  // Beside that one frame, comments that hold nothing.
  const written = others(stream("v1/stream.ts"), "write").filter(
    (what) => !/^": \w+\\n/.test(what),
  );
  expect(written).toEqual([expect.stringMatching(/^`id: .*JSON\.stringify\(masked\)/)]);
});

/** Who asks for the tokens of a text alone, and why that is no text a person is shown. */
const TOKENS_ALONE: Readonly<Record<string, string>> = {
  "packages/github-app/src/home.ts": "compared: a name it would change is not offered",
  "packages/github-app/src/manifest.ts": "compared: an address it would change is not given",
  "packages/hangar-server/src/builders.ts": "compared: a value it would change is refused",
  "packages/ir/src/readme.ts":
    "the README of a bundle, which hides a flag's value and a URL's parts itself; the package has no dependency",
  "packages/ir/src/redact.ts": "the function itself",
  "packages/spec-patch/src/redact.ts": "the function itself",
  "packages/tool-work/src/workspace/engine.ts":
    "what a command said, for a model, after every credential the harness holds was taken out",
};

/** What puts a text on one line, cuts it short or takes a piece of it. */
const SHAPES =
  /\b(?:flatText|oneLine|cut\w*|clip\w*|excerpt\w*|truncate\w*)\(|\.(?:slice|substring)\(/;
/** The same around one call, whose place is the bracket in the middle. */
const SHAPED_AFTER =
  /\b(?:flatText|oneLine|cut\w*|clip\w*|excerpt\w*|truncate\w*)\(\s*\(|\(\.(?:slice|substring)\(/;

test("who masks a text by its tokens alone has a reason, and no text is cut before it is masked", () => {
  const files = ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"]
    .flatMap((glob) => [...new Glob(glob).scanSync(REPO)])
    .map((name) => name.replaceAll("\\", "/"))
    .filter(isSource);
  const callers: string[] = [];
  const shapedFirst: string[] = [];
  const shapedAlone: string[] = [];
  for (const name of files) {
    const text = source(name);
    if (/\bmaskCredentialTokens\(/.test(text)) callers.push(name);
    for (const call of text.matchAll(/\b(?:maskText|scrub|homeAnswer)\(/g)) {
      const open = call.index + call[0].length - 1;
      const what = givenAt(text, open);
      if (SHAPES.test(what)) shapedFirst.push(`${name}: ${call[0]}${what.slice(0, 80)}`);
      // In Home a text is masked by the whole function, and only then put on one line or cut.
      if (!name.startsWith("packages/hangar-server/") || call[0] !== "maskText(") continue;
      const around = `${text.slice(0, call.index).slice(-40)}(${text.slice(open + what.length + 2).slice(0, 12)}`;
      if (SHAPED_AFTER.test(around)) shapedAlone.push(`${name}: ${what.slice(0, 80)}`);
    }
  }
  expect(callers.sort()).toEqual(Object.keys(TOKENS_ALONE).sort());
  expect(shapedFirst.sort()).toEqual([]);
  expect(shapedAlone.sort()).toEqual([]);
}, 20_000); // reads every source of the repository

test("a diff of a spec is given what hides the harness's values, wherever Home makes one", () => {
  const calls = [...new Glob("**/*.ts").scanSync(import.meta.dir)]
    .map((name) => name.replaceAll("\\", "/"))
    .filter(isSource)
    .flatMap((name) => {
      const text = source(`packages/hangar-server/src/${name}`);
      return [...given(text, "diffSpecYaml"), ...given(text, "diffEntries")].map(
        (what) => [name, what] as const,
      );
    });
  expect(calls.length).toBeGreaterThan(6);
  const without = calls.filter(
    ([, what]) =>
      !/(?:scrubberOf\(ctx\)|\{ scrub(?:: scrubberOf\(ctx\))? \}|, opts\.scrub)$/.test(what),
  );
  expect(without).toEqual([]);
});
