import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
/**
 * A file of a harness that Home can't use is named by its place in the harness: the answer
 * says which file it is, and never where on this computer the harness lies.
 */
import { mintId } from "@crewhaus/control-contract";
import { openActionDecision, readActionDecisions } from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { _setOpenHooksForTest } from "@crewhaus/tool-safety/fs";
import { type V1Home, v1Home } from "./__test__/v1-home";

const SPEC = "places";
const SESSION = "sess_00000000000000c1";
const APPROVAL = "appr_00000000000000b1";

let home: V1Home;
let h: { id: string; dir: string };

beforeAll(async () => {
  home = await v1Home();
  h = await home.harness(SPEC, {
    target: "channel",
    specExtra:
      "channels:\n  slack:\n    botToken: $SLACK_BOT_TOKEN\n    signingSecret: $SLACK_SIGNING_SECRET\nrouting:\n  sessionKey: thread",
    bundle: { entry: "daemon.ts" },
    controlToken: "stub",
    sessions: [{ id: SESSION, log: [{ kind: "user_message" }] }],
    approvals: [
      {
        id: APPROVAL,
        toolName: "Write",
        inputHash: "hash-1",
        input: { path: "notes/a.md" },
        runId: "run_00000000000000b0",
        sessionId: SESSION,
        surface: "daemon",
        createdAt: new Date().toISOString(),
      },
    ],
  });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

type Body = Awaited<ReturnType<V1Home["call"]>>["body"];

/**
 * Ask while `file` is a folder, a file, or a file past every limit, and tell what `words` of the
 * answer says; what was there is put back afterwards.
 */
async function askedWhile(
  file: string,
  kind: "folder" | "file" | "past the limit",
  ask: () => ReturnType<V1Home["call"]>,
  words: (body: Body) => unknown,
): Promise<{ readonly status: number; readonly said: string }> {
  const path = join(h.dir, file);
  const kept = `${path}.kept`;
  mkdirSync(dirname(path), { recursive: true });
  const was = existsSync(path);
  if (was) renameSync(path, kept);
  if (kind === "folder") mkdirSync(path);
  else {
    writeFileSync(path, "");
    if (kind === "past the limit") truncateSync(path, 2 ** 31);
  }
  try {
    const { status, body } = await ask();
    return { status, said: String(words(body)) };
  } finally {
    rmSync(path, { recursive: true });
    if (was) renameSync(kept, path);
  }
}

describe("a file Home can't use is named by its place in the harness", () => {
  const post = (path: string, body: unknown) => () => home.call("POST", path, { body });
  const field = (name: string) => (body: Body) => body[name];
  const inside = (name: string, inner: string) => (body: Body) =>
    (body[name] as Record<string, unknown> | undefined)?.[inner];

  test("the views and the changes of a harness's own page", async () => {
    const at = `/api/h/${h.id}`;
    const memories = `.crewhaus/memories/${SPEC}.jsonl`;
    const cases = [
      [
        "the models",
        ".crewhaus/routing/priors.json",
        "folder",
        () => home.call("GET", `${at}/models`),
        inside("priors", "error"),
        200,
      ],
      [
        "the retention policy",
        ".crewhaus/retention.json",
        "folder",
        () => home.call("GET", `${at}/security/retention`),
        field("note"),
        200,
      ],
      [
        "a recall",
        memories,
        "folder",
        post(`${at}/memory/recall`, { query: "m", spec: SPEC }),
        field("message"),
        200,
      ],
      [
        "a sweep of the facts",
        memories,
        "folder",
        post(`${at}/memory/facts/${SPEC}/sweep`, { dryRun: false }),
        field("message"),
        200,
      ],
      [
        "a pin",
        ".crewhaus/retention.json",
        "past the limit",
        post(`${at}/sessions/${SESSION}/pin`, { pinned: true }),
        field("error"),
        409,
      ],
      [
        "a start",
        "dist/daemon.ts",
        "past the limit",
        post(`${at}/proc/start`, {}),
        field("message"),
        409,
      ],
    ] as const;
    for (const [label, file, kind, ask, words, status] of cases) {
      const answer = await askedWhile(file, kind, ask, words);
      expect({ label, status: answer.status }).toEqual({ label, status });
      expect(answer.said).toContain(file.split("/").at(-1) as string);
      expect(answer.said).not.toContain(h.dir);
    }
  }, 60_000);

  test("a member of a group that can't be started", async () => {
    const send = (method: string, path: string, body: unknown) => home.call(method, path, { body });
    expect((await send("POST", "/api/registry/groups", { name: "one" })).status).toBe(201);
    expect((await send("PUT", `/api/h/${h.id}/groups`, { groups: ["one"] })).status).toBe(200);
    // A group starts only what this computer's owner has adopted.
    const registry = openHangarRegistry({ root: home.t.registryRoot, env: {} });
    expect(registry.adopt(h.id, home.owner)).toBeDefined();
    const answer = await askedWhile(
      ".crewhaus/run/runs.jsonl",
      "folder",
      post("/api/registry/groups/one/proc/start", {}),
      (body) => {
        const { members } = body["result"] as { members: Array<{ message?: string }> };
        return members.map((member) => member.message).join("\n");
      },
    );
    expect(answer.said).toContain("runs.jsonl");
    expect(answer.said).not.toContain(h.dir);
  }, 60_000);

  const decide = () =>
    home.call("POST", `/api/v1/decisions/${APPROVAL}/resolve?harness=${h.id}`, {
      body: { choice: "grant" },
    });
  const why = inside("error", "message");

  test("a decision whose file grows past the limit once the request was found", async () => {
    const file = join(h.dir, ".crewhaus/sessions/approvals.jsonl");
    const asked = readFileSync(file);
    let opens = 0;
    _setOpenHooksForTest({
      beforeOpen: (real) => {
        if (basename(real) !== "approvals.jsonl") return;
        opens += 1;
        if (opens === 2) truncateSync(real, 2 ** 31);
      },
    });
    const { status, body } = await decide().finally(() => _setOpenHooksForTest({}));
    writeFileSync(file, asked);
    expect(status).toBe(503);
    expect(why(body)).toBe(
      "the approvals can't be read, so nothing was decided: .crewhaus/sessions/approvals.jsonl is larger than the 256 MiB that are read of it",
    );
  }, 60_000);

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a decision that could not be written down decides nothing",
    async () => {
      const folder = join(h.dir, ".crewhaus/sessions/approvals.d");
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o500);
      const { status, body } = await decide().finally(() => chmodSync(folder, 0o700));
      expect(status).toBe(503);
      expect(why(body)).toContain("this can't be written down now, so nothing was changed");
      expect(why(body)).toContain(".crewhaus/sessions/approvals.d/lock");
      expect(why(body)).not.toContain(h.dir);
    },
    60_000,
  );

  test("a request allowed from now on in the inbox, with settings that can't be read", async () => {
    const inbox = await home.call("GET", `/api/v1/attention?harness=${h.id}&state=all`);
    const { items } = inbox.body as { items: Array<{ ref: string; source: { ref?: string } }> };
    const ref = items
      .map((each) => each.ref.split("/").at(-1))
      .find((id) => id?.startsWith("att_"));
    expect(ref).toBeDefined();
    const resolve = post(`/api/v1/harnesses/${h.id}/attention/${ref}/resolve`, {
      choice: "grant-always",
    });
    const answer = await askedWhile(".crewhaus/settings.json", "folder", resolve, why);
    expect(answer.status).toBe(400);
    expect(answer.said).toContain("settings.json");
    expect(answer.said).not.toContain(h.dir);
  }, 60_000);

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a request that could not be replaced or put off, and a merge that could not be decided",
    async () => {
      const at = `/api/v1/decisions/${APPROVAL}`;
      const until = new Date(Date.now() + 86_400_000).toISOString();
      const folder = join(h.dir, ".crewhaus/sessions/approvals.d");
      mkdirSync(folder, { recursive: true });
      const opened = await openActionDecision(h.dir, {
        kind: "merge",
        subject: { ref: `hrn_00000000000000c1/work/${mintId("wi")}`, revision: "1" },
        requiredClass: "maintainer",
        proposedBy: "sys:scheduler",
        now: Date.now(),
      });
      if (!opened.ok) throw new Error(opened.reason);
      const merge = `/api/v1/decisions/${opened.row.id}/resolve?harness=${h.id}`;
      const merges = join(h.dir, ".crewhaus/run/control/decisions/000001.jsonl");
      const inbox = await home.call("GET", `/api/v1/attention?harness=${h.id}&state=all`);
      const { items } = inbox.body as { items: Array<{ ref: string; kind: string }> };
      const item = items
        .find(({ kind }) => kind === "permission")
        ?.ref.split("/")
        .at(-1);
      expect(item).toBeDefined();
      for (const [closed, ask] of [
        [
          folder,
          post(`/api/v1/harnesses/${h.id}/attention/${item}/defer`, { until, reason: "scheduled" }),
        ],
        [folder, post(`${at}/supersede?harness=${h.id}`, { reason: "other" })],
        [folder, post(`${at}/defer?harness=${h.id}`, { until, reason: "other" })],
        [merges, post(merge, { choice: "grant" })],
      ] as const) {
        const { mode } = statSync(closed);
        chmodSync(closed, 0o500);
        const { status, body } = await ask().finally(() => chmodSync(closed, mode));
        expect(status).toBe(503);
        expect(why(body)).toContain("this can't be written down now, so nothing was changed");
        expect(why(body)).not.toContain(h.dir);
      }
      // Nothing was claimed, so the next answer is the one that holds.
      expect((await post(merge, { choice: "deny" })()).status).toBeLessThan(300);
      const read = readActionDecisions(h.dir);
      expect(read.state === "present" && read.rows.map((row) => row.state)).toEqual(["denied"]);
    },
    60_000,
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "requests this account may not read, and a report whose folder takes no file",
    async () => {
      const file = join(h.dir, ".crewhaus/sessions/approvals.jsonl");
      chmodSync(file, 0);
      const denied = await post(`/api/h/${h.id}/approvals/${APPROVAL}/deny`, {})().finally(() =>
        chmodSync(file, 0o600),
      );
      expect(denied.status).toBe(409);
      expect(JSON.stringify(denied.body)).toContain("can't be read");
      const reports = join(h.dir, ".crewhaus/advisor/reports");
      mkdirSync(reports, { recursive: true });
      chmodSync(reports, 0o500);
      const report = await post(`/api/h/${h.id}/advisor/reports`, { kind: "costs" })().finally(() =>
        chmodSync(reports, 0o700),
      );
      expect(report.status).toBe(409);
      expect(JSON.stringify(report.body)).toContain("costs.json can't be opened for writing");
      expect(JSON.stringify([denied.body, report.body])).not.toContain(h.dir);
    },
    60_000,
  );

  test("a log of Home's whose folder can't be made", async () => {
    const at = `/api/h/${h.id}`;
    const issue = post(`${at}/advisor/issues`, { title: "t", kind: "note" });
    const answer = await askedWhile(".crewhaus/advisor", "file", issue, field("error"));
    expect(answer.status).toBe(409);
    expect(answer.said).toContain("issues.jsonl has no folder");
    expect(answer.said).not.toContain(h.dir);
    const report = post(`${at}/advisor/reports`, { kind: "costs" });
    const saved = await askedWhile(".crewhaus/advisor", "file", report, field("error"));
    expect(saved.status).toBe(409);
    expect(saved.said).toContain("costs.json has no folder");
  }, 60_000);

  test("a standing rule that can't be made or ended", async () => {
    expect((await decide()).status).toBeLessThan(300);
    const rules = `/api/v1/harnesses/${h.id}/standing-rules`;
    const make = post(rules, {
      tool: "Write",
      pattern: "Write(notes/a.md)",
      derivedFrom: APPROVAL,
      reason: "other",
    });
    const settings = ".crewhaus/settings.json";
    const refused = await askedWhile(settings, "folder", make, why);
    expect(refused.status).toBe(503);
    expect(refused.said).toContain("settings.json");
    expect(refused.said).not.toContain(h.dir);
    const made = await make();
    expect(made.status).toBeLessThan(300);
    const { id } = made.body["rule"] as { id: string };
    const revoke = post(`${rules}/${id}/revoke`, {});
    const kept = await askedWhile(settings, "folder", revoke, why);
    expect(kept.status).toBe(503);
    expect(kept.said).toContain("settings.json");
    expect(kept.said).not.toContain(h.dir);
  }, 60_000);
});
