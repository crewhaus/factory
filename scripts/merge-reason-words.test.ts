/**
 * Every reason a merge gate gives is worded, and worded the same, in the three places that print
 * one: the inbox's sentences, Home's inbox view and Home's work page. No package may import all
 * three, so they are held together here.
 */
import { describe, expect, test } from "bun:test";
import { mergeWhyText } from "../packages/attention/src/adapters/decisions";
import { REASON_WORDS, sentenceOf } from "../packages/attention/src/sentences";
import { MERGE_GATE_REASONS } from "../packages/control-service/src/merges";
import { GATE_REASON_WORDS, textOf } from "../packages/hangar-ui/assets/js/views/attention.js";
import {
  MERGE_REASON_WORDS,
  mergeModel,
} from "../packages/hangar-ui/assets/js/views/work-delivery.js";

const ACCEPTANCE = "the acceptance check did not pass for this commit";

describe("why a merge waits, in words", () => {
  test("each reason has its words, the same in the inbox and on the work page", () => {
    const places = { inbox: REASON_WORDS, view: GATE_REASON_WORDS, page: MERGE_REASON_WORDS };
    for (const [place, words] of Object.entries(places)) {
      expect([place, Object.keys(words).sort()]).toEqual([place, [...MERGE_GATE_REASONS].sort()]);
      expect([place, words]).toEqual([place, REASON_WORDS]);
    }
    expect(MERGE_GATE_REASONS.length).toBeGreaterThan(9);
  });

  test("a failed check, the gate after it and an earlier base read the same everywhere", () => {
    const scope = { gate: "scope", reason: "over_limit" };
    const failed = { gate: "held_out", reason: "checks_failed" };
    const earlier = { earlierBase: true } as const;
    const large = "the change is outside the rule's limits (it is too large";
    const checks = "the held-out checks did not pass (checks failed";
    for (const [said, words] of [
      [scope, `${large})`],
      [{ ...scope, ...earlier }, `${large}, on an earlier base)`],
      [{ gate: "acceptance", ...earlier }, `${ACCEPTANCE} (on an earlier base)`],
      [{ gate: "acceptance" }, ACCEPTANCE],
      [{ ...failed, also: scope }, `${checks}), and ${large})`],
      [{ ...failed, ...earlier, also: scope }, `${checks}, on an earlier base), and ${large})`],
      [
        { ...failed, also: { ...scope, ...earlier } },
        `${checks}), and ${large}, on an earlier base)`,
      ],
    ] as const) {
      const sentence = `Not merged automatically: ${words}.`;
      const text = mergeWhyText(said);
      expect([said, sentenceOf(text)] as unknown).toEqual([said, sentence]);
      expect([said, textOf(text)] as unknown).toEqual([said, sentence]);
      const page = mergeModel({ merge: { state: "ready", notMerged: said } }, {}, {}, "");
      expect([said, page?.detail] as unknown).toEqual([said, sentence]);
    }
  });

  test("what a file on no list, a test, an unusual file and a protected one are called", () => {
    expect(REASON_WORDS).toMatchObject({
      not_listed: "it changes a file that isn't on the rule's list",
      test_or_setup: "it changes a test, a setup file or a file its checks use",
      unusual_file:
        "it changes a symbolic link, a submodule, or a file that isn't plain text or has an unusual name",
      protected_path: "it changes a file that always waits for a person",
    });
  });
});
