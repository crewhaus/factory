/**
 * The inspect browsers — driven over a live server, because the guards these
 * routes depend on (id resolution, param shape, the containment closure, the
 * outbound `maskDeep`) live at the dispatch site, and a unit test that called
 * the handlers directly would be testing a different thing than ships.
 *
 * What is pinned here is the security boundary, not the prose:
 *   - the allowlist is CLOSED — an unknown store 404s;
 *   - `secrets/`, the raw audit files and `.env*` are refused EVERYWHERE,
 *     including from the generic raw browser and from its directory listing;
 *   - containment is per FILE — a symlink planted inside a listed directory
 *     is reported, never followed;
 *   - `identity.json`'s private key never leaves the process, by projection
 *     AND by masking;
 *   - reads never write;
 *   - the one write is gated by a server-verified typed confirmation and
 *     lands atomically.
 */
import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { SECURITY_SETTINGS_PATHS } from "@crewhaus/control-service";
import { createPendingApprovalStore } from "@crewhaus/session-store";
import { bearer, signInFromBootLink } from "./__test__/browser";
import { makeFixtureHarness } from "./fixture";
import {
  INSPECT_EXCLUSIONS,
  type InspectReadPhase,
  _setInspectOpenHookForTest,
  _setSettingsTempNameForTest,
  exclusionFor,
  isIdentityPath,
  maskRawText,
  moduleExclusions,
  resolvedExclusion,
  securityKeysChanged,
  settingsDiff,
  validateSettings,
} from "./inspect";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-04T00:00:00.000Z");

/** A harness with every inspectable store populated, plus the three excluded
 *  subtrees, so the exclusions are proven against files that really exist. */
function inspectHarness(t: TestServer): string {
  const dir = makeFixtureHarness(join(t.harnessesRoot, "inspect"), {
    specName: "inspect-harness",
    envLines: ["OPENAI_API_KEY=placeholder-not-a-credential"],
  });
  const ch = join(dir, ".crewhaus");
  const write = (rel: string, body: string): void => {
    const full = join(ch, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  };

  write("scope-audit/baseline.json", `${JSON.stringify({ findings: [] }, null, 2)}\n`);
  write("prompt-cache/inspect-harness.json", `${JSON.stringify({ marker: 2 })}\n`);
  write("logs/heartbeat.log", "boot\nturn ok\n");
  write("skills/faq/SKILL.md", "# FAQ\nAnswers distilled from feedback.\n");
  write("skills/faq/notes.md", "raw notes\n");
  write("commands/ship.md", "# /ship\nShip it.\n");
  write("preferences/max.md", "- prefers short answers\n");
  write(
    "settings.json",
    `${JSON.stringify({ permissions: { allow: ["Read"], deny: [] }, hooks: [] }, null, 2)}\n`,
  );
  write("knowledge.json", `${JSON.stringify({ share: true })}\n`);
  write("meta.json", `${JSON.stringify({ memories: 2 })}\n`);
  write("environments.json", `${JSON.stringify({ protected: ["prod"] })}\n`);
  // The identity file as `runtime-core` mints it — key material included, so
  // the projection has something real to refuse to serve. Built from parts:
  // a realistic-shaped literal in a fixture is what push protection blocks.
  write(
    "identity.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        agentId: "a".repeat(64),
        algorithm: "ed25519",
        publicKey: `MCowBQYDK2Vw${"A".repeat(20)}`,
        privateKey: `MC4CAQAwBQYDK2Vw${"Z".repeat(40)}`,
        createdAt: "2026-08-01T00:00:00.000Z",
      },
      null,
      2,
    )}\n`,
  );

  // The exclusions, all present on disk.
  write("secrets/vault.json", `${JSON.stringify({ token: "placeholder-not-a-credential" })}\n`);
  write("audit/2026-08-01.jsonl", `${JSON.stringify({ kind: "tool_call" })}\n`);
  // The raw child capture: unscrubbed by construction, which is exactly why
  // it is not browsable. The value below is the one in the harness `.env`.
  write("run/logs/run_00000000000000aa.log", "boot\nkey=placeholder-not-a-credential\n");

  return dir;
}

async function register(t: TestServer, dir: string): Promise<string> {
  const { body } = await t.api("/api/harnesses", {
    method: "POST",
    body: JSON.stringify({ dir }),
  });
  return (body["entry"] as { id: string }).id;
}

describe("inspect — pure helpers", () => {
  test("the exclusions are matched by NAME anywhere in the path, not by prefix", () => {
    expect(exclusionFor([".crewhaus", "secrets", "vault.json"])?.path).toBe(".crewhaus/secrets/");
    expect(exclusionFor([".crewhaus", "audit", "2026-08-01.jsonl"])?.path).toBe(".crewhaus/audit/");
    expect(exclusionFor([".env"])?.path).toBe(".env, .env.*");
    expect(exclusionFor([".env.local"])?.path).toBe(".env, .env.*");
    // The RAW capture: the scrubber lives on the run read path, not on the
    // file, so a generic text browser over it would undo the run console's
    // masking entirely.
    expect(exclusionFor([".crewhaus", "run", "logs"])?.path).toBe(".crewhaus/run/logs/");
    expect(exclusionFor([".crewhaus", "run", "logs", "run_00000000000000aa.log"])).not.toBeNull();
    // …but the ledger beside it is ordinary, masked state.
    expect(exclusionFor([".crewhaus", "run", "gateway-jwt-secret"])?.path).toBe(
      ".crewhaus/run/gateway-jwt-secret",
    );
    expect(exclusionFor([".crewhaus", "run", "runs.jsonl"])).toBeNull();
    // A nested `secrets/` anywhere is refused too — over-refusing a browser
    // is recoverable, under-refusing it is not.
    expect(exclusionFor(["dist", "secrets", "x"])).not.toBeNull();
    expect(exclusionFor([".crewhaus", "skills", "faq"])).toBeNull();
    // The decision log's key, wherever the session root sits; the log and the
    // claims beside it hold no secret and stay browsable.
    const key = [".crewhaus", "sessions", "approvals.d", "keys", "digest.key"];
    expect(exclusionFor(key)?.path).toBe(".crewhaus/sessions/approvals.d/keys/");
    expect(exclusionFor([".crewhaus", "sessions", "approvals.d", "keys"])).not.toBeNull();
    expect(exclusionFor(["state", "approvals.d", "keys", "digest.key"])).not.toBeNull();
    expect(exclusionFor([".crewhaus", "sessions", "approvals.d", "decisions"])).toBeNull();
    expect(exclusionFor([".crewhaus", "sessions", "keys"])).toBeNull();
  });

  test("the exclusions are CASE-FOLDED — the default filesystem here is not case-sensitive", () => {
    // APFS (darwin) and NTFS resolve these to the real directories, and
    // `resolveContained` answers with the caller's casing rather than the
    // realpath, so a branch compared case-SENSITIVELY is a suggestion rather
    // than a boundary. Two of the four were, and `.crewhaus/AUDIT/…` walked
    // through them.
    for (const segments of [
      [".crewhaus", "AUDIT", "2026-08-01.jsonl"],
      [".crewhaus", "Audit"],
      [".CREWHAUS", "audit", "2026-08-01.jsonl"],
      [".crewhaus", "run", "LOGS", "run_00000000000000aa.log"],
      [".crewhaus", "Run", "Logs"],
      [".crewhaus", "RUN", "Gateway-JWT-Secret"],
      [".CrewHaus", "RUN", "logs"],
      [".crewhaus", "SECRETS", "vault.json"],
      [".ENV"],
      [".Env.Local"],
      [".crewhaus", "sessions", "Approvals.D", "KEYS", "digest.key"],
    ]) {
      expect(`${segments.join("/")}:${exclusionFor(segments) === null}`).toBe(
        `${segments.join("/")}:false`,
      );
    }
  });

  test("raw text masking redacts a PEM private-key block the shape masker cannot see", () => {
    const pem = ["-----BEGIN PRIVATE KEY-----", "b".repeat(64), "-----END PRIVATE KEY-----"].join(
      "\n",
    );
    const masked = maskRawText(`before\n${pem}\nafter`);
    expect(masked).toContain("[redacted private key block]");
    expect(masked).not.toContain("b".repeat(64));
    expect(masked).toContain("before");
  });

  test("raw text masking is KEY-aware, so it agrees with maskSpecYaml about an inline literal", () => {
    // The literal `lowerCredential` compiles for any non-`$` value. SHORT on
    // purpose: under 32 characters, so every opaque-token rule in the shape
    // masker is out of reach and only reading the KEY off the line can catch
    // it — which is precisely how the raw browser came to serve in cleartext
    // what the spec view redacted.
    const inline = ["2a3b", "4c5d", "6e7f", "8a9b"].join("");
    expect(maskRawText(`    signingSecret: ${inline}`)).not.toContain(inline);
    expect(maskRawText(`  botToken: "${inline}" ?? "",`)).not.toContain(inline);
    expect(maskRawText(`  "api_key": "${inline}",`)).not.toContain(inline);
    // A REFERENCE is a name, not a value, and stays readable in both
    // spellings — the raw browser is where an operator goes to check exactly
    // that.
    expect(maskRawText("  signingSecret: $SLACK_SIGNING_SECRET")).toContain(
      "$SLACK_SIGNING_SECRET",
    );
    // Ordinary prose under an ordinary key is left alone: over-refusing a
    // browser is recoverable, but a masker that chews up every line is a
    // browser nobody reads.
    expect(maskRawText("  model: claude-opus-5")).toBe("  model: claude-opus-5");
  });

  test("settings validation mirrors what the loaders require, and passes unknown keys", () => {
    expect(validateSettings({ permissions: { allow: ["Read"] }, hooks: [] })).toEqual([]);
    // A key this manager version has never heard of must not be rejected —
    // that would make the console the thing that breaks a newer CLI.
    expect(validateSettings({ somethingNew: { a: 1 } })).toEqual([]);
    expect(validateSettings([])[0]?.message).toContain("must be a JSON object");
    expect(validateSettings({ hooks: {} })[0]?.path).toBe("hooks");
    expect(validateSettings({ hooks: [{ event: "PreToolUse" }] })[0]?.path).toBe(
      "hooks[0].command",
    );
    expect(validateSettings({ permissions: { allow: [1] } })[0]?.path).toBe("permissions.allow");
  });

  test("the diff is line-level and masked", () => {
    const diff = settingsDiff('{\n  "a": 1\n}\n', '{\n  "a": 2\n}\n');
    expect(diff).toEqual(['-   "a": 1', '+   "a": 2']);
  });

  test("a changed line is masked by the names above it", () => {
    const say = (one: string, two: string): string =>
      `${JSON.stringify({ hooks: [{ args: ["--api-key", one] }], env: { MODE: two } }, null, 2)}\n`;
    const diff = settingsDiff(say("hunter2", "plain-1"), say("hunter3", "plain-2"));
    expect(diff).toEqual([
      '-         "[redacted]"',
      '+         "[redacted]"',
      '-     "MODE": "[redacted]"',
      '+     "MODE": "[redacted]"',
    ]);
    // What was there before may be no JSON.
    expect(
      JSON.stringify(settingsDiff("env: |\n  hunter2\n  more", say("hunter3", "x"))),
    ).not.toContain("hunter");
    // Nor one that YAML reads in its own way, for its comment.
    const noted = (value: string): string => `{\n  // the crm hook\n  "apiKey": "${value}"\n}`;
    const changed = settingsDiff(noted("hunter2x"), noted("hunter3x"));
    const shown = `  "apiKey": "[redacted]" # This file can't be read as YAML or JSON, so more than usual is hidden.`;
    expect(changed).toEqual([`- ${shown}`, `+ ${shown}`]);
  });
});

describe("inspect — the store index", () => {
  test("every allowlisted store is reported, the exclusions are named, and unmodelled dirs are offered to the raw browser", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(true);
      const stores = body["stores"] as Array<Record<string, unknown>>;
      expect(stores.map((s) => s["store"]).sort()).toEqual(
        [
          "commands",
          "environments",
          "identity",
          "knowledge",
          "logs",
          "meta",
          "preferences",
          "prompt-cache",
          "scope-audit",
          "settings",
          "skills",
        ].sort(),
      );
      expect(stores.find((s) => s["store"] === "skills")?.["entries"]).toBe(1);
      expect(stores.find((s) => s["store"] === "settings")?.["present"]).toBe(true);

      // The exclusions are DATA, so the console can say why they are absent.
      const excluded = body["excluded"] as Array<Record<string, unknown>>;
      expect(excluded).toHaveLength(12);
      expect(excluded.map((e) => e["path"])).toContain(".crewhaus/secrets/");
      expect(excluded.map((e) => e["path"])).toContain(".crewhaus/run/logs/");
      expect(excluded.map((e) => e["path"])).toContain(".crewhaus/run/gateway-jwt-secret");
      expect(excluded.map((e) => e["path"])).toContain(".crewhaus/sessions/approvals.d/keys/");

      // …and the "we have no rich view for this yet" list names the rest of
      // the tree without pretending it is empty.
      const unmodelled = body["unmodelled"] as string[];
      expect(unmodelled).toContain("sessions");
      expect(unmodelled).not.toContain("secrets");
      expect(unmodelled).not.toContain("audit");
    } finally {
      await t.stop();
    }
  });

  test("a harness that has written nothing is an empty state naming the verb, never a 500", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, makeFixtureHarness(join(t.harnessesRoot, "bare")));
      const { status, body } = await t.api(`/api/h/${id}/inspect`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(false);
      expect(body["verb"]).toBe("crewhaus run crewhaus.yaml");
      expect((body["stores"] as unknown[]).length).toBe(11);
    } finally {
      await t.stop();
    }
  });
});

describe("inspect — one store", () => {
  test("a directory store lists its entries; a file store returns the parsed document", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const skills = await t.api(`/api/h/${id}/inspect/skills`);
      expect(skills.status).toBe(200);
      expect(skills.body["kind"]).toBe("dir");
      expect((skills.body["entries"] as Array<{ name: string }>).map((e) => e.name)).toEqual([
        "faq",
      ]);

      const settings = await t.api(`/api/h/${id}/inspect/settings`);
      expect(settings.status).toBe(200);
      expect(settings.body["kind"]).toBe("file");
      expect((settings.body["summary"] as Record<string, unknown>)["permissionRules"]).toEqual({
        allow: 1,
        deny: 0,
        ask: 0,
      });
    } finally {
      await t.stop();
    }
  });

  test("identity is PROJECTED to the fingerprint — the key material is presence only", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect/identity`);
      expect(status).toBe(200);
      const doc = body["document"] as Record<string, unknown>;
      expect(doc["fingerprint"]).toBe("a".repeat(64));
      expect(doc["algorithm"]).toBe("ed25519");
      expect(doc["privateKeyPresent"]).toBe(true);
      expect(doc["publicKeyPresent"]).toBe(true);
      // Neither key VALUE appears anywhere in the serialized payload.
      const wire = JSON.stringify(body);
      expect(wire).not.toContain("Z".repeat(40));
      expect(wire).not.toContain("A".repeat(20));
      expect(body["text"]).toBeNull();
    } finally {
      await t.stop();
    }
  });

  test("an unknown store 404s — the allowlist is the boundary, not a filter", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      for (const store of ["secrets", "audit", "sessions", "memories"]) {
        const { status } = await t.api(`/api/h/${id}/inspect/${store}`);
        expect(`${store}:${status}`).toBe(`${store}:404`);
      }
    } finally {
      await t.stop();
    }
  });

  test("an absent store is an empty state with its verb, never an error", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, makeFixtureHarness(join(t.harnessesRoot, "bare2")));
      const { status, body } = await t.api(`/api/h/${id}/inspect/scope-audit`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(false);
      expect(String(body["verb"])).toBe("crewhaus doctor --philosophy-alignment --json");
    } finally {
      await t.stop();
    }
  });
});

describe("inspect — one entry", () => {
  test("a skill directory renders its SKILL.md body and its file list", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect/skills/faq`);
      expect(status).toBe(200);
      expect(body["kind"]).toBe("dir");
      expect(String(body["text"])).toContain("Answers distilled from feedback");
      expect((body["files"] as Array<{ name: string }>).map((f) => f.name)).toEqual([
        "SKILL.md",
        "notes.md",
      ]);
      expect(body["note"]).toBeNull();
      expect(body["document"]).toBeNull();
    } finally {
      await t.stop();
    }
  });

  test("a single-file store says where its document is rather than 404ing on an entry", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect/settings/anything`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(false);
      expect(String(body["note"])).toContain(".crewhaus/settings.json");
    } finally {
      await t.stop();
    }
  });

  test("containment is per FILE: a symlink planted inside a listed store is reported, not followed", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const outside = join(t.workspace, "outside.md");
      writeFileSync(outside, "SECRET NOTES OUTSIDE THE HARNESS\n");
      symlinkSync(outside, join(dir, ".crewhaus", "commands", "escape.md"));
      const id = await register(t, dir);

      const listing = await t.api(`/api/h/${id}/inspect/commands`);
      const planted = (listing.body["entries"] as Array<Record<string, unknown>>).find(
        (e) => e["name"] === "escape.md",
      );
      expect(planted?.["kind"]).toBe("other");
      expect(String(planted?.["note"])).toContain("outside the harness");

      const entry = await t.api(`/api/h/${id}/inspect/commands/escape.md`);
      expect(entry.status).toBe(200);
      expect(entry.body["present"]).toBe(false);
      expect(JSON.stringify(entry.body)).not.toContain("SECRET NOTES");
    } finally {
      await t.stop();
    }
  });
});

describe("inspect — the generic raw browser", () => {
  test("with no ?path= it lists .crewhaus, hiding the excluded subtrees and naming them", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect/raw`);
      expect(status).toBe(200);
      expect(body["kind"]).toBe("dir");
      const names = (body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(names).toContain("skills");
      expect(names).not.toContain("secrets");
      expect(names).not.toContain("audit");
      expect(body["excludedHere"]).toEqual(expect.arrayContaining(["secrets", "audit"]));
    } finally {
      await t.stop();
    }
  });

  test("the exclusions are refused server-side, by path AND by name", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const refused = [
        ".crewhaus/secrets",
        ".crewhaus/secrets/vault.json",
        ".crewhaus/audit",
        ".crewhaus/audit/2026-08-01.jsonl",
        ".env",
        ".env.local",
        ".crewhaus/run/logs",
        ".crewhaus/run/logs/run_00000000000000aa.log",
        ".crewhaus/run/gateway-jwt-secret",
      ];
      for (const path of refused) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:403`);
        expect(`${path}:${JSON.stringify(body).includes("placeholder-not-a-credential")}`).toBe(
          `${path}:false`,
        );
      }
    } finally {
      await t.stop();
    }
  });

  test("the exclusions survive a case-varied ?path= on a case-insensitive filesystem", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      // Each of these resolves to the real, excluded file on APFS/NTFS. The
      // exclusion list IS the boundary here — there is no second gate
      // downstream — so a case-sensitive comparison hands over the raw
      // hash-chained audit records and the raw child capture.
      const refused = [
        ".crewhaus/AUDIT",
        ".crewhaus/Audit/2026-08-01.jsonl",
        ".CREWHAUS/audit/2026-08-01.jsonl",
        ".crewhaus/run/LOGS",
        ".crewhaus/Run/Logs/run_00000000000000aa.log",
        ".crewhaus/SECRETS/vault.json",
        ".ENV",
      ];
      for (const path of refused) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:403`);
        expect(`${path}:${JSON.stringify(body).includes("placeholder-not-a-credential")}`).toBe(
          `${path}:false`,
        );
      }
    } finally {
      await t.stop();
    }
  });

  test("an inline spec credential is redacted by the raw browser exactly as by /spec", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      // The one condition the whole stack models — `creds-ops` lints it,
      // `lowerCredential` compiles it — and the one the harness `.env`
      // scrubber by definition cannot help with, because the value is in the
      // spec rather than in any env file. Under 32 characters, so no
      // opaque-token rule can reach it and only the KEY can.
      const inline = ["2a3b", "4c5d", "6e7f", "8a9b"].join("");
      const dir = makeFixtureHarness(join(t.harnessesRoot, "inline"), {
        specName: "inline",
        target: "channel",
        specExtra: [
          "channels:",
          "  slack:",
          "    botToken: $SLACK_BOT_TOKEN",
          `    signingSecret: ${inline}`,
        ].join("\n"),
        // `lowerCredential` bakes a non-`$` value into the compiled bundle as
        // `{kind:"literal"}`, so the SAME secret sits in a file the raw
        // browser also serves as text. A `.yaml`-only rule would miss it.
        bundle: { entry: "agent.ts", body: `  signingSecret: "${inline}" ?? "",\n` },
      });
      mkdirSync(join(dir, ".crewhaus", "specs", "inline"), { recursive: true });
      writeFileSync(
        join(dir, ".crewhaus", "specs", "inline", "v1.yaml"),
        `name: inline\nchannels:\n  slack:\n    signingSecret: ${inline}\n`,
      );
      const id = await register(t, dir);

      const spec = await t.api(`/api/h/${id}/spec`);
      expect(spec.body["yaml"] as string).not.toContain(inline);

      for (const path of ["crewhaus.yaml", ".crewhaus/specs/inline/v1.yaml", "dist/agent.ts"]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:200`);
        expect(`${path}:${JSON.stringify(body).includes(inline)}`).toBe(`${path}:false`);
      }
      // The env REFERENCE beside it is a name, not a value: still readable,
      // because "which variable does this harness want?" is the question the
      // raw browser exists to answer.
      const yaml = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("crewhaus.yaml")}`,
      );
      expect(String(yaml.body["text"])).toContain("$SLACK_BOT_TOKEN");
    } finally {
      await t.stop();
    }
  });

  test("a store symlinked out of the tree is REFUSED, not reported absent", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const outside = join(t.workspace, "real-settings.json");
      writeFileSync(outside, `${JSON.stringify({ permissions: { allow: ["Read"] } })}\n`);
      const dir = makeFixtureHarness(join(t.harnessesRoot, "escaped"), { specName: "escaped" });
      mkdirSync(join(dir, ".crewhaus"), { recursive: true });
      symlinkSync(outside, join(dir, ".crewhaus", "settings.json"));
      const id = await register(t, dir);

      // "Nothing there yet" and "there IS something there and this server
      // refuses to follow it" are different facts, and only one of them is an
      // empty state. Reporting the first offered the CLI verb that CREATES
      // the store, over a file that already exists somewhere else.
      const store = await t.api(`/api/h/${id}/inspect/settings`);
      expect(store.status).toBe(200);
      expect(store.body["present"]).toBe(false);
      expect(String(store.body["note"])).toContain("outside the harness directory");
      expect(store.body["verb"]).toBeNull();
      expect(JSON.stringify(store.body)).not.toContain("Read");

      // The index tells the same story as the store, and as the raw browser,
      // which already said the true thing.
      const index = await t.api(`/api/h/${id}/inspect`);
      const row = (index.body["stores"] as Array<Record<string, unknown>>).find(
        (s) => s["store"] === "settings",
      );
      expect(String(row?.["note"])).toContain("outside the harness directory");
      expect(row?.["verb"]).toBeNull();
    } finally {
      await t.stop();
    }
  });

  test("a modelled path says a rich view exists; an unmodelled one says it does not", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const modelled = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Fskills%2Ffaq`);
      expect(modelled.body["modelled"]).toBe("skills");
      const unmodelled = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Fsessions`);
      expect(unmodelled.body["modelled"]).toBeNull();
      expect(String(unmodelled.body["modelledNote"])).toContain("raw fallback");
    } finally {
      await t.stop();
    }
  });

  test("the run dir is browsable but its raw capture is not, and the listing says so", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const { status, body } = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Frun`);
      expect(status).toBe(200);
      expect((body["entries"] as Array<{ name: string }>).map((e) => e.name)).not.toContain("logs");
      expect(body["excludedHere"]).toEqual(["logs"]);
    } finally {
      await t.stop();
    }
  });

  test("a managed daemon's generated signing secret is refused and left out of the listing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const value = "9c".repeat(24);
      writeFileSync(join(dir, ".crewhaus", "run", "gateway-jwt-secret"), `${value}\n`);
      const id = await register(t, dir);
      for (const path of [".crewhaus/run/gateway-jwt-secret", ".CREWHAUS/Run/Gateway-JWT-Secret"]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:403`);
        expect(String(body["error"])).toContain("generated signing secret");
        expect(JSON.stringify(body)).not.toContain(value);
      }
      const listing = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Frun`);
      expect(listing.status).toBe(200);
      const names = (listing.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(names).not.toContain("gateway-jwt-secret");
      expect(listing.body["excludedHere"]).toEqual(
        expect.arrayContaining(["gateway-jwt-secret", "logs"]),
      );
    } finally {
      await t.stop();
    }
  });

  test("the key beside the decision log is never served, in any case", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const store = createPendingApprovalStore({ rootDir: join(dir, ".crewhaus", "sessions") });
      await store.persist({
        id: "appr_00000000000000d1",
        toolName: "Read",
        inputHash: "h",
        runId: "run_00000000000000d0",
        sessionId: "sess_00000000000000aa",
        surface: "daemon",
        createdAt: new Date(NOW).toISOString(),
      });
      const keyFile = join(dir, ".crewhaus", "sessions", "approvals.d", "keys", "digest.key");
      const value = readFileSync(keyFile, "utf8").trim();
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      const id = await register(t, dir);
      for (const path of [
        ".crewhaus/sessions/approvals.d/keys/digest.key",
        ".crewhaus/sessions/approvals.d/keys",
        ".crewhaus/Sessions/APPROVALS.D/Keys/digest.key",
      ]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:403`);
        expect(JSON.stringify(body)).not.toContain(value);
      }
    } finally {
      await t.stop();
    }
  });

  test("a raw text document is scrubbed of the harness's own credential VALUES, not just shapes", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      // A scheduled unit's log, under the browsable `.crewhaus/logs/`, quoting
      // a value that is in this harness's `.env`. Shape masking alone would
      // walk past it — the env scrubber is what catches it.
      writeFileSync(
        join(dir, ".crewhaus", "logs", "nightly.log"),
        "starting\nusing placeholder-not-a-credential\ndone\n",
      );
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/inspect/logs/nightly.log`);
      expect(status).toBe(200);
      expect(String(body["text"])).not.toContain("placeholder-not-a-credential");
      expect(String(body["text"])).toContain("OPENAI_API_KEY");
    } finally {
      await t.stop();
    }
  });

  test("a JSONL document is parsed line by line so KEY-based redaction applies to it too", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      writeFileSync(
        join(dir, ".crewhaus", "scope-audit", "2026-08-01.jsonl"),
        `${JSON.stringify({ id: 1, headers: { authorization: "Bearer abcdefghijkl" } })}\n{oops\n`,
      );
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/inspect/scope-audit/2026-08-01.jsonl`);
      expect(status).toBe(200);
      const rows = body["document"] as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.["headers"]).toEqual({ authorization: "[redacted]" });
      // One torn line is reported, never fatal, and never hides the rest.
      expect(String(body["parseError"])).toContain("torn");
    } finally {
      await t.stop();
    }
  });

  test("traversal and escape are refused; absence is an empty state", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const up = await t.api(`/api/h/${id}/inspect/raw?path=${encodeURIComponent("../..")}`);
      expect(up.status).toBe(400);
      const missing = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Fnope`);
      expect(missing.status).toBe(200);
      expect(missing.body["present"]).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("reads never write", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const settingsPath = join(dir, ".crewhaus", "settings.json");
      const before = statSync(settingsPath).mtimeMs;
      for (const path of [
        `/api/h/${id}/inspect`,
        `/api/h/${id}/inspect/settings`,
        `/api/h/${id}/inspect/skills`,
        `/api/h/${id}/inspect/skills/faq`,
        `/api/h/${id}/inspect/raw?path=.crewhaus`,
      ]) {
        expect((await t.api(path)).status).toBe(200);
      }
      expect(statSync(settingsPath).mtimeMs).toBe(before);
    } finally {
      await t.stop();
    }
  });
});

describe("inspect — the settings.json write", () => {
  test("a dry run shows the masked diff and writes nothing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const path = join(dir, ".crewhaus", "settings.json");
      const before = readFileSync(path, "utf8");
      const { status, body } = await t.api(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({
          settings: { permissions: { allow: ["Read", "Write"] } },
          dryRun: true,
        }),
      });
      expect(status).toBe(200);
      expect(body["applied"]).toBe(false);
      expect((body["diff"] as string[]).length).toBeGreaterThan(0);
      expect(body["confirmName"]).toBe("inspect-harness");
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("the typed confirmation is verified by the SERVER, not by the client", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const path = join(dir, ".crewhaus", "settings.json");
      const before = readFileSync(path, "utf8");

      const noConfirm = await t.api(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({ settings: { permissions: { allow: [] } } }),
      });
      expect(noConfirm.status).toBe(409);

      const wrongName = await t.api(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({
          settings: { permissions: { allow: [] } },
          confirmName: "some-other-harness",
        }),
      });
      expect(wrongName.status).toBe(409);
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  });

  test("a confirmed write lands atomically and is visible on re-read; a malformed one is refused", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const path = join(dir, ".crewhaus", "settings.json");

      const bad = await t.api(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({
          settings: { hooks: [{ event: "PreToolUse" }] },
          confirmName: "inspect-harness",
        }),
      });
      expect(bad.status).toBe(400);

      const ok = await t.api(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({
          settings: {
            permissions: { allow: ["Read", "Write"], deny: ["Bash"] },
            hooks: [{ event: "PreToolUse", command: "echo hi" }],
          },
          confirmName: "inspect-harness",
        }),
      });
      expect(ok.status).toBe(200);
      expect(ok.body["applied"]).toBe(true);

      // Effect visible on re-read, and no temp file left behind.
      const after = await t.api(`/api/h/${id}/inspect/settings`);
      expect((after.body["summary"] as Record<string, unknown>)["permissionRules"]).toEqual({
        allow: 2,
        deny: 1,
        ask: 0,
      });
      expect(JSON.parse(readFileSync(path, "utf8"))["hooks"]).toHaveLength(1);
      const strays = (
        await t.api(`/api/h/${id}/inspect/raw?path=${encodeURIComponent(".crewhaus")}`)
      ).body["entries"] as Array<{ name: string }>;
      expect(strays.some((e) => e.name.includes("hangar-tmp"))).toBe(false);
    } finally {
      await t.stop();
    }
  });
});

describe("Home's run credentials and decision records are never served", () => {
  const RUN_FILES: ReadonlyArray<readonly [string, string]> = [
    [".crewhaus/run/control-token", "control token"],
    [".crewhaus/run/mcp-token", "MCP door"],
    [".crewhaus/run/control/keys/digest.key", "digests are made with"],
    [".crewhaus/run/control/inputs/dec_1.json", "inputs decisions were asked about"],
    [".crewhaus/run/control/inputs/run_1.json", "a queued run's input"],
    [".crewhaus/run/control/approvers.json", "who may approve"],
    [".crewhaus/run/control/link-requests.jsonl", "link an outside identity"],
    [".crewhaus/run/gateway-jwt-secret", "generated signing secret"],
  ];

  test("each one is refused at the raw browser, in any case, and left out of its listing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const value = ["planted", "run", "value"].join("-");
      for (const [path] of RUN_FILES) {
        mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
        writeFileSync(join(dir, ...path.split("/")), `${value}\n`);
      }
      // A record that holds none of these stays browsable.
      writeFileSync(join(dir, ".crewhaus", "run", "control", "commands.jsonl"), "{}\n");
      const id = await register(t, dir);
      for (const [path, reason] of RUN_FILES) {
        for (const spelled of [path, path.toUpperCase()]) {
          const { status, body } = await t.api(
            `/api/h/${id}/inspect/raw?path=${encodeURIComponent(spelled)}`,
          );
          expect(`${spelled}:${status}`).toBe(`${spelled}:403`);
          expect(String(body["error"])).toContain(reason);
          expect(JSON.stringify(body)).not.toContain(value);
        }
      }
      const run = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Frun`);
      const names = (run.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      for (const hidden of ["control-token", "mcp-token", "gateway-jwt-secret", "logs"]) {
        expect(names).not.toContain(hidden);
        expect(run.body["excludedHere"]).toContain(hidden);
      }
      const control = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Frun%2Fcontrol`);
      expect(control.status).toBe(200);
      const inControl = (control.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(inControl).toEqual(["commands.jsonl"]);
      expect([...(control.body["excludedHere"] as string[])].sort()).toEqual(
        ["approvers.json", "inputs", "keys", "link-requests.jsonl"].sort(),
      );
      const ledger = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(".crewhaus/run/control/commands.jsonl")}`,
      );
      expect(ledger.status).toBe(200);
    } finally {
      await t.stop();
    }
  });

  test("a link inside the harness to an excluded file is that file: refused and unlisted", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const value = ["linked", "secret", "value"].join("-");
      writeFileSync(join(dir, ".env"), `TOKEN=${value}\n`);
      mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
      writeFileSync(join(dir, ".crewhaus", "run", "control-token"), `${value}\n`);
      let linked = true;
      try {
        symlinkSync(join(dir, ".env"), join(dir, ".crewhaus", "alias"));
        symlinkSync(
          join(dir, ".crewhaus", "run", "control-token"),
          join(dir, ".crewhaus", "skills", "alias-token"),
        );
        symlinkSync(join(dir, ".crewhaus", "run"), join(dir, ".crewhaus", "alias-run"));
      } catch (err) {
        // Windows without the symlink privilege: nothing to test here.
        if ((err as { code?: string }).code !== "EPERM") throw err;
        linked = false;
      }
      if (!linked) return;
      const id = await register(t, dir);
      for (const path of [
        ".crewhaus/alias",
        ".crewhaus/skills/alias-token",
        ".crewhaus/alias-run/control-token",
      ]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}:${status}`).toBe(`${path}:403`);
        expect(JSON.stringify(body)).not.toContain(value);
      }
      const entry = await t.api(`/api/h/${id}/inspect/skills/alias-token`);
      expect(entry.status).toBe(403);
      expect(JSON.stringify(entry.body)).not.toContain(value);
      const listing = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus`);
      const names = (listing.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(names).not.toContain("alias");
      expect(listing.body["excludedHere"]).toEqual(expect.arrayContaining(["alias"]));
      // A linked directory lists, and what it holds is checked where it really is.
      const viaLink = await t.api(`/api/h/${id}/inspect/raw?path=.crewhaus%2Falias-run`);
      expect(viaLink.status).toBe(200);
      const linkedNames = (viaLink.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(linkedNames).not.toContain("control-token");
      expect(viaLink.body["excludedHere"]).toContain("control-token");
      const skills = await t.api(`/api/h/${id}/inspect/skills`);
      const skillNames = (skills.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      expect(skillNames).not.toContain("alias-token");
      expect(resolvedExclusion(dir, join(dir, ".crewhaus", "alias"))?.path).toBe(".env, .env.*");
    } finally {
      await t.stop();
    }
  });

  test("a path an area module declares is refused like the fixed ones", () => {
    const planted = moduleExclusions([
      { area: "planted", rawExclusions: [".crewhaus/work/items/"] },
    ]);
    expect(planted).toHaveLength(1);
    expect(exclusionFor([".crewhaus", "work", "items", "w1.json"], planted)?.path).toBe(
      ".crewhaus/work/items/",
    );
    expect(exclusionFor([".CREWHAUS", "Work", "ITEMS"], planted)?.path).toBe(
      ".crewhaus/work/items/",
    );
    expect(exclusionFor([".crewhaus", "work", "checks"], planted)).toBeNull();
    expect(exclusionFor([".crewhaus", "work", "items", "w1.json"])).toBeNull();
  });

  test("each fixed exclusion is found by its own path, so no row can borrow another's reason", () => {
    const paths = INSPECT_EXCLUSIONS.map((row) => row.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const row of INSPECT_EXCLUSIONS) {
      if (row.path === ".env, .env.*") continue;
      const segments = row.path.split("/").filter((seg) => seg !== "");
      expect(`${row.path} -> ${exclusionFor(segments)?.path}`).toBe(`${row.path} -> ${row.path}`);
    }
    expect(exclusionFor([".env.local"])?.path).toBe(".env, .env.*");
    expect(exclusionFor(["deep", "secrets", "x"])?.path).toBe(".crewhaus/secrets/");
  });
});

describe("the security settings paths are the decision service's one list", () => {
  test("securityKeysChanged names every path of SECURITY_SETTINGS_PATHS that differs", () => {
    const before = JSON.stringify({ alerts: { x: 1 } });
    const after = JSON.stringify({
      alerts: { x: 1 },
      permissions: { rules: [] },
      hooks: [{ event: "stop", command: "true" }],
      manager: { hooks: { preSpawn: "./prep.sh" }, envFiles: [".env.prod"] },
    });
    expect(securityKeysChanged(before, after)).toEqual(
      SECURITY_SETTINGS_PATHS.map((path) => path.join(".")),
    );
    expect(securityKeysChanged(before, JSON.stringify({ alerts: { x: 2 } }))).toEqual([]);
  });

  test("inspect.ts reads the list from @crewhaus/control-service and keeps none of its own", () => {
    const source = readFileSync(join(import.meta.dir, "inspect.ts"), "utf8");
    const imports = source.match(
      /import \{ SECURITY_SETTINGS_PATHS \} from "@crewhaus\/control-service";/g,
    );
    expect(imports?.length ?? 0).toBe(1);
    expect(source.match(/const SECURITY_SETTINGS_PATHS\b/g)?.length ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The identity file, by any path that leads to it
// ---------------------------------------------------------------------------

/** Make a link, or answer false where the OS refuses links (Windows without the privilege). */
function linked(target: string, at: string): boolean {
  try {
    symlinkSync(target, at);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code !== "EPERM") throw err;
    return false;
  }
}

/** Make a hard link, or answer false where the OS or filesystem refuses one. */
function hardLinked(target: string, at: string): boolean {
  try {
    linkSync(target, at);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "EPERM" && code !== "ENOTSUP") throw err;
    return false;
  }
}

/** The note every view of an identity file carries beside its projection. */
const IDENTITY_NOTE_TEXT =
  "this is a harness identity file: shown as its fingerprint and whether each key is present, as in the identity store";

describe("the identity file, by any path that leads to it", () => {
  /** A run of each key's bytes: neither may appear anywhere in an answer. */
  const KEY_RUNS = ["Z".repeat(20), "A".repeat(20)];

  function expectProjection(label: string, status: number, body: Record<string, unknown>): void {
    expect(`${label}: ${status}`).toBe(`${label}: 200`);
    const doc = body["document"] as Record<string, unknown>;
    expect(doc["fingerprint"]).toBe("a".repeat(64));
    expect(doc["privateKeyPresent"]).toBe(true);
    expect(doc["publicKeyPresent"]).toBe(true);
    expect(body["text"]).toBeNull();
    expect(body["parseError"]).toBeNull();
    for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);
  }

  test("a raw read answers its fingerprint and key presence only", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const id = await register(t, inspectHarness(t));
      const raw = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(".crewhaus/identity.json")}`,
      );
      expectProjection("raw", raw.status, raw.body);
      expect(isIdentityPath([".crewhaus", "IDENTITY.json"])).toBe(true);
      expect(isIdentityPath(["sub", ".crewhaus", "identity.json"])).toBe(true);
      expect(isIdentityPath(["identity.json"])).toBe(false);
      expect(isIdentityPath([".crewhaus", "identity.json.bak"])).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("a link to the identity file answers its fingerprint only", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      if (!linked("../.crewhaus/identity.json", join(dir, "notes", "id.json"))) return;
      if (!linked("../identity.json", join(dir, ".crewhaus", "skills", "idlink"))) return;
      const id = await register(t, dir);
      const raw = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/id.json")}`,
      );
      expectProjection("raw link", raw.status, raw.body);
      const entry = await t.api(`/api/h/${id}/inspect/skills/idlink`);
      expectProjection("skills entry", entry.status, entry.body);
      // Another single-file store that leads to it answers the same.
      rmSync(join(dir, ".crewhaus", "meta.json"));
      if (!linked("identity.json", join(dir, ".crewhaus", "meta.json"))) return;
      const meta = await t.api(`/api/h/${id}/inspect/meta`);
      expectProjection("meta store", meta.status, meta.body);
    } finally {
      await t.stop();
    }
  });

  test("a case-varied spelling never carries key bytes", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const spelled = ".CREWHAUS/Identity.JSON";
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(spelled)}`,
      );
      for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);
      if (existsSync(join(dir, ".CREWHAUS", "Identity.JSON"))) {
        // A case-insensitive filesystem (APFS, NTFS) resolves it to the file.
        expectProjection("case-varied", status, body);
      } else {
        expect([status, body["present"]]).toEqual([200, false]);
      }
    } finally {
      await t.stop();
    }
  });

  test("a torn identity file answers no key bytes and no parser message", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const file = join(dir, ".crewhaus", "identity.json");
      const whole = readFileSync(file, "utf8");
      // The whole public key and half the private key.
      const cut = whole.indexOf("Z".repeat(40));
      expect(cut).toBeGreaterThan(-1);
      writeFileSync(file, whole.slice(0, cut + 20));
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(".crewhaus/identity.json")}`,
      );
      expect(status).toBe(200);
      expect(body["text"]).toBeNull();
      expect(body["parseError"]).toBeNull();
      expect((body["document"] as Record<string, unknown>)["fingerprint"]).toBeNull();
      for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);
    } finally {
      await t.stop();
    }
  });

  test("the identity store and a raw read answer a malformed identity file as its projection, with no parser message", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const file = join(dir, ".crewhaus", "identity.json");
      const whole = readFileSync(file, "utf8");
      // The private key's value unquoted, so the file does not parse.
      const malformed = whole.replace(/"privateKey": "([^"]*)"/, '"privateKey": $1');
      expect(malformed).not.toBe(whole);
      writeFileSync(file, malformed);
      const id = await register(t, dir);
      const views = [
        ["identity store", `/api/h/${id}/inspect/identity`],
        ["raw", `/api/h/${id}/inspect/raw?path=${encodeURIComponent(".crewhaus/identity.json")}`],
      ] as const;
      for (const [label, url] of views) {
        const { status, body } = await t.api(url);
        expect(`${label}: ${status}`).toBe(`${label}: 200`);
        expect(body["parseError"]).toBeNull();
        expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
        expect(body["text"]).toBeNull();
        for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);
      }
    } finally {
      await t.stop();
    }
  });

  test("a hard link to the identity file answers its projection, by raw read and by store entry", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const file = join(dir, ".crewhaus", "identity.json");
      mkdirSync(join(dir, "notes"), { recursive: true });
      if (!hardLinked(file, join(dir, "notes", "id.json"))) return;
      if (!hardLinked(file, join(dir, ".crewhaus", "skills", "hid"))) return;
      const id = await register(t, dir);
      const raw = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/id.json")}`,
      );
      expectProjection("raw hard link", raw.status, raw.body);
      expect(raw.body["note"]).toBe(IDENTITY_NOTE_TEXT);
      const entry = await t.api(`/api/h/${id}/inspect/skills/hid`);
      expectProjection("skills entry hard link", entry.status, entry.body);
      expect(entry.body["note"]).toBe(IDENTITY_NOTE_TEXT);
    } finally {
      await t.stop();
    }
  });

  test("a hard link to a torn identity file answers no key bytes and no parser message", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const file = join(dir, ".crewhaus", "identity.json");
      // A filesystem that reports no inode cannot tell a hard link from another file.
      if (statSync(file, { bigint: true }).ino === 0n) return;
      const whole = readFileSync(file, "utf8");
      const cut = whole.indexOf("Z".repeat(40));
      expect(cut).toBeGreaterThan(-1);
      writeFileSync(file, whole.slice(0, cut + 20));
      mkdirSync(join(dir, "notes"), { recursive: true });
      if (!hardLinked(file, join(dir, "notes", "id.json"))) return;
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/id.json")}`,
      );
      expect(status).toBe(200);
      expect(body["text"]).toBeNull();
      expect(body["parseError"]).toBeNull();
      expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
      expect((body["document"] as Record<string, unknown>)["fingerprint"]).toBeNull();
      for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);
    } finally {
      await t.stop();
    }
  });

  test("a copy of the identity file answers its projection, and other JSON answers its document", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      copyFileSync(join(dir, ".crewhaus", "identity.json"), join(dir, "notes", "copy.json"));
      writeFileSync(join(dir, "notes", "plain.json"), `${JSON.stringify({ note: "x" })}\n`);
      const id = await register(t, dir);
      const copy = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/copy.json")}`,
      );
      expectProjection("copy", copy.status, copy.body);
      expect(copy.body["note"]).toBe(IDENTITY_NOTE_TEXT);
      const plain = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/plain.json")}`,
      );
      expect(plain.status).toBe(200);
      expect(plain.body["document"]).toEqual({ note: "x" });
      expect(plain.body["note"]).toBeNull();
    } finally {
      await t.stop();
    }
  });

  test("a JSON file that does not parse answers a fixed parse error", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(join(dir, "notes", "broken.json"), '{"name": "notes", "count": 1,\n');
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/broken.json")}`,
      );
      expect(status).toBe(200);
      expect(body["parseError"]).toBe("not valid JSON");
      expect(body["note"]).toBe("this file did not parse: not valid JSON");
    } finally {
      await t.stop();
    }
  });

  test("a torn identity document answers as an identity file: no text, and no key bytes", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      // Another harness's identity, so neither its path nor its inode is this harness's.
      const foreignKey = `MC4CAQAwBQYDK2Vw${"Q".repeat(40)}`;
      const whole = JSON.stringify(
        {
          schemaVersion: 1,
          agentId: "b".repeat(64),
          algorithm: "ed25519",
          publicKey: `MCowBQYDK2Vw${"P".repeat(20)}`,
          privateKey: foreignKey,
        },
        null,
        2,
      );
      const unquoted = whole.replace(
        `"privateKey": "${foreignKey}"`,
        `"privateKey": ${foreignKey}`,
      );
      expect(unquoted).not.toBe(whole);
      const cutShort = whole.slice(0, whole.indexOf(foreignKey) + 30);
      mkdirSync(join(dir, "notes"), { recursive: true });
      const id = await register(t, dir);
      for (const [label, text] of [
        ["unquoted", unquoted],
        ["cut short", cutShort],
      ] as const) {
        writeFileSync(join(dir, "notes", "foreign.json"), text);
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/foreign.json")}`,
        );
        expect(`${label}: ${status}`).toBe(`${label}: 200`);
        expect(`${label}: ${body["text"]}`).toBe(`${label}: null`);
        expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
        for (const run of [...KEY_RUNS, "Q".repeat(20), "P".repeat(20)]) {
          expect(`${label}: ${JSON.stringify(body).includes(run)}`).toBe(`${label}: false`);
        }
      }
    } finally {
      await t.stop();
    }
  });

  test("a fingerprint is shown only when it is one", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const held = "placeholder-not-a-credential";
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(
        join(dir, "notes", "x.json"),
        JSON.stringify({ privateKey: "", agentId: held }),
      );
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/x.json")}`,
      );
      expect(status).toBe(200);
      expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
      const doc = body["document"] as Record<string, unknown>;
      expect([doc["fingerprint"], doc["fingerprintShort"]]).toEqual([null, null]);
      const answered = JSON.stringify(body);
      for (let i = 0; i + 16 <= held.length; i++) {
        const piece = held.slice(i, i + 16);
        expect(`${piece}: ${answered.includes(piece)}`).toBe(`${piece}: false`);
      }
    } finally {
      await t.stop();
    }
  });

  /**
   * The seam runs at one phase of a raw read of `notes/swap.md`; when it does, the file
   * becomes a link to the control token. Whichever phase it runs at, no token byte is served.
   */
  const swapDuringRead = async (phase: InspectReadPhase) => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const token = ["approved", "file", "swap", "marker"].join("-");
      mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
      writeFileSync(join(dir, ".crewhaus", "run", "control-token"), `${token}\n`);
      mkdirSync(join(dir, "notes"), { recursive: true });
      const swap = join(dir, "notes", "swap.md");
      writeFileSync(swap, "plain notes\n");
      const id = await register(t, dir);
      const read = () =>
        t.api(`/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/swap.md")}`);
      // Unswapped, the file reads as itself.
      expect(String((await read()).body["text"])).toContain("plain notes");
      let swaps = 0;
      _setInspectOpenHookForTest((resolved, at) => {
        if (resolved !== swap || at !== phase) return;
        swaps++;
        rmSync(swap, { force: true });
        symlinkSync("../.crewhaus/run/control-token", swap);
      });
      try {
        const { status, body } = await read();
        expect(swaps).toBe(1);
        expect(JSON.stringify(body)).not.toContain(token);
        return { status, body };
      } finally {
        _setInspectOpenHookForTest(undefined);
      }
    } finally {
      await t.stop();
    }
  };

  test("a read serves only the bytes of a file that passed its checks after it was opened", async () => {
    if (process.platform === "win32") return;
    const { status, body } = await swapDuringRead("before-open");
    expect(status).toBe(403);
    expect(String(body["error"])).toContain("excluded from every inspect route");
  });

  test("a read serves only the bytes of the file it opened, checked as it is now", async () => {
    if (process.platform === "win32") return;
    const { status, body } = await swapDuringRead("before-approval");
    expect(status).toBe(403);
    expect(String(body["error"])).toContain("excluded from every inspect route");
  });

  test("a named pipe in the tree answers empty without waiting for a writer", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      if (Bun.spawnSync(["mkfifo", join(dir, "notes", "pipe")]).exitCode !== 0) return;
      const id = await register(t, dir);
      const { status, body } = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/pipe")}`,
      );
      expect(status).toBe(200);
      expect(body["text"]).toBe("");
    } finally {
      await t.stop();
    }
  });

  test("every inspect view reads a file's bytes from one open of it", () => {
    // A Windows checkout ends lines with CRLF; the anchors below match LF.
    const source = readFileSync(join(import.meta.dir, "inspect.ts"), "utf8").replace(/\r\n/g, "\n");
    const at = (needle: string): number[] => {
      const hits: number[] = [];
      for (let i = source.indexOf(needle); i > -1; i = source.indexOf(needle, i + 1)) hits.push(i);
      return hits;
    };
    // The settings write reads the file it replaces through the same one open.
    expect(at("readTextCapped(")).toHaveLength(0);
    const settingsWriteAt = source.indexOf("export const settingsWrite");
    expect(settingsWriteAt).toBeGreaterThan(-1);
    expect(source.indexOf("readOpened(path)", settingsWriteAt)).toBeGreaterThan(settingsWriteAt);
    // Two opens in all: the one read, and the settings write's exclusive create.
    const opens = at("openSync(");
    expect(opens.length).toBe(2);
    const helperAt = source.indexOf("function readOpened(");
    const bodyAt = source.indexOf("function readBody(");
    expect(helperAt).toBeGreaterThan(-1);
    expect(bodyAt).toBeGreaterThan(-1);
    expect(opens[0] as number).toBeGreaterThan(helperAt);
    expect(opens[0] as number).toBeLessThan(bodyAt);
    const writerAt = source.indexOf("function writeSettingsFile(");
    const writerEnd = source.indexOf("\n}\n", writerAt);
    expect(writerAt).toBeGreaterThan(-1);
    expect(writerEnd).toBeGreaterThan(writerAt);
    expect(opens[1] as number).toBeGreaterThan(writerAt);
    expect(opens[1] as number).toBeLessThan(writerEnd);
    const create = source.slice(opens[1] as number, writerEnd);
    for (const flag of ["O_CREAT", "O_EXCL", "O_NOFOLLOW", "O_NONBLOCK"]) {
      expect(`${flag}: ${create.includes(`constants.${flag}`)}`).toBe(`${flag}: true`);
    }
  });

  test("a skill whose SKILL.md links to the identity file answers its projection", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, ".crewhaus", "skills", "x"), { recursive: true });
      if (!linked("../../identity.json", join(dir, ".crewhaus", "skills", "x", "SKILL.md"))) {
        return;
      }
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/inspect/skills/x`);
      expect(status).toBe(200);
      expect(body["kind"]).toBe("dir");
      const doc = body["document"] as Record<string, unknown>;
      expect(doc["fingerprint"]).toBe("a".repeat(64));
      expect(doc["privateKeyPresent"]).toBe(true);
      expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
      expect(body["text"]).toBeNull();
      expect(body["parseError"]).toBeNull();
      expect((body["files"] as Array<{ name: string }>).map((f) => f.name)).toContain("SKILL.md");
      for (const run of KEY_RUNS) expect(JSON.stringify(body)).not.toContain(run);

      const file = join(dir, ".crewhaus", "identity.json");
      const whole = readFileSync(file, "utf8");
      const cut = whole.indexOf("Z".repeat(40));
      expect(cut).toBeGreaterThan(-1);
      writeFileSync(file, whole.slice(0, cut + 20));
      const torn = await t.api(`/api/h/${id}/inspect/skills/x`);
      expect(torn.status).toBe(200);
      expect(torn.body["parseError"]).toBeNull();
      expect(torn.body["text"]).toBeNull();
      for (const run of KEY_RUNS) expect(JSON.stringify(torn.body)).not.toContain(run);
    } finally {
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// A harness inside the one being browsed
// ---------------------------------------------------------------------------

describe("a harness inside the one being browsed", () => {
  test("its run, audit and key files are refused and named as excluded", async () => {
    expect(exclusionFor(["a", "b", ".crewhaus", "run", "control-token"])).not.toBeNull();
    expect(exclusionFor(["sub", ".crewhaus", "run", "control-token"])?.path).toBe(
      ".crewhaus/run/control-token",
    );
    expect(exclusionFor(["x", ".CREWHAUS", "Audit", "y"])?.path).toBe(".crewhaus/audit/");
    expect(exclusionFor(["dist", ".crewhaus", "run", "runs.jsonl"])).toBeNull();
    expect(exclusionFor(["dist", "run", "control-token"])).toBeNull();

    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const sub = makeFixtureHarness(join(dir, "apps", "sub"), { specName: "sub" });
      const value = ["nested", "secret", "value"].join("-");
      const plant = (rel: string): void => {
        const full = join(sub, ".crewhaus", ...rel.split("/"));
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, `${value}\n`);
      };
      plant("run/control-token");
      plant("run/gateway-jwt-secret");
      plant("audit/x");
      mkdirSync(join(dir, "notes"), { recursive: true });
      const link = linked("../apps/sub/.crewhaus/run/control-token", join(dir, "notes", "tok"));
      const id = await register(t, dir);
      const cases: Array<readonly [string, string]> = [
        ["apps/sub/.crewhaus/run/control-token", ".crewhaus/run/control-token"],
        ["apps/sub/.crewhaus/run/gateway-jwt-secret", ".crewhaus/run/gateway-jwt-secret"],
        ["apps/sub/.crewhaus/audit/x", ".crewhaus/audit/"],
        ...(link ? [["notes/tok", ".crewhaus/run/control-token"] as const] : []),
      ];
      for (const [path, row] of cases) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        const reason = INSPECT_EXCLUSIONS.find((r) => r.path === row)?.reason as string;
        expect(`${path}: ${status}`).toBe(`${path}: 403`);
        expect(String(body["error"])).toContain(reason);
        expect(JSON.stringify(body)).not.toContain(value);
      }
      const run = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent("apps/sub/.crewhaus/run")}`,
      );
      expect(run.status).toBe(200);
      const names = (run.body["entries"] as Array<{ name: string }>).map((e) => e.name);
      for (const hidden of ["control-token", "gateway-jwt-secret"]) {
        expect(names).not.toContain(hidden);
        expect(run.body["excludedHere"]).toContain(hidden);
      }
      if (link) {
        const notes = await t.api(`/api/h/${id}/inspect/raw?path=notes`);
        expect(notes.body["excludedHere"]).toContain("tok");
      }
    } finally {
      await t.stop();
    }
  });

  test("a registered harness inside this one is read only through its own inspector", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const sub = makeFixtureHarness(join(dir, "apps", "sub"), { specName: "sub" });
      const marker = ["sub", "notes", "marker"].join("-");
      writeFileSync(join(sub, "notes.md"), `${marker}\n`);
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(join(dir, "notes", "plain.md"), "plain notes\n");
      const parent = await register(t, dir);
      const subId = await register(t, sub);
      const raw = (path: string) => `/api/h/${parent}/inspect/raw?path=${encodeURIComponent(path)}`;

      // The owner is told whose it is.
      const asOwner = await t.api(raw("apps/sub/notes.md"));
      expect(asOwner.status).toBe(403);
      expect(String(asOwner.body["error"])).toContain(subId);
      expect(JSON.stringify(asOwner.body)).not.toContain(marker);
      const apps = await t.api(raw("apps"));
      expect(apps.status).toBe(200);
      expect((apps.body["entries"] as Array<{ name: string }>).map((e) => e.name)).not.toContain(
        "sub",
      );
      expect(apps.body["excludedHere"]).toContain("sub");

      // A token that may browse the parent but not read sub hears no id.
      await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
      const read = loadAccessSnapshot(t.hangarRoot);
      if (read.state !== "present") throw new Error("no access records");
      const minted = await openAccess(t.hangarRoot).mintServiceToken(
        { principal: read.snapshot.owner as string },
        { service: "inspector", permissions: ["h.files.raw"], harnesses: [parent] },
      );
      if (!minted.ok) throw new Error(minted.reason);
      const asToken = (path: string) =>
        t.fetchRaw(raw(path), { headers: bearer(minted.result.secret) });
      const plain = await asToken("notes/plain.md");
      expect(plain.status).toBe(200);
      const refused = await asToken("apps/sub/notes.md");
      const text = await refused.text();
      expect(refused.status).toBe(403);
      expect(text).toContain("another harness registered with this Home");
      expect(text).not.toContain(subId);
      expect(text).not.toContain(marker);

      // Its own inspector reads it: the harness that holds it is not nested in it.
      const own = await t.api(`/api/h/${subId}/inspect/raw?path=${encodeURIComponent("notes.md")}`);
      expect(own.status).toBe(200);
      expect(String(own.body["text"])).toContain(marker);
    } finally {
      await t.stop();
    }
  });

  test("a path inside a registered harness is refused whether or not anything is there", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const sub = makeFixtureHarness(join(dir, "apps", "sub"), { specName: "sub" });
      writeFileSync(join(sub, "notes.md"), "sub notes\n");
      const parent = await register(t, dir);
      const subId = await register(t, sub);
      const raw = (path: string) => `/api/h/${parent}/inspect/raw?path=${encodeURIComponent(path)}`;
      const swapped = (text: string): string =>
        text.replace("apps/sub/notes.md", "apps/sub/missing.md");

      const existing = await t.api(raw("apps/sub/notes.md"));
      const missing = await t.api(raw("apps/sub/missing.md"));
      expect(missing.status).toBe(403);
      expect(String(missing.body["error"])).toContain(subId);
      expect(String(missing.body["error"])).toBe(swapped(String(existing.body["error"])));

      // A missing path in the browsed harness's own tree is still an empty state.
      const absent = await t.api(raw("notes/absent.md"));
      expect(absent.status).toBe(200);
      expect(absent.body["present"]).toBe(false);

      await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
      const read = loadAccessSnapshot(t.hangarRoot);
      if (read.state !== "present") throw new Error("no access records");
      const minted = await openAccess(t.hangarRoot).mintServiceToken(
        { principal: read.snapshot.owner as string },
        { service: "inspector", permissions: ["h.files.raw"], harnesses: [parent] },
      );
      if (!minted.ok) throw new Error(minted.reason);
      const asToken = (path: string) =>
        t.fetchRaw(raw(path), { headers: bearer(minted.result.secret) });
      const tokenExisting = await asToken("apps/sub/notes.md");
      const tokenMissing = await asToken("apps/sub/missing.md");
      const text = await tokenMissing.text();
      expect(tokenMissing.status).toBe(403);
      expect(text).toContain("another harness registered with this Home");
      expect(text).not.toContain(subId);
      expect(text).toBe(swapped(await tokenExisting.text()));
    } finally {
      await t.stop();
    }
  });

  test("a link is answered by where it leads, whether or not anything is there", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const sub = makeFixtureHarness(join(dir, "apps", "sub"), { specName: "sub" });
      writeFileSync(join(sub, "notes.md"), "sub notes\n");
      mkdirSync(join(dir, "notes"), { recursive: true });
      const links: ReadonlyArray<readonly [string, string]> = [
        ["dangling", "../apps/sub/missing.md"],
        ["live", "../apps/sub/notes.md"],
        ["adangling", "../.crewhaus/audit/missing.jsonl"],
        ["alive", "../.crewhaus/audit/2026-08-01.jsonl"],
      ];
      for (const [name, target] of links) {
        if (!linked(target, join(dir, "notes", name))) return;
      }
      const parent = await register(t, dir);
      await register(t, sub);
      const raw = (path: string) => `/api/h/${parent}/inspect/raw?path=${encodeURIComponent(path)}`;
      for (const [name] of links) {
        const { status } = await t.api(raw(`notes/${name}`));
        expect(`${name}: ${status}`).toBe(`${name}: 403`);
      }
    } finally {
      await t.stop();
    }
  });

  test("a path through a link into an excluded folder is refused whether or not anything is there", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      if (!linked("../.crewhaus/audit", join(dir, "notes", "aud"))) return;
      const id = await register(t, dir);
      const reason = INSPECT_EXCLUSIONS.find((r) => r.path === ".crewhaus/audit/")
        ?.reason as string;
      for (const path of ["notes/aud/missing.jsonl", "notes/aud/2026-08-01.jsonl"]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}: ${status}`).toBe(`${path}: 403`);
        expect(String(body["error"])).toContain(reason);
      }
    } finally {
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// The settings write reads and replaces only the harness's own settings file
// ---------------------------------------------------------------------------

describe("the settings write, on the harness's own settings file only", () => {
  const NEXT = { permissions: { allow: ["Read"], deny: [] }, hooks: [] };

  /** A dry run and a confirmed write of the same document, each answered with its text. */
  async function bothWrites(
    t: TestServer,
    id: string,
    confirmName: string,
  ): Promise<Array<{ label: string; status: number; text: string }>> {
    const out: Array<{ label: string; status: number; text: string }> = [];
    for (const [label, extra] of [
      ["dry run", { dryRun: true }],
      ["confirmed", { confirmName }],
    ] as const) {
      const res = await t.apiText(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({ settings: NEXT, ...extra }),
      });
      out.push({ label, ...res });
    }
    return out;
  }

  test("a link to another file is refused, and that file's bytes are not shown or replaced", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const ch = join(dir, ".crewhaus");
      const token = ["control", "token", "bytes"].join("-");
      const person = ["person", "marker", "xyz"].join("-");
      mkdirSync(join(ch, "run", "control"), { recursive: true });
      writeFileSync(join(ch, "run", "control-token"), `${token}\n`);
      writeFileSync(
        join(ch, "run", "control", "approvers.json"),
        `${JSON.stringify({ approvers: [person] })}\n`,
      );
      const id = await register(t, dir);
      const settings = join(ch, "settings.json");
      const cases: Array<readonly [string, number, readonly string[]]> = [
        ["run/control-token", 403, [token]],
        ["run/control/approvers.json", 403, [person]],
        ["identity.json", 409, ["Z".repeat(20), "A".repeat(20)]],
        ["knowledge.json", 409, ["share"]],
      ];
      for (const [target, status, secrets] of cases) {
        rmSync(settings, { force: true });
        if (!linked(target, settings)) return;
        const targetBytes = readFileSync(join(ch, ...target.split("/")), "utf8");
        for (const answer of await bothWrites(t, id, "inspect-harness")) {
          const label = `${target} (${answer.label})`;
          expect(`${label}: ${answer.status}`).toBe(`${label}: ${status}`);
          for (const secret of secrets) expect(answer.text).not.toContain(secret);
        }
        expect(readFileSync(join(ch, ...target.split("/")), "utf8")).toBe(targetBytes);
      }
    } finally {
      await t.stop();
    }
  });

  test("a settings file that is the identity file under another name is neither shown nor replaced", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const ch = join(dir, ".crewhaus");
      const settings = join(ch, "settings.json");
      rmSync(settings, { force: true });
      if (!hardLinked(join(ch, "identity.json"), settings)) return;
      const identityBytes = readFileSync(join(ch, "identity.json"), "utf8");
      const id = await register(t, dir);
      for (const answer of await bothWrites(t, id, "inspect-harness")) {
        expect(`${answer.label}: ${answer.status}`).toBe(`${answer.label}: 409`);
        expect(answer.text).toContain("is not this harness's own settings file here");
        for (const run of ["Z".repeat(20), "A".repeat(20)]) expect(answer.text).not.toContain(run);
      }
      expect(readFileSync(join(ch, "identity.json"), "utf8")).toBe(identityBytes);
    } finally {
      await t.stop();
    }
  });

  test("a settings file another registered harness holds is never read or replaced through this one", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const sub = makeFixtureHarness(join(dir, "apps", "sub"), { specName: "sub" });
      const marker = ["sub", "settings", "marker"].join("-");
      const subSettings = join(sub, ".crewhaus", "settings.json");
      mkdirSync(join(sub, ".crewhaus"), { recursive: true });
      writeFileSync(subSettings, `${JSON.stringify({ permissions: { allow: [marker] } })}\n`);
      const subBytes = readFileSync(subSettings, "utf8");
      const settings = join(dir, ".crewhaus", "settings.json");
      rmSync(settings);
      if (!linked("../apps/sub/.crewhaus/settings.json", settings)) return;
      const id = await register(t, dir);

      // Not registered yet: a link is refused for being one.
      for (const answer of await bothWrites(t, id, "inspect-harness")) {
        expect(`unregistered (${answer.label}): ${answer.status}`).toBe(
          `unregistered (${answer.label}): 409`,
        );
        expect(answer.text).not.toContain(marker);
      }
      await register(t, sub);
      for (const answer of await bothWrites(t, id, "inspect-harness")) {
        expect(`registered (${answer.label}): ${answer.status}`).toBe(
          `registered (${answer.label}): 403`,
        );
        expect(answer.text).not.toContain(marker);
      }
      expect(readFileSync(subSettings, "utf8")).toBe(subBytes);

      // The harness's `.crewhaus` itself leading into the registered one: refused, unchanged.
      rmSync(join(dir, ".crewhaus"), { recursive: true, force: true });
      if (!linked("apps/sub/.crewhaus", join(dir, ".crewhaus"))) return;
      for (const answer of await bothWrites(t, id, "inspect-harness")) {
        expect(`linked folder (${answer.label}): ${answer.status}`).toBe(
          `linked folder (${answer.label}): 403`,
        );
        expect(answer.text).not.toContain(marker);
      }
      expect(readFileSync(subSettings, "utf8")).toBe(subBytes);
    } finally {
      await t.stop();
    }
  });

  test("the harness's own settings file is still written", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const [dry, confirmed] = await bothWrites(t, id, "inspect-harness");
      expect([dry?.status, confirmed?.status]).toEqual([200, 200]);
      const written = JSON.parse(readFileSync(join(dir, ".crewhaus", "settings.json"), "utf8"));
      expect(written).toEqual(NEXT);
    } finally {
      await t.stop();
    }
  });

  /** Another registered harness whose settings deny Bash, and its settings' path and bytes. */
  async function otherHarness(t: TestServer): Promise<{ path: string; bytes: string }> {
    const other = makeFixtureHarness(join(t.harnessesRoot, "other"), { specName: "other" });
    const path = join(other, ".crewhaus", "settings.json");
    mkdirSync(join(other, ".crewhaus"), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ permissions: { allow: [], deny: ["Bash"] } })}\n`);
    await register(t, other);
    return { path, bytes: readFileSync(path, "utf8") };
  }

  test("the write's new file is one it created itself: anything already at that name refuses it", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const other = await otherHarness(t);
      const settings = join(dir, ".crewhaus", "settings.json");
      const ownBytes = readFileSync(settings, "utf8");
      const tmp = `${settings}.fixed-name`;
      const outside = join(t.harnessesRoot, "outside.json");
      _setSettingsTempNameForTest(() => tmp);
      try {
        for (const [label, target] of [
          ["another harness's settings", other.path],
          ["a file not there yet", outside],
        ] as const) {
          rmSync(tmp, { force: true });
          if (!linked(target, tmp)) return;
          const res = await t.apiText(`/api/h/${id}/inspect/settings`, {
            method: "PUT",
            body: JSON.stringify({ settings: NEXT, confirmName: "inspect-harness" }),
          });
          expect(`${label}: ${res.status}`).toBe(`${label}: 500`);
          expect(readFileSync(other.path, "utf8")).toBe(other.bytes);
          expect(existsSync(outside)).toBe(false);
          expect(lstatSync(settings).isFile()).toBe(true);
          expect(readFileSync(settings, "utf8")).toBe(ownBytes);
          expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
        }
      } finally {
        _setSettingsTempNameForTest(undefined);
      }
    } finally {
      await t.stop();
    }
  });

  test("the write's new file has a name of its own, so nothing planted beside the settings is followed", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const id = await register(t, dir);
      const other = await otherHarness(t);
      const settings = join(dir, ".crewhaus", "settings.json");
      const planted = `${settings}.hangar-tmp`;
      if (!linked(other.path, planted)) return;
      const res = await t.apiText(`/api/h/${id}/inspect/settings`, {
        method: "PUT",
        body: JSON.stringify({ settings: NEXT, confirmName: "inspect-harness" }),
      });
      expect(res.status).toBe(200);
      expect(readFileSync(other.path, "utf8")).toBe(other.bytes);
      expect(lstatSync(settings).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(NEXT);
      expect(lstatSync(planted).isSymbolicLink()).toBe(true);
      const left = readdirSync(join(dir, ".crewhaus")).filter((n) => n.endsWith(".hangar-tmp"));
      expect(left).toEqual(["settings.json.hangar-tmp"]);
    } finally {
      await t.stop();
    }
  });
});

describe("the inspector serves and compares only the bytes of the file it checked", () => {
  /** No 16-character run of `key` appears anywhere in `body`. */
  const expectNoKeyRun = (label: string, key: string, body: Record<string, unknown>): void => {
    const answered = JSON.stringify(body);
    for (let i = 0; i + 16 <= key.length; i++) {
      const piece = key.slice(i, i + 16);
      expect(`${label} ${piece}: ${answered.includes(piece)}`).toBe(`${label} ${piece}: false`);
    }
  };

  test("an identity file is answered only as its projection, whatever its name and however its text ends", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const foreignKey = `MC4CAQAwBQYDK2Vw${"Q".repeat(20)}${"W".repeat(20)}`;
      // Minified, its member name spelled with an escape, and cut short.
      const minified = JSON.stringify({
        schemaVersion: 1,
        agentId: "c".repeat(64),
        privateKey: foreignKey,
      }).replace('"privateKey"', '"\\u0070rivateKey"');
      const cut = minified.slice(0, minified.indexOf(foreignKey) + 30);
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(join(dir, "notes", "foreign.txt"), cut);
      // A `.txt` link to a torn `.json`.
      writeFileSync(join(dir, "notes", "torn.json"), cut);
      symlinkSync("torn.json", join(dir, "notes", "torn.txt"));
      const id = await register(t, dir);
      for (const path of ["notes/foreign.txt", "notes/torn.txt"]) {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`,
        );
        expect(`${path}: ${status}`).toBe(`${path}: 200`);
        expect(`${path}: ${body["text"]}`).toBe(`${path}: null`);
        expect(body["note"]).toBe(IDENTITY_NOTE_TEXT);
        expectNoKeyRun(path, foreignKey, body);
      }
    } finally {
      await t.stop();
    }
  });

  test("a read whose file is put back between its open and its approval serves no byte of what it opened", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const token = ["put", "back", "swap", "marker"].join("-");
      mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
      writeFileSync(join(dir, ".crewhaus", "run", "control-token"), `${token}\n`);
      mkdirSync(join(dir, "notes"), { recursive: true });
      const swap = join(dir, "notes", "swap.md");
      writeFileSync(swap, "plain notes\n");
      const id = await register(t, dir);
      const phases: string[] = [];
      _setInspectOpenHookForTest((resolved, at) => {
        if (resolved !== swap) return;
        phases.push(at);
        rmSync(swap, { force: true });
        if (at === "before-open") symlinkSync("../.crewhaus/run/control-token", swap);
        else writeFileSync(swap, "plain notes\n");
      });
      try {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/swap.md")}`,
        );
        expect(phases).toEqual(["before-open", "before-approval"]);
        expect(JSON.stringify(body)).not.toContain(token);
        if (status === 200) expect(body["text"] ?? "").toBe("");
        else expect(status).toBe(403);
      } finally {
        _setInspectOpenHookForTest(undefined);
      }
    } finally {
      await t.stop();
    }
  });

  /**
   * At the approval phase the read's file is freed and another created at its path (on
   * Linux the new file usually takes the freed inode number at once), or the same file is
   * rewritten in place to another size. Either way the open file's bytes are not served.
   */
  const changeAtApproval = async (how: "replace" | "rewrite") => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      mkdirSync(join(dir, "notes"), { recursive: true });
      const file = join(dir, "notes", "held.md");
      const first = ["first", "file", "marker"].join("-");
      writeFileSync(file, `${first}\n`);
      const id = await register(t, dir);
      let inodes: { before: bigint; after: bigint } | undefined;
      _setInspectOpenHookForTest((resolved, at) => {
        if (resolved !== file || at !== "before-approval") return;
        const before = statSync(file, { bigint: true }).ino;
        if (how === "replace") {
          rmSync(file, { force: true });
          writeFileSync(file, "another file, longer than the first one\n");
        } else {
          writeFileSync(file, "rewritten in place, to another size\n");
        }
        inodes = { before, after: statSync(file, { bigint: true }).ino };
      });
      try {
        const { status, body } = await t.api(
          `/api/h/${id}/inspect/raw?path=${encodeURIComponent("notes/held.md")}`,
        );
        expect(inodes).toBeDefined();
        expect(JSON.stringify(body)).not.toContain(first);
        if (status === 200) expect(body["text"] ?? "").toBe("");
        return inodes as { before: bigint; after: bigint };
      } finally {
        _setInspectOpenHookForTest(undefined);
      }
    } finally {
      await t.stop();
    }
  };

  test("a file freed and another made at its path before approval is not served as the opened one", async () => {
    if (process.platform === "win32") return;
    const inodes = await changeAtApproval("replace");
    // Recorded, not asserted: the descriptor is held across approval, so the freed inode
    // cannot be taken; where it could (Linux), only that hold tells the two files apart.
    console.info(`inode reused: ${inodes.before === inodes.after}`);
  });

  test("the same file rewritten in place to another size before approval is not the file opened", async () => {
    if (process.platform === "win32") return;
    const inodes = await changeAtApproval("rewrite");
    expect(inodes.after).toBe(inodes.before);
  });

  test("an entry that is a link to nothing outside the harness answers that it is not readable here", async () => {
    if (process.platform === "win32") return;
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inspectHarness(t);
      const nowhere = join(t.workspace, "nothing-here", "gone.json");
      symlinkSync(nowhere, join(dir, ".crewhaus", "scope-audit", "gone.json"));
      const id = await register(t, dir);
      const { status, body } = await t.api(`/api/h/${id}/inspect/scope-audit/gone.json`);
      expect(status).toBe(200);
      expect(body["present"]).toBe(false);
      expect(body["note"]).toBe(
        '"gone.json" resolves outside the harness directory and is not readable from here',
      );
      expect(existsSync(nowhere)).toBe(false);
    } finally {
      await t.stop();
    }
  });

  test("the settings write shows and compares only the bytes of the file it checked", async () => {
    if (process.platform === "win32") return;
    const { v1Home } = await import("./__test__/v1-home");
    const home = await v1Home({ now: () => NOW });
    try {
      const a = await home.harness("settings-own");
      const b = await home.harness("settings-other");
      const marker = ["other", "harness", "hook", "marker"].join("-");
      const bSettings = {
        permissions: { allow: ["Bash(*)"], deny: [] },
        hooks: [{ event: "PreToolUse", command: `echo ${marker}` }],
      };
      const bPath = join(b.dir, ".crewhaus", "settings.json");
      mkdirSync(join(b.dir, ".crewhaus"), { recursive: true });
      writeFileSync(bPath, `${JSON.stringify(bSettings, null, 2)}\n`);
      const aPath = join(a.dir, ".crewhaus", "settings.json");
      mkdirSync(join(a.dir, ".crewhaus"), { recursive: true });
      const aText = `${JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }, null, 2)}\n`;
      writeFileSync(aPath, aText);
      const maintainer = await home.member("Mia", "maintainer", { scope: `harness:${a.id}` });
      let swaps = 0;
      _setInspectOpenHookForTest((resolved, at) => {
        if (resolved !== aPath || at !== "before-open") return;
        swaps++;
        rmSync(aPath, { force: true });
        symlinkSync(bPath, aPath);
      });
      try {
        // B's security keys, and only a non-security key changed.
        const res = await home.call("PUT", `/api/h/${a.id}/inspect/settings`, {
          secret: maintainer.secret,
          body: { settings: { ...bSettings, model: "other" }, dryRun: true },
        });
        expect(swaps).toBe(1);
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toContain("is not this harness's own settings file");
        expect(JSON.stringify(res.body)).not.toContain(marker);
        expect(JSON.stringify(res.body)).not.toContain("Bash(*)");
      } finally {
        _setInspectOpenHookForTest(undefined);
      }
      expect(readFileSync(bPath, "utf8")).toContain(marker);
    } finally {
      await home.t.stop();
    }
  }, 20_000); // a member's device sign-in and a live server

  test("the settings write compares only this harness's own settings file, not another file inside it", async () => {
    if (process.platform === "win32") return;
    const { v1Home } = await import("./__test__/v1-home");
    const home = await v1Home({ now: () => NOW });
    try {
      const a = await home.harness("settings-inside");
      const marker = ["inside", "copy", "hook", "marker"].join("-");
      const copied = {
        permissions: { allow: ["Bash(*)"], deny: [] },
        hooks: [{ event: "PreToolUse", command: `echo ${marker}` }],
      };
      const copyPath = join(a.dir, "notes", "settings-copy.json");
      mkdirSync(join(a.dir, "notes"), { recursive: true });
      const copyText = `${JSON.stringify(copied, null, 2)}\n`;
      writeFileSync(copyPath, copyText);
      const aPath = join(a.dir, ".crewhaus", "settings.json");
      mkdirSync(join(a.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        aPath,
        `${JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }, null, 2)}\n`,
      );
      const maintainer = await home.member("Mo", "maintainer", { scope: `harness:${a.id}` });
      let swaps = 0;
      _setInspectOpenHookForTest((resolved, at) => {
        if (resolved !== aPath || at !== "before-open") return;
        swaps++;
        rmSync(aPath, { force: true });
        symlinkSync(copyPath, aPath);
      });
      try {
        // The copy's security keys, and only a non-security key changed.
        const res = await home.call("PUT", `/api/h/${a.id}/inspect/settings`, {
          secret: maintainer.secret,
          body: { settings: { ...copied, model: "other" }, dryRun: true },
        });
        expect(swaps).toBe(1);
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toContain("is not this harness's own settings file");
        expect(JSON.stringify(res.body)).not.toContain(marker);
        expect(JSON.stringify(res.body)).not.toContain("Bash(*)");
      } finally {
        _setInspectOpenHookForTest(undefined);
      }
      expect(readFileSync(copyPath, "utf8")).toBe(copyText);
    } finally {
      await home.t.stop();
    }
  }, 20_000); // a member's device sign-in and a live server
});
