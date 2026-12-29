/**
 * The learning verbs as commands: each goes on from the harness's own files and leaves out a
 * conversation that used a person's profile, with the ratings that name it. Whatever a verb
 * prints or writes holds no word of what it left out, and says that it left it out.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir.replace(/([/\\])dist$/, "$1src"), "index.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "learning-verbs-")));
  dirs.push(dir);
  return dir;
}

const [PLAIN, TWIN, USED, CHILD] = ["a1", "b2", "c3", "d4"].map(
  (end) => `sess_00000000000000${end}`,
) as [string, string, string, string];
const CANARY = ["CANARY", "learned", "2207"].join("-");

const jsonl = (values: readonly unknown[]): string =>
  values.map((value) => `${JSON.stringify(value)}\n`).join("");
const rating = (sessionId: string, turnNumber: number, more: object) => ({
  schemaVersion: 1,
  id: `fb_${sessionId.slice(-2)}_${turnNumber}`,
  sessionId,
  turnNumber,
  ts: "2026-11-20T00:00:00.000Z",
  source: "cli",
  modality: "binary",
  rating: { thumbs: "up" },
  ...more,
});
const answer = (text: string) => ({
  kind: "assistant_message",
  payload: { content: [{ type: "text", text }] },
});
/** One question answered well and one answered badly, both about `about`. */
const talk = (id: string, about: string) => [
  { kind: "user_message", payload: { content: `how do I deploy ${about}?` } },
  answer(`run crewhaus deploy ${about}`),
  { kind: "user_feedback", payload: rating(id, 1, {}) },
  { kind: "user_message", payload: { content: `when is ${about} open?` } },
  answer(`never, ${about}`),
];
const corrected = (id: string, about: string) =>
  rating(id, 2, {
    id: `fb_web_${id.slice(-2)}`,
    source: "web",
    rating: { thumbs: "down" },
    comment: `wrong about ${about}`,
    correction: `say when ${about} opens`,
  });

/** Two ordinary conversations, and what else `more` puts there. */
function harness(more: (at: { sessions: string; feedback: string; root: string }) => void): string {
  const root = tempDir();
  const sessions = join(root, ".crewhaus", "sessions");
  const feedback = join(root, ".crewhaus", "feedback");
  for (const dir of [sessions, feedback]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(root, "crewhaus.yaml"),
    "name: helper\ntarget: cli\nagent:\n  model: m\n  instructions: be helpful\n",
  );
  for (const id of [PLAIN, TWIN]) {
    writeFileSync(join(sessions, `${id}.jsonl`), jsonl(talk(id, "the shop")));
  }
  writeFileSync(join(feedback, "web.jsonl"), jsonl([corrected(PLAIN, "the shop")]));
  more({ sessions, feedback, root });
  return root;
}

/** A conversation that used a profile and one it started, both with ratings of their own. */
const used = (at: { sessions: string; feedback: string; root: string }): void => {
  const start = { kind: "sub_agent_start", payload: { name: "h", childSessionId: CHILD } };
  writeFileSync(join(at.sessions, `${USED}.jsonl`), jsonl([...talk(USED, CANARY), start]));
  writeFileSync(join(at.sessions, `${CHILD}.jsonl`), jsonl(talk(CHILD, CANARY)));
  writeFileSync(
    join(at.feedback, "about.jsonl"),
    jsonl([corrected(USED, CANARY), corrected(CHILD, CANARY)]),
  );
  const people = join(at.root, ".crewhaus", "run", "control", "people");
  mkdirSync(people, { recursive: true });
  writeFileSync(
    join(people, "touched.jsonl"),
    jsonl([{ v: 1, at: "2026-11-20T00:00:00.000Z", session: USED }]),
  );
};

async function run(root: string, args: readonly string[]) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: root, CREWHAUS_HANGAR_ROOT: join(root, "home") },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { said: stdout + stderr, stdout, exitCode };
}

/** What a command wrote, by path, beside the logs and the feedback it was given. */
function written(root: string): string {
  return (readdirSync(root, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !/\.crewhaus[\\/](?:sessions|chats|feedback|run)[\\/]/.test(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

const DISTILL = ["distill", "--all-sessions", "-o", "out.jsonl"] as const;
const LESSONS = ["lessons", "update", "--yes"] as const;
const FAQ = ["faq", "distill", "--sessions", "all"] as const;

describe("a conversation that used a person's profile, and one it started", () => {
  for (const [verb, args, learns] of [
    ["distill", DISTILL, "the shop"],
    ["lessons", LESSONS, "the shop"],
    ["faq distill", FAQ, "the shop"],
    ["fewshot harvest", ["fewshot", "harvest", "--all-sessions"], "the shop"],
    ["intents", ["intents", "--format", "json", "-o", "intents.json"], "the shop"],
    ["eval coverage", ["eval", "coverage", "--sessions", "all", "--format", "json"], undefined],
    ["graders suggest", ["graders", "suggest"], undefined],
    [
      "dataset refresh-goldens",
      ["dataset", "refresh-goldens", "--dataset", "golden.jsonl", "--sessions", "all"],
      undefined,
    ],
  ] as const) {
    test(`gives \`${verb}\` nothing, and it says so`, async () => {
      const root = harness(used);
      const golden = { id: "s1", input: "when is the shop open?", expected_output: "at nine" };
      writeFileSync(join(root, "golden.jsonl"), jsonl([golden]));
      const { said } = await run(root, args);
      expect([verb, said]).toEqual([
        verb,
        expect.stringContaining(
          `[${verb}] left out 2 conversation(s) that used a person's profile`,
        ),
      ]);
      expect(said).not.toContain(CANARY);
      const files = written(root);
      expect(files).not.toContain(CANARY);
      if (learns !== undefined) expect(files).toContain(learns);
    }, 90_000); // one command, which a busy computer starts slowly
  }
});

/** What the verbs that learn from a harness's own record of its tools and failures go by. */
const signals = (id: string, about: string) => {
  const toolName = `Look-${about}`;
  const calls = Array.from({ length: 6 }, (_, n) => [
    { kind: "tool_use", ts: n + 1, payload: { id: `tu_${n}`, name: toolName, input: {} } },
    { kind: "permission", payload: { toolName, decision: "ask", askOutcome: "approved" } },
    {
      kind: "tool_result",
      ts: n + 1,
      payload: { toolUseId: `tu_${n}`, content: `you must look at ${about} ${id.slice(-2)}${n}` },
    },
    { kind: "tool_stats", payload: { toolName, durationMs: 1, isError: true } },
  ]);
  const failed = { class: "tool", message: `no way to ${about}`, exitCode: 1 };
  return [...calls.flat(), { kind: "run_failed", ts: 9, payload: failed }];
};

/** `used`, with those signals in every conversation, an audit record and an incident of each. */
const usedWithSignals = (at: { sessions: string; feedback: string; root: string }): void => {
  used(at);
  const about = (id: string) => (id === USED || id === CHILD ? CANARY : "the-shop");
  const audit = join(at.root, ".crewhaus", "audit");
  mkdirSync(audit, { recursive: true });
  for (const id of [PLAIN, TWIN, USED, CHILD]) {
    appendFileSync(join(at.sessions, `${id}.jsonl`), jsonl(signals(id, about(id))));
    writeFileSync(
      join(at.sessions, `${id}.events.jsonl`),
      jsonl([{ type: "eval_graded", score: 1 }]),
    );
    const payload = {
      sessionId: id,
      toolName: `Look-${about(id)}`,
      justification: `to see ${about(id)}`,
      verdict: "allow",
      reason: "fine",
      judgeModel: "rules",
    };
    appendFileSync(
      join(audit, "2026-11-20.jsonl"),
      jsonl([{ kind: "permission_justification_evaluated", payload }]),
    );
    const incident = join(at.root, ".crewhaus", "incidents", `1-${id}`);
    mkdirSync(incident, { recursive: true });
    const reason = `stopped at ${about(id)}`;
    writeFileSync(
      join(incident, "bundle.json"),
      JSON.stringify({ kind: "failure", sessionId: id, reason }),
    );
  }
};

describe("a conversation that used a person's profile, and one it started, whatever is mined", () => {
  for (const [verb, args] of [
    ["sessions export", ["sessions", "export", "--format", "trajectories"]],
    ["failures report", ["failures", "report"]],
    ["advise", ["advise"]],
    ["pii tune", ["pii", "tune", "--secret", "for a test", "--sessions", "all", "--json"]],
    ["justification calibrate", ["justification", "calibrate"]],
    ["justification preflight", ["justification", "preflight", "--goal", "look"]],
    ["security corpus", ["security", "corpus"]],
    ["tools audit", ["tools", "audit", "--sessions", "all"]],
    ["permissions suggest", ["permissions", "suggest", "--sessions", "all"]],
  ] as const) {
    test(`gives \`${verb}\` nothing`, async () => {
      const root = harness(usedWithSignals);
      const { said, exitCode } = await run(root, args);
      expect([verb, exitCode, said]).toEqual([verb, 0, expect.any(String)]);
      // One that reads no log has nothing to count.
      if (verb !== "justification preflight") {
        expect(said).toContain(`[${verb}] left out 2 conversation(s) that used a person's profile`);
      }
      const files = written(root)
        .split("\n")
        .filter((text) => !/"(?:permission_justification_evaluated|reason)"/.test(text))
        .join("\n");
      expect([verb, said.includes(CANARY), files.includes(CANARY)]).toEqual([verb, false, false]);
      // Two of them answer in numbers and digests alone.
      const inWords = verb !== "pii tune" && verb !== "security corpus";
      expect([verb, (said + files).includes("the-shop")]).toEqual([verb, inWords]);
    }, 90_000); // one command, which a busy computer starts slowly
  }
});

test("a verb that may learn from none of the conversations says so, and writes nothing", async () => {
  for (const args of [
    ["advise"],
    ["tools", "audit"],
    ["permissions", "suggest"],
    ["security", "corpus"],
    ["watchme", "intents"],
  ] as const) {
    const root = harness((at) => {
      const people = join(at.root, ".crewhaus", "run", "control", "people");
      mkdirSync(people, { recursive: true });
      writeFileSync(join(people, "touched.jsonl"), "not a row\n");
      mkdirSync(join(at.root, ".crewhaus", "advice"));
      writeFileSync(join(at.root, ".crewhaus", "advice", "suggestions.json"), "the last ones");
    });
    // The program's own caches are under this home too, and nothing a verb writes.
    const state = join(root, ".crewhaus");
    const kept = () => [readdirSync(state, { recursive: true }).sort(), written(state)];
    const before = kept();
    const { said, exitCode } = await run(root, args);
    const verb = args.join(" ");
    expect([verb, exitCode, said]).toEqual([
      verb,
      1,
      expect.stringContaining(
        `${verb}: nothing was learned, since every conversation it was asked about (2) was left out`,
      ),
    ]);
    expect(said).not.toMatch(/healthy|no session logs found|no sessions to analyze/);
    expect([verb, kept()]).toEqual([verb, before]);
  }
}, 240_000); // five commands, which a busy computer starts slowly

test("a verb asked about one conversation takes its id, and no other spelling of it", async () => {
  const root = harness((at) => {
    used(at);
    for (const id of [CHILD, PLAIN]) {
      writeFileSync(join(at.sessions, `${id}.events.jsonl`), jsonl(talk(id, CANARY)));
    }
  });
  const before = written(join(root, ".crewhaus"));
  for (const verb of [
    ["advise"],
    ["watchme", "report", "--no-model"],
    ["distill", "-o", "out.jsonl"],
  ] as const) {
    for (const id of [CHILD.toUpperCase(), `${CHILD}.events`]) {
      const { said, exitCode } = await run(root, [...verb, "--session", id]);
      expect([verb, exitCode, said]).toEqual([
        verb,
        1,
        expect.stringContaining(`invalid --session "${id}" — expected sess_<16 hex>`),
      ]);
      expect(written(join(root, ".crewhaus"))).toBe(before);
    }
  }
  const { said, exitCode } = await run(root, ["advise", "--session", CHILD]);
  expect([exitCode, said]).toEqual([1, expect.stringContaining("advise: nothing was learned")]);
}, 240_000); // seven commands, which a busy computer starts slowly

test("logs in a folder that only an older setting named say what was started too", async () => {
  const root = harness((at) => {
    used(at);
    // The parent's own log is there, and the settings name the usual folder again.
    const older = join(at.root, ".crewhaus", "chats");
    mkdirSync(older);
    renameSync(join(at.sessions, `${USED}.jsonl`), join(older, `${USED}.jsonl`));
  });
  const { said, exitCode } = await run(root, LESSONS);
  expect([exitCode, said]).toEqual([
    0,
    expect.stringContaining("[lessons] left out 1 conversation(s) that used a person's profile"),
  ]);
  expect(said + written(root)).not.toContain(CANARY);
  expect(written(root)).toContain("the shop");
}, 90_000); // one command, which a busy computer starts slowly

test("`rate` and `feedback` write down what a person says, in the log of that conversation", async () => {
  const root = harness((at) => {
    const other = join(tempDir(), "on-a-disk");
    renameSync(at.sessions, other);
    symlinkSync(other, at.sessions);
  });
  const log = join(root, ".crewhaus", "sessions", `${PLAIN}.jsonl`);
  const before = statSync(log).size;
  for (const args of [
    ["rate", "--session", PLAIN, "--thumbs", "up"],
    ["feedback", "--session", PLAIN, "--text", "clear and short"],
  ]) {
    const { said, exitCode } = await run(root, args);
    expect([args[0], exitCode, said]).toEqual([args[0], 0, expect.stringContaining("recorded ")]);
  }
  expect(readFileSync(log, "utf8").slice(before)).toContain("clear and short");
}, 90_000); // two commands, which a busy computer starts slowly

test("a call the audit log says was held back gives `dataset mine` nothing of such a conversation", async () => {
  const root = harness((at) => {
    used(at);
    const audit = join(at.root, ".crewhaus", "audit");
    mkdirSync(audit, { recursive: true });
    const held = [PLAIN, USED, CHILD].map((sessionId) => ({
      kind: "egress_decision",
      payload: { verdict: "block", sinkId: "HttpRequest", sessionId },
    }));
    writeFileSync(join(audit, "2026-11-20.jsonl"), jsonl(held));
  });
  // The newest is asked for alone, so the others are known by the audit log only.
  const later = new Date(Date.now() + 60_000);
  await utimes(join(root, ".crewhaus", "sessions", `${TWIN}.jsonl`), later, later);
  const { said } = await run(root, ["dataset", "mine", "--sessions", "1"]);
  const files = written(root);
  expect(files).toContain("when is the shop open?");
  expect(said + files.replaceAll(/"kind":"egress_decision".*/g, "")).not.toContain(CANARY);
}, 90_000); // one command, which a busy computer starts slowly

describe("only the harness's own files are read", () => {
  /** Beside its own files, three that are not. */
  const elsewhere = (at: { sessions: string; feedback: string }): void => {
    const other = tempDir();
    writeFileSync(join(other, "log.jsonl"), jsonl(talk(USED, CANARY)));
    writeFileSync(join(other, "ui.jsonl"), jsonl([corrected(PLAIN, CANARY)]));
    symlinkSync(join(other, "log.jsonl"), join(at.sessions, `${USED}.jsonl`));
    mkdirSync(join(at.sessions, `${CHILD}.jsonl`));
    symlinkSync(join(other, "ui.jsonl"), join(at.feedback, "ui.jsonl"));
  };

  for (const [verb, args] of [
    ["distill", DISTILL],
    ["lessons", LESSONS],
    ["faq distill", FAQ],
  ] as const) {
    test(`by \`${verb}\`, which counts the others`, async () => {
      const root = harness(elsewhere);
      const { said, exitCode } = await run(root, args);
      expect([verb, exitCode, said]).toEqual([
        verb,
        0,
        expect.stringContaining(`[${verb}] left out 3 file(s) that could not be read\n`),
      ]);
      expect(said + written(root)).not.toContain(CANARY);
      expect(written(root)).toContain("the shop");
    }, 90_000); // one command, which a busy computer starts slowly
  }

  test("and only its own folders", async () => {
    for (const folder of ["sessions", "feedback"] as const) {
      const root = harness((at) => {
        const other = tempDir();
        for (const id of [USED, CHILD]) {
          writeFileSync(join(other, `${id}.jsonl`), jsonl(talk(id, CANARY)));
        }
        rmSync(at[folder], { recursive: true });
        symlinkSync(other, at[folder]);
      });
      const { said } = await run(root, DISTILL);
      expect([folder, said]).toEqual([
        folder,
        expect.stringContaining("[distill] left out 1 file(s) that could not be read\n"),
      ]);
      expect(said + written(root)).not.toContain(CANARY);
    }
  }, 90_000); // two commands, which a busy computer starts slowly

  test("a verb asked about one conversation that can't be read stops, and says which", async () => {
    const root = harness(elsewhere);
    const { said, exitCode } = await run(root, ["distill", "--session", CHILD, "-o", "out.jsonl"]);
    expect(exitCode).not.toBe(0);
    expect(said).toContain(`distill: session ${CHILD} could not be read`);
  }, 90_000); // one command, which a busy computer starts slowly
});
