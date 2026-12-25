/**
 * `crewhaus notify`, and what Home's notifications do with work given out from the
 * command line while Home was stopped: the person it was given to is told when Home
 * runs, deduplicated on a ledger a restart keeps, and nobody else is.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureAccessSetUp, openAccess } from "@crewhaus/access-control";
import type { NotificationSenders } from "@crewhaus/attention/notifications";
import { EXIT_FOR_ERROR, mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { bootTwinHome } from "./__test__/twin-home";
import { runInboxCommand } from "./inbox-cmd";
import { NOT_A_PERSON, runNotifyCommand } from "./notify-cmd";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const SAM = { username: "sam", hostname: "laptop" };
const KIM = { username: "kim", hostname: "laptop" };

let base: string;
let env: Record<string, string>;
let osCalls: number;

/** The credential the fixture spec's model uses. Home, booted here, reads this process's own. */
const CREDENTIAL = "ANTHROPIC_API_KEY";
const own = process.env[CREDENTIAL];

beforeEach(() => {
  Reflect.deleteProperty(process.env, CREDENTIAL);
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-notify-")));
  env = {
    CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
    HOME: base,
  };
  osCalls = 0;
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  if (own === undefined) Reflect.deleteProperty(process.env, CREDENTIAL);
  else process.env[CREDENTIAL] = own;
});

const hangarRoot = (): string => env["CREWHAUS_HANGAR_ROOT"] as string;

/** Sinks that record, so no test raises a real notification. */
const senders: NotificationSenders = {
  os: async () => {
    osCalls += 1;
    return { ok: true };
  },
  webhook: async () => ({ ok: true }),
};

/** The console's own sign-in modules, as a browser joining Home loads them. */
const consoleJs = async (name: string) =>
  import(
    join(
      dirname(Bun.resolveSync("@crewhaus/hangar-ui", import.meta.dir)),
      "..",
      "assets",
      "js",
      name,
    )
  );

type Seal = { seal: unknown; open(issued: unknown, op: string): Promise<string> };

const notify = (argv: readonly string[], as = SAM) =>
  runNotifyCommand(argv, { env, now: () => NOW, identity: as, senders, platform: "darwin" });

function harness(name: string): { readonly id: string; readonly dir: string } {
  const dir = join(base, "harnesses", name);
  mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    `name: ${name}\ntarget: cli\nagent:\n  model: claude-opus-5\n  instructions: help\n`,
  );
  const entry = openHangarRegistry({ env }).upsert({ dir, specName: name, target: "cli" });
  return { id: entry.id, dir };
}

function failRun(dir: string): void {
  const id = mintRunId({ now: NOW - 60_000 });
  for (const row of [
    { state: "running", at: new Date(NOW - 120_000).toISOString() },
    { state: "failed", at: new Date(NOW - 60_000).toISOString(), failureClass: "auth" },
  ]) {
    const written = append(runsLedger(dir), { id, trigger: { kind: "api" }, ...row });
    if (!written.ok) throw new Error(written.reason);
  }
}

/** Every path under `root` with its bytes, for a no-write check. */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const st = statSync(path);
      if (st.isDirectory()) {
        out[`${path}/`] = String(st.mtimeMs);
        walk(path);
      } else out[path] = `${readFileSync(path).toString("base64")}@${st.mtimeMs}`;
    }
  };
  walk(root);
  return out;
}

/** Every line of Home's delivery ledgers, one per person. */
function ledger(): Array<Record<string, unknown>> {
  const base = join(hangarRoot(), "notifications", "delivered");
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .sort()
    .flatMap((member) => {
      const dir = join(base, member);
      return readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .sort()
        .flatMap((name) =>
          readFileSync(join(dir, name), "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        );
    });
}

describe("crewhaus notify", () => {
  test("status and digest --preview write nothing; test sends one notice and adds one line", async () => {
    harness("alpha");
    const before = treeOf(base);
    const status = await notify(["status", "--json"]);
    expect(status.exitCode).toBe(0);
    const shown = JSON.parse(status.lines.join("\n")) as {
      service: { verb: string | null };
      home: { rules: Array<{ kind: string; enabled: boolean }>; webhookSet: boolean };
      you: { owner: boolean; sinks: Array<{ sink: string; available: boolean }> };
    };
    // A Home nobody has signed in to yet is its owner's.
    expect(shown.you.owner).toBe(true);
    expect(shown.home.webhookSet).toBe(false);
    expect(shown.you.sinks.find((s) => s.sink === "in-app")?.available).toBe(true);
    expect(shown.service.verb).toBe("crewhaus hangar install");
    expect((await notify(["status"])).lines.join("\n")).toContain("Where a notice can reach you:");
    const digest = await notify(["digest", "--preview"]);
    expect([digest.exitCode, digest.lines[0]]).toEqual([
      0,
      "You have no daily summary set; set one in Home, under Settings. As it would go now:",
    ]);
    expect(treeOf(base)).toEqual(before);

    const sent = await notify(["test", "--sink", "os", "--json"]);
    expect(JSON.parse(sent.lines.join("\n"))).toEqual({ sink: "os", sent: true });
    expect(osCalls).toBe(1);
    expect(ledger().map((l) => [l["reason"], l["sink"], l["outcome"]])).toEqual([
      ["test", "os", "sent"],
    ]);
    expect(JSON.parse((await notify(["status", "--json"])).lines.join("\n")).you.last24h).toEqual({
      sent: 1,
      failed: 0,
      truncated: false,
    });
    // A second test inside the minute is refused, and sends nothing.
    const again = await notify(["test", "--sink", "os"]);
    expect([again.exitCode, again.lines[0]]).toEqual([
      EXIT_FOR_ERROR.rate_limited,
      "One test a minute on each sink: try again in a minute.",
    ]);
    expect(osCalls).toBe(1);
  });

  test("a sink that cannot carry a notice, or one that is not a sink, is refused and writes nothing", async () => {
    const before = treeOf(base);
    const webhook = await notify(["test", "--sink", "webhook"]);
    expect([webhook.exitCode, webhook.lines]).toEqual([
      EXIT_FOR_ERROR.conflict,
      ["no webhook URL is configured"],
    ]);
    const pigeon = await notify(["test", "--sink", "pigeon"]);
    expect(pigeon.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    const bare = await notify(["digest"]);
    expect(bare.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(treeOf(base)).toEqual(before);
  });

  test("a stored webhook URL Home does not use is said to be so, with why, and never shown", async () => {
    const parts = ["hookuser", "hookpass"];
    const url = `https://${parts.join(":")}@hooks.example.test/in`;
    mkdirSync(hangarRoot(), { recursive: true });
    writeFileSync(
      join(hangarRoot(), "settings.json"),
      JSON.stringify({ version: 1, notifications: { webhookUrl: url } }),
    );
    const before = treeOf(base);
    const text = (await notify(["status"])).lines.join("\n");
    expect(text).toContain("  Webhook: set, but not used");
    expect(text).toContain(
      "no: Home does not use the webhook URL it has stored. The webhook URL must not carry",
    );
    const json = (await notify(["status", "--json"])).lines.join("\n");
    const shown = JSON.parse(json) as {
      home: { webhookSet: boolean };
      you: { sinks: Array<{ sink: string; available: boolean; reason: string }> };
    };
    expect(shown.home.webhookSet).toBe(true);
    const row = shown.you.sinks.find((s) => s.sink === "webhook");
    expect(row?.available).toBe(false);
    const test = await notify(["test", "--sink", "webhook"]);
    expect([test.exitCode, test.lines]).toEqual([EXIT_FOR_ERROR.conflict, [row?.reason as string]]);
    expect(treeOf(base)).toEqual(before);
    // A test on another sink goes out, and its warning does not quote the URL either.
    const os = (await notify(["test", "--sink", "os", "--json"])).lines.join("\n");
    expect(JSON.parse(os)).toMatchObject({ sent: true });
    for (const said of [text, json, test.lines.join("\n"), os]) {
      for (const part of [...parts, "hooks.example.test"]) expect(said).not.toContain(part);
    }
  });

  test("a user who is no one in Home's records sees Home's settings only, and is sent nothing", async () => {
    const set = await ensureAccessSetUp(hangarRoot(), {
      localActor: "local:sam@laptop",
      now: () => NOW - 86_400_000,
    });
    if (!set.ok) throw new Error(set.reason);
    const before = treeOf(base);
    const status = await notify(["status", "--json"], KIM);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.lines.join("\n")).you).toBeNull();
    expect((await notify(["status"], KIM)).lines).toContain(NOT_A_PERSON);
    const sent = await notify(["test", "--sink", "os"], KIM);
    expect([sent.exitCode, sent.lines]).toEqual([EXIT_FOR_ERROR.forbidden, [NOT_A_PERSON]]);
    expect(osCalls).toBe(0);
    expect(treeOf(base)).toEqual(before);
    // The owner, at the same computer, is told on this computer.
    expect((await notify(["test", "--sink", "os"])).exitCode).toBe(0);
    expect(osCalls).toBe(1);
  });
});

describe("work given out while Home was stopped", () => {
  const toldAlone = async (atHome: boolean, inTerminal: boolean): Promise<void> => {
    if (atHome) process.env[CREDENTIAL] = "set";
    if (inTerminal) env[CREDENTIAL] = "set";
    const a = harness("alpha");
    failRun(a.dir);
    const set = await ensureAccessSetUp(hangarRoot(), {
      localActor: "local:sam@laptop",
      now: () => NOW - 86_400_000,
    });
    if (!set.ok) throw new Error(set.reason);
    const access = openAccess(hangarRoot(), {
      now: () => NOW - 3_600_000,
      harnesses: () => [{ ...a, groups: [] }],
    });
    // Two people join, each from an invite, while Home runs.
    let home = bootTwinHome(() => NOW, base);
    const join = async (name: string): Promise<{ principal: string; session: string }> => {
      const invite = await access.createInvite(
        { principal: set.result.owner },
        { role: "operator", scope: "home" },
      );
      if (!invite.ok) throw new Error(invite.reason);
      const key = (await (await consoleJs("sign-in.js")).makeDeviceKey()) as {
        deviceJwk: unknown;
      };
      const seal = (await (await consoleJs("sealed.js")).makeSeal()) as Seal;
      const res = await fetch(`${home.server.url}/api/v1/auth/accept-invite`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: invite.result.code,
          displayName: name,
          deviceJwk: key.deviceJwk,
          seal: seal.seal,
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status !== 200) throw new Error(`accept-invite: ${JSON.stringify(body)}`);
      return {
        principal: body["principal"] as string,
        session: await seal.open(body["issued"], "auth.acceptInvite"),
      };
    };
    let olly: { principal: string; session: string };
    let vic: { principal: string; session: string };
    try {
      olly = await join("Olly");
      vic = await join("Vic");
    } finally {
      await home.stop();
    }

    // Home is stopped: the item is given to Olly from the command line.
    const listed = await runInboxCommand(["list", "--json"], {
      env,
      now: () => NOW,
      identity: SAM,
    });
    const items = (
      JSON.parse(listed.lines.join("\n")) as { items: Array<{ ref: string; kind: string }> }
    ).items;
    // The run that failed on its credentials.
    const failed = items.filter((item) => item.kind === "credential");
    expect(failed).toHaveLength(1);
    const ref = (failed[0] as { ref: string }).ref;
    const id = ref.slice(ref.lastIndexOf("/") + 1);
    const given = await runInboxCommand(["assign", id, "--to", olly.principal], {
      env,
      now: () => NOW,
      identity: SAM,
    });
    expect(given.exitCode).toBe(0);
    expect(ledger()).toEqual([]);

    home = bootTwinHome(() => NOW, base);
    try {
      await home.server.scheduler.tick();
      const seen = async (session: string) => {
        const res = await fetch(`${home.server.url}/api/notifications`, {
          headers: { authorization: `Bearer ${session}` },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { inApp: Array<{ ref: string | null }> };
        return body.inApp.filter((d) => d.ref === id);
      };
      expect(await seen(olly.session)).toHaveLength(1);
      expect(await seen(vic.session)).toEqual([]);
      const assigned = ledger().filter((l) => l["reason"] === "assigned");
      expect(assigned.map((l) => [l["member"], l["sink"], l["outcome"]])).toEqual([
        [olly.principal, "in-app", "sent"],
      ]);
      // The next tick tells no one again.
      await home.server.scheduler.tick();
      expect(ledger().filter((l) => l["reason"] === "assigned")).toHaveLength(1);
    } finally {
      await home.stop();
    }
    // Nor does a restart.
    home = bootTwinHome(() => NOW, base);
    try {
      await home.server.scheduler.tick();
      expect(ledger().filter((l) => l["reason"] === "assigned")).toHaveLength(1);
    } finally {
      await home.stop();
    }
  };

  // The item has one id wherever its credential is set, so Home knows what a terminal gave out.
  test("its assignee is told when Home runs, and no one else is", () => toldAlone(false, false), {
    timeout: 60_000,
  });
  test("so it is with the credential set only for Home", () => toldAlone(true, false), {
    timeout: 60_000,
  });
  test("so it is with the credential set only in the terminal", () => toldAlone(false, true), {
    timeout: 60_000,
  });
});
