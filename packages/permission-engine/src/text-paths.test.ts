/**
 * What a tool that declares no paths carries, compared by every place it names: the
 * runtime-state floor and the store-file check for a call that is not read-only, and the
 * credential check for every call.
 */
import { describe, expect, test } from "bun:test";
import {
  type EvaluateOptions,
  type InputText,
  MAX_INPUT_DEPTH,
  MAX_INPUT_ENTRIES,
  type RuleSet,
  emptyRuleSet,
  evaluateWithReason,
  inputTexts,
  textPlaces,
} from "./index";

const WS = "/srv/ws";
const allowAll: RuleSet = {
  ...emptyRuleSet,
  flag: [{ type: "alwaysAllow", pattern: "*", source: "flag" }],
};

/** The three checks, each keeping the file or directory at `kept`. */
const CHECKS = [
  {
    name: "runtime state",
    readOnly: false,
    keeping: (...kept: string[]): EvaluateOptions => ({ protectedRoots: kept }),
    says: ["names a path where", "no rule can allow that"],
  },
  {
    name: "store file",
    readOnly: false,
    keeping: (...kept: string[]): EvaluateOptions => ({ protectedFiles: kept }),
    says: ["names a file a store keeps for itself", "no rule can allow that"],
  },
  {
    name: "credential",
    readOnly: true,
    keeping: (...kept: string[]): EvaluateOptions => ({ credentialRoots: kept }),
    says: ["names a credential file", "no rule can allow that"],
  },
] as const;

/** A call of a tool that declares no paths, under a rule that allows it. */
const decide = (input: unknown, readOnly: boolean, opts: EvaluateOptions) =>
  evaluateWithReason(
    { toolName: "SomeTool", input, readOnly, destructive: false },
    "auto",
    allowAll,
    opts,
  );

const denied = (
  input: unknown,
  { name, readOnly, says }: (typeof CHECKS)[number],
  opts: EvaluateOptions,
) => {
  const { decision, reason } = decide(input, readOnly, opts);
  const shown = JSON.stringify(input).slice(0, 80);
  expect({ name, shown, decision }).toEqual({ name, shown, decision: "deny" });
  for (const said of says) expect({ shown, reason }).toEqual({ shown, reason: matching(said) });
  return reason as string;
};
const matching = (said: string) => expect.stringContaining(said);

/**
 * A `textLanding` over a table of links, each the directory or file it leads to: a text is
 * walked from the workspace, a link followed before the `..` after it, and answered by its
 * place with its last name followed and not. It notes each text it is given.
 */
function landingBy(links: Record<string, string>, asked: string[] = []) {
  const walk = (text: string, follow: boolean): string => {
    let names = text.split("/");
    let at = text.startsWith("/") ? "" : WS;
    for (let i = 0; i < names.length; i++) {
      const name = names[i] as string;
      if (name === "" || name === ".") continue;
      if (name === "..") at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
      else at = `${at}/${name}`;
      const to = links[at];
      if (to === undefined || (i === names.length - 1 && !follow)) continue;
      names = [...to.split("/"), ...names.slice(i + 1)];
      at = "";
      i = -1;
    }
    return at === "" ? "/" : at;
  };
  return (text: string): ReadonlyArray<string> => {
    asked.push(text);
    return [...new Set([walk(text, false), walk(text, true)])];
  };
}

/** `value` held `depth` deep, by objects and lists in turn. */
function nested(value: unknown, depth: number): unknown {
  let held = value;
  for (let i = 0; i < depth; i++) held = i % 2 === 0 ? { v: held } : [held];
  return held;
}

describe("a text is compared where it lands, every link along it followed", () => {
  const links = {
    "/srv/ws/up": "/srv",
    "/srv/ws/lnk": "/srv/inner",
    "/srv/ws/up.d": "/srv/inner",
    "/srv/ws/notes": "/srv/ws/AGENTS.md",
    "/srv/ws/env": "/srv/ws/.env",
    "/srv/ws/g": "/srv/ws/.git",
    "/srv/ws/theirs": "/srv/other/.git",
    "/srv/ws/state": "/srv/ws/.crewhaus/run",
    "/srv/hangar/out": "/home/me/elsewhere",
  };
  const at = { workspaceRoots: [WS], textLanding: landingBy(links) };

  test("outside the workspace it meets each check's roots, by its absolute path", () => {
    for (const check of CHECKS) {
      for (const text of ["up/kept/x", "lnk/../kept/x", "up/kept", "src/../up/./kept//x/"]) {
        denied({ path: text }, check, { ...at, ...check.keeping("/srv/kept") });
        // Read as written alone, the rules decide.
        const { textLanding: _, ...unlinked } = at;
        expect(
          decide({ path: text }, check.readOnly, { ...unlinked, ...check.keeping("/srv/kept") })
            .decision,
        ).toBe("allow");
      }
      // A neighbour, and a link that leads to the directory above a root, name none.
      for (const text of ["up/other/x", "up", "lnk/x"]) {
        expect({
          text,
          decision: decide(text, check.readOnly, { ...at, ...check.keeping("/srv/kept") }).decision,
        }).toEqual({ text, decision: "allow" });
      }
    }
  });

  test("a link that lies in a root is named by the root, wherever it leads", () => {
    for (const check of CHECKS) {
      denied("up/hangar/out", check, { ...at, ...check.keeping("/srv/hangar") });
      denied("up/hangar/out", check, { ...at, ...check.keeping("/home/me/elsewhere") });
    }
  });

  test("the landing is asked for by the text as it is written", () => {
    const asked: string[] = [];
    const textLanding = landingBy(links, asked);
    for (const check of CHECKS) {
      asked.length = 0;
      denied({ path: "lnk/../harness.env" }, check, {
        workspaceRoots: [WS],
        textLanding,
        ...check.keeping("/srv/harness.env"),
      });
      expect(asked).toContain("lnk/../harness.env");
    }
  });

  test("a file name the credential check knows is one where the text lands too", () => {
    const [, , credential] = CHECKS;
    denied("env", credential, { ...at, credentialRoots: [] });
    const away = { workspaceRoots: [WS], textLanding: landingBy({ "/srv/ws/k": "/srv/o/.npmrc" }) };
    denied("k", credential, { ...away, credentialRoots: [] });
  });

  test("inside the workspace it meets the roots by its workspace-relative path alone", () => {
    const [floor, store] = CHECKS;
    denied("notes", floor, { ...at, protectedRoots: ["AGENTS.md", "/srv/ws/AGENTS.md"] });
    denied("state/x", floor, { ...at, protectedRoots: [".crewhaus/run"] });
    denied("up/ws/state/x", store, { ...at, protectedFiles: [".crewhaus/run"] });
    const git = decide("g/config", false, { ...at, protectedRoots: [".crewhaus/run"] });
    expect(git.decision).toBe("deny");
    expect(git.reason).toContain("inside a repository's git directory");
    // The directory itself and a sentence name no file in it, and one outside the workspace is
    // another repository's.
    for (const text of ["g", "see g/config for it", "theirs/config"]) {
      expect(decide(text, false, { ...at, protectedRoots: [".crewhaus/run"] }).decision).toBe(
        "allow",
      );
    }
    // The workspace may lie inside a root of its own: what it holds is no part of that one.
    for (const text of [".", "notes/..", "src/x.ts", "notes", "up/ws/src/x.ts", "up/ws"]) {
      const around = { ...at, protectedRoots: ["/srv"] };
      expect({ text, decision: decide(text, false, around).decision }).toEqual({
        text,
        decision: "allow",
      });
    }
    denied("up/x", floor, { ...at, protectedRoots: ["/srv"] });
  });

  test("a directory beside the workspace that is it but for its letters keeps its absolute path", () => {
    const [floor] = CHECKS;
    const beside = {
      workspaceRoots: [WS],
      textLanding: landingBy({ "/srv/ws/lnk": "/srv/WS/hangar" }),
    };
    denied("lnk/x", floor, { ...beside, protectedRoots: ["/srv/WS/hangar"] });
    denied("lnk/x", floor, { ...beside, protectedRoots: ["hangar"] });
  });

  test("ordinary names stay the names they are", () => {
    const roots = ["dist", "/srv/ws/dist", "/srv/hangar"];
    const kept = [".env", "/srv/ws/.env", "/srv/harness.env"];
    for (const text of ["dist/app.js", "src/x.ts", "../notes.txt", "build", "package.json"]) {
      expect({
        text,
        floor: decide(text, false, { ...at, protectedRoots: roots }).decision,
        credential: decide(text, true, { ...at, credentialRoots: kept }).decision,
      }).toEqual({ text, floor: "allow", credential: "allow" });
    }
  });

  test("where it lands cannot be told: it counts as naming every root there is", () => {
    const untold = { workspaceRoots: [WS], textLanding: () => undefined };
    for (const check of CHECKS) {
      const { decision, reason } = decide("a/b", check.readOnly, {
        ...untold,
        ...check.keeping("/srv/kept"),
      });
      expect(decision).toBe("deny");
      expect(reason).toContain("where a path in the call leads cannot be told");
      expect(reason).toContain("no rule can allow that");
      expect(reason).toEndWith("or a shorter one, or send the input in smaller parts");
      // A root the call names is the reason where there is one, and with no root the rules decide.
      const named = denied({ a: "a/b", b: "/srv/kept" }, check, {
        ...untold,
        ...check.keeping("/srv/kept"),
      });
      expect(named).not.toContain("cannot be told");
      expect(decide("a/b", check.readOnly, untold).decision).toBe("allow");
    }
  });

  test("nothing opens it: it is read as written alone", () => {
    const nothing = { workspaceRoots: [WS], textLanding: () => [] };
    for (const check of CHECKS) {
      denied("a/b", check, { ...nothing, ...check.keeping("a") });
      expect(
        decide("up/kept", check.readOnly, { ...nothing, ...check.keeping("/srv/kept") }).decision,
      ).toBe("allow");
    }
  });

  test("the file a landing names is the file it is compared by, whatever its name holds", () => {
    // On POSIX a name may hold a `\\`: this is one file, in the directory the check keeps.
    const name = "a\\..\\..\\b";
    const near = { workspaceRoots: [WS], textLanding: landingBy({ "/srv/ws/up": "/srv" }) };
    for (const check of CHECKS) {
      const away = { ...near, ...check.keeping("/srv/kept") };
      for (const text of [`up/kept/${name}`, `/srv/kept/${name}`, `up/kept/new/${name}/x`]) {
        denied(text, check, away);
      }
      const inside = { ...near, ...check.keeping(".crewhaus/run") };
      denied(`up/ws/.crewhaus/run/${name}`, check, inside);
      denied(`./.crewhaus/run/${name}`, check, inside);
      // A kept path, and a workspace, with such a name of its own.
      denied("up/ke\\pt/x", check, { ...near, ...check.keeping("/srv/ke\\pt") });
      const odd = { workspaceRoots: ["/srv/w\\s"], textLanding: () => ["/srv/w\\s/run/x"] };
      denied("l", check, { ...odd, ...check.keeping("run") });
      expect(decide("l", check.readOnly, { ...odd, ...check.keeping("/srv/w\\s") }).decision).toBe(
        "allow",
      );
    }
    // A Windows place has no such names, and its drive is one in either case.
    const drive = {
      workspaceRoots: ["C:/srv/ws"],
      textLanding: (text: string) => [
        { l: "c:/Srv/Kept/x", t: "D:/theirs/.git/config" }[text] ?? "C:/srv/ws/dist/x",
      ],
    };
    for (const check of CHECKS) {
      denied("l", check, { ...drive, ...check.keeping("C:/srv/kept") });
      expect(
        decide("m", check.readOnly, { ...drive, ...check.keeping("C:/srv/ws/dist") }).decision,
      ).toBe("allow");
      // One on another drive is outside the workspace.
      expect(decide("t", check.readOnly, { ...drive, ...check.keeping("C:/k") }).decision).toBe(
        "allow",
      );
    }
  });

  test("git's own directory is one wherever the workspace lies and whatever leads there", () => {
    const ws = "/srv/My Projects/app";
    const opts = {
      workspaceRoots: [ws],
      protectedRoots: [".crewhaus/run"],
      textLanding: (text: string) => {
        if (text.startsWith("my docs/")) return [`${ws}/.git/${text.slice(8)}`];
        if (text.startsWith("ok/")) return [`${ws}/My App/.git/${text.slice(3)}`];
        return [text.startsWith("/") ? text : `${ws}/${text}`];
      },
    };
    for (const text of [
      `${ws}/.git/hooks/pre-commit`,
      `${ws}/vendor/x/.git/config`,
      "my docs/hooks/pre-commit",
      "ok/hooks/pre-commit",
    ]) {
      const { decision, reason } = decide({ text }, false, opts);
      expect({ text, decision }).toEqual({ text, decision: "deny" });
      expect(reason).toContain("inside a repository's git directory");
    }
    for (const text of [
      "see .git/config for it",
      `see ${ws}/.git/config please`,
      `${ws}/.git/config is the file`,
      "https://example.com/r/.git/config",
      "**/.git/**",
      `${ws}/**/.git/**`,
      "/srv/My Projects/other/.git/config",
    ]) {
      expect({ text, decision: decide({ text }, false, opts).decision }).toEqual({
        text,
        decision: "allow",
      });
    }
  });

  test("a sentence and a parameter's name keep their decision", () => {
    const asked: string[] = [];
    const opts = { workspaceRoots: [WS], textLanding: landingBy(links, asked) };
    const sentence = "up/harness.env is where it lives";
    expect(
      decide(sentence, true, { ...opts, credentialRoots: ["/srv/harness.env"] }).decision,
    ).toBe("allow");
    expect(asked).toEqual([]);
    for (const check of CHECKS) {
      expect(
        decide({ up: "v" }, check.readOnly, { ...opts, ...check.keeping("/srv") }).decision,
      ).toBe("allow");
    }
    expect(new Set(asked)).toEqual(new Set(["v"]));
    // A parameter may be called what a file beside the workspace's own is called.
    for (const check of CHECKS) {
      const named = { ...opts, ...check.keeping("state", "agent", "env") };
      for (const call of [{ number: 3, state: "closed" }, { agent: "ada" }, { env: { A: "1" } }]) {
        expect(decide(call, check.readOnly, named).decision).toBe("allow");
      }
      denied({ files: { state: "v" } }, check, named);
      denied({ state: "state" }, check, named);
      denied({ "AGENTS.md": "v" }, check, { ...opts, ...check.keeping("AGENTS.md") });
    }
    // With a separator in it, a key is a path as a value is.
    for (const check of CHECKS) {
      denied({ "up/kept": "v" }, check, { ...opts, ...check.keeping("/srv/kept") });
    }
  });

  test("a key of an object further in is a path as a value is, a link of that name included", () => {
    const opts = { workspaceRoots: [WS], textLanding: landingBy(links) };
    for (const check of CHECKS) {
      const kept = { ...opts, ...check.keeping("/srv/inner") };
      denied({ files: { lnk: "v" } }, check, kept);
      denied({ a: [{ lnk: "v" }] }, check, kept);
      // The same name in both places is read as the one further in, or as the value.
      denied({ lnk: "v", files: { lnk: "v" } }, check, kept);
      denied({ files: { lnk: "v" }, lnk: "v" }, check, kept);
      denied({ lnk: "lnk" }, check, kept);
      expect(decide({ lnk: "v" }, check.readOnly, kept).decision).toBe("allow");
      // Nor is a parameter's name with a `.` in it followed at the top, and it is further in.
      expect(decide({ "up.d": "v" }, check.readOnly, kept).decision).toBe("allow");
      denied({ files: { "up.d": "v" } }, check, kept);
    }
  });

  test("a string met again is asked for once, whichever checks read it", () => {
    const asked: string[] = [];
    const list = Array.from({ length: 20_000 }, () => "up/notes.txt");
    const opts = {
      workspaceRoots: [WS],
      textLanding: landingBy(links, asked),
      protectedRoots: ["/srv/hangar"],
      protectedFiles: ["/srv/focus.md"],
      credentialRoots: ["/srv/harness.env"],
    };
    expect(decide({ list }, false, opts).decision).toBe("allow");
    expect(asked).toEqual(["up/notes.txt"]);
  });
});

test("a name with a backslash in it is one name in a text, with nothing looked up", () => {
  for (const check of CHECKS) {
    const opts = { workspaceRoots: [WS], ...check.keeping("keys", "/srv/hangar") };
    for (const text of ["keys/x\\..\\..\\y", "../hangar/x\\..\\..\\y"]) denied(text, check, opts);
    for (const text of ["src/x\\y", "../other/x\\..\\y"]) {
      const { decision } = decide(text, check.readOnly, opts);
      expect({ text, decision }).toEqual({ text, decision: "allow" });
    }
  }
});

describe("a text from the home directory", () => {
  const home = { workspaceRoots: [WS], homeRoots: ["/home/me"] };
  const [floor, store, credential] = CHECKS;

  test("`~/` is read joined to each spelling of it", () => {
    const roots = ["/home/me/.crewhaus/settings.json", "/home/me/.crewhaus/hangar"];
    for (const text of [
      "~/.crewhaus/settings.json",
      "~/.crewhaus/hangar/x",
      "~/a/../.crewhaus/hangar",
    ]) {
      denied(text, floor, { ...home, protectedRoots: roots });
      denied(text, store, { ...home, protectedFiles: roots });
    }
    const kept = { credentialRoots: ["/home/me/secrets.env"] };
    denied("~/secrets.env", credential, { ...home, ...kept });
    denied("~\\secrets.env", credential, { ...home, ...kept });
    denied("~/secrets.env", credential, { ...kept, homeRoots: ["/var/me", "", "me", "/home/me"] });
    denied("~", floor, { ...home, protectedRoots: ["/home/me"] });
  });

  test("a `..` after it leads out of the home directory", () => {
    denied("~/../me/secrets.env", credential, {
      ...home,
      credentialRoots: ["/home/me/secrets.env"],
    });
    denied("~/../you/x", floor, { ...home, protectedRoots: ["/home/you"] });
  });

  test("any name after the `~` may be the user's own: what follows is read from the home directory", () => {
    const asked: string[] = [];
    const opts = {
      workspaceRoots: [WS],
      homeRoots: ["/home/me", "/Users/Me2/"],
      textLanding: landingBy({ "/home/me/l": "/srv/hangar" }, asked),
    };
    for (const name of ["me", "ME", "me2", "ada", "Ada M. Lovelace", ""]) {
      for (const check of CHECKS) {
        const kept = { ...opts, ...check.keeping("/home/me/secrets.env", "/srv/hangar") };
        denied(`~${name}/secrets.env`, check, kept);
        denied(`~${name}\\secrets.env`, check, kept);
        denied(`~${name}/../me/secrets.env`, check, kept);
        denied({ [`~${name}/secrets.env`]: "v" }, check, kept);
        // Joined, and where it lands from there.
        const { textLanding: _, ...unlinked } = kept;
        denied(`~${name}/secrets.env`, check, unlinked);
        denied(`~${name}/l/x`, check, kept);
      }
      denied(`~${name}`, floor, { ...opts, protectedRoots: ["/home/me"] });
    }
    expect(asked).toContain("/home/me/l/x");
  });

  test("what follows a `~name` is read from each directory that may be meant", () => {
    const links = { "/home/me/l": "/srv/hangar/in", "/srv/ws/up": "/srv" };
    const opts = { ...home, textLanding: landingBy(links) };
    for (const [text, kept] of [
      // From the workspace, and from a directory above it, above the home directory, or the top.
      ["~app/secrets.env", "secrets.env"],
      ["~app/ws/../secrets.env", "/srv/secrets.env"],
      ["~all/me/secrets.env", "/home/me/secrets.env"],
      ["~daemon/home/me/secrets.env", "/home/me/secrets.env"],
      ["~daemon//home/me/secrets.env", "/home/me/secrets.env"],
      // Above a kept place outside the workspace, in the home directory or not.
      ["~svc/secrets.env", "/home/me/svc/secrets.env"],
      ["~svc/secrets.env", "/var/lib/svc/secrets.env"],
      ["~svc/lib/svc/secrets.env", "/var/lib/svc/secrets.env"],
      // A `..` leads out of a directory of any depth.
      ["~bob/../me/secrets.env", "/home/me/secrets.env"],
      ["~bob\\..\\me\\secrets.env", "/home/me/secrets.env"],
      ["~bob/a/../../me/secrets.env", "/home/me/secrets.env"],
      ["~bob/../../../../home/me/secrets.env", "/home/me/secrets.env"],
      ["~bob/../../me/secrets.env", "/home/me/secrets.env"],
      ["~bob/../ws/secrets.env", "secrets.env"],
      ["file:~bob/../me/secrets.env", "/home/me/secrets.env"],
    ] as const) {
      for (const check of CHECKS) {
        const { textLanding: _, ...unlinked } = { ...opts, ...check.keeping(kept) };
        denied({ text }, check, unlinked);
        denied({ files: { [text]: "v" } }, check, unlinked);
      }
    }
    // With no home directory named, no text is read from one.
    for (const text of ["~app/secrets.env", "~bob/../me/secrets.env"]) {
      for (const check of CHECKS) {
        const kept = check.keeping("/home/me/secrets.env", "secrets.env");
        const { decision } = decide(text, check.readOnly, { workspaceRoots: [WS], ...kept });
        expect({ text, decision }).toEqual({ text, decision: "allow" });
      }
    }
    // Where it lands: each link behind a `..` that leads out is followed before the next one.
    for (const [text, kept] of [
      ["~bob/l/x", "/srv/hangar"],
      ["~bob/l/../x", "/srv/hangar/x"],
      ["~bob/../me/l/../../secrets.env", "/srv/secrets.env"],
      ["~bob/b/../../me/l/../../../x/../srv/secrets.env", "/srv/secrets.env"],
      ["~bob/b/../../../me/l/x", "/srv/hangar"],
      ["~app/up/secrets.env", "/srv/secrets.env"],
    ] as const) {
      for (const check of CHECKS) denied(text, check, { ...opts, ...check.keeping(kept) });
    }
    // Behind each `..` that leads out, and not behind the last one alone.
    const far = {
      ...home,
      textLanding: landingBy({ "/home/me/l": "/opt/z/b/c/d", "/opt/z/k": "/srv/hangar" }),
    };
    for (const check of CHECKS) {
      denied("~bob/../me/l/../../../k/x", check, { ...far, ...check.keeping("/srv/hangar") });
    }
  });

  test("a directory whose own name starts with a `.` is nobody's home", () => {
    for (const check of CHECKS) {
      const opts = { ...home, textLanding: landingBy({}) };
      for (const [text, kept] of [
        ["~2/run", "/srv/other/.crewhaus/run"],
        ["~2/run/x", "/srv/other/.crewhaus/run"],
        ["~2/hangar", "/home/me/.crewhaus/hangar"],
      ] as const) {
        const { decision } = decide(text, check.readOnly, { ...opts, ...check.keeping(kept) });
        expect({ text, decision }).toEqual({ text, decision: "allow" });
      }
      // The directory above it may be one, and the workspace is read from whatever its name.
      const other = check.keeping("/srv/other/.crewhaus/run");
      denied("~2/.crewhaus/run", check, { ...opts, ...other });
      const ws = { ...opts, workspaceRoots: ["/srv/.ws"], ...check.keeping("run") };
      denied("~2/run", check, ws);
    }
  });

  test("homes may lie in one whose name starts with a `.`: a `..` that leads out may lead to it", () => {
    for (const check of CHECKS) {
      const opts = {
        workspaceRoots: [WS],
        homeRoots: ["/home/.users/alice"],
        ...check.keeping("/home/.users/alice/.ssh", "/srv/hangar"),
      };
      const followed = {
        ...opts,
        textLanding: landingBy({
          "/home/.users/l": "/srv/hangar/in",
        }),
      };
      const long = "a/../../".repeat(2 ** 10);
      for (const text of [
        "~bob/../alice/.ssh/id",
        "~bob/x/../../alice/.ssh/id",
        "~.users/alice/.ssh/id",
        `~bob/${long}alice/.ssh/id`,
      ]) {
        denied(text, check, opts);
        denied(text, check, followed);
      }
      // And where it lands from there.
      for (const text of ["~bob/../l/../x", "~bob/x/../../l", `~bob/${long}l/x`]) {
        denied(text, check, followed);
      }
      // Until a `..` has led out, nothing is read from there.
      for (const text of ["~bob/alice/.ssh/id", "~bob/l/x", "~bob/x/../l", "~bob/l/../../x"]) {
        const { decision } = decide(text, check.readOnly, followed);
        expect({ text, decision }).toEqual({ text, decision: "allow" });
      }
    }
  });

  test("a directory a check keeps is read from for a name it may have", () => {
    for (const check of CHECKS) {
      const at = { workspaceRoots: [WS], textLanding: landingBy({}) };
      const decided = (text: string, opts: EvaluateOptions) => {
        const { decision } = decide(text, check.readOnly, opts);
        expect({ text, decision }).toEqual({ text, decision: "allow" });
      };
      // A home directory in it, for a name an account may have.
      const inKept = { ...at, homeRoots: ["/srv/hangar/home/me"], ...check.keeping("/srv/hangar") };
      for (const text of ["~me/notes", "~svc/notes", "~/notes", "~", "~me", "~home/notes"]) {
        denied(text, check, inKept);
      }
      for (const text of ["~5 minutes left/x", "~5 minutes left", "~2/run", "~10%/x"]) {
        decided(text, inKept);
      }
      const spaced = { ...at, homeRoots: ["C:\\Users\\John Smith"] };
      denied("~john smith/x", check, { ...spaced, ...check.keeping("C:\\Users") });
      decided("~jane smith/x", { ...spaced, ...check.keeping("C:\\Users") });
      // The kept place itself, and one above another that lies in it, for its own last name.
      const beside = {
        ...at,
        homeRoots: ["/home/me"],
        ...check.keeping("/srv/hangar", "/srv/hangar/svc/keys"),
      };
      for (const text of ["~hangar/state.json", "~HANGAR", "~svc/state.json", "~keys/x"]) {
        denied(text, check, beside);
      }
      for (const text of ["~other/state.json", "~hangars/x", "~2/x"]) decided(text, beside);
    }
  });

  test("a home directory that is a kept place is read from for each name", () => {
    denied("~5 minutes left", floor, { ...home, protectedRoots: ["/home/me"] });
  });

  test("a `~name` keeps its decision where none of them holds what it spells", () => {
    const opts = {
      ...home,
      // The workspace may lie in a kept place: a text is no path into it for that.
      workspaceRoots: [WS, "/srv/state/w"],
      textLanding: landingBy({}),
    };
    const kept = [
      "/home/me/.crewhaus/settings.json",
      "/srv/state",
      "/srv/hangar",
      "/srv/ws/dist",
      "/srv/ws/build",
      "/srv/ws/.crewhaus/run",
      ".crewhaus/run",
      "dist",
      "build",
    ];
    for (const text of [
      "~bob/secrets.txt",
      "~secrets.env",
      "a/~/.crewhaus/settings.json",
      "~bob",
      "~bob/..",
      "~/../bob/x",
      "~5/build",
      "~2/run",
      "~x/dist/app.js",
      "~~done~~ see a/../b and ../../c for more",
      "~~~\nimport x from '../../lib/x'\n~~~",
      "~5/10 of them, from src/../lib to ../../docs",
      "~10 minutes/run; moved ./a/../b\nto ../../c/d",
      `~x/${"a/../b and ".repeat(300)}`,
    ]) {
      for (const check of CHECKS) {
        const { decision } = decide({ text }, check.readOnly, {
          ...opts,
          ...check.keeping(...kept),
        });
        expect({ text, check: check.name, decision }).toEqual({
          text,
          check: check.name,
          decision: "allow",
        });
      }
    }
  });

  test("a list of paths behind a `~` keeps its decision, in one line or in many", () => {
    const opts = {
      workspaceRoots: ["/home/me/code/ws"],
      homeRoots: ["/home/me"],
      textLanding: landingBy({}),
    };
    const kept = ["/home/me/.crewhaus/settings.json", "/srv/hangar", ".crewhaus/run"];
    for (const start of ["~10 files changed:", "~10 files changed in src/:", "~~~", "~~~ a/b"]) {
      for (const [times, between] of [
        [10, " "],
        [10, "\n"],
        [300, "\n"],
        [2_000, "\n"],
      ] as const) {
        const text = `${start}${between}${`../../../f.md${between}`.repeat(times)}`;
        for (const check of CHECKS) {
          const { decision } = decide({ text }, check.readOnly, {
            ...opts,
            ...check.keeping(...kept),
          });
          expect({ start, times, decision }).toEqual({ start, times, decision: "allow" });
        }
      }
    }
    // Slow by construction: each of a few hundred `..` is followed from each directory.
  }, 20_000);

  test("a `~name` is followed however often its `..` lead out", () => {
    const opts = { ...home, textLanding: landingBy({ "/home/me/l": "/srv/hangar/in" }) };
    for (const check of CHECKS) {
      for (const name of ["a", "a b"]) {
        for (const times of [3, 12, 40]) {
          const text = (last: string) => `~bob/${`${name}/../../`.repeat(times)}${last}`;
          denied(text("l/../x"), check, { ...opts, ...check.keeping("/srv/hangar") });
          const { decision } = decide(text("m/../x"), check.readOnly, {
            ...opts,
            ...check.keeping("/srv/hangar"),
          });
          expect({ name, times, decision }).toEqual({ name, times, decision: "allow" });
        }
      }
    }
    // Slow by construction: each part is read from every directory, for each of the checks.
  }, 20_000);

  test("a `~name` is followed however long it is, and whatever else the call holds", () => {
    const at = "/data/vol/a/b/c/d/e/f";
    const opts = {
      workspaceRoots: [`${at}/home/me/ws`],
      homeRoots: [`${at}/home/me`],
      textLanding: landingBy({ [`${at}/home/me/ws/l`]: `${at}/lib/hangar/sub` }),
    };
    const long = (last: string) => `~me/${"a/../".repeat(820)}ws/${last}/../state.json`;
    const climbs = `~x/${"a/../../".repeat(86)}`;
    const other = `${climbs}${"x".repeat(4_004 - climbs.length)}`;
    const longer = (last: string) =>
      `~me/${"a/../../".repeat(12)}${"a/../".repeat(8_000)}ws/${last}/../state.json`;
    for (const check of CHECKS) {
      const kept = { ...opts, ...check.keeping(`${at}/lib/hangar`) };
      for (const paths of [[long("l")], [other, long("l")], [longer("l")]]) {
        expect(denied({ paths }, check, kept)).not.toContain("cannot be told");
      }
      const paths = [other, long("m"), longer("m")];
      expect(decide({ paths }, check.readOnly, kept).decision).toBe("allow");
    }
    // Slow by construction: texts of thousands of names, each read from every directory.
  }, 20_000);

  test("a part of a `~name` text that leads where cannot be told: so does the text", () => {
    const textLanding = (path: string) => (path.includes("me/u/") ? undefined : []);
    for (const check of CHECKS) {
      const opts = { ...home, textLanding, ...check.keeping("/srv/hangar") };
      const { decision, reason } = decide("~bob/u/../../x", check.readOnly, opts);
      expect(decision).toBe("deny");
      expect(reason).toContain("where a path in the call leads cannot be told");
      expect(decide("~bob/v/../../x", check.readOnly, opts).decision).toBe("allow");
    }
  });

  test("a name with a backslash in it is one name behind a `~name` too", () => {
    const opts = {
      workspaceRoots: [WS],
      homeRoots: ["/home/.users/alice"],
      textLanding: landingBy({ "/srv/l": "/srv/hangar/in" }),
    };
    const { textLanding: _, ...unlinked } = opts;
    for (const check of CHECKS) {
      const kept = check.keeping("/home/.users/alice/.ssh", "/srv/hangar");
      for (const text of [
        "~bob/a\\b/../../alice/.ssh/id",
        "~bob/a\\b/../../hangar/x",
        "~bob/a\\b\\c/../../hangar/x",
        "~bob/../hangar/a\\..\\..\\b",
        // The name of an account may hold one, and so may what follows `~/`.
        "~CORP\\alice/.ssh/id",
        "~CORP\\bob/../hangar/x",
        "~/a\\b/../.ssh/id",
        "~/.ssh/a\\..\\..\\b",
      ]) {
        denied(text, check, { ...opts, ...kept });
        denied(text, check, { ...unlinked, ...kept });
      }
      // A link beside the directory the `~name` stands for, in one that only holds homes too.
      const hidden = {
        ...opts,
        textLanding: landingBy({ "/opt/.users/l": "/srv/hangar/in" }),
        ...check.keeping("/opt/.users/keys", "/srv/hangar"),
      };
      for (const text of ["~bob/a\\b/../../l/x", "~bob/a\\b\\c/../../l/../x"]) {
        denied(text, check, { ...opts, ...kept });
        denied(text, check, hidden);
      }
      for (const text of [
        "~bob/a\\b/../x",
        "~bob/a\\b\\c/../../other/x",
        "~CORP\\alice/notes",
        "~/a\\b/../notes",
      ]) {
        for (const at of [opts, unlinked]) {
          const { decision } = decide(text, check.readOnly, { ...at, ...kept });
          expect({ text, decision }).toEqual({ text, decision: "allow" });
        }
      }
    }
  });

  test("a workspace and a kept place may lie in a directory with a backslash in its name", () => {
    const ws = "/srv/w\\..\\s";
    for (const check of CHECKS) {
      const opts = {
        workspaceRoots: [ws],
        homeRoots: ["/home/me"],
        ...check.keeping("/srv/s/keys", "in"),
      };
      for (const at of [opts, { ...opts, textLanding: landingBy({}) }]) {
        // Beside the workspace, and in it.
        for (const text of [
          "~s/keys/x",
          "~bob/../s/keys/x",
          "~bob/in/x",
          "~bob/../w\\..\\s/in/x",
        ]) {
          denied(text, check, at);
        }
        for (const text of ["~s/notes", "~bob/key/x", "~bob/../w/in/x"]) {
          const { decision } = decide(text, check.readOnly, at);
          expect({ text, decision }).toEqual({ text, decision: "allow" });
        }
      }
      const beside = { workspaceRoots: [WS], homeRoots: ["/home/me"] };
      denied("~bob/keys/x", check, { ...beside, ...check.keeping("/srv/o\\..\\ws/keys") });
      const above = { workspaceRoots: ["/srv/o\\..\\hangar/ws"], homeRoots: ["/home/me"] };
      const kept = check.keeping("/srv/o\\..\\hangar/keys", "/srv/hangar");
      denied("~bob/keys/x", check, { ...above, ...kept });
    }
  });

  test("a `..` leads no further out than a Windows drive or a share", () => {
    for (const top of ["D:/", "//box/share"]) {
      // `l` leads to the top of it, where `k` leads to a kept place.
      const textLanding = (path: string): ReadonlyArray<string> => {
        const at = path.startsWith("/") ? path.indexOf("/l/") : -1;
        if (at < 0) return [path];
        return path.endsWith("/k/x") ? ["/srv/hangar/x"] : [top];
      };
      for (const check of CHECKS) {
        const opts = { ...home, textLanding, ...check.keeping("/srv/hangar") };
        denied("~bob/l/../../../k/x", check, opts);
      }
    }
  });

  test("an account's name holds no control character", () => {
    for (const check of CHECKS) {
      const opts = { ...home, textLanding: landingBy({}), ...check.keeping("/home/me/x") };
      for (const text of ["~bob\n/x", "~10 files:\n/x", "~bob\u0085/x", "~\t/x"]) {
        const { decision } = decide(text, check.readOnly, opts);
        expect({ text, decision }).toEqual({ text, decision: "allow" });
      }
      denied("~bob b/x", check, opts);
    }
  });

  test("what is looked up for the `~name` texts of a call has a bound", () => {
    const deep = `/home/${`${"d".repeat(200)}/`.repeat(12)}me`;
    let handed = 0;
    const links = landingBy({ "/home/me/l": "/srv/hangar" });
    const opts = {
      workspaceRoots: [WS],
      homeRoots: [deep, "/home/me"],
      textLanding: (text: string) => {
        if (!text.startsWith("~")) handed += text.length;
        return text.length > 100 ? [] : links(text);
      },
      protectedRoots: ["/srv/hangar"],
    };
    const decided = (input: unknown) => {
      handed = 0;
      const { decision, reason } = decide(input, false, opts);
      expect(handed).toBeLessThanOrEqual(2 ** 22);
      return { decision, untold: reason?.includes("cannot be told") ?? false };
    };
    const allowed = { decision: "allow", untold: false } as const;
    const untold = { decision: "deny", untold: true } as const;
    const message = (times: number, start = "~x ") =>
      `${start}${"word and/or word ".repeat(times)}/x`;
    // A message, one that leads out, and one of a single name or of many.
    expect(decided(message(2 ** 12))).toEqual(allowed);
    expect(handed).toBeGreaterThan(2 ** 19);
    expect(decided(message(2 ** 12, `~x/${"a/../../b c/".repeat(8)}`))).toEqual(allowed);
    expect(handed).toBeGreaterThan(2 ** 19);
    expect(decided(`~x/a b/${"a".repeat(2 ** 16)}`)).toEqual(allowed);
    expect(decided(`~x/${"a/".repeat(2 ** 15)}`)).toEqual(allowed);
    // What comes after it is still looked up.
    expect(decided([message(2 ** 12), "~bob/me/l/x"])).toEqual({ decision: "deny", untold: false });
    // One that takes more than is looked up for a call leads where cannot be told.
    expect(decided(message(2 ** 14))).toEqual(untold);
    // And so do many that take more between them.
    expect(decided(Array.from({ length: 400 }, (_, i) => message(2 ** 8, `~${i} `)))).toEqual(
      untold,
    );
    expect(decided(Array.from({ length: 400 }, (_, i) => `~${i}/x`))).toEqual(untold);
    // Slow by construction: texts of up to a quarter of a million characters.
  }, 20_000);

  test("a home directory on a Windows drive, and one on a share", () => {
    for (const [homeRoot, kept] of [
      ["C:\\Users\\me", "C:/Users/me/secrets.env"],
      ["//host/users/me", "//host/users/me/secrets.env"],
    ] as const) {
      const asked: string[] = [];
      const textLanding = (text: string) => {
        asked.push(text);
        return [];
      };
      const opts = { workspaceRoots: ["D:/ws"], homeRoots: [homeRoot], textLanding };
      for (const text of [
        "~ada\\secrets.env",
        "~bob\\..\\me\\secrets.env",
        "~all/me/secrets.env",
      ]) {
        for (const check of CHECKS) denied(text, check, { ...opts, ...check.keeping(kept) });
      }
      expect(asked).toContain("D:/ws/secrets.env");
      expect(asked).toContain("D:/secrets.env");
      expect(asked).toContain(kept);
      // No text is read from a computer it does not name.
      expect(asked.filter((text) => /^\/\/(?!host\/)/.test(text))).toEqual([]);
    }
  });

  test("without an absolute spelling of it no text is read from there", () => {
    for (const homeRoots of [undefined, [], ["me", " "]]) {
      const opts = { workspaceRoots: [WS], ...(homeRoots !== undefined ? { homeRoots } : {}) };
      expect(
        decide("~/.crewhaus/settings.json", false, {
          ...opts,
          protectedRoots: ["/home/me/.crewhaus/settings.json", "me", ".crewhaus/settings.json"],
        }).decision,
      ).toBe("allow");
    }
  });

  test("it is compared where it lands from there", () => {
    const asked: string[] = [];
    const textLanding = landingBy({ "/home/me/l": "/srv/hangar" }, asked);
    for (const check of CHECKS) {
      denied("~/l/x", check, { ...home, textLanding, ...check.keeping("/srv/hangar") });
      denied("~/l/../harness.env", check, {
        ...home,
        textLanding,
        ...check.keeping("/srv/harness.env"),
      });
    }
    expect(asked).toContain("/home/me/l/../harness.env");
  });
});

describe("the working directory a text is joined to", () => {
  const [floor, , credential] = CHECKS;

  test("is an absolute spelling of it, and no other", () => {
    for (const check of CHECKS) {
      denied("../harness.env", check, {
        ...check.keeping("/srv/harness.env"),
        workspaceRoots: ["ws", "/srv/ws"],
      });
    }
    // Joined to a relative one, this would be a path in the workspace.
    expect(
      decide("../.crewhaus/run/x", false, {
        protectedRoots: [".crewhaus/run"],
        workspaceRoots: ["ws"],
      }).decision,
    ).toBe("allow");
  });

  test("the directory above it is a place a text names", () => {
    denied("..", floor, { protectedRoots: ["/srv"], workspaceRoots: [WS] });
    expect(decide("..", false, { protectedRoots: ["/srv"] }).decision).toBe("allow");
  });

  test("a string that reads as text is joined to none", () => {
    const kept = { credentialRoots: ["/srv/harness.env"] };
    denied("../harness.env", credential, { ...kept, workspaceRoots: [WS] });
    for (const opts of [kept, { ...kept, workspaceRoots: [WS] }]) {
      expect(decide("../harness.env/ and more", true, opts).decision).toBe("allow");
    }
  });
});

describe("what of an input is read", () => {
  const [floor, , credential] = CHECKS;
  /** For the floor and the credential check: a kept path spelled absolute, and spelled relative. */
  const KEPT = [
    { check: floor, kept: "/srv/hangar", absolute: "/srv/hangar/x", relative: "../hangar/x" },
    {
      check: credential,
      kept: "/srv/harness.env",
      absolute: "/srv/harness.env",
      relative: "../harness.env",
    },
  ] as const;

  test("an object's keys, at every level", () => {
    for (const { check, kept, absolute, relative } of KEPT) {
      const opts = { workspaceRoots: [WS], ...check.keeping(kept) };
      for (const path of [absolute, relative]) {
        denied({ [path]: "v" }, check, opts);
        denied({ files: [{ a: { [path]: null } }] }, check, opts);
      }
    }
    // A position in a list is no name.
    expect(decide({ list: ["a", "b"] }, false, { protectedRoots: ["0", "1"] }).decision).toBe(
      "allow",
    );
  });

  test("a string however deep, up to the deepest that is read", () => {
    for (const { check, kept, absolute, relative } of KEPT) {
      const opts = { workspaceRoots: [WS], ...check.keeping(kept) };
      for (const depth of [0, 9, MAX_INPUT_DEPTH]) {
        for (const path of [absolute, relative]) denied(nested(path, depth), check, opts);
      }
    }
    // As a key one level up, it is as deep as the value beside it.
    denied(
      nested({ "/srv/hangar/x": 1 }, MAX_INPUT_DEPTH - 1),
      floor,
      floor.keeping("/srv/hangar"),
    );
  });

  test("the path a `file:` URL names", () => {
    for (const { check, kept, absolute, relative } of KEPT) {
      const opts = { workspaceRoots: [WS], ...check.keeping(kept) };
      const encoded = absolute.replace("n", "%6E").replace("/srv", "/s%72v");
      for (const url of [
        `file://${absolute}`,
        `file:${absolute}`,
        `file:${absolute.slice(1)}`,
        `  FILE://localhost${absolute}`,
        `fi\nle://${absolute}`,
        `file://host${absolute}?x=1#y`,
        `file:///srv/ws/${relative}`,
        `file:${relative}`,
        `file://${relative}`,
        `file: x/../${relative}`,
        `file://${encoded}`,
        `file:///srv/ws/%2e%2e${absolute.slice("/srv".length)}`,
        `file:///srv/ws/a?/../..${absolute.slice("/srv".length)}`,
      ]) {
        denied({ url }, check, opts);
        denied({ [url]: "v" }, check, opts);
      }
    }
    const spaced = { credentialRoots: ["/srv/my secrets.env"] };
    denied("file:///srv/my%20secrets.env", credential, spaced);
    denied("file:///C:/keys/a.env", credential, { credentialRoots: ["C:\\keys\\a.env"] });
    denied("file:///srv/%zz/../harness.env", credential, KEPT[1].check.keeping("/srv/harness.env"));
    denied("file:~/secrets.env", credential, {
      homeRoots: ["/home/me"],
      credentialRoots: ["/home/me/secrets.env"],
    });
  });

  test("the computer a `file:` URL names may be a directory's name", () => {
    for (const check of CHECKS) {
      const opts = { workspaceRoots: [WS], ...check.keeping("/srv/hangar") };
      for (const url of [
        "file://srv/hangar/x",
        "file:\\\\srv\\hangar\\x",
        "FILE://srv/hangar/x?y=1#z",
        "file://srv/h%61ngar",
      ]) {
        denied({ url }, check, opts);
      }
      for (const url of ["file://srv/other/x", "file://hangar/x"]) {
        expect({ url, decision: decide({ url }, check.readOnly, opts).decision }).toEqual({
          url,
          decision: "allow",
        });
      }
    }
    expect(inputTexts("file://srv/x").texts.map(({ text }) => text)).toContain("//srv/x");
  });

  test("a `file:` URL is compared where its path lands, the `..` in it after the link before it", () => {
    const textLanding = landingBy({ "/srv/ws/lnk": "/srv/inner" });
    for (const { check, kept, relative } of KEPT) {
      const opts = { workspaceRoots: [WS], textLanding, ...check.keeping(kept) };
      denied(`file:///srv/ws/lnk/${relative}`, check, opts);
      denied(`file:lnk/${relative}?x=1`, check, opts);
    }
    // It is a path whatever it holds.
    const spaced = { workspaceRoots: [WS], textLanding, credentialRoots: ["/srv/inner/my keys"] };
    denied("file:lnk/my%20keys", credential, spaced);
    // An escape may be read, or be part of the name.
    const escaped = landingBy({ "/srv/ws/a%20b": "/srv/inner" });
    for (const { check, kept, relative } of KEPT) {
      const opts = { workspaceRoots: [WS], textLanding: escaped, ...check.keeping(kept) };
      denied(`file:///srv/ws/a%20b/${relative}`, check, opts);
      denied(`file:a%20b/${relative}`, check, opts);
    }
  });

  test("the texts of an input, each once, and what each is", () => {
    const { texts, whole } = inputTexts({
      a: "a",
      b: ["file:///x/a%20b", "", 1, null, true],
      "x/y": { "x/y": "/x/a b" },
      c: "x/y",
    });
    expect(whole).toBe(true);
    expect(texts).toEqual([
      { text: "a", from: "value" },
      { text: "b", from: "parameter" },
      { text: "file:///x/a%20b", from: "value" },
      { text: "/x/a%20b", from: "url" },
      { text: "/x/a b", from: "url" },
      { text: "x/y", from: "value" },
      { text: "c", from: "parameter" },
    ]);
    // A key further in is one, and so is every key of a list's objects.
    expect(inputTexts({ a: { b: 1 } }).texts).toEqual([
      { text: "a", from: "parameter" },
      { text: "b", from: "key" },
    ]);
    expect(inputTexts([{ a: { a: 1 } }]).texts).toEqual([{ text: "a", from: "key" }]);
    expect(inputTexts({ a: { a: 1 } }).texts).toEqual([{ text: "a", from: "key" }]);
    // What is no URL names no other path, and a malformed one stops nothing.
    for (const text of [
      "https://example.com/a",
      "https://example.com/%zz",
      "profile:///srv/x",
      "File: src/x.ts is done",
    ]) {
      expect(inputTexts(text).texts).toEqual([{ text, from: "value" }]);
    }
    expect(inputTexts("file:///srv/%zz/%f").texts.map(({ text }) => text)).toEqual([
      "file:///srv/%zz/%f",
      "/srv/%zz/%f",
    ]);
  });

  /** An input one past the deepest that is read, and one with one entry more than are read. */
  const tooDeep = (text: string) => nested(text, MAX_INPUT_DEPTH + 1);
  const tooMany = (...first: string[]) => [
    ...first,
    ...Array.from({ length: MAX_INPUT_ENTRIES - first.length }, () => "a"),
  ];

  // Slow by construction: inputs of as many entries as are read of one.
  test("one that is not read whole is refused, by a reason that says so", () => {
    for (const check of CHECKS) {
      const opts = { workspaceRoots: [WS], ...check.keeping("/srv/kept") };
      for (const input of [tooDeep("a"), tooMany()]) {
        const { decision, reason } = decide(input, check.readOnly, opts);
        expect(decision).toBe("deny");
        expect(reason).toContain(
          "its input holds more, or is nested deeper, than can be checked, so it counts as a call that names a",
        );
        expect(reason).toEndWith("Send it in smaller parts — no rule can allow that");
        // With nothing to keep, the rules decide.
        expect(decide(input, check.readOnly, { workspaceRoots: [WS] }).decision).toBe("allow");
      }
      // A kept path in front of the first entry that is not read is the reason given.
      const named = denied(tooMany("/srv/kept"), check, opts);
      expect(named).not.toContain("smaller parts");
      // At the bounds, an input is read whole.
      for (const input of [nested("a", MAX_INPUT_DEPTH), tooMany().slice(1)]) {
        expect(decide(input, check.readOnly, opts).decision).toBe("allow");
      }
    }
    for (const none of [
      { protectedRoots: [] },
      { protectedFiles: [" "] },
      { credentialRoots: [] },
    ]) {
      expect(decide(tooDeep("a"), false, none).decision).toBe("allow");
    }
  }, 20_000);

  test("keys count as values do, and an input that holds itself ends", () => {
    const half = MAX_INPUT_ENTRIES / 2;
    const keyed = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 0]));
    // The object itself is one, and each of its entries two.
    expect(inputTexts(keyed(half - 1)).whole).toBe(true);
    expect(inputTexts(keyed(half)).whole).toBe(false);
    const ring: { self?: unknown } = {};
    ring.self = ring;
    expect(inputTexts(ring)).toEqual({ texts: [{ text: "self", from: "key" }], whole: false });
    // Slow by construction: objects of as many entries as are read of one input.
  }, 20_000);
});

describe("ordinary text decides as it does with no place to compare", () => {
  test("with a home directory and every link followed", () => {
    const opts = {
      workspaceRoots: [WS],
      homeRoots: ["/home/me"],
      textLanding: landingBy({ "/srv/ws/up": "/srv" }),
    };
    const roots = {
      protectedRoots: ["dist", "/srv/ws/dist", "/srv/hangar", "/home/me/.crewhaus/settings.json"],
      protectedFiles: ["/srv/ws/.crewhaus/state/s/focus.md", ".crewhaus/state/s/focus.md"],
      credentialRoots: [".env", "/srv/ws/.env", "/srv/harness.env"],
    };
    for (const text of [
      "hello world",
      "hello world ".repeat(400),
      "https://example.com/a",
      "https://example.com/%zz/a",
      "src/x.ts",
      "**/*.ts",
      "dist/app.js",
      "../notes.txt",
      "~",
      "~/notes.txt",
      "~5 minutes, or so",
      "either/or",
      "File: src/x.ts\nStatus: done",
      "file: see config/.env.",
      "",
    ]) {
      for (const readOnly of [true, false]) {
        const { decision } = decide({ text, nested: [{ text }] }, readOnly, { ...opts, ...roots });
        expect({ text, readOnly, decision }).toEqual({ text, readOnly, decision: "allow" });
      }
    }
  });
});

describe("textPlaces", () => {
  test("gives each place once, and how the text names it", () => {
    const opts = {
      workspaceRoots: ["ws", "/srv/ws"],
      homeRoots: ["/home/me"],
      textLanding: landingBy({ "/srv/ws/up": "/srv", "/srv/ws/n": "/srv/ws/Notes" }),
    };
    const places = (text: string, from: InputText["from"] = "value") =>
      textPlaces({ text, from }, opts).places.map(({ key, how }) => `${how} ${key}`);
    expect(places("src/X.ts")).toEqual(["written src/x.ts"]);
    expect(places("up/x")).toEqual(["written up/x", "landed /srv/x"]);
    expect(places("up")).toEqual(["written up", "landed /srv"]);
    expect(places("up", "key")).toEqual(["written up", "landed /srv"]);
    expect(places("up", "parameter")).toEqual([]);
    expect(places("a.b", "parameter")).toEqual(["written a.b"]);
    expect(places("up/x", "parameter")).toEqual(["written up/x", "landed /srv/x"]);
    expect(places("n/a")).toEqual(["written n/a", "landed notes/a"]);
    expect(places("../x")).toEqual(["written ../x", "joined /srv/x"]);
    expect(places("up/ws")).toEqual(["written up/ws", "landed ."]);
    expect(places("~/x")).toEqual(["written ~/x", "joined /home/me/x"]);
    expect(textPlaces({ text: "x", from: "value" }, { textLanding: () => undefined })).toEqual({
      places: [{ key: "x", how: "written" }],
      anywhere: true,
    });
  });
});
