import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseProbe } from "@crewhaus/control-records";
import {
  LEASE_BUSY_EXIT,
  _releaseHeldLeasesForTest,
  holdCliMutatingLease,
  holdsCliMutatingLease,
  homeLeaseOf,
  takeLeaseRef,
  withCliMutatingLease,
} from "./mutating-lease";

const dirs: string[] = [];
afterEach(() => {
  _releaseHeldLeasesForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ALIVE: LeaseProbe = { isAlive: () => true, startTimeMs: () => undefined };

function harness(withRun = true): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-lease-"));
  dirs.push(dir);
  if (withRun) mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
  return dir;
}

const leaseFile = (dir: string): string =>
  join(dir, ".crewhaus", "run", "control", "leases", "mutating.json");

/** Home holding the harness, as its job runner would. */
function heldByHome(dir: string, leaseRef = "home-lease-ref"): void {
  mkdirSync(join(dir, ".crewhaus", "run", "control", "leases"), { recursive: true });
  writeFileSync(
    leaseFile(dir),
    `${JSON.stringify({
      v: 1,
      pid: 4242,
      host: hostname(),
      head: "server",
      kind: "eval",
      acquiredAt: "2026-11-11T00:00:00.000Z",
      leaseRef,
    })}\n`,
  );
}

function fakeSleep(): {
  readonly sleep: (ms: number) => Promise<void>;
  readonly polls: () => number;
} {
  let polls = 0;
  return {
    sleep: async () => {
      polls += 1;
    },
    polls: () => polls,
  };
}

describe("the CLI's mutating lease", () => {
  test("a held lease: it waits, then refuses naming the holder, with exit 53, and runs nothing", async () => {
    const dir = harness();
    heldByHome(dir);
    const time = fakeSleep();
    let ran = false;
    const answer = await withCliMutatingLease(
      dir,
      "optimize",
      () => {
        ran = true;
      },
      { env: {}, probe: ALIVE, sleep: time.sleep, waitMs: 1000 },
    );
    expect(ran).toBe(false);
    expect(time.polls()).toBe(4);
    if (answer.ok) throw new Error("it must refuse");
    expect(answer.exitCode).toBe(53);
    expect(LEASE_BUSY_EXIT).toBe(53);
    const text = answer.lines.join("\n");
    expect(text).toContain("Home's eval job (pid 4242");
    expect(text).not.toContain("`crewhaus eval`");
    expect(text).toContain("pid 4242");
    expect(text).toContain("since 2026-11-11T00:00:00.000Z");
  });

  test("the lease its parent holds: CREWHAUS_LEASE_REF matching it runs at once", async () => {
    const dir = harness();
    heldByHome(dir, "parent-ref");
    const before = readFileSync(leaseFile(dir), "utf8");
    const time = fakeSleep();
    const answer = await withCliMutatingLease(dir, "eval", () => "ran", {
      env: { CREWHAUS_LEASE_REF: "parent-ref" },
      probe: ALIVE,
      sleep: time.sleep,
    });
    expect(answer).toEqual({ ok: true, value: "ran" });
    expect(time.polls()).toBe(0);
    expect(readFileSync(leaseFile(dir), "utf8")).toBe(before);
  });

  test("a ref that names another lease is no pass: it waits like anyone", async () => {
    const dir = harness();
    heldByHome(dir, "parent-ref");
    const time = fakeSleep();
    const answer = await withCliMutatingLease(dir, "eval", () => "ran", {
      env: { CREWHAUS_LEASE_REF: "some-other-ref" },
      probe: ALIVE,
      sleep: time.sleep,
      waitMs: 500,
    });
    expect(answer.ok).toBe(false);
    expect(time.polls()).toBeGreaterThan(0);
  });

  test("a harness with no .crewhaus/run runs, and the lease creates nothing", async () => {
    const dir = harness(false);
    const answer = await withCliMutatingLease(dir, "compile", () => "ran", {
      env: {},
      probe: ALIVE,
    });
    expect(answer).toEqual({ ok: true, value: "ran" });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a free harness: the lease is held while it runs and released after", async () => {
    const dir = harness();
    let during: Record<string, unknown> | undefined;
    const answer = await withCliMutatingLease(
      dir,
      "dream run",
      () => {
        during = JSON.parse(readFileSync(leaseFile(dir), "utf8")) as Record<string, unknown>;
        return 7;
      },
      { env: {}, probe: ALIVE },
    );
    expect(answer).toEqual({ ok: true, value: 7 });
    expect(during?.["head"]).toBe("cli");
    expect(during?.["kind"]).toBe("dream run");
    expect(during?.["pid"]).toBe(process.pid);
    expect(existsSync(leaseFile(dir))).toBe(false);
  });

  test("this process already holding it: a nested verb runs without waiting on itself", async () => {
    const dir = harness();
    const time = fakeSleep();
    const answer = await withCliMutatingLease(
      dir,
      "eval suite",
      () =>
        withCliMutatingLease(dir, "eval", () => "inner", {
          env: {},
          probe: ALIVE,
          sleep: time.sleep,
          waitMs: 500,
        }),
      { env: {}, probe: ALIVE },
    );
    expect(answer).toEqual({ ok: true, value: { ok: true, value: "inner" } });
    expect(time.polls()).toBe(0);
  });

  test("held for the process: a refusal prints the holder and exits 53", async () => {
    const dir = harness();
    heldByHome(dir);
    const written: string[] = [];
    const exits: number[] = [];
    await holdCliMutatingLease(dir, "compile", {
      env: {},
      probe: ALIVE,
      sleep: fakeSleep().sleep,
      waitMs: 0,
      writeErr: (text) => written.push(text),
      exit: ((code: number) => {
        exits.push(code);
      }) as (code: number) => never,
    });
    expect(exits).toEqual([53]);
    expect(written.join("")).toContain("another change is running on this harness");
  });

  test("held for the process: a free harness is taken and kept", async () => {
    const dir = harness();
    await holdCliMutatingLease(dir, "compile", { env: {}, probe: ALIVE });
    const lease = JSON.parse(readFileSync(leaseFile(dir), "utf8")) as Record<string, unknown>;
    expect(lease["kind"]).toBe("compile");
    // A second verb in the same process does not wait on its own lease.
    const again = await withCliMutatingLease(dir, "eval", () => "ran", {
      env: {},
      probe: ALIVE,
      waitMs: 0,
    });
    expect(again).toEqual({ ok: true, value: "ran" });
  });
});

describe("the lease's name is for the job's own command", () => {
  test("once taken, the command still runs under the lease, and its environment names none", async () => {
    const dir = harness();
    heldByHome(dir, "parent-ref");
    const env: Record<string, string | undefined> = { CREWHAUS_LEASE_REF: "parent-ref" };
    takeLeaseRef(env);
    expect(env).toEqual({ CREWHAUS_LEASE_REF: "" });
    const time = fakeSleep();
    const answer = await withCliMutatingLease(dir, "eval", () => "ran", {
      env,
      probe: ALIVE,
      sleep: time.sleep,
    });
    expect(answer).toEqual({ ok: true, value: "ran" });
    expect(time.polls()).toBe(0);
    expect(holdsCliMutatingLease(dir, env)).toBe(true);
    expect(homeLeaseOf(dir, env, ALIVE)?.kind).toBe("eval");
    // Another harness is not held by it.
    const other = harness();
    heldByHome(other, "other-ref");
    expect(holdsCliMutatingLease(other, env)).toBe(false);
  });

  test("an environment that names none is left as it is", () => {
    for (const env of [{}, { CREWHAUS_LEASE_REF: "" }]) {
      const before = { ...env };
      takeLeaseRef(env);
      expect(env).toEqual(before);
    }
  });

  test("on the real command line, a program the harness's own code starts finds no lease name", async () => {
    const dir = harness();
    writeFileSync(join(dir, "crewhaus.yaml"), "name: leased\ntarget: channel\n");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "daemon.ts"), "process.exit(0);\n");
    // A folder's env file does not name one either.
    writeFileSync(join(dir, ".env"), "CREWHAUS_LEASE_REF=from-the-file\n");
    const seen = join(dir, "seen.txt");
    const hook = [
      "/bin/sh",
      "-c",
      `printf '[%s]' "\${CREWHAUS_LEASE_REF-unset}" > '${seen}'; exit 1`,
    ];
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { postCompile: hook } } }),
    );
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "index.ts"), "daemon", "start", dir],
      {
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: dir,
          CREWHAUS_HANGAR_ROOT: join(dir, "hangar"),
          CREWHAUS_REGISTRY_ROOT: join(dir, "registry"),
          CREWHAUS_NO_REGISTRY: "1",
          CREWHAUS_LEASE_REF: "the-lease",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(`${out}${err}`).toContain("postCompile");
    expect(readFileSync(seen, "utf8")).toBe("[]");
  }, 60_000); // starts the command line

  test("on the real command line, git and what the repository runs for it find no lease name", async () => {
    const dir = harness();
    const spec =
      "name: leased\ntarget: cli\nagent: {model: claude-opus-4-7, instructions: Help.}\n";
    writeFileSync(join(dir, "crewhaus.yaml"), spec);
    writeFileSync(join(dir, "next.yaml"), spec.replace("Help.", "Help kindly."));
    const seen = join(dir, "seen.txt");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // It answers that this is a repository, and stops at the next step.
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s[%s]\\n' "$1" "\${CREWHAUS_LEASE_REF-unset}" >> '${seen}'\n[ "$1" = rev-parse ] && echo true && exit 0\nexit 1\n`,
      { mode: 0o755 },
    );
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "index.ts"), "propose", "next.yaml"],
      {
        cwd: dir,
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          HOME: dir,
          CREWHAUS_HANGAR_ROOT: join(dir, "hangar"),
          CREWHAUS_REGISTRY_ROOT: join(dir, "registry"),
          CREWHAUS_NO_REGISTRY: "1",
          CREWHAUS_LEASE_REF: "the-lease",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(err).toContain("git checkout");
    expect(readFileSync(seen, "utf8").trim().split("\n").slice(-2)).toEqual([
      "rev-parse[]",
      "checkout[]",
    ]);
  }, 60_000); // starts the command line

  test("every program the command line starts is given its environment as it is now", () => {
    const files = readdirSync(import.meta.dir).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    let seen = 0;
    const without: string[] = [];
    // Every name the command line starts a program by.
    const starters = ["spawn", "spawnSync"];
    for (const name of files) {
      const text = readFileSync(join(import.meta.dir, name), "utf8");
      const { imports } = new Bun.Transpiler({ loader: "ts" }).scan(text);
      if (imports.some((i) => /^(?:node:)?child_process$/.test(i.path))) {
        const names = /import \{([^}]*)\} from "node:child_process";/.exec(text)?.[1] ?? "none";
        for (const each of names.split(","))
          expect([name, starters]).toEqual([name, expect.arrayContaining([each.trim()])]);
      }
      // `runToEnd` hands on `process.env` as it is now when it is given none.
      seen += [...text.matchAll(/(?<![\w.])runToEnd\(/g)].length;
      for (const start of text.matchAll(/(?<![\w.])(?:Bun\.)?spawn(?:Sync)?\(/g)) {
        seen += 1;
        let end = start.index + start[0].length;
        for (let depth = 1; depth > 0 && end < text.length; end += 1) {
          if ("([{".includes(text[end] as string)) depth += 1;
          else if (")]}".includes(text[end] as string)) depth -= 1;
        }
        const call = text.slice(start.index, end);
        if (!/\benv\b/.test(call)) without.push(`${name}: ${call.split("\n")[0]}`);
      }
    }
    expect(seen).toBeGreaterThan(12);
    // These run nothing of a harness: a browser opened at an address, the terminal's own
    // settings, and `tar`, which packs a backup.
    expect(without.sort()).toEqual([
      'hangar-cmd.ts: spawn(cmd, [url], { stdio: "ignore", detached: true })',
      'people-cmd.ts: spawnSync("stty", [setting], { stdio: ["inherit", "ignore", "ignore"] })',
      'services-cmd.ts: spawn(cmd as string, [...prefix, url], { stdio: "ignore", detached: true })',
      'state-backup.ts: Bun.spawn(["tar", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })',
    ]);
  });
});
