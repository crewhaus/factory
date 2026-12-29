/**
 * `crewhaus run` and `crewhaus serve` write a harness's repository bindings with the revision of
 * the spec text they parsed, also when the file changes while they start.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { specRevision } from "@crewhaus/ir/policy";

const dir = mkdtempSync(join(tmpdir(), "crewhaus-run-bindings-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLI = join(import.meta.dir, "index.ts");

/** A spec bound to `acme/app<n>`: the name says which text was parsed. */
const specOf = (n: number) =>
  [
    "name: bound",
    "target: cli",
    'cli: {banner: {taglineMode: static, taglines: ["At work."]}}',
    'agent: {model: claude-opus-4-7, instructions: "Work."}',
    "tools: [workspaceOpen]",
    `repositories: {app: {host: github, repo: acme/app${n}}}`,
    "",
  ].join("\n");

/**
 * Start the command line on a spec that is edited each time the process turns to its standard
 * output, which both verbs do between parsing it and setting their tools up, and answer the
 * bindings it wrote.
 */
async function start(name: string, argv: readonly string[]) {
  const harness = join(dir, name);
  mkdirSync(harness);
  const spec = join(harness, "crewhaus.yaml");
  writeFileSync(spec, specOf(0));
  const preload = join(harness, "edit.ts");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";
let edits = 0;
let write = process.stdout.write;
Object.defineProperty(process.stdout, "write", {
  configurable: true,
  get() {
    edits += 1;
    writeFileSync(${JSON.stringify(spec)}, ${JSON.stringify(specOf(0))}.replace("app0", "app" + edits));
    return write;
  },
  set(next) {
    write = next;
  },
});
`,
  );
  const child = Bun.spawn([process.execPath, "--preload", preload, CLI, ...argv], {
    cwd: harness,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: harness,
      CREWHAUS_REGISTRY_ROOT: join(harness, "registry"),
      CREWHAUS_HANGAR_ROOT: join(harness, "home"),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [said] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  const file = join(harness, ".crewhaus/run/control/work/bindings.json");
  const bound = JSON.parse(readFileSync(file, "utf8")) as {
    repositories: { repo: string }[];
    specHash?: string;
  };
  return { said, bound, now: readFileSync(spec, "utf8") };
}

describe("the bindings a run writes", () => {
  for (const [name, argv] of [
    ["run", ["run", "crewhaus.yaml", "--prompt", "hi"]],
    ["serve", ["serve", "crewhaus.yaml", "--mcp"]],
  ] as const) {
    test(`crewhaus ${name}: their revision is the parsed text's, whatever the file holds by then`, async () => {
      // With no credentials it ends early; its tools are set up by then.
      const { bound, said, now } = await start(name, argv);
      const parsed = Number(/^acme\/app(\d+)$/.exec(bound.repositories[0]?.repo ?? "")?.[1]);
      expect([said, bound.specHash]).toEqual([said, specRevision(specOf(parsed))]);
      expect(now).not.toBe(specOf(parsed));
    }, 90_000); // starts the command line
  }
});
