/**
 * The message about a refused spec names the first problems, each with a short path, and says
 * how many more there are. `parseSpecIssues` still returns every problem at its exact path.
 */
import { describe, expect, test } from "bun:test";
import {
  type SpecIssue,
  parseSpec,
  parseSpecIssues,
  shortProblemLines,
  shortSpecIssues,
  shortSpecMessage,
  shortSpecPath,
} from "./index";

const MINIMAL_CLI = "name: c\ntarget: cli\nagent:\n  model: m\n  instructions: i";

function messageOf(text: string): string {
  try {
    parseSpec(text);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("the spec was accepted");
}

/** A crew whose one role is named `role` and has `subs` sub-agents, each with one problem. */
function crew(role: string, subs: number): string {
  const sub = { description: "d", instructions: "i", permissions: { deny: ["Bash"] } };
  const sub_agents = Object.fromEntries(Array.from({ length: subs }, (_, i) => [`s${i}`, sub]));
  return JSON.stringify({
    name: "demo",
    target: "crew",
    model: "m",
    entry: role,
    roles: { [role]: { instructions: "x", sub_agents } },
  });
}

describe("the message about a refused spec", () => {
  test("a long name is known by its first characters", () => {
    const text = crew(`reviewer-${"r".repeat(200)}`, 1);
    expect(messageOf(text)).toContain(
      `  roles.reviewer-${"r".repeat(70)}\u2026.sub_agents.s0.permissions: `,
    );
    // An editor still gets the problem at its exact path.
    expect(parseSpecIssues(text)[0]?.path[1]).toHaveLength(209);
  });

  test("50 problems are all named; 51 name 50 and say 1 more", () => {
    const lines = (n: number) => messageOf(crew("lead", n)).split("\n").slice(1);
    const fifty = lines(50);
    expect(fifty).toHaveLength(50);
    expect(fifty.at(-1)).toContain("roles.lead.sub_agents.s49.permissions: ");
    const more = lines(51);
    expect(more.slice(0, 50)).toEqual(fifty);
    expect(more.slice(50)).toEqual(["  and 1 more problem"]);
    expect(lines(75).at(-1)).toBe("  and 25 more problems");
  });

  test("an ordinary refused spec has its whole message", () => {
    expect(messageOf("target: cli\nagent:\n  model: m\n")).toBe(
      "spec validation failed:\n  name: Required\n  agent.instructions: Required",
    );
    expect(messageOf(`${MINIMAL_CLI}\nbanana: true`)).toBe(
      "spec validation failed:\n  <root>: Unrecognized key(s) in object: 'banana'",
    );
  });

  test("a problem found after the schema check is cut the same way", () => {
    const text = MINIMAL_CLI.replace("model: m", `model: $${"p".repeat(1_100)}`);
    expect(parseSpecIssues(text)[0]?.message.length).toBeGreaterThan(1_100);
    const message = messageOf(text);
    expect(message).toHaveLength(1_000);
    expect(message.endsWith("\u2026")).toBe(true);
  });
});

const problemsOf = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ path: "tools", message: `problem ${i}` }));

describe("the limits", () => {
  const issue = (path: SpecIssue["path"], message: string): SpecIssue => ({
    path,
    message,
    code: "custom",
  });

  test("a list within the limits comes back equal, and each limit is met exactly", () => {
    const at = issue(["a".repeat(80), 3], "m".repeat(1_000));
    expect(shortSpecIssues([at])).toEqual([at]);
    expect(shortSpecIssues([])).toEqual([]);
    const [over] = shortSpecIssues([issue(["a".repeat(81), 3], "m".repeat(1_001))]);
    expect(over?.path).toEqual([`${"a".repeat(79)}\u2026`, 3]);
    expect(over?.message).toBe(`${"m".repeat(999)}\u2026`);
    // A character written as two code units is kept whole or left out.
    const [pair] = shortSpecIssues([issue([`${"a".repeat(78)}\u{1F600}bc`], "m")]);
    expect(pair?.path).toEqual([`${"a".repeat(78)}\u2026`]);
    const deep = Array.from({ length: 33 }, (_, i) => `k${i}`);
    expect(shortSpecIssues([issue(deep.slice(0, 32), "m")])[0]?.path).toEqual(deep.slice(0, 32));
    expect(shortSpecIssues([issue(deep, "m")])[0]?.path).toEqual([...deep.slice(0, 31), "\u2026"]);
  });

  test("what a caller takes out goes before the cut, in a message and in a path", () => {
    const [one] = shortSpecIssues(
      [issue([`${"a".repeat(70)}WORD-WORD-WORD`], `${"m".repeat(490)}WORD-WORD-WORD`)],
      (text) => text.replaceAll("WORD", "x"),
    );
    expect(one?.message).toBe(`${"m".repeat(490)}x-x-x`);
    expect(one?.path).toEqual([`${"a".repeat(70)}x-x-x`]);
  });

  test("the compiler's problems: 50 lines, each path short and each message whole", () => {
    const problems = Array.from({ length: 52 }, (_, i) => ({
      path: `roles.${"r".repeat(90)}.tools`,
      message: `${"m".repeat(600)} ${i}`,
    }));
    const fifty = Array.from(
      { length: 50 },
      (_, i) => `roles.${"r".repeat(79)}\u2026.tools: ${"m".repeat(600)} ${i}`,
    );
    expect(shortProblemLines(problems.slice(0, 50))).toEqual(fifty);
    expect(shortProblemLines(problems.slice(0, 51))).toEqual([...fifty, "and 1 more problem"]);
    expect(shortProblemLines(problems)).toEqual([...fifty, "and 2 more problems"]);
    expect(shortSpecPath("steps[1].tools")).toBe("steps[1].tools");
  });

  test("a list of very long lines names fewer problems, and still counts the rest", () => {
    for (const length of [900, 1_200, 9_000]) {
      const problems = Array.from({ length: 60 }, () => ({
        path: "tools",
        message: `${"m".repeat(length)} end`,
      }));
      const lines = shortProblemLines(problems);
      const named = lines.length - 1;
      expect(named).toBeGreaterThan(5);
      expect(named).toBeLessThan(50);
      expect(lines.at(-1)).toBe(`and ${60 - named} more problems`);
      // Whoever answers with the list leaves it as it is, with a heading and an ending too.
      const text = ["heading:", ...lines, "ending"].join("\n");
      expect(shortSpecMessage(text)).toBe(text);
    }
  });

  test("a message that is already text: a long line keeps its two ends", () => {
    for (const whole of ["one\n  two: three", "m".repeat(4_000)]) {
      expect(shortSpecMessage(whole)).toBe(whole);
    }
    const cut = shortSpecMessage(`tool ${"t".repeat(5_000)} cannot run: remove it`);
    expect(cut.length).toBeLessThanOrEqual(4_000);
    expect(cut).toMatch(/^tool t+\u2026 cannot run: remove it$/);
    // A character written as two code units is kept whole or left out.
    const pairs = shortSpecMessage(`m${"\u{1F600}".repeat(1_500)} ${"\u{1F600}".repeat(1_500)} m`);
    expect(pairs).toContain("\u2026");
    expect(pairs).toBe(pairs.toWellFormed());
  });

  test("a message of many lines keeps the first ones and says how many more there are", () => {
    const lines = Array.from({ length: 63 }, (_, i) => `line ${i}`);
    const sixty = lines.slice(0, 60).join("\n");
    expect(shortSpecMessage(sixty)).toBe(sixty);
    expect(shortSpecMessage(lines.join("\n"))).toBe(`${sixty}\nand 3 more lines`);
    // A list of problems with its count, a heading and an ending is within the lines.
    const listed = ["heading:", ...shortProblemLines(problemsOf(99)), "ending"].join("\n");
    expect(shortSpecMessage(listed)).toBe(listed);
    const long = Array.from({ length: 20 }, () => "m".repeat(4_000)).join("\n");
    const short = shortSpecMessage(long);
    expect(short.length).toBeLessThan(50_100);
    expect(short.split("\n")).toHaveLength(13);
    expect(short.endsWith("\nand 8 more lines")).toBe(true);
  });
});
