/** What of a start's command line stays where the words of its conversation can't. */
import { describe, expect, test } from "bun:test";
import { argvWithoutWords } from "./start-argv";

const S = "sess_00000000000000a1";
const G = "grun_00000000000000a1";
const START = ["crewhaus", "run", "crewhaus.yaml"];
const left = (...more: readonly unknown[]) => argvWithoutWords([...START, ...more]).slice(3);

describe("a start's command line without the words of its conversation", () => {
  test("is itself when every word is on the list", () => {
    for (const argv of [
      [],
      ["crewhaus", "serve", "--mcp", "crewhaus.yaml", "--sse", "--port", "8080"],
      ["bun", "--no-env-file", "dist/daemon.ts"],
      [...START, "--input-file", "inputs/run.json"],
      [
        ...[...START, "--model", "sonnet", "--budget-usd", "2", "--permission-mode", "default"],
        ...["--ask-mode", "park", "--trace", "full", "--streaming", "--resume", S],
      ],
    ]) {
      expect(argvWithoutWords(argv)).toBe(argv);
    }
  });

  test("is empty when it is no list of words", () => {
    for (const argv of ["crewhaus run --prompt hello", { 0: "--prompt" }, 7, null, undefined]) {
      expect([argv, argvWithoutWords(argv)]).toEqual([argv, []]);
    }
  });

  test("has no prompt, whatever it looks like, and keeps what stands around it", () => {
    for (const prompt of ["what did Pat say", "--model", "--resume", S, ""]) {
      expect([prompt, left("--model", "sonnet", "--prompt", prompt, "--trace", "full")]).toEqual([
        prompt,
        ["--model", "sonnet", "--trace", "full"],
      ]);
    }
    expect(left("--prompt")).toEqual([]);
  });

  test("names what it resumes by an id, and has no decision and no other word there", () => {
    for (const id of [S, G]) expect(left("--resume", id, "yes", "go on")).toEqual(["--resume", id]);
    for (const other of ["Pat", "latest", `${S}x`, "--streaming", 7]) {
      expect([other, left("--resume", other, "--trace", "full")]).toEqual([
        other,
        ["--trace", "full"],
      ]);
    }
    expect(left("--streaming", "--resume")).toEqual(["--streaming"]);
  });

  test("ends at a flag that is not on the list: nobody knows which of the words after it are its own", () => {
    for (const flag of ["--verbose", "-p", "--prompt=hello", "--model=x", "-", "--", 7, null]) {
      expect([flag, left("--streaming", flag, "Pat", "--model", "sonnet")]).toEqual([
        flag,
        ["--streaming"],
      ]);
    }
  });

  test("has a word that is no flag only before the first flag with a value", () => {
    expect(left("--streaming", "extra", "--model", "sonnet", "Pat", "--sse", "Pat")).toEqual([
      "--streaming",
      "extra",
      "--model",
      "sonnet",
      "--sse",
    ]);
  });
});
