/**
 * A criteria save decides on the graders file as it is when it writes: its revision is
 * checked again, synchronously, right before a new file is renamed into place, and the
 * write never goes through a link. A submit port that changes the file between the
 * handler's checks and its effect stands in for anything that could.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradersRevision } from "@crewhaus/quality-service";
import { V1Error } from "./errors";
import { QUALITY_HANDLERS } from "./quality";

const OPEN = `graders:
  - name: exact
    type: exact_match
  - name: exact2
    type: exact_match
criteria:
  - id: c1
    title: One
    measured_by: [exact]
  - id: c2
    title: Two
    measured_by: [exact2]
`;
const PROTECTED = OPEN.replace("    title: One\n", "    title: One\n    protected: true\n");

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function harness(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "qua-save-"));
  roots.push(root);
  const dir = join(root, "h");
  mkdirSync(join(dir, "eval"), { recursive: true });
  writeFileSync(join(dir, "crewhaus.yaml"), "name: probe\ntarget: cli\n");
  writeFileSync(join(dir, "eval", "graders.yaml"), OPEN);
  return { root, dir };
}

/** A context whose submit port runs `between` before the save's effect. */
function ctxOf(dir: string, between: () => void, allowSecurity: boolean) {
  const entry = {
    id: "hrn_0123456789abcdef",
    dir,
    missingSince: null,
    specName: "probe",
    target: "cli",
    groups: [],
  };
  let effects = 0;
  const ctx = {
    params: { h: entry.id },
    body: {
      expect: gradersRevision(OPEN),
      edits: [{ op: "setText", id: "c2", field: "title", value: "Two!" }],
    },
    op: { id: "quality.criteria.save" },
    via: "session",
    access: {
      caller: { principal: "prn_x", actor: { principal: "prn_x" }, via: "session" },
      authorize: (permission: string) => ({
        allow: permission === "h.spec.edit.security" ? allowSecurity : true,
      }),
    },
    deps: {
      harnessScrub: () => (text: string) => text,
      now: () => Date.now(),
      registry: { get: () => entry, list: () => [entry] },
      control: {
        commands: {
          submit: async (
            request: { target?: string },
            effect?: (r: { id: string; actor: string }) => Promise<{ value?: unknown }>,
          ) => {
            between();
            effects += 1;
            const out =
              effect === undefined
                ? {}
                : await effect({ id: "cmd_00000000000000000000000000", actor: "prn_x" });
            return {
              ok: true,
              replayed: false,
              value: out.value,
              receipt: { id: "cmd_x", state: "succeeded", target: request.target },
            };
          },
        },
      },
    },
  };
  return { ctx, effects: () => effects };
}

async function save(ctx: unknown): Promise<number> {
  try {
    const answer = (await QUALITY_HANDLERS["quality.criteria.save"]?.(ctx as never)) as {
      status: number;
    };
    return answer.status;
  } catch (err) {
    if (err instanceof V1Error) return err.input.status;
    throw err;
  }
}

describe("a criteria save decides on the file it replaces", () => {
  test("a graders file swapped for a link after the checks is not written through", async () => {
    const { root, dir } = harness();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "precious\n");
    const graders = join(dir, "eval", "graders.yaml");
    const { ctx, effects } = ctxOf(
      dir,
      () => {
        rmSync(graders);
        symlinkSync(outside, graders);
      },
      true,
    );
    expect(await save(ctx)).toBe(409);
    expect(effects()).toBe(1);
    expect(readFileSync(outside, "utf8")).toBe("precious\n");
    expect(lstatSync(graders).isSymbolicLink()).toBe(true);
  });

  test("a criterion protected after the checks stays protected", async () => {
    const { dir } = harness();
    const graders = join(dir, "eval", "graders.yaml");
    const { ctx } = ctxOf(dir, () => writeFileSync(graders, PROTECTED), false);
    expect(await save(ctx)).toBe(412);
    expect(readFileSync(graders, "utf8")).toBe(PROTECTED);
  });

  test("the positive control: with nothing changed in between, the save is written", async () => {
    const { dir } = harness();
    const graders = join(dir, "eval", "graders.yaml");
    const { ctx } = ctxOf(dir, () => undefined, false);
    expect(await save(ctx)).toBe(200);
    expect(readFileSync(graders, "utf8")).toContain("Two!");
    expect(lstatSync(graders).isFile()).toBe(true);
  });
});
