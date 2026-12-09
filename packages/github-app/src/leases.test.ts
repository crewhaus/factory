import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_BINDING_RE } from "@crewhaus/control-contract";
import { connectionBindingsFileOf, writeHomeInstallationBinding } from "@crewhaus/control-records";
import {
  LEASE_BINDING_RE,
  LEASE_DIR,
  leasePathOf,
  readLease,
} from "@crewhaus/tool-codehost/credentials";
import { fakeGitHub } from "service-fakes";
import { leasePermissions, refreshLeases, releaseLease } from "./leases";
import { HARNESS_ID, type TestHome, removeRoots, seedHome } from "./test-helpers";

afterAll(removeRoots);

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("leases", () => {
  test("the lease reader's binding grammar is Home's", () => {
    expect(LEASE_BINDING_RE.source).toBe(CONNECTION_BINDING_RE.source);
  });

  test("one mint per binding per window; the lease is 0600 in 0700 directories, no temp left", async () => {
    let now = T0;
    const fake = fakeGitHub({ now: () => now });
    try {
      const home = await seedHome(fake, { now: () => now });
      const harnesses = [{ id: "hrn_0123456789abcdef", dir: home.harnessDir }];
      const tick = () =>
        refreshLeases({
          hangarRoot: home.hangarRoot,
          harnesses,
          secrets: home.secrets,
          ports: home.ports,
        });
      expect(await tick()).toEqual({ minted: 1, fresh: 0, failed: [] });
      const path = join(home.harnessDir, leasePathOf("app"));
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(home.harnessDir, LEASE_DIR)).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(home.harnessDir, LEASE_DIR))).toEqual(["app.json"]);
      // Within the window, nothing is minted; past its last twenty minutes, one is.
      for (const window of [0, 1, 2]) {
        now = T0 + window * 41 * 60 * 1000 + 30 * 60 * 1000;
        await tick();
      }
      expect(fake.issuedTokens()).toHaveLength(3);
      const issued = fake.issuedTokens()[0];
      expect(issued?.repositoryIds).toEqual([home.repo.id]);
    } finally {
      await fake.stop();
    }
  });

  test("a read binding on a propose app asks for no write", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake, { access: "propose", scope: "read" });
      await refreshLeases({
        hangarRoot: home.hangarRoot,
        harnesses: [{ id: "hrn_0123456789abcdef", dir: home.harnessDir }],
        secrets: home.secrets,
        ports: home.ports,
      });
      const asked = fake.issuedTokens()[0]?.permissions ?? {};
      expect(Object.values(asked)).not.toContain("write");
      expect(leasePermissions("read", { contents: "write", metadata: "read" })).toEqual({
        contents: "read",
        metadata: "read",
      });
      const read = readLease(home.harnessDir, "app");
      expect(read.state === "present" && read.lease.permissions["contents"]).toBe("read");
    } finally {
      await fake.stop();
    }
  });

  test("a failed mint keeps the old lease and says why", async () => {
    let now = T0;
    const fake = fakeGitHub({ now: () => now });
    try {
      const home = await seedHome(fake, { now: () => now });
      const harnesses = [{ id: "hrn_0123456789abcdef", dir: home.harnessDir }];
      const args = {
        hangarRoot: home.hangarRoot,
        harnesses,
        secrets: home.secrets,
        ports: home.ports,
      };
      await refreshLeases(args);
      const before = readLease(home.harnessDir, "app");
      fake.uninstall(home.installation.id);
      now = T0 + 45 * 60 * 1000;
      const answer = await refreshLeases(args);
      expect(answer.minted).toBe(0);
      expect(answer.failed).toHaveLength(1);
      expect(readLease(home.harnessDir, "app")).toEqual(before);
    } finally {
      await fake.stop();
    }
  });

  test("releasing a lease revokes its token on GitHub and deletes the file", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      await refreshLeases({
        hangarRoot: home.hangarRoot,
        harnesses: [{ id: "hrn_0123456789abcdef", dir: home.harnessDir }],
        secrets: home.secrets,
        ports: home.ports,
      });
      const token = fake.issuedTokens()[0]?.token;
      expect(await releaseLease(home.harnessDir, "app", home.ports)).toEqual({
        revoked: true,
        deleted: true,
      });
      expect(fake.revokedTokens()).toEqual([token as string]);
      expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
    } finally {
      await fake.stop();
    }
  });
});

describe("Home mints only for a binding it recorded, for that repository and at that scope", () => {
  /** Rewrite the harness's own copy of its binding. */
  function rewrite(home: TestHome, change: (binding: Record<string, unknown>) => void): void {
    const path = join(home.harnessDir, connectionBindingsFileOf(home.harnessDir));
    const file = JSON.parse(readFileSync(path, "utf8"));
    change(file.bindings.app);
    writeFileSync(path, JSON.stringify(file));
  }

  async function refresh(home: TestHome, id = HARNESS_ID) {
    return refreshLeases({
      hangarRoot: home.hangarRoot,
      harnesses: [{ id, dir: home.harnessDir }],
      secrets: home.secrets,
      ports: home.ports,
    });
  }

  const cases: readonly [string, (home: TestHome) => void | Promise<void>][] = [
    [
      "a file naming another repository's connection",
      (home) =>
        rewrite(home, (b) => {
          const other = home.extraRepos[0];
          b["connection"] = other?.con;
          b["repo"] = other?.fullName;
          (b["credentialRef"] as Record<string, unknown>)["repoId"] = other?.id;
        }),
    ],
    [
      "a file naming another repository id under the same installation",
      (home) =>
        rewrite(home, (b) => {
          (b["credentialRef"] as Record<string, unknown>)["repoId"] = home.extraRepos[0]?.id;
        }),
    ],
    [
      "a file widening read to propose",
      (home) =>
        rewrite(home, (b) => {
          b["scope"] = "propose";
        }),
    ],
    [
      "a binding Home's record does not hold (unbound)",
      async (home) => {
        const dropped = await writeHomeInstallationBinding(home.hangarRoot, {
          harness: HARNESS_ID,
          name: "app",
          binding: null,
        });
        expect(dropped.ok).toBe(true);
      },
    ],
  ];

  for (const [what, tamper] of cases) {
    test(`${what} mints nothing, and says why`, async () => {
      const fake = fakeGitHub();
      try {
        const home = await seedHome(fake, {
          access: "propose",
          scope: "read",
          extraRepos: ["acme/secret"],
        });
        await tamper(home);
        const answer = await refresh(home);
        expect(answer.minted).toBe(0);
        expect(answer.failed).toHaveLength(1);
        expect(answer.failed[0]?.why).toMatch(/Home has no record|does not match Home's record/);
        expect(fake.issuedTokens()).toHaveLength(0);
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
      } finally {
        await fake.stop();
      }
    });
  }

  test("a harness Home does not list under that id mints nothing", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const answer = await refresh(home, "hrn_fedcba9876543210");
      expect(answer).toMatchObject({ minted: 0 });
      expect(fake.issuedTokens()).toHaveLength(0);
    } finally {
      await fake.stop();
    }
  });

  test("the recorded binding mints one repository at the recorded scope", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake, {
        access: "propose",
        scope: "read",
        extraRepos: ["acme/secret"],
      });
      expect(await refresh(home)).toMatchObject({ minted: 1, failed: [] });
      const issued = fake.issuedTokens();
      expect(issued).toHaveLength(1);
      expect(issued[0]?.repositoryIds).toEqual([home.repo.id]);
      expect(Object.values(issued[0]?.permissions ?? {})).not.toContain("write");
    } finally {
      await fake.stop();
    }
  });
});
