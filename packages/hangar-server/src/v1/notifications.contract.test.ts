/**
 * The `notifications.*` operations (#517): each has a handler, a permission and a twin;
 * a person's preferences are theirs alone and an email address is shown only to the
 * person it belongs to; this computer's notifications are its owner's; Home's shared block
 * is changed only by whoever manages Home's settings, shows where its webhook posts only
 * to them, is tested only by them, and never answers or writes a secret anywhere but Home's
 * secrets folder; a test notice goes at most once a minute on each sink; a read-only
 * personal token changes no preferences and sends nothing; every refusal writes nothing, a
 * wrong code beside the count of tries; and a webhook URL Home does not accept is kept,
 * unused and explained, and never shown.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEmailCheck, writeMemberRecord } from "@crewhaus/attention/notifications";
import { IDEMPOTENCY_HEADER, OPERATIONS, mintId } from "@crewhaus/control-contract";
import { type V1Home, v1Home } from "../__test__/v1-home";
import {
  OS_OWNER_ONLY,
  READ_ONLY_TOKEN,
  SMTP_PASSWORD_SECRET,
  WEBHOOK_MANAGERS_ONLY,
  WEBHOOK_SIGNING_SECRET,
} from "../notification-ports";
import { HOME_AREAS, handlersOf, sweepsOf } from "./areas";

let home: V1Home;
let viewer: { principal: string; secret: string };
let reader: { principal: string; secret: string };
/** Every post Home's webhook sink was handed: the URL it went to. */
const posted: string[] = [];

beforeAll(async () => {
  home = await v1Home({
    notificationSinks: {
      webhook: (_delivery, url) => {
        posted.push(url);
      },
    },
  });
  await home.harness("told");
  viewer = await home.member("Vic", "viewer");
  reader = await home.member("Rex", "viewer", { readOnly: true });
});
afterAll(async () => {
  await home?.t.stop();
});

/** Every file under Home's folder with its bytes: what "nothing changed" compares. */
function tree(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string) => {
    if (!existsSync(at)) return;
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(join(home.t.hangarRoot, "notifications"));
  walk(join(home.t.hangarRoot, "secrets"));
  const settings = join(home.t.hangarRoot, "settings.json");
  if (existsSync(settings)) out.set(settings, readFileSync(settings, "latin1"));
  return out;
}

const once = (): Record<string, string> => ({ [IDEMPOTENCY_HEADER]: mintId("cmd") });

/** A value shaped like a secret, made from parts at run time. */
const secretLike = (tag: string): string => ["notify", tag, "a1b2c3d4e5f6a7b8"].join("-");

describe("the notifications operations", () => {
  test("each has a handler, a permission and a twin or the reason it has none", () => {
    const ops = OPERATIONS.filter((op) => op.id.startsWith("notifications."));
    expect(ops.map((op) => op.id).sort()).toEqual([
      "notifications.digest",
      "notifications.preferences.get",
      "notifications.preferences.put",
      "notifications.settings.get",
      "notifications.settings.put",
      "notifications.status",
      "notifications.test",
    ]);
    const handlers = handlersOf(HOME_AREAS);
    for (const op of ops) {
      expect(`${op.id}: ${handlers.has(op.id)}`).toBe(`${op.id}: true`);
      expect(op.permission).not.toBe("");
      expect(op.cliTwin !== null || (op.noTwinReason ?? "") !== "").toBe(true);
    }
    const put = ops.find((op) => op.id === "notifications.settings.put");
    expect(put?.secretFields).toEqual(["webhookSigningSecret", "smtpPassword"]);
  });

  test("status says how Home tells people, and names no one", async () => {
    const res = await home.call("GET", "/api/v1/notifications/status", { secret: viewer.secret });
    expect(res.status).toBe(200);
    const body = res.body as {
      service: { present: boolean; state: string; note: string; verb: string | null };
      tick: unknown;
      sinks: Array<{ sink: string; available: boolean; reason: string | null }>;
      recipients: number;
      records: { present: number; note: string; verb: string };
    };
    expect(typeof body.service.note).toBe("string");
    expect(body.sinks.map((s) => s.sink)).toEqual(["in-app", "os", "webhook", "email", "slack"]);
    expect(body.sinks.find((s) => s.sink === "os")?.reason).toBe(OS_OWNER_ONLY);
    expect(typeof body.recipients).toBe("number");
    expect(body.records.verb).toBe("crewhaus notify status");
    const text = JSON.stringify(res.body);
    for (const id of [home.owner, viewer.principal]) {
      expect(text).not.toContain(id);
    }
  });

  test("a person's preferences are theirs: set, read back, and shown to no one else", async () => {
    const address = ["vic", "example.test"].join("@");
    const mine = {
      mutedGroups: ["ops"],
      digest: { at: "09:00", timezone: "Europe/Berlin" },
      sinks: { email: address },
    };
    const put = await home.call("PUT", "/api/v1/me/notifications", {
      secret: viewer.secret,
      body: mine,
    });
    expect([200, 202]).toContain(put.status);
    const theirs = await home.call("GET", "/api/v1/me/notifications", { secret: viewer.secret });
    expect(theirs.status).toBe(200);
    // An address is shown back to its person with whether it is confirmed: not yet.
    expect(theirs.body["mine"]).toEqual({ ...mine, emailConfirmed: false });
    expect(theirs.body["owner"]).toBe(false);
    expect(typeof theirs.body["updatedAt"]).toBe("string");
    const owners = await home.call("GET", "/api/v1/me/notifications");
    expect(owners.body["mine"]).toEqual({});
    expect(owners.body["owner"]).toBe(true);
    expect(JSON.stringify(owners.body)).not.toContain(address);
    const status = await home.call("GET", "/api/v1/notifications/status");
    expect(JSON.stringify(status.body)).not.toContain(address);

    const digest = await home.call("GET", "/api/v1/me/notifications/digest", {
      secret: viewer.secret,
    });
    expect(digest.status).toBe(200);
    expect([digest.body["set"], digest.body["at"], digest.body["timezone"]]).toEqual([
      true,
      "09:00",
      "Europe/Berlin",
    ]);
    expect(typeof digest.body["text"]).toBe("string");
  });

  test("a refused write writes nothing: this computer is its owner's, and a bad zone is refused", async () => {
    const before = tree();
    const os = await home.call("PUT", "/api/v1/me/notifications", {
      secret: viewer.secret,
      body: { sinks: { os: true } },
    });
    expect([os.status, (os.body["error"] as { reason?: string })?.reason]).toEqual([
      403,
      "owner_only",
    ]);
    const zone = await home.call("PUT", "/api/v1/me/notifications", {
      secret: viewer.secret,
      body: { digest: { at: "09:00", timezone: "Mars/Olympus" } },
    });
    expect(zone.status).toBe(400);
    const test = await home.call("POST", "/api/v1/me/notifications/test", {
      secret: viewer.secret,
      body: { sink: "os" },
      headers: once(),
    });
    expect([test.status, (test.body["error"] as { message?: string })?.message]).toEqual([
      403,
      OS_OWNER_ONLY,
    ]);
    const webhook = await home.call("POST", "/api/v1/me/notifications/test", {
      secret: viewer.secret,
      body: { sink: "webhook" },
      headers: once(),
    });
    expect([webhook.status, (webhook.body["error"] as { message?: string })?.message]).toEqual([
      403,
      WEBHOOK_MANAGERS_ONLY,
    ]);
    const settings = await home.call("PUT", "/api/v1/notifications/settings", {
      secret: viewer.secret,
      body: { mutedGroups: ["ops"] },
      headers: once(),
    });
    expect(settings.status).toBe(403);
    const short = await home.call("PUT", "/api/v1/notifications/settings", {
      body: { webhookSigningSecret: "too-short" },
      headers: once(),
    });
    expect(short.status).toBe(400);
    const local = await home.call("PUT", "/api/v1/notifications/settings", {
      body: { webhookUrl: "https://127.0.0.1/hook" },
      headers: once(),
    });
    expect(local.status).toBe(400);
    expect(tree()).toEqual(before);
  });

  test("a write with a wrong code answers 400 and changes only the count of tries", async () => {
    const other = await home.member("Cody", "viewer");
    const address = ["cody", "example.test"].join("@");
    const now = Date.now();
    const record = { v: 1 as const, updatedAt: new Date(now).toISOString() };
    const kept = writeMemberRecord(
      home.t.hangarRoot,
      other.principal,
      withEmailCheck(
        { ...record, mutedGroups: ["ops"], sinks: { email: address } },
        other.principal,
        address,
        "123456",
        now,
      ),
    );
    if (!kept.ok) throw new Error(kept.reason);
    const file = join(home.t.hangarRoot, "notifications", "members", `${other.principal}.json`);
    const others = { mutedGroups: ["everything"], harnesses: { hrn_00000000000000a1: "off" } };
    let tries = 0;
    for (const send of [
      () =>
        home.call("PUT", "/api/v1/me/notifications", {
          secret: other.secret,
          body: { ...others, emailCode: "654321" },
          headers: once(),
        }),
      () =>
        home.call("PUT", "/api/notifications", {
          secret: other.secret,
          body: { mine: { ...others, emailCode: "654321" } },
        }),
    ]) {
      const answer = await send();
      tries += 1;
      expect([answer.status, JSON.stringify(answer.body)]).toEqual([
        400,
        expect.stringContaining("That code does not match the last one Home sent."),
      ]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        ...kept.record,
        emailCheck: { ...kept.record.emailCheck, tries },
      });
    }
  });

  test("a write with a wrong code beside Home's own fields leaves Home's block as it was", async () => {
    const file = join(home.t.hangarRoot, "settings.json");
    const address = ["owen", "example.test"].join("@");
    const members = join(home.t.hangarRoot, "notifications", "members");
    expect(
      (
        await home.call("PUT", "/api/notifications", {
          body: { mine: { sinks: { email: address } } },
        })
      ).status,
    ).toBe(200);
    const name = readdirSync(members).find((f) =>
      readFileSync(join(members, f), "utf8").includes(address),
    ) as string;
    const id = name.replace(/\.json$/, "");
    const record = JSON.parse(readFileSync(join(members, name), "utf8"));
    const kept = writeMemberRecord(
      home.t.hangarRoot,
      id,
      withEmailCheck(record, id, address, "123456", Date.now()),
    );
    if (!kept.ok) throw new Error(kept.reason);
    const read = () => (existsSync(file) ? readFileSync(file, "utf8") : null);
    const before = read();
    const homes = { mutedGroups: ["everything"], webhookUrl: "https://hooks.example.test/moved" };
    const refused = await home.call("PUT", "/api/notifications", {
      body: { ...homes, mine: { emailCode: "654321" } },
    });
    expect([refused.status, JSON.stringify(refused.body)]).toEqual([
      400,
      expect.stringContaining("That code does not match the last one Home sent."),
    ]);
    expect(read()).toBe(before);
    // And the other way round: a refused field of Home's uses up no try and keeps nothing.
    const mine = readFileSync(join(members, name), "utf8");
    const local = await home.call("PUT", "/api/notifications", {
      body: { ...homes, webhookUrl: "http://10.0.0.1/x", mine: { emailCode: "654321" } },
    });
    expect(local.status).toBe(400);
    expect([read(), readFileSync(join(members, name), "utf8")]).toEqual([before, mine]);
  });

  test("a test notice reaches the person who asked, in Home, under a receipt", async () => {
    const sent = await home.call("POST", "/api/v1/me/notifications/test", {
      secret: viewer.secret,
      body: { sink: "in-app" },
      headers: once(),
    });
    expect([200, 202]).toContain(sent.status);
    expect([sent.body["sink"], sent.body["sent"]]).toEqual(["in-app", true]);
    expect(sent.body["receipt"]).toBeDefined();
    const theirs = await home.call("GET", "/api/v1/me/notifications", { secret: viewer.secret });
    expect((theirs.body["last24h"] as { sent: number }).sent).toBeGreaterThanOrEqual(1);
    const owners = await home.call("GET", "/api/v1/me/notifications");
    expect((owners.body["last24h"] as { sent: number }).sent).toBe(0);
  });

  test("Home's block: changed by a manager, its URL shown only to managers, its secrets never", async () => {
    const signing = secretLike("signing");
    const password = secretLike("smtp");
    const url = "https://hooks.example.test/hangar";
    // Home's owner, signed in at Home: a personal token never changes Home's settings.
    const put = await home.call("PUT", "/api/v1/notifications/settings", {
      body: {
        webhookUrl: url,
        webhookSigningSecret: signing,
        smtp: {
          host: "smtp.example.test",
          port: 587,
          security: "starttls",
          from: ["home", "example.test"].join("@"),
          username: "home",
        },
        smtpPassword: password,
      },
      headers: once(),
    });
    expect([200, 202]).toContain(put.status);
    const answered = JSON.stringify(put.body);
    expect(answered).not.toContain(signing);
    expect(answered).not.toContain(password);

    const managers = await home.call("GET", "/api/v1/notifications/settings");
    expect(managers.body["webhookUrl"]).toBe(url);
    expect((managers.body["smtp"] as { host: string }).host).toBe("smtp.example.test");
    expect([managers.body["webhookSigned"], managers.body["smtpLogin"]]).toEqual([true, true]);
    const viewers = await home.call("GET", "/api/v1/notifications/settings", {
      secret: viewer.secret,
    });
    expect([viewers.body["webhookUrl"], viewers.body["smtp"]]).toEqual([null, null]);
    expect([viewers.body["webhookSet"], viewers.body["smtpSet"]]).toEqual([true, true]);
    for (const body of [managers.body, viewers.body]) {
      expect(JSON.stringify(body)).not.toContain(signing);
      expect(JSON.stringify(body)).not.toContain(password);
    }

    // The secrets are kept in Home's secrets folder, owner-only, and nowhere else Home writes.
    const secrets = join(home.t.hangarRoot, "secrets");
    expect(readFileSync(join(secrets, WEBHOOK_SIGNING_SECRET), "utf8")).toBe(signing);
    // Windows has no POSIX mode bits (ACLs carry the permission): owner read+write is what
    // is assertable there.
    const mode = statSync(join(secrets, SMTP_PASSWORD_SECRET)).mode;
    if (process.platform === "win32") expect(mode & 0o600).toBe(0o600);
    else expect(mode & 0o077).toBe(0);
    for (const [path, bytes] of tree()) {
      if (path.startsWith(secrets)) continue;
      expect(`${path}: ${bytes.includes(signing) || bytes.includes(password)}`).toBe(
        `${path}: false`,
      );
    }

    // Removing them is a null; the URL stays until it is cleared too.
    const cleared = await home.call("PUT", "/api/v1/notifications/settings", {
      body: { webhookSigningSecret: null, smtpPassword: null, smtp: null },
      headers: once(),
    });
    expect([200, 202]).toContain(cleared.status);
    const after = await home.call("GET", "/api/v1/notifications/settings");
    expect([after.body["webhookSigned"], after.body["smtpLogin"], after.body["smtp"]]).toEqual([
      false,
      false,
      null,
    ]);
    expect(after.body["webhookUrl"]).toBe(url);
  });
});

describe("what a person may send", () => {
  test("with Home's webhook set, a viewer's test is refused and posts nothing; a manager's posts once a minute", async () => {
    const url = "https://hooks.example.test/tested";
    const put = await home.call("PUT", "/api/v1/notifications/settings", {
      body: { webhookUrl: url },
      headers: once(),
    });
    expect([200, 202]).toContain(put.status);
    const sinks = await home.call("GET", "/api/v1/me/notifications", { secret: viewer.secret });
    expect(
      (sinks.body["sinks"] as Array<{ sink: string; available: boolean; reason: string }>).find(
        (row) => row.sink === "webhook",
      ),
    ).toMatchObject({ available: false, reason: WEBHOOK_MANAGERS_ONLY });

    const before = tree();
    const postsBefore = posted.length;
    for (let i = 0; i < 3; i++) {
      const refused = await home.call("POST", "/api/v1/me/notifications/test", {
        secret: viewer.secret,
        body: { sink: "webhook" },
        headers: once(),
      });
      expect([refused.status, (refused.body["error"] as { message?: string })?.message]).toEqual([
        403,
        WEBHOOK_MANAGERS_ONLY,
      ]);
    }
    expect(posted.length).toBe(postsBefore);
    expect(tree()).toEqual(before);

    const sent = await home.call("POST", "/api/v1/me/notifications/test", {
      body: { sink: "webhook" },
      headers: once(),
    });
    expect([sent.status, sent.body["sent"]]).toEqual([200, true]);
    expect(posted.slice(postsBefore)).toEqual([url]);
    const again = await home.call("POST", "/api/v1/me/notifications/test", {
      body: { sink: "webhook" },
      headers: once(),
    });
    expect([again.status, (again.body["error"] as { code?: string })?.code]).toEqual([
      429,
      "rate_limited",
    ]);
    expect(posted.slice(postsBefore)).toEqual([url]);
  });

  test("a read-only personal token changes no preferences and sends nothing", async () => {
    const before = tree();
    const address = ["someone", "example.test"].join("@");
    const put = await home.call("PUT", "/api/v1/me/notifications", {
      secret: reader.secret,
      body: { sinks: { email: address }, mutedGroups: ["everything"] },
      headers: once(),
    });
    const legacy = await home.call("PUT", "/api/notifications", {
      secret: reader.secret,
      body: { mine: { mutedGroups: ["everything"] } },
    });
    const cleared = await home.call("POST", "/api/notifications/clear", {
      secret: reader.secret,
      body: {},
    });
    const test = await home.call("POST", "/api/v1/me/notifications/test", {
      secret: reader.secret,
      body: { sink: "in-app" },
      headers: once(),
    });
    expect([put.status, legacy.status, cleared.status, test.status]).toEqual([403, 403, 403, 403]);
    expect((put.body["error"] as { message?: string })?.message).toBe(READ_ONLY_TOKEN);
    expect(JSON.stringify(legacy.body)).toContain(READ_ONLY_TOKEN);
    expect(tree()).toEqual(before);
    // It still reads.
    const read = await home.call("GET", "/api/v1/me/notifications", { secret: reader.secret });
    expect(read.status).toBe(200);
  });
});

describe("a webhook URL Home keeps but does not use", () => {
  const PARTS = ["hookuser", "hookpass"];

  for (const [what, url] of [
    ["on Home's own network", "http://192.168.1.20/hook"],
    ["with a name and password in it", `https://${PARTS.join(":")}@hooks.example.test/in`],
  ] as const) {
    test(`${what}: nothing goes there, its row says why, and no answer shows it`, async () => {
      const sentTo: string[] = [];
      const held = await v1Home({
        notificationSinks: {
          webhook: (_delivery, to) => {
            sentTo.push(to);
          },
        },
        prepare: ({ hangarRoot }) =>
          writeFileSync(
            join(hangarRoot, "settings.json"),
            JSON.stringify({
              version: 1,
              notifications: {
                webhookUrl: url,
                rules: [{ kind: "approval-parked", enabled: true, sinks: ["in-app", "webhook"] }],
              },
            }),
          ),
      });
      try {
        const file = () =>
          JSON.parse(readFileSync(join(held.t.hangarRoot, "settings.json"), "utf8")) as {
            notifications: Record<string, unknown>;
          };
        // A request Home's rule tells both the owner's list and the webhook of.
        await held.harness("asks", {
          approvals: [
            {
              id: "appr_00000000000000a1",
              toolName: "shell",
              input: { cmd: "ls" },
              inputHash: "0".repeat(64),
              runId: "run_00000000000000a1",
              sessionId: "sess_00000000000000aa",
              surface: "cli",
              createdAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
        });
        await held.t.server.scheduler.tick();
        const test = await held.call("POST", "/api/v1/me/notifications/test", {
          body: { sink: "webhook" },
          headers: once(),
        });
        expect(test.status).toBe(409);
        // A save from the page that names other fields, and one from the API.
        const page = await held.call("PUT", "/api/notifications", {
          body: { mutedGroups: ["ops"] },
        });
        const api = await held.call("PUT", "/api/v1/notifications/settings", {
          body: { mutedGroups: ["ops", "demo"] },
          headers: once(),
        });
        expect([page.status, api.status < 300]).toEqual([200, true]);
        expect(file().notifications).toMatchObject({
          webhookUrl: url,
          mutedGroups: ["ops", "demo"],
        });
        expect(file().notifications).not.toHaveProperty("webhookProblem");

        const view = await held.call("GET", "/api/notifications");
        const settings = await held.call("GET", "/api/v1/notifications/settings");
        const status = await held.call("GET", "/api/v1/notifications/status");
        const mine = await held.call("GET", "/api/v1/me/notifications");
        expect(view.body["badge"]).toBe(1);
        expect([view.body["webhookUrl"], view.body["webhookSet"]]).toEqual([null, true]);
        expect([settings.body["webhookUrl"], settings.body["webhookSet"]]).toEqual([null, true]);
        const why = settings.body["webhookProblem"];
        expect(typeof why).toBe("string");
        for (const rows of [
          view.body["sinkAvailability"],
          status.body["sinks"],
          mine.body["sinks"],
        ]) {
          const row = (rows as Array<{ sink: string; available: boolean; reason: string }>).find(
            (r) => r.sink === "webhook",
          );
          expect(row).toMatchObject({
            available: false,
            reason: `Home does not use the webhook URL it has stored. ${why}`,
          });
        }
        expect(sentTo).toEqual([]);
        const said = [test, page, api, view, settings, status, mine]
          .map((answer) => JSON.stringify(answer.body))
          .concat(held.t.warnings)
          .join("\n");
        expect(said).toContain("kept but not used");
        for (const part of [...PARTS, "192.168.1.20", "hooks.example.test"]) {
          expect(`${part}: ${said.includes(part)}`).toBe(`${part}: false`);
        }

        // Someone who does not manage Home's settings learns that it is not used, and no more.
        const viewer = await held.member("Viv", "viewer");
        const theirs = await Promise.all(
          [
            "/api/v1/notifications/settings",
            "/api/notifications",
            "/api/v1/notifications/status",
            "/api/v1/me/notifications",
          ].map((path) => held.call("GET", path, { secret: viewer.secret })),
        );
        expect(theirs.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
        expect(theirs[0]?.body).toMatchObject({
          webhookSet: true,
          webhookUrl: null,
          webhookProblem: "Home's webhook is not in use.",
        });
        for (const answer of theirs) expect(JSON.stringify(answer.body)).not.toContain(why);

        // Null clears it.
        const cleared = await held.call("PUT", "/api/v1/notifications/settings", {
          body: { webhookUrl: null },
          headers: once(),
        });
        expect([cleared.body["webhookSet"], cleared.body["webhookProblem"]]).toEqual([false, null]);
        expect(file().notifications["webhookUrl"]).toBeNull();
      } finally {
        await held.t.stop();
      }
    }, 20_000);
  }
});

describe("the sweep that tells people", () => {
  test("is one sweep named notifications, the attention area's, every 10 seconds", () => {
    const named = sweepsOf(HOME_AREAS).filter((sweep) => sweep.name === "notifications");
    expect(named).toHaveLength(1);
    const owners = HOME_AREAS.filter((area) =>
      (area.sweeps ?? []).some((sweep) => sweep.name === "notifications"),
    ).map((area) => area.area);
    expect(owners).toEqual(["attention"]);
    expect(named[0]?.everyMs).toBe(10_000);
  });
});
