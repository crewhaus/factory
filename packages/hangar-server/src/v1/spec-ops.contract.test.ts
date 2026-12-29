/**
 * A harness's spec through Home's versioned API: a change names the revision it was made
 * from, meets every rule the editor's own save does, and is recorded; a refused one writes
 * nothing; and a draft kept by a conflict is listed and read with hidden values hidden.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { type V1Home, v1Home } from "../__test__/v1-home";

/** Built from parts: a value shaped like a credential that is not one. */
const PLANTED = ["thz", "live", "q".repeat(28)].join("_");

const SPEC = [
  "name: edited",
  "target: cli",
  "agent:",
  "  model: claude-opus-5",
  "  instructions: |",
  "    You help.",
  "  max_tokens: 2048",
  "thredz:",
  `  api_key: ${PLANTED}`,
  "",
].join("\n");

let home: V1Home;
let h: { id: string; dir: string };
let file: string;

beforeAll(async () => {
  home = await v1Home();
  h = await home.harness("edited", { noSpec: true });
  file = join(h.dir, "crewhaus.yaml");
}, 60_000);
beforeEach(() => writeFileSync(file, SPEC));
afterAll(async () => {
  await home?.t.stop();
});

function problemsOf(schema: string, body: unknown): readonly string[] {
  const read = SCHEMAS[schema]?.safeParse(body);
  if (read === undefined) return [`no schema is called ${schema}`];
  return read.success ? [] : read.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

const errorOf = (body: Record<string, unknown>) => body["error"] as Record<string, unknown>;
const onDisk = () => readFileSync(file, "utf8");
const get = (path = "", secret?: string) =>
  home.call("GET", `/api/v1/harnesses/${h.id}/spec${path}`, secret !== undefined ? { secret } : {});
const rev = async () => String((await get()).body["rev"]);
let keys = 0;
const commit = (
  body: Record<string, unknown>,
  opts: { secret?: string; headers?: Record<string, string> } = {},
) =>
  home.call("POST", `/api/v1/harnesses/${h.id}/spec/commits`, {
    body,
    headers: { [IDEMPOTENCY_HEADER]: `spec-${++keys}`, ...opts.headers },
    ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
  });
const tokens = (value: number) => [{ path: ["agent", "max_tokens"], value }];

describe("reading", () => {
  test("the spec comes with its revision and its hidden values hidden", async () => {
    const got = await get();
    expect(got.status).toBe(200);
    expect(problemsOf("specFileView", got.body)).toEqual([]);
    expect(got.body).toMatchObject({ harness: h.id, present: true, specName: "edited" });
    expect(JSON.stringify(got.body)).not.toContain(PLANTED);
  });
});

describe("changing", () => {
  test("an edit at the current revision is written once, with a receipt on the harness", async () => {
    const headers = { [IDEMPOTENCY_HEADER]: "spec-once" };
    const body = { expectedRev: await rev(), edits: tokens(1024) };
    const first = await commit(body, { headers });
    expect({ status: first.status, error: first.body["error"] }).toEqual({
      status: 200,
      error: undefined,
    });
    expect(problemsOf("specCommitAnswer", first.body)).toEqual([]);
    expect(first.body).toMatchObject({ changed: true, rev: await rev() });
    expect(first.body["receipt"]).toMatchObject({ kind: "specs.commit", state: "succeeded" });
    const written = onDisk();
    expect(written).toContain("max_tokens: 1024");
    expect(written).toContain(PLANTED);
    const again = await commit(body, { headers });
    expect((again.body["receipt"] as { id: string }).id).toBe(
      (first.body["receipt"] as { id: string }).id,
    );
    expect(onDisk()).toBe(written);
  });

  test("a change with no revision names the command that prints it", async () => {
    const got = await commit({ edits: tokens(1024) });
    expect(got.status).toBe(400);
    const legacy = await home.call("POST", `/api/h/${h.id}/spec/edits`, {
      body: { edits: tokens(1024) },
    });
    if (legacy.status === 428) {
      expect(legacy.body["verb"]).toBe(`crewhaus spec rev --harness ${h.id}`);
    }
    expect(onDisk()).toBe(SPEC);
  });

  test("a change made from an older revision writes nothing and is kept as a draft", async () => {
    const old = await rev();
    writeFileSync(file, SPEC.replace("You help.", "You help a lot."));
    const moved = onDisk();
    const got = await commit({ expectedRev: old, edits: tokens(512) });
    expect(got.status).toBe(412);
    expect(errorOf(got.body)["code"]).toBe("precondition_failed");
    expect(onDisk()).toBe(moved);

    const listed = await get("/drafts");
    expect(problemsOf("specDraftList", listed.body)).toEqual([]);
    const [draft] = listed.body["items"] as { id: string; writer: string; baseRev: string }[];
    expect(draft).toMatchObject({ writer: "home.spec", baseRev: old });
    const one = await get(`/drafts/${draft?.id}`);
    expect(problemsOf("specDraftAnswer", one.body)).toEqual([]);
    expect(one.body).toMatchObject({ id: draft?.id, harness: h.id, currentRev: await rev() });
    expect(String(one.body["diff"])).toContain("512");
    expect(JSON.stringify(one.body)).not.toContain(PLANTED);
  });

  test("a hidden value's placeholder is never written back", async () => {
    const hidden = ["[", "red", "acted", "]"].join("");
    const asEdit = await commit({
      expectedRev: await rev(),
      edits: [{ path: ["agent", "instructions"], value: `Say ${hidden}.` }],
    });
    expect(asEdit.status).toBe(422);
    const shown = String((await get()).body["yaml"]);
    const asText = await commit({
      expectedRev: await rev(),
      replace: shown,
      confirmName: "edited",
    });
    expect(asText.status).toBe(422);
    expect(onDisk()).toBe(SPEC);
  });

  test("a hidden comment is never written back over the one it hides", async () => {
    const text = `${SPEC.trimEnd()}\n# apiKey: ${["plain", "Zq7w"].join("-")}\n`;
    writeFileSync(file, text);
    // The one thing this view hides is the comment.
    const shown = SPEC.trimEnd().concat('\n# apiKey: "[redacted]"\n').replace("2048", "4096");
    const sent = await commit({ expectedRev: await rev(), replace: shown, confirmName: "edited" });
    expect([sent.status, JSON.stringify(sent.body).includes("A comment holds")]).toEqual([
      422,
      true,
    ]);
    expect(onDisk()).toBe(text);
  });

  test("replacing the whole spec asks for its name, and then writes it", async () => {
    const next = SPEC.replace("2048", "4096");
    const unnamed = await commit({ expectedRev: await rev(), replace: next });
    expect(unnamed.status).toBe(409);
    expect(onDisk()).toBe(SPEC);
    const named = await commit({ expectedRev: await rev(), replace: next, confirmName: "edited" });
    expect({ status: named.status, error: named.body["error"] }).toEqual({
      status: 200,
      error: undefined,
    });
    expect(onDisk()).toBe(next);
  });

  test("a security change needs more than the right to edit", async () => {
    const mia = await home.member("mia", "maintainer");
    const edits = [{ path: ["permissions", "mode"], value: "bypass" }];
    const got = await commit(
      { expectedRev: await rev(), edits, confirmName: "edited" },
      { secret: mia.secret },
    );
    expect(got.status).toBe(403);
    expect(errorOf(got.body)["needs"]).toBe("h.spec.edit.security");
    expect(onDisk()).toBe(SPEC);
  });

  test("a spec nobody can read is replaced only by who may change its security, and never by such text", async () => {
    const mary = await home.member("mary", "maintainer");
    const wide = `${SPEC}permissions:\n  mode: auto\n`;
    for (const [what, text] of Object.entries({
      "a key twice": `${SPEC}name: edited\n`,
      "an unclosed bracket": `${SPEC}x: [unclosed\n`,
      "two documents": `${SPEC}---\n${SPEC}`,
      "a setting that holds itself": `${SPEC}permissions:\n  rules: &loop\n    - *loop\n`,
      "a list nested without end": `${SPEC}permissions: ${"[".repeat(400)}${"]".repeat(400)}\n`,
    })) {
      writeFileSync(file, text);
      const at = { expectedRev: await rev(), confirmName: "edited" };
      const refused = await commit({ ...at, replace: wide }, { secret: mary.secret });
      expect([what, refused.status, errorOf(refused.body)["message"]]).toEqual([
        what,
        403,
        "The current spec cannot be read, so only an owner can replace it.",
      ]);
      expect(errorOf(refused.body)["needs"]).toBe("h.spec.edit.security");
      for (const secret of [mary.secret, undefined]) {
        const broken = await commit(
          { ...at, replace: `${text}# again\n` },
          secret !== undefined ? { secret } : {},
        );
        expect([what, broken.status, errorOf(broken.body)["message"]]).toEqual([
          what,
          422,
          "That text is not a spec Home can read.",
        ]);
      }
      expect(onDisk()).toBe(text);
      const done = await commit({ ...at, replace: wide });
      expect([what, done.status]).toEqual([what, 200]);
      expect(onDisk()).toBe(wide);
    }
  });

  test("no single setting of a spec nobody can read is changed: it is replaced whole", async () => {
    const mary = await home.member("meg", "maintainer");
    const loop = "rules: &loop\n    - *loop\n";
    for (const [what, text] of Object.entries({
      "a key twice": `${SPEC}name: edited\n`,
      "an unclosed bracket": `${SPEC}x: [unclosed\n`,
      "a setting that holds itself": `${SPEC}permissions:\n  ${loop}`,
      "one the schema knows that holds itself": `${SPEC}tool_config: &loop\n  a: *loop\n`,
      "a list nested without end": `${SPEC}permissions: ${"[".repeat(400)}${"]".repeat(400)}\n`,
    })) {
      writeFileSync(file, text);
      const body = { expectedRev: await rev(), edits: tokens(1024), confirmName: "edited" };
      for (const [secret, status, message] of [
        [mary.secret, 403, "The current spec cannot be read, so only an owner can replace it."],
        [
          undefined,
          409,
          "The current spec cannot be read, so no single setting can be changed. Replace the whole spec instead.",
        ],
      ] as const) {
        const got = await commit(body, secret !== undefined ? { secret } : {});
        expect([what, got.status, errorOf(got.body)["message"]]).toEqual([what, status, message]);
      }
      const seen = await home.call("POST", `/api/h/${h.id}/spec/diff`, {
        body: { edits: tokens(1024) },
      });
      expect([what, seen.status, seen.body["ok"]]).toEqual([what, 200, false]);
      expect(JSON.stringify(seen.body)).not.toContain("call stack");
      expect(onDisk()).toBe(text);
    }
  }, 20_000);

  test("a preview of an edit nobody could read says so in the same words", async () => {
    const list = (depth: number, inner: unknown): unknown =>
      Array.from({ length: depth }).reduce<unknown>((value) => [value], inner);
    const path = ["agent", "max_tokens"];
    for (const [what, edits] of Object.entries({
      "a value nested thousands deep": [{ path, value: list(5_000, "x") }],
      "one of two": [
        { path, value: 1 },
        { path: ["permissions", "rules"], value: list(65, "x") },
      ],
      "a place deeper than any setting": [
        { path: Array.from({ length: 65 }, () => "a"), value: 1 },
      ],
    })) {
      const got = await home.call("POST", `/api/h/${h.id}/spec/diff`, { body: { edits } });
      expect([what, got.status, got.body["ok"], got.body["reason"], got.body["entries"]]).toEqual([
        what,
        200,
        false,
        "That text is not a spec Home can read.",
        [],
      ]);
      const sent = await home.call("PUT", `/api/h/${h.id}/spec`, {
        body: { expectedRev: await rev(), edits, confirmName: "edited" },
      });
      expect([what, sent.status, sent.body["error"]]).toEqual([
        what,
        422,
        "That text is not a spec Home can read.",
      ]);
    }
    expect(onDisk()).toBe(SPEC);
  });

  test("a preview takes no edit that a commit would find too deep to read", async () => {
    const at = (depth: number) => {
      const value = Array.from({ length: depth }).reduce<unknown>((inner) => [inner], "x");
      return [{ path: ["tool_config", "x"], value }];
    };
    const unreadable = "That text is not a spec Home can read.";
    const proposed = () => {
      const dir = join(h.dir, ".crewhaus", "proposals");
      return existsSync(dir) ? readdirSync(dir).length : 0;
    };
    /** What each door says, `undefined` for one that takes the edit. */
    const doors = async (depth: number) => {
      const edits = at(depth);
      const legacy = (path: string) =>
        home.call("POST", `/api/h/${h.id}/spec/${path}`, { body: { edits } });
      const before = proposed();
      const diff = await legacy("diff");
      const propose = await legacy("propose");
      const staged = proposed() - before;
      const put = await home.call("PUT", `/api/h/${h.id}/spec`, {
        body: { expectedRev: await rev(), edits, confirmName: "edited" },
      });
      writeFileSync(file, SPEC);
      const v1 = await commit({ expectedRev: await rev(), edits, confirmName: "edited" });
      writeFileSync(file, SPEC);
      const said = (got: typeof diff) =>
        JSON.stringify(got.body).includes(unreadable) ? unreadable : undefined;
      return { said: [diff, propose, put, v1].map(said), staged };
    };
    expect(await doors(62)).toMatchObject({ said: [undefined, undefined, undefined, undefined] });
    for (const depth of [63, 64, 65]) {
      const every = [unreadable, unreadable, unreadable, unreadable];
      expect([depth, await doors(depth)]).toEqual([depth, { said: every, staged: 0 }]);
    }
  }, 20_000);

  test("an edit that makes the spec unreadable is refused alike, whoever sends it", async () => {
    const maya = await home.member("maya", "maintainer");
    let value: unknown = "x";
    for (let depth = 0; depth < 80; depth++) value = [value];
    for (const secret of [maya.secret, undefined]) {
      const got = await commit(
        { expectedRev: await rev(), edits: [{ path: ["agent", "tools"], value }] },
        secret !== undefined ? { secret } : {},
      );
      expect([got.status, errorOf(got.body)["message"]]).toEqual([
        422,
        "That text is not a spec Home can read.",
      ]);
    }
    expect(onDisk()).toBe(SPEC);
  });

  test("a refused change stays refused when it is sent again, with its receipt", async () => {
    const headers = { [IDEMPOTENCY_HEADER]: "spec-refused-once" };
    const body = { expectedRev: await rev(), replace: "name: [", confirmName: "edited" };
    const first = await commit(body, { headers });
    expect(first.status).toBe(422);
    const { receipt } = errorOf(first.body)["details"] as { receipt: { id: string } };
    const again = await commit(body, { headers });
    expect([again.status, errorOf(again.body)["reason"]]).toEqual([409, "command_rejected"]);
    expect(errorOf(again.body)["details"]).toMatchObject({
      receipt: { id: receipt.id, state: "rejected" },
    });
  });

  test("a change that finds the same one already refused is refused with that receipt", async () => {
    const headers = { [IDEMPOTENCY_HEADER]: "spec-refused-together" };
    const body = { expectedRev: await rev(), replace: "name: [", confirmName: "edited" };
    const first = await commit(body, { headers });
    expect(first.status).toBe(422);
    const { receipt } = errorOf(first.body)["details"] as { receipt: { id: string } };
    // Sent at the same moment: it looked for the first one before that had its receipt.
    const { commands } = home.t.server.controlService;
    const looked = spyOn(commands, "replayOf").mockResolvedValueOnce(undefined);
    try {
      const second = await commit(body, { headers });
      expect(looked).toHaveBeenCalledTimes(1);
      expect([second.status, errorOf(second.body)["reason"]]).toEqual([409, "command_rejected"]);
      expect(errorOf(second.body)["details"]).toMatchObject({ receipt: { id: receipt.id } });
    } finally {
      looked.mockRestore();
    }
    expect(onDisk()).toBe(SPEC);
  });

  test("someone who may only look changes nothing", async () => {
    const vic = await home.member("vic", "viewer");
    const got = await commit(
      { expectedRev: await rev(), edits: tokens(1) },
      { secret: vic.secret },
    );
    expect(got.status).toBe(403);
    expect((await get("", vic.secret)).status).toBe(200);
    expect(onDisk()).toBe(SPEC);
  });

  test("give the edits or the whole text, and a draft id is never a path", async () => {
    for (const body of [{}, { edits: tokens(1), replace: SPEC }]) {
      const got = await commit({ expectedRev: await rev(), ...body });
      expect(got.status).toBe(400);
    }
    expect((await get("/drafts/..%2F..%2Fcrewhaus")).status).toBe(404);
  });
});
