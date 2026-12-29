/**
 * `crewhaus people` through `runPeopleCommand`, against temporary roots, an injected
 * identity, an injected credential store and lines given in place of stdin. Nothing
 * reaches the real `~/.crewhaus` or the real credential store.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { utimes } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { append, appendTouchedRow, foldStates, runsLedger } from "@crewhaus/control-records";
import { receiptOf, workspaceCommandsLedger } from "@crewhaus/control-service";
import { SAVED_KEY_ROTATION } from "@crewhaus/people-service";
import { type SecretsPort, openVault } from "@crewhaus/people/vault";
import {
  createPendingApprovalStore,
  evictExpiredSessions,
  foldReadOnly,
  hashApprovalInput,
  openApprovalsIn,
} from "@crewhaus/session-store";
import { type PeopleCommandResult, isRegularFileFd, runPeopleCommand } from "./people-cmd";

let base: string;
let hangarRoot: string;
let env: Record<string, string | undefined>;
let clock: number;
/** Called whenever a command asks for the time: a place to change something meanwhile. */
let onNow: (() => void) | undefined;
let secrets: SecretsPort & { items: Map<string, string> };
let prompts: string[];

const T0 = Date.parse("2026-11-12T09:00:00.000Z");
const ME = { username: "sam", hostname: "laptop" };
const OTHER = { username: "eve", hostname: "laptop" };

function memorySecrets(): SecretsPort & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    async get({ service, name }) {
      return items.get(`${service}|${name}`) ?? null;
    },
    async set({ service, name, value }) {
      items.set(`${service}|${name}`, value);
    },
    async delete({ service, name }) {
      return items.delete(`${service}|${name}`);
    },
  };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-cmd-")));
  hangarRoot = join(base, "hangar");
  env = {
    HOME: join(base, "home"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_WATCHME_ROOT: join(base, "watchme"),
  };
  clock = T0;
  onNow = undefined;
  registered = [];
  secrets = memorySecrets();
  prompts = [];
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

type Stdin = {
  readonly isTTY?: boolean;
  readonly stdinIsFile?: boolean;
  readonly hideInput?: () => (() => void) | undefined;
};

function run(
  argv: readonly string[],
  input: readonly string[] = [],
  identity = ME,
  stdin: Stdin = {},
): Promise<PeopleCommandResult> {
  const lines = [...input];
  return runPeopleCommand(argv, {
    env,
    now: () => {
      onNow?.();
      return clock;
    },
    identity,
    secrets,
    isTTY: stdin.isTTY ?? false,
    stdinIsFile: stdin.stdinIsFile ?? false,
    ...(stdin.hideInput !== undefined ? { hideInput: stdin.hideInput } : {}),
    stdin: async () => lines.shift(),
    prompt: (text) => prompts.push(text),
    openRegistry: () => ({ list: () => registered }) as never,
  });
}

/** The harnesses the registry lists to a run; empty unless a test registers one. */
let registered: { id: string; dir: string; kind: "local"; specName: string }[] = [];

/** Register a harness whose spec sends text to `model`, under id `hrn`. */
function registerHarness(hrn: string, model: string): void {
  const dir = join(base, `harness-${hrn}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    `name: notes\ntarget: cli\nagent:\n  model: ${model}\n  instructions: hi\n`,
  );
  registered.push({ id: hrn, dir, kind: "local", specName: "notes" });
}

async function setUp(): Promise<void> {
  const out = await run(["init"]);
  expect(out.exitCode).toBe(0);
}

async function addMe(): Promise<string> {
  const out = await run(["add", "--kind", "personal"], ["Sam"]);
  expect(out.exitCode).toBe(0);
  const psn = /psn_[0-9a-z]{26}/.exec(out.lines[0] ?? "")?.[0];
  if (psn === undefined) throw new Error(out.lines.join("\n"));
  return psn;
}

describe("help and unknown verbs", () => {
  test("bare, --help and a sub-verb's --help print the same usage and touch nothing", async () => {
    const bare = await run([]);
    expect(bare.exitCode).toBe(0);
    expect(bare.lines[0]).toBe("usage:");
    for (const argv of [["--help"], ["-h"], ["note", "--help"], ["erase", "-h"]]) {
      expect((await run(argv)).lines).toEqual(bare.lines);
    }
    expect(readdirSync(base)).toEqual([]);
  });

  test("an unknown verb lists the family's verbs, in order", async () => {
    await expect(run(["share"])).rejects.toThrow(
      "(expected: init | keys | list | add | show | set | note | edit | review | export | activity | erase | grant | grants | revoke | manifest)",
    );
  });
});

describe("reads on a fresh Hangar root", () => {
  test("each read answers not set up and leaves the root empty", async () => {
    for (const argv of [
      ["keys"],
      ["list"],
      ["show", "psn_01jc0000000000000000000000"],
      ["activity", "psn_01jc0000000000000000000000"],
      ["export", "psn_01jc0000000000000000000000", "--dry-run"],
      ["erase", "psn_01jc0000000000000000000000", "--dry-run"],
      ["review", "psn_01jc0000000000000000000000"],
    ]) {
      const out = await run(argv);
      expect(`${argv[0]}: ${out.lines[0]}`).toBe(
        `${argv[0]}: Profiles aren't set up on this computer yet.`,
      );
      expect(out.exitCode).toBe(0);
    }
    expect(existsSync(hangarRoot)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  test("a write on a fresh root says so too, and creates nothing", async () => {
    const out = await run(["add", "--kind", "personal"], ["Sam"]);
    expect(out).toEqual({
      lines: ["Profiles aren't set up on this computer yet.", "Set them up: crewhaus people init"],
      exitCode: 1,
    });
    expect(existsSync(hangarRoot)).toBe(false);
  });
});

describe("init and keys", () => {
  test("init uses the credential store when it answers, and keys says where the key is, never the key", async () => {
    await setUp();
    expect(secrets.items.size).toBe(1);
    const key = [...secrets.items.values()][0] as string;
    const keys = await run(["keys"]);
    expect(keys.lines[0]).toBe(
      "The profile key is kept in this computer's credential store (version 1).",
    );
    const json = await run(["keys", "--json"]);
    expect(JSON.parse(json.lines.join("\n"))).toEqual({
      state: "ready",
      custody: "keychain",
      kekVersion: 1,
    });
    expect(JSON.stringify([keys, json]).includes(key)).toBe(false);
    expect((await run(["init"])).lines[0]).toContain("Profiles are already set up.");
  });

  test("init with no store and no --custody refuses, names the three choices, and creates nothing", async () => {
    secrets.get = async () => {
      throw new Error("no secret service");
    };
    const out = await run(["init"]);
    expect(out.exitCode).toBe(1);
    for (const custody of ["keychain", "environment", "file"]) {
      expect(out.lines.some((line) => line.includes(`--custody ${custody}`))).toBe(true);
    }
    expect(existsSync(hangarRoot)).toBe(false);
  });

  test("environment custody says it is weaker, and a key piped in is refused with nothing changed", async () => {
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = "ab".repeat(32);
    const init = await run(["init", "--custody", "environment"]);
    expect(init.lines[0]).toBe(
      "Profiles are set up. Their key is kept in CREWHAUS_PEOPLE_SPACE_KEY.",
    );
    expect(init.lines[1]).toContain("the credential store is safer");
    await addMe();
    const none = await run(["keys", "--rotate"], [], ME, { stdinIsFile: true });
    expect(none.exitCode).toBe(1);
    const piped = await run(["keys", "--rotate"], ["cd".repeat(32)]);
    expect(piped.exitCode).toBe(1);
    expect(piped.lines[0]).toContain("never a pipe");
    expect(piped.lines).toContain(`  ${SAVED_KEY_ROTATION}`);
    // Refused before anything was re-wrapped: the key the person holds still opens.
    expect((await run(["list"])).lines[0]).toContain("Sam");
    expect((await run(["keys"])).lines[0]).toContain("(version 1)");
  });

  test("rotated the way it says, the profiles open with the key saved in new.key", async () => {
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = "ab".repeat(32);
    await run(["init", "--custody", "environment"]);
    await addMe();
    // openssl rand -hex 32 > new.key && crewhaus people keys --rotate < new.key
    const saved = join(base, "new.key");
    writeFileSync(saved, `${randomBytes(32).toString("hex")}\n`);
    const fromFile = readFileSync(saved, "utf8").split("\n");
    const rotated = await run(["keys", "--rotate"], fromFile, ME, { stdinIsFile: true });
    expect(rotated.exitCode).toBe(0);
    expect(rotated.lines).toEqual([
      "Replaced the profile key (now version 2).",
      "Set CREWHAUS_PEOPLE_SPACE_KEY to the new key before your next `crewhaus people` command. The old key no longer opens your profiles.",
    ]);
    expect((await run(["list"])).exitCode).toBe(1);
    // Then set CREWHAUS_PEOPLE_SPACE_KEY to the key in new.key.
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = readFileSync(saved, "utf8").trim();
    const listed = await run(["list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.lines[0]).toContain("Sam");
  });

  test("typed at a terminal, the new key is hidden and asked for twice", async () => {
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = "ab".repeat(32);
    await run(["init", "--custody", "environment"]);
    const echo: string[] = [];
    const hideInput = () => {
      echo.push("off");
      return () => void echo.push("on");
    };
    const tty = { isTTY: true, hideInput };
    const mismatch = await run(["keys", "--rotate"], ["cd".repeat(32), "ce".repeat(32)], ME, tty);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.lines).toEqual(["Nothing was rotated: the two keys you typed don't match."]);
    expect(echo).toEqual(["off", "on"]);
    expect(prompts.some((p) => p.includes("not shown"))).toBe(true);
    expect((await run(["keys"])).lines[0]).toContain("(version 1)");
    const cannotHide = await run(["keys", "--rotate"], ["cd".repeat(32)], ME, {
      isTTY: true,
      hideInput: () => undefined,
    });
    expect(cannotHide.exitCode).toBe(1);
    expect(cannotHide.lines[0]).toContain("can't hide a typed key");
    const typed = await run(["keys", "--rotate"], ["cd".repeat(32), "cd".repeat(32)], ME, tty);
    expect(typed.exitCode).toBe(0);
    expect(echo).toEqual(["off", "on", "off", "on"]);
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = "cd".repeat(32);
    expect((await run(["list"])).lines[0]).toBe("No profiles yet.");
  });

  test("no guidance pipes a generated key straight into --rotate", async () => {
    env["CREWHAUS_PEOPLE_SPACE_KEY"] = "ab".repeat(32);
    await run(["init", "--custody", "environment"]);
    const psn = await addMe();
    const shown = [
      ...(await run(["keys"])).lines,
      ...(await run(["keys", "--rotate"], ["cd".repeat(32)])).lines,
      ...(await run(["keys", "--rotate"], [], ME, { stdinIsFile: true })).lines,
      ...(await run(["erase", psn, "--dry-run"])).lines,
    ];
    const mentions = shown.filter((line) => line.includes("keys --rotate"));
    expect(mentions).toHaveLength(4);
    for (const line of mentions) {
      expect(line).toContain("> new.key");
      expect(line).toContain("--rotate < new.key");
      expect(line).not.toMatch(/\|\s*crewhaus people keys --rotate/);
    }
  });

  test("--backup-days dates the backups an erasure cannot reach", async () => {
    await setUp();
    expect((await run(["init", "--backup-days", "30"])).lines[0]).toBe(
      "Backups are now taken to keep files for 30 days.",
    );
    const psn = await addMe();
    const plan = await run(["erase", psn, "--dry-run"]);
    expect(plan.lines).toContain("  backups made before today, until 2026-12-12");
  });
});

describe("profiles and notes", () => {
  test("add, note, show, edit, review and list work from typed lines", async () => {
    await setUp();
    expect((await run(["list"])).lines).toEqual([
      "No profiles yet.",
      "Start with one about you: crewhaus people add --kind personal",
    ]);
    const psn = await addMe();
    const note = await run(
      ["note", psn, "--area", "communication"],
      ["Prefers short updates.", "on weekdays"],
    );
    expect(note.exitCode).toBe(0);
    const pcl = /pcl_[0-9a-z]{26}/.exec(note.lines[0] ?? "")?.[0] as string;
    const health = await run(
      ["note", psn, "--area", "health", "--type", "health"],
      ["Gets migraines.", ""],
    );
    expect(health.lines[1]).toBe("It's sensitive, so it waits in review until you keep it:");
    const show = await run(["show", psn]);
    expect(show.lines[0]).toBe(`Sam · Personal · ${psn}`);
    expect(show.lines).toContain(
      `  [communication] Prefers short updates. (when on weekdays)  ${pcl}`,
    );
    expect(show.lines).toContain("What needs review");
    expect(show.lines.at(-1)).toBe("  No harness uses this profile yet.");
    const edited = await run(["edit", pcl], ["Prefers very short updates.", ""]);
    expect(edited.lines).toEqual(["Updated the note (revision 2)."]);
    const stale = await run(["edit", pcl, "--expect", "1"], ["x", ""]);
    expect(stale.exitCode).toBe(1);
    expect(stale.lines[0]).toBe("This note changed since you opened it. It now says:");
    expect(stale.lines[1]).toContain("Prefers very short updates. (when on weekdays)");
    const unknown = await run(["edit", "pcl_01jc0000000000000000000000"], ["never asked"]);
    expect(unknown).toEqual({ lines: ["No profile or note with that id."], exitCode: 1 });
    const tray = await run(["review", psn]);
    expect(tray.lines[0]).toContain("[health] Gets migraines.");
    const healthId = /pcl_[0-9a-z]{26}/.exec(tray.lines[0] ?? "")?.[0] as string;
    expect((await run(["review", healthId, "--as", "keep"])).lines).toEqual([
      "Kept. The note now counts.",
    ]);
    expect((await run(["review", psn])).lines).toEqual(["Nothing to review."]);
    expect((await run(["list"])).lines).toEqual([`Sam · Personal · ${psn}`]);
  });

  test("a note's words or a name never come from a flag or an extra argument", async () => {
    await setUp();
    const psn = await addMe();
    await expect(run(["note", psn, "--area", "comm", "--value", "x"])).rejects.toThrow(
      'people note: unknown flag "--value"',
    );
    await expect(run(["note", psn, "Prefers email", "--area", "comm"])).rejects.toThrow(
      'people note: unexpected argument "Prefers email"',
    );
    await expect(run(["add", "--kind", "personal", "Sam"])).rejects.toThrow(
      'people add: unexpected argument "Sam"',
    );
    await expect(run(["add", "--kind", "personal", "--name", "Sam"])).rejects.toThrow(
      'people add: unknown flag "--name"',
    );
    await expect(run(["note", psn, "--area", "comm"], [])).rejects.toThrow(
      "people note: a note's words are typed or piped in",
    );
    const show = await run(["show", psn, "--json"]);
    expect(JSON.parse(show.lines.join("\n")).notes).toEqual([]);
  });

  test("the value from stdin is the value stored", async () => {
    await setUp();
    const psn = await addMe();
    await run(
      ["note", psn, "--area", "comm", "--purpose", "drafting"],
      ["  Writes in British English.  ", ""],
    );
    const json = JSON.parse((await run(["show", psn, "--json"])).lines.join("\n")) as {
      notes: { value: string; purposes: string[]; situation?: string }[];
    };
    expect(json.notes).toEqual([
      expect.objectContaining({ value: "Writes in British English.", purposes: ["drafting"] }),
    ]);
    expect(json.notes[0]?.situation).toBeUndefined();
  });

  test("another user of this computer is refused, for reads and for changes", async () => {
    await setUp();
    const psn = await addMe();
    for (const argv of [["list"], ["show", psn]]) {
      expect(await run(argv, [], OTHER)).toEqual({
        lines: ["This Home belongs to another user on this computer."],
        exitCode: 1,
      });
    }
    expect(await run(["note", psn, "--area", "comm"], ["x"], OTHER)).toEqual({
      lines: ["This Home belongs to another user on this computer."],
      exitCode: 1,
    });
  });

  test("set changes off-limits areas and the name, which is typed in", async () => {
    await setUp();
    const psn = await addMe();
    expect(
      (await run(["set", psn, "--off-limits", "family", "--rename"], ["Samuel"])).lines,
    ).toEqual(["Updated Samuel."]);
    const show = await run(["show", psn]);
    expect(show.lines[0]).toBe(`Samuel · Personal · ${psn}`);
    expect(show.lines).toContain("Off-limits: family");
    const refused = await run(["note", psn, "--area", "family"], ["Has a sister.", ""]);
    expect(refused).toEqual({
      lines: ["The area family is off-limits on this profile."],
      exitCode: 1,
    });
  });
});

describe("export and erase", () => {
  test("export writes the file it previewed, and says it can't be recalled first", async () => {
    await setUp();
    const psn = await addMe();
    await run(["note", psn, "--area", "comm"], ["Short updates.", ""]);
    const preview = await run(["export", psn, "--dry-run"]);
    const sha = preview.lines.find((l) => l.startsWith("Fingerprint"))?.split(": ")[1];
    expect(prompts).toEqual([]);
    const out = join(base, "sam.json");
    const done = await run(["export", psn, "--out", out]);
    expect(prompts[0]).toContain("A downloaded file can't be recalled.");
    expect(done.lines).toEqual([`Wrote 1 note to ${out}.`, `Fingerprint (sha256): ${sha}`]);
    expect(JSON.parse(readFileSync(out, "utf8")).format).toBe("crewhaus.people.v1");
    const again = await run(["export", psn, "--out", out]);
    expect(again.lines[0]).toBe(`${out} already exists. Add --force to replace it.`);
    const stdout = await run(["export", psn]);
    expect(JSON.parse(stdout.lines.join("\n")).notes).toHaveLength(1);
    const activity = await run(["activity", psn]);
    expect(activity.lines[0]).toBe("2026-11-12 09:00  exported 1 note, by you");
  });

  test("erase without the typed name, or with a wrong one, writes nothing; with it, the profile is gone", async () => {
    await setUp();
    const psn = await addMe();
    const ledger = join(hangarRoot, "control", "commands");
    const count = () => readdirSync(ledger).length;
    const files = () => readdirSync(join(hangarRoot, "people"), { recursive: true }).length;
    const before = [count(), files()];
    expect(await run(["erase", psn], [])).toEqual({ lines: ["Nothing was erased."], exitCode: 1 });
    expect(await run(["erase", psn], ["Samuel"])).toEqual({
      lines: ["That isn't the profile's name. Nothing was erased."],
      exitCode: 1,
    });
    expect([count(), files()]).toEqual(before);
    expect(prompts.join("")).toContain("These stay, and CrewHaus can't remove them:");
    const erased = await run(["erase", psn], ["Sam"]);
    expect(erased.lines.slice(0, 2)).toEqual([
      "Erased. A record that an erasure happened is kept; it contains nothing from the profile.",
      "These stay:",
    ]);
    expect((await run(["show", psn])).lines).toEqual(["No profile or note with that id."]);
    expect((await run(["keys"])).lines[0]).toContain("(version 2)");
  });
});

test("the vault is refused inside a git work tree, naming the fix", async () => {
  mkdirSync(join(base, ".git"));
  const out = await run(["init"]);
  expect(out.exitCode).toBe(1);
  expect(out.lines[0]).toContain("Set CREWHAUS_HANGAR_ROOT to a directory outside it.");
  expect(existsSync(hangarRoot)).toBe(false);
});

describe("where stdin comes from", () => {
  test("a file redirected in is a regular file; a device is not", () => {
    const file = join(base, "new.key");
    writeFileSync(file, "x\n");
    const fd = openSync(file, "r");
    try {
      expect(isRegularFileFd(fd)).toBe(true);
    } finally {
      closeSync(fd);
    }
    const dev = openSync(process.platform === "win32" ? "NUL" : "/dev/null", "r");
    try {
      expect(isRegularFileFd(dev)).toBe(false);
    } finally {
      closeSync(dev);
    }
  });

  test("a descriptor that cannot be read says so, not no", () => {
    expect(isRegularFileFd(987_654)).toBeUndefined();
  });
});

describe("grants", () => {
  test("grant, grants, manifest and revoke, each by id and closed values only", async () => {
    await setUp();
    const psn = await addMe();
    expect(
      (await run(["note", psn, "--area", "tone"], ["Prefers short replies.", ""])).exitCode,
    ).toBe(0);
    const hrn = "hrn_00000000000000e1";
    registerHarness(hrn, "claude-sonnet-4-5");
    await expect(run(["grant", psn, "--harness", hrn, "--slot", "asker"])).rejects.toThrow(
      "--purpose",
    );
    await expect(
      run([
        "grant",
        psn,
        "--harness",
        hrn,
        "--slot",
        "asker",
        "--purpose",
        "communication",
        "--processing",
        "this-computer",
        "--service",
        "anthropic",
      ]),
    ).rejects.toThrow("--service and --host go with --processing listed");
    const granted = await run([
      "grant",
      psn,
      "--harness",
      hrn,
      "--slot",
      "asker",
      "--purpose",
      "communication",
      "--processing",
      "listed",
      "--service",
      "anthropic",
    ]);
    expect(granted.exitCode).toBe(0);
    expect(granted.lines[1]).toBe("The harness picks this up when it next starts.");
    const pgr = /pgr_[0-9a-z]{26}/.exec(granted.lines[0] ?? "")?.[0] as string;
    expect(pgr).toBeDefined();
    const listed = await run(["grants", psn]);
    expect(listed.lines).toEqual([
      `${hrn} · asker · communication · may go to anthropic · active · ${pgr}`,
    ]);
    const manifest = JSON.parse((await run(["manifest", hrn, "--json"])).lines.join("\n"));
    expect(manifest.items).toEqual([
      expect.objectContaining({ grant: pgr, person: psn, slot: "asker", state: "active" }),
    ]);
    expect(JSON.stringify(manifest)).not.toContain("Prefers short replies");
    expect((await run(["revoke", pgr])).lines[0]).toBe(
      "Revoked. The harness can't read these notes any more.",
    );
    expect((await run(["grants", psn])).lines[0]).toContain("· revoked ·");
    await expect(run(["revoke", "psn_x"])).rejects.toThrow("is not a grant");
  });

  test("a revoke that leaves a request open says which and why, and exits 1 until it is withdrawn", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000e4";
    registerHarness(hrn, "claude-sonnet-4-5");
    const dir = registered[0]?.dir as string;
    const slot = ["--slot", "asker", "--purpose", "communication"];
    const to = ["--processing", "listed", "--service", "anthropic"];
    const granted = await run(["grant", psn, "--harness", hrn, ...slot, ...to]);
    const pgr = /pgr_[0-9a-z]{26}/.exec(granted.lines[0] ?? "")?.[0] as string;
    const session = "sess_00000000000000e4";
    const at = new Date(clock).toISOString();
    const row = { grant: pgr, rev: 1, slot: "asker", purpose: "communication", domains: [] };
    expect(
      await appendTouchedRow(
        dir,
        { at, session, ...row },
        { sessionRoot: join(dir, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    const root = join(dir, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, `${session}.jsonl`), "");
    const store = createPendingApprovalStore({ rootDir: root, now: () => new Date(clock) });
    const [stuck, other] = ["appr_00000000000000f1", "appr_00000000000000f2"];
    for (const id of [stuck, other]) {
      const call = { toolName: "Bash", inputHash: "h", runId: "run_x", surface: "single-turn" };
      await store.persist({ id, ...call, sessionId: session, createdAt: at });
    }
    const blocked = join(root, "approvals.d", "claims", "supersede", `${stuck}.json`);
    mkdirSync(blocked, { recursive: true });
    const first = await run(["revoke", pgr]);
    expect(first).toEqual({
      lines: [
        "Revoked. The harness can't read these notes any more.",
        "1 waiting request(s) from those conversations were withdrawn.",
        expect.stringMatching(
          new RegExp(`^Not every waiting request could be withdrawn: ${stuck}: `),
        ),
        `Run this again once that is fixed: crewhaus people revoke ${pgr}`,
      ],
      exitCode: 1,
    });
    // The harness's folder away: its requests can't be looked at.
    renameSync(dir, `${dir}-moved`);
    const away = await run(["revoke", pgr]);
    expect(away.exitCode).toBe(1);
    expect(away.lines.join("\n")).toContain("isn't in its folder");
    renameSync(`${dir}-moved`, dir);
    rmSync(blocked, { recursive: true });
    // Taken off the list, its folder is there still, and so is what waits in it.
    const listed = registered.splice(0);
    const off = await run(["revoke", pgr]);
    expect(off.exitCode).toBe(1);
    expect(off.lines.join("\n")).toContain("the harness isn't registered here");
    expect(off.lines.join("\n")).toContain("crewhaus harness add <dir>");
    registered.push(...listed);
    expect((await run(["revoke", pgr])).exitCode).toBe(0);
    expect(foldReadOnly(root).records.map((r) => r.supersededReason)).toEqual([
      "people-grant-revoked",
      "people-grant-revoked",
    ]);
  }, 20_000);

  test("a grant must fit where the harness sends text, and one that can't be read gets none", async () => {
    await setUp();
    const psn = await addMe();
    const remote = "hrn_00000000000000e2";
    registerHarness(remote, "claude-sonnet-4-5");
    const grant = (hrn: string, ...processing: string[]) =>
      run([
        "grant",
        psn,
        "--harness",
        hrn,
        "--slot",
        "asker",
        "--purpose",
        "communication",
        "--processing",
        ...processing,
      ]);
    const kept = await grant(remote, "this-computer");
    expect(kept.exitCode).not.toBe(0);
    expect(kept.lines.join("\n")).toContain("agent.model");
    const unlisted = await grant(remote, "listed", "--service", "openai");
    expect(unlisted.exitCode).not.toBe(0);
    expect(unlisted.lines.join("\n")).toContain("not one of the services listed");
    // A harness the registry doesn't list can't be checked, so it gets nothing.
    const unknown = await grant("hrn_00000000000000e3", "listed", "--service", "anthropic");
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.lines.join("\n")).toContain("can't be read");
    expect((await run(["grants", psn])).lines.join("\n")).not.toContain("pgr_");
    // A harness kept on this computer takes a this-computer grant.
    const local = "hrn_00000000000000e4";
    registerHarness(local, "local/qwen3@http://127.0.0.1:11434/v1");
    expect((await grant(local, "this-computer")).exitCode).toBe(0);
  });

  /** A grant on a harness of its own, registered and kept on this computer. */
  const granted = async (psn: string, hrn: string, ...more: string[]): Promise<string> => {
    registerHarness(hrn, "local/qwen3@http://127.0.0.1:11434/v1");
    const out = await run([
      ...["grant", psn, "--harness", hrn, "--slot", "asker", "--purpose", "communication"],
      ...["--processing", "this-computer", ...more],
    ]);
    const pgr = /pgr_[0-9a-z]{26}/.exec(out.lines[0] ?? "")?.[0];
    if (pgr === undefined) throw new Error(out.lines.join("\n"));
    return pgr;
  };
  const NOT_BUILT = (hrn: string): string =>
    `These harnesses can't use this profile's notes until a note or grant on it changes again: ${hrn}.`;

  test("a change names the harness whose pack could not be built again", async () => {
    if (process.platform === "win32") return; // file modes
    expect((await run(["init", "--custody", "file"])).exitCode).toBe(0);
    const psn = await addMe();
    const hrn = "hrn_00000000000000c1";
    const noted = await run(["note", psn, "--area", "tone"], ["Prefers short replies.", ""]);
    const pcl = /pcl_[0-9a-z]{26}/.exec(noted.lines[0] ?? "")?.[0] as string;
    await granted(psn, hrn);
    // The harness's key refuses to be read while its file is open to others.
    const keyFile = join(hangarRoot, "people", "keys", `harness-${hrn}.key`);
    chmodSync(keyFile, 0o644);
    for (const [argv, input] of [
      [
        ["note", psn, "--area", "tone"],
        ["Likes lists.", ""],
      ],
      [
        ["edit", pcl],
        ["Prefers long replies.", ""],
      ],
      [["set", psn, "--off-limits", "health"], []],
      [["review", pcl, "--as", "reject"], []],
    ] as const) {
      const out = await run(argv, input);
      expect([argv[0], out.exitCode, out.lines.at(-1)]).toEqual([argv[0], 0, NOT_BUILT(hrn)]);
    }
    chmodSync(keyFile, 0o600);
    expect((await run(["review", pcl, "--as", "reopen"])).lines).toEqual([
      "Reopened. It waits in review.",
    ]);
    // Each change derives keys, which is slow on a busy machine.
  }, 20_000);

  test("--until takes a day, and nothing else", async () => {
    await setUp();
    const psn = await addMe();
    const pgr = await granted(psn, "hrn_00000000000000c2", "--until", "2026-12-31");
    expect(JSON.parse((await run(["grants", psn, "--json"])).lines.join("\n")).items).toEqual([
      expect.objectContaining({ grant: pgr, state: "active", expiresAt: expect.any(String) }),
    ]);
    await expect(granted(psn, "hrn_00000000000000c3", "--until", "12/31/2026")).rejects.toThrow(
      "The end date is a day written like 2026-12-31, today or later.",
    );
  }, 20_000); // setting up and a grant derive keys

  const REVOKED = "Revoked. The harness can't read these notes any more.";
  const WITHDREW = "1 waiting request(s) from those conversations were withdrawn.";
  const SESSION = "sess_00000000000000a1";
  const uncheckedLine = (words: string, pgr: string, next = "Run this again"): string =>
    `Waiting requests from those conversations could not be checked: ${words}. ${next}: crewhaus people revoke ${pgr}`;

  /** A granted harness with one conversation that used the grant, and a request waiting in it. */
  const waiting = async (psn: string, hrn: string) => {
    const pgr = await granted(psn, hrn);
    const dir = join(base, `harness-${hrn}`);
    const sessions = join(dir, ".crewhaus", "sessions");
    const touched = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(touched, ".."), { recursive: true });
    const row = { v: 1, at: "2026-11-12T08:00:00.000Z", session: SESSION, grant: pgr, rev: 1 };
    writeFileSync(touched, `${JSON.stringify(row)}\n`);
    writeFileSync(join(sessions, `${SESSION}.jsonl`), "");
    const id = `appr_${"a1".repeat(8)}`;
    await createPendingApprovalStore({ rootDir: sessions }).persist({
      id,
      toolName: "send_note",
      inputHash: hashApprovalInput("send_note", {}),
      input: {},
      runId: "run_abcd1234",
      sessionId: SESSION,
      surface: "single-turn",
      createdAt: "2026-11-12T08:00:00.000Z",
    } as never);
    const open = (): readonly string[] => openApprovalsIn(sessions, [SESSION], clock);
    expect(open()).toEqual([id]);
    return { pgr, dir, sessions, touched, open };
  };

  const MISSING = "some of them are no longer where the harness keeps its own";
  const OUTSIDE = "the harness's conversations are kept outside its folder";
  const UNKNOWN = "the harness isn't registered here, or it isn't in its folder";
  /** What to do about each, where it is not only to run it again. */
  const NEXT: Readonly<Record<string, string>> = {
    [MISSING]:
      "If it keeps them somewhere else, set CREWHAUS_SESSION_DIR to that and run this again",
    [OUTSIDE]: "Once CREWHAUS_SESSION_DIR names a folder inside it, run this again",
    [UNKNOWN]:
      "Once its folder is back, or registered again (crewhaus harness add <dir>), run this again",
  };

  /** The effects of the last revoke's receipt, as `[kind, status, note]`, and a count beside a note. */
  const revokeEffects = (): unknown[] => {
    const fold = foldStates(workspaceCommandsLedger(hangarRoot));
    if (!fold.ok) throw new Error("the ledger can't be read");
    const last = [...fold.objects.values()]
      .map((found) => receiptOf(found.record))
      .filter((receipt) => receipt.kind === "people.grants.revoke")
      .at(-1);
    expect(last?.state).toBe("succeeded");
    return (last?.effects ?? []).map((effect) => [
      effect.kind,
      effect.status,
      effect.note,
      ...(effect.note !== undefined && effect.observed !== undefined ? [effect.observed] : []),
    ]);
  };

  test("a revoke withdraws the waiting requests, or says why it could not check them", async () => {
    await setUp();
    const psn = await addMe();
    type Scene = Awaited<ReturnType<typeof waiting>>;
    const causes: readonly (readonly [
      reason: string,
      words: string,
      withdrawn: boolean,
      break_: (s: Scene) => void,
    ])[] = [
      [
        "harness-unknown",
        UNKNOWN,
        false,
        () => {
          registered = [];
        },
      ],
      ["harness-unknown", UNKNOWN, false, (s) => renameSync(s.dir, `${s.dir}-away`)],
      [
        // Where a volume is mounted once it is back.
        "harness-unknown",
        UNKNOWN,
        false,
        (s) => {
          renameSync(s.dir, `${s.dir}-away`);
          mkdirSync(s.dir);
        },
      ],
      [
        "conversations-missing",
        MISSING,
        false,
        (s) => writeFileSync(join(s.dir, ".env"), "CREWHAUS_SESSION_DIR=.crewhaus/other\n"),
      ],
      [
        "conversations-missing",
        MISSING,
        true,
        (s) => {
          const more = { v: 1, at: "t", session: "sess_00000000000000a2", grant: s.pgr, rev: 1 };
          writeFileSync(s.touched, `${readFileSync(s.touched, "utf8")}${JSON.stringify(more)}\n`);
        },
      ],
      [
        "sessions-elsewhere",
        OUTSIDE,
        false,
        (s) => writeFileSync(join(s.dir, ".env"), `CREWHAUS_SESSION_DIR=${join(base, "out")}\n`),
      ],
      [
        "records-unread",
        "part of the harness's records can't be read",
        true,
        (s) => writeFileSync(s.touched, `{\n${readFileSync(s.touched, "utf8")}`),
      ],
      [
        "approvals-unread",
        "the harness's list of requests can't be read",
        false,
        (s) => {
          rmSync(join(s.sessions, "approvals.jsonl"));
          mkdirSync(join(s.sessions, "approvals.jsonl"));
        },
      ],
      [
        "withdrawal-failed",
        "withdrawing them stopped with an error",
        false,
        (s) => mkdirSync(join(s.sessions, "approvals.d", "lock"), { recursive: true }),
      ],
    ];
    for (const [i, [reason, words, withdrawn, damage]] of causes.entries()) {
      registered = [];
      const s = await waiting(psn, `hrn_00000000000000d${i}`);
      damage(s);
      const out = await run(["revoke", s.pgr]);
      expect(out).toEqual({
        lines: [
          REVOKED,
          ...(withdrawn ? [WITHDREW] : []),
          ...(reason === "withdrawal-failed"
            ? [
                expect.stringMatching(/^Not every waiting request could be withdrawn: ./),
                `Run this again once that is fixed: crewhaus people revoke ${s.pgr}`,
              ]
            : [uncheckedLine(words, s.pgr, NEXT[words])]),
        ],
        // The grant has ended; a script is told that requests may still wait.
        exitCode: 1,
      });
      expect(revokeEffects()).toEqual([
        ["vault", "done", undefined],
        [
          "approvals",
          reason === "withdrawal-failed" ? "failed" : "unknown",
          reason,
          ...(withdrawn ? ["1"] : []),
        ],
      ]);
      if (withdrawn) expect(s.open()).toEqual([]);
    }
    registered = [];
    const whole = await waiting(psn, "hrn_00000000000000df");
    expect((await run(["revoke", whole.pgr])).lines).toEqual([REVOKED, WITHDREW]);
    expect(whole.open()).toEqual([]);
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 60_000);

  test("run again once the records can be read, a revoke withdraws what still waits", async () => {
    await setUp();
    const psn = await addMe();
    const s = await waiting(psn, "hrn_00000000000000db");
    const aside = join(base, "touched-aside.jsonl");
    renameSync(s.touched, aside);
    symlinkSync(aside, s.touched);
    expect((await run(["revoke", s.pgr])).lines).toEqual([
      REVOKED,
      uncheckedLine("part of the harness's records can't be read", s.pgr),
    ]);
    expect(s.open()).toHaveLength(1);
    rmSync(s.touched);
    renameSync(aside, s.touched);
    expect(await run(["revoke", s.pgr])).toEqual({ lines: [REVOKED, WITHDREW], exitCode: 0 });
    expect(s.open()).toEqual([]);
    expect(revokeEffects()).toEqual([
      ["vault", "skipped", undefined],
      ["approvals", "done", undefined],
    ]);
    // Setting the profiles up and a grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a revoke looks where a start from here keeps the conversations", async () => {
    await setUp();
    const psn = await addMe();
    const s = await waiting(psn, "hrn_00000000000000e1");
    const plain = env;
    // An exported variable wins over the harness's own files, inside its folder or out of it.
    for (const [dir, words] of [
      [join(base, "out"), OUTSIDE],
      [join(s.dir, ".crewhaus", "other"), MISSING],
    ] as const) {
      writeFileSync(join(s.dir, ".env"), "CREWHAUS_SESSION_DIR=.crewhaus/sessions\n");
      env = { ...plain, CREWHAUS_SESSION_DIR: dir };
      expect((await run(["revoke", s.pgr])).lines).toEqual([
        REVOKED,
        uncheckedLine(words, s.pgr, NEXT[words]),
      ]);
      expect(s.open()).toHaveLength(1);
    }
    env = plain;
    expect((await run(["revoke", s.pgr])).lines).toEqual([REVOKED, WITHDREW]);
    expect(s.open()).toEqual([]);
    // Setting the profiles up and a grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a conversation the session store let go of is no request left unchecked", async () => {
    await setUp();
    const psn = await addMe();
    const s = await waiting(psn, "hrn_00000000000000e6");
    const day = 86_400_000;
    const RECENT = "sess_00000000000000a2";
    const CHILD = "sess_00000000000000a3";
    const ledger = runsLedger(s.dir);
    const ran = (session: string, ms: number, ended = ms): void => {
      const id = mintId("run");
      append(ledger, { id, state: "running", session, at: new Date(ms).toISOString() });
      append(ledger, { id, state: "succeeded", at: new Date(ended).toISOString() });
    };
    writeFileSync(join(s.sessions, `${SESSION}.json`), "{}");
    ran(SESSION, T0);
    clock = T0 + 40 * day;
    await utimes(join(s.sessions, `${SESSION}.json`), new Date(T0), new Date(T0));
    const evicted = await evictExpiredSessions({ rootDir: s.sessions, now: () => new Date(clock) });
    expect(evicted.evictedIds).toEqual([SESSION]);
    expect(existsSync(join(s.sessions, `${SESSION}.jsonl`))).toBe(false);
    // Its request was in the file that was read, so there is nothing to run again.
    expect((await run(["revoke", s.pgr])).lines).toEqual([REVOKED, WITHDREW]);
    expect(revokeEffects()).toEqual([
      ["vault", "done", undefined],
      ["approvals", "done", undefined],
    ]);
    // One whose run ended a day ago has not been let go of, however long ago it began.
    ran(SESSION, T0, clock - day);
    const unchecked = [REVOKED, uncheckedLine(MISSING, s.pgr, NEXT[MISSING])];
    expect((await run(["revoke", s.pgr])).lines).toEqual(unchecked);
    const row = (session: string, ms: number) =>
      `${JSON.stringify({ v: 1, at: new Date(ms).toISOString(), session, grant: s.pgr, rev: 1 })}\n`;
    // Nor has one used on the last day it is kept.
    for (const [ms, lines] of [
      [clock - 30 * day - 1, [REVOKED]],
      [clock - 30 * day, unchecked],
    ] as const) {
      writeFileSync(s.touched, row(RECENT, T0));
      ran(RECENT, ms);
      expect((await run(["revoke", s.pgr])).lines).toEqual(lines);
    }
    // With no run on record, an old row says nothing of when it was last used.
    writeFileSync(s.touched, row("sess_00000000000000a4", T0));
    expect((await run(["revoke", s.pgr])).lines).toEqual(unchecked);
    // A sub-agent's conversation ages out by itself, while the one that started it goes on.
    writeFileSync(s.touched, row(SESSION, T0));
    for (const [ms, lines] of [
      [clock - 30 * day - 1, [REVOKED]],
      [clock - 30 * day, unchecked],
    ] as const) {
      const start = { ts: ms, version: 1, kind: "sub_agent_start" };
      writeFileSync(
        join(s.sessions, `${SESSION}.jsonl`),
        `${JSON.stringify({ ...start, payload: { name: "helper", childSessionId: CHILD } })}\n`,
      );
      expect((await run(["revoke", s.pgr])).lines).toEqual(lines);
    }
    // Setting the profiles up and a grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("an erasure finishes only where it looked for the conversations when it began", async () => {
    await setUp();
    const psn = await addMe();
    const s = await waiting(psn, "hrn_00000000000000e7");
    const plain = env;
    const data = join(s.dir, "data", "sessions");
    mkdirSync(join(data, ".."));
    renameSync(s.sessions, data);
    const log = join(data, `${SESSION}.jsonl`);
    // From here nothing is found of it, and the dry run says so.
    const line =
      /^ {2}a conversation that used it and is not where the harness hrn_00000000000000e7/;
    const dry = await run(["erase", psn, "--dry-run"]);
    expect(dry.lines.filter((l) => line.test(l))).toHaveLength(1);
    env = { ...plain, CREWHAUS_SESSION_DIR: "data/sessions" };
    const there = await run(["erase", psn, "--dry-run"]);
    expect(there.lines.filter((l) => line.test(l))).toEqual([]);
    // It stops at the withdrawal, once the profile is marked.
    mkdirSync(join(data, "approvals.d", "lock"), { recursive: true });
    await expect(run(["erase", psn], ["Sam"])).rejects.toThrow();
    rmSync(join(data, "approvals.d", "lock"), { recursive: true });
    env = plain;
    await expect(run(["erase", psn])).rejects.toThrow("set CREWHAUS_SESSION_DIR as it was then");
    expect(existsSync(log)).toBe(true);
    env = { ...plain, CREWHAUS_SESSION_DIR: join(s.dir, "data", "sessions") };
    expect((await run(["erase", psn])).lines[0]).toStartWith("Erased.");
    expect(existsSync(log)).toBe(false);
    // Setting the profiles up, a grant and four looks at a whole harness.
  }, 40_000);

  test("an erasure begun where no conversation is finishes where the harness keeps them", async () => {
    await setUp();
    const plain = env;
    for (const [i, folder] of [false, true].entries()) {
      registered = [];
      const psn = await addMe();
      const hrn = `hrn_00000000000000f${i}`;
      const s = await waiting(psn, hrn);
      const data = join(s.dir, "data", "sessions");
      mkdirSync(join(data, ".."));
      renameSync(s.sessions, data);
      if (folder) mkdirSync(s.sessions);
      const log = join(data, `${SESSION}.jsonl`);
      const there = `a conversation that used it and is not where the harness ${hrn} keeps its own now: ${SESSION}. It may have aged out. If it is kept somewhere else`;
      const begin = (): Promise<PeopleCommandResult> => run(["erase", psn], ["Sam"]);
      // Something else stops it, once the profile is marked.
      const lock = folder
        ? join(s.sessions, "approvals.d", "lock")
        : join(hangarRoot, "people", "harnesses", hrn, "index.sealed");
      if (!folder) rmSync(lock);
      mkdirSync(lock, { recursive: true });
      if (folder) await expect(begin()).rejects.toThrow();
      else expect((await begin()).exitCode).toBe(1);
      rmSync(lock, { recursive: true });
      const asked = prompts.join("");
      expect(asked).toContain(`  ${there}, set CREWHAUS_SESSION_DIR to that before you erase.`);
      expect(asked).not.toContain("1 conversations that used it");
      env = { ...plain, CREWHAUS_SESSION_DIR: "data/sessions" };
      const done = await run(["erase", psn]);
      expect(done.lines[0]).toStartWith("Erased.");
      expect(done.lines.join("\n")).not.toContain("a conversation that used it");
      expect(existsSync(log)).toBe(false);
      env = plain;
      prompts = [];
    }
    // Run start to end where it is not, the answer says which one is left, and what to do;
    // with no folder for conversations at all too.
    for (const [i, folder] of [true, false].entries()) {
      registered = [];
      const psn = await addMe();
      const hrn = `hrn_00000000000000f${2 + i}`;
      const s = await waiting(psn, hrn);
      rmSync(folder ? join(s.sessions, `${SESSION}.jsonl`) : s.sessions, { recursive: true });
      expect((await run(["erase", psn], ["Sam"])).lines).toContain(
        `  a conversation that used it and is not where the harness ${hrn} keeps its own now: ${SESSION}. It may have aged out. If it is kept somewhere else, delete it there by hand.`,
      );
    }
    // Four profiles, each with a grant and an erasure.
  }, 80_000);

  test("many conversations that stay are named by the first few and how many more", async () => {
    await setUp();
    const psn = await addMe();
    const s = await waiting(psn, "hrn_00000000000000f5");
    const ids = Array.from(
      { length: 12 },
      (_, i) => `sess_${(i + 1).toString(16).padStart(16, "0")}`,
    );
    const at = "2026-11-12T08:00:00.000Z";
    const rows = (named: readonly string[]) =>
      named.map((session) => `${JSON.stringify({ v: 1, at, session, grant: s.pgr, rev: 1 })}\n`);
    rmSync(join(s.sessions, `${SESSION}.jsonl`));
    const said = (lines: readonly string[]) =>
      lines.filter((line) => line.startsWith("  conversations that used it and are not where"));
    writeFileSync(s.touched, rows(ids.slice(0, 10)).join(""));
    expect(said((await run(["erase", psn, "--dry-run"])).lines)[0]).toContain(
      ` now: ${ids.slice(0, 10).join(", ")}. They may`,
    );
    writeFileSync(s.touched, rows(ids).join(""));
    const first = ids.slice(0, 10).join(", ");
    expect(said((await run(["erase", psn, "--dry-run"])).lines)[0]).toContain(
      ` now: ${first} and 2 more. They may`,
    );
    const done = await run(["erase", psn], ["Sam"]);
    expect(said(done.lines)[0]).toContain(
      ` now: ${first} and 2 more (all are in people/erasures.jsonl). They may`,
    );
    // The erasure's record has every one of them.
    const record = readFileSync(join(hangarRoot, "people", "erasures.jsonl"), "utf8");
    for (const id of ids) expect(record).toContain(id);
    // Setting the profiles up, a grant and an erasure derive keys.
  }, 20_000);

  test("an erasure that stops says which harness lost notes no grant gives it", async () => {
    await setUp();
    const [psn, other] = [await addMe(), await addMe()];
    const s = await waiting(psn, "hrn_00000000000000f6");
    const hrn = "hrn_00000000000000f7";
    const lost = await granted(other, hrn);
    rmSync(join(hangarRoot, "people", "grants", `${lost}.json`));
    const line = `Notes were taken out of ${hrn} that no grant on record gives it.`;
    // It stops at the withdrawal, once the profile is marked and the packs are cleared.
    const lock = join(s.sessions, "approvals.d", "lock");
    mkdirSync(lock, { recursive: true });
    await expect(run(["erase", psn], ["Sam"])).rejects.toThrow(line);
    rmSync(lock, { recursive: true });
    const done = await run(["erase", psn]);
    expect(done.lines[0]).toStartWith("Erased.");
    expect(done.lines.at(-1)).toStartWith(line);
    // Setting the profiles up, two grants and an erasure run twice.
  }, 30_000);

  test("notes no grant on record gives a harness are taken out, and that is said", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000f4";
    const s = await waiting(psn, hrn);
    rmSync(join(hangarRoot, "people", "grants", `${s.pgr}.json`));
    const noted = await run(["note", psn, "--area", "tone"], ["Likes lists.", ""]);
    expect([noted.exitCode, noted.lines.at(-1)]).toEqual([
      0,
      `Notes were taken out of ${hrn} that no grant on record gives it. If a grant's file was lost, restore it from a backup: the harness reads its notes again once one of them, or a grant there, changes.`,
    ]);
    // An erasure can't tell whose the conversation under that grant was, and says so.
    const said = `  conversations in the harness ${hrn} that used a profile under a grant with no record here. Whether it was this profile can't be told. `;
    expect((await run(["erase", psn, "--dry-run"])).lines).toContain(
      `${said}If that grant's file was lost, restore it from a backup before you erase.`,
    );
    expect((await run(["erase", psn], ["Sam"])).lines).toContain(
      `${said}If it was, remove them there by hand.`,
    );
    // A new grant on a harness that lost one says it the same way.
    registered = [];
    const again = await addMe();
    const other = await waiting(again, "hrn_00000000000000f8");
    rmSync(join(hangarRoot, "people", "grants", `${other.pgr}.json`));
    const given = await run([
      ...["grant", again, "--harness", "hrn_00000000000000f8"],
      ...["--slot", "helper", "--purpose", "communication", "--processing", "this-computer"],
    ]);
    expect(given.exitCode).toBe(0);
    expect(given.lines).toContainEqual(
      expect.stringMatching(/^Notes were taken out of hrn_00000000000000f8 that no grant/),
    );
    // Setting the profiles up and two grants derive keys, which is slow on a busy machine.
  }, 30_000);

  test("an erasure says which index it deleted, also one finished by recovery", async () => {
    if (process.platform === "win32") return; // file modes
    expect((await run(["init", "--custody", "file"])).exitCode).toBe(0);
    for (const [i, recovered] of [false, true].entries()) {
      registered = [];
      const [psn, other] = [await addMe(), await addMe()];
      const hrn = `hrn_00000000000000f${6 + i}`;
      const s = await waiting(psn, hrn);
      registered = [];
      await granted(other, hrn);
      const keyFile = join(hangarRoot, "people", "keys", `harness-${hrn}.key`);
      chmodSync(keyFile, 0o644);
      if (recovered) {
        // Marked, and then the process died: its receipt is left as it was accepted.
        const vault = openVault({
          root: join(hangarRoot, "people"),
          env,
          secrets,
          now: () => clock,
        });
        if (!vault.ok) throw new Error(vault.reason);
        const by = vault.row(psn)?.owner as string;
        const cmd = mintId("cmd");
        await vault.write(async (w) =>
          w.markErasing(psn, {
            ...{ per: mintId("per"), by, at: "2026-11-12T08:59:00.000Z", kekTarget: 2, cmd },
            ...{ inventoryDigest: "0".repeat(64), planDigest: "1".repeat(64), residue: [] },
            removed: { notes: 0, revisions: 0, rejected: 0, exports: 0 },
            reach: [{ hrn, grants: [s.pgr], sessions: [], runs: [], decisions: [] }],
          }),
        );
        append(workspaceCommandsLedger(hangarRoot), {
          ...{ v: 1, id: cmd, kind: "people.erasure.run", target: `home/person/${psn}`, actor: by },
          ...{ via: "cli", fingerprint: "f".repeat(64), state: "accepted", effects: [] },
          acceptedAt: "2026-11-12T08:59:00.000Z",
          executor: {
            ...{ pid: 4_000_000, startedAt: "1970-01-01T00:00:01.000Z", host: hostname() },
            head: "cli",
          },
          retry: { retryable: false, safety: "not-idempotent" },
        });
      }
      const out = await run(["erase", psn], recovered ? [] : ["Sam"]);
      expect([out.lines[0]?.slice(0, 7), out.lines.at(-1)]).toEqual([
        "Erased.",
        `The key of ${hrn} can't be read, so it finds none of its other grants until one of them, or a note under one, changes.`,
      ]);
      const fold = foldStates(workspaceCommandsLedger(hangarRoot));
      const effects = fold.ok
        ? [...fold.objects.values()].flatMap((found) => receiptOf(found.record).effects)
        : [];
      expect(effects).toContainEqual({ kind: "index", status: "failed", observed: hrn });
      chmodSync(keyFile, 0o600);
    }
    // Four profiles, four grants and two erasures.
  }, 60_000);

  test("a revoke is made without the harness's key, and says what else finds nothing there", async () => {
    if (process.platform === "win32") return; // file modes
    expect((await run(["init", "--custody", "file"])).exitCode).toBe(0);
    const psn = await addMe();
    const hrn = "hrn_00000000000000e2";
    const s = await waiting(psn, hrn);
    const kept = await granted(psn, hrn);
    const keyFile = join(hangarRoot, "people", "keys", `harness-${hrn}.key`);
    chmodSync(keyFile, 0o644);
    expect(await run(["revoke", s.pgr])).toEqual({
      lines: [
        REVOKED,
        `The key of ${hrn} can't be read, so it finds none of its other grants until one of them, or a note under one, changes.`,
        WITHDREW,
      ],
      exitCode: 0,
    });
    chmodSync(keyFile, 0o600);
    const items = JSON.parse((await run(["grants", psn, "--json"])).lines.join("\n")).items as {
      grant: string;
      state: string;
    }[];
    expect(items.map((g) => [g.grant, g.state]).sort()).toEqual(
      [
        [s.pgr, "revoked"],
        [kept, "active"],
      ].sort(),
    );
    // Setting the profiles up and two grants derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a grant file that can't be read is said so, by a revoke and by every list", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000e3";
    const pgr = await granted(psn, hrn);
    writeFileSync(join(hangarRoot, "people", "grants", `${pgr}.json`), "{");
    const UNREAD = "1 grant file can't be read, so this may not be every grant.";
    for (const argv of [
      ["grants", psn],
      ["manifest", hrn],
    ]) {
      expect((await run(argv)).lines.slice(-2)).toEqual([
        UNREAD,
        `  grants/${pgr}.json. To take the notes under it out of its harness: crewhaus people revoke ${pgr}`,
      ]);
      expect(JSON.parse((await run([...argv, "--json"])).lines.join("\n"))).toEqual({
        items: [],
        unread: 1,
        unreadGrants: [pgr],
      });
    }
    const noted = await run(["note", psn, "--area", "tone"], ["Likes lists.", ""]);
    expect([noted.exitCode, noted.lines.join("\n")]).toEqual([
      1,
      expect.stringContaining(`crewhaus people revoke ${pgr}`),
    ]);
    const out = await run(["revoke", pgr]);
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toBe("This grant's file can't be read, so it can't be marked as revoked.");
    expect(out.lines[1]).toContain(
      `Repair grants/${pgr}.json or restore it from a backup, then run this again.`,
    );
    expect(existsSync(join(hangarRoot, "people", "harnesses", hrn, "packs", `${pgr}.sealed`))).toBe(
      false,
    );
    // Setting the profiles up and a grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a change that was refused names the harness it left without the notes too", async () => {
    if (process.platform === "win32") return; // links to folders
    expect((await run(["init", "--custody", "file"])).exitCode).toBe(0);
    const psn = await addMe();
    const [first, second] = ["hrn_00000000000000e4", "hrn_00000000000000e5"] as const;
    const noted = await run(["note", psn, "--area", "tone"], ["Prefers short replies.", ""]);
    const pcl = /pcl_[0-9a-z]{26}/.exec(noted.lines[0] ?? "")?.[0] as string;
    await granted(psn, first);
    await granted(psn, second);
    const people = join(hangarRoot, "people");
    chmodSync(join(people, "keys", `harness-${first}.key`), 0o644);
    const packs = join(people, "harnesses", second, "packs");
    renameSync(packs, join(base, "aside"));
    symlinkSync(join(base, "aside"), packs);
    const out = await run(["review", pcl, "--as", "reject"]);
    expect([out.exitCode, out.lines.at(-1)]).toEqual([1, NOT_BUILT(first)]);
    // So does an edit of a note that another edit changed just before it was written.
    rmSync(packs);
    renameSync(join(base, "aside"), packs);
    const notes = readdirSync(people, { recursive: true, encoding: "utf8" })
      .map((rel) => join(people, rel))
      .find((path) => path.includes(join(psn, "claims")) && path.endsWith(".sealed")) as string;
    const before = readFileSync(notes);
    expect((await run(["edit", pcl], ["Prefers long replies.", ""])).exitCode).toBe(0);
    const after = readFileSync(notes);
    writeFileSync(notes, before);
    const edits = () => {
      const fold = foldStates(workspaceCommandsLedger(hangarRoot));
      const kinds = fold.ok ? [...fold.objects.values()].map((o) => o.record["kind"]) : [];
      return kinds.filter((kind) => kind === "people.claims.revise").length;
    };
    onNow = () => {
      // The second edit is on record and has not reached the vault yet.
      if (edits() !== 2) return;
      onNow = undefined;
      writeFileSync(notes, after);
    };
    const stale = await run(["edit", pcl], ["Prefers none.", ""]);
    expect(onNow).toBeUndefined();
    expect([stale.exitCode, stale.lines[0], stale.lines.at(-1)]).toEqual([
      1,
      "This note changed since you opened it. It now says:",
      NOT_BUILT(first),
    ]);
    // A folder no grant of this profile names stops nothing, and is named when it can't be cleared.
    chmodSync(join(people, "keys", `harness-${first}.key`), 0o600);
    const third = "hrn_00000000000000e8";
    mkdirSync(join(people, "harnesses", third));
    symlinkSync(join(base, "elsewhere"), join(people, "harnesses", third, "packs"));
    const changed = await run(["review", pcl, "--as", "reject"]);
    expect([changed.exitCode, changed.lines.at(-1)]).toEqual([
      0,
      `These folders in the vault can't be cleared, so an old copy of this profile's notes may still be in them: harnesses/${third}/packs. Make them readable and writable; the profile's next change clears them.`,
    ]);
    // Setting the profiles up and two grants derive keys, which is slow on a busy machine.
  }, 20_000);

  /** Ask for a grant on `hrn` and answer the exit code and the lines. */
  const ask = async (psn: string, hrn: string, ...processing: string[]) => {
    const out = await run([
      "grant",
      psn,
      "--harness",
      hrn,
      "--slot",
      "asker",
      "--purpose",
      "communication",
      "--processing",
      ...processing,
    ]);
    return { given: out.exitCode === 0, text: out.lines.join("\n") };
  };
  const envFile = (hrn: string, text: string) =>
    writeFileSync(join(base, `harness-${hrn}`, ".env"), text);

  test("the check reads the environment a start from the harness's folder gets", async () => {
    await setUp();
    const psn = await addMe();
    const HERE = "http://127.0.0.1:4000";
    const THERE = "https://proxy.example/v1";
    const rows: readonly (readonly [file: string | undefined, own: string | undefined, boolean])[] =
      [
        [undefined, undefined, false],
        [HERE, undefined, true],
        [undefined, HERE, true],
        // The process's own variable wins over the file's, an empty one included.
        [THERE, HERE, true],
        [HERE, THERE, false],
        [HERE, "", false],
      ];
    const plain = env;
    for (const [i, [file, own, given]] of rows.entries()) {
      const hrn = `hrn_00000000000000f${i}`;
      registerHarness(hrn, "claude-sonnet-4-5");
      if (file !== undefined) envFile(hrn, `ANTHROPIC_BASE_URL=${file}\n`);
      env = own !== undefined ? { ...plain, ANTHROPIC_BASE_URL: own } : plain;
      const answer = await ask(psn, hrn, "this-computer");
      expect([file, own, answer.given]).toEqual([file, own, given]);
    }
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a harness whose environment selects Vertex AI does not fit a grant for gemini", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000a1";
    registerHarness(hrn, "gemini/gemini-2.5-pro");
    envFile(hrn, "GOOGLE_GENAI_USE_VERTEXAI=true\n");
    const refused = await ask(psn, hrn, "listed", "--service", "gemini");
    expect(refused.given).toBe(false);
    expect(refused.text).toContain("not one of the services listed");
    expect((await ask(psn, hrn, "listed", "--service", "vertex")).given).toBe(true);
    envFile(hrn, "");
    expect((await ask(psn, hrn, "listed", "--service", "gemini")).given).toBe(true);
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a proxy elsewhere refuses a this-computer grant, unless NO_PROXY covers the model's host", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000a2";
    registerHarness(hrn, "local/qwen3@http://127.0.0.1:11434/v1");
    const proxy = "http_proxy=http://user:word@proxy.example:3128\n";
    envFile(hrn, proxy);
    const refused = await ask(psn, hrn, "this-computer");
    expect(refused.given).toBe(false);
    expect(refused.text).toContain("proxy.example");
    expect(refused.text).toContain("NO_PROXY");
    expect(refused.text).not.toContain("word");
    // Each list that is set has to name the host, and the refusal says so.
    envFile(hrn, `${proxy}NO_PROXY=127.0.0.1\nno_proxy=corp.example\n`);
    const other = await ask(psn, hrn, "this-computer");
    expect(other.given).toBe(false);
    expect(other.text).toContain("add 127.0.0.1 to NO_PROXY, and to no_proxy if that is set");
    envFile(hrn, `${proxy}NO_PROXY=127.0.0.1\nno_proxy=corp.example,127.0.0.1\n`);
    expect((await ask(psn, hrn, "this-computer")).given).toBe(true);
    envFile(hrn, `${proxy}NO_PROXY=127.0.0.1\n`);
    expect((await ask(psn, hrn, "this-computer")).given).toBe(true);
    // A server here that is reached over https has a proxy too.
    const secure = "hrn_00000000000000a3";
    registerHarness(secure, "local/qwen3@https://localhost:8443/v1");
    envFile(secure, "HTTPS_PROXY=http://proxy.example:3128\n");
    const https = await ask(psn, secure, "this-computer");
    expect([https.given, https.text.includes("proxy.example")]).toEqual([false, true]);
    envFile(secure, "HTTPS_PROXY=http://proxy.example:3128\nNO_PROXY=localhost\n");
    expect((await ask(psn, secure, "this-computer")).given).toBe(true);
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("a named service is judged by its proxy once its certificate may be the proxy's, unless NO_PROXY names its host", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000a5";
    registerHarness(hrn, "groq/llama-3.3-70b");
    const proxy = "HTTPS_PROXY=http://proxy.example:3128\n";
    envFile(hrn, proxy);
    expect((await ask(psn, hrn, "listed", "--service", "groq")).given).toBe(true);
    for (const trust of [
      "NODE_TLS_REJECT_UNAUTHORIZED=0",
      "NODE_EXTRA_CA_CERTS=/etc/ssl/corp.pem",
      "SSL_CERT_FILE=/etc/ssl/corp.pem",
    ]) {
      envFile(hrn, `${proxy}${trust}\n`);
      const refused = await ask(psn, hrn, "listed", "--service", "groq");
      expect([trust, refused.given]).toEqual([trust, false]);
      expect(refused.text).toContain("proxy.example");
      expect(refused.text).toContain("add api.groq.com to NO_PROXY");
      // The advice settles it, as it does for the run itself.
      envFile(hrn, `${proxy}${trust}\nNO_PROXY=api.groq.com\n`);
      expect((await ask(psn, hrn, "listed", "--service", "groq")).given).toBe(true);
    }
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 20_000);

  test("the injection classifier's model is one of the places checked, as a start would name it", async () => {
    await setUp();
    const psn = await addMe();
    const hrn = "hrn_00000000000000a4";
    registerHarness(hrn, "local/qwen3@http://127.0.0.1:11434/v1");
    envFile(hrn, "CREWHAUS_PI_CLASSIFIER_MODEL=openai/gpt-4o-mini\n");
    const refused = await ask(psn, hrn, "this-computer");
    expect(refused.given).toBe(false);
    expect(refused.text).toContain("CREWHAUS_PI_CLASSIFIER_MODEL");
    // The process's own variable wins over the file's.
    env = { ...env, CREWHAUS_PI_CLASSIFIER_MODEL: "local/guard@http://127.0.0.1:11434/v1" };
    expect((await ask(psn, hrn, "this-computer")).given).toBe(true);
    // Setting the profiles up and each grant derive keys, which is slow on a busy machine.
  }, 20_000);
});
