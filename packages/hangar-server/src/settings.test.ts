/**
 * The manager settings store. Small surface, three properties worth pinning:
 * a patch merges rather than replaces, a torn file degrades to defaults
 * WITHOUT being deleted (an operator may still be able to fix it by hand),
 * and a webhook URL is validated on the way in rather than masked on the way
 * out.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  SETTINGS_FILENAME,
  normalizeWebhookUrl,
  openSettingsStore,
  storedAssistant,
} from "./settings";
import { bootTestServer } from "./testkit";

const root = (): string => mkdtempSync(join(tmpdir(), "hangar-settings-"));

describe("openSettingsStore", () => {
  test("defaults before anything is written; a patch merges and persists", () => {
    const dir = root();
    try {
      const store = openSettingsStore(dir);
      expect(store.get()).toEqual(DEFAULT_SETTINGS);

      store.update({ readOnly: true });
      expect(store.get().readOnly).toBe(true);
      // …and the rules the patch did not mention are still there.
      expect(store.get().notifications.rules).toHaveLength(
        DEFAULT_SETTINGS.notifications.rules.length,
      );

      const reopened = openSettingsStore(dir);
      expect(reopened.get().readOnly).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("what Home reads from Thredz is in the file only while it is turned off", () => {
    const dir = root();
    const stored = () => JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), "utf8"));
    try {
      const store = openSettingsStore(dir);
      store.update({ knowledge: { thredzIndex: true } });
      expect(stored()).not.toHaveProperty("knowledge");
      store.update({ knowledge: { thredzIndex: false } });
      expect(stored()["knowledge"]).toEqual({ thredzIndex: false });
      // Another setting's change keeps it, and so does a restart.
      store.update({ readOnly: true });
      expect(openSettingsStore(dir).get().knowledge).toEqual({ thredzIndex: false });
      store.update({ knowledge: { thredzIndex: true } });
      expect(stored()).not.toHaveProperty("knowledge");
      expect(store.get()).not.toHaveProperty("knowledge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the assistant is off unless its whole setting is there, and off takes it out of the file", () => {
    const dir = root();
    try {
      const path = join(dir, SETTINGS_FILENAME);
      const on = {
        enabled: true,
        connection: "anthropic",
        dailyCapUsd: 0.5,
        dailyCapAnswers: 5,
      } as const;
      const store = openSettingsStore(dir);
      expect(storedAssistant(path)).toBeUndefined();
      expect(store.setAssistant(on)).toBe(true);
      // Another setting leaves it as the file holds it.
      store.update({ readOnly: true });
      expect(storedAssistant(path)).toEqual(on);
      // Turned off in the file by hand: a later change of another setting keeps it off.
      const { assistant: _off, ...rest } = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify(rest));
      store.update({ readOnly: false });
      expect(storedAssistant(path)).toBeUndefined();
      for (const damaged of [
        true,
        { ...on, enabled: "yes" },
        { ...on, connection: "" },
        { ...on, connection: undefined },
        { ...on, dailyCapUsd: 0 },
        { ...on, dailyCapUsd: "5" },
        { ...on, dailyCapAnswers: 1.5 },
        { ...on, dailyCapAnswers: 501 },
      ]) {
        writeFileSync(path, JSON.stringify({ version: 1, assistant: damaged }));
        expect(storedAssistant(path)).toBeUndefined();
      }
      expect(store.setAssistant(on)).toBe(true);
      expect(store.setAssistant(undefined)).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("assistant");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a write that fails says so, and the assistant is what the file holds", () => {
    const dir = root();
    try {
      const path = join(dir, SETTINGS_FILENAME);
      const store = openSettingsStore(dir, { onWarn: () => {} });
      mkdirSync(path);
      const on = {
        enabled: true,
        connection: "anthropic",
        dailyCapUsd: 1,
        dailyCapAnswers: 5,
      } as const;
      expect(store.setAssistant(on)).toBe(false);
      expect(storedAssistant(path)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a torn settings file warns, degrades to defaults, and is NOT deleted", () => {
    const dir = root();
    try {
      const path = join(dir, SETTINGS_FILENAME);
      writeFileSync(path, "{ this is not json");
      const warnings: string[] = [];
      const store = openSettingsStore(dir, { onWarn: (m) => warnings.push(m) });
      expect(store.get()).toEqual(DEFAULT_SETTINGS);
      expect(warnings[0]).toContain("unreadable");
      expect(readFileSync(path, "utf8")).toBe("{ this is not json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a foreign-shaped file is coerced rather than trusted", () => {
    const dir = root();
    try {
      writeFileSync(
        join(dir, SETTINGS_FILENAME),
        JSON.stringify({ readOnly: "yes", notifications: { rules: "nope", mutedGroups: 7 } }),
      );
      const settings = openSettingsStore(dir).get();
      // A string is not `true`.
      expect(settings.readOnly).toBe(false);
      expect(settings.notifications.rules).toHaveLength(
        DEFAULT_SETTINGS.notifications.rules.length,
      );
      expect(settings.notifications.mutedGroups).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an update that names an invalid webhook throws and changes nothing", () => {
    const dir = root();
    try {
      const store = openSettingsStore(dir);
      store.update({ readOnly: true });
      expect(() =>
        store.update({ notifications: { webhookUrl: "ftp://example.test/hook" } }),
      ).toThrow(/http/);
      expect(store.get().readOnly).toBe(true);
      expect(store.get().notifications.webhookUrl).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a webhook URL the file holds that Home does not accept", () => {
  const LOCAL = "http://192.168.1.20/hook";
  const stored = (dir: string) =>
    JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), "utf8")) as {
      notifications: Record<string, unknown>;
    };
  const holding = (dir: string, webhookUrl: unknown): void =>
    writeFileSync(
      join(dir, SETTINGS_FILENAME),
      JSON.stringify({ version: 1, notifications: { webhookUrl } }),
    );
  const within = (run: (dir: string) => void): void => {
    const dir = root();
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("stays in the file through other writes and a restart, and is never answered", () =>
    within((dir) => {
      holding(dir, LOCAL);
      const warnings: string[] = [];
      const store = openSettingsStore(dir, { onWarn: (m) => warnings.push(m) });
      const shown = store.get().notifications;
      expect(shown.webhookUrl).toBeNull();
      expect(shown.webhookProblem).toContain("not this computer or its network");
      store.get();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("kept but not used");

      const updated = store.update({ readOnly: true });
      const muted = store.update({ notifications: { mutedGroups: ["ops"] } });
      for (const settings of [updated, muted, store.get()]) {
        expect(settings.notifications.webhookProblem).toBe(shown.webhookProblem as string);
        expect(JSON.stringify(settings)).not.toContain("192.168.1.20");
      }
      expect(stored(dir).notifications).toMatchObject({ webhookUrl: LOCAL, mutedGroups: ["ops"] });

      const reopened = openSettingsStore(dir);
      expect(reopened.get().notifications.webhookProblem).toBe(shown.webhookProblem as string);
      reopened.update({ readOnly: false });
      expect(stored(dir).notifications["webhookUrl"]).toBe(LOCAL);
      expect(stored(dir).notifications).not.toHaveProperty("webhookProblem");
    }));

  test("a write that names webhookUrl replaces it: null, or another URL", () => {
    for (const [given, kept] of [
      [null, null],
      ["https://hooks.example.test/x", "https://hooks.example.test/x"],
    ] as const) {
      within((dir) => {
        holding(dir, LOCAL);
        const store = openSettingsStore(dir);
        const after = store.update({ notifications: { webhookUrl: given } }).notifications;
        expect(after.webhookUrl).toBe(kept);
        expect(after).not.toHaveProperty("webhookProblem");
        // A later write does not bring the replaced one back.
        store.update({ readOnly: true });
        expect(stored(dir).notifications["webhookUrl"]).toBe(kept);
      });
    }
  });

  test("a write that is refused keeps it, and no reason or warning quotes it", () =>
    within((dir) => {
      const parts = ["hookuser", "hookpass"];
      const withUser = `https://${parts.join(":")}@hooks.example.test/in`;
      for (const held of [
        withUser,
        `ftp://${parts.join(":")}@files.example.test`,
        parts.join(":"),
      ]) {
        holding(dir, held);
        const said: string[] = [];
        const store = openSettingsStore(dir, { onWarn: (m) => said.push(m) });
        said.push(store.get().notifications.webhookProblem ?? "");
        try {
          store.update({ notifications: { webhookUrl: `https://${parts.join(":")}@10.0.0.1/` } });
          said.push("not refused");
        } catch (err) {
          said.push((err as Error).message);
        }
        expect(said).toHaveLength(3);
        expect(said).not.toContain("not refused");
        expect(said).not.toContain("");
        for (const part of parts) expect(said.join("\n")).not.toContain(part);
        store.update({ readOnly: true });
        expect(stored(dir).notifications["webhookUrl"]).toBe(held);
      }
    }));
});

describe("normalizeWebhookUrl", () => {
  test("accepts http(s), clears on empty, and refuses schemes and embedded credentials", () => {
    expect(normalizeWebhookUrl("https://hooks.example.test/x").url).toBe(
      "https://hooks.example.test/x",
    );
    expect(normalizeWebhookUrl("").url).toBeNull();
    expect(normalizeWebhookUrl(null).url).toBeNull();
    expect(normalizeWebhookUrl("file:///etc/passwd").error).toContain("http:");
    expect(normalizeWebhookUrl("https://u:p@hooks.example.test/x").error).toContain(
      "must not carry a name or password",
    );
    expect(normalizeWebhookUrl("not a url").error).toContain("is not a URL");
    expect(normalizeWebhookUrl(42).error).toContain("text");
    // Each is a sentence for a person: no key of the settings file in it.
    for (const refused of ["file:///etc/passwd", "https://u:p@hooks.example.test/x", "x", 42]) {
      expect(normalizeWebhookUrl(refused).error).toMatch(/^The webhook URL .*\.$/);
    }
  });

  test("refuses a host that is this computer or its network", () => {
    const refused = [
      "http://localhost:8080/hook",
      "http://127.0.0.1/hook",
      "http://10.0.0.1/hook",
      "http://169.254.169.254/latest",
      "http://[::1]/hook",
    ];
    for (const url of refused) {
      expect([url, normalizeWebhookUrl(url).url]).toEqual([url, null]);
      expect(normalizeWebhookUrl(url).error).toContain("not this computer or its network");
    }
    expect(normalizeWebhookUrl("https://hooks.example.test/x").error).toBeUndefined();
  });
});

describe("Home's mail server", () => {
  test("is checked on the way in, kept without a password, and cleared with null", () => {
    const dir = root();
    try {
      const store = openSettingsStore(dir);
      const smtp = {
        host: "mail.example.test",
        port: 587,
        from: "home@example.test",
        security: "starttls",
      };
      store.update({ notifications: { smtp } });
      expect(openSettingsStore(dir).get().notifications.smtp).toEqual(smtp);
      // No encryption is for a mail server on this computer only.
      expect(() =>
        store.update({ notifications: { smtp: { ...smtp, security: "none" } } }),
      ).toThrow("only for a mail server on this computer");
      expect(store.get().notifications.smtp).toEqual(smtp);
      store.update({
        notifications: { smtp: { ...smtp, host: "127.0.0.1", port: 25, security: "none" } },
      });
      expect(store.get().notifications.smtp?.security).toBe("none");
      store.update({ notifications: { smtp: null } });
      expect(openSettingsStore(dir).get().notifications.smtp).toBeNull();
      expect(readFileSync(join(dir, SETTINGS_FILENAME), "utf8")).not.toContain("password");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the owner's blocks: access and links", () => {
  const OWNER = {
    access: {
      allowedHosts: ["home.example.test"],
      trustedProxy: {
        header: "X-Auth-User",
        peers: ["127.0.0.1/32"],
        hosts: ["proxy.example.test"],
        secretDigest: "a".repeat(64),
      },
    },
    links: { baseUrl: "https://home.example.test" },
  };

  test("survive a notifications update and a read-only toggle, as the file has them now", () => {
    const dir = root();
    try {
      const store = openSettingsStore(dir);
      store.update({ readOnly: false });
      // The owner edits the file by hand while Home runs.
      const path = join(dir, SETTINGS_FILENAME);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...OWNER }));
      store.update({ notifications: { mutedGroups: ["prod"] } });
      store.update({ readOnly: true });
      const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(after["access"]).toEqual(OWNER.access);
      expect(after["links"]).toEqual(OWNER.links);
      expect(after["readOnly"]).toBe(true);
      expect((after["notifications"] as { mutedGroups: string[] }).mutedGroups).toEqual(["prod"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an invalid access block refuses Home's boot, naming the file and the field", () => {
    expect(() =>
      bootTestServer({
        prepare: ({ hangarRoot }) =>
          writeFileSync(
            join(hangarRoot, SETTINGS_FILENAME),
            JSON.stringify({ access: { allowedHosts: [7] } }),
          ),
      }),
    ).toThrow(/settings\.json: access\.allowedHosts\[0\] is not a host name/);
  });

  test("an invalid links.baseUrl is warned about and ignored at boot", async () => {
    const t = bootTestServer({
      prepare: ({ hangarRoot }) =>
        writeFileSync(
          join(hangarRoot, SETTINGS_FILENAME),
          JSON.stringify({ links: { baseUrl: "http://home.example.test" } }),
        ),
    });
    try {
      expect(t.warnings.some((w) => w.includes("links.baseUrl"))).toBe(true);
      // Ignored: its host is not one Home answers to.
      const res = await t.fetchRaw("/healthz-not", { headers: { host: "home.example.test" } });
      expect(res.status).toBe(421);
    } finally {
      await t.stop();
    }
  });
});
