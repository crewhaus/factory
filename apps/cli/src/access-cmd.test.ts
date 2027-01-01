/**
 * `crewhaus access` through `runAccessCommand`, against temporary roots and an injected
 * identity. HOME, the Hangar root, the registry root and the watchme root are all set, so
 * nothing reaches the real `~/.crewhaus`, and no Home process runs.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { mintRunId } from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import { append, foldStates, runsLedger } from "@crewhaus/control-records";
import type { RunHome } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import {
  type AccessCommandResult,
  awayLines,
  notStoppedLines,
  observedLine,
  parseDuration,
  runAccessCommand,
  terminalConfirm,
} from "./access-cmd";

let base: string;
let hangarRoot: string;
let harnessDir: string;
let env: Record<string, string | undefined>;
let clock: number;

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const ME = { username: "max", hostname: "laptop" };
const OTHER = { username: "eve", hostname: "laptop" };

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-access-cmd-")));
  hangarRoot = join(base, "hangar");
  harnessDir = join(base, "alpha");
  mkdirSync(harnessDir);
  writeFileSync(join(harnessDir, "crewhaus.yaml"), "name: alpha\ntarget: cli\n");
  env = {
    HOME: join(base, "home"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
  };
  clock = T0;
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function run(argv: readonly string[], identity = ME): Promise<AccessCommandResult> {
  return runAccessCommand(argv, { env, now: () => clock, identity, isPidAlive: () => false });
}

/** Register the fixture harness, in a group, through the real registry. */
function registerHarness(group?: string): string {
  const registry = openHangarRegistry({ env, now: () => clock });
  const entry = registry.upsert({ dir: harnessDir, specName: "alpha", target: "cli" });
  if (group !== undefined) {
    registry.addGroup({ name: group });
    registry.setGroups(entry.id, [group]);
  }
  return entry.id;
}

function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(dir, path)] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return out;
}

const approversOf = (dir: string): string =>
  join(dir, ".crewhaus", "run", "control", "approvers.json");

function projection(): { epoch: number; members: { principal: string; decide: string }[] } {
  return JSON.parse(readFileSync(approversOf(harnessDir), "utf8"));
}

async function membersJson(): Promise<{
  members: { id: string; displayName?: string; grants: { id: string }[] }[];
}> {
  const out = await run(["members", "--json"]);
  return JSON.parse(out.lines.join("\n"));
}

describe("help", () => {
  test("bare access, --help and -h print usage on stdout and exit 0", async () => {
    for (const argv of [[], ["--help"], ["-h"], ["grant", "--help"]]) {
      const out = await run(argv);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toBe("usage:");
      expect(out.lines.join("\n")).toContain("crewhaus access sync");
    }
    expect(existsSync(hangarRoot)).toBe(false);
  });

  test("an unknown verb or flag throws, naming what is expected", async () => {
    await expect(run(["nope"])).rejects.toThrow(/expected: members, invite/);
    await expect(run(["members", "--bogus"])).rejects.toThrow(/unknown flag "--bogus"/);
  });
});

describe("reads over a Home nobody else uses", () => {
  test("members and tokens print the single-owner view and create nothing", async () => {
    mkdirSync(hangarRoot);
    writeFileSync(join(hangarRoot, "token"), `${"ab".repeat(32)}\n`);
    const before = treeOf(base);
    const members = await run(["members"]);
    expect(members).toEqual({ lines: ["Only you have access to this Home."], exitCode: 0 });
    const tokens = await run(["tokens"]);
    expect(tokens.exitCode).toBe(0);
    expect(tokens.lines[0]).toContain("No access tokens yet");
    expect((await run(["members", "--json"])).exitCode).toBe(0);
    expect((await run(["tokens", "--json"])).exitCode).toBe(0);
    expect((await run(["sync"])).exitCode).toBe(0);
    expect(treeOf(base)).toEqual(before);
    expect(existsSync(join(hangarRoot, "access"))).toBe(false);
  });

  test("after setup with only the owner, members still says only you", async () => {
    await run(["link", "github:1", "--member", "me"]);
    expect((await run(["members"])).lines).toEqual([
      "Only you have access to this Home.",
      "max (Home's owner): owner on all of this Home; linked: GitHub",
    ]);
    await run(["unlink", "github:1"]);
    expect((await run(["members"])).lines).toEqual(["Only you have access to this Home."]);
  });
});

describe("a revoke with Home stopped rewrites the projection", () => {
  test("grant puts the member in approvers.json; revoke takes them out and moves the epoch", async () => {
    const hrn = registerHarness();
    const granted = await run([
      "grant",
      "--member",
      "Ana",
      "--create",
      "--role",
      "operator",
      "--harness",
      hrn,
    ]);
    expect(granted.exitCode).toBe(0);
    expect(granted.lines).toContain("Ana is now an operator on alpha.");
    const ana = (await membersJson()).members.find((member) => member.displayName === "Ana");
    if (ana === undefined) throw new Error("Ana is not listed");
    const first = projection();
    expect(first.members).toEqual([{ principal: ana.id, decide: "operator" }]);
    const grantId = ana.grants[0]?.id as string;
    expect(granted.lines.join("\n")).toContain(`crewhaus access revoke ${grantId}`);
    clock += 60_000;
    const revoked = await run(["revoke", grantId]);
    expect(revoked).toEqual({ lines: ["Revoked the operator role on alpha."], exitCode: 0 });
    const second = projection();
    expect(second.members).toEqual([]);
    expect(second.epoch).toBeGreaterThan(first.epoch);
  });

  test("a harness given by directory resolves; an unregistered one names `crewhaus harness add`", async () => {
    registerHarness("team");
    expect(
      (
        await run([
          "grant",
          "--member",
          "Bo",
          "--create",
          "--role",
          "viewer",
          "--harness",
          harnessDir,
        ])
      ).exitCode,
    ).toBe(0);
    await expect(
      run(["grant", "--member", "Bo", "--role", "viewer", "--harness", join(base, "nowhere")]),
    ).rejects.toThrow(/crewhaus harness add <dir>/);
    await expect(
      run(["grant", "--member", "Bo", "--role", "viewer", "--group", "nogroup"]),
    ).rejects.toThrow(/crewhaus harness group/);
    expect(
      (await run(["grant", "--member", "Bo", "--role", "operator", "--group", "team"])).exitCode,
    ).toBe(0);
    expect(projection().members.map((member) => member.decide)).toEqual(["operator"]);
  });

  test("the verb never writes the registry", async () => {
    registerHarness();
    const registryFile = join(base, "registry", "harnesses.json");
    rmSync(harnessDir, { recursive: true });
    const before = readFileSync(registryFile, "utf8");
    const out = await run(["grant", "--member", "Ana", "--create", "--role", "operator", "--home"]);
    expect(readFileSync(registryFile, "utf8")).toBe(before);
    // The vanished harness is governed now and could not be written: say so and name sync.
    expect(out.exitCode).toBe(1);
    expect(out.lines.join("\n")).toContain("crewhaus access sync");
    expect(out.lines.join("\n")).toContain("Ana is now an operator on all of this Home.");
  });
});

describe("the verbs", () => {
  test("grant without --create is refused, and with it works; a name in use cannot be created twice", async () => {
    const refused = await run(["grant", "--member", "Ana", "--role", "viewer", "--home"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.lines.join("\n")).toContain("Add --create");
    expect(
      (await run(["grant", "--member", "Ana", "--create", "--role", "viewer", "--home"])).exitCode,
    ).toBe(0);
    const twice = await run(["grant", "--member", "ana", "--create", "--role", "viewer", "--home"]);
    expect(twice.exitCode).toBe(1);
    expect(twice.lines.join("\n")).toContain("already in use");
    expect((await run(["grant", "--member", "ana", "--role", "operator", "--home"])).exitCode).toBe(
      0,
    );
  });

  test("link slack:T0:U0 --member me links the local owner", async () => {
    const out = await run(["link", "slack:T0:U0", "--member", "me"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines).toContain("Linked slack:T0:U0 to max.");
    expect((await run(["members"])).lines).toContain(
      "max (Home's owner): owner on all of this Home; linked: Slack",
    );
  });

  test("mint prints chs_… once, and tokens never shows it", async () => {
    const hrn = registerHarness();
    const minted = await run([
      "mint",
      "--service",
      "ci",
      "--permission",
      "h.decision.resolve",
      "--harness",
      hrn,
    ]);
    expect(minted.exitCode).toBe(0);
    const secrets = minted.lines.filter((line) => /^chs_[A-Za-z0-9_-]{43}$/.test(line));
    expect(secrets).toHaveLength(1);
    const secret = secrets[0] as string;
    const listed = await run(["tokens"]);
    const json = await run(["tokens", "--json"]);
    for (const out of [listed, json]) {
      expect(out.lines.join("\n")).not.toContain(secret.slice(8));
      expect(out.lines.join("\n")).not.toContain("sha256");
    }
    expect(listed.lines).toEqual([
      `ci (service): ${secret.slice(0, 8)}…, active, until 2027-04-30`,
    ]);
    expect(JSON.stringify(treeOf(base))).not.toContain(secret.slice(4));
  });

  test("every mutating verb refuses an OS user the Home does not belong to", async () => {
    const hrn = registerHarness();
    expect((await run(["link", "github:5", "--member", "me"])).exitCode).toBe(0);
    const before = treeOf(join(hangarRoot, "access"));
    for (const argv of [
      ["invite", "--role", "viewer", "--home"],
      ["grant", "--member", "Eve", "--create", "--role", "owner", "--home"],
      ["revoke", "--member", "max"],
      ["link", "slack:T0:U0", "--member", "me"],
      ["unlink", "github:5"],
      ["mint", "--service", "x", "--permission", "home.read"],
      ["sync"],
      ["revoke", "grt_01m6wfq4a6mvwrzywdy10enb4t"],
      ["grant", "--member", "Eve", "--create", "--role", "viewer", "--harness", hrn],
    ]) {
      const out = await run(argv, OTHER);
      expect(`${argv[0]} ${out.exitCode} ${out.lines.at(-1)}`).toBe(
        `${argv[0]} 1 This Home belongs to another user on this computer.`,
      );
    }
    expect(treeOf(join(hangarRoot, "access"))).toEqual(before);
  });

  test("invite prints the path when Home is not running, and the full link when it is", async () => {
    const stopped = await run(["invite", "--role", "viewer", "--home"]);
    expect(stopped.exitCode).toBe(0);
    expect(stopped.lines.some((line) => /^\/invite#c=chi_[A-Za-z0-9_-]{43}$/.test(line))).toBe(
      true,
    );
    expect(stopped.lines.join("\n")).toContain("open this path on Home's address");
    writeFileSync(
      join(hangarRoot, "hangar.lock"),
      JSON.stringify({ pid: 4242, startedAt: "x", port: 4321, url: "http://127.0.0.1:4321/" }),
    );
    const running = await runAccessCommand(
      ["invite", "--role", "operator", "--home", "--expires", "30m"],
      {
        env,
        now: () => clock,
        identity: ME,
        isPidAlive: (pid) => pid === 4242,
      },
    );
    expect(
      running.lines.some((line) =>
        /^http:\/\/127\.0\.0\.1:4321\/invite#c=chi_[A-Za-z0-9_-]{43}$/.test(line),
      ),
    ).toBe(true);
    const stale = await run(["invite", "--role", "viewer", "--home"]);
    expect(stale.lines.some((line) => line.startsWith("/invite#c="))).toBe(true);
  });

  test("a bad duration, a bound, a bad role and a bad subject name the expected form", async () => {
    await expect(run(["invite", "--role", "viewer", "--home", "--expires", "1w"])).rejects.toThrow(
      /like 30m, 24h or 7d/,
    );
    await expect(run(["invite", "--role", "viewer", "--home", "--expires", "8d"])).rejects.toThrow(
      /at most 7 days/,
    );
    await expect(
      run(["mint", "--service", "s", "--permission", "home.read", "--expires", "181d"]),
    ).rejects.toThrow(/at most 180 days/);
    await expect(run(["invite", "--role", "boss", "--home"])).rejects.toThrow(
      /viewer, operator, maintainer, owner/,
    );
    await expect(run(["invite", "--role", "viewer"])).rejects.toThrow(
      /--home, --group <name> or --harness/,
    );
    const subject = await run(["link", "slack:lowercase:u0", "--member", "me"]);
    expect(subject.exitCode).toBe(1);
    expect(subject.lines.at(-1)).toBe(
      "A link is slack:<team>:<user>, github:<numeric id> or proxy:<header>:<value>.",
    );
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("24h")).toBe(24 * 3_600_000);
    expect(parseDuration("7d")).toBe(7 * 86_400_000);
  });

  test("revoke --member erases the member; the owner and the bootstrap stay", async () => {
    mkdirSync(hangarRoot, { recursive: true });
    writeFileSync(join(hangarRoot, "token"), `${"cd".repeat(32)}\n`);
    expect((await run(["link", "slack:T9:U9", "--member", "Zed", "--create"])).exitCode).toBe(0);
    const removed = await run(["revoke", "--member", "Zed"]);
    expect(removed.exitCode).toBe(0);
    expect(JSON.stringify(treeOf(join(hangarRoot, "access")))).not.toContain("Zed");
    expect(JSON.stringify(treeOf(join(hangarRoot, "access")))).not.toContain("slack:T9:U9");
    const owner = await run(["revoke", "--member", "me"]);
    expect(owner.exitCode).toBe(1);
    const tokens = JSON.parse((await run(["tokens", "--json"])).lines.join("\n")) as {
      tokens: { id: string; kind: string }[];
    };
    const bootstrap = tokens.tokens.find((token) => token.kind === "bootstrap");
    expect((await run(["revoke", bootstrap?.id as string])).lines.at(-1)).toBe(
      "Home's own sign-in token cannot be revoked here.",
    );
  });

  test("the undo line a grant prints works, even for a grant the owner gave themselves", async () => {
    const hrn = registerHarness();
    const granted = await run(["grant", "--member", "me", "--role", "viewer", "--harness", hrn]);
    expect(granted.exitCode).toBe(0);
    const undo = granted.lines.find((line) => line.startsWith("To undo: crewhaus access "));
    if (undo === undefined) throw new Error("no undo line");
    const argv = undo.slice("To undo: crewhaus access ".length).split(" ");
    expect(argv[0]).toBe("revoke");
    expect(await run(argv)).toEqual({ lines: ["Revoked the viewer role on alpha."], exitCode: 0 });
  });

  test("--expires on a role that may approve is refused; on a viewer it works", async () => {
    const hrn = registerHarness();
    const refused = await run([
      "grant",
      "--member",
      "Ana",
      "--create",
      "--role",
      "operator",
      "--harness",
      hrn,
      "--expires",
      "1h",
    ]);
    expect(refused.exitCode).toBe(1);
    expect(refused.lines.at(-1)).toContain("Only the viewer role can be given with an end date.");
    expect(existsSync(approversOf(harnessDir))).toBe(false);
    const viewer = await run([
      "grant",
      "--member",
      "Ana",
      "--create",
      "--role",
      "viewer",
      "--harness",
      hrn,
      "--expires",
      "1h",
    ]);
    expect(viewer.exitCode).toBe(0);
  });

  test("the same user on a renamed computer still administers; another user name does not", async () => {
    const hrn = registerHarness();
    const first = { username: "max", hostname: "Maxs-MacBook-Pro.local" };
    expect((await run(["link", "github:7", "--member", "me"], first)).exitCode).toBe(0);
    const renamed = { username: "max", hostname: "maxs-macbook-pro" };
    const granted = await run(
      ["grant", "--member", "Ana", "--create", "--role", "operator", "--harness", hrn],
      renamed,
    );
    expect(granted.exitCode).toBe(0);
    expect((await run(["sync"], renamed)).exitCode).toBe(0);
    const before = treeOf(join(hangarRoot, "access"));
    const stranger = await run(["sync"], { username: "eve", hostname: "maxs-macbook-pro" });
    expect(stranger).toEqual({
      lines: ["This Home belongs to another user on this computer."],
      exitCode: 1,
    });
    expect(treeOf(join(hangarRoot, "access"))).toEqual(before);
  });

  test("a list ahead of the records is still brought to the revoke", async () => {
    const hrn = registerHarness();
    await run(["grant", "--member", "Ana", "--create", "--role", "operator", "--harness", hrn]);
    const ana = (await membersJson()).members.find((member) => member.displayName === "Ana");
    const grantId = ana?.grants[0]?.id as string;
    const planted = { ...projection(), epoch: projection().epoch + 50 };
    writeFileSync(approversOf(harnessDir), JSON.stringify(planted));
    const revoked = await run(["revoke", grantId]);
    expect(revoked).toEqual({ lines: ["Revoked the operator role on alpha."], exitCode: 0 });
    expect(projection().members).toEqual([]);
    expect(projection().epoch).toBe(planted.epoch + 1);
  });

  test("a harness whose list could not be updated is named, and the verb exits 1 naming sync", async () => {
    const hrn = registerHarness();
    await run(["grant", "--member", "Ana", "--create", "--role", "operator", "--harness", hrn]);
    const ana = (await membersJson()).members.find((member) => member.displayName === "Ana");
    rmSync(harnessDir, { recursive: true, force: true });
    const revoked = await run(["revoke", ana?.grants[0]?.id as string]);
    expect(revoked.exitCode).toBe(1);
    expect(revoked.lines).toEqual([
      "Revoked the operator role on alpha.",
      `Couldn't look at 1 harness, its folder is not there: ${hrn}.`,
      "Home looks at the runs that wait there once it is back.",
      "Could not update who may approve on alpha: the harness directory is missing.",
      "The change is recorded. Once that is fixed, run `crewhaus access sync`.",
    ]);
    const synced = await run(["sync"]);
    expect(synced.exitCode).toBe(1);
    expect(synced.lines[0]).toBe("Updated 0 of 1 approver lists.");
  });

  test("sync rewrites an approver list that was deleted", async () => {
    registerHarness();
    expect(
      (await run(["grant", "--member", "Ana", "--create", "--role", "operator", "--home"]))
        .exitCode,
    ).toBe(0);
    rmSync(approversOf(harnessDir));
    const synced = await run(["sync"]);
    expect(synced.exitCode).toBe(0);
    expect(synced.lines[0]).toBe("Updated 1 of 1 approver lists; the rest were current.");
    expect(existsSync(approversOf(harnessDir))).toBe(true);
  });
});

describe("access proxy", () => {
  const settingsOf = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(hangarRoot, "settings.json"), "utf8")) as Record<string, unknown>;

  test("with nothing set, says Home trusts no proxy", async () => {
    const out = await run(["proxy"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("trusts no reverse proxy");
  });

  test("writes the block, prints the secret once, and stores only its digest", async () => {
    mkdirSync(hangarRoot, { recursive: true });
    writeFileSync(
      join(hangarRoot, "settings.json"),
      JSON.stringify({ readOnly: true, access: { allowedHosts: ["nas.local"] } }),
    );
    const out = await run([
      "proxy",
      "--header",
      "X-Auth-User",
      "--peer",
      "127.0.0.1/32",
      "--host",
      "home.example.test",
    ]);
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    const match = /CrewHaus-Proxy-Secret: ([A-Za-z0-9_-]{43})/i.exec(text);
    expect(match).not.toBeNull();
    const secret = match?.[1] as string;
    expect(text.split(secret).length).toBe(2); // printed once
    expect(text).toContain("Restart Home");
    expect(text).toContain("proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;");
    const settings = settingsOf();
    const access = settings["access"] as {
      trustedProxy: Record<string, unknown>;
      allowedHosts: string[];
    };
    expect(access.allowedHosts).toEqual(["nas.local"]);
    expect(settings["readOnly"]).toBe(true);
    expect(access.trustedProxy).toEqual({
      header: "x-auth-user",
      peers: ["127.0.0.1/32"],
      hosts: ["home.example.test"],
      secretDigest: Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)),
      ).toString("hex"),
    });
    expect(readFileSync(join(hangarRoot, "settings.json"), "utf8")).not.toContain(secret);
    // Reading it back names no digest and no secret.
    const shown = (await run(["proxy"])).lines.join("\n");
    expect(shown).toContain("x-auth-user");
    expect(shown).not.toContain(access.trustedProxy["secretDigest"] as string);
    expect(shown).not.toContain(secret);
  });

  test("--socket stores no secret and points the proxy at Home's proxy socket", async () => {
    if (process.platform === "win32") return;
    const out = await run(["proxy", "--header", "x-auth-user", "--socket"]);
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain(join(hangarRoot, "proxy.sock"));
    expect(out.lines.join("\n")).toContain("client's address to X-Forwarded-For");
    const proxy = (settingsOf()["access"] as { trustedProxy: Record<string, unknown> })
      .trustedProxy;
    expect(proxy["socket"]).toBe(true);
    expect(proxy["secretDigest"]).toBeUndefined();
  });

  test("--off removes the block and keeps the rest", async () => {
    await run(["proxy", "--header", "x-auth-user", "--peer", "10.0.0.0/8"]);
    const out = await run(["proxy", "--off"]);
    expect(out.exitCode).toBe(0);
    expect("access" in settingsOf()).toBe(false);
  });

  test("refuses bad input before writing anything, and another user of this computer", async () => {
    await expect(
      run(["proxy", "--header", "x-auth-user", "--peer", "10.0.0.0/33"]),
    ).rejects.toThrow(/not a CIDR block/);
    await expect(run(["proxy", "--header", "x-auth-user"])).rejects.toThrow(/--peer/);
    await expect(run(["proxy", "--off", "--header", "x"])).rejects.toThrow(/cannot be combined/);
    expect(existsSync(join(hangarRoot, "settings.json"))).toBe(false);
    await run(["members"]);
    expect(
      (await run(["grant", "--member", "Ana", "--create", "--role", "viewer", "--home"])).exitCode,
    ).toBe(0);
    const eve = await run(["proxy", "--header", "x-auth-user", "--peer", "10.0.0.0/8"], OTHER);
    expect(eve.exitCode).toBe(1);
    expect(eve.lines.join(" ")).toContain("belongs to another user");
    expect(existsSync(join(hangarRoot, "settings.json"))).toBe(false);
  });
});

describe("access approve", () => {
  const WARNING =
    "Allow only a sign-in you just started yourself, on a computer in front of you. Never allow a code someone sent you.";

  /** Access set up with this OS user as the owner, as Home's first sign-in does, and one waiting sign-in. */
  async function waiting(input: { clientName?: string } = {}) {
    const { ensureAccessSetUp, localActorOf, openDeviceRequests } = await import(
      "@crewhaus/access-control"
    );
    const setUp = await ensureAccessSetUp(hangarRoot, {
      localActor: localActorOf(ME),
      now: () => clock,
    });
    expect(setUp.ok).toBe(true);
    const devices = openDeviceRequests(hangarRoot, { now: () => clock });
    const start = await devices.start({
      ...input,
      requestedFrom: { via: "direct", address: "203.0.113.5" },
    });
    if (!start.ok) throw new Error(start.reason);
    clock += 2 * 60_000;
    const stateOf = () => devices.read()[0]?.state;
    return { devices, start, stateOf };
  }

  test("allows a waiting sign-in with --yes, naming where it came from first", async () => {
    const { devices, start } = await waiting({ clientName: "laptop" });
    const allowed = await run(["approve", start.userCode.toLowerCase(), "--yes"]);
    expect(allowed.exitCode).toBe(0);
    const from = allowed.lines.findIndex((line) => line.includes("203.0.113.5"));
    const done = allowed.lines.findIndex((line) => line.startsWith("Allowed"));
    expect(from).toBeGreaterThan(-1);
    expect(done).toBeGreaterThan(-1);
    expect(from).toBeLessThan(done);
    expect(allowed.lines.join("\n")).toContain("Asked from 203.0.113.5, 2m ago.");
    expect(allowed.lines.join("\n")).toContain('Name it gave: "laptop"');
    expect(allowed.lines.join("\n")).toContain("Allowed the sign-in");
    expect(allowed.lines).toContain(WARNING);
    clock += 6_000;
    const polled = await devices.poll(start.pollRef);
    expect(polled.ok && polled.state).toBe("allowed");
  });

  test("with no terminal and no --yes, nothing is allowed and the request still waits", async () => {
    const { start, stateOf } = await waiting({ clientName: "laptop" });
    const asked = await run(["approve", start.userCode]);
    expect(asked.exitCode).toBe(1);
    const text = asked.lines.join("\n");
    expect(text).toContain("203.0.113.5");
    expect(text).toContain("Name it gave");
    expect(asked.lines).toContain(WARNING);
    expect(text).toContain("Nothing was allowed: run it at a terminal to confirm, or add --yes.");
    expect(stateOf()).toBe("pending");
  });

  test("at a terminal it allows only on a yes, after showing the request and the warning", async () => {
    const { start, stateOf } = await waiting();
    const seen: (readonly string[])[] = [];
    const no = await runAccessCommand(["approve", start.userCode], {
      env,
      now: () => clock,
      identity: ME,
      isPidAlive: () => false,
      confirm: async (shown) => {
        seen.push(shown);
        return false;
      },
    });
    expect(no.exitCode).toBe(1);
    expect(no.lines).toEqual(["Nothing was allowed."]);
    expect(stateOf()).toBe("pending");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(WARNING);
    expect(seen[0]?.join("\n")).toContain("It gave no name.");

    let asked = 0;
    const yes = await runAccessCommand(["approve", start.userCode], {
      env,
      now: () => clock,
      identity: ME,
      isPidAlive: () => false,
      confirm: async () => {
        asked += 1;
        return true;
      },
    });
    expect(yes.exitCode).toBe(0);
    expect(asked).toBe(1);
    expect(yes.lines).toHaveLength(1);
    expect(yes.lines[0]?.startsWith("Allowed the sign-in.")).toBe(true);
    expect(stateOf()).toBe("allowed");
  });

  test("--deny denies it without asking, and a wrong code is refused in words", async () => {
    const { start, stateOf } = await waiting();
    let asked = 0;
    const denied = await runAccessCommand(["approve", start.userCode, "--deny"], {
      env,
      now: () => clock,
      identity: ME,
      isPidAlive: () => false,
      confirm: async () => {
        asked += 1;
        return true;
      },
    });
    expect(denied.exitCode).toBe(0);
    expect(denied.lines.join("\n")).toContain("Denied the sign-in.");
    expect(asked).toBe(0);
    expect(stateOf()).toBe("denied");
    const wrong = await run(["approve", "BBBB-BBBB"]);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.lines.join("\n")).toContain("does not match");
  });
});

describe("revoking access settles what it left", () => {
  /** A member with an operator grant on the registered harness, and a run they queued there. */
  async function memberWithQueuedRun(): Promise<{ readonly run: string; readonly prn: string }> {
    const hrn = registerHarness();
    const granted = await run([
      "grant",
      "--member",
      "Ana",
      "--create",
      "--role",
      "operator",
      "--harness",
      hrn,
    ]);
    expect(granted.exitCode).toBe(0);
    const members = await membersJson();
    const prn = members.members.find((m) => m.displayName === "Ana")?.id as string;
    const runId = mintRunId();
    const answer = append(runsLedger(harnessDir), {
      id: runId,
      state: "queued",
      at: new Date(clock).toISOString(),
      trigger: { kind: "api" },
      by: prn,
    });
    if (!answer.ok) throw new Error(answer.code);
    return { run: runId, prn };
  }

  const runStateOf = (id: string): unknown => {
    const fold = foldStates(runsLedger(harnessDir));
    return fold.ok ? fold.objects.get(id)?.record["state"] : undefined;
  };

  test("--dry-run prints what would change and writes nothing", async () => {
    const { run: queued } = await memberWithQueuedRun();
    const before = treeOf(base);
    const preview = await run(["revoke", "--member", "Ana", "--dry-run"]);
    expect(preview.exitCode).toBe(0);
    expect(preview.lines).toContain("Nothing was changed. Revoking this would:");
    expect(preview.lines).toContain("  Would cancel 1 queued run.");
    expect(treeOf(base)).toEqual(before);
    expect(runStateOf(queued)).toBe("queued");
  });

  test("with Home stopped, removing a member cancels the run they queued, in this process", async () => {
    const { run: queued } = await memberWithQueuedRun();
    const removed = await run(["revoke", "--member", "Ana"]);
    expect(removed.exitCode).toBe(0);
    expect(removed.lines).toContain("Cancelled 1 queued run.");
    expect(runStateOf(queued)).toBe("cancelled");
  });

  /** The member's run going, as the product writes one: only its queued row names them. */
  async function memberWithRunningRun() {
    const queued = await memberWithQueuedRun();
    for (const state of ["preparing", "running"]) {
      const answer = append(runsLedger(harnessDir), {
        id: queued.run,
        state,
        at: new Date(clock).toISOString(),
        trigger: { kind: "api" },
        execution: "run_00000000000000aa",
      });
      if (!answer.ok) throw new Error(answer.code);
    }
    return queued;
  }
  const stopRevoke = (runHome?: () => RunHome): Promise<AccessCommandResult> =>
    runAccessCommand(["revoke", "--member", "Ana", "--stop-running"], {
      env,
      now: () => clock,
      identity: ME,
      isPidAlive: () => false,
      ...(runHome !== undefined ? { runHome } : {}),
    });

  for (const [name, breakLedger, runHome, why] of [
    [
      "with no record to stop it under",
      // The ledger's digest key cannot be read: a directory stands where it goes.
      () => mkdirSync(join(hangarRoot, "control", "keys", "digest.key"), { recursive: true }),
      undefined,
      "a stop needs a record in Home's command history, and none could be written",
    ],
    [
      "that this command does not hold",
      () => undefined,
      () => ({}),
      "this command can't reach what runs it",
    ],
    [
      "whose stop did not go through",
      () => undefined,
      () => ({ stopRunJob: async () => false }),
      "the stop didn't go through",
    ],
  ] as const) {
    test(`--stop-running names a running run ${name}, says how to stop it, and exits non-zero`, async () => {
      const { run: running } = await memberWithRunningRun();
      const hrn = openHangarRegistry({ env, now: () => clock }).list()[0]?.id;
      breakLedger();
      const removed = await stopRevoke(runHome);
      expect(removed.exitCode).toBe(1);
      expect(removed.lines[0]).toStartWith("Removed Ana:");
      expect((await membersJson()).members.map((m) => m.displayName)).not.toContain("Ana");
      const said = removed.lines.indexOf(`Couldn't stop 1 running run: ${why}.`);
      expect(said).toBeGreaterThan(0);
      expect(removed.lines[said + 1]).toBe(
        `  crewhaus runs cancel ${running} --harness ${hrn} --server <home>`,
      );
      expect(removed.lines.join("\n")).not.toContain("--stop-running");
      expect(removed.lines.join("\n")).not.toContain("Still running");
      expect(runStateOf(running)).toBe("running");
    });
  }

  test("--stop-running that stops the run says so and exits 0; without the flag it is listed", async () => {
    const { run: running } = await memberWithRunningRun();
    const asked: string[] = [];
    const removed = await stopRevoke(() => ({
      stopRunJob: async (_dir, runId) => {
        asked.push(runId);
        return true;
      },
    }));
    expect(removed.exitCode).toBe(0);
    expect(asked).toEqual([running]);
    expect(removed.lines).toContain("Asked 1 running run to stop.");
    expect(removed.lines.join("\n")).not.toContain("Couldn't stop");
  });

  test("--stop-running that could not look at the running runs says so, how to stop one, and exits non-zero", async () => {
    // Nothing here can settle what the access left.
    const { run: first } = await memberWithRunningRun();
    const none = await runAccessCommand(["revoke", "--member", "Ana", "--stop-running"], {
      env,
      now: () => clock,
      identity: ME,
      isPidAlive: () => false,
      control: () => {
        throw new Error("no control service");
      },
    });
    expect(none.exitCode).toBe(1);
    expect(none.lines[0]).toStartWith("Removed Ana:");
    expect(none.lines).toContain(
      "Couldn't check which runs are still running. Ask Home to stop each that shouldn't be:",
    );
    expect(none.lines).toContain(
      "  crewhaus runs cancel <run> --harness <harness> --server <home>",
    );
    expect(none.lines.join("\n")).not.toContain("what it left is settled");
    expect(runStateOf(first)).toBe("running");
  });

  test("--stop-running names a harness whose runs it could not read, and exits non-zero; without the flag it is said and the exit is 0", async () => {
    for (const flag of [true, false]) {
      const { prn } = await memberWithRunningRun();
      const hrn = openHangarRegistry({ env, now: () => clock }).list()[0]?.id;
      const real = records.foldStates;
      const spy = spyOn(records, "foldStates").mockImplementation(((ledger: records.Ledger) =>
        ledger.root === harnessDir &&
        JSON.stringify(ledger.records) === JSON.stringify(runsLedger(harnessDir).records)
          ? { ok: false, code: "io-error", path: "", reason: "gone" }
          : real(ledger)) as never);
      try {
        const answer = await run(["revoke", "--member", prn, ...(flag ? ["--stop-running"] : [])]);
        expect(answer.exitCode).toBe(flag ? 1 : 0);
        const said = answer.lines.join("\n");
        if (flag) {
          expect(answer.lines).toContain(
            "Couldn't check which runs are still running on 1 harness. Ask Home to stop each that shouldn't be:",
          );
          expect(answer.lines).toContain(
            `  crewhaus runs cancel <run> --harness ${hrn} --server <home>`,
          );
        }
        expect(said.includes("Couldn't read 1 harness")).toBe(!flag);
        expect(said.includes("Couldn't check")).toBe(flag);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test("a list of harnesses that cannot be read is no empty one: the access goes, --stop-running says it could not check and exits non-zero", async () => {
    for (const flag of [true, false]) {
      const { run: running, prn } = await memberWithRunningRun();
      const { path } = openHangarRegistry({ env, now: () => clock });
      const whole = readFileSync(path, "utf8");
      writeFileSync(path, "{ not json");
      const preview = await run(["revoke", "--member", prn, "--dry-run"]);
      expect(preview.exitCode).toBe(1);
      expect(preview.lines.join("\n")).toContain("list of harnesses cannot be read");
      const answer = await run(["revoke", "--member", prn, ...(flag ? ["--stop-running"] : [])]);
      expect(answer.exitCode).toBe(flag ? 1 : 0);
      expect(answer.lines[0]).toStartWith("Removed ");
      const said = answer.lines.join("\n");
      expect(said.includes("Couldn't check which runs are still running. Ask Home")).toBe(flag);
      expect(said).toContain("Couldn't look at the harnesses; what it left");
      expect(said).not.toContain("Couldn't write the record");
      expect(said).not.toContain("Couldn't read");
      expect(readFileSync(path, "utf8")).toBe("{ not json");
      writeFileSync(path, whole);
      expect(runStateOf(running)).toBe("running");
    }
  });

  test("the harnesses whose folder is not there are named, ten at most", () => {
    const many = Array.from({ length: 12 }, (_, i) => `hrn_${i}`);
    expect(awayLines(many)[0]).toBe(
      `Couldn't look at 12 harnesses, their folders are not there: ${many.slice(0, 10).join(", ")} and 2 more.`,
    );
    expect(awayLines([])).toEqual([]);
  });

  test("--dry-run --stop-running says which runs would be asked to stop, never to add the flag", async () => {
    const { run: running } = await memberWithRunningRun();
    const preview = await run(["revoke", "--member", "Ana", "--stop-running", "--dry-run"]);
    expect(preview.exitCode).toBe(0);
    expect(preview.lines).toContain("  Would ask 1 running run to stop.");
    expect(preview.lines.join("\n")).not.toContain("--stop-running");
    const plain = await run(["revoke", "--member", "Ana", "--dry-run"]);
    expect(plain.lines).toContain("  Still running: 1 run. Add --stop-running to stop it.");
    expect(runStateOf(running)).toBe("running");
  });

  test("without --stop-running a running run is listed with the flag that stops it, and the exit is 0", async () => {
    await memberWithRunningRun();
    const removed = await run(["revoke", "--member", "Ana"]);
    expect(removed.exitCode).toBe(0);
    expect(removed.lines).toContain("Still running: 1 run. Add --stop-running to stop it.");
  });

  test("the runs that could not be stopped are named by reason, ten at most under each", () => {
    const of = (why: "executor-offline" | "failed", n: number) =>
      Array.from({ length: n }, (_, i) => ({ harness: "hrn_a", run: `run_${why}_${i}`, why }));
    const lines = notStoppedLines([...of("failed", 1), ...of("executor-offline", 12)]);
    expect(lines[0]).toBe(
      "Couldn't stop 12 running runs: this command can't reach what runs them.",
    );
    expect(lines.slice(1, 11).every((line) => line.includes("run_executor-offline_"))).toBe(true);
    expect(lines[11]).toBe("  and 2 more");
    expect(lines.slice(12)).toEqual([
      "Couldn't stop 1 running run: the stop didn't go through.",
      "  crewhaus runs cancel run_failed_0 --harness hrn_a --server <home>",
    ]);
    expect(notStoppedLines([])).toEqual([]);
  });

  test("a control ledger that cannot be written never keeps access in place", async () => {
    for (const breakLedger of [
      // The ledger's digest key cannot be read: a directory stands where it goes.
      () => mkdirSync(join(hangarRoot, "control", "keys", "digest.key"), { recursive: true }),
      // Nothing under control/ can be written: a file stands where the directory goes.
      () => {
        rmSync(join(hangarRoot, "control"), { recursive: true, force: true });
        writeFileSync(join(hangarRoot, "control"), "");
      },
    ]) {
      rmSync(base, { recursive: true, force: true });
      mkdirSync(harnessDir, { recursive: true });
      writeFileSync(join(harnessDir, "crewhaus.yaml"), "name: alpha\ntarget: cli\n");
      const { run: queued } = await memberWithQueuedRun();
      breakLedger();
      const removed = await run(["revoke", "--member", "Ana"]);
      expect(removed.exitCode).toBe(0);
      expect(removed.lines[0]).toStartWith("Removed Ana:");
      expect(removed.lines.some((line) => line.startsWith("Couldn't write the record"))).toBe(true);
      expect((await membersJson()).members.map((m) => m.displayName)).not.toContain("Ana");
      expect(runStateOf(queued)).toBe("cancelled");
    }
    // Two Homes set up from scratch, each through the real registry and access records.
  }, 20_000);
});

describe("asking at a terminal", () => {
  test("input that ends answers no", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = terminalConfirm(["A sign-in is waiting:"], "Allow it?", { input, output });
    input.end();
    expect(await answer).toBe(false);
  });

  test("Ctrl-C answers no", async () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    const answer = terminalConfirm([], "Allow it?", { input, output });
    input.write("\u0003");
    expect(await answer).toBe(false);
  });

  test("only a typed yes is a yes", async () => {
    for (const [typed, expected] of [
      ["y\n", true],
      ["yes\n", true],
      ["\n", false],
      ["no\n", false],
    ] as const) {
      const input = new PassThrough();
      const answer = terminalConfirm([], "Allow it?", { input, output: new PassThrough() });
      input.write(typed);
      expect(await answer).toBe(expected);
    }
  });
});

describe("what a question at a terminal shows", () => {
  async function shownBy(lines: string[], question: string): Promise<string> {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = terminalConfirm(lines, question, { input, output });
    input.end();
    await answer;
    return String(output.read());
  }

  test("its lines and the question print with controls as escapes, each on its own line", async () => {
    const text = await shownBy([`from ${PLANTED_TEXT}`, "second"], `Allow ${PLANTED_TEXT}?`);
    expect(rawMarks(text)).toEqual([...noneRaw]);
    expect(text).toContain("from start\\u001b]52;c;");
    expect(text).toContain("Allow start\\u001b]52;c;");
    expect(text).toContain("\\u{e0041}end? [y/N] ");
  });

  test("a plain question prints as it is", async () => {
    expect(await shownBy(["A sign-in is waiting:"], "Allow it?")).toBe(
      "A sign-in is waiting:\nAllow it? [y/N] ",
    );
  });
});

describe("where a waiting sign-in came from", () => {
  const at = "2026-11-01T00:00:00.000Z";
  const now = Date.parse(at) + 60_000;

  test("from Home's own socket or a loopback address, the line says any program here could ask", () => {
    for (const line of [
      observedLine({ via: "home" }, at, now),
      observedLine({ via: "direct", address: "127.0.0.1" }, at, now),
      observedLine({ via: "direct", address: "::1" }, at, now),
    ]) {
      expect(line).toEndWith(" Any program on this computer can ask from here, agents included.");
    }
    expect(observedLine({ via: "direct", address: "127.0.0.1" }, at, now)).toStartWith(
      "Asked from 127.0.0.1, ",
    );
  });

  test("from another address or a proxy, it does not", () => {
    for (const line of [
      observedLine({ via: "direct", address: "203.0.113.5" }, at, now),
      observedLine({ via: "proxy", address: "127.0.0.1" }, at, now),
      observedLine({ via: "direct" }, at, now),
    ]) {
      expect(line).not.toContain("Any program on this computer");
    }
  });
});
