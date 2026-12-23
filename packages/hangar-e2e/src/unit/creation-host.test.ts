/** The creation journeys' fake code host, read as a journey's own job reads it: no browser. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type JobDeps,
  addToTray,
  openSession,
  readExcerpts,
  runCreationJob,
} from "@crewhaus/creation-engine/session";
import { PROJECT, fakeHost, projectHost } from "../journeys/creation-shared";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Read the project on a fake host of its own; `change` is what this reading does differently. */
async function readProject(change: Partial<JobDeps> = {}) {
  const fake = projectHost({ "README.md": "# Budget app\n\nSpending in one place.\n" });
  try {
    const dir = mkdtempSync(join(tmpdir(), "hangar-e2e-host-"));
    dirs.push(dir);
    const root = join(dir, "hangar", "creation");
    const { crs } = openSession({
      root,
      outcome: "maintain-project",
      createdBy: "sys:executor",
      from: "home",
    });
    addToTray(root, crs, {
      kind: "repo",
      connection: mintId("con"),
      binding: "project",
      provider: "github",
      target: PROJECT,
    });
    const { state } = await runCreationJob(root, crs, "discover", {
      ...fakeHost(fake.url),
      ...change,
    });
    return { state, refs: readExcerpts(root, crs).map((e) => e.ref), asked: fake.requests() };
  } finally {
    await fake.stop();
  }
}

describe("the creation journeys' code host", () => {
  // Each reading runs git against the fake host.
  test("a job that reads with fakeHost reads the project", async () => {
    const read = await readProject();
    expect(read.state).toBe("succeeded");
    expect(read.refs).toContain("repo:project/README.md");
    expect(read.asked.some((r) => r.includes("git-upload-pack"))).toBe(true);
  }, 20_000);

  test("with no token in its variable, the project is not read and the host is not asked", async () => {
    const read = await readProject({ env: { PATH: process.env["PATH"] } });
    expect(read).toEqual({ state: "needs-user-action", refs: [], asked: [] });
  }, 20_000);
});
