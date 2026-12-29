/**
 * Every builtin tool, loaded from its package: what a call of it does in a rehearsal that may
 * run no code. It lives here because this app has every tool package.
 */
import { describe, expect, test } from "bun:test";
import { basename, join } from "node:path";
import { compile } from "@crewhaus/compiler";
import { SHAPE_TOOLS, TOOLS_OF_A_SHAPE, toolByKey } from "@crewhaus/control-service/agreement-view";
import {
  REHEARSABLE_SHAPES,
  RUNS_IN_THE_COPY,
  rehearsalDecision,
} from "@crewhaus/eval-runner/rehearsal";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { BUILTIN_TOOLS, checkBuiltinTool } from "@crewhaus/tool-categories";
import { importRehearsedTool } from "./rehearse-child";

const PACKAGES = join(import.meta.dir, "..", "..", "..", "packages");
const INSIDE = { outside: false, kept: false } as const;

test("an activation judges each builtin by the flags the tool itself has", async () => {
  let writers = 0;
  for (const [key, entry] of Object.entries(BUILTIN_TOOLS)) {
    const module = await import(join(PACKAGES, basename(entry.package), "src", "index.ts"));
    const tool = module[entry.export] as RegisteredTool;
    const reachesOut = tool.scope === "external" && !tool.readOnly;
    if (reachesOut) writers += 1;
    const judged = toolByKey(key);
    expect([key, judged?.name, judged?.reachesOut]).toEqual([key, tool.name, reachesOut]);
    // The tools of one shape are in no table of every tool: their kinds are written down.
    if (reachesOut && Object.hasOwn(SHAPE_TOOLS, key)) {
      expect([key, judged?.kinds]).toEqual([key, (tool.operativeArgs ?? []).map((a) => a.kind)]);
    }
  }
  expect(writers).toBeGreaterThan(50);
}, 60_000);

test("the tools a browser brings with no list are judged by their own flags, and all of them are", async () => {
  const from = (name: string) => import(join(PACKAGES, name, "src", "index.ts"));
  const { createNavigateTool } = await from("tool-navigate");
  const { createAllMouseKeyboardTools } = await from("tool-mouse-keyboard");
  const own: RegisteredTool[] = [
    createNavigateTool({ driver: {} }),
    ...Object.values(createAllMouseKeyboardTools({ driver: {} }) as Record<string, RegisteredTool>),
  ];
  const table = TOOLS_OF_A_SHAPE["browser"] ?? [];
  const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);
  expect(
    [...table].sort(byName).map(({ name, reachesOut, kinds }) => ({ name, reachesOut, kinds })),
  ).toEqual(
    own.sort(byName).map((tool) => ({
      name: tool.name,
      reachesOut: tool.scope === "external" && !tool.readOnly,
      kinds: (tool.operativeArgs ?? []).map((a) => a.kind),
    })),
  );
  // And a compile gives a browser these and two that only read.
  const spec =
    "name: b\ntarget: browser\nagent:\n  model: claude-sonnet-4-6\n  instructions: i\ndriver: { backend: chromium }\n";
  const text = compile(spec, { specFile: "crewhaus.yaml" })
    .files.map((f) => f.content)
    .join("\n");
  const listed = /const tools = \[(.*?)\.\.\.defaultCatalog/.exec(text)?.[1] ?? "";
  expect(
    listed
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "")
      .sort(),
  ).toEqual(
    [
      ...["findElement", "screenshotTool", "navigateTool"],
      ...["mk.click", "mk.key", "mk.scroll", "mk.type"],
    ].sort(),
  );
});

describe("every builtin in a rehearsal", () => {
  test("changes nothing outside the copy, whoever wrote it", async () => {
    const tools = await Promise.all(
      Object.entries(BUILTIN_TOOLS).map(async ([key, entry]) => {
        const named = REHEARSABLE_SHAPES.some((s) => checkBuiltinTool(key, s).kind === "ok");
        // What a rehearsable shape may name, the rehearsal itself can load.
        const module = named
          ? await importRehearsedTool(entry.package)
          : await import(join(PACKAGES, basename(entry.package), "src", "index.ts"));
        return module[entry.export] as RegisteredTool;
      }),
    );
    // The sweep saw them all.
    expect(tools.filter((tool) => typeof tool?.name !== "string")).toEqual([]);
    expect(tools.length).toBeGreaterThan(500);
    const does = new Map(
      tools.map((tool) => [
        tool.name,
        rehearsalDecision(tool, INSIDE, { asked: false, code: "none" }).does,
      ]),
    );
    const reaches = tools.filter(
      (tool) =>
        !tool.readOnly &&
        (tool.scope === "external" ||
          tool.ioCapability === "network" ||
          tool.ioCapability === "process" ||
          tool.requiresSandbox === true),
    );
    expect(reaches.length).toBeGreaterThan(30);
    const ran = reaches.filter((tool) => does.get(tool.name) === "run").map((tool) => tool.name);
    expect(ran).toEqual([...RUNS_IN_THE_COPY]);
    // A tool that only reads is never held back, and there are such.
    const readers = tools.filter((tool) => tool.readOnly && tool.requiresSandbox !== true);
    expect(readers.length).toBeGreaterThan(100);
    expect(readers.filter((tool) => does.get(tool.name) !== "run").map((t) => t.name)).toEqual([]);
    expect(does.get("GitLog")).toBe("run");
    // Asked about, none of them starts anything at all.
    const asked = reaches.filter(
      (tool) => rehearsalDecision(tool, INSIDE, { asked: true, code: "host" }).does === "run",
    );
    expect(asked.map((tool) => tool.name)).toEqual([]);
  }, 60_000);
});
