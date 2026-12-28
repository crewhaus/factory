/**
 * The people area's running code for a CLI head: what a person's erasure acts through
 * outside the vault, and the executor and reconciler that finish a `people.erasure.run`
 * whose process died, from the profile's mark.
 *
 * The executor finishes only an erasure that was marked: a receipt whose run never reached
 * the mark is settled `failed`, with nothing erased, since the typed name was the only
 * confirmation. The reconciler answers done when the vault's `erasures.jsonl` holds a row
 * naming the receipt, or, once the profile's row is gone, a row naming its person: a
 * resumed run finishes the first run's mark, under the first run's receipt.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lower } from "@crewhaus/compiler";
import { isId, parseRef } from "@crewhaus/control-contract";
import {
  type TouchedSessions,
  readTouchedSessions,
  touchedUndetermined,
} from "@crewhaus/control-records";
import { type AreaRuntime, NEEDS_DECISION, outcomeOf } from "@crewhaus/control-service";
import type { Redactor } from "@crewhaus/harness-lifecycle/knowledge-sync";
import { type HangarRegistry, openHangarRegistry } from "@crewhaus/harness-registry";
import { mergedSpawnEnv } from "@crewhaus/harness-supervisor";
import { dataPathManifest } from "@crewhaus/ir/slots";
import { withBootInputs } from "@crewhaus/model-service/slots";
import type {
  HarnessDataPathEntry,
  RequestsUnchecked,
  RequestsWithdrawn,
} from "@crewhaus/people-service";
import {
  type ErasureHarnessRow,
  type HarnessesLeft,
  type PersonErasurePorts,
  RunNotCancelledError,
  finishFromMark,
  harnessPresent,
  leftEffects,
  logsNotIn,
} from "@crewhaus/people-service/erasure";
import type { Vault } from "@crewhaus/people/vault";
import {
  DEFAULT_TTL_DAYS,
  closedSessionRoot,
  openApprovalsIn,
  resolveHarnessSessionRoot,
  supersedeErasedApprovals,
} from "@crewhaus/session-store";
import { parseSpec } from "@crewhaus/spec";
import { buildProductionKnowledgeRedactor } from "./knowledge-redactor";
import { ownerCheck } from "./owner-check";
import { runRunsCommand } from "./runs-cmd";

const KIND = "people.erasure.run";

export type PeopleRuntimeOptions = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hangarRoot: string;
  readonly now: () => number;
  /** Opens the registry for reading; tests inject one. Its writes are always turned off. */
  readonly openRegistry?: (env: Readonly<Record<string, string | undefined>>) => HangarRegistry;
  /** The redactor `knowledge sync --push` writes through; the production one by default. */
  readonly redact?: Redactor;
  /**
   * Cancels one run; `crewhaus runs cancel` by default. A cancel that did not succeed
   * throws, so the erasure stops and runs again from its mark.
   */
  readonly cancelRun?: (dir: string, run: string) => Promise<void>;
};

/**
 * Every registered local harness, read without writing the registry, its folder present or
 * not (the erasure decides what a missing one means). A registry that cannot be read
 * throws: it never answers none.
 */
function harnessesOf(opts: PeopleRuntimeOptions): readonly ErasureHarnessRow[] {
  const env = { ...opts.env, CREWHAUS_NO_REGISTRY: "1" };
  let registry: HangarRegistry;
  try {
    registry = opts.openRegistry ? opts.openRegistry(env) : openHangarRegistry({ env });
  } catch (err) {
    throw new Error(`the harness registry could not be read: ${(err as Error).message}`);
  }
  return registry
    .list({ includeMissing: true })
    .filter((entry) => entry.kind === "local")
    .map((entry) => ({
      hrn: entry.id,
      dir: entry.dir,
      name: entry.specName !== "" ? entry.specName : (entry.dir.split(/[\\/]/).pop() ?? ""),
    }));
}

/**
 * The harness's session root in the environment a start from its folder gets (its
 * environment files under `env`, this process's own variables), when it lies inside its
 * folder; `undefined` when it does not, or when an override was set that points out of it
 * (the conversations are then somewhere this erasure must not reach).
 */
export function harnessSessionRoot(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const answer = resolveHarnessSessionRoot(dir, mergedSpawnEnv(env, dir).env);
  return answer.contained && !answer.overrideIgnored ? answer.root : undefined;
}

/** A redactor that builds the production one the first time it is called. */
function lazyProductionRedactor(): Redactor {
  let built: Promise<Redactor> | undefined;
  return async (text) => {
    built ??= buildProductionKnowledgeRedactor();
    return (await built)(text);
  };
}

/** What an erasure acts through outside the vault, for this CLI head. */
export function erasurePortsFor(
  opts: PeopleRuntimeOptions,
): Omit<PersonErasurePorts, "vault" | "actor" | "now"> {
  const harnesses = () => harnessesOf(opts);
  const dirOf = (hrn: string): string => {
    const dir = harnesses().find((h) => h.hrn === hrn)?.dir;
    if (dir === undefined) throw new Error(`the harness ${hrn} is not registered here`);
    return dir;
  };
  return {
    harnesses,
    hangarRoot: opts.hangarRoot,
    sessionRootOf: (dir) => harnessSessionRoot(dir, opts.env),
    redact: opts.redact ?? lazyProductionRedactor(),
    async cancelRun(hrn, run) {
      const dir = dirOf(hrn);
      if (opts.cancelRun !== undefined) return opts.cancelRun(dir, run);
      const done = await runRunsCommand(["cancel", run, "--harness", dir, "--json"], {
        env: opts.env,
        now: opts.now,
      });
      let state: unknown;
      try {
        state = (JSON.parse(done.lines.join("\n")) as { receipt?: { state?: unknown } }).receipt
          ?.state;
      } catch {
        state = undefined;
      }
      if (done.exitCode !== 0 || state !== "succeeded") {
        throw new RunNotCancelledError(
          `the run ${run} could not be cancelled (${done.lines[0] ?? "no answer"}); stop it, then run the erasure again`,
        );
      }
    },
    async supersede(hrn, decisions) {
      const dir = dirOf(hrn);
      const root = harnessSessionRoot(dir, opts.env);
      if (root === undefined) {
        throw new Error(`the conversations of ${hrn} are kept outside its folder`);
      }
      await supersedeErasedApprovals(root, decisions, () => new Date(opts.now()));
    },
    mayManage: (dir) => ownerCheck(dir, undefined, opts.env).ok,
  };
}

const MS_PER_DAY = 86_400_000;

/**
 * The conversations a grant touched that should have a log in `root` and don't. The session
 * store lets a conversation, and a request that waits in it, go once nothing has used it for
 * {@link DEFAULT_TTL_DAYS} days, so one last used longer ago than that is not missing. One
 * whose last use no record tells is.
 */
function missingFrom(root: string, touched: TouchedSessions, nowMs: number): readonly string[] {
  const kept = nowMs - DEFAULT_TTL_DAYS * MS_PER_DAY;
  return logsNotIn(root, touched.sessions).filter((id) => {
    const lastUsed = touched.lastUsed.get(id);
    return lastUsed === undefined || lastUsed >= kept;
  });
}

/**
 * Withdraw the open requests in the conversations one grant touched on one harness,
 * superseded `people-grant-revoked`. Answers how many it withdrew and, when it could not
 * look at all of them, why: a harness not registered here or not in its folder, a session
 * root outside the folder or one that can't be opened, records that can't be read whole, a
 * conversation used lately that has no log in the session root (its requests may be somewhere
 * else; what is found is withdrawn in both cases), or an approvals file that can't be read.
 * It throws when a request could not be withdrawn, which keeps no other one open.
 */
export function grantRevocationFor(
  opts: PeopleRuntimeOptions,
): (hrn: string, pgr: string) => Promise<RequestsWithdrawn> {
  const none = (unchecked: RequestsUnchecked): RequestsWithdrawn => ({ withdrawn: 0, unchecked });
  /** What `read` answers, or `undefined` when it throws. */
  const orNothing = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  return async (hrn, pgr) => {
    const dir = orNothing(() => harnessesOf(opts).find((h) => h.hrn === hrn)?.dir);
    // The records of a harness that is not there read as none, so that is asked first.
    if (dir === undefined || !harnessPresent(dir)) return none("harness-unknown");
    const root = orNothing(() => harnessSessionRoot(dir, opts.env));
    if (root === undefined) {
      const problem = orNothing(() => closedSessionRoot(dir, mergedSpawnEnv(opts.env, dir).env));
      return { ...none("sessions-elsewhere"), ...(problem !== undefined ? { problem } : {}) };
    }
    const touched = orNothing(() => readTouchedSessions(dir, { grants: [pgr], sessionRoot: root }));
    if (touched === undefined) return none("records-unread");
    const answer = (withdrawn: number): RequestsWithdrawn => {
      if (touchedUndetermined(touched)) return { withdrawn, unchecked: "records-unread" };
      return missingFrom(root, touched, opts.now()).length === 0
        ? { withdrawn }
        : { withdrawn, unchecked: "conversations-missing" };
    };
    if (touched.sessions.length === 0) return answer(0);
    const open = orNothing(() => openApprovalsIn(root, touched.sessions, opts.now()));
    if (open === undefined) return none("approvals-unread");
    if (open.length === 0) return answer(0);
    const done = await supersedeErasedApprovals(
      root,
      open,
      () => new Date(opts.now()),
      "people-grant-revoked",
    );
    return answer(done.superseded.length);
  };
}

/**
 * Every place a registered harness sends text, from its compiled spec as it boots here
 * (in the environment a spawn from its folder gets: its environment files under this
 * process's own variables), with the proxies each place may be reached through, or
 * `undefined` when that can't be told: no such harness, or a spec that doesn't read or
 * compile. A grant is checked against it.
 */
export function harnessDataPathFor(
  opts: PeopleRuntimeOptions,
): (hrn: string) => readonly HarnessDataPathEntry[] | undefined {
  return (hrn) => {
    try {
      const dir = harnessesOf(opts).find((h) => h.hrn === hrn)?.dir;
      if (dir === undefined) return undefined;
      const ir = lower(parseSpec(readFileSync(join(dir, "crewhaus.yaml"), "utf8")));
      const { env } = mergedSpawnEnv(opts.env, dir);
      const classifierModel = env["CREWHAUS_PI_CLASSIFIER_MODEL"];
      const manifest = withBootInputs(dataPathManifest(ir), {
        env,
        ...(classifierModel !== undefined ? { classifierModel } : {}),
      });
      return manifest.entries.map((entry) => ({
        label: entry.label,
        provider: entry.provider,
        ...(entry.host !== undefined ? { host: entry.host } : {}),
        ...(entry.fixed === true ? { fixed: true } : {}),
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        ...(entry.via !== undefined ? { via: entry.via } : {}),
      }));
    } catch {
      return undefined;
    }
  };
}

/** The profile a receipt names, `home/person/<psn>`. */
function personOf(target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  const parsed = parseRef(target);
  if ("error" in parsed || parsed.kind !== "person" || !isId("psn", parsed.id)) return undefined;
  return parsed.id;
}

/**
 * The people area for a CLI head. `vault` opens the vault (with this machine's custody), or
 * answers `undefined` when it cannot; `ports` are the erasure's ports; `onLeft` is told what
 * an erasure finished here left undone in the harnesses, beside its receipt.
 */
export function peopleRuntime(deps: {
  readonly vault: () => Vault | undefined;
  readonly ports: () => Omit<PersonErasurePorts, "vault" | "actor" | "now">;
  readonly now: () => number;
  readonly onLeft?: (person: string, left: HarnessesLeft) => void;
}): AreaRuntime {
  /**
   * Whether this receipt's erasure is done: `erasures.jsonl` names it, or the profile's row
   * is gone and `erasures.jsonl` names its person (a resumed run records the first run's
   * receipt, and its own receipt finished that same erasure).
   */
  const recorded = (vault: Vault, cmd: string, person: string): boolean =>
    vault
      .readErasures()
      .some((row) => row.cmd === cmd || (row.person === person && vault.row(person) === undefined));
  return {
    area: "people",
    unsupervised: [KIND],
    workspace: [KIND],
    executors: {
      [KIND]: async ({ receipt }) => {
        const person = personOf(receipt.target);
        const vault = deps.vault();
        if (
          person === undefined ||
          vault === undefined ||
          (await vault.status()).state !== "ready"
        ) {
          return { state: "unknown", outcome: NEEDS_DECISION };
        }
        if (recorded(vault, receipt.id, person)) return { state: "succeeded" };
        const mark = vault.row(person)?.erasure;
        if (vault.row(person)?.state !== "erasing" || mark === undefined) {
          // Never marked: the erasure did not start, and only its typed name confirms one.
          return {
            state: "failed",
            outcome: {
              ...outcomeOf("precondition_failed"),
              message: "not done: the erasure never started, so nothing was erased",
            },
          };
        }
        const left = await finishFromMark(
          { ...deps.ports(), vault, actor: receipt.actor, now: deps.now },
          person,
          mark,
        );
        await vault.write(async (w) => w.eraseMarked(person));
        deps.onLeft?.(person, left);
        return {
          state: "succeeded",
          effects: [
            { kind: "vault", ref: receipt.target ?? "", status: "done" },
            ...leftEffects(left),
          ],
        };
      },
    },
    reconcilers: {
      [KIND]: async (receipt) => {
        const person = personOf(receipt.target);
        const vault = deps.vault();
        if (person === undefined || vault === undefined) return "unknown";
        try {
          if (recorded(vault, receipt.id, person)) return "done";
          return "not-done";
        } catch {
          return "unknown";
        }
      },
    },
  };
}
