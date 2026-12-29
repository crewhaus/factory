/**
 * How often one request opens a harness's records: as often for twenty merges that wait as for
 * two. Each of them shows the pull request it is about, which stands in the harness's publish
 * log, its workspace log and its bindings, and those grow with the merges.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type Ledger,
  _setIoTapForTest,
  decisionsLedger,
  segmentRel,
} from "@crewhaus/control-records";
import { publishLedger, workspacesLedger } from "../../../tool-work/src/work-items/delivery";
import { bindActiveBuild } from "../../../tool-work/src/workspace/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";

const homes: V1Home[] = [];
afterEach(async () => {
  _setIoTapForTest(undefined);
  for (const home of homes.splice(0)) await home.t.stop();
});

function plant(harness: string, ledger: Ledger, rows: readonly object[]): void {
  const file = join(harness, segmentRel(ledger.records, 1));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

/** A Home with one harness in which `n` published pull requests wait for a person's yes. */
async function withMerges(n: number): Promise<{ home: V1Home; id: string }> {
  const home = await v1Home();
  homes.push(home);
  const { id, dir } = await home.harness("merges");
  const now = Date.now();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const items = Array.from({ length: n }, (_, i) => mintId("wi", { now: now + i }));
  const by = { v: 1, at: iso(now), by: "x", via: "cli", branch: "b", headSha: "a".repeat(40) };
  plant(
    dir,
    workspacesLedger(dir),
    items.map((wi) => ({ ...by, id: wi, event: "opened", state: "open", binding: "app" })),
  );
  plant(
    dir,
    publishLedger(dir),
    ["started", "pushed", "done"].flatMap((state) =>
      items.map((wi, i) => ({ ...by, id: `${wi}:1`, wi, attempt: 1, state, pr: 100 + i })),
    ),
  );
  await bindActiveBuild(dir, {
    v: 1,
    repositories: [
      {
        name: "app",
        host: "github",
        repo: "acme/app",
        base: "main",
        branchPrefix: "crewhaus/",
        checks: [],
        checkTimeoutMs: 20_000,
        server: { api: "https://api.github.com", git: "https://github.com" },
        pullRequests: {
          draft: false,
          maxFiles: 20,
          maxLines: 800,
          revalidate: "rebase",
          require: ["acceptance"],
        },
      },
    ],
    tokenEnv: "APP_TOKEN",
  } as never);
  plant(
    dir,
    decisionsLedger(dir),
    items.map((wi, i) => ({
      id: mintId("dec", { now: now + i }),
      kind: "merge",
      actionClass: "ship",
      state: "pending",
      createdAt: iso(now),
      expiresAt: iso(now + 86_400_000),
      requiredClass: "maintainer",
      proposedBy: "sys:outcomes",
      subject: { ref: `${id}/work/${wi}`, revision: `sha256:${"2".repeat(64)}` },
    })),
  );
  return { home, id };
}

describe("one request opens each record as often for twenty merges as for two", () => {
  const PATHS = [
    "/api/v1/attention",
    "/api/v1/attention/metrics",
    "/api/v1/harnesses",
    "/api/v1/harnesses/:id",
    "/api/v1/me/notifications/digest",
  ];

  /** What each request opens once Home keeps what it keeps between requests, and the inbox. */
  async function asked(n: number) {
    const { home, id } = await withMerges(n);
    const opens: Record<string, Record<string, number>> = {};
    let inbox: unknown;
    for (const path of PATHS) {
      const ask = () => home.call("GET", path.replace(":id", id));
      const first = await ask();
      if (path === PATHS[0]) inbox = first.body["items"];
      const seen: Record<string, number> = {};
      _setIoTapForTest({
        open: (given) => {
          if (given.endsWith(".jsonl")) seen[given] = (seen[given] ?? 0) + 1;
        },
      });
      const { status } = await ask();
      _setIoTapForTest(undefined);
      expect([path, first.status, status]).toEqual([path, 200, 200]);
      opens[path] = Object.fromEntries(Object.entries(seen).sort());
    }
    return { opens, inbox: inbox as ReadonlyArray<{ title: { params: { pr?: number } } }> };
  }

  test("the inbox, its numbers, the harness list, one harness and the digest", async () => {
    const few = await asked(2);
    const many = await asked(20);
    const prs = (of: typeof few) => of.inbox.map((item) => item.title.params.pr).sort();
    expect(prs(few)).toEqual([100, 101]);
    expect(prs(many)).toEqual(Array.from({ length: 20 }, (_, i) => 100 + i));
    expect(many.opens).toEqual(few.opens);
  }, 30_000);
});
