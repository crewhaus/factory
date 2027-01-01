/**
 * The job vocabulary — the boundary where a request turns into a command
 * line, and so the one place a mistake becomes an injection.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  AGENT_TOOL_ENV,
  BUILD_JOB_KIND,
  EXPORT_JOB_KIND,
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_DECIDER_ENV,
  HOME_JOB_ENV,
  HOME_JOB_OWNER_ENV,
  INSTALL_JOB_KIND,
  JOB_KINDS,
  JobArgumentError,
  LEASE_REF_ENV,
  MODEL_KEY_VARIABLES,
  PEOPLE_KEY_ENV,
  QUALITY_CHANGE_JOB_KIND,
  REHEARSE_JOB_KIND,
  REMOTE_SERVER_ENV,
  RESERVED_ENV_NAMES,
  RUNS_RESUME_JOB_KIND,
  WORKSPACE_JOB_KINDS,
  buildJobArgv,
  exportHarnessArgv,
  homeJobEnv,
  homeSpawnEnv,
  installJobArgv,
  isJobKind,
  isReservedEnvName,
  jobArgv,
  qualityChangeArgv,
  rehearseJobArgv,
  runsResumeArgv,
  workspaceJobArgv,
  workspaceJobEnv,
} from "./job-kinds";
import { INTAKE_PAUSE_IGNORED_ENV } from "./supervisor";

describe("job kinds", () => {
  test("the four kinds, and nothing else, are jobs", () => {
    expect([...JOB_KINDS]).toEqual(["doctor", "compile", "eval", "dream-run"]);
    for (const kind of JOB_KINDS) expect(isJobKind(kind)).toBe(true);
    for (const other of ["run", "optimize", "Doctor", "", "eval "]) {
      expect(`${other}:${isJobKind(other)}`).toBe(`${other}:false`);
    }
  });
});

describe("jobArgv", () => {
  test("each kind maps to a fixed command line", () => {
    expect(jobArgv("doctor")).toEqual(["doctor"]);
    expect(jobArgv("compile")).toEqual(["compile", "crewhaus.yaml", "-o", "dist"]);
    expect(jobArgv("dream-run")).toEqual(["dream", "run", "crewhaus.yaml"]);
    expect(jobArgv("eval")).toEqual(["eval", "crewhaus.yaml"]);
  });

  test("eval carries a dataset and a graders file, shape-checked, in that order", () => {
    expect(jobArgv("eval", { dataset: "smoke", graders: "graders.yaml" })).toEqual([
      "eval",
      "crewhaus.yaml",
      "--dataset",
      "smoke",
      "--graders",
      "graders.yaml",
    ]);
    // A harness-relative path of plain segments is fine.
    expect(jobArgv("eval", { dataset: "datasets/smoke@2.jsonl" })).toEqual([
      "eval",
      "crewhaus.yaml",
      "--dataset",
      "datasets/smoke@2.jsonl",
    ]);
  });

  test("options mean nothing to the kinds that take none", () => {
    expect(jobArgv("doctor", { dataset: "../x", graders: "-x" })).toEqual(["doctor"]);
  });

  test("an argument can never become a parent path, a flag or an absolute path", () => {
    for (const bad of [
      "../x",
      "a/../../x",
      "-x",
      "--write-back",
      "/etc/passwd",
      "a b",
      "a;b",
      "",
    ]) {
      for (const field of ["dataset", "graders"] as const) {
        let caught: unknown;
        try {
          jobArgv("eval", { [field]: bad });
        } catch (err) {
          caught = err;
        }
        expect(`${field}=${bad}:${caught instanceof JobArgumentError}`).toBe(
          `${field}=${bad}:true`,
        );
        // The refusal says which field, and quotes what it refused.
        expect((caught as Error).message).toContain(`job eval: "${field}"`);
        expect((caught as Error).message).toContain(JSON.stringify(bad));
      }
    }
  });
});

describe("the harness export job", () => {
  test("runs `state backup --out` for an absolute path, and is not a kind the job route takes", () => {
    const out = join(tmpdir(), "exports", "hrn_0123456789abcdef", "01J.tar.gz");
    expect(exportHarnessArgv(out)).toEqual(["state", "backup", "--out", out]);
    expect(isJobKind(EXPORT_JOB_KIND)).toBe(false);
    expect((JOB_KINDS as readonly string[]).includes(EXPORT_JOB_KIND)).toBe(false);
  });

  test("refuses a relative path, an empty one, and one with a control character", () => {
    for (const bad of ["", "exports/x.tar.gz", "--out", `${join(tmpdir(), "x")}\n--force`]) {
      expect(() => exportHarnessArgv(bad)).toThrow(JobArgumentError);
    }
    expect(() => exportHarnessArgv(`${join(tmpdir(), "x")}\u001b[201~`)).toThrow("control");
  });
});

describe("the job that settles a graph run's pause", () => {
  const GRUN = "grun_0123456789abcdef";
  const CKPT = "ckpt_0123456789abcdef";

  test("runs `runs resume` with a graph run id, the pause decided and one of two words, and is not a kind the job route takes", () => {
    expect(runsResumeArgv(GRUN, CKPT, "approve")).toEqual([
      "runs",
      "resume",
      GRUN,
      "--checkpoint",
      CKPT,
      "--decision",
      "approve",
    ]);
    expect(runsResumeArgv(GRUN, CKPT, "reject").at(-1)).toBe("reject");
    expect(isJobKind(RUNS_RESUME_JOB_KIND)).toBe(false);
    expect((JOB_KINDS as readonly string[]).includes(RUNS_RESUME_JOB_KIND)).toBe(false);
    expect([...JOB_KINDS]).toEqual(["doctor", "compile", "eval", "dream-run"]);
  });

  test("refuses any other decision and any other run id", () => {
    for (const decision of ["", "Approve", "approve ", "ship it", "--force", "approve\n"]) {
      expect(() => runsResumeArgv(GRUN, CKPT, decision)).toThrow(JobArgumentError);
      expect(() => runsResumeArgv(GRUN, CKPT, decision)).toThrow("approve or reject");
    }
    for (const grun of ["", "grun_x", "run_0123456789abcdef", `${GRUN};id`, "--decision"]) {
      expect(() => runsResumeArgv(grun, CKPT, "approve")).toThrow(JobArgumentError);
      expect(() => runsResumeArgv(grun, CKPT, "approve")).toThrow("graph run id");
    }
    for (const ckpt of ["", "ckpt_x", GRUN, `${CKPT};id`, "--decision", "ckpt_0123456789ABCDEF"]) {
      expect(() => runsResumeArgv(GRUN, ckpt, "approve")).toThrow(JobArgumentError);
      expect(() => runsResumeArgv(GRUN, ckpt, "approve")).toThrow("checkpoint id");
    }
  });
});

describe("the quality change job", () => {
  const CHG = "chg_01m76e6f05hp514w9j4v3qymka";
  const REV = `sha256:${"ab".repeat(32)}`;

  test("each verb's argv is pinned", () => {
    expect(qualityChangeArgv({ verb: "check", chg: CHG })).toEqual([
      "changes",
      "check",
      CHG,
      "--yes",
    ]);
    expect(qualityChangeArgv({ verb: "check", chg: CHG, live: true })).toEqual([
      "changes",
      "check",
      CHG,
      "--live",
      "--yes",
    ]);
    expect(qualityChangeArgv({ verb: "adopt", chg: CHG, expect: REV })).toEqual([
      "changes",
      "adopt",
      CHG,
      "--expect",
      REV,
    ]);
    expect(
      qualityChangeArgv({ verb: "adopt", chg: CHG, expect: REV, withoutHoldout: true }),
    ).toEqual(["changes", "adopt", CHG, "--expect", REV, "--without-holdout"]);
    expect(qualityChangeArgv({ verb: "rollback", chg: CHG, expect: REV })).toEqual([
      "changes",
      "rollback",
      CHG,
      "--expect",
      REV,
    ]);
    expect(isJobKind(QUALITY_CHANGE_JOB_KIND)).toBe(false);
  });

  test("a build always stages, and starts it once only when that was asked", () => {
    expect(buildJobArgv()).toEqual(["compile", "crewhaus.yaml", "--stage"]);
    expect(buildJobArgv({ check: true })).toEqual([
      "compile",
      "crewhaus.yaml",
      "--stage",
      "--check",
    ]);
    expect(installJobArgv()).toEqual(["deploy", "_install"]);
    for (const kind of [BUILD_JOB_KIND, REHEARSE_JOB_KIND, INSTALL_JOB_KIND]) {
      expect(`${kind}:${isJobKind(kind)}`).toBe(`${kind}:false`);
    }
  });

  test("a rehearsal names a build, and a case by its id or a typed job by its command", () => {
    const [deployment, cmd] = [mintId("dep"), mintId("cmd")];
    const run = ["rehearse", "run", "--deployment", deployment];
    expect(rehearseJobArgv({ deployment })).toEqual(run);
    expect(rehearseJobArgv({ deployment, code: "none" })).toEqual(run);
    expect(
      rehearseJobArgv({ deployment, case: "rehearsal_01", code: "sandbox", jobsPerWeek: 12 }),
    ).toEqual([
      ...run,
      "--case",
      "rehearsal_01",
      "--allow-code",
      "sandbox",
      "--jobs-per-week",
      "12",
    ]);
    expect(rehearseJobArgv({ deployment, inputOf: cmd, code: "host" })).toEqual([
      ...run,
      "--input-file",
      `.crewhaus/run/rehearsal-inputs/${cmd}.txt`,
      "--allow-code",
      "host",
    ]);
  });

  test("a rehearsal takes no other word: not a flag, a path, a job's text or a number that is none", () => {
    const deployment = mintId("dep");
    for (const bad of [
      { deployment: "previous" },
      { deployment: `${deployment} --json` },
      { deployment, case: "--allow-code" },
      { deployment, case: "../dataset" },
      { deployment, case: "a\nb" },
      { deployment, inputOf: "/etc/passwd" },
      { deployment, inputOf: "Tidy my notes" },
      { deployment, case: "a", inputOf: mintId("cmd") },
      { deployment, code: "all" as "host" },
      { deployment, jobsPerWeek: 0 },
      { deployment, jobsPerWeek: 1.5 },
      { deployment, jobsPerWeek: "5" as unknown as number },
    ]) {
      expect(() => rehearseJobArgv(bad)).toThrow(JobArgumentError);
    }
  });

  test("the key a rehearsal never gets is the one people's records are sealed with", async () => {
    const { HARNESS_KEY_ENV } = await import("../../people/src/vault/harness-key");
    expect(PEOPLE_KEY_ENV).toBe(HARNESS_KEY_ENV);
  });

  test("a change id or a revision that is not one is refused", () => {
    for (const chg of ["", "--live", "../chg", "chg_x", `${CHG}\n`, `${CHG};id`, "/tmp/chg"]) {
      expect(() => qualityChangeArgv({ verb: "check", chg })).toThrow(JobArgumentError);
      expect(() => qualityChangeArgv({ verb: "check", chg })).toThrow("change id");
    }
    for (const expect_ of ["", "--force", "sha256:xyz", `${REV}\u0000`, "/etc/passwd"]) {
      expect(() => qualityChangeArgv({ verb: "adopt", chg: CHG, expect: expect_ })).toThrow(
        "revision",
      );
    }
    const verb = "decline" as unknown as "check";
    expect(() => qualityChangeArgv({ verb, chg: CHG })).toThrow("check, adopt or rollback");
  });
});

describe("the names CrewHaus sets for the commands it starts", () => {
  test("exactly these names, each the constant its owner reads", () => {
    expect([...RESERVED_ENV_NAMES].sort()).toEqual([
      "CREWHAUS_AGENT_TOOL",
      "CREWHAUS_HOME_JOB",
      "CREWHAUS_HOME_JOB_COMMAND",
      "CREWHAUS_HOME_JOB_DECIDER",
      "CREWHAUS_HOME_JOB_OWNER",
      "CREWHAUS_INTAKE_PAUSE_IGNORED",
      "CREWHAUS_LEASE_REF",
      "CREWHAUS_SERVER",
    ]);
    for (const name of [
      HOME_JOB_ENV,
      HOME_JOB_OWNER_ENV,
      HOME_JOB_DECIDER_ENV,
      HOME_JOB_COMMAND_ENV,
      AGENT_TOOL_ENV,
      LEASE_REF_ENV,
      INTAKE_PAUSE_IGNORED_ENV,
      REMOTE_SERVER_ENV,
    ]) {
      expect(RESERVED_ENV_NAMES.has(name)).toBe(true);
    }
  });

  test("a spawn matches every spelling on Windows and the written one elsewhere", () => {
    expect(isReservedEnvName("CREWHAUS_HOME_JOB_OWNER", "linux")).toBe(true);
    expect(isReservedEnvName("crewhaus_home_job_owner", "linux")).toBe(false);
    expect(isReservedEnvName("Crewhaus_Home_Job_Owner", "win32")).toBe(true);
    expect(isReservedEnvName("CREWHAUS_HOME_JOBS", "win32")).toBe(false);
  });

  test("a job is told by Home whether it acts for the owner, at which class, and which lease it holds, every name present", () => {
    const shapes: ReadonlyArray<
      readonly [
        { needs?: readonly string[]; decider?: string },
        string | undefined,
        string,
        string,
        string,
      ]
    > = [
      [{}, undefined, "", "", ""],
      [{ needs: ["h.eval.run"] }, "ref-1", "", "", "ref-1"],
      [{ needs: ["h.spec.edit.security"] }, "ref-2", "1", "", "ref-2"],
      [{ needs: ["h.spec.edit.security"] }, undefined, "1", "", ""],
      [{ decider: "maintainer" }, "ref-3", "", "maintainer", "ref-3"],
      [{ decider: "owner" }, undefined, "", "owner", ""],
      // Only the two classes are ever told: anything else is no class.
      [{ decider: "operator" }, undefined, "", "", ""],
    ];
    for (const [job, lease, owner, decider, ref] of shapes) {
      const env = homeJobEnv(job, lease);
      expect(Object.keys(env).sort()).toEqual(
        [
          HOME_JOB_ENV,
          HOME_JOB_OWNER_ENV,
          HOME_JOB_DECIDER_ENV,
          HOME_JOB_COMMAND_ENV,
          LEASE_REF_ENV,
        ].sort(),
      );
      expect(env[HOME_JOB_ENV]).toBe("1");
      expect(env[HOME_JOB_OWNER_ENV]).toBe(owner);
      expect(env[HOME_JOB_DECIDER_ENV]).toBe(decider);
      expect(env[LEASE_REF_ENV]).toBe(ref);
    }
  });
});

describe("every reserved name, set by the process that starts a Home job or an API run", () => {
  const PLANTED = {
    [AGENT_TOOL_ENV]: "planted",
    [INTAKE_PAUSE_IGNORED_ENV]: "1",
    [REMOTE_SERVER_ENV]: "https://home.example",
  };
  const FULL = { needs: ["h.spec.edit.security"], decider: "owner", commandId: mintId("cmd") };

  test("its names are exactly the reserved set, for a job with every field and for one with none", () => {
    for (const [job, lease] of [
      [FULL, "ref-1"],
      [{}, undefined],
    ] as const) {
      for (const own of [{}, PLANTED]) {
        const env = homeSpawnEnv(job, lease, own);
        expect(Object.keys(env).sort()).toEqual([...RESERVED_ENV_NAMES].sort());
        expect(env).toMatchObject(homeJobEnv(job, lease));
      }
    }
  });

  test("the agent-tool marker is the starter's own or empty; the pause marker and the remote Home are empty", () => {
    expect(homeSpawnEnv(FULL, "ref-1", PLANTED)).toMatchObject({
      [AGENT_TOOL_ENV]: "planted",
      [INTAKE_PAUSE_IGNORED_ENV]: "",
      [REMOTE_SERVER_ENV]: "",
    });
    for (const own of [{}, { [AGENT_TOOL_ENV]: undefined }, { [AGENT_TOOL_ENV]: "" }]) {
      expect(homeSpawnEnv({}, undefined, own)[AGENT_TOOL_ENV]).toBe("");
    }
  });

  test("on Windows the agent-tool marker is found in any letter case, elsewhere as written", () => {
    const own = { Crewhaus_Agent_Tool: "Bash" };
    expect(homeSpawnEnv({}, undefined, own, "win32")[AGENT_TOOL_ENV]).toBe("Bash");
    expect(homeSpawnEnv({}, undefined, own, "linux")[AGENT_TOOL_ENV]).toBe("");
    // An empty spelling never hides one that holds a value.
    const both = { CREWHAUS_AGENT_TOOL: "", ...own };
    expect(homeSpawnEnv({}, undefined, both, "win32")[AGENT_TOOL_ENV]).toBe("Bash");
  });

  test("a creation job carries every reserved name, in one spelling", () => {
    const env = {
      PATH: "/bin",
      ...PLANTED,
      Crewhaus_Server: "https://home.example",
      Crewhaus_Lease_Ref: "x",
    };
    const reserved = (out: Record<string, string>) =>
      Object.keys(out).filter((name) => RESERVED_ENV_NAMES.has(name.toUpperCase()));
    const job = { kind: "creation-discover", needs: ["h.x"], commandId: mintId("cmd") };
    const out = workspaceJobEnv(job, env, undefined, "win32");
    expect(reserved(out).sort()).toEqual([...RESERVED_ENV_NAMES].sort());
    expect(out["PATH"]).toBe("/bin");
    for (const kind of WORKSPACE_JOB_KINDS) {
      const plain = workspaceJobEnv({ kind }, env, undefined, "linux");
      for (const name of RESERVED_ENV_NAMES) expect([name, name in plain]).toEqual([name, true]);
      expect(plain[AGENT_TOOL_ENV]).toBe("planted");
      expect(plain[INTAKE_PAUSE_IGNORED_ENV]).toBe("");
      expect(plain[REMOTE_SERVER_ENV]).toBe("");
    }
  });
});

describe("the receipt a job carries out", () => {
  test("is told to its command by its id, and nothing else is", () => {
    const cmd = mintId("cmd");
    expect(homeJobEnv({ commandId: cmd }, undefined)[HOME_JOB_COMMAND_ENV]).toBe(cmd);
    expect(homeJobEnv({}, undefined)[HOME_JOB_COMMAND_ENV]).toBe("");
    for (const other of ["", "cmd_x", mintId("dec"), `${cmd}\n`]) {
      expect(homeJobEnv({ commandId: other }, undefined)[HOME_JOB_COMMAND_ENV]).toBe("");
    }
    const job = { kind: "creation-discover", commandId: cmd };
    const env = { [HOME_JOB_COMMAND_ENV]: mintId("cmd") };
    expect(workspaceJobEnv(job, env)[HOME_JOB_COMMAND_ENV]).toBe(cmd);
    expect(workspaceJobEnv({ kind: "creation-discover" }, env)[HOME_JOB_COMMAND_ENV]).toBe("");
  });
});

describe("a creation session's jobs", () => {
  const crs = mintId("crs");

  test("each kind is one fixed word and the session's id", () => {
    expect(WORKSPACE_JOB_KINDS.map((kind) => workspaceJobArgv(kind, crs))).toEqual([
      ["create", "_job", "discover", crs],
      ["create", "_job", "fetch", crs],
      ["create", "_job", "reflect", crs],
    ]);
    for (const kind of WORKSPACE_JOB_KINDS) expect(isJobKind(kind)).toBe(false);
  });

  test("an id outside the grammar, and a kind outside the list, never reach a command line", () => {
    const control = String.fromCharCode(10);
    for (const bad of [
      "..",
      "a/b",
      "--help",
      `${crs}${control}x`,
      `${crs}/..`,
      "",
      crs.slice(0, -1),
    ]) {
      expect(() => workspaceJobArgv("creation-discover", bad)).toThrow(JobArgumentError);
    }
    for (const bad of ["discover", "creation-", "eval", "creation-generate"]) {
      expect(() => workspaceJobArgv(bad as never, crs)).toThrow(JobArgumentError);
    }
  });

  const PACKAGES = join(import.meta.dir, "..", "..");

  test("the model credentials are exactly the ones the model router names", async () => {
    const { MODEL_CREDENTIAL_VARIABLES } = (await import(
      join(PACKAGES, "model-router", "src", "parse.ts")
    )) as { MODEL_CREDENTIAL_VARIABLES: readonly string[] };
    expect([...MODEL_KEY_VARIABLES].sort()).toEqual(
      [...MODEL_CREDENTIAL_VARIABLES].sort() as never,
    );
  });

  test("no adapter's source names a credential variable that is not one of them", () => {
    const adapters = readdirSync(PACKAGES).filter(
      (name) => name.startsWith("adapter-") && existsSync(join(PACKAGES, name, "src")),
    );
    expect(adapters.length).toBeGreaterThan(3);
    const named = new Set<string>();
    for (const pkg of ["model-router", ...adapters]) {
      for (const file of readdirSync(join(PACKAGES, pkg, "src"), { recursive: true })) {
        const path = String(file);
        if (!path.endsWith(".ts") || path.endsWith(".test.ts")) continue;
        const text = readFileSync(join(PACKAGES, pkg, "src", path), "utf8");
        for (const [name] of text.matchAll(
          /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|CREDENTIALS)\b/g,
        )) {
          named.add(name);
        }
      }
    }
    expect(named.has("ANTHROPIC_API_KEY")).toBe(true);
    const known: readonly string[] = MODEL_KEY_VARIABLES;
    expect([...named].filter((name) => !known.includes(name))).toEqual([]);
  });

  test("only the reflection job holds the model key, and only the one the owner named", () => {
    const fake = (name: string) => ["not", "a", "key", name].join("-");
    const env = {
      PATH: "/bin",
      HOME_MODEL: fake("home"),
      [HOME_JOB_OWNER_ENV]: "1",
      ...Object.fromEntries(MODEL_KEY_VARIABLES.map((name) => [name, fake(name)])),
    };
    const keysIn = (kind: string, keyVariable?: string) => {
      const out = workspaceJobEnv({ kind }, env, keyVariable);
      expect([out["PATH"], out[HOME_JOB_ENV], out[HOME_JOB_OWNER_ENV]]).toEqual(["/bin", "1", ""]);
      return [...MODEL_KEY_VARIABLES, "HOME_MODEL"].filter((name) => (out[name] ?? "") !== "");
    };
    expect(keysIn("creation-discover", "HOME_MODEL")).toEqual([]);
    const blank = workspaceJobEnv({ kind: "creation-discover" }, env, "HOME_MODEL");
    // Blank and not absent, so no file the command reads can fill one in.
    expect([...MODEL_KEY_VARIABLES, "HOME_MODEL"].filter((name) => blank[name] !== "")).toEqual([]);
    expect(keysIn("creation-fetch", "ANTHROPIC_API_KEY")).toEqual(["HOME_MODEL"]);
    expect(keysIn("creation-reflect", "HOME_MODEL")).toEqual(["HOME_MODEL"]);
    expect(keysIn("creation-reflect", "OPENAI_API_KEY")).toEqual(["OPENAI_API_KEY", "HOME_MODEL"]);
  });
});
