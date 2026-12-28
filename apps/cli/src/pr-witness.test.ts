/**
 * `--check-pr` counts only an approved proposal PR from this repository titled for the
 * exact spec and version whose body names the candidate's spec revision, weighs every
 * such PR, and a gh that fails or answers nonsense is no witness.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { specRevision } from "@crewhaus/ir/policy";
import { assembleProposal } from "@crewhaus/spec-changelog/proposal";
import {
  type GhSpawn,
  PR_LIST_MAX_BUFFER,
  PR_WITNESS_LIMIT,
  readPrCheckViaGh,
  repoSpecPath,
} from "./pr-witness";

type Pr = Record<string, unknown>;

/** The spec each head commit holds, by oid; a head not named holds {@link HEAD_SPEC}. */
const HEAD_SPEC = "name: support\nversion: 1.2.0\n";
const HEAD_OID = "a".repeat(40);

function gh(
  prs: Pr[] | string,
  status = 0,
  heads: Readonly<Record<string, string>> = {},
): { spawn: GhSpawn; argv: string[][]; options: Array<Record<string, unknown>> } {
  const argv: string[][] = [];
  const options: Array<Record<string, unknown>> = [];
  const spawn: GhSpawn = (command, args, opts) => {
    argv.push([command, ...args]);
    options.push({ ...opts });
    if (args[0] === "api") {
      const oid = /[?&]ref=([0-9a-f]+)/.exec(String(args[1]))?.[1] ?? "";
      const text = heads[oid] ?? HEAD_SPEC;
      return { status: 0, stdout: `${Buffer.from(text).toString("base64")}\n` };
    }
    return { status, stdout: typeof prs === "string" ? prs : JSON.stringify(prs) };
  };
  return { spawn, argv, options };
}

const GREEN = [{ conclusion: "SUCCESS" }];
const REVISION = specRevision("name: support\nversion: 1.2.0\n");
const OTHER_REVISION = specRevision("name: support\nversion: 1.2.0\nagent: {}\n");
const bodyNaming = (revision: string): string =>
  `Proposed change to **support** (1.2.0).\n\nSpec revision: ${revision}\nPatch hash: \`abc\`\n`;
const proposal = (over: Pr = {}): Pr => ({
  number: 7,
  url: "https://example.invalid/pr/7",
  headRefName: "propose/chg_abc",
  title: "propose: support 1.2.0 (optimize)",
  body: bodyNaming(REVISION),
  isCrossRepository: false,
  reviewDecision: "APPROVED",
  statusCheckRollup: GREEN,
  headRefOid: HEAD_OID,
  ...over,
});
const QUERY = {
  specName: "support",
  env: "prod",
  version: "1.2.0",
  specHash: REVISION,
  specPath: "crewhaus.yaml",
};

describe("the proposal PR witness", () => {
  test("a green proposal PR for the spec and version witnesses it", () => {
    const { spawn, argv } = gh([proposal()]);
    expect(readPrCheckViaGh(QUERY, spawn)).toEqual({
      conclusion: "success",
      prNumber: 7,
      url: "https://example.invalid/pr/7",
    });
    const args = argv[0] ?? [];
    expect(args[0]).toBe("gh");
    expect(args[args.indexOf("--search") + 1]).toBe("head:propose/");
    const fields = (args[args.indexOf("--json") + 1] ?? "").split(",");
    expect(fields).toContain("isCrossRepository");
    expect(fields).toContain("body");
    expect(fields).toContain("reviewDecision");
    const limit = Number(args[args.indexOf("--limit") + 1]);
    expect(Number.isInteger(limit)).toBe(true);
    expect(limit).toBeLessThanOrEqual(100);
    expect(limit).toBe(PR_WITNESS_LIMIT);
  });

  test("a proposal branch named for the spec and version witnesses it too", () => {
    const { spawn } = gh([proposal({ headRefName: "propose/support-1.2.0-abc123-20261101" })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("success");
  });

  test("a PR for another version is no witness", () => {
    const { spawn } = gh([proposal({ title: "propose: support 1.2.1 (optimize)" })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a PR for another spec is no witness", () => {
    const { spawn } = gh([proposal({ title: "propose: support-2 1.2.0 (optimize)" })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a PR titled for another version is no witness", () => {
    const { spawn } = gh([
      proposal({
        title: "propose: support 1.2.1 (optimize)",
        headRefName: "propose/support-1.2.0-x",
        body: `replaces support 1.2.0\n${bodyNaming(REVISION)}`,
      }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a PR off a branch that is not a proposal's is no witness", () => {
    const { spawn } = gh([proposal({ headRefName: "feature/support" })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("the matching PR is found among others, and its rollup decides", () => {
    const { spawn } = gh([
      proposal({ number: 1, title: "propose: support 1.1.0 (manual)" }),
      proposal({ number: 2, statusCheckRollup: [{ conclusion: "FAILURE" }] }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn)).toMatchObject({ conclusion: "failure", prNumber: 2 });
  });

  test("a PR from another repository is no witness", () => {
    const { spawn } = gh([proposal({ isCrossRepository: true })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a PR that does not say which repository its branch is in is no witness", () => {
    const { isCrossRepository: _omitted, ...unsaid } = proposal();
    const { spawn } = gh([unsaid]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a green PR without an approving review is no witness", () => {
    for (const reviewDecision of ["REVIEW_REQUIRED", "CHANGES_REQUESTED", "", null, undefined]) {
      const { spawn } = gh([proposal({ reviewDecision })]);
      expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
    }
  });

  test("a second PR titled for the same spec and version never turns a red check green", () => {
    const { spawn } = gh([
      proposal({ number: 8, headRefName: "propose/chg_new" }),
      proposal({ number: 7, statusCheckRollup: [{ conclusion: "FAILURE" }] }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn)).toMatchObject({ conclusion: "failure", prNumber: 7 });
  });

  test("a second PR titled for the same spec and version never turns a pending check green", () => {
    const { spawn } = gh([
      proposal({ number: 8, headRefName: "propose/chg_new" }),
      proposal({ number: 7, statusCheckRollup: [{ state: "PENDING" }] }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn)).toMatchObject({ conclusion: "pending", prNumber: 7 });
  });

  test("an unapproved second PR for the same spec and version withholds the witness", () => {
    const { spawn } = gh([
      proposal({ number: 8 }),
      proposal({ number: 9, headRefName: "propose/chg_new", reviewDecision: "REVIEW_REQUIRED" }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn)).toMatchObject({ conclusion: "none", prNumber: 9 });
  });

  test("approved green PRs for the same spec and version witness it", () => {
    const { spawn } = gh([
      proposal({ number: 8, headRefName: "propose/chg_new" }),
      proposal({ number: 7 }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("success");
  });

  test("a PR whose body names another spec revision is no witness", () => {
    const { spawn } = gh([proposal({ body: bodyNaming(OTHER_REVISION) })]);
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
  });

  test("a PR whose body names no spec revision is no witness", () => {
    for (const body of ["Proposed change to **support** (1.2.0).\n", "", undefined, null, 7]) {
      const { spawn } = gh([proposal({ body })]);
      expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
    }
  });

  test("a PR whose body names more than one spec revision is no witness", () => {
    for (const second of [OTHER_REVISION, REVISION]) {
      const { spawn } = gh([
        proposal({ body: `${bodyNaming(REVISION)}Spec revision: ${second}\n` }),
      ]);
      expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
    }
  });

  test("the candidate's spec revision in the body witnesses it, with LF or CRLF lines", () => {
    expect(readPrCheckViaGh(QUERY, gh([proposal()]).spawn).conclusion).toBe("success");
    const crlf = bodyNaming(REVISION).replace(/\n/g, "\r\n");
    expect(readPrCheckViaGh(QUERY, gh([proposal({ body: crlf })]).spawn).conclusion).toBe(
      "success",
    );
  });

  test("a revision line must name the revision exactly", () => {
    for (const line of [
      `Spec revision: ${REVISION.toUpperCase()}`,
      `Spec revision: ${REVISION.slice("sha256:".length)}`,
      `Spec revision: \`${REVISION}\``,
      `Spec revision: ${REVISION}x`,
      ` Spec revision: ${REVISION}`,
    ]) {
      const { spawn } = gh([proposal({ body: `Proposed change.\n${line}\n` })]);
      expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
    }
  });

  test("a malformed or empty candidate revision matches no PR", () => {
    for (const specHash of ["", "sha256:", "not-a-revision", REVISION.toUpperCase()]) {
      const { spawn } = gh([proposal({ body: `Spec revision: ${specHash}\n` })]);
      expect(readPrCheckViaGh({ ...QUERY, specHash }, spawn).conclusion).toBe("none");
    }
  });

  test("a red PR naming another revision is not weighed against the candidate's green one", () => {
    const { spawn } = gh([
      proposal({
        number: 8,
        headRefName: "propose/chg_other",
        body: bodyNaming(OTHER_REVISION),
        statusCheckRollup: [{ conclusion: "FAILURE" }],
      }),
      proposal({ number: 7 }),
    ]);
    expect(readPrCheckViaGh(QUERY, spawn)).toMatchObject({ conclusion: "success", prNumber: 7 });
  });

  test("the body crewhaus propose writes witnesses exactly the revision it proposed", () => {
    const currentYaml = "name: support\nversion: 1\ntarget: cli\nagent:\n  instructions: Help.\n";
    const proposedYaml =
      "name: support\nversion: 1\ntarget: cli\nagent:\n  instructions: Help briefly.\n";
    const assembled = assembleProposal({
      specName: "support",
      currentYaml,
      proposedYaml,
      source: "optimize",
      proposedVersion: "1.2.0",
      now: () => new Date("2026-11-01T00:00:00.000Z"),
    });
    const pr = proposal({ title: assembled.prTitle, body: assembled.prBody });
    const heads = { [HEAD_OID]: proposedYaml };
    const query = { ...QUERY, specHash: specRevision(proposedYaml) };
    expect(readPrCheckViaGh(query, gh([pr], 0, heads).spawn).conclusion).toBe("success");
    const other = { ...QUERY, specHash: specRevision(currentYaml) };
    expect(readPrCheckViaGh(other, gh([pr], 0, heads).spawn).conclusion).toBe("none");
  });

  test("a PR whose body names the candidate's revision but whose head spec differs is no witness", () => {
    const { spawn, argv } = gh([proposal()], 0, { [HEAD_OID]: "name: support\nversion: 9.9.9\n" });
    expect(readPrCheckViaGh(QUERY, spawn).conclusion).toBe("none");
    // The head was read at the PR's own head commit, at the spec's path.
    const api = argv.find((a) => a[1] === "api");
    expect(api?.[2]).toBe(`repos/{owner}/{repo}/contents/crewhaus.yaml?ref=${HEAD_OID}`);
    // A head whose commit id is not one, or a spec path that is not a plain path, is no witness.
    expect(readPrCheckViaGh(QUERY, gh([proposal({ headRefOid: "main" })]).spawn).conclusion).toBe(
      "none",
    );
    for (const specPath of ["../crewhaus.yaml", "/etc/x", "a/../b.yaml", "a?ref=x", undefined]) {
      expect([
        specPath,
        readPrCheckViaGh({ ...QUERY, specPath }, gh([proposal()]).spawn).conclusion,
      ]).toEqual([specPath, "none"]);
    }
    // The fixture's own head reads as the candidate: the refusal above is about the head.
    expect(readPrCheckViaGh(QUERY, gh([proposal()]).spawn).conclusion).toBe("success");
  });

  test("a full page of PRs with large bodies still reaches a conclusion, and every gh call is bounded", () => {
    const big = "x".repeat(60 * 1024);
    const prs = Array.from({ length: PR_WITNESS_LIMIT }, (_, i) =>
      proposal({ number: i + 1, body: `${bodyNaming(REVISION)}${big}` }),
    );
    const listed = JSON.stringify(prs);
    let largest = 0;
    const bounded: GhSpawn = (command, args, opts) => {
      if (args[0] === "api") {
        return { status: 0, stdout: Buffer.from(HEAD_SPEC).toString("base64") };
      }
      // A real child is killed past maxBuffer: answer as it would.
      largest = Math.max(largest, listed.length);
      if (opts.maxBuffer === undefined || listed.length > opts.maxBuffer) {
        return { status: null, stdout: listed.slice(0, 1024 * 1024) };
      }
      return { status: 0, stdout: listed };
    };
    expect(readPrCheckViaGh(QUERY, bounded).conclusion).toBe("success");
    expect(largest).toBeGreaterThan(1024 * 1024);
    // Production's options carry the bound on every call.
    const { spawn, options } = gh([proposal()]);
    readPrCheckViaGh(QUERY, spawn);
    expect(options.length).toBeGreaterThanOrEqual(2);
    for (const o of options) expect(typeof o["maxBuffer"]).toBe("number");
    expect(options[0]?.["maxBuffer"]).toBe(PR_LIST_MAX_BUFFER);
    expect(PR_LIST_MAX_BUFFER).toBeGreaterThanOrEqual(PR_WITNESS_LIMIT * 64 * 1024 * 6);
  });

  test("a gh that exits non-zero or prints something other than a JSON list is no witness", () => {
    expect(readPrCheckViaGh(QUERY, gh([proposal()], 1).spawn).conclusion).toBe("none");
    expect(readPrCheckViaGh(QUERY, gh("not json").spawn).conclusion).toBe("none");
    expect(readPrCheckViaGh(QUERY, gh("{}").spawn).conclusion).toBe("none");
    const throwing: GhSpawn = () => {
      throw new Error("spawn gh ENOENT");
    };
    expect(readPrCheckViaGh(QUERY, throwing).conclusion).toBe("none");
  });
});

/** POSIX only: the programs are shell scripts. */
describe.if(process.platform !== "win32")("through the real `gh` and `git` on PATH", () => {
  const bin = mkdtempSync(join(tmpdir(), "crewhaus-pr-witness-"));
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  /** `ask` with a program named `name` first on PATH. */
  function withProgram<T>(name: string, body: string, ask: () => T): T {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const before = process.env["PATH"];
    process.env["PATH"] = `${bin}${delimiter}${before ?? ""}`;
    try {
      return ask();
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env["PATH"] = before;
    }
  }

  test("a list over 1 MiB is read whole", () => {
    const others = Array.from({ length: 30 }, (_, i) =>
      proposal({
        number: 100 + i,
        title: "propose: other 1.0.0 (manual)",
        body: "b".repeat(50_000),
      }),
    );
    const list = JSON.stringify([...others, proposal()]);
    expect(list.length).toBeGreaterThan(1024 * 1024);
    writeFileSync(join(bin, "list.json"), list);
    writeFileSync(join(bin, "content"), Buffer.from(HEAD_SPEC).toString("base64"));
    const body = `case "$1" in pr) cat '${bin}/list.json' ;; api) cat '${bin}/content' ;; esac`;
    expect(withProgram("gh", body, () => readPrCheckViaGh(QUERY))).toEqual({
      conclusion: "success",
      prNumber: 7,
      url: "https://example.invalid/pr/7",
    });
    // The same answer from a gh that failed is no witness.
    expect(withProgram("gh", `${body}\nexit 1`, () => readPrCheckViaGh(QUERY)).conclusion).toBe(
      "none",
    );
  });

  test("the prefix git prints is the path, up to the 1 MiB an answer may hold", () => {
    const path = (body: string) => withProgram("git", body, () => repoSpecPath("/r/h"));
    expect(path("echo harnesses/shop/")).toBe("harnesses/shop/crewhaus.yaml");
    expect(path("exit 128")).toBeUndefined();
    expect(path("head -c 1048577 /dev/zero | tr '\\0' a")).toBeUndefined();
  });
});

describe("the spec's path in its repository", () => {
  test("is the harness folder's prefix and the spec's name, or nothing when git cannot say", () => {
    const answer =
      (status: number, stdout: string): GhSpawn =>
      () => ({ status, stdout });
    expect(repoSpecPath("/r/h", "crewhaus.yaml", answer(0, "harnesses/shop/\n"))).toBe(
      "harnesses/shop/crewhaus.yaml",
    );
    expect(repoSpecPath("/r", "crewhaus.yaml", answer(0, "\n"))).toBe("crewhaus.yaml");
    expect(repoSpecPath("/r", "crewhaus.yaml", answer(128, ""))).toBeUndefined();
  });
});
