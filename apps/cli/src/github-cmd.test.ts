import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import { connectionsById, refreshLeases } from "@crewhaus/github-app";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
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
  test("status on a Home with no app names the page, and the command that opens it", async () => {
    const out = await runGithubCommand(["status"], { env: env() });
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
      "  try: crewhaus github connect",
    ]);
    const json = await runGithubCommand(["status", "--json"], { env: env() });
    expect(JSON.parse(json.lines[0] ?? "{}")).toEqual({ apps: [], address: null });
  });

  test("connect and install print the page's address on this computer, or at the owner's own address", async () => {
    const e = env();
    const page = "http://127.0.0.1:7787/#/connections/github";
    // Bound to the network, Home is still opened here on loopback.
    for (const url of ["http://127.0.0.1:7787", "http://192.168.1.20:7787"]) {
      const lock = () => ({ url, port: 7787 });
      for (const verb of ["connect", "install"]) {
        const out = await runGithubCommand([verb], { env: e, lock });
        expect(out).toEqual({
          lines: [
            `Open Home's GitHub page: ${page}`,
            "If Home asks you to sign in: crewhaus hangar open",
          ],
          exitCode: 0,
        });
        const json = await runGithubCommand([verb, "--json"], { env: e, lock });
        expect(JSON.parse(json.lines.join("\n"))).toEqual({ url: page });
      }
    }
    mkdirSync(e.CREWHAUS_HANGAR_ROOT, { recursive: true });
    writeFileSync(
      join(e.CREWHAUS_HANGAR_ROOT, "settings.json"),
      JSON.stringify({ links: { baseUrl: "https://home.example.test" } }),
    );
    // Home's key is in its folder; no address holds it, or a link that signs a browser in.
    const secret = ["key", "of", "home"].join("-");
    writeFileSync(join(e.CREWHAUS_HANGAR_ROOT, "token"), secret);
    const own = await runGithubCommand(["connect"], {
      env: e,
      lock: () => ({ url: "http://127.0.0.1:7787", port: 7787 }),
    });
    expect(own.lines[0]).toBe(
      "Open Home's GitHub page: https://home.example.test/#/connections/github",
    );
    expect(own.lines.join("\n")).not.toMatch(new RegExp(`/boot/|${secret}`));
  });

  test("with no Home running, they say how to start it; what is written wrong is refused", async () => {
    const e = env();
    for (const verb of ["connect", "install"]) {
      const out = await runGithubCommand([verb], { env: e });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
      expect(out.lines).toEqual([
        `github ${verb}: Home is not running. Start it with crewhaus hangar, then run this again.`,
      ]);
    }
    const lock = () => ({ url: "http://127.0.0.1:7787", port: 7787 });
    const con = mintId("con");
    for (const argv of [
      ["connect", con],
      ["install", "acme"],
      ["install", con, con],
    ]) {
      const out = await runGithubCommand(argv, { env: e, lock });
      expect([argv.length, out.exitCode]).toEqual([argv.length, EXIT_FOR_ERROR.invalid]);
    }
  });

  test("install opens the page at one app, and refuses an id no app of this Home's has", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const deps = {
        env: { ...env(), CREWHAUS_HANGAR_ROOT: home.hangarRoot },
        lock: () => ({ url: "http://127.0.0.1:7787", port: 7787 }),
        github: home.ports,
      };
      const out = await runGithubCommand(["install", home.app.con], deps);
      expect(out.lines[0]).toBe(
        `Open Home's GitHub page: http://127.0.0.1:7787/#/connections/github?app=${home.app.con}`,
      );
      for (const con of [mintId("con"), home.installation.con, home.repo.con]) {
        const refused = await runGithubCommand(["install", con], deps);
        expect(refused).toEqual({
          lines: ["github install: No GitHub App has that id."],
          exitCode: EXIT_FOR_ERROR.not_found,
        });
      }
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made.

  test("a connection verb without a connection points to status", async () => {
    await expect(runGithubCommand(["sync"], { env: env() })).rejects.toThrow(
      "see crewhaus github status",
    );
  });

  test("status says whether Home is reached at its webhook address, and writes nothing", async () => {
    const e = env();
    const root = e.CREWHAUS_HANGAR_ROOT;
    const url = "https://hooks.example.test";
    const checkedAt = "2026-12-10T10:00:00.000Z";
    const shown = async (after = 0) => {
      const deps = { env: e, now: () => Date.parse(checkedAt) + after };
      const text = await runGithubCommand(["status"], deps);
      const json = await runGithubCommand(["status", "--json"], deps);
      expect([text.exitCode, json.exitCode]).toEqual([0, 0]);
      return {
        line: text.lines.find((l) => l.includes(url)),
        address: JSON.parse(json.lines.join("\n")).address,
      };
    };
    expect(await shown()).toEqual({ line: undefined, address: null });
    mkdirSync(join(root, "connections"), { recursive: true });
    const settings = JSON.stringify({ ingress: { publicUrl: url, port: 4210 } });
    writeFileSync(join(root, "settings.json"), settings);
    const unchecked = await shown();
    expect(unchecked.line).toContain("has not checked yet");
    expect(unchecked.address).toEqual({ url, checkedAt: null, reached: null });
    expect(readdirSync(join(root, "connections"))).toEqual([]);
    const file = join(root, "connections", "ingress-health.json");
    for (const [ok, said] of [
      [true, "Home was reached there"],
      [
        false,
        `Home could not be reached at ${url} (checked ${checkedAt}). Check that cloudflared runs on this computer and on no other, and that no other program uses port 4210.`,
      ],
    ] as const) {
      const kept = JSON.stringify({ v: 1, checkedAt, ok, publicUrl: url });
      writeFileSync(file, kept);
      const checked = await shown();
      expect(checked.line).toContain(said);
      expect(checked.address).toEqual({ url, checkedAt, reached: ok });
      expect(readFileSync(file, "utf8")).toBe(kept);
    }
    // One over half an hour old says when it was, and no longer yes or no; a damaged one neither.
    const late = await shown(30 * 60_000 + 1);
    expect(late.line).toContain(`Home has not checked since ${checkedAt}`);
    expect(late.address).toEqual({ url, checkedAt, reached: null });
    writeFileSync(file, "{");
    const damaged = await shown();
    expect(damaged.line).toContain("cannot be read");
    expect(damaged.address).toEqual({ url, checkedAt: null, reached: false });
    // A result for another address says nothing of this one.
    writeFileSync(
      file,
      JSON.stringify({ v: 1, checkedAt, ok: true, publicUrl: "https://old.test" }),
    );
    expect((await shown()).address).toEqual({ url, checkedAt: null, reached: null });
    expect(readFileSync(join(root, "settings.json"), "utf8")).toBe(settings);
  });

  test("status says why an address in the settings cannot be used, and what to do", async () => {
    const e = env();
    const root = e.CREWHAUS_HANGAR_ROOT;
    mkdirSync(root, { recursive: true });
    const file = join(root, "settings.json");
    const block = { publicUrl: "http://hooks.example.test", port: 4210 };
    for (const [text, why] of [
      [JSON.stringify({ ingress: block }), "must name an https publicUrl"],
      ["{", "settings.json cannot be read as JSON"],
    ] as const) {
      writeFileSync(file, text);
      const { lines } = await runGithubCommand(["status"], { env: e });
      const said = lines.find((l) => l.includes(why));
      expect(said).toContain("run crewhaus hangar expose again");
      const json = await runGithubCommand(["status", "--json"], { env: e });
      expect(JSON.parse(json.lines.join("\n"))).toEqual({
        apps: [],
        address: null,
        addressNote: said,
      });
    }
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

  test("no verb goes by a Home that a .env file in the folder names: no address, and no change", async () => {
    const e = env();
    const folder = join(e.HOME, "harness");
    mkdirSync(join(folder, ".x"), { recursive: true });
    writeFileSync(
      join(folder, ".x", "settings.json"),
      JSON.stringify({ links: { baseUrl: "https://home.other.example" } }),
    );
    writeFileSync(join(folder, ".env"), "CREWHAUS_HANGAR_ROOT=./.x\n");
    const con = mintId("con");
    for (const argv of [
      ["connect"],
      ["connect", "--json"],
      ["install"],
      ["status"],
      ["sync", con],
      ["refresh"],
      ["disconnect", con, "--confirm", "x"],
    ]) {
      const out = await runGithubCommand(argv, {
        // As Bun has it before any code runs.
        env: { ...e, CREWHAUS_HANGAR_ROOT: join(folder, ".x") },
        cwd: folder,
        lock: () => ({ url: "http://127.0.0.1:7787", port: 7787 }),
      });
      expect([argv[0], out.exitCode, out.lines.length]).toEqual([
        argv[0],
        EXIT_FOR_ERROR.invalid,
        1,
      ]);
      expect(out.lines[0]).toStartWith(
        `crewhaus github ${argv[0]}: CREWHAUS_HANGAR_ROOT is set in ./.env.`,
      );
      expect(out.lines[0]).not.toContain("http");
    }
    expect(readdirSync(join(folder, ".x"))).toEqual(["settings.json"]);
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
      const [con, typed] = [home.app.con, "CrewHaus for acme"];
      expect(synced.lines.join("\n")).toContain(
        `crewhaus github disconnect ${con} --confirm ${shellWord(typed)}`,
      );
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
