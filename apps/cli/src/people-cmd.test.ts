/**
 * `crewhaus people` through `runPeopleCommand`, against temporary roots, an injected
 * identity, an injected credential store and lines given in place of stdin. Nothing
 * reaches the real `~/.crewhaus` or the real credential store.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTouchedRow } from "@crewhaus/control-records";
import { SAVED_KEY_ROTATION } from "@crewhaus/people-service";
import type { SecretsPort } from "@crewhaus/people/vault";
import { createPendingApprovalStore, foldReadOnly } from "@crewhaus/session-store";
import { type PeopleCommandResult, isRegularFileFd, runPeopleCommand } from "./people-cmd";

let base: string;
let hangarRoot: string;
let env: Record<string, string | undefined>;
let clock: number;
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
    now: () => clock,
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
    expect(await appendTouchedRow(dir, { at, session, ...row })).toBe(true);
    const root = join(dir, ".crewhaus", "sessions");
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
        "Run the same command again once that is fixed.",
      ],
      exitCode: 1,
    });
    // The harness's folder away: its requests can't be looked at.
    renameSync(dir, `${dir}-moved`);
    const away = await run(["revoke", pgr]);
    expect(away.exitCode).toBe(1);
    expect(away.lines.join("\n")).toContain("is not there");
    renameSync(`${dir}-moved`, dir);
    rmSync(blocked, { recursive: true });
    // Taken off the list, its folder is there still, and so is what waits in it.
    const listed = registered.splice(0);
    const off = await run(["revoke", pgr]);
    expect(off.exitCode).toBe(1);
    expect(off.lines).toContainEqual(
      expect.stringContaining(`the harness ${hrn} is not registered here`),
    );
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
