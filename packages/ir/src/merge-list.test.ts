/**
 * What a delegated merge may change: the case fold names are compared under, the grammar of
 * `may_change` and `protected_paths` with the sentence for each thing that is wrong, what a `*`
 * never stands for, what always waits for a person, what a check's own words name, and what the
 * page an owner confirms says about a list. Names are written out here, so taking one out of a
 * table fails a row.
 */
import { describe, expect, spyOn, test } from "bun:test";
import {
  BUILTIN_PROTECTED_PATHS,
  type MergeFile,
  type MergeList,
  foldProtectedPath,
  mayChangeProblem,
  mergeListNotes,
  mergeListProblems,
  mergeWaits,
  protectedPathProblem,
} from "./delegation";

// The Kelvin sign, written as an escape so the case cannot turn into an ASCII K.
const KELVIN = "\u212A";

type Around = {
  readonly held?: readonly (readonly string[])[];
  readonly own?: readonly (readonly string[])[];
  readonly prot?: readonly string[];
  readonly file?: Partial<MergeFile>;
};

const listOf = (mayChange: readonly string[], around: Around = {}): MergeList => ({
  mayChange,
  protectedPaths: around.prot ?? [],
  checks: around.own ?? [],
  heldOutChecks: around.held ?? [["true"]],
});

/** `goes on`, or `waits` and why: what kept a file the list would cover, else the reason. */
function answer(path: string, mayChange: readonly string[], around: Around = {}): string {
  const file = { path, before: "100644", after: "100644", ...around.file };
  const waits = mergeWaits([file], listOf(mayChange, around));
  if (waits === undefined) return "goes on";
  expect(waits.files.map((f) => f.path)).toEqual([path]);
  expect(waits.reason).toBe(waits.files[0]?.reason as never);
  return `waits ${waits.files[0]?.cause ?? waits.reason}`;
}

/** A row; one entry stands alone, and a line of words is one held-out check. */
type Row = readonly [
  want: string,
  path: string,
  mayChange: readonly string[] | string,
  around?: Around | string,
];
const argvOf = (line: string): readonly string[] => line.split(" ");
const own = (...lines: readonly string[]): Around => ({ own: lines.map(argvOf) });
function rows(table: readonly Row[]): void {
  for (const [want, path, list, given] of table) {
    const mayChange = typeof list === "string" ? [list] : list;
    const around = typeof given === "string" ? { held: [argvOf(given)] } : given;
    expect([path, mayChange, around, answer(path, mayChange, around)]).toEqual([
      path,
      mayChange,
      around,
      want,
    ]);
  }
}

const TS = ["src/**/*.ts"];
const JS = ["src/**/*.js", "src/**/*.mjs"];
const PACKAGES = ["packages/*/src/**/*.ts"];

describe("foldProtectedPath", () => {
  test("every spelling a case-insensitive file system opens as one name folds to one string", () => {
    expect(foldProtectedPath("ſ")).toBe("s");
    expect(foldProtectedPath("ı")).toBe("i");
    expect(foldProtectedPath(KELVIN)).toBe("k");
    expect(foldProtectedPath("ΣΑΣ")).toBe("σασ");
    expect(foldProtectedPath("ß")).toBe("ss");
    expect(foldProtectedPath("ｃ")).toBe("c");
    expect(foldProtectedPath(".CrewHaus/Settings.JSON")).toBe(".crewhaus/settings.json");
  });

  test("folding twice is folding once", () => {
    for (const s of ["ſ", "ı", KELVIN, "ΣΑΣ", "ß", "ｃ", "İstanbul", ".Crewhauſ/ẞ.yml"]) {
      expect(foldProtectedPath(foldProtectedPath(s))).toBe(foldProtectedPath(s));
    }
  });
});

describe("an entry of may_change", () => {
  test("each accepted form", () => {
    for (const entry of [
      "src/**/*.ts",
      "src/*.ts",
      "src/a.ts",
      "packages/*/src/**/*.ts",
      "docs/guía/mi página.md",
      "app/(shop)/@modal/a+b_c-d.tsx",
      "package.json",
      "bun.lock",
      ".npmrc",
      ".changeset/*.md",
      "src/**/a*b*.ts",
      "src/a.abcdefghijklmnopqrst",
      `src/${"a".repeat(193)}.ts`,
    ]) {
      expect([entry, mayChangeProblem(entry)]).toEqual([entry, undefined]);
    }
  });

  test("a single part may start with a * for the kinds no runner loads by itself", () => {
    for (const kind of [
      ..."md mdx rst adoc".split(" "),
      ..."png jpg jpeg gif webp avif svg ico pdf woff woff2 ttf otf mp3 mp4 webm".split(" "),
      ..."html css go c h cc cpp hpp".split(" "),
    ]) {
      expect([kind, mayChangeProblem(`*.${kind}`)]).toEqual([kind, undefined]);
    }
    for (const entry of ["*.ts", "**/*.ts", "**/*.md", "*/a.md", "*.js", "*.py", "*.json"]) {
      expect(mayChangeProblem(entry)).toBe(
        `"${entry}" starts with *. Start with a folder's name, such as "src/**/*.ts", or name one file, such as "CHANGELOG.md".`,
      );
    }
  });

  test("each refused form, with what to do about it", () => {
    const braces = 'has braces. Write one line for each, such as "src/**/*.ts" and "src/**/*.tsx".';
    const outside =
      'is not a path inside the repository. Start with a folder\'s name, such as "src/**/*.ts".';
    const character =
      "has a character a list can't hold. Use letters, digits, spaces and . _ - @ + ( ), and write * for anything else.";
    const stars =
      'uses ** beside other characters. ** stands alone between slashes, such as "src/**/*.ts".';
    const kind =
      'doesn\'t end in a kind of file. Add one, such as "src/**/*.ts". A file with no ending always waits for a person.';
    const odd =
      "has an empty part, or a part that starts with a space or ends with a space or a dot.";
    const cases: readonly (readonly [string, string])[] = [
      ["src/**/*.{ts,tsx}", braces],
      ["src/{a.ts", braces],
      ["src/a}.ts", braces],
      ["/src/**/*.ts", outside],
      ["./src/a.ts", outside],
      ["-src/a.ts", outside],
      ["../x.ts", outside],
      ["src/../x.ts", outside],
      ["src/./x.ts", outside],
      ["app/[tenant]/page.tsx", character],
      ["src/[ab.ts", character],
      ["src/ab].ts", character],
      ["src/?.ts", character],
      ["!src/a.ts", character],
      ["src/a:b.ts", character],
      ["src/a\tb.ts", character],
      ["src/a'b.ts", character],
      ["src/**.ts", stars],
      ["src/a**/b.ts", stars],
      ["src", kind],
      ["src/**", kind],
      ["src/**/*", kind],
      ["src/**/*.t*", kind],
      ["Makefile", kind],
      ["src/", kind],
      ["", kind],
      ["src/a.abcdefghijklmnopqrstu", kind],
      ["src//a.ts", odd],
      ["src/ a/b.ts", odd],
      ["src/a /b.ts", odd],
      ["src/a./b.ts", odd],
    ];
    for (const [entry, says] of cases) {
      expect([entry, mayChangeProblem(entry)]).toEqual([
        entry,
        `"${entry}" ${says}`.replace("\t", "\\t"),
      ]);
    }
    expect(mayChangeProblem("src/a\\b.ts")).toBe(`"src/a\\\\b.ts" ${character}`);
    expect(mayChangeProblem(`src/${"a".repeat(194)}.ts`)).toBe(
      "an entry has at most 200 characters.",
    );
  });
});

describe("an entry of protected_paths", () => {
  test("a file, a folder or a group of either, and nothing else", () => {
    for (const entry of [
      "src/billing",
      "test",
      "test/**",
      "**/billing",
      "infra/*",
      "Makefile",
      "src/billing.ts",
      "a".repeat(200),
    ]) {
      expect([entry, protectedPathProblem(entry)]).toEqual([entry, undefined]);
    }
    const cases: readonly (readonly [string, string])[] = [
      [
        "src/{a,b}",
        'has braces. Write one line for each, such as "src/billing" and "src/payments".',
      ],
      [
        "../x",
        'is not a path inside the repository. Start with a folder\'s name, such as "src/billing".',
      ],
      [
        "/etc",
        'is not a path inside the repository. Start with a folder\'s name, such as "src/billing".',
      ],
      [
        "src/[ab]",
        "has a character a list can't hold. Use letters, digits, spaces and . _ - @ + ( ), and write * for anything else.",
      ],
      [
        "src/a**",
        'uses ** beside other characters. ** stands alone between slashes, such as "src/**/*.ts".',
      ],
      [
        "src/billing/",
        'ends in a slash. Leave it off: "src/billing" already covers everything below it.',
      ],
      ["**", "covers everything, so nothing would ever merge."],
      ["*", "covers everything, so nothing would ever merge."],
      ["**/*", "covers everything, so nothing would ever merge."],
      ["", "has an empty part, or a part that starts with a space or ends with a space or a dot."],
      [
        "src//a",
        "has an empty part, or a part that starts with a space or ends with a space or a dot.",
      ],
      [
        "src/a.",
        "has an empty part, or a part that starts with a space or ends with a space or a dot.",
      ],
    ];
    for (const [entry, says] of cases) {
      expect([entry, protectedPathProblem(entry)]).toEqual([entry, `"${entry}" ${says}`]);
    }
    expect(protectedPathProblem("a".repeat(201))).toBe("an entry has at most 200 characters.");
  });
});

describe("what an entry covers", () => {
  test("whole folders for **, one part for *, and case counts", () => {
    rows([
      ["goes on", "src/a.ts", TS],
      ["goes on", "src/a/b/c.ts", TS],
      ["waits not_listed", "src/a.tsx", TS],
      ["waits not_listed", "lib/a.ts", TS],
      ["waits not_listed", "SRC/a.ts", TS],
      ["waits not_listed", "src/a.TS", TS],
      ["goes on", "src/a.ts", "src/*.ts"],
      ["waits not_listed", "src/a/b.ts", "src/*.ts"],
      ["goes on", "src/ab-mid-cd.ts", "src/ab*mid*cd.ts"],
      ["waits not_listed", "src/abmcd.ts", "src/ab*mid*cd.ts"],
      ["waits not_listed", "src/ab.ts", "src/ab*b.ts"],
      ["goes on", "docs/guía/mi página.md", "docs/**/*.md"],
      ["goes on", "docs/日本語/概要.md", "docs/**/*.md"],
      ["goes on", "app/(shop)/page.tsx", "app/**/*.tsx"],
      ["goes on", "app/[tenant]/(shop)/page.tsx", "app/**/*.tsx"],
      ["waits not_listed", "Makefile", ["src/**/*.ts", "*.md"]],
    ]);
    // The same letters, composed on one side and not on the other, are one name.
    expect(answer("docs/gui\u0301a.md", ["docs/gu\u00eda.md"])).toBe("goes on");
    expect(answer("docs/gu\u00eda.md", ["docs/gui\u0301a.md"])).toBe("goes on");
  });

  test("an entry that can't be read covers nothing; a protected path that can't covers everything", () => {
    rows([
      ["waits not_listed", "src/a.ts", "src/**"],
      ["waits not_listed", "src/a.ts", "**/*.ts"],
      ["waits not_listed", "src/{a}.ts", "src/{a}.ts"],
      ["waits protected_path", "src/a.ts", TS, { prot: ["infra/{a,b}"] }],
      ["waits protected_path", "src/a.ts", TS, { prot: ["../x"] }],
      ["waits protected_path", "src/a.ts", TS, { prot: ["infra/"] }],
      ["goes on", "src/a.ts", TS, { prot: ["infra"] }],
    ]);
  });

  test("random lists cover what Bun's own matcher does", () => {
    const seed = 20_261_225;
    console.log(`merge-list comparison seed: ${seed}`);
    let state = seed;
    const below = (n: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
    const names = ["src", "a", "ab", "abc", "b", "lib", "my page", "Ab", "x-1", "x_2"];
    const kinds = ["ts", "md", "abcdefghijklmnopqrst"];
    const pathOf = (): string[] => [
      ...Array.from({ length: 1 + below(5) }, () => pick(names)),
      `${pick(names)}.${pick(kinds)}`,
    ];
    /** Some parts as they are, some as a pattern of them, so that many entries match. */
    const entryOf = (path: readonly string[]): string =>
      path
        .map((part, i) => {
          const dot = i === path.length - 1 ? part.lastIndexOf(".") : part.length;
          const [stem, kind] = [part.slice(0, dot), part.slice(dot)];
          if (i === 0) return part;
          return pick([
            part,
            `*${kind}`,
            `${stem.slice(0, 1)}*${kind}`,
            `*${stem.slice(-1)}${kind}`,
          ]);
        })
        .flatMap((part, i) => (i > 0 && below(4) === 0 ? ["**", part] : [part]))
        .join("/");
    /** An entry the list can read; a few draws, then the path itself, which it always can. */
    const entryFor = (path: readonly string[]): string => {
      for (let draw = 0; draw < 9; draw += 1) {
        const entry = entryOf(path);
        if (mayChangeProblem(entry) === undefined) return entry;
      }
      return path.join("/");
    };
    const seen = { covered: 0, not: 0, longest: 0, whole: 0, last: 0, kind: 0 };
    // Reading a list is most of the work, so each one is asked about four paths at once.
    for (let round = 0; round < 1000; round += 1) {
      // Every tenth list is as long as a list may be, and its paths as long as an entry may be.
      const atLimit = round % 10 === 0;
      const paths = Array.from({ length: 4 }, () => {
        const path = pathOf();
        const room = 200 - path.join("/").length;
        return atLimit ? [`${path[0]}${"y".repeat(room)}`, ...path.slice(1)] : path;
      });
      const others = Array.from({ length: atLimit ? 60 : below(3) }, () => entryFor(pathOf()));
      const mayChange = [
        ...others,
        ...paths.map((path) => {
          if (atLimit && below(10) < 5) return path.join("/");
          // An entry for this path, or for one that differs from it in one part.
          const near = path.map((part, i) => (i === 1 && i < path.length - 1 ? pick(names) : part));
          return entryFor(pick([path, near]));
        }),
      ];
      const files = paths.map((path) => path.join("/"));
      const globs = mayChange.map((entry) => new Bun.Glob(entry));
      const waits = mergeWaits(
        files.map((path) => ({ path })),
        listOf(mayChange),
      );
      for (const file of files) {
        const covering = mayChange.filter((_, i) => globs[i]?.match(file));
        const is = !waits?.files.some(({ path }) => path === file);
        if (is !== covering.length > 0) expect([mayChange, file, is]).toEqual([]);
        if (!is) seen.not += 1;
        if (!is) continue;
        seen.covered += 1;
        if (file.length === 200) seen.longest += 1;
        if (covering.some((entry) => entry.length === 200)) seen.whole += 1;
        if (mayChange.length === 64 && covering[0] === mayChange[63]) seen.last += 1;
        if (file.endsWith(`.${kinds[2]}`)) seen.kind += 1;
      }
    }
    expect(seen.covered + seen.not).toBe(4000);
    for (const [what, count] of Object.entries(seen)) {
      expect([what, count >= 50]).toEqual([what, true]);
    }
  }, 60_000); // Four thousand paths, each held to its list by two matchers.

  test("a list is read once, however many files a change has", () => {
    let reads = 0;
    const counted = <T>(items: readonly T[]): readonly T[] =>
      new Proxy(items, {
        get(target, key, self) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, self);
        },
      });
    const readsFor = (files: number): number => {
      reads = 0;
      const list: MergeList = {
        mayChange: counted(["src/**/*.ts", "docs/**/*.md"]),
        protectedPaths: counted(["src/billing", "infra"]),
        checks: counted([counted(["bunx", "biome", "check", "src"])]),
        heldOutChecks: counted([counted(["node", "--test", "src/**/*.check.mjs"])]),
      };
      const changed = Array.from({ length: files }, (_, i) => ({ path: `src/a${i}.ts` }));
      expect(mergeWaits(changed, list)).toBeUndefined();
      return reads;
    };
    const one = readsFor(1);
    expect(one).toBeGreaterThan(0);
    expect(readsFor(200)).toBe(one);
  });

  test("a folder's name is looked up once in each check, however many folders have it", () => {
    const list = listOf(TS, {
      held: [
        ["sh", "-c", "echo zebra-x"],
        ["cat", "zebras"],
      ],
    });
    const lookups = (depth: number, files: number): number => {
      const spy = spyOn(String.prototype, "indexOf");
      try {
        const folders = Array.from({ length: depth }, () => "zebra").join("/");
        const changed = Array.from({ length: files }, (_, i) => ({
          path: `src/${folders}/a${i}.ts`,
        }));
        expect(mergeWaits(changed, list)).toBeUndefined();
        return spy.mock.calls.filter(([said]) => said === "zebra").length;
      } finally {
        spy.mockRestore();
      }
    };
    const one = lookups(1, 1);
    expect(one).toBeGreaterThan(0);
    expect(lookups(50, 20)).toBe(one);
  });
});

describe("what always waits", () => {
  test("a file that is not a plain one, or whose path reads as another", () => {
    rows([
      ["waits unusual_file", "src/a.ts", TS, { file: { after: "120000" } }],
      ["waits unusual_file", "src/a.ts", TS, { file: { before: "120000" } }],
      ["waits unusual_file", "src/a.ts", TS, { file: { after: "160000" } }],
      ["waits unusual_file", "src/a.ts", TS, { file: { before: "160000", after: "000000" } }],
      ["goes on", "src/a.ts", TS, { file: { after: "100755" } }],
      ["goes on", "src/a.ts", TS, { file: { before: "000000" } }],
      ["goes on", "src/a.ts", TS, { file: { after: "000000" } }],
      ["waits unusual_file", "src/a.ts", TS, { file: { uncounted: true } }],
      ["waits unusual_file", "docs/a.md", "docs/**/*.md", { file: { uncounted: true } }],
      ["waits unusual_file", "src/a\u0007.ts", TS],
      ["waits unusual_file", "src/a\u200B.ts", TS],
      ["waits unusual_file", "src/a\uE000.ts", TS],
      ["waits unusual_file", "src/a\u0378.ts", TS],
      ["waits unusual_file", "src/a\u2028.ts", TS],
      ["waits unusual_file", "src/a\u2029.ts", TS],
      ["waits unusual_file", "src/a\uFFFD.ts", TS],
      ["waits unusual_file", "src/a\\b.ts", TS],
      ["waits unusual_file", "src/a:b.ts", TS],
      ["waits unusual_file", "src/a\u00A0b.ts", TS],
      ["goes on", "src/a b.ts", TS],
      ["waits unusual_file", "src//a.ts", TS],
      ["waits unusual_file", "src/ a.ts", TS],
      ["waits unusual_file", "src/a /b.ts", TS],
      ["waits unusual_file", "src/a./b.ts", TS],
      ["waits unusual_file", "src/A~1.ts", TS],
      ["goes on", "src/a~b.ts", TS],
    ]);
  });

  test("a picture need not be text", () => {
    const pictures = "png jpg jpeg gif webp avif svg ico pdf woff woff2 ttf otf mp3 mp4 webm".split(
      " ",
    );
    for (const kind of pictures) {
      const list = [`docs/**/*.${kind}`];
      expect([kind, answer(`docs/a.${kind}`, list, { file: { uncounted: true } })]).toEqual([
        kind,
        "goes on",
      ]);
    }
  });

  test("the built-in files and folders, at any depth and in any spelling, whatever the list says", () => {
    const list = [
      ".github/**/*.yml",
      ".gitlab/**/*.yml",
      ".gitlab-ci.yml",
      ".circleci/**/*.yml",
      ".buildkite/**/*.yml",
      "bots/**/*.md",
      "bots/**/*.yaml",
      "bots/**/*.jsonl",
      "skills/**/*.md",
      "*.md",
    ];
    for (const path of [
      ".github/workflows/ci.yml",
      ".GitHub/workflows/ci.yml",
      ".gıthub/workflows/ci.yml",
      ".github/dependabot.yml",
      ".gitlab/a.yml",
      ".GitLab/ci/a.yml",
      ".gitlab-ci.yml",
      ".gitlab-cı.yml",
      ".circleci/config.yml",
      ".CircleCI/config.yml",
      ".buildkite/pipeline.yml",
      `.build${KELVIN}ite/pipeline.yml`,
      "CODEOWNERS",
      "docs/codeowners",
      ".gitattributes",
      "src/.gitATTRIBUTES",
      ".gitmodules",
      "vendor/.GITMODULES",
      "crewhaus.yaml",
      "bots/support/crewhauſ.yaml",
      "crewhaus.yml",
      "bots/CrewHaus.yml",
      ".crewhaus/settings.json",
      "bots/support/.crewhauſ/state/a.json",
      "skills/refund/steps.md",
      "Skills/refund/SKILL.md",
      "AGENTS.md",
      "docs/Agents.md",
      "AGENTS.override.md",
      "docs/AGENTS.override.md",
      "AGENT.md",
      "bots/agent.md",
      "CLAUDE.md",
      "bots/claude.md",
      "CLAUDE.local.md",
      "bots/CLAUDE.local.md",
      "CODE-COMPANION.md",
      "bots/code-companion.md",
      "LESSONS.md",
      "bots/lessons.md",
      "GEMINI.md",
      "bots/gemini.md",
      "SKILL.md",
      "bots/skill.md",
      ".claude/settings.json",
      "packages/a/.claude/settings.json",
      ".cursor/rules/a.md",
      "packages/a/.Cursor/rules/a.md",
      "graders.yaml",
      "bots/support/eval/graders.yaml",
      "eval/dataset.jsonl",
      "bots/support/eval/dataset.jsonl",
      "eval/sentinel.jsonl",
      "bots/support/eval/sentinel.jsonl",
      "eval/sentinel-baseline/a.json",
      "bots/support/eval/sentinel-baseline/a.json",
    ]) {
      expect([path, answer(path, list)]).toEqual([path, "waits protected_path"]);
    }
    rows([
      ["goes on", "src/eval/run.ts", TS],
      ["goes on", "data/eval/other.jsonl", "data/**/*.jsonl"],
      ["goes on", "docs/agents/guide.md", "docs/**/*.md"],
      ["goes on", "src/agents/run.ts", TS],
      ["goes on", "docs/skills.md", "docs/**/*.md"],
    ]);
    expect(Object.isFrozen(BUILTIN_PROTECTED_PATHS)).toBe(true);
  });

  test("a protected path, everything below it, and the same name beside it", () => {
    rows([
      ["waits protected_path", "src/billing/a.ts", TS, { prot: ["src/billing"] }],
      ["waits protected_path", "src/billing/a.ts", TS, { prot: ["src/billing/**"] }],
      ["waits protected_path", "SRC/Billing/a.ts", "SRC/**/*.ts", { prot: ["src/billing"] }],
      ["waits protected_path", "src/billing/a.ts", TS, { prot: ["SRC/BILLING"] }],
      ["waits protected_path", "src/billing.ts", TS, { prot: ["src/billing"] }],
      ["waits protected_path", "src/billing.ts", TS, { prot: ["src/billing/**"] }],
      ["waits protected_path", "src/billing.tsx", "src/**/*.tsx", { prot: ["src/billing"] }],
      ["waits protected_path", "src/billing/index.ts", TS, { prot: ["src/billing.ts"] }],
      ["waits protected_path", "src/billing.js", JS, { prot: ["src/billing.ts"] }],
      [
        "waits protected_path",
        "packages/a/billing.ts",
        "packages/**/*.ts",
        { prot: ["**/billing"] },
      ],
      ["goes on", "src/billing-page.ts", TS, { prot: ["src/billing"] }],
      ["goes on", "src/bill.ts", TS, { prot: ["src/billing"] }],
      ["goes on", "lib/billing.ts", "lib/**/*.ts", { prot: ["src/billing"] }],
      ["waits protected_path", "src/pay-a.ts", TS, { prot: ["src/pay-*"] }],
      ["goes on", "src/pay.ts", TS, { prot: ["src/pay-*"] }],
      ["goes on", "src/pay-*.js", JS, { prot: ["src/pay-*.ts"] }],
      // A built-in one stays exact when the record lists it again.
      ["goes on", "docs/agents/guide.md", "docs/**/*.md", { prot: ["**/AGENTS.md"] }],
    ]);
  });

  test("the reasons come in one order, and a change takes the first any of its files has", () => {
    const files: MergeFile[] = [
      { path: "zzz.ts" },
      { path: "src/a.test.ts" },
      { path: ".github/x.yml" },
      { path: "src/link.ts", after: "120000" },
      { path: "src/fine.ts" },
    ];
    const list = listOf(TS);
    expect(mergeWaits(files, list)).toEqual({
      reason: "unusual_file",
      files: [
        { path: "zzz.ts", reason: "not_listed" },
        { path: "src/a.test.ts", reason: "test_or_setup", cause: "test" },
        { path: ".github/x.yml", reason: "protected_path" },
        { path: "src/link.ts", reason: "unusual_file" },
      ],
    });
    expect(mergeWaits(files.slice(0, 3), list)?.reason).toBe("protected_path");
    expect(mergeWaits(files.slice(0, 2), list)?.reason).toBe("test_or_setup");
    expect(mergeWaits(files.slice(0, 1), list)?.reason).toBe("not_listed");
    // One file with several of them has the first.
    expect(answer(".github/a.test.yml", TS, { file: { after: "120000" } })).toBe(
      "waits unusual_file",
    );
    expect(answer("tests/a.ts", ["tests/**/*.ts"], { prot: ["tests"] })).toBe(
      "waits protected_path",
    );
  });

  test("a change with no file is never covered", () => {
    expect(mergeWaits([], listOf(TS))).toEqual({ reason: "not_listed", files: [] });
  });
});

describe("names that read as tests", () => {
  test("they wait, spelled or not", () => {
    for (const path of [
      "src/dates.test.ts",
      "src/dates-test.ts",
      "src/dates_test.ts",
      "src/DatesTest.ts",
      "src/DatesTests.ts",
      "src/HTMLTest.ts",
      "src/test1.ts",
      "src/test².ts",
      "src/test.ts",
      "src/Dates.TEST.ts",
      "src/dates.teſt.ts",
      "src/test/a.ts",
      "src/tests/a.ts",
      "src/__tests__/a.ts",
      "src/load-test/a.ts",
      "src/testdata/a.ts",
      "src/TestData/a.ts",
      "src/cypress/a.ts",
      "src/e2e/login.ts",
      "src/E2E/login.ts",
      "src/web-e2e/login.ts",
      "src/login.e2e.ts",
      "src/login-e2e.ts",
      "src/loginE2E.ts",
      "src/login2E2E.ts",
      "src/e2e.ts",
      "src/spec.ts",
      "src/Spec.ts",
      "src/spectest.ts",
      "src/foo.spectest.ts",
      "src/dates.spec.ts",
      "src/login.e2e-spec.ts",
      "src/job_spec.ts",
      "src/job_SPEC.ts",
      "src/JobSpec.ts",
      "src/job2Spec.ts",
      "src/spec_helper.ts",
      "src/login.cy.ts",
    ]) {
      expect([path, answer(path, TS)]).toEqual([path, "waits test"]);
      expect([path, answer(path, [path])]).toEqual([path, "waits test"]);
    }
    rows([
      ["waits test", "apps/web-e2e/src/login.ts", "apps/**/*.ts"],
      ["waits test", "src/a/spec.tsx", "src/**/*.tsx"],
      ["waits test", "spec/openapi.yaml", "spec/openapi.yaml"],
      ["waits test", "specs/openapi.yaml", "specs/openapi.yaml"],
      ["waits test", "docs/tests/a.md", "docs/tests/a.md"],
      ["waits test", "docs/test/a.png", "docs/test/a.png"],
    ]);
  });

  test("a folder called spec below the top may be the product's: an entry may spell it", () => {
    for (const name of ["spec", "specs"]) {
      const path = `packages/${name}/src/a.ts`;
      expect(answer(path, PACKAGES)).toBe("waits name");
      expect(answer(path, [`packages/${name}/src/**/*.ts`])).toBe("goes on");
    }
  });

  test("names that only look like one go on", () => {
    for (const path of [
      "src/latest.ts",
      "src/contest.ts",
      "src/attestation.ts",
      "src/specimen.ts",
      "src/special.ts",
      "src/inspect.ts",
      "src/specs.ts",
      "src/openapi-spec.ts",
      "src/e2e-encryption/key.ts",
      "src/e2ee/key.ts",
      "src/testimonials/list.ts",
      "src/testdata.ts",
      "src/cypress.ts",
      "src/cy.ts",
    ]) {
      expect([path, answer(path, TS)]).toEqual([path, "goes on"]);
    }
    for (const kind of ["md", "mdx", "rst", "adoc", "png", "jpg", "svg"]) {
      const list = [`docs/**/*.${kind}`];
      expect([kind, answer(`docs/guide/test.${kind}`, list)]).toEqual([kind, "goes on"]);
      expect([kind, answer(`docs/spec/api.${kind}`, list)]).toEqual([kind, "goes on"]);
      expect([kind, answer(`docs/setup/setup.${kind}`, list)]).toEqual([kind, "goes on"]);
    }
  });
});

describe("what a * never stands for", () => {
  /** Waits under a `*`, with the name as the reason, and goes on once an entry spells it. */
  function untilSpelled(path: string, starred: string): void {
    expect([path, starred, answer(path, [starred])]).toEqual([path, starred, "waits name"]);
    expect([path, answer(path, [path])]).toEqual([path, "goes on"]);
    const parts = path.split("/");
    const kind = (parts.at(-1) as string).split(".").at(-1);
    const folder = `${parts.slice(0, -1).join("/")}/*.${kind}`;
    // Its own name is the ordinary one, so spelling the folder is enough.
    if (parts.at(-1)?.startsWith("a.") === true) {
      expect([folder, answer(path, [folder])]).toEqual([folder, "goes on"]);
    }
  }

  test("a name that starts with a dot", () => {
    untilSpelled("src/.config/a.ts", "src/**/*.ts");
    untilSpelled("src/.config/a.ts", "src/*/a.ts");
    untilSpelled("src/.a.ts", "src/**/*.ts");
    expect(answer("src/.hidden-a/a.ts", ["src/.hidden-*/a.ts"])).toBe("waits name");
  });

  test("a folder or a file whose name holds one of these words", () => {
    for (const word of [
      ..."mock mocks fixture fixtures conftest testing testutil testutils testhelper".split(" "),
      ..."testhelpers testsuite testsuites testcase testcases smoketest smoketests".split(" "),
      ..."pytest unittest unittests doctest holdout holdouts heldout held-out".split(" "),
    ]) {
      untilSpelled(`src/${word}/a.ts`, "src/**/*.ts");
      untilSpelled(`src/${word}.ts`, "src/**/*.ts");
      untilSpelled(`src/my-${word}2.ts`, "src/**/*.ts");
    }
    untilSpelled("src/__mocks__/a.ts", "src/**/*.ts");
    untilSpelled("src/heldOut/a.ts", "src/**/*.ts");
    untilSpelled("src/PytestPlugin.ts", "src/**/*.ts");
    untilSpelled("src/TearDown.ts", "src/**/*.ts");
  });

  test("a folder with one of these names", () => {
    for (const name of [
      ..."setup scripts script ci vendor node_modules skills".split(" "),
      ..."snapshot snapshots __snapshots__ golden goldens my-golden".split(" "),
    ]) {
      untilSpelled(`src/${name}/a.ts`, "src/**/*.ts");
    }
    rows([
      ["goes on", "src/scripts.ts", TS],
      ["goes on", "src/ci.ts", TS],
      ["goes on", "src/vendor.ts", TS],
      ["goes on", "src/skills.ts", TS],
      ["goes on", "src/authority-snapshot.ts", TS],
      ["goes on", "src/refresh-goldens.ts", TS],
      ["goes on", "packages/service-setup/src/plan.ts", PACKAGES],
      ["goes on", "docs/golden/a.md", "docs/**/*.md"],
      ["goes on", "docs/testing/a.md", "docs/**/*.md"],
      ["waits name", "docs/__snapshots__/a.md", "docs/**/*.md"],
      ["waits name", "docs/snapshot/a.png", "docs/**/*.png"],
      ["waits name", "bots/support/skills/refund/steps.md", "bots/**/*.md"],
      ["goes on", "bots/support/skills/refund/steps.md", "bots/support/skills/**/*.md"],
    ]);
  });

  test("a setup file's name", () => {
    for (const file of [
      "a-setup.ts",
      "setupTools.ts",
      "teardown.ts",
      "testdates.py",
      "testdates.java",
      "tsconfig.json",
      "tsconfig.base.json",
      "tsconfigbase.json",
      "jsconfig.json",
      "vite.config.ts",
      "babel.conf.js",
      "vitest.workspace.ts",
      "button.stories.tsx",
      "cases.golden.json",
      ..."bunfig.toml package.json project.json deno.json deno.jsonc composer.json".split(" "),
      ..."biome.json biome.jsonc turbo.json nx.json Cargo.toml pyproject.toml tox.toml".split(" "),
      ..."nextest.toml pom.xml phpunit.xml Package.swift mix.exs build.gradle.kts".split(" "),
      ..."settings.gradle.kts build.rs magefile.go settings.py manage.py noxfile.py".split(" "),
      ..."sitecustomize.py usercustomize.py gulpfile.js Gruntfile.js".split(" "),
    ]) {
      untilSpelled(`packages/api/${file}`, `packages/**/*.${file.split(".").at(-1)}`);
    }
    rows([
      ["goes on", "src/testdates.ts", TS],
      ["goes on", "src/config.ts", TS],
      ["goes on", "src/user-stories.ts", TS],
      ["goes on", "src/app.routes.ts", TS],
      ["goes on", "src/settings.ts", TS],
    ]);
  });

  test("a part that reads as a setup name with its * read as an x spells one", () => {
    rows([
      ["goes on", "packages/a/vitest.config.ts", "packages/*/*.config.ts"],
      ["goes on", "scripts/release/notes.ts", "scripts/**/*.ts"],
      ["waits name", "scripts/ci/notes.ts", "scripts/**/*.ts"],
      ["goes on", "src/mock-a/b.ts", "src/mock-*/b.ts"],
      ["waits name", "src/mock-a/b.ts", "src/mock*/b.ts"],
    ]);
  });
});

describe("what a held-out check names", () => {
  const sh = (text: string) => [["sh", "-c", text]];

  test("a file its words name by a path waits, listed in full or not", () => {
    const named: readonly (readonly [string, readonly (readonly string[])[]])[] = [
      ["scripts/holdout.ts", [["bun", "run", "scripts/holdout.ts"]]],
      ["checks/run.pl", [["perl", "checks/run.pl"]]],
      ["checks/run.pl", [["perl", "./checks//run.pl"]]],
      ["checks/run.pl", [["perl", ".\\checks\\run.pl"]]],
      ["checks/run.pl", [["perl", "x/../checks/run.pl"]]],
      ["checks/run.pl", [["perl", "checks/deep/../run.pl"]]],
      ["Checks/Run.pl", [["perl", "checks/run.pl"]]],
      ["tools/verify.ts", [["bun", "run", "./tools/verify"]]],
      ["tools/verify.js", [["node", "tools/verify"]]],
      ["tools/dates.verify.js", [["node", "tools/dates.verify"]]],
      ["src/cli/verify.ts", [["node", "--import", "tsx", "src/cli/verify.js"]]],
      ["bin/verify.rb", [["bin/verify.rb", "--all"]]],
      ["checks/verify.args", [["java", "@checks/verify.args"]]],
      ["my tools/verify.sh", [["sh", "my tools/verify.sh"]]],
      ["app/(shop)/verify.ts", [["bun", "run", "app/(shop)/verify.ts"]]],
      ["checks/Cargo.toml", [["cargo", "test", "--manifest-path=checks/Cargo.toml"]]],
      ["tools/verify.sh", sh('"$PWD/tools/verify.sh"')],
      ["tools/verify.sh", sh("cd tools && sh verify.sh")],
      ["tools/verify/run.sh", sh("cd tools && ./verify/run.sh")],
      ["acme/checks/verify.py", [["python3", "-m", "acme.checks.verify"]]],
      ["src/acme/checks/verify.py", [["python3", "-m", "acme.checks.verify"]]],
      [
        "acme/checks/verify.py",
        [["python3", "-m", "unittest", "acme.checks.verify.DatesCase.parse"]],
      ],
      ["src/main/java/com/acme/Verify.java", [["mvn", "exec:java", "-Dexec.main=com.acme.Verify"]]],
    ];
    for (const [path, held] of named) {
      expect([path, held, answer(path, [path], { held })]).toEqual([path, held, "waits check"]);
    }
  });

  test("a file is found by its whole path, however the words around it are written", () => {
    const named: readonly (readonly [string, readonly (readonly string[])[]])[] = [
      [
        "src/flows/checkout.flow.ts",
        [["npx", "playwright", "test", "src/flows/checkout\\.flow\\.ts"]],
      ],
      ["src/my flow.ts", sh("bun run src/my\\ flow.ts")],
      ["src/$id.ts", sh("bun run 'src/$id.ts'")],
      ["src/$id/verify.ts", sh("bun run src/$id/verify.ts")],
      ["src/{id}.ts", sh("bun run src/{id}.ts")],
      ["src/[tenant]/verify.ts", [["bun", "run", "./src/\\[tenant\\]/verify.ts"]]],
      ["src/verify.ts", [["npx", "jest", "--testPathPattern=^src/verify\\.ts$"]]],
      ["src/verify.ts", [["npx", "jest", "!src/verify.ts"]]],
      ["src/verify.ts", [["npx", "jest", "+src/verify.ts"]]],
      ["src/Verify.ts", [["npx", "jest", "^SRC/verify\\.ts"]]],
      ["tools/my checks/verify.sh", sh("bash 'tools/my checks/verify.sh'")],
      ["tools/my checks/verify.sh", sh("bash tools/my\\ checks/verify.sh")],
      ["tools/verify.sh", [["npx", "nodemon", "!tools/verify.sh"]]],
    ];
    for (const [path, held] of named) {
      const list = [`${path.split("/")[0]}/**/*.${path.split(".").at(-1)}`];
      expect([path, held, answer(path, list, { held })]).toEqual([path, held, "waits check"]);
      expect([path, answer(path, list, { own: held })]).toEqual([path, "waits own-check"]);
    }
  });

  test("a file is found by its name alone, in any folder, until an entry spells it", () => {
    for (const [path, starred, held] of [
      ["tools/verify.sh", "tools/**/*.sh", sh("cd tools && bash $PWD/verify.sh")],
      ["tools/verify.sh", "tools/**/*.sh", sh("bash $D/verify.sh")],
      ["src/a/cli.ts", "src/**/*.ts", [["bun", "run", "src/cli.ts"]]],
      ["src/a/my flow.ts", "src/**/*.ts", sh("bun run $D/my\\ flow.ts")],
      // A pattern's last part is a name, too.
      ["src/verify-a.ts", "src/**/*.ts", [["bun", "run", "checks/verify-*.ts"]]],
    ] as const) {
      expect([path, answer(path, [starred], { held })]).toEqual([path, "waits name"]);
      expect([path, answer(path, [starred, path], { held })]).toEqual([path, "goes on"]);
      // One of the project's own checks names a file by its whole path only.
      expect([path, answer(path, [starred], { own: held })]).toEqual([path, "goes on"]);
    }
  });

  test("a file a check names with no folder always waits: no entry can include it", () => {
    for (const held of [
      [["bun", "run", "verify.ts"]],
      [["./verify.ts"]],
      sh("cd acceptance && bun run verify.ts"),
    ]) {
      expect([held, answer("src/verify.ts", ["src/verify.ts"], { held })]).toEqual([
        held,
        "waits check",
      ]);
      expect([held, answer("src/verify.ts", TS, { held })]).toEqual([held, "waits check"]);
    }
  });

  test("a name behind a variable is one case, however the variable is written", () => {
    const written = [
      "$DIR/",
      "${DIR}/",
      '"$DIR"/',
      '"${DIR}"/',
      '"$DIR/"',
      '"$DIR"/"',
      "$1/",
      "${1}/",
      "$A/$DIR/",
      '"$A"/"${DIR}"/',
      "src/${DIR}/",
    ];
    for (const folder of written) {
      for (const [path, name] of [
        ["src/verify.ts", "verify.ts"],
        ["src/verify-a.ts", "verify-*.ts"],
        ["src/verify1.ts", "verify?.ts"],
      ] as const) {
        const held = sh(`bun run ${folder}${name}`);
        expect([held, answer(path, TS, { held })]).toEqual([held, "waits name"]);
        expect([held, answer(path, [path], { held })]).toEqual([held, "goes on"]);
        expect([held, mergeListProblems(listOf([path], { held }))]).toEqual([held, []]);
      }
      for (const [want, path, list, name] of [
        // The variable's own name is no folder: a file in one of that name goes on the same way.
        ["waits name", "dir/verify.ts", "dir/**/*.ts", "verify.ts"],
        ["goes on", "dir/verify.ts", "dir/verify.ts", "verify.ts"],
        ["waits check", "verify.ts", "verify.ts", "verify.ts"],
        ["waits check", "verify-a.ts", "verify-a.ts", "verify-*.ts"],
        ["waits name", "src/a/verify.ts", "src/**/*.ts", "verify.ts"],
        ["goes on", "src/a/verify.ts", "src/a/verify.ts", "verify.ts"],
        ["waits name", "src/a/verify.ts", "src/**/*.ts", "**/verify.ts"],
        ["goes on", "src/a/verify.ts", "src/a/verify.ts", "**/verify.ts"],
        ["waits name", "src/a/verify-b.ts", "src/**/*.ts", "verify*"],
        ["waits name", "src/a/verify.ts", "src/**/*.ts", "verify"],
        ["goes on", "src/a/verify.ts", "src/a/verify.ts", "verify"],
        // A folder behind it is looked for below any folder.
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/*.ts"],
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/**/*.ts"],
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/run.ts"],
        ["waits name", "src/verify/b/a.ts", "src/**/*.ts", "verify/run.ts"],
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/run"],
        ["waits name", "src/a/checks/helper.sh", "src/**/*.sh", "a/checks/run.sh"],
        ["waits name", "packages/x/src/checks/a.ts", "packages/*/src/**/*.ts", "checks/*.ts"],
        ["waits name", "packages/x/src/checks/a.ts", "packages/*/src/**/*.ts", "checks/run.ts"],
        ["goes on", "src/verify/a.ts", "src/verify/*.ts", "verify/*.ts"],
        ["goes on", "src/verify/a.ts", "src/verify/*.ts", "verify/run.ts"],
        ["goes on", "src/a/checks/helper.sh", "src/a/checks/*.sh", "a/checks/run.sh"],
        ["goes on", "src/dates/a.ts", "src/**/*.ts", "verify/run.ts"],
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/b*/run.ts"],
        ["goes on", "src/verify-a.ts", "src/**/*.ts", "verify*/run.ts"],
        ["goes on", "src/verify.ts", "src/**/*.ts", "verify/run"],
      ] as const) {
        const held = sh(`bun run ${folder}${name}`);
        expect([held, path, list, answer(path, [list], { held })]).toEqual([
          held,
          path,
          list,
          want,
        ]);
      }
      // The rest of a path that is the file's own is its path.
      const checks = sh(`bun run ${folder}checks/verify.ts`);
      expect([checks, answer("checks/verify.ts", ["checks/verify.ts"], { held: checks })]).toEqual([
        checks,
        "waits check",
      ]);
      // What the variable is called says nothing of a folder below the top.
      const dir = sh(`bun run ${folder}verify.ts`);
      expect([dir, answer("src/dir/a.ts", TS, { held: dir })]).toEqual([dir, "goes on"]);
    }
  }, 20_000); // Hundreds of lists, each read anew.

  test("a variable that is only a part of a folder's name says as little", () => {
    for (const folder of ["$DIR-x/", "${DIR}x/", "$DIR.d/", '"$DIR"-x/', "x-$DIR/", "$A$DIR/"]) {
      const held = (name: string) => sh(`bun run ${folder}${name}`);
      for (const [want, path, list, name] of [
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/*.ts"],
        ["waits name", "src/verify/a.ts", "src/**/*.ts", "verify/run.ts"],
        ["waits name", "src/verify.ts", "src/**/*.ts", "verify.ts"],
        ["goes on", "src/verify.ts", "src/verify.ts", "verify.ts"],
        ["goes on", "dir/a.ts", "dir/a.ts", "verify.ts"],
      ] as const) {
        expect([folder, name, path, answer(path, [list], { held: held(name) })]).toEqual([
          folder,
          name,
          path,
          want,
        ]);
      }
    }
    rows([
      ["waits name", "src/my checks/a.ts", TS, { held: [["bun", "run", "$D/my checks/run.ts"]] }],
      // It may end in a slash of its own.
      ["waits name", "src/checks/a.ts", TS, "bun run ${ROOT}checks/*.ts"],
      ["waits check", "checks/run.ts", "checks/run.ts", "bun run ${ROOT}checks/run.ts"],
      ["waits check", "src/run.ts", "src/run.ts", "bun run ${ROOT}run.ts"],
    ]);
  });

  test("a folder that is itself called as a variable is found by its path", () => {
    const literal = (line: string): Around => ({ own: [argvOf(line)] });
    for (const [path, list, line] of [
      ["src/$id/verify.ts", TS, "bun run src/$id/verify.ts"],
      ["src/$id/a.check.ts", TS, "node --test src/$id/*.check.ts"],
    ] as const) {
      expect(answer(path, list, { held: [argvOf(line)] })).toBe("waits check");
      expect(answer(path, list, literal(line))).toBe("waits own-check");
    }
    rows([
      ["waits name", "src/$id/a.ts", TS, "node --test src/$id/*.ts"],
      ["waits name", "src/$id/a.ts", TS, "node src/$id/verify.ts"],
      ["waits name", "src/a/$id/a.ts", TS, { held: sh("ls 'src/$id/' && ls") }],
    ]);
  });

  test("a file at the top waits for good when a held-out check uses its name", () => {
    for (const at of [
      "",
      "./",
      "docs/",
      "docs/../",
      "../app/",
      "*/",
      "/srv/app/",
      "~/app/",
      "C:/app/",
      "$DIR/",
      "$DIR/docs/",
      '"$HOME"/app/',
      "/home/$USER/app/",
      "${ROOT}app/",
      "$(pwd)/",
      "'/srv/my app/",
      "^/",
      "!../app/",
    ]) {
      for (const [path, name] of [
        ["verify.ts", "verify.ts"],
        ["verify-a.ts", "verify-*.ts"],
        ["_config.yml", "_config.yml"],
      ] as const) {
        const held = sh(`bun run ${at}${name}${at.startsWith("'") ? "'" : ""}`);
        expect([held, answer(path, [path], { held })]).toEqual([held, "waits check"]);
        expect(mergeListProblems(listOf([path], { held }))).toHaveLength(1);
      }
    }
    expect(answer("verify.ts", ["verify.ts"], { held: [argvOf("npx jest ^verify\\.ts$")] })).toBe(
      "waits check",
    );
    // Not when only the end of a name is the same.
    rows([
      ["goes on", "verify.ts", "verify.ts", "bun run docs/a-verify.ts"],
      ["goes on", "verify.ts", "verify.ts", "bun run docs/verify.tsx"],
    ]);
  });

  test("a file that only shares its name with one in another folder waits until it is spelled", () => {
    rows([
      ["waits name", "src/verify.ts", TS, "bun run other/verify.ts"],
      ["goes on", "src/verify.ts", "src/verify.ts", "bun run other/verify.ts"],
      ["goes on", "lib/a.check.mjs", "lib/a.check.mjs", "node --test src/**/*.check.mjs"],
      ["waits name", "lib/a.check.mjs", "lib/**/*.mjs", "node --test src/**/*.check.mjs"],
      ["waits check", "src/verify.ts", "src/verify.ts", "bun run */verify.ts"],
      // Behind a variable with another ending or none, too.
      ...["$DIR/", "${DIR}/", '"$DIR"/'].flatMap((at) =>
        ["verify", "verify.js", "verify.ts"].flatMap(
          (name) =>
            [
              ["waits name", "x/run/verify.ts", "x/run/*.ts", { held: sh(`${at}run/${name}`) }],
              ["goes on", "x/run/verify.ts", "x/run/verify.ts", { held: sh(`${at}run/${name}`) }],
            ] as const,
        ),
      ),
      // A name alone calls it with any ending, or none.
      ...["$DIR/", "${DIR}/", '"$DIR"/', "cd src/a && ./", "cd src/a && bun "].flatMap((at) =>
        ["verify", "verify.js"].flatMap(
          (name) =>
            [
              ["waits name", "src/a/verify.ts", TS, { held: sh(`${at}${name}`) }],
              ["goes on", "src/a/verify.ts", "src/a/verify.ts", { held: sh(`${at}${name}`) }],
            ] as const,
        ),
      ),
      ["goes on", "src/a/verify.ts", TS, "bun run lib/verify.js"],
      ["waits name", "src/a/dates.verify.ts", TS, "npx acme dates.verify"],
      ["goes on", "src/a/x.ts", TS, "bun test ./src"],
      ["waits name", "src/tools/a.ts", TS, { held: sh("bun ${ROOT}tools/run.ts") }],
      ["goes on", "src/a/b.ts", "src/a/b.ts", { held: sh("bun $D/a.b.ts") }],
    ]);
  });

  test("a name behind a command, or one a shell works out further, always waits", () => {
    for (const folder of [
      "$(pwd)/",
      '"$(pwd)"/',
      "`pwd`/",
      "$(git rev-parse --show-toplevel)/",
      "$(dirname $DIR)/",
      "${DIR:-.}/",
      "${DIR%/*}/",
      "./",
      "../",
      "/",
      "",
    ]) {
      const held = sh(`bun run ${folder}verify.ts`);
      expect([held, answer("src/verify.ts", ["src/verify.ts"], { held })]).toEqual([
        held,
        "waits check",
      ]);
      expect(mergeListProblems(listOf(["src/verify.ts"], { held }))).toHaveLength(1);
      // A variable beside it takes nothing back.
      for (const both of [
        `ls ${folder}verify-*.ts $D/verify-*.ts`,
        `ls $D/verify-*.ts ${folder}verify-*.ts`,
      ]) {
        const said = answer("src/verify-a.ts", ["src/verify-a.ts"], { held: sh(both) });
        expect([both, said]).toEqual([both, "waits check"]);
      }
      const pattern = sh(`bun run ${folder}verify-*.ts`);
      expect([pattern, answer("src/verify-a.ts", ["src/verify-a.ts"], { held: pattern })]).toEqual([
        pattern,
        "waits check",
      ]);
      expect([held, answer("verify.ts", ["verify.ts"], { held })]).toEqual([held, "waits check"]);
      // A folder behind it is looked for below any folder.
      if (!/[)`}]/.test(folder)) continue;
      const run = sh(`bun run ${folder}verify/run.ts`);
      expect([run, answer("src/verify/a.ts", TS, { held: run })]).toEqual([run, "waits name"]);
      expect(answer("src/verify/a.ts", ["src/verify/*.ts"], { held: run })).toBe("goes on");
    }
  });

  test("a folder's name is looked up once, and each file gets the same answer", () => {
    const held = sh("ls $D/verify");
    const list = listOf(["packages/verify/src/**/*.ts", "tools/**/*.ts"], { held });
    const files = ["packages/verify/src/a.ts", "tools/verify/b.ts", "tools/verify/c.ts"];
    expect(
      mergeWaits(
        files.map((path) => ({ path })),
        list,
      ),
    ).toEqual({
      reason: "test_or_setup",
      files: files.slice(1).map((path) => ({ path, reason: "test_or_setup", cause: "name" })),
    });
  });

  test("a file with another path goes on", () => {
    rows([
      ["goes on", "src/dates.ts", TS, "bun run src/cli.ts check"],
      ["goes on", "checks.v1/a.ts", "checks.v1/**/*.ts", "node checks.v2/b.ts"],
      ["goes on", "src/mycli.ts", TS, "bun run src/cli.ts"],
      ["goes on", "src/a/cli.tsx", "src/**/*.tsx", "bun run src/cli.ts"],
      ["goes on", "src/tools/search.ts", TS, "node tools/verify.js"],
      ["goes on", "src/dates.ts", TS, "bun test src/dates.test.ts"],
      ["goes on", "src/verify.ts", "src/verify.ts", "node tools/verify"],
    ]);
  });

  test("a name that is only the end of a longer name in a check goes on", () => {
    rows([
      ["goes on", "src/config.ts", TS, "npx playwright test --config playwright.config.ts"],
      ["goes on", "src/config.ts", TS, "npx vitest --config=tools/vitest.config.ts"],
      ["goes on", "src/config.ts", TS, "npx jest ^playwright\\.config\\.ts$"],
      ["goes on", "src/dates.ts", TS, "bun run acceptance/verify-dates.ts"],
      ["goes on", "src/dates.ts", TS, "bun run acceptance/verify_dates.ts"],
      ["goes on", "app/build.json", "app/**/*.json", "npx tsc -p tsconfig.build.json"],
      // A wildcard stands for the start of a longer name, too.
      ["goes on", "src/config.ts", TS, "npx playwright test acceptance/*.config.ts"],
      ["goes on", "src/check.ts", TS, "jest *.check.ts"],
      ["goes on", "src/check.ts", TS, "npx jest acceptance/.*\\.check\\.ts$"],
      ["goes on", "src/dates.ts", TS, "bun run *-dates.ts"],
      ["goes on", "src/dates.ts", TS, "bun run acceptance/verify?_dates.ts"],
      ["goes on", "src/dates.ts", TS, "bun run acceptance/[a-z]-dates.ts"],
      ["goes on", "src/dates.ts", TS, "bun run acceptance/{pay,sum}-dates.ts"],
      ["waits name", "src/dates.ts", TS, "bun run acceptance/*/dates.ts"],
      ["goes on", "src/dates.ts", "src/dates.ts", "bun run acceptance/*/dates.ts"],
      // A file at the top has its name alone for a path.
      ["goes on", "main.go", "main.go", "go run tools/verify-main.go"],
      // The name itself, whatever stands before it.
      ["waits name", "src/a/config.ts", TS, "bun run $D/config.ts"],
      ["waits name", "src/a/config.ts", TS, "bun run $D-/config.ts"],
      ["waits name", "src/a/config.ts", TS, "bun run x --config.ts"],
      ["waits name", "src/a/config.ts", TS, "npx jest ^config\\.ts$"],
      ["waits name", "src/a/_config.ts", TS, "sh _config\\.ts$"],
      ["waits name", "src/a/_config.ts", TS, "sh lib/_config.ts"],
      ["waits name", "src/a/config.ts", TS, "sh playwright.config.ts lib/config.ts"],
      // A whole path counts wherever it stands.
      ["waits name", "src/config.ts", TS, "bun run x-src/config.ts"],
      ["goes on", "src/config.ts", "src/config.ts", "bun run x-src/config.ts"],
    ]);
  });

  test("a program with no slash names nothing in the repository", () => {
    rows([
      ["goes on", "src/node/serve.ts", TS, "node --test tests/holdout"],
      ["goes on", "src/bun/serve.ts", TS, "bun test tests/holdout"],
      ["goes on", "src/bun.ts", TS, "bun test"],
      ["waits name", "tools/verify/lib.rb", "tools/**/*.rb", "./tools/verify/run.rb"],
    ]);
  });

  test("a folder its words name waits until an entry spells it", () => {
    const verify = "packages/verify/src/plan.ts";
    const spelled = [...PACKAGES, "packages/verify/src/**/*.ts"];
    for (const held of [
      [["bun", "test", "packages/verify"]],
      [["bun", "run", "--filter", "verify", "holdout"]],
      [["npx", "turbo", "run", "holdout", "--filter=verify"]],
      [["npm", "run", "holdout", "-w", "@acme/verify"]],
      [["cargo", "test", "-p", "verify"]],
      [["npx", "nx", "run", "verify:check"]],
      [["make", "-C", "packages/verify", "run"]],
      [["make", "-Cpackages/verify", "run"]],
      [["bun", "run", "packages/verify/run.ts"]],
      sh("$ROOT/packages/verify"),
      [["bun", "run", "--filter", "verify^...", "holdout"]],
      [["pnpm", "--filter", "verify...", "test"]],
      [["pnpm", "--filter", "...verify", "test"]],
      [["pnpm", "--filter", "...^verify", "test"]],
      [["pnpm", "--filter", "./packages/verify...", "test"]],
      [["pnpm", "--filter", "@acme/verify...", "test"]],
      [["npx", "turbo", "run", "verify#test"]],
      [["yarn", "workspaces", "run", "verify@workspace"]],
      [["make", "-sCtools/verify"]],
    ]) {
      expect([held, answer(verify, PACKAGES, { held })]).toEqual([held, "waits name"]);
      expect([held, answer(verify, spelled, { held })]).toEqual([held, "goes on"]);
      expect(answer("packages/api/src/plan.ts", PACKAGES, { held })).toBe("goes on");
    }
    rows([
      ["goes on", "src/dates.ts", TS, "bun test src"],
      ["goes on", "packages/api/src/a.ts", PACKAGES, "bun test packages/api/holdout"],
      ["waits name", "tools/my checks/a.sh", "tools/**/*.sh", { held: sh("ls $D/my\\ checks") }],
      // The first place that names the folder decides, whatever stands after it.
      [
        "waits name",
        "tools/verify/b.ts",
        "tools/**/*.ts",
        { held: sh("cd $D/verify && cat $D/verify/list") },
      ],
      // A longer word, and a name with more after it, say nothing about a folder.
      ["goes on", "src/type/a.ts", TS, "npx acme --type-check a_type"],
      ["goes on", "src/dates/a.ts", TS, "node lib/dates/b.ts $D/dates.v2 -x"],
      ["goes on", "src/dates/a.ts", TS, "npx acme lib/dates/*.sql"],
      ["goes on", "src/ts/a.ts", TS, "bun run src/cli.ts"],
      ["waits name", "packages/verify/src/a.ts", PACKAGES, "pnpm verify-all --filter verify..."],
      ["waits name", "packages/api/src/a.ts", PACKAGES, { held: sh("${ROOT}/api") }],
      ["goes on", "packages/api/src/a.ts", PACKAGES, { held: sh("${ROOT}/api-core") }],
      ["waits name", "tools/a/b/c.sh", "tools/**/*.sh", { held: sh("cd tools && ./a/b") }],
      ["waits name", "tools/a/b/c.sh", "tools/**/*.sh", { held: sh("cd tools && ./a/b/d.sh") }],
      ["waits name", "src/run/plan.ts", TS, "bun run holdout"],
      ["goes on", "src/run/plan.ts", "src/run/**/*.ts", "bun run holdout"],
      ["waits name", "internal/dates/a.go", "internal/**/*.go", "go test ./internal/dates/..."],
      ["goes on", "internal/money/a.go", "internal/**/*.go", "go test ./internal/dates/..."],
    ]);
  });

  test("the files right beside what a name with no ending names wait too", () => {
    const python = ["a/**/*.py"];
    rows([
      ["waits name", "a/b/__init__.py", python, "pytest a/b/holdout"],
      ["waits name", "a/b/__init__.py", python, "pytest a/b/holdout/*"],
      ["waits name", "m/a/doc.go", "m/**/*.go", "go test ./m/a/b/..."],
      ["waits name", "a/b/__init__.py", python, "python3 -m unittest a.b.holdout.test_a"],
      ["goes on", "a/b/c/d.py", python, "pytest a/b/holdout"],
      ["goes on", "a/c/__init__.py", python, "pytest a/b/holdout"],
      ["waits name", "tools/verify/lib.js", "tools/**/*.js", "node tools/verify/run.js"],
    ]);
  });

  test("one plain word is also a file's whole name, until an entry spells it", () => {
    for (const [path, starred, held] of [
      ["src/verify.js", "src/**/*.js", [["npm", "run", "verify"]]],
      ["src/bin/verify.rs", "src/**/*.rs", [["cargo", "run", "--bin", "verify"]]],
      ["src/verify.py", "src/**/*.py", [["python3", "-m", "verify"]]],
      ["src/acme/a.py", "src/**/*.py", [["pytest", "tests/holdout", "--cov=acme"]]],
      ["src/check.ts", "src/**/*.ts", [["bun", "run", "src/cli.ts", "check"]]],
    ] as const) {
      expect([path, answer(path, [starred], { held })]).toEqual([path, "waits name"]);
      expect([path, answer(path, [starred, path], { held })]).toEqual([path, "goes on"]);
    }
    rows([
      ["goes on", "src/verifier.js", JS, "npm run verify"],
      ["waits name", "src/my-api.ts", TS, "npx turbo run holdout --filter=*-api"],
    ]);
  });

  test("a file a word's pattern matches waits, with its folder listed", () => {
    rows([
      ["waits check", "src/dates.check.mjs", JS, "node --test src/**/*.check.mjs"],
      ["waits check", "src/Dates.CHECK.mjs", JS, "node --test src/**/*.check.mjs"],
      ["waits check", "src/dates.check.mjs", JS, "node --test src/**/*.Check.mjs"],
      ["waits check", "src/dates.check.mjs", JS, "node --test src\\**\\*.check.mjs"],
      ["waits check", "src/a/pay.acceptance.js", JS, "npx mocha src/**/*.acceptance.js"],
      ["waits check", "src/dates.check.mjs", JS, "node --files=src/**/*.check.mjs"],
      ["waits check", "src/dates.check.mjs", JS, "node --test src/**/*.check*"],
      ["waits check", "src/dates.check.mjs", JS, "node --test src/**/*.{check,verify}.mjs"],
      ["waits check", "src/dates.check.mjs", JS, "node --test src/**/*.{a,{check,b}}.mjs"],
      ["waits check", "src/a/verify1.mjs", JS, "node --test src/**/verify?.mjs"],
      ["waits check", "src/a/verify1.mjs", JS, "node --test src/**/verify[0-9].mjs"],
      ["waits check", "checks/verify-a.ts", "checks/**/*.ts", "bun run checks/verify-*.ts"],
      ["waits check", "checks/verify-a.ts", "checks/**/*.ts", "bun run $ROOT/checks/verify-*.ts"],
      [
        "waits check",
        "checks/verify-a.sh",
        "checks/**/*.sh",
        { held: sh("for f in ${ROOT}/checks/verify-*.sh; do sh $f; done") },
      ],
      [
        "waits check",
        "tools/checks/verify-a.sh",
        "tools/**/*.sh",
        { held: sh("cd tools && for f in checks/verify-*.sh; do sh $f; done") },
      ],
      [
        "waits check",
        "src/dates.check.mjs",
        "src/dates.check.mjs",
        "node --test src/**/*.check.mjs",
      ],
      ["goes on", "src/dates.mjs", JS, "node --test src/**/*.check.mjs"],
      ["goes on", "src/dates.ts", TS, { held: [["npx", "jest", "-t", "adds .* days"]] }],
    ]);
  });

  test("a folder a pattern matches, and the folder its files are in, wait until spelled", () => {
    rows([
      [
        "waits name",
        "app/web/acceptance/a.mjs",
        "app/**/*.mjs",
        "node --test app/*/acceptance/*.mjs",
      ],
      [
        "goes on",
        "app/web/acceptance/a.mjs",
        "app/*/acceptance/*.mjs",
        "node --test app/*/acceptance/*.mjs",
      ],
      [
        "waits name",
        "packages/api/acceptance/a.ts",
        "packages/**/*.ts",
        "npx vitest run packages/*/acceptance",
      ],
      [
        "waits name",
        "tools/checks/a.sh",
        "tools/**/*.sh",
        { held: sh("cd tools && for f in checks/*.sh; do sh $f; done") },
      ],
      ["waits name", "packages/api-core/src/a.ts", PACKAGES, "bun run --filter api-* check"],
      // The pattern says more than an ending of the folder's name, and not of the file's.
      ["waits name", "src/gen.d.v1/x.d", "src/**/*.d", "npx acme src/**/*.d*"],
      ["waits name", "src/api-client.ts", TS, "bun run --filter api-* check"],
      ["goes on", "src/api-client.ts", "src/api-client.ts", "bun run --filter api-* check"],
      // With a slash and no ending it names folders, wherever a file has that name.
      ["goes on", "src/api-client.ts", TS, "bun run --filter ./packages/api-* holdout"],
      ["goes on", "src/my-api.ts", TS, "bun run --filter ./packages/*-api holdout"],
      ["goes on", "src/a.check.ts", TS, "sh checks/*.check"],
      ["waits name", "packages/my-api/src/a.ts", PACKAGES, "bun run --filter ./packages/*-api x"],
      [
        "goes on",
        "packages/api-core/src/a.ts",
        "packages/api-core/src/**/*.ts",
        "bun run --filter api-* check",
      ],
    ]);
  });

  test("a pattern that says only a kind of file names none", () => {
    rows([
      ["goes on", "src/dates.ts", TS, "npx eslint src/**/*.ts"],
      ["goes on", "src/dates.ts", TS, "npx eslint src/**/*.ts*"],
      ["goes on", "src/dates.ts", TS, "npx eslint src/**/*.[jt]s"],
      ["goes on", "src/dates.ts", TS, "npx eslint *"],
      ["goes on", "src/dates.ts", TS, "npx eslint src/**"],
      ["goes on", "src/dates.ts", TS, "npx prettier --check **"],
      ["goes on", "src/dates.ts", TS, "npx vitest run tests/holdout/**"],
      ["goes on", "src/dates.ts", TS, "npx eslint packages/web/**"],
      ["goes on", "src/dates.ts", TS, own("npx eslint src/**", "npx prettier --check docs/**")],
      ["waits name", "packages/web/src/a.ts", PACKAGES, "npx eslint packages/web/**"],
      ["goes on", "packages/api/src/a.ts", PACKAGES, "npx eslint packages/web/**"],
      ["goes on", "src/dates.ts", TS, "npx prettier --check src/**/*.{ts,tsx}"],
      ["goes on", "docs/a/b.md", "docs/**/*.md", "npx markdownlint **/*.md"],
      ["goes on", "packages/api/src/a.ts", PACKAGES, "npx tsc -p packages/*/tsconfig.json"],
      ["goes on", "packages/api/src/a.ts", PACKAGES, "npx turbo run x --filter=./packages/*"],
    ]);
  });
});

describe("what one of the project's own checks names", () => {
  test("a file is covered only by an entry that is its whole path", () => {
    const own = [["bun", "build", "src/index.ts"]];
    const pattern = [["node", "--test", "src/**/*.check.mjs"]];
    rows([
      ["waits own-check", "src/index.ts", TS, { own }],
      ["waits own-check", "src/index.ts", "src/**/index.ts", { own }],
      ["waits own-check", "src/index.ts", "src/index*.ts", { own }],
      ["goes on", "src/index.ts", [...TS, "src/index.ts"], { own }],
      ["waits own-check", "checks/a.args", "checks/*.args", { own: [["java", "@checks/a.args"]] }],
      ["waits own-check", "src/dates.check.mjs", JS, { own: pattern }],
      ["goes on", "src/dates.check.mjs", "src/dates.check.mjs", { own: pattern }],
    ]);
  });

  test("its folders and its plain words leave nothing out, and a shorter name names no file", () => {
    rows([
      ["goes on", "src/dates.ts", TS, own("bunx biome check src", "npm run dates")],
      ["goes on", "src/dates.ts", TS, own("npx eslint src/**/*.ts")],
      ["goes on", "src/dates.mjs", JS, own("node --test src/**/*.check.mjs")],
      ["goes on", "src/api-client.ts", TS, own("bun run --filter api-* check")],
      ["goes on", "packages/api/src/a.ts", PACKAGES, own("npx tsc -p packages/api")],
      ["goes on", "packages/a/src/index.ts", PACKAGES, own("bun build src/index.ts")],
    ]);
  });
});

describe("whole changes", () => {
  /** What waits: the changed file, and the check that runs. The rest of the change is listed. */
  const WAITS: readonly (readonly [string, readonly string[]])[] = [
    ["scripts/holdout.ts", ["bun", "run", "scripts/holdout.ts"]],
    ["tests/holdout/a.test.ts", ["./scripts/check.sh", "tests/holdout"]],
    ["tools/holdout/check.sh", ["make", "-C", "tools/holdout", "run"]],
    ["tools/holdout/check.js", ["npm", "--prefix", "tools/holdout", "test"]],
    ["tests/holdout/run.pl", ["perl", "tests/holdout/run.pl"]],
    ["tests/holdout/a.test.mjs", ["node", "--test", "tests/holdout/*.test.mjs"]],
    ["tests/holdout/dates.test.ts", ["make", "test"]],
    ["Holdout/x.txt", ["make", "holdout"]],
    ["CI/local.make", ["make", "holdout"]],
    ["app/acceptance/holdout/dates.test.ts", ["bun", "test", "./e2e/holdout"]],
    ["tests/holdout/test_dates.py", ["python3", "-m", "unittest", "tests.holdout.test_dates"]],
    ["holdout/dates_test.go", ["go", "test", "example.com/app/holdout"]],
    ["tools/holdout/check.sh", ["make", "-Ctools/holdout", "run"]],
    ["verify/tests/h.rs", ["cargo", "test", "--manifest-path", "verify/Cargo.toml"]],
    ["support/setup.ts", ["bun", "test", "tests/holdout"]],
    ["postcss.config.js", ["npx", "vitest", "run", "tests/holdout"]],
    ["pytest.toml", ["pytest", "tests/holdout"]],
    ["tox.toml", ["pytest", "tests/holdout"]],
    [".config/nextest.toml", ["cargo", "nextest", "run"]],
    ["playwright.config.ts", ["npx", "playwright", "test"]],
    ["src/dates.test.ts", ["bun", "test"]],
    ["tests/difflib.py", ["pytest", "tests/holdout"]],
    ["tests/h.rs", ["cargo", "test"]],
    ["src/extra.test.js", ["npx", "jest", "workspace"]],
  ];

  test("one file off the list keeps the change waiting, whatever the check is", () => {
    for (const [path, argv] of WAITS) {
      const files = [{ path: "src/dates.ts" }, { path }];
      const said = mergeWaits(files, listOf(TS, { held: [argv] }));
      expect([path, said?.files.map((f) => f.path)]).toEqual([path, [path]]);
      const own = mergeWaits(files, listOf(TS, { own: [argv] }));
      expect([path, own?.files.map((f) => f.path)]).toEqual([path, [path]]);
    }
  });

  test("the same changes wait under a wide list", () => {
    const folders =
      "src app scripts tools packages support docs acme apps lib verify tests checks".split(" ");
    const kinds = "ts js mjs sh py rs go pl md json toml txt make".split(" ");
    const wide = folders.flatMap((d) => kinds.map((k) => `${d}/**/*.${k}`));
    for (const [path, argv] of WAITS) {
      const files = [{ path: "src/dates.ts" }, { path }];
      const said = mergeWaits(files, listOf(wide, { held: [argv] }));
      expect([path, said?.files.map((f) => f.path)]).toEqual([path, [path]]);
    }
  });

  test("ordinary changes go on under the list their owner would write", () => {
    /** The files a change has, the list, and the held-out check, each in words. */
    const FINE: readonly (readonly [files: string, mayChange: string, held: string])[] = [
      ["internal/dates/parse.go main.go", "internal/**/*.go main.go", "go test ./..."],
      ["acme/dates.py acme/util/__init__.py", "acme/**/*.py", "pytest tests/holdout"],
      ["shop/views.py shop/migrations/0002_add.py", "shop/**/*.py", "python manage.py test"],
      ["docs/guide/test.md docs/setup/one.png", "docs/**/*.md docs/**/*.png", "npm run build"],
      ["GETTING-STARTED.md CHANGELOG.md", "*.md", "bun test"],
      [
        "app/models/user.rb config/locales/en.yml",
        "app/**/*.rb config/locales/*.yml",
        "bin/rails test",
      ],
      ["src/main/java/com/acme/Dates.java", "src/main/**/*.java", "./gradlew test"],
      ["src/dates.rs crates/core/src/lib.rs", "src/**/*.rs crates/*/src/**/*.rs", "cargo test"],
      ["package.json bun.lock", "package.json bun.lock", "bun test"],
      ["uuid.go hash.go", "*.go", "go test ./..."],
      ["index.html style.css img/a.png", "*.html *.css img/**/*.png", "make check"],
      ["Sources/App/Dates.swift", "Sources/**/*.swift", "swift test"],
      ["src/app/app.routes.ts", "src/**/*.ts", "npx ng test --watch=false"],
      [".changeset/brave-lions.md", ".changeset/*.md", "bun test"],
      ["src/dates.ts", "src/**/*.ts", "bun x vitest run tests/holdout"],
    ];
    for (const [files, mayChange, held] of FINE) {
      const said = mergeWaits(
        files.split(" ").map((path) => ({ path, before: "100644", after: "100644" })),
        listOf(mayChange.split(" "), { held: [argvOf(held)] }),
      );
      expect([files, said]).toEqual([files, undefined]);
    }
  });
});

describe("mergeListProblems", () => {
  const says = (
    mayChange: readonly string[],
    around: Pick<Around, "held" | "prot"> = {},
  ): readonly string[] => {
    const { checks: _checks, ...list } = listOf(mayChange, around);
    return mergeListProblems(list).map((p) => `${p.key}[${p.index}] ${p.says}`);
  };
  const M = "permissions.delegation.merge.may_change: ";
  const P = "permissions.delegation.merge.protected_paths: ";

  test("nothing to say about a list that works", () => {
    expect(
      says(["src/**/*.ts", "docs/**/*.md", "CHANGELOG.md", "package.json"], {
        held: [["bun", "test", "tests/holdout"]],
        prot: ["src/billing", "test/**", ".github/**"],
      }),
    ).toEqual([]);
    for (const word of ["tests/holdout/**", "packages/web/**", "**"]) {
      const held = [["npx", "vitest", "run", word]];
      expect([word, says(["src/**/*.ts", "CHANGELOG.md"], { held })]).toEqual([word, []]);
    }
  });

  test("an entry that can't be read, at its key and place, in either list", () => {
    expect(says(["src/**/*.ts", "src/**"], { prot: ["infra", "a".repeat(201)] })).toEqual([
      `protected_paths[1] ${P}an entry has at most 200 characters.`,
      `may_change[1] ${M}"src/**" doesn't end in a kind of file. Add one, such as "src/**/*.ts". A file with no ending always waits for a person.`,
    ]);
    expect(says(["a".repeat(201)])).toEqual([
      `may_change[0] ${M}an entry has at most 200 characters.`,
    ]);
  });

  test("a repeat, in either way of writing its letters", () => {
    expect(says(["src/**/*.ts", "docs/a.md", "src/**/*.ts"])).toEqual([
      `may_change[2] ${M}"src/**/*.ts" is listed twice.`,
    ]);
    expect(says(["docs/gu\u00eda.md", "docs/gui\u0301a.md"])).toEqual([
      `may_change[1] ${M}"docs/gu\u00eda.md" is listed twice.`,
    ]);
  });

  test("an entry that could never apply, with why", () => {
    const always = "always waits for a person. Take it off the list.";
    const asTest =
      "reads as a test by its name. A change to a test always waits for a person. Take it off the list.";
    const held =
      "is named by a held-out check, and a merge never changes what a held-out check names. Take it off the list, or move that check to repositories.<name>.checks.";
    const covered =
      "is covered by protected_paths, so it would never apply. Take it off one of the two lists.";
    for (const entry of [".github/**/*.yml", "docs/AGENTS.md", "skills/**/*.md", "crewhaus.yaml"]) {
      expect(says([entry])).toEqual([`may_change[0] ${M}"${entry}" ${always}`]);
    }
    for (const entry of [
      "tests/**/*.ts",
      "src/e2e/**/*.ts",
      "src/spec.ts",
      "spec/openapi.yaml",
      "src/**/*.test.ts",
      "src/job_spec.py",
    ]) {
      expect(says([entry])).toEqual([`may_change[0] ${M}"${entry}" ${asTest}`]);
    }
    expect(says([".changeset/.a-*.md"])).toEqual([
      `may_change[0] ${M}".changeset/.a-*.md" has a * in a name that starts with a dot. Write that name in full.`,
    ]);
    for (const [entry, word] of [
      ["src/verify.ts", "src/verify.ts"],
      ["src/verify.ts", "./src/verify"],
      ["src/**/*.check.mjs", "src/**/*.check.mjs"],
      ["src/dates.check.mjs", "src/**/*.check.mjs"],
    ] as const) {
      expect(says([entry], { held: [["node", word]] })).toEqual([
        `may_change[0] ${M}"${entry}" ${held}`,
      ]);
    }
    for (const [entry, prot] of [
      ["src/billing/**/*.ts", "src/billing"],
      ["src/billing.ts", "src/billing"],
      ["src/**/*.ts", "src"],
    ] as const) {
      expect(says([entry], { prot: [prot] })).toEqual([`may_change[0] ${M}"${entry}" ${covered}`]);
    }
  });

  test("an entry some file could apply to is not refused, whatever letters a check holds", () => {
    for (const word of [
      "x",
      "q",
      "xx",
      "src/**/x*.mjs",
      "src/**/*x.mjs",
      "src/**/q*.mjs",
      "src/**/*.check.mjs",
      "src/**/*.mjs",
      "vitest",
      "src/**/x*.mjs q",
      "src/**/q*.mjs x",
    ]) {
      const held = [["bun", "x", ...argvOf(word)]];
      expect([word, says(["src/**/*.mjs"], { held })]).toEqual([word, []]);
    }
  });

  test("one protected path that can't be read is said once, not at every entry", () => {
    expect(says(["src/**/*.ts", "docs/**/*.md"], { prot: ["infra/"] })).toEqual([
      `protected_paths[0] ${P}"infra/" ends in a slash. Leave it off: "src/billing" already covers everything below it.`,
    ]);
  });
});

describe("mergeListNotes", () => {
  const notes = (
    mayChange: readonly string[],
    held: readonly (readonly string[])[],
    prot: readonly string[] = [],
  ) => mergeListNotes({ mayChange, protectedPaths: prot, heldOutChecks: held });
  const HOLDOUT = [["bun", "test", "tests/holdout"]];

  test("the entries that name setup files", () => {
    expect(
      notes(
        [
          "src/**/*.ts",
          "CHANGELOG.md",
          "logo.png",
          "package.json",
          "main.go",
          "packages/*/*.config.ts",
          "scripts/**/*.ts",
          "src/skills/**/*.ts",
          "docs/setup/**/*.md",
        ],
        HOLDOUT,
      ),
    ).toEqual({
      setup: ["package.json", "main.go", "packages/*/*.config.ts", "scripts/**/*.ts"],
      held: [],
      words: [],
    });
  });

  test("the files, folders and patterns a held-out check names that the list would reach", () => {
    const held = (mayChange: readonly string[], ...argv: readonly (readonly string[])[]) =>
      notes(mayChange, argv).held;
    expect(held(TS, ["bun", "run", "src/cli.ts"])).toEqual(["src/cli.ts"]);
    expect(held(TS, ["bun", "run", "src/cli/index.ts"])).toEqual(["src/cli"]);
    expect(held(["Sources/**/*.swift"], ["swift", "Sources/Verify/main.swift"])).toEqual([
      "Sources/Verify",
    ]);
    expect(held(["internal/**/*.go"], ["go", "test", "./internal/dates/..."])).toEqual([
      "internal/dates",
    ]);
    expect(
      held(["internal/**/*.go", "internal/dates/**/*.go"], ["go", "test", "./internal/dates/..."]),
    ).toEqual([]);
    expect(held(JS, ["node", "--test", "src/**/*.check.mjs"])).toEqual(["src/**/*.check.mjs"]);
    expect(held(["app/**/*.mjs"], ["node", "--test", "app/*/acceptance/*.mjs"])).toEqual([
      "app/*/acceptance",
    ]);
    expect(held(["tools/**/*.sh"], ["sh", "-c", "cd tools && sh verify.sh"])).toEqual([
      "verify.sh",
    ]);
    // A file named with no folder is found in any folder, so no entry can include it.
    for (const said of ["./verify.ts", "verify.ts"]) {
      const at = notes(TS, [["bun", "run", said]]);
      expect([said, at.held, at.words]).toEqual([said, ["verify.ts"], ["run"]]);
      const spelled = answer("src/a/verify.ts", ["src/a/verify.ts"], {
        held: [["bun", "run", said]],
      });
      expect([said, spelled]).toEqual([said, "waits check"]);
    }
    // A pattern that says only a kind of file names none, or it would name the whole list.
    const eslint = notes(TS, [["npx", "eslint", "src/**/*.ts"]]);
    expect([eslint.held, eslint.words]).toEqual([[], ["eslint"]]);
    expect(held(TS, ["cat", "src/verify/deep", "src/verify"])).toEqual(["src/verify"]);
    // Shortest first; what the list never reaches, and what always waits, is not there.
    expect(
      held(
        ["src/**/*.ts", "tools/**/*.ts"],
        ["bun", "run", "tools/deep/verify/run.ts"],
        ["bun", "run", "src/cli.ts"],
        ["bun", "run", "lib/other.ts"],
        ["bun", "test", "src/dates.test.ts"],
        ["cat", "src/.crewhaus/a.ts"],
      ),
    ).toEqual(["src/cli.ts", "tools/deep/verify"]);
    expect(notes(TS, [["bun", "run", "src/billing/a.ts"]], ["src/billing"]).held).toEqual([]);
    // However the words around a path are written.
    expect(held(TS, ["npx", "playwright", "test", "^src/checkout\\.flow\\.ts$"])).toEqual([
      "src/checkout.flow.ts",
    ]);
    expect(held(TS, ["npx", "jest", "!src/run.ts"])).toEqual(["src/run.ts"]);
    expect(held(["my src/**/*.ts"], ["sh", "-c", "bun $D/my\\ src/run.ts"])).toEqual([
      "my src/run.ts",
    ]);
    for (const line of ["bash 'src/my flow.ts'", "bash src/my\\ flow.ts"]) {
      const all = ["flow.ts", "src/my", "src/my flow.ts"];
      expect([line, held(TS, ["bash", "-c", line])]).toEqual([line, all]);
    }
  });

  test("the plain words of a held-out check, as written, when an entry has a *", () => {
    const words = (mayChange: readonly string[], ...argv: readonly (readonly string[])[]) =>
      notes(mayChange, argv).words;
    const python = ["pytest", "tests/holdout", "--cov=Acme"];
    expect(words(["src/**/*.py"], python)).toEqual(["Acme"]);
    expect(words(["src/acme/**/*.py"], python)).toEqual([]);
    expect(words(["src/a.py"], python)).toEqual([]);
    expect(words(TS, ["npx", "ng", "test", "app"])).toEqual(["app", "ng"]);
    expect(words(PACKAGES, ["bun", "run", "--filter", "api-*", "check"])).toEqual([
      "api-*",
      "check",
      "run",
    ]);
    // After them, the name each longer path ends in: it waits in any other folder too.
    expect(words(TS, ["bun", "run", "src/cli.ts", "check"])).toEqual(["check", "run", "cli.ts"]);
    expect(words(TS, ["bun", "run", "lib/cli.py"])).toEqual(["run"]);
    // Only the whole name: no end of it, and no name that reads as a test or a setup file.
    expect(words(TS, ["bun", "$D/verify-dates.ts"])).toEqual(["verify-dates.ts"]);
    expect(words(TS, ["bun", "$D/dates.spec.ts", "$D/vite.config.ts"])).toEqual([]);
    expect(words(["src/**/*.sh"], ["sh", "-c", "bash $D/verify.sh"])).toEqual([
      "bash",
      "verify.sh",
    ]);
    for (const folder of ["$D/", "${D}/", '"$D"/']) {
      const said = notes(["src/**/*.sh"], [["sh", "-c", `bash ${folder}verify.sh`]]);
      expect([folder, said.held, said.words]).toEqual([folder, [], ["bash", "verify.sh"]]);
      // What comes after it is a path, and waits whatever the list says.
      const checks = [["sh", "-c", `bash ${folder}checks/verify.sh`]];
      expect(notes(["checks/**/*.sh"], checks).held).toEqual(["checks/verify.sh"]);
    }
    // A name that always waits is there once.
    const inFolder = ["sh", "-c", "cd tools && sh verify.sh"];
    expect(words(["tools/**/*.sh"], inFolder)).toEqual(["cd", "sh"]);
    for (const word of ["verify...", "...verify", "verify^...", "verify#test", "-sCtools/verify"]) {
      expect([word, words(PACKAGES, ["pnpm", word])]).toEqual([word, ["verify"]]);
    }
    expect(words(TS, ["npx", "acme", "--type-check", "dates/b.py"])).toEqual(["acme"]);
    // A folder that is looked for below any folder.
    expect(words(TS, ["acme", "lib/dates/b.py"])).toEqual(["lib/dates"]);
    for (const said of ["dates/*.py", "**/dates/*.py", "$D/dates/*.py"]) {
      expect([said, words(TS, ["acme", said])]).toEqual([said, ["dates"]]);
    }
    // A folder behind a variable is looked for below any folder, and a pattern's name in any.
    for (const folder of ["$D/", "${D}/", '"$D"/']) {
      for (const [said, more] of [
        ["dates/b.py", ["dates"]],
        ["dates/*.ts", ["dates"]],
        ["a/dates/**/*.ts", ["a/dates"]],
        ["src/b.py", []],
        ["api-*/b.py", ["api-*"]],
        ["verify-*.ts", ["verify-*.ts"]],
      ] as const) {
        const { words: all } = notes(TS, [["sh", "-c", `acme ${folder}${said}`]]);
        expect([folder, said, all]).toEqual([folder, said, ["acme", ...more]]);
      }
    }
    expect(words(TS, ["acme", "$(pwd)/dates/b.py"])).toEqual(["pwd", "dates"]);
    expect(words(TS, ["acme", "$(pwd)/api-*/b.py", "api-*/b.py"])).toEqual(["pwd", "api-*"]);
    // What the list reaches from the top is said there, once.
    const dates = notes(TS, [["acme", "$D/src/dates/b.py"]]);
    expect([dates.held, dates.words]).toEqual([["src/dates"], []]);
    expect(words(TS, ["bun", "run", "checks/verify-*.ts"])).toEqual([
      "run",
      "checks",
      "verify-*.ts",
    ]);
    expect(words(TS, ["acme", "checks/verify.ts*"])).toEqual(["checks", "verify.ts*"]);
    // One the list can't reach, one it names, one that says only a kind of file, and folders.
    expect(words(TS, ["acme", "checks/verify-*.py", "checks/*.ts", "checks/api-*"])).toEqual([
      "checks",
      "checks/api-*",
    ]);
    expect(words([...TS, "src/verify-*.ts"], ["acme", "checks/verify-*.ts"])).toEqual(["checks"]);
    expect(words(["src/**/a*.ts"], ["acme", "checks/*.ts"])).toEqual(["checks"]);
    // Of a command line only its names, and a folder with a blank where it is a word of its own.
    for (const [argv, all] of [
      [
        ["sh", "-c", "acme run a/dates/b.py"],
        ["acme", "run", "a/dates"],
      ],
      [
        ["bash", "-c", "acme run dates/*.py"],
        ["acme", "run", "dates"],
      ],
      [
        ["sh", "-c", "acme $D/dates/run --ci lib"],
        ["acme", "lib", "dates/run", "run"],
      ],
      [
        ["sh", "-c", "acme $D/dates/run.ts --ci lib/a.ts"],
        ["acme", "a.ts", "dates", "run.ts"],
      ],
      [
        ["acme", "$D/my dates/run.py"],
        ["my", "my dates"],
      ],
    ] as const) {
      expect([argv, words(TS, argv)]).toEqual([argv, [...all]]);
    }
    expect(words(TS, ["acme", "--xverify.t*"])).toEqual([]);
    expect(words([...TS, "src/a/dates/*.ts"], ["acme", "$D/a/dates/b.py"])).toEqual([]);
    const verify = notes(TS, [["acme", "verify-*.ts"]]);
    expect([verify.held, verify.words]).toEqual([["verify-*.ts"], []]);
    // Not an option, a word with no letter, a dotted name, a test or a setup name.
    expect(words(TS, ["bun", "--verbose", "3", ".hidden", "e2e", "holdout", "x"])).toEqual(["x"]);
  });
});
