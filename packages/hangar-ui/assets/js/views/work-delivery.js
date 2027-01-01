/**
 * Work › an item's delivery (#516, #514): the pull request its change became, where the
 * last publish stands, and the workspace the change is made in. The item page and the feed
 * read it from `workspaces.list` and `workspaces.get`; publishing again is `work.publish`.
 *
 * - A pull request is a card: "PR #12 opened: <title>", its state in words beside a mark
 *   (In review, Changes requested, Merged, Merged with changes by a maintainer, Closed
 *   without merging, Reverted), and the checks and the acceptance check as words.
 * - A publish the code host did not confirm says "Checking with GitHub…": Home looks it up.
 * - A publish that did not finish says why, from its code and, where the code alone does
 *   not say what to do, its recorded cause: "Retry publishing" only where trying again can
 *   help (GitHub was slow or out of reach), the fix where something here must change, and
 *   otherwise to start the item again, so a run makes and checks the change. A change past
 *   the size limits says where a person decides, and its button says it publishes after that.
 * - The workspace: its branch, the commit it started from, and each declared check's result in
 *   words, "Not run yet" for one with none. A check's log and the acceptance check's reasons
 *   are shown to a reader with content access, folded, wrapping at any width.
 *
 * The models are pure, so the tests read them without a DOM. DOM by `createElement` and
 * `textContent` only.
 */

import { el, statusBadge } from "../dom.js";
import { confirmAction } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { createAction } from "../v1.js";

/** The words this part of the page says. */
export const DELIVERY_COPY = Object.freeze({
  delivered: "Delivered",
  workspace: "Workspace",
  checking: "Checking with GitHub…",
  checkingDetail:
    "The last publish was not confirmed by GitHub. Home looks it up before anything is tried again.",
  publishing: "Publishing…",
  publishingDetail:
    "A publish is running: the change is being checked and sent. This page shows how it ends.",
  unfinished: "Publish didn't finish",
  retry: "Retry publishing",
  runAgain:
    "Start the item again: a run makes the change fit, checks it and publishes it. Its pull request is updated, never made twice.",
  published: "Published.",
  notPublished: (message) => `Not published: ${message ?? "something went wrong."}`,
  unconfirmed: "GitHub did not confirm it yet. Home checks again.",
  why: "Why it passed or not",
  noChecks: "This repository declares no checks.",
  noResults: "No check has run on this commit yet.",
  notRunYet: "Not run yet",
  noSandbox: "The checks could not run: this computer has no sandbox for them.",
  sandboxFailed: "The checks could not start in the sandbox.",
  technical: "Technical details",
  afterApproval: "Publish after approval",
  publishAgain: "Publish again",
  needsYou: "Open Needs you",
  hiddenLogs: "Check output is hidden: you can't read this harness's content.",
});

/** Why a publish did not finish, in words, and whether publishing again can help. */
export const PUBLISH_REASONS = Object.freeze({
  nothing_to_publish: { text: "There was no change to publish.", retry: false },
  checks_failed: { text: "A check failed.", retry: false },
  conflicts_with_base: {
    text: "The change conflicts with newer work in the repository.",
    retry: false,
  },
  egress_blocked: {
    text: "The change held something that must not leave this computer.",
    retry: false,
  },
  credential_unavailable: {
    text: "GitHub refused the credential, or none is set for this harness.",
    retry: false,
    fix: "Set the harness's code host token, or give it access to the repository, then publish again.",
    // Publishing again is the step after the fix, never a retry that can help before it.
    againAfterFix: true,
    technical: "The token is read from the variable named by tool_config.codehost.token_env.",
  },
  not_accepted: { text: "The item is not open.", retry: false },
  already_publishing: { text: "Another publish was running.", retry: true },
  unsupported_host: { text: "Home could not publish to this repository.", retry: false },
  gate_failed: {
    text: "The change did not pass its checks or its acceptance check.",
    retry: false,
  },
  over_limits: {
    text: "The change is larger than this repository allows. A person decides whether a change this size goes out: review the request in Needs you, then publish.",
    retry: true,
  },
});

/**
 * Where a change past the size limits is decided: the inbox's permission requests, where
 * the over-limits request is listed.
 */
export const NEEDS_YOU_ROUTE = "#/home/needs-you?kind=permission";

/** The sandbox remedy, as the engine words it; shown in technical details. */
const NO_SANDBOX_FIX =
  "The checks run your project's code, so they need a sandbox and none is available. Start Docker or Podman and set CREWHAUS_SANDBOX=docker (or podman), or have the owner confirm the agreement line \"Runs your project's checks on this computer\".";

/**
 * A refusal's recorded cause in words: what happened, whether trying again can help, and
 * what to do instead. Only a slow or unreachable code host is worth another try.
 */
export const PUBLISH_WHYS = Object.freeze({
  "git-too-old": {
    text: "This computer's git is too old for workspaces.",
    retry: false,
    fix: "Update git to 2.38 or newer, then publish again.",
  },
  "repository-gone": {
    text: "This item's repository is no longer in the harness's spec.",
    retry: false,
    fix: "Add the repository back to the spec and rebuild the harness, then publish again.",
  },
  "repository-elsewhere": {
    text: "This item's workspace is in another of the harness's repositories.",
    retry: false,
    fix: "Publish it to the repository its workspace is in.",
  },
  "repository-unknown": {
    text: "The repository named is not one this harness delivers to.",
    retry: false,
    fix: "Name one of the repositories in the harness's spec.",
  },
  "repository-ambiguous": {
    text: "This harness delivers to several repositories, and none was named.",
    retry: false,
    fix: "Start the item again and name the repository its change goes to.",
  },
  "host-not-allowed": {
    text: "The code host address in the harness's spec is not one Home may reach.",
    retry: false,
    fix: "Correct the repository's server address in the spec and rebuild the harness.",
  },
  "host-timeout": { text: "GitHub did not answer in time.", retry: true, fix: null },
  "host-unreachable": { text: "GitHub could not be reached.", retry: true, fix: null },
  "host-refused": {
    text: "GitHub refused the request.",
    retry: false,
    fix: "Check the repository and the credential's access on GitHub, then publish again.",
  },
  "clone-settings": {
    text: "This harness's copy of the repository isn't as Home made it, so nothing was sent.",
    retry: false,
    fix: "A person puts the copy's git folder right; the workspace's CLI line shows where it is.",
  },
  "base-missing": {
    text: "The repository has no branch by the name the spec gives as its base.",
    retry: false,
    fix: "Correct the base branch in the spec and rebuild the harness.",
  },
  "base-moved": {
    text: "Newer work landed in the repository since this change was checked.",
    retry: false,
    fix: null,
  },
  "not-judged": { text: "No run has checked this exact change yet.", retry: false, fix: null },
  "no-sandbox": {
    text: "The checks could not run: this computer has no sandbox for them.",
    retry: false,
    fix: null,
    technical: NO_SANDBOX_FIX,
    noRunAgain: true,
  },
  "sandbox-failed": {
    text: "The checks could not start in the sandbox.",
    retry: false,
    fix: "Check that Docker or Podman is running, then start the item again.",
    noRunAgain: true,
  },
});

const PR_REF_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#(\d{1,9})$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** A pull request's state in words, with the mark beside it. */
export function pullWord(outcome) {
  switch (outcome?.state) {
    case "merged":
      return outcome.changed === true
        ? { word: "Merged with changes by a maintainer", tone: "ok" }
        : { word: "Merged", tone: "ok" };
    case "closed":
      return { word: "Closed without merging", tone: "off" };
    case "reverted":
      return { word: "Reverted", tone: "warn" };
    case "open":
      return outcome.review === "changes-requested"
        ? { word: "Changes requested", tone: "warn" }
        : { word: "In review", tone: "info" };
    default:
      return { word: "Opened", tone: "info" };
  }
}

const CHECK_WORDS = Object.freeze({
  pass: "Checks passed",
  fail: "A check failed",
  skipped: "No checks required",
  "not-run": "Checks did not run",
});
const ACCEPTANCE_WORDS = Object.freeze({
  pass: "Acceptance check passed",
  fail: "Acceptance check did not pass",
  "not-required": "No acceptance check required",
  "not-run": "Acceptance check did not run",
});

/** A verdict as words: the checks, then the acceptance check. */
export function verdictWords(verdict) {
  if (verdict === null || typeof verdict !== "object") return [];
  return [CHECK_WORDS[verdict.checks], ACCEPTANCE_WORDS[verdict.acceptance]].filter(
    (w) => typeof w === "string",
  );
}

/** A link's address, when it is one a page may open: http or https, nothing else. */
function safeUrl(url) {
  return typeof url === "string" && /^https?:\/\/[^\s]+$/.test(url) ? url : null;
}

const shortSha = (sha) => (typeof sha === "string" && SHA_RE.test(sha) ? sha.slice(0, 12) : null);

/** `crewhaus work publish`, for one item. */
export function publishTwin(wi, hrn) {
  return `crewhaus work publish ${wi} --harness ${hrn}`;
}

/** `crewhaus workspace show`, for one item. */
export function workspaceTwin(wi, hrn) {
  return `crewhaus workspace show ${wi} --harness ${hrn}`;
}

/**
 * What the item delivered, as cards: a pull request with its state and verdict, anything
 * else as its kind and reference. `workspace` is the item's `workspaces.get` answer, or
 * `null` when it has none.
 */
export function deliveredModel(delivered, title, workspace) {
  const attempts = Array.isArray(workspace?.attempts) ? workspace.attempts : [];
  return (Array.isArray(delivered) ? delivered : []).map((d) => {
    const ref = String(d?.ref ?? "");
    const pr = d?.kind === "pr" ? PR_REF_RE.exec(ref) : null;
    if (pr === null) return { kind: "other", text: `${String(d?.kind ?? "")}: ${ref}` };
    const number = Number(pr[1]);
    const outcome = workspace?.outcome?.pr === number ? workspace.outcome : null;
    const made = [...attempts].reverse().find((a) => a?.pr === number && a?.state === "done");
    return {
      kind: "pr",
      title: `PR #${number} opened: ${String(title ?? "")}`,
      ref,
      url: safeUrl(outcome?.url),
      ...pullWord(outcome ?? { state: "open" }),
      verdict: verdictWords(made?.verdict),
    };
  });
}

/**
 * Where the last publish stands, when it is not a pull request in review: `checking`
 * while GitHub has not confirmed it, `unfinished` with why and what to do. `null` otherwise.
 */
export function publishModel(workspace, item, can, hrn) {
  const attempts = Array.isArray(workspace?.attempts) ? workspace.attempts : [];
  const newest = attempts.at(-1);
  if (newest === undefined) return null;
  const wi = String(item?.id ?? workspace?.work ?? "");
  // A publish still running on this computer has not reached GitHub yet.
  if (newest.state === "started") {
    return {
      kind: "publishing",
      word: DELIVERY_COPY.publishing,
      tone: "info",
      detail: DELIVERY_COPY.publishingDetail,
      retry: null,
      twin: workspaceTwin(wi, hrn),
    };
  }
  if (newest.state === "unknown" || newest.state === "pushed") {
    return {
      kind: "checking",
      word: DELIVERY_COPY.checking,
      tone: "info",
      detail: DELIVERY_COPY.checkingDetail,
      retry: null,
      twin: workspaceTwin(wi, hrn),
    };
  }
  if (newest.state !== "failed" && newest.state !== "not-done") return null;
  // Checks that gave no answer for want of a sandbox: an attempt recorded before causes were.
  const why =
    newest.why ??
    (newest.code === "gate_failed" && newest.verdict?.checks === "not-run" ? "no-sandbox" : null);
  const reason =
    newest.state === "not-done"
      ? { text: "It did not reach GitHub.", retry: true }
      : (PUBLISH_WHYS[why] ??
        PUBLISH_REASONS[newest.code] ?? { text: "Something went wrong.", retry: false });
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const size =
    newest.code !== "over_limits" || !Number.isSafeInteger(newest.files)
      ? ""
      : Number.isSafeInteger(newest.lines)
        ? ` It changes ${count(newest.files, "file", "files")} and ${count(newest.lines, "line", "lines")}.`
        : ` It changes ${count(newest.files, "file", "files")}.`;
  const open = item?.state === "open";
  const may = can?.["h.run.submit"] === true;
  const sizeDecision = newest.state === "failed" && newest.code === "over_limits";
  return {
    kind: "unfinished",
    word: DELIVERY_COPY.unfinished,
    tone: "warn",
    detail: `${reason.text}${size}`,
    retry:
      reason.retry && open && may
        ? {
            label: sizeDecision ? DELIVERY_COPY.afterApproval : DELIVERY_COPY.retry,
            op: "work.publish",
            twin: publishTwin(wi, hrn),
          }
        : null,
    link: sizeDecision ? { href: NEEDS_YOU_ROUTE, text: DELIVERY_COPY.needsYou } : null,
    // After a fix only a person makes, the publish to run once it is made.
    again:
      reason.againAfterFix === true && open
        ? {
            label: DELIVERY_COPY.publishAgain,
            op: "work.publish",
            twin: publishTwin(wi, hrn),
            may,
          }
        : null,
    next:
      typeof reason.fix === "string"
        ? reason.fix
        : !reason.retry && open && reason.noRunAgain !== true
          ? DELIVERY_COPY.runAgain
          : null,
    technical: typeof reason.technical === "string" ? reason.technical : null,
    verdict: verdictWords(newest.verdict),
    twin: workspaceTwin(wi, hrn),
  };
}

/** What a merge gate checks, and why one did not pass, in words. */
const MERGE_GATE_WORDS = Object.freeze({
  scope: "the change is outside the rule's limits",
  host: "GitHub is not ready to merge it",
  acceptance: "the acceptance check did not pass for this commit",
  held_out: "the held-out checks did not pass",
  one_at_a_time: "an earlier merge is still waiting for its checks",
});
export const MERGE_REASON_WORDS = Object.freeze({
  checks_failed: "checks failed",
  checks_missing: "no checks ran",
  not_listed: "it changes a file that isn't on the rule's list",
  protected_path: "it changes a file that always waits for a person",
  test_or_setup: "it changes a test, a setup file or a file its checks use",
  unusual_file:
    "it changes a symbolic link, a submodule, or a file that isn't plain text or has an unusual name",
  review_required: "a review is required",
  skips_checks: "a commit message tells the code host to skip its checks",
  over_limit: "it is too large",
  stale: "the base or the branch moved",
  no_evidence: "nothing to check it against",
});

/** Why the scope gate refuses a change its rule does not cover: a person may still merge it. */
const NOT_COVERED = Object.freeze([
  "not_listed",
  "protected_path",
  "test_or_setup",
  "unusual_file",
  "over_limit",
]);

/** Why a gate refused, in words, and on which base: `null` when there is nothing to say. */
function mergeReasonWords(said) {
  const why = [
    MERGE_REASON_WORDS[said?.reason],
    said?.earlierBase === true ? "on an earlier base" : undefined,
  ].filter((part) => part !== undefined);
  return why.length === 0 ? null : why.join(", ");
}

/** A gate that kept a rule from merging, in words; `null` when it is none this page knows. */
function mergeGateWords(said) {
  const gate = MERGE_GATE_WORDS[said?.gate];
  if (gate === undefined) return null;
  const why = mergeReasonWords(said);
  return why === null ? gate : `${gate} (${why})`;
}

/** The words a merge says. */
export const MERGE_COPY = Object.freeze({
  ready: "Ready to merge",
  needsDecision: "Needs your decision",
  readyDetail: "Its acceptance check passed for this exact commit.",
  approved: (at) =>
    `Approved. It merges by itself once the code host allows it, until ${at}, unless the harness is paused or disabled. To stop it, close the pull request or pause the harness.`,
  approvedLate: "Approved, but not merged in time. Merge it again when its checks have passed.",
  merge: "Merge…",
  mergeAnyway: "Merge anyway…",
  revert: "Revert…",
  inspect: "Inspect",
  merged: "Merged.",
  reverted: "Reverted.",
  unconfirmed: "GitHub hasn't confirmed it yet. Home checks before anything is tried again.",
  changed: "The pull request changed after this was asked. The new commit gets its own decision.",
  hostRefused:
    "GitHub wouldn't merge it: its branch rules or checks aren't met. It needs a new decision.",
  revertConflict: "This can't be undone cleanly from here. A person finishes it on GitHub.",
  revertNotMerged: "Not reverted: GitHub doesn't show this pull request merged into its base.",
  revertOpened: (pr) =>
    `Revert pull request #${pr} is open and not merged. Once its checks pass, revert again or merge it on GitHub.`,
  notAllowed: "You may not do this here.",
  notMerged: (message) => `Not merged: ${message ?? "something went wrong."}`,
  notReverted: (message) => `Not reverted: ${message ?? "something went wrong."}`,
});

/** A pull request's page on the code host, from the item's own pull request's address. */
function pullUrlOf(itemPullUrl, pr) {
  const url = safeUrl(itemPullUrl);
  return url !== null && Number.isSafeInteger(pr) && /\/pull\/\d+$/.test(url)
    ? url.replace(/\/pull\/\d+$/, `/pull/${pr}`)
    : null;
}

/**
 * What a merge or revert answered, in words, with a link where there is somewhere to go:
 * not confirmed yet, the pull request changed, GitHub refused, a revert pull request
 * left open, or the reason the act itself gave. `null` when it succeeded. Pure.
 */
export function mergeAnswerWords(op, done, itemPullUrl = null, now = Date.now()) {
  const revert = op === "work.revert";
  if (done?.ok !== true) {
    const message = typeof done?.error?.message === "string" ? done.error.message : undefined;
    return { text: revert ? MERGE_COPY.notReverted(message) : MERGE_COPY.notMerged(message) };
  }
  const receipt = done.body?.receipt;
  const state = receipt?.state;
  if (state === "succeeded") return null;
  if (state === "unknown" || state === "accepted" || state === "running") {
    return { text: MERGE_COPY.unconfirmed };
  }
  const effects = Array.isArray(receipt?.effects) ? receipt.effects : [];
  const opened = effects.find((e) => e?.kind === "work.revert" && e?.status === "failed");
  const openedPr = Number(opened?.observed);
  if (revert && Number.isSafeInteger(openedPr) && openedPr > 0) {
    return {
      text: MERGE_COPY.revertOpened(openedPr),
      href: pullUrlOf(itemPullUrl, openedPr),
    };
  }
  const code = receipt?.outcome?.code;
  // What the effect that was not carried out says, else the outcome's own sentence.
  const undone = effects.find((e) => e?.kind === op && e?.status === "failed");
  if (code === "forbidden") {
    return typeof undone?.note === "string" && !revert
      ? { text: MERGE_COPY.notMerged(undone.note) }
      : { text: MERGE_COPY.notAllowed };
  }
  if (code === "conflict") {
    if (!revert) return { text: MERGE_COPY.changed };
    // A revert that was tried names itself among the effects; without one there was no merge to undo.
    const tried = effects.some((e) => e?.kind === "work.revert");
    return { text: tried ? MERGE_COPY.revertConflict : MERGE_COPY.revertNotMerged };
  }
  if (code === "precondition_failed") {
    if (revert) return { text: MERGE_COPY.notReverted() };
    // While its approval is kept, the answer says until when it merges by itself.
    return { text: approvedWords(done.body?.mergesUntil, now) ?? MERGE_COPY.hostRefused };
  }
  const why = [undone?.note, receipt?.outcome?.message].find((said) => typeof said === "string");
  return { text: revert ? MERGE_COPY.notReverted(why) : MERGE_COPY.notMerged(why) };
}

/** `crewhaus work merge` and `crewhaus work revert`, for one item. */
export function mergeTwin(wi, hrn) {
  return `crewhaus work merge ${wi} --harness ${hrn}`;
}
export function revertTwin(wi, hrn) {
  return `crewhaus work revert ${wi} --harness ${hrn}`;
}

/** The time of day a merge goes by itself until, as a reader sees it; `null` once that is past. */
function goesUntilWord(iso, now) {
  const ms = Date.parse(String(iso ?? ""));
  return now < ms
    ? new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
}

/** What an approved merge that waits for the code host does from here; `null` for any other. */
function approvedWords(iso, now) {
  if (!Number.isFinite(Date.parse(String(iso ?? "")))) return null;
  const at = goesUntilWord(iso, now);
  return at !== null ? MERGE_COPY.approved(at) : MERGE_COPY.approvedLate;
}

/** A time as a person reads it, in their own zone; `null` for one that is not a time. */
function whenWord(iso) {
  const ms = Date.parse(String(iso ?? ""));
  return Number.isFinite(ms)
    ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : null;
}

/**
 * What became of the item's pull request's merge, as words and the buttons it offers:
 * ready (with why a rule did not merge it yet), merged by a rule (and watched) or by a
 * person, being reverted, reverted, or a revert that could not merge. `null` when there is
 * none to show.
 */
export function mergeModel(workspace, item, can, hrn, now = Date.now()) {
  const merge = workspace?.merge;
  if (merge === null || typeof merge !== "object") return null;
  const wi = String(item?.id ?? workspace?.work ?? "");
  const may = can?.["h.run.submit"] === true;
  const sha = shortSha(merge.mergeSha);
  const how = [typeof merge.method === "string" ? merge.method : null, sha]
    .filter((p) => p !== null)
    .join(", ");
  const base = typeof merge.base === "string" && merge.base !== "" ? merge.base : "its base branch";
  const pullUrl = safeUrl(workspace?.outcome?.url);
  const revert = may
    ? {
        label: MERGE_COPY.revert,
        op: "work.revert",
        twin: revertTwin(wi, hrn),
        confirm: {
          title: "Revert this merge",
          lead: `This opens a pull request that undoes the merge, and merges it into ${base} if its checks have passed. If they haven't, revert again once they do.`,
          action: "Revert",
        },
      }
    : null;
  const revertedPr = Number.isSafeInteger(merge.revertPr) ? merge.revertPr : null;
  if (merge.state === "ready") {
    const { notMerged } = merge;
    // A held-out check that failed comes first, then the gate that stops the rule.
    const gates = [mergeGateWords(notMerged), mergeGateWords(notMerged?.also)];
    const failed = gates[0] !== null;
    const why = gates.filter((words) => words !== null).join(", and ");
    const notCovered = notMerged?.gate === "scope" && NOT_COVERED.includes(notMerged?.reason);
    // Only a record that every check of Home's own passed on it says that it was checked, and
    // only one that none ran says that.
    const checked = notMerged?.checked === true;
    const unchecked =
      checked || notMerged?.ran === true ? "" : "Home did not run its own checks on it. ";
    const commit = checked ? "at the commit that was checked" : "at exactly this commit";
    // What a yes does when the code host does not allow the merge yet.
    const approved = approvedWords(merge.mergesUntil, now);
    const at = goesUntilWord(merge.mergesUntil, now);
    const later =
      approved === null
        ? " If the code host doesn't allow it yet, it merges by itself once it does, for up to two hours, unless the harness is paused or disabled."
        : at !== null
          ? ` If the code host doesn't allow it yet, it merges by itself once it does, until ${at}, unless the harness is paused or disabled.`
          : "";
    return {
      word: failed ? MERGE_COPY.needsDecision : MERGE_COPY.ready,
      tone: failed ? "warn" : "info",
      detail: failed ? `Not merged automatically: ${why}.` : (approved ?? MERGE_COPY.readyDetail),
      action: may
        ? {
            label: failed ? MERGE_COPY.mergeAnyway : MERGE_COPY.merge,
            op: "work.merge",
            twin: mergeTwin(wi, hrn),
            confirm: notCovered
              ? {
                  title: "Merge this pull request yourself",
                  lead: `The merge rule doesn't cover it: ${mergeReasonWords(notMerged)}. ${unchecked}Merging now merges it into ${base}, ${commit}.${later}`,
                  action: "Merge anyway",
                }
              : {
                  title: failed ? "Merge without a passing check" : "Merge this pull request",
                  lead: failed
                    ? `A check did not pass: ${why}. ${unchecked}Merging now merges it into ${base} anyway, ${commit}.${later}`
                    : `This merges it into ${base}, at exactly this commit.${later}`,
                  action: failed ? "Merge anyway" : "Merge",
                },
          }
        : null,
      pullUrl,
    };
  }
  // A rule's revert that waits for its own checks: open, and nothing here to press.
  if (merge.state === "merged" && merge.watch === "rolling-back") {
    return {
      word: "Reverting",
      tone: "warn",
      detail: `The base's checks failed after the merge. Its revert${revertedPr !== null ? ` (PR #${revertedPr})` : ""} is open and merges once its checks pass.`,
      action: null,
      pullUrl,
    };
  }
  // A person's revert that already merged reads as reverted, before the next look at GitHub.
  if (merge.state === "merged" && revertedPr !== null) {
    return {
      word: "Reverted",
      tone: "warn",
      detail: `It was reverted (PR #${revertedPr}).`,
      action: null,
      pullUrl,
    };
  }
  if (merge.state === "reverted") {
    return {
      word: "Reverted",
      tone: "warn",
      detail:
        merge.by === "rule"
          ? `The base's checks failed after the merge, so it was reverted${Number.isSafeInteger(merge.revertPr) ? ` (PR #${merge.revertPr})` : ""}. The merge rule is paused until its owner resumes it.`
          : `It was reverted${Number.isSafeInteger(merge.revertPr) ? ` (PR #${merge.revertPr})` : ""}.`,
      action: null,
      pullUrl,
    };
  }
  if (merge.state === "revert-failed") {
    return {
      word: "Revert didn't merge",
      tone: "bad",
      detail: `The revert${Number.isSafeInteger(merge.revertPr) ? ` (PR #${merge.revertPr})` : ""} could not merge, and the base's checks are failing. Open the revert pull request on GitHub to finish it.`,
      action: null,
      pullUrl,
    };
  }
  if (merge.by === "rule") {
    const until = whenWord(merge.watchUntil);
    return {
      word: "Merged",
      tone: "ok",
      detail:
        merge.watch === "kept"
          ? "Merged · the base stayed green."
          : `Merged by your delegation rule${how !== "" ? ` (${how})` : ""}.${until !== null ? ` Watching the base's checks until ${until}.` : ""}`,
      action: merge.watch === "kept" ? null : revert,
      pullUrl,
    };
  }
  return {
    word: "Merged",
    tone: "ok",
    detail: `Merged from Home${how !== "" ? ` (${how})` : ""}.`,
    action: revert,
    pullUrl,
  };
}

/**
 * The workspace block: branch, where it started, and each check in words. A declared check
 * with no result on this commit is "Not run yet"; "declares no checks" only when it declares
 * none.
 */
export function workspaceModel(workspace, hrn) {
  if (workspace === null || typeof workspace !== "object") return null;
  const results = Array.isArray(workspace.checks) ? workspace.checks : [];
  const declared = Array.isArray(workspace.declared) ? workspace.declared.map(String) : null;
  const word = (c) => ({
    name: String(c?.name ?? ""),
    word: c?.passed === true ? "Passed" : `Failed (exit ${Number(c?.exit ?? 1)})`,
    tone: c?.passed === true ? "ok" : "bad",
  });
  const checks =
    declared === null
      ? results.map(word)
      : [
          ...declared.map((name) => {
            const result = results.find((r) => r?.name === name);
            return result !== undefined
              ? word(result)
              : { name, word: DELIVERY_COPY.notRunYet, tone: "off" };
          }),
          ...results.filter((r) => !declared.includes(String(r?.name ?? ""))).map(word),
        ];
  const attempts = Array.isArray(workspace.attempts) ? workspace.attempts : [];
  const newest = attempts.at(-1);
  const unran =
    newest?.why === "sandbox-failed"
      ? DELIVERY_COPY.sandboxFailed
      : newest?.why === "no-sandbox" ||
          (newest?.verdict?.checks === "not-run" && (declared?.length ?? 1) > 0)
        ? DELIVERY_COPY.noSandbox
        : null;
  return {
    branch: String(workspace.branch ?? ""),
    state:
      workspace.state === "closed"
        ? workspace.wip === true
          ? "Closed. Unfinished work was kept as a commit on its branch."
          : "Closed. Its branch is kept."
        : "Open",
    base: shortSha(workspace.baseSha),
    head: shortSha(workspace.headSha),
    checks,
    empty:
      checks.length > 0
        ? null
        : declared !== null
          ? DELIVERY_COPY.noChecks
          : DELIVERY_COPY.noResults,
    unran,
    hidden: Array.isArray(workspace.hidden) && workspace.hidden.includes("content"),
    reasons: typeof workspace.reasons === "string" ? workspace.reasons : null,
    logs: Array.isArray(workspace.logs)
      ? workspace.logs.map((l) => ({
          name: String(l?.name ?? ""),
          title: typeof l?.title === "string" ? l.title : `Output of ${String(l?.name ?? "")}`,
          text: String(l?.text ?? ""),
        }))
      : [],
    twin: workspaceTwin(String(workspace.work ?? ""), hrn),
  };
}

/** A feed row's delivery words: its pull request's number, or that GitHub is being asked. */
export function rowDelivery(summary) {
  if (summary === null || typeof summary !== "object") return null;
  const outcome = summary.outcome;
  if (outcome !== undefined && Number.isSafeInteger(outcome?.pr)) {
    return outcome.state === "merged" && outcome.changed === true
      ? `PR #${outcome.pr}, merged with changes by a maintainer`
      : `PR #${outcome.pr}`;
  }
  if (summary.publish === "unknown") return DELIVERY_COPY.checking;
  return null;
}

function twinLine(command) {
  if (typeof command !== "string" || command === "") return null;
  return el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: "CLI" }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
  ]);
}

/** A check's log, folded: it wraps at any width, and a long one scrolls in its own region. */
function foldedLog(summary, text) {
  return el("details", { class: "work-fold" }, [
    el("summary", { text: summary }),
    el("pre", { class: "mono", tabindex: "0", role: "region", "aria-label": summary, text }),
  ]);
}

/** Prose, folded: the judge's reasons, a paragraph per blank-line-separated part. */
function foldedProse(summary, text) {
  const parts = String(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
  return el("details", { class: "work-fold" }, [
    el("summary", { text: summary }),
    ...parts.map((p) => el("p", { text: p })),
  ]);
}

/**
 * The merge row: where it stands, and its one action with the command that does it. The
 * action asks first: a merge or a revert writes to the base.
 */
function mergeRow(merge, ref, after) {
  const status = el("p", { class: "muted", role: "status", "aria-live": "polite" });
  const row = el("div", { class: "work-action" }, [
    el("p", {}, [statusBadge(merge.tone, merge.word)]),
    el("p", { text: merge.detail }),
  ]);
  if (merge.action !== null) {
    const { action } = merge;
    const button = el("button", {
      class: action.op === "work.merge" ? "btn btn-primary" : "btn",
      type: "button",
      text: action.label,
    });
    const run = async () => {
      button.disabled = true;
      const done = await createAction(action.op, { params: { ref } }).run({ body: {} });
      button.disabled = false;
      const said = mergeAnswerWords(action.op, done, merge.pullUrl ?? null);
      if (said === null) {
        await after(done, action.op === "work.merge" ? MERGE_COPY.merged : MERGE_COPY.reverted);
        return;
      }
      status.textContent = said.text;
      if (typeof said.href === "string") {
        status.append(
          " ",
          el("a", { href: said.href, rel: "noopener noreferrer", text: "Open it on GitHub" }),
        );
      }
      announce(said.text);
    };
    button.addEventListener("click", () => {
      confirmAction({
        level: "confirm",
        title: action.confirm.title,
        lead: action.confirm.lead,
        action: action.confirm.action,
        onConfirm: () => run(),
      });
    });
    row.append(button, " ", twinLine(action.twin));
  }
  row.append(status);
  return row;
}

/**
 * The item page's Delivered and Workspace sections. `after(answer, words)` is the page's
 * own redraw after an action; `ref` is the item's `<harness>/work/<wi>`.
 */
export function deliverySections({ delivered, publish, merge = null, workspace, ref, after }) {
  const out = [];
  if (delivered.length > 0 || publish !== null || merge !== null) {
    const status = el("p", { class: "muted", role: "status", "aria-live": "polite" });
    const cards = el(
      "ul",
      { class: "work-cards" },
      delivered.map((card) =>
        card.kind === "pr"
          ? el("li", { class: "work-card" }, [
              el("p", {}, [
                card.url !== null
                  ? el("a", { href: card.url, rel: "noopener noreferrer", text: card.title })
                  : el("span", { text: card.title }),
                " ",
                statusBadge(card.tone, card.word),
              ]),
              card.verdict.length > 0
                ? el("p", { class: "muted", text: card.verdict.join(" · ") })
                : null,
            ])
          : el("li", { class: "work-card", text: card.text }),
      ),
    );
    const section = el("section", { class: "work-text", "aria-label": DELIVERY_COPY.delivered }, [
      el("h3", { text: DELIVERY_COPY.delivered }),
      delivered.length > 0 ? cards : null,
    ]);
    if (publish !== null) {
      const row = el("div", { class: "work-action" }, [
        el("p", {}, [statusBadge(publish.tone, publish.word)]),
        el("p", { text: publish.detail }),
        publish.verdict !== undefined && publish.verdict.length > 0
          ? el("p", { class: "muted", text: publish.verdict.join(" · ") })
          : null,
        publish.next !== undefined && publish.next !== null
          ? el("p", { text: publish.next })
          : null,
        publish.link !== undefined && publish.link !== null
          ? el("p", {}, [el("a", { href: publish.link.href, text: publish.link.text })])
          : null,
        publish.technical !== undefined && publish.technical !== null
          ? foldedProse(DELIVERY_COPY.technical, publish.technical)
          : null,
      ]);
      if (publish.retry !== null) {
        const button = el("button", {
          class: "btn btn-primary",
          type: "button",
          text: publish.retry.label,
        });
        button.addEventListener("click", async () => {
          button.disabled = true;
          const done = await createAction(publish.retry.op, { params: { ref } }).run({ body: {} });
          button.disabled = false;
          const receipt = done.ok ? done.body?.receipt : undefined;
          if (receipt?.state === "succeeded") {
            await after(done, DELIVERY_COPY.published);
            return;
          }
          status.textContent =
            receipt?.state === "unknown"
              ? DELIVERY_COPY.unconfirmed
              : DELIVERY_COPY.notPublished(done.ok ? done.body?.problem : done.error?.message);
          announce(status.textContent);
        });
        row.append(button, " ", twinLine(publish.retry.twin));
      }
      if (publish.again !== undefined && publish.again !== null) {
        // A secondary button, for once the fix above is made; its command either way.
        if (publish.again.may) {
          const again = el("button", { class: "btn", type: "button", text: publish.again.label });
          again.addEventListener("click", async () => {
            again.disabled = true;
            const done = await createAction(publish.again.op, { params: { ref } }).run({
              body: {},
            });
            again.disabled = false;
            const receipt = done.ok ? done.body?.receipt : undefined;
            if (receipt?.state === "succeeded") {
              await after(done, DELIVERY_COPY.published);
              return;
            }
            status.textContent =
              receipt?.state === "unknown"
                ? DELIVERY_COPY.unconfirmed
                : DELIVERY_COPY.notPublished(done.ok ? done.body?.problem : done.error?.message);
            announce(status.textContent);
          });
          row.append(again, " ");
        }
        row.append(twinLine(publish.again.twin));
      }
      section.append(row, status);
    }
    if (merge !== null) section.append(mergeRow(merge, ref, after));
    out.push(section);
  }
  if (workspace !== null) {
    out.push(
      el("section", { class: "work-text", "aria-label": DELIVERY_COPY.workspace }, [
        el("h3", { text: DELIVERY_COPY.workspace }),
        el("dl", { class: "kv" }, [
          el("dt", { text: "Branch" }),
          el("dd", {}, [el("code", { text: workspace.branch })]),
          el("dt", { text: "State" }),
          el("dd", { text: workspace.state }),
          workspace.base !== null
            ? [
                el("dt", { text: "Started from" }),
                el("dd", {}, [el("code", { text: workspace.base })]),
              ]
            : null,
          workspace.head !== null
            ? [
                el("dt", { text: "Last commit" }),
                el("dd", {}, [el("code", { text: workspace.head })]),
              ]
            : null,
        ]),
        el("h4", { text: "Checks" }),
        workspace.checks.length === 0
          ? el("p", { class: "muted", text: workspace.empty })
          : el(
              "ul",
              {},
              workspace.checks.map((c) =>
                el("li", {}, [statusBadge(c.tone, c.word), " ", el("code", { text: c.name })]),
              ),
            ),
        workspace.unran !== null ? el("p", { class: "muted", text: workspace.unran }) : null,
        workspace.hidden ? el("p", { class: "muted", text: DELIVERY_COPY.hiddenLogs }) : null,
        workspace.reasons !== null ? foldedProse(DELIVERY_COPY.why, workspace.reasons) : null,
        ...workspace.logs.map((l) => foldedLog(l.title, l.text)),
        twinLine(workspace.twin),
      ]),
    );
  }
  return out;
}
