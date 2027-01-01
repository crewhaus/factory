/**
 * Work › an item's delivery: a pull request as a card with its state and verdict in words
 * (never colour alone), "Checking with GitHub…" while a publish is not confirmed, "Publish
 * didn't finish" with Retry publishing only where trying again helps and its exact CLI twin,
 * the workspace with its checks in words, and the feed's rows naming their pull request.
 * DOM only by `createElement` and `textContent`; only operations the contract declares.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { KIND_WORDS, kindFilter } from "../assets/js/views/attention.js";
import {
  DELIVERY_COPY,
  MERGE_COPY,
  NEEDS_YOU_ROUTE,
  PUBLISH_REASONS,
  PUBLISH_WHYS,
  deliveredModel,
  mergeAnswerWords,
  mergeModel,
  mergeTwin,
  publishModel,
  publishTwin,
  pullWord,
  revertTwin,
  rowDelivery,
  verdictWords,
  workspaceModel,
  workspaceTwin,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/work-delivery.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { feedModel } from "../assets/js/views/work.js";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "work-delivery.js"),
  "utf8",
);
const EMBED = readFileSync(join(import.meta.dir, "embed", "runtime.ts"), "utf8");
const CONTRACT = join(import.meta.dir, "..", "..", "control-contract", "src");
const WORK_CODES = readFileSync(join(CONTRACT, "areas", "runtime-workspace.ts"), "utf8");

const HRN = "hrn_0123456789abcdef";
const WI = "wi_01m76e6f05hp514w9j4v3qymka";
const AT = "2026-11-25T00:00:00.000Z";
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const PASS = { checks: "pass", acceptance: "pass", sha: HEAD };

const attempt = (over: Record<string, unknown> = {}) => ({
  id: `${WI}:1`,
  attempt: 1,
  state: "done",
  at: AT,
  pr: 12,
  verdict: PASS,
  ...over,
});

const workspace = (over: Record<string, unknown> = {}) => ({
  work: WI,
  binding: "app",
  branch: "crewhaus/01m76e6f05-fix-the-date-parser",
  state: "open",
  baseSha: SHA,
  headSha: HEAD,
  attempts: [attempt()],
  outcome: { pr: 12, state: "open", at: AT, url: "https://github.com/acme/app/pull/12" },
  checks: [
    { name: "bun test", exit: 0, passed: true },
    { name: "bun run lint", exit: 2, passed: false },
  ],
  ...over,
});

describe("a pull request", () => {
  test("every state has its words and a mark, and the verdict is words", () => {
    const words = [
      { state: "open" },
      { state: "open", review: "approved" },
      { state: "open", review: "changes-requested" },
      { state: "merged" },
      { state: "merged", changed: true },
      { state: "closed" },
      { state: "reverted" },
    ].map((o) => pullWord({ pr: 1, at: AT, ...o }).word);
    expect(words).toEqual([
      "In review",
      "In review",
      "Changes requested",
      "Merged",
      "Merged with changes by a maintainer",
      "Closed without merging",
      "Reverted",
    ]);
    expect(verdictWords(PASS)).toEqual(["Checks passed", "Acceptance check passed"]);
    expect(verdictWords({ checks: "not-run", acceptance: "not-run", sha: HEAD })).toEqual([
      "Checks did not run",
      "Acceptance check did not run",
    ]);
    expect(verdictWords(undefined)).toEqual([]);
  });

  test("is a card named by its number and the item's title, linked only over http or https", () => {
    const cards = deliveredModel(
      [
        { kind: "pr", ref: "acme/app#12" },
        { kind: "report", ref: "reports/march.md" },
      ],
      "Fix the date parser",
      workspace(),
    );
    expect(cards).toEqual([
      {
        kind: "pr",
        title: "PR #12 opened: Fix the date parser",
        ref: "acme/app#12",
        url: "https://github.com/acme/app/pull/12",
        word: "In review",
        tone: "info",
        verdict: ["Checks passed", "Acceptance check passed"],
      },
      { kind: "other", text: "report: reports/march.md" },
    ]);
    const unsafe = workspace({
      outcome: { pr: 12, state: "merged", at: AT, url: "javascript:alert(1)" },
    });
    expect(deliveredModel([{ kind: "pr", ref: "acme/app#12" }], "T", unsafe)[0]).toMatchObject({
      url: null,
      word: "Merged",
    });
    // With no workspace to read, the card still says what was opened.
    expect(deliveredModel([{ kind: "pr", ref: "acme/app#3" }], "T", null)[0]).toMatchObject({
      title: "PR #3 opened: T",
      word: "In review",
      url: null,
      verdict: [],
    });
  });
});

describe("where the last publish stands", () => {
  const open = { id: WI, state: "open" };
  const can = { "h.run.submit": true };

  test("still running here: publishing, never a GitHub check it has not reached yet", () => {
    const model = publishModel(
      workspace({ attempts: [attempt({ state: "started" })] }),
      open,
      can,
      HRN,
    );
    expect(model).toMatchObject({ kind: "publishing", word: "Publishing…", retry: null });
    expect(model.detail).not.toContain("GitHub");
  });

  test("not confirmed: checking with GitHub, and nothing to press", () => {
    for (const state of ["unknown", "pushed"]) {
      const model = publishModel(workspace({ attempts: [attempt({ state })] }), open, can, HRN);
      expect(model).toMatchObject({
        kind: "checking",
        word: "Checking with GitHub…",
        retry: null,
        twin: workspaceTwin(WI, HRN),
      });
    }
    expect(publishModel(workspace(), open, can, HRN)).toBeNull();
    expect(publishModel(null, open, can, HRN)).toBeNull();
  });

  test("did not finish: why in words; retry only where it helps, for a person who may", () => {
    const failed = (code: string, more: Record<string, unknown> = {}) =>
      workspace({ attempts: [attempt({ state: "failed", code, pr: undefined, ...more })] });
    const retry = publishModel(failed("already_publishing"), open, can, HRN);
    expect(retry).toMatchObject({
      kind: "unfinished",
      word: "Publish didn't finish",
      retry: { label: "Retry publishing", op: "work.publish", twin: publishTwin(WI, HRN) },
      next: null,
    });
    // A credential GitHub refused is fixed first: trying again cannot help until then.
    const credential = publishModel(failed("credential_unavailable"), open, can, HRN);
    expect(credential).toMatchObject({
      retry: null,
      next: "Set the harness's code host token, or give it access to the repository, then publish again.",
      technical: "The token is read from the variable named by tool_config.codehost.token_env.",
      // Once the fix is made: a secondary publish, with the command that does it.
      again: { label: "Publish again", op: "work.publish", twin: publishTwin(WI, HRN), may: true },
    });
    expect(credential.next).not.toContain("tool_config");
    // Who may not still reads the command; a closed item offers nothing.
    expect(publishModel(failed("credential_unavailable"), open, {}, HRN)?.again).toMatchObject({
      twin: publishTwin(WI, HRN),
      may: false,
    });
    expect(
      publishModel(failed("credential_unavailable"), { id: WI, state: "closed" }, can, HRN)?.again,
    ).toBeNull();
    const again = publishModel(failed("checks_failed"), open, can, HRN);
    expect(again).toMatchObject({ retry: null, next: DELIVERY_COPY.runAgain });
    expect(again.detail).toBe("A check failed.");
    const big = publishModel(failed("over_limits", { files: 21, lines: 40 }), open, can, HRN);
    expect(big.detail).toContain("21 files and 40 lines");
    expect(big.retry).toMatchObject({ label: "Publish after approval" });
    const lost = publishModel(
      workspace({ attempts: [attempt({ state: "not-done", pr: undefined })] }),
      open,
      can,
      HRN,
    );
    expect(lost).toMatchObject({ retry: { label: "Retry publishing" } });
    // Who may not, and an item that is not open, get the words and no button.
    expect(publishModel(failed("unsupported_host"), open, {}, HRN)?.retry).toBeNull();
    expect(
      publishModel(failed("unsupported_host"), { id: WI, state: "closed" }, can, HRN)?.retry,
    ).toBeNull();
    // Every refusal code the contract names has its words.
    const codes = [
      ...(/WORK_PUBLISH_CODES = deepFreeze\(\[([^\]]+)\]/.exec(WORK_CODES)?.[1] ?? "").matchAll(
        /"([a-z_]+)"/g,
      ),
    ].map((m) => m[1]);
    expect(codes.length).toBe(10);
    expect(Object.keys(PUBLISH_REASONS).sort()).toEqual([...codes].sort());
  });

  test("a cause the code alone does not say: its own words, and a retry only for a slow or unreachable host", () => {
    const failed = (code: string, more: Record<string, unknown> = {}) =>
      workspace({ attempts: [attempt({ state: "failed", code, pr: undefined, ...more })] });
    const old = publishModel(failed("unsupported_host", { why: "git-too-old" }), open, can, HRN);
    expect(old).toMatchObject({
      detail: "This computer's git is too old for workspaces.",
      retry: null,
      next: "Update git to 2.38 or newer, then publish again.",
    });
    const several = publishModel(
      failed("unsupported_host", { why: "repository-ambiguous" }),
      open,
      can,
      HRN,
    );
    expect(several).toMatchObject({
      detail: "This harness delivers to several repositories, and none was named.",
      retry: null,
      next: "Start the item again and name the repository its change goes to.",
    });
    expect(several.detail).not.toContain("could not be reached");
    for (const why of ["host-timeout", "host-unreachable"]) {
      expect(
        publishModel(failed("unsupported_host", { why }), open, can, HRN)?.retry,
      ).toMatchObject({ label: "Retry publishing" });
    }
    // A local cause, and one with no cause recorded, never offer a retry.
    for (const why of ["host-refused", "clone-settings", "base-missing", "repository-gone"]) {
      expect(publishModel(failed("unsupported_host", { why }), open, can, HRN)?.retry).toBeNull();
    }
    expect(publishModel(failed("unsupported_host"), open, can, HRN)?.retry).toBeNull();
    // Every cause the contract names has its words.
    const whys = [
      ...(/WORK_PUBLISH_WHYS = deepFreeze\(\[([^\]]+)\]/.exec(WORK_CODES)?.[1] ?? "").matchAll(
        /"([a-z-]+)"/g,
      ),
    ].map((m) => m[1]);
    expect(whys.length).toBe(15);
    expect(Object.keys(PUBLISH_WHYS).sort()).toEqual([...whys].sort());
  });

  test("checks with no sandbox: says so, names the remedy in technical details, and does not say to run again", () => {
    const unran = { checks: "not-run", acceptance: "not-run", sha: HEAD };
    for (const more of [{ why: "no-sandbox" }, {}]) {
      const model = publishModel(
        workspace({
          attempts: [
            attempt({
              state: "failed",
              code: "gate_failed",
              pr: undefined,
              verdict: unran,
              ...more,
            }),
          ],
        }),
        open,
        can,
        HRN,
      );
      expect(model).toMatchObject({
        detail: "The checks could not run: this computer has no sandbox for them.",
        retry: null,
        next: null,
      });
      expect(model.detail).not.toContain("did not pass");
      expect(model.technical).toContain("CREWHAUS_SANDBOX");
    }
    // A real failure still says it did not pass, and to run again.
    const real = publishModel(
      workspace({
        attempts: [
          attempt({
            state: "failed",
            code: "gate_failed",
            pr: undefined,
            verdict: { checks: "pass", acceptance: "fail", sha: HEAD },
          }),
        ],
      }),
      open,
      can,
      HRN,
    );
    expect(real).toMatchObject({
      detail: "The change did not pass its checks or its acceptance check.",
      next: DELIVERY_COPY.runAgain,
      technical: null,
    });
  });

  test("a change past the size limits says where a person decides, and its button publishes after that", () => {
    const big = (more: Record<string, unknown>) =>
      publishModel(
        workspace({
          attempts: [attempt({ state: "failed", code: "over_limits", pr: undefined, ...more })],
        }),
        open,
        can,
        HRN,
      );
    const both = big({ files: 40, lines: 900 });
    expect(both.detail).toContain("review the request in Needs you, then publish");
    expect(both.detail).toContain("It changes 40 files and 900 lines.");
    expect(both).toMatchObject({
      retry: { label: "Publish after approval", op: "work.publish" },
      link: { href: NEEDS_YOU_ROUTE, text: "Open Needs you" },
    });
    // A count that is not there is left out, never shown as zero.
    const filesOnly = big({ files: 40 });
    expect(filesOnly.detail).toContain("It changes 40 files.");
    expect(filesOnly.detail).not.toContain("0 lines");
    expect(filesOnly.detail).not.toContain("lines");
  });

  test("the twins are commands the CLI takes", () => {
    expect(publishTwin(WI, HRN)).toBe(`crewhaus work publish ${WI} --harness ${HRN}`);
    expect(workspaceTwin(WI, HRN)).toBe(`crewhaus workspace show ${WI} --harness ${HRN}`);
  });
});

describe("the workspace", () => {
  test("its branch, where it started, and each check in words", () => {
    const model = workspaceModel(
      workspace({
        reasons: "It fits.",
        logs: [
          { name: "bun test", text: "ok" },
          { name: "merge-files", title: "Files that wait for a person", text: "a.sh" },
        ],
      }),
      HRN,
    );
    expect(model).toMatchObject({
      branch: "crewhaus/01m76e6f05-fix-the-date-parser",
      state: "Open",
      base: SHA.slice(0, 12),
      head: HEAD.slice(0, 12),
      checks: [
        { name: "bun test", word: "Passed", tone: "ok" },
        { name: "bun run lint", word: "Failed (exit 2)", tone: "bad" },
      ],
      hidden: false,
      reasons: "It fits.",
      // A check's log is its output; anything else says what it is.
      logs: [
        { name: "bun test", title: "Output of bun test", text: "ok" },
        { name: "merge-files", title: "Files that wait for a person", text: "a.sh" },
      ],
    });
    expect(
      workspaceModel(workspace({ state: "closed", wip: true, hidden: ["content"] }), HRN),
    ).toMatchObject({
      state: "Closed. Unfinished work was kept as a commit on its branch.",
      hidden: true,
      reasons: null,
    });
    expect(workspaceModel(null, HRN)).toBeNull();
  });

  test("a declared check with no result is not run yet; 'declares no checks' only when it declares none", () => {
    const fresh = workspaceModel(
      workspace({ declared: ["bun test"], checks: undefined, attempts: [] }),
      HRN,
    );
    expect(fresh).toMatchObject({
      checks: [{ name: "bun test", word: "Not run yet", tone: "off" }],
      empty: null,
      unran: null,
    });
    const none = workspaceModel(workspace({ declared: [], checks: undefined }), HRN);
    expect(none).toMatchObject({ checks: [], empty: DELIVERY_COPY.noChecks });
    // Nothing says what the repository declares: no claim that it declares none.
    const unknown = workspaceModel(workspace({ checks: undefined, attempts: [] }), HRN);
    expect(unknown).toMatchObject({ checks: [], empty: DELIVERY_COPY.noResults });
    expect(unknown.empty).not.toBe(DELIVERY_COPY.noChecks);
    const noSandbox = workspaceModel(
      workspace({
        declared: ["bun test"],
        checks: undefined,
        attempts: [
          attempt({
            state: "failed",
            code: "gate_failed",
            why: "no-sandbox",
            verdict: { checks: "not-run", acceptance: "not-run", sha: HEAD },
          }),
        ],
      }),
      HRN,
    );
    expect(noSandbox).toMatchObject({
      checks: [{ name: "bun test", word: "Not run yet" }],
      unran: DELIVERY_COPY.noSandbox,
    });
  });
});

describe("the feed", () => {
  test("a delivered item's row names its pull request; one being looked up says so", () => {
    const entry = {
      kind: "item",
      id: WI,
      label: "Fix the date parser",
      status: "in-review",
      statusWord: "In review",
      item: { id: WI, state: "open" },
    };
    const feed = { sections: { delivered: { items: [entry] } } };
    const row = (w: unknown[]) => feedModel(feed, HRN, w).groups[0].parts[0].rows[0];
    expect(row([]).detail).toBeNull();
    expect(row([{ work: WI, outcome: { pr: 12, state: "open", at: AT } }]).detail).toBe("PR #12");
    expect(
      row([{ work: WI, outcome: { pr: 12, state: "merged", changed: true, at: AT } }]).detail,
    ).toBe("PR #12, merged with changes by a maintainer");
    expect(row([{ work: WI, publish: "unknown" }]).detail).toBe("Checking with GitHub…");
    expect(rowDelivery(null)).toBeNull();
  });
});

describe("the module", () => {
  test("ships through the runtime area's embed file; DOM by createElement and textContent only", () => {
    expect(EMBED).toContain(
      'import workDeliveryJs from "../../assets/js/views/work-delivery.js" with { type: "text" }',
    );
    expect(EMBED).toContain('"/assets/js/views/work-delivery.js"');
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE).not.toContain(banned);
    }
    expect(SOURCE).not.toContain("/api/v1/");
    const ops = [...new Set([...SOURCE.matchAll(/op: "([a-z.A-Z]+)"/g)].map((m) => m[1]))];
    expect(ops.sort()).toEqual(["work.merge", "work.publish", "work.revert"]);
    for (const op of ops) expect(WORK_CODES).toContain(`id: "${op}"`);
  });

  test("its words carry no package names, keys or shapes", () => {
    const reasons = Object.values(PUBLISH_REASONS).map((r) => (r as { text: string }).text);
    const said = Object.values(DELIVERY_COPY).map((w) => (typeof w === "function" ? w() : w));
    const words = JSON.stringify([said, reasons]);
    for (const jargon of ["@crewhaus", "tool_config", "yaml", "wi_", "work.", "jsonl", "_"]) {
      expect(`${jargon}: ${words.includes(jargon)}`).toBe(`${jargon}: false`);
    }
  });
});

describe("where an over-limits change is decided", () => {
  test("the link opens the inbox filtered to the kind the request is listed under", () => {
    const query = Object.fromEntries(new URLSearchParams(NEEDS_YOU_ROUTE.split("?")[1] ?? ""));
    expect(NEEDS_YOU_ROUTE.startsWith("#/home/needs-you")).toBe(true);
    // The request is a tool request: its kind is a permission, and the filter names it.
    expect(kindFilter({ query })).toBe("permission");
    expect(Object.hasOwn(KIND_WORDS, query["kind"] ?? "")).toBe(true);
  });
});

describe("a pull request's merge", () => {
  const item = { id: WI, state: "open" };
  const can = { "h.run.submit": true };
  const merged = (merge: Record<string, unknown>) => workspace({ merge });
  /** What a yes does when the code host does not allow the merge yet. */
  const LATER =
    " If the code host doesn't allow it yet, it merges by itself once it does, for up to two hours, unless the harness is paused or disabled.";

  test("ready: merged by a person from here, with the command that does it; why a rule did not, in words", () => {
    const ready = mergeModel(
      merged({ state: "ready", notMerged: { gate: "held_out", reason: "checks_failed" } }),
      item,
      can,
      HRN,
    );
    // A check did not pass: it needs a person's decision, never "ready", and the dialog says which.
    expect(ready).toMatchObject({
      word: "Needs your decision",
      detail: "Not merged automatically: the held-out checks did not pass (checks failed).",
      action: { label: "Merge anyway…", op: "work.merge", twin: mergeTwin(WI, HRN) },
    });
    expect(ready?.action?.confirm?.lead).toContain("the held-out checks did not pass");
    const clean = mergeModel(merged({ state: "ready", base: "main" }), item, can, HRN);
    expect(clean).toMatchObject({ word: "Ready to merge", action: { label: "Merge…" } });
    // No record says that Home's own checks ran on it, so nothing here says that it was checked.
    expect(clean?.detail).toBe("Its acceptance check passed for this exact commit.");
    expect(clean?.action?.confirm?.lead).toBe(
      `This merges it into main, at exactly this commit.${LATER}`,
    );
    expect(mergeModel(merged({ state: "ready" }), item, {}, HRN)?.action).toBeNull();
  });

  test("a change its rule does not cover: why, and whether Home's own checks ran on it", () => {
    const dialog = (notMerged: Record<string, unknown>) => {
      const model = mergeModel(merged({ state: "ready", base: "main", notMerged }), item, can, HRN);
      return model?.action?.confirm;
    };
    const REASONS = {
      not_listed: "it changes a file that isn't on the rule's list",
      test_or_setup: "it changes a test, a setup file or a file its checks use",
      unusual_file:
        "it changes a symbolic link, a submodule, or a file that isn't plain text or has an unusual name",
      protected_path: "it changes a file that always waits for a person",
      over_limit: "it is too large",
    };
    for (const [reason, words] of Object.entries(REASONS)) {
      const title = "Merge this pull request yourself";
      const action = "Merge anyway";
      expect(dialog({ gate: "scope", reason })).toEqual({
        title,
        lead: `The merge rule doesn't cover it: ${words}. Home did not run its own checks on it. Merging now merges it into main, at exactly this commit.${LATER}`,
        action,
      });
      expect(dialog({ gate: "scope", reason, checked: true })).toEqual({
        title,
        lead: `The merge rule doesn't cover it: ${words}. Merging now merges it into main, at the commit that was checked.${LATER}`,
        action,
      });
    }
    // Any other gate, and any other reason, is a check that did not pass.
    for (const other of [
      { gate: "scope", reason: "no_evidence" },
      { gate: "held_out", reason: "not_listed" },
      { gate: "host", reason: "checks_failed" },
      { gate: "scope" },
    ]) {
      expect(dialog(other)?.title).toBe("Merge without a passing check");
      expect(dialog(other)?.lead).toStartWith("A check did not pass: ");
      expect(dialog(other)?.lead).toEndWith(
        `. Home did not run its own checks on it. Merging now merges it into main anyway, at exactly this commit.${LATER}`,
      );
      const ran = dialog({ ...other, checked: true })?.lead;
      expect(ran).toEndWith(
        `. Merging now merges it into main anyway, at the commit that was checked.${LATER}`,
      );
      expect(ran).not.toContain("did not run");
    }
    // Its checks ran, and did not all pass or not on this base: neither is said.
    for (const said of [
      { gate: "scope", reason: "over_limit", ran: true },
      { gate: "held_out", reason: "checks_failed", ran: true },
      {
        gate: "held_out",
        reason: "checks_failed",
        ran: true,
        earlierBase: true,
        also: { gate: "scope", reason: "not_listed" },
      },
    ]) {
      const lead = dialog(said)?.lead;
      expect(lead).toEndWith(`at exactly this commit.${LATER}`);
      expect(lead).not.toContain("did not run");
      expect(lead).not.toContain("checked");
    }
    expect(
      dialog({
        gate: "held_out",
        reason: "checks_failed",
        ran: true,
        also: { gate: "scope", reason: "over_limit" },
      }),
    ).toEqual({
      title: "Merge without a passing check",
      lead: `A check did not pass: the held-out checks did not pass (checks failed), and the change is outside the rule's limits (it is too large). Merging now merges it into main anyway, at exactly this commit.${LATER}`,
      action: "Merge anyway",
    });
    expect(dialog({ gate: "scope", reason: "over_limit", earlierBase: true })?.lead).toStartWith(
      "The merge rule doesn't cover it: it is too large, on an earlier base. ",
    );
    // Only the record itself says so: nothing else a reader is sent does.
    for (const checked of [undefined, false, "true", 1]) {
      expect(dialog({ gate: "scope", reason: "over_limit", checked })?.lead).toContain(
        "Home did not run its own checks on it.",
      );
    }
  });

  test("merged by a rule: how, and the watch; after it, that the base stayed green", () => {
    const watching = mergeModel(
      merged({
        state: "merged",
        by: "rule",
        method: "squash",
        mergeSha: SHA,
        watch: "open",
        watchUntil: AT,
      }),
      item,
      can,
      HRN,
    );
    expect(watching?.detail).toStartWith("Merged by your delegation rule (squash, aaaaaaaaaaaa).");
    expect(watching?.detail).toContain("Watching the base's checks until");
    expect(watching?.action).toMatchObject({
      label: "Revert…",
      op: "work.revert",
      twin: revertTwin(WI, HRN),
    });
    // The revert asks first, and says what it writes to.
    expect(watching?.action?.confirm?.lead).toContain("merges it into its base branch");
    const kept = mergeModel(merged({ state: "merged", by: "rule", watch: "kept" }), item, can, HRN);
    expect(kept).toMatchObject({ detail: "Merged · the base stayed green.", action: null });
  });

  test("reverted, and a revert that could not merge, say so and offer nothing", () => {
    expect(
      mergeModel(merged({ state: "reverted", by: "rule", revertPr: 13 }), item, can, HRN),
    ).toMatchObject({ word: "Reverted", tone: "warn", action: null });
    const failed = mergeModel(merged({ state: "revert-failed", revertPr: 13 }), item, can, HRN);
    expect(failed).toMatchObject({ tone: "bad", action: null });
    expect(failed?.detail).toContain("PR #13");
    expect(mergeModel(workspace(), item, can, HRN)).toBeNull();
  });

  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  test("an approved merge says until when it goes by itself and how to stop it; then that it waits", () => {
    const until = Date.parse("2026-12-29T14:20:00.000Z");
    const merge = { state: "ready", mergesUntil: new Date(until).toISOString() };
    const at = (now: number) => mergeModel(merged(merge), item, can, HRN, now);
    const before = at(until - 1);
    expect([before?.word, before?.detail]).toEqual([
      "Ready to merge",
      `Approved. It merges by itself once the code host allows it, until ${clock(until)}, unless the harness is paused or disabled. To stop it, close the pull request or pause the harness.`,
    ]);
    expect(before?.action?.confirm?.lead).toEndWith(
      `If the code host doesn't allow it yet, it merges by itself once it does, until ${clock(until)}, unless the harness is paused or disabled.`,
    );
    const after = at(until);
    expect(after?.detail).toBe(
      "Approved, but not merged in time. Merge it again when its checks have passed.",
    );
    expect(after?.action?.op).toBe("work.merge");
    expect(after?.action?.confirm?.lead).toEndWith("at exactly this commit.");
  });

  test("a rule's revert that waits for its checks reads as reverting, never as reverted", () => {
    const model = mergeModel(
      merged({ state: "merged", by: "rule", watch: "rolling-back", revertPr: 13 }),
      item,
      can,
      HRN,
    );
    expect(model).toMatchObject({ word: "Reverting", tone: "warn", action: null });
    expect(model?.detail).toBe(
      "The base's checks failed after the merge. Its revert (PR #13) is open and merges once its checks pass.",
    );
    expect(JSON.stringify(model)).not.toContain("Reverted");
  });

  test("a person's revert that already merged reads as reverted, with nothing left to press", () => {
    const model = mergeModel(
      merged({ state: "merged", by: "person", revertPr: 12 }),
      item,
      can,
      HRN,
    );
    expect(model).toMatchObject({ word: "Reverted", action: null });
    expect(model?.detail).toContain("PR #12");
    expect(MERGE_COPY.reverted).toBe("Reverted.");
  });

  test("what a merge or a revert answered, in words: never 'something went wrong' for a known cause", () => {
    const answer = (receipt: Record<string, unknown>) => ({ ok: true, body: { receipt } });
    expect(mergeAnswerWords("work.merge", answer({ state: "succeeded" }))).toBeNull();
    for (const state of ["unknown", "accepted", "running"]) {
      expect(mergeAnswerWords("work.merge", answer({ state }))?.text).toBe(
        "GitHub hasn't confirmed it yet. Home checks before anything is tried again.",
      );
    }
    expect(
      mergeAnswerWords("work.merge", answer({ state: "failed", outcome: { code: "conflict" } }))
        ?.text,
    ).toBe("The pull request changed after this was asked. The new commit gets its own decision.");
    expect(
      mergeAnswerWords(
        "work.merge",
        answer({ state: "failed", outcome: { code: "precondition_failed" } }),
      )?.text,
    ).toBe(
      "GitHub wouldn't merge it: its branch rules or checks aren't met. It needs a new decision.",
    );
    // Refused: with its reason where the answer has one.
    const refused = (effects?: readonly unknown[]) =>
      mergeAnswerWords(
        "work.merge",
        answer({ state: "failed", outcome: { code: "forbidden" }, ...(effects && { effects }) }),
      )?.text;
    expect(refused()).toBe("You may not do this here.");
    expect(
      refused([{ kind: "work.merge", status: "failed", note: "only the owner may merge this" }]),
    ).toBe("Not merged: only the owner may merge this");
    // While its approval is kept, the answer says what follows, as the card does.
    const until = Date.parse("2026-12-29T14:20:00.000Z");
    const kept = {
      ok: true,
      body: {
        receipt: { state: "failed", outcome: { code: "precondition_failed" } },
        mergesUntil: new Date(until).toISOString(),
      },
    };
    const said = (now: number) => mergeAnswerWords("work.merge", kept, null, now)?.text;
    expect(said(until - 1)).toBe(MERGE_COPY.approved(clock(until)));
    expect(said(until)).toBe(MERGE_COPY.approvedLate);
    const opened = mergeAnswerWords(
      "work.revert",
      answer({
        state: "failed",
        outcome: { code: "precondition_failed" },
        effects: [{ kind: "work.revert", status: "failed", observed: "13" }],
      }),
      "https://github.com/acme/app/pull/12",
    );
    expect(opened).toEqual({
      text: "Revert pull request #13 is open and not merged. Once its checks pass, revert again or merge it on GitHub.",
      href: "https://github.com/acme/app/pull/13",
    });
    // One that was not carried out, and whose approval is kept, says which file is closed.
    const note = 'nothing was done and the approval is not used up by this: "000001.jsonl"';
    for (const [op, said] of [
      ["work.merge", "Not merged"],
      ["work.revert", "Not reverted"],
    ] as const) {
      const undone = { state: "failed", outcome: { code: "unavailable", message: "Try again." } };
      const effects = [{ kind: op, status: "failed", note }];
      expect(mergeAnswerWords(op, answer({ ...undone, effects }))?.text).toBe(`${said}: ${note}`);
      expect(mergeAnswerWords(op, answer(undone))?.text).toBe(`${said}: Try again.`);
    }
    // A revert that was tried and one with no merge to undo are told apart.
    const conflict = (effects: readonly unknown[]) =>
      mergeAnswerWords(
        "work.revert",
        answer({ state: "failed", outcome: { code: "conflict" }, effects }),
      )?.text;
    expect(conflict([{ kind: "work.revert", status: "failed" }])).toBe(
      "This can't be undone cleanly from here. A person finishes it on GitHub.",
    );
    expect(conflict([])).toBe(
      "Not reverted: GitHub doesn't show this pull request merged into its base.",
    );
  });
});
