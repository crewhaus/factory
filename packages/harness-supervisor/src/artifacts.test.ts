/**
 * Kept builds: one whole copy per digest, put back exactly, whatever stops half way and
 * whatever is planted on the way.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DEPLOY_QUORUM_KIND } from "@crewhaus/control-contract";
import { append, decisionsLedger, readDeployQuorums } from "@crewhaus/control-records";
import { bundleDigest, specRevision } from "@crewhaus/ir/policy";
import { verifyActiveBuild } from "./active-build";
import {
  ARTIFACTS_DIR,
  type BuildToKeep,
  KEPT_MAX_BYTES,
  KEPT_MAX_FILES,
  KEPT_OTHERS,
  KEPT_PREPARED,
  _setBeforeChangeForTest,
  beginInstall,
  installOwed,
  installSettled,
  isKept,
  keepLockfile,
  keptSpecText,
  materializeBuild,
  needsInstall,
  previousDeployment,
  restorable,
  retainBuild,
  runtimePackagesDiffer,
  verifyKept,
} from "./artifacts";
import { buildDigest, collectBuildFiles, linkEntriesOf } from "./build-inputs";
import { activateBuildForTest } from "./testkit";

const roots: string[] = [];
afterEach(() => {
  _setBeforeChangeForTest(undefined);
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `kept-${name}-`)));
  roots.push(dir);
  return dir;
}

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** Every file below `dir`, by path, with its text. */
function filesIn(dir: string, skip: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      const rel = relative(dir, path).split("\\").join("/");
      if (skip.includes(rel)) continue;
      if (entry.isDirectory()) walk(path);
      else out[rel] = entry.isFile() ? readFileSync(path, "utf8") : "not a file";
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

const SPEC = "name: demo\ntarget: channel\n";
const DIST: BuildToKeep = {
  entry: "dist/daemon.ts",
  bootInputs: [],
  shape: "channel",
  specHash: specRevision(SPEC),
  compiledWith: "0.9.0",
};

/** A harness with build A in `dist/`. */
function harness(): string {
  const dir = temp("harness");
  put(dir, "crewhaus.yaml", SPEC);
  put(dir, "tsconfig.json", '{ "extends": "@crewhaus/tsconfig" }\n');
  put(dir, "package.json", '{ "name": "mine" }\n');
  put(dir, "dist/daemon.ts", "// A\n");
  put(dir, "dist/lib/tools.ts", "// A's tools\n");
  put(dir, "dist/package.json", '{ "name": "crewhaus-compiled-bundle" }\n');
  put(dir, "dist/node_modules/x/index.js", "installed\n");
  put(dir, "dist/bun.lock", "{}\n");
  return dir;
}

/** Another build in the same place: another entry, an extra file, and one of A's gone. */
function overwrite(dir: string): void {
  rmSync(join(dir, "dist/lib"), { recursive: true });
  rmSync(join(dir, "dist/daemon.ts"));
  put(dir, "dist/agent.ts", "// B\n");
  put(dir, "dist/extra/deep/b.ts", "// B's\n");
  put(dir, "dist/package.json", '{ "name": "crewhaus-compiled-bundle", "b": 1 }\n');
}

async function keep(dir: string, build = DIST, specText = SPEC): Promise<string> {
  const answer = await retainBuild(dir, build, { specText });
  if (!answer.kept) throw new Error(answer.reason);
  return answer.digest;
}

const digestOf = (dir: string, build = DIST): string => {
  const taken = buildDigest(dir, build);
  if ("unreadable" in taken) throw new Error(taken.unreadable);
  return taken.digest;
};
const placeOf = (dir: string, digest: string): string =>
  join(dir, ARTIFACTS_DIR, digest.slice("sha256:".length));
const keptIn = (dir: string): string[] =>
  readdirSync(join(dir, ARTIFACTS_DIR))
    .filter((name) => /^[0-9a-f]{64}$/.test(name))
    .sort();

describe("keeping a build", () => {
  test("one build is one copy under its digest, whole, private, and without what an install made", async () => {
    const dir = harness();
    const digest = await keep(dir);
    expect(digest).toBe(digestOf(dir));
    expect(await keep(dir)).toBe(digest);
    expect(keptIn(dir)).toEqual([digest.slice("sha256:".length)]);
    const place = placeOf(dir, digest);
    expect(Object.keys(filesIn(place)).sort()).toEqual([
      "crewhaus.yaml",
      "files/dist/daemon.ts",
      "files/dist/lib/tools.ts",
      "files/dist/package.json",
      "manifest.json",
    ]);
    if (process.platform !== "win32") {
      const modes = ["", "files", "files/dist/lib"].map((d) => statSync(join(place, d)).mode);
      expect(modes.map((mode) => mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
      for (const file of ["manifest.json", "crewhaus.yaml", "files/dist/daemon.ts"]) {
        expect(statSync(join(place, file)).mode & 0o777).toBe(0o600);
      }
    }
    const kept = verifyKept(dir, digest);
    if (kept.state !== "kept") throw new Error("not kept");
    expect(kept.manifest).toMatchObject({ v: 1, digest, shape: "channel", compiledWith: "0.9.0" });
    // What the digest covers outside the bundle is named, absent files and rules included.
    const outside = Object.fromEntries(kept.manifest.outside.map((r) => [r.path, r.sha256]));
    expect(outside["package.json"]).toMatch(/^[0-9a-f]{64}$/);
    expect(outside["bunfig.toml"]).toBeNull();
    expect(outside["dist/tsconfig.json"]).toBeNull();
    expect(outside["extends:@crewhaus/tsconfig"]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a build read from another folder is kept as if it lay in the bundle directory", async () => {
    const dir = harness();
    const digest = digestOf(dir);
    const staged = join(temp("staged"), "out");
    renameSync(join(dir, "dist"), staged);
    const answer = await retainBuild(dir, DIST, { from: staged });
    expect(answer).toEqual({ kept: true, digest });
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    expect(digestOf(dir)).toBe(digest);
  });

  test("the spec is kept only when it is the one the build names, and read back only as that one", async () => {
    const dir = harness();
    const digest = await keep(dir, DIST, "name: another\n");
    expect(existsSync(join(placeOf(dir, digest), "crewhaus.yaml"))).toBe(false);
    expect(keptSpecText(dir, { digest, specHash: DIST.specHash as string })).toBeUndefined();
    // Known later, it is added to the copy.
    await keep(dir);
    expect(keptSpecText(dir, { digest, specHash: DIST.specHash as string })).toBe(SPEC);
    expect(keptSpecText(dir, { digest })).toBeUndefined();
    expect(keptSpecText(dir, { digest, specHash: specRevision("other\n") })).toBeUndefined();
    writeFileSync(join(placeOf(dir, digest), "crewhaus.yaml"), `${SPEC}# more\n`);
    expect(keptSpecText(dir, { digest, specHash: DIST.specHash as string })).toBeUndefined();
  });

  test("one past a limit is not kept, and nothing is written", async () => {
    const many = harness();
    for (let i = 0; i <= KEPT_MAX_FILES; i++) writeFileSync(join(many, "dist/lib", `${i}.ts`), "");
    const large = harness();
    put(large, "dist/model.bin", "");
    truncateSync(join(large, "dist/model.bin"), KEPT_MAX_BYTES + 1);
    for (const [dir, why] of [
      [many, "It holds more than 5000 files."],
      [large, "It holds more than 256 MB."],
    ] as const) {
      expect(await retainBuild(dir, DIST)).toEqual({ kept: false, reason: why });
      expect(keptIn(dir)).toEqual([]);
    }
  }, 20_000);

  test.skipIf(process.platform === "win32")(
    "one that holds a link is refused by its name",
    async () => {
      const dir = harness();
      symlinkSync(join(dir, "crewhaus.yaml"), join(dir, "dist/lib/linked.ts"));
      const answer = await retainBuild(dir, DIST);
      expect(answer.kept).toBe(false);
      expect(!answer.kept && answer.reason).toContain("holds a link at dist/lib/linked.ts");
      expect(keptIn(dir)).toEqual([]);
    },
  );

  test("a copy that was damaged is told so, and made again by the next compile", async () => {
    const dir = harness();
    const digest = await keep(dir);
    const place = placeOf(dir, digest);
    const manifest = readFileSync(join(place, "manifest.json"), "utf8");
    for (const [spoil, says] of [
      [
        () => writeFileSync(join(place, "files/dist/daemon.ts"), "// other\n"),
        "dist/daemon.ts changed",
      ],
      [
        () => writeFileSync(join(place, "files/dist/more.ts"), ""),
        "dist/more.ts is not one of its files",
      ],
      [
        () => rmSync(join(place, "files/dist/lib"), { recursive: true }),
        "dist/lib/tools.ts changed",
      ],
      [() => writeFileSync(join(place, "manifest.json"), "{"), "its manifest can't be read"],
      [
        () =>
          writeFileSync(
            join(place, "manifest.json"),
            manifest.replace('"dist/daemon.ts"', '"../../../../evil.ts"'),
          ),
        "its manifest can't be read",
      ],
      [
        () =>
          writeFileSync(
            join(place, "manifest.json"),
            manifest.replace(digest, `sha256:${"a".repeat(64)}`),
          ),
        "its manifest is another build's",
      ],
    ] as const) {
      spoil();
      const read = verifyKept(dir, digest);
      expect(read).toEqual({
        state: "damaged",
        message: `The kept copy of this build can't be used: ${says}.`,
      });
      expect(await materializeBuild(dir, digest)).toMatchObject({ state: "refused" });
      await keep(dir);
      expect(verifyKept(dir, digest).state).toBe("kept");
    }
  });

  test("a digest that is none names no folder", async () => {
    const dir = harness();
    await keep(dir);
    for (const digest of ["", "sha256:..", `sha256:${"A".repeat(64)}`, "../../control", "lock"]) {
      expect([digest, isKept(dir, digest), verifyKept(dir, digest)]).toEqual([
        digest,
        false,
        { state: "absent" },
      ]);
      expect(await materializeBuild(dir, digest)).toEqual({ state: "not-kept" });
    }
  });
});

describe("putting a build back", () => {
  test("the bundle directory holds exactly it, what was there is kept, and what an install made stays", async () => {
    const dir = harness();
    const before = filesIn(join(dir, "dist"));
    const digest = await keep(dir);
    overwrite(dir);
    const other = collectBuildFiles(dir, { entry: "dist/agent.ts" });
    const beside = filesIn(dir, ["dist", ".crewhaus"]);
    expect(restorable(dir, digest)).toEqual({ state: "ready" });
    expect(await materializeBuild(dir, digest)).toEqual({
      state: "restored",
      bundleDir: join(dir, "dist"),
    });
    expect(filesIn(join(dir, "dist"))).toEqual(before);
    expect(existsSync(join(dir, "dist/extra"))).toBe(false);
    expect(digestOf(dir)).toBe(digest);
    expect(filesIn(dir, ["dist", ".crewhaus"])).toEqual(beside);
    // The other build is whole among the kept ones.
    const [kept] = keptIn(dir).filter((name) => `sha256:${name}` !== digest);
    const read = verifyKept(dir, `sha256:${kept}`);
    if (read.state !== "kept" || !Array.isArray(other)) throw new Error("not kept");
    expect(read.manifest.kept.map((f) => f.path)).toEqual(
      other.filter((r) => r.path.startsWith("dist/") && r.sha256 !== null).map((r) => r.path),
    );
    // Again changes nothing.
    expect(await materializeBuild(dir, digest)).toEqual({ state: "as-is" });
    expect(restorable(dir, digest)).toEqual({ state: "as-is" });
    expect(keptIn(dir)).toHaveLength(2);
  });

  test("into no bundle directory at all, and over a folder where a file goes", async () => {
    const dir = harness();
    const digest = await keep(dir);
    rmSync(join(dir, "dist"), { recursive: true });
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    rmSync(join(dir, "dist/daemon.ts"));
    rmSync(join(dir, "dist/lib"), { recursive: true });
    put(dir, "dist/daemon.ts/now/a/folder.ts", "");
    put(dir, "dist/lib", "now a file");
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    expect(digestOf(dir)).toBe(digest);
    expect(statSync(join(dir, "dist/daemon.ts")).isFile()).toBe(true);
  });

  test("a build at the harness root changes only the files it names", async () => {
    const dir = temp("root");
    const build: BuildToKeep = {
      entry: "agent.ts",
      files: ["agent.ts", "crews/one.ts", "README.md"],
      shape: "cli",
    };
    put(dir, "agent.ts", "// A\n");
    put(dir, "crews/one.ts", "// one\n");
    put(dir, "package.json", '{ "name": "mine" }\n');
    put(dir, "src/mine.ts", "mine\n");
    const digest = await keep(dir, build);
    const kept = verifyKept(dir, digest);
    expect(kept.state === "kept" && kept.manifest.kept.map((f) => f.path)).toEqual([
      "agent.ts",
      "crews/one.ts",
    ]);
    put(dir, "agent.ts", "// B\n");
    put(dir, "README.md", "B's\n");
    put(dir, "crews/two.ts", "// B's\n");
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    expect(filesIn(dir, [".crewhaus"])).toEqual({
      "agent.ts": "// A\n",
      "crews/one.ts": "// one\n",
      "crews/two.ts": "// B's\n",
      "package.json": '{ "name": "mine" }\n',
      "src/mine.ts": "mine\n",
    });
  });

  test("a file outside the bundle that changed is refused by its name and never written", async () => {
    const dir = harness();
    put(dir, "server/mcp.js", "// boot\n");
    const build = { ...DIST, bootInputs: ["server/mcp.js"] };
    const digest = await keep(dir, build);
    overwrite(dir);
    const own = { "package.json": '{ "name": "mine" }\n', "server/mcp.js": "// boot\n" };
    for (const [name, change] of [
      ["package.json", () => put(dir, "package.json", '{ "name": "changed" }\n')],
      ["server/mcp.js", () => rmSync(join(dir, "server/mcp.js"))],
      ["bunfig.toml", () => put(dir, "bunfig.toml", "preload = []\n")],
    ] as const) {
      change();
      const before = filesIn(dir);
      const says = `${name} changed since this build. Put it back, or build again.`;
      expect(restorable(dir, digest)).toEqual({ state: "refused", message: says });
      expect(await materializeBuild(dir, digest)).toEqual({ state: "refused", message: says });
      expect(filesIn(dir)).toEqual(before);
      rmSync(join(dir, "bunfig.toml"), { force: true });
      for (const [path, text] of Object.entries(own)) put(dir, path, text);
    }
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
  });

  test("what is there and cannot be kept is not replaced", async () => {
    const dir = harness();
    const digest = await keep(dir);
    overwrite(dir);
    put(dir, "dist/model.bin", "");
    truncateSync(join(dir, "dist/model.bin"), KEPT_MAX_BYTES + 1);
    const before = readdirSync(join(dir, "dist")).sort();
    const says =
      "What is in dist/ can't be kept, so nothing was replaced. It holds more than 256 MB.";
    expect(restorable(dir, digest)).toEqual({ state: "refused", message: says });
    expect(await materializeBuild(dir, digest)).toEqual({ state: "refused", message: says });
    expect(readdirSync(join(dir, "dist")).sort()).toEqual(before);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "nor is one that holds a link, or a file nobody can read; a decision says the first already",
    async () => {
      const dir = harness();
      const digest = await keep(dir);
      overwrite(dir);
      symlinkSync(join(dir, "crewhaus.yaml"), join(dir, "dist/spec-link"));
      const linked = restorable(dir, digest);
      expect(linked).toMatchObject({ state: "refused" });
      expect(JSON.stringify(linked)).toContain("spec-link");
      rmSync(join(dir, "dist/spec-link"));
      put(dir, "dist/private.ts", "// nobody's\n");
      chmodSync(join(dir, "dist/private.ts"), 0o000);
      try {
        const answer = await materializeBuild(dir, digest);
        expect(answer).toMatchObject({ state: "refused" });
        expect(JSON.stringify(answer)).toContain("nothing was replaced");
        expect(existsSync(join(dir, "dist/private.ts"))).toBe(true);
      } finally {
        chmodSync(join(dir, "dist/private.ts"), 0o600);
      }
    },
  );

  test("a build that changed while it was copied is not kept", async () => {
    const dir = harness();
    const answer = await retainBuild(dir, DIST, {
      now: () => {
        // Its files are copied and its manifest is not written yet.
        const artifacts = join(dir, ARTIFACTS_DIR);
        const part = readdirSync(artifacts).find((name) => name.startsWith(".part-")) as string;
        writeFileSync(join(artifacts, part, "files/dist/daemon.ts"), "// another\n");
        return 0;
      },
    });
    expect(answer).toEqual({
      kept: false,
      reason: "The build changed while it was being kept.",
    });
    expect(keptIn(dir)).toEqual([]);
  });

  test("stopped before any one of its changes, the next run ends on the build", async () => {
    const dir = harness();
    const digest = await keep(dir);
    let steps = 0;
    overwrite(dir);
    _setBeforeChangeForTest(() => {
      steps += 1;
    });
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    // B's three files go or are replaced, and A's two are written.
    expect(steps).toBeGreaterThanOrEqual(5);
    for (let at = 0; at < steps; at++) {
      overwrite(dir);
      _setBeforeChangeForTest((step) => {
        if (step === at) throw new Error("stopped");
      });
      expect(await materializeBuild(dir, digest)).toMatchObject({ state: "refused" });
      expect([at, digestOf(dir) === digest]).toEqual([at, false]);
      _setBeforeChangeForTest(undefined);
      expect([at, (await materializeBuild(dir, digest)).state]).toEqual([at, "restored"]);
      expect([at, digestOf(dir)]).toEqual([at, digest]);
    }
  });
});

describe("what is no part of a build", () => {
  test("a harness's secrets beside it are never kept, moved or removed, whatever they are called", async () => {
    const dir = harness();
    const words = ["planted", "words", "4711"].join("-");
    // Everywhere but on Linux a setting names a file in any letter case.
    const named = process.platform === "linux" ? "dist/Shared.vars" : "dist/shared.VARS";
    put(dir, ".crewhaus/settings.json", JSON.stringify({ manager: { envFiles: [named] } }));
    const before = digestOf(dir);
    const secrets = [
      "dist/.env",
      "dist/.env.production",
      "dist/nested/.ENV.local",
      "dist/.npmrc",
      "dist/.envrc",
      "dist/Shared.vars",
    ];
    for (const rel of secrets) put(dir, rel, `A=${words}\n`);
    expect(digestOf(dir)).toBe(before);
    const first = await keep(dir);
    overwrite(dir);
    const second = await keep(dir, { ...DIST, entry: "dist/agent.ts" });
    expect(second).not.toBe(first);
    expect(await materializeBuild(dir, first)).toMatchObject({ state: "restored" });
    expect(digestOf(dir)).toBe(first);
    for (const rel of secrets) {
      expect([rel, readFileSync(join(dir, rel), "utf8")]).toEqual([rel, `A=${words}\n`]);
    }
    const kept = JSON.stringify(filesIn(join(dir, ARTIFACTS_DIR)));
    expect(kept).toContain("daemon.ts");
    for (const said of [words, ".env", ".npmrc", "shared.vars"]) {
      expect([said, kept.toLowerCase().includes(said)]).toEqual([said, false]);
    }
  });
});

describe("no setting takes a file of its own, or one a program loads, out of a build", () => {
  const settings = (dir: string, ...envFiles: string[]) =>
    put(dir, ".crewhaus/settings.json", JSON.stringify({ manager: { envFiles } }));
  /** With the files compile wrote on record, as every compile records them. */
  const BUILT: BuildToKeep = { ...DIST, files: ["dist/daemon.ts", "dist/lib/notes.txt"] };

  test("a setting that names one of its files, or a folder that holds one, is refused by name", async () => {
    for (const name of [
      "dist/daemon.ts",
      "./dist/../dist/daemon.ts",
      "dist/lib/notes.txt",
      "dist",
    ]) {
      const dir = harness();
      put(dir, "dist/lib/notes.txt", "compile wrote it\n");
      const digest = await keep(dir, BUILT);
      activateBuildForTest(dir, DIST.entry, { files: BUILT.files as readonly string[] });
      expect([name, verifyActiveBuild(dir).ok]).toEqual([name, true]);
      settings(dir, name);
      put(dir, "dist/daemon.ts", "// another program\n");
      const now = verifyActiveBuild(dir);
      expect([name, now.ok, now.ok ? "" : now.reason]).toEqual([name, false, "unreadable"]);
      expect(now.ok ? "" : now.message).toContain(
        `manager.envFiles in .crewhaus/settings.json names ${name}`,
      );
      const answer = await retainBuild(dir, BUILT);
      expect([name, answer.kept, answer.kept ? "" : answer.reason]).toEqual([
        name,
        false,
        expect.stringContaining(`names ${name}`),
      ] as never);
      expect([name, (await materializeBuild(dir, digest)).state]).toEqual([name, "refused"]);
    }
  });

  test("a file a program loads is part of it; one that may hold secrets too keeps the build from being kept", async () => {
    const dir = harness();
    const active = await keep(dir);
    const plain = ["dist/.env-loader/index.ts", "dist/.env-loader/table.txt"];
    const named = ["toml", "yaml", "yml", "txt", "html", "css", "json5", "md"].map(
      (ending) => `dist/lib/shared.${ending}`,
    );
    settings(dir, "dist/lib/tools.ts", ...named);
    const secret = ["dist/.env.json", "dist/.env.js", "dist/.env.ts", "dist/.env.toml", ...named];
    for (const rel of [...plain, ...secret, "dist/lib/tools.ts"]) {
      put(dir, rel, "one\n");
      const before = digestOf(dir);
      put(dir, rel, "two\n");
      expect([rel, digestOf(dir) === before]).toEqual([rel, false]);
    }
    for (const rel of [...secret, "dist/lib/tools.ts"]) {
      const at = harness();
      settings(at, "dist/lib/tools.ts", ...named);
      if (rel !== "dist/lib/tools.ts") rmSync(join(at, "dist/lib/tools.ts"));
      put(at, rel, "A=planted-words-4711\n");
      expect([rel, await retainBuild(at, DIST)]).toEqual([
        rel,
        { kept: false, reason: expect.stringContaining(`${rel} is named as an environment file`) },
      ] as never);
      const held = JSON.stringify(filesIn(join(at, ARTIFACTS_DIR)));
      expect([rel, held.includes("planted-words")]).toEqual([rel, false]);
    }
    // Told before anything is stopped or moved, as the restore itself tells it.
    const why = expect.stringContaining("can't be kept, so nothing was replaced") as never;
    expect(restorable(dir, active)).toEqual({ state: "refused", message: why });
    expect(await materializeBuild(dir, active)).toEqual({ state: "refused", message: why });
    settings(dir);
    for (const rel of secret) rmSync(join(dir, rel));
    const digest = await keep(dir);
    const kept = verifyKept(dir, digest);
    const paths = kept.state === "kept" ? kept.manifest.kept.map((f) => f.path) : [];
    expect(paths).toEqual(expect.arrayContaining([...plain, "dist/lib/tools.ts"]));
    if (process.platform === "win32") return;
    // A link of such a name is a link like any other: a build that holds one is refused.
    symlinkSync(dir, join(dir, "dist/.env-linked"));
    const linked = await retainBuild(dir, DIST);
    expect(linked.kept ? "" : linked.reason).toContain("holds a link at dist/.env-linked");
    const rows = collectBuildFiles(dir, DIST);
    expect(Array.isArray(rows) && linkEntriesOf(rows)).toEqual(["dist/.env-linked"]);
  });

  test("a file compile wrote is part of it whatever it is called", async () => {
    const dir = harness();
    const files = ["dist/daemon.ts", "dist/.env.example", "dist/.env.json"];
    for (const rel of files) put(dir, rel, "compile wrote it\n");
    const without = digestOf(dir, { ...DIST, files: ["dist/daemon.ts"] });
    const digest = await keep(dir, { ...DIST, files });
    expect(digest).not.toBe(without);
    const kept = verifyKept(dir, digest);
    const paths = kept.state === "kept" ? kept.manifest.kept.map((f) => f.path) : [];
    expect(paths).toEqual(expect.arrayContaining(files));
  });

  test("a build first found in place takes its real shape when it is kept as one", async () => {
    const dir = harness();
    const first = await keep(dir);
    put(dir, "dist/daemon.ts", "// found\n");
    // Putting the first one back keeps what is there, of which nobody knows more.
    expect(await materializeBuild(dir, first)).toMatchObject({ state: "restored" });
    const found = keptIn(dir).map((name) => verifyKept(dir, `sha256:${name}`));
    const shapeOf = (kept: (typeof found)[number]) =>
      kept.state === "kept" ? kept.manifest.shape : kept.state;
    expect(found.map(shapeOf).sort()).toEqual(["channel", "unknown"]);
    put(dir, "dist/daemon.ts", "// found\n");
    const known = await retainBuild(dir, { ...DIST, shape: "managed" });
    if (!known.kept) throw new Error(known.reason);
    expect(shapeOf(verifyKept(dir, known.digest))).toBe("managed");
    expect(keptIn(dir)).toHaveLength(2);
  });

  test("one without the file it starts from is neither kept nor put back", async () => {
    const dir = harness();
    rmSync(join(dir, "dist/daemon.ts"));
    expect(await retainBuild(dir, DIST)).toEqual({
      kept: false,
      reason: "dist/daemon.ts, which it starts from, is not there.",
    });
    put(dir, "dist/daemon.ts", "// A\n");
    const place = placeOf(dir, await keep(dir));
    // A copy whose own manifest never named it, whole in every other way.
    const manifest = JSON.parse(readFileSync(join(place, "manifest.json"), "utf8"));
    manifest.kept = manifest.kept.filter((f: { path: string }) => f.path !== "dist/daemon.ts");
    const rows = [...manifest.kept, ...manifest.outside].map(({ path, sha256 }) => ({
      path,
      sha256,
    }));
    manifest.digest = bundleDigest(rows);
    rmSync(join(place, "files/dist/daemon.ts"));
    writeFileSync(join(place, "manifest.json"), JSON.stringify(manifest));
    renameSync(place, placeOf(dir, manifest.digest));
    expect(verifyKept(dir, manifest.digest)).toMatchObject({
      state: "damaged",
      message: expect.stringContaining("which it starts from, is not in it"),
    } as never);
    expect((await materializeBuild(dir, manifest.digest)).state).toBe("refused");
  });

  test("a bundle whose Bun configuration holds a registry credential is not kept, and says where", async () => {
    const word = ["registry", "word", "4711"].join("-");
    for (const [text, kept] of [
      [`[install.registry]\nurl = "https://r.example.com"\ntoken = "${word}"\n`, false],
      [`install = { registry = { url = "https://r.example.com", password = "${word}" } }\n`, false],
      [`[install.scopes]\nacme = "https://ada:${word}@r.example.com"\n`, false],
      ['[install.registry]\nurl = "https://r.example.com"\ntoken = "$NPM_TOKEN"\n', true],
      ["[install]\nexact = true\n", true],
    ] as const) {
      const dir = harness();
      put(dir, "dist/bunfig.toml", text);
      const answer = await retainBuild(dir, DIST);
      expect([text, answer.kept]).toEqual([text, kept]);
      if (answer.kept) continue;
      expect(answer.reason).toContain("dist/bunfig.toml holds a registry credential");
      expect(JSON.stringify(filesIn(join(dir, ARTIFACTS_DIR)))).not.toContain(word);
    }
  });
});

describe("the lockfile its packages were installed by", () => {
  const PACKAGE = (version: string) =>
    JSON.stringify({ name: "b", dependencies: { "@crewhaus/a": version } });
  /** As `bun install` writes one: a trailing comma and all. */
  const LOCK = (version: string, note = "") =>
    `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": { "name": "b", "dependencies": { "@crewhaus/a": "${version}" } },\n  },\n  "packages": { "note": ["${note}"] },\n}\n`;
  const lockIn = (dir: string) => {
    const at = join(dir, "dist/bun.lock");
    return existsSync(at) ? readFileSync(at, "utf8") : undefined;
  };

  test("is kept beside the build, outside its digest, and put back with it", async () => {
    const dir = harness();
    put(dir, "dist/package.json", PACKAGE("1.0.0"));
    const before = digestOf(dir);
    put(dir, "dist/bun.lock", LOCK("1.0.0", "first"));
    expect(digestOf(dir)).toBe(before);
    const first = await keep(dir);
    expect(readFileSync(join(placeOf(dir, first), "bun.lock"), "utf8")).toBe(
      LOCK("1.0.0", "first"),
    );
    overwrite(dir);
    put(dir, "dist/package.json", PACKAGE("2.0.0"));
    put(dir, "dist/bun.lock", LOCK("2.0.0", "second"));
    await keep(dir, { ...DIST, entry: "dist/agent.ts" });
    expect(await materializeBuild(dir, first)).toMatchObject({ state: "restored" });
    expect(lockIn(dir)).toBe(LOCK("1.0.0", "first"));
    // What is installed there is the other's, whichever versions the two name.
    expect(installOwed(dir, first)).toEqual({ begun: true });
    // An install puts it there itself, should a stop have left none or another.
    for (const text of [undefined, LOCK("2.0.0", "second")]) {
      rmSync(join(dir, "dist/bun.lock"));
      if (text !== undefined) put(dir, "dist/bun.lock", text);
      expect(await beginInstall(dir, first)).toEqual({ frozen: true });
      expect(lockIn(dir)).toBe(LOCK("1.0.0", "first"));
    }
    // Changed where it is kept, the copy is no copy of what ran.
    writeFileSync(join(placeOf(dir, first), "bun.lock"), LOCK("1.0.0", "other"));
    expect(verifyKept(dir, first)).toMatchObject({ state: "damaged" });
  });

  test("is another build's when it names other packages, and is not kept with this one", async () => {
    const dir = harness();
    put(dir, "dist/package.json", PACKAGE("2.0.0"));
    for (const text of [LOCK("1.0.0"), "not a lockfile", "{}"]) {
      put(dir, "dist/daemon.ts", `// ${text.length}\n`);
      put(dir, "dist/bun.lock", text);
      const digest = await keep(dir);
      expect([text, existsSync(join(placeOf(dir, digest), "bun.lock"))]).toEqual([text, false]);
    }
    // A bundle at the harness root has the harness's own lockfile beside it.
    const root = harness();
    put(root, "package.json", PACKAGE("1.0.0"));
    put(root, "bun.lock", LOCK("1.0.0"));
    put(root, "agent.ts", "// root\n");
    const kept = await keep(root, {
      entry: "agent.ts",
      files: ["agent.ts", "package.json"],
      shape: "cli",
      specHash: specRevision(SPEC),
    });
    expect(existsSync(join(placeOf(root, kept), "bun.lock"))).toBe(false);
  });

  test("an install after the build was kept adds it once", async () => {
    const dir = harness();
    put(dir, "dist/package.json", PACKAGE("1.0.0"));
    const digest = await keep(dir);
    await keepLockfile(dir, digest);
    expect(existsSync(join(placeOf(dir, digest), "bun.lock"))).toBe(false);
    put(dir, "dist/bun.lock", LOCK("1.0.0", "installed"));
    await keepLockfile(dir, digest);
    put(dir, "dist/bun.lock", LOCK("1.0.0", "later"));
    await keepLockfile(dir, digest);
    expect(readFileSync(join(placeOf(dir, digest), "bun.lock"), "utf8")).toContain("installed");
    expect(verifyKept(dir, digest).state).toBe("kept");
    await keepLockfile(dir, `sha256:${"0".repeat(64)}`);
  });
});

describe.skipIf(process.platform === "win32")("nothing is written through a link", () => {
  test("in the bundle, in place of it, among the kept builds or on the way to them", async () => {
    for (const plant of [
      (dir: string, out: string) =>
        symlinkSync(join(out, "victim.ts"), join(dir, "dist/lib/tools.ts")),
      (dir: string, out: string) => symlinkSync(out, join(dir, "dist/lib/sub")),
      (dir: string, out: string) => {
        rmSync(join(dir, "dist"), { recursive: true });
        symlinkSync(out, join(dir, "dist"));
      },
      (dir: string, out: string, place: string) => {
        renameSync(place, join(out, "copy"));
        symlinkSync(join(out, "copy"), place);
      },
      (dir: string, out: string) => {
        renameSync(join(dir, ARTIFACTS_DIR), join(out, "artifacts"));
        symlinkSync(join(out, "artifacts"), join(dir, ARTIFACTS_DIR));
      },
      (dir: string, out: string, place: string) => {
        rmSync(join(place, "files/dist/daemon.ts"));
        writeFileSync(join(out, "copy.ts"), "// A\n");
        symlinkSync(join(out, "copy.ts"), join(place, "files/dist/daemon.ts"));
      },
    ]) {
      const dir = harness();
      const digest = await keep(dir);
      const out = temp("outside");
      put(out, "victim.ts", "outside\n");
      put(out, "daemon.ts", "outside\n");
      overwrite(dir);
      mkdirSync(join(dir, "dist/lib"));
      plant(dir, out, placeOf(dir, digest));
      const before = filesIn(out);
      const answer = await materializeBuild(dir, digest);
      expect([String(plant), answer.state]).toEqual([String(plant), "refused"]);
      expect([String(plant), filesIn(out)]).toEqual([String(plant), before]);
      await retainBuild(dir, DIST);
      expect([String(plant), filesIn(out)]).toEqual([String(plant), before]);
    }
  });

  test("a folder replaced by a link after it was looked at", async () => {
    const dir = harness();
    const digest = await keep(dir);
    const out = temp("raced");
    put(out, "deep/b.ts", "outside\n");
    for (const swap of ["dist/extra", "dist/lib"]) {
      overwrite(dir);
      mkdirSync(join(dir, "dist/lib"), { recursive: true });
      _setBeforeChangeForTest(() => {
        rmSync(join(dir, swap), { recursive: true, force: true });
        symlinkSync(out, join(dir, swap));
      });
      expect(await materializeBuild(dir, digest)).toMatchObject({ state: "refused" });
      _setBeforeChangeForTest(undefined);
      expect([swap, filesIn(out)]).toEqual([swap, { "deep/b.ts": "outside\n" }]);
      rmSync(join(dir, swap));
      expect((await materializeBuild(dir, digest)).state).toBe("restored");
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    "a folder it may not write in is refused with why",
    async () => {
      const dir = harness();
      const digest = await keep(dir);
      overwrite(dir);
      chmodSync(join(dir, "dist"), 0o500);
      try {
        expect(await materializeBuild(dir, digest)).toMatchObject({ state: "refused" });
      } finally {
        chmodSync(join(dir, "dist"), 0o700);
      }
      expect((await materializeBuild(dir, digest)).state).toBe("restored");
    },
  );
});

describe("which builds are kept", () => {
  /** Put a build made of one line in `dist/`, and keep it. */
  const build = async (dir: string, line: string): Promise<string> => {
    put(dir, "dist/daemon.ts", `// ${line}\n`);
    return keep(dir);
  };
  const row = (id: string, state: string, digest: string, activatedAt?: string) =>
    `${JSON.stringify({ id, state, artifact: { ...DIST, digest }, ...(activatedAt !== undefined ? { activatedAt } : {}) })}\n`;

  test("the active one, the one before it, every prepared one, and the newest others", async () => {
    const dir = harness();
    const ids = Array.from({ length: 3 }, (_, i) => `dep_01test${String(i).repeat(20)}`);
    const [first, second, prepared] = [
      await build(dir, "first"),
      await build(dir, "second"),
      await build(dir, "prepared"),
    ];
    const at = (minute: number) => `2026-11-01T00:0${minute}:00.000Z`;
    put(
      dir,
      ".crewhaus/run/control/deployments.jsonl",
      [
        row(ids[0] as string, "prepared", first),
        row(ids[0] as string, "active", first, at(1)),
        row(ids[1] as string, "prepared", second),
        row(ids[1] as string, "active", second, at(2)),
        row(ids[0] as string, "superseded", first, at(1)),
        row(ids[2] as string, "prepared", prepared),
      ].join(""),
    );
    const others: string[] = [];
    for (let i = 0; i < 20; i++) others.push(await build(dir, `other ${i}`));
    const kept = new Set(keptIn(dir).map((name) => `sha256:${name}`));
    expect([first, second, prepared].map((d) => kept.has(d))).toEqual([true, true, true]);
    // The one just kept, and the newest others.
    expect(kept.size).toBe(3 + 1 + KEPT_OTHERS);
    expect(kept.has(others.at(-1) as string)).toBe(true);
    expect(kept.has(others[0] as string)).toBe(false);
  }, 20_000);

  test("of the ones that wait, the newest, and any that something was done for", async () => {
    const dir = harness();
    const id = (n: number) => `dep_01test${String(n).padStart(20, "0")}`;
    const rows: string[] = [];
    const waiting: string[] = [];
    const total = KEPT_PREPARED + KEPT_OTHERS + 6;
    const ledger = ".crewhaus/run/control/deployments.jsonl";
    for (let i = 0; i < total; i++) {
      const digest = await build(dir, `waiting ${i}`);
      waiting.push(digest);
      const restores = i === 1 ? { restores: id(999) } : {};
      rows.push(
        `${JSON.stringify({ id: id(i), state: "prepared", artifact: { ...DIST, digest }, ...restores })}\n`,
      );
      put(dir, ledger, rows.join(""));
      if (i === 0) {
        const base = {
          id: `rh_01test${"1".repeat(20)}`,
          deployment: id(0),
          artifactDigest: digest,
          input: { kind: "case", inputDigest: digest },
          effects: { captured: 0, local: 0 },
          asks: 0,
          code: "none",
          cost: { usdMicros: 0, unpriced: false },
          holder: { pid: 1, host: "here", startedAt: "2026-11-01T00:00:00.000Z", head: "cli" },
          startedAt: "2026-11-01T00:00:00.000Z",
        };
        const states = ["running", "completed"].map(
          (state) => `${JSON.stringify({ ...base, state })}\n`,
        );
        put(dir, ".crewhaus/run/control/rehearsals.jsonl", states.join(""));
      }
    }
    await build(dir, "one more");
    const kept = new Set(keptIn(dir).map((name) => `sha256:${name}`));
    // The rehearsed one and the rollback's stay, and the newest; one before those is let go.
    expect([0, 1, total - 1].map((i) => kept.has(waiting[i] as string))).toEqual([
      true,
      true,
      true,
    ]);
    expect(waiting.slice(-KEPT_PREPARED).every((digest) => kept.has(digest))).toBe(true);
    expect(kept.has(waiting[2] as string)).toBe(false);
    expect(kept.size).toBe(2 + KEPT_PREPARED + 1 + KEPT_OTHERS);
  }, 40_000);

  test("one that waits for an environment's approval stays while it is asked for", async () => {
    const dir = harness();
    const id = (n: number) => `dep_01test${String(n).padStart(20, "0")}`;
    const rows: string[] = [];
    const waiting: string[] = [];
    const asked = specRevision("name: asked\n");
    const refused = specRevision("name: refused\n");
    for (const [n, specHash, state] of [
      [1, asked, "pending"],
      [2, refused, "pending"],
      [2, refused, "denied"],
    ] as const) {
      const wrote = append(decisionsLedger(dir), {
        id: `dec_01test${String(n).padStart(20, "0")}`,
        kind: DEPLOY_QUORUM_KIND,
        createdAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        requiredClass: "maintainer",
        subject: { spec: "demo", environment: "prod", version: "1.0.0", specHash },
        state,
      });
      expect(wrote.ok).toBe(true);
    }
    expect(readDeployQuorums(dir)).toMatchObject({ state: "present", rows: [{}, {}] });
    for (let i = 0; i < KEPT_PREPARED + KEPT_OTHERS + 4; i++) {
      const digest = await build(dir, `waiting ${i}`);
      waiting.push(digest);
      const specHash = [asked, refused][i] ?? DIST.specHash;
      const artifact = { ...DIST, digest, specHash };
      rows.push(`${JSON.stringify({ id: id(i), state: "prepared", artifact })}\n`);
      put(dir, ".crewhaus/run/control/deployments.jsonl", rows.join(""));
    }
    const kept = new Set(keptIn(dir).map((name) => `sha256:${name}`));
    expect(waiting.slice(0, 3).map((digest) => kept.has(digest))).toEqual([true, false, false]);
  }, 40_000);

  test("one a rehearsal is running on stays, and goes like any other once it ended", async () => {
    const dir = harness();
    const [rehearsing, rehearsed] = [await build(dir, "running"), await build(dir, "ended")];
    const rehearsal = (n: number, state: string, artifactDigest: string) =>
      `${JSON.stringify({
        id: `rh_01test${String(n).repeat(20)}`,
        state,
        deployment: `dep_01test${"0".repeat(20)}`,
        artifactDigest,
        input: { kind: "case", inputDigest: artifactDigest },
        effects: { captured: 0, local: 0 },
        asks: 0,
        code: "none",
        cost: { usdMicros: 0, unpriced: false },
        holder: { pid: 1, host: "here", startedAt: "2026-11-01T00:00:00.000Z", head: "cli" },
        startedAt: "2026-11-01T00:00:00.000Z",
      })}\n`;
    const rows = [
      rehearsal(1, "running", rehearsing),
      rehearsal(2, "running", rehearsed),
      rehearsal(2, "completed", rehearsed),
    ];
    put(dir, ".crewhaus/run/control/rehearsals.jsonl", rows.join(""));
    for (let i = 0; i < KEPT_OTHERS + 4; i++) await build(dir, `other ${i}`);
    const kept = new Set(keptIn(dir).map((name) => `sha256:${name}`));
    expect([kept.has(rehearsing), kept.has(rehearsed)]).toEqual([true, false]);
  }, 20_000);

  test.each([
    ["the deployments", ".crewhaus/run/control/deployments.jsonl"],
    ["the rehearsals", ".crewhaus/run/control/rehearsals.jsonl"],
  ])(
    "none goes while %s cannot be read",
    async (_what, file) => {
      const dir = harness();
      put(dir, `${file}/not-a-file`, "");
      for (let i = 0; i < KEPT_OTHERS + 4; i++) await build(dir, `build ${i}`);
      expect(keptIn(dir)).toHaveLength(KEPT_OTHERS + 4);
    },
    20_000,
  );

  test("what a stop left half made goes with the next one, and is never a kept build", async () => {
    const dir = harness();
    put(dir, `${ARTIFACTS_DIR}/.part-0123456789ab/files/dist/daemon.ts`, "half");
    const digest = await keep(dir);
    expect(keptIn(dir)).toEqual([digest.slice("sha256:".length)]);
  });

  test("the one before is the newest that ran another build", () => {
    const at = (id: string, digest: string, activatedAt: string, state = "superseded") => ({
      id,
      state,
      activatedAt,
      artifact: { digest, entry: "dist/daemon.ts" },
    });
    const active = at("dep_4", "D", "4", "active");
    const records = [at("dep_1", "A", "1"), at("dep_2", "B", "2"), at("dep_3", "D", "3"), active];
    expect(previousDeployment(records, active)?.id).toBe("dep_2");
    expect(previousDeployment(records.slice(2), active)).toBeUndefined();
    expect(previousDeployment(records, undefined)?.id).toBe("dep_3");
  });
});

describe("a bundle's packages", () => {
  let dir: string;
  beforeEach(() => {
    dir = temp("packages");
    const dependencies = { "@crewhaus/a": "0.9.0", "@crewhaus/b": "^1.0.0" };
    put(dir, "dist/package.json", JSON.stringify({ dependencies }));
  });
  const install = (at: string, name: string, version: string) =>
    put(dir, `${at}node_modules/${name}/package.json`, JSON.stringify({ name, version }));

  test("differ when one is missing or at another version than its pin", () => {
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(true);
    install("dist/", "@crewhaus/a", "0.9.0");
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(true);
    // One that is installed above the bundle is the one it loads.
    install("", "@crewhaus/b", "1.4.0");
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(false);
    install("dist/", "@crewhaus/a", "0.8.3");
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(true);
  });

  test("are owed once an install was begun, for any build, until one succeeds", async () => {
    const dir = harness();
    put(dir, "dist/package.json", '{ "dependencies": { "@crewhaus/a": "1.0.0" } }');
    put(dir, "dist/node_modules/@crewhaus/a/package.json", '{ "version": "1.0.0" }');
    const digest = await keep(dir);
    const other = `sha256:${"1".repeat(64)}`;
    const note = join(dir, ARTIFACTS_DIR, "install-owed.json");
    const needs = (of: string) => needsInstall(dir, of, join(dir, "dist"));
    expect([needs(digest), installOwed(dir, digest)]).toEqual([false, undefined]);
    expect(await beginInstall(dir, digest)).toEqual({ frozen: false });
    expect([needs(digest), needs(other)]).toEqual([true, true]);
    // Another build's install does not settle it, and one put back meanwhile is told of it.
    await installSettled(dir, other);
    expect(needs(other)).toBe(true);
    put(dir, "dist/daemon.ts", "// another\n");
    expect(await materializeBuild(dir, digest)).toMatchObject({ state: "restored" });
    expect(installOwed(dir, digest)).toEqual({ begun: true });
    await installSettled(dir, digest);
    expect([existsSync(note), needs(digest)]).toEqual([false, false]);
    // A note nobody can read is one of an install that was begun, for any build.
    for (const text of ["", "{}", '{"digest":"x"}', "null"]) {
      writeFileSync(note, text);
      expect([text, installOwed(dir, other), needs(digest)]).toEqual([text, { begun: true }, true]);
    }
    // A bundle that names no package needs none, whatever was begun.
    put(dir, "dist/package.json", "{}");
    expect(needs(digest)).toBe(false);
  });

  test("a bundle that names none needs none", () => {
    put(dir, "dist/package.json", '{ "name": "x" }');
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(false);
    rmSync(join(dir, "dist/package.json"));
    expect(runtimePackagesDiffer(join(dir, "dist"))).toBe(false);
  });
});

test("the active build's record names the digest its copy is kept under", async () => {
  const dir = harness();
  const digest = await keep(dir);
  expect(activateBuildForTest(dir, DIST.entry).digest).toBe(digest);
});
