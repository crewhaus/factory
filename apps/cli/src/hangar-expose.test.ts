import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAccessSetUp, localActorOf, writeOwnerBlock } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  foldStates,
  writeSubjects,
} from "@crewhaus/control-records";
import { ingressSetBody, workspaceCommandsLedger } from "@crewhaus/control-service";
import { type FakeCloudflare, fakeCloudflare } from "../../../packages/service-fakes/src/index";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runHangarCommand } from "./hangar-cmd";
import { type ExposeDeps, runHangarExpose } from "./hangar-expose";
import { NOT_THE_HOME_OWNER } from "./owner-check";

const HOST = "hooks.example.test";
const TUNNEL = "crewhaus-hooks-example-test";
const ME = { username: "max", hostname: "studio" };
const OPEN = ["--hostname", HOST, "--zone", "example.test"];

let cf: FakeCloudflare;
let base: string;
let hangarRoot: string;
let folder: string;
const terminal: string[] = [];
const warned: string[] = [];
let warnSpies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  cf = fakeCloudflare();
  base = mkdtempSync(join(tmpdir(), "hangar-expose-"));
  hangarRoot = join(base, "hangar");
  folder = join(base, "work");
  mkdirSync(hangarRoot, { recursive: true });
  mkdirSync(folder, { recursive: true });
  terminal.length = 0;
  warned.length = 0;
  const keep = (...parts: unknown[]) => void warned.push(parts.map(String).join(" "));
  warnSpies = (["warn", "error", "log"] as const).map((level) =>
    spyOn(console, level).mockImplementation(keep),
  );
});
afterEach(async () => {
  for (const spy of warnSpies) spy.mockRestore();
  await cf.stop();
  rmSync(base, { recursive: true, force: true });
});

const envOf = (over: Record<string, string | undefined> = {}) => ({
  HOME: base,
  CREWHAUS_HANGAR_ROOT: hangarRoot,
  CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
  CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
  CLOUDFLARE_API_TOKEN: cf.apiToken,
  ...over,
});
const run = (argv: readonly string[], over: ExposeDeps = {}) =>
  runHangarExpose(argv, {
    env: envOf(),
    cwd: folder,
    identity: ME,
    cloudflare: { apiBase: cf.apiBase },
    terminal: (line) => terminal.push(line),
    stdinIsTTY: false,
    stdoutIsTTY: true,
    prompt: () => undefined,
    probePort: async () => true,
    ...over,
  });

const settingsFile = () => join(hangarRoot, "settings.json");
const settings = (): Record<string, unknown> => JSON.parse(readFileSync(settingsFile(), "utf8"));
const receipts = () => {
  const fold = foldStates(workspaceCommandsLedger(hangarRoot));
  if (!fold.ok) throw new Error(fold.reason);
  return [...fold.objects.values()]
    .map((o) => o.record as Record<string, unknown>)
    .filter((r) => r["kind"] === "home.ingress.set");
};
const writes = () => cf.requests().filter((r) => r.method !== "GET").length;
const tokenAsked = () => cf.requests().filter((r) => r.path.endsWith("/token")).length;
/** Every file under a folder, as text. */
const textUnder = (dir: string): string =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
    .join("\n");

/** A GitHub App on Home's records. */
async function app(webhooks: boolean, label: string): Promise<string> {
  const con = mintId("con");
  const line = {
    v: 1 as const,
    at: "2026-12-09T12:00:00.000Z",
    id: con,
    event: "added" as const,
    state: "creating" as const,
    kind: "github-app" as const,
    provider: "github" as const,
    owner: mintId("prn"),
    subjectDigest: await connectionSubjectDigest(hangarRoot, "github", `app:${con}`),
    access: "read" as const,
    issuesWrite: false,
    webhooks,
  };
  await appendConnection(hangarRoot, line);
  await appendConnection(hangarRoot, { ...line, event: "state", state: "connected", appId: 42 });
  const subject = { label, host: "github.com", slug: label.toLowerCase() };
  const done = await writeSubjects(hangarRoot, { con, subject }, subjects++);
  if (!done.ok) throw new Error("the app's name was not kept");
  return con;
}
let subjects = 0;
beforeEach(() => {
  subjects = 0;
});

describe("opening the address", () => {
  test("one command makes the tunnel, its two rules, the DNS record and Home's setting", async () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ links: { baseUrl: "https://home.example.test" } }),
    );
    const theirs = [
      { hostname: "*.example.test", service: "http://127.0.0.1:9000" },
      { service: "http://127.0.0.1:9001" },
    ];
    const tunnel = cf.tunnel(TUNNEL, { config: { ingress: theirs } });
    const busy = new Set([4210, 4211]);
    const out = await run(OPEN, { probePort: async (port) => !busy.has(port) });
    expect(out.exitCode).toBe(0);
    expect(cf.configurationOf(tunnel.id).config).toEqual({
      ingress: [
        { hostname: HOST, path: "^/hooks/", service: "http://127.0.0.1:4212" },
        { hostname: HOST, service: "http_status:404" },
        ...theirs,
      ],
    });
    expect(cf.records()).toMatchObject([
      { type: "CNAME", name: HOST, content: `${tunnel.id}.cfargotunnel.com` },
    ]);
    const ingress = { publicUrl: `https://${HOST}`, port: 4212, tunnel: TUNNEL };
    expect(settings()).toEqual({ links: { baseUrl: "https://home.example.test" }, ingress });
    const [receipt] = receipts();
    expect(receipt).toMatchObject({
      state: "succeeded",
      target: "home/settings/ingress",
      via: "cli",
    });
    expect(JSON.stringify(receipt?.["effects"])).toContain("in the zone example.test");
    expect(ingressSetBody(ingress)).toEqual({ hostname: HOST, tunnel: TUNNEL, port: 4212 });
    const said = out.lines.join("\n");
    expect(said).toContain(`https://${HOST}`);
    expect(said).toContain("Only /hooks/ answers there");
    expect(said).toContain("crewhaus github status");
    expect(said).toContain("crewhaus hangar expose --off");

    // Again, with the port in use now that Home listens on it: the same port, and no write.
    const wrote = writes();
    const again = await run([...OPEN, "--json"], { probePort: async () => false });
    expect(again.exitCode).toBe(0);
    expect(writes()).toBe(wrote);
    expect(settings()["ingress"]).toEqual(ingress);
    expect(JSON.parse(again.lines.join("\n"))).toMatchObject({
      receipt: { state: "succeeded" },
      address: `https://${HOST}`,
      tunnel: TUNNEL,
      port: 4212,
      connector: "needed",
    });
  });

  test("names are lower-cased, a tunnel can be named, and one with a connector asks for no command", async () => {
    cf.tunnel("My.Tunnel", { status: "healthy" });
    const out = await run([
      "--hostname",
      "Hooks.Example.TEST",
      "--zone",
      "EXAMPLE.test",
      "--tunnel",
      "My.Tunnel",
    ]);
    expect(out.exitCode).toBe(0);
    expect(settings()["ingress"]).toMatchObject({
      publicUrl: `https://${HOST}`,
      tunnel: "My.Tunnel",
    });
    expect(out.lines.join("\n")).toContain(
      "has a connector already. It has to run on this computer",
    );
    expect(tokenAsked()).toBe(0);
    expect(terminal).toEqual([]);
  });

  test("the connector's token reaches the terminal, and nothing that is returned or kept", async () => {
    const out = await run(OPEN);
    const [tunnel] = cf.tunnels();
    const connector = cf.connectorToken(tunnel?.id as string);
    expect(terminal.join("\n")).toContain(`cloudflared tunnel run --token ${connector}`);
    expect(terminal.join("\n")).not.toContain(cf.apiToken);
    expect(tokenAsked()).toBe(1);
    const json = await run([...OPEN, "--json"]);
    const piped = await run(OPEN, { stdoutIsTTY: false });
    // Neither of those two asked for it.
    expect(tokenAsked()).toBe(1);
    expect(piped.lines.join("\n")).toContain("Run the same command in a terminal");
    expect(existsSync(settingsFile())).toBe(true);
    const everywhere = [
      ...out.lines,
      ...json.lines,
      ...piped.lines,
      ...warned,
      textUnder(base),
    ].join("\n");
    expect(everywhere).toContain(HOST);
    expect(everywhere).not.toContain(connector);
    expect(everywhere).not.toContain(cf.apiToken);
    expect(everywhere).not.toContain("--token");
  });

  test("a connector command that cannot be made is said, and the address stays set", async () => {
    cf.refuse((_method, path) => path.endsWith("/token"));
    const out = await run(OPEN);
    expect(out.exitCode).toBe(0);
    expect(terminal).toEqual([]);
    expect(out.lines.join("\n")).toContain("The command for it could not be made");
    expect(settings()["ingress"]).toMatchObject({ publicUrl: `https://${HOST}` });
  });

  test("a failure half way opens nothing here, says what was done, and the same command finishes", async () => {
    cf.refuse((method, path) => method === "POST" && path.endsWith("/dns_records"));
    const failed = await run(OPEN);
    expect(failed.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
    const said = failed.lines.join("\n");
    expect(said).toContain("Fix: ");
    expect(said).toContain(`tunnel "${TUNNEL}", created`);
    expect(said).toContain("Run the same command again");
    expect(existsSync(settingsFile())).toBe(false);
    expect(receipts()).toMatchObject([{ state: "failed" }]);
    cf.refuse(undefined);
    expect((await run(OPEN)).exitCode).toBe(0);
    expect(settings()["ingress"]).toMatchObject({ publicUrl: `https://${HOST}` });
    expect(cf.tunnels()).toHaveLength(1);
  });

  test("a failure half way says where the address may lead by then, and what is left of it", async () => {
    cf.refuse((method, path) => method === "POST" && path.endsWith("/dns_records"));
    const said = (await run(OPEN)).lines.join("\n");
    expect(said).toContain(
      `Until these are gone, https://${HOST}/hooks/ can lead to port 4210 of this computer`,
    );
    expect(said).toContain(`the two rules for ${HOST} in the tunnel ${TUNNEL}`);
    expect(said).toContain(`the DNS record ${HOST}`);
    // Home has no address, and does not say that nothing is left.
    const off = await run(["--off", "--json"]);
    expect(JSON.parse(off.lines.join("\n"))).toMatchObject({ address: null, left: null });
    expect((await run(["--off"])).lines.join("\n")).toContain("its receipt names it");
    expect(JSON.stringify(receipts()[0]?.["effects"])).toContain(`rules for ${HOST}`);
  });

  test("a failure before any rule is written names nothing that is left; one with no answer does", async () => {
    cf.refuse((method) => method === "PUT");
    expect((await run(OPEN)).lines.join("\n")).not.toContain("Until these are gone");
    cf.refuse(undefined);
    const silent = (async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") throw new Error("the connection was lost");
      return fetch(url, init);
    }) as unknown as typeof fetch;
    const lost = await run(OPEN, { cloudflare: { apiBase: cf.apiBase, fetchImpl: silent } });
    expect(lost.lines.join("\n")).toContain("Until these are gone");
  });

  test("an address set already is kept, and not called left over, when changing it fails", async () => {
    expect((await run(OPEN)).exitCode).toBe(0);
    const kept = settings();
    const [tunnel] = cf.tunnels();
    // Its rule went to another port since, so the same command writes the rules again.
    writeOwnerBlock(hangarRoot, "ingress", { ...(kept["ingress"] as object), port: 4215 });
    cf.refuse((method) => method === "PUT");
    const out = await run(OPEN);
    expect(out.exitCode).not.toBe(0);
    expect(out.lines.join("\n")).toContain("Home keeps the address as it was.");
    expect(out.lines.join("\n")).not.toContain("Until these are gone");
    cf.refuse(undefined);
    expect((await run(OPEN)).exitCode).toBe(0);
    expect(JSON.stringify(cf.configurationOf(tunnel?.id as string).config)).toContain(":4215");
  });

  test("what somebody changed while it ran stands: --off, or another address", async () => {
    const other = { publicUrl: "https://other.example.test", port: 4216, tunnel: "other" };
    const set = { publicUrl: `https://${HOST}`, port: 4210, tunnel: TUNNEL };
    // Changed as the DNS record is asked for, after every check but the last.
    const during = (change: () => unknown) =>
      (async (url: string, init?: RequestInit) => {
        const answer = await fetch(url, init);
        if (init?.method === "POST" && url.endsWith("/dns_records")) await change();
        return answer;
      }) as unknown as typeof fetch;
    const NEW = ["--hostname", "new.example.test", "--zone", "example.test"];
    for (const [before, argv, change, after] of [
      [set, NEW, () => run(["--off"]), undefined],
      [undefined, OPEN, () => writeOwnerBlock(hangarRoot, "ingress", other), other],
    ] as const) {
      writeOwnerBlock(hangarRoot, "ingress", before);
      const out = await run(argv, {
        cloudflare: { apiBase: cf.apiBase, fetchImpl: during(change) },
      });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
      const said = out.lines.join("\n");
      expect(said).toContain("was changed while this ran");
      expect(said).toContain(`Until these are gone, https://${argv[1]}/hooks/ still leads to port`);
      expect(said).toContain(`the DNS record ${argv[1]}`);
      expect(settings()["ingress"]).toEqual(after as never);
      expect(receipts().filter((r) => r["state"] === "failed").length).toBeGreaterThan(0);
    }
  });

  test("a change made while the token was typed stops it before anything is written", async () => {
    const out = await run(OPEN, {
      env: envOf({ CLOUDFLARE_API_TOKEN: undefined }),
      stdinIsTTY: true,
      hideInput: () => () => undefined,
      readLine: async () => {
        writeOwnerBlock(hangarRoot, "ingress", { publicUrl: "https://b.example.test", port: 4211 });
        return cf.apiToken;
      },
    });
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(writes()).toBe(0);
    expect(settings()["ingress"]).toMatchObject({ publicUrl: "https://b.example.test" });
  });

  test("an address another running Home has is refused, and this Home's own is not", async () => {
    const rules = (port: number) => ({
      ingress: [
        { hostname: HOST, path: "^/hooks/", service: `http://127.0.0.1:${port}` },
        { hostname: HOST, service: "http_status:404" },
        { service: "http_status:404" },
      ],
    });
    const tunnel = cf.tunnel(TUNNEL, { status: "healthy", config: rules(4215) });
    const out = await run(OPEN);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(out.lines.join("\n")).toContain("already leads to a Home, on port 4215");
    expect([writes(), receipts().length, existsSync(settingsFile())]).toEqual([0, 0, false]);
    // Set by hand to another port, with or without the tunnel's name: the rule follows.
    writeOwnerBlock(hangarRoot, "ingress", { publicUrl: `https://${HOST}`, port: 4217 });
    expect((await run(OPEN)).exitCode).toBe(0);
    expect(cf.configurationOf(tunnel.id).config).toEqual(rules(4217));
  });

  test("what Cloudflare says is shown without what a terminal would act on", async () => {
    const [esc, bell] = [String.fromCharCode(27), String.fromCharCode(7)];
    const fetchImpl = (async () =>
      Response.json(
        { success: false, errors: [{ code: 1, message: `no${esc}]0;title${bell}${esc}[2J` }] },
        { status: 400 },
      )) as unknown as typeof fetch;
    const out = await run(OPEN, { cloudflare: { apiBase: cf.apiBase, fetchImpl } });
    expect(out.exitCode).not.toBe(0);
    const said = out.lines.join("\n");
    expect(said).toContain("title");
    expect([said.includes(esc), said.includes(bell)]).toEqual([false, false]);
  });

  test("a connector token that is more than a token never becomes a command", async () => {
    // No id the answer prints holds a u, an i or an o.
    for (const bad of ["uio; rm -x", "uio def", "$(uio)", "uio\ndef"]) {
      const fetchImpl = (async (url: string, init?: RequestInit) =>
        url.endsWith("/token")
          ? Response.json({ success: true, errors: [], messages: [], result: bad })
          : fetch(url, init)) as unknown as typeof fetch;
      const out = await run(OPEN, { cloudflare: { apiBase: cf.apiBase, fetchImpl } });
      expect(out.exitCode).toBe(0);
      expect(terminal).toEqual([]);
      const said = out.lines.join("\n");
      expect(said).toContain("Cloudflare's answer is no token.");
      expect(said).not.toContain("uio");
    }
  });

  test("a DNS name that is in use is refused with nothing written", async () => {
    cf.record({ type: "A", name: HOST, content: "192.0.2.7" });
    const out = await run(OPEN);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(out.lines.join("\n")).toContain("Nothing was changed.");
    expect([writes(), receipts().length, existsSync(settingsFile())]).toEqual([0, 0, false]);
  });

  test("an app that sends webhooks is told where to send them when the address is new", async () => {
    const sends = await app(true, "Sends");
    const polls = await app(false, "Polls");
    const first = (await run(OPEN)).lines.join("\n");
    expect(first).toContain(
      `Sends: in https://github.com/settings/apps/sends, set the webhook URL to https://${HOST}/hooks/github/${sends}`,
    );
    expect(first).toContain(`crewhaus github sync ${sends}`);
    expect(first).toContain("Polls stays on a check every fifteen minutes");
    expect(first).not.toContain(polls);
    expect((await run(OPEN)).lines.join("\n")).not.toContain("set the webhook URL");
    const moved = (
      await run(["--hostname", "new.example.test", "--zone", "example.test"])
    ).lines.join("\n");
    expect(moved).toContain(`https://new.example.test/hooks/github/${sends}`);
    expect(moved).toContain("The address before this one is still set up at Cloudflare");
  });
});

describe("what an address still does while Cloudflare has it", () => {
  const leads = (port: number) =>
    `Until these are gone, https://${HOST}/hooks/ still leads to port ${port} of this computer while cloudflared runs: whatever listens there next gets what is sent.`;
  const NEW = ["--hostname", "new.example.test", "--zone", "example.test"];

  test("is said before the list of what is left, when it is moved and when Home stops listening", async () => {
    const block = { publicUrl: `https://${HOST}`, port: 4217, tunnel: TUNNEL };
    for (const argv of [NEW, ["--off"]]) {
      writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
      const { lines } = await run(argv);
      const at = lines.indexOf(leads(4217));
      expect(at).toBeGreaterThan(-1);
      expect(lines.indexOf(`  the DNS record ${HOST}`)).toBeGreaterThan(at);
      writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
      const view = JSON.parse((await run([...argv, "--json"])).lines.join("\n"));
      expect(view.stillLeadsTo).toEqual({ address: `https://${HOST}`, port: 4217 });
      expect(view.left).toContainEqual({ kind: "rules", name: HOST });
    }
  });

  test("moved within one tunnel, that tunnel's connector is not among what is left", async () => {
    const named = [...NEW, "--tunnel", TUNNEL];
    for (const json of [false, true]) {
      const block = { publicUrl: `https://${HOST}`, port: 4217, tunnel: TUNNEL };
      writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
      const { lines } = await run(json ? [...named, "--json"] : named);
      if (json) {
        expect(JSON.parse(lines.join("\n")).left).toEqual([
          { kind: "rules", name: HOST },
          { kind: "dns-record", name: HOST },
        ]);
      } else {
        expect(lines.join("\n")).toContain(`the DNS record ${HOST}`);
        expect(lines.join("\n")).not.toContain("the connector of the tunnel");
      }
    }
  });

  test("the same address through another tunnel leaves the first tunnel's rules", async () => {
    const block = { publicUrl: `https://${HOST}`, port: 4217, tunnel: "first" };
    writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
    const view = JSON.parse((await run([...OPEN, "--json"])).lines.join("\n"));
    expect(view.left).toEqual([
      { kind: "rules", name: HOST },
      { kind: "connector", name: "first", onlyIf: "the tunnel serves nothing else" },
    ]);
    // The address itself leads where it should.
    expect(view.stillLeadsTo).toBeNull();
  });

  test("is not said of a first address, or where none was set", async () => {
    expect((await run(["--off"])).lines.join("\n")).not.toContain("still leads to");
    expect(JSON.parse((await run(["--off", "--json"])).lines.join("\n"))).toEqual({
      address: null,
      left: null,
      stillLeadsTo: null,
      note: expect.stringContaining("stays there until you remove it"),
    });
    expect((await run(OPEN)).lines.join("\n")).not.toContain("still leads to");
  });
});

describe("refused before anything is asked of Cloudflare", () => {
  const nothingHappened = () => {
    expect(cf.requests()).toEqual([]);
    expect(receipts()).toEqual([]);
    expect(terminal).toEqual([]);
  };

  test("a name that is not one", async () => {
    for (const hostname of [
      `https://${HOST}`,
      `${HOST}:443`,
      `${HOST}/hooks`,
      "*.example.test",
      "192.0.2.7",
      "hooks",
      "-x.example.test",
      `${HOST}.`,
      "hooks_x.example.test",
      `${"a".repeat(64)}.example.test`,
      "example.test",
      "hooks.other.test",
      "hooksexample.test",
      "",
    ]) {
      const out = await run(["--hostname", hostname, "--zone", "example.test"]);
      expect([hostname, out.exitCode]).toEqual([hostname, EXIT_FOR_ERROR.invalid]);
      expect(out.lines[0]).toContain("--hostname");
    }
    for (const zone of ["test", "*.example.test", "https://example.test", "192.0.2.7"]) {
      const out = await run(["--hostname", HOST, "--zone", zone]);
      expect([zone, out.exitCode]).toEqual([zone, EXIT_FOR_ERROR.invalid]);
    }
    for (const tunnel of ["", "a b", "-x", "x/y", "x".repeat(64)]) {
      const out = await run([...OPEN, "--tunnel", tunnel]);
      expect([tunnel, out.exitCode]).toEqual([tunnel, EXIT_FOR_ERROR.invalid]);
    }
    nothingHappened();
    expect(existsSync(settingsFile())).toBe(false);
  });

  test("a flag that is missing, unknown, or beside --off", async () => {
    for (const argv of [[], ["--hostname", HOST], ["--zone", "example.test"]]) {
      const out = await run(argv);
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(out.lines[0]).toContain("needs --hostname <h> and --zone <z>");
    }
    await expect(run([...OPEN, "--off"])).rejects.toThrow("--off takes no name");
    await expect(run([...OPEN, "more"])).rejects.toThrow('unexpected argument "more"');
    await expect(run([...OPEN, "--token", "x"])).rejects.toThrow('unknown flag "--token"');
    nothingHappened();
  });

  test("anyone but this Home's owner, to open and to close", async () => {
    const owned = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(ME) });
    if (!owned.ok) throw new Error(owned.reason);
    for (const argv of [OPEN, ["--off"]]) {
      const stranger = await run(argv, { identity: { username: "guest", hostname: "studio" } });
      expect(stranger.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
      expect(stranger.lines[0]).toContain(NOT_THE_HOME_OWNER);
      const tool = await run(argv, { env: envOf({ [AGENT_TOOL_ENV]: "1" }) });
      expect(tool.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
      expect(tool.lines[0]).toContain("a person makes this change");
    }
    nothingHappened();
  });

  test("a token a file in this folder gives, and one with a character no token has", async () => {
    for (const file of [".env", ".env.local"]) {
      writeFileSync(join(folder, file), `CLOUDFLARE_API_TOKEN=${cf.apiToken}\n`);
      const out = await run(OPEN);
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(out.lines[0]).toContain(`CLOUDFLARE_API_TOKEN is set in ./${file}.`);
      expect(out.lines.join("\n")).not.toContain(cf.apiToken);
      rmSync(join(folder, file));
    }
    const odd = await run(OPEN, { env: envOf({ CLOUDFLARE_API_TOKEN: "one\ntwo" }) });
    expect(odd.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(odd.lines.join("\n")).not.toContain("two");
    nothingHappened();
  });

  test("settings that are not a JSON object, which stay as they are", async () => {
    for (const text of ["{", "[]", "null"]) {
      writeFileSync(settingsFile(), text);
      for (const argv of [OPEN, ["--off"]]) {
        const out = await run(argv);
        expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
        expect(out.lines[0]).toContain("fix it by hand first");
      }
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
    nothingHappened();
  });

  test.skipIf(process.platform === "win32")(
    "settings that are a link, which stay a link",
    async () => {
      const target = join(base, "dotfiles.json");
      writeFileSync(target, "{}");
      for (const to of [target, join(base, "nothing-there")]) {
        symlinkSync(to, settingsFile());
        for (const argv of [OPEN, ["--off"]]) {
          const out = await run(argv);
          expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
          expect(out.lines[0]).toContain("is a symbolic link");
        }
        rmSync(settingsFile());
      }
      expect(readFileSync(target, "utf8")).toBe("{}");
      nothingHappened();
    },
  );

  test("no token and nobody to type one, and no free port", async () => {
    const env = envOf({ CLOUDFLARE_API_TOKEN: undefined });
    for (const over of [{ stdinIsTTY: false }, { stdinIsTTY: true, json: true }]) {
      const { json, ...deps } = { json: false, ...over };
      const out = await run(json ? [...OPEN, "--json"] : OPEN, { env, ...deps });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(out.lines[0]).toContain("export CLOUDFLARE_API_TOKEN=<token>");
    }
    const full = await run(OPEN, { probePort: async () => false });
    expect(full.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
    expect(full.lines[0]).toContain("4210 to 4229");
    nothingHappened();
  });
});

describe("a typed token", () => {
  const typing = (line: () => Promise<string | undefined>) => {
    const steps: string[] = [];
    const deps: ExposeDeps = {
      env: envOf({ CLOUDFLARE_API_TOKEN: undefined }),
      stdinIsTTY: true,
      hideInput: () => {
        steps.push("hidden");
        return () => void steps.push("shown");
      },
      readLine: () => {
        steps.push("read");
        return line();
      },
      prompt: (text) => {
        expect(text).not.toContain(cf.apiToken);
      },
    };
    return { steps, deps };
  };

  test("is read with typing hidden, and typing is shown again after", async () => {
    const { steps, deps } = typing(async () => ` ${cf.apiToken} `);
    expect((await run(OPEN, deps)).exitCode).toBe(0);
    expect(steps).toEqual(["hidden", "read", "shown"]);
  });

  test("is asked for on standard error, in two lines, and what is typed is not in them", async () => {
    const { deps } = typing(async () => cf.apiToken);
    const said: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((text) => {
      said.push(String(text));
      return true;
    });
    try {
      expect((await run(OPEN, { ...deps, prompt: undefined })).exitCode).toBe(0);
    } finally {
      stderr.mockRestore();
    }
    expect(said).toEqual([
      expect.stringMatching(/^It needs [^\n]+\.\nCloudflare API token \(not shown\): $/),
      "\n",
    ]);
  });

  test("typing is shown again when reading fails, and when nothing is typed", async () => {
    const broken = typing(() => Promise.reject(new Error("the terminal went away")));
    await expect(run(OPEN, broken.deps)).rejects.toThrow("the terminal went away");
    expect(broken.steps).toEqual(["hidden", "read", "shown"]);
    const empty = typing(async () => undefined);
    expect((await run(OPEN, empty.deps)).exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(empty.steps).toEqual(["hidden", "read", "shown"]);
    expect(cf.requests()).toEqual([]);
  });

  test("is never asked for where typing cannot be hidden", async () => {
    const { steps, deps } = typing(async () => cf.apiToken);
    const out = await run(OPEN, { ...deps, hideInput: () => undefined });
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(out.lines[0]).toContain("can't hide a typed token");
    expect(steps).toEqual([]);
    expect(cf.requests()).toEqual([]);
  });
});

describe("--off", () => {
  const block = { publicUrl: `https://${HOST}`, port: 4210, tunnel: TUNNEL };
  const other = { access: { allowedHosts: ["home.lan"] }, theme: "dark" };
  const closed = (over: ExposeDeps = {}, ...argv: string[]) =>
    run(["--off", ...argv], { env: envOf({ CLOUDFLARE_API_TOKEN: undefined }), ...over });

  test("removes the block alone, asks nobody, and names what is left at Cloudflare", async () => {
    writeFileSync(settingsFile(), JSON.stringify({ ...other, ingress: block }));
    // A token in the folder's file is no reason to keep the address open.
    writeFileSync(join(folder, ".env"), "CLOUDFLARE_API_TOKEN=x\n");
    const out = await closed();
    expect(out.exitCode).toBe(0);
    expect(settings()).toEqual(other);
    expect(cf.requests()).toEqual([]);
    expect(receipts()).toMatchObject([{ state: "succeeded", target: "home/settings/ingress" }]);
    const said = out.lines.join("\n");
    expect(said).toContain("stops listening for webhooks");
    expect(said).toContain("every fifteen minutes");
    expect(said).toContain(`the two rules for ${HOST} in the tunnel ${TUNNEL}`);
    expect(said).toContain(`the DNS record ${HOST}`);
    // The tunnel still leads here, so nothing that is said or kept calls the address closed.
    const kept = JSON.stringify(receipts()[0]?.["effects"]);
    expect(kept).toContain(`Home stops listening at https://${HOST}; it still leads to port 4210`);
    const missing = await run([]);
    for (const text of [said, kept, missing.lines.join("\n")]) {
      expect(text).not.toMatch(/\bclos/i);
    }
  });

  test("--json says the same as data; a block written by hand names no tunnel", async () => {
    writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
    const view = JSON.parse((await closed({}, "--json")).lines.join("\n"));
    expect(view).toMatchObject({ receipt: { state: "succeeded" }, address: null });
    expect(view.left).toEqual([
      { kind: "rules", name: HOST },
      { kind: "dns-record", name: HOST },
      { kind: "connector", name: TUNNEL, onlyIf: "the tunnel serves nothing else" },
    ]);
    const { tunnel: _tunnel, ...byHand } = block;
    writeFileSync(settingsFile(), JSON.stringify({ ingress: byHand }));
    expect((await closed()).lines.join("\n")).toContain("in the tunnel that serves it");
  });

  test("a block Home cannot use goes too", async () => {
    writeFileSync(settingsFile(), JSON.stringify({ ...other, ingress: { publicUrl: "http://x" } }));
    const out = await closed({}, "--json");
    expect(out.exitCode).toBe(0);
    expect(settings()).toEqual(other);
    expect(JSON.parse(out.lines.join("\n"))).toMatchObject({ left: null, stillLeadsTo: null });
  });

  test("with no address there is nothing to do, and nothing is written", async () => {
    expect(await closed()).toEqual({
      lines: [
        "Home has no public address.",
        expect.stringContaining("What an earlier crewhaus hangar expose set up at Cloudflare"),
      ],
      exitCode: 0,
    });
    expect(existsSync(settingsFile())).toBe(false);
    const text = JSON.stringify(other);
    writeFileSync(settingsFile(), text);
    expect((await closed({}, "--json")).exitCode).toBe(0);
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    expect(receipts()).toEqual([]);
  });

  test("through crewhaus hangar", async () => {
    writeFileSync(settingsFile(), JSON.stringify({ ingress: block }));
    const out = await runHangarCommand(["expose", "--off"], {
      env: envOf(),
      cwd: folder,
      identity: ME,
    });
    expect(out.exitCode).toBe(0);
    expect(settings()).toEqual({});
  });
});
