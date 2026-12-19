/**
 * Two ways the CLI makes a harness without a session open first: `crewhaus templates use`
 * writes only a template a trusted publisher signed and never over a spec that is there, and
 * `crewhaus init` leaves a session behind, so what it made is listed and can be undone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SignableManifest,
  generateSigningKeypair,
  signManifest,
} from "@crewhaus/template-registry";

const CLI = join(import.meta.dir, "index.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "templates-init-")));
  dirs.push(dir);
  return dir;
};

function world() {
  const base = tmp();
  const work = join(base, "work");
  mkdirSync(work);
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: base,
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
  };
  const run = async (argv: readonly string[], extra: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, CLI, ...argv], {
      cwd: work,
      env: { ...env, ...extra },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };
  return { base, work, run };
}

const YAML = "name: greeter\ntarget: cli\ntools: [read]\n";

/** A registry folder with one template, signed by `keys` when they are given. */
function registry(
  base: string,
  keys?: { readonly privateKey: string; readonly publicKey: string },
  change: Partial<SignableManifest> = {},
  /** What it was signed as, when that is not the template asked for. */
  signedAs: Partial<SignableManifest> = {},
): string {
  const dir = join(base, "templates");
  mkdirSync(dir, { recursive: true });
  const body: SignableManifest = {
    name: "greeter",
    version: "1.0.0",
    description: "Says hello",
    author: "acme",
    target: "cli",
    yaml: YAML,
    ...(keys !== undefined ? { publicKey: keys.publicKey } : {}),
    ...signedAs,
  };
  const signed = keys === undefined ? {} : { signature: signManifest(body, keys.privateKey) };
  writeFileSync(join(dir, "greeter.json"), JSON.stringify({ ...body, ...change, ...signed }));
  return dir;
}

describe("crewhaus templates use", () => {
  test("a template signed by a trusted publisher is written, and never over a spec", async () => {
    const w = world();
    const keys = generateSigningKeypair();
    const dir = registry(w.base, keys);
    const pem = join(w.base, "publisher.pem");
    // The same key, its lines ended and spaced another way.
    writeFileSync(pem, `${keys.publicKey.trim().replaceAll("\n", "\r\n")}\r\n\r\n`);
    const use = ["templates", "use", "greeter", "--registry", dir, "--trust-anchor", pem];
    const first = await w.run(use);
    expect(first.stderr).toBe("");
    expect(first.stdout).toBe(
      `scaffolded greeter v1.0.0 → ${join(w.work, "greeter", "crewhaus.yaml")}\n`,
    );
    const path = join(w.work, "greeter", "crewhaus.yaml");
    expect(readFileSync(path, "utf8")).toBe(YAML);
    writeFileSync(path, "name: mine\ntarget: cli\n");
    const again = await w.run(use);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(readFileSync(path, "utf8")).toBe("name: mine\ntarget: cli\n");
    expect((await w.run([...use, "--force"])).exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(YAML);
  }, 120_000);

  test("one nobody signed, or whose words changed since, is refused", async () => {
    const w = world();
    const keys = generateSigningKeypair();
    const pem = join(w.base, "publisher.pem");
    writeFileSync(pem, keys.publicKey);
    const path = join(w.work, "greeter", "crewhaus.yaml");
    const use = async (dir: string, ...flags: string[]) =>
      await w.run(["templates", "use", "greeter", "--registry", dir, ...flags]);
    const unsigned = registry(w.base);
    expect((await use(unsigned)).exitCode).toBe(1);
    expect((await use(unsigned, "--trust-anchor", pem)).stderr).toContain("unsigned");
    const changed = registry(w.base, keys, { yaml: `${YAML}# more\n` });
    expect((await use(changed, "--trust-anchor", pem)).exitCode).toBe(1);
    // Taking unsigned ones never takes a bad signature.
    const bad = await use(changed, "--trust-anchor", pem, "--allow-unsigned");
    expect(bad.stderr).toContain("signature");
    expect(existsSync(path)).toBe(false);
    const allowed = await use(registry(w.base), "--allow-unsigned");
    expect(allowed.stdout).toContain("scaffolded greeter v1.0.0 (UNVERIFIED");
    expect(existsSync(path)).toBe(true);
  }, 120_000);
});

describe("crewhaus templates use, against what the registry answers", () => {
  /** Use `greeter` from a registry that first describes it as a spec, then sends `signedAs`. */
  async function used(signedAs: Partial<SignableManifest>, signed: boolean) {
    const w = world();
    const keys = generateSigningKeypair();
    const pem = join(w.base, "publisher.pem");
    writeFileSync(pem, keys.publicKey);
    const dir = registry(w.base, signed ? keys : undefined, {}, signedAs);
    const manifest = readFileSync(join(dir, "greeter.json"), "utf8");
    const described = { ...JSON.parse(manifest), name: "greeter", kind: "spec-template" };
    let asked = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        asked += 1;
        return asked === 1 ? Response.json(described) : new Response(manifest);
      },
    });
    try {
      const out = await w.run([
        "templates",
        "use",
        "greeter",
        "--registry",
        `http://127.0.0.1:${server.port}/registry`,
        "--trust-anchor",
        pem,
        ...(signed ? [] : ["--allow-unsigned"]),
      ]);
      expect(asked).toBe(2);
      expect(existsSync(join(w.work, "greeter"))).toBe(false);
      return out;
    } finally {
      await server.stop(true);
    }
  }

  test.each([true, false])(
    "a manifest of another template writes nothing (signed: %p)",
    async (signed) => {
      const out = await used({ name: "stranger" }, signed);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain(
        "The registry answered stranger for greeter. Nothing was written.",
      );
    },
    60_000,
  );

  test.each([true, false])(
    "a manifest that is an eval asset writes nothing, whatever its listing says (signed: %p)",
    async (signed) => {
      const out = await used({ kind: "grader-template" }, signed);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain('"greeter" is an eval-asset template');
    },
    60_000,
  );
});

describe("crewhaus init", () => {
  test("leaves a session that lists what it made and removes it when told", async () => {
    const w = world();
    const made = await w.run(["init", "notes"]);
    expect([made.exitCode, made.stderr]).toEqual([0, ""]);
    const spec = join(w.work, "notes", "crewhaus.yaml");
    expect(existsSync(spec)).toBe(true);
    const listed = await w.run(["create", "list"]);
    expect(listed.stdout).toContain("(from init)");
    const crs = /\b(crs_[0-9a-z]{26})\b/.exec(listed.stdout)?.[1] as string;
    expect((await w.run(["create", "cleanup", crs])).stdout).toContain(spec);
    expect(existsSync(spec)).toBe(true);
    const gone = await w.run(["create", "cleanup", crs, "--yes", "--confirm-name", "notes"]);
    expect(gone.exitCode).toBe(0);
    expect(existsSync(spec)).toBe(false);
  }, 120_000);

  test("says nothing about it: what it prints is the same with the record turned off", async () => {
    const w = world();
    const on = await w.run(["init", "same"]);
    rmSync(join(w.work, "same"), { recursive: true });
    const off = await w.run(["init", "same"], { CREWHAUS_NO_REGISTRY: "1" });
    expect(off).toEqual(on);
    expect((await w.run(["create", "list", "--json"])).stdout.match(/crs_/g)?.length).toBe(1);
  }, 120_000);

  test("a record that cannot be written warns, and the harness is still made", async () => {
    const w = world();
    writeFileSync(join(w.base, "hangar"), "a file where the folder goes");
    const made = await w.run(["init", "kept"]);
    expect(made.exitCode).toBe(0);
    expect(made.stderr).toContain("this init was not recorded");
    expect(existsSync(join(w.work, "kept", "crewhaus.yaml"))).toBe(true);
  }, 120_000);
});
