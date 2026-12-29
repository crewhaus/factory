import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IngressSettings, writeOwnerBlock } from "@crewhaus/access-control";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import { configuredOf } from "@crewhaus/github-app";
import { createHomeSecrets } from "@crewhaus/secrets-manager";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import {
  type GithubCommandHome,
  type GithubPage,
  INGRESS_SETTINGS_REF,
  INGRESS_SET_KIND,
  INTEGRATIONS_RUNTIME,
  githubCommands,
  ingressSetBody,
} from "./areas/integrations";
import { syncEffects, unfinishedLines } from "./areas/lease-effects";
import { wireControl } from "./index";
import { IDENTITY, fakeProbe } from "./test-helpers";

const made: string[] = [];
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

async function home(over: Partial<GithubCommandHome> = {}) {
  const hangarRoot = temp("github-cmds-");
  const con = mintId("con");
  const line = {
    v: 1 as const,
    at: "2026-12-09T12:00:00.000Z",
    id: con,
    event: "added" as const,
    state: "creating" as const,
    kind: "github-app" as const,
    provider: "github" as const,
    owner: mintId("prn"),
    subjectDigest: await connectionSubjectDigest(hangarRoot, "github", `app:${con}`),
    access: "read" as const,
    issuesWrite: false,
    webhooks: false,
  };
  await appendConnection(hangarRoot, line);
  await appendConnection(hangarRoot, { ...line, event: "state", state: "connected", appId: 42 });
  await writeSubjects(
    hangarRoot,
    { con, subject: { label: "CrewHaus for acme", host: "github.com", slug: "crewhaus-for-acme" } },
    0,
  );
  const h: GithubCommandHome = {
    hangarRoot,
    secrets: await createHomeSecrets(hangarRoot),
    ports: {},
    harnesses: () => [],
    registered: () => [],
    homeOrigin: "http://127.0.0.1:7777",
    ...over,
  };
  return { h, con };
}

describe("the GitHub commands, refused before a receipt", () => {
  test("disconnect needs the app's name typed exactly", async () => {
    const { h, con } = await home();
    const plan = githubCommands().disconnect(h, con, "CrewHaus for acm");
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.field).toBe("confirmName");
    expect(githubCommands().disconnect(h, con, "CrewHaus for acme").ok).toBe(true);
    const unknown = githubCommands().disconnect(h, mintId("con"), "CrewHaus for acme");
    expect(!unknown.ok && unknown.refusal.code).toBe("not_found");
  });

  test("with the names unreadable, an app is disconnected by its id, and no server is guessed for it", async () => {
    const { h, con } = await home({ issuePage: () => "/oauth/github/go/x" });
    writeFileSync(join(h.hangarRoot, "connections", "subjects.json"), "{");
    const named = githubCommands().disconnect(h, con, "CrewHaus for acme");
    if (named.ok) throw new Error("refused");
    expect(named.refusal.message).toStartWith("Home cannot read the names of its connections: ");
    expect(named.refusal.message).toContain("Repair that file, or put back a copy of it.");
    expect(named.refusal.message).toContain(con);
    expect(githubCommands().disconnect(h, con, con).ok).toBe(true);
    const install = await githubCommands().installStart(h, con);
    if (install.ok) throw new Error("refused");
    expect(install.refusal.reason).toBe("subject_unreadable");
    expect(install.refusal.message).toEndWith("Repair that file, or put back a copy of it.");
    expect(install.refusal.message).not.toContain("isconnect");
  });

  test("with the app's server alone missing, its name and its id both disconnect it", async () => {
    const { h, con } = await home({ issuePage: () => "/oauth/github/go/x" });
    expect(githubCommands().disconnect(h, con, con).ok).toBe(false);
    await writeSubjects(h.hangarRoot, { con, subject: { label: "CrewHaus for acme" } }, 1);
    const install = await githubCommands().installStart(h, con);
    expect(!install.ok && install.refusal.message).toEndWith(
      `disconnect this app first: crewhaus github disconnect ${con} --confirm ${shellWord("CrewHaus for acme")}`,
    );
    for (const typed of ["CrewHaus for acme", con]) {
      expect(githubCommands().disconnect(h, con, typed).ok).toBe(true);
    }
    expect(githubCommands().disconnect(h, con, "CrewHaus for acm").ok).toBe(false);
  });

  test("a disconnect is run again while something of the app is left, and only then is it done", async () => {
    const { h, con } = await home();
    const asked = { target: `home/connection/${con}`, id: mintId("cmd") } as CommandReceipt;
    const seen = () =>
      INTEGRATIONS_RUNTIME.reconcilers?.["github.disconnect"]?.(asked, {
        hangarRoot: h.hangarRoot,
      } as never);
    expect(seen()).toBe("unknown");
    await h.secrets.rotate(`github-app.${con}.pem`, { newValue: "the app's key" });
    let locked = true;
    const store = {
      ...h.secrets,
      delete: (name: string) =>
        locked ? Promise.reject(new Error("the store is locked")) : h.secrets.delete(name),
    };
    const run = async (typed: string) => {
      const plan = githubCommands().disconnect({ ...h, secrets: store }, con, typed);
      if (!plan.ok) throw new Error(plan.refusal.message);
      return plan.effect(asked);
    };
    const first = await run("CrewHaus for acme");
    expect(first.settle.state).toBe("succeeded");
    expect(unfinishedLines(first.settle.effects)).toEqual([
      `Home's secret store did not delete the app's key, webhook secret, client secret. Home tries again while it runs. To try now: crewhaus github disconnect ${con} --confirm ${con}`,
    ]);
    // Its record is gone, and its key is not: that is not done.
    expect(seen()).toBe("unknown");
    const named = githubCommands().disconnect(h, con, "CrewHaus for acme");
    expect(!named.ok && named.refusal.message).toContain(`Type its id, ${con}, to finish`);
    const refusedKey = await githubCommands().replaceKey(h, con, "a key");
    expect(!refusedKey.ok && refusedKey.refusal.code).toBe("not_found");
    locked = false;
    const again = await run(con);
    expect(unfinishedLines(again.settle.effects)).toEqual([]);
    expect(seen()).toBe("done");
    const over = githubCommands().disconnect(h, con, con);
    expect(!over.ok && over.refusal.message).toBe("No GitHub App has that id.");
  });

  test("a key replaced after the app was disconnected is not kept, and the command fails", async () => {
    const { h, con } = await home();
    const asked = { target: `home/connection/${con}`, id: mintId("cmd") } as CommandReceipt;
    const key = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    }).privateKey;
    const replace = await githubCommands().replaceKey(h, con, key);
    const disconnect = githubCommands().disconnect(h, con, "CrewHaus for acme");
    if (!replace.ok || !disconnect.ok) throw new Error("refused");
    expect((await disconnect.effect(asked)).settle.state).toBe("succeeded");
    const late = await replace.effect(asked);
    expect(late.settle.state).toBe("failed");
    expect(JSON.stringify(late.value)).toContain("This app was disconnected before its key");
    expect(await configuredOf(h.secrets, con)).toEqual({
      pem: false,
      webhook: false,
      client: false,
    });
  }, 20_000); // It makes an RSA key, slow on a busy machine.

  test("a flow refused at another address names Home's other address only where Home may be opened there", async () => {
    for (const addressIsSet of [false, true]) {
      const { h, con } = await home({ issuePage: () => "/oauth/github/go/x", addressIsSet });
      const read = readSubjects(h.hangarRoot);
      if (read.state !== "present") throw new Error("no subjects");
      const subject = { ...read.subjects[con], label: "x", homeOrigin: "http://localhost:7777" };
      await writeSubjects(h.hangarRoot, { con, subject }, read.rev);
      const plan = await githubCommands().installStart(h, con);
      if (plan.ok) throw new Error("not refused");
      expect(plan.refusal.reason).toBe("other_address");
      expect(plan.refusal.message.includes("Open Home there to do this")).toBe(!addressIsSet);
      expect(plan.refusal.message).toContain(
        "change http://localhost:7777 to http://127.0.0.1:7777 in",
      );
    }
  });

  test("a sync's effects say what GitHub lists beyond what Home reads, and each token still valid, whether or not it failed", () => {
    const until = "2026-12-09T13:00:00.000Z";
    const answer = {
      installations: 1,
      repositories: 1000,
      cut: "GitHub lists more than Home reads.",
      left: [
        { harness: "hrn_0123456789abcdef", binding: "app", repo: "acme/widgets", until },
        {
          harness: "hrn_0123456789abcdef",
          binding: "docs",
          repo: "acme/docs",
          until,
          why: "Home's record cannot be read.",
        },
      ],
    };
    for (const problem of [undefined, "Home did not record repository 7."]) {
      const effects = syncEffects(
        { ...answer, ...(problem !== undefined ? { problem } : {}) },
        "home/connection/x",
      );
      expect(effects[0]).toMatchObject({
        kind: "sync",
        status: problem === undefined ? "done" : "failed",
      });
      expect(unfinishedLines(effects)).toEqual([
        "GitHub lists more than Home reads.",
        `GitHub did not confirm that app's token is over. It is valid until ${until}.`,
        `Home did not end docs's token: Home's record cannot be read. It is valid until ${until}.`,
      ]);
    }
  });

  test("starting an app needs Home's browser pages", async () => {
    const { h } = await home();
    const plan = await githubCommands().start(h, {
      access: "read",
      issuesWrite: false,
    } as never);
    expect(!plan.ok && plan.refusal.reason).toBe("not_served");
  });

  test("a refresh needs a harness Home lists there, and an installation binding; a key that is not an RSA key is refused", async () => {
    const harness = temp("github-harness-");
    const id = "hrn_0123456789abcdef";
    const unlisted = await home();
    const refused = githubCommands().refresh(unlisted.h, { id, dir: harness });
    expect(!refused.ok && refused.refusal.reason).toBe("harness_unregistered");
    // Listed under that id, but at another folder: still refused.
    const elsewhere = await home({ harnesses: () => [{ id, dir: temp("github-other-") }] });
    const moved = githubCommands().refresh(elsewhere.h, { id, dir: harness });
    expect(!moved.ok && moved.refusal.reason).toBe("harness_unregistered");
    // While Home cannot read its list, the folder may be on it: no command puts it there.
    const lost = await home({ listUnreadable: () => "/srv/harnesses.json" });
    const unread = githubCommands().refresh(lost.h, { id, dir: harness });
    expect(!unread.ok && unread.refusal).toEqual({
      code: "unavailable",
      reason: "registry_unreadable",
      message:
        "Home cannot read its list of harnesses. Repair it, or move it away to start a new list.",
      verb: null,
    });
    const { h, con } = await home({ harnesses: () => [{ id, dir: harness }] });
    const refresh = githubCommands().refresh(h, { id, dir: harness });
    expect(!refresh.ok && refresh.refusal.reason).toBe("needs_connection");
    const key = await githubCommands().replaceKey(h, con, ["-----BEGIN", "NOTHING-----"].join(" "));
    expect(!key.ok && key.refusal.field).toBe("privateKey");
  });

  test("linking an account needs the app's client secret in Home's store", async () => {
    const { h } = await home({ issuePage: () => "/oauth/github/go/x" });
    const plan = await githubCommands().linkStart(h, undefined, mintId("prn"));
    expect(!plan.ok && plan.refusal.reason).toBe("secret_missing");
    // A link is a member's: with nobody signed in, nothing is started.
    for (const nobody of [undefined, "local:#0"]) {
      const unsigned = await githubCommands().linkStart(h, undefined, nobody);
      expect(!unsigned.ok && unsigned.refusal).toMatchObject({
        code: "precondition_failed",
        reason: "sign_in_off",
        message: expect.stringContaining("this Home has sign-in turned off"),
      });
    }
  });

  test("a flow starts only where Home serves its pages, and answers its page's path alone", async () => {
    const without = await home();
    const commands = githubCommands();
    const prn = mintId("prn");
    for (const plan of [
      await commands.installStart(without.h, without.con),
      await commands.linkStart(without.h, undefined, prn),
    ]) {
      expect(!plan.ok && plan.refusal.reason).toBe("not_served");
    }
    const pages: GithubPage[] = [];
    const { h } = await home({
      issuePage: (page) => {
        pages.push(page);
        return "/oauth/github/form/abc";
      },
    });
    const plan = await commands.start(h, {
      account: "personal",
      access: "read",
      issuesWrite: false,
    });
    if (!plan.ok) throw new Error(plan.refusal.message);
    const { value } = await plan.effect({ id: mintId("cmd"), actor: prn } as CommandReceipt);
    expect(value).toMatchObject({ formUrl: "/oauth/github/form/abc" });
    const state = new URL(pages[0]?.target ?? "").searchParams.get("state") as string;
    expect(state.length).toBeGreaterThan(40);
    expect(JSON.stringify(value)).not.toContain(state);
  });
});

describe("Home's public address", () => {
  test("setting it is done while the settings hold exactly that, and asked about once they changed", async () => {
    const hangarRoot = temp("ingress-set-");
    const service = wireControl(
      {
        hangarRoot,
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity: IDENTITY,
        probe: fakeProbe(),
      },
      { mode: "direct" },
    );
    const settings = () => readFileSync(join(hangarRoot, "settings.json"), "utf8");
    const submitted = async (ingress?: IngressSettings) => {
      const answer = await service.commands.submit(
        {
          kind: INGRESS_SET_KIND,
          target: INGRESS_SETTINGS_REF,
          ledger: "workspace",
          via: "cli",
          body: ingressSetBody(ingress),
        },
        async () => {
          writeOwnerBlock(hangarRoot, "ingress", ingress);
          return { settle: { state: "succeeded" }, value: undefined };
        },
      );
      if (!answer.ok) throw new Error(answer.refusal.message);
      return answer.receipt;
    };
    const look = async (receipt: CommandReceipt) => {
      const before = settings();
      const seen = await INTEGRATIONS_RUNTIME.reconcilers?.[INGRESS_SET_KIND]?.(receipt, {
        hangarRoot,
        now: Date.now(),
      } as never);
      const ran = await INTEGRATIONS_RUNTIME.executors?.[INGRESS_SET_KIND]?.({
        receipt,
        harnessDir: hangarRoot,
      } as never);
      expect(settings()).toBe(before);
      return [seen, ran?.state];
    };
    const open = { publicUrl: "https://hooks.example.test", port: 4210, tunnel: "crewhaus-hooks" };
    expect(ingressSetBody(open)).toEqual({
      hostname: "hooks.example.test",
      tunnel: "crewhaus-hooks",
      port: 4210,
    });
    expect(ingressSetBody(undefined)).toEqual({ off: true });
    const set = await submitted(open);
    expect(await look(set)).toEqual(["done", "succeeded"]);
    for (const since of [
      { ...open, port: 4211 },
      { ...open, tunnel: "another" },
      { ...open, publicUrl: "https://other.example.test" },
      { publicUrl: open.publicUrl, port: open.port },
    ]) {
      writeOwnerBlock(hangarRoot, "ingress", since);
      expect(await look(set)).toEqual(["unknown", "unknown"]);
    }
    const closed = await submitted();
    expect(await look(closed)).toEqual(["done", "succeeded"]);
    expect(await look(set)).toEqual(["unknown", "unknown"]);
    // A block Home cannot use is neither what was set nor a closed address.
    writeOwnerBlock(hangarRoot, "ingress", { publicUrl: "http://hooks.example.test" });
    expect(await look(closed)).toEqual(["unknown", "unknown"]);
  });
});
