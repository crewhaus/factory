import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  writeSubjects,
} from "@crewhaus/control-records";
import { createHomeSecrets } from "@crewhaus/secrets-manager";
import { type GithubCommandHome, type GithubPage, githubCommands } from "./areas/integrations";
import { syncEffects, unfinishedLines } from "./areas/lease-effects";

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
    expect(!named.ok && named.refusal.message).toContain(`Type its id, ${con}`);
    expect(githubCommands().disconnect(h, con, con).ok).toBe(true);
    const install = githubCommands().installStart(h, mintId("prn"), con);
    expect(!install.ok && install.refusal.reason).toBe("subject_unreadable");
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
    const plan = await githubCommands().start(h, mintId("prn"), {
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
    const { h, con } = await home({ harnesses: () => [{ id, dir: harness }] });
    const refresh = githubCommands().refresh(h, { id, dir: harness });
    expect(!refresh.ok && refresh.refusal.reason).toBe("needs_connection");
    const key = await githubCommands().replaceKey(h, con, ["-----BEGIN", "NOTHING-----"].join(" "));
    expect(!key.ok && key.refusal.field).toBe("privateKey");
  });

  test("linking an account needs the app's client secret in Home's store", async () => {
    const { h } = await home({ issuePage: () => "/oauth/github/go/x" });
    const plan = await githubCommands().linkStart(h, mintId("prn"), undefined);
    expect(!plan.ok && plan.refusal.reason).toBe("secret_missing");
  });

  test("a flow starts only where Home serves its pages, and answers its page's path alone", async () => {
    const without = await home();
    const commands = githubCommands();
    const prn = mintId("prn");
    for (const plan of [
      await commands.installStart(without.h, prn, without.con),
      await commands.linkStart(without.h, prn, undefined),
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
    const plan = await commands.start(h, prn, {
      account: "personal",
      access: "read",
      issuesWrite: false,
    });
    if (!plan.ok) throw new Error(plan.refusal.message);
    const { value } = await plan.effect({ id: mintId("cmd") } as CommandReceipt);
    expect(value).toMatchObject({ formUrl: "/oauth/github/form/abc" });
    const state = new URL(pages[0]?.target ?? "").searchParams.get("state") as string;
    expect(state.length).toBeGreaterThan(40);
    expect(JSON.stringify(value)).not.toContain(state);
  });
});
