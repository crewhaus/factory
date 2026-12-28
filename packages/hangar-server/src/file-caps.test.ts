/**
 * One size limit per kind of file, in every view: a spec Home's views won't read is one
 * preflight won't read either, and a key in an env file a spawn won't read is not the
 * harness's own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_FILE_MAX_BYTES } from "@crewhaus/harness-supervisor";
import { PREFLIGHT_SPEC_MAX_BYTES } from "@crewhaus/preflight";
import { v1Home } from "./__test__/v1-home";
import { SPEC_FILE_MAX_BYTES } from "./spec-read";
import { resolveHarnessSession } from "./thredz";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a spec past the size limit", () => {
  test("the limit is one number for the views and for preflight", () => {
    expect(PREFLIGHT_SPEC_MAX_BYTES).toBe(SPEC_FILE_MAX_BYTES);
  });

  test("the detail, health and preflight routes say the spec is unreadable and report nothing from it", async () => {
    const home = await v1Home();
    try {
      const h = await home.harness("large");
      const spec =
        "name: large\ntarget: cli\nagent:\n  model: claude-sonnet-4-5\n  instructions: Help.\n" +
        "mcp_servers:\n  bad:\n    transport: stdio\n    command: 7\n";
      writeFileSync(
        join(h.dir, "crewhaus.yaml"),
        `${spec}#${"x".repeat(SPEC_FILE_MAX_BYTES + 1024 * 1024)}\n`,
      );

      const preflight = await home.call("GET", `/api/h/${h.id}/preflight`);
      expect(preflight.status).toBe(200);
      const report = preflight.body["report"] as {
        items: Array<{ id: string; level: string; message: string }>;
      };
      const ofSpec = report.items.filter((item) => item.id.startsWith("spec."));
      expect(ofSpec.map((item) => [item.id, item.level])).toEqual([["spec.missing", "blocking"]]);
      expect(ofSpec[0]?.message).toContain("16 MiB");

      const health = await home.call("GET", `/api/h/${h.id}/health`);
      expect(health.status).toBe(200);
      const deductions = JSON.stringify(health.body);
      expect(deductions).toContain('"spec:unreadable"');
      expect(deductions).not.toContain("spec.issue");

      const detail = await home.call("GET", `/api/h/${h.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body["inventory"]).toMatchObject({ specUnreadable: true });
      expect(detail.body["preflight"]).toMatchObject({ blocking: 1 });
    } finally {
      await home.t.stop();
    }
  }, 40_000); // boots a Home and writes a 17 MiB file
});

describe("an env file past the size limit", () => {
  test("every view that lists the env files, or runs preflight, names the one that was not read", async () => {
    const home = await v1Home();
    try {
      const h = await home.harness("capped");
      const env = join(h.dir, ".env");
      writeFileSync(env, "ANTHROPIC_API_KEY=\n");
      const counts = async () =>
        (await home.call("GET", `/api/h/${h.id}`)).body["preflight"] as { warn: number };
      const noteOf = async () => (await home.call("GET", `/api/h/${h.id}/env`)).body["note"];
      const before = await counts();
      expect(await noteOf()).toBeNull();

      truncateSync(env, ENV_FILE_MAX_BYTES + 1);
      const answer = await home.call("GET", `/api/h/${h.id}/preflight`);
      expect(answer.body["envFiles"]).toEqual([]);
      const { items } = answer.body["report"] as {
        items: Array<{ id: string; level: string; message: string; remediation?: string }>;
      };
      const ofEnv = items.filter((item) => item.id.startsWith("env."));
      expect(ofEnv.map((item) => [item.id, item.level])).toEqual([
        ["env.file-unreadable.0", "warn"],
      ]);
      expect(ofEnv[0]?.message).toContain(".env was not read");
      expect(ofEnv[0]?.remediation).toContain("at most 1 MiB");
      expect((await counts()).warn).toBe(before.warn + 1);
      const note = await noteOf();
      expect(note).toContain(".env was not read");
      expect(note).toContain("at most 1 MiB");
    } finally {
      await home.t.stop();
    }
  }, 40_000); // boots a Home
});

describe("the credentials view", () => {
  type EnvAnswer = { keys: { name: string; state: string }[]; unread: string[]; note: string };

  test("names every env file a start does not read, as preflight does, and says why", async () => {
    const home = await v1Home();
    try {
      const h = await home.harness("chain");
      const outside = join(home.t.workspace, "outside.env");
      const shared = join(home.t.workspace, "shared.env");
      for (const path of [outside, shared]) {
        writeFileSync(path, "ANTHROPIC_API_KEY=\n");
        truncateSync(path, ENV_FILE_MAX_BYTES + 1);
      }
      const settings = (envFiles: readonly string[]) => {
        mkdirSync(join(h.dir, ".crewhaus"), { recursive: true });
        writeFileSync(
          join(h.dir, ".crewhaus", "settings.json"),
          JSON.stringify({ manager: { envFiles } }),
        );
      };
      const view = async () =>
        (await home.call("GET", `/api/h/${h.id}/env`)).body as unknown as EnvAnswer;
      const warned = async () => {
        const { body } = await home.call("GET", `/api/h/${h.id}/preflight`);
        const { items } = body["report"] as { items: Array<{ id: string; level: string }> };
        return items.filter((item) => item.id.startsWith("env.") && item.level === "warn").length;
      };
      expect((await view()).unread).toEqual([]);

      // A file a start with NODE_ENV=production reads, a shared one, and one that is not there.
      writeFileSync(join(h.dir, ".env"), "NODE_ENV=production\n");
      writeFileSync(join(h.dir, ".env.production"), "");
      truncateSync(join(h.dir, ".env.production"), ENV_FILE_MAX_BYTES + 1);
      settings(["../shared.env", shared, "gone.env"]);
      const seen = await view();
      expect(seen.unread).toEqual(["../shared.env", shared, "gone.env", ".env.production"]);
      expect(seen.unread).toHaveLength(await warned());
      expect(seen.note).toContain(".env.production were not read");
      expect(seen.note).toContain("at most 1 MiB");

      // Past the shared limit: named once, however many there are.
      settings(Array.from({ length: 40 }, (_, i) => `many-${i}.env`));
      for (let i = 0; i < 40; i += 1) writeFileSync(join(h.dir, `many-${i}.env`), "A=1\n");
      rmSync(join(h.dir, ".env.production"));
      const past = await view();
      expect(past.unread).toEqual(["many-32.env", "many-33.env", "many-34.env"]);
      expect(past.note).toContain("many-34.env and 5 more were not read");
      expect(past.note).toContain("the first 32 entries of manager.envFiles");
      settings([]);
      expect((await view()).unread).toEqual([]);

      if (process.platform === "win32") return;
      // A link out of the harness to a file past the limit.
      rmSync(join(h.dir, ".env"));
      symlinkSync(outside, join(h.dir, ".env"));
      const linked = await view();
      expect(linked.unread).toEqual([".env"]);
      expect(linked.note).toContain(".env was not read");
      // The same link, to a file a start reads.
      writeFileSync(outside, "ANTHROPIC_API_KEY=\n");
      expect((await view()).unread).toEqual([]);
    } finally {
      await home.t.stop();
    }
  }, 40_000); // boots a Home
});

describe("the harness's own Thredz key", () => {
  const keyWith = (size?: number): readonly [string | null, string | null] => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-caps-"));
    dirs.push(dir);
    const value = ["tz", "fixture", "value"].join("-");
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      "name: caps\ntarget: cli\nthredz:\n  api_key: $TZ_VAR\n",
    );
    writeFileSync(join(dir, ".env"), `TZ_VAR=${value}\n`);
    if (size !== undefined) truncateSync(join(dir, ".env"), size);
    const { keySource, note } = resolveHarnessSession({
      contain: (segments) => join(dir, ...segments),
    });
    return [keySource, note];
  };

  test("is read from an env file of the size a start reads, and from none past it", () => {
    expect(keyWith()[0]).toBe("harness-env");
    expect(keyWith(ENV_FILE_MAX_BYTES)[0]).toBe("harness-env");
    const [source, note] = keyWith(ENV_FILE_MAX_BYTES + 1);
    expect(source).toBeNull();
    expect(note).toContain(".env can't be read");
  });
});
