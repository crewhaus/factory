import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginMetadata } from "@crewhaus/module-marketplace-client";
import type { PluginManifest } from "@crewhaus/plugin-sdk";
import { SIGNED_TEMPLATE, templateRegistry } from "./__fixtures__/template-registry";
import {
  MarketplaceCliError,
  type PublishDraftLike,
  buildPublishPrPlan,
  compareSemverCore,
  computeOutdated,
  createHttpModuleRegistrySource,
  createLocalModuleRegistrySource,
  formatOutdated,
  formatPluginList,
  installedVersions,
  resolveRegistryRef,
  signedTemplates,
  toMetadata,
} from "./marketplace-cli";

/** A minimal valid plugin manifest for tests. */
function manifest(
  name: string,
  version: string,
  extra: Record<string, unknown> = {},
): PluginManifest {
  return { name, version, ...extra } as unknown as PluginManifest;
}

describe("resolveRegistryRef", () => {
  test("http url → http source", () => {
    expect(resolveRegistryRef("https://example.com/registry/", "plugin")).toEqual({
      kind: "http",
      baseUrl: "https://example.com/registry",
    });
  });

  test("file: prefix + relative path → local abs dir", () => {
    const r = resolveRegistryRef("file:./reg", "plugin");
    expect(r.kind).toBe("local");
    if (r.kind === "local") expect(r.dir.endsWith("/reg")).toBe(true);
  });

  test("undefined → throws with guidance", () => {
    expect(() => resolveRegistryRef(undefined, "template")).toThrow(MarketplaceCliError);
    expect(() => resolveRegistryRef(undefined, "template")).toThrow(/CREWHAUS_TEMPLATE_REGISTRY/);
  });
});

describe("compareSemverCore", () => {
  test("orders by major.minor.patch", () => {
    expect(compareSemverCore("1.2.3", "1.2.4")).toBeLessThan(0);
    expect(compareSemverCore("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareSemverCore("1.0.0", "1.0.0")).toBe(0);
  });
  test("ignores pre-release suffix", () => {
    expect(compareSemverCore("1.0.0-rc1", "1.0.0")).toBe(0);
  });
});

describe("computeOutdated", () => {
  const remote: PluginMetadata[] = [
    { name: "a", version: "2.0.0" },
    { name: "a", version: "1.5.0" }, // older duplicate — latest wins
    { name: "b", version: "1.0.0" },
  ];
  test("flags outdated, current, and unknown", () => {
    const rows = computeOutdated(
      [
        { name: "a", version: "1.0.0" }, // outdated (2.0.0 available)
        { name: "b", version: "1.0.0" }, // current
        { name: "c", version: "0.1.0" }, // unknown (not in remote)
      ],
      remote,
    );
    expect(rows.find((r) => r.name === "a")?.status).toBe("outdated");
    expect(rows.find((r) => r.name === "a")?.latest).toBe("2.0.0");
    expect(rows.find((r) => r.name === "b")?.status).toBe("current");
    expect(rows.find((r) => r.name === "c")?.status).toBe("unknown");
  });

  test("formatOutdated summarizes update count", () => {
    const rows = computeOutdated([{ name: "a", version: "1.0.0" }], remote);
    const out = formatOutdated(rows).join("\n");
    expect(out).toContain("1 update(s) available");
    expect(out).toContain("⤴ a: 1.0.0 → 2.0.0");
  });
});

describe("installedVersions", () => {
  test("uses pinnedVersion when present, else manifest version", () => {
    const entries = [
      {
        manifest: manifest("a", "1.0.0"),
        sourcePath: "/x",
        installedAt: "t",
        pinnedVersion: "1.2.0",
      },
      { manifest: manifest("b", "2.0.0"), sourcePath: "/y", installedAt: "t" },
    ];
    expect(installedVersions(entries)).toEqual([
      { name: "a", version: "1.2.0" },
      { name: "b", version: "2.0.0" },
    ]);
  });
});

describe("createLocalModuleRegistrySource", () => {
  test("lists + fetches manifests from an in-memory dir", async () => {
    const files: Record<string, string> = {
      "a.json": JSON.stringify(manifest("a", "1.0.0", { description: "the a plugin" })),
      "b.json": JSON.stringify(manifest("b", "2.0.0")),
      "notes.txt": "ignored",
      "a@0.9.0.json": JSON.stringify(manifest("a", "0.9.0")), // versioned — excluded from list
    };
    const src = createLocalModuleRegistrySource({
      dir: "/reg",
      readdirImpl: () => Object.keys(files),
      readFileImpl: (p) => {
        const key = p.replace("/reg/", "");
        const v = files[key];
        if (v === undefined) throw new Error("no file");
        return v;
      },
      existsImpl: (p) => p === "/reg" || Object.keys(files).some((k) => p.endsWith(k)),
    });
    const list = await src.listPlugins();
    expect(list.map((p) => p.name)).toEqual(["a", "b"]);
    expect(list[0]?.description).toBe("the a plugin");
    const m = await src.getManifest("a");
    expect(m.version).toBe("1.0.0");
  });

  test("getManifest throws for a missing plugin", async () => {
    const src = createLocalModuleRegistrySource({
      dir: "/reg",
      readdirImpl: () => [],
      readFileImpl: () => "{}",
      existsImpl: (p) => p === "/reg",
    });
    await expect(src.getManifest("nope")).rejects.toThrow(MarketplaceCliError);
  });
});

describe("createHttpModuleRegistrySource", () => {
  test("lists via the injected fetch", async () => {
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      if (u === "https://reg.example") {
        return new Response(JSON.stringify({ plugins: [{ name: "a", version: "1.0.0" }] }), {
          status: 200,
        });
      }
      if (u === "https://reg.example/a.json") {
        return new Response(JSON.stringify(manifest("a", "1.0.0")), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const src = createHttpModuleRegistrySource({
      id: "test",
      baseUrl: "https://reg.example/",
      fetchImpl,
    });
    const list = await src.listPlugins();
    expect(list[0]?.name).toBe("a");
    const m = await src.getManifest("a");
    expect(m.version).toBe("1.0.0");
  });

  test("surfaces a non-ok list status", async () => {
    const fetchImpl = (async () =>
      new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const src = createHttpModuleRegistrySource({ id: "t", baseUrl: "https://x", fetchImpl });
    await expect(src.listPlugins()).rejects.toThrow(MarketplaceCliError);
  });
});

describe("toMetadata", () => {
  test("projects a manifest to search metadata", () => {
    const meta = toMetadata(
      manifest("a", "1.0.0", { description: "d", author: "me", secret: "x" }),
    );
    expect(meta).toEqual({ name: "a", version: "1.0.0", description: "d", author: "me" });
  });
});

describe("formatPluginList", () => {
  test("renders name@version with optional author/description", () => {
    const out = formatPluginList([
      { name: "a", version: "1.0.0", author: "me", description: "d" },
    ]).join("\n");
    expect(out).toContain("a@1.0.0 — me");
    expect(out).toContain("    d");
  });
  test("empty registry note", () => {
    expect(formatPluginList([]).join("\n")).toContain("no plugins");
  });
});

describe("buildPublishPrPlan", () => {
  test("assembles a publish/ branch + manifest file", () => {
    const draft: PublishDraftLike = {
      prTitle: "plugin: publish a@1.0.0",
      prBody: "body",
      manifestRelPath: "plugins/a.json",
      manifestContents: "{}",
      name: "a",
      version: "1.0.0",
    };
    const plan = buildPublishPrPlan(draft, new Date("2026-07-02T12:00:00Z"));
    expect(plan.branch).toBe("publish/a-1.0.0-2026-07-02T12-00-00");
    expect(plan.files["plugins/a.json"]).toBe("{}");
    expect(plan.commitMessage).toContain("a");
  });
});

describe("signedTemplates", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "signed-templates-")));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const made = templateRegistry(base);
  // No publisher key of the person running the tests is read.
  const homeDir = base;
  const ADDRESS = "https://templates.example.com/registry";
  const OFFERED = { templates: [SIGNED_TEMPLATE], reason: null };
  const NO_KEY =
    "None can be checked here: no publisher's key could be read. Check CREWHAUS_PLUGIN_TRUST_ANCHORS.";
  const UNREAD = "The registry could not be read. Try again in a moment.";
  const overHttp = { ...made.env, CREWHAUS_TEMPLATE_REGISTRY: ADDRESS };

  /** The folder registry over HTTP, with a listing that claims another version. */
  const counted = (listing: () => unknown) => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      if (url === ADDRESS) return Response.json({ templates: listing() });
      const path = join(made.dir, url.slice(ADDRESS.length + 1));
      return existsSync(path)
        ? new Response(readFileSync(path))
        : new Response("no", { status: 404 });
    }) as unknown as typeof fetch;
    return { asked, fetchImpl };
  };
  const listing = () =>
    ["missing", "greeter", "greeter", "unsigned", "elsewhere", "graders", "renamed", "../up"].map(
      (name) => ({ name, version: "9.9.9", description: "As listed", kind: "spec-template" }),
    );

  test("answers only what a trusted publisher signed, under that name, in the manifest's words", async () => {
    expect(await signedTemplates(made.env, { homeDir })()).toEqual(OFFERED);
    const { asked, fetchImpl } = counted(listing);
    expect(await signedTemplates(overHttp, { homeDir, fetchImpl })()).toEqual(OFFERED);
    expect(asked.some((url) => url.includes("up.json"))).toBe(false);
    expect(asked.filter((url) => url.endsWith("/greeter.json"))).toHaveLength(1);
  });

  test("asks nothing with no registry named or no key, and never makes a folder", async () => {
    const { asked, fetchImpl } = counted(listing);
    for (const [env, reason] of [
      [{ CREWHAUS_PLUGIN_TRUST_ANCHORS: made.pem }, null],
      [{ ...overHttp, CREWHAUS_TEMPLATE_REGISTRY: "" }, null],
      [{ CREWHAUS_TEMPLATE_REGISTRY: ADDRESS }, NO_KEY],
      [{ ...overHttp, CREWHAUS_PLUGIN_TRUST_ANCHORS: join(base, "no-such.pem") }, NO_KEY],
    ] as const) {
      const got = await signedTemplates(env, { homeDir, fetchImpl })();
      expect(got).toEqual({ templates: [], reason });
    }
    expect(asked).toEqual([]);
    const gone = join(base, "not-there");
    const env = { ...made.env, CREWHAUS_TEMPLATE_REGISTRY: gone };
    expect(await signedTemplates(env, { homeDir })()).toEqual({ templates: [], reason: UNREAD });
    expect(existsSync(gone)).toBe(false);
  });

  test("a registry with nothing a trusted publisher signed says so, and is not asked again", async () => {
    const { asked, fetchImpl } = counted(() => [{ name: "unsigned" }]);
    const read = signedTemplates(overHttp, { homeDir, fetchImpl, now: () => 0 });
    const said = { templates: [], reason: "It has none signed by a publisher you trust." };
    expect([await read(), await read()]).toEqual([said, said]);
    expect(asked).toHaveLength(2);
  });

  test("a read that failed is kept for half a minute; the next one asks, and offers what is there", async () => {
    const { fetchImpl } = counted(listing);
    let [down, now, refused] = [true, 0, 0];
    const read = signedTemplates(overHttp, {
      homeDir,
      now: () => now,
      fetchImpl: ((input: string) => {
        if (!down) return fetchImpl(input);
        refused += 1;
        return Promise.reject(new Error("down"));
      }) as unknown as typeof fetch,
    });
    const none = { templates: [], reason: UNREAD };
    expect(await read()).toEqual(none);
    const asked = refused;
    down = false;
    now = 30_000 - 1;
    expect([await read(), refused]).toEqual([none, asked]);
    now += 1;
    expect(await read()).toEqual(OFFERED);
  });

  test("keeps an answer for ten minutes, and asks for at most fifty names", async () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ name: `t${i}`, kind: "spec-template" }));
    const { asked, fetchImpl } = counted(() => many);
    let now = 0;
    const read = signedTemplates(overHttp, { homeDir, fetchImpl, now: () => now });
    await read();
    expect(asked).toHaveLength(51);
    now = 10 * 60_000 - 1;
    await read();
    expect(asked).toHaveLength(51);
    now += 1;
    await read();
    expect(asked).toHaveLength(102);
  });

  test("offers nothing from a registry that fails, or that never answers", async () => {
    for (const fetchImpl of [
      async () => new Response("down", { status: 503 }),
      async () => new Response("not json"),
      async () => Response.json({ templates: "not a list" }),
      () => new Promise<Response>(() => {}),
    ]) {
      const read = signedTemplates(overHttp, {
        homeDir,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        waitMs: 20,
      });
      expect(await read()).toEqual({ templates: [], reason: UNREAD });
    }
  });

  test("what was checked before the time ran out is still offered", async () => {
    const { fetchImpl } = counted(() => [{ name: "slow" }, { name: "greeter" }]);
    const read = signedTemplates(overHttp, {
      homeDir,
      waitMs: 500,
      fetchImpl: ((input: string) =>
        input.endsWith("/slow.json")
          ? new Promise<Response>(() => {})
          : fetchImpl(input)) as unknown as typeof fetch,
    });
    expect(await read()).toEqual(OFFERED);
  });
});
