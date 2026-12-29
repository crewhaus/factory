import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { connectionsById, refreshLeases } from "@crewhaus/github-app";
import {
  HARNESS_ID,
  REVOKE,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../../packages/github-app/src/test-helpers";
import { fakeGitHub } from "../../../packages/service-fakes/src/index";
import { atDispatch } from "./__test__/at-dispatch";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runGithubCommand } from "./github-cmd";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "github-cmd-"));
  made.push(root);
  return { CREWHAUS_HANGAR_ROOT: join(root, "hangar"), HOME: root, ...extra };
}

describe("crewhaus github", () => {
  test("status on a Home with no app says why, and names no verb that cannot connect it", async () => {
    const out = await runGithubCommand(["status"], { env: env() });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("GitHub is not connected");
    expect(out.lines.join("\n")).not.toContain("crewhaus github connect");
    const json = await runGithubCommand(["status", "--json"], { env: env() });
    expect(JSON.parse(json.lines[0] ?? "{}")).toEqual({ apps: [] });
  });

  test("connect and install say this version has no page for them, and exit unsupported", async () => {
    for (const verb of ["connect", "install"]) {
      const out = await runGithubCommand([verb], { env: env() });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.unsupported);
      expect(out.lines.join("\n")).toContain("this version of Home does not have");
    }
  });

  test("a connection verb without a connection points to status", async () => {
    await expect(runGithubCommand(["sync"], { env: env() })).rejects.toThrow(
      "see crewhaus github status",
    );
  });

  test("refresh for a folder Home does not list mints nothing", async () => {
    const e = env();
    const dir = mkdtempSync(join(tmpdir(), "github-cmd-unlisted-"));
    made.push(dir);
    writeFileSync(join(dir, "crewhaus.yaml"), "name: unlisted\n");
    const out = await runGithubCommand(["refresh", "--harness", dir], { env: e });
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(out.lines.join("\n")).toContain("Home does not list this harness here");
  });

  test("an agent's tool cannot run the writes", async () => {
    for (const argv of [["sync", "con_x"], ["refresh"], ["disconnect", "con_x"]]) {
      const started = env({ [AGENT_TOOL_ENV]: "1" });
      const out = await atDispatch(["github", ...argv], started, () =>
        runGithubCommand(argv, { env: started }),
      );
      expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.forbidden]);
      expect(out.lines.join("\n")).toContain("started by an agent's tool");
    }
  });

  test("disconnect without the app's name typed exactly is refused, and the app stays", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const state = () => {
        const byId = connectionsById(home.hangarRoot);
        return typeof byId === "string" ? byId : byId.get(home.app.con)?.state;
      };
      const asked = fake.requests().length;
      for (const typed of [[], ["--confirm", "CrewHaus for acm"]]) {
        const out = await runGithubCommand(["disconnect", home.app.con, ...typed], {
          env: { ...env(), CREWHAUS_HANGAR_ROOT: home.hangarRoot },
          github: home.ports,
        });
        expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
        expect(out.lines.join("\n")).toContain("Type the app's name exactly");
        expect(state()).toBe("connected");
      }
      expect(fake.requests().length).toBe(asked);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("the command an app with no readable server prints disconnects it, run as printed", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const deps = { env: { ...env(), CREWHAUS_HANGAR_ROOT: home.hangarRoot }, github: home.ports };
      const names = join(home.hangarRoot, "connections", "subjects.json");
      const text = readFileSync(names, "utf8");
      const run = (argv: string[]) => runGithubCommand(argv, deps);
      // Names that cannot be read are repaired; the app is not given up for that.
      writeFileSync(names, "{");
      const unread = await run(["sync", home.app.con]);
      expect(unread.exitCode).not.toBe(0);
      expect(unread.lines.join("\n")).toContain("Repair that file, or put back a copy of it.");
      expect(unread.lines.join("\n")).not.toContain("github disconnect");
      const body = JSON.parse(text);
      Reflect.deleteProperty(body.subjects[home.app.con], "host");
      writeFileSync(names, JSON.stringify(body));
      const synced = await run(["sync", home.app.con]);
      const printed = synced.lines
        .join("\n")
        .match(/crewhaus github disconnect (con_\w+) --confirm '([^']+)'/);
      expect(printed?.slice(1)).toEqual([home.app.con, "CrewHaus for acme"]);
      const [, con, typed] = printed as unknown as [string, string, string];
      const done = await run(["disconnect", con, "--confirm", typed]);
      expect(done.exitCode).toBe(0);
      const byId = connectionsById(home.hangarRoot);
      expect(typeof byId !== "string" && byId.get(con)?.state).toBe("removed");
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a sync that is not done says what it did not read, and each token still valid", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      await refreshLeases({ ...seeded, harnesses: [{ id: HARNESS_ID, dir: seeded.harnessDir }] });
      fake.uninstall(seeded.installation.id);
      fake.install(seeded.app.appId, { account: "acme-two", repos: ["acme-two/tools"] });
      const { home } = interrupting(seeded, {
        match: (method, path) => REVOKE(method, path) || path === "/installation/repositories",
        answer: () => new Response(null, { status: 503 }),
      });
      const out = await runGithubCommand(["sync", home.app.con], {
        env: { ...env(), CREWHAUS_HANGAR_ROOT: home.hangarRoot },
        github: home.ports,
      });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
      expect(out.lines[0]).toStartWith(
        "github sync: not done: GitHub did not list the repositories of acme-two: ",
      );
      expect(out.lines[0]).toEndWith("Run the sync again.");
      expect(out.lines[1]).toBe(
        `  GitHub did not confirm that app's token is over. It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
      );
      expect(out.lines.at(-1)).toMatch(/^ {2}receipt cmd_/);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a disconnect names each token GitHub did not confirm, and until when it is valid", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      await refreshLeases({ ...seeded, harnesses: [{ id: HARNESS_ID, dir: seeded.harnessDir }] });
      const { home } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 503 }),
      });
      const out = await runGithubCommand(
        ["disconnect", home.app.con, "--confirm", "CrewHaus for acme"],
        { env: { ...env(), CREWHAUS_HANGAR_ROOT: home.hangarRoot }, github: home.ports },
      );
      expect(out.exitCode).toBe(0);
      expect(out.lines[1]).toBe(
        `  GitHub did not confirm that app's token is over. It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
      );
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
});
