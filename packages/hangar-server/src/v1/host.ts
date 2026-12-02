/**
 * Where harnesses run, as Home knows it: this computer's facts (platform, sleep, a Linux
 * user's lingering) and the times its tick ran late enough to mean it slept, cached in
 * `<hangarRoot>/service/host.json` (0600, written whole, contained to Home's directory), and
 * the two reads built on them: `harnesses.availability` and `host.get`. Both reads use the
 * cache and spawn nothing; the probes run only from Home's tick (every ten minutes, and on
 * the first tick after boot). Nothing here reads or serves the computer's name.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostFactsView } from "@crewhaus/control-contract";
import { readDeployments, readOperatorRecord } from "@crewhaus/control-records";
import { availabilityOf } from "@crewhaus/control-service";
import { type HostFacts, runClassFor } from "@crewhaus/harness-supervisor";
import { ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { resolveInside } from "../safety";
import type { Sweep } from "../scheduler-host";
import type { HomePorts } from "../sweeps";
import type { HomeAreaRuntime } from "./areas";
import type { V1Handler } from "./context";
import { harnessOf } from "./resolve";

/** Where Home keeps what it learned about this computer, under the Hangar root. */
export const HOST_FILE = join("service", "host.json");

/** A tick this much later than its period means the computer was asleep. */
export const RESUME_GAP_SLACK_MS = 60_000;
const WEEK_MS = 7 * 86_400_000;
const RESUME_SWEEP_MS = 60_000;

type HostRecord = {
  readonly v: 1;
  readonly facts: HostFacts;
  readonly checkedAt: string;
  /** Each time the computer woke after a gap this week: when, and how long it slept. */
  readonly resumes: ReadonlyArray<{ readonly at: string; readonly gapMs: number }>;
};

/** The cached record, or `undefined` when there is none Home can read. */
export function readHostRecord(hangarRoot: string): HostRecord | undefined {
  const path = resolveInside(hangarRoot, ["service", "host.json"]);
  if (path === undefined) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<HostRecord>;
    if (raw.v !== 1 || typeof raw.checkedAt !== "string" || typeof raw.facts !== "object") {
      return undefined;
    }
    return {
      v: 1,
      facts: raw.facts as HostFacts,
      checkedAt: raw.checkedAt,
      resumes: Array.isArray(raw.resumes) ? raw.resumes : [],
    };
  } catch {
    return undefined;
  }
}

/** Write the record whole, contained to Home's directory (a link that would carry it out throws). */
export function writeHostRecord(hangarRoot: string, record: HostRecord): void {
  mkdirSync(hangarRoot, { recursive: true, mode: 0o700 });
  const dir = ensureDirContained(hangarRoot, "service", { mode: 0o700 });
  if (!dir.ok) throw new Error(dir.reason);
  const written = writeFileSafe(hangarRoot, HOST_FILE, `${JSON.stringify(record, null, 2)}\n`, {
    overwrite: true,
    mode: 0o600,
  });
  if (!written.ok) throw new Error(written.reason);
}

/** The record as the API serves it: platform facts and this week's resume count, at `now`. */
export function hostView(record: HostRecord, now: number): HostFactsView {
  const facts = record.facts;
  return {
    platform: facts.platform,
    ...(facts.sleeps !== undefined ? { sleeps: facts.sleeps } : {}),
    ...(facts.suspendEnabled !== undefined ? { suspendEnabled: facts.suspendEnabled } : {}),
    ...(facts.lingering !== undefined ? { lingering: facts.lingering } : {}),
    resumeGaps: record.resumes.filter((r) => now - Date.parse(r.at) <= WEEK_MS).length,
    checkedAt: record.checkedAt,
  };
}

/** Probe this computer and cache what it said, keeping the week's resume gaps. */
export const HOST_FACTS_SWEEP: Sweep<HomePorts> = {
  name: "host-facts",
  everyMs: 10 * 60_000,
  run: ({ home, now }) => {
    const probe = home.hostFacts;
    if (probe === undefined) return;
    const facts = probe();
    const before = readHostRecord(home.hangarRoot);
    writeHostRecord(home.hangarRoot, {
      v: 1,
      facts,
      checkedAt: new Date(now).toISOString(),
      resumes: (before?.resumes ?? []).filter((r) => now - Date.parse(r.at) <= WEEK_MS),
    });
  },
};

/**
 * Notice the computer waking: a tick of this sweep later than its period plus
 * {@link RESUME_GAP_SLACK_MS} is a resume gap, recorded in the cache with how long it was.
 */
export function createResumeSweep(): Sweep<HomePorts> {
  let last: number | undefined;
  return {
    name: "host-resume",
    everyMs: RESUME_SWEEP_MS,
    run: ({ home, now }) => {
      const previous = last;
      last = now;
      if (previous === undefined) return;
      const gapMs = now - previous;
      if (gapMs <= RESUME_SWEEP_MS + RESUME_GAP_SLACK_MS) return;
      const before = readHostRecord(home.hangarRoot);
      if (before === undefined) return;
      writeHostRecord(home.hangarRoot, {
        ...before,
        resumes: [
          ...before.resumes.filter((r) => now - Date.parse(r.at) <= WEEK_MS),
          { at: new Date(now).toISOString(), gapMs },
        ],
      });
    },
  };
}

const NOT_CHECKED = {
  note: "Home hasn't checked this computer yet; it does within a few minutes of starting.",
  verb: "crewhaus hangar status",
};

/** `host.get`: what Home last learned about this computer. A read of the cache. */
const hostGet: V1Handler = async (ctx) => {
  const record = readHostRecord(ctx.deps.hangarRoot);
  if (record === undefined) {
    return { status: 200, body: { present: false, ...NOT_CHECKED } };
  }
  return {
    status: 200,
    body: {
      present: true,
      note: "What Home last learned about this computer.",
      verb: "crewhaus hangar status",
      host: hostView(record, ctx.deps.now()),
    },
  };
};

/** `harnesses.availability`: where this harness runs, in sentences. A read; it spawns nothing. */
const availability: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const record = readHostRecord(ctx.deps.hangarRoot);
  const host = record !== undefined ? hostView(record, ctx.deps.now()) : undefined;
  const operator = readOperatorRecord(entry.dir);
  const deployments = readDeployments(entry.dir);
  const desired =
    operator.state === "present" &&
    (operator.record.desired === "running" || operator.record.desired === "stopped")
      ? operator.record.desired
      : undefined;
  const autostart =
    deployments.state === "present" && deployments.active !== undefined
      ? deployments.active["autostart"] === true
      : undefined;
  const statements = availabilityOf({
    runClass: runClassFor(entry.target),
    harness: entry.id,
    resident: ctx.deps.residentState?.() ?? "absent",
    ...(desired !== undefined ? { desired } : {}),
    ...(autostart !== undefined ? { autostart } : {}),
    platform: host?.platform ?? process.platform,
    ...(host !== undefined ? { host } : {}),
    ...(ctx.deps.hostUser !== undefined ? { user: ctx.deps.hostUser } : {}),
  });
  return {
    status: 200,
    body: {
      present: true,
      note:
        host === undefined ? NOT_CHECKED.note : "Where this harness runs, and what can stop it.",
      verb: `crewhaus daemon status ${entry.id}`,
      statements,
      ...(host !== undefined ? { host } : {}),
    },
  };
};

/** The host half of the runtime area's Home entry; `./work.ts` composes the area's slot. */
export const HOST_HOME = {
  sweeps: [HOST_FACTS_SWEEP, createResumeSweep()],
  handlers: { "harnesses.availability": availability, "host.get": hostGet },
} as const satisfies Omit<HomeAreaRuntime, "area">;
