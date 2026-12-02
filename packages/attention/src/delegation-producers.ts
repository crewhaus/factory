/**
 * The `delegation-alert` producer (#517): what an owner's merge rule did that a person
 * should hear of, read from the harness's own delegation records.
 *
 * - A merge its watch rolled back (`rolled-back`), and a rollback that could not finish
 *   (`rollback-failed`): each heard of at once.
 * - A rule paused for another reason (its owner's access, the agreement, the code host's
 *   rules), and a live rule that ends within three days: each in the digest.
 *
 * Every item is acknowledged from the inbox; inspecting, resuming and turning a rule off
 * open their own place, each with its command. Nothing here writes.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type DecisionClass,
  type DelegationLogLine,
  LIVE_RULE_STATES,
  isId,
} from "@crewhaus/control-contract";
import { controlPaths, readDelegationLog, readDelegations } from "@crewhaus/control-records";
import { type ProducedChoice, type ProducedItem, registerProducer } from "./producers";
import type { ItemContext } from "./types";

const MAINTAINER: DecisionClass = "maintainer";
const OWNER: DecisionClass = "owner";

/** A rule within this long of its end is said in the digest. */
const ENDING_MS = 3 * 86_400_000;

/** The most application lines one fold reads. */
const LOG_LINES = 2000;

/** 16 hex characters of a digest over `parts`. */
function rev(...parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** The commands an alert offers, from closed templates. */
const SHOW = { argv: ["delegations", "show", "{rule}"] } as const;
const PREVIEW = {
  argv: ["delegations", "preview", "{delegationAction}", "--harness", "{hrn}"],
} as const;
const REVOKE = { argv: ["delegations", "revoke", "{rule}"] } as const;

function choicesFor(rule: string, harness: string): ProducedChoice[] {
  return [
    { id: "acknowledge", needs: MAINTAINER },
    { id: "inspect", needs: MAINTAINER, twin: { template: SHOW, params: { rule } } },
    {
      id: "resume",
      needs: OWNER,
      twin: { template: PREVIEW, params: { delegationAction: "merge", hrn: harness } },
    },
    { id: "turn-off", needs: OWNER, twin: { template: REVOKE, params: { rule } } },
  ];
}

/** The pull request a decision's plan names, when it names one. */
function prOf(
  lines: readonly DelegationLogLine[],
  decision: string | undefined,
): number | undefined {
  if (decision === undefined) return undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] as DelegationLogLine;
    if (line.event !== "planned" || line.decision !== decision) continue;
    const pr = line.plan?.["pr"];
    return typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0 ? pr : undefined;
  }
  return undefined;
}

/** The alerts of one harness's merge rules. */
export function delegationAlerts(dir: string, ctx: ItemContext): ProducedItem[] {
  const out: ProducedItem[] = [];
  // A harness with no rule and no application line has nothing to say: nothing is read.
  const paths = controlPaths(dir);
  if (
    !existsSync(join(dir, paths.delegationsFile)) &&
    !existsSync(join(dir, paths.delegationLogDir))
  ) {
    return out;
  }
  const read = readDelegationLog(dir, { maxLines: LOG_LINES });
  const lines = read.state === "present" ? read.lines : [];
  for (const line of lines) {
    if (line.event !== "rolled-back" && line.event !== "rollback-failed") continue;
    if (!isId("rule", line.rule) || line.cmd === undefined || !isId("cmd", line.cmd)) continue;
    const pr = prOf(lines, line.decision);
    const key = `${line.event}:${line.cmd}`;
    const template =
      line.event === "rolled-back"
        ? "delegation-alert.rolled-back"
        : "delegation-alert.rollback-failed";
    out.push({
      key,
      item: {
        kind: "delegation-alert",
        harness: ctx.harness,
        source: { kind: "producer", id: key },
        title: {
          template,
          params: pr !== undefined ? { pr, rule: line.rule } : { rule: line.rule },
        },
        whyNow: { template, params: pr !== undefined ? { pr } : {} },
        affected: { runs: [], count: 0 },
        evidence: [{ kind: "command", ref: `${ctx.harness}/cmd/${line.cmd}`, label: "rollback" }],
        choices: choicesFor(line.rule, ctx.harness),
        requiredClass: MAINTAINER,
        state: "open",
        evidenceRev: rev(line.event, line.cmd, line.at),
        since: line.at,
        freshness: ctx.freshness,
      },
    });
  }
  const rules = readDelegations(dir);
  for (const rule of rules.state === "present" ? rules.rows : []) {
    if (rule.action !== "merge" || !isId("rule", rule.id)) continue;
    const paused =
      rule.state === "suspended" &&
      rule.reason !== undefined &&
      rule.reason !== "rolled-back" &&
      rule.reason !== "rollback-failed";
    const ends = Date.parse(rule.expiresAt);
    const ending =
      (LIVE_RULE_STATES as readonly string[]).includes(rule.state) &&
      Number.isFinite(ends) &&
      ends > ctx.now &&
      ends - ctx.now <= ENDING_MS;
    if (!paused && !ending) continue;
    const key = `${paused ? "suspended" : "ending"}:${rule.id}-${rule.revision}`;
    const template = paused ? "delegation-alert.suspended" : "delegation-alert.ending";
    const params: Record<string, string | number> = paused
      ? { reason: rule.reason as string, rule: rule.id }
      : { date: rule.expiresAt.slice(0, 10), rule: rule.id };
    out.push({
      key,
      item: {
        kind: "delegation-alert",
        harness: ctx.harness,
        source: { kind: "producer", id: key },
        title: { template, params },
        whyNow: { template, params },
        affected: { runs: [], count: 0 },
        evidence: [],
        choices: choicesFor(rule.id, ctx.harness),
        requiredClass: MAINTAINER,
        state: "open",
        evidenceRev: rev(rule.id, String(rule.revision), rule.state, rule.at),
        since: rule.at,
        freshness: ctx.freshness,
      },
    });
  }
  return out;
}

/** A rollback, or one that could not finish, is heard of at once; the rest in the digest. */
export function delegationAlertUrgency(item: ProducedItem): "immediate" | "digest" {
  return item.key.startsWith("rolled-back:") || item.key.startsWith("rollback-failed:")
    ? "immediate"
    : "digest";
}

let registered = false;

/** Register the producer once per process. */
export function registerDelegationProducers(): void {
  if (registered) return;
  registered = true;
  registerProducer("delegation-alert", {
    templates: [
      "delegation-alert.rolled-back",
      "delegation-alert.rollback-failed",
      "delegation-alert.suspended",
      "delegation-alert.ending",
    ],
    fold: (dir, _facts, ctx) => delegationAlerts(dir, ctx),
    // Acknowledging changes nothing: the inbox's own line settles it.
    setAside: ["acknowledge"],
    urgency: delegationAlertUrgency,
  });
}

/** Forget the registration, for a test that resets the producers. */
export function _resetDelegationProducersForTest(): void {
  registered = false;
}
