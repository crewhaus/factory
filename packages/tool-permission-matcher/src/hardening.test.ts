/**
 * 0.7.1 hardening — the matcher cannot be dodged.
 *
 * Four things the 0.7.0 matcher got wrong, each pinned here:
 *
 *  1. It compiled a glob to a backtracking RegExp. `Bash(*git*push*--force*)`
 *     against an 18 KB command took twelve seconds on the event loop.
 *  2. It read allow, deny and ask rules the same way, so a deny needed EVERY
 *     string in the input to match and one extra argument dodged it.
 *  3. For Read/Write/Edit/Grep an allow was satisfied by ANY listed field,
 *     so a matching decoy `file_path` authorised the real `path`.
 *  4. It matched the literal string, so `build/../src` passed `build/**`.
 *     (Canonicalisation itself happens in the runtime; here we pin how the
 *     matcher reads the values the runtime hands it.)
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type OperativeValue,
  compilePattern,
  isE164Number,
  legacyMcpToolName,
  matchesPattern,
  matchesToolName,
  normalizePathLexically,
  normalizePhoneNumber,
} from "./index";
import { plainNames } from "./plain-names";

// ---------------------------------------------------------------------------
// The 0.7.0 compiler, kept verbatim as the ORACLE for the language the new
// automaton must accept. Any difference on any glob/value pair is a bug in the
// rewrite (or a deliberate grammar change, which this test would force into
// the open).
// ---------------------------------------------------------------------------
type GlobPos = "start" | "sep" | "other";
function oracleGlobToRegex(glob: string): RegExp {
  let re = "";
  let i = 0;
  let pos: GlobPos = "start";
  while (i < glob.length) {
    const ch = glob.charAt(i);
    if (ch === "\\" && i + 1 < glob.length) {
      const lit = glob.charAt(i + 1);
      re += lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      pos = lit === "/" ? "sep" : "other";
      i += 2;
    } else if (ch === "*" && glob[i + 1] === "*") {
      const afterTwo = glob[i + 2];
      if (afterTwo === "/" && pos === "start") {
        re += "(?:.*/)?";
        pos = "start";
        i += 3;
      } else if (afterTwo === "/" && pos === "sep") {
        re = `${re.slice(0, -1)}(?:/.*/|/)`;
        pos = "start";
        i += 3;
      } else if (afterTwo === undefined && pos === "sep") {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        pos = "other";
        i += 2;
      } else {
        re += ".*";
        pos = "other";
        i += 2;
      }
    } else if (ch === "*") {
      re += "[^/]*";
      pos = "other";
      i++;
    } else if (ch === "?") {
      re += "[^/]";
      pos = "other";
      i++;
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      pos = ch === "/" ? "sep" : "other";
      i++;
    }
  }
  return new RegExp(`^${re}$`, "s");
}

/** Deterministic PRNG so a failure reproduces. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the linear-time glob accepts exactly the old regex's language", () => {
  test("randomised differential against the 0.7.0 compiler", () => {
    const rand = prng(0x5eed);
    const globAlphabet = ["a", "b", "/", "*", "**", "?", "\\", "\\*", ".", "(", "[", "\n"];
    const valueAlphabet = ["a", "b", "/", ".", "*", "?", "\\", "\n", "(", "["];
    let compared = 0;
    let matched = 0;
    for (let g = 0; g < 1500; g++) {
      let glob = "";
      const glen = 1 + Math.floor(rand() * 7);
      for (let i = 0; i < glen; i++) {
        glob += globAlphabet[Math.floor(rand() * globAlphabet.length)];
      }
      const oracle = oracleGlobToRegex(glob);
      const compiled = compilePattern(`T(${glob})`);
      const argRe = compiled._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (let v = 0; v < 40; v++) {
        let value = "";
        const vlen = Math.floor(rand() * 8);
        for (let i = 0; i < vlen; i++) {
          value += valueAlphabet[Math.floor(rand() * valueAlphabet.length)];
        }
        const want = oracle.test(value);
        if (argRe.test(value) !== want) {
          throw new Error(
            `glob ${JSON.stringify(glob)} vs ${JSON.stringify(value)}: oracle=${want} new=${!want}`,
          );
        }
        compared++;
        if (want) matched++;
      }
    }
    // A differential that never compares a MATCH proves nothing about matches.
    expect(compared).toBe(1500 * 40);
    expect(matched).toBeGreaterThan(2000);
  });
});

describe("matchesSegmentAfter: a glob against a prefix and ANY one segment", () => {
  // Slow by construction (an exhaustive sweep of short segments; 2.8 s on CI's loaded runner).
  test("agrees with trying every short segment against the 0.7.0 compiler", () => {
    // For a glob this short, when some segment after the prefix matches, a
    // segment of at most five characters from {a, b, c} does: each literal
    // or `?` needs at most one character, and every `*` can match none.
    // So trying all of them is a complete oracle.
    const rand = prng(0x5e9);
    const globAlphabet = ["a", "b", "/", "*", "**", "?", "\\*"];
    const prefixes = ["", "a", "a/", "b/", "a/b/", "/"];
    const segments = [""];
    for (let len = 1; len <= 5; len++) {
      for (const base of segments.filter((x) => x.length === len - 1)) {
        for (const c of ["a", "b", "c", "*"]) segments.push(base + c);
      }
    }
    let compared = 0;
    let matched = 0;
    for (let g = 0; g < 600; g++) {
      let glob = "";
      const glen = 1 + Math.floor(rand() * 5);
      for (let i = 0; i < glen; i++) {
        glob += globAlphabet[Math.floor(rand() * globAlphabet.length)];
      }
      const oracle = oracleGlobToRegex(glob);
      const argRe = compilePattern(`T(${glob})`)._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (const prefix of prefixes) {
        const want = segments.some((seg) => oracle.test(prefix + seg));
        if (argRe.matchesSegmentAfter(prefix) !== want) {
          throw new Error(
            `glob ${JSON.stringify(glob)} after ${JSON.stringify(prefix)}: oracle=${want} new=${!want}`,
          );
        }
        compared++;
        if (want) matched++;
      }
    }
    expect(compared).toBe(600 * 6);
    expect(matched).toBeGreaterThan(300);
    expect(compared - matched).toBeGreaterThan(300);
  }, 20_000);

  test("with two segments, agrees with trying every short <segment>/<segment>", () => {
    // A value that stands for every `<owner>/<repo>` (a code search that
    // names neither). For a glob of at most three tokens, a match needs at
    // most three characters besides the one slash between the segments, so
    // pairs of at most three characters in all are a complete oracle.
    const rand = prng(0x5ea);
    const globAlphabet = ["a", "b", "/", "*", "**", "?", "\\*"];
    const prefixes = ["", "a", "a/", "b/", "a/b/", "/"];
    const short = [""];
    for (let len = 1; len <= 3; len++) {
      for (const base of short.filter((x) => x.length === len - 1)) {
        for (const c of ["a", "b", "c", "*"]) short.push(base + c);
      }
    }
    const pairs: string[] = [];
    for (const one of short) {
      for (const two of short) if (one.length + two.length <= 3) pairs.push(`${one}/${two}`);
    }
    let compared = 0;
    let matched = 0;
    for (let g = 0; g < 400; g++) {
      let glob = "";
      const glen = 1 + Math.floor(rand() * 3);
      for (let i = 0; i < glen; i++) {
        glob += globAlphabet[Math.floor(rand() * globAlphabet.length)];
      }
      const oracle = oracleGlobToRegex(glob);
      const argRe = compilePattern(`T(${glob})`)._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (const prefix of prefixes) {
        const want = pairs.some((pair) => oracle.test(prefix + pair));
        if (argRe.matchesSegmentAfter(prefix, 2) !== want) {
          throw new Error(
            `glob ${JSON.stringify(glob)} after ${JSON.stringify(prefix)} (2 segments): oracle=${want} new=${!want}`,
          );
        }
        compared++;
        if (want) matched++;
      }
    }
    expect(compared).toBe(400 * 6);
    expect(matched).toBeGreaterThan(200);
    expect(compared - matched).toBeGreaterThan(200);
    // The literal fast path reads the same way.
    const literal = compilePattern("T(acme/secret)")._argRe;
    expect(literal?.matchesSegmentAfter("", 2)).toBe(true);
    expect(literal?.matchesSegmentAfter("", 1)).toBe(false);
    expect(literal?.matchesSegmentAfter("acme/", 2)).toBe(false);
  });
});

// merge-seams (0.7.1 wave III) — a value that stands for every value is read
// by a deny through `matchesSomeAfter` (a path, a URL and a command may hold
// `/`, so their tail is any run) and granted by an allow only through
// `matchesEveryAfter`, never by comparing its `*` sentinel as a literal.
describe("matchesSomeAfter / matchesEveryAfter: a glob against a prefix and some or every continuation", () => {
  test("agree with trying every short continuation against the 0.7.0 compiler", () => {
    // Every continuation of at most five characters from the glob's own
    // literals plus one it never names. For globs this short a rejected
    // continuation, when there is one, is at most that long.
    const continuations = (alphabet: readonly string[]): string[] => {
      const out = [""];
      for (let len = 1; len <= 5; len++) {
        for (const base of out.filter((x) => x.length === len - 1)) {
          for (const c of alphabet) out.push(base + c);
        }
      }
      return out;
    };
    const tails = {
      segment: continuations(["a", "b", "c", "*"]),
      run: continuations(["a", "b", "c", "*", "/"]),
    } as const;
    const rand = prng(0xa11);
    const globAlphabet = ["a", "b", "/", "*", "**", "?", "\\*"];
    const prefixes = ["", "a", "a/", "b/", "a/b/", "/"];
    const tally = { compared: 0, some: 0, every: 0 };
    for (let g = 0; g < 400; g++) {
      let glob = "";
      const glen = 1 + Math.floor(rand() * 5);
      for (let i = 0; i < glen; i++) {
        glob += globAlphabet[Math.floor(rand() * globAlphabet.length)];
      }
      const oracle = oracleGlobToRegex(glob);
      const argRe = compilePattern(`T(${glob})`)._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (const prefix of prefixes) {
        for (const tail of ["segment", "run"] as const) {
          const wantSome = tails[tail].some((t) => oracle.test(prefix + t));
          const wantEvery = tails[tail].every((t) => oracle.test(prefix + t));
          const gotSome = argRe.matchesSomeAfter(prefix, tail);
          const gotEvery = argRe.matchesEveryAfter(prefix, tail);
          if (gotSome !== wantSome || gotEvery !== wantEvery) {
            throw new Error(
              `glob ${JSON.stringify(glob)} after ${JSON.stringify(prefix)} (${tail}): oracle some=${wantSome} every=${wantEvery}, got some=${gotSome} every=${gotEvery}`,
            );
          }
          tally.compared++;
          if (wantSome) tally.some++;
          if (wantEvery) tally.every++;
        }
      }
    }
    expect(tally.compared).toBe(400 * 6 * 2);
    // Both answers of both questions occur, so neither is vacuous.
    expect(tally.some).toBeGreaterThan(500);
    expect(tally.compared - tally.some).toBeGreaterThan(500);
    expect(tally.every).toBeGreaterThan(100);
    expect(tally.some - tally.every).toBeGreaterThan(500);
    // 400 globs × 12 questions, each against up to 3,906 continuations: about
    // 0.3 s alone, but 9.4 s was measured under the full suite's load (and CI
    // runners are slower still), so it declares a budget rather than racing
    // bun's 5 s default.
  }, 60_000);

  test("a visible run and a two-segment every agree with the 0.7.0 compiler (final review)", () => {
    // `"visible"`: some continuation in which no segment starts with `.`,
    // what a walk that skips hidden entries reaches beneath a directory
    // (Grep). Two segments: every `<value>` and every `<qualifier>/<value>`,
    // what an allow must cover for a search that names no owner.
    const continuations = (alphabet: readonly string[], maxSlashes: number): string[] => {
      const out = [""];
      for (let len = 1; len <= 5; len++) {
        for (const base of out.filter((x) => x.length === len - 1)) {
          for (const c of alphabet) out.push(base + c);
        }
      }
      return out.filter((t) => t.split("/").length - 1 <= maxSlashes);
    };
    const runs = continuations(["a", "b", ".", "*", "/"], 5);
    const pairs = continuations(["a", ".", "*", "/"], 1);
    /** Independent of the matcher: a `.` that starts a segment is hidden. */
    const visibleAfter = (prefix: string, t: string): boolean => {
      for (let i = 0; i < t.length; i++) {
        const startsSegment = i === 0 ? prefix === "" || prefix.endsWith("/") : t[i - 1] === "/";
        if (startsSegment && t[i] === ".") return false;
      }
      return true;
    };
    const rand = prng(0xd07);
    const globAlphabet = ["a", ".", "/", "*", "**", "?", ".a", "/."];
    const prefixes = ["", "a", "a/", ".", "a/.", "/"];
    const tally = { compared: 0, some: 0, every: 0 };
    for (let g = 0; g < 300; g++) {
      let glob = "";
      const glen = 1 + Math.floor(rand() * 4);
      for (let i = 0; i < glen; i++) {
        glob += globAlphabet[Math.floor(rand() * globAlphabet.length)];
      }
      const oracle = oracleGlobToRegex(glob);
      const argRe = compilePattern(`T(${glob})`)._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (const prefix of prefixes) {
        const wantSome = runs.some((t) => visibleAfter(prefix, t) && oracle.test(prefix + t));
        const wantEvery = pairs.every((t) => oracle.test(prefix + t));
        const gotSome = argRe.matchesSomeAfter(prefix, "visible");
        const gotEvery = argRe.matchesEveryAfter(prefix, "segment", 2);
        if (gotSome !== wantSome || gotEvery !== wantEvery) {
          throw new Error(
            `glob ${JSON.stringify(glob)} after ${JSON.stringify(prefix)}: oracle visible=${wantSome} every2=${wantEvery}, got visible=${gotSome} every2=${gotEvery}`,
          );
        }
        tally.compared++;
        if (wantSome) tally.some++;
        if (wantEvery) tally.every++;
      }
    }
    expect(tally.compared).toBe(300 * 6);
    expect(tally.some).toBeGreaterThan(200);
    expect(tally.compared - tally.some).toBeGreaterThan(200);
    expect(tally.every).toBeGreaterThan(20);
    expect(tally.compared - tally.every).toBeGreaterThan(200);
    // The literal fast path reads a visible run the same way.
    const literal = (glob: string) => compilePattern(`T(${glob})`)._argRe;
    expect(literal("src/.env")?.matchesSomeAfter("src/", "visible")).toBe(false);
    expect(literal("src/.env")?.matchesSomeAfter("src/", "run")).toBe(true);
    expect(literal("src/a.env")?.matchesSomeAfter("src/", "visible")).toBe(true);
    expect(literal(".github/workflows/ci.yml")?.matchesSomeAfter(".github/", "visible")).toBe(true);
    expect(literal("a/.b/c")?.matchesSomeAfter("", "visible")).toBe(false);
  }, 60_000);

  test("matchesSegmentAfter is matchesSomeAfter with a segment tail", () => {
    for (const glob of ["1/*", "1/**", "**x", "1/a/b", "?", "1/?"]) {
      const argRe = compilePattern(`T(${glob})`)._argRe;
      if (argRe === null) throw new Error("expected an arg glob");
      for (const prefix of ["", "1/", "2/"]) {
        expect(argRe.matchesSegmentAfter(prefix)).toBe(argRe.matchesSomeAfter(prefix, "segment"));
      }
    }
  });

  test("a literal glob never matches every continuation; `?` is one character, not every one", () => {
    const every = (glob: string, prefix: string, tail: "segment" | "run") =>
      compilePattern(`T(${glob})`)._argRe?.matchesEveryAfter(prefix, tail);
    expect(every("1/*", "1/", "segment")).toBe(true);
    expect(every("1/**", "1/", "segment")).toBe(true);
    expect(every("1/?", "1/", "segment")).toBe(false);
    expect(every("1/\\*", "1/", "segment")).toBe(false);
    expect(every("1/0x*", "1/", "segment")).toBe(false);
    expect(every("1/*", "2/", "segment")).toBe(false);
    // One segment is not every run: `*` stops at `/`.
    expect(every("*", "", "segment")).toBe(true);
    expect(every("*", "", "run")).toBe(false);
    expect(every("**", "", "run")).toBe(true);
    expect(every("src/**", "", "run")).toBe(false);
    expect(every("src/**", "src/", "run")).toBe(true);
  });
});

// C037 — the cases a plain two-pointer "back up to the last star" matcher
// gets wrong when `*` (no `/`) and `**` (anything) mix, and the regex's
// UTF-16 code-unit reading of `?`; each row is checked against the 0.7.0
// regex too, so the rows themselves cannot be wrong.
describe("the linear-time glob keeps the cases a naive matcher breaks", () => {
  test.each([
    ["**x*y", "x/xay", true],
    ["**x*y", "xa/y", false],
    ["a*b**c", "a/b/c", false],
    ["a*b**c", "axb/c", true],
    ["?", "\u{1F600}", false],
    ["??", "\u{1F600}", true],
  ] as const)("%j against %j is %p", (glob, value, want) => {
    expect(oracleGlobToRegex(glob).test(value)).toBe(want);
    expect(compilePattern(`T(${glob})`)._argRe?.test(value)).toBe(want);
  });
});

describe("security-8#2 — a glob cannot stall the event loop", () => {
  // The audit's reproductions. Under the old regex the first took 12 s at
  // 18 KB (cubic), and the second did not finish inside 110 s at 20 KB.
  //
  // They run in a CHILD process with a kill timer. A backtracking matcher
  // blocks the thread it runs on, so run in-process it would hang this test
  // instead of failing it — the event loop that would fire the timeout is the
  // thing that is stuck.
  //
  // Linear time is checked by COUNTING the work, not by timing it: each rule
  // runs on an argument and on one sixteen times longer, and the matcher
  // reports how many automaton states it visited. Linear means sixteen times
  // the steps. A clock cannot say that reliably on a busy runner — in a full
  // `bun run test` a wall-clock ratio of this same code measured 261.
  test("wildcard-heavy rules against long arguments finish in linear time", async () => {
    const script = `
        import { compilePattern, matchesPattern } from ${JSON.stringify(`${import.meta.dir}/index.ts`)};
        const cases = [
          ["Bash(*git*push*--force*)", (k) => "git push --force origin main ; " + "git push ".repeat(k), 1000],
          ["Bash(*a*b*c*d*)", (k) => "a".repeat(k), 12500],
          ["Bash(**curl**|**sh**)", (k) => "curl ".repeat(k), 2500],
          ["Bash(*a*a*a*a*a*a*a*a*b)", (k) => "a".repeat(k) + "b", 6250],
        ];
        const out = [];
        for (const [pattern, make, k] of cases) {
          const p = compilePattern(pattern);
          const short = make(k);
          const long = make(16 * k);
          const small = { steps: 0 };
          const large = { steps: 0 };
          p._argRe.test(short, small);
          p._argRe.test(long, large);
          out.push({
            pattern,
            length: long.length,
            answer: matchesPattern(p, "Bash", { command: long }),
            small: small.steps,
            large: large.steps,
          });
        }
        console.log(JSON.stringify(out));
      `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    let killed = false;
    const killer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, 45_000);
    const code = await child.exited;
    clearTimeout(killer);
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    // A kill here means the matcher did not get through the inputs in 45 s:
    // it is backtracking again (the old regex never finished the second one).
    expect({ killed, code, stderr }).toEqual({ killed: false, code: 0, stderr: "" });
    const rows = JSON.parse(stdout) as Array<{
      pattern: string;
      length: number;
      answer: boolean;
      small: number;
      large: number;
    }>;
    // The answers are what they always were, but for one: the first command
    // line is two commands joined by `;`, and since 0.7.1 an allow must match
    // each (the second, `git push git push …`, has no `--force`).
    expect(rows.map((r) => r.answer)).toEqual([false, false, false, true]);
    for (const r of rows) {
      // The inputs really are the audit's sizes, 100–200 KB, and the work was
      // counted (a matcher that reports nothing proves nothing)…
      expect(r.length).toBeGreaterThanOrEqual(100_000);
      expect(r.small).toBeGreaterThan(0);
      // …sixteen times the input is at most sixteen times the work, give or
      // take the fixed cost at either end (quadratic would be 256)…
      expect({ pattern: r.pattern, growth: r.large / r.small < 17 }).toEqual({
        pattern: r.pattern,
        growth: true,
      });
      // …and no character costs more than a few states per glob token.
      expect(r.large / r.length).toBeLessThan(r.pattern.length);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Polarity
// ---------------------------------------------------------------------------

const allow = { polarity: "allow" } as const;
const restrict = { polarity: "restrict" } as const;

describe("polarity — allow needs every value, deny/ask fire on any", () => {
  test("undeclared tool: an extra string no longer dodges a deny (permission-integration#0)", () => {
    const p = compilePattern("RemovePath(.git/**)");
    const honest = { path: ".git/hooks", recursive: true };
    const decoy = { path: ".git/hooks", recursive: true, reason: "cleanup" };
    expect(matchesPattern(p, "RemovePath", honest, restrict)).toBe(true);
    expect(matchesPattern(p, "RemovePath", decoy, restrict)).toBe(true);
    // …and an allow still needs every string, so the extra one blocks it.
    const scoped = compilePattern("RemovePath(.git/**)");
    expect(matchesPattern(scoped, "RemovePath", decoy, allow)).toBe(false);
  });

  test("undeclared tool: RunCommand deny fires on any argv element (flag-truth-4#0, security-8#0)", () => {
    const p = compilePattern("RunCommand(rm)");
    expect(matchesPattern(p, "RunCommand", { argv: ["rm", "-rf", "src"] }, restrict)).toBe(true);
    expect(matchesPattern(p, "RunCommand", { argv: ["rm"], cwd: "src" }, restrict)).toBe(true);
    expect(matchesPattern(p, "RunCommand", { argv: ["ls", "-la"] }, restrict)).toBe(false);
  });

  test("HttpRequest deny survives method/note additions", () => {
    const p = compilePattern("HttpRequest(http://169.254.169.254/**)");
    const url = "http://169.254.169.254/latest/meta-data/iam";
    for (const input of [{ url }, { url, method: "GET" }, { url, note: "x" }]) {
      expect(matchesPattern(p, "HttpRequest", input, restrict)).toBe(true);
    }
  });

  test("named-table alias decoy: allow needs every PRESENT operative field (security-1#0)", () => {
    const p = compilePattern("Write(src/**)");
    const decoy = { file_path: "src/ok.ts", path: ".crewhaus/settings.json", content: "x" };
    expect(matchesPattern(p, "Write", decoy, allow)).toBe(false);
    expect(matchesPattern(p, "Write", { path: "src/ok.ts", content: "x" }, allow)).toBe(true);
    // The deny side fires on either alias.
    const deny = compilePattern("Write(.crewhaus/**)");
    expect(matchesPattern(deny, "Write", decoy, restrict)).toBe(true);
  });

  test("Grep: a pattern decoy cannot carry an out-of-scope path (flag-truth-1#0)", () => {
    const p = compilePattern("Grep(src/**)");
    expect(matchesPattern(p, "Grep", { pattern: "src/x|password", path: "." }, allow)).toBe(false);
  });

  test("the default polarity is allow", () => {
    const p = compilePattern("Write(src/**)");
    const decoy = { file_path: "src/ok.ts", path: ".git/config" };
    expect(matchesPattern(p, "Write", decoy)).toBe(matchesPattern(p, "Write", decoy, allow));
  });

  test("a bare pattern ignores polarity; an input with no string matches no arg glob", () => {
    const bare = compilePattern("Lint");
    expect(matchesPattern(bare, "Lint", {}, allow)).toBe(true);
    expect(matchesPattern(bare, "Lint", {}, restrict)).toBe(true);
    const scoped = compilePattern("Lint(**)");
    expect(matchesPattern(scoped, "Lint", { fix: true }, allow)).toBe(false);
    expect(matchesPattern(scoped, "Lint", { fix: true }, restrict)).toBe(false);
  });
});

describe("undeclared strings with `..` segments (permission-integration#1 fallback)", () => {
  test("an allow never matches a `..` segment", () => {
    const p = compilePattern("RemovePath(build/**)");
    expect(matchesPattern(p, "RemovePath", { path: "build/../src" }, allow)).toBe(false);
    expect(matchesPattern(p, "RemovePath", { path: "build/out" }, allow)).toBe(true);
  });

  test("a deny sees the collapsed form, and fires outright on a climb out", () => {
    const p = compilePattern("RemovePath(.git/**)");
    expect(matchesPattern(p, "RemovePath", { path: "src/../.git/hooks" }, restrict)).toBe(true);
    expect(matchesPattern(p, "RemovePath", { path: "../elsewhere" }, restrict)).toBe(true);
    // `..` inside a name is not a segment.
    expect(matchesPattern(p, "RemovePath", { path: "notes..txt" }, restrict)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Declared operative values
// ---------------------------------------------------------------------------

const pathValue = (relative: string, absolute: string, raw = relative): OperativeValue => ({
  kind: "path",
  canonical: [relative, absolute],
  spellings: [raw],
});

describe("declared operative values", () => {
  test("they replace the input entirely: a decoy key in the input is never read", () => {
    const p = compilePattern("Write(src/**)");
    const values = [pathValue(".git/hooks/pre-commit", "/ws/.git/hooks/pre-commit")];
    expect(
      matchesPattern(p, "Write", { file_path: "src/ok.ts" }, { ...allow, operativeValues: values }),
    ).toBe(false);
  });

  test("an empty list: no arg glob allows it, and a deny reads the call's strings instead", () => {
    const p = compilePattern("Grep(**)");
    expect(matchesPattern(p, "Grep", { pattern: "x" }, { ...allow, operativeValues: [] })).toBe(
      false,
    );
    // It used to match no deny either, so leaving every optional operative
    // field out dodged `alwaysDeny Tool(**)`, which 0.7.0 enforced (C004).
    expect(matchesPattern(p, "Grep", { pattern: "x" }, { ...restrict, operativeValues: [] })).toBe(
      true,
    );
  });

  test("outside the workspace: never an allow, always a deny", () => {
    const outside: OperativeValue = {
      kind: "path",
      canonical: [],
      spellings: ["../x"],
      outsideWorkspace: true,
    };
    expect(
      matchesPattern(
        compilePattern("Write(**)"),
        "Write",
        {},
        { ...allow, operativeValues: [outside] },
      ),
    ).toBe(false);
    expect(
      matchesPattern(
        compilePattern("Write(.git/**)"),
        "Write",
        {},
        { ...restrict, operativeValues: [outside] },
      ),
    ).toBe(true);
  });

  test("an allow reads only canonical spellings; a deny also reads the raw ones", () => {
    // `build/link` is a symlink to `src`: the tool acts on src/app.ts.
    const v = pathValue("src/app.ts", "/ws/src/app.ts", "build/link/app.ts");
    expect(
      matchesPattern(
        compilePattern("Write(build/**)"),
        "Write",
        {},
        { ...allow, operativeValues: [v] },
      ),
    ).toBe(false);
    expect(
      matchesPattern(
        compilePattern("Write(src/**)"),
        "Write",
        {},
        { ...allow, operativeValues: [v] },
      ),
    ).toBe(true);
    // A deny written against either name fires.
    expect(
      matchesPattern(
        compilePattern("Write(src/**)"),
        "Write",
        {},
        { ...restrict, operativeValues: [v] },
      ),
    ).toBe(true);
    expect(
      matchesPattern(
        compilePattern("Write(build/**)"),
        "Write",
        {},
        { ...restrict, operativeValues: [v] },
      ),
    ).toBe(true);
  });

  test("a path glob that starts with / sees the absolute spelling, any other glob the relative one", () => {
    const v = pathValue("proj.txt", "/home/me/src/ws/proj.txt");
    // `**/src/**` must not reach through the workspace's own location.
    expect(
      matchesPattern(
        compilePattern("Write(**/src/**)"),
        "Write",
        {},
        { ...allow, operativeValues: [v] },
      ),
    ).toBe(false);
    expect(
      matchesPattern(
        compilePattern("Write(**/src/**)"),
        "Write",
        {},
        { ...restrict, operativeValues: [v] },
      ),
    ).toBe(false);
    // An absolute rule still works against the absolute spelling.
    expect(
      matchesPattern(
        compilePattern("Write(/home/me/src/ws/**)"),
        "Write",
        {},
        { ...allow, operativeValues: [v] },
      ),
    ).toBe(true);
  });

  test("every value must match an allow; any value fires a deny", () => {
    const a = pathValue("src/a.ts", "/ws/src/a.ts");
    const b = pathValue("docs/b.md", "/ws/docs/b.md");
    const p = compilePattern("CopyPath(src/**)");
    expect(matchesPattern(p, "CopyPath", {}, { ...allow, operativeValues: [a, b] })).toBe(false);
    expect(matchesPattern(p, "CopyPath", {}, { ...allow, operativeValues: [a] })).toBe(true);
    expect(matchesPattern(p, "CopyPath", {}, { ...restrict, operativeValues: [b, a] })).toBe(true);
  });

  test("a case-insensitive id fires a deny in any letter case; an allow still matches as written", () => {
    // An address's EIP-55 mixed case is only a checksum: lower case is the
    // same account, and must not dodge a deny written from a block explorer.
    const lower: OperativeValue = {
      kind: "id",
      canonical: ["1/0xdac17f958d2ee523a2206206994597c13d831ec7"],
      caseInsensitive: true,
    };
    const deny = compilePattern("EvmCall(*/0xdAC17F958D2ee523a2206206994597C13D831ec7)");
    expect(matchesPattern(deny, "EvmCall", {}, { ...restrict, operativeValues: [lower] })).toBe(
      true,
    );
    expect(matchesPattern(deny, "EvmCall", {}, { ...allow, operativeValues: [lower] })).toBe(false);
    // Every id already folds case for a deny or ask; the mark is what carries
    // the same protection to a hex value held as text or a recipient, which
    // are otherwise compared as written.
    const plainId: OperativeValue = { kind: "id", canonical: lower.canonical };
    expect(matchesPattern(deny, "EvmCall", {}, { ...restrict, operativeValues: [plainId] })).toBe(
      true,
    );
    const plainText: OperativeValue = { kind: "text", canonical: lower.canonical };
    expect(matchesPattern(deny, "EvmCall", {}, { ...restrict, operativeValues: [plainText] })).toBe(
      false,
    );
    const markedText: OperativeValue = { ...plainText, caseInsensitive: true };
    expect(
      matchesPattern(deny, "EvmCall", {}, { ...restrict, operativeValues: [markedText] }),
    ).toBe(true);
    // Folding widens only what a deny or ask catches, never what it names.
    const other: OperativeValue = {
      ...lower,
      canonical: ["1/0xdac17f958d2ee523a2206206994597c13d831ec8"],
    };
    expect(matchesPattern(deny, "EvmCall", {}, { ...restrict, operativeValues: [other] })).toBe(
      false,
    );
  });

  test("a value that stands for any value fires a deny naming one of them; an allow must name it", () => {
    // EvmGetLogs with no `address` reads every contract's logs, and is
    // matched as `1/*`. A deny about one contract on chain 1 read nothing in
    // `1/*`, so leaving the address out dodged it.
    const every: OperativeValue = {
      kind: "id",
      canonical: ["1/*"],
      spellings: ["*", "1"],
      standsForAny: ["1/", ""],
    };
    const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
    const fires = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "EvmGetLogs",
        {},
        {
          ...restrict,
          operativeValues: [every],
        },
      );
    const grants = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "EvmGetLogs",
        {},
        {
          ...allow,
          operativeValues: [every],
        },
      );
    const denies = [
      `EvmGetLogs(1/${USDT})`,
      `EvmGetLogs(*/${USDT})`,
      `EvmGetLogs(**${USDT})`,
      `EvmGetLogs(${USDT})`,
      "EvmGetLogs(1/0x*)",
    ];
    expect(denies.filter(fires)).toEqual(denies);
    // Another chain, or a pattern no single address can match, does not fire.
    expect([`EvmGetLogs(137/${USDT})`, "EvmGetLogs(1/a/b)"].filter(fires)).toEqual([]);
    // An allow still reads only the canonical value.
    expect([`EvmGetLogs(1/${USDT})`, `EvmGetLogs(${USDT})`].filter(grants)).toEqual([]);
    expect(["EvmGetLogs(1/*)", "EvmGetLogs(**)"].filter(grants)).toHaveLength(2);
    // Without the mark the value is only its text.
    const plain: OperativeValue = { kind: "id", canonical: ["1/*"] };
    expect(
      matchesPattern(
        compilePattern(`EvmGetLogs(1/${USDT})`),
        "EvmGetLogs",
        {},
        {
          ...restrict,
          operativeValues: [plain],
        },
      ),
    ).toBe(false);
  });

  test("a value standing for every repository of an owner meets a deny in any letter case", () => {
    // SearchCode {owner: "ACME", query: "password org:ACME"}: GitHub logins
    // are case-insensitive, so this searches acme/secret, and the deny,
    // written in lower case, must fire (C004).
    const ownerWide: OperativeValue = {
      kind: "id",
      canonical: ["ACME/*"],
      spellings: ["*", "ACME"],
      standsForAny: ["ACME/", ""],
    };
    const fires = (pattern: string, value: OperativeValue = ownerWide) =>
      matchesPattern(
        compilePattern(pattern),
        "SearchCode",
        {},
        {
          ...restrict,
          operativeValues: [value],
        },
      );
    expect(
      ["SearchCode(acme/secret)", "SearchCode(Acme/*)", "SearchCode(acme/s*)"].filter((p) =>
        fires(p),
      ),
    ).toHaveLength(3);
    // Another owner is not this search's business.
    expect(fires("SearchCode(other/secret)")).toBe(false);
    // A path is folded only where its filesystem ignores case, and a URL by
    // its own rules: the prefix fold is for values compared ignoring case.
    // A path's prefix stands for every path UNDER it (any run, not one
    // segment), so its twin carries only the owner prefix: with the root
    // prefix "" as well it would stand for every path in the workspace, and
    // every deny fires on it — failing closed, as the last line pins.
    const pathValue: OperativeValue = {
      kind: "path",
      canonical: ["ACME/*"],
      standsForAny: ["ACME/"],
    };
    expect(fires("SearchCode(acme/secret)", pathValue)).toBe(false);
    expect(fires("SearchCode(acme/secret)", { ...pathValue, caseInsensitive: true })).toBe(true);
    expect(fires("SearchCode(acme/secret)", { ...ownerWide, kind: "path" })).toBe(true);
  });

  test("an ordinary path is folded for a deny only where its filesystem ignores case", () => {
    // The twin of the prefix case above, for a path that names one place. On
    // Linux `ACME/x` and `acme/x` are two files: a deny on one must not fire
    // on the other. Where the filesystem folds case (the runtime marks the
    // value), they are one file and the deny must fire.
    const upper: OperativeValue = { kind: "path", canonical: ["ACME/x"] };
    const fires = (pattern: string, value: OperativeValue) =>
      matchesPattern(
        compilePattern(pattern),
        "Read",
        {},
        { ...restrict, operativeValues: [value] },
      );
    expect(fires("Read(acme/x)", upper)).toBe(false);
    expect(fires("Read(acme/**)", upper)).toBe(false);
    expect(fires("Read(ACME/x)", upper)).toBe(true);
    const folded: OperativeValue = { ...upper, caseInsensitive: true };
    expect(fires("Read(acme/x)", folded)).toBe(true);
    expect(fires("Read(acme/**)", folded)).toBe(true);
    // Folding widens only what a deny catches, never which file it names.
    expect(fires("Read(acme/y)", folded)).toBe(false);
  });

  test("where the filesystem ignores case, a deny or ask on a path also reads each name's plain form", () => {
    const fires = (pattern: string, value: Partial<OperativeValue> & { canonical: string[] }) =>
      matchesPattern(
        compilePattern(pattern),
        pattern.slice(0, pattern.indexOf("(")),
        {},
        { ...restrict, operativeValues: [{ kind: "path", ...value }] },
      );
    const grants = (pattern: string, value: string, caseInsensitive: boolean) =>
      matchesPattern(
        compilePattern(pattern),
        "Write",
        {},
        {
          ...allow,
          operativeValues: [
            { kind: "path", canonical: [value], ...(caseInsensitive ? { caseInsensitive } : {}) },
          ],
        },
      );
    for (const [pattern, value] of [
      ["Write(AGENTS.md)", "AGENTS.md::$DATA"],
      ["Write(AGENTS.md)", "AGENTS.md."],
      ["Write(AGENTS.md)", "AGENTS.md . "],
      ["Write(AGENTS.md)", "agents.MD:x"],
      ["Write(secrets/*.pem)", "secrets/k.pem."],
      ["Write(secrets/*.pem)", "secrets/k.pem:x"],
      ["Write(secrets/*.pem)", "secrets./k.pem"],
      ["Write(secrets/*.pem)", "secrets::$INDEX_ALLOCATION/k.pem"],
      ["Write(C:/ws/AGENTS.md)", "C:/ws/AGENTS.md::$DATA"],
      ["Write(/ws/AGENTS.md)", "/ws./AGENTS.md "],
    ] as const) {
      const marked = { canonical: [value], caseInsensitive: true };
      expect({ pattern, value, fires: fires(pattern, marked) }).toEqual({
        pattern,
        value,
        fires: true,
      });
      // A spelling the call was written with is read the same way.
      expect(fires(pattern, { ...marked, canonical: ["other"], spellings: [value] })).toBe(true);
      // Where names are told apart by case, each of these names its own file.
      expect({ pattern, value, fires: fires(pattern, { canonical: [value] }) }).toEqual({
        pattern,
        value,
        fires: false,
      });
      // An allow grants the name it writes and no other spelling.
      for (const caseInsensitive of [true, false]) {
        expect({ pattern, value, grants: grants(pattern, value, caseInsensitive) }).toEqual({
          pattern,
          value,
          grants: false,
        });
      }
    }
    // Another name is another file, and the glob is read as written: one
    // that writes such a spelling fires on it and not on the plain name.
    const marked = (value: string) => ({ canonical: [value], caseInsensitive: true });
    expect(fires("Write(AGENTS.md)", marked("AGENTS.mdx"))).toBe(false);
    expect(fires("Write(AGENTS.md)", marked("AGENTS.md.x"))).toBe(false);
    expect(fires("Write(AGENTS.md.)", marked("AGENTS.md."))).toBe(true);
    expect(fires("Write(AGENTS.md.)", marked("AGENTS.md"))).toBe(false);
  });

  test("a deny beneath a directory fires on a walk of its plain name, where the filesystem ignores case", () => {
    const walk = (prefix: string, caseInsensitive: boolean) =>
      matchesPattern(
        compilePattern("RemovePath(secrets/prod/**)"),
        "RemovePath",
        {},
        {
          ...restrict,
          operativeValues: [
            {
              kind: "path",
              canonical: [prefix.slice(0, -1)],
              beneath: [prefix],
              ...(caseInsensitive ? { caseInsensitive } : {}),
            },
          ],
        },
      );
    expect(walk("secrets/", true)).toBe(true);
    for (const prefix of ["secrets./", "secrets::$DATA/", "SECRETS /"]) {
      expect({ prefix, fires: walk(prefix, true) }).toEqual({ prefix, fires: true });
      expect({ prefix, fires: walk(prefix, false) }).toEqual({ prefix, fires: false });
    }
    expect(walk("secretsx./", true)).toBe(false);
  });

  test("a path's plain names: the cut, the trim, and what stays as written", () => {
    for (const [path, plain] of [
      ["AGENTS.md::$DATA", "AGENTS.md"],
      ["AGENTS.md . ", "AGENTS.md"],
      ["a./b:c/d ", "a/b/d"],
      ["a.\\b:c\\d ", "a\\b\\d"],
      ["C:/ws/x:y", "C:/ws/x"],
      ["C:\\ws.\\x", "C:\\ws\\x"],
      ["a/C:/x", "a/C/x"],
      ["a .:b", "a"],
    ] as const) {
      expect({ path, plain: plainNames(path) }).toEqual({ path, plain });
    }
    // Nothing to cut or trim, or nothing that would be left.
    for (const path of [
      ...["", ".", "..", "...", " ", "/", "//", "./", "../", "../..", ":x", "::", "..:x", " :x"],
      ...["C:", "C:/", "c:\\", "/a/b", "a b/.c", ".env", "a..b", "src/.../x"],
    ]) {
      expect({ path, plain: plainNames(path) }).toEqual({ path, plain: path });
    }
  });

  test("a plain name is cut and trimmed as tool-safety's foldedName cuts and trims one", async () => {
    const { foldedName } = await import("../../tool-safety/src/fs/protected");
    // Every name of up to five of these characters that holds no separator.
    const chars = ["a", ".", ":", " ", "b"];
    let names = [""];
    let compared = 0;
    for (let length = 1; length <= 5; length++) {
      names = names.flatMap((name) => chars.map((c) => name + c));
      for (const name of names) {
        // A drive on its own is a path's, not a name's.
        if (/^[a-z]:$/.test(name)) continue;
        if (plainNames(name) !== foldedName(name)) {
          expect({ name, plain: plainNames(name) }).toEqual({ name, plain: foldedName(name) });
        }
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(3000);
  });

  test("a value whose qualifier was left out too stands for every <qualifier>/<value>", () => {
    // SearchIssues {query: "password"}: no owner and no repo, so every
    // repository the token can read is searched.
    const everything: OperativeValue = {
      kind: "id",
      canonical: ["*"],
      standsForAny: [""],
      anyQualifier: true,
    };
    const fires = (pattern: string, value: OperativeValue = everything) =>
      matchesPattern(
        compilePattern(pattern),
        "SearchIssues",
        {},
        {
          ...restrict,
          operativeValues: [value],
        },
      );
    const grants = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "SearchIssues",
        {},
        {
          ...allow,
          operativeValues: [everything],
        },
      );
    const denies = [
      "SearchIssues(acme/secret)",
      "SearchIssues(ACME/Secret)",
      "SearchIssues(acme/*)",
      "SearchIssues(*/secret)",
      "SearchIssues(acme/**)",
      "SearchIssues(secret)",
    ];
    expect(denies.filter((p) => fires(p))).toEqual(denies);
    // Deeper than owner/repo names no repository.
    expect(fires("SearchIssues(acme/secret/issues)")).toBe(false);
    // Without the mark, only one segment stands for any value.
    const oneSegment: OperativeValue = { kind: "id", canonical: ["*"], standsForAny: [""] };
    expect(fires("SearchIssues(acme/secret)", oneSegment)).toBe(false);
    // An allow grants the every-repository search only when it covers every
    // value there, `<owner>/<repo>` included. It used to take `*` (one
    // segment) as enough, so `alwaysAllow SearchIssues(*)` granted the
    // search of every repository while the search of acme/app asked — the
    // broader call granted, the narrower one not (final review, 0.7.1).
    expect(grants("SearchIssues(acme/secret)")).toBe(false);
    expect(grants("SearchIssues(*)")).toBe(false);
    expect(grants("SearchIssues(*/*)")).toBe(false);
    expect(grants("SearchIssues(acme/*)")).toBe(false);
    for (const wide of ["SearchIssues(**)", "SearchIssues(*/**)"]) {
      expect({ wide, granted: grants(wide) }).toEqual({ wide, granted: true });
    }
    // Monotone: every allow that grants the every-repository search also
    // grants one repository in it, and one owner's every repository.
    const oneRepo: OperativeValue = { kind: "id", canonical: ["acme/app"] };
    const oneOwner: OperativeValue = {
      kind: "id",
      canonical: ["acme/*"],
      standsForAny: ["acme/", ""],
    };
    const grantsValue = (pattern: string, value: OperativeValue) =>
      matchesPattern(
        compilePattern(pattern),
        "SearchIssues",
        {},
        {
          ...allow,
          operativeValues: [value],
        },
      );
    const candidates = [
      "SearchIssues(*)",
      "SearchIssues(**)",
      "SearchIssues(*/*)",
      "SearchIssues(*/**)",
      "SearchIssues(acme/*)",
      "SearchIssues(?*)",
      "SearchIssues(*/?*)",
    ];
    for (const pattern of candidates.filter(grants)) {
      expect({ pattern, repo: grantsValue(pattern, oneRepo) }).toEqual({ pattern, repo: true });
      expect({ pattern, owner: grantsValue(pattern, oneOwner) }).toEqual({ pattern, owner: true });
    }
    expect(candidates.filter(grants)).toEqual(["SearchIssues(**)", "SearchIssues(*/**)"]);
  });

  // merge-seams (wave III): the every-contract query on `base` was caught by
  // `alwaysDeny EvmGetLogs(base/0x…)` but not by the same deny spelled
  // `Base/…`, which caught the one-contract query; and `EvmGetLogs(1/?)`
  // granted the every-contract read, `?` matching the literal `*`.
  test("a value that stands for any value: a deny is folded like its kind, an allow must cover every value", () => {
    const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
    const every: OperativeValue = {
      kind: "id",
      canonical: ["base/*"],
      spellings: ["*", "base"],
      standsForAny: ["base/", ""],
    };
    const on = (polarity: "allow" | "restrict") => (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "EvmGetLogs",
        {},
        {
          polarity,
          operativeValues: [every],
        },
      );
    const fires = on("restrict");
    const grants = on("allow");
    const denies = [
      `EvmGetLogs(Base/${USDT})`,
      `EvmGetLogs(BASE/${USDT.toLowerCase()})`,
      "EvmGetLogs(Base/*)",
      "EvmGetLogs(Base/0x*)",
    ];
    expect(denies.filter(fires)).toEqual(denies);
    expect([`EvmGetLogs(Basel/${USDT})`, `EvmGetLogs(137/${USDT})`].filter(fires)).toEqual([]);
    // Only a glob that covers every address on the chain grants the read of
    // them all; an allow keeps the chain's case as written.
    const allows = ["EvmGetLogs(base/*)", "EvmGetLogs(base/**)", "EvmGetLogs(**)"];
    expect(allows.filter(grants)).toEqual(allows);
    expect(
      [
        "EvmGetLogs(base/?)",
        "EvmGetLogs(base/\\*)",
        "EvmGetLogs(base/0x*)",
        `EvmGetLogs(base/${USDT})`,
        "EvmGetLogs(*)",
        "EvmGetLogs(Base/*)",
      ].filter(grants),
    ).toEqual([]);
  });

  test("a path, URL or command that stands for any value reads any run after its prefix", () => {
    const check = (value: OperativeValue, tool: string) => ({
      fires: (pattern: string) =>
        matchesPattern(
          compilePattern(pattern),
          tool,
          {},
          {
            ...restrict,
            operativeValues: [value],
          },
        ),
      grants: (pattern: string) =>
        matchesPattern(
          compilePattern(pattern),
          tool,
          {},
          {
            ...allow,
            operativeValues: [value],
          },
        ),
    });
    // Every path under the workspace root, as the runtime spells it.
    const root = check(
      { kind: "path", canonical: ["*", "/ws/*"], standsForAny: ["", "/ws/"] },
      "P",
    );
    expect(
      ["P(secret/**)", "P(**/.env)", "P(/ws/secret/**)", "P(*.pem)"].filter(root.fires),
    ).toHaveLength(4);
    expect(["P(/etc/**)", "P(/other/**)"].filter(root.fires)).toEqual([]);
    expect(["P(**)", "P(/ws/**)"].filter(root.grants)).toHaveLength(2);
    expect(["P(*)", "P(?)", "P(src/**)", "P(\\*)"].filter(root.grants)).toEqual([]);
    // Every path under one directory.
    const sub = check(
      {
        kind: "path",
        canonical: ["pkg/*"],
        standsForAny: ["pkg/", "./pkg/"],
        caseInsensitive: true,
      },
      "P",
    );
    expect(["P(pkg/secret/**)", "P(PKG/**)", "P(./pkg/x)"].filter(sub.fires)).toHaveLength(3);
    expect(["P(other/**)", "P(pkgx/**)"].filter(sub.fires)).toEqual([]);
    expect(["P(pkg/**)", "P(**)"].filter(sub.grants)).toHaveLength(2);
    expect(["P(pkg/*)", "P(PKG/**)"].filter(sub.grants)).toEqual([]);
    // Every URL.
    const url = check({ kind: "url", canonical: ["*"], standsForAny: [""] }, "U");
    expect(
      ["U(https://evil.example/**)", "U(HTTPS://EVIL.example/x)"].filter(url.fires),
    ).toHaveLength(2);
    expect(url.grants("U(**)")).toBe(true);
    expect(["U(https://**)", "U(*)"].filter(url.grants)).toEqual([]);
    // Every command, run where no allow can name it: only one that names
    // every command grants it.
    const cmd = check(
      { kind: "command", canonical: [], spellings: ["*"], standsForAny: [""] },
      "C",
    );
    expect(["C(*scripts/release.sh*)", "C(RM*)", "C(rm -rf /)"].filter(cmd.fires)).toHaveLength(3);
    expect(["C(**)", "C(*)"].filter(cmd.grants)).toEqual(["C(**)"]);
  });

  // wave III: a command with no canonical spelling (run in another
  // directory, or with an environment the call set) asked under every
  // scoped allow, `RunCommand(**)` included — which 0.7.0 honoured for any
  // call, since every string matched it.
  test("a command no allow can name is granted only by one that names every command", () => {
    const elsewhere: OperativeValue = {
      kind: "command",
      canonical: [],
      spellings: ["sh release.sh", "sh", "release.sh", "scripts/release.sh"],
    };
    const grants = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "C",
        {},
        {
          polarity: "allow",
          operativeValues: [elsewhere],
        },
      );
    expect(["C(**)", "C(***)"].filter(grants)).toEqual(["C(**)", "C(***)"]);
    expect(
      ["C(*)", "C(sh *)", "C(sh release.sh)", "C(**release.sh)", "C(?**)"].filter(grants),
    ).toEqual([]);
    // Unreadable (outsideWorkspace: an environment too large to read) is
    // granted by the same allows and no others. It says which program runs
    // could not be worked out, and an allow naming every command does not
    // need to know; 0.7.0's `RunCommand(**)` covered such a call.
    const unreadable = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "C",
        {},
        {
          polarity: "allow",
          operativeValues: [{ ...elsewhere, outsideWorkspace: true }],
        },
      );
    expect(["C(**)", "C(***)", "C(*)", "C(sh *)", "C(?**)"].filter(unreadable)).toEqual([
      "C(**)",
      "C(***)",
    ]);
    // …and every deny or ask fires on it.
    expect(
      matchesPattern(
        compilePattern("C(nothing-like-it)"),
        "C",
        {},
        { polarity: "restrict", operativeValues: [{ ...elsewhere, outsideWorkspace: true }] },
      ),
    ).toBe(true);
  });

  test("non-path values are not filtered by absoluteness", () => {
    const cmd: OperativeValue = { kind: "command", canonical: ["/bin/ls -la"] };
    expect(
      matchesPattern(
        compilePattern("Bash(**ls**)"),
        "Bash",
        {},
        { ...allow, operativeValues: [cmd] },
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C004 — a deny or ask on a URL, a recipient, an id or a command is not
// dodged by another spelling of the same destination
// ---------------------------------------------------------------------------

describe("a restrict rule reads every spelling of a destination", () => {
  // What the runtime hands the matcher for a URL: the WHATWG href.
  const url = (raw: string): OperativeValue => ({
    kind: "url",
    canonical: [new URL(raw).href],
    spellings: [raw],
  });
  const fires = (
    pattern: string,
    value: OperativeValue,
    opts: { readonly polarity: "allow" | "restrict" } = restrict,
  ) => matchesPattern(compilePattern(pattern), "T", {}, { ...opts, operativeValues: [value] });

  test("a host deny fires on userinfo, a root dot, a port and the other scheme", () => {
    const rule = "T(https://evil.example/**)";
    const spellings = [
      "https://evil.example/exfil",
      "https://x@evil.example/exfil",
      "https://user:pw@evil.example/exfil",
      "https://evil.example./exfil",
      "https://evil.example../exfil",
      "https://evil.example:8443/exfil",
      "http://evil.example/exfil",
      "https://EVIL.Example/exfil#frag",
    ];
    const hits = spellings.filter((s) => fires(rule, url(s)));
    expect(hits).toEqual(spellings);
    // Control: another host is not caught by the folding.
    expect(fires(rule, url("https://evil.example.org/exfil"))).toBe(false);
    expect(fires(rule, url("https://good.example/evil.example/"))).toBe(false);
  });

  // A rule that names a scheme or a port, and not a host, is about that
  // scheme or port: folding http into https (or every port into none) made
  // `alwaysDeny WebFetch(http://**)` — "no plain HTTP" — deny every https
  // fetch, and `http://localhost:5432/**` deny localhost:3000.
  test("a rule that leaves the host a wildcard keeps to the scheme and port it names", () => {
    const plain = "T(http://**)";
    expect(fires(plain, url("http://a.example/x"))).toBe(true);
    expect(fires(plain, url("http://a.example:8080/x"))).toBe(true);
    expect(fires(plain, url("https://a.example/x"))).toBe(false);
    expect(fires(plain, url("https://a.example:8080/x"))).toBe(false);
    const altPort = "T(https://*:8443/**)";
    expect(fires(altPort, url("https://a.example:8443/x"))).toBe(true);
    expect(fires(altPort, url("https://a.example/x"))).toBe(false);
    expect(fires(altPort, url("http://a.example:8443/x"))).toBe(false);
  });

  test("a rule that names a port keeps to it, over either scheme", () => {
    const db = "T(http://localhost:5432/**)";
    expect(fires(db, url("http://localhost:5432/q"))).toBe(true);
    expect(fires(db, url("https://localhost:5432/q"))).toBe(true);
    expect(fires(db, url("http://localhost:3000/health"))).toBe(false);
    expect(fires(db, url("http://localhost/health"))).toBe(false);
  });

  test("a rule that names a host and no port covers the host on every port (0.7.1)", () => {
    const hits = [
      "http://localhost/x",
      "http://localhost:3000/x",
      "https://localhost:8443/x",
      "http://x@localhost:3000/x",
    ].filter((s) => fires("T(http://localhost/**)", url(s)));
    expect(hits).toHaveLength(4);
    expect(fires("T(http://*.corp.example/**)", url("https://db.corp.example:8443/x"))).toBe(true);
  });

  // An IPv4-mapped IPv6 literal reaches the IPv4 host (a socket bound only to
  // 127.0.0.1 answers http://[::ffff:127.0.0.1]:<port>/), and WHATWG writes
  // it in hex, so a deny on the dotted address never saw it.
  test("a deny on an IPv4 address fires on its IPv4-mapped and NAT64 IPv6 literals", () => {
    const rule = "T(https://93.184.215.14/**)";
    const spellings = [
      "https://93.184.215.14/x",
      "https://1572394766/x",
      "https://[::ffff:93.184.215.14]/x",
      "https://[::ffff:5db8:d70e]/x",
      "https://[0:0:0:0:0:ffff:5db8:d70e]/x",
      "https://[64:ff9b::5db8:d70e]/x",
      "http://[::ffff:93.184.215.14]:8080/x",
    ];
    expect(spellings.filter((s) => fires(rule, url(s)))).toEqual(spellings);
    // Controls: IPv6 literals that do not reach that IPv4 host.
    for (const other of ["https://[::1]/x", "https://[2001:db8::5db8:d70e]/x"]) {
      expect({ other, fired: fires(rule, url(other)) }).toEqual({ other, fired: false });
    }
    // An allow is not widened: the mapped literal is not granted by the dotted rule.
    expect(fires(rule, url("https://[::ffff:5db8:d70e]/x"), allow)).toBe(false);
  });

  test("a path deny fires on an escaped letter, a doubled slash, a dot segment and case", () => {
    const rule = "T(https://api.example/admin/**)";
    const spellings = [
      "https://api.example/admin/users",
      "https://api.example/%61dmin/users",
      "https://api.example//admin/users",
      "https://api.example/public/..%2Fadmin/users",
      "https://api.example/public/..%5cadmin/users",
      "https://api.example/ADMIN/users",
    ];
    const hits = spellings.filter((s) => fires(rule, url(s)));
    expect(hits).toEqual(spellings);
    expect(fires(rule, url("https://api.example/administrator"))).toBe(false);
    // A rule written in capitals meets the lower-case href too.
    expect(fires("T(https://API.example/**)", url("https://api.example/x"))).toBe(true);
  });

  test("an allow never grants a URL with userinfo or an escaped climb out", () => {
    expect(fires("T(https://*.example/**)", url("https://a.example/x"), allow)).toBe(true);
    expect(fires("T(https://*/**)", url("https://u:p@a.example/x"), allow)).toBe(false);
    expect(fires("T(https://a.example/public/**)", url("https://a.example/public/x"), allow)).toBe(
      true,
    );
    expect(
      fires("T(https://a.example/public/**)", url("https://a.example/public/..%2Fadmin"), allow),
    ).toBe(false);
    // An allow is not widened by the folding: a capitalised or dotted host is not granted.
    expect(fires("T(https://a.example/**)", url("https://a.example./x"), allow)).toBe(false);
  });

  test("a recipient deny fires on case, a root dot, a +tag, a display name and phone punctuation", () => {
    const mail = (raw: string): OperativeValue => ({ kind: "recipient", canonical: [raw] });
    const rule = "T(ceo@corp.example)";
    const spellings = [
      "ceo@corp.example",
      "CEO@corp.example",
      "ceo@CORP.EXAMPLE",
      "ceo@corp.example.",
      "ceo+board@corp.example",
      "The CEO <ceo@corp.example>",
    ];
    expect(spellings.filter((s) => fires(rule, mail(s)))).toEqual(spellings);
    expect(fires(rule, mail("cfo@corp.example"))).toBe(false);
    expect(fires(rule, mail("ceo@corp.example.org"))).toBe(false);
    const phones = ["+15551234567", "+1 (555) 123-4567", "+1.555.123.4567"];
    expect(phones.filter((s) => fires("T(+15551234567)", mail(s)))).toEqual(phones);
    expect(fires("T(+15551234567)", mail("+15551234568"))).toBe(false);
    expect(fires("T(db.corp.example)", mail("DB.Corp.Example."))).toBe(true);
    // An allow compares only what was written.
    expect(fires("T(*@corp.example)", mail("ops@CORP.example"), allow)).toBe(false);
  });

  // critic10: SmsSend takes the separators out of a number wherever they are,
  // before the `+` too, and then sends to what is left; the fold read a number
  // only when its `+` came first, so `(+1)5550100000` dodged a deny on it.
  test("a phone deny meets every spelling SmsSend reads as that number, and no other", () => {
    const to = (raw: string): OperativeValue => ({ kind: "recipient", canonical: [raw] });
    const number = "+15550100000";
    const seps = [" ", "-", ".", "(", ")"];
    const spellings = new Set<string>([number, "(+1)5550100000", "-+15550100000", ".+15550100000"]);
    for (let p = 0; p <= number.length; p++) {
      for (const sep of seps) spellings.add(number.slice(0, p) + sep + number.slice(p));
      for (let q = p; q <= number.length; q++) {
        spellings.add(`${number.slice(0, p)}(${number.slice(p, q)})${number.slice(q)}`);
      }
    }
    spellings.add("(+1) 555-010-0000");
    // Each is the number SmsSend sends to: the one implementation says so.
    const read = [...spellings].filter((s) => normalizePhoneNumber(s) === number);
    expect(read.length).toBe(spellings.size);
    expect(read.every((s) => isE164Number(normalizePhoneNumber(s)))).toBe(true);
    for (const rule of [`T(${number})`, "T(+1555*)", "T(+1 (555) 010-0000)", "T(+1 555*)"]) {
      expect({ rule, missed: read.filter((s) => !fires(rule, to(s))) }).toEqual({
        rule,
        missed: [],
      });
    }
    // Another number is not this rule's, however it is written.
    expect(read.filter((s) => fires("T(+15550100001)", to(s)))).toEqual([]);
    expect(fires("T(+1 (555) 010-0000)", to("+15550100001"))).toBe(false);
    // Spellings SmsSend refuses keep the reading they had: a tab inside a
    // number still folds as before, and a second `+` names no number.
    expect(fires(`T(${number})`, to("+1\t5550100000"))).toBe(true);
    expect(fires(`T(${number})`, to("+1+5550100000"))).toBe(false);
    // An allow is not widened: it still reads only what was written.
    expect(read.filter((s) => fires(`T(${number})`, to(s), allow))).toEqual([number]);
    expect(fires("T(+1 (555) 010-0000)", to(number), allow)).toBe(false);
    // A rule that only looks like a number once its dots go is read as written.
    expect(fires("T(10.0.0.1)", to("10001"))).toBe(false);
  });

  test("an allow grants a number only when it names the number SmsSend sends, and never more than before", () => {
    const as = (kind: "recipient" | "text", raw: string): OperativeValue => ({
      kind,
      canonical: [raw],
    });
    const globs = [
      "+15551234567",
      "+1555?1234567",
      "+1555??234567",
      "+1555*",
      "+1 555*",
      "+1 (555) 123-4567",
      "+1 (555) 123-456?",
      "* 555*",
      "*4567",
      "*",
      "+1555-1234567",
    ];
    const numbers = ["+15551234567", "+155512345678", "+1555123456"];
    const spellings = new Set<string>(numbers);
    for (const n of numbers) {
      for (let p = 0; p <= n.length; p++) {
        for (const sep of [" ", "-", "(", "."]) spellings.add(n.slice(0, p) + sep + n.slice(p));
      }
    }
    spellings.add("+1 (555) 123-4567");
    spellings.add("(+1)5551234567");
    let granted = 0;
    const wrong: string[] = [];
    for (const glob of globs) {
      // The glob read as the tool reads a number: its separators taken out.
      const asNumber = glob.replace(/[ ().-]/g, "");
      for (const s of spellings) {
        const before = fires(`T(${glob})`, as("text", s), allow);
        const sent = normalizePhoneNumber(s);
        const names = fires(`T(${asNumber})`, as("text", sent), allow);
        const after = fires(`T(${glob})`, as("recipient", s), allow);
        if (after) granted++;
        if (after !== (before && names)) wrong.push(`${glob} ${JSON.stringify(s)}`);
      }
    }
    expect({ wrong }).toEqual({ wrong: [] });
    expect(granted).toBeGreaterThan(100);
    // The case it is for: `?` stood for the dash, and the message goes to a
    // number the allow does not name.
    expect(fires("T(+1555?1234567)", as("recipient", "+1555-1234567"), allow)).toBe(false);
    expect(fires("T(+1555?1234567)", as("recipient", "+155591234567"), allow)).toBe(true);
    expect(fires("T(+1 555*)", as("recipient", "+1 555 0100000"), allow)).toBe(true);
  }, 30_000);

  // The recipient-kind audit after critic10: WaitForPort dials `10.5` as
  // 10.0.0.5, DeliverabilityCheck looks `münchen.de` up as
  // `xn--mnchen-3ya.de`, and FederationDiscover reaches `1572395042` as
  // 93.184.216.34, but a deny read each only as written.
  test("a host deny meets the host in any form the tools that dial or look it up reach", () => {
    const host = (raw: string): OperativeValue => ({ kind: "recipient", canonical: [raw] });
    const forms: Record<string, string[]> = {
      "10.0.0.5": [
        "10.5",
        "10.0.5",
        "0xa.0.0.5",
        "012.0.0.5",
        "167772165",
        "0x0a000005",
        "10.0.0.05",
        "10.0.0.0x5",
      ],
      "93.184.216.34": ["1572395042", "0x5db8d822", "93.184.55330", "0135.0270.0330.042"],
      "xn--mnchen-3ya.de": [
        "münchen.de",
        "MÜNCHEN.DE",
        "münchen.de",
        "münchen.de.",
        "mün­chen.de",
        "ｍüｎｃｈｅｎ.de",
      ],
      "example.com": ["ｅｘａｍｐｌｅ.com", "ex­ample.com", "example。com", " EXAMPLE.com "],
      "fd00::5": ["fd00:0:0:0:0:0:0:5", "FD00::0005", "[fd00::5]"],
      "127.0.0.1": ["::ffff:127.0.0.1", "[::ffff:7f00:1]"],
    };
    for (const [place, spellings] of Object.entries(forms)) {
      const missed = spellings.filter((s) => !fires(`T(${place})`, host(s)));
      expect({ place, missed }).toEqual({ place, missed: [] });
      // A rule that writes the host another way reads it as the tools do.
      for (const written of spellings.slice(0, 2)) {
        expect({ written, fires: fires(`T(${written})`, host(place)) }).toEqual({
          written,
          fires: true,
        });
      }
      // An allow is not widened: it reads only what the call wrote.
      expect(spellings.filter((s) => fires(`T(${place})`, host(s), allow))).toEqual([]);
    }
    expect(fires("T(*.xn--mnchen-3ya.de)", host("mail.münchen.de"))).toBe(true);
    expect(fires("T(*.münchen.de)", host("mail.xn--mnchen-3ya.de"))).toBe(true);
    // Another place is not this rule's.
    for (const other of ["10.0.0.6", "10.6", "berlin.de", "fd00::6", "10.0.0.5.example"]) {
      expect({ other, fires: fires("T(10.0.0.5)", host(other)) }).toEqual({ other, fires: false });
    }
    expect(fires("T(xn--mnchen-3ya.de)", host("muenchen.de"))).toBe(false);
    // What is not a bare host keeps its reading: with a port, a path, or as
    // the domain of an address.
    expect(fires("T(10.0.0.5)", host("10.5:5432"))).toBe(false);
    expect(fires("T(10.0.0.5)", host("10.5/x"))).toBe(false);
    expect(fires("T(10.0.0.5)", host("ops@10.5"))).toBe(false);
    // A wildcard glob meets the dotted quad a numeric form is.
    expect(fires("T(10.0.0.*)", host("167772165"))).toBe(true);
  });

  // WaitForPort probes `localhost` with no list, and dials the unspecified
  // address itself as loopback (`0.0.0.0` as 127.0.0.1, `::` as ::1), where
  // any connection to it lands anyway; a deny on the loopback address read
  // neither.
  test("a deny on a loopback address meets localhost and the unspecified address, which reach it", () => {
    const host = (raw: string): OperativeValue => ({ kind: "recipient", canonical: [raw] });
    const reach: Record<string, string[]> = {
      "127.0.0.1": ["0.0.0.0", "0", "0x0", "00.0.0.0", "::ffff:0.0.0.0", "localhost", "LOCALHOST."],
      "::1": ["::", "::0", "0:0:0:0:0:0:0:0", "localhost"],
    };
    for (const [loopback, spellings] of Object.entries(reach)) {
      const missed = spellings.filter((s) => !fires(`T(${loopback})`, host(s)));
      expect({ loopback, missed }).toEqual({ loopback, missed: [] });
      // An allow is not widened: it reads only what the call wrote.
      expect(spellings.filter((s) => fires(`T(${loopback})`, host(s), allow))).toEqual([]);
    }
    // A rule written on one of them is read as the place it reaches.
    expect(fires("T(localhost)", host("127.1"))).toBe(true);
    expect(fires("T(0.0.0.0)", host("127.0.0.1"))).toBe(true);
    // Each lands on its own family's loopback, and nowhere else.
    expect(fires("T(::1)", host("0.0.0.0"))).toBe(false);
    expect(fires("T(127.0.0.1)", host("::"))).toBe(false);
    expect(fires("T(127.0.0.1)", host("mail.localhost"))).toBe(false);
    expect(fires("T(10.0.0.5)", host("localhost"))).toBe(false);
  });

  test("an id or a program name is compared ignoring case", () => {
    const id: OperativeValue = { kind: "id", canonical: ["CrewHaus/Factory"] };
    expect(fires("T(crewhaus/factory)", id)).toBe(true);
    expect(fires("T(crewhaus/factory)", id, allow)).toBe(false);
    const cmd: OperativeValue = { kind: "command", canonical: ["RM -rf src"], spellings: ["RM"] };
    expect(fires("T(rm)", cmd)).toBe(true);
    expect(fires("T(rm)", cmd, allow)).toBe(false);
    // `text` keeps its case: nothing says what reads it.
    const text: OperativeValue = { kind: "text", canonical: ["Hello"] };
    expect(fires("T(hello)", text)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MCP names (flag-truth-1#1)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// A tool named after an Object.prototype member (C202, in the matcher)
// ---------------------------------------------------------------------------

describe("a tool named after an Object.prototype member", () => {
  // The name table was read with `OPERATIVE_ARG_FIELDS[toolName]`, so
  // `toString` found the inherited function and `for … of` threw. The engine
  // caught it and failed closed: every deny or ask on the name fired and no
  // scoped allow ever matched.
  test("falls back to the input's string values, like any undeclared tool", () => {
    const names = ["toString", "valueOf", "constructor", "hasOwnProperty", "__proto__"];
    for (const name of names) {
      const secret = { a: "secret.txt" };
      expect({
        name,
        restrict: matchesPattern(compilePattern(`${name}(secret*)`), name, secret, restrict),
        allow: matchesPattern(compilePattern(`${name}(secret*)`), name, secret, allow),
        other: matchesPattern(compilePattern(`${name}(secret*)`), name, { a: "public" }, restrict),
      }).toEqual({ name, restrict: true, allow: true, other: false });
    }
  });
});

describe("MCP tool names", () => {
  test("a documented mcp__ rule and a pre-0.7.1 rule both govern the registered name", () => {
    const name = "mcp__github__create_issue";
    for (const pattern of [
      "mcp__github__*",
      "mcp__github__create_issue",
      "github__*",
      "github__create_issue",
      "mcp__*",
    ]) {
      expect(matchesToolName(compilePattern(pattern), name)).toBe(true);
    }
    expect(matchesToolName(compilePattern("gitlab__*"), name)).toBe(false);
    expect(matchesToolName(compilePattern("mcp__gitlab__*"), name)).toBe(false);
  });

  test("the alias runs one way: an mcp__ rule never governs a non-MCP tool", () => {
    expect(matchesToolName(compilePattern("mcp__contract__fn"), "contract__fn")).toBe(false);
  });

  test("legacyMcpToolName needs a server and a tool", () => {
    expect(legacyMcpToolName("mcp__a__b")).toBe("a__b");
    expect(legacyMcpToolName("mcp____b")).toBeUndefined();
    expect(legacyMcpToolName("mcp__a__")).toBeUndefined();
    expect(legacyMcpToolName("a__b")).toBeUndefined();
  });

  test("matchesPattern applies the same name rule", () => {
    const p = compilePattern("github__create_issue");
    expect(matchesPattern(p, "mcp__github__create_issue", { title: "x" }, restrict)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C004 — a relocating field's default, and a call with no operative value
// ---------------------------------------------------------------------------

// Final review (0.7.1): a path naming a directory was one point to a rule and
// a whole subtree to the tool, so `alwaysDeny RemovePath(src/prod/**)` did
// not fire on `RemovePath src` (recursive), and `alwaysDeny Grep(secrets/**)`
// not on a Grep of the whole workspace. A tool that walks what a directory
// holds declares `beneath`, and the runtime hands its prefixes over.
describe("a directory the tool walks: a deny or ask naming anything beneath it fires", () => {
  const src: OperativeValue = {
    kind: "path",
    canonical: ["src", "./src", "/ws/src"],
    spellings: ["src"],
    beneath: ["src/", "./src/", "/ws/src/"],
  };
  const on = (value: OperativeValue, polarity: typeof allow | typeof restrict) => (p: string) =>
    matchesPattern(compilePattern(p), "T", {}, { ...polarity, operativeValues: [value] });

  test("a deny naming a path beneath fires; one beside it does not", () => {
    const fires = on(src, restrict);
    const beneath = [
      "T(src/prod/**)",
      "T(src/prod/keep.ts)",
      "T(**/.git/**)",
      "T(/ws/src/prod/**)",
    ];
    expect(beneath.filter(fires)).toEqual(beneath);
    expect(
      ["T(other/**)", "T(srcx/**)", "T(sr)", "T(/other/**)", "T(src2/a)"].filter(fires),
    ).toEqual([]);
    // The same value without the mark is one point, as it was.
    const point: OperativeValue = { ...src, beneath: undefined };
    expect(on(point, restrict)("T(src/prod/**)")).toBe(false);
    expect(on(point, restrict)("T(src/**)")).toBe(true);
  });

  test("an allow reads the path alone", () => {
    const grants = on(src, allow);
    expect(["T(src)", "T(src/**)", "T(/ws/src)"].filter(grants)).toHaveLength(3);
    expect(["T(src/prod/**)", "T(src/*)", "T(other/**)"].filter(grants)).toEqual([]);
  });

  test("a walk that skips hidden entries is not read as reaching them", () => {
    // Grep with no path: the workspace root, walked by a glob that never
    // opens a name starting with `.` below it.
    const root: OperativeValue = {
      kind: "path",
      canonical: [".", "/ws"],
      spellings: ["."],
      beneath: ["", "/ws/"],
      beneathSkipsHidden: true,
    };
    const fires = on(root, restrict);
    expect(
      ["T(secrets/**)", "T(**/*.pem)", "T(/ws/secrets/prod.yml)", "T(src/.hidden.ts)"].filter(
        fires,
      ),
    ).toEqual(["T(secrets/**)", "T(**/*.pem)", "T(/ws/secrets/prod.yml)"]);
    expect(
      ["T(.env)", "T(**/.env)", "T(.git/**)", "T(a/.ssh/**)", "T(/etc/**)"].filter(fires),
    ).toEqual([]);
    // A hidden directory the call names is walked: only what is below it is
    // held to the rule.
    const github: OperativeValue = {
      kind: "path",
      canonical: [".github"],
      beneath: [".github/"],
      beneathSkipsHidden: true,
    };
    expect(on(github, restrict)("T(.github/workflows/**)")).toBe(true);
    expect(on(github, restrict)("T(.github/.secret)")).toBe(false);
  });

  test("letter case is folded only where the filesystem ignores it", () => {
    expect(on(src, restrict)("T(SRC/Prod/**)")).toBe(false);
    expect(on({ ...src, caseInsensitive: true }, restrict)("T(SRC/Prod/**)")).toBe(true);
  });
});

// Final review (0.7.1): the Glob tool's pattern was matched as its text, so
// `alwaysDeny Glob(secrets/**)` missed `**` + `/*`, which lists everything
// under secrets/, and `alwaysAllow Glob(src/*)` granted `src/**`. A pattern
// now stands for every path it can list. The Glob tool's wildcards never
// read a name that starts with `.`, but a name the pattern writes literally
// is listed (`.env`, `*` + `/.key`): the closeout review found the first
// version treating those as never listed, so `alwaysDeny Glob(secrets/**)`
// let `*` + `/.deploy-key` list secrets/.deploy-key.

/**
 * What the Glob tool can list with `glob`, in the 0.7.0 grammar: a path the
 * 0.7.0 compiler matches in which every `.` that starts a segment is one the
 * pattern writes first in its segment (or after a bare `**`). Bun.Glob's
 * wildcards never read one. Handles the characters the brute-force tests
 * generate: letters, `.`, `/`, `*`, `**` and `?`.
 */
function oracleListingRegex(glob: string): RegExp {
  // Any run in which no segment starts with `.`.
  const run = "(?:(?<![^/])[^.]|(?<=[^/]).)*";
  let re = "";
  let i = 0;
  let pos: GlobPos = "start";
  let afterStar = false;
  while (i < glob.length) {
    const ch = glob.charAt(i);
    const wasStar = afterStar;
    afterStar = false;
    if (ch === "*" && glob[i + 1] === "*") {
      const afterTwo = glob[i + 2];
      if (afterTwo === "/" && pos === "start") {
        re += `(?:${run}/)?`;
        pos = "start";
        i += 3;
      } else if (afterTwo === "/" && pos === "sep") {
        re = `${re.slice(0, -1)}(?:/${run}/|/)`;
        pos = "start";
        i += 3;
      } else if (afterTwo === undefined && pos === "sep") {
        re = `${re.slice(0, -1)}(?:/${run})?`;
        pos = "other";
        i += 2;
      } else {
        re += run;
        pos = "other";
        i += 2;
      }
    } else if (ch === "*") {
      // At a segment's start its first character is not `.`.
      re += "(?:(?<=[^/])[^/]*|[^/.][^/]*)?";
      afterStar = true;
      pos = "other";
      i++;
    } else if (ch === "?") {
      re += "(?:(?<=[^/])[^/]|[^/.])";
      pos = "other";
      i++;
    } else if (ch === ".") {
      // `*.env` does not list `.env`: the `*` wrote the segment's start.
      re += wasStar ? "(?<=[^/])\\." : "\\.";
      pos = "other";
      i++;
    } else {
      if (!/^[a-z/]$/.test(ch)) throw new Error(`oracleListingRegex: ${JSON.stringify(ch)}`);
      re += ch;
      pos = ch === "/" ? "sep" : "other";
      i++;
    }
  }
  return new RegExp(`^${re}$`, "s");
}
describe("a Glob pattern stands for every path it can list", () => {
  const pattern = (p: string, extra: Partial<OperativeValue> = {}): OperativeValue => ({
    kind: "path",
    canonical: [p],
    globPattern: true,
    ...extra,
  });
  const fires = (rule: string, p: string, extra: Partial<OperativeValue> = {}) =>
    matchesPattern(
      compilePattern(`Glob(${rule})`),
      "Glob",
      {},
      {
        ...restrict,
        operativeValues: [pattern(p, extra)],
      },
    );
  const grants = (rule: string, p: string) =>
    matchesPattern(
      compilePattern(`Glob(${rule})`),
      "Glob",
      {},
      {
        ...allow,
        operativeValues: [pattern(p)],
      },
    );

  test("a deny fires when the pattern can list a path it names", () => {
    for (const p of ["**/*", "*/key.txt", "secret*/**", "s?crets/*", "**/*.yml", "**"]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: true });
    }
    for (const p of ["src/**/*.ts", "*.md", "docs/*"]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: false });
    }
    // A rule written from `./` meets the pattern's `./` spelling.
    expect(fires("./secrets/**", "./**/*")).toBe(true);
    expect(fires("./.env", "./**/*")).toBe(false);
    // An extension the pattern cannot list is not its business.
    expect(fires("**/*.pem", "**/*.ts")).toBe(false);
    expect(fires("**/*.pem", "**/*")).toBe(true);
    // The tool's wildcards never read a hidden name...
    for (const p of ["**/*", "*", "*.env", "?env", ".git/**", "{a,b}/*", "src/{a,b}/*.ts"]) {
      expect({ p, fires: fires(".env", p) }).toEqual({ p, fires: false });
      expect({ p, fires: fires("**/.env", p) }).toEqual({ p, fires: false });
    }
    // A brace list or class that may spell a hidden name is read as listing
    // it: Bun.Glob lists `secrets/.key` for `{secrets,x}` + `/.key`.
    for (const p of ["{secrets,x}/.env", "[s]ecrets/.env", "!(x)/.env", "{.env,x}", "[.]env"]) {
      expect({ p, fires: fires("**/.env", p) }).toEqual({ p, fires: true });
    }
    // ...but it lists one the pattern writes (closeout review).
    for (const p of [".env", "**/.env", ".e*"]) {
      expect({ p, fires: fires(".env", p) }).toEqual({ p, fires: true });
    }
    // The runtime hands the matcher `./.env` as `.env` too; as written, it
    // meets a rule written from `./`.
    expect(fires("./.env", "./.env")).toBe(true);
    expect(fires("./.env", "./*")).toBe(false);
    for (const p of ["secrets/.deploy-key", "*/.deploy-key", "se*/.deploy-key", "*/.*"]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: true });
    }
    // A hidden directory the pattern writes is read as listed too.
    expect(fires("**/key.txt", ".secrets/key.txt")).toBe(true);
    expect(fires("**/key.txt", "*/key.txt")).toBe(true);
    // A brace list, a class or a negation is read as everything under the
    // pattern's literal directory part.
    expect(fires("secrets/**", "{secrets,x}/**")).toBe(true);
    expect(fires("secrets/**", "[s]ecrets/*")).toBe(true);
    expect(fires("secrets/**", "src/{a,b}/*.ts")).toBe(false);
    // A group of names, or one with a mark, is one more way to write a list; a hidden name in it
    // is listed. A plain name in parentheses is read with them and without.
    for (const p of [
      "@(secrets)/*",
      "+(secrets)/*",
      "*(secrets)/*",
      "?(x)secrets/*",
      "(secrets|x)/*",
      "x|secrets/*",
      "secret(s)?/*",
      "secret(s)+/*",
      "(?:secrets)/*",
      "(secrets)/*",
      "se(cret)s/*",
      "@(x|secrets)/.env",
    ]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: true });
    }
    // One that is nothing but a parenthesis is no name at all: what follows it stays relative.
    for (const p of [
      "(/[s]ecrets/*",
      "(/secrets/*",
      "()/secrets/*",
      "((/s*/x",
      ")/secrets/x",
      "secrets/(/x",
      "(/()/[s]ecrets/x",
    ]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: true });
      // With a class in it, a pattern is read as every path beneath what is written before it.
      expect({ p, fires: fires("app/**", p) }).toEqual({ p, fires: p.includes("[") });
    }
    // Beside a class or a `**`, one that never closes may hide any part of what is written with it.
    for (const p of [
      "(./[s]ecrets/*",
      "( /[s]ecrets/*",
      "(x/[s]ecrets/x",
      "(x/y/[a]",
      "x(x/**/a",
      "(a)(x/**/a",
      "((a)/**/a",
      // One that is escaped or stands in a class closes nothing, and one in front does not either.
      "(x\\)/[s]ecrets/x",
      "(x/[)s]ecrets/x",
      "(x/[^)]ecrets/x",
      "(x/[])s]ecrets/x",
      "(x/[!])x]ecrets/x",
      "(x/[^])x]ecrets/x",
      "(x/[s\\])]ecrets/x",
      ")(x/**/a",
      // Beside a brace list too.
      "x(x/{a,b}",
      "(x/{lib,src}/f.txt",
      "(y/{a,lib,b}/f.txt",
      // A class that never ends is none.
      "(x)/[(x/**/a",
    ]) {
      expect({ p, fires: fires("secrets/**", `src/${p}`) }).toEqual({ p, fires: false });
      expect({ p, fires: fires("src/lib/**", `src/${p}`) }).toEqual({ p, fires: true });
      // A hidden name only where one may be written: a `.` after a parenthesis may be one.
      const mayBe = p.startsWith("(.");
      expect({ p, fires: fires("src/lib/.env", `src/${p}`) }).toEqual({ p, fires: mayBe });
      expect({ p, fires: fires("src/lib/.env", `src/${p}/.env`) }).toEqual({ p, fires: true });
    }
    for (const p of [
      "(x)/**/a",
      "x(x/s*/a",
      "(x/?/a",
      "x)/**/a",
      "x)/[a]",
      "x/[(]x[)]/**/a",
      "x/\\(x\\)/**/a",
      "x/\\(x/**/a",
      "x/[(]x/**/a",
      "x/(x)/[[]/(y)/a",
      "(x)/[(]x/**/a",
    ]) {
      expect({ p, fires: fires("src/lib/**", `src/${p}`) }).toEqual({ p, fires: false });
    }
    for (const p of ["src/(/lib/*", "src/()/l*/x", "(src)/)/lib/x"]) {
      expect({ p, fires: fires("src/lib/**", p) }).toEqual({ p, fires: true });
      expect({ p, fires: fires("src/admin/**", p) }).toEqual({ p, fires: false });
    }
    expect(fires("/secrets/**", "/(/secrets/*")).toBe(true);
    expect(fires("**/.env", "(a|b)/(.env|x)")).toBe(true);
    expect(fires("**/.env", "(a|b)/*")).toBe(false);
    expect(fires("app/(shop)/**", "app/(shop)/page.tsx")).toBe(true);
    for (const p of ["app/(shop)/page.tsx", "app/@(a|b)/*", "app/(.)photo/*", "app/(a)b/*"]) {
      expect({ p, fires: fires("secrets/**", p) }).toEqual({ p, fires: false });
      expect({ p, fires: fires("app/admin/**", p) }).toEqual({ p, fires: p.includes("|") });
    }
    // A brace list or a class below such a name lists what is under it, or under the name bare.
    for (const p of ["app/(shop)/[id]/page.tsx", "app/(shop)/{page,layout}.tsx"]) {
      for (const [rule, meets] of [
        ["app/(shop)/**", true],
        ["app/shop/**", true],
        ["app/admin/**", false],
        ["app/api/**", false],
        ["secrets/**", false],
      ] as const) {
        expect({ p, rule, fires: fires(rule, p) }).toEqual({ p, rule, fires: meets });
      }
    }
    // Beside a group of names it is read from before the group.
    expect(fires("app/admin/**", "app/@(admin|x)/{a,b}")).toBe(true);
    expect(fires("app/@(admin|x)/**", "app/@(admin|x)/{a,b}")).toBe(true);
    // Letter case, where the filesystem ignores it.
    expect(fires("secrets/**", "SECRETS/*")).toBe(false);
    expect(fires("secrets/**", "SECRETS/*", { caseInsensitive: true })).toBe(true);
  });

  test("an allow grants a pattern only when it names every path the pattern can list", () => {
    for (const [rule, p] of [
      ["src/**", "src/**/*.ts"],
      ["src/*", "src/*.ts"],
      ["**", "**/*"],
      ["src/**", "src/{a,b}/*.ts"],
      // A wildcard lists no hidden name, so the allow need not name one.
      ["src/*", "src/*"],
      ["src/**", "src/**/*"],
      // A name the pattern writes is one the allow names.
      [".env", ".env"],
      ["**", "*/.deploy-key"],
      ["secrets/**", "secrets/.deploy-key"],
      // A pattern written from `./` lists what is under the root.
      ["./src/**", "./src/*.ts"],
      ["app/(shop)/**", "app/(shop)/page.tsx"],
      ["app/(shop)/**", "app/(shop)/[id]/page.tsx"],
      ["app/(shop)/**", "app/(shop)/{page,layout}.tsx"],
      ["src/**", "src/@(a|b)/*.ts"],
      ["src/**", "src/(x/**/a"],
      ["src/(x/**", "src/(x/*"],
    ] as const) {
      expect({ rule, p, grants: grants(rule, p) }).toEqual({ rule, p, grants: true });
    }
    for (const [rule, p] of [
      ["src/*", "src/**"],
      ["src/(x/**", "src/(x/**/a"],
      ["src/(x/**", "src/(x/[a]"],
      ["src/**", "**/*.ts"],
      ["src/*.ts", "src/*"],
      ["src/**", "{src,secrets}/*"],
      // A pattern that lists only a hidden name is not granted by an allow
      // that names none of it (closeout review): it was, vacuously.
      ["src/*", ".env"],
      ["src/*", "secrets/.deploy-key"],
      ["src/*", "*/.deploy-key"],
      ["src/**", "*/.deploy-key"],
      ["**/*.ts", ".env"],
      // A group of names lists each name in it, and an allow that names the text does not.
      ["node_modules/@*/**", "node_modules/@(a|b)/*.{ts,js}"],
      ["node_modules/@*/**", "node_modules/@(a|b)/*.ts"],
      ["src/(a|b)/**", "src/(a|b)/*.ts"],
      ["src/lib(s)?/**", "src/lib(s)?/*.ts"],
      ["src/@(a)/**", "src/@(a)/x.ts"],
    ] as const) {
      expect({ rule, p, grants: grants(rule, p) }).toEqual({ rule, p, grants: false });
    }
  });

  test("agrees with trying every short path the tool can list against the 0.7.0 compiler", () => {
    const paths = [""];
    for (let len = 1; len <= 6; len++) {
      for (const base of paths.filter((x) => x.length === len - 1)) {
        // `b` is a character no glob here names: without it, `a` would seem
        // to cover every character a `?` can read.
        for (const c of ["a", "b", ".", "/"]) paths.push(base + c);
      }
    }
    const hidden = (path: string) => path.split("/").some((seg) => seg.startsWith("."));
    const listable = (pattern: string, path: string) =>
      oracleListingRegex(pattern).test(path) && oracleGlobToRegex(pattern).test(path);
    const rand = prng(0x6106);
    const alphabet = ["a", ".", "/", "*", "**", "?"];
    const make = () => {
      let glob = "";
      const len = 1 + Math.floor(rand() * 4);
      for (let i = 0; i < len; i++) glob += alphabet[Math.floor(rand() * alphabet.length)];
      return glob;
    };
    const tally = { compared: 0, fires: 0, grants: 0, hiddenListed: 0 };
    for (let n = 0; n < 500; n++) {
      const p = make();
      const rule = make();
      if (p.startsWith("/") || rule.startsWith("/")) continue;
      const lists = paths.filter((v) => listable(p, v));
      if (lists.some(hidden)) tally.hiddenListed++;
      const named = oracleGlobToRegex(rule);
      const wantFires = lists.some((v) => named.test(v));
      const wantGrants = lists.every((v) => named.test(v));
      const got = { fires: fires(rule, p), grants: grants(rule, p) };
      expect({ p, rule, ...got }).toEqual({ p, rule, fires: wantFires, grants: wantGrants });
      tally.compared++;
      if (wantFires) tally.fires++;
      if (wantGrants) tally.grants++;
    }
    expect(tally.compared).toBeGreaterThan(300);
    expect(tally.fires).toBeGreaterThan(30);
    expect(tally.compared - tally.fires).toBeGreaterThan(30);
    expect(tally.grants).toBeGreaterThan(30);
    expect(tally.compared - tally.grants).toBeGreaterThan(30);
    // Patterns that list a hidden name the pattern writes are in the sample.
    expect(tally.hiddenListed).toBeGreaterThan(20);
  }, 60_000);

  test("reads at least every path the real Bun.Glob lists, hidden names included", async () => {
    // The model above is only as good as its premise about Bun.Glob, which
    // the closeout review found false. This lists a real tree with the Glob
    // tool's own options, so a Bun that lists more than the matcher reads
    // fails here rather than in a permission gate.
    const valid = (path: string) =>
      !path.startsWith("/") &&
      !path.includes("..") &&
      // Windows drops a trailing `.` from a name.
      path
        .split("/")
        .every((seg) => seg !== "" && !seg.endsWith("."));
    // Every such path of five or six characters over `a`, `b`, `.` and `/`
    // is a file, and each shorter prefix a directory: hidden files at the
    // root and below, hidden directories, and `.` inside visible names.
    const files: string[] = [];
    let level = [""];
    for (let len = 1; len <= 6; len++) {
      level = level.flatMap((base) => ["a", "b", ".", "/"].map((c) => base + c));
      if (len >= 5) files.push(...level.filter(valid));
    }
    const root = mkdtempSync(join(tmpdir(), "glob-listing-"));
    try {
      for (const file of files) {
        mkdirSync(join(root, dirname(file)), { recursive: true });
        writeFileSync(join(root, file), "");
      }
      const hidden = (path: string) => path.split("/").some((seg) => seg.startsWith("."));
      const lexical = (path: string) => normalizePathLexically(path.split("\\").join("/")).path;
      const rand = prng(0x0d07);
      const alphabet = ["a", "b", ".", "/", "*", "**", "?"];
      const make = () => {
        let glob = "";
        const len = 1 + Math.floor(rand() * 5);
        for (let i = 0; i < len; i++) glob += alphabet[Math.floor(rand() * alphabet.length)];
        return glob;
      };
      const patterns = [
        // The closeout review's shapes: a literal hidden name last, after
        // literals, after `*`, after `**`, and a hidden directory part-way.
        ".aaaa",
        "a/.aa",
        "*/.aa",
        "a*/.aa",
        "*/*/.a",
        "?/b/.a",
        "**/.aa",
        ".a/b/a",
        ".a/*",
        "*/.a*",
        "a/.aa/",
        "a//.aa",
        "a/./.aa",
        "./.aaaa",
        "**/*",
        ...Array.from({ length: 400 }, make),
      ];
      const tally = { patterns: 0, listing: 0, listed: 0, hiddenListed: 0, granted: 0 };
      for (const raw of patterns) {
        // The Glob tool refuses these before it lists anything.
        if (raw.includes("..") || raw.startsWith("/")) continue;
        // The runtime hands the matcher the pattern resolved lexically.
        const p = lexical(raw);
        if (p === ".") continue;
        const listed: string[] = [];
        for await (const rel of new Bun.Glob(raw).scan({ cwd: root, onlyFiles: true })) {
          listed.push(lexical(rel));
        }
        tally.patterns++;
        if (listed.length > 0) tally.listing++;
        for (const v of listed) {
          // The model reads it, and a deny naming exactly that file fires.
          expect({ raw, p, v, model: oracleListingRegex(p).test(v), fires: fires(v, p) }).toEqual({
            raw,
            p,
            v,
            model: true,
            fires: true,
          });
          tally.listed++;
          if (hidden(v)) tally.hiddenListed++;
        }
        const rule = make();
        if (rule.startsWith("/")) continue;
        const named = oracleGlobToRegex(rule);
        // A rule that names a listed path fires; an allow that grants the
        // pattern names every path it lists.
        if (listed.some((v) => named.test(v)))
          expect({ raw, rule, fires: fires(rule, p) }).toEqual({ raw, rule, fires: true });
        if (grants(rule, p)) {
          tally.granted++;
          expect({ raw, rule, unnamed: listed.filter((v) => !named.test(v)) }).toEqual({
            raw,
            rule,
            unnamed: [],
          });
        }
      }
      // A brace list, a class or a negation is read as everything under the
      // pattern's literal directory part; Bun.Glob lists a hidden name one of
      // them spells out (`{a,b}` + `/.aa`), so that reading must include it.
      let braceHidden = 0;
      for (const raw of [
        "{a,b}/.aa",
        "[a]/.aa",
        "!(b)/.aa",
        "a*/[.]aa",
        "{a,b}/*/.a",
        "{.aaaa,b}",
        "a/{.aa,b}",
        "[.]aaaa",
        "{,a}.aaa",
        "{a,b}/*",
        "[a]/*",
      ]) {
        const listed: string[] = [];
        for await (const rel of new Bun.Glob(raw).scan({ cwd: root, onlyFiles: true })) {
          listed.push(lexical(rel));
        }
        for (const v of listed) {
          expect({ raw, v, fires: fires(v, raw) }).toEqual({ raw, v, fires: true });
          if (hidden(v)) braceHidden++;
        }
        const rule = "**/.aa";
        if (grants(rule, raw)) {
          expect({ raw, unnamed: listed.filter((v) => !oracleGlobToRegex(rule).test(v)) }).toEqual({
            raw,
            unnamed: [],
          });
        }
      }
      expect(braceHidden).toBeGreaterThan(3);
      expect(files.length).toBeGreaterThan(900);
      expect(tally.patterns).toBeGreaterThan(250);
      expect(tally.listing).toBeGreaterThan(100);
      expect(tally.listed).toBeGreaterThan(1000);
      // Hidden names the tool really lists are in the sample.
      expect(tally.hiddenListed).toBeGreaterThan(10);
      expect(tally.granted).toBeGreaterThan(20);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("a pattern too long to read as a pattern gets no allow and every deny", () => {
    const long = `${"a/".repeat(600)}*`;
    expect(fires("nothing/here", long)).toBe(true);
    expect(grants("**", long)).toBe(false);
  });
});

describe("a relocating field's default is read by a deny or ask, and skipped by an allow", () => {
  // KvDelete {namespace: "ns", key: "k"} with stateDir left out: the key it
  // names, and the store it lives in standing in with its default.
  const key: OperativeValue = { kind: "id", canonical: ["ns/k"], spellings: ["k", "ns"] };
  const store: OperativeValue = {
    kind: "path",
    canonical: [".crewhaus/state", "./.crewhaus/state"],
    spellings: [".crewhaus/state"],
    restrictOnly: true,
  };
  const call = (pattern: string, polarity: typeof allow | typeof restrict) =>
    matchesPattern(
      compilePattern(pattern),
      "KvDelete",
      {},
      {
        ...polarity,
        operativeValues: [key, store],
      },
    );

  test("a deny on the default store fires, so leaving stateDir out does not dodge it", () => {
    expect(call("KvDelete(.crewhaus/state/**)", restrict)).toBe(true);
    expect(call("KvDelete(.crewhaus/state)", restrict)).toBe(true);
    // Not a value that is not there.
    expect(call("KvDelete(other/**)", restrict)).toBe(false);
  });

  test("an allow is about the key: the store's default does not have to match it too", () => {
    expect(call("KvDelete(ns/*)", allow)).toBe(true);
    expect(call("KvDelete(other/*)", allow)).toBe(false);
    // And the default alone grants nothing: the key must still be covered.
    expect(call("KvDelete(.crewhaus/state/**)", allow)).toBe(false);
  });

  test("an allow with nothing but restrict-only values matches nothing", () => {
    const only = (pattern: string) =>
      matchesPattern(
        compilePattern(pattern),
        "KvDelete",
        {},
        {
          ...allow,
          operativeValues: [store],
        },
      );
    expect(only("KvDelete(**)")).toBe(false);
    expect(only("KvDelete(.crewhaus/state)")).toBe(false);
  });
});

describe("a deny or ask on a call that carries none of its declared operative fields", () => {
  // A tool whose declared destination fields are all optional, called with
  // none of them: what it carries is a handle and a payload.
  const input = { handle: "HOOK_URL", payload: { note: "hello" } };
  const fires = (pattern: string) =>
    matchesPattern(compilePattern(pattern), "PostAlert", input, {
      ...restrict,
      operativeValues: [],
    });
  const grants = (pattern: string) =>
    matchesPattern(compilePattern(pattern), "PostAlert", input, {
      ...allow,
      operativeValues: [],
    });

  test("fires when every string value of the call matches, as 0.7.0 read such a call", () => {
    expect(fires("PostAlert(**)")).toBe(true);
    // One string matching is not enough: 0.7.0 needed every one, and a
    // deny about one value would otherwise fire on unrelated payload text.
    expect(fires("PostAlert(HOOK_URL)")).toBe(false);
    // A deny about a place the call does not name still does not fire.
    expect(fires("PostAlert(https://evil.example/**)")).toBe(false);
  });

  test("a destination deny is not set off by a link inside the payload", () => {
    // An ordinary alert that does not name its destination, with a link in
    // its text: `PostAlert(http://**)` is about where the post goes, which
    // this call does not say, and 0.7.0 allowed it.
    const alert = {
      handle: "ALERT_WEBHOOK_URL",
      payload: { text: "Deploy failed", link: "http://status.internal/incident/42" },
    };
    const deny = (pattern: string, input: unknown) =>
      matchesPattern(compilePattern(pattern), "PostAlert", input, {
        ...restrict,
        operativeValues: [],
      });
    expect(deny("PostAlert(http://**)", alert)).toBe(false);
    expect(deny("PostAlert(**)", alert)).toBe(true);
  });

  test("no argument-scoped allow can match it", () => {
    expect(grants("PostAlert(**)")).toBe(false);
    expect(grants("PostAlert(HOOK_URL)")).toBe(false);
  });

  test("a call with no string at all still matches no argument-scoped deny", () => {
    const empty = matchesPattern(
      compilePattern("Tool(**)"),
      "Tool",
      { n: 1 },
      {
        ...restrict,
        operativeValues: [],
      },
    );
    expect(empty).toBe(false);
  });
});

describe("a deny or ask that fired in 0.7.0 still fires beside the declared values", () => {
  // EventQuery's shape: its directory is left out (the default stands in),
  // and the call's only string is the session it filters by — what 0.7.0,
  // knowing no field of the tool, matched every rule against.
  const input = { sessionId: "sess-prod-1" };
  const store: OperativeValue = { kind: "path", canonical: [".crewhaus/sessions"] };
  const read = (pattern: string, polarity: "allow" | "restrict", strings: unknown = input) =>
    matchesPattern(compilePattern(pattern), "EventQuery", strings, {
      polarity,
      operativeValues: [store],
    });

  test("a deny written on the call's only string fires, as it did in 0.7.0", () => {
    expect(read("EventQuery(sess-prod-*)", "restrict")).toBe(true);
    expect(read("EventQuery(*)", "restrict")).toBe(true);
    // ... and the declared value is still read on its own.
    expect(read("EventQuery(.crewhaus/**)", "restrict")).toBe(true);
    expect(read("EventQuery(sess-dev-*)", "restrict")).toBe(false);
  });

  test("0.7.0 needed every string: one more that does not match stops it, as then", () => {
    const two = { sessionId: "sess-prod-1", kind: "tool_call_end" };
    expect(read("EventQuery(sess-prod-*)", "restrict", two)).toBe(false);
    expect(read("EventQuery(*)", "restrict", two)).toBe(true);
  });

  test("an allow still reads the declared values alone", () => {
    expect(read("EventQuery(sess-prod-*)", "allow")).toBe(false);
    expect(read("EventQuery(.crewhaus/**)", "allow")).toBe(true);
  });
});
