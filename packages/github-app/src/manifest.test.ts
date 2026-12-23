import { describe, expect, test } from "bun:test";
import { GITHUB_PERMISSION_KEYS } from "@crewhaus/control-contract";
import { PRESETS, apiBaseOf, buildManifest, formTarget, presetPermissions } from "./manifest";

const CON = "con_01hzx3k8m2v7q9w4r6t1y5z0ab";

describe("the manifest", () => {
  test("the presets ask for exactly these permissions, and nothing else", () => {
    expect(PRESETS.read).toEqual({
      metadata: "read",
      contents: "read",
      issues: "read",
      pull_requests: "read",
      checks: "read",
      actions: "read",
    });
    expect(PRESETS.propose).toEqual({ ...PRESETS.read, contents: "write", pull_requests: "write" });
    expect(presetPermissions("read", true)).toEqual({ ...PRESETS.read, issues: "write" });
    for (const preset of [PRESETS.read, PRESETS.propose, presetPermissions("propose", true)]) {
      for (const key of Object.keys(preset)) {
        expect(GITHUB_PERMISSION_KEYS as readonly string[]).toContain(key);
      }
      expect(Object.keys(preset)).not.toContain("administration");
      expect(Object.keys(preset)).not.toContain("workflows");
      expect(Object.keys(preset)).not.toContain("secrets");
    }
  });

  test("a private app, its callbacks under Home's own address, and no hook without a public one", () => {
    const m = buildManifest({
      name: "CrewHaus for acme",
      access: "read",
      issuesWrite: false,
      homeOrigin: "http://localhost:7777",
      con: CON,
    });
    expect(m.public).toBe(false);
    expect(m.redirect_url).toBe("http://localhost:7777/oauth/github/manifest");
    expect(m.setup_url).toBe("http://localhost:7777/oauth/github/setup");
    expect(m.callback_urls).toEqual(["http://localhost:7777/oauth/github/user"]);
    expect(m.hook_attributes).toBeUndefined();
    expect(m.default_events).toBeUndefined();
    const pub = buildManifest({
      name: "CrewHaus for acme",
      access: "propose",
      issuesWrite: false,
      homeOrigin: "http://localhost:7777",
      publicUrl: "https://home.example.com",
      con: CON,
    });
    expect(pub.hook_attributes).toEqual({
      url: `https://home.example.com/hooks/github/${CON}`,
      active: true,
    });
    expect(pub.default_events).toContain("issues");
  });

  test("an organization's form and an Enterprise Server's API", () => {
    expect(formTarget({ host: "github.com" })).toBe("https://github.com/settings/apps/new");
    expect(formTarget({ org: "acme", host: "github.com" })).toBe(
      "https://github.com/organizations/acme/settings/apps/new",
    );
    expect(formTarget({ org: "acme", host: "ghe.example.com" })).toBe(
      "https://ghe.example.com/organizations/acme/settings/apps/new",
    );
    expect(apiBaseOf("github.com")).toBe("https://api.github.com");
    expect(apiBaseOf("ghe.example.com")).toBe("https://ghe.example.com/api/v3");
  });
});
