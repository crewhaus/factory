/**
 * A Home with one converted app, one installation and one bound repository, against
 * `fakeGitHub`: the fixture the lease and Home tests share. Test-only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ConnectionLine,
  appendConnection,
  connectionSubjectDigest,
  writeConnectionBindings,
  writeHomeInstallationBinding,
  writeSubjects,
} from "@crewhaus/control-records";
import { type Secrets, createHomeSecrets } from "@crewhaus/secrets-manager";
import type { FakeGitHub } from "service-fakes";
import { type GithubPorts, convertManifest } from "./api";
import { type GithubServer, PRESETS } from "./manifest";
import { storeAppSecrets } from "./secrets";

export const OWNER = mintId("prn");
/** The seeded harness's id, as Home's registry would list it. */
export const HARNESS_ID = "hrn_0123456789abcdef";
const AT = "2026-12-09T12:00:00.000Z";

const made: string[] = [];
export function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
export function removeRoots(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

export type TestHome = {
  readonly hangarRoot: string;
  readonly harnessDir: string;
  readonly secrets: Secrets;
  readonly ports: GithubPorts & {
    readonly server: GithubServer;
    readonly serverFor: (host: string) => GithubServer;
  };
  readonly app: { readonly con: string; readonly appId: number; readonly webhookSecret: string };
  readonly installation: { readonly con: string; readonly id: number };
  readonly repo: { readonly con: string; readonly id: number; readonly fullName: string };
  readonly extraRepos: readonly {
    readonly con: string;
    readonly id: number;
    readonly fullName: string;
  }[];
};

async function line(
  root: string,
  over: Partial<ConnectionLine> & Pick<ConnectionLine, "id" | "kind" | "state">,
): Promise<ConnectionLine> {
  return {
    v: 1,
    at: AT,
    event: "added",
    provider: "github",
    owner: OWNER,
    subjectDigest: await connectionSubjectDigest(root, "github", over.id),
    ...over,
  };
}

/** Seed the Home: `access` is the app's preset, `scope` the binding's. */
export async function seedHome(
  fake: FakeGitHub,
  opts: {
    readonly access?: "read" | "propose";
    readonly scope?: "read" | "propose";
    readonly now?: () => number;
    /** More repositories the installation covers, each with its own connection, unbound. */
    readonly extraRepos?: readonly string[];
  } = {},
): Promise<TestHome> {
  const hangarRoot = tempRoot("github-home-");
  const harnessDir = tempRoot("github-harness-");
  const secrets = await createHomeSecrets(hangarRoot);
  const server = { web: fake.url, api: fake.url };
  const ports = {
    allowLoopback: true,
    server,
    // Every host is the fake: a test never reaches a real GitHub.
    serverFor: () => server,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
  const access = opts.access ?? "propose";
  const code = fake.submitManifest(
    { name: "CrewHaus for acme", default_permissions: PRESETS[access] },
    { login: "acme" },
  );
  const converted = await convertManifest(ports, server, code);
  await storeAppSecrets(secrets, converted.id, {
    pem: converted.pem,
    webhook: converted.webhookSecret,
    clientId: converted.clientId,
    clientSecret: converted.clientSecret,
  });
  const appCon = mintId("con");
  const appLine = await line(hangarRoot, {
    id: appCon,
    kind: "github-app",
    state: "creating",
    access,
    issuesWrite: false,
    webhooks: true,
  });
  await appendConnection(hangarRoot, appLine);
  await appendConnection(hangarRoot, {
    ...appLine,
    event: "state",
    state: "connected",
    appId: converted.id,
    accountId: converted.owner.id,
    accountType: "organization",
  });
  await writeSubjects(
    hangarRoot,
    {
      con: appCon,
      subject: {
        label: "CrewHaus for acme",
        host: "github.com",
        slug: converted.slug,
        login: "acme",
      },
    },
    0,
  );
  const fullName = "acme/widgets";
  const installationId = fake.install(converted.id, {
    account: "acme",
    repos: [fullName, ...(opts.extraRepos ?? [])],
  });
  const instCon = mintId("con");
  const instLine = await line(hangarRoot, {
    id: instCon,
    kind: "github-installation",
    state: "pending",
    app: appCon,
    installationId,
    selection: "selected",
    permissions: PRESETS[access],
  });
  await appendConnection(hangarRoot, instLine);
  await appendConnection(hangarRoot, { ...instLine, event: "state", state: "connected" });
  const repoId = fake.repoId(fullName);
  const repoCon = mintId("con");
  await appendConnection(
    hangarRoot,
    await line(hangarRoot, {
      id: repoCon,
      kind: "repository",
      state: "pending",
      installation: instCon,
      repoId,
      credentialRef: { kind: "installation", connection: instCon, repoId },
    }),
  );
  await writeSubjects(
    hangarRoot,
    { con: repoCon, subject: { label: fullName, repo: fullName, host: "github.com" } },
    1,
  );
  let subjectsRev = 2;
  const extra: { con: string; id: number; fullName: string }[] = [];
  for (const other of opts.extraRepos ?? []) {
    const id = fake.repoId(other);
    const con = mintId("con");
    await appendConnection(
      hangarRoot,
      await line(hangarRoot, {
        id: con,
        kind: "repository",
        state: "pending",
        installation: instCon,
        repoId: id,
        credentialRef: { kind: "installation", connection: instCon, repoId: id },
      }),
    );
    await writeSubjects(
      hangarRoot,
      { con, subject: { label: other, repo: other, host: "github.com" } },
      subjectsRev,
    );
    subjectsRev += 1;
    extra.push({ con, id, fullName: other });
  }
  // What a person's bind records on Home's side.
  await writeHomeInstallationBinding(hangarRoot, {
    harness: HARNESS_ID,
    name: "app",
    binding: { connection: repoCon, repoId, repo: fullName, scope: opts.scope ?? "propose" },
  });
  await writeConnectionBindings(
    harnessDir,
    {
      set: "app",
      binding: {
        connection: repoCon,
        kind: "repository",
        provider: "github",
        scope: opts.scope ?? "propose",
        repo: fullName,
        credentialRef: { kind: "installation", connection: instCon, repoId },
        boundAt: AT,
        boundBy: OWNER,
      },
    },
    { expectedRev: 0 },
  );
  return {
    hangarRoot,
    harnessDir,
    secrets,
    ports,
    app: { con: appCon, appId: converted.id, webhookSecret: converted.webhookSecret ?? "" },
    installation: { con: instCon, id: installationId },
    repo: { con: repoCon, id: repoId, fullName },
    extraRepos: extra,
  };
}
