/**
 * A Home with one converted app, one installation and one bound repository, against
 * `fakeGitHub`: the fixture the lease and Home tests share. Test-only.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONNECTION_KINDS, mintId } from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  type ConnectionLine,
  type ConnectionRecord,
  appendConnection,
  connectionSubjectDigest,
  foldConnections,
  readConnectionBindings,
  readSubjects,
  writeConnectionBindings,
  writeHomeInstallationBinding,
  writeSubjects,
} from "@crewhaus/control-records";
import { type HomeSecrets, createHomeSecrets } from "@crewhaus/secrets-manager";
import type { FakeGitHub } from "service-fakes";
import { type GithubPorts, convertManifest } from "./api";
import { completeConversion, createAppRecord, storeConverted, syncApp } from "./home";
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

/** The text of a page of Home's as a person reads it, whatever characters it had to escape. */
export const shownOn = (html: string): string =>
  html
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** `text` as it stands inside JSON: each backslash of a Windows path is two there. */
export const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);

export type TestHome = {
  readonly hangarRoot: string;
  readonly harnessDir: string;
  readonly secrets: HomeSecrets;
  readonly ports: GithubPorts & {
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

/** What a fetch to the fake may be made to do, for one kind of request. */
export type Interrupt = {
  readonly match: (method: string, path: string) => boolean;
  /** Answer this instead of asking the fake. */
  readonly answer?: () => Response;
  /** Run this once the fake has answered, before the caller sees the answer. */
  readonly after?: () => Promise<void>;
};

/** The seeded Home with one kind of request interrupted, until `stop` is called. */
export function interrupting(home: TestHome, what: Interrupt) {
  let on = true;
  const ports = {
    ...home.ports,
    fetch: async (input: string, init: RequestInit): Promise<Response> => {
      const hit = on && what.match(init.method ?? "GET", new URL(input).pathname);
      if (hit && what.answer !== undefined) return what.answer();
      const answered = await fetch(input, init);
      if (hit && what.after !== undefined) await what.after();
      return answered;
    },
  };
  return {
    home: { ...home, ports } as TestHome,
    stop: () => {
      on = false;
    },
  };
}

/** When a token the fake issued runs out, as GitHub writes it. */
export const timeOf = (issued: { readonly expiresAt: number } | undefined): string =>
  new Date(issued?.expiresAt ?? Number.NaN).toISOString();

export const REVOKE = (method: string, path: string): boolean =>
  method === "DELETE" && path === "/installation/token";
export const MINT = (method: string, path: string): boolean =>
  method === "POST" && path.endsWith("/access_tokens");

/** The seeded binding, recorded again on both sides at `scope`, as a person's bind does. */
export async function rebindAt(home: TestHome, scope: "read" | "propose"): Promise<void> {
  const read = readConnectionBindings(home.harnessDir);
  if (read.state !== "present") throw new Error("no bindings");
  const { con, id, fullName } = home.repo;
  await writeHomeInstallationBinding(home.hangarRoot, {
    harness: HARNESS_ID,
    name: "app",
    binding: { connection: con, repoId: id, repo: fullName, scope },
  });
  await writeConnectionBindings(
    home.harnessDir,
    {
      set: "app",
      binding: { ...(read.file.bindings["app"] as ConnectionBinding), scope },
    },
    { expectedRev: read.file.rev },
  );
}

/** An app of one GitHub server, as {@link twoServers} connects it. */
export type AppOnServer = {
  readonly fake: FakeGitHub;
  readonly host: string;
  readonly con: string;
  readonly appId: number;
  /** Its repository's connection, and the name one harness binds it under. */
  readonly repoCon: string;
  readonly binding: string;
};

/**
 * One Home with an app on each of two GitHub servers, through the calls Home makes. Each fake
 * counts from the same number, so the two servers give their apps, installations and
 * repositories the same ones. One harness binds each app's `acme/widgets`.
 */
export async function twoServers(fakes: readonly [FakeGitHub, FakeGitHub]) {
  const hangarRoot = tempRoot("github-two-home-");
  const harnessDir = tempRoot("github-two-harness-");
  const hosts = ["one.example.com", "two.example.com"] as const;
  const at = (fake: FakeGitHub): GithubServer => ({ web: fake.url, api: fake.url });
  const home = {
    hangarRoot,
    secrets: await createHomeSecrets(hangarRoot),
    ports: {
      allowLoopback: true,
      serverFor: (host: string) => at(host === hosts[0] ? fakes[0] : fakes[1]),
    },
  };
  const connect = async (fake: FakeGitHub, host: string, binding: string): Promise<AppOnServer> => {
    const made = await createAppRecord(home, {
      owner: OWNER,
      host,
      access: "read",
      issuesWrite: false,
      webhooks: true,
      homeOrigin: "http://127.0.0.1:7777",
    });
    if (!made.ok) throw new Error(made.reason);
    const code = fake.submitManifest(
      { name: made.name, default_permissions: PRESETS.read },
      { login: "acme" },
    );
    const app = await convertManifest(home.ports, at(fake), code);
    await storeConverted(home, made.con, app);
    const done = await completeConversion(home, made.con, { id: app.id, slug: app.slug });
    if (!done.ok) throw new Error(done.reason);
    fake.install(app.id, { account: "acme", repos: ["acme/widgets"] });
    const synced = await syncApp(home, made.con);
    if (synced.problem !== undefined) throw new Error(synced.problem);
    const repo = repositoryUnder(hangarRoot, made.con);
    const { repoId, credentialRef } = repo;
    if (repoId === undefined || credentialRef === undefined) throw new Error("no installation");
    const fullName = "acme/widgets";
    await writeHomeInstallationBinding(hangarRoot, {
      harness: HARNESS_ID,
      name: binding,
      binding: { connection: repo.id, repoId, repo: fullName, scope: "read" },
    });
    const read = readConnectionBindings(harnessDir);
    await writeConnectionBindings(
      harnessDir,
      {
        set: binding,
        binding: {
          connection: repo.id,
          kind: "repository",
          provider: "github",
          scope: "read",
          repo: fullName,
          credentialRef,
          boundAt: AT,
          boundBy: OWNER,
        },
      },
      { expectedRev: read.state === "present" ? read.file.rev : 0 },
    );
    return { fake, host, con: made.con, appId: app.id, repoCon: repo.id, binding };
  };
  const one = await connect(fakes[0], hosts[0], "first");
  const two = await connect(fakes[1], hosts[1], "second");
  return { home, harnessDir, one, two };
}

/** The one repository recorded under an app's installation. */
function repositoryUnder(hangarRoot: string, app: string): ConnectionRecord {
  const fold = foldConnections(hangarRoot, { cap: 100, kinds: CONNECTION_KINDS });
  const all = fold.ok ? fold.connections : [];
  const installation = all.find((c) => c.kind === "github-installation" && c.app === app);
  const found = all.filter((c) => c.kind === "repository" && c.installation === installation?.id);
  if (found[0] === undefined || found.length > 1) throw new Error("not one repository");
  return found[0];
}

/** Seed the Home: `access` is the app's preset, `scope` the binding's. */
export async function seedHome(
  fake: FakeGitHub,
  opts: {
    readonly access?: "read" | "propose";
    readonly scope?: "read" | "propose";
    readonly now?: () => number;
    /** A Home and a harness it lists already; a fresh pair by default. */
    readonly at?: {
      readonly hangarRoot: string;
      readonly harnessDir: string;
      readonly harness: string;
    };
    /** More repositories the installation covers, each with its own connection, unbound. */
    readonly extraRepos?: readonly string[];
  } = {},
): Promise<TestHome> {
  const hangarRoot = opts.at?.hangarRoot ?? tempRoot("github-home-");
  const harnessDir = opts.at?.harnessDir ?? tempRoot("github-harness-");
  const harness = opts.at?.harness ?? HARNESS_ID;
  // A harness is there by its spec, not by the folder Home's records make in it.
  const spec = join(harnessDir, "crewhaus.yaml");
  if (!existsSync(spec)) writeFileSync(spec, "name: widgets\ntarget: cli\n");
  // A Home that has an app already gets another one.
  const rev = (): number => {
    const names = readSubjects(hangarRoot);
    return names.state === "present" ? names.rev : 0;
  };
  const secrets = await createHomeSecrets(hangarRoot);
  const server = { web: fake.url, api: fake.url };
  const ports = {
    allowLoopback: true,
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
  const appCon = mintId("con");
  await storeAppSecrets(secrets, appCon, {
    pem: converted.pem,
    webhook: converted.webhookSecret,
    clientId: converted.clientId,
    clientSecret: converted.clientSecret,
  });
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
    rev(),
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
  await writeSubjects(
    hangarRoot,
    { con: instCon, subject: { label: "acme", login: "acme", host: "github.com" } },
    rev(),
  );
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
    rev(),
  );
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
      rev(),
    );
    extra.push({ con, id, fullName: other });
  }
  // What a person's bind records on Home's side.
  await writeHomeInstallationBinding(hangarRoot, {
    harness,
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
