/**
 * The libraries under `src/lib`, tested on their own, because each one holds
 * a distinction the tools are built on and a tool-level test would only show
 * it indirectly:
 *
 *   - which freshness states are VERDICTS and which are not,
 *   - which condition a store file is in, as opposed to what it contains,
 *   - what a hook declaration PARSES to, as opposed to how it is spelled,
 *   - which machine-wide file each root resolves to,
 *   - which environment variables a spawned compile can see.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { resolveHangarRoot as registryHangarRoot } from "@crewhaus/harness-registry";
import type { BundleFreshness } from "@crewhaus/harness-supervisor";
import { classify, spawnEnv } from "./lib/bundle";
import { countByState, filterJobs, parseIsoInstant, probeLedger, sortJobs } from "./lib/jobs";
import { mutationBlockedBy, probeRegistryFile } from "./lib/registry";
import { probeName } from "./lib/result";
import { jobLedgerPath, registryFilePath, resolveHangarRoot } from "./lib/roots";
import {
  managerBlock,
  parseDeclaration,
  probeCommand,
  probeSettings,
  splitWarning,
  withHook,
} from "./lib/settings";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "crewhaus-tool-fleet-lib-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const freshness = (state: BundleFreshness["state"], exact = false): BundleFreshness => ({
  state,
  exact,
  label: `label for ${state}`,
});

// ---------------------------------------------------------------------------
// freshness → verdict
// ---------------------------------------------------------------------------

test("every freshness state maps to exactly one verdict, and neither unknown state is fresh", () => {
  const mapped = (
    ["fresh", "stale", "approximate-fresh", "approximate-stale", "unstamped", "unknown"] as const
  ).map((state) => ({ state, ...classify(freshness(state)) }));
  console.log(
    `VERDICTS ${JSON.stringify(mapped.map((m) => [m.state, m.verdict, m.wouldRecompile]))}`,
  );
  expect(mapped.map((m) => m.verdict)).toEqual([
    "fresh",
    "stale",
    "fresh",
    "stale",
    // The two that a caller must never read as "the bundle is current".
    "undetermined",
    "undetermined",
  ]);
  // And the prediction of what compileIfStale would do: NOT the same set as
  // "not fresh", which is the whole trap — an undetermined bundle is never
  // recompiled by it, so reporting its success as freshness is a lie.
  expect(mapped.filter((m) => m.wouldRecompile).map((m) => m.state)).toEqual([
    "stale",
    "approximate-stale",
  ]);
});

test("classify carries the library's own exactness and stamp through untouched", () => {
  const view = classify({ ...freshness("fresh", true), compiledWith: "0.6.0" });
  expect(view).toEqual({
    state: "fresh",
    verdict: "fresh",
    exact: true,
    label: "label for fresh",
    wouldRecompile: false,
    compiledWith: "0.6.0",
  });
  // An approximate verdict says so, so a caller can tell a proven answer
  // from a mtime guess.
  expect(classify(freshness("approximate-fresh")).exact).toBe(false);
});

// ---------------------------------------------------------------------------
// the machine roots
// ---------------------------------------------------------------------------

test("the machine roots come from the environment, and the hangar root nests under the registry root", () => {
  const env = { CREWHAUS_REGISTRY_ROOT: "/srv/reg" };
  expect(registryFilePath(env)).toBe(path.join("/srv/reg", "harnesses.json"));
  // One resolver for the CLI, these tools and the floor: the identity test below holds it.
  expect(resolveHangarRoot(env)).toBe(path.join("/srv/reg", "hangar"));
  expect(jobLedgerPath(env)).toBe(path.join("/srv/reg", "hangar", "jobs.jsonl"));
  expect(resolveHangarRoot({ ...env, CREWHAUS_HANGAR_ROOT: "/srv/hangar" })).toBe("/srv/hangar");
  // No env at all: the documented default, under the home directory.
  expect(registryFilePath({})).toBe(path.join(homedir(), ".crewhaus", "harnesses.json"));
});

test("the hangar root is the registry package's resolver itself, not a copy of it", () => {
  // The CLI and the runtime-state floor resolve Hangar's directory with the same
  // function, so a copy reintroduced here, however faithful today, fails.
  expect(resolveHangarRoot).toBe(registryHangarRoot);
});

// ---------------------------------------------------------------------------
// store conditions
// ---------------------------------------------------------------------------

test("probeRegistryFile keeps absent, unparseable and not-a-file apart", () => {
  const file = path.join(tmp, "harnesses.json");
  expect(probeRegistryFile(file).state).toBe("absent");

  writeFileSync(file, '{"v":2,"harnesses":[{"id":"hrn_00000000000000aa"}],"groups":[]}');
  const ok = probeRegistryFile(file);
  expect(ok.state).toBe("ok");
  // The RAW row count, so "the file has rows but the API returned none" is
  // visible rather than invisible.
  expect(ok.rawHarnessCount).toBe(1);

  writeFileSync(file, "[1,2,3]");
  expect(probeRegistryFile(file).state).toBe("unparseable");
  writeFileSync(file, "{oops");
  expect(probeRegistryFile(file).state).toBe("unparseable");

  const asDir = path.join(tmp, "dir-registry");
  mkdirSync(asDir);
  expect(probeRegistryFile(asDir).state).toBe("not-a-file");
});

test("only an absent or parsed registry lets a mutation through", () => {
  const codes = (["absent", "ok", "unparseable", "not-a-file", "unreadable"] as const).map(
    (state) => {
      const blocked = mutationBlockedBy({ state, path: "/x" });
      return [state, blocked.ok ? "allowed" : blocked.code];
    },
  );
  console.log(`MUTATION_GATE ${JSON.stringify(codes)}`);
  expect(codes).toEqual([
    ["absent", "allowed"],
    ["ok", "allowed"],
    ["unparseable", "refused"],
    ["not-a-file", "unreadable"],
    ["unreadable", "unreadable"],
  ]);
  const refused = mutationBlockedBy({ state: "unparseable", path: "/x", detail: "not valid JSON" });
  expect(refused.ok).toBe(false);
  if (!refused.ok) {
    // The reason has to name what would happen, not just say no: the write
    // that follows is the one that would replace every row in the file.
    expect(refused.reason).toContain("heals it on the next write");
    expect(refused.reason).toContain("not an empty registry");
  }
});

test("probeLedger and probeName answer absent and unreadable differently", () => {
  const ledger = path.join(tmp, "jobs.jsonl");
  expect(probeLedger(ledger).state).toBe("absent");
  writeFileSync(ledger, '{"jobId":"a"}\n');
  const ok = probeLedger(ledger);
  expect(ok.state).toBe("ok");
  expect(ok.bytes).toBe(14);

  // A dangling symlink: `existsSync` says false (it follows the link), and
  // that is exactly the case that must not read as "there is nothing here".
  const dangling = path.join(tmp, "dangling");
  symlinkSync(path.join(tmp, "nowhere"), dangling);
  const probed = probeName("dangling", dangling);
  expect(probed.ok && probed.value).toBe("symlink");
});

// ---------------------------------------------------------------------------
// jobs
// ---------------------------------------------------------------------------

const record = (fields: Record<string, unknown>) =>
  ({
    jobId: "j",
    harnessDir: "/h",
    kind: "eval",
    argv: [],
    mutating: true,
    state: "done",
    enqueuedAt: "2026-09-01T00:00:00.000Z",
    ...fields,
  }) as never;

test("filterJobs compares parsed instants, not spelled timestamps", () => {
  const records = [
    record({ jobId: "a", enqueuedAt: "2026-09-01T10:00:00+02:00" }),
    record({ jobId: "b", enqueuedAt: "2026-09-01T09:30:00.000Z" }),
  ];
  // 08:00Z and 09:30Z. A string comparison against "2026-09-01T09:00:00Z"
  // would keep "2026-09-01T10:00:00+02:00" (it sorts later as text) even
  // though that instant is 08:00Z and is EARLIER.
  const { kept } = filterJobs(records, { sinceIso: "2026-09-01T09:00:00Z" });
  console.log(`SINCE ${JSON.stringify(kept.map((r) => r.jobId))}`);
  expect(kept.map((r) => r.jobId)).toEqual(["b"]);
});

test("filterJobs keeps a record whose timestamp cannot be parsed and names it", () => {
  const { kept, unparsedTimestamps } = filterJobs(
    [record({ jobId: "bad", enqueuedAt: "whenever" }), record({ jobId: "good" })],
    { sinceIso: "2026-01-01T00:00:00Z" },
  );
  expect(kept.map((r) => r.jobId).sort()).toEqual(["bad", "good"]);
  expect(unparsedTimestamps).toEqual(["bad"]);
});

test("filterJobs leaves out a job that works in a person's creation session", () => {
  const session = record({
    jobId: "session",
    harnessDir: undefined,
    scope: "workspace",
    crs: "crs_01m76e6f05hp514w9j4v3qymka",
    kind: "creation-discover",
  });
  const both = [session, record({ jobId: "harness" })];
  for (const filter of [{}, { jobId: "session" }, { kind: "creation-discover" }]) {
    expect(filterJobs(both, filter).kept.map((r) => r.jobId)).not.toContain("session");
  }
  expect(filterJobs(both, {}).kept.map((r) => r.jobId)).toEqual(["harness"]);
});

test("sortJobs is newest first and stable on a tie", () => {
  const records = [
    record({ jobId: "b", enqueuedAt: "2026-09-01T00:00:00.000Z" }),
    record({ jobId: "a", enqueuedAt: "2026-09-01T00:00:00.000Z" }),
    record({ jobId: "c", enqueuedAt: "2026-09-02T00:00:00.000Z" }),
  ];
  expect(sortJobs(records).map((r) => r.jobId)).toEqual(["c", "a", "b"]);
  expect(countByState([record({ state: "interrupted" }), record({ state: "done" })])).toEqual({
    done: 1,
    interrupted: 1,
  });
});

// ---------------------------------------------------------------------------
// hook declarations
// ---------------------------------------------------------------------------

test("a string declaration is ONE command, and a spaced one is refused by its ARGV", () => {
  const single = parseDeclaration("prep.sh");
  expect(single.ok && single.value.argv).toEqual(["prep.sh"]);
  expect(splitWarning(["prep.sh"])).toBeUndefined();

  const spaced = parseDeclaration("bun run prep.ts");
  // The supervisor's parser does not split it — this is the whole point.
  expect(spaced.ok && spaced.value.argv).toEqual(["bun run prep.ts"]);
  const warning = splitWarning(spaced.ok ? spaced.value.argv : []);
  console.log(`SPLIT_WARNING ${warning}`);
  expect(warning).toContain('["bun", "run", "prep.ts"]');
  // An ARRAY of the same words is fine: it is already an argv vector.
  expect(splitWarning(["bun", "run", "prep.ts"])).toBeUndefined();
});

test("a declaration the supervisor's parser drops is reported as no hook at all", () => {
  for (const value of ["   ", [] as string[], [""] as string[]]) {
    const parsed = parseDeclaration(value);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("silently NO hook");
  }
});

test("probeCommand separates executable, not-executable, absent and left-to-the-OS", () => {
  const script = path.join(tmp, "prep.sh");
  writeFileSync(script, "#!/bin/sh\n");
  chmodSync(script, 0o644);
  expect(probeCommand(script).state).toBe("not-executable");
  chmodSync(script, 0o755);
  expect(probeCommand(script).state).toBe("executable");
  expect(probeCommand(path.join(tmp, "nope.sh")).state).toBe("absent");
  // A bare name is resolved by whichever process spawns the hook, which is
  // not this one — "absent" would be a guess.
  expect(probeCommand("bun").state).toBe("path-lookup");
});

test("withHook replaces one key and preserves everything else in the document", () => {
  const doc = {
    permissions: { allow: ["Read(*)"] },
    hooks: [{ event: "pre-tool" }],
    manager: { autoCompile: true, hooks: { preSpawn: "./a.sh", timeoutMs: 42 } },
  };
  const manager = managerBlock(doc);
  expect(manager.ok).toBe(true);
  if (!manager.ok) return;
  const next = withHook(doc, manager.value, "postCompile", ["./b.sh"], 99);
  expect(next["permissions"]).toEqual({ allow: ["Read(*)"] });
  expect(next["hooks"]).toEqual([{ event: "pre-tool" }]);
  expect(next["manager"]).toEqual({
    autoCompile: true,
    hooks: { preSpawn: "./a.sh", postCompile: ["./b.sh"], timeoutMs: 99 },
  });
  // Removal deletes the KEY rather than setting it to undefined: the two are
  // the same on read and different on write, and JSON keeps only one of them.
  const removed = withHook(doc, manager.value, "preSpawn", undefined);
  expect(Object.keys((removed["manager"] as { hooks: object }).hooks)).toEqual(["timeoutMs"]);
});

test("a manager key of the wrong type is refused rather than overwritten", () => {
  expect(managerBlock({ manager: ["oops"] }).ok).toBe(false);
  expect(managerBlock({ manager: "oops" }).ok).toBe(false);
  expect(managerBlock({}).ok).toBe(true);
});

test("probeSettings reports the file's mode so a rewrite can keep it", () => {
  const file = path.join(tmp, "settings.json");
  writeFileSync(file, "{}");
  chmodSync(file, 0o640);
  const probe = probeSettings(file, "settings.json");
  expect(probe.state).toBe("ok");
  expect(probe.mode).toBe(0o640);
});

// ---------------------------------------------------------------------------
// the environment a compile gets
// ---------------------------------------------------------------------------

test("spawnEnv forwards a minimal base plus the names it was given, marked as an agent's, and nothing else", () => {
  const source = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    ANTHROPIC_API_KEY: "sk-secret",
    NPM_TOKEN: "npm-secret",
    WANTED: "yes",
    ABSENT: undefined,
  };
  const { env, forwarded } = spawnEnv("CompileBundle", ["WANTED", "ABSENT"], source);
  console.log(`SPAWN_ENV ${JSON.stringify(Object.keys(env).sort())}`);
  expect(Object.keys(env).sort()).toEqual([
    "CREWHAUS_AGENT_TOOL",
    "CREWHAUS_LEASE_REF",
    "CREWHAUS_SERVER",
    "HOME",
    "PATH",
    "WANTED",
  ]);
  // A name with no value is not reported as forwarded — the report is about
  // what the child actually received.
  expect(forwarded).toEqual(["WANTED"]);
  expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
  expect(env["NPM_TOKEN"]).toBeUndefined();
});

test("spawnEnv names the tool and an empty remote Home, whatever the call asked to forward", () => {
  const source = {
    PATH: "/usr/bin",
    CREWHAUS_SERVER: "https://home.example",
    Crewhaus_Server: "https://home.example",
    CREWHAUS_AGENT_TOOL: "planted",
    CREWHAUS_LEASE_REF: "the-lease",
  };
  const asked = ["CREWHAUS_SERVER", "Crewhaus_Server", "CREWHAUS_AGENT_TOOL", "CREWHAUS_LEASE_REF"];
  const { env, forwarded } = spawnEnv("CompileBundle", asked, source);
  expect(env).toEqual({
    PATH: "/usr/bin",
    CREWHAUS_AGENT_TOOL: "CompileBundle",
    CREWHAUS_SERVER: "",
    CREWHAUS_LEASE_REF: "",
  });
  expect(forwarded).toEqual([]);
  expect(spawnEnv("CliVersionPin", [], source).env["CREWHAUS_AGENT_TOOL"]).toBe("CliVersionPin");
});

/**
 * An offset-less `since` was read with Date.parse, which reads it in the
 * HOST's zone: the same filter kept a 12:00Z job on a UTC host and dropped it
 * in Los Angeles (C189's defect class, attacker review). It is read as UTC
 * now, on every host. Bun honours a TZ change at runtime.
 */
test("filterJobs reads an offset-less since the same on every host, as UTC", () => {
  const records = [record({ jobId: "noon", enqueuedAt: "2026-09-26T12:00:00Z" })];
  const savedTz = process.env["TZ"];
  const kept: Record<string, string[]> = {};
  try {
    for (const tz of ["UTC", "America/Los_Angeles", "Asia/Tokyo"]) {
      process.env["TZ"] = tz;
      kept[`${tz} 10:00`] = filterJobs(records, { sinceIso: "2026-09-26T10:00:00" }).kept.map(
        (r) => r.jobId,
      );
      kept[`${tz} 13:00`] = filterJobs(records, { sinceIso: "2026-09-26T13:00:00" }).kept.map(
        (r) => r.jobId,
      );
    }
  } finally {
    if (savedTz === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env["TZ"] = savedTz;
  }
  expect(kept).toEqual({
    "UTC 10:00": ["noon"],
    "UTC 13:00": [],
    "America/Los_Angeles 10:00": ["noon"],
    "America/Los_Angeles 13:00": [],
    "Asia/Tokyo 10:00": ["noon"],
    "Asia/Tokyo 13:00": [],
  });
});

test("parseIsoInstant: ISO forms only, offsets honoured, nothing read host-local", () => {
  const iso = (t: string) => {
    const p = parseIsoInstant(t);
    return p === undefined ? undefined : [new Date(p.ms).toISOString(), p.offsetGiven];
  };
  expect(iso("2026-09-26T10:00:00Z")).toEqual(["2026-09-26T10:00:00.000Z", true]);
  expect(iso("2026-09-26T10:00:00+02:00")).toEqual(["2026-09-26T08:00:00.000Z", true]);
  expect(iso("2026-09-26T10:00-0530")).toEqual(["2026-09-26T15:30:00.000Z", true]);
  expect(iso("2026-09-26T10:00:00.25")).toEqual(["2026-09-26T10:00:00.250Z", false]);
  expect(iso("2026-09-26 10:00:00")).toEqual(["2026-09-26T10:00:00.000Z", false]);
  expect(iso("2026-09-26")).toEqual(["2026-09-26T00:00:00.000Z", false]);
  expect(iso("2024-02-29")).toEqual(["2024-02-29T00:00:00.000Z", false]);
  // Forms Date.parse accepts and reads in the host's zone, and impossible dates.
  for (const bad of [
    "Sep 26 2026 10:00",
    "2026/09/26",
    "yesterday",
    "2026-02-30",
    "2025-02-29",
    "2026-09-26T24:00:00Z",
    "2026-13-01",
    "2026-09-26T10:00:00+25:00",
  ]) {
    expect({ bad, parsed: parseIsoInstant(bad) }).toEqual({ bad, parsed: undefined });
  }
});
