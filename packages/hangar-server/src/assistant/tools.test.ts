/**
 * What the assistant's tools ask Home for: whatever a model names, every read is about the
 * conversation's harness, and an object of another one is refused before anything is read.
 */
import { describe, expect, test } from "bun:test";
import { mintId } from "@crewhaus/control-contract";
import { READ_TOOLS, type ReadTool, checkedInput } from "./tools";

const HERE = "hrn_00000000000000a1";
const THERE = "hrn_00000000000000b2";

/** The id fields, by the kind of object each names. */
const IDS: Readonly<Record<string, readonly [field: string, kind: string]>> = {
  runs_get: ["run", "run"],
  runs_result: ["run", "run"],
  inspect_summary: ["run", "run"],
  inspect_timeline: ["run", "run"],
  inspect_why: ["run", "run"],
  inspect_context: ["run", "run"],
  inspect_session: ["session", "session"],
  decisions_get: ["decision", "decision"],
  quality_evalruns_get: ["run", "evalrun"],
  quality_changes_get: ["change", "change"],
  work_get: ["item", "work"],
  knowledge_items_get: ["item", "knowledge"],
  deployments_get: ["deployment", "deployment"],
};
const SAMPLE: Readonly<Record<string, string>> = {
  run: mintId("run"),
  session: "sess_0123456789abcdef",
  decision: "appr_0123456789abcdef",
  evalrun: "run_0123456789abcdef",
  change: mintId("chg"),
  work: mintId("wi"),
  knowledge: "facts~alpha~-~mem_0123456789abcdef",
  deployment: mintId("dep"),
};
/** Something for every other field a tool needs. */
const OTHER = { action: "tool:0123456789abcdef", call: "all", criterion: "c1", words: "hours" };

const inputFor = (tool: ReadTool, id: string): Record<string, unknown> =>
  Object.fromEntries(
    (tool.required ?? []).map((name) => [
      name,
      name === IDS[tool.name]?.[0] ? id : (OTHER as Record<string, string>)[name],
    ]),
  );

describe("every read is about the conversation's harness", () => {
  test("a model has no field to name another one by", () => {
    for (const tool of READ_TOOLS.values()) {
      for (const field of ["h", "harness", "ref"]) {
        expect([tool.name, field, checkedInput(tool, { [field]: THERE }).ok]).toEqual([
          tool.name,
          field,
          false,
        ]);
      }
    }
  });

  test("each request names it, wherever its operation takes a harness", () => {
    // An inbox item's ref names no harness: what it is about is read from its answer.
    const tools = [...READ_TOOLS.values()].filter((tool) => tool.name !== "attention_get");
    expect(tools.length).toBeGreaterThan(25);
    for (const tool of tools) {
      const kind = IDS[tool.name]?.[1];
      const id = kind === undefined ? "" : (SAMPLE[kind] as string);
      const call = tool.call(inputFor(tool, id), HERE);
      if ("refused" in call) throw new Error(`${tool.name}: ${call.refused}`);
      const { params, query, body } = call;
      const named = [
        params["h"],
        params["ref"]?.split("/")[0],
        query?.["harness"],
        body?.["harness"],
      ];
      const said = named.filter((one) => one !== undefined);
      expect([tool.name, said.length > 0, said.every((one) => one === HERE)]).toEqual([
        tool.name,
        true,
        true,
      ]);
    }
  });

  test("an object of another harness is refused, named by its ref", () => {
    const withIds = [...READ_TOOLS.values()].filter((tool) => IDS[tool.name] !== undefined);
    expect(withIds).toHaveLength(Object.keys(IDS).length);
    for (const tool of withIds) {
      const kind = IDS[tool.name]?.[1] as string;
      const refIn = (harness: string) => `${harness}/${kind}/${SAMPLE[kind]}`;
      expect([tool.name, "refused" in tool.call(inputFor(tool, refIn(HERE)), HERE)]).toEqual([
        tool.name,
        false,
      ]);
      expect([tool.name, tool.call(inputFor(tool, refIn(THERE)), HERE)]).toEqual([
        tool.name,
        { refused: "That is not in the harness this conversation is about." },
      ]);
    }
  });
});
