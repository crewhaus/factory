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
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CREATION_UPLOAD_MAX_BYTES,
  FILE_NAME_HEADER,
  IDEMPOTENCY_HEADER,
} from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { agreementRevisionsFileOf, readAgreementApprovals } from "@crewhaus/control-records";
import { readSources, sessionPaths } from "@crewhaus/creation-engine/session";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { bearer } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { REGISTRY_PATHS_NOTE } from "../onboarding";
import { creationRootOf } from "./creation-sessions";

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
      const stale = await home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
        body: { choice: "grant" },
        headers: key(),
      });
      expect([stale.status, errorOf(stale.body)["code"]]).toEqual([409, "conflict"]);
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
      if (process.getuid?.() !== 0) {
        chmodSync(dir, 0o500);
        try {
          const kept = await home.call("POST", `/api/v1/decisions/${ref}/resolve`, {
            body: { choice: "grant" },
            headers: key(),
          });
          expect([kept.status, errorOf(kept.body)["code"], errorOf(kept.body)["message"]]).toEqual([
            503,
            "unavailable",
            "Your approval is kept, but the settings could not be written yet. Grant it again once the folder can be written.",
          ]);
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
