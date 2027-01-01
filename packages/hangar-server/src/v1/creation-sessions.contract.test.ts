/**
 * Creation sessions through Home's versioned API: every operation answers its row's schema;
 * one person's session is not another's; a place on Home's computer reaches only who manages
 * its harnesses; a repeated command makes one harness; a hidden value is never generated; and
 * the owner's settings wait for the owner.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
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
import { request } from "node:http";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CREATION_UPLOAD_MAX_BYTES,
  type CommandReceipt,
  FILE_NAME_HEADER,
  IDEMPOTENCY_HEADER,
  mintId,
} from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  agreementRevisionsFileOf,
  appendConnection,
  connectionSubjectDigest,
  readAgreementApprovals,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import { CREATION_RUNTIME, fileAgreementApproval } from "@crewhaus/control-service";
import { SHAPE_TEMPLATES, generateHarness } from "@crewhaus/creation-engine";
import {
  answerQuestion,
  editAgreement,
  openSession,
  readFinishedCommands,
  readSession,
  readSources,
  sessionHolder,
  sessionPaths,
  underLease,
  writeReflection,
} from "@crewhaus/creation-engine/session";
import { HOME_ACCESS_REL, openHangarRegistry } from "@crewhaus/harness-registry";
import { type JobRunner, writeRunfile } from "@crewhaus/harness-supervisor";
import { specRev } from "@crewhaus/spec-patch/commit";
import { bearer } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { REGISTRY_PATHS_NOTE } from "../onboarding";
import { creationRootOf } from "./creation-sessions";

/** Whether a mode closes nothing here: it stops nobody who runs as root, and no folder on Windows. */
const NO_MODES = process.platform === "win32" || process.getuid?.() === 0;
const SLOW = 60_000; // whole generations: a compile, a registry entry and its first evals

let home: V1Home;
let parent: string;
let scan: string;
let viewer: string;
let operator: string;
let maintainer: string;

beforeAll(async () => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "creation-contract-")));
  scan = join(parent, "looked-in");
  mkdirSync(scan);
  home = await v1Home({ harnessParent: join(parent, "made"), demosDir: join(parent, "no-demos") });
  const root = await home.call("POST", "/api/registry/scan-roots", { body: { dir: scan } });
  expect(root.status).toBeLessThan(300);
  viewer = (await home.member("vera", "viewer")).secret;
  operator = (await home.member("olga", "operator")).secret;
  maintainer = (await home.member("mia", "maintainer")).secret;
}, SLOW);

afterAll(async () => {
  await home?.t.stop();
  if (parent !== undefined) rmSync(parent, { recursive: true, force: true });
});

const errorOf = (body: Record<string, unknown>) => body["error"] as Record<string, unknown>;

function problemsOf(schema: string, body: unknown): readonly string[] {
  const read = SCHEMAS[schema]?.safeParse(body);
  if (read === undefined) return [`no schema is called ${schema}`];
  return read.success ? [] : read.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

let keys = 0;
const key = () => ({ [IDEMPOTENCY_HEADER]: `creation-${++keys}` });

type Call = { body?: unknown; secret?: string; headers?: Record<string, string> };
const post = (path: string, { body = {}, secret, headers }: Call = {}) =>
  home.call("POST", `/api/v1/creation${path}`, {
    body,
    headers: { ...key(), ...headers },
    ...(secret !== undefined ? { secret } : {}),
  });
const read = (path: string, secret?: string) =>
  home.call("GET", `/api/v1/creation${path}`, secret !== undefined ? { secret } : {});

async function started(opts: Call = {}): Promise<string> {
  const made = await post("", { body: { outcome: "something-else" }, ...opts });
  expect({ status: made.status, body: made.status === 200 ? null : made.body }).toEqual({
    status: 200,
    body: null,
  });
  expect(problemsOf("creationCommandAnswer", made.body)).toEqual([]);
  return made.body["session"] as string;
}

async function answered(crs: string, answers: Record<string, string>, secret?: string) {
  for (const [question, text] of Object.entries(answers)) {
    const got = await post(`/${crs}/questions/${question}/answer`, {
      body: { text },
      ...(secret !== undefined ? { secret } : {}),
    });
    expect({ question, status: got.status, error: got.body["error"] }).toEqual({
      question,
      status: 200,
      error: undefined,
    });
  }
}

const sessionOf = async (crs: string, secret?: string) => {
  const got = await read(`/${crs}`, secret);
  expect(got.status).toBe(200);
  expect(problemsOf("creationSessionAnswer", got.body)).toEqual([]);
  return got.body["session"] as Record<string, unknown>;
};

const upload = (crs: string, name: string, bytes: Uint8Array, secret?: string) =>
  home.t.fetchRaw(`/api/v1/creation/${crs}/uploads`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      [FILE_NAME_HEADER]: encodeURIComponent(name),
      ...key(),
      ...bearer(secret ?? home.session),
    },
    body: bytes as unknown as NonNullable<RequestInit["body"]>,
  });

describe("who sees what", () => {
  test("a place on Home's computer reaches only a caller who manages its harnesses", async () => {
    for (const secret of [viewer, operator]) {
      const got = await read("/catalog", secret);
      expect(got.status).toBe(200);
      expect(problemsOf("creationCatalogAnswer", got.body)).toEqual([]);
      expect(got.body).toMatchObject({
        scanRootCount: null,
        demo: { source: null },
        note: REGISTRY_PATHS_NOTE,
        needs: "home.registry.manage",
      });
      const refused = await post("", { body: { outcome: "something-else" }, secret });
      expect(refused.status).toBe(403);
      expect(errorOf(refused.body)["needs"]).toBe("home.registry.manage");
      const onboarding = await home.call("GET", "/api/onboarding", { secret });
      const demo = await home.call("POST", "/api/onboarding/demo", {
        body: { starter: "hello-cli" },
        secret,
      });
      expect(demo.status).toBe(403);
      expect(JSON.stringify(demo.body)).toContain("home.registry.manage");
      for (const answer of [got, refused, onboarding, demo]) {
        expect(JSON.stringify(answer.body)).not.toContain(scan);
        expect(JSON.stringify(answer.body)).not.toContain(homedir());
      }
    }
    const manager = await read("/catalog");
    expect(problemsOf("creationCatalogAnswer", manager.body)).toEqual([]);
    expect(manager.body).toMatchObject({ scanRootCount: 1, note: null });
    expect(manager.body["needs"]).toBeUndefined();
  });

  test("the catalog offers the signed templates it is handed, and none when they cannot be read", async () => {
    const greeter = { name: "greeter", version: "1.2.0", description: "Says hello" };
    const why = "It has none signed by a publisher you trust.";
    for (const [signedTemplates, registry, reason] of [
      [async () => ({ templates: [greeter], reason: null }), [greeter], null],
      [async () => ({ templates: [], reason: why }), [], why],
      [() => Promise.reject(new Error("down")), [], null],
    ] as const) {
      const other = await v1Home({ signedTemplates });
      try {
        const got = await other.call("GET", "/api/v1/creation/catalog");
        expect(problemsOf("creationCatalogAnswer", got.body)).toEqual([]);
        expect([got.status, got.body["registry"]]).toEqual([200, registry]);
        expect(got.body["registryReason"]).toBe(reason);
      } finally {
        await other.t.stop();
      }
    }
    expect((await read("/catalog")).body["registry"]).toEqual([]);
  }, 20_000);

  test("the catalog's reading step is off and says so", async () => {
    const got = await read("/catalog");
    expect(got.body["reflection"]).toMatchObject({ available: false });
    expect((got.body["reflection"] as { reason: string }).reason.length).toBeGreaterThan(0);
  });

  test("another person's session is answered exactly as one that does not exist", async () => {
    const mine = await started({ secret: maintainer });
    const theirs = await started();
    const listed = await read("", maintainer);
    expect(problemsOf("creationList", listed.body)).toEqual([]);
    const ids = (listed.body["items"] as { id: string }[]).map((row) => row.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    const hidden = await read(`/${theirs}`, maintainer);
    const missing = await read("/crs_01m9d71tf97bs89yc8be9e9zsg", maintainer);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    const plain = ({ requestId: _, ...error }: Record<string, unknown>) => error;
    expect(plain(errorOf(hidden.body))).toEqual(plain(errorOf(missing.body)));
    const edit = await post(`/${theirs}/cancel`, { secret: maintainer });
    expect(edit.status).toBe(404);
    const all = (await read("")).body["items"] as { id: string }[];
    expect(all.map((row) => row.id)).toEqual(expect.arrayContaining([mine, theirs]));
  });

  test("a ref to a session opens it for who may see it, and is unknown to anyone else", async () => {
    const crs = await started();
    const ref = `home/creation/${crs}`;
    const mine = await home.call("GET", `/api/v1/refs/${ref}`);
    expect(mine.status).toBe(200);
    expect(mine.body["href"]).toContain(crs);
    const other = await home.call("GET", `/api/v1/refs/${ref}`, { secret: maintainer });
    expect(other.status).toBe(404);
  });

  test("the jobs list shows a session's job only to who may see the session", async () => {
    const crs = await started();
    const folder = join(parent, "notes");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "README.md"), "# Notes\n");
    expect((await post(`/${crs}/sources`, { body: { path: folder } })).status).toBe(200);
    const queued = await post(`/${crs}/discover`);
    expect(queued.status).toBe(202);
    expect(problemsOf("creationCommandAnswer", queued.body)).toEqual([]);
    const jobs = async (secret: string) =>
      JSON.stringify((await home.call("GET", "/api/jobs", { secret })).body);
    expect(await jobs(home.session)).toContain(crs);
    expect(await jobs(maintainer)).not.toContain(crs);
    expect(await jobs(viewer)).not.toContain(crs);
  });
});

describe("the tray", () => {
  test("a folder is kept in the session and named in no receipt, event or other answer", async () => {
    const crs = await started();
    const folder = join(parent, "private-plans");
    mkdirSync(folder, { recursive: true });
    const added = await post(`/${crs}/sources`, { body: { path: folder } });
    expect(added.status).toBe(200);
    expect(JSON.stringify(added.body)).not.toContain("private-plans");
    const csrc = added.body["source"] as string;
    const receipt = (added.body["receipt"] as { id: string }).id;
    const kept = await home.call("GET", `/api/v1/commands/${receipt}`);
    expect(kept.status).toBe(200);
    expect(JSON.stringify(kept.body)).not.toContain("private-plans");
    const out = await post(`/${crs}/sources/${csrc}/exclude`);
    expect(out.status).toBe(200);
    const [row] = readSources(creationRootOf(home.t.hangarRoot), crs);
    expect(row).toMatchObject({ id: csrc, included: false });
  });

  test("give one source at a time, and only a connection Home holds", async () => {
    const crs = await started();
    for (const body of [{}, { path: scan, url: "https://example.com/a" }]) {
      const got = await post(`/${crs}/sources`, { body });
      expect([got.status, errorOf(got.body)["code"]]).toEqual([400, "invalid"]);
    }
    const unknown = await post(`/${crs}/sources`, {
      body: { connection: "con_01m9d71tf97bs89yc8be9e9zsg" },
    });
    expect([unknown.status, errorOf(unknown.body)["reason"]]).toEqual([404, "connection_unknown"]);
  });

  test("a repository a setup cannot use is refused in words, and nothing of the setup changes", async () => {
    const { hangarRoot } = home.t;
    const connect = async (body: object) => {
      const made = await home.call("POST", "/api/v1/connections/repositories", {
        body: { provider: "github", repo: "acme/widgets", ...body },
        headers: key(),
      });
      expect(made.status).toBe(200);
      return made.body["connection"] as string;
    };
    const own = await connect({});
    const other = await connect({ apiOrigin: "https://api.acme.ghe.com" });
    // One a GitHub App reaches, as an installation's sync records it.
    const byApp = mintId("con");
    const installation = mintId("con");
    const wrote = await appendConnection(hangarRoot, {
      v: 1,
      id: byApp,
      event: "added",
      kind: "repository",
      state: "pending",
      owner: mintId("prn"),
      at: new Date().toISOString(),
      provider: "github",
      subjectDigest: await connectionSubjectDigest(hangarRoot, "github", "acme/by-app"),
      credentialRef: { kind: "installation", connection: installation, repoId: 7 },
      installation,
      repoId: 7,
    });
    expect(wrote).toMatchObject({ ok: true });
    const subjects = readSubjects(hangarRoot);
    const subject = { label: "acme/by-app", repo: "acme/by-app", host: "github.com" };
    const rev = subjects.state === "present" ? subjects.rev : 0;
    expect(await writeSubjects(hangarRoot, { con: byApp, subject }, rev)).toMatchObject({
      ok: true,
    });

    const crs = await started();
    const before = await sessionOf(crs);
    for (const [connection, message] of [
      [
        other,
        "acme/widgets is on https://acme.ghe.com. For now, a setup makes harnesses for GitHub's own server only. The repository stays connected for the harnesses that use it.",
      ],
      [
        byApp,
        "A setup cannot read a repository connected through the GitHub App yet. You can still name it as the repository to work on.",
      ],
    ]) {
      const got = await post(`/${crs}/sources`, { body: { connection } });
      expect([got.status, errorOf(got.body)]).toMatchObject([400, { code: "invalid", message }]);
    }
    expect(await sessionOf(crs)).toEqual(before);
    expect((await post(`/${crs}/sources`, { body: { connection: own } })).status).toBe(200);
    expect(readSources(creationRootOf(hangarRoot), crs).map((s) => s.connection)).toEqual([own]);
  });

  test("a file's bytes are stored as they were sent", async () => {
    const crs = await started();
    const bytes = new Uint8Array(4096).map((_, i) => (i * 31) % 256);
    const sent = await upload(crs, "data plan.bin", bytes);
    const body = (await sent.json()) as Record<string, unknown>;
    expect({ status: sent.status, error: body["error"] }).toEqual({
      status: 200,
      error: undefined,
    });
    expect(problemsOf("creationCommandAnswer", body)).toEqual([]);
    const { uploads } = sessionPaths(creationRootOf(home.t.hangarRoot), crs);
    const digests = readdirSync(uploads).map((name) =>
      createHash("sha256")
        .update(readFileSync(join(uploads, name)))
        .digest("hex"),
    );
    expect(digests).toContain(createHash("sha256").update(bytes).digest("hex"));
  });

  test("a file over the limit is refused while it is read", async () => {
    const crs = await started();
    const chunk = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    // A connection of its own: no length is declared and the upload is never ended, so an
    // answer at all is one given before the whole body was read.
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        `${home.t.server.url}/api/v1/creation/${crs}/uploads`,
        {
          method: "POST",
          agent: false,
          headers: {
            "content-type": "application/octet-stream",
            [FILE_NAME_HEADER]: "big.bin",
            ...key(),
            ...bearer(home.session),
          },
        },
        (res) => {
          let body = "";
          res.on("data", (part) => {
            body += String(part);
          });
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 0, body });
            req.destroy();
          });
        },
      );
      let over = false;
      req.on("error", (err) => (over ? undefined : reject(err)));
      req.on("response", () => {
        over = true;
      });
      const more = () => {
        if (over || sentChunks * chunk.byteLength > CREATION_UPLOAD_MAX_BYTES * 2) return;
        sentChunks += 1;
        req.write(chunk, more);
      };
      more();
    });
    expect(answer.status).toBe(413);
    expect((JSON.parse(answer.body) as { error: { reason: string } }).error.reason).toBe(
      "body_too_large",
    );
    expect(readSources(creationRootOf(home.t.hangarRoot), crs)).toHaveLength(0);
  });

  test("a file's name is its own name, never a path", async () => {
    const crs = await started();
    for (const name of ["../../up.txt", "a\\b.txt", "", "line\nbreak.txt"]) {
      const sent = await upload(crs, name, new TextEncoder().encode("hello"));
      expect({ name, status: sent.status }).toEqual({ name, status: 400 });
    }
  });

  test("an operation that takes no file still takes only JSON, within its own limit", async () => {
    const crs = await started();
    const answer = (body: string) =>
      home.t.fetchRaw(`/api/v1/creation/${crs}/questions/name/answer`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", ...key(), ...bearer(home.session) },
        body,
      });
    expect((await answer("not json")).status).toBe(400);
    const large = await answer(JSON.stringify({ text: "x".repeat(300 * 1024) }));
    expect(large.status).toBe(400);
    expect(((await large.json()) as { error: { reason: string } }).error.reason).toBe(
      "body_too_large",
    );
  });
});

describe("making the harness", () => {
  test(
    "an owner's answers become one registered harness, and repeating the command makes no second",
    async () => {
      const crs = await started();
      await answered(crs, { name: "notekeeper", purpose: "Keep my notes in order." });
      const headers = key();
      const first = await post(`/${crs}/generate`, { headers });
      expect({ status: first.status, error: first.body["error"] }).toEqual({
        status: 200,
        error: undefined,
      });
      expect(problemsOf("creationCommandAnswer", first.body)).toEqual([]);
      const id = first.body["harness"] as string;
      const again = await post(`/${crs}/generate`, { headers });
      expect(again.body["harness"]).toBe(id);
      const made = openHangarRegistry({ root: home.t.registryRoot, env: {} })
        .list()
        .filter((entry) => entry.dir.startsWith(parent));
      expect(made.map((entry) => entry.id)).toEqual([id]);
      const dir = join(parent, "made", "notekeeper");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("notekeeper");
      expect(readdirSync(join(parent, "made"))).toEqual(["notekeeper"]);
      expect(first.body["decision"]).toBeUndefined();

      const spec = await home.call("GET", `/api/v1/harnesses/${id}/spec`);
      expect(problemsOf("specFileView", spec.body)).toEqual([]);
      expect(spec.body).toMatchObject({ harness: id, present: true, specName: "notekeeper" });
      const history = await home.call("GET", `/api/v1/harnesses/${id}/commands`);
      expect(JSON.stringify(history.body)).toContain("creation.generate");
    },
    SLOW,
  );

  test(
    "a setup started from a shape asks its name, purpose and limit, and makes a harness with them",
    async () => {
      for (const { id } of SHAPE_TEMPLATES) {
        const crs = await started({ body: { template: id } });
        const open = await sessionOf(crs);
        expect(open).toMatchObject({ template: id, outcome: "something-else", name: null });
        const asked = (open["questions"] as { id: string }[]).map((q) => q.id).sort();
        expect([id, asked]).toEqual([id, ["budget", "name", "purpose"]]);
        const name = `from-${id}`;
        await answered(crs, { name, purpose: "Keep my notes in order.", budget: "5" });
        const made = await post(`/${crs}/generate`);
        expect([id, made.status, made.body["error"]]).toEqual([id, 200, undefined]);
        const spec = readFileSync(join(parent, "made", name, "crewhaus.yaml"), "utf8");
        expect(spec).toContain(`name: ${name}`);
        expect(spec).toContain("Keep my notes in order.");
        const gone = await post(`/${crs}/cleanup`, {
          body: { dryRun: false, confirmName: name },
        });
        expect([id, gone.status, existsSync(join(parent, "made", name))]).toEqual([id, 200, false]);
      }
    },
    SLOW,
  );

  test("an answer holding a hidden value's placeholder makes nothing", async () => {
    const placeholders = [
      ["[", "red", "acted", "]"].join(""),
      ["«", "x-api", "-key", "»"].join(""),
    ];
    for (const [i, hidden] of placeholders.entries()) {
      const crs = await started();
      await answered(crs, { name: `hidden-${i}`, purpose: `Call it with ${hidden}.` });
      const got = await post(`/${crs}/generate`);
      expect(got.status).toBe(422);
      const error = errorOf(got.body);
      expect(error["reason"]).toBe("edit_rejected");
      const { issues, receipt } = error["details"] as {
        issues: { path: unknown[] }[];
        receipt: { state: string };
      };
      expect(issues.length).toBeGreaterThan(0);
      expect(receipt.state).toBe("rejected");
      expect(existsSync(join(parent, "made", `hidden-${i}`, "crewhaus.yaml"))).toBe(false);
    }
  }, 20_000);

  test(
    "someone who is not the owner gets the safe settings, and the owner decides the rest",
    async () => {
      const crs = await started({ body: { outcome: "maintain-project" }, secret: maintainer });
      await answered(
        crs,
        {
          name: "steward",
          purpose: "Keep the dependencies fresh.",
          repo: "acme/widgets",
          checks: "bun test",
        },
        maintainer,
      );
      const made = await post(`/${crs}/generate`, { secret: maintainer });
      expect({ status: made.status, error: made.body["error"] }).toEqual({
        status: 200,
        error: undefined,
      });
      const dec = made.body["decision"] as string;
      const id = made.body["harness"] as string;
      const dir = join(parent, "made", "steward");
      const ref = `${id}/decision/${dec}`;
      const rows = readAgreementApprovals(dir);
      expect(rows.state === "present" ? rows.rows.map((row) => row.id) : rows.state).toEqual([dec]);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");

      // Until the harness has its list of who may decide, its owner reads that, and no value.
      const early = async (secret?: string) => {
        const got = await home.call("GET", `/api/v1/decisions/${ref}`, {
          ...(secret !== undefined ? { secret } : {}),
        });
        return got.body["subject"] as Record<string, unknown>;
      };
      expect(await early()).toEqual({
        crs,
        rows: expect.any(Array),
        settingsUnavailable: expect.stringContaining("crewhaus access sync"),
        undecidable: true,
      });
      expect(Object.keys(await early(maintainer)).sort()).toEqual(["crs", "rows"]);
      // Its link opens it, for everyone who may read the harness.
      for (const who of [{}, { secret: maintainer }]) {
        const opened = await home.call("GET", `/api/v1/refs/${ref}`, who);
        expect(opened.status).toBe(200);
        expect(opened.body).toMatchObject({
          kind: "decision",
          summary: "A pending request for a new harness's settings",
        });
      }
      await home.sync();
      const mine = await home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
        body: { choice: "grant" },
        headers: key(),
        secret: maintainer,
      });
      expect({ status: mine.status, code: errorOf(mine.body)["code"] }).toEqual({
        status: 403,
        code: "forbidden",
      });
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);

      const seen = await home.call("GET", `/api/v1/decisions/${ref}`);
      expect(seen.status).toBe(200);
      expect(problemsOf("decision", seen.body)).toEqual([]);
      expect(seen.body).toMatchObject({
        kind: "agreement-approval",
        state: "pending",
        harness: id,
      });
      // The owner reads each setting as it would be and as it is now.
      const subjectOf = (body: Record<string, unknown>) =>
        body["subject"] as Record<string, unknown> & { rows: string[] };
      const { rows: wanted, settings } = subjectOf(seen.body) as ReturnType<typeof subjectOf> & {
        settings: { id: string; value: unknown; before: unknown; consequence: string }[];
      };
      expect(settings.map((s) => s.id)).toEqual(wanted);
      expect(settings.every((s) => s.consequence !== "" && "before" in s)).toBe(true);
      expect(JSON.stringify(settings.map((s) => s.value))).toContain("acme/widgets");
      const spec = join(dir, "crewhaus.yaml");
      // Everyone who may not decide it reads which settings, and nothing of what they say.
      const bot = await home.service("reads-decisions", [id], {
        permissions: ["h.read", "h.decision.resolve"],
      });
      const secrets = [maintainer, operator, viewer, bot.secret];
      for (const secret of secrets) {
        const theirs = await home.call("GET", `/api/v1/decisions/${ref}`, { secret });
        const listed = await home.call("GET", `/api/v1/decisions?harness=${id}`, { secret });
        for (const body of [
          theirs.body,
          ...((listed.body["items"] ?? []) as Record<string, unknown>[]),
        ]) {
          if (body["subject"] === undefined) continue;
          expect(Object.keys(subjectOf(body)).sort()).toEqual(["crs", "rows"]);
        }
      }
      // The session says what waits, whoever of those who may see it looks.
      for (const secret of [maintainer, undefined]) {
        const got = await read(`/${crs}`, secret);
        if (got.status !== 200) continue;
        const { agreement } = got.body["session"] as { agreement: { pending: string[] } };
        expect(agreement.pending).toEqual(wanted);
      }
      // Choices that changed since are said to be out of date, and nothing is shown of them.
      const { approval } = sessionPaths(creationRootOf(home.t.hangarRoot), crs);
      const frozen = readFileSync(approval, "utf8");
      writeFileSync(approval, frozen.replaceAll("acme/widgets", "other/place"));
      const changed = await home.call("GET", `/api/v1/decisions/${ref}`);
      expect(problemsOf("decision", changed.body)).toEqual([]);
      expect(subjectOf(changed.body)["outOfDate"]).toBeString();
      expect(subjectOf(changed.body)["settings"]).toBeUndefined();
      const staleKey = key();
      const grantStale = () =>
        home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
          body: { choice: "grant" },
          headers: staleKey,
        });
      const stale = await grantStale();
      expect([stale.status, errorOf(stale.body)["code"]]).toEqual([409, "conflict"]);
      // Refused, it stays refused when it is sent again, with its receipt.
      const staleAgain = await grantStale();
      expect([staleAgain.status, errorOf(staleAgain.body)["reason"]]).toEqual([
        409,
        "command_rejected",
      ]);
      expect(errorOf(staleAgain.body)["details"]).toMatchObject({ receipt: { state: "rejected" } });
      expect(readFileSync(spec, "utf8")).toBe(before);
      writeFileSync(approval, frozen);
      // It waits in the owner's inbox under its own name: opened there, or refused there.
      const inbox = await home.call("GET", `/api/v1/attention?harness=${id}`);
      const items = inbox.body["items"] as Record<string, unknown>[];
      const item = items.find((row) => JSON.stringify(row["source"]).includes(dec));
      expect(item?.["kind"]).toBe("decision");
      expect(JSON.stringify(item?.["title"])).toContain("agreement-approval");
      const offered = item?.["choices"] as { id: string; nullReason?: string }[];
      expect(offered.map((c) => c.id)).toEqual(["review", "deny"]);
      expect(offered[0]?.nullReason).toContain(`crewhaus approvals show ${dec}`);
      const att = String(item?.["ref"]).split("/").at(-1);
      const act = `/api/v1/harnesses/${id}/attention/${att}/resolve`;
      const unseen = await home.call("POST", act, { body: { choice: "grant" }, headers: key() });
      expect([unseen.status, errorOf(unseen.body)["current"]]).toEqual([
        409,
        { choices: ["review", "deny"] },
      ]);
      expect(readFileSync(spec, "utf8")).toBe(before);
      const revisions = () => {
        const file = join(dir, agreementRevisionsFileOf(dir));
        return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
      };
      const revised = revisions();
      const deferred = await home.call("POST", `/api/v1/decisions/${ref}/defer`, {
        body: {},
        headers: key(),
      });
      expect(deferred.status).toBeGreaterThanOrEqual(400);

      // A folder that cannot be written now keeps the approval.
      if (!NO_MODES) {
        chmodSync(dir, 0o500);
        try {
          const headers = key();
          const grant = () =>
            home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
              body: { choice: "grant" },
              headers,
            });
          const kept = await grant();
          expect([kept.status, errorOf(kept.body)["code"], errorOf(kept.body)["message"]]).toEqual([
            503,
            "unavailable",
            "Your approval is kept, but the settings could not be written yet. Grant it again once the folder can be written.",
          ]);
          // The same request again is answered the same, with its receipt, and never as done.
          const repeat = await grant();
          const { receipt } = errorOf(kept.body)["details"] as { receipt: { id: string } };
          expect([repeat.status, repeat.body["decision"]]).toEqual([503, undefined]);
          expect(errorOf(repeat.body)).toMatchObject({
            code: "unavailable",
            reason: "not_written",
            message: "This could not be done when it was first sent. Send it again as new.",
            details: { receipt: { id: receipt.id, state: "failed" } },
          });
          expect(readFileSync(spec, "utf8")).toBe(before);
          const waiting = await home.call("GET", `/api/v1/decisions/${ref}`);
          expect(waiting.body["state"]).toBe("granted");
          expect(subjectOf(waiting.body)["settings"]).toEqual(settings);
          const again = await home.call("GET", `/api/v1/attention?harness=${id}`);
          const open = (again.body["items"] as Record<string, unknown>[]).find((row) =>
            JSON.stringify(row["source"]).includes(dec),
          );
          expect((open?.["choices"] as { id: string }[]).map((c) => c.id)).toEqual(["review"]);
        } finally {
          chmodSync(dir, 0o700);
        }
      }

      const granted = await home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
        body: { choice: "grant" },
        headers: key(),
      });
      expect({ status: granted.status, error: granted.body["error"] }).toEqual({
        status: 200,
        error: undefined,
      });
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toBe(before);
      expect(revisions()).toBe(revised + 1);
      const twice = await home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
        body: { choice: "grant" },
        headers: key(),
      });
      expect(twice.status).toBe(409);
    },
    SLOW,
  );

  test(
    "what the owner is shown hides a credential, and the inbox refuses without opening it",
    async () => {
      // Built from parts: a value shaped like a credential that is not one.
      const planted = ["sk", "x".repeat(24)].join("-");
      const crs = await started({ body: { outcome: "maintain-project" }, secret: maintainer });
      await answered(
        crs,
        {
          name: "keeper",
          purpose: "Keep the dependencies fresh.",
          repo: "acme/widgets",
          checks: `bun test --filter ${planted}`,
        },
        maintainer,
      );
      const made = await post(`/${crs}/generate`, { secret: maintainer });
      expect(made.status).toBe(200);
      const [dec, id] = [made.body["decision"], made.body["harness"]] as [string, string];
      const spec = join(parent, "made", "keeper", "crewhaus.yaml");
      const before = readFileSync(spec, "utf8");
      await home.sync();
      const seen = await home.call("GET", `/api/v1/decisions/${id}/decision/${dec}`);
      expect((seen.body["subject"] as { settings: unknown[] }).settings.length).toBeGreaterThan(0);
      expect(
        readFileSync(sessionPaths(creationRootOf(home.t.hangarRoot), crs).approval, "utf8"),
      ).toContain(planted);
      expect(JSON.stringify(seen.body)).not.toContain(planted);

      const inbox = await home.call("GET", `/api/v1/attention?harness=${id}`);
      const item = (inbox.body["items"] as Record<string, unknown>[]).find((row) =>
        JSON.stringify(row["source"]).includes(dec),
      );
      const att = String(item?.["ref"]).split("/").at(-1);
      const denied = await home.call("POST", `/api/v1/harnesses/${id}/attention/${att}/resolve`, {
        body: { choice: "deny" },
        headers: key(),
      });
      expect({ status: denied.status, error: denied.body["error"] }).toEqual({
        status: 200,
        error: undefined,
      });
      expect(readFileSync(spec, "utf8")).toBe(before);
      const rows = readAgreementApprovals(join(parent, "made", "keeper"));
      expect(rows.state === "present" && rows.rows.map((r) => r.state)).toEqual(["denied"]);
    },
    SLOW,
  );
});

describe("leaving it, and coming back", () => {
  test("an answer that cannot be used is a 400 with what would do, and one is given at a time", async () => {
    const crs = await started();
    const before = await sessionOf(crs);
    const answer = (question: string, body: unknown) =>
      post(`/${crs}/questions/${question}/answer`, { body });
    for (const body of [{ text: "lots" }, { answer: "lots" }]) {
      const got = await answer("budget", body);
      expect([got.status, errorOf(got.body)["code"], errorOf(got.body)["message"]]).toEqual([
        400,
        "invalid",
        "Give an amount in dollars, like 20.",
      ]);
    }
    for (const body of [{}, { answer: "20", text: "20" }, { text: "20", unknown: true }]) {
      const got = await answer("budget", body);
      expect([body, got.status]).toEqual([body, 400]);
    }
    const long = await answer("purpose", { answer: "x".repeat(2_001) });
    expect(long.status).toBe(400);
    expect(await sessionOf(crs)).toMatchObject({ answersRev: before["answersRev"], problem: null });
    expect((await answer("budget", { answer: "$20" })).status).toBe(200);
    expect((await sessionOf(crs))["questions"]).toContainEqual(
      expect.objectContaining({ id: "budget", answer: "20" }),
    );
  });

  test("a setup with a question unanswered is not generated", async () => {
    const crs = await started();
    const got = await post(`/${crs}/generate`);
    expect(got.status).toBe(400);
    expect(errorOf(got.body)["message"]).toStartWith("Some questions still need an answer: ");
    expect(await sessionOf(crs)).toMatchObject({ state: "open", harness: null });
  });

  test("a closed setup says so, takes no more answers and cleans up only what was confirmed", async () => {
    const crs = await started();
    await answered(crs, { name: "unused" });
    const cancelled = await post(`/${crs}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(await sessionOf(crs)).toMatchObject({ state: "cancelled" });
    const late = await post(`/${crs}/questions/name/answer`, { body: { text: "later" } });
    expect(late.status).toBe(409);
    expect((errorOf(late.body)["details"] as { receipt: { state: string } }).receipt.state).toBe(
      "rejected",
    );
    const dry = await post(`/${crs}/cleanup`);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, removed: [] });
    expect(problemsOf("creationCommandAnswer", dry.body)).toEqual([]);
  });

  test("resuming answers which steps to run again", async () => {
    const crs = await started();
    const got = await post(`/${crs}/resume`);
    expect(got.status).toBe(200);
    expect(got.body["retry"]).toBe("context");
  });
});

/** Another process's command holds the session: this test's own parent, which is alive. */
const hold = (root: string, crs: string, what: string) =>
  writeFileSync(
    sessionPaths(root, crs).lease,
    JSON.stringify({ pid: process.ppid, host: hostname(), what, at: "", token: "t" }),
  );
const letGo = (root: string, crs: string) => rmSync(sessionPaths(root, crs).lease);

/** Every receipt in Home's own ledger, as it is kept. */
const receiptsIn = (hangarRoot: string): string => {
  const dir = join(hangarRoot, "control", "commands");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("");
};

describe("one command at a time", () => {
  test(
    "a busy setup is a conflict that leaves nothing behind, so the same request runs once it is done",
    async () => {
      const crs = await started();
      await answered(crs, { name: "waited", purpose: "Keep my notes in order." });
      expect(
        (await post(`/${crs}/sources`, { body: { url: "https://docs.example.com/a" } })).status,
      ).toBe(200);
      const root = creationRootOf(home.t.hangarRoot);
      hold(root, crs, "reading your sources");
      const before = receiptsIn(home.t.hangarRoot);
      const headers = key();
      for (const path of [`/${crs}/generate`, `/${crs}/discover`]) {
        const got = await post(path, path.endsWith("generate") ? { headers } : {});
        expect([path, got.status, errorOf(got.body)["code"]]).toEqual([path, 409, "conflict"]);
        expect(errorOf(got.body)).toMatchObject({
          reason: "session_busy",
          message: "This setup is busy: reading your sources. Try again when it is done.",
          retryAfterMs: 2_000,
        });
        expect(problemsOf("errorEnvelope", got.body)).toEqual([]);
      }
      expect(receiptsIn(home.t.hangarRoot)).toBe(before);
      letGo(root, crs);
      const made = await post(`/${crs}/generate`, { headers });
      expect([made.status, typeof made.body["harness"]]).toEqual([200, "string"]);
    },
    SLOW,
  );

  test("a refused command sent again is a conflict with its receipt, never done", async () => {
    const crs = await started();
    const headers = key();
    const ask = () =>
      post(`/${crs}/questions/nothing-asks-this/answer`, { body: { text: "x" }, headers });
    const first = await ask();
    expect(first.status).toBe(404);
    const refused = (errorOf(first.body)["details"] as { receipt: { id: string } }).receipt;
    const again = await ask();
    expect(again.status).toBe(409);
    expect(errorOf(again.body)).toMatchObject({
      code: "conflict",
      reason: "command_rejected",
      details: { receipt: { id: refused.id, state: "rejected" } },
    });
  });

  test("a setup whose answers cannot be read says so, wherever it is opened", async () => {
    const crs = await started();
    await answered(crs, { name: "torn", purpose: "Keep my notes in order." });
    const { drafts } = sessionPaths(creationRootOf(home.t.hangarRoot), crs);
    writeFileSync(join(drafts, "answers.json"), '{"rev": 2, "val');
    for (const got of [await read(`/${crs}`), await post(`/${crs}/generate`)]) {
      expect([got.status, errorOf(got.body)["code"], errorOf(got.body)["message"]]).toEqual([
        503,
        "unavailable",
        "This setup's answers cannot be read now.",
      ]);
    }
  });

  test.skipIf(NO_MODES)(
    "a setup whose file may not be read says what to check, and opens once it may",
    async () => {
      const crs = await started();
      await answered(crs, { name: "closed" });
      const root = creationRootOf(home.t.hangarRoot);
      writeReflection(root, crs, { response: null });
      const file = join(sessionPaths(root, crs).reflection, "1.json");
      chmodSync(file, 0o000);
      try {
        const got = await read(`/${crs}`);
        expect([got.status, errorOf(got.body)["code"], errorOf(got.body)["reason"]]).toEqual([
          503,
          "unavailable",
          "session_unreadable",
        ]);
        expect(errorOf(got.body)["message"]).toBe(
          "The files of this setup could not be read. Check the disk and the folder's permissions, then try again.",
        );
      } finally {
        chmodSync(file, 0o600);
      }
      expect(await sessionOf(crs)).toMatchObject({ name: "closed" });
    },
  );

  test("a job that started and failed is answered with its receipt when it is sent again", async () => {
    const own = await v1Home({ runJob: async () => ({ exitCode: 1 }) });
    try {
      const send = (path: string, body: unknown = {}, headers = key()) =>
        own.call("POST", `/api/v1/creation${path}`, { body, headers });
      const crs = (await send("", { outcome: "something-else" })).body["session"] as string;
      await send(`/${crs}/sources`, { url: "https://docs.example.com/a" });
      const headers = key();
      const first = await send(`/${crs}/discover`, {}, headers);
      expect(first.status).toBe(202);
      const { id } = first.body["receipt"] as { id: string };
      const ended = async () => (await own.call("GET", `/api/v1/commands/${id}`)).body["state"];
      while ((await ended()) !== "failed") await Bun.sleep(5);
      const again = await send(`/${crs}/discover`, {}, headers);
      expect([again.status, again.body["error"]]).toEqual([200, undefined]);
      expect(again.body["receipt"]).toMatchObject({ id, state: "failed" });
      expect(problemsOf("creationCommandAnswer", again.body)).toEqual([]);
    } finally {
      await own.t.stop();
    }
  }, 20_000);

  test.skipIf(NO_MODES)(
    "a setup whose folder cannot be written answers 503 with a receipt, and again when repeated",
    async () => {
      const crs = await started();
      const root = creationRootOf(home.t.hangarRoot);
      const folder = join(root, crs);
      const closed = [folder, ...readdirSync(folder).map((name) => join(folder, name))].filter(
        (path) => statSync(path).isDirectory(),
      );
      for (const dir of closed) chmodSync(dir, 0o500);
      try {
        for (const [path, body] of [
          ["/resume", {}],
          ["/cancel", {}],
          ["/sources", { path: scan }],
          ["/questions/name/answer", { text: "helper" }],
        ] as const) {
          const headers = key();
          const ask = () => post(`/${crs}${path}`, { body, headers });
          const first = await ask();
          expect([path, first.status, errorOf(first.body)["reason"]]).toEqual([
            path,
            503,
            "not_written",
          ]);
          const { receipt } = errorOf(first.body)["details"] as { receipt: { id: string } };
          const again = await ask();
          expect([path, again.status]).toEqual([path, 503]);
          expect(errorOf(again.body)["details"]).toMatchObject({
            receipt: { id: receipt.id, state: "failed" },
          });
        }
      } finally {
        for (const dir of closed) chmodSync(dir, 0o700);
      }
      expect((await post(`/${crs}/cancel`)).status).toBe(200);
    },
  );

  test(
    "of two generates at once, one makes the harness and the other is a conflict",
    async () => {
      const crs = await started();
      await answered(crs, { name: "only-one", purpose: "Keep my notes in order." });
      const both = await Promise.all([post(`/${crs}/generate`), post(`/${crs}/generate`)]);
      expect(both.map((got) => got.status).sort()).toEqual([200, 409]);
      const made = openHangarRegistry({ root: home.t.registryRoot, env: {} })
        .list()
        .filter((entry) => entry.dir === join(parent, "made", "only-one"));
      expect(made).toHaveLength(1);
    },
    SLOW,
  );
});

test("a setup that became busy after the command was accepted is refused with its receipt, and no time to resend it", async () => {
  const crs = await started();
  const root = creationRootOf(home.t.hangarRoot);
  writeFileSync(
    sessionPaths(root, crs).lease,
    JSON.stringify({
      pid: process.ppid,
      host: "another-computer",
      homeJob: true,
      what: "reading your sources",
      at: "",
      token: "t",
    }),
  );
  const got = await post(`/${crs}/cancel`);
  expect([got.status, errorOf(got.body)["reason"]]).toEqual([409, "session_busy"]);
  expect(errorOf(got.body)["details"]).toMatchObject({ receipt: { state: "rejected" } });
  expect(errorOf(got.body)["retryAfterMs"]).toBeUndefined();
  letGo(root, crs);
});

describe("cancelling while Home reads", () => {
  test(
    "stops the job that runs, drops the one that waits, and closes the setup",
    async () => {
      const signals: string[] = [];
      const ran: string[] = [];
      let root = "";
      let goOn: () => void = () => {};
      const queuedBoth = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      let reading: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        reading = resolve;
      });
      // A child that holds the session as the real one does, until it is told to stop.
      const runJob: JobRunner = async (job, ctx) => {
        ran.push(job.commandId ?? "");
        await queuedBoth;
        const lease = { what: "reading your sources", homeJob: true };
        return underLease(root, job.crs as string, lease, () => {
          return new Promise<{ exitCode: number }>((resolve) => {
            const stop = (signal: string) => () => {
              signals.push(signal);
              resolve({ exitCode: 143 });
            };
            ctx.register({ terminate: stop("SIGTERM"), forceKill: stop("SIGKILL") });
            reading();
          });
        });
      };
      const own = await v1Home({ runJob });
      try {
        root = creationRootOf(own.t.hangarRoot);
        const send = (path: string, body: unknown = {}) =>
          own.call("POST", `/api/v1/creation${path}`, { body, headers: key() });
        const crs = (await send("", { outcome: "something-else" })).body["session"] as string;
        await send(`/${crs}/sources`, { url: "https://docs.example.com/a" });
        const jobs = [await send(`/${crs}/discover`), await send(`/${crs}/discover`)];
        expect(jobs.map((got) => got.status)).toEqual([202, 202]);
        const ids = jobs.map((got) => (got.body["receipt"] as { id: string }).id);
        goOn();
        await held;
        expect(sessionHolder(root, crs)?.homeJob).toBe(true);
        const closed = await send(`/${crs}/cancel`);
        expect([closed.status, closed.body["error"]]).toEqual([200, undefined]);
        expect(signals).toEqual(["SIGTERM"]);
        expect(ran).toEqual([ids[0] as string]);
        const ends = await Promise.all(
          ids.map(async (id) => {
            const got = await own.call("GET", `/api/v1/commands/${id}`);
            const { state, outcome } = got.body as {
              state: string;
              outcome?: { code: string };
            };
            return [state, outcome?.code];
          }),
        );
        expect(ends).toEqual([
          ["failed", "cancelled"],
          ["cancelled", "cancelled"],
        ]);
        expect(readSession(root, crs).head.state).toBe("cancelled");
        const cancelled = (closed.body["receipt"] as { id: string }).id;
        expect(readFinishedCommands(root, crs).map((row) => row.cmd)).toContain(cancelled);
      } finally {
        goOn();
        await own.t.stop();
      }
    },
    SLOW,
  );

  test("never stops what Home did not start: it says what is running, and the setup stays open", async () => {
    const crs = await started();
    const root = creationRootOf(home.t.hangarRoot);
    hold(root, crs, "generating the harness");
    const before = receiptsIn(home.t.hangarRoot);
    const got = await post(`/${crs}/cancel`);
    expect(got.status).toBe(409);
    expect(errorOf(got.body)).toMatchObject({
      reason: "session_busy",
      message:
        "This setup is busy: generating the harness. Wait for it, or stop it there, then cancel.",
    });
    expect(receiptsIn(home.t.hangarRoot)).toBe(before);
    expect(readSession(root, crs).head.state).toBe("open");
    letGo(root, crs);
    expect((await post(`/${crs}/cancel`)).status).toBe(200);
  });
});

/** Every moment a generate can stop at once it has written something down. */
const STOPS = [
  "harness-dir:created",
  "harness-dir:finished",
  "spec-file:created",
  "spec-file:finished",
  "eval-file:created",
  "eval-file:finished",
  "registry-entry:created",
  "registry-entry:finished",
  "approval:filed",
] as const;

describe("a generate that stopped part way", () => {
  test(
    "is never called done, wherever it stopped, and is once it finished",
    async () => {
      const hangarRoot = join(parent, "stopped-home");
      const root = creationRootOf(hangarRoot);
      const registry = openHangarRegistry({ root: join(hangarRoot, "registry"), env: {} });
      const seen: string[] = [];
      const run = async (stop?: string) => {
        const { crs } = openSession({
          root,
          outcome: "maintain-project",
          createdBy: null,
          from: "cli",
        });
        const words = {
          name: "steward",
          purpose: "Keep it fresh.",
          repo: "acme/widgets",
          checks: "bun test",
        };
        for (const [q, text] of Object.entries(words)) answerQuestion(root, crs, q, { text });
        editAgreement(root, crs, { preset: "operate" });
        const id = mintId("cmd");
        const made = generateHarness(root, crs, {
          dir: join(parent, "stopped", stop?.replace(":", "-") ?? "finished"),
          // Not the owner, so the owner is asked too.
          owner: false,
          registry,
          check: () => [],
          fileApproval: async () => mintId("dec"),
          cmd: id,
          afterResource: (moment) => {
            seen.push(moment);
            if (moment === stop) throw new Error("stopped");
          },
        });
        if (stop === undefined) expect((await made).ok).toBe(true);
        else await expect(made).rejects.toThrow("stopped");
        const receipt = { id, kind: "creation.generate", target: `home/creation/${crs}` };
        return CREATION_RUNTIME.reconcilers?.["creation.generate"]?.(
          receipt as CommandReceipt,
          {
            hangarRoot,
            now: Date.now(),
          } as never,
        );
      };
      for (const stop of STOPS) expect([stop, await run(stop)]).toEqual([stop, "unknown"]);
      seen.length = 0;
      expect(await run()).toBe("done");
      // The list above is every moment there is.
      expect([...new Set(seen)].sort()).toEqual([...STOPS].sort());
    },
    SLOW,
  );
});

describe("the folder a setup starts in, and cleaning it up", () => {
  const PROJECT = {
    purpose: "Keep the dependencies fresh.",
    repo: "acme/widgets",
    checks: "bun test",
  };
  const ready = async (name: string, secret?: string) => {
    const who = secret !== undefined ? { secret } : {};
    const crs = await started({ body: { outcome: "maintain-project" }, ...who });
    await answered(crs, { name, ...PROJECT }, secret);
    return crs;
  };
  const generated = async (crs: string, body: object = {}, secret?: string) => {
    const got = await post(`/${crs}/generate`, {
      body,
      ...(secret !== undefined ? { secret } : {}),
    });
    expect({ status: got.status, error: got.body["error"] }).toEqual({
      status: 200,
      error: undefined,
    });
    return got.body as { readonly harness: string; readonly decision?: string };
  };
  type Row = { id: string; kind: string; confirmName?: string; kept?: string };
  const rowsOf = (body: Record<string, unknown>, field: "removed" | "kept") =>
    (body[field] as Row[]).map((r) => (field === "kept" ? [r.kind, r.kept] : r.kind));
  const clean = (crs: string, body: object, secret?: string) =>
    post(`/${crs}/cleanup`, { body, ...(secret !== undefined ? { secret } : {}) });
  const inMade = (name: string) => join(parent, "made", name);
  const resolve = (harness: string, decision: string, choice: "grant" | "deny") =>
    home.call("POST", `/api/v1/decisions/${harness}/decision/${decision}/resolve`, {
      body: { choice },
      headers: key(),
    });
  const registry = () =>
    openHangarRegistry({
      root: home.t.registryRoot,
      watchmeRoot: join(home.t.hangarRoot, "watchme"),
      env: {},
    });
  /** Every file in a folder. Home makes an empty one for logs when it looks at a harness. */
  const filesIn = (dir: string) =>
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((path) => statSync(join(dir, path)).isFile())
      .sort();
  /** Generate in `dir` as a terminal does, and stop at `moment`. */
  const stopAt = async (crs: string, moment: string, dir: string, owner = true) => {
    const run = generateHarness(creationRootOf(home.t.hangarRoot), crs, {
      dir,
      owner,
      registry: registry(),
      check: () => [],
      fileApproval: ({ harnessDir, bindingDigest, applied, ...subject }) =>
        fileAgreementApproval(harnessDir, {
          subject,
          applied,
          bindingDigest,
          proposedBy: mintId("prn"),
          now: Date.now(),
        }),
      afterResource: (kind) => {
        if (kind === moment) throw new Error("crashed");
      },
    });
    await expect(run).rejects.toThrow("crashed");
  };

  test(
    "a generate started in a folder a person named goes on there when none is named",
    async () => {
      const crs = await ready("placed");
      const dir = join(parent, "elsewhere", "chosen");
      await stopAt(crs, "spec-file:finished", dir);
      expect(await sessionOf(crs)).toMatchObject({ folder: dir, harness: null });
      const other = await post(`/${crs}/generate`, { body: { dir: inMade("placed") } });
      expect([other.status, errorOf(other.body)["message"]]).toEqual([
        409,
        `This setup already started in ${dir}. Leave the folder out to go on there.`,
      ]);
      const { harness } = await generated(crs);
      expect(await sessionOf(crs)).toMatchObject({ folder: dir, harness, removed: false });
      expect(existsSync(inMade("placed"))).toBe(false);
      const entries = registry()
        .list()
        .filter((e) => e.specName === "placed");
      expect(entries.map((e) => [e.id, e.dir])).toEqual([[harness, dir]]);
      expect(readdirSync(join(parent, "elsewhere"))).toEqual(["chosen"]);
    },
    SLOW,
  );

  test(
    "a file a person changed stops the next generate, in the engine's own words",
    async () => {
      const crs = await ready("touched");
      const dir = inMade("touched");
      await stopAt(crs, "registry-entry:created", dir);
      const spec = join(dir, "crewhaus.yaml");
      const mine = `${readFileSync(spec, "utf8")}# mine\n`;
      writeFileSync(spec, mine);
      const got = await post(`/${crs}/generate`);
      expect([got.status, errorOf(got.body)["message"]]).toEqual([
        409,
        `crewhaus.yaml was changed after this setup wrote it. A cleanup keeps your change. Clean up with crewhaus create cleanup ${crs}, then pick another folder.`,
      ]);
      expect(readFileSync(spec, "utf8")).toBe(mine);
      expect(errorOf(got.body)["details"]).not.toHaveProperty("field");
      const taken = await ready("taken");
      mkdirSync(inMade("taken"), { recursive: true });
      writeFileSync(join(inMade("taken"), "notes.txt"), "mine");
      // What is wrong with the folder is marked so, whichever check refuses it.
      const full = errorOf((await post(`/${taken}/generate`)).body);
      expect(full["message"]).toBe("That folder already has files in it. Pick an empty one.");
      expect(full["details"]).toMatchObject({ field: "dir" });
      const near = await post(`/${taken}/generate`, { body: { dir: "made/here" } });
      expect([near.status, errorOf(near.body)]).toMatchObject([
        400,
        { message: "Give the harness folder's full path.", details: { field: "dir" } },
      ]);
    },
    SLOW,
  );

  test(
    "settings changed after the owner was asked are one request, for what they are now",
    async () => {
      const crs = await ready("asked-again", maintainer);
      const dir = inMade("asked-again");
      await stopAt(crs, "approval:filed", dir, false);
      const requests = () => {
        const read = readAgreementApprovals(dir);
        return read.state === "present" ? read.rows : [];
      };
      const [first] = requests();
      await answered(crs, { purpose: "Keep the docs in step." }, maintainer);
      const { harness, decision } = await generated(crs, {}, maintainer);
      const spec = join(dir, "crewhaus.yaml");
      expect(readFileSync(spec, "utf8")).toContain("Keep the docs in step.");
      expect(requests().map((r) => [r.id, r.state, r.supersededReason])).toEqual([
        [first?.id as string, "superseded", "re-asked"],
        [decision as string, "pending", undefined],
      ]);
      expect(requests()[1]?.subject.specRev).toBe(specRev(readFileSync(spec, "utf8")));
      await home.sync();
      expect((await resolve(harness, decision as string, "grant")).status).toBe(200);
    },
    SLOW,
  );

  test(
    "a harness with GitHub access is kept whole, the list says why, and it goes once that ends",
    async () => {
      const crs = await ready("held");
      const dir = inMade("held");
      const { harness } = await generated(crs);
      await home.sync();
      const file = join(home.t.hangarRoot, HOME_ACCESS_REL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ v: 1, bindings: { [harness]: { app: {} } } }));
      try {
        const before = filesIn(dir);
        const dry = await clean(crs, {});
        expect(problemsOf("creationCommandAnswer", dry.body)).toEqual([]);
        expect(dry.body).toMatchObject({ dryRun: true, blocked: true, removed: [] });
        const kept = new Map(rowsOf(dry.body, "kept") as [string, string][]);
        expect([...kept.keys()].sort()).toEqual([
          "eval-file",
          "harness-dir",
          "registry-entry",
          "spec-file",
        ]);
        const why = kept.get("registry-entry") as string;
        expect(why).toEndWith(`crewhaus repo unbind app --harness ${harness}`);
        const refused = await clean(crs, { dryRun: false, confirmName: "held" });
        expect([refused.status, errorOf(refused.body)["message"]]).toEqual([409, why]);
        expect(filesIn(dir)).toEqual(before);
        expect(await sessionOf(crs)).toMatchObject({ harness, removed: false });
        expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(200);
      } finally {
        rmSync(file);
      }
      const done = await clean(crs, { dryRun: false, confirmName: "held" });
      expect(done.body).not.toHaveProperty("blocked");
      expect([rowsOf(done.body, "kept"), existsSync(dir)]).toEqual([[], false]);
      expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(404);
    },
    SLOW,
  );

  test(
    "only who may remove a harness cleans one up, with its name typed, and not while it runs",
    async () => {
      const crs = await ready("guarded", maintainer);
      const dir = inMade("guarded");
      const { harness } = await generated(crs, {}, maintainer);
      await home.sync();
      const before = filesIn(dir);
      const dry = await clean(crs, {}, maintainer);
      const made = dry.body["removed"] as Row[];
      expect(made.map((r) => [r.kind, r.confirmName])).toEqual([
        ["eval-file", "guarded"],
        ["eval-file", "guarded"],
        ["spec-file", "guarded"],
        ["harness-dir", "guarded"],
        ["registry-entry", "guarded"],
      ]);
      expect((await sessionOf(crs))["made"]).toBe(made.length);
      const files = made.filter((r) => r.kind !== "harness-dir").map((r) => r.id);
      for (const body of [
        { dryRun: false, resources: files },
        { dryRun: false, confirmName: "guarded" },
        ...made.map((r) => ({ dryRun: false, resources: [r.id], confirmName: "guarded" })),
      ]) {
        const got = await clean(crs, body, maintainer);
        expect([got.status, errorOf(got.body)["code"], errorOf(got.body)["message"]]).toEqual([
          403,
          "forbidden",
          "Only this harness's owner can remove it.",
        ]);
      }
      for (const resources of [files, ...made.map((r) => [r.id])]) {
        for (const name of [{}, { confirmName: "other" }]) {
          const got = await clean(crs, { dryRun: false, resources, ...name });
          expect([got.status, errorOf(got.body)["message"]]).toEqual([
            400,
            "Type the folder's name (guarded) to remove it.",
          ]);
        }
      }
      const ops = home.t.ops;
      if (ops === undefined) throw new Error("no process table");
      const { pid } = ops.spawn({
        argv: ["bun", "daemon.ts"],
        cwd: dir,
        env: {},
        stdio: { mode: "ignore" },
      } as never);
      const runfile = join(dir, ".crewhaus", "run", "daemon.json");
      writeRunfile(dir, {
        v: 1,
        pid,
        pidStartTimeMs: ops.startTimeMs(pid) as number,
        argvFingerprint: "held",
        controlPort: 41_802,
        entry: "daemon.ts",
        bundleDir: join(dir, "dist"),
        runId: "run_00000000000000a1",
        startedAt: new Date().toISOString(),
        managerVersion: "0.0.0",
      });
      const running = await clean(crs, { dryRun: false, confirmName: "guarded" });
      expect([running.status, errorOf(running.body)["message"]]).toEqual([
        409,
        "It is running. Stop it first.",
      ]);
      ops.last()?.exit(0);
      rmSync(runfile);
      expect(filesIn(dir)).toEqual(before);
      expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(200);

      const done = await clean(crs, { dryRun: false, confirmName: "guarded" });
      expect([done.status, rowsOf(done.body, "kept"), existsSync(dir)]).toEqual([200, [], false]);
      expect(await sessionOf(crs)).toMatchObject({
        harness: null,
        folder: null,
        made: 0,
        removed: true,
      });
      expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(404);
      const listed = (await read("")).body["items"] as { id: string; harness: string | null }[];
      expect(listed.find((s) => s.id === crs)?.harness).toBeNull();
    },
    SLOW,
  );

  test(
    "a setup that registered nothing is cleaned up by whoever started it",
    async () => {
      const crs = await ready("unregistered", maintainer);
      const dir = inMade("unregistered");
      await stopAt(crs, "eval-file:finished", dir);
      const got = await clean(crs, { dryRun: false, confirmName: "unregistered" }, maintainer);
      expect([got.status, rowsOf(got.body, "kept"), existsSync(dir)]).toEqual([200, [], false]);
    },
    SLOW,
  );

  test(
    "a spec a person changed keeps the harness in Home",
    async () => {
      const crs = await ready("edited-since");
      const dir = inMade("edited-since");
      const { harness } = await generated(crs);
      writeFileSync(
        join(dir, "crewhaus.yaml"),
        `${readFileSync(join(dir, "crewhaus.yaml"))}# me\n`,
      );
      const kept = [
        ["spec-file", "it was edited after the session wrote it"],
        ["harness-dir", "a file this setup wrote is still in it"],
        ["registry-entry", "its spec was changed and kept"],
      ];
      expect(rowsOf((await clean(crs, {})).body, "kept")).toEqual(kept);
      const done = await clean(crs, { dryRun: false, confirmName: "edited-since" });
      expect(rowsOf(done.body, "removed")).toEqual(["eval-file", "eval-file"]);
      expect(rowsOf(done.body, "kept")).toEqual(kept);
      expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(200);
      expect(await sessionOf(crs)).toMatchObject({ harness, removed: false, made: 0 });
    },
    SLOW,
  );

  for (const who of ["the owner", "a member whose request waits", "a member who was refused"]) {
    test(
      `a harness nobody used goes whole, made by ${who}, and its name is free again`,
      async () => {
        const name = `untouched-${who.length}`;
        const dir = inMade(name);
        const secret = who === "the owner" ? undefined : maintainer;
        const crs = await ready(name, secret);
        const { harness, decision } = await generated(crs, {}, secret);
        await home.sync();
        if (who.endsWith("refused")) {
          const inbox = await home.call("GET", `/api/v1/attention?harness=${harness}`);
          const item = (inbox.body["items"] as Record<string, unknown>[]).find((row) =>
            JSON.stringify(row["source"]).includes(decision as string),
          );
          const att = String(item?.["ref"]).split("/").at(-1);
          const denied = await home.call(
            "POST",
            `/api/v1/harnesses/${harness}/attention/${att}/resolve`,
            { body: { choice: "deny" }, headers: key() },
          );
          expect(denied.status).toBe(200);
        }
        const records = join(dir, ".crewhaus", "run", "control");
        expect(readdirSync(records)).toContain("commands");
        expect(rowsOf((await clean(crs, {})).body, "kept")).toEqual([]);
        const done = await clean(crs, { dryRun: false, confirmName: name });
        expect([rowsOf(done.body, "kept"), existsSync(dir)]).toEqual([[], false]);
        await generated(await ready(name));
        expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
      },
      SLOW,
    );
  }

  test(
    "a folder with anything else in it stays, and the list says why before anything is removed",
    async () => {
      const plants: Record<string, [(dir: string, id: string, dec: string) => unknown, string]> = {
        "a person's file": [
          (dir) => writeFileSync(join(dir, "notes.txt"), "mine"),
          "it holds files this setup did not make",
        ],
        "a run": [
          (dir) => {
            mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
            writeFileSync(join(dir, ".crewhaus", "sessions", "one.jsonl"), "{}\n");
          },
          "it holds this harness's history",
        ],
        "a granted request": [
          async (_dir, id, dec) => {
            await home.sync();
            expect((await resolve(id, dec, "grant")).status).toBe(200);
          },
          "it holds this harness's history",
        ],
      };
      for (const [index, [what, [plant, why]]] of Object.entries(plants).entries()) {
        const name = `kept-${index}`;
        const dir = inMade(name);
        const crs = await ready(name, maintainer);
        const { harness, decision } = await generated(crs, {}, maintainer);
        await plant(dir, harness, decision as string);
        const dry = await clean(crs, {});
        expect([what, rowsOf(dry.body, "kept")]).toEqual([what, [["harness-dir", why]]]);
        expect(rowsOf(dry.body, "removed")).not.toContain("harness-dir");
        const done = await clean(crs, { dryRun: false, confirmName: name });
        expect([what, rowsOf(done.body, "kept")]).toEqual([what, [["harness-dir", why]]]);
        // Everything else went: a grant's spec is the setup's own file too.
        expect(rowsOf(done.body, "removed")).toEqual([
          "eval-file",
          "eval-file",
          "spec-file",
          "registry-entry",
        ]);
        expect(existsSync(dir)).toBe(true);
        expect(await sessionOf(crs)).toMatchObject({
          made: 0,
          removed: true,
          // It is the person's now; this setup works in it no more.
          folder: null,
          // Said on every later visit, not only in the answer to the removal.
          kept: [{ kind: "harness-dir", label: dir, kept: why }],
        });
      }
      expect(readFileSync(join(inMade("kept-0"), "notes.txt"), "utf8")).toBe("mine");
    },
    SLOW,
  );

  test(
    "with a link in place of its records nobody can say whether it ran, so nothing of it goes",
    async () => {
      const dir = inMade("kept-link");
      const crs = await ready("kept-link", maintainer);
      await generated(crs, {}, maintainer);
      const records = join(dir, ".crewhaus", "run", "control");
      const elsewhere = join(parent, "records-elsewhere");
      renameSync(records, elsewhere);
      symlinkSync(elsewhere, records);
      try {
        const dry = await clean(crs, {});
        expect([dry.body["blocked"], rowsOf(dry.body, "removed")]).toEqual([true, []]);
        const done = await clean(crs, { dryRun: false, confirmName: "kept-link" });
        expect([done.status, String(errorOf(done.body)["message"])]).toEqual([
          409,
          expect.stringContaining("records can't be read now"),
        ]);
        expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
        expect(readdirSync(elsewhere)).toContain("commands");
      } finally {
        // The next tests read every harness here. The link is moved away: Bun on Windows
        // cannot remove one to a folder.
        renameSync(records, join(parent, "records-link"));
        renameSync(elsewhere, records);
      }
    },
    SLOW,
  );

  const decisionsIn = (dir: string) => {
    const read = readAgreementApprovals(dir);
    return read.state === "present"
      ? read.rows.map((row) => [row.id, row.state, row.supersededReason])
      : [];
  };

  test(
    "a request is taken back once its owner makes the same harness",
    async () => {
      const crs = await ready("finished-by-owner", maintainer);
      const dir = inMade("finished-by-owner");
      await stopAt(crs, "approval:filed", dir, false);
      const [[asked]] = decisionsIn(dir) as [[string]];
      const done = await generated(crs);
      expect(done.decision).toBeUndefined();
      expect(decisionsIn(dir)).toEqual([[asked, "superseded", "re-asked"]]);
    },
    SLOW,
  );

  test(
    "a spent grant answers again only while the spec holds what it granted",
    async () => {
      const crs = await ready("granted-once", maintainer);
      const dir = inMade("granted-once");
      const spec = join(dir, "crewhaus.yaml");
      await stopAt(crs, "approval:filed", dir, false);
      const [[first]] = decisionsIn(dir) as [[string]];
      await home.sync();
      const id = registry().get(dir)?.id as string;
      expect((await resolve(id, first, "grant")).status).toBe(200);
      const granted = readFileSync(spec, "utf8");
      // Nothing changed: what was granted is kept, and nobody is asked again.
      await stopAt(crs, "approval:filed", dir, false);
      expect(readFileSync(spec, "utf8")).toBe(granted);
      expect(decisionsIn(dir)).toEqual([[first, "consumed", undefined]]);
      // Other words and back: the grant is no longer in the spec, so the owner is asked.
      await answered(crs, { purpose: "Keep the docs fresh." }, maintainer);
      await stopAt(crs, "approval:filed", dir, false);
      await answered(crs, { purpose: PROJECT.purpose }, maintainer);
      const { decision } = await generated(crs, {}, maintainer);
      expect(decision).not.toBe(first);
      expect(decisionsIn(dir).map(([row, state]) => [row, state])).toEqual([
        [first, "consumed"],
        [expect.any(String), "superseded"],
        [decision, "pending"],
      ]);
      expect(readFileSync(spec, "utf8")).not.toBe(granted);
      await home.sync();
      expect((await resolve(id, decision as string, "grant")).status).toBe(200);
      expect(readFileSync(spec, "utf8")).toBe(granted);
    },
    SLOW,
  );

  test(
    "a folder with a file a person changed in it is let go by a cleanup, and the harness is made elsewhere",
    async () => {
      const crs = await ready("let-go");
      const dir = inMade("let-go");
      await stopAt(crs, "registry-entry:created", dir);
      const edited = join(dir, "eval", "graders.yaml");
      const mine = `${readFileSync(edited, "utf8")}# mine\n`;
      writeFileSync(edited, mine);
      const elsewhere = join(parent, "made", "let-go-2");
      for (const [body, reason] of [
        [{}, "spec_exists"],
        [{ dir: elsewhere }, undefined],
      ] as const) {
        const got = await post(`/${crs}/generate`, { body });
        expect(got.status).toBe(409);
        if (reason !== undefined) expect(errorOf(got.body)["reason"]).toBe(reason);
      }
      const refused = await post(`/${crs}/generate`);
      expect(String(errorOf(refused.body)["message"])).toContain(`crewhaus create cleanup ${crs}`);
      expect((await clean(crs, { dryRun: false, confirmName: "let-go" })).status).toBe(200);
      await generated(crs, { dir: elsewhere });
      expect(existsSync(join(elsewhere, "crewhaus.yaml"))).toBe(true);
      expect(readFileSync(edited, "utf8")).toBe(mine);
    },
    SLOW,
  );

  test(
    "a folder that cannot be made is refused on the folder, never as a fault of Home's",
    async () => {
      const crs = await ready("no-room");
      const locked = join(parent, "locked");
      mkdirSync(locked, { mode: 0o500 });
      try {
        for (const dir of [
          join(parent, "x".repeat(300), "in"),
          ...(NO_MODES ? [] : [join(locked, "in")]),
        ]) {
          const got = await post(`/${crs}/generate`, { body: { dir } });
          expect([got.status < 500, errorOf(got.body)["message"]]).toEqual([
            true,
            "A folder cannot be made there. Pick another one.",
          ]);
          expect(errorOf(got.body)["details"]).toMatchObject({ field: "dir" });
          // Nothing is in the way there, so it is not answered as a spec that is.
          expect(errorOf(got.body)["reason"]).not.toBe("spec_exists");
          if (dir.startsWith(locked)) {
            expect([got.status, errorOf(got.body)["reason"]]).toEqual([409, "folder_unusable"]);
          }
        }
        await generated(crs, { dir: inMade("no-room") });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
    SLOW,
  );

  test(
    "a person's own empty folder stays and is empty again, so the next setup may use it",
    async () => {
      const dir = join(parent, "my-own");
      mkdirSync(dir);
      const crs = await ready("own-folder");
      await generated(crs, { dir });
      const done = await clean(crs, { dryRun: false, confirmName: "my-own" });
      expect([done.status, rowsOf(done.body, "kept")]).toEqual([200, []]);
      expect([existsSync(dir), filesIn(dir)]).toEqual([true, []]);
      await generated(await ready("own-folder"), { dir });
      expect(filesIn(dir)).toContain("crewhaus.yaml");
    },
    SLOW,
  );

  test(
    "a spec a person changed after the owner approved it is kept, and so is its entry",
    async () => {
      const crs = await ready("approved-edited", maintainer);
      const dir = inMade("approved-edited");
      const { harness, decision } = await generated(crs, {}, maintainer);
      await home.sync();
      expect((await resolve(harness, decision as string, "grant")).status).toBe(200);
      const spec = join(dir, "crewhaus.yaml");
      const mine = `${readFileSync(spec, "utf8")}# mine\n`;
      writeFileSync(spec, mine);
      const done = await clean(crs, { dryRun: false, confirmName: "approved-edited" });
      expect(rowsOf(done.body, "kept")).toContainEqual([
        "registry-entry",
        "its spec was changed and kept",
      ]);
      expect(readFileSync(spec, "utf8")).toBe(mine);
      expect((await home.call("GET", `/api/v1/harnesses/${harness}`)).status).toBe(200);
    },
    SLOW,
  );
});
