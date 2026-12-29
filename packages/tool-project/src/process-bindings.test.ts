/**
 * Whose repositories the tools of a harness act on: the ones their own process was started with,
 * also while the file on disk is the active build's and names other ones.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mintId } from "@crewhaus/control-contract";
import { writeConnectionBindings } from "@crewhaus/control-records";
import {
  _resetWorkspaceBindings,
  bindWorkspaceRepositories,
  readActiveBindings,
} from "@crewhaus/tool-work/workspace";
import {
  type Bench,
  HARNESS,
  OTHER_SPEC_HASH,
  REPO,
  TOKEN_VARIABLE,
  bench,
  bindActiveBuild,
} from "../../tool-work/src/workspace/test-helpers";
import { createProjectTools } from "./index";

const SLOW = 60_000; // real git children and a loopback host
const cwd = process.cwd();
const VARIABLES = [TOKEN_VARIABLE, "ACTIVE_BUILD_VARIABLE"];
let b: Bench;

beforeEach(async () => {
  b = await bench();
  process.chdir(b.dir);
  process.env[TOKEN_VARIABLE] = b.token;
}, SLOW);
afterEach(async () => {
  process.chdir(cwd);
  _resetWorkspaceBindings();
  for (const name of VARIABLES) Reflect.deleteProperty(process.env, name);
  await b.stop();
}, SLOW);

/** The active build's file: another repository, and a variable that holds nothing. */
const activeBuild = () =>
  bindActiveBuild(b.dir, {
    v: 1,
    repositories: [b.binding({ repo: "acme/active" })],
    tokenEnv: "ACTIVE_BUILD_VARIABLE",
  });

/** This process, started with the bench's repository by another build. */
const start = () =>
  bindWorkspaceRepositories({
    repositories: b.bindings.repositories,
    tokenEnv: TOKEN_VARIABLE,
    specHash: OTHER_SPEC_HASH,
  });

test(
  "OutcomesRefresh asks about this process's pull requests, with this process's token",
  async () => {
    const engine = b.engine();
    const wi = await b.item();
    const opened = await engine.open(wi, { actor: HARNESS });
    if (!opened.ok) throw new Error(opened.message);
    b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
    expect(await b.publish(engine, wi)).toMatchObject({ ok: true, pr: 1 });
    await activeBuild();
    const refresh = async () =>
      JSON.parse(String(await createProjectTools().outcomesRefresh.execute({}, {})));
    // A process that declares none reads the active build's.
    expect((await refresh()).problem ?? "").not.toBe("");
    start();
    expect(readActiveBindings(b.dir)?.tokenEnv).toBe("ACTIVE_BUILD_VARIABLE");
    const said = await refresh();
    expect(said).toMatchObject({ checked: 1, counts: { open: 1 } });
    expect(said.problem).toBeUndefined();
  },
  SLOW,
);

test(
  "SourcesRefresh syncs this process's repository, with this process's token",
  async () => {
    // A connection with no credential of its own is read with the build's.
    const wrote = await writeConnectionBindings(
      b.dir,
      {
        set: "app",
        binding: {
          connection: mintId("con"),
          kind: "repository",
          provider: "github",
          scope: "read",
          repo: REPO,
          apiOrigin: b.fake.url,
          boundAt: new Date().toISOString(),
          boundBy: mintId("prn"),
        },
      },
      { expectedRev: 0 },
    );
    if (!wrote.ok) throw new Error(wrote.reason);
    await activeBuild();
    start();
    const said = JSON.parse(
      String(await createProjectTools().sourcesRefresh.execute({}, {})),
    ) as Record<string, unknown>;
    expect(said["bindings"]).toEqual([{ name: "app", sync: "ok" }]);
  },
  SLOW,
);
