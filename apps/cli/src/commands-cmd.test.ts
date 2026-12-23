/** `crewhaus commands list|show`: a harness's receipts, newest first, read from its ledger. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { runCommandsCommand } from "./commands-cmd";

const IN_HOMES =
  "Binding or unbinding a repository for a harness on Home's list is recorded in Home's own history, not in this one. Each one printed its cmd_ id: crewhaus commands show <cmd_>";
import { directControl } from "./daemon-cmd";

let base: string;
let dir: string;
let env: Record<string, string>;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-commands-cmd-")));
  dir = join(base, "alpha");
  mkdirSync(dir);
  env = {
    CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("crewhaus commands", () => {
  test("list shows the newest first; show reads one", async () => {
    const control = directControl({ env });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const answer = await control.commands.submit(
        { kind: "controls.pause", ledger: { harness: dir }, via: "cli" },
        async () => ({ settle: { state: "succeeded" }, value: i }),
      );
      if (!answer.ok) throw new Error("refused");
      ids.push(answer.receipt.id);
    }
    const listed = await runCommandsCommand(["list", "--harness", dir], {
      env,
      control: () => control,
    });
    expect(listed.exitCode).toBe(0);
    expect(listed.lines[0]?.startsWith(ids[1] as string)).toBe(true);
    expect(listed.lines[1]?.startsWith(ids[0] as string)).toBe(true);
    const shown = await runCommandsCommand(["show", ids[0] as string, "--harness", dir, "--json"], {
      env,
      control: () => control,
    });
    expect(shown.exitCode).toBe(0);
    expect(JSON.parse(shown.lines.join("\n")).kind).toBe("controls.pause");
  });

  test("every list of one harness says where changes to its repositories are", async () => {
    const control = directControl({ env });
    const out = await runCommandsCommand(["list", "--harness", dir], {
      env,
      control: () => control,
    });
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual(["Nothing is recorded in this harness's own history yet.", IN_HOMES]);
    await control.commands.submit(
      { kind: "controls.pause", ledger: { harness: dir }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: 0 }),
    );
    const some = await runCommandsCommand(["list", "--harness", dir], {
      env,
      control: () => control,
    });
    expect(some.lines).toHaveLength(2);
    expect(some.lines[1]).toBe(IN_HOMES);
    const json = await runCommandsCommand(["list", "--harness", dir, "--json"], {
      env,
      control: () => control,
    });
    expect(JSON.parse(json.lines.join("\n"))).toMatchObject({
      items: [{ kind: "controls.pause" }],
      note: IN_HOMES,
    });
  });

  test("a missing harness, a bad id and an unknown command each say so", async () => {
    const control = directControl({ env });
    expect((await runCommandsCommand(["list"], { env, control: () => control })).exitCode).toBe(55);
    expect(
      (
        await runCommandsCommand(["list", "--harness", join(base, "nope")], {
          env,
          control: () => control,
        })
      ).exitCode,
    ).toBe(56);
    expect(
      (await runCommandsCommand(["show", "cmd_x"], { env, control: () => control })).exitCode,
    ).toBe(55);
    expect(
      (
        await runCommandsCommand(["show", "cmd_01m76e6f05hp514w9j4v3qymka", "--harness", dir], {
          env,
          control: () => control,
        })
      ).exitCode,
    ).toBe(56);
  });
});

describe("what a receipt holds prints with its controls escaped", () => {
  /** Every JSONL file under `root` that holds `needle`. */
  const filesHolding = (root: string, needle: string): string[] =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((name) => join(root, name))
      .filter((path) => path.endsWith(".jsonl") && readFileSync(path, "utf8").includes(needle));

  test("commands list and show, as text and as --json", async () => {
    const control = directControl({ env });
    const answer = await control.commands.submit(
      { kind: "controls.pause", ledger: { harness: dir }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: 0 }),
    );
    if (!answer.ok) throw new Error(answer.refusal.message);
    const id = answer.receipt.id;
    // A record on disk rewritten to hold controls in what show prints.
    const via = `cli${PLANTED_TEXT}`;
    const files = filesHolding(dir, id);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const rows = readFileSync(file, "utf8").trimEnd().split("\n");
      const planted = rows.map((row) => {
        const record = JSON.parse(row) as Record<string, unknown>;
        return JSON.stringify(
          record["id"] === id ? { ...record, via, target: `hrn_x/${PLANTED_TEXT}` } : record,
        );
      });
      writeFileSync(file, `${planted.join("\n")}\n`);
    }
    const text = (
      await runCommandsCommand(["show", id, "--harness", dir], { env, control: () => control })
    ).lines.join("\n");
    expect(text).toContain("via cli");
    expect(rawMarks(text)).toEqual([...noneRaw]);
    expect(text).toContain("via clistart\\u001b]52;c;Y2xpcA==\\u0007mid");
    for (const argv of [
      ["show", id, "--harness", dir, "--json"],
      ["list", "--harness", dir, "--json"],
    ]) {
      const json = (await runCommandsCommand(argv, { env, control: () => control })).lines.join(
        "\n",
      );
      expect(json).toContain("clistart");
      expect(rawMarks(json)).toEqual([...noneRaw]);
    }
  });
});
