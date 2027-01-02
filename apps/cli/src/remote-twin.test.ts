/**
 * Every twinned verb against a remote Home with `--server` (or `CREWHAUS_SERVER`): one
 * request per command with the kept personal token, the refusals that send nothing, the
 * table that maps each twin to its request, a cancel Home carries out, and everything Home
 * sends printed with its display controls escaped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize, loadAccessSnapshot, openDeviceRequests } from "@crewhaus/access-control";
import {
  type CliTwin,
  EXIT_FOR_ERROR,
  OPERATIONS,
  PROTOCOL_HEADER,
  PROTOCOL_ID,
  attIdFromDigest,
  mintId,
  mintRunId,
  parseTwin,
  renderTwin,
} from "@crewhaus/control-contract";
import { buildPath, createClient } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { foldStates } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { OUTCOMES } from "@crewhaus/creation-engine";
import { refreshLeases } from "@crewhaus/github-app";
import {
  HOME_JOB_ENV,
  HOME_JOB_OWNER_ENV,
  qualityChangeArgv,
  runsResumeArgv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import {
  REVOKE,
  type TestHome,
  interrupting,
  seedHome,
  timeOf,
} from "../../../packages/github-app/src/test-helpers";
import { type V1Home, v1Home } from "../../../packages/hangar-server/src/__test__/v1-home";
import { fakeGitHub } from "../../../packages/service-fakes/src/index";
import { CREATION_WORDS } from "./__fixtures__/creation-answers";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { type CutProxy, type Passing, cutProxy } from "./__test__/cut-proxy";
import { runApiCommand } from "./api-cmd";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runCreateCommand } from "./create-cmd";
import { DOTENV_FILES } from "./hangar-env";
import { exitLines } from "./printable";
import { type SecretsStore, remoteStore } from "./remote-homes";
import {
  ON_HOMES_COMPUTER,
  REMOTE_UNSUPPORTED,
  SHARED_TWINS,
  matchingRows,
  remoteGuard,
  remoteSubmit,
  requestFor,
  runRemoteTwin,
  twinUsage,
} from "./remote-twin";

function memorySecrets(): SecretsStore {
  const kept = new Map<string, string>();
  return {
    get: async (name) => kept.get(name) ?? null,
    set: async (name, value) => {
      kept.set(name, value);
    },
    delete: async (name) => kept.delete(name),
  };
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A Hangar root on this computer holding one kept sign-in for `origin`. */
async function signedIn(origin: string, token: string) {
  const root = mkdtempSync(join(tmpdir(), "crewhaus-remote-twin-"));
  scratch.push(root);
  const secrets = memorySecrets();
  await remoteStore(root, secrets).write({ origin, token });
  return { hangarRoot: root, secrets, env: { CREWHAUS_HANGAR_ROOT: root } };
}

type Seen = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
};

/**
 * A remote Home as a fetch stub: every request recorded, each answered by `answer` under
 * Home's protocol header. With `{}` for the headers it is some other program that answers.
 */
function fakeHome(
  answer: (req: Seen) => Response,
  headers: Readonly<Record<string, string>> = { [PROTOCOL_HEADER]: PROTOCOL_ID },
) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: Seen = {
      method: String(init?.method ?? "GET"),
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    seen.push(req);
    const res = answer(req);
    for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
    return res;
  }) as unknown as typeof globalThis.fetch;
  return { seen, fetch };
}

/** A `fetch` that fails as Bun's does, with its code when it gives one. */
const failing = (code?: string) =>
  (async () => {
    throw Object.assign(new Error("fetch failed"), code !== undefined ? { code } : {});
  }) as unknown as typeof globalThis.fetch;

const FAKE = "https://home.example";
// A token-shaped value built from parts: never a real credential.
const TOKEN = ["chp", "_", "k".repeat(32)].join("");
const HRN = "hrn_0123456789abcdef";
const CMD = mintId("cmd");

const receiptBody = (state = "succeeded", extra: Record<string, unknown> = {}) => ({
  line: "Paused new work; the daemon confirmed",
  ...extra,
  receipt: { id: CMD, kind: "controls.pause", state, effects: [] },
});

describe("a twinned verb with --server", () => {
  test("daemon pause sends one request with the kept token and a key, and prints Home's receipt", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const out = await runRemoteTwin(["daemon", "pause", HRN, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(out?.exitCode).toBe(0);
    expect(out?.lines).toEqual(["Paused new work; the daemon confirmed", `Done (${CMD})`]);
    expect(fake.seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      `POST ${FAKE}/api/v1/harnesses/${HRN}/controls/pause`,
    ]);
    const [req] = fake.seen;
    expect(req?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(req?.headers.get("idempotency-key")).toMatch(/^cli:[0-9a-z]{26}$/);
    expect(JSON.parse(req?.body ?? "null")).toEqual({});

    const json = await runRemoteTwin(["daemon", "pause", HRN, "--server", FAKE, "--json"], {
      ...home,
      fetch: fake.fetch,
    });
    expect(json?.exitCode).toBe(0);
    expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual(receiptBody());
  });

  test("under --json a receipt Home did not carry out exits as it does in text, and still parses", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const cases = [
      [receiptBody("rejected", {}), { code: "disabled", message: "It is turned off." }, 38],
      [receiptBody("failed", {}), { code: "unavailable", message: "The daemon is gone." }, 52],
    ] as const;
    for (const [base, outcome, exit] of cases) {
      const answer = { ...base, receipt: { ...base.receipt, outcome } };
      const fake = fakeHome(() => Response.json(answer));
      const argv = ["daemon", "pause", HRN, "--server", FAKE];
      const text = await runRemoteTwin(argv, { ...home, fetch: fake.fetch });
      const json = await runRemoteTwin([...argv, "--json"], { ...home, fetch: fake.fetch });
      expect(`${outcome.code} ${text?.exitCode} ${json?.exitCode}`).toBe(
        `${outcome.code} ${exit} ${exit}`,
      );
      expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual(answer);
    }
  });

  test("what to do next and what went wrong are printed wherever Home's answer carries them", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const run = (body: unknown) =>
      runRemoteTwin(["daemon", "pause", HRN, "--server", FAKE], {
        ...home,
        fetch: fakeHome(() => Response.json(body)).fetch,
      });
    const line = "Paused new work; the daemon confirmed";
    const next = "Run crewhaus repo bind app to finish.";
    const problem = "GitHub refused a token (404).";
    const done = await run(receiptBody("succeeded", { next }));
    expect(done?.lines).toEqual([line, `Done (${CMD})`, `  ${next}`]);
    const accepted = await run(receiptBody("accepted", { next }));
    expect(accepted?.lines.slice(2)).toEqual([`  ${next}`]);
    const failed = receiptBody("failed", { problem });
    const outcome = { code: "unavailable", message: "It did not finish." };
    const not = await run({ ...failed, receipt: { ...failed.receipt, outcome } });
    expect(not?.exitCode).toBe(52);
    expect(not?.lines).toEqual([line, `Not done (${CMD})`, "  It did not finish.", `  ${problem}`]);
    // What a step left undone follows, done or not, and is said once.
    const note = "GitHub did not confirm that app's token is over.";
    const effects = [
      { kind: "lease", status: "failed", note },
      { kind: "lease", status: "failed", note: problem },
      { kind: "lease", status: "done", note: "nothing to say" },
    ];
    for (const [state, head] of [
      ["succeeded", "Done"],
      ["failed", "Not done"],
    ] as const) {
      const left = receiptBody(state, { problem, next });
      const said = await run({ ...left, receipt: { ...left.receipt, effects } });
      expect(said?.lines).toEqual([
        line,
        `${head} (${CMD})`,
        `  ${problem}`,
        `  ${note}`,
        `  ${next}`,
      ]);
    }
    // What it did, in Home's words; what stands is named by the answer, and counted without it.
    const did = "Took app out of this folder only.";
    const stands = ["Another Home still has access as app.", "And one more."];
    const counted = "1 record of GitHub access that may be this harness's still stands.";
    for (const names of [true, false]) {
      const left = receiptBody("succeeded", { did, ...(names ? { stands } : {}) });
      const kept = [{ kind: "access", status: "failed", note: counted }, effects[0]];
      const said = await run({ ...left, receipt: { ...left.receipt, effects: kept } });
      const lines = names ? stands : [counted];
      expect(said?.lines.slice(0, 3)).toEqual([line, did, `Done (${CMD})`]);
      expect(said?.lines.slice(3).sort()).toEqual([...lines, note].map((l) => `  ${l}`).sort());
    }
    // Said once when the outcome is the same sentence.
    const same = await run({
      ...failed,
      receipt: { ...failed.receipt, outcome: { code: "unavailable", message: problem } },
    });
    expect(same?.lines).toEqual([line, `Not done (${CMD})`, `  ${problem}`]);
  });

  test("a new run's id and each warning are printed, whatever became of the command", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const wi = mintId("wi");
    const [old, fresh] = [mintRunId(), mintRunId()];
    const esc = String.fromCharCode(27);
    const warnings = ["The budget is nearly spent.", `One ${esc}[31mmore.`, "Paused last week."];
    const line = "Paused last week. Started again.";
    for (const [argv, run] of [
      [["work", "start", wi], fresh],
      [["runs", "retry", old], { id: fresh, state: "running" }],
    ] as const) {
      const print = async (receipt: Record<string, unknown>, extra = {}) =>
        runRemoteTwin([...argv, "--harness", HRN, "--server", FAKE], {
          ...home,
          fetch: fakeHome(() =>
            Response.json({ line, run, warnings, ...extra, receipt: { id: CMD, ...receipt } }),
          ).fetch,
        });
      // A warning the line already says is not said again, and none reaches the terminal raw.
      const notes = [
        `  run ${fresh}`,
        "  note: The budget is nearly spent.",
        `  note: ${exitLines([`One ${esc}[31mmore.`], false)[0]}`,
      ];
      const done = await print({ state: "succeeded" }, { next: "Look at it." });
      expect(done?.exitCode).toBe(0);
      expect(done?.lines).toEqual([line, `Done (${CMD})`, ...notes, "  Look at it."]);
      expect(done?.lines.join("\n")).not.toContain(esc);
      const accepted = await print({ state: "accepted" });
      expect(accepted?.exitCode).toBe(0);
      expect(accepted?.lines.slice(2)).toEqual(notes);
      const left = "A folder it made is still there.";
      const failed = await print(
        {
          state: "failed",
          outcome: { code: "conflict", message: "Another run has it." },
          effects: [
            { kind: "x", status: "failed", note: left },
            { kind: "x", status: "failed", note: warnings[0] },
          ],
        },
        { problem: "It is held." },
      );
      expect(failed?.exitCode).toBe(53);
      expect(failed?.lines).toEqual([
        line,
        `Not done (${CMD})`,
        "  Another run has it.",
        "  It is held.",
        ...notes,
        `  ${left}`,
      ]);
    }
    // The run a command names is not told back to it.
    const cancel = await runRemoteTwin(
      ["runs", "cancel", old, "--harness", HRN, "--server", FAKE],
      {
        ...home,
        fetch: fakeHome(() =>
          Response.json({ run: { id: old }, receipt: { id: CMD, state: "succeeded" } }),
        ).fetch,
      },
    );
    expect(cancel?.lines).toEqual([`Done (${CMD})`]);
  });

  test("github connect and install print the page of a Home elsewhere, and ask it nothing", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const run = (...argv: string[]) =>
      runRemoteTwin(["github", ...argv, "--server", FAKE], { ...home, fetch: fake.fetch });
    const page = `${FAKE}/#/connections/github`;
    for (const verb of ["connect", "install"]) {
      expect(await run(verb)).toMatchObject({
        lines: [`Open Home's GitHub page: ${page}`, "If Home asks you to sign in, sign in there."],
        exitCode: 0,
      });
      const json = await run(verb, "--json");
      expect(JSON.parse((json?.lines ?? []).join("\n"))).toEqual({ url: page });
    }
    // This computer has no record of that Home's apps: the page says when it has none so named.
    const con = mintId("con");
    expect((await run("install", con))?.lines[0]).toBe(
      `Open Home's GitHub page: ${page}?app=${con}`,
    );
    expect((await run("install", "acme"))?.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(fake.seen).toEqual([]);
  });

  test("a command only Home's computer may run says so, and suggests no call that would be refused", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const con = mintId("con");
    const argv = ["github", "disconnect", con, "--confirm", "CrewHaus for acme"];
    const out = await runRemoteTwin([...argv, "--server", FAKE], { ...home, fetch: fake.fetch });
    const local = `crewhaus github disconnect ${con} --confirm ${shellWord("CrewHaus for acme")}`;
    expect(local).not.toContain("--confirm CrewHaus for");
    expect(out?.exitCode).toBe(EXIT_FOR_ERROR.unsupported);
    expect(out?.lines).toEqual([
      `${local} has no remote form: it changes Home's settings, which is done on Home's computer.`,
      `  On Home's computer: ${local}`,
    ]);
    // Without the app's name the usage is the form that runs, and offers no --server.
    const bare = await runRemoteTwin(["github", "disconnect", con, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(bare?.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(bare?.lines.slice(1)).toEqual([
      "  On Home's computer: crewhaus github disconnect <con> --confirm <appName>",
    ]);
    const sync = await runRemoteTwin(["github", "sync", "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(sync?.lines.slice(1)).toEqual(["  crewhaus github sync <con> --server <url>"]);
    expect(fake.seen).toEqual([]);
  });

  test("the guard prints and exits, and the local verb never runs", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const written: string[] = [];
    let exited: number | undefined;
    await remoteGuard(["daemon", "pause", HRN, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
      write: (stream, text) => written.push(`${stream}:${text}`),
      exit: ((code: number) => {
        exited = code;
      }) as (code: number) => never,
    });
    expect(exited).toBe(0);
    expect(written).toEqual([
      "stdout:Paused new work; the daemon confirmed\n",
      `stdout:Done (${CMD})\n`,
    ]);
  });

  test("a passed idempotency key is sent as it is; without one, each run sends a fresh key", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    for (const extra of [["--idempotency-key", "retry:pause-1"], [], []]) {
      await runRemoteTwin(["daemon", "pause", HRN, "--server", FAKE, ...extra], {
        ...home,
        fetch: fake.fetch,
      });
    }
    const keys = fake.seen.map((r) => r.headers.get("idempotency-key"));
    expect(keys[0]).toBe("retry:pause-1");
    expect(keys[1]).toMatch(/^cli:/);
    expect(keys[2]).toMatch(/^cli:/);
    expect(keys[1]).not.toBe(keys[2]);
  });

  test("a read sends no idempotency key and prints the body", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const run = mintRunId();
    const fake = fakeHome(() => Response.json({ id: run, state: "running" }));
    const out = await runRemoteTwin(["runs", "show", run, "--harness", HRN, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(out?.exitCode).toBe(0);
    expect(fake.seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${FAKE}/api/v1/runs/${run}?harness=${HRN}`,
    ]);
    expect(fake.seen[0]?.headers.get("idempotency-key")).toBeNull();
    expect(JSON.parse(out?.lines.join("\n") ?? "")).toEqual({ id: run, state: "running" });
  });

  test("daemon wake sends its lane, and a work acceptance sends the revision it was read at", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const wi = mintId("wi");
    await runRemoteTwin(["daemon", "wake", HRN, "--lane", "schedule:discovery", "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    await runRemoteTwin(
      ["work", "accept", wi, "--expect", "4", "--harness", HRN, "--server", FAKE],
      { ...home, fetch: fake.fetch },
    );
    expect(fake.seen.map((r) => `${r.method} ${r.url} ${r.body}`)).toEqual([
      `POST ${FAKE}/api/v1/harnesses/${HRN}/controls/wake {"lane":"schedule:discovery"}`,
      `POST ${FAKE}/api/v1/work/${HRN}/work/${wi}/accept {"expect":4}`,
    ]);
  });

  test("a client head carries nothing out here: the local harness's ledger stays absent", async () => {
    const local = await v1Home();
    try {
      const h = await local.harness("local-only", { target: "channel" });
      const home = await signedIn(FAKE, TOKEN);
      const fake = fakeHome(() =>
        Response.json({ receipt: { id: CMD, kind: "controls.stop", state: "succeeded" } }),
      );
      const out = await runRemoteTwin(["daemon", "stop", h.id, "--server", FAKE], {
        ...home,
        env: {
          ...home.env,
          CREWHAUS_REGISTRY_ROOT: local.t.registryRoot,
        },
        fetch: fake.fetch,
      });
      expect(out?.exitCode).toBe(0);
      expect(fake.seen.map((r) => `${r.method} ${r.url}`)).toEqual([
        `POST ${FAKE}/api/v1/harnesses/${h.id}/controls/stop`,
      ]);
      expect(existsSync(commandsLedgerOf(h.dir).dir)).toBe(false);
      expect(existsSync(join(h.dir, ".crewhaus", "run", "runfile.json"))).toBe(false);
    } finally {
      await local.t.stop();
    }
  }, 30_000); // a Home of its own
});

describe("a success that is not Home's", () => {
  const look = `, then look with crewhaus commands list --harness ${HRN} --server`;
  const WRITE = ["daemon", "stop", HRN];
  const READ = ["runs", "list", "--harness", HRN];
  const answers = {
    "a page": () =>
      new Response("<html>Sign in to the network</html>", {
        headers: { "content-type": "text/html" },
      }),
    "an empty body": () => new Response(null, { status: 200 }),
    null: () => Response.json(null),
    "another program's JSON": () => Response.json({ error: "login_required" }),
  };

  /** Both formats of one command line, each refused as not a Home's answer. */
  const refusedAs = async (
    argv: readonly string[],
    origin: string,
    extra: Parameters<typeof runRemoteTwin>[1],
    message: string,
  ) => {
    const text = await runRemoteTwin([...argv, "--server", origin], extra);
    expect(text).toEqual({ lines: [message], exitCode: 54 });
    const json = await runRemoteTwin([...argv, "--server", origin, "--json"], extra);
    expect(json?.exitCode).toBe(54);
    expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual({
      error: { code: "unsupported_protocol", message },
    });
  };

  for (const [name, answer] of Object.entries(answers)) {
    test(`${name} answered 200 exits 54, for a command that writes and for a read`, async () => {
      const home = { ...(await signedIn(FAKE, TOKEN)), fetch: fakeHome(answer, {}).fetch };
      await refusedAs(
        WRITE,
        FAKE,
        home,
        `Home at ${FAKE} answered without a receipt, so this may not have been done. Check the address${look} ${FAKE}`,
      );
      await refusedAs(
        READ,
        FAKE,
        home,
        `Home at ${FAKE} did not answer as a Home. Check the address.`,
      );
    });
  }

  test("a redirect to a sign-in page exits 54, and the page is not printed", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        paths.push(pathname);
        return pathname === "/login"
          ? new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } })
          : new Response(null, { status: 302, headers: { location: "/login" } });
      },
    });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const home = await signedIn(origin, TOKEN);
      await refusedAs(
        WRITE,
        origin,
        home,
        `Home at ${origin} answered without a receipt, so this may not have been done. Check the address${look} ${origin}`,
      );
      await refusedAs(
        READ,
        origin,
        home,
        `Home at ${origin} did not answer as a Home. Check the address.`,
      );
      expect(paths.filter((path) => path === "/login")).toHaveLength(4);
    } finally {
      await server.stop(true);
    }
  });

  test("a receipt from something that does not name Home's protocol is not Home's", async () => {
    const elsewhere = fakeHome(() => Response.json(receiptBody()), {});
    await refusedAs(
      WRITE,
      FAKE,
      { ...(await signedIn(FAKE, TOKEN)), fetch: elsewhere.fetch },
      `Home at ${FAKE} did not answer as a Home, so this may not have been done. Check the address${look} ${FAKE}`,
    );
  });

  test("a write answered with no whole receipt exits 54, and the client head hands on none", async () => {
    const home = await signedIn(FAKE, TOKEN);
    for (const body of [{}, { ok: true }, { receipt: null }, { receipt: { id: CMD } }]) {
      const fake = fakeHome(() => Response.json(body));
      const out = await runRemoteTwin([...WRITE, "--server", FAKE], { ...home, fetch: fake.fetch });
      expect([body, out?.exitCode]).toEqual([body, 54]);
      let seen: unknown;
      const client = createClient({ baseUrl: FAKE, fetch: fake.fetch, operations: OPERATIONS });
      const submit = remoteSubmit(
        client,
        (answer) => {
          seen = answer.ok && answer.body;
        },
        FAKE,
      );
      const given = await submit({
        kind: "controls.stop",
        ledger: { harness: HRN },
        via: "cli",
        body: {},
        params: { h: HRN },
      });
      expect(given).toMatchObject({ ok: false, refusal: { code: "unsupported_protocol" } });
      expect(seen).toEqual(body);
    }
  });
});

describe("what is refused before anything is sent", () => {
  test("no kept sign-in, --dir, plain http, a malformed key, and a verb with no remote form", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const run = (argv: string[], deps: Partial<typeof home> = home) =>
      runRemoteTwin(argv, { ...deps, fetch: fake.fetch });
    const empty = await signedIn("https://other.example", TOKEN);
    const none = await run(["daemon", "pause", HRN, "--server", FAKE], empty);
    expect(none?.exitCode).toBe(50);
    expect(none?.lines.join("\n")).toContain(`crewhaus login --server ${FAKE}`);
    const dir = await run(["daemon", "pause", HRN, "--dir", "/srv/x", "--server", FAKE]);
    expect(dir?.exitCode).toBe(55);
    expect(dir?.lines.join("\n")).toContain("name the harness by id");
    const http = await run(["daemon", "pause", HRN, "--server", "http://home.example"]);
    expect(http?.exitCode).toBe(55);
    expect(http?.lines.join("\n")).toContain("--allow-http");
    const key = await run(["daemon", "pause", HRN, "--server", FAKE, "--idempotency-key", "a b"]);
    expect(key?.exitCode).toBe(55);
    const logs = await run(["daemon", "logs", HRN, "--server", FAKE]);
    expect(logs?.exitCode).toBe(54);
    expect(logs?.lines).toEqual([
      `crewhaus daemon logs ${HRN} has no remote form.`,
      `  On Home's computer: crewhaus daemon logs ${HRN}`,
    ]);
    const usage = await run(["daemon", "wake", HRN, "--server", FAKE]);
    expect(usage?.exitCode).toBe(55);
    // A command that is missing a word is no command anywhere: its usage is the answer.
    expect(usage?.lines.slice(1)).toEqual([
      "  crewhaus daemon wake <harness id> --lane <lane> --server <url>",
    ]);
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    for (const [argv, op, note] of [
      [["create", "cleanup", crs], "creation.cleanup", "--yes removes what the setup made"],
      [["create", "start", "--template", "cli"], "creation.start", ""],
    ] as const) {
      const got = await run([...argv, "--server", FAKE]);
      const said = got?.lines.join("\n") ?? "";
      expect([argv, got?.exitCode]).toEqual([argv, 55]);
      expect(said).toContain(`  try: crewhaus api ${op} --server ${FAKE}`);
      expect(said).toContain(`  On Home's computer: crewhaus ${argv.join(" ")}`);
      expect(said).toContain(note);
    }
    const unsupported = await run(["work", "add", "--harness", HRN, "--server", FAKE]);
    expect(unsupported?.exitCode).toBe(54);
    expect(unsupported?.lines.join("\n")).toContain(`crewhaus api work.create --server ${FAKE}`);
    expect(fake.seen).toEqual([]);
  });

  test("a refusal names the call that does it, and no other operation", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const appr = "appr_00000000000000c1";
    const wi = mintId("wi");
    for (const [argv, ops] of [
      [["approvals", "grant", appr], ["decisions.resolve"]],
      [["approvals", "deny", appr], ["decisions.resolve"]],
      [["approvals", "grant", appr, "--dir", "/srv/x"], ["decisions.resolve"]],
      [["approvals", "rules", "--dir=/srv/x"], ["rules.list"]],
      [["work", "add", "--title", "x"], ["work.create"]],
      [["work", "edit", wi, "--expect", "1", "--harness", HRN], ["work.update"]],
    ] as const) {
      const out = await runRemoteTwin([...argv, "--server", FAKE], { ...home, fetch: fake.fetch });
      const said = out?.lines.join("\n") ?? "";
      const named = [...said.matchAll(/crewhaus api (\S+) --server (\S+)/g)];
      expect([argv, out?.exitCode]).toEqual([argv, 54]);
      expect([argv, named.map((m) => m[1])]).toEqual([argv, [...ops]]);
      expect(named.every((m) => m[2] === FAKE)).toBe(true);
    }
    expect(fake.seen).toEqual([]);
  });

  test("the command for Home's computer names what the verb there also needs", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const wi = mintId("wi");
    const psn = mintId("psn");
    for (const [argv, op, needs] of [
      [["work", "edit", wi, "--expect", "1", "--harness", HRN], "work.update", "--title <title>"],
      [["work", "add", "--harness", HRN], "work.create", "--title <title>"],
      [
        ["people", "grant", psn, "--harness", HRN],
        "people.grants.create",
        "--slot <slot> --purpose <purpose> --processing <where>",
      ],
    ] as const) {
      const out = await runRemoteTwin([...argv, "--server", FAKE], { ...home, fetch: fake.fetch });
      const local = `crewhaus ${argv.join(" ")}`;
      expect(out).toEqual({
        lines: [
          `${local} has no remote form: ${REMOTE_UNSUPPORTED[op]}.`,
          `  try: crewhaus api ${op} --server ${FAKE}`,
          `  On Home's computer: ${local} ${needs}`,
        ],
        exitCode: 54,
      });
    }
    expect(fake.seen).toEqual([]);
  });

  test("a harness that is not named by its id is told where the ids are", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json({}));
    const run = (argv: string[]) =>
      runRemoteTwin([...argv, "--server", FAKE], { ...home, ...fake });
    const where = `  A harness is named by its id (hrn_...): crewhaus harness list --server ${FAKE}`;
    const named = await run(["daemon", "pause", "my-harness"]);
    expect(named?.exitCode).toBe(55);
    expect(named?.lines.slice(1)).toEqual([
      "  crewhaus daemon pause <harness id> --server <url>",
      where,
    ]);
    // Not when an id was typed, nor for a command that names no harness.
    for (const argv of [
      ["daemon", "wake", HRN],
      ["github", "sync"],
    ]) {
      const out = await run(argv);
      expect([argv, out?.exitCode]).toEqual([argv, 55]);
      expect(out?.lines.join("\n")).not.toContain("harness list");
    }
    expect(fake.seen).toEqual([]);
  });

  describe("a setup's command that has no remote form names only what works", () => {
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    const said = async (argv: readonly string[]) => {
      const home = await signedIn(FAKE, TOKEN);
      const fake = fakeHome(() => Response.json({}));
      const out = await runRemoteTwin([...argv, "--server", FAKE], { ...home, fetch: fake.fetch });
      expect(fake.seen).toEqual([]);
      const lines = out?.lines ?? [];
      return {
        exit: out?.exitCode,
        first: lines[0],
        api: lines.flatMap((l) => /^ {2}try: crewhaus api (\S+) --server/.exec(l)?.[1] ?? []),
        here: lines.flatMap((l) => /^ {2}On Home's computer: (.*)$/.exec(l)?.[1] ?? []),
        usage: lines.filter((l) => l.endsWith("--server <url>")),
      };
    };

    for (const [argv, api, here] of [
      [["create", "start", "--template", "cli"], ["creation.start"], true],
      [["create", "cleanup", crs], ["creation.cleanup"], true],
      [
        ["create", "cleanup", crs, "--yes", "--only", "spec-file.0123456789abcdef"],
        ["creation.cleanup"],
        true,
      ],
      [["create", "agree", crs, "--check", "bun test"], ["creation.agreement.edit"], true],
      [["create", "agree", crs, "--checks-on-this-computer"], ["creation.agreement.edit"], true],
      [["create", "add", crs, "notes.md"], ["creation.sources.add", "creation.uploads.add"], true],
      [["create", "add", crs], ["creation.sources.add", "creation.uploads.add"], false],
      [["create", "model"], [], true],
      [["create", "model", "set", "openai/gpt-5"], [], true],
      [["create", "model", "--clear"], [], true],
      [["create", "agree", crs], ["creation.agreement.edit"], true],
      [["create", "agree"], ["creation.agreement.edit"], false],
      [["create", "agree", crs, "--chek", "bun test"], ["creation.agreement.edit"], false],
      [["create", "start"], [], false],
      [["create", "start", "--template"], [], false],
      [["create", "start", "--template", "cli", "--outcome", "code.review"], [], false],
      [["create", "cleanup"], [], false],
      [["create", "cleanup", "nonsense"], [], false],
      [["create", "generate"], [], false],
      [["create", "answer", crs, "repo"], [], false],
    ] as const) {
      test(`${argv.join(" ").replace(crs, "<session>")}`, async () => {
        const got = await said(argv);
        expect([...got.api].sort()).toEqual([...api].sort());
        const typed = ["crewhaus", ...argv].map((word) => shellWord(word)).join(" ");
        expect(got.here).toEqual(here ? [typed] : []);
        // A usage it names is one that runs there, and one with nowhere else to go has one.
        for (const line of got.usage) expect(line).not.toContain("create agree");
        if (api.length === 0 && !here) expect(got.usage.length).toBeGreaterThan(0);
        expect(got.exit).toBe(got.usage.length > 0 ? 55 : 54);
      });
    }

    test("a line the local verb does not take is answered with what it takes, and never repeated", async () => {
      const home = await signedIn(FAKE, TOKEN);
      for (const [argv, usage] of [
        [["model", "bogus", "x"], "create model [set <provider>/<model>"],
        [["model", "openai/gpt-5"], "create model [set <provider>/<model>"],
        [["model", "set"], "create model [set <provider>/<model>"],
        [["model", "set", "openai"], "create model [set <provider>/<model>"],
        [["model", "set", "openai/gpt-5", "--clear"], "create model [set <provider>/<model>"],
        [["model", "set", "openai/gpt-5", "--key-variable", "CREWHAUS_X"], "create model [set"],
        [["add", crs], "create add <session> <owner/name"],
        [["agree"], "create agree <session> [--preset"],
      ] as const) {
        const out = await runRemoteTwin(["create", ...argv, "--server", FAKE], home);
        const lines = out?.lines ?? [];
        expect([argv, lines.filter((l) => l.includes("On Home's computer: "))]).toEqual([argv, []]);
        const at = lines.indexOf("  Its usage on Home's computer:");
        expect([argv, at > 0]).toEqual([argv, true]);
        expect(lines[at + 1]).toStartWith(`    crewhaus ${usage}`);
        expect(lines.filter((l) => l.startsWith("    crewhaus create "))).toHaveLength(1);
        // The local verb refuses the same line.
        const local = await runCreateCommand(["create", ...argv].slice(1), {
          env: { CREWHAUS_HANGAR_ROOT: join(tmpdir(), "crewhaus-no-such-home") },
        }).catch(() => ({ exitCode: 1 }));
        expect([argv, local.exitCode === 0]).toEqual([argv, false]);
      }
    });

    test("a mistyped verb is not said to run on Home's computer", async () => {
      expect((await said(["create", "generat", crs])).here).toEqual([]);
    });

    test("--dir is said to name a folder here, with the call that names one there", async () => {
      const home = await signedIn(FAKE, TOKEN);
      for (const [argv, api] of [
        [["generate", crs, "--dir", "/srv/x"], ["creation.generate"]],
        [["start", "--outcome", "code.review", "--dir=/srv/x"], []],
        [["cleanup", crs, "--dir", "/srv/x"], []],
        [["resume", crs, "--dir", "/srv/x"], []],
        [["list", "--dir", "/srv/x"], []],
      ] as const) {
        const got = await said(["create", ...argv]);
        expect([got.exit, got.first]).toEqual([55, "--dir names a folder on this computer."]);
        expect([argv, got.api]).toEqual([argv, [...api]]);
        expect(got.here).toEqual([]);
        if (api.length > 0) continue;
        const out = await runRemoteTwin(["create", ...argv, "--server", FAKE], home);
        expect(out?.lines.slice(1)).toEqual([
          "  Leave it out: only create generate makes a folder.",
        ]);
      }
      const out = await runRemoteTwin(
        ["create", "generate", crs, "--dir", "/srv/x", "--server", FAKE],
        home,
      );
      expect(out?.lines[1]).toContain("Leave it out and Home picks the folder");
    });
  });

  test("no usage names a command that is itself refused", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const pairs = new Set(
      OPERATIONS.flatMap((row) =>
        Object.hasOwn(REMOTE_UNSUPPORTED, row.id) && row.cliTwin !== null
          ? [`${row.cliTwin.argv[0]} ${row.cliTwin.argv[1]}`]
          : [],
      ),
    );
    expect(pairs.size).toBeGreaterThan(20);
    for (const pair of pairs) {
      const out = await runRemoteTwin([...pair.split(" "), "--nothing", "--server", FAKE], home);
      const lines = out?.lines.join("\n") ?? "";
      for (const row of OPERATIONS) {
        if (row.cliTwin === null || !Object.hasOwn(REMOTE_UNSUPPORTED, row.id)) continue;
        const usage = twinUsage(row.cliTwin as Parameters<typeof twinUsage>[0]);
        expect(lines).not.toContain(`  ${usage} --server <url>`);
      }
    }
  });

  test("plain http with --allow-http, and loopback without it, are sent", async () => {
    for (const [origin, extra] of [
      ["http://home.example", ["--allow-http"]],
      ["http://127.0.0.1:4200", []],
    ] as const) {
      const home = await signedIn(origin, TOKEN);
      const fake = fakeHome(() => Response.json(receiptBody()));
      const out = await runRemoteTwin(["daemon", "pause", HRN, "--server", origin, ...extra], {
        ...home,
        fetch: fake.fetch,
      });
      expect(`${origin} ${out?.exitCode} ${fake.seen.length}`).toBe(`${origin} 0 1`);
    }
  });

  test("with CREWHAUS_SERVER only, twinned verbs go remote with a note, and nothing else does", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const env = { ...home.env, CREWHAUS_SERVER: FAKE };
    const pause = await runRemoteTwin(["daemon", "pause", HRN], {
      ...home,
      env,
      fetch: fake.fetch,
    });
    expect(pause?.note).toBe(`using Home at ${FAKE} (CREWHAUS_SERVER)`);
    expect(pause?.exitCode).toBe(0);
    expect(fake.seen).toHaveLength(1);
    for (const argv of [["compile", "x.yaml"], ["hangar"], ["hangar", "open"], ["login"]]) {
      expect(await runRemoteTwin(argv, { ...home, env, fetch: fake.fetch })).toBeUndefined();
    }
    expect(fake.seen).toHaveLength(1);
    const status = await runRemoteTwin(["hangar", "status"], { ...home, env, fetch: fake.fetch });
    expect(status?.exitCode).toBe(0);
    expect(fake.seen.map((r) => r.url).at(-1)).toBe(`${FAKE}/api/v1/home/status`);
    // An explicit --server wins over the environment, and says nothing about it.
    const other = await signedIn("https://other.example", TOKEN);
    const explicit = await runRemoteTwin(
      ["daemon", "pause", HRN, "--server", "https://other.example"],
      { ...other, env: { ...other.env, CREWHAUS_SERVER: FAKE }, fetch: fake.fetch },
    );
    expect(explicit?.note).toBeUndefined();
    expect(fake.seen.at(-1)?.url).toStartWith("https://other.example/");
  });

  test("a folder's dotenv file never names the Home: exit 55 naming the file, and nothing is sent", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-remote-dotenv-"));
    scratch.push(dir);
    const deps = { ...home, cwd: dir, fetch: fake.fetch };
    const commands = [
      ["daemon", "pause", HRN],
      ["runs", "show", mintRunId(), "--harness", HRN],
    ];
    for (const file of DOTENV_FILES) {
      for (const line of [`CREWHAUS_SERVER=${FAKE}`, `export CREWHAUS_SERVER=${FAKE}`]) {
        writeFileSync(join(dir, file), `# local\n${line}\n`);
        // The value the file holds, and another the shell exports: the rule is about the file.
        for (const value of [FAKE, "https://other.example"]) {
          for (const argv of commands) {
            const out = await runRemoteTwin(argv, {
              ...deps,
              env: { ...home.env, CREWHAUS_SERVER: value },
            });
            expect(out).toEqual({
              lines: [
                `CREWHAUS_SERVER is set in ./${file}. A file in this folder never names a remote Home: remove it from ./${file} and run \`export CREWHAUS_SERVER=<url>\`, or pass --server <url>.`,
              ],
              exitCode: 55,
            });
          }
        }
        rmSync(join(dir, file));
      }
    }
    expect(fake.seen).toEqual([]);

    // The line gone and the name exported: sent, and it says which Home.
    const env = { ...home.env, CREWHAUS_SERVER: FAKE };
    for (const argv of commands) {
      const sent = await runRemoteTwin(argv, { ...deps, env });
      expect(sent).toMatchObject({ exitCode: 0, note: `using Home at ${FAKE} (CREWHAUS_SERVER)` });
    }
    expect(fake.seen).toHaveLength(2);
    // An explicit --server is sent in both folders.
    for (const text of ["", `CREWHAUS_SERVER=${FAKE}\n`]) {
      writeFileSync(join(dir, ".env"), text);
      for (const argv of commands) {
        const sent = await runRemoteTwin([...argv, "--server", FAKE], { ...deps, env });
        expect(sent?.exitCode).toBe(0);
        expect(sent?.note).toBeUndefined();
      }
    }
    expect(fake.seen).toHaveLength(6);
    // In the refused folder: an empty name, a command that is no twin and a Home job run here.
    for (const [argv, more] of [
      [commands[0], { CREWHAUS_SERVER: "" }],
      [["compile", "x.yaml"], {}],
      [["hangar", "open"], {}],
      [commands[0], { [HOME_JOB_ENV]: "1" }],
    ] as const) {
      expect(
        await runRemoteTwin(argv as string[], { ...deps, env: { ...env, ...more } }),
      ).toBeUndefined();
    }
    expect(fake.seen).toHaveLength(6);
  });

  test("the crewhaus command itself refuses a Home its folder's .env names, and sends nothing", async () => {
    let requests = 0;
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requests++;
        return Response.json({});
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-remote-entry-"));
    scratch.push(dir);
    try {
      writeFileSync(join(dir, ".env"), `CREWHAUS_SERVER=http://127.0.0.1:${listener.port}\n`);
      const proc = Bun.spawn(
        [process.execPath, join(import.meta.dir, "index.ts"), "daemon", "stop", HRN],
        {
          cwd: dir,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: dir,
            CREWHAUS_HANGAR_ROOT: join(dir, "home"),
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toContain("CREWHAUS_SERVER is set in ./.env.");
      expect(exitCode).toBe(55);
      expect(requests).toBe(0);
    } finally {
      await listener.stop(true);
    }
    // The real entry point in a child; CI starts one far slower than a laptop.
  }, 30_000);

  test("the crewhaus command itself sends a verb with --server nowhere else: refused, and nothing is done here", async () => {
    const local = await v1Home();
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-remote-server-"));
    scratch.push(dir);
    try {
      const h = await local.harness("stays-as-it-is", { target: "channel" });
      // Refused before a sign-in is read, so the child asks no keychain.
      const proc = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "index.ts"),
          ...["daemon", "stop", h.id, "--server", "http://home.example"],
        ],
        {
          cwd: dir,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: dir,
            CREWHAUS_HANGAR_ROOT: join(dir, "home"),
            CREWHAUS_REGISTRY_ROOT: local.t.registryRoot,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toContain("http://home.example is not encrypted");
      expect([exitCode, stdout]).toEqual([55, ""]);
      expect(existsSync(commandsLedgerOf(h.dir).dir)).toBe(false);
    } finally {
      await local.t.stop();
    }
    // A Home of its own, and the real entry point in a child.
  }, 30_000);

  test("a command Home runs as a job stays on this computer, whatever CREWHAUS_SERVER names", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const hex = "0123456789abcdef";
    const chg = mintId("chg");
    const rev = `sha256:${"a".repeat(64)}`;
    const jobs = [
      runsResumeArgv(`grun_${hex}`, `ckpt_${hex}`, "approve"),
      qualityChangeArgv({ verb: "check", chg }),
      qualityChangeArgv({ verb: "rollback", chg, expect: rev }),
      ["deploy", "activate", mintId("dep"), "--environment", "production"],
    ];
    const env = { ...home.env, CREWHAUS_SERVER: FAKE };
    for (const argv of jobs) {
      // The same command line outside a job is one the remote twin answers.
      expect(await runRemoteTwin(argv, { ...home, env, fetch: fake.fetch })).toBeDefined();
      const inJob = { ...env, [HOME_JOB_ENV]: "1", [HOME_JOB_OWNER_ENV]: "" };
      expect(await runRemoteTwin(argv, { ...home, env: inJob, fetch: fake.fetch })).toBeUndefined();
      const owner = { ...env, [HOME_JOB_ENV]: "1", [HOME_JOB_OWNER_ENV]: "1" };
      expect(await runRemoteTwin(argv, { ...home, env: owner, fetch: fake.fetch })).toBeUndefined();
    }
    // `crewhaus api` as well: in a job it asks this computer's Home, and none is set up here.
    const far = fakeHome((req) =>
      Response.json(
        req.url === `${FAKE}/api/v1`
          ? { protocol: PROTOCOL_ID, signIn: { methods: ["device"] }, operations: OPERATIONS }
          : {},
      ),
    );
    const api = ["home.status"];
    const inJob = { ...env, [HOME_JOB_ENV]: "1" };
    const here = await runApiCommand(api, { ...home, env: inJob, fetch: far.fetch });
    expect(here.exitCode).toBe(52);
    expect(here.lines.join("\n")).toContain("on this computer. Start it with `crewhaus hangar`");
    expect(far.seen).toEqual([]);
    // An explicit --server is sent, from a job too.
    const named = await runApiCommand([...api, "--server", FAKE], {
      ...home,
      env: inJob,
      fetch: far.fetch,
    });
    expect(named.exitCode).toBe(0);
    expect(far.seen.map((r) => r.url).at(-1)).toBe(`${FAKE}/api/v1/home/status`);
    const show = ["runs", "show", mintRunId(), "--harness", HRN, "--server", FAKE];
    const twin = await runRemoteTwin(show, {
      ...home,
      env: inJob,
      fetch: far.fetch,
    });
    expect(twin?.exitCode).toBe(0);
    expect(far.seen.at(-1)?.url).toContain("/api/v1/runs/");
  });

  test("a write an agent's tool started is refused before anything is sent; a read is not", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome(() => Response.json(receiptBody()));
    const wi = mintId("wi");
    const accept = ["work", "accept", wi, "--expect", "4", "--harness", HRN];
    const agent = { ...home.env, [AGENT_TOOL_ENV]: "Bash" };
    const explicit = await runRemoteTwin([...accept, "--server", FAKE], {
      ...home,
      env: agent,
      fetch: fake.fetch,
    });
    expect(explicit?.exitCode).toBe(51);
    expect(explicit?.lines).toEqual([
      `crewhaus ${accept.join(" ")}: this command was started by an agent's tool; a person does this`,
    ]);
    const fromEnv = await runRemoteTwin(accept, {
      ...home,
      env: { ...agent, CREWHAUS_SERVER: FAKE },
      fetch: fake.fetch,
    });
    expect(fromEnv?.exitCode).toBe(51);
    // A job Home runs for someone it did not decide is the owner is refused the same way.
    const job = await runRemoteTwin([...accept, "--server", FAKE], {
      ...home,
      env: { ...home.env, [HOME_JOB_ENV]: "1", [HOME_JOB_OWNER_ENV]: "" },
      fetch: fake.fetch,
    });
    expect(job?.exitCode).toBe(51);
    expect(fake.seen).toEqual([]);

    const run = mintRunId();
    const read = await runRemoteTwin(["runs", "show", run, "--harness", HRN, "--server", FAKE], {
      ...home,
      env: agent,
      fetch: fake.fetch,
    });
    expect(read?.exitCode).toBe(0);
    expect(fake.seen).toHaveLength(1);
    // Without the marker the same write is sent.
    const person = await runRemoteTwin([...accept, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(person?.exitCode).toBe(0);
    expect(fake.seen).toHaveLength(2);
  });

  test("crewhaus api refuses a write an agent's tool started, on either way to Home", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const fake = fakeHome((req) =>
      req.url === `${FAKE}/api/v1`
        ? Response.json({
            protocol: PROTOCOL_ID,
            signIn: { methods: ["device"] },
            operations: OPERATIONS,
          })
        : Response.json(receiptBody()),
    );
    const agent = { ...home.env, [AGENT_TOOL_ENV]: "Bash" };
    const pause = ["controls.pause", "--param", `h=${HRN}`];
    const remote = await runApiCommand([...pause, "--server", FAKE], {
      ...home,
      env: agent,
      fetch: fake.fetch,
    });
    expect(remote.exitCode).toBe(51);
    expect(remote.lines.join("\n")).toContain("started by an agent's tool");
    // On this computer it is refused before Home's own key is looked for.
    const local = await runApiCommand(pause, { ...home, env: agent, fetch: fake.fetch });
    expect(local.exitCode).toBe(51);
    expect(fake.seen).toEqual([]);
    const read = await runApiCommand(["home.status", "--server", FAKE], {
      ...home,
      env: agent,
      fetch: fake.fetch,
    });
    expect(read.exitCode).toBe(0);
    const person = await runApiCommand([...pause, "--server", FAKE], {
      ...home,
      fetch: fake.fetch,
    });
    expect(person.exitCode).toBe(0);
    expect(fake.seen.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("a Home that cannot be reached is named, with the command for Home's computer", async () => {
    const home = await signedIn(FAKE, TOKEN);
    const list = ["work", "list", "--harness", HRN];
    for (const argv of [["daemon", "pause", HRN], list]) {
      const gone = { ...home, fetch: failing("ConnectionRefused") };
      const message = `Home at ${FAKE} could not be reached.`;
      const out = await runRemoteTwin([...argv, "--server", FAKE], gone);
      expect(out?.exitCode).toBe(52);
      expect(out?.lines).toEqual([message, `  On Home's computer: crewhaus ${argv.join(" ")}`]);
      // Nothing was sent, so there is no key to send again.
      const json = await runRemoteTwin([...argv, "--server", FAKE, "--json"], gone);
      expect(json?.exitCode).toBe(52);
      expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual({
        error: { code: "unavailable", message, retryable: true },
      });
    }
    // A command a printed line cannot hold as it is, is not printed for Home's computer either.
    const answer = ["create", "answer", "crs_01m9d71tf97bs89yc8be9e9zsg", "goal", "a\u200db"];
    const unprinted = await runRemoteTwin([...answer, "--server", FAKE], {
      ...home,
      fetch: failing("ConnectionRefused"),
    });
    expect(unprinted?.lines).toEqual([
      `Home at ${FAKE} could not be reached.`,
      "  On Home's computer: the same command, without the flags for a Home elsewhere",
    ]);
    // A read that got no answer changed nothing either.
    const unsure = { ...home, fetch: failing() };
    const message = `Home at ${FAKE} did not answer, or its answer broke off.`;
    const read = await runRemoteTwin([...list, "--server", FAKE], unsure);
    expect(read).toEqual({
      lines: [message, `  On Home's computer: crewhaus ${list.join(" ")}`],
      exitCode: 52,
    });
    const json = await runRemoteTwin([...list, "--server", FAKE, "--json"], unsure);
    expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual({
      error: { code: "unavailable", message, retryable: true },
    });
  });

  test("a change whose answer does not come may have been done: where to look, and the line that repeats it", async () => {
    const LAN = "http://192.168.1.20:4200";
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    const pause = ["daemon", "pause", HRN];
    const answer = ["create", "answer", crs, "goal", "two words"];
    // One picture, made of two with an invisible character between them.
    const joined = ["create", "answer", crs, "goal", "by \u{1f469}\u200d\u{1f4bb} now"];
    const same = "  To send it again without doing it twice: run the same command with";
    const undone = (at: string) =>
      `Home at ${at} did not answer, or its answer broke off, so this may have been done.`;
    const look = (at: string) =>
      `  Look with crewhaus commands list --harness ${HRN} --server ${at}`;
    const again = "  To send it again without doing it twice: crewhaus";
    const KEY = "--idempotency-key cli:fresh";
    for (const { at = FAKE, argv, env = {}, lines } of [
      {
        argv: [...pause, "--server", FAKE],
        lines: [undone(FAKE), look(FAKE), `${again} daemon pause ${HRN} --server ${FAKE} ${KEY}`],
      },
      {
        // The key that was given, not one of its own.
        argv: [...pause, "--server", FAKE, "--idempotency-key", "retry:1"],
        lines: [
          undone(FAKE),
          look(FAKE),
          `${again} daemon pause ${HRN} --server ${FAKE} --idempotency-key retry:1`,
        ],
      },
      {
        // The address comes from the shell, and the line names it all the same.
        argv: pause,
        env: { CREWHAUS_SERVER: FAKE },
        lines: [undone(FAKE), look(FAKE), `${again} daemon pause ${HRN} --server ${FAKE} ${KEY}`],
      },
      {
        at: LAN,
        argv: [...pause, "--server", LAN, "--allow-http"],
        lines: [
          undone(LAN),
          `${look(LAN)} --allow-http`,
          `${again} daemon pause ${HRN} --server ${LAN} --allow-http ${KEY}`,
        ],
      },
      {
        // In Home's own history, which a harness's list does not show.
        argv: [...answer, "--server", FAKE],
        lines: [
          undone(FAKE),
          `${again} create answer ${crs} goal ${shellWord("two words")} --server ${FAKE} ${KEY}`,
        ],
      },
      {
        // An answer a printed line cannot hold as it is: what to add to the same command.
        argv: [...joined, "--server", FAKE],
        lines: [undone(FAKE), `${same} ${KEY}`],
      },
      {
        argv: joined,
        env: { CREWHAUS_SERVER: FAKE },
        lines: [undone(FAKE), `${same} --server ${FAKE} ${KEY}`],
      },
    ] as {
      at?: string;
      argv: string[];
      env?: Record<string, string>;
      lines: string[];
    }[]) {
      const home = await signedIn(at, TOKEN);
      const deps = {
        ...home,
        env: { ...home.env, ...env },
        fetch: failing("ECONNRESET"),
        mintKey: () => "fresh",
      };
      const out = await runRemoteTwin(argv, deps);
      expect([argv, out?.exitCode, out?.lines] as unknown).toEqual([argv, 52, lines]);
      const json = await runRemoteTwin([...argv, "--json"], deps);
      expect(json?.exitCode).toBe(52);
      expect(JSON.parse(json?.lines.join("\n") ?? "")).toEqual({
        error: { code: "unavailable", message: lines.join("\n"), retryable: false },
        idempotencyKey: argv.includes("retry:1") ? "retry:1" : "cli:fresh",
      });
    }
  });
});

describe("every twin maps to exactly one request", () => {
  const ATT = attIdFromDigest(new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256));
  const BASE = {
    hrn: HRN,
    appr: "appr_0123456789abcdef",
    dir: "/srv/poly",
    dep: "dep_01m76e6f05hp514w9j4v3qymka",
    from: "dep_01m76e6f05hp514w9j4v3qymkb",
    psn: mintId("psn"),
    pcl: mintId("pcl"),
    kind: "personal",
    area: "communication",
    rule: mintId("rule"),
    chg: mintId("chg"),
    rev: `sha256:${"ab".repeat(32)}`,
    dataset: "support-cases",
    evalRun: "run_0123456789abcdef",
    criterion: "dates-local",
    grt: mintId("grt"),
    pgr: mintId("pgr"),
    inv: mintId("inv"),
    crd: mintId("crd"),
    lnk: mintId("lnk"),
    cmd: mintId("cmd"),
    run: mintRunId(),
    revocationTarget: mintId("prn"),
    plugin: "notes-pane",
    att: ATT,
    prn: mintId("prn"),
    grun: "grun_0123456789abcdef",
    ckpt: "ckpt_0123456789abcdef",
    specName: "support-bot",
    env: "prod",
    version: "v1.2.0",
    wi: mintId("wi"),
    belowWi: mintId("wi"),
    workSource: "continuity-goal:goal-0001",
    con: mintId("con"),
    appName: "CrewHaus for acme",
    src: mintId("src"),
    binding: "app",
    repoSlug: "acme/widgets",
    week: "2026-W48",
    sess: "sess_00000000000000a1",
    crs: mintId("crs"),
    csrc: mintId("csrc"),
    rh: mintId("rh"),
    draft: "20261201T090000Z-0a1b2c3d",
    item: "wiki~support~-~billing-faq",
    fact: "mem_0123456789abcdef",
    lesson: "l0123456789abcdef",
    stamp: "2026-11-07T10-20-30",
  };
  const SAMPLES = [
    {
      ...BASE,
      choice: "grant",
      verdict: "keep",
      supersedeReason: "decided-in-error",
      changeReason: "not-worth-it",
      fraction: "0.2",
      until: "2026-12-01T09:00:00Z",
      deferReason: "scheduled",
      delegationAction: "merge",
      attChoice: "grant",
      dismissReason: "known",
      graphDecision: "approve",
      scope: "read",
      declineReason: "not-now",
      correctionScope: "item",
      usd: "50",
      budgetReason: "planned-work",
      action: "tool:0000000000000104",
      call: "2",
      lane: "heartbeat",
      wiRev: "4",
      sink: "in-app",
      outcome: "maintain-project",
      question: "cadence",
      answer: "weekly",
      folderName: "steward",
      preset: "prepare",
    },
    {
      ...BASE,
      choice: "deny",
      verdict: "reopen",
      supersedeReason: "policy-changed",
      changeReason: "other",
      fraction: ".5",
      until: "2026-12-01T09:00:00+01:00",
      deferReason: "other",
      delegationAction: "rollout",
      attChoice: "wait-for-renewal",
      dismissReason: "not-a-problem",
      graphDecision: "reject",
      scope: "propose",
      declineReason: "needs-evidence",
      correctionScope: "all",
      usd: "12.5",
      budgetReason: "other",
      action: "answer:00000000000001ff",
      call: "all",
      lane: "schedule:discovery",
      wiRev: "12",
      sink: "email",
      outcome: "something-else",
      question: "reads-strangers",
      answer: "yes",
      folderName: "My harness",
      preset: "observe",
    },
  ];

  test("each twin matches one row, and its request parses, or the row says why it has no remote form", () => {
    const failing = new Set<string>();
    let mapped = 0;
    for (const row of OPERATIONS) {
      if (row.cliTwin === null) continue;
      for (const sample of SAMPLES) {
        const rendered = renderTwin(row.cliTwin as CliTwin, sample);
        if (!("argv" in rendered)) throw new Error(`${row.id}: ${JSON.stringify(rendered)}`);
        const rows = matchingRows(rendered.argv).map((r) => r.id);
        expect(`${row.id}: ${rows.join(",")}`).toBe(`${row.id}: ${SHARED_TWINS[row.id] ?? row.id}`);
        if (Object.hasOwn(SHARED_TWINS, row.id)) continue;
        const parsed = parseTwin(row.cliTwin as CliTwin, rendered.argv);
        if (parsed === null) throw new Error(`${row.id}: its own twin does not parse`);
        const request = requestFor(row, parsed.params);
        if ("problem" in request) {
          failing.add(row.id);
          continue;
        }
        const schema = SCHEMAS[row.request];
        const input =
          row.method === "GET"
            ? row.request === "noBody"
              ? undefined
              : request.query
            : request.body;
        const built = buildPath(row.path, request.params);
        if (schema?.safeParse(input).success !== true || built === undefined) {
          failing.add(row.id);
          continue;
        }
        mapped++;
      }
    }
    // The others are the rows a personal token never carries the permission for.
    const atHome = OPERATIONS.filter(
      (row) =>
        row.cliTwin !== null &&
        !Object.hasOwn(SHARED_TWINS, row.id) &&
        Object.hasOwn(ON_HOMES_COMPUTER, row.permission),
    ).map((row) => row.id);
    for (const id of atHome) {
      expect(Object.values(ON_HOMES_COMPUTER)).toContain(REMOTE_UNSUPPORTED[id] ?? `${id}: none`);
    }
    // Its body parses, and Home refuses an edit that names no field to change.
    const ALWAYS_REFUSED = ["work.update"];
    for (const id of ALWAYS_REFUSED) expect([id, failing.has(id)]).toEqual([id, false]);
    expect(Object.keys(REMOTE_UNSUPPORTED).sort()).toEqual(
      [...new Set([...failing, ...atHome, ...ALWAYS_REFUSED])].sort(),
    );
    expect(Object.keys(REMOTE_UNSUPPORTED)).toHaveLength(69);
    expect(mapped).toBeGreaterThanOrEqual(2 * 80);
  });

  test("cleaning a session up deletes, as --yes says", () => {
    const cleanup = OPERATIONS.find((row) => row.id === "creation.cleanup");
    if (cleanup === undefined) throw new Error("no creation.cleanup");
    for (const [given, sent] of [
      [{}, {}],
      [{ folderName: "steward" }, { confirmName: "steward" }],
    ]) {
      const request = requestFor(cleanup, { crs: BASE.crs, ...given });
      expect("problem" in request ? request.problem : request.body).toEqual({
        dryRun: false,
        ...sent,
      });
    }
    const words = ["create", "cleanup", BASE.crs, "--yes"];
    for (const line of [words, [...words, "--confirm-name", "steward"]]) {
      expect(matchingRows(line).map((row) => row.id)).toEqual(["creation.cleanup"]);
    }
    // Without --yes it only lists, and a path is no name.
    expect(matchingRows(words.slice(0, 3))).toEqual([]);
    expect(matchingRows([...words, "--confirm-name", "a/b"])).toEqual([]);
  });

  test("an acceptance's revision is the one given, as a number", () => {
    const accept = OPERATIONS.find((row) => row.id === "work.accept");
    if (accept === undefined) throw new Error("no work.accept");
    const request = requestFor(accept, { hrn: HRN, wi: BASE.wi, wiRev: "12" });
    expect("problem" in request ? request.problem : request.body).toEqual({ expect: 12 });
  });

  test("disconnecting GitHub sends the app's name as the typed confirmation", () => {
    const disconnect = OPERATIONS.find((row) => row.id === "github.disconnect");
    if (disconnect === undefined) throw new Error("no github.disconnect");
    const request = requestFor(disconnect, { con: BASE.con, appName: BASE.appName });
    expect(request).toEqual({
      params: { con: BASE.con },
      query: {},
      body: { confirmName: "CrewHaus for acme" },
    });
  });
});

describe("ending a harness's GitHub access from another computer", () => {
  test("an unbind whose token GitHub did not confirm over says so, and until when", async () => {
    const fake = fakeGitHub();
    const server = { web: fake.url, api: fake.url };
    const { ports } = interrupting({ ports: {} } as TestHome, {
      match: REVOKE,
      answer: () => new Response(null, { status: 503 }),
    }).home;
    const there = await v1Home({
      github: { ports: { ...ports, allowLoopback: true, serverFor: () => server } },
    });
    try {
      const h = await there.harness("through-an-app");
      const seeded = await seedHome(fake, {
        at: { hangarRoot: there.t.hangarRoot, harnessDir: h.dir, harness: h.id },
      });
      await refreshLeases({ ...seeded, harnesses: [h] });
      const origin = new URL(there.t.server.url).origin;
      const operator = await there.member("Opal", "maintainer");
      const out = await runRemoteTwin(
        ["repo", "unbind", "app", "--harness", h.id, "--server", origin],
        await signedIn(origin, operator.secret),
      );
      expect(out?.exitCode).toBe(0);
      expect(out?.lines.find((l) => l.startsWith("Done ("))).toBeDefined();
      expect(out?.lines).toContain(
        `  GitHub did not confirm that app's token is over. It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
      );
      expect(fake.revokedTokens()).toEqual([]);
    } finally {
      await there.t.stop();
      await fake.stop();
    }
  }, 60_000); // A whole Home boots, and a loopback GitHub is asked.
});

describe("against a test Home", () => {
  let home: V1Home;
  let origin: string;
  beforeAll(async () => {
    home = await v1Home({
      apiRunLimits: { perHome: Number.MAX_SAFE_INTEGER, perHarness: Number.MAX_SAFE_INTEGER },
    });
    origin = new URL(home.t.server.url).origin;
  }, 60_000);
  afterAll(async () => {
    await home?.t.stop();
  });

  test("a personal token is refused each permission listed as only for Home's computer, whatever its member holds", async () => {
    // The owner, who holds everything, with a personal token of their own.
    const devices = openDeviceRequests(home.t.hangarRoot);
    const start = await devices.start({ requestedFrom: { via: "home" } });
    if (!start.ok) throw new Error(start.reason);
    await devices.decide({ caller: home.owner, code: start.userCode, choice: "allow" });
    const polled = await devices.poll(start.pollRef);
    if (!polled.ok || polled.state !== "allowed") throw new Error("no personal token");
    const credential = polled.token.id;
    const read = loadAccessSnapshot(home.t.hangarRoot);
    if (read.state !== "present") throw new Error(read.state);
    const may = (permission: string, how: { readonly credential?: string } = {}) =>
      authorize(
        read.snapshot,
        { principal: home.owner, ...how },
        permission,
        { scope: "home" },
        { now: Date.now() },
      ).allow;
    for (const permission of Object.keys(ON_HOMES_COMPUTER)) {
      const answers = `${permission} ${may(permission)} ${may(permission, { credential })}`;
      expect(answers).toBe(`${permission} true false`);
    }
    expect(may("home.registry.manage", { credential })).toBe(true);
  });

  test("a viewer's daemon pause is refused 51 with Home's words", async () => {
    const h = await home.harness("viewer-pause", { target: "channel" });
    const viewer = await home.member("Viv", "viewer");
    const local = await signedIn(origin, viewer.secret);
    const out = await runRemoteTwin(["daemon", "pause", h.id, "--server", origin], local);
    expect(out?.exitCode).toBe(51);
    expect(out?.lines.join("\n").length).toBeGreaterThan(0);
  });

  /** How many commands of this kind the harness's own history holds. */
  const receiptsOf = (dir: string, kind: string): number => {
    const fold = foldStates(commandsLedgerOf(dir));
    if (!fold.ok) throw new Error("the history cannot be read");
    return [...fold.objects.values()].filter(
      ({ record }) => (record as { readonly kind?: unknown }).kind === kind,
    ).length;
  };
  /** The words of the line that sends a command again, without `crewhaus`. */
  const repeated = (lines: readonly string[] | undefined): string[] => {
    const line = lines?.find((l) => l.startsWith("  To send it again without doing it twice: "));
    if (line === undefined) throw new Error(`no line to repeat: ${lines?.join("\n")}`);
    return line.slice(line.indexOf("crewhaus ") + "crewhaus ".length).split(" ");
  };
  /** Home behind something that hands on as much of each answer as `how.now` says. */
  const behind = async (
    run: (proxy: CutProxy, how: { now: Passing }) => Promise<void>,
  ): Promise<void> => {
    const how: { now: Passing } = { now: "all" };
    const proxy = await cutProxy(origin, () => how.now);
    try {
      await run(proxy, how);
    } finally {
      await proxy.stop();
    }
  };

  /** A `fetch` whose first write, and nothing before it, loses its answer as `lost` says. */
  const losing = (how: { now: Passing }, lost: Passing) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") how.now = lost;
      return fetch(input, init);
    }) as unknown as typeof globalThis.fetch;

  test("a pause whose answer is lost was done once, and the line that repeats it does not do it twice", async () => {
    const operator = await home.member("Olga", "operator");
    for (const lost of ["nothing", "half"] as const) {
      const h = await home.harness(`lost-${lost}`, { target: "channel" });
      await behind(async (proxy, how) => {
        const local = await signedIn(proxy.origin, operator.secret);
        how.now = lost;
        const argv = ["daemon", "pause", h.id, "--server", proxy.origin];
        const out = await runRemoteTwin(argv, local);
        expect(out?.exitCode).toBe(52);
        expect(out?.lines).toHaveLength(3);
        expect(out?.lines.slice(0, 2)).toEqual([
          `Home at ${proxy.origin} did not answer, or its answer broke off, so this may have been done.`,
          `  Look with crewhaus commands list --harness ${h.id} --server ${proxy.origin}`,
        ]);
        expect(out?.lines.join("\n")).not.toContain("On Home's computer:");
        expect(receiptsOf(h.dir, "controls.pause")).toBe(1);

        how.now = "all";
        const again = await runRemoteTwin(repeated(out?.lines), local);
        expect([again?.exitCode, again?.lines.at(-1)]).toEqual([
          0,
          expect.stringContaining("Done ("),
        ]);
        expect(proxy.seen.map((request) => request.replayed)).toEqual([false, true]);
        expect(receiptsOf(h.dir, "controls.pause")).toBe(1);

        // Without the key it is a command of its own.
        expect((await runRemoteTwin(argv, local))?.exitCode).toBe(0);
        expect(receiptsOf(h.dir, "controls.pause")).toBe(2);
      });
    }
  }, 60_000); // Two harnesses, each asked three times through a whole Home.

  test("crewhaus api: a task whose answer is lost is made once, also by the line that repeats it", async () => {
    const maintainer = await home.member("Ada", "maintainer");
    const h = await home.harness("lost-api");
    await behind(async (proxy, how) => {
      const local = {
        ...(await signedIn(proxy.origin, maintainer.secret)),
        readStdin: async () =>
          JSON.stringify({
            title: "Fix the import",
            kind: "fix",
            goal: "It fails.",
            acceptance: ["The import test passes."],
          }),
      };
      const create = ["work.create", "--param", `h=${h.id}`, "--body-file", "-"];
      const argv = [...create, "--server", proxy.origin];
      // The table comes whole; only what was asked for is lost.
      const lost = { ...local, fetch: losing(how, "half") };
      const out = await runApiCommand(argv, lost);
      expect([out.exitCode, out.lines.length]).toEqual([52, 4]);
      expect(out.lines[0]).toEndWith("so this may have been done.");
      // The line that repeats it holds no body, so it says to give the same one.
      expect(out.lines[3]).toBe("  Give it the same body on stdin.");
      expect(receiptsOf(h.dir, "work.create")).toBe(1);

      how.now = "all";
      const [verb, ...words] = repeated(out.lines);
      expect(verb).toBe("api");
      const again = await runApiCommand(words, local);
      expect([again.exitCode, again.lines.join("\n")]).toEqual([0, expect.any(String)]);
      const sent = proxy.seen.filter((request) => request.method === "POST");
      expect(sent.map((request) => request.replayed)).toEqual([false, true]);
      expect(receiptsOf(h.dir, "work.create")).toBe(1);

      // Without the key it is a task of its own.
      expect((await runApiCommand(argv, local)).exitCode).toBe(0);
      expect(receiptsOf(h.dir, "work.create")).toBe(2);
    });
  }, 60_000); // A whole Home is asked six times.

  test("an answer to every question of every outcome is kept as the same words are locally", async () => {
    const maintainer = await home.member("Mia", "maintainer");
    const local = await signedIn(origin, maintainer.secret);
    const create = async (argv: readonly string[]) => {
      const out = await runRemoteTwin(["create", ...argv, "--server", origin, "--json"], local);
      const said = out?.lines.join("\n") ?? "";
      expect([argv, out?.exitCode, said]).toEqual([argv, 0, said]);
      return JSON.parse(said);
    };
    for (const { id, questionnaire } of OUTCOMES) {
      const crs = String((await create(["start", "--outcome", id])).session);
      for (const q of questionnaire) {
        await create(["answer", crs, q.id, ...(CREATION_WORDS[q.id]?.words ?? [])]);
      }
      const { session } = await create(["show", crs]);
      for (const q of session.questions as { id: string; answer?: string }[]) {
        expect([id, q.id, q.answer]).toEqual([id, q.id, CREATION_WORDS[q.id]?.kept]);
      }
      // No checks is an answer to that question, sent as it is said here.
      if (questionnaire.some((q) => q.id === "checks")) {
        await create(["answer", crs, "checks", ""]);
        const checks = (await create(["show", crs])).session.questions.find(
          (q: { id: string }) => q.id === "checks",
        );
        expect([id, checks.answer]).toEqual([id, ""]);
      }
      const [first] = questionnaire;
      if (first === undefined) continue;
      await create(["answer", crs, first.id, "--unknown"]);
      const again = (await create(["show", crs])).session.questions[0];
      expect([again.id, again.answer]).toEqual([first.id, "unknown"]);
    }
  }, 60_000);

  test("a remote cancel of a run Home holds a job for: Home stops it and the receipt succeeds", async () => {
    const h = await home.harness("remote-cancel");
    const bin = join(h.dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "crewhaus"), 0o755);
    const created = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Summarise." },
    });
    expect(created.status).toBe(202);
    const runId = String((created.body["run"] as Record<string, unknown>)["id"]);
    const child = home.t.ops?.last();
    expect(child?.signals).toEqual([]);
    const operator = await home.member("Opal", "operator");
    const local = await signedIn(origin, operator.secret);
    const out = await runRemoteTwin(
      ["runs", "cancel", runId, "--harness", h.id, "--server", origin, "--json"],
      local,
    );
    expect(out?.exitCode).toBe(0);
    const receipt = (JSON.parse(out?.lines.join("\n") ?? "{}") as Record<string, unknown>)[
      "receipt"
    ] as { state: string; effects: { status: string; observed?: string }[] };
    expect(receipt.state).toBe("succeeded");
    expect(receipt.effects.map((e) => e.observed)).toContain("stopped");
    expect(child?.signals.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("what a remote Home sends is printed with its display controls escaped", () => {
  const run = mintRunId();
  const body = { id: run, state: "running", title: PLANTED_TEXT };
  const refusal = {
    error: {
      code: "not_found",
      message: PLANTED_TEXT,
      retryable: false,
      verb: `crewhaus runs show ${PLANTED_TEXT}`,
    },
  };
  /** A fake Home: discovery (for `crewhaus api`), and the run or a refusal. */
  const homeAnswering = (refuse: boolean) =>
    fakeHome((req) => {
      if (req.url === `${FAKE}/api/v1`) {
        return Response.json({
          protocol: PROTOCOL_ID,
          signIn: { methods: ["device"] },
          operations: OPERATIONS,
        });
      }
      return refuse ? Response.json(refusal, { status: 404 }) : Response.json(body);
    });

  for (const refuse of [false, true]) {
    for (const json of [false, true]) {
      const label = `${refuse ? "a refusal" : "a run"}${json ? " under --json" : ""}`;
      test(`runs show and crewhaus api runs.get: ${label}`, async () => {
        const home = await signedIn(FAKE, TOKEN);
        const extra = json ? ["--json"] : [];
        const twin = homeAnswering(refuse);
        const shown = await runRemoteTwin(
          ["runs", "show", run, "--harness", HRN, "--server", FAKE, ...extra],
          { ...home, fetch: twin.fetch },
        );
        const api = homeAnswering(refuse);
        const called = await runApiCommand(
          [
            "runs.get",
            "--param",
            `run=${run}`,
            "--query",
            `harness=${HRN}`,
            "--server",
            FAKE,
            ...extra,
          ],
          { ...home, fetch: api.fetch },
        );
        for (const [name, lines] of [
          ["runs show", shown?.lines ?? []],
          ["api", called.lines],
        ] as const) {
          expect(`${name} ${rawMarks(lines.join("\n"))}`).toBe(`${name} ${[...noneRaw]}`);
          if (json) {
            expect(JSON.parse(lines.join("\n"))).toEqual(refuse ? refusal : body);
          }
        }
        expect(shown?.exitCode).toBe(refuse ? 56 : 0);
        expect(called.exitCode).toBe(refuse ? 56 : 0);
      });
    }
  }
});
