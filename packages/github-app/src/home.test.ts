import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { leasePathOf } from "@crewhaus/tool-codehost/credentials";
import { fakeGitHub } from "service-fakes";
import { convertManifest } from "./api";
import {
  completeConversion,
  connectionsById,
  createAppRecord,
  disconnectApp,
  storeConverted,
  subjectOfCon,
  syncApp,
} from "./home";
import { refreshLeases } from "./leases";
import { PRESETS } from "./manifest";
import { configuredOf } from "./secrets";
import { OWNER, removeRoots, seedHome } from "./test-helpers";

afterAll(removeRoots);

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("Home's side of its GitHub App", () => {
  test("an app record starts creating and becomes connected once its conversion is stored, twice safely", async () => {
    const fake = fakeGitHub({ now: () => T0 });
    try {
      const seeded = await seedHome(fake, { now: () => T0 });
      const home = { hangarRoot: seeded.hangarRoot, secrets: seeded.secrets, ports: seeded.ports };
      const made = await createAppRecord(home, {
        owner: OWNER,
        host: "github.com",
        org: "widgets-inc",
        access: "read",
        issuesWrite: false,
        webhooks: false,
      });
      expect(made.ok).toBe(true);
      if (!made.ok) return;
      expect(made.name).toBe("CrewHaus for widgets-inc");
      const before = connectionsById(home.hangarRoot);
      expect(typeof before !== "string" && before.get(made.con)?.state).toBe("creating");
      const code = fake.submitManifest(
        { name: made.name, default_permissions: PRESETS.read },
        { login: "widgets-inc", type: "Organization" },
      );
      const app = await convertManifest(home.ports, home.ports.server, code);
      await storeConverted(home, app);
      expect(await configuredOf(home.secrets, app.id)).toEqual({
        pem: true,
        webhook: true,
        client: true,
      });
      const answer = {
        id: app.id,
        slug: app.slug,
        ownerId: app.owner.id,
        ownerLogin: app.owner.login,
        ownerType: app.owner.type,
      };
      expect(await completeConversion(home, made.con, answer)).toEqual({ ok: true });
      expect(await completeConversion(home, made.con, answer)).toEqual({ ok: true });
      const after = connectionsById(home.hangarRoot);
      const record = typeof after === "string" ? undefined : after.get(made.con);
      expect(record?.state).toBe("connected");
      expect(record?.appId).toBe(app.id);
      expect(record?.accountType).toBe("organization");
      expect(subjectOfCon(home.hangarRoot, made.con)?.slug).toBe(app.slug);
    } finally {
      await fake.stop();
    }
  });

  test("a sync records a new installation's repositories, and an uninstall removes the installation", async () => {
    const fake = fakeGitHub({ now: () => T0 });
    try {
      const seeded = await seedHome(fake, { now: () => T0 });
      const home = { hangarRoot: seeded.hangarRoot, secrets: seeded.secrets, ports: seeded.ports };
      const second = fake.install(seeded.app.appId, { account: "acme", repos: ["acme/gears"] });
      const first = await syncApp(home, seeded.app.con);
      expect(first.problem).toBeUndefined();
      expect(first.installations).toBe(2);
      const byId = connectionsById(home.hangarRoot);
      const all = typeof byId === "string" ? [] : [...byId.values()];
      const inst = all.find((c) => c.kind === "github-installation" && c.installationId === second);
      expect(inst?.state).toBe("connected");
      expect(all.some((c) => c.kind === "repository" && c.installation === inst?.id)).toBe(true);
      fake.uninstall(second);
      expect((await syncApp(home, seeded.app.con)).problem).toBeUndefined();
      const again = connectionsById(home.hangarRoot);
      const gone = typeof again === "string" ? undefined : again.get(inst?.id ?? "");
      expect(gone?.state).toBe("removed");
    } finally {
      await fake.stop();
    }
  });

  test("a disconnect revokes and deletes every lease, removes the records and forgets the secrets", async () => {
    const fake = fakeGitHub({ now: () => T0 });
    try {
      const seeded = await seedHome(fake, { now: () => T0 });
      const home = { hangarRoot: seeded.hangarRoot, secrets: seeded.secrets, ports: seeded.ports };
      const harnesses = [{ id: "hrn_0123456789abcdef", dir: seeded.harnessDir }];
      const minted = await refreshLeases({ ...home, harnesses });
      expect(minted.minted).toBe(1);
      const lease = join(seeded.harnessDir, leasePathOf("app"));
      expect(existsSync(lease)).toBe(true);
      const done = await disconnectApp(home, seeded.app.con, harnesses);
      expect(done.ok).toBe(true);
      expect(done.leasesFailed).toBe(0);
      expect(existsSync(lease)).toBe(false);
      expect(fake.revokedTokens().length).toBeGreaterThanOrEqual(1);
      const byId = connectionsById(home.hangarRoot);
      const records = typeof byId === "string" ? [] : [...byId.values()];
      expect(records.every((c) => c.state === "removed")).toBe(true);
      expect(await configuredOf(home.secrets, seeded.app.appId)).toEqual({
        pem: false,
        webhook: false,
        client: false,
      });
    } finally {
      await fake.stop();
    }
  });
});
