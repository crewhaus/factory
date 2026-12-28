/**
 * The line of a bundle that names its spec's file: one comment line whatever the name
 * holds, in every file that names its source, and none for a default name.
 */
import { describe, expect, test } from "bun:test";
import { sep } from "node:path";
import { ABSENT_CORPUS } from "./absent-corpus";
import { compile, specFileName, withSpecFileLine } from "./index";

const opts = { today: "2026-11-10" };
const HEADER = "// Source spec: ";
const LINE = "// Spec file: ";

/** Names that would end a comment line, or a JSON string, if they were written as they are. */
const HARD_NAMES = [
  'my "agent".yaml',
  "two\nlines.yaml",
  "back\rto.yaml",
  "line\u2028sep.yaml",
  "para\u2029sep.yaml",
  'all "of\nthem\u2028and\u2029these.yaml',
  // A character of a name, except where it separates.
  ...(sep === "\\" ? [] : ["a\\b.yaml"]),
];

describe("the name a spec file goes by", () => {
  test("its basename, and none for a default name, an empty one or no file", () => {
    expect(specFileName("agent.yaml")).toBe("agent.yaml");
    expect(specFileName("/work/harness/agent.yaml")).toBe("agent.yaml");
    // A backslash separates on Windows, and is a character of the name anywhere else.
    expect(specFileName("work\\agent.yaml")).toBe(sep === "\\" ? "agent.yaml" : "work\\agent.yaml");
    for (const none of [
      undefined,
      "",
      "dir/",
      "dir/..",
      ".",
      "crewhaus.yaml",
      "dir/crewhaus.yml",
    ]) {
      expect(specFileName(none)).toBeUndefined();
    }
  });
});

describe("withSpecFileLine", () => {
  const files = [
    { path: "a.ts", content: `// GENERATED\n${HEADER}"x" (target: cli, ir version: 0)\ncode();\n` },
    // Only the first such line is the header.
    { path: "b.ts", content: `${HEADER}"x"\n${HEADER}"y"\n` },
    { path: "plain.ts", content: "code();\n" },
    { path: "README.md", content: `${HEADER}"x"\n` },
  ];

  test("puts the line directly below the header of each .ts file that has one", () => {
    const out = withSpecFileLine({ files }, "dir/agent.yaml").files;
    expect(out.map((f) => f.content)).toEqual([
      `// GENERATED\n${HEADER}"x" (target: cli, ir version: 0)\n${LINE}"agent.yaml"\ncode();\n`,
      `${HEADER}"x"\n${LINE}"agent.yaml"\n${HEADER}"y"\n`,
      "code();\n",
      `${HEADER}"x"\n`,
    ]);
  });

  test("a default name, and no file, give the same bundle", () => {
    const bundle = { files };
    for (const none of [undefined, "crewhaus.yaml", "/work/crewhaus.yml"]) {
      expect(withSpecFileLine(bundle, none)).toBe(bundle);
    }
  });

  test("whatever the name holds, it is one comment line and reads back exactly", () => {
    for (const name of HARD_NAMES) {
      const [file] = withSpecFileLine({ files: files.slice(0, 1) }, `/work/dir/${name}`).files;
      const lines = (file?.content ?? "").split(/[\n\r\u2028\u2029]/);
      expect([name, lines.length]).toEqual([name, 5]);
      const written = lines[2] ?? "";
      expect(written.startsWith(LINE)).toBe(true);
      expect(JSON.parse(written.slice(LINE.length))).toBe(name);
      expect(written).not.toContain("work");
    }
  });
});

describe("a compiled bundle", () => {
  test("every file that names its source names the spec's file, in the eval-entry variant too", () => {
    for (const [shape, yaml] of [
      ["workflow", ABSENT_CORPUS["workflow"]],
      ["channel", ABSENT_CORPUS["channel"]],
    ] as const) {
      if (yaml === undefined) throw new Error(`no ${shape} spec`);
      for (const evalEntry of [false, true]) {
        const { files } = compile(yaml, { ...opts, evalEntry, specFile: "agent.yaml" });
        const headed = files.filter((f) => f.path.endsWith(".ts") && f.content.includes(HEADER));
        expect([shape, evalEntry, headed.length > 0]).toEqual([shape, evalEntry, true]);
        for (const { path, content } of headed) {
          const lines = content.split("\n");
          const at = lines.findIndex((text) => text.startsWith(HEADER));
          expect([shape, path, lines[at + 1]]).toEqual([shape, path, `${LINE}"agent.yaml"`]);
        }
      }
    }
  }, 20_000); // Compiles four bundles.
});
