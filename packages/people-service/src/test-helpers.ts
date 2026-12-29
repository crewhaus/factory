/**
 * Test-only: an admin over a temp Hangar root, with the real control service writing
 * its receipts to Home's workspace ledger, as the CLI wires it.
 */
import { onTestFinished } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import { foldStates } from "@crewhaus/control-records";
import { type ControlService, receiptOf, wireControl } from "@crewhaus/control-service";
import {
  type OpenVaultOptions,
  type SecretsPort,
  type Vault,
  harnessKeys,
  indexAad,
  openJson,
  openVault,
  packAad,
  readHarnessKey,
} from "@crewhaus/people/vault";
import {
  type HarnessDataPathEntry,
  type PeopleAdmin,
  type ReceiptsPort,
  createPeopleAdmin,
} from "./admin";
import type { Pack } from "./grants";

const made: string[] = [];

export function removeTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Remove a link to a folder and nothing it leads to. Windows removes one with rmdir. */
export function removeFolderLink(link: string): void {
  if (process.platform === "win32") rmdirSync(link);
  else unlinkSync(link);
}

export function fakeSecrets(): SecretsPort & { readonly items: Map<string, string> } {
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

export type Clock = { now: () => number; advance(ms: number): void };

export function fakeClock(start = Date.parse("2026-11-12T09:00:00.000Z")): Clock {
  let at = start;
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

export type Fixture = {
  readonly hangarRoot: string;
  readonly vaultRoot: string;
  readonly owner: string;
  readonly secrets: ReturnType<typeof fakeSecrets>;
  readonly clock: Clock;
  readonly control: ControlService;
  readonly receipts: ReceiptsPort;
  readonly vault: Vault;
  readonly admin: PeopleAdmin;
  /** An admin acting as someone else, over the same vault and ledger. */
  as(principal: string, extra?: Partial<OpenVaultOptions>): PeopleAdmin;
  /** Every receipt in the workspace ledger, as it stands. */
  receiptsNow(): CommandReceipt[];
};

/** A harness whose every slot is on this computer: any grant fits it. */
const LOCAL_ONLY = (): readonly HarnessDataPathEntry[] => [
  { label: "agent.model", provider: "local", host: "127.0.0.1" },
];

export async function fixture(
  options: {
    readonly custody?: "keychain" | "environment" | "file";
    readonly setUp?: boolean;
  } & Partial<OpenVaultOptions> = {},
): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "people-service-")));
  made.push(base);
  // As each test ends, not all at once when the file does: that is thousands of files. One test
  // makes up to 1,600, and a hook has five seconds unless it says more.
  onTestFinished(removeTempDirs, 20_000);
  const hangarRoot = join(base, "hangar");
  const vaultRoot = join(hangarRoot, "people");
  const owner = mintId("prn");
  const secrets = fakeSecrets();
  const clock = fakeClock();
  const control = wireControl(
    {
      hangarRoot,
      identity: { username: "sam", hostname: "laptop" },
      now: clock.now,
      probe: { isAlive: () => true, startTimeMs: () => undefined },
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
    },
    { mode: "direct" },
  );
  const receipts: ReceiptsPort = (request, effect) => control.commands.submit(request, effect);
  const open = (extra: Partial<OpenVaultOptions> = {}): Vault => {
    const vault = openVault({
      root: vaultRoot,
      secrets,
      env: { CREWHAUS_PEOPLE_SPACE_KEY: "ab".repeat(32) },
      now: clock.now,
      ...options,
      ...extra,
    });
    if (!vault.ok) throw new Error(vault.reason);
    return vault;
  };
  const vault = open();
  const as = (principal: string, extra: Partial<OpenVaultOptions> = {}): PeopleAdmin =>
    createPeopleAdmin({
      vault: open(extra),
      receipts,
      actor: principal,
      now: clock.now,
      harnessDataPath: LOCAL_ONLY,
    });
  const admin = createPeopleAdmin({
    vault,
    receipts,
    actor: owner,
    now: clock.now,
    harnessDataPath: LOCAL_ONLY,
  });
  if (options.setUp !== false) {
    const done = await admin.setup({ custody: options.custody ?? "keychain" });
    if (!done.ok) throw new Error(done.message);
  }
  return {
    hangarRoot,
    vaultRoot,
    owner,
    secrets,
    clock,
    control,
    receipts,
    vault,
    admin,
    as,
    receiptsNow() {
      const fold = foldStates(control.ledgers.workspace());
      if (!fold.ok) return [];
      return [...fold.objects.values()].map((found) => receiptOf(found.record));
    },
  };
}

/** Where a vault is, and what opens its harness keys. */
export type SealedAt = {
  readonly vaultRoot: string;
  /** For keychain custody; without it the key files in the vault are read. */
  readonly secrets?: SecretsPort;
};

async function openSealed(at: SealedAt, hrn: string, rel: string, aad: string): Promise<unknown> {
  const key = await readHarnessKey({
    root: at.vaultRoot,
    hrn,
    ...(at.secrets !== undefined
      ? { custody: "keychain", secrets: at.secrets }
      : { custody: "file" }),
  });
  if (key.state !== "present") throw new Error(key.reason);
  const file = JSON.parse(readFileSync(join(at.vaultRoot, "harnesses", hrn, rel), "utf8")) as {
    iv: string;
    ct: string;
  };
  return openJson((await harnessKeys(key.key)).packs, file, aad);
}

/** A grant's pack as its harness opens it, `undefined` when it does not open at `rev`. */
export async function readPack(at: SealedAt, hrn: string, pgr: string, rev: number): Promise<Pack> {
  return (await openSealed(at, hrn, `packs/${pgr}.sealed`, packAad(hrn, pgr, rev))) as Pack;
}

/** The grants a harness's index names, sorted; `undefined` when it has no index. */
export async function readIndex(at: SealedAt, hrn: string): Promise<string[] | undefined> {
  if (!existsSync(join(at.vaultRoot, "harnesses", hrn, "index.sealed"))) return undefined;
  const index = (await openSealed(at, hrn, "index.sealed", indexAad(hrn))) as {
    refs: Record<string, string[]>;
  };
  return Object.values(index.refs).flat().sort();
}

/** `vault`, with `first` run once, just before the next write takes the lock. */
export function beforeWrite(vault: Vault, first: () => Promise<unknown>): Vault {
  let armed = true;
  return {
    ...vault,
    write: async (fn) => {
      if (armed) {
        armed = false;
        await first();
      }
      return vault.write(fn);
    },
  };
}

/** Whether file modes stop nobody here: Windows has none, and they don't hold for root. */
export const MODES_IGNORED = process.platform === "win32" || process.getuid?.() === 0;

/** Run `body` while `path` has `mode`, then give it back the one it had. */
export async function withMode<T>(path: string, mode: number, body: () => Promise<T>): Promise<T> {
  const before = statSync(path).mode & 0o777;
  chmodSync(path, mode);
  try {
    return await body();
  } finally {
    chmodSync(path, before);
  }
}

/** Flip one byte of the sealed notes of a profile, so they no longer open. */
export function damageNotes(vaultRoot: string, person: string): void {
  const file = filesUnder(vaultRoot).find((path) =>
    path.split(sep).join("/").includes(`/persons/${person}/claims/`),
  );
  if (file === undefined) throw new Error("the profile has no notes to damage");
  const text = readFileSync(file, "utf8");
  const at = text.indexOf('"ct":"') + 6;
  writeFileSync(file, `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}`);
}

/** Every regular file under `dir`. */
export function filesUnder(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const path = join(dir, name);
    const stats = statSync(path);
    if (stats.isDirectory()) out.push(...filesUnder(path));
    else if (stats.isFile()) out.push(path);
  }
  return out;
}

export function scan(roots: readonly string[], marker: string): { hits: string[]; files: number } {
  const hits: string[] = [];
  let files = 0;
  for (const root of roots) {
    for (const file of filesUnder(root)) {
      files++;
      if (readFileSync(file).includes(Buffer.from(marker))) hits.push(file);
    }
  }
  return { hits, files };
}

export function snapshot(roots: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const root of roots) {
    for (const file of filesUnder(root)) {
      const stats = statSync(file);
      out.set(file, `${stats.mtimeMs}|${readFileSync(file).toString("base64")}`);
    }
  }
  return out;
}

/** Throw unless the answer is ok, and hand back its value. */
export function ok<T>(
  answer: { ok: true; value: T } | { ok: false; message: string; reason: string },
): T {
  if (!answer.ok) throw new Error(`${answer.reason}: ${answer.message}`);
  return answer.value;
}
