/**
 * `redactText` reads its text once, however many values it replaces.
 *
 * It replaced its hits one distinct value at a time, `split` and `join` over
 * the whole text for each, and every rating, mined sample and synthesized
 * example passes through it before it lands in a dataset. It now hands the
 * hits to the redactor's own `replaceValues`, which finds them all in one
 * scan; the text it returns is the one the passes returned.
 *
 * The work is counted with tool-code's __test__/js-work.ts, which charges a
 * string `split` the whole string it splits and a slice its characters.
 * Detection is handed precomputed matches, so what is counted is the
 * replacement. Never timed.
 */
import { describe, expect, test } from "bun:test";
import { type PiiDetector, detectPii } from "@crewhaus/pii-redactor";
import { jsWork } from "../../tool-code/src/__test__/js-work";
import { INGESTION_PII_DETECTORS, dedupePiiHits, redactText } from "./redact";

/** Counted work per character of text and values; about 2 here. */
const WORK_PER_CHARACTER = 6;

/** Seeded, so a failure names the same input every run. */
function rng(start: number): () => number {
  const state = { seed: start };
  return () => {
    state.seed = (state.seed + 0x6d2b79f5) | 0;
    let t = Math.imul(state.seed ^ (state.seed >>> 15), 1 | state.seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("redactText", () => {
  test("a webhook signing secret and a bot token are redacted, alone and in an API URL", () => {
    const secret = ["wh", "sec_"].join("") + Buffer.alloc(31, 0xfb).toString("base64");
    const token = ["123456789", "aB3_-".repeat(7)].join(":");
    const marker = "[REDACTED:secret]";
    expect(redactText(`use ${secret} here`)).toBe(`use ${marker} here`);
    expect(redactText(`use ${token} here`)).toBe(`use ${marker} here`);
    const urlSafe = secret.replaceAll("+", "-").replaceAll("/", "_");
    expect(redactText(`use ${urlSafe} here`)).toBe(`use ${marker} here`);
    for (const id of ["123456", "12345678", "123456789", "1234567890"]) {
      for (const front of ["", "bot", "x/bot"]) {
        const said = `Authorization: Bearer ${front}${id}:${"aB3_-".repeat(7)}, and more`;
        expect(redactText(said)).not.toContain("aB3_-");
        expect(redactText(said)).toEndWith(", and more");
        expect(redactText(JSON.stringify({ said }))).not.toContain("aB3_-");
      }
    }
    expect(redactText("Bearer abcdefgh12==, x")).toBe(`${marker}, x`);
    for (const path of ["", "file/"]) {
      expect(redactText(`https://api.telegram.org/${path}bot${token}/a`)).toBe(
        `https://api.telegram.org/${path}${marker}/a`,
      );
    }
    for (const text of [
      ["wh", "sec_test"].join(""),
      "123456:123e4567-e89b-12d3-a456-426614174000",
      `sha256:${"a1".repeat(32)}`,
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  test("thousands of distinct addresses cost about their length", () => {
    const measured = [2_000, 4_000].map((k) => {
      const values = Array.from({ length: k }, (_, i) => `user${i}@example.com`);
      const text = values.join(" ");
      const matches = values.map((value) => ({ index: text.indexOf(value), value }));
      const detector: PiiDetector = { kind: "email", regex: /(?!)/g, matches: () => matches };
      const chars = values.reduce((sum, value) => sum + value.length, text.length);
      const run = jsWork(WORK_PER_CHARACTER * chars, () => redactText(text, [detector]));
      return { k, chars, run };
    });
    for (const { k, chars, run } of measured) {
      expect(run.work).toBeLessThanOrEqual(WORK_PER_CHARACTER * chars);
      expect(run.value).toBe(Array.from({ length: k }, () => "[REDACTED:email]").join(" "));
    }
    const [small, large] = measured as [(typeof measured)[0], (typeof measured)[0]];
    expect(large.run.work / small.run.work).toBeLessThan(2.4);
  }, 20_000);

  test("the same text as one pass per value, over PII-dense text", () => {
    const next = rng(0xfeed7001);
    const pieces = [
      "a@b.co",
      "za@b.co",
      " ",
      "\n",
      "123-45-6789",
      "4111 1111 1111 1111",
      "(415) 555-1234",
      "DE89370400440532013000",
      "sk-abcdefgh1234",
      "ghp_abcdefghijklmnop1234",
      "bearer abcdefgh123",
      `token: ${"A".repeat(32)}`,
      "[REDACTED:email]",
      "[",
      "]",
      "x",
    ];
    const differ: string[] = [];
    let redacted = 0;
    for (let round = 0; round < 2_000; round++) {
      let text = "";
      for (let i = Math.floor(next() * 40); i > 0; i--) {
        text += pieces[Math.floor(next() * pieces.length)];
      }
      const hits = dedupePiiHits(detectPii(text, INGESTION_PII_DETECTORS)).filter(
        (h) => h.value.length > 0,
      );
      let expected = text;
      for (const hit of [...hits].sort((a, b) => b.value.length - a.value.length)) {
        expected = expected.split(hit.value).join(`[REDACTED:${hit.kind}]`);
      }
      const got = redactText(text);
      if (got !== expected) differ.push(text);
      if (got !== text) redacted++;
    }
    expect(differ.slice(0, 3)).toEqual([]);
    expect(redacted).toBeGreaterThan(1_500);
  }, 20_000);
});
