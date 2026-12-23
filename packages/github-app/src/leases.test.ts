import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CONNECTION_BINDING_RE } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionBindingsFileOf,
  connectionLineFrom,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import {
  LEASE_BINDING_RE,
  LEASE_DIR,
  leasePathOf,
  readLease,
} from "@crewhaus/tool-codehost/credentials";
import { fakeGitHub } from "service-fakes";
import { connectionsById, disconnectApp } from "./home";
import { readIssued } from "./issued";
import {
  disconnectVerb,
  endLeases,
  hasLeaseWork,
  leasePermissions,
  noHost,
  noServer,
  refreshLeases,
} from "./leases";
import {
  HARNESS_ID,
  MINT,
  REVOKE,
  type TestHome,
  interrupting,
  rebindAt,
  removeRoots,
  seedHome,
  tempRoot,
  timeOf,
} from "./test-helpers";

afterAll(removeRoots);

/** A test that makes a whole Home, an app's key included, and asks a loopback GitHub. */
const slow = (name: string, body: () => Promise<void>): void => test(name, body, 20_000);

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("leases", () => {
  test("the lease reader's binding grammar is Home's", () => {
    expect(LEASE_BINDING_RE.source).toBe(CONNECTION_BINDING_RE.source);
  });

  slow(
    "one mint per binding per window; the lease is 0600 in 0700 directories, no temp left",
    async () => {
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
        expect(await tick()).toEqual({ minted: 1, fresh: 0, failed: [], left: [] });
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
    },
  );

  slow("a read binding on a propose app asks for no write", async () => {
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

  slow("a failed mint keeps the old lease and says why", async () => {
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
    slow(`${what} mints nothing, and says why`, async () => {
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

  slow("a harness Home does not list under that id mints nothing", async () => {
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

  slow("the recorded binding mints one repository at the recorded scope", async () => {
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

describe("Home's record decides which tokens end, where and when", () => {
  const folders = (home: TestHome) => [{ id: HARNESS_ID, dir: home.harnessDir }];
  const refresh = (home: TestHome, force = false) =>
    refreshLeases({ ...home, harnesses: folders(home), force });
  const endBinding = (home: TestHome) =>
    endLeases(home, { harness: HARNESS_ID, binding: "app" }, folders(home));
  const onRecord = (home: TestHome) => {
    const read = readIssued(home.hangarRoot);
    if (read.state !== "read") throw new Error(read.reason);
    return read.tokens;
  };
  const unrecord = async (home: TestHome) => {
    const dropped = await writeHomeInstallationBinding(home.hangarRoot, {
      harness: HARNESS_ID,
      name: "app",
      binding: null,
    });
    expect(dropped.ok).toBe(true);
  };
  const leaseFile = (home: TestHome) => join(home.harnessDir, leasePathOf("app"));

  /** Run `body` on a fresh Home and its fake, and stop the fake. */
  async function on(
    opts: Parameters<typeof seedHome>[1],
    body: (home: TestHome, fake: ReturnType<typeof fakeGitHub>) => Promise<void>,
  ): Promise<void> {
    const fake = fakeGitHub(opts?.now !== undefined ? { now: opts.now } : {});
    try {
      await body(await seedHome(fake, opts), fake);
    } finally {
      await fake.stop();
    }
  }

  slow("the record names no token, is 0600, and the token is in the secret store", () =>
    on({}, async (home, fake) => {
      await refresh(home);
      const token = fake.issuedTokens()[0]?.token as string;
      const path = join(home.hangarRoot, "connections", "github-tokens.json");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).not.toContain(token);
      const [issued] = onRecord(home);
      expect(issued).toMatchObject({ harness: HARNESS_ID, binding: "app", repoId: home.repo.id });
      expect(await home.secrets.get(`github-lease.${issued?.id}`)).toBe(token);
    }),
  );

  slow(
    "an ended binding's token is revoked at the app's own server, whatever the lease file says",
    () =>
      on({}, async (home, fake) => {
        await refresh(home);
        const token = fake.issuedTokens()[0]?.token as string;
        const elsewhere: string[] = [];
        const other = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (req) => {
            elsewhere.push(req.url);
            return new Response(null, { status: 204 });
          },
        });
        try {
          const lease = JSON.parse(readFileSync(leaseFile(home), "utf8"));
          writeFileSync(
            leaseFile(home),
            JSON.stringify({
              ...lease,
              apiBase: `http://127.0.0.1:${other.port}`,
              token: ["not", "the", "token"].join("-"),
            }),
          );
          await unrecord(home);
          const over = await endBinding(home);
          expect(over.ended.map((t) => t.binding)).toEqual(["app"]);
          expect(over.left).toEqual([]);
        } finally {
          await other.stop(true);
        }
        expect(elsewhere).toEqual([]);
        expect(fake.revokedTokens()).toEqual([token]);
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
        expect(onRecord(home)).toEqual([]);
      }),
  );

  slow("a lease file the harness deleted changes nothing about what ends", () =>
    on({}, async (home, fake) => {
      await refresh(home);
      rmSync(leaseFile(home));
      await unrecord(home);
      expect((await endBinding(home)).ended).toHaveLength(1);
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
    }),
  );

  slow("a token that still stands is not ended", () =>
    on({}, async (home, fake) => {
      await refresh(home);
      expect(await endLeases(home, {}, folders(home))).toEqual({ ended: [], left: [] });
      expect(fake.revokedTokens()).toEqual([]);
      expect(readLease(home.harnessDir, "app").state).toBe("present");
    }),
  );

  for (const [from, to] of [
    ["propose", "read"],
    ["read", "propose"],
  ] as const) {
    slow(`bound at ${to} after ${from}, the old token ends and the next lease is for ${to}`, () =>
      on({ scope: from }, async (home, fake) => {
        await refresh(home);
        await rebindAt(home, to);
        // The refresh alone sees it: no command has to have ended the old token first.
        expect(await refresh(home)).toMatchObject({ minted: 1, fresh: 0, failed: [], left: [] });
        const [old, next] = fake.issuedTokens();
        expect(fake.revokedTokens()).toEqual([old?.token as string]);
        const writes = Object.values(next?.permissions ?? {}).includes("write");
        expect(writes).toBe(to === "propose");
        const read = readLease(home.harnessDir, "app");
        expect(read.state === "present" && read.lease.token).toBe(next?.token as string);
      }),
    );
  }

  slow("a renewed token replaces the old one, and the old one is revoked", async () => {
    let now = T0;
    await on({ now: () => now }, async (home, fake) => {
      await refresh(home);
      now = T0 + 45 * 60 * 1000;
      expect(await refresh(home)).toMatchObject({ minted: 1, left: [] });
      const [old, next] = fake.issuedTokens();
      expect(fake.revokedTokens()).toEqual([old?.token as string]);
      expect(onRecord(home).map((t) => t.expiresAt)).toEqual([timeOf(next)]);
    });
  });

  slow(
    "a lease the harness altered or lost is put back from Home's record, and nothing is minted",
    () =>
      on({}, async (home, fake) => {
        await refresh(home);
        const before = readFileSync(leaseFile(home), "utf8");
        const wider = JSON.parse(before);
        wider.permissions.administration = "write";
        for (const spoil of [
          () => writeFileSync(leaseFile(home), JSON.stringify(wider)),
          () => writeFileSync(leaseFile(home), "{"),
          () => rmSync(leaseFile(home)),
        ]) {
          spoil();
          expect(await refresh(home)).toEqual({ minted: 0, fresh: 1, failed: [], left: [] });
          expect(readFileSync(leaseFile(home), "utf8")).toBe(before);
        }
        expect(fake.issuedTokens()).toHaveLength(1);
      }),
  );

  const meanwhile: readonly [string, (home: TestHome) => Promise<void>][] = [
    ["its binding is unbound", unrecord],
    ["its binding is bound to read", (home) => rebindAt(home, "read")],
    [
      "its app is disconnected",
      async (home) => {
        expect((await disconnectApp(home, home.app.con, folders(home))).ok).toBe(true);
      },
    ],
  ];
  for (const [what, change] of meanwhile) {
    slow(`a token answered after ${what} is revoked and never reaches the harness`, () =>
      on({ scope: "propose" }, async (seeded, fake) => {
        const { home } = interrupting(seeded, {
          match: MINT,
          after: () => change(seeded),
        });
        const answer = await refresh(home);
        expect(answer.minted).toBe(0);
        expect(answer.failed).toHaveLength(1);
        expect(fake.issuedTokens()).toHaveLength(1);
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
        expect(onRecord(home)).toEqual([]);
      }),
    );
  }

  slow("a token whose lease cannot be written is revoked, and the one before it stays", () =>
    on({}, async (home, fake) => {
      await refresh(home);
      const keys = join(home.harnessDir, LEASE_DIR);
      rmSync(keys, { recursive: true });
      symlinkSync(tempRoot("github-elsewhere-"), keys);
      const answer = await refresh(home, true);
      expect(answer.failed[0]?.why).toContain("could not be written under the harness");
      const [first, second] = fake.issuedTokens();
      expect(fake.revokedTokens()).toEqual([second?.token as string]);
      expect(onRecord(home)).toHaveLength(1);
      expect(onRecord(home)[0]?.expiresAt).toBe(timeOf(first));
      expect(onRecord(home)[0]?.ending).toBeUndefined();
    }),
  );

  slow("a token Home's secret store does not take is revoked, and nothing is written", () =>
    on({}, async (home, fake) => {
      const secrets = {
        ...home.secrets,
        rotate: () => Promise.reject(new Error("the store is closed")),
      };
      const answer = await refresh({ ...home, secrets });
      expect(answer.failed[0]?.why).toContain("did not take the token");
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
    }),
  );

  slow(
    "a token GitHub does not confirm over is named with its time, kept, and ended by the next sweep",
    () =>
      on({}, async (seeded, fake) => {
        await refresh(seeded);
        const issued = fake.issuedTokens()[0];
        await unrecord(seeded);
        const { home, stop } = interrupting(seeded, {
          match: REVOKE,
          answer: () => new Response(null, { status: 503 }),
        });
        const over = await endBinding(home);
        expect(over).toEqual({
          ended: [],
          left: [
            {
              harness: HARNESS_ID,
              binding: "app",
              repo: home.repo.fullName,
              until: timeOf(issued),
            },
          ],
        });
        // The harness's copy goes at once; Home keeps the token so it can ask again.
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
        expect(onRecord(home)).toMatchObject([{ ending: true }]);
        expect(hasLeaseWork(home.hangarRoot)).toBe(true);
        stop();
        expect((await endLeases(home, {}, [])).ended).toHaveLength(1);
        expect(fake.revokedTokens()).toEqual([issued?.token as string]);
        expect(hasLeaseWork(home.hangarRoot)).toBe(false);
      }),
  );

  slow("a token the secret store lost cannot be shown to GitHub, so it is not called over", () =>
    on({}, async (home, fake) => {
      await refresh(home);
      await home.secrets.delete(`github-lease.${onRecord(home)[0]?.id}`);
      await unrecord(home);
      const over = await endBinding(home);
      expect(over.ended).toEqual([]);
      expect(over.left.map((t) => t.until)).toEqual([timeOf(fake.issuedTokens()[0])]);
      expect(fake.revokedTokens()).toEqual([]);
    }),
  );

  slow("a token that ran out leaves the record and the secret store", async () => {
    let now = T0;
    await on({ now: () => now }, async (home, fake) => {
      await refresh(home);
      const id = onRecord(home)[0]?.id;
      now = T0 + 2 * 60 * 60 * 1000;
      await endLeases(home, {}, folders(home));
      expect(onRecord(home)).toEqual([]);
      await expect(home.secrets.get(`github-lease.${id}`)).rejects.toThrow();
      expect(fake.revokedTokens()).toEqual([]);
    });
  });

  slow("the secret store is not opened when there is nothing to end", () =>
    on({}, async (home) => {
      let opened = 0;
      const lazy = {
        ...home,
        secrets: async () => {
          opened += 1;
          return home.secrets;
        },
      };
      await endLeases(lazy, {}, folders(home));
      await refresh(home);
      await endLeases(lazy, {}, folders(home));
      expect(opened).toBe(0);
    }),
  );

  /** One line of Home's log, as another command would write it. */
  const move = async (home: TestHome, con: string, state: "suspended" | "removed") => {
    const byId = connectionsById(home.hangarRoot);
    const record = typeof byId === "string" ? undefined : byId.get(con);
    if (record === undefined) throw new Error("not recorded");
    const wrote = await appendConnection(
      home.hangarRoot,
      connectionLineFrom(record, {
        event: state === "removed" ? "removed" : "state",
        state,
        at: new Date().toISOString(),
      }),
    );
    expect(wrote).toMatchObject({ ok: true });
  };
  for (const [what, state, conOf] of [
    ["the installation is suspended", "suspended", (home: TestHome) => home.installation.con],
    ["the repository's connection was removed", "removed", (home: TestHome) => home.repo.con],
    ["the installation was removed", "removed", (home: TestHome) => home.installation.con],
    ["the app was removed", "removed", (home: TestHome) => home.app.con],
  ] as const) {
    slow(`while ${what} nothing is issued, and the token from before it ends`, () =>
      on({}, async (home, fake) => {
        await refresh(home);
        await move(home, conOf(home), state);
        const answer = await refresh(home, true);
        expect(answer).toMatchObject({ minted: 0, fresh: 0 });
        expect(answer.failed).toHaveLength(1);
        expect(fake.issuedTokens()).toHaveLength(1);
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }),
    );
  }

  for (const [what, spoil] of [
    ["the names cannot be read", () => "{"],
    [
      "the app's name holds no server",
      (text: string, home: TestHome) => {
        const body = JSON.parse(text);
        Reflect.deleteProperty(body.subjects[home.app.con], "host");
        return JSON.stringify(body);
      },
    ],
  ] as const) {
    slow(`where ${what} nothing is minted, no server is guessed, and no token ends`, () =>
      on({}, async (home, fake) => {
        await refresh(home);
        const names = join(home.hangarRoot, "connections", "subjects.json");
        writeFileSync(names, spoil(readFileSync(names, "utf8"), home));
        const asked = fake.requests().length;
        const answer = await refresh(home, true);
        expect(answer).toMatchObject({ minted: 0, fresh: 0 });
        expect(answer.failed).toHaveLength(1);
        const why = answer.failed[0]?.why;
        if (what === "the names cannot be read") {
          expect(why).toContain("Home cannot read the names of its connections: ");
          expect(why).toEndWith("Repair that file, or put back a copy of it.");
          expect(why).not.toContain("isconnect");
          expect(noHost(home.hangarRoot, home.app.con)).toBe(why as string);
          expect(noServer(home.hangarRoot)).toBe(why as string);
        } else {
          expect(why).toBe(noHost(home.hangarRoot, home.app.con));
          expect(why).toEndWith(
            `disconnect this app first: ${disconnectVerb(home.hangarRoot, home.app.con)}`,
          );
        }
        expect(answer.left).toHaveLength(1);
        expect(fake.requests()).toHaveLength(asked);
        expect(fake.revokedTokens()).toEqual([]);
      }),
    );
  }

  slow(
    "a token under a removed connection ends though Home's bindings cannot be read; any other is named with its time",
    () =>
      on({}, async (home, fake) => {
        await refresh(home);
        const bindings = join(home.hangarRoot, "connections", "installation-bindings.json");
        writeFileSync(bindings, "{");
        const passed = await endLeases(home, {}, folders(home));
        expect(passed.ended).toEqual([]);
        expect(passed.left).toMatchObject([
          { binding: "app", until: timeOf(fake.issuedTokens()[0]), why: expect.any(String) },
        ]);
        expect((await refresh(home)).left).toEqual(passed.left);
        expect(fake.revokedTokens()).toEqual([]);
        await move(home, home.repo.con, "removed");
        expect(await endLeases(home, {}, folders(home))).toMatchObject({ left: [] });
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }),
  );

  slow(
    "a token is on record, as one that is to end, before its value is stored; one left half-way is ended",
    () =>
      on({}, async (home, fake) => {
        const atStore: unknown[] = [];
        const stopped = {
          ...home.secrets,
          rotate: async (name: string, to: { newValue: string }) => {
            atStore.push(...onRecord(home));
            await home.secrets.rotate(name, to);
            // The process ends here: nothing after this runs.
            await new Promise(() => undefined);
          },
        };
        const minting = refresh({ ...home, secrets: stopped });
        while (atStore.length === 0) await Bun.sleep(5);
        expect(atStore).toMatchObject([{ binding: "app", ending: true, placing: true }]);
        void minting;
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
        const token = fake.issuedTokens()[0]?.token as string;
        while (
          (await home.secrets.get(`github-lease.${onRecord(home)[0]?.id}`).catch(() => "")) !==
          token
        )
          await Bun.sleep(5);
        const later = { ...home, ports: { ...home.ports, now: () => Date.now() + 5 * 60 * 1000 } };
        expect((await endLeases(later, {}, folders(home))).ended).toHaveLength(1);
        expect(fake.revokedTokens()).toEqual([token]);
        expect(onRecord(home)).toEqual([]);
      }),
  );

  slow(
    "a token that could not be placed, and that GitHub did not confirm over, stays on record until it is",
    () =>
      on({}, async (seeded, fake) => {
        const keys = join(seeded.harnessDir, LEASE_DIR);
        mkdirSync(dirname(keys), { recursive: true });
        symlinkSync(tempRoot("github-elsewhere-"), keys);
        const { home, stop } = interrupting(seeded, {
          match: REVOKE,
          answer: () => new Response(null, { status: 503 }),
        });
        const [failed] = (await refresh(home)).failed;
        expect(failed?.why).toContain("could not be written under the harness");
        expect(failed?.why).toContain(`it is valid until ${timeOf(fake.issuedTokens()[0])}`);
        expect(onRecord(home)).toMatchObject([{ ending: true }]);
        stop();
        expect((await endLeases(home, {}, [])).ended).toHaveLength(1);
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        expect(onRecord(home)).toEqual([]);
      }),
  );

  slow("a token that ran out stays on record until its stored value is deleted", async () => {
    let now = T0;
    await on({ now: () => now }, async (home) => {
      await refresh(home);
      now = T0 + 2 * 60 * 60 * 1000;
      const locked = {
        ...home.secrets,
        storeOf: async () => "keychain" as const,
        delete: () => Promise.reject(new Error("the store is locked")),
      };
      await endLeases({ ...home, secrets: locked }, {}, folders(home));
      expect(onRecord(home)).toHaveLength(1);
      await endLeases(home, {}, folders(home));
      expect(onRecord(home)).toEqual([]);
    });
  });

  slow(
    "names only the harness's own file holds are one failure, and cost no look at Home's log",
    () =>
      on({}, async (home, fake) => {
        await unrecord(home);
        const path = join(home.harnessDir, connectionBindingsFileOf(home.harnessDir));
        const file = JSON.parse(readFileSync(path, "utf8"));
        for (let i = 0; i < 200; i += 1) file.bindings[`made-up-${i}`] = file.bindings.app;
        writeFileSync(path, JSON.stringify(file));
        // A log that cannot be read would be the answer, if it were asked.
        writeFileSync(join(home.hangarRoot, "connections", "000001.jsonl"), "{");
        const before = fake.requests().length;
        const answer = await refresh(home);
        expect(answer.failed).toHaveLength(1);
        expect(answer.failed[0]).toMatchObject({
          binding: "app, made-up-0, made-up-1, made-up-10, made-up-100 and 196 more",
          why: expect.stringContaining("Home has no record of these bindings"),
        });
        expect(fake.requests()).toHaveLength(before);
      }),
  );

  const records: readonly [string, (home: TestHome) => { repoId: number; repo: string }][] = [
    [
      "names another repository id",
      (home) => ({ repoId: home.extraRepos[0]?.id as number, repo: home.repo.fullName }),
    ],
    [
      "names another repository",
      (home) => ({
        repoId: home.repo.id,
        repo: home.extraRepos[0]?.fullName as string,
      }),
    ],
  ];
  for (const [what, other] of records) {
    slow(`a record on both sides that ${what} than its connection's own mints nothing`, () =>
      on({ extraRepos: ["acme/secret"] }, async (home, fake) => {
        const { repoId, repo } = other(home);
        await writeHomeInstallationBinding(home.hangarRoot, {
          harness: HARNESS_ID,
          name: "app",
          binding: { connection: home.repo.con, repoId, repo, scope: "propose" },
        });
        const path = join(home.harnessDir, connectionBindingsFileOf(home.harnessDir));
        const file = JSON.parse(readFileSync(path, "utf8"));
        file.bindings.app.repo = repo;
        file.bindings.app.credentialRef.repoId = repoId;
        writeFileSync(path, JSON.stringify(file));
        const answer = await refresh(home);
        expect(answer.failed[0]?.why).toBe(
          `This repository's connection does not match what was bound. Bind it again: crewhaus repo bind app ${home.repo.con}`,
        );
        expect(fake.issuedTokens()).toEqual([]);
      }),
    );
  }
});
