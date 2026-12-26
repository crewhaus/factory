import { describe, expect, spyOn, test } from "bun:test";
import {
  MIN_SCRUBBED_VALUE_LENGTH,
  composeScrubbers,
  createEnvScrubber,
  noopScrubber,
  scrubDeep,
} from "./scrub";

// Fixture credentials are assembled from parts so no realistic-shaped
// secret literal is ever committed.
const FAKE_KEY = ["sk", "fixture", "0000111122223333"].join("-");
const FAKE_TOKEN = ["xoxb", "fixture", "44445555"].join("-");

describe("createEnvScrubber", () => {
  test("replaces a known env value with its «NAME» placeholder", () => {
    const scrub = createEnvScrubber({ ANTHROPIC_API_KEY: FAKE_KEY });
    const out = scrub(`provider said: invalid key ${FAKE_KEY} (401)`);
    expect(out).toBe("provider said: invalid key «ANTHROPIC_API_KEY» (401)");
    expect(out).not.toContain(FAKE_KEY);
  });

  test("replaces every occurrence, including inside JSON", () => {
    const scrub = createEnvScrubber({ SLACK_BOT_TOKEN: FAKE_TOKEN });
    const line = JSON.stringify({ kind: "mcp_boot", argv: ["--token", FAKE_TOKEN, FAKE_TOKEN] });
    const out = scrub(line);
    expect(out).not.toContain(FAKE_TOKEN);
    // Still valid JSON — the placeholder cannot break the event stream.
    expect(() => JSON.parse(out)).not.toThrow();
  });

  test("leaves short values alone (scrubbing them would shred the log)", () => {
    const short = "a".repeat(MIN_SCRUBBED_VALUE_LENGTH - 1);
    const scrub = createEnvScrubber({ TINY: short });
    expect(scrub(`value ${short} here`)).toBe(`value ${short} here`);
  });

  test("leaves operational variables alone", () => {
    const scrub = createEnvScrubber({
      CREWHAUS_SESSION_DIR: "/somewhere/else/sessions",
      PORT: "31415926",
      NODE_ENV: "production",
    });
    expect(scrub("sessions at /somewhere/else/sessions on 31415926 (production)")).toBe(
      "sessions at /somewhere/else/sessions on 31415926 (production)",
    );
  });

  test("leaves non-secret-shaped values alone", () => {
    const scrub = createEnvScrubber({ SOME_FLAG: "12345678", OTHER: "false" });
    expect(scrub("12345678 false")).toBe("12345678 false");
  });

  test("longest value wins so a shared prefix cannot leak the remainder", () => {
    const account = "acct000111222";
    const token = `${account}-secret-tail`;
    const scrub = createEnvScrubber({ ACCOUNT: account, TOKEN: token });
    const out = scrub(`token=${token}`);
    expect(out).toBe("token=«TOKEN»");
    expect(out).not.toContain("secret-tail");
  });

  test("extra allowKeys are honoured", () => {
    const scrub = createEnvScrubber(
      { HARNESS_HOME: "/opt/harnesses/support-bot" },
      { allowKeys: ["HARNESS_HOME"] },
    );
    expect(scrub("cwd=/opt/harnesses/support-bot")).toBe("cwd=/opt/harnesses/support-bot");
  });

  test("no eligible variables produces a pass-through scrubber", () => {
    const scrub = createEnvScrubber({ PORT: "3000" });
    expect(scrub("nothing to do")).toBe("nothing to do");
  });
});

describe("createEnvScrubber, a value with invisible characters inside it", () => {
  const PASSWORD = ["scrub", "fixture", "value", "7c1e"].join("-");
  const ACCOUNT = ["acct", "000111222"].join("");
  const TOKEN = `${ACCOUNT}-secret-tail`;
  const PEM = ["-----BEGIN FIXTURE-----", "bm90LWEta2V5", "-----END FIXTURE-----"].join("\n");
  const scrub = createEnvScrubber({ SERVICE_PASSWORD: PASSWORD, ACCOUNT, TOKEN, PEM });
  const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
  const splitAt = (value: string, at: number, mark: string): string =>
    `${value.slice(0, at)}${mark}${value.slice(at)}`;

  test("a split value is replaced by its name, and its line has no invisible character left", () => {
    for (const mark of [
      "\u034f",
      "\u200b",
      "\ufe0f",
      "\ufe00",
      "\r",
      "\u{e0041}",
      "\udb40\u0007\udc41",
      "\udb40\udb40\u0007\udc41\udc41",
    ]) {
      const text = `value=${splitAt(PASSWORD, 9, mark)} end`;
      expect([mark, scrub(text)]).toEqual([mark, "value=«SERVICE_PASSWORD» end"]);
    }
    expect(scrub(`value=${[...PASSWORD].join("\u200b")} \u200fend`)).toBe(
      "value=«SERVICE_PASSWORD» end",
    );
  });

  test("a text with no value comes back exactly as it went in", () => {
    for (const text of [
      FAMILY,
      "\u2764\ufe0f",
      "\u{1f6e0}\ufe0f\u200d ok",
      "\u200f\u05e9\u05dc",
      "one\r\ntwo\r",
      "ok\ufe0f",
    ]) {
      expect(scrub(text)).toBe(text);
    }
  });

  test("a value found as written leaves the rest of its line as it was", () => {
    expect(scrub(`${FAMILY} \u2764\ufe0f ${PASSWORD} ok\ufe0f\r`)).toBe(
      `${FAMILY} \u2764\ufe0f «SERVICE_PASSWORD» ok\ufe0f\r`,
    );
  });

  test("only the line that holds the split value loses its invisible characters", () => {
    const text = [
      `first ${FAMILY}\r`,
      `\u2764\ufe0f ${FAMILY} ${splitAt(PASSWORD, 4, "\u200b")}`,
      `last ${FAMILY}`,
    ].join("\n");
    expect(scrub(text)).toBe(
      [
        `first ${FAMILY}\r`,
        "\u2764\ufe0f \u{1f468}\u{1f469}\u{1f467} «SERVICE_PASSWORD»",
        `last ${FAMILY}`,
      ].join("\n"),
    );
  });

  test("the longest value wins when the split is past a shorter value it holds", () => {
    const out = scrub(`token=${splitAt(TOKEN, TOKEN.length - 3, "\u200b")}`);
    expect(out).toBe("token=«TOKEN»");
  });

  test("the longest value wins by what a reader sees of it, not by its invisible characters", () => {
    const shorter = `${ACCOUNT.slice(0, 4)}${"\u200b".repeat(20)}${ACCOUNT.slice(4)}`;
    const own = createEnvScrubber({ SHORTER: shorter, TOKEN });
    expect(own(`token=${splitAt(TOKEN, 6, "\u034f")}`)).toBe("token=«TOKEN»");
  });

  test("one value as written and one split, on one line, are both named", () => {
    expect(scrub(`${TOKEN} then ${splitAt(PASSWORD, 5, "\u034f")}`)).toBe(
      "«TOKEN» then «SERVICE_PASSWORD»",
    );
  });

  test("a value that spans lines is replaced in a text that holds invisible characters", () => {
    expect(scrub(`key \u200b here:\n${PEM}\nand ${splitAt(PASSWORD, 5, "\u200b")}`)).toBe(
      "key \u200b here:\n«PEM»\nand «SERVICE_PASSWORD»",
    );
  });

  test("a value that itself holds an invisible character is found as written, without it, and split elsewhere", () => {
    const held = "held\u200bfixture-5e";
    const own = createEnvScrubber({ HELD: held });
    expect(own(`\u200f${held}`)).toBe("\u200f«HELD»");
    expect(own(`is ${held.replace("\u200b", "")}`)).toBe("is «HELD»");
    expect(own(`is ${splitAt(held, 9, "\u034f")}`)).toBe("is «HELD»");
    expect(own("held by none")).toBe("held by none");
  });

  test("a value too short to look for without its invisible characters is still replaced as written", () => {
    const short = "ab\u200bcd\u200bef\u200b1";
    const longer = `${short}-and-a-tail`;
    const own = createEnvScrubber({
      SHORT: short,
      LONGER: longer,
      SERVICE_PASSWORD: PASSWORD,
    });
    expect(own(`${short} ${splitAt(PASSWORD, 5, "\u200b")}`)).toBe("«SHORT» «SERVICE_PASSWORD»");
    // The longer value that begins with it is named whole.
    expect(own(`${longer} ${splitAt(PASSWORD, 5, "\u200b")}`)).toBe("«LONGER» «SERVICE_PASSWORD»");
    // What is left of it alone is too short to look for.
    expect(own("is abcdef1")).toBe("is abcdef1");
  });

  test("a value that is only a number without its invisible characters is not looked for as that number", () => {
    const own = createEnvScrubber({ SPLIT: "1234\u200b5678", SERVICE_PASSWORD: PASSWORD });
    expect(own("size 12345678")).toBe("size 12345678");
    expect(own(`size 12345678 ${splitAt(PASSWORD, 5, "\u200b")}`)).toBe(
      "size 12345678 «SERVICE_PASSWORD»",
    );
    expect(own("it is 1234\u200b5678")).toBe("it is «SPLIT»");
  });
});

describe("createEnvScrubber, the work a text costs", () => {
  test("a text that holds no value is searched once for each value, whatever characters it has", () => {
    const vars = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`V${i}`, `work-fixture-${1000 + i}`]),
    );
    const scrub = createEnvScrubber(vars);
    for (const text of [
      "plain",
      "caf\u00e9 \u2764\ufe0f \u{1f6e0}\ufe0f",
      "a\u200bb",
      "one\r\ntwo\r\n",
    ]) {
      const includes = spyOn(String.prototype, "includes");
      try {
        const out = scrub(text);
        const calls = includes.mock.calls.length;
        // And one look for an escape.
        expect([text, out, calls]).toEqual([text, text, 20 + 1]);
      } finally {
        includes.mockRestore();
      }
    }
  });

  test("the number of searches does not grow with the number of lines", () => {
    const value = (i: number): string => ["work", "fixture", String(1000 + i)].join("-");
    const vars = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`V${i}`, value(i)]));
    const scrub = createEnvScrubber(vars);
    const split = `${value(3).slice(0, 6)}\u200b${value(3).slice(6)}`;
    const work = (lines: number, line: string): number => {
      const text = `${split}\n${`${line}\n`.repeat(lines)}`;
      const spies = [
        spyOn(String.prototype, "includes"),
        spyOn(String.prototype, "split"),
        spyOn(String.prototype, "replace"),
      ];
      try {
        const out = scrub(text);
        const calls = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
        expect(out).toBe(`«V3»\n${`${line}\n`.repeat(lines)}`);
        return calls;
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    for (const line of ["ab", "a\u200b"]) {
      const few = work(2, line);
      expect(few).toBeGreaterThan(20);
      expect(work(2_000, line)).toBe(few);
    }
  });

  test("a placeholder that holds a newline never leaves a value in the text", () => {
    const value = ["work", "fixture", "lines"].join("-");
    const scrub = createEnvScrubber({ V: value }, { placeholder: (name) => `<\n${name}>` });
    const out = scrub(`a ${value}\nb ${value.slice(0, 6)}\u200b${value.slice(6)}\nc`);
    expect(out).toBe("a <\nV>\nb <\nV>\nc");
  });
});

describe("scrubDeep", () => {
  test("scrubs string values at every depth, leaving the names of fields and scalars", () => {
    const scrub = createEnvScrubber({ OPENAI_API_KEY: FAKE_KEY });
    const event = {
      kind: "run_failed",
      turn: 3,
      ok: false,
      detail: { message: `bad key ${FAKE_KEY}`, tags: ["a", FAKE_KEY] },
    };
    const out = scrubDeep(event, scrub) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain(FAKE_KEY);
    expect(out["kind"]).toBe("run_failed");
    expect(out["turn"]).toBe(3);
    expect(out["ok"]).toBe(false);
  });
});

describe("composeScrubbers", () => {
  test("chains left to right", () => {
    const a: (t: string) => string = (t) => t.replace("one", "1");
    const b: (t: string) => string = (t) => t.replace("1", "uno");
    expect(composeScrubbers(a, b)("one")).toBe("uno");
  });

  test("empty composition and the noop scrubber are identities", () => {
    expect(composeScrubbers()("x")).toBe("x");
    expect(noopScrubber("x")).toBe("x");
  });
});
