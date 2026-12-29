/**
 * Every place where Home answers a whole file or a whole spec as text hides what the file's structure
 * names, and what Home says of a file that is no YAML holds no word of it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gradersRevision } from "@crewhaus/quality-service";
import { parsesIn } from "../../spec-patch/src/__test__/read-yaml";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { readProse } from "./memory-ops";
import { specView } from "./spec-view";

const VALUE = ["plain", "Zq7w"].join("-");
const OTHER = ["other", "Rt5y"].join("-");
const WORDS = /Zq7w|Rt5y/;

const SPEC = `name: shown\ntarget: cli\nmcp:\n  crm:\n    args:\n      - --api-key\n      - ${VALUE}\n    headers:\n      X-Thing: ${OTHER}\napiKey: ${VALUE}\n`;

const RUN = "opt_0a1b2c3d";

/** Each view that answers a file as text: the file it shows, and the route. */
const VIEWS: ReadonlyArray<readonly [file: string, route: (id: string) => string]> = [
  ["crewhaus.yaml", (id) => `/api/h/${id}/spec`],
  ["crewhaus.yaml", (id) => `/api/v1/harnesses/${id}/spec`],
  ["crewhaus.yaml", (id) => `/api/v1/harnesses/${id}/spec/export`],
  [".crewhaus/specs/shown/v1.yaml", (id) => `/api/h/${id}/spec/versions/v1`],
  ["eval/graders.yaml", (id) => `/api/h/${id}/builders/graders`],
  [`.crewhaus/optimize/${RUN}/advice/patched.yaml`, (id) => `/api/h/${id}/evals/optimize/${RUN}`],
  [".crewhaus/watchme/synthesized/next.yaml", (id) => `/api/h/${id}/memory/watchme/synthesized`],
  [".crewhaus/state/goals.yaml", (id) => `/api/h/${id}/memory/state`],
  [".crewhaus/commands/note.yaml", (id) => `/api/h/${id}/inspect/commands/note.yaml`],
];

/**
 * The files of this package that read a file's text themselves, how often, and what becomes of it. A
 * new reader is listed here, and in VIEWS when it answers the text.
 */
const READERS: Readonly<Record<string, readonly [number, string]>> = {
  "actions.ts": [2, "parsed as JSON"],
  "builders.ts": [3, "maskSpecYaml: builders/graders"],
  "deployments.ts": [1, "parsed as JSON"],
  "eval-files.ts": [2, "parsed as JSON"],
  "evals-ops.ts": [2, "parsed as JSON; readProse: maskFileText, evals/optimize"],
  "evals.ts": [1, "parsed as JSON"],
  "jsonl.ts": [6, "the reader itself, and its JSON readers"],
  "knowledge-backends.ts": [1, "markers, never shown"],
  "memory-ops.ts": [1, "readProse: maskFileText"],
  "memory.ts": [2, "a wiki page: maskText; memory/state: maskFileText"],
  "models.ts": [1, "compared, never shown"],
  "plugin-grants.ts": [1, "read for its plugins, never shown"],
  "proofs.ts": [2, "parsed as JSON"],
  "quoted-text.ts": [1, "judged line by line, never shown"],
  "spec-edit.ts": [5, "maskSpecYaml: spec, versions, drafts; the change log: maskText"],
  "spec-read.ts": [1, "the spec, for whoever asks"],
  "watchme-ops.ts": [2, "edited, never shown; maskSpecYaml: watchme/synthesized"],
  "wiki-ops.ts": [1, "a wiki page: maskText"],
  "v1/budget-stream.ts": [1, "read for its budget"],
  "v1/budget.ts": [1, "read for its budget"],
  "v1/home.ts": [3, "maskSpecYaml: spec/export; parsed as JSON"],
  "v1/quality.ts": [1, "parsed as graders"],
};

const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

describe("each view that answers a file as text", () => {
  let home: V1Home;
  let id: string;
  let dir: string;

  beforeAll(async () => {
    home = await v1Home();
    ({ id, dir } = await home.harness("shown"));
    write(
      join(dir, ".crewhaus/specs/shown/manifest.json"),
      JSON.stringify({ versions: ["v1"], pins: {} }),
    );
  });
  afterAll(async () => {
    await home.t.stop();
  });

  test("hides what the file's structure names, whether or not the file is YAML", async () => {
    for (const text of [SPEC, `${SPEC}say: "\n`, `a: b: c\n${SPEC}`]) {
      for (const [file] of VIEWS) write(join(dir, file), text);
      for (const [, route] of VIEWS) {
        const { status, body } = await home.call("GET", route(id));
        const answer = JSON.stringify(body);
        expect([route(id), status, WORDS.test(answer)]).toEqual([route(id), 200, false]);
        // The file is there, and it says where something is hidden.
        expect([route(id), /mcp:/.test(answer), /\[redacted\]/.test(answer)]).toEqual([
          route(id),
          true,
          true,
        ]);
      }
    }
  }, 60_000);

  test("a spec, a version, the graders, the settings and a raw file that YAML reads in its own way", async () => {
    const own = [
      `mcp_servers: {\n  "crm": {\n    // crm login\n    "password": "${VALUE}"\n  }\n}\n`,
      `name: own\napiKey: *${VALUE}!x\n`,
      `name: own\nheaders: {Authorization:${VALUE}}\n`,
      `name: own\napiKey: $KEY # ${VALUE}\n`,
      `name: own\n# apiKey: ${VALUE}\n`,
      `args:\n  - --api-key\n<<<<<<< HEAD\n  - ${VALUE}\n=======\n  - ${OTHER}\n>>>>>>> other\n`,
    ];
    const made = await home.harness("own");
    const at = (...path: string[]): string => join(made.dir, ...path);
    mkdirSync(at(".crewhaus", "specs", "own"), { recursive: true });
    mkdirSync(at(".crewhaus", "commands"), { recursive: true });
    mkdirSync(at("eval"), { recursive: true });
    writeFileSync(
      at(".crewhaus", "specs", "own", "manifest.json"),
      JSON.stringify({ versions: ["v1"], pins: {} }),
    );
    for (const text of own) {
      for (const file of [
        at("crewhaus.yaml"),
        at("eval", "graders.yaml"),
        at(".crewhaus", "specs", "own", "v1.yaml"),
        at(".crewhaus", "commands", "note.yaml"),
      ]) {
        writeFileSync(file, text);
      }
      const settings = `{\n  // the crm hook\n  "apiKey": "${VALUE}",\n  "permissions": {}\n}`;
      writeFileSync(at(".crewhaus", "settings.json"), settings);
      for (const view of [
        "spec",
        "spec/versions/v1",
        "builders/graders",
        "inspect/commands/note.yaml",
        "inspect/settings",
      ]) {
        const { status, body } = await home.call("GET", `/api/h/${made.id}/${view}`);
        const answer = JSON.stringify(body);
        expect([view, text, status, /Zq7w|Rt5y/.test(answer)]).toEqual([view, text, 200, false]);
        expect([view, text, /redacted/.test(answer)]).toEqual([view, text, true]);
      }
    }
  }, 30_000);

  test("the reader of a harness's memory hides by structure in a file that is meant to be YAML", () => {
    const path = join(dir, ".crewhaus/state/shown/goals.yaml");
    write(path, SPEC);
    const { text } = readProse(path) ?? { text: "" };
    expect([WORDS.test(text), text.includes("mcp:")]).toEqual([false, true]);
  });

  test("a note is shown but for what stands behind a credential's name on its line", async () => {
    const note = `# Setup\n\nAsk for the token first: yes: do.\n\napiKey: ${VALUE}\n\nThe rest stays.\n`;
    write(join(dir, ".crewhaus/commands/note.md"), note);
    const { body } = await home.call("GET", `/api/h/${id}/inspect/commands/note.md`);
    expect(body["text"]).toBe(note.replace(VALUE, '"[redacted]"'));
  });

  test("a new reader of files is noticed", () => {
    const found: Record<string, number> = {};
    const src = import.meta.dir;
    for (const folder of ["", "v1"]) {
      for (const name of readdirSync(join(src, folder))) {
        if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
        const at = folder === "" ? name : `${folder}/${name}`;
        const code = readFileSync(join(src, at), "utf8").replace(/^\s*(?:\*|\/\/).*$/gm, "");
        const count = code.match(/\bread(?:TextCapped|TextTail|RegularHead)\(/g)?.length ?? 0;
        if (count > 0) found[at] = count;
      }
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(READERS).map(([file, [count]]) => [file, count])),
    );
  });
});

describe("what Home says of a file that is no YAML", () => {
  // The parser quotes the tag, the word or the line of each of these.
  const FAULTY = [
    `name: x\ntarget: !a!${VALUE} cli\n`,
    `name: x\nnote: |${VALUE}\n  b\n`,
    `name: x\nnote: ${VALUE}: ${OTHER}\n`,
    `name: x\nnote: *${VALUE}\n`,
    `name: "x\nnote: ${VALUE}\n`,
  ];
  let home: V1Home;

  beforeAll(async () => {
    home = await v1Home();
  });
  afterAll(async () => {
    await home.t.stop();
  });

  for (const [what, route] of [
    ["the spec page", (id: string) => `/api/h/${id}/spec`],
    ["the readiness check", (id: string) => `/api/h/${id}/preflight`],
    ["a harness's health", (id: string) => `/api/h/${id}/health`],
    ["the advisor", (id: string) => `/api/h/${id}/advisor`],
    ["the fleet's health", () => "/api/health"],
  ] as const) {
    test(`${what} uses fixed words`, async () => {
      const { id, dir } = await home.harness(`faulty-${what.replace(/\W+/g, "-")}`);
      const seen: string[] = [];
      for (const text of FAULTY) {
        write(join(dir, "crewhaus.yaml"), text);
        const { status, body } = await home.call("GET", route(id));
        const answer = JSON.stringify(body);
        // The spec page shows the file too, where a value under a harmless name stays.
        const said = what === "the spec page" ? JSON.stringify(body["issues"]) : answer;
        expect([text, status, WORDS.test(said)]).toEqual([text, 200, false]);
        if (/invalid YAML: /.test(said)) seen.push(text);
      }
      expect([what, seen.length]).toEqual([what, FAULTY.length]);
    }, 60_000);
  }

  test("an edit that can't be written says why in fixed words", async () => {
    const { id, dir } = await home.harness("faulty-edit");
    const edits = [{ path: "agent.max_tokens", value: 9000 }];
    const spec =
      "name: x\ntarget: cli\nagent:\n  model: anthropic/claude-sonnet-4\n  instructions: Hi.\n";
    for (const faulty of [`apiKey: *${VALUE}\n`, `note: *${VALUE}\n`, `note: "${VALUE}\n`]) {
      write(join(dir, "crewhaus.yaml"), `${spec}${faulty}`);
      for (const [route, request] of [
        ["spec/diff", { edits }],
        ["spec/propose", { edits }],
        ["builders/mcp", { name: "files", command: "bunx", args: ["-y", "some-server"] }],
      ] as const) {
        const { body } = await home.call("POST", `/api/h/${id}/${route}`, { body: request });
        const answer = JSON.stringify(body);
        expect([route, faulty, WORDS.test(answer)]).toEqual([route, faulty, false]);
        expect([route, faulty, /anchor that is not there|is missing/.test(answer)]).toEqual([
          route,
          faulty,
          true,
        ]);
      }
    }
  }, 60_000);

  test("the criteria and their preview use fixed words", async () => {
    const { id, dir } = await home.harness("faulty-graders");
    for (const text of FAULTY) {
      write(join(dir, "eval", "graders.yaml"), text);
      for (const [method, path, body] of [
        ["GET", "criteria", undefined],
        ["POST", "criteria/preview", { edits: [{ op: "setMode", id: "a", value: "enforce" }] }],
        [
          "POST",
          "criteria",
          {
            edits: [{ op: "setMode", id: "a", value: "enforce" }],
            expect: gradersRevision(text),
          },
        ],
      ] as const) {
        const res = await home.call(method, `/api/v1/harnesses/${id}/quality/${path}`, {
          ...(body === undefined ? {} : { body }),
        });
        const answer = JSON.stringify(res.body);
        expect([path, text, WORDS.test(answer)]).toEqual([path, text, false]);
        if (method === "POST") {
          expect([path, text, res.status]).toEqual([path, text, 409]);
          expect(answer).toContain("eval/graders.yaml does not parse");
        }
      }
    }
  }, 60_000);

  test("the spec is parsed as often for many issues as for one", async () => {
    const { dir } = await home.harness("issues");
    const parses = (issues: number): number => {
      const wrong = Array.from({ length: issues }, (_, i) => `  - ${i}\n`).join("");
      write(join(dir, "crewhaus.yaml"), `name: x\ntarget: cli\ntools:\n${wrong}`);
      let found = 0;
      const count = parsesIn(() => {
        found = specView(dir, {}).issues.length;
      });
      expect(found).toBeGreaterThanOrEqual(issues);
      return count;
    };
    const once = parses(1);
    expect(once).toBeGreaterThan(0);
    expect(parses(200)).toBe(once);
  });
});
