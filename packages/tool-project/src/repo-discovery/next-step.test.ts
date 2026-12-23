/**
 * What a person does about a failed check: only where another check alone would not fix it,
 * with the variable, the command or every command in order that does.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBindings } from "@crewhaus/tool-work/workspace";
import { bindingNextStep, usageNextStep } from "./next-step";
import { WHY } from "./rules";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-project-next-")));
  dirs.push(dir);
  return dir;
}

const ON = " --harness hrn_00000000000000e3";
const REFUSED = "sync app: the code host refused the credential, or it cannot see this repository.";

describe("a connection", () => {
  const step = (over: object, dir = harness()) =>
    bindingNextStep(dir, "app", { sync: "failed", ...over }, ON);

  test("refused access names the variable to set, or how to see what the GitHub App reaches", () => {
    const env = { kind: "env", name: "WIDGETS_HOST_VARIABLE" };
    expect(step({ why: REFUSED, credentialRef: env })).toEqual({
      text: "Set WIDGETS_HOST_VARIABLE, in the harness's environment, to a token that can read the repository, then check again.",
      commands: [],
    });
    const app = { kind: "installation", connection: "con_x", repoId: 7 };
    expect(step({ why: REFUSED, credentialRef: app })).toMatchObject({
      text: expect.stringContaining("GitHub App"),
      commands: ["crewhaus github status"],
    });
    // With no credential of its own it is reached with the build's.
    const dir = harness();
    writeBindings(dir, {
      v: 1,
      tokenEnv: "BUILD_HOST_VARIABLE",
      repositories: [],
    } as unknown as Parameters<typeof writeBindings>[1]);
    expect(step({ why: REFUSED }, dir)?.text).toStartWith("Set BUILD_HOST_VARIABLE,");
    expect(step({ why: REFUSED })?.text).toStartWith("Give the harness a token");
  });

  test("a folder that is not there: every command, in the order they work in", () => {
    expect(step({ why: WHY.otherFolder })).toEqual({
      text: "Put the folder back and read the project again. Or connect the new folder, then point app at it:",
      commands: [
        "crewhaus repo add <folder>",
        `crewhaus repo unbind app${ON}`,
        `crewhaus repo bind app <connection>${ON}`,
      ],
    });
    expect(step({ why: WHY.closedFolder })).toEqual({
      text: "Let the account that runs Home open the folder, then read the project again.",
      commands: [],
    });
  });

  test("nothing where checking again is all there is, or nothing failed", () => {
    for (const why of [WHY.late, WHY.unlisted, "sync app: the code host did not answer in time."]) {
      expect(step({ why })).toBeUndefined();
    }
    expect(step({})).toBeUndefined();
    expect(step({ why: WHY.otherFolder, sync: "ok" })).toBeUndefined();
  });
});

test("the usage file: put it back or connect another, or let Home open it", () => {
  const step = (why?: string, state: "ok" | "failed" = "failed") =>
    usageNextStep({ state, ...(why !== undefined ? { why } : {}) }, ON);
  expect(step(WHY.otherFile)).toEqual({
    text: "Put the file back and read the project again, or connect another:",
    commands: [`crewhaus project usage connect <file>${ON}`],
  });
  expect(step(WHY.closedFile)?.text).toStartWith("Let the account that runs Home open the file");
  for (const none of [step(WHY.late), step(), step(WHY.otherFile, "ok")]) {
    expect(none).toBeUndefined();
  }
  expect(usageNextStep(undefined, ON)).toBeUndefined();
});
