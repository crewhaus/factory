/**
 * What `crewhaus approvals` and `crewhaus inbox` print of a request whose conversation used
 * private profile notes: its id, tool, run, state and times, and that its input is hidden. Any
 * other request is printed whole, and the people records are read once for a list.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalIdentity } from "@crewhaus/access-control";
import { mintRunId } from "@crewhaus/control-contract";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import {
  type PendingApproval,
  createPendingApprovalStore,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { withoutPrivateInput } from "./approvals-cli";
import { type ApprovalsDeps, runApprovalsCommand } from "./approvals-cmd";
import { directControl, harnessIdOf, liveHarnessDirs } from "./daemon-cmd";
import { runInboxCommand } from "./inbox-cmd";
import { withoutTouched } from "./people-touched";

const CANARY = ["CANARY", "TERMINAL", "3107"].join("-");
const USER: LocalIdentity = { username: "sam", hostname: "laptop" };
const USED = "sess_00000000000000a1";
const PLAIN = "sess_00000000000000b2";
const HIDDEN = "input: hidden, this conversation used private notes";

let base: string;
let env: Record<string, string>;
let harness: { readonly id: string; readonly dir: string };
let sessions: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "approvals-private-")));
  env = {
    CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
    HOME: base,
  };
  const dir = join(base, "harnesses", "diary");
  sessions = join(dir, ".crewhaus", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    "name: diary\ntarget: cli\nagent:\n  model: claude-opus-5\n  instructions: help\n",
  );
  const entry = openHangarRegistry({ env }).upsert({ dir, specName: "diary", target: "cli" });
  harness = { id: entry.id, dir };
  const people = join(dir, ".crewhaus", "run", "control", "people");
  mkdirSync(people, { recursive: true });
  const row = { v: 1, at: new Date().toISOString(), session: USED };
  writeFileSync(join(people, "touched.jsonl"), `${JSON.stringify(row)}\n`);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function park(over: Partial<PendingApproval> = {}): Promise<PendingApproval> {
  const id = generateApprovalId();
  const input = { path: `notes/${CANARY}-${id}.md` };
  const record: PendingApproval = {
    id,
    toolName: "Write",
    inputHash: hashApprovalInput("Write", input),
    input,
    places: [{ path: input.path, at: [`/work/${input.path}`] }],
    runId: mintRunId(),
    sessionId: PLAIN,
    surface: "daemon",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  };
  await createPendingApprovalStore({ rootDir: sessions }).persist(record);
  return record;
}

/** The three requests: marked, of a conversation the records name, and any other. */
async function three() {
  return {
    marked: await park({
      sensitivity: "people",
      supersedes: {
        id: "appr_00000000000000a0",
        decision: "grant",
        places: [{ path: CANARY, at: [CANARY] }],
      },
    }),
    named: await park({ sessionId: USED }),
    plain: await park(),
  };
}

async function approvals(
  action: string,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
  over: Partial<ApprovalsDeps> = {},
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const said = { out: "", err: "" };
  const code = await runApprovalsCommand({ positional: [...positional], flags }, action, {
    env,
    cwd: harness.dir,
    identity: USER,
    stdout: (text) => {
      said.out += text;
    },
    stderr: (text) => {
      said.err += text;
    },
    scopedSessionRoot: () => undefined,
    isTTY: () => false,
    ask: async () => "",
    control: directControl({ env, identity: USER }),
    registryDirs: () => liveHarnessDirs({ env }),
    harnessIdOf: (dir) => harnessIdOf(dir, { env }),
    ...over,
  });
  return { code, ...said };
}

type Row = Readonly<Record<string, unknown>>;
function expectHidden(row: Row): void {
  expect(row).toMatchObject({ toolName: "Write", inputWithheld: true, hidden: ["people"] });
  for (const field of ["input", "inputHash", "places"]) expect(field in row).toBe(false);
  expect(JSON.stringify(row)).not.toContain(CANARY);
}

describe("crewhaus approvals", () => {
  test("list and show leave out the input of a private request, and print any other whole", async () => {
    const { marked, named, plain } = await three();
    const listed = JSON.parse((await approvals("list", [], { json: true })).out) as Row[];
    const row = (id: string) => listed.find((each) => each["id"] === id) as Row;
    expect(listed).toHaveLength(3);
    for (const { id } of [marked, named]) expectHidden(row(id));
    expect(row(marked.id)["supersedes"]).toEqual({
      id: "appr_00000000000000a0",
      decision: "grant",
    });
    expect(row(plain.id)).toEqual(plain as unknown as Row);
    for (const { id } of [marked, named]) {
      expectHidden(JSON.parse((await approvals("show", [id], { json: true })).out) as Row);
      const text = (await approvals("show", [id], {})).out;
      expect(text).toContain(HIDDEN);
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain("inputHash");
    }
    const whole = (await approvals("show", [plain.id], {})).out;
    expect(whole).toContain(`notes/${CANARY}-${plain.id}.md`);
    expect(whole).toContain(plain.inputHash);
  }, 30_000);

  test("the answers to defer, supersede, grant and deny leave it out too", async () => {
    const { marked, named } = await three();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const json = true;
    const answer = async (action: string, id: string, flags: Record<string, string> = {}) => {
      const done = await approvals(action, [id], { json, ...flags });
      expect([action, done.code]).toEqual([action, 0]);
      return JSON.parse(done.out) as Row;
    };
    expectHidden(await answer("defer", marked.id, { until, reason: "scheduled" }));
    const replaced = await answer("supersede", marked.id, { reason: "other" });
    expectHidden(replaced["record"] as Row);
    const fresh = replaced["fresh"] as Row;
    expectHidden(fresh);
    expectHidden(await answer("deny", fresh["id"] as string));
    expectHidden(await answer("grant", named.id));
  }, 30_000);

  test("--always is refused for a marked request: it still waits, and no setting is written", async () => {
    const { marked } = await three();
    const refused = await approvals("grant", [marked.id], { always: true });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("is allowed once, never from now on");
    expect(existsSync(join(harness.dir, ".crewhaus", "settings.json"))).toBe(false);
    const listed = JSON.parse((await approvals("list", [], { json: true })).out) as Row[];
    expect(listed.find((each) => each["id"] === marked.id)?.["decision"]).toBeUndefined();
  }, 30_000);

  test("a wider pattern's preview counts private requests and quotes none of them", async () => {
    const { marked, named, plain } = await three();
    const flags = { always: true, pattern: "Write(notes/**)" };
    const { out } = await approvals("grant", [plain.id], flags, { isTTY: () => true });
    expect(out).toContain("also covers 3 approval(s)");
    for (const { id } of [marked, named]) {
      expect(out).toContain(`${id}  hidden, this conversation used private notes`);
    }
    expect(out.split(CANARY)).toHaveLength(2);
  }, 30_000);

  test("a list reads the people records once; with no harness, or only marked requests, it reads none", async () => {
    const records = Object.values(await three());
    const asked: (readonly string[])[] = [];
    const counted: typeof withoutTouched = (dir, root, ids) => {
      asked.push(ids);
      return withoutTouched(dir, root, ids);
    };
    const printed = (harnessDir: string | undefined, of = records) =>
      withoutPrivateInput(of, { harnessDir, rootDir: sessions }, counted).map(
        (row) => row.inputWithheld === true,
      );
    expect(printed(harness.dir)).toEqual([true, true, false]);
    expect(asked).toEqual([[PLAIN, USED]]);
    // The mark alone decides.
    expect(printed(undefined)).toEqual([true, false, false]);
    expect(printed(harness.dir, records.slice(0, 1))).toEqual([true]);
    expect(asked).toHaveLength(1);
    // Records that can't be read whole could name any conversation.
    const undetermined: typeof withoutTouched = (_dir, _root, ids) => ({
      kept: [],
      leftOut: ids.length,
      undetermined: true,
    });
    const where = { harnessDir: harness.dir, rootDir: sessions };
    expect(
      withoutPrivateInput(records, where, undetermined).every((row) => row.inputWithheld === true),
    ).toBe(true);
  });
});

describe("crewhaus inbox", () => {
  const inbox = async (...argv: string[]): Promise<string> =>
    (await runInboxCommand(argv, { env, identity: USER })).lines.join("\n");

  test("list and show leave out the input of a private request, and show says so", async () => {
    const { marked, named, plain } = await three();
    const { items } = JSON.parse(await inbox("list", "--json")) as { items: Row[] };
    const itemOf = (id: string) =>
      items.find((item) => (item["source"] as { id?: string }).id === id) as Row;
    for (const { id } of [marked, named]) {
      expect(itemOf(id)).toMatchObject({ bodyWithheld: true, hidden: ["people"] });
      const att = String(itemOf(id)["ref"]).split("/").at(-1) as string;
      const shown = await inbox("show", att);
      expect(shown).toContain(HIDDEN);
      expect(shown).toContain(`crewhaus inbox decide ${att} deny`);
      expect(shown).not.toContain("grant-always");
      for (const said of [shown, await inbox("show", att, "--json"), JSON.stringify(itemOf(id))]) {
        expect(said).not.toContain(CANARY);
      }
    }
    const att = String(itemOf(plain.id)["ref"]).split("/").at(-1) as string;
    expect(await inbox("show", att)).toContain(CANARY);
  }, 30_000);
});
