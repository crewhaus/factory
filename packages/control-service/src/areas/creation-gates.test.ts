/**
 * What the connections check finds of a repository: whether this harness may use the connection
 * Home holds to it, and to propose, with the command that changes each. And the words an owner
 * confirms, which the API and the gates have to know by the same names.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACTIVATION_ACKNOWLEDGEMENTS, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  readDeployments,
  writeConnectionBindings,
  writeSubjects,
} from "@crewhaus/control-records";
import { ACKNOWLEDGEMENTS } from "../gates";
import { READY_SPEC, readyBuild, removeTempDirs, tempDir } from "../test-helpers";
import { collectGateFacts } from "./creation-gates";

afterAll(removeTempDirs);

const AT = "2026-11-28T00:00:00.000Z";
const OWNER = mintId("prn");
const REPO = "acme/budget-app";
const TOKEN = "BUDGET_APP_HOST";
const SPEC = `${READY_SPEC}tools: [workspaceOpen, workspacePublish]\nrepositories:\n  project:\n    host: github\n    repo: ${REPO}\n    base: main\n`;

test("what an owner confirms has the same names in the API and in the gates", () => {
  expect([...ACTIVATION_ACKNOWLEDGEMENTS].sort()).toEqual([...ACKNOWLEDGEMENTS].sort());
});

describe("a repository a harness opens pull requests in", () => {
  /** A connection of Home's own to `repo`, checked when `checked`. */
  async function connected(root: string, repo: string, over: object = {}, checked = true) {
    const con = mintId("con");
    const subject = { label: repo, repo, ...over };
    const named = await writeSubjects(root, { con, subject }, 0);
    expect(named.ok).toBe(true);
    const line = {
      v: 1,
      at: AT,
      id: con,
      kind: "repository",
      provider: "github",
      owner: OWNER,
      subjectDigest: await connectionSubjectDigest(root, "github", repo),
    } as const;
    const wrote = [
      await appendConnection(root, { ...line, event: "added", state: "pending" }),
      ...(checked
        ? [await appendConnection(root, { ...line, event: "state", state: "connected" })]
        : []),
    ];
    expect(wrote).toEqual(wrote.map(() => ({ ok: true })));
    return con;
  }
  /** What the check finds of a build of {@link SPEC}, whose harness binds `con` with `scope`. */
  async function found(root: string, bound?: { con: string; scope: "read" | "propose" }) {
    const dir = tempDir();
    const { dep } = await readyBuild(dir, { specText: SPEC });
    if (bound !== undefined) {
      writeFileSync(join(dir, ".env"), `ANTHROPIC_API_KEY=loopback-only\n${TOKEN}=loopback-only\n`);
      const binding = {
        connection: bound.con,
        kind: "repository" as const,
        provider: "github" as const,
        scope: bound.scope,
        repo: REPO,
        boundAt: AT,
        boundBy: OWNER,
        credentialRef: { kind: "env" as const, name: TOKEN },
      };
      const wrote = await writeConnectionBindings(dir, { set: "project", binding });
      expect(wrote.ok).toBe(true);
    }
    const read = readDeployments(dir);
    const deployment =
      read.state === "present" ? read.records.find((r) => r.id === dep) : undefined;
    const facts = await collectGateFacts({
      harnessDir: dir,
      deployment: deployment ?? {},
      hangarRoot: root,
    } as Parameters<typeof collectGateFacts>[0]);
    return facts.connections.map(({ code, say, verb }) => ({ code, say, verb }));
  }

  test("not connected at all names the list; connected in Home, the exact command", async () => {
    const root = tempDir();
    expect(await found(root)).toEqual([
      {
        code: "repository-not-connected",
        say: "The repository project is not connected.",
        verb: "crewhaus repo list",
      },
    ]);
    // Its name is one name in any case, and the connection may not be checked yet.
    const con = await connected(root, "Acme/Budget-App", {}, false);
    expect(await found(root)).toEqual([
      {
        code: "repository-not-connected",
        say: "Home is connected to acme/budget-app, and this harness may not use it yet.",
        verb: `crewhaus repo bind project ${con} --scope propose`,
      },
    ]);
  });

  test("one of the same name on another server is not that repository", async () => {
    const root = tempDir();
    await connected(root, REPO, { apiOrigin: "https://git.example.com/api/v3" });
    expect((await found(root))[0]?.verb).toBe("crewhaus repo list");
  });

  test("bound to read only names the command that lets it propose, and then nothing is found", async () => {
    const root = tempDir();
    const con = await connected(root, REPO);
    const [readOnly] = await found(root, { con, scope: "read" });
    expect(readOnly).toMatchObject({
      code: "repository-read-only",
      verb: `crewhaus repo bind project ${con} --scope propose`,
    });
    expect(await found(root, { con, scope: "propose" })).toEqual([]);
  });
});
