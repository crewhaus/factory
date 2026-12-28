/**
 * A harness's own `@crewhaus/spec`, found from its manifest alone. Each manifest is put to the
 * runtime's own resolver too, which is what loads the package in the end: the two name one file.
 * The named-pipe case runs in a child with a deadline: a read that waited is killed there.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORD_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import { harnessSpec } from "./harness-spec";

const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-spec-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PACKAGE = join("node_modules", "@crewhaus", "spec");
const FILES = ["index", "main", "bun", "node", "import", "default", "require", "module", "browser"];

let made = 0;
/** A harness whose own spec package has `manifest` and one file of each name. */
function harness(manifest: unknown, at = join(root, `h${made++}`)): string {
  const pkg = join(at, PACKAGE);
  mkdirSync(join(pkg, "src"), { recursive: true });
  for (const name of FILES) writeFileSync(join(pkg, `${name}.js`), "export {};\n");
  writeFileSync(join(pkg, "src", "index.ts"), "export {};\n");
  writeFileSync(join(at, "own.js"), "export {};\n");
  writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
  return at;
}

const dot = (target: unknown): unknown => ({ exports: { ".": target } });

describe("the entry", () => {
  test.each<[string, unknown]>([
    ["no field", {}],
    ["main", { main: "main.js" }],
    ["main with ./", { main: "./main.js" }],
    ["main before module", { main: "main.js", module: "module.js" }],
    ["module alone", { module: "module.js" }],
    ["a main that is no name", { main: 3 }],
    ["an empty main", { main: "" }],
    ["main out of the package", { main: "../../../own.js" }],
    ["exports as a path", { exports: "./main.js", main: "index.js" }],
    ["exports.", dot("./src/index.ts")],
    ["as 0.7.0 was published", dot({ types: "./src/index.ts", import: "./import.js" })],
    ["as later ones are", dot({ types: "./t.d.ts", import: "./import.js", default: "./main.js" })],
    ["the order of the conditions", dot({ default: "./default.js", import: "./import.js" })],
    ["conditions without a path", { exports: { import: "./import.js", default: "./default.js" } }],
    ["bun", dot({ bun: "./bun.js", import: "./import.js" })],
    ["node", dot({ node: "./node.js", import: "./import.js" })],
    ["module and browser are not taken", dot({ module: "./module.js", browser: "./browser.js" })],
    ["require is not taken", dot({ require: "./require.js", default: "./default.js" })],
    ["nested", dot({ node: { import: "./import.js" }, default: "./default.js" })],
    ["nested, none of it taken", dot({ node: { require: "./require.js" }, default: "./main.js" })],
    ["a list", dot(["./import.js", "./default.js"])],
    ["a list of conditions", dot([{ require: "./require.js" }, { import: "./import.js" }])],
    ["null", dot(null)],
    ["exports null", { exports: null, main: "main.js" }],
    ["exports false", { exports: false, main: "main.js" }],
    ["exports without .", { exports: { "./x": "./import.js" }, main: "main.js" }],
    ["a target out of the package", dot("../../../own.js")],
    ["a target without ./", dot("import.js")],
  ])("%s", (_name, manifest) => {
    const dir = harness(manifest);
    let resolved: string | undefined;
    try {
      resolved = Bun.resolveSync("@crewhaus/spec", dir);
    } catch {
      resolved = undefined;
    }
    const own = harnessSpec(dir);
    expect(own.at === "inside" ? own.entry : own.at).toBe(resolved ?? "nowhere");
  });

  test("comes with the manifest's version, or null", () => {
    expect(harnessSpec(harness({ version: "0.8.3" }))).toMatchObject({ version: "0.8.3" });
    expect(harnessSpec(harness({ version: 8 }))).toMatchObject({ version: null });
  });
});

describe("where it is", () => {
  test("nowhere: no package, or a manifest that is no object or too large", () => {
    expect(harnessSpec(join(root, "none"))).toEqual({ at: "nowhere" });
    expect(harnessSpec(harness([]))).toEqual({ at: "nowhere" });
    expect(harnessSpec(harness("x"))).toEqual({ at: "nowhere" });
    const large = harness({ main: "main.js" });
    const manifest = join(large, PACKAGE, "package.json");
    const text = readFileSync(manifest, "utf8");
    writeFileSync(manifest, text.padEnd(RECORD_MAX_BYTES));
    expect(harnessSpec(large)).toMatchObject({ at: "inside" });
    writeFileSync(manifest, text.padEnd(RECORD_MAX_BYTES + 1));
    expect(harnessSpec(large)).toEqual({ at: "nowhere" });
  });

  test("outside: a folder above the harness has it", () => {
    const above = harness({ main: "main.js" });
    const dir = join(above, "harnesses", "one");
    mkdirSync(dir, { recursive: true });
    expect(harnessSpec(dir)).toEqual({ at: "outside" });
  });

  test.skipIf(process.platform === "win32")(
    "outside: a link out of the harness; a link inside it is its own",
    () => {
      const elsewhere = harness({ main: "main.js" });
      const linked = join(root, "linked");
      mkdirSync(join(linked, "node_modules", "@crewhaus"), { recursive: true });
      symlinkSync(join(elsewhere, PACKAGE), join(linked, PACKAGE));
      expect(harnessSpec(linked)).toEqual({ at: "outside" });

      // As an isolated install lays it out.
      const isolated = join(root, "isolated");
      const store = join(isolated, "node_modules", ".bun", "spec");
      harness({ main: "main.js", version: "1.0.0" }, store);
      mkdirSync(join(isolated, "node_modules", "@crewhaus"), { recursive: true });
      symlinkSync(join(store, PACKAGE), join(isolated, PACKAGE));
      const own = harnessSpec(isolated);
      expect(own.at === "inside" ? realpathSync(own.entry) : own.at).toBe(
        join(store, PACKAGE, "main.js"),
      );

      const entryOut = harness({ main: "out.js" });
      symlinkSync(join(elsewhere, "own.js"), join(entryOut, PACKAGE, "out.js"));
      expect(harnessSpec(entryOut)).toEqual({ at: "outside" });

      const dangling = join(root, "dangling");
      mkdirSync(join(dangling, "node_modules", "@crewhaus"), { recursive: true });
      symlinkSync(join(root, "gone"), join(dangling, PACKAGE));
      expect(harnessSpec(dangling)).toEqual({ at: "nowhere" });
    },
  );

  test.skipIf(process.platform === "win32")(
    "a named pipe where a file of it should be is never waited for",
    () => {
      const own = harness({ main: "main.js" });
      rmSync(join(own, PACKAGE, "main.js"));
      const none = harness({ main: "main.js" });
      rmSync(join(none, PACKAGE, "package.json"));
      const pipes = [
        join(own, "package.json"),
        join(own, "tsconfig.json"),
        join(own, PACKAGE, "main.js"),
        join(none, PACKAGE, "package.json"),
      ];
      expect(Bun.spawnSync(["mkfifo", ...pipes]).exitCode).toBe(0);
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          `import { harnessSpec } from ${JSON.stringify(join(import.meta.dir, "harness-spec.ts"))};
console.log(JSON.stringify([harnessSpec(${JSON.stringify(own)}).at, harnessSpec(${JSON.stringify(none)}).at]));`,
        ],
        env: { ...process.env },
        cwd: root,
        timeout: 15_000,
      });
      expect(child.stdout.toString().trim()).toBe('["inside","nowhere"]');
    },
    25_000, // a child process, bounded by its own deadline
  );
});
