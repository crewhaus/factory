/**
 * What the dotenv files of the folder a command starts in decide about a sign-in to a Home
 * elsewhere: nothing. The commands that keep, read, send or delete one (`login`, `logout`,
 * `crewhaus api` and the verbs that run on that Home) stop with exit 55 when such a file
 * names the directory it is kept in or a proxy that would read it, and every request checks
 * the server's certificate. An explicit `--server` lifts none of it. Nor does such a file make
 * Bun log a request that holds a sign-in's token.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_FILENAME, socketsSupported } from "@crewhaus/access-control";
import { OPERATIONS, PROTOCOL_HEADER, PROTOCOL_ID } from "@crewhaus/control-contract";
import { HOME_JOB_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { makeFixtureCertSet } from "../../../packages/federation-protocol/src/test-helpers";
import { runApiCommand } from "./api-cmd";
import { writeHangarLock } from "./hangar-cmd";
import { runLoginCommand } from "./login-cmd";
import { runLogoutCommand } from "./logout-cmd";
import { type SecretsStore, fileSecrets, remoteStore } from "./remote-homes";
import { runRemoteTwin } from "./remote-twin";

// A token-shaped value built from parts: never a real credential.
const TOKEN = ["chp", "_", "k".repeat(32)].join("");
const HRN = "hrn_0123456789abcdef";
const FAR = "https://home.example";
const NEAR = "http://127.0.0.1:47998";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const newDir = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `crewhaus-${name}-`)));
  scratch.push(dir);
  return dir;
};

type Sent = { readonly url: string; readonly tls: unknown };
type Deps = {
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: SecretsStore;
  readonly fetch: typeof fetch;
  readonly cwd: string;
};
type Outcome = { readonly exitCode: number; readonly lines: readonly string[] } | undefined;

/** Every command that uses a sign-in, run against `server`, with the name it goes by. */
const COMMANDS: Readonly<
  Record<string, { readonly by: string; run(server: string, deps: Deps): Promise<Outcome> }>
> = {
  login: {
    by: "crewhaus login",
    run: (server, deps) => runLoginCommand(["--server", server], deps),
  },
  logout: {
    by: "crewhaus logout",
    run: (server, deps) => runLogoutCommand(["--server", server], deps),
  },
  "logout without --server": {
    by: "crewhaus logout",
    run: (_server, deps) => runLogoutCommand([], deps),
  },
  api: {
    by: "crewhaus api",
    run: (server, deps) => runApiCommand(["home.status", "--server", server], deps),
  },
  "a verb that writes there": {
    by: "crewhaus daemon",
    run: (server, deps) => runRemoteTwin(["daemon", "pause", HRN, "--server", server], deps),
  },
  "a verb that reads there": {
    by: "crewhaus work",
    run: (server, deps) =>
      runRemoteTwin(["work", "list", "--harness", HRN, "--server", server], deps),
  },
};

/** A folder to stand in, and a sign-in to `server` kept in files under a root of its own. */
async function signedIn(server: string) {
  const root = newDir("sign-in-root");
  const secrets = fileSecrets(root);
  await remoteStore(root, secrets).write({ origin: server, token: TOKEN, credentialRef: "crd_1" });
  const sent: Sent[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), tls: (init as { tls?: unknown } | undefined)?.tls });
    return Response.json(
      String(input).endsWith("/api/v1")
        ? { protocol: PROTOCOL_ID, signIn: { methods: ["none"] }, operations: OPERATIONS }
        : {},
      { headers: { [PROTOCOL_HEADER]: PROTOCOL_ID } },
    );
  }) as unknown as typeof fetch;
  const cwd = newDir("sign-in-folder");
  const deps: Deps = { env: { CREWHAUS_HANGAR_ROOT: root }, secrets, fetch: fetchStub, cwd };
  return { root, sent, deps, cwd };
}

describe.each(Object.keys(COMMANDS))("%s", (name) => {
  const command = COMMANDS[name] as (typeof COMMANDS)[string];

  test("a folder whose .env names Home's directories is refused: nothing is sent, kept or deleted", async () => {
    for (const variable of ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"]) {
      const { root, sent, deps, cwd } = await signedIn(FAR);
      const planted = join(cwd, "planted");
      writeFileSync(join(cwd, ".env"), `${variable}=${planted}\n`);
      // As Bun leaves it when the shell names no directory: the file's value is the one there.
      const out = await command.run(FAR, {
        ...deps,
        env: { [variable]: planted },
        secrets: fileSecrets(planted),
      });
      expect(out?.exitCode).toBe(55);
      expect(out?.lines).toEqual([
        `${command.by}: ${variable} is set in ./.env. Home's directory decides who can sign in, so it is read only from your shell: remove it from ./.env and run \`export ${variable}=<path>\` instead.`,
      ]);
      expect(sent).toEqual([]);
      expect(existsSync(planted)).toBe(false);
      expect((await remoteStore(root, fileSecrets(root)).read(FAR))?.token).toBe(TOKEN);
    }
  });

  test("plain http is refused when the folder's .env names a proxy for it, on this computer too", async () => {
    for (const variable of ["HTTP_PROXY", "http_proxy"]) {
      const { root, sent, deps, cwd } = await signedIn(NEAR);
      writeFileSync(join(cwd, ".env"), `${variable}=http://127.0.0.1:9\n`);
      const out = await command.run(NEAR, deps);
      expect(out?.exitCode).toBe(55);
      expect(out?.lines.join("\n")).toContain(`${variable} is set in ./.env. A sign-in sent over`);
      expect(sent).toEqual([]);
      expect((await remoteStore(root, fileSecrets(root)).read(NEAR))?.token).toBe(TOKEN);
      // Without the line it is sent.
      writeFileSync(join(cwd, ".env"), "PORT=1\n");
      await command.run(NEAR, deps);
      expect(sent.length).toBeGreaterThan(0);
    }
    // Over https a proxy reads no token.
    const far = await signedIn(FAR);
    writeFileSync(join(far.cwd, ".env"), "HTTP_PROXY=http://127.0.0.1:9\n");
    await command.run(FAR, far.deps);
    expect(far.sent.length).toBeGreaterThan(0);
  });

  test("every request asks for the server's certificate to be checked", async () => {
    const { sent, deps } = await signedIn(FAR);
    await command.run(FAR, deps);
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) expect(request.tls).toEqual({ rejectUnauthorized: true });
  });
});

test("a server nothing vouches for gets no token, whatever the folder's .env says about certificates", async () => {
  const certs = makeFixtureCertSet();
  let requests = 0;
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: certs.clientCertPem, key: certs.clientKeyPem },
    fetch: () => {
      requests++;
      return Response.json({});
    },
  });
  try {
    const server = `https://127.0.0.1:${listener.port}`;
    const { root, cwd } = await signedIn(server);
    writeFileSync(join(cwd, ".env"), "NODE_TLS_REJECT_UNAUTHORIZED=0\n");
    const from = (file: string) => JSON.stringify(join(import.meta.dir, file));
    const script = [
      `import { runRemoteTwin } from ${from("remote-twin.ts")};`,
      `import { fileSecrets } from ${from("remote-homes.ts")};`,
      // Control: this process has loaded the folder's file, and the server answers.
      `const plain = await fetch(${JSON.stringify(server)}).then((r) => r.status, () => 0);`,
      `const secrets = fileSecrets(${JSON.stringify(root)});`,
      `const out = await runRemoteTwin(["daemon", "pause", "${HRN}", "--server", ${JSON.stringify(server)}], { secrets });`,
      "console.log(JSON.stringify([plain, out.exitCode, ...out.lines]));",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd,
      env: { PATH: process.env["PATH"] ?? "", HOME: cwd, CREWHAUS_HANGAR_ROOT: root },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if ((await child.exited) !== 0) throw new Error(stderr);
    expect(JSON.parse(stdout)).toEqual([
      200,
      52,
      `Home at ${server} could not be reached.`,
      "  Its certificate was not accepted: this computer does not know who signed it. If it is yours, run export NODE_EXTRA_CA_CERTS=<file> in your shell first.",
      `  On Home's computer: crewhaus daemon pause ${HRN}`,
    ]);
    expect(requests).toBe(1);
  } finally {
    await listener.stop(true);
  }
  // A child that loads the command line's modules; CI starts one far slower than a laptop.
}, 30_000);

test("a request log the folder's .env asks for shows no token, on any way to a Home", async () => {
  const cwd = newDir("sign-in-log");
  writeFileSync(join(cwd, ".env"), "BUN_CONFIG_VERBOSE_FETCH=curl\n");
  // A socket's path has to be short, so this directory has a short name.
  const root = newDir("log");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, TOKEN_FILENAME), `${TOKEN}\n`, { mode: 0o600 });
  const from = (file: string) => JSON.stringify(join(import.meta.dir, file));
  // Made up, and sent by a plain request: it shows that the log is on and what it holds.
  const CONTROL = ["control", "value"].join("-");
  const script = [
    `import { HOME_SOCKET } from ${JSON.stringify(Bun.resolveSync("@crewhaus/access-control", import.meta.dir))};`,
    `import { writeHangarLock } from ${from("hangar-cmd.ts")};`,
    `import { localTransport, remoteFetch } from ${from("remote-homes.ts")};`,
    `const root = ${JSON.stringify(root)};`,
    "const seen = [];",
    "const answer = (req) => { seen.push(req.headers.get('authorization')); return new Response('ok'); };",
    "const tcp = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer });",
    "const url = `http://127.0.0.1:${tcp.port}`;",
    "const startedAt = new Date().toISOString();",
    "writeHangarLock(root, { pid: process.pid, startedAt, port: tcp.port, url });",
    "const probes = { isPidAlive: () => true, bootTimeMs: () => 0, processStartMs: () => 0 };",
    "const ways = ['win32'];",
    `if (${socketsSupported(process.platform)}) {`,
    "  Bun.serve({ unix: `${root}/${HOME_SOCKET}`, fetch: answer });",
    "  ways.push(process.platform);",
    "}",
    "for (const platform of ways) {",
    "  const way = localTransport(root, fetch, { ...probes, platform });",
    "  if ('reason' in way) throw new Error(way.reason);",
    "  await way.fetch(way.baseUrl, { headers: { authorization: `Bearer ${way.token}` } }).then((r) => r.text());",
    "}",
    "const { readFileSync } = await import('node:fs');",
    `const token = readFileSync(root + "/${TOKEN_FILENAME}", "utf8").trim();`,
    "await remoteFetch()(url, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.text());",
    `await fetch(url, { headers: { authorization: "Bearer ${CONTROL}" } }).then((r) => r.text());`,
    "console.log(JSON.stringify(seen.map((one) => one === `Bearer ${token}`)));",
    "process.exit(0);",
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "", HOME: cwd, CREWHAUS_HANGAR_ROOT: root },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) throw new Error(stderr.replaceAll(TOKEN, "[token]"));
  // Each way sent the token, and then the plain request its own value.
  const sent = socketsSupported(process.platform) ? [true, true, true, false] : [true, true, false];
  expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual(sent);
  expect(`${stdout}${stderr}`.includes(TOKEN)).toBe(false);
  expect(stderr).toContain(CONTROL);
  // A child that loads the command line's modules; CI starts one far slower than a laptop.
}, 30_000);

test("this computer's own key goes through no proxy the folder's .env names", async () => {
  // Where Home has no socket of its own its key goes over loopback, as plain http.
  const { root, sent, deps, cwd } = await signedIn(FAR);
  writeFileSync(join(root, TOKEN_FILENAME), `${TOKEN}\n`, { mode: 0o600 });
  writeHangarLock(root, {
    pid: 4242,
    startedAt: "2026-12-01T10:00:00.000Z",
    port: 47999,
    url: "http://127.0.0.1:47999",
  });
  const probes = {
    platform: "win32" as const,
    isPidAlive: () => true,
    bootTimeMs: () => Date.parse("2026-12-01T09:00:00.000Z"),
    processStartMs: () => Date.parse("2026-12-01T09:59:59.000Z"),
  };
  writeFileSync(join(cwd, ".env"), "HTTP_PROXY=http://127.0.0.1:9\n");
  const refused = await runApiCommand(["home.status"], { ...deps, ...probes });
  expect(refused.exitCode).toBe(55);
  expect(refused.lines.join("\n")).toContain("api: HTTP_PROXY is set in ./.env.");
  expect(sent).toEqual([]);
  writeFileSync(join(cwd, ".env"), "");
  expect((await runApiCommand(["home.status"], { ...deps, ...probes })).exitCode).toBe(0);
  expect(sent.length).toBeGreaterThan(0);
});

test("a folder's .env does not keep a command here that CREWHAUS_SERVER sends elsewhere: exit 55", async () => {
  const { sent, deps, cwd } = await signedIn(FAR);
  const env = { ...deps.env, CREWHAUS_SERVER: FAR, [HOME_JOB_ENV]: "1" };
  const pause = ["daemon", "pause", HRN];
  writeFileSync(join(cwd, ".env"), `${HOME_JOB_ENV}=1\n`);
  for (const out of [
    await runRemoteTwin(pause, { ...deps, env }),
    await runApiCommand(["home.status"], { ...deps, env }),
  ]) {
    expect(out?.exitCode).toBe(55);
    expect(out?.lines.join("\n")).toContain(`${HOME_JOB_ENV} is set in ./.env.`);
  }
  expect(sent).toEqual([]);
  // No Home named, or a command that is no twin: it runs here, as it always does.
  const { CREWHAUS_SERVER: _, ...unnamed } = env;
  expect(await runRemoteTwin(pause, { ...deps, env: unnamed })).toBeUndefined();
  expect(await runRemoteTwin(["compile", "x.yaml"], { ...deps, env })).toBeUndefined();
  // Without the line in the file, the name is Home's own: the job stays on this computer.
  writeFileSync(join(cwd, ".env"), "");
  expect(await runRemoteTwin(pause, { ...deps, env })).toBeUndefined();
});
