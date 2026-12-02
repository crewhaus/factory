/**
 * The agreement's two producers (#517), each for the owner:
 *
 * - `policy-conflict`: a settings-layer allow that would decide calls the active
 *   agreement says ask first (`conflictsWith` in `@crewhaus/permission-engine/authority`).
 *   The settings file is read before the spec, so its allow decides; one item per (setting,
 *   class), never a silent first match. Keep the agreement opens Setup › Authority, which
 *   names the setting the owner removes from the harness's `.crewhaus/settings.json`; keep
 *   the setting sets it aside until the agreement or the setting changes.
 * - `authority-proposal`: a tool and one operative scope a person approved often, over
 *   weeks, and never refused (`mineAuthorityGrowth` in
 *   `@crewhaus/harness-advice/authority-growth`): the narrow class limit the owner could
 *   add. Apply opens the spec editor, where the owner adds the limit the item shows (its
 *   body carries the patch and its digest); saved there, it is not active until
 *   activation. Decline sets it aside. Neither writes the spec, and neither reads an eval.
 *
 * Both read only the harness's snapshot (`facts.authoritySnapshot`), which Home's sweep
 * gathers from the harness's own records (its active deployment's agreement, its settings
 * file, its approvals) off the request path; without one, neither has items. Neither
 * writes anything.
 */
import { createHash } from "node:crypto";
import type { DecisionClass } from "@crewhaus/control-contract";
import type { AuthoritySnapshot } from "./authority-snapshot";
import { type ProducedItem, registerProducer } from "./producers";
import type { ItemContext } from "./types";

const OWNER: DecisionClass = "owner";

/** 16 hex characters of a digest over `parts`. */
function rev(...parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** Why a choice opens Setup rather than running a command. */
const KEEP_AGREEMENT_REASON =
  "The owner removes the setting from the harness's .crewhaus/settings.json; Setup › Authority names it.";
const APPLY_REASON =
  "The owner adds the limit in the spec editor, which asks for the harness's name, typed.";

/** One owner item per (setting, class) where a setting outranks an agreement ask. */
export function conflictItems(
  snapshot: AuthoritySnapshot | undefined,
  ctx: ItemContext,
): ProducedItem[] {
  if (snapshot === undefined) return [];
  const seen = new Set<string>();
  const out: ProducedItem[] = [];
  for (const conflict of snapshot.conflicts) {
    const key = `conflict:${rev(conflict.setting, conflict.class)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tool = conflict.setting.split("(")[0] ?? conflict.setting;
    out.push({
      key,
      item: {
        kind: "policy-conflict",
        harness: ctx.harness,
        source: { kind: "producer", id: key },
        title: { template: "policy-conflict.setting-allows", params: { tool } },
        whyNow: { template: "why.setting-outranks-agreement", params: {} },
        affected: { runs: [], count: 0 },
        evidence: [],
        choices: [
          { id: "keep-agreement", needs: OWNER, cliTwin: null, nullReason: KEEP_AGREEMENT_REASON },
          { id: "keep-setting", needs: OWNER },
        ],
        requiredClass: OWNER,
        state: "open",
        evidenceRev: rev(conflict.setting, conflict.agreement, conflict.policyRevision),
        since: snapshot.at,
        freshness: ctx.freshness,
        body: { setting: conflict.setting, agreement: conflict.agreement, class: conflict.class },
      },
    });
  }
  return out;
}

/** One owner proposal per class and scope a person approved often and never refused. */
export function growthItems(
  snapshot: AuthoritySnapshot | undefined,
  ctx: ItemContext,
): ProducedItem[] {
  if (snapshot === undefined) return [];
  return snapshot.proposals
    .filter((proposal) => proposal.class !== "ship" && proposal.class !== "govern")
    .map((proposal) => {
      const key = `growth:${proposal.class}-${proposal.patchDigest.slice(7, 23)}`;
      return {
        key,
        item: {
          kind: "authority-proposal",
          harness: ctx.harness,
          source: { kind: "producer", id: key },
          title: {
            template: "authority-proposal.narrow-limit",
            params: { tool: proposal.toolName, approvals: proposal.approvals },
          },
          whyNow: { template: "why.approved-often", params: {} },
          affected: { runs: [], count: 0 },
          evidence: [],
          choices: [
            { id: "apply", needs: OWNER, cliTwin: null, nullReason: APPLY_REASON },
            { id: "decline", needs: OWNER },
          ],
          requiredClass: OWNER,
          state: "open",
          evidenceRev: rev(proposal.patchDigest, String(proposal.approvals)),
          since: proposal.lastAt,
          freshness: ctx.freshness,
          body: {
            class: proposal.class,
            limit: proposal.limit,
            patch: proposal.patch,
            patchDigest: proposal.patchDigest,
          },
        },
      };
    });
}

let registered = false;

/** Register both producers once per process. */
export function registerAuthorityProducers(): void {
  if (registered) return;
  registered = true;
  registerProducer("policy-conflict", {
    templates: ["policy-conflict.setting-allows"],
    // Keeping the setting changes nothing: the inbox's own line settles it.
    setAside: ["keep-setting"],
    fold: (dir, facts, ctx) => conflictItems(facts.authoritySnapshot?.(dir), ctx),
  });
  registerProducer("authority-proposal", {
    templates: ["authority-proposal.narrow-limit"],
    // Declining the proposal changes nothing: the inbox's own line settles it.
    setAside: ["decline"],
    fold: (dir, facts, ctx) => growthItems(facts.authoritySnapshot?.(dir), ctx),
  });
}

/** Forget the registration, for a test that resets the producers. */
export function _resetAuthorityProducersForTest(): void {
  registered = false;
}
