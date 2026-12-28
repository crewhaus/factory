/**
 * Who may change and hear Home's notifications, over HTTP: Home's fields take managing
 * Home's settings, whatever their value; its secrets go in under names the masker hides;
 * only a person sets or tests addresses; an item about people is told only to someone the
 * people domain releases it to; and a receiver that never answers holds up neither the next
 * sweeps nor a request.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { notificationsLedger } from "@crewhaus/attention/notifications";
import { IDEMPOTENCY_HEADER, mintId } from "@crewhaus/control-contract";
import { listClaims } from "@crewhaus/control-records";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { maskDeep } from "../mask";
import {
  type HomeNotificationsService,
  NOT_A_PERSON,
  READ_ONLY_TOKEN,
} from "../notification-ports";
import type { Delivery } from "../notifications";
import type { BootOptions } from "../testkit";
import { HOME_ATTENTION } from "./attention";
import type { V1Handler } from "./context";

const HOOK = "https://hooks.example.test/home";
const homes: V1Home[] = [];
const endings: Array<() => void> = [];
afterEach(async () => {
  for (const end of endings.splice(0)) end();
  while (homes.length > 0) await (homes.pop() as V1Home).t.stop();
});
async function boot(opts: BootOptions = {}): Promise<V1Home> {
  const home = await v1Home(opts);
  homes.push(home);
  return home;
}

const once = (): Record<string, string> => ({ [IDEMPOTENCY_HEADER]: mintId("cmd") });

/** Home's settings, its members' files, its notification claims and its secrets, as bytes. */
function kept(home: V1Home): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    if (statSync(at).isDirectory()) for (const name of readdirSync(at)) walk(join(at, name));
    else out.set(at, readFileSync(at, "latin1"));
  };
  for (const name of ["settings.json", "notifications", "secrets"]) {
    walk(join(home.t.hangarRoot, name));
  }
  return out;
}

const reasonOf = (body: Record<string, unknown>) =>
  (body["error"] as { reason?: string } | undefined)?.reason;

/** One parked request, as its harness writes it. */
const parked = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `appr_${String(n).padStart(16, "0")}`,
  toolName: "shell",
  input: { cmd: `ls ${n}` },
  inputHash: String(n).padStart(64, "0"),
  runId: `run_${String(n).padStart(16, "0")}`,
  sessionId: `sess_${"a".repeat(16)}`,
  surface: "cli",
  createdAt: new Date(Date.now() - 60_000 * n).toISOString(),
  ...over,
});

describe("Home's notification fields", () => {
  test("take managing Home's settings, whatever the value, with or without mine beside them", async () => {
    const home = await boot();
    const viewer = await home.member("Vic", "viewer");
    const set = await home.call("PUT", "/api/notifications", { body: { webhookUrl: HOOK } });
    expect(set.status).toBe(200);
    const own = { mutedGroups: ["ops"] };
    expect(
      (
        await home.call("PUT", "/api/notifications", {
          secret: viewer.secret,
          body: { mine: own },
        })
      ).status,
    ).toBe(200);
    const before = kept(home);
    const rules = (await home.call("GET", "/api/notifications")).body["rules"];
    const answers: string[] = [];
    for (const fields of [
      { webhookUrl: HOOK },
      { webhookUrl: "https://hooks.example.test/other" },
      { webhookUrl: null },
      { webhookUrl: 7 },
      { rules },
    ]) {
      for (const body of [fields, { ...fields, mine: { mutedGroups: ["changed"] } }]) {
        const res = await home.call("PUT", "/api/notifications", { secret: viewer.secret, body });
        // Beside its own receipt, an answer says the same whatever was asked.
        const { receipt: _receipt, ...answer } = res.body;
        answers.push(`${res.status} ${JSON.stringify(answer)}`);
      }
    }
    expect(answers[0]).toStartWith("403 ");
    expect(answers[0]).toContain("home.settings.manage");
    expect([...new Set(answers)]).toEqual([answers[0] as string]);
    expect(kept(home)).toEqual(before);
    // A manager's save of what is already set is a save.
    const same = await home.call("PUT", "/api/notifications", { body: { webhookUrl: HOOK } });
    expect(same.status).toBe(200);
  }, 20_000);
});

describe("the secrets Home's settings take", () => {
  test("are masked by their names alone, and no other name is taken for them", async () => {
    const signing = ["plain", "words", "for", "signing"].join(" ");
    const login = ["plain", "words", "for", "mail"].join(" ");
    const masked = maskDeep({
      webhookSigningSecret: signing,
      smtpPassword: login,
      mutedGroups: ["ops"],
    }) as Record<string, unknown>;
    expect(masked["mutedGroups"]).toEqual(["ops"]);
    expect(Object.keys(masked).sort()).toEqual([
      "mutedGroups",
      "smtpPassword",
      "webhookSigningSecret",
    ]);
    expect(JSON.stringify(masked)).not.toContain("plain words");

    const home = await boot();
    const before = kept(home);
    for (const name of ["webhookSigning", "smtpPass"]) {
      const res = await home.call("PUT", "/api/v1/notifications/settings", {
        body: { [name]: signing, mutedGroups: ["ops"] },
        headers: once(),
      });
      expect([name, res.status]).toEqual([name, 400]);
    }
    expect(kept(home)).toEqual(before);
    expect(existsSync(join(home.t.hangarRoot, "secrets", "notifications.webhook-signing"))).toBe(
      false,
    );
  }, 20_000);
});

describe("only a person sets or tests addresses", () => {
  test("a service is refused on every way in, a member's own token is not", async () => {
    const posted: string[] = [];
    const home = await boot({
      notificationSinks: { webhook: (_delivery, url) => void posted.push(url) },
    });
    const h = await home.harness("told", { approvals: [parked(1)] });
    const member = await home.member("Mia", "operator");
    const reader = await home.member("Rex", "operator", { readOnly: true });
    const service = await home.service("bot", [h.id], {
      permissions: ["home.read", "self.preferences", "h.read"],
    });
    /** The four ways in, each with a body that is well formed. */
    const ways = async (secret: string) => {
      const mine = { mutedGroups: ["ops"] };
      const call = home.call;
      return {
        preferences: await call("PUT", "/api/v1/me/notifications", {
          secret,
          body: mine,
          headers: once(),
        }),
        test: await call("POST", "/api/v1/me/notifications/test", {
          secret,
          body: { sink: "in-app" },
          headers: once(),
        }),
        mine: await call("PUT", "/api/notifications", { secret, body: { mine } }),
        clear: await call("POST", "/api/notifications/clear", { secret, body: {} }),
      };
    };
    const before = kept(home);
    const asService = await ways(service.secret);
    for (const [way, res] of Object.entries(asService)) {
      expect(`${way} ${res.status}`).toBe(`${way} 403`);
      expect(JSON.stringify(res.body)).toContain(NOT_A_PERSON);
    }
    expect(reasonOf(asService.preferences.body)).toBe("not_a_person");
    expect(reasonOf(asService.test.body)).toBe("not_a_person");
    const asReader = await ways(reader.secret);
    for (const [way, res] of Object.entries(asReader)) {
      expect(`${way} ${res.status}`).toBe(`${way} 403`);
      expect(JSON.stringify(res.body)).toContain(READ_ONLY_TOKEN);
    }
    expect(reasonOf(asReader.preferences.body)).toBe("read_only_token");
    expect(kept(home)).toEqual(before);
    expect(posted).toEqual([]);

    for (const [way, res] of Object.entries(await ways(member.secret))) {
      expect(`${way} ${res.status}`).toBe(`${way} 200`);
    }
    expect(
      existsSync(join(home.t.hangarRoot, "notifications", "members", `${member.principal}.json`)),
    ).toBe(true);

    // Putting an item off for itself is not a notification setting, so a service may do it.
    const items = await home.call("GET", `/api/v1/attention?harness=${h.id}`);
    const [item] = items.body["items"] as Array<{ ref: string }>;
    const snoozed = await home.call("POST", `/api/v1/me/attention/${item?.ref}/snooze`, {
      secret: service.secret,
      body: { harness: h.id, until: new Date(Date.now() + 3_600_000).toISOString() },
      headers: once(),
    });
    expect([snoozed.status, reasonOf(snoozed.body)]).toEqual([200, undefined]);
  }, 30_000);
});

describe("a member removed between the route's own check and the write", () => {
  /** A Home, and the notifications service its routes use. */
  async function bootWithService() {
    const handlers = HOME_ATTENTION.handlers as Record<string, V1Handler>;
    const status = handlers["notifications.status"] as V1Handler;
    let service: HomeNotificationsService | undefined;
    const looked = spyOn(handlers, "notifications.status").mockImplementation((ctx) => {
      service = ctx.deps.notifications;
      return status(ctx);
    });
    try {
      const home = await boot();
      expect((await home.call("GET", "/api/v1/notifications/status")).status).toBe(200);
      if (service === undefined) throw new Error("the routes have no notifications service");
      return { home, service };
    } finally {
      looked.mockRestore();
    }
  }
  const refused = { ok: false as const, status: 403, reason: NOT_A_PERSON };

  test("is refused by both routes that write their own record, and the command is rejected", async () => {
    const { home, service } = await bootWithService();
    const member = await home.member("Mia", "operator");
    const write = spyOn(service, "writeMine").mockReturnValue(refused);
    const headers = once();
    const put = () =>
      home.call("PUT", "/api/v1/me/notifications", {
        secret: member.secret,
        body: { mutedGroups: ["ops"] },
        headers,
      });
    const res = await put();
    expect([res.status, reasonOf(res.body)]).toEqual([403, "not_a_person"]);
    expect(JSON.stringify(res.body)).toContain(NOT_A_PERSON);
    // Sent again, the same command answers with its receipt: it was settled as rejected.
    expect((await put()).body["receipt"]).toMatchObject({ state: "rejected" });
    expect(write).toHaveBeenCalledTimes(1);
    const legacy = await home.call("PUT", "/api/notifications", {
      secret: member.secret,
      body: { mine: { mutedGroups: ["ops"] } },
    });
    expect(legacy.status).toBe(403);
    expect(write).toHaveBeenCalledTimes(2);

    const clear = spyOn(service, "clear").mockReturnValue(refused);
    const cleared = await home.call("POST", "/api/notifications/clear", {
      secret: member.secret,
      body: {},
    });
    expect(cleared.status).toBe(403);
    expect(JSON.stringify(cleared.body)).toContain(NOT_A_PERSON);
    expect(clear).toHaveBeenCalledTimes(1);
  }, 20_000);
});

describe("an item about people", () => {
  test("is told only to the decider the people domain releases it to, and never posted", async () => {
    let released = "";
    const people: DomainChecker = (request) =>
      request.principal.id === released && request.ref?.kind === "attention"
        ? { allow: true, grant: "test-people-rule" }
        : { allow: false, needs: request.permission, role: null };
    const posted: Delivery[] = [];
    let clock = Date.now();
    const home = await boot({
      now: () => clock,
      domains: { people },
      notificationSinks: { webhook: (delivery) => void posted.push(delivery) },
    });
    const set = await home.call("PUT", "/api/notifications", {
      body: {
        webhookUrl: HOOK,
        rules: [{ kind: "approval-parked", enabled: true, sinks: ["in-app", "webhook"] }],
      },
    });
    expect(set.status).toBe(200);
    const first = await home.member("Ann", "maintainer");
    const second = await home.member("Bo", "maintainer");
    let n = 0;
    // Each of the two is released once, so neither order of the people told matters.
    for (const [allowed, other] of [
      [first, second],
      [second, first],
    ] as const) {
      released = allowed.principal;
      n += 1;
      const h = await home.harness(`people-${n}`, {
        approvals: [parked(2 * n, { sensitivity: "people" }), parked(2 * n + 1)],
      });
      await home.sync();
      clock += 10_000;
      await home.t.server.scheduler.tick();
      const heard = async (secret: string): Promise<string[]> => {
        const list = await home.call("GET", "/api/notifications", { secret });
        return (list.body["inApp"] as Delivery[])
          .filter((d) => d.harnessId === h.id)
          .map((d) => String(d.ref))
          .sort();
      };
      const [theirs, others] = [await heard(allowed.secret), await heard(other.secret)];
      expect([theirs.length, others.length]).toEqual([2, 1]);
      const about = theirs.find((ref) => !others.includes(ref)) as string;
      // Its other reader's skipped rows, and Home's webhook, know nothing of it either.
      const view = await home.call("GET", "/api/notifications", { secret: other.secret });
      expect(JSON.stringify(view.body)).not.toContain(about);
      const refs = posted.filter((d) => d.harnessId === h.id).map((d) => d.ref);
      expect(refs).toEqual(others);
      // Once it is released to nobody, their list and their badge leave it out as well.
      const mine = async () => {
        const { body } = await home.call("GET", "/api/notifications", { secret: allowed.secret });
        return { badge: body["badge"] as number, text: JSON.stringify(body) };
      };
      const before = await mine();
      expect(before.text).toContain(about);
      released = "";
      const after = await mine();
      expect(after.text).not.toContain(about);
      expect(after.badge).toBeLessThan(before.badge);
      expect(await heard(allowed.secret)).toEqual(others);
    }
  }, 30_000);
});

describe("a receiver that never answers", () => {
  test("holds up neither the next sweeps nor a save, and a stop waits for it", async () => {
    let clock = Date.now();
    let answer: () => void = () => {};
    let asked = 0;
    const home = await boot({
      now: () => clock,
      notificationSinks: {
        webhook: () => {
          asked += 1;
          return new Promise<void>((resolve) => {
            answer = resolve;
          });
        },
      },
    });
    endings.push(() => answer());
    await home.harness("slow", { approvals: [parked(1)] });
    const ran: string[][] = [];
    const save = await home.call("PUT", "/api/notifications", {
      body: {
        webhookUrl: HOOK,
        rules: [{ kind: "approval-parked", enabled: true, sinks: ["in-app", "webhook"] }],
      },
    });
    expect([save.status, asked]).toEqual([200, 1]);
    expect(save.body["badge"]).toBe(1);
    for (let i = 0; i < 2; i++) {
      clock += 10_000;
      const tick = await home.t.server.scheduler.tick();
      expect(tick.skipped).toEqual([]);
      ran.push(tick.ran.filter((name) => name === "reconcile" || name === "notifications"));
    }
    expect(ran).toEqual([
      ["reconcile", "notifications"],
      ["reconcile", "notifications"],
    ]);
    // Asked once, claimed once: the owner's own line and the one post.
    expect(asked).toBe(1);
    const claims = listClaims(notificationsLedger(home.t.hangarRoot), "try");
    expect(claims.ok ? claims.names : []).toHaveLength(2);

    // While it is on its way out a stopping Home still holds its port; then it lets go.
    const stopping = home.t.server.stop();
    await home.t.server.scheduler.idle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await home.call("GET", "/api/notifications")).status).toBe(200);
    answer();
    await stopping;
    const sent = listClaims(notificationsLedger(home.t.hangarRoot), "sent");
    expect(sent.ok ? sent.names : []).toHaveLength(2);
  }, 30_000); // each tick waits out its whole budget for the held post
});
