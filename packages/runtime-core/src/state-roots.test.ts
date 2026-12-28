/**
 * The runtime-state roots a run hands the floor (`runtimeStateRoots`): the
 * run's record, the files that control the run, the records its gates keep, its
 * environment files and start config, and Hangar's directory and registry file,
 * each spelled absolute, with links followed and workspace-relative.
 *
 * Every case runs against a realpath'd temp working directory and passes an
 * explicit environment, so neither the machine's variables nor its real
 * Hangar root decide an answer. Nothing is created under the home directory:
 * the default Hangar root is only ever spelled.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import { buildTenant } from "@crewhaus/tenancy";
import { protectedRootHolding } from "@crewhaus/tool-safety/fs";
// The store `crewhaus watchme report` writes through; runtime-core does not depend on it.
import { openWatchmeStore } from "../../watchme-store/src/store";
import { CANONICAL_MEMORY_FILES } from "./project-memory";
import {
  MEMORY_FLOOR_TARGETS,
  credentialFileRoots,
  credentialFloorScope,
  declaredEnvFiles,
  relocatingFieldLeftOut,
  runSpecDirScope,
  runSpecFileScope,
  runtimeRecordRoots,
  runtimeStateRoots,
  storeFileRoots,
} from "./state-roots";

const TMP: string[] = [];
afterAll(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  TMP.push(dir);
  return dir;
}

const RECORD = [
  join(".crewhaus", "sessions"),
  join(".crewhaus", "tool-results"),
  join(".crewhaus", "proofs"),
];
const GATE_RECORDS = [
  "approvals",
  "environments.json",
  "graders",
  "judge-calibration.json",
  "evals",
  "datasets",
  "retention.json",
  "audit",
  "graphs",
  "advice",
  "cloud",
  "knowledge.json",
  "proposals",
  join("routing", "freeze.json"),
  join("scope-audit", "baseline.json"),
  join("security-corpus", "corpus.json"),
  join("slo", "intake.json"),
  "watchme",
  "feedback",
  "fewshot",
].map((name) => join(".crewhaus", name));
/** The idempotency store's default directory, always a root. */
const IDEMPOTENCY = [join(".crewhaus", "idempotency")];
const ENV_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
];
const START_CONFIG = ["bunfig.toml", ".npmrc"];
const CONTROL = [
  join(".crewhaus", "run"),
  join(".crewhaus", "rehearsal-work"),
  join(".crewhaus", "settings.json"),
  ...GATE_RECORDS,
  ...ENV_FILES,
  ...START_CONFIG,
];

/** The default Hangar root, and its spelling with links followed as far as it exists. */
const DEFAULT_HOME = join(homedir(), ".crewhaus", "hangar");
function followedOf(path: string): string {
  const rest: string[] = [];
  let head = path;
  for (;;) {
    try {
      return rest.reduceRight((built, name) => join(built, name), realpathSync(head));
    } catch {
      if (dirname(head) === head) return path;
      rest.push(basename(head));
      head = dirname(head);
    }
  }
}
const DEFAULT_REGISTRY = join(homedir(), ".crewhaus", "harnesses.json");
/** The user-level hooks file, a root beside Hangar's. */
const USER_HOOKS = join(homedir(), ".crewhaus", "settings.json");
const DEFAULT_SPELLINGS = [
  ...new Set([
    DEFAULT_HOME,
    followedOf(DEFAULT_HOME),
    DEFAULT_REGISTRY,
    followedOf(DEFAULT_REGISTRY),
    USER_HOOKS,
    followedOf(USER_HOOKS),
  ]),
];

/** Run `body` with `process.env` carrying `vars`, then put every one back as it was. */
function withProcessEnv<T>(vars: Readonly<Record<string, string>>, body: () => T): T {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, vars);
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
}

describe("the run's record", () => {
  test("is spelled as before: each root absolute and workspace-relative, in the same order, first", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    expect(roots.slice(0, 6)).toEqual(RECORD.flatMap((rel) => [join(cwd, rel), rel]));
  });

  test("a root that holds the working directory is still left to the rules", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    for (const sessionRootDir of [cwd, dirname(cwd)]) {
      const roots = runtimeStateRoots(sessionRootDir, undefined, cwd, {});
      expect({ sessionRootDir, kept: roots.includes(sessionRootDir) }).toEqual({
        sessionRootDir,
        kept: false,
      });
      expect(roots).not.toContain(join(cwd, ".crewhaus", "sessions"));
      expect(roots).toContain(join(cwd, ".crewhaus", "tool-results"));
    }
  });
});

describe("the files that control the run", () => {
  test("the run directory and the settings file, absolute and relative, whatever the tenant", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const tenants = tempDir("crewhaus-state-roots-tenants-");
    const tenant = buildTenant("acme", { tenantsRoot: tenants });
    for (const [label, roots] of [
      ["no tenant", runtimeStateRoots(undefined, undefined, cwd, {})],
      ["a tenant", runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {})],
    ] as const) {
      for (const rel of CONTROL) {
        expect({ label, rel, absolute: roots.includes(join(cwd, rel)) }).toEqual({
          label,
          rel,
          absolute: true,
        });
        expect({ label, rel, relative: roots.includes(rel) }).toEqual({
          label,
          rel,
          relative: true,
        });
      }
    }
    // The tenant moves the record out of the workspace, and only the record.
    const scoped = runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {});
    expect(scoped).toContain(tenant.sessionRoot);
    expect(scoped).toContain(tenant.toolResultRoot);
    expect(scoped.filter((root) => RECORD.includes(root))).toEqual([]);
  });

  test("a link an operator made, at `.crewhaus` or at the settings file, adds where it leads", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const elsewhere = tempDir("crewhaus-state-roots-target-");
    symlinkSync(elsewhere, join(cwd, ".crewhaus"));
    const viaDir = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const name of ["run", "settings.json"]) {
      expect(viaDir).toContain(join(elsewhere, name));
      expect(viaDir).toContain(join(cwd, ".crewhaus", name));
      expect(viaDir).toContain(join(".crewhaus", name));
    }

    const cwd2 = tempDir("crewhaus-state-roots-");
    mkdirSync(join(cwd2, ".crewhaus"));
    const shared = join(elsewhere, "shared-settings.json");
    writeFileSync(shared, "{}");
    symlinkSync(shared, join(cwd2, ".crewhaus", "settings.json"));
    expect(runtimeStateRoots(undefined, undefined, cwd2, {})).toContain(shared);
  });
});

describe("the cloud working directory", () => {
  test("a file under .crewhaus/cloud is under a root; .crewhaus/cloudy is not", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const under = (path: string): boolean =>
      roots.some((root) => {
        const rel = relative(root, path);
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      });
    expect(under(join(cwd, ".crewhaus", "cloud", "x", "main.tf"))).toBe(true);
    expect(under(join(cwd, ".crewhaus", "cloudy"))).toBe(false);
  });
});

describe("what a harness's gates read, its environment files and its start config", () => {
  test("a neighbour of an exact file, and a file in a subdirectory, are no roots", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const name of [
      join(".crewhaus", "approvals.jsonl"),
      join(".crewhaus", "environments.json.bak"),
      join(".crewhaus", "retention.json.bak"),
      join(".crewhaus", "graders.yaml"),
      join(".crewhaus", "advice.md"),
      join(".crewhaus", "slo", "intake.json.bak"),
      join(".crewhaus", "slo", "other.json"),
      join(".crewhaus", "slo"),
      ".env.example",
      ".env.sample",
      ".envrc",
      ".environment",
      join("sub", ".env"),
      "bunfig.toml.bak",
      ".npmrc.bak",
    ]) {
      expect({ name, relative: roots.includes(name) }).toEqual({ name, relative: false });
      expect({ name, absolute: roots.includes(join(cwd, name)) }).toEqual({
        name,
        absolute: false,
      });
      expect({ name, held: protectedRootHolding(name, roots, cwd) }).toEqual({
        name,
        held: undefined,
      });
    }
  });

  test("a directory and an exact file each hold what lies under them", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const [path, root] of [
      [join(".crewhaus", "graders", "x", "index.ts"), join(".crewhaus", "graders")],
      [join(".crewhaus", "approvals", "s__prod.json"), join(".crewhaus", "approvals")],
      [join(".env", "x"), ".env"],
    ] as const) {
      const held = protectedRootHolding(path, roots, cwd);
      expect({ path, held: held === root || held === join(cwd, root) }).toEqual({
        path,
        held: true,
      });
    }
  });
});

describe("a managed run's tenants root", () => {
  test("is protected whole when the tenant has buildTenant's shape", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    for (const rel of [join(".crewhaus", "tenants"), join("live", "tenants")]) {
      const tenant = buildTenant("acme", { tenantsRoot: join(cwd, rel) });
      const roots = runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {});
      expect(roots).toContain(join(cwd, rel));
      expect(roots).toContain(rel);
      // The whole root, not only this tenant's part of it.
      expect(protectedRootHolding(join(rel, "other", "sessions", "x"), roots, cwd)).toBeDefined();
      // The roots a tool's own store may lie in stay this tenant's alone.
      expect(runtimeRecordRoots(tenant.sessionRoot, tenant, cwd)).not.toContain(rel);
    }
  });

  test("outside the working directory it is spelled absolute alone", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const tenants = tempDir("crewhaus-state-roots-tenants-");
    const tenant = buildTenant("acme", { tenantsRoot: tenants });
    const roots = runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {});
    expect(roots).toContain(tenants);
    expect(roots.filter((root) => !isAbsolute(root) && root.startsWith(".."))).toEqual([]);
  });

  test("an override moves the session root, and its parent is no tenants root", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const tenants = join(cwd, "live", "tenants");
    for (const sessionRoot of [
      // `.crewhaus` itself would be the parent of the parent of this one.
      join(cwd, ".crewhaus", "acme", "logs"),
      join(cwd, ".crewhaus", "sessions"),
      join(cwd, "acme", "sessions", "deep"),
    ]) {
      const tenant = buildTenant("acme", {
        tenantsRoot: tenants,
        overrides: { acme: { sessionRoot } },
      });
      const roots = runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {});
      expect({ sessionRoot, walled: roots.includes(tenants) }).toEqual({
        sessionRoot,
        walled: false,
      });
      expect({ sessionRoot, walled: roots.includes(".crewhaus") }).toEqual({
        sessionRoot,
        walled: false,
      });
      expect({ sessionRoot, walled: roots.includes(join(cwd, "acme")) }).toEqual({
        sessionRoot,
        walled: false,
      });
    }
  });

  test("one that holds the working directory is left to the rules", () => {
    const tenants = tempDir("crewhaus-state-roots-tenants-");
    const cwd = join(tenants, "acme", "work");
    mkdirSync(cwd, { recursive: true });
    const tenant = buildTenant("acme", { tenantsRoot: tenants });
    expect(runtimeStateRoots(tenant.sessionRoot, tenant, cwd, {})).not.toContain(tenants);
    // The same for an override of the same shape, whose parent's parent is the workspace.
    const here = tempDir("crewhaus-state-roots-");
    const shaped = buildTenant("acme", {
      overrides: { acme: { sessionRoot: join(here, "acme", "sessions") } },
    });
    const roots = runtimeStateRoots(shaped.sessionRoot, shaped, here, {});
    expect(roots).not.toContain(here);
    expect(protectedRootHolding("notes.md", roots, here)).toBeUndefined();
  });

  test("no tenant, no root", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    expect(runtimeStateRoots(undefined, undefined, cwd, {})).not.toContain(
      join(".crewhaus", "tenants"),
    );
  });
});

describe("the approvals file beside session logs", () => {
  const APPROVALS = "approvals.jsonl";

  test("a default run adds nothing, and a session root elsewhere holds it already", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const elsewhere = tempDir("crewhaus-state-roots-sessions-");
    for (const sessionRootDir of [undefined, elsewhere, join(cwd, "logs")]) {
      const roots = runtimeStateRoots(sessionRootDir, undefined, cwd, {});
      expect({ sessionRootDir, named: roots.filter((r) => r.endsWith(APPROVALS)) }).toEqual({
        sessionRootDir,
        named: [],
      });
    }
  });

  test("a session root that holds the working directory keeps its approvals file and approvals.d", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const here = runtimeStateRoots(cwd, undefined, cwd, {});
    expect(here).toContain(join(cwd, APPROVALS));
    expect(here).toContain(APPROVALS);
    expect(here).toContain(join(cwd, "approvals.d"));
    expect(here).toContain("approvals.d");
    expect(here).not.toContain(cwd);
    // A relative setting resolves the same way.
    expect(runtimeStateRoots(".", undefined, cwd, {})).toContain(join(cwd, APPROVALS));
    expect(runtimeStateRoots(".", undefined, cwd, {})).toContain(join(cwd, "approvals.d"));

    const above = runtimeStateRoots(dirname(cwd), undefined, cwd, {});
    expect(above).toContain(join(dirname(cwd), APPROVALS));
    expect(above).toContain(join(dirname(cwd), "approvals.d"));
    expect(above).not.toContain(dirname(cwd));
    expect(above).not.toContain(APPROVALS);
  });
});

describe("the files manager.envFiles declares", () => {
  const withSettings = (body: string): string => {
    const cwd = tempDir("crewhaus-state-roots-");
    mkdirSync(join(cwd, ".crewhaus"));
    writeFileSync(join(cwd, ".crewhaus", "settings.json"), body);
    return cwd;
  };

  test("each is protected, resolved against the working directory, and trimmed", () => {
    const elsewhere = join(tempDir("crewhaus-state-roots-shared-"), "fleet.env");
    const cwd = withSettings(
      JSON.stringify({
        manager: { envFiles: ["config/shared.env", `  ${elsewhere} `, "../sibling.env"] },
      }),
    );
    expect(declaredEnvFiles(cwd)).toEqual([
      join(cwd, "config", "shared.env"),
      elsewhere,
      join(dirname(cwd), "sibling.env"),
    ]);
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    expect(roots).toContain(join(cwd, "config", "shared.env"));
    expect(roots).toContain(join("config", "shared.env"));
    expect(roots).toContain(elsewhere);
    expect(roots).toContain(join(dirname(cwd), "sibling.env"));
  });

  test("a missing or malformed file, and a key or entry of the wrong type, read as nothing", () => {
    expect(declaredEnvFiles(tempDir("crewhaus-state-roots-"))).toEqual([]);
    for (const body of [
      "{not json",
      "null",
      "[]",
      '"text"',
      "{}",
      '{"manager":null}',
      '{"manager":[]}',
      '{"manager":"x"}',
      '{"manager":{}}',
      '{"manager":{"envFiles":"x.env"}}',
      '{"manager":{"envFiles":{"0":"x.env"}}}',
      '{"manager":{"envFiles":[1,null,{},[],"","   "]}}',
    ]) {
      expect({ body, files: declaredEnvFiles(withSettings(body)) }).toEqual({ body, files: [] });
    }
  });

  test("one bad entry leaves the entries around it", () => {
    const cwd = withSettings('{"manager":{"envFiles":["a.env",3,"b.env"]}}');
    expect(declaredEnvFiles(cwd)).toEqual([join(cwd, "a.env"), join(cwd, "b.env")]);
  });

  test("a declared `.` or `..` cannot wall off the working directory", () => {
    const cwd = withSettings('{"manager":{"envFiles":[".","..","kept.env"]}}');
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    expect(roots).not.toContain(cwd);
    expect(roots).not.toContain(dirname(cwd));
    expect(roots).toContain(join(cwd, "kept.env"));
    expect(protectedRootHolding("notes.md", roots, cwd)).toBeUndefined();
  });
});

describe("Hangar's directory", () => {
  test("every root both variables name is protected, and the default always", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const hangar = tempDir("crewhaus-state-roots-hangar-");
    const registry = tempDir("crewhaus-state-roots-registry-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {
      CREWHAUS_HANGAR_ROOT: hangar,
      CREWHAUS_REGISTRY_ROOT: registry,
    });
    for (const root of [
      hangar,
      join(registry, "hangar"),
      join(registry, "harnesses.json"),
      ...DEFAULT_SPELLINGS,
    ]) {
      expect({ root, present: roots.includes(root) }).toEqual({ root, present: true });
    }
  });

  test("a registry root that holds the working directory protects its one file, not the directory", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_REGISTRY_ROOT: cwd });
    expect(roots).toContain(join(cwd, "harnesses.json"));
    expect(roots).toContain("harnesses.json");
    expect(roots).not.toContain(cwd);
  });

  test("a control file behind an operator's link has a workspace-relative name of its own", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    mkdirSync(join(cwd, "data", "crew"), { recursive: true });
    symlinkSync(join("data", "crew"), join(cwd, ".crewhaus"));
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const root of [
      join("data", "crew", "settings.json"),
      join("data", "crew", "run"),
      join(".crewhaus", "settings.json"),
      join(".crewhaus", "run"),
    ]) {
      expect({ root, present: roots.includes(root) }).toEqual({ root, present: true });
    }
  });

  test("a Hangar directory named through a link has the relative name of where it leads", () => {
    const base = tempDir("crewhaus-state-roots-");
    const cwd = join(base, "ws");
    mkdirSync(join(cwd, "a", "h"), { recursive: true });
    symlinkSync(cwd, join(base, "via"));
    const roots = runtimeStateRoots(undefined, undefined, cwd, {
      CREWHAUS_HANGAR_ROOT: join(base, "via", "a", "h"),
    });
    expect(roots).toContain(join("a", "h"));
    expect(roots).toContain(join(base, "via", "a", "h"));
    expect(roots).toContain(join(cwd, "a", "h"));
  });

  test("a followed root outside the working directory has no relative spelling", () => {
    const base = tempDir("crewhaus-state-roots-");
    const cwd = join(base, "ws");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(base, "crew"), { recursive: true });
    symlinkSync(join(base, "crew"), join(cwd, ".crewhaus"));
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    expect(roots).toContain(join(base, "crew", "run"));
    expect(
      roots.filter((root) => !isAbsolute(root) && root.includes("crew") && root.startsWith("..")),
    ).toEqual([]);
  });

  test("a variable pointing elsewhere adds its root and keeps the default", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const hangar = tempDir("crewhaus-state-roots-hangar-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_HANGAR_ROOT: hangar });
    expect(roots).toContain(hangar);
    // The registry's Hangar root is the default one here: no registry root is named.
    for (const root of DEFAULT_SPELLINGS) expect(roots).toContain(root);
  });

  test("with no variables, the default is the only root beside the record and the control files", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const workspace = [...RECORD, ...CONTROL, ...IDEMPOTENCY].flatMap((rel) => [
      join(cwd, rel),
      rel,
    ]);
    expect(roots.filter((root) => !workspace.includes(root))).toEqual(DEFAULT_SPELLINGS);
  });

  test("one inside the working directory is also spelled relative", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {
      CREWHAUS_HANGAR_ROOT: join(cwd, "home"),
    });
    expect(roots).toContain(join(cwd, "home"));
    expect(roots).toContain("home");
  });

  test("one that holds the working directory, or is it, stays protected, absolute alone", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    for (const home of [cwd, dirname(cwd)]) {
      const roots = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_HANGAR_ROOT: home });
      expect({ home, kept: roots.includes(home) }).toEqual({ home, kept: true });
      // No spelling of it relative to the workspace: not "", ".", nor a climb out.
      const back = relative(cwd, home);
      expect(roots.filter((root) => root === back || root === "." || root === "")).toEqual([]);
      expect(roots.filter((root) => !isAbsolute(root) && root.startsWith(".."))).toEqual([]);
    }
  });

  test("the two variables are read from the environment handed in, never from process.env", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const fromProcess = tempDir("crewhaus-state-roots-process-");
    const handedIn = tempDir("crewhaus-state-roots-handed-");
    withProcessEnv(
      {
        CREWHAUS_HANGAR_ROOT: join(fromProcess, "hangar"),
        CREWHAUS_REGISTRY_ROOT: join(fromProcess, "registry"),
      },
      () => {
        const explicit = runtimeStateRoots(undefined, undefined, cwd, {
          CREWHAUS_HANGAR_ROOT: handedIn,
        });
        expect(explicit).toContain(handedIn);
        expect(explicit.filter((root) => root.startsWith(fromProcess))).toEqual([]);
        // Handed nothing, the run's own environment is the one read.
        const ambient = runtimeStateRoots(undefined, undefined, cwd);
        expect(ambient).toContain(join(fromProcess, "hangar"));
        expect(ambient).toContain(join(fromProcess, "registry", "hangar"));
      },
    );
  });
});

describe("runtimeRecordRoots and the store a relocating field names", () => {
  const STORE = { field: "stateDir", kind: "path", default: ".crewhaus/state" };
  const LOG = { field: "dir", kind: "path", default: ".crewhaus/sessions" };

  test("the record's roots are spelled as the state roots spell them, and hold no control file", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const rel of RECORD) {
      expect(record).toContain(rel);
      expect(record).toContain(join(cwd, rel));
    }
    expect(record.filter((root) => !all.includes(root))).toEqual([]);
    for (const rel of CONTROL) expect(record).not.toContain(rel);
  });

  test("a record root that holds the working directory is no record root", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    expect(runtimeRecordRoots(cwd, undefined, cwd)).not.toContain(cwd);
  });

  test("a store in the record is left out, named or at its default, and any other is read", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, {});
    const out = (arg: typeof LOG, input: unknown) =>
      relocatingFieldLeftOut(arg, input, record, all, cwd);
    expect(out(LOG, {})).toBe(true);
    expect(out(LOG, { dir: ".crewhaus/sessions/sub" })).toBe(true);
    expect(out(LOG, { dir: join(cwd, ".crewhaus", "proofs") })).toBe(true);
    expect(out(LOG, { dir: ".crewhaus/run" })).toBe(false);
    expect(out(LOG, { dir: ".crewhaus/sessions/../run" })).toBe(false);
    expect(out(STORE, {})).toBe(false);
    expect(out(STORE, { stateDir: "my/state" })).toBe(false);
    // The record is a log field's own, and no other field's.
    for (const rel of RECORD) expect(out(STORE, { stateDir: rel })).toBe(false);
    expect(out(STORE, { stateDir: ".crewhaus/sessions/sub" })).toBe(false);
    expect(out(LOG, "not an object")).toBe(true);
    expect(out(LOG, { dir: "" })).toBe(false);
    expect(out(LOG, { dir: ["a"] })).toBe(false);
  });

  test("a store with a `..` after a name is left out only where every place it names is the field's own", () => {
    const base = tempDir("crewhaus-state-roots-");
    const cwd = join(base, "ws");
    const hangar = join(base, "hangar");
    mkdirSync(join(cwd, ".crewhaus", "datasets", "a"), { recursive: true });
    mkdirSync(join(hangar, "in"), { recursive: true });
    symlinkSync(join(hangar, "in"), join(cwd, "out"));
    symlinkSync("loop", join(cwd, "loop"));
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_HANGAR_ROOT: hangar });
    const datasets = { field: "dir", kind: "path", default: ".crewhaus/datasets" };
    for (const [arg, dir, out] of [
      [datasets, "out/../.crewhaus/datasets", false],
      [LOG, "out/../.crewhaus/sessions", false],
      [datasets, "loop/../.crewhaus/datasets", false],
      [datasets, "src/../.crewhaus/datasets", true],
      [datasets, ".crewhaus/datasets/a/../b", true],
      [LOG, ".crewhaus/run/../sessions", true],
    ] as const) {
      expect({ dir, out: relocatingFieldLeftOut(arg, { dir }, record, all, cwd) }).toEqual({
        dir,
        out,
      });
    }
  });

  test("a store under a dotted name of macOS's root is in no store", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, {});
    symlinkSync("/.vol/1/2", join(cwd, "logs"));
    // The number of a link: its text is read from where the link is, not from `/.vol/<device>`.
    mkdirSync(join(cwd, "x", "y"), { recursive: true });
    symlinkSync(`../..${cwd}/.crewhaus/sessions`, join(cwd, "x", "y", "link"));
    const { dev, ino } = lstatSync(join(cwd, "x", "y", "link"));
    const own = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { ...own, value: "darwin" });
    try {
      for (const [dir, out] of [
        [join(cwd, ".crewhaus", "sessions"), true],
        [`/.nofollow${cwd}/.crewhaus/sessions`, false],
        [`/.nofollow/..${cwd}/.crewhaus/sessions`, false],
        [`.crewhaus/${"../".repeat(cwd.split("/").length)}.vol/..${cwd}/.crewhaus/sessions`, false],
        ["logs/../.crewhaus/sessions", false],
        [`/.vol/${dev}/${ino}`, false],
      ] as const) {
        expect({ dir, out: relocatingFieldLeftOut(LOG, { dir }, record, all, cwd) }).toEqual({
          dir,
          out,
        });
      }
    } finally {
      Object.defineProperty(process, "platform", own);
    }
  });

  test("a log's field keeps its place when the run has moved the session directory", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const moved = join(cwd, "live", "sessions");
    const record = runtimeRecordRoots(moved, undefined, cwd);
    const all = runtimeStateRoots(moved, undefined, cwd, {});
    expect(relocatingFieldLeftOut(LOG, { dir: "live/sessions" }, record, all, cwd)).toBe(true);
    expect(relocatingFieldLeftOut(STORE, { stateDir: "live/sessions" }, record, all, cwd)).toBe(
      false,
    );
  });

  test("a store in the record that also lies in Hangar's directory is read", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_HANGAR_ROOT: cwd });
    expect(relocatingFieldLeftOut(LOG, {}, record, all, cwd)).toBe(false);
  });

  test("a store the record's name leads out of through a link is read", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    mkdirSync(join(cwd, ".crewhaus", "sessions"), { recursive: true });
    mkdirSync(join(cwd, ".crewhaus", "run"), { recursive: true });
    symlinkSync(join("..", "run"), join(cwd, ".crewhaus", "sessions", "away"));
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, {});
    expect(relocatingFieldLeftOut(LOG, { dir: ".crewhaus/sessions/away" }, record, all, cwd)).toBe(
      false,
    );
  });

  describe("the gate record that is a field's own store", () => {
    const DATASETS = { field: "registryDir", kind: "path", default: ".crewhaus/datasets" };
    const EVALS = { field: "evalsDir", kind: "path", default: ".crewhaus/evals" };
    const roots = (cwd: string, env: Record<string, string> = {}) => ({
      record: runtimeRecordRoots(undefined, undefined, cwd),
      all: runtimeStateRoots(undefined, undefined, cwd, env),
    });

    test("is left out at its default and named, and it stays a root for everything else", () => {
      const cwd = tempDir("crewhaus-state-roots-");
      const { record, all } = roots(cwd);
      const out = (arg: typeof DATASETS, input: unknown) =>
        relocatingFieldLeftOut(arg, input, record, all, cwd);
      expect(all).toContain(join(".crewhaus", "datasets"));
      expect(all).toContain(join(".crewhaus", "evals"));
      expect(out(DATASETS, {})).toBe(true);
      expect(out(DATASETS, { registryDir: ".crewhaus/datasets" })).toBe(true);
      // Its own store is the one gate record: the record's roots are not it.
      for (const rel of RECORD) expect(out(DATASETS, { registryDir: rel })).toBe(false);
      expect(out(DATASETS, { registryDir: ".crewhaus/datasets/sub" })).toBe(true);
      expect(out(DATASETS, { registryDir: join(cwd, ".crewhaus", "datasets") })).toBe(true);
      expect(out(EVALS, {})).toBe(true);
      expect(out(EVALS, { evalsDir: ".crewhaus/evals" })).toBe(true);
      // Anywhere else the field is read as any path is.
      expect(out(DATASETS, { registryDir: "my/reg" })).toBe(false);
      expect(out(DATASETS, { registryDir: ".crewhaus" })).toBe(false);
      for (const dir of [
        ".crewhaus/evals",
        ".crewhaus/approvals",
        ".crewhaus/graders",
        ".crewhaus/run",
        ".crewhaus/settings.json",
        ".env",
        ".crewhaus/datasets/../approvals",
      ]) {
        expect({ dir, out: out(DATASETS, { registryDir: dir }) }).toEqual({ dir, out: false });
      }
      expect(out(EVALS, { evalsDir: ".crewhaus/datasets" })).toBe(false);
    });

    test("no other field's default makes a gate record its store", () => {
      const cwd = tempDir("crewhaus-state-roots-");
      const { record, all } = roots(cwd);
      const out = (arg: typeof STORE, input: unknown) =>
        relocatingFieldLeftOut(arg, input, record, all, cwd);
      expect(out(STORE, { stateDir: ".crewhaus/datasets" })).toBe(false);
      expect(out(STORE, { stateDir: ".crewhaus/evals" })).toBe(false);
      // A default that is a gate record and no tool's store is read too.
      const graders = { field: "dir", kind: "path", default: ".crewhaus/graders" };
      expect(out(graders, {})).toBe(false);
    });

    test("with Hangar's directory holding the working directory, its default is read", () => {
      const cwd = tempDir("crewhaus-state-roots-");
      const { record, all } = roots(cwd, { CREWHAUS_HANGAR_ROOT: cwd });
      expect(relocatingFieldLeftOut(DATASETS, {}, record, all, cwd)).toBe(false);
    });

    test("a link at the store into another root is read, and an operator's link above it is not", () => {
      const cwd = tempDir("crewhaus-state-roots-");
      mkdirSync(join(cwd, ".crewhaus", "run"), { recursive: true });
      symlinkSync("run", join(cwd, ".crewhaus", "datasets"));
      const linked = roots(cwd);
      expect(relocatingFieldLeftOut(DATASETS, {}, linked.record, linked.all, cwd)).toBe(false);

      const parent = tempDir("crewhaus-state-roots-");
      mkdirSync(join(parent, "data", "crew"), { recursive: true });
      symlinkSync(join("data", "crew"), join(parent, ".crewhaus"));
      const above = roots(parent);
      expect(relocatingFieldLeftOut(DATASETS, {}, above.record, above.all, parent)).toBe(true);
      expect(
        relocatingFieldLeftOut(
          DATASETS,
          { registryDir: "data/crew/approvals" },
          above.record,
          above.all,
          parent,
        ),
      ).toBe(false);
    });
  });

  test("a store the tool reads whole, a service, and a nested field", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const record = runtimeRecordRoots(undefined, undefined, cwd);
    const all = runtimeStateRoots(undefined, undefined, cwd, {});
    const whole = { ...LOG, beneath: "all" };
    expect(relocatingFieldLeftOut(whole, { dir: ".crewhaus/run" }, record, all, cwd)).toBe(true);
    const url = { field: "endpoint", kind: "url", default: "https://example.test" };
    expect(relocatingFieldLeftOut(url, {}, record, all, cwd)).toBe(true);
    const nested = { ...LOG, field: "a.b" };
    expect(relocatingFieldLeftOut(nested, {}, record, all, cwd)).toBe(false);
  });
});

describe("what a harness's next start runs", () => {
  const TREES = ["dist", "build", "node_modules"];
  const INPUTS = [
    "crewhaus.yaml",
    "crewhaus.yml",
    "tsconfig.json",
    "jsconfig.json",
    "package.json",
  ];
  const BUNDLE_MANIFEST = JSON.stringify({ name: "crewhaus-compiled-bundle" });
  /** Every name a run in this directory could add, to read each answer against. */
  const NAMED = [...TREES, ...INPUTS, "daemon.ts", "agent.ts", "README.md", "out"];

  /** A new working directory holding `files`, by relative path. */
  function dirWith(files: Readonly<Record<string, string>> = {}): string {
    const cwd = tempDir("crewhaus-state-roots-bundle-");
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, rel)), { recursive: true });
      writeFileSync(join(cwd, rel), body);
    }
    return cwd;
  }
  /** A program in a directory of its own that says nothing about itself, as the CLI is. */
  const ELSEWHERE = join(dirWith({ "agent.ts": "run();\n" }), "agent.ts");
  /** The names of {@link NAMED} the run protects, in that order. */
  function protectedNames(cwd: string, entry: string): string[] {
    const roots = runtimeStateRoots(undefined, undefined, cwd, {}, entry);
    return NAMED.filter((name) => roots.includes(name));
  }

  describe("a spec at the working directory, and the process's entry", () => {
    test("a compiled daemon's entry inside it: the trees and the compiled inputs", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual([...TREES, ...INPUTS]);
    });

    test("each is spelled absolute and relative", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      const roots = runtimeStateRoots(
        undefined,
        undefined,
        cwd,
        {},
        join(cwd, "dist", "daemon.ts"),
      );
      for (const name of [...TREES, ...INPUTS]) {
        expect({ name, absolute: roots.includes(join(cwd, name)) }).toEqual({
          name,
          absolute: true,
        });
        expect({ name, relative: roots.includes(name) }).toEqual({ name, relative: true });
      }
    });

    test("the entry outside it: the trees alone", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n" });
      const elsewhere = dirWith({ "dist/agent.ts": "" });
      expect(protectedNames(cwd, join(elsewhere, "dist", "agent.ts"))).toEqual(TREES);
    });

    test("the spec by its other name counts the same", () => {
      const cwd = dirWith({ "crewhaus.yml": "name: h\ntarget: managed\n", "dist/daemon.ts": "" });
      expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual([...TREES, ...INPUTS]);
    });

    for (const line of [
      "target: channel",
      'target: "channel"',
      "target: 'managed'",
      "target: workflow # a comment",
      "target: my-target",
    ]) {
      test(`the target read from \`${line}\` is a non-interactive one`, () => {
        const cwd = dirWith({ "crewhaus.yaml": `name: h\n${line}\n`, "dist/daemon.ts": "" });
        expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual([...TREES, ...INPUTS]);
      });
    }

    for (const target of ["cli", "browser", '"cli"', "'browser'"]) {
      test(`\`target: ${target}\` with the entry inside: the trees alone`, () => {
        const cwd = dirWith({
          "crewhaus.yaml": `name: h\ntarget: ${target}\n`,
          "dist/agent.ts": "",
          "dist/package.json": BUNDLE_MANIFEST,
        });
        expect(protectedNames(cwd, join(cwd, "dist", "agent.ts"))).toEqual(TREES);
      });
    }

    for (const [label, spec] of [
      ["no target line", "name: h\n"],
      ["a commented target", "name: h\n# target: channel\n"],
      ["a nested target", "name: h\ndeploy:\n  target: channel\n"],
    ] as const) {
      test(`${label}: the trees alone`, () => {
        const cwd = dirWith({ "crewhaus.yaml": spec, "dist/daemon.ts": "" });
        expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual(TREES);
      });
    }

    test("an entry under node_modules (a harness-local CLI): the trees alone", () => {
      const cwd = dirWith({
        "crewhaus.yaml": "name: h\ntarget: channel\n",
        "node_modules/crewhaus/src/index.ts": "",
        "node_modules/crewhaus/src/package.json": BUNDLE_MANIFEST,
      });
      expect(protectedNames(cwd, join(cwd, "node_modules", "crewhaus", "src", "index.ts"))).toEqual(
        TREES,
      );
    });

    test("a compiled binary's virtual entry, and an entry that is gone: the trees alone", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n" });
      expect(protectedNames(cwd, "/$bunfs/root/x")).toEqual(TREES);
      expect(protectedNames(cwd, join(cwd, "dist", "gone.ts"))).toEqual(TREES);
    });

    test("an entry read by where it really lies, through a link either way", () => {
      const elsewhere = dirWith({ "dist/daemon.ts": "" });
      const out = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n" });
      symlinkSync(join(elsewhere, "dist", "daemon.ts"), join(out, "daemon.ts"));
      expect(protectedNames(out, join(out, "daemon.ts"))).toEqual(TREES);
      const inside = dirWith({
        "crewhaus.yaml": "name: h\ntarget: channel\n",
        "dist/daemon.ts": "",
      });
      const link = join(dirWith(), "daemon.ts");
      symlinkSync(join(inside, "dist", "daemon.ts"), link);
      expect(protectedNames(inside, link)).toEqual([...TREES, ...INPUTS]);
    });

    test("a working directory named through a link keeps both its names", () => {
      const real = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      const named = join(dirWith(), "named");
      symlinkSync(real, named);
      const roots = runtimeStateRoots(
        undefined,
        undefined,
        named,
        {},
        join(real, "dist", "daemon.ts"),
      );
      for (const root of [
        "package.json",
        join(named, "package.json"),
        join(real, "package.json"),
      ]) {
        expect({ root, held: roots.includes(root) }).toEqual({ root, held: true });
      }
    });
  });

  describe("no spec at the working directory", () => {
    test("a plain project, whichever the entry: neither the trees nor the inputs", () => {
      const cwd = dirWith({ "dist/daemon.ts": "", "package.json": '{"name":"mine"}' });
      expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual([]);
      expect(protectedNames(dirWith(), ELSEWHERE)).toEqual([]);
    });

    test("a bundle started from inside itself: its code, its manifest, its dependencies and its resolver config", () => {
      const cwd = dirWith({
        "daemon.ts": "",
        "agent.ts": "",
        "package.json": BUNDLE_MANIFEST,
        "README.md": "",
      });
      expect(protectedNames(cwd, join(cwd, "daemon.ts"))).toEqual([
        "node_modules",
        "crewhaus.yaml",
        "crewhaus.yml",
        "tsconfig.json",
        "jsconfig.json",
        "package.json",
        "daemon.ts",
        "agent.ts",
      ]);
    });

    test("every other spelling of a code file's name is held, whether or not it exists yet", () => {
      const cwd = dirWith({ "daemon.ts": "", "agent.ts": "", "package.json": BUNDLE_MANIFEST });
      const roots = runtimeStateRoots(undefined, undefined, cwd, {}, join(cwd, "daemon.ts"));
      const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
      expect(extensions.length).toBeGreaterThan(0);
      for (const stem of ["agent", "daemon"]) {
        for (const name of [
          ...extensions.map((extension) => `${stem}${extension}`),
          ...[...extensions, ".json"].map((extension) => `${stem}.js${extension}`),
        ]) {
          expect({ name, held: roots.includes(name) }).toEqual({ name, held: true });
        }
      }
      for (const name of ["new.ts", "new.js", "agent.md", "agents.js", "agent.json"]) {
        expect({ name, held: roots.includes(name) }).toEqual({ name, held: false });
      }
    });

    test("the lockfile's names are held, whether or not one exists yet", () => {
      const cwd = dirWith({ "daemon.ts": "", "package.json": BUNDLE_MANIFEST });
      const roots = runtimeStateRoots(undefined, undefined, cwd, {}, join(cwd, "daemon.ts"));
      expect(roots).toContain("bun.lock");
      expect(roots).toContain("bun.lockb");
    });

    test("every kind of code file and manifest at the top is held, once, and nothing else", () => {
      const cwd = dirWith({
        "daemon.ts": "",
        "view.tsx": "",
        "a.js": "",
        "b.mjs": "",
        "c.cjs": "",
        "d.jsx": "",
        "e.mts": "",
        "f.cts": "",
        "data.json": "",
        "other.lock": "",
        "package.json": BUNDLE_MANIFEST,
        "tsconfig.json": "{}",
        "GOAL.md": "",
        "notes.md": "",
        "run.sh": "",
        "sub/deep.ts": "",
        "named.json/inside": "",
      });
      symlinkSync(join(cwd, "sub", "deep.ts"), join(cwd, "link.ts"));
      const roots = runtimeStateRoots(undefined, undefined, cwd, {}, join(cwd, "daemon.ts"));
      for (const name of [
        "daemon.ts",
        "view.tsx",
        "a.js",
        "b.mjs",
        "c.cjs",
        "d.jsx",
        "e.mts",
        "f.cts",
        "other.lock",
        "bun.lock",
        "package.json",
        "tsconfig.json",
        "jsconfig.json",
        "node_modules",
      ]) {
        expect({ name, held: roots.includes(name) }).toEqual({ name, held: true });
        expect({ name, times: roots.filter((root) => root === name).length }).toEqual({
          name,
          times: 1,
        });
      }
      for (const name of [
        "data.json",
        "GOAL.md",
        "notes.md",
        "run.sh",
        join("sub", "deep.ts"),
        "named.json",
        "link.ts",
      ]) {
        expect({ name, held: roots.includes(name) }).toEqual({ name, held: false });
      }
    });

    for (const [label, manifest] of [
      ["another name in the manifest", '{"name":"mine"}'],
      ["no name in the manifest", "{}"],
      ["a manifest that does not parse", "{"],
      ["a manifest that is no object", "[]"],
    ] as const) {
      test(`${label}: nothing beyond the working directory's usual roots`, () => {
        const cwd = dirWith({ "daemon.ts": "", "agent.ts": "", "package.json": manifest });
        expect(protectedNames(cwd, join(cwd, "daemon.ts"))).toEqual([]);
      });
    }

    test("no manifest: nothing beyond the working directory's usual roots", () => {
      const cwd = dirWith({ "daemon.ts": "", "agent.ts": "" });
      expect(protectedNames(cwd, join(cwd, "daemon.ts"))).toEqual([]);
    });

    const CONFIG = ["node_modules", "tsconfig.json", "jsconfig.json", "package.json"];
    const SPECS = ["crewhaus.yaml", "crewhaus.yml"];
    const header = (target: string): string =>
      `// GENERATED\n//\n// Source spec: "a (target: cli, b)" (target: ${target}, ir version: 1)\n`;

    test("a daemon's bundle in a directory below: that directory, what is above it, and the spec's names", () => {
      const cwd = dirWith({ "out/daemon.ts": "", "out/package.json": BUNDLE_MANIFEST });
      expect(protectedNames(cwd, join(cwd, "out", "daemon.ts")).sort()).toEqual(
        [...CONFIG, ...SPECS, "out"].sort(),
      );
    });

    for (const target of ["channel", "workflow", "graph", "batch", "pipeline"]) {
      test(`a non-interactive target named by the entry's header (\`${target}\`) counts`, () => {
        const cwd = dirWith({
          "out/agent.ts": header(target),
          "out/package.json": BUNDLE_MANIFEST,
        });
        expect(protectedNames(cwd, join(cwd, "out", "agent.ts")).sort()).toEqual(
          [...CONFIG, ...SPECS, "out"].sort(),
        );
      });
    }

    for (const target of ["cli", "browser"]) {
      test(`an interactive target's bundle below (\`${target}\`): that directory alone`, () => {
        const cwd = dirWith({
          "out/agent.ts": header(target),
          "out/package.json": BUNDLE_MANIFEST,
        });
        expect(protectedNames(cwd, join(cwd, "out", "agent.ts"))).toEqual(["out"]);
      });
    }

    test("an entry with no header goes by its file name", () => {
      const cwd = dirWith({ "out/agent.ts": "", "out/package.json": BUNDLE_MANIFEST });
      expect(protectedNames(cwd, join(cwd, "out", "agent.ts"))).toEqual(["out"]);
    });

    test("a daemon's bundle two directories below holds each directory on the way up", () => {
      const cwd = dirWith({ "a/b/daemon.ts": "", "a/b/package.json": BUNDLE_MANIFEST });
      const roots = runtimeStateRoots(
        undefined,
        undefined,
        cwd,
        {},
        join(cwd, "a", "b", "daemon.ts"),
      );
      expect(roots).toContain(join("a", "b"));
      expect(roots).not.toContain("a");
      for (const name of CONFIG) {
        for (const at of [name, join("a", name)]) {
          expect({ at, held: roots.includes(at) }).toEqual({ at, held: true });
        }
        const inside = join("a", "b", name);
        expect({ inside, named: roots.includes(inside) }).toEqual({ inside, named: false });
      }
    });

    test("with a compiled daemon's spec at the working directory, the directory between is held too", () => {
      const cwd = dirWith({
        "crewhaus.yaml": "name: h\ntarget: channel\n",
        "a/b/agent.ts": "",
        "a/b/package.json": BUNDLE_MANIFEST,
      });
      const roots = runtimeStateRoots(
        undefined,
        undefined,
        cwd,
        {},
        join(cwd, "a", "b", "agent.ts"),
      );
      expect(roots).toContain(join("a", "package.json"));
    });

    test("a manifest under node_modules, or above the entry only, is no bundle's", () => {
      const nested = dirWith({
        "node_modules/x/index.ts": "",
        "node_modules/x/package.json": BUNDLE_MANIFEST,
      });
      expect(protectedNames(nested, join(nested, "node_modules", "x", "index.ts"))).toEqual([]);
      const above = dirWith({ "package.json": BUNDLE_MANIFEST, "src/main.ts": "" });
      expect(protectedNames(above, join(above, "src", "main.ts"))).toEqual([]);
    });
  });

  describe("a bundle written at the spec's own directory", () => {
    const LAYOUT = { "daemon.ts": "", "agent.ts": "", "package.json": BUNDLE_MANIFEST };

    test("a non-interactive target: the code files too", () => {
      const cwd = dirWith({ ...LAYOUT, "crewhaus.yaml": "name: h\ntarget: channel\n" });
      expect(protectedNames(cwd, join(cwd, "daemon.ts"))).toEqual([
        ...TREES,
        ...INPUTS,
        "daemon.ts",
        "agent.ts",
      ]);
    });

    test("a non-interactive target: the other spellings of the code files too", () => {
      const cwd = dirWith({ ...LAYOUT, "crewhaus.yaml": "name: h\ntarget: channel\n" });
      const roots = runtimeStateRoots(undefined, undefined, cwd, {}, join(cwd, "daemon.ts"));
      for (const name of ["agent.js", "agent.tsx", "agent.js.ts", "bun.lock", "bun.lockb"]) {
        expect({ name, held: roots.includes(name) }).toEqual({ name, held: true });
      }
    });

    test("`target: cli`: the trees alone", () => {
      const cwd = dirWith({ ...LAYOUT, "crewhaus.yaml": "name: h\ntarget: cli\n" });
      expect(protectedNames(cwd, join(cwd, "agent.ts"))).toEqual(TREES);
      const roots = runtimeStateRoots(undefined, undefined, cwd, {}, join(cwd, "agent.ts"));
      expect(roots).not.toContain("agent.js");
      expect(roots).not.toContain("bun.lock");
    });
  });

  describe("the running entry says its target and its spec's file name", () => {
    /** An entry as `crewhaus compile` writes it, with the line that carries a spec's name. */
    const entryOf = (target: string, specLine?: string): string =>
      [
        "// GENERATED",
        "//",
        `// Source spec: "a (target: cli, b)" (target: ${target}, ir version: 1)`,
        ...(specLine !== undefined ? [specLine] : []),
        "",
      ].join("\n");
    const carrying = (name: string): string => `// Spec file: ${JSON.stringify(name)}`;
    /** The entry of an eval bridge, which says the shape it measures. */
    const bridgeOf = (shape: string, specLine?: string): string =>
      entryOf("eval", specLine).replace("ir version: 1)", `ir version: 0, measures: ${shape})`);
    const MANIFESTS = {
      "the stamped manifest": BUNDLE_MANIFEST,
      "a person's own manifest": '{"name":"mine"}',
      "no manifest": undefined,
    } as const;
    /** Where the bundle lies, and whether its spec lies at the working directory. */
    const LAYOUTS = {
      "in dist": { dir: "dist", spec: true },
      "in out": { dir: "out", spec: true },
      "two directories below": { dir: join("a", "b"), spec: true },
      "beside its spec": { dir: ".", spec: true },
      "started from inside itself": { dir: ".", spec: false },
    } as const;
    const CONFIG = ["node_modules", "tsconfig.json", "jsconfig.json", "package.json"];
    const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
    const CODE = ["agent", "daemon"].flatMap((stem) => [
      ...EXTENSIONS.map((extension) => `${stem}${extension}`),
      ...[...EXTENSIONS, ".json"].map((extension) => `${stem}.js${extension}`),
    ]);
    const LOCKS = ["bun.lock", "bun.lockb"];

    /** Every root of a run, the working directory written as `<cwd>`, as a sorted set. */
    const rootsOf = (cwd: string, entry: string): string[] =>
      runtimeStateRoots(undefined, undefined, cwd, {}, entry)
        .map((root) => (within(root, cwd) ? join("<cwd>", relative(cwd, root)) : root))
        .sort();
    const within = (root: string, cwd: string): boolean =>
      isAbsolute(root) && !relative(cwd, root).startsWith("..");
    /** The roots every working directory has. */
    const usual = (): string[] => rootsOf(dirWith(), ELSEWHERE);
    /** `names`, absolute and relative, beside the roots every working directory has. */
    const beside = (names: readonly string[]): string[] =>
      [...new Set([...usual(), ...names.flatMap((name) => [name, join("<cwd>", name)])])].sort();

    /** The roots of a bundle in `dir`, with `files` at the working directory. */
    function bundleRoots(
      dir: string,
      entry: string,
      manifest: string | undefined,
      files: Readonly<Record<string, string>> = {},
    ): string[] {
      const cwd = dirWith({
        ...files,
        [join(dir, "daemon.ts")]: entry,
        [join(dir, "agent.ts")]: "",
        ...(manifest !== undefined ? { [join(dir, "package.json")]: manifest } : {}),
      });
      return rootsOf(cwd, join(cwd, dir, "daemon.ts"));
    }

    /** What each layout adds for a channel harness whose spec is `crewhaus.yaml`. */
    const EXPECTED: Readonly<Record<keyof typeof LAYOUTS, readonly string[]>> = {
      "in dist": [...TREES, ...INPUTS],
      "in out": [...TREES, ...INPUTS, "out"],
      "two directories below": [
        ...TREES,
        ...INPUTS,
        join("a", "b"),
        ...CONFIG.map((name) => join("a", name)),
      ],
      "beside its spec": [...TREES, ...INPUTS, ...CODE, ...LOCKS],
      "started from inside itself": ["node_modules", ...INPUTS, ...CODE, ...LOCKS],
    };

    for (const [where, { dir, spec }] of Object.entries(LAYOUTS)) {
      const expected = EXPECTED[where as keyof typeof LAYOUTS];
      const at = (name: string) => (spec ? { [name]: "name: h\ntarget: channel\n" } : {});
      for (const [which, manifest] of Object.entries(MANIFESTS)) {
        test(`a channel bundle ${where}, with ${which}: the same roots, and its spec under its own name`, () => {
          expect(bundleRoots(dir, entryOf("channel"), manifest, at("crewhaus.yaml"))).toEqual(
            beside(expected),
          );
          expect(
            bundleRoots(
              dir,
              entryOf("channel", carrying("agent.yaml")),
              manifest,
              at("agent.yaml"),
            ),
          ).toEqual(beside([...expected, "agent.yaml"]));
          if (!spec) return;
          expect(
            bundleRoots(dir, entryOf("channel", carrying("agent.yaml")), manifest, {
              ...at("agent.yaml"),
              "crewhaus.yaml": "name: other\ntarget: cli\n",
            }),
          ).toEqual(beside([...expected, "agent.yaml"]));
        });
      }
    }

    test("a cli bundle keeps the trees, and leaves its spec and package.json to the rules", () => {
      const cli = "name: h\ntarget: cli\n";
      const named = entryOf("cli", carrying("agent.yaml"));
      for (const manifest of Object.values(MANIFESTS)) {
        expect(bundleRoots("dist", entryOf("cli"), manifest, { "crewhaus.yaml": cli })).toEqual(
          beside(TREES),
        );
        expect(bundleRoots("dist", named, manifest, { "agent.yaml": cli })).toEqual(beside(TREES));
      }
      // The stamped manifest names the directory; a person's own, or none, does not.
      expect(bundleRoots("out", named, BUNDLE_MANIFEST, { "agent.yaml": cli })).toEqual(
        beside([...TREES, "out"]),
      );
      for (const dir of ["out", "."]) {
        for (const manifest of ['{"name":"mine"}', undefined]) {
          expect(bundleRoots(dir, named, manifest, { "agent.yaml": cli })).toEqual(beside(TREES));
          expect(bundleRoots(dir, entryOf("browser"), manifest)).toEqual(usual());
        }
      }
      // Beside its spec, the stamped manifest names the bundle's own files.
      expect(bundleRoots(".", named, BUNDLE_MANIFEST, { "agent.yaml": cli })).toEqual(
        beside([...TREES, ...INPUTS, ...CODE, ...LOCKS]),
      );
    });

    test("beside a channel crewhaus.yaml, a cli bundle's own spec stays the project's file", () => {
      const files = {
        "crewhaus.yaml": "name: h\ntarget: channel\n",
        "agent.yaml": "name: other\ntarget: cli\n",
      };
      const named = entryOf("cli", carrying("agent.yaml"));
      expect(bundleRoots("out", named, BUNDLE_MANIFEST, files)).toEqual(
        beside([...TREES, ...INPUTS, "out"]),
      );
      expect(bundleRoots("out", named, undefined, files)).toEqual(beside([...TREES, ...INPUTS]));
    });

    describe("wherever the entry lies", () => {
      /** Where the entry is written, and where the run starts it from. */
      const PLACES = {
        "dist is a link to a directory outside": (cwd: string, text: string) => {
          const release = dirWith({ "daemon.ts": text });
          symlinkSync(release, join(cwd, "dist"));
          return { entry: join(cwd, "dist", "daemon.ts"), outside: release };
        },
        "the bundle lies outside the working directory": (_cwd: string, text: string) => {
          const release = dirWith({ "daemon.ts": text });
          return { entry: join(release, "daemon.ts"), outside: release };
        },
        "the bundle lies under node_modules": (cwd: string, text: string) => {
          const at = join(cwd, "node_modules", "bundle");
          mkdirSync(at, { recursive: true });
          writeFileSync(join(at, "daemon.ts"), text);
          return { entry: join(at, "daemon.ts"), outside: "<none>" };
        },
      } as const;
      for (const [where, place] of Object.entries(PLACES)) {
        for (const target of ["channel", "cli"]) {
          test(`${where}: a ${target} harness has the roots crewhaus.yaml gives it`, () => {
            const spec = `name: h\ntarget: ${target}\n`;
            const rootsWith = (name: string, line?: string): string[] => {
              const cwd = dirWith({ [name]: spec });
              const { entry, outside } = place(cwd, entryOf(target, line));
              return rootsOf(cwd, entry)
                .map((root) => root.replace(outside, "<outside>"))
                .sort();
            };
            const byDefault = rootsWith("crewhaus.yaml");
            const linked = where.startsWith("dist is a link") ? ["<outside>"] : [];
            expect(byDefault).toEqual([...beside(TREES), ...linked].sort());
            expect(rootsWith("agent.yaml", carrying("agent.yaml"))).toEqual(byDefault);
          });
        }
      }

      test("an entry elsewhere whose spec does not lie here adds nothing", () => {
        const release = dirWith({ "daemon.ts": entryOf("channel", carrying("agent.yaml")) });
        expect(rootsOf(dirWith(), join(release, "daemon.ts"))).toEqual(usual());
      });

      test("a header in the code of a program elsewhere is not its own", () => {
        const text = `run();\n${entryOf("channel", carrying("agent.yaml"))}`;
        const program = join(dirWith({ "tool.ts": text }), "tool.ts");
        expect(rootsOf(dirWith({ "agent.yaml": "" }), program)).toEqual(usual());
      });
    });

    test("an entry that cannot be read holds the trees, as crewhaus.yaml does", () => {
      const at = dirWith({
        "headless.ts": '#!/usr/bin/env bun\n// Source spec: "h" (target\nrun();\n',
        "folder/x": "",
      });
      for (const entry of ["gone.ts", "folder", "headless.ts", join("x\0", "y.ts")]) {
        expect([entry, rootsOf(dirWith(), join(at, entry))]).toEqual([entry, beside(TREES)]);
      }
      // A device is no regular file: nothing is read from it.
      if (sep === "/") expect(rootsOf(dirWith(), "/dev/null")).toEqual(beside(TREES));
    });

    test("an entry no disk holds says nothing: a single-file binary's, and a program given as text", () => {
      for (const entry of [
        "/$bunfs/root/crewhaus",
        "B:\\~BUN\\root\\crewhaus.exe",
        join(dirWith(), "[eval]"),
        join(dirWith(), "[stdin]"),
        "",
      ]) {
        expect([entry, rootsOf(dirWith(), entry)]).toEqual([entry, usual()]);
        const withSpec = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n" });
        expect([entry, rootsOf(withSpec, entry)]).toEqual([entry, beside(TREES)]);
      }
    });

    describe("an eval bridge holds what the harness it measures holds", () => {
      /** The roots, without those a directory among them already holds. */
      const outermost = (roots: readonly string[]): string[] =>
        roots.filter(
          (root) => !roots.some((other) => other !== root && root.startsWith(`${other}${sep}`)),
        );
      const harnessAndBridge = (args: {
        readonly shape: string;
        readonly out: string;
        readonly name: string;
        readonly manifest: string | undefined;
      }): { readonly harness: string[]; readonly bridge: string[] } => {
        const line = args.name === "crewhaus.yaml" ? undefined : carrying(args.name);
        const cwd = dirWith({
          [args.name]: `name: h\ntarget: ${args.shape}\n`,
          [join(args.out, "agent.ts")]: entryOf(args.shape, line),
          [join(args.out, "eval", "agent.ts")]: bridgeOf(args.shape, line),
          ...(args.manifest !== undefined
            ? {
                [join(args.out, "package.json")]: args.manifest,
                [join(args.out, "eval", "package.json")]: args.manifest,
              }
            : {}),
        });
        return {
          harness: outermost(rootsOf(cwd, join(cwd, args.out, "agent.ts"))),
          bridge: outermost(rootsOf(cwd, join(cwd, args.out, "eval", "agent.ts"))),
        };
      };

      for (const shape of ["browser", "workflow", "channel"]) {
        test(`${shape}, in dist and in out, whatever the manifest and the spec's name`, () => {
          for (const out of ["dist", "out"]) {
            for (const manifest of Object.values(MANIFESTS)) {
              for (const name of ["crewhaus.yaml", "agent.yaml"]) {
                const { harness, bridge } = harnessAndBridge({ shape, out, name, manifest });
                expect([out, manifest, name, bridge]).toEqual([out, manifest, name, harness]);
              }
            }
          }
        });
      }

      test("a browser harness's spec and package.json stay the project's, and a workflow's do not", () => {
        const roots = (shape: string): string[] =>
          harnessAndBridge({ shape, out: "dist", name: "crewhaus.yaml", manifest: BUNDLE_MANIFEST })
            .bridge;
        expect(roots("browser")).toEqual(beside(TREES));
        expect(roots("workflow")).toEqual(beside([...TREES, ...INPUTS]));
      });

      test("a header that names no shape counts as non-interactive", () => {
        const cwd = dirWith({
          "crewhaus.yaml": "name: h\ntarget: browser\n",
          "dist/eval/agent.ts": entryOf("eval"),
        });
        const roots = outermost(rootsOf(cwd, join(cwd, "dist", "eval", "agent.ts")));
        expect(roots).toEqual(beside([...TREES, ...INPUTS]));
      });

      test("only an eval header measures a shape", () => {
        const text = entryOf("workflow").replace("ir version: 1)", "ir version: 1, measures: cli)");
        const cwd = dirWith({ "crewhaus.yaml": "", "dist/agent.ts": text });
        expect(rootsOf(cwd, join(cwd, "dist", "agent.ts"))).toEqual(beside([...TREES, ...INPUTS]));
      });
    });

    test.skipIf(sep === "\\")("a backslash is a character of a file's name", () => {
      const name = "a\\b.yaml";
      const cwd = dirWith({
        [name]: "name: h\ntarget: channel\n",
        "dist/agent.ts": entryOf("channel", carrying(name)),
      });
      expect(rootsOf(cwd, join(cwd, "dist", "agent.ts"))).toEqual(
        beside([...TREES, ...INPUTS, name]),
      );
    });

    for (const [label, line] of [
      ["a path above", carrying("../x.yaml")],
      ["a path below", carrying("a/b.yaml")],
      // On Windows, where a backslash separates.
      ...(sep === "\\" ? [["a path with a backslash", carrying("a\\b.yaml")] as const] : []),
      ["the directory itself", carrying(".")],
      ["the directory above", carrying("..")],
      ["a name with a NUL", carrying("a\0b.yaml")],
      ["an empty name", carrying("")],
      ["a number", "// Spec file: 5"],
      ["a list", '// Spec file: ["agent.yaml"]'],
      ["a text that does not parse", '// Spec file: "agent.yaml'],
      ["a line further down", `//\n${carrying("agent.yaml")}`],
    ] as const) {
      test(`${label} is no spec's name`, () => {
        const files = { "agent.yaml": "name: h\ntarget: channel\n", "a/b.yaml": "", "x.yaml": "" };
        // The target still counts: the bundle's directory, and a default spec's names.
        expect(bundleRoots("dist", entryOf("channel", line), undefined, files)).toEqual(
          beside(["dist", "node_modules", ...INPUTS]),
        );
        expect(bundleRoots("dist", entryOf("cli", line), undefined, files)).toEqual(usual());
      });
    }

    test("the entry is read once: one written over later does not change the answer", () => {
      const cwd = dirWith({
        "agent.yaml": "name: h\ntarget: channel\n",
        "dist/daemon.ts": entryOf("channel", carrying("agent.yaml")),
      });
      const entry = join(cwd, "dist", "daemon.ts");
      const first = rootsOf(cwd, entry);
      expect(first).toContain("agent.yaml");
      writeFileSync(entry, entryOf("cli"));
      rmSync(join(cwd, "agent.yaml"));
      expect(rootsOf(cwd, entry)).toEqual(first);
    });
  });

  describe("a run started from a spec file, not compiled", () => {
    const SPEC = "name: h\ntarget: cli\n";
    const CLI = ELSEWHERE;
    const roots = (cwd: string, specFile?: string): string[] =>
      runtimeStateRoots(undefined, undefined, cwd, {}, CLI, {
        ...(specFile !== undefined ? { specFile } : {}),
      });
    const withoutCwd = (cwd: string, list: readonly string[]): string[] =>
      list.map((root) => root.replace(cwd, "<cwd>")).sort();

    test("a spec at the working directory has the roots crewhaus.yaml has, whatever it is called", () => {
      const byDefault = dirWith({ "crewhaus.yaml": SPEC });
      const named = dirWith({ "agent.yaml": SPEC });
      const expected = withoutCwd(byDefault, roots(byDefault));
      for (const name of TREES) expect(expected).toContain(name);
      for (const name of INPUTS) expect(expected).not.toContain(name);
      const absolute = roots(named, join(named, "agent.yaml"));
      expect(withoutCwd(named, absolute)).toEqual(expected);
      expect(roots(named, "agent.yaml")).toEqual(absolute);
      // The run's scope names it when no caller does.
      expect(runSpecFileScope.run(join(named, "agent.yaml"), () => roots(named))).toEqual(absolute);
    });

    test("every copy of this module shares the run's spec, and reads it", async () => {
      const copy = (await import(`./state-roots.ts?${"copy"}`)) as {
        readonly runtimeStateRoots: typeof runtimeStateRoots;
      };
      expect(copy.runtimeStateRoots).not.toBe(runtimeStateRoots);
      const cwd = dirWith({ "agent.yaml": SPEC });
      const specDir = dirWith();
      const from = (compute: typeof runtimeStateRoots): string[] =>
        runSpecDirScope.run(specDir, () =>
          runSpecFileScope.run(join(cwd, "agent.yaml"), () =>
            compute(undefined, undefined, cwd, {}, CLI),
          ),
        );
      expect(from(copy.runtimeStateRoots)).toEqual(from(runtimeStateRoots));
      expect(from(copy.runtimeStateRoots)).toEqual(
        expect.arrayContaining([...TREES, join(specDir, ".crewhaus", "run")]),
      );
    });

    test("a link at the working directory is a spec there, and so is a file named through a link to it", () => {
      const kept = dirWith({ "specs/agent.yaml": SPEC });
      const cwd = dirWith();
      symlinkSync(join(kept, "specs", "agent.yaml"), join(cwd, "agent.yaml"));
      expect(roots(cwd, join(cwd, "agent.yaml"))).toEqual(
        expect.arrayContaining([...TREES, join(cwd, "dist")]),
      );
      const via = join(dirWith(), "via");
      symlinkSync(cwd, via);
      expect(roots(cwd, join(via, "agent.yaml"))).toEqual(expect.arrayContaining(TREES));
      expect(roots(via, join(cwd, "agent.yaml"))).toEqual(expect.arrayContaining(TREES));
    });

    test("a spec in another directory, one that is not there and an empty path add nothing", () => {
      const cwd = dirWith({ "below/agent.yaml": SPEC });
      const plain = roots(cwd);
      expect(plain).not.toContain("dist");
      for (const specFile of [
        join(dirWith({ "agent.yaml": SPEC }), "agent.yaml"),
        join(cwd, "below", "agent.yaml"),
        join(cwd, "gone.yaml"),
        "",
      ]) {
        expect(roots(cwd, specFile)).toEqual(plain);
      }
    });

    test("two specs in one process each get an answer of their own, kept when the file goes", () => {
      const cwd = dirWith({ "agent.yaml": SPEC });
      const away = join(dirWith({ "agent.yaml": SPEC }), "agent.yaml");
      const here = join(cwd, "agent.yaml");
      expect(roots(cwd, away)).not.toContain("dist");
      const first = roots(cwd, here);
      expect(first).toContain("dist");
      rmSync(here);
      expect(roots(cwd, here)).toEqual(first);
      expect(roots(cwd, away)).not.toContain("dist");
      // One that was not there at the first answer keeps that answer too.
      const later = join(cwd, "later.yaml");
      const before = roots(cwd, later);
      writeFileSync(later, SPEC);
      expect(roots(cwd, later)).toEqual(before);
    });
  });

  describe("the answer is kept for the life of the process", () => {
    test("a spec removed after the first answer does not change the next", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      const entry = join(cwd, "dist", "daemon.ts");
      const first = protectedNames(cwd, entry);
      expect(first).toEqual([...TREES, ...INPUTS]);
      rmSync(join(cwd, "crewhaus.yaml"));
      expect(protectedNames(cwd, entry)).toEqual(first);
    });

    test("a spec added after the first answer does not change the next", () => {
      const cwd = dirWith();
      expect(protectedNames(cwd, ELSEWHERE)).toEqual([]);
      writeFileSync(join(cwd, "crewhaus.yaml"), "name: h\ntarget: channel\n");
      expect(protectedNames(cwd, ELSEWHERE)).toEqual([]);
    });

    test("a target changed after the first answer does not change the next", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      const entry = join(cwd, "dist", "daemon.ts");
      expect(protectedNames(cwd, entry)).toEqual([...TREES, ...INPUTS]);
      writeFileSync(join(cwd, "crewhaus.yaml"), "name: h\ntarget: cli\n");
      expect(protectedNames(cwd, entry)).toEqual([...TREES, ...INPUTS]);
    });

    test("a bundle's files are named as they stood at the first answer", () => {
      const cwd = dirWith({ "daemon.ts": "", "package.json": BUNDLE_MANIFEST });
      const entry = join(cwd, "daemon.ts");
      expect(runtimeStateRoots(undefined, undefined, cwd, {}, entry)).toContain("daemon.ts");
      writeFileSync(join(cwd, "added.ts"), "");
      const later = runtimeStateRoots(undefined, undefined, cwd, {}, entry);
      expect(later).toContain("daemon.ts");
      expect(later).not.toContain("added.ts");
    });

    test("another working directory or another entry gets an answer of its own", () => {
      const spec = { "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" };
      const cwd = dirWith(spec);
      const other = dirWith();
      expect(protectedNames(cwd, join(cwd, "dist", "daemon.ts"))).toEqual([...TREES, ...INPUTS]);
      expect(protectedNames(cwd, ELSEWHERE)).toEqual(TREES);
      expect(protectedNames(other, join(cwd, "dist", "daemon.ts"))).toEqual([]);
    });
  });

  describe("the entry a run reads when none is named", () => {
    const bun = Bun as unknown as { main: string };
    const savedMain = bun.main;
    const withMain = <T>(main: string, body: () => T): T => {
      bun.main = main;
      try {
        return body();
      } finally {
        bun.main = savedMain;
      }
    };

    test("is the process's own", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n", "dist/daemon.ts": "" });
      const roots = withMain(join(cwd, "dist", "daemon.ts"), () =>
        runtimeStateRoots(undefined, undefined, cwd, {}),
      );
      expect(roots).toContain("package.json");
    });

    test("this test file, outside the working directory, adds the trees alone", () => {
      const cwd = dirWith({ "crewhaus.yaml": "name: h\ntarget: channel\n" });
      const roots = runtimeStateRoots(undefined, undefined, cwd, {});
      expect(roots).toContain("dist");
      expect(roots).not.toContain("package.json");
    });
  });
});

describe("the credential file roots", () => {
  const NAMES = [
    ".env",
    join(".crewhaus", "secrets"),
    join(".crewhaus", "identity.json"),
    join(".crewhaus", "run", "control-token"),
    join(".crewhaus", "run", "mcp-token"),
    join(".crewhaus", "run", "gateway-jwt-secret"),
    join(".crewhaus", "run", "logs"),
    join(".crewhaus", "run", "control", "keys"),
    join(".crewhaus", "run", "control", "inputs"),
    join(".crewhaus", "run", "control", "runs"),
    join(".crewhaus", "rehearsal-work"),
  ];
  const settle = (cwd: string, envFiles: readonly string[]): void => {
    mkdirSync(join(cwd, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(cwd, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles } }),
    );
  };

  test("are these names, word for word, resolved and workspace-relative", () => {
    const cwd = tempDir("crewhaus-credential-roots-");
    expect(credentialFileRoots(cwd).sort()).toEqual(
      [...NAMES, ...NAMES.map((name) => join(cwd, name))].sort(),
    );
  });

  test("the working directory is the process's by default", () => {
    expect(credentialFileRoots()).toEqual(credentialFileRoots(process.cwd()));
  });

  test("a link an operator made adds where it leads", () => {
    const cwd = tempDir("crewhaus-credential-roots-");
    const elsewhere = tempDir("crewhaus-credential-elsewhere-");
    symlinkSync(elsewhere, join(cwd, ".crewhaus"));
    const roots = credentialFileRoots(cwd);
    expect(roots).toContain(join(cwd, ".crewhaus", "secrets"));
    expect(roots).toContain(join(".crewhaus", "secrets"));
    expect(roots).toContain(join(elsewhere, "secrets"));
    // A protected file behind that link is held under its own name.
    expect(protectedRootHolding(join(elsewhere, "secrets", "x"), roots, cwd)).toBeDefined();
  });

  test("a file manager.envFiles declares joins them, inside the working directory or out", () => {
    const cwd = tempDir("crewhaus-credential-roots-");
    const outside = join(tempDir("crewhaus-credential-elsewhere-"), "fleet.env");
    settle(cwd, ["config/app.conf", outside]);
    const roots = credentialFileRoots(cwd);
    expect(roots).toContain(join(cwd, "config", "app.conf"));
    expect(roots).toContain(join("config", "app.conf"));
    expect(roots).toContain(outside);
    // Outside, it has no relative spelling.
    expect(roots.filter((root) => !isAbsolute(root)).sort()).toEqual(
      [...NAMES, join("config", "app.conf")].sort(),
    );
  });

  test("a declared `.` or `..` is left out, and the entries beside it stay", () => {
    const cwd = tempDir("crewhaus-credential-roots-");
    settle(cwd, [".", "..", "config/app.conf"]);
    const roots = credentialFileRoots(cwd);
    expect(roots).not.toContain(cwd);
    expect(roots).not.toContain(dirname(cwd));
    expect(roots).toContain(join(cwd, "config", "app.conf"));
  });

  test("reading these leaves runtimeStateRoots as it reads", () => {
    const cwd = tempDir("crewhaus-credential-roots-");
    const before = runtimeStateRoots(undefined, undefined, cwd, {});
    credentialFileRoots(cwd);
    expect(runtimeStateRoots(undefined, undefined, cwd, {})).toEqual(before);
  });
});

describe("the knowledge-sync marker and the idempotency store", () => {
  test("names .crewhaus/knowledge.json exactly and .crewhaus/idempotency as a directory", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const knowledge = join(".crewhaus", "knowledge.json");
    expect(roots).toContain(knowledge);
    expect(roots).toContain(join(cwd, knowledge));
    expect(protectedRootHolding(`${knowledge}.bak`, roots, cwd)).toBeUndefined();
    const held = protectedRootHolding(join(".crewhaus", "idempotency", "s", "k.json"), roots, cwd);
    expect([join(".crewhaus", "idempotency"), join(cwd, ".crewhaus", "idempotency")]).toContain(
      held as string,
    );
  });

  test("file:<dir> adds the directory it names; file, file: and file:. add nothing", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const base = runtimeStateRoots(undefined, undefined, cwd, {});
    const custom = runtimeStateRoots(undefined, undefined, cwd, {
      CREWHAUS_IDEMPOTENCY_STORE: "file:custom/idem",
    });
    expect(custom.filter((r) => !base.includes(r)).sort()).toEqual(
      [join("custom", "idem"), join(cwd, "custom", "idem")].sort(),
    );
    // The default stays a root whatever the variable says.
    expect(custom).toContain(join(cwd, ".crewhaus", "idempotency"));
    for (const value of ["file", "file:", "file:.", "memory"]) {
      expect({
        value,
        roots: runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_IDEMPOTENCY_STORE: value }),
      }).toEqual({ value, roots: base });
    }
  });
});

describe("the proposals, the routing freeze marker, the scope-audit baseline and the security corpus", () => {
  test("names the proposals directory, and each of the three files exactly", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const held = (rel: string): string | undefined => protectedRootHolding(rel, roots, cwd);
    expect(held(join(".crewhaus", "proposals", "p-1.json"))).toBeDefined();
    for (const rel of [
      join(".crewhaus", "routing", "freeze.json"),
      join(".crewhaus", "scope-audit", "baseline.json"),
      join(".crewhaus", "security-corpus", "corpus.json"),
    ]) {
      expect({ rel, root: roots.includes(rel) && roots.includes(join(cwd, rel)) }).toEqual({
        rel,
        root: true,
      });
    }
    // Their neighbours are other files.
    for (const rel of [
      join(".crewhaus", "routing", "arms.jsonl"),
      join(".crewhaus", "routing", "freeze.json.bak"),
      join(".crewhaus", "scope-audit", "2026-01-01.json"),
      join(".crewhaus", "security-corpus", "candidate-rules.json"),
      join(".crewhaus", "proposals.md"),
    ]) {
      expect({ rel, held: held(rel) }).toEqual({ rel, held: undefined });
    }
  });
});

describe("storeFileRoots", () => {
  test("spells each store file absolute and workspace-relative", () => {
    const cwd = tempDir("crewhaus-state-roots-");
    const focus = join(cwd, ".crewhaus", "state", "s", "focus.md");
    expect(storeFileRoots([focus], cwd).sort()).toEqual(
      [focus, join(".crewhaus", "state", "s", "focus.md")].sort(),
    );
    expect(storeFileRoots([], cwd)).toEqual([]);
  });
});

describe("project memory and skills on a managed run", () => {
  const managedHarness = (target = "managed"): string => {
    const cwd = tempDir("crewhaus-memory-floor-");
    writeFileSync(join(cwd, "crewhaus.yaml"), `name: h\ntarget: ${target}\n`);
    return cwd;
  };
  const inFloor = <T>(fn: () => T): T => credentialFloorScope.run(true, fn);
  const rootsAt = (cwd: string): string[] => runtimeStateRoots(undefined, undefined, cwd, {});
  const write = (path: string): ToolCallContext => ({
    toolName: "Write",
    input: { path },
    operativeValues: [{ kind: "path", canonical: [path] }],
    readOnly: false,
    destructive: true,
  });
  const allowWrite: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "Write", source: "flag" }],
  };
  const decide = (cwd: string, path: string) =>
    evaluateWithReason(write(join(cwd, path)), "auto", allowWrite, {
      protectedRoots: inFloor(() => rootsAt(cwd)),
    });

  test("the managed target is named", () => {
    expect(MEMORY_FLOOR_TARGETS).toContain("managed");
  });

  test("in the floor's scope: each memory name at the working directory and both skill directories are roots", () => {
    const cwd = managedHarness();
    const roots = inFloor(() => rootsAt(cwd));
    for (const name of CANONICAL_MEMORY_FILES) {
      expect(roots).toContain(join(cwd, name));
      expect(roots).toContain(name);
    }
    expect(roots).toContain(join(cwd, ".crewhaus", "skills"));
    expect(roots).toContain(join(homedir(), ".crewhaus", "skills"));
  });

  test("a write to AGENTS.md or a skill is denied by the floor; the same names elsewhere are not", () => {
    const cwd = managedHarness();
    for (const path of ["AGENTS.md", "LESSONS.md", join(".crewhaus", "skills", "x", "SKILL.md")]) {
      const verdict = decide(cwd, path);
      expect(`${path}:${verdict.decision}`).toBe(`${path}:deny`);
      expect(verdict.reason).toContain("no rule can allow that");
    }
    for (const path of [
      join("docs", "AGENTS.md"),
      "AGENTS.md.bak",
      join("work", "clone", "AGENTS.md"),
    ]) {
      expect(`${path}:${decide(cwd, path).decision}`).toBe(`${path}:allow`);
    }
  });

  test("a harness whose spec cannot be read is held the same way", () => {
    const cwd = tempDir("crewhaus-memory-floor-");
    expect(inFloor(() => rootsAt(cwd))).toContain(join(cwd, "AGENTS.md"));
  });

  test("a cli spec, or a run outside the floor's scope, adds none of them", () => {
    const cli = managedHarness("cli");
    expect(inFloor(() => rootsAt(cli))).not.toContain(join(cli, "AGENTS.md"));
    const managed = managedHarness();
    const outside = rootsAt(managed);
    expect(outside).not.toContain(join(managed, "AGENTS.md"));
    expect(outside).not.toContain(join(managed, ".crewhaus", "skills"));
    expect(decide(cli, "AGENTS.md").decision).toBe("allow");
  });
});

describe("the delegation rules and their application log", () => {
  const write = (path: string): ToolCallContext => ({
    toolName: "Write",
    input: { path },
    operativeValues: [{ kind: "path", canonical: [path] }],
    readOnly: false,
    destructive: true,
  });
  const allowWrite: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "Write", source: "flag" }],
  };

  test("an agent's write to a harness's rules, a log segment, or Home's rules is refused by the floor", () => {
    const cwd = tempDir("crewhaus-delegation-floor-");
    const hangar = join(cwd, "hangar-home");
    mkdirSync(hangar, { recursive: true });
    const roots = runtimeStateRoots(undefined, undefined, cwd, { CREWHAUS_HANGAR_ROOT: hangar });
    const targets = [
      join(cwd, ".crewhaus", "run", "control", "delegations.jsonl"),
      join(cwd, ".crewhaus", "run", "control", "delegation-log", "000001.jsonl"),
      join(hangar, "control", "delegations.jsonl"),
      join(hangar, "control", "delegation-log", "000001.jsonl"),
    ];
    for (const path of targets) {
      const verdict = evaluateWithReason(write(path), "auto", allowWrite, {
        protectedRoots: roots,
      });
      expect(`${relative(cwd, path)}:${verdict.decision}`).toBe(`${relative(cwd, path)}:deny`);
    }
    // A neighbour outside every root is left to the rules.
    const outside = join(cwd, "notes", "delegations.jsonl");
    expect(
      evaluateWithReason(write(outside), "auto", allowWrite, { protectedRoots: roots }).decision,
    ).toBe("allow");
  });
});

describe("watchme's records, the ratings and the few-shot pools", () => {
  const write = (path: string): ToolCallContext => ({
    toolName: "Write",
    input: { path },
    operativeValues: [{ kind: "path", canonical: [path] }],
    readOnly: false,
    destructive: true,
  });
  const allowWrite: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "Write", source: "flag" }],
  };

  test("watchme's directory is a root: an agent's write to its judgments or its specs is refused with the floor's reason", () => {
    const cwd = tempDir("crewhaus-watchme-floor-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const dir = join(".crewhaus", "watchme");
    expect(roots).toContain(dir);
    expect(roots).toContain(join(cwd, dir));
    for (const file of ["judgments.jsonl", join("synthesized", "mimic.yaml"), "notes.md"]) {
      const verdict = evaluateWithReason(write(join(cwd, dir, file)), "auto", allowWrite, {
        protectedRoots: roots,
      });
      expect(`${file}:${verdict.decision}`).toBe(`${file}:deny`);
      expect(verdict.reason).toContain("no rule can allow that");
    }
    // A neighbour outside the root is left to the rules.
    const beside = join(cwd, ".crewhaus", "watchme-notes.md");
    expect(
      evaluateWithReason(write(beside), "auto", allowWrite, { protectedRoots: roots }).decision,
    ).toBe("allow");
  });

  test("each steward workspace's git directory is a root; its worktrees are left to the rules", () => {
    const cwd = tempDir("crewhaus-workspace-floor-");
    expect(
      runtimeStateRoots(undefined, undefined, cwd, {}).some((r) => r.includes("workspaces")),
    ).toBe(false);
    mkdirSync(join(cwd, ".crewhaus", "workspaces", "app"), { recursive: true });
    mkdirSync(join(cwd, ".crewhaus", "workspaces", "docs"), { recursive: true });
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const name of ["app", "docs"]) {
      const repo = join(".crewhaus", "workspaces", name, "repo");
      expect(roots).toContain(repo);
      expect(roots).toContain(join(cwd, repo));
    }
    const repoConfig = join(cwd, ".crewhaus", "workspaces", "app", "repo", "config");
    const denied = evaluateWithReason(write(repoConfig), "auto", allowWrite, {
      protectedRoots: roots,
    });
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("no rule can allow that");
    const source = join(cwd, ".crewhaus", "workspaces", "app", "wt", "01jabcdefg", "src", "a.ts");
    expect(
      evaluateWithReason(write(source), "auto", allowWrite, { protectedRoots: roots }).decision,
    ).toBe("allow");
  });

  test("the store `crewhaus watchme report` writes through still appends its judgments under a run", () => {
    const cwd = tempDir("crewhaus-watchme-writer-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    const store = openWatchmeStore(join(cwd, ".crewhaus"));
    store.appendJudgment({
      sessionId: "sess_00000000000000aa",
      turnNumber: 1,
      score: 0.8,
      rationale: "close to what the person did",
      at: new Date(0).toISOString(),
    } as never);
    const file = join(cwd, ".crewhaus", "watchme", "judgments.jsonl");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("sess_00000000000000aa");
    // The same file, written by a tool call, is the floor's to refuse.
    expect(
      evaluateWithReason(write(file), "auto", allowWrite, { protectedRoots: roots }).decision,
    ).toBe("deny");
  });

  test("the recorded ratings and the few-shot pools are roots, and an agent's write there is refused", () => {
    const cwd = tempDir("crewhaus-feedback-floor-");
    const roots = runtimeStateRoots(undefined, undefined, cwd, {});
    for (const [dir, file] of [
      [join(".crewhaus", "feedback"), "ui.jsonl"],
      [join(".crewhaus", "fewshot"), "bot.jsonl"],
    ] as const) {
      expect(roots).toContain(dir);
      expect(roots).toContain(join(cwd, dir));
      const verdict = evaluateWithReason(write(join(cwd, dir, file)), "auto", allowWrite, {
        protectedRoots: roots,
      });
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain("no rule can allow that");
    }
  });
});

describe("the copies a harness's rehearsals run in", () => {
  const COPY = join(".crewhaus", "rehearsal-work", "rh_1");
  const ALLOWS: RuleSet = {
    ...emptyRuleSet,
    yaml: [{ type: "alwaysAllow", pattern: "*", source: "yaml" }],
  };
  const answer = (cwd: string, toolName: string, path: string, daemon: boolean) => {
    const readOnly = toolName === "Read";
    const value = { kind: "path", canonical: [path, join(cwd, path)] } as const;
    const ctx = {
      toolName,
      input: { path },
      operativeValues: [value],
      floorValues: [value],
      readOnly,
      destructive: !readOnly,
    } as ToolCallContext;
    return evaluateWithReason(ctx, "auto", ALLOWS, {
      protectedRoots: runtimeStateRoots(undefined, undefined, cwd, {}),
      ...(daemon ? { credentialRoots: credentialFileRoots(cwd) } : {}),
    }).decision;
  };

  test("are written by none of its runs, and read by none that answers other people", () => {
    const cwd = tempDir("crewhaus-rehearsal-copy-");
    for (const rel of [
      "crewhaus.yaml",
      join(".crewhaus", "settings.json"),
      join(".crewhaus", "run", "rehearsal-outcome.json"),
      "notes.md",
    ]) {
      expect([rel, answer(cwd, "Write", join(COPY, rel), false)]).toEqual([rel, "deny"]);
      expect([rel, answer(cwd, "Read", join(COPY, rel), true)]).toEqual([rel, "deny"]);
    }
    const lease = join(".crewhaus", "run", "control", "keys", "codehost", "app.json");
    expect(answer(cwd, "Read", join(COPY, lease), true)).toBe("deny");
    // The harness's own files beside them are its rules' to decide.
    expect(answer(cwd, "Write", "notes.md", false)).toBe("allow");
    expect(answer(cwd, "Read", "notes.md", true)).toBe("allow");
  });

  test("are written by no run of its spec started elsewhere, and hold back nothing of their own run", () => {
    const live = tempDir("crewhaus-rehearsal-live-");
    const elsewhere = tempDir("crewhaus-rehearsal-elsewhere-");
    const more = { specDir: live };
    const from = (cwd: string) => runtimeStateRoots(undefined, undefined, cwd, {}, undefined, more);
    expect(from(elsewhere)).toContain(join(live, ".crewhaus", "rehearsal-work"));
    const own = join(live, COPY);
    mkdirSync(own, { recursive: true });
    expect(protectedRootHolding(join(own, "notes.md"), from(own), own)).toBeUndefined();
  });
});
