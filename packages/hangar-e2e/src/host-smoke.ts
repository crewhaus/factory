/**
 * The host smoke: a resident Home on a real machine keeps a daemon running.
 *
 * `bun src/host-smoke.ts` (the `host-smoke` workflow runs it on Linux and macOS). In a
 * fresh `HOME`, with the source CLI and a credential-free stand-in daemon bundle:
 *
 * 1. `crewhaus hangar serve --resident` starts, on loopback only.
 * 2. Two daemons start through Home's API. One is stopped by hand.
 * 3. The running daemon is killed with SIGKILL: Home starts it again inside its crash
 *    window, under a new pid.
 * 4. The resident Home restarts: the daemon a person wanted running is running, and the
 *    one stopped by hand stays stopped.
 *
 * Every child is ours, by pid; nothing is killed by name. Exits 0 when every step held.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFixtureHarness } from "@crewhaus/hangar-server";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import { childEnv, crewhausArgv, sandboxToken } from "./system";

/** How long Home gets for each step: a wait on a condition, never a timing assertion. */
const STEP_BOUND_MS = 90_000;

const sandbox = mkdtempSync(join(tmpdir(), "crewhaus-host-smoke-"));
const env = childEnv(sandbox);
const hangarRoot = resolveHangarRoot(env);
const logs = join(sandbox, "logs");
mkdirSync(logs, { recursive: true });

/** A daemon bundle that needs no credential: it stays up until it is signalled. */
function standInHarness(name: string): string {
  const dir = makeFixtureHarness(join(sandbox, name), {
    specName: name,
    target: "managed",
    specExtra: "tenants:\n  - {id: acme, budget: {maxInputTokens: 1000, maxOutputTokens: 1000}}",
  });
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "daemon.ts"), "setInterval(() => {}, 1_000);\n");
  writeFileSync(
    join(dir, "dist", "package.json"),
    JSON.stringify({ name: "crewhaus-compiled-bundle", crewhaus: { specHash: "smoke" } }),
  );
  return dir;
}

function say(line: string): void {
  process.stdout.write(`host-smoke: ${line}\n`);
}

async function until<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + STEP_BOUND_MS;
  for (;;) {
    const got = await probe().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`gave up waiting: ${what}`);
    await Bun.sleep(500);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Resident = { readonly pid: number; readonly url: string; stop(): Promise<number> };

/** Start the resident Home and wait for its lock to name where it listens. */
async function startResident(round: number): Promise<Resident> {
  const out = Bun.file(join(logs, `resident-${round}.log`));
  const child = Bun.spawn([...crewhausArgv(), "hangar", "serve", "--resident", "--port", "0"], {
    env: { ...env },
    cwd: sandbox,
    stdout: out,
    stderr: out,
  });
  const url = await until("the resident Home's lock", async () => {
    const lock = JSON.parse(readFileSync(join(hangarRoot, "hangar.lock"), "utf8")) as {
      pid?: number;
      url?: string;
      mode?: string;
    };
    return lock.pid === child.pid && lock.mode === "resident" && lock.url ? lock.url : undefined;
  });
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url)) throw new Error(`Home listens on ${url}`);
  return {
    pid: child.pid,
    url: url.replace(/\/$/, ""),
    stop: async () => {
      child.kill("SIGTERM");
      return await child.exited;
    },
  };
}

async function api(home: Resident, method: string, path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${home.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${sandboxToken(env)}`,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** The daemon's pid as Home's supervisor reports it, when it is alive. */
async function daemonPid(home: Resident, id: string): Promise<number | undefined> {
  const body = await api(home, "GET", `/api/h/${id}/proc`);
  const pid = (body["pid"] ?? (body["snapshot"] as Record<string, unknown> | undefined)?.["pid"]) as
    | number
    | undefined;
  return typeof pid === "number" && alive(pid) ? pid : undefined;
}

let resident: Resident | undefined;
const started: number[] = [];
let failed = false;
try {
  const keepDir = standInHarness("smoke-keep");
  const stopDir = standInHarness("smoke-stop");
  const registry = openHangarRegistry({ root: env["CREWHAUS_REGISTRY_ROOT"] as string, env });
  const keep = registry.upsert({ dir: keepDir, specName: "smoke-keep", target: "managed" });
  const stop = registry.upsert({ dir: stopDir, specName: "smoke-stop", target: "managed" });

  resident = await startResident(1);
  say(`resident Home ${resident.pid} at ${resident.url}`);

  await api(resident, "POST", `/api/h/${keep.id}/proc/start`);
  await api(resident, "POST", `/api/h/${stop.id}/proc/start`);
  const first = await until("the daemon to start", () => daemonPid(resident as Resident, keep.id));
  const other = await until("the second daemon", () => daemonPid(resident as Resident, stop.id));
  started.push(first, other);
  say(`daemons ${first} and ${other} running`);
  await api(resident, "POST", `/api/h/${stop.id}/proc/stop`);
  await until("the hand-stopped daemon to exit", async () => (alive(other) ? undefined : true));

  process.kill(first, "SIGKILL");
  const again = await until("Home to start the killed daemon again", async () => {
    const pid = await daemonPid(resident as Resident, keep.id);
    return pid !== undefined && pid !== first ? pid : undefined;
  });
  started.push(again);
  say(`killed ${first}; Home started it again as ${again}`);

  const code = await resident.stop();
  say(`resident Home stopped (exit ${code})`);
  resident = await startResident(2);
  const after = await until("the wanted daemon to be running after Home restarts", () =>
    daemonPid(resident as Resident, keep.id),
  );
  started.push(after);
  // Give a wrong restart its chance: the hand-stopped one must still be stopped after.
  await Bun.sleep(10_000);
  const stray = await daemonPid(resident, stop.id);
  if (stray !== undefined) throw new Error(`the hand-stopped daemon is running again as ${stray}`);
  say(`after the restart the wanted daemon runs (${after}) and the stopped one stays stopped`);
} catch (err) {
  failed = true;
  process.stderr.write(`host-smoke: FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
  for (const name of ["resident-1.log", "resident-2.log"]) {
    try {
      process.stderr.write(`--- ${name}\n${readFileSync(join(logs, name), "utf8")}\n`);
    } catch {
      // Not started.
    }
  }
} finally {
  if (resident !== undefined) await resident.stop();
  for (const pid of started) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(sandbox, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
