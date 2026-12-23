import { describe, expect, test } from "bun:test";
import {
  MOST_GLOB_STARTS,
  globClimbs,
  globFixedStart,
  globNamesOthers,
  globOtherReadings,
  globStarts,
  globTellsFirstName,
} from "./index";

/** Each pattern with what `globClimbs` says of it. */
const climbing = (patterns: string[]): Record<string, boolean> =>
  Object.fromEntries(patterns.map((pattern) => [pattern, globClimbs(pattern)]));
const all = (patterns: string[], climbs: boolean): Record<string, boolean> =>
  Object.fromEntries(patterns.map((pattern) => [pattern, climbs]));

describe("globFixedStart", () => {
  test("the directory part written before the first wildcard, bracket or brace", () => {
    expect(
      Object.fromEntries(
        [
          "src/**",
          "src/a*/b",
          "src/app.?s",
          "src/[ab]/x",
          "a/b/{c,d}/**",
          "../**",
          "./**",
          "/**",
          "/abs/**",
          "C:\\abs\\*.ts",
          "a/@(b)/**",
          "a/+(b|c)/x",
          "a/!(b)",
          "../(a|b)/*",
          "a/b(c)?/d",
          "a/b|c/*",
          "../!a/*",
        ].map((pattern) => [pattern, globFixedStart(pattern)]),
      ),
    ).toEqual({
      "src/**": "src/",
      "src/a*/b": "src/",
      "src/app.?s": "src/",
      "src/[ab]/x": "src/",
      "a/b/{c,d}/**": "a/b/",
      "../**": "../",
      "./**": "./",
      "/**": "/",
      "/abs/**": "/abs/",
      "C:\\abs\\*.ts": "C:\\abs\\",
      "a/@(b)/**": "a/",
      "a/+(b|c)/x": "a/",
      "a/!(b)": "a/",
      "../(a|b)/*": "../",
      "a/b(c)?/d": "a/",
      "a/b|c/*": "a/",
      "../!a/*": "../",
    });
  });

  test("`.` when no name is left before it, and the whole pattern when it holds none", () => {
    for (const pattern of ["**/*.ts", "*", "{a,b}/**", "[ab].ts", "a*/b"]) {
      expect({ pattern, start: globFixedStart(pattern) }).toEqual({ pattern, start: "." });
    }
    for (const pattern of [".crewhaus/x", "a.ts", "../x", "a@b+c/e/x", ""]) {
      expect(globFixedStart(pattern)).toBe(pattern);
    }
  });
});

describe("globStarts", () => {
  /** The starts of a pattern, each with its rest, where the entries named are there. */
  const starts = (pattern: string, ...there: string[]) => {
    const read = globStarts(pattern, { isThere: (path) => there.includes(path) });
    expect(read.all).toBe(true);
    return read.starts.map(({ start, rest }) => [start, rest]);
  };

  test("the directory in front of the first name with a wildcard or a bracket, and the rest", () => {
    expect(starts("src/**/x")).toEqual([["src/", "**/x"]]);
    expect(starts("*")).toEqual([[".", "*"]]);
    expect(starts("a//./b*/c/")).toEqual([["a//./", "b*/c/"]]);
    expect(starts("/*")).toEqual([["/", "*"]]);
    // A `\\` belongs to its name.
    expect(starts("a/\\(b\\)/*", "a/\\(b\\)")).toEqual([
      ["a/", "\\(b\\)/*"],
      ["a/\\(b\\)/", "*"],
    ]);
    // One with no such name is a path.
    for (const path of ["src/a.ts", "../x/", "/"]) expect(starts(path)).toEqual([[path, ""]]);
    expect(starts("")).toEqual([[".", ""]]);
  });

  test("an entry with the very name a pattern writes is a start too, up to the next such name", () => {
    for (const name of [
      "(shop)",
      "[id]",
      "[id",
      "id]",
      "{a}",
      "{a",
      "a}",
      "a|b",
      "!x",
      "x!",
      "x(1)",
      "a*",
      "b?",
    ]) {
      const first = ["app/", `${name}/b/*.ts`];
      expect(starts(`app/${name}/b/*.ts`)).toEqual([first]);
      expect(starts(`app/${name}/b/*.ts`, `app/${name}`)).toEqual([
        first,
        [`app/${name}/b/`, "*.ts"],
      ]);
    }
    expect(starts("(a)/b/[c]/d/{e,f}", "(a)", "(a)/b/[c]")).toEqual([
      [".", "(a)/b/[c]/d/{e,f}"],
      ["(a)/b/", "[c]/d/{e,f}"],
      ["(a)/b/[c]/d/", "{e,f}"],
    ]);
    // One that is not there is matched, and so is every name after it.
    expect(starts("(a)/b/[c]/*", "(a)/b/[c]")).toEqual([[".", "(a)/b/[c]/*"]]);
    // With each of them there, the pattern is a path as well.
    expect(starts("app/(shop)/x", "app/(shop)")).toEqual([
      ["app/", "(shop)/x"],
      ["app/(shop)/x", ""],
    ]);
    expect(starts("(a)", "(a)")).toEqual([
      [".", "(a)"],
      ["(a)", ""],
    ]);
  });

  test("its first characters are read as they are", () => {
    const own = "/home/(work)/[ws]";
    const from = (pattern: string) =>
      globStarts(pattern, { isThere: () => false }, own.length).starts.map(({ start }) => start);
    expect(from(`${own}/src/*`)).toEqual([`${own}/src/`]);
    expect(from(`${own}/(a)/*`)).toEqual([`${own}/`]);
  });

  test("it says when there are more than the most, and looks no further", () => {
    const asked = (names: number) => {
      let asks = 0;
      const isThere = () => {
        asks++;
        return true;
      };
      const { starts, all } = globStarts(`${"(a)/".repeat(names)}x`, { isThere });
      return { starts: starts.length, all, asks };
    };
    // The path as a whole is the last one.
    const most = MOST_GLOB_STARTS;
    expect(asked(most - 1)).toEqual({ starts: most, all: true, asks: most - 1 });
    for (const names of [most, most + 1, 100_000]) {
      expect(asked(names)).toEqual({ starts: most, all: false, asks: most });
    }
  });

  /**
   * The directories a pattern may be listed from, each with its rest, where the workspace holds
   * these entries, `lists` as it lists them: `undefined` where there may be others.
   */
  const listed = (pattern: string, entries: string[], lists = (names: string[]) => names) => {
    const names = (dir: string): string[] => {
      const at = dir === "." ? "" : dir.replace(/\/$/, "");
      return (dir === "/" ? [] : entries).flatMap((entry) => {
        const cut = entry.lastIndexOf("/");
        return entry.slice(0, Math.max(0, cut)) === at ? [entry.slice(cut + 1)] : [];
      });
    };
    const { starts, all } = globStarts(pattern, {
      isThere: (path) => entries.includes(path.replace(/^\.\//, "")),
      namesIn: (dir) => lists(names(dir)),
    });
    return all ? starts.map(({ start, rest }) => `${start} ${rest}`) : undefined;
  };
  /** Every path below, as the rest of a pattern whose own text does not tell. */
  const BELOW = "{**,.*}";

  test("an entry is a start by any name that differs in what a library may leave out", () => {
    const named = [
      "it",
      "'it'",
      '"it"',
      "`it`",
      "i't",
      "\\it",
      "it\\",
      "\u200bit",
      "i\u00a0t",
      " it",
    ];
    const others = ["its", "i t", "i-t", "t", "src"];
    for (const written of [...named.slice(1), '"i"t', "\\i\\t", "'\\i`t"]) {
      const from = listed(`${written}/x/*`, [...named, ...others]) ?? [];
      expect({ written, from: new Set(from) }).toEqual({
        written,
        from: new Set([
          ...named.map((name) => `${name}/x/ *`),
          // Nothing is left of the first name here, and the second is not there.
          ...(written === "'\\i`t" ? ["/i`t/x/ *"] : []),
        ]),
      });
      // Below a directory as well, where a space in front is part of the name.
      const below = listed(
        `a/${written}/*`,
        [...named, ...others].map((name) => `a/${name}`),
      );
      expect({ written, from: below?.length }).toEqual({
        written,
        from: written === " it" ? 1 : named.length,
      });
    }
    // A volume may take these for one, and a name without any of them is looked for as it is.
    expect(listed("'CAFÉ'/*", ["cafe\u0301", "café", "cafe"])).toEqual([
      "cafe\u0301/ *",
      "café/ *",
    ]);
    for (const [written, entry] of [
      ["stra\u00dfe", "stra\u1e9ee"],
      ["sa", "\u017fa"],
      ["\u1fb3\u0301", "\u1fb4"],
    ] as const) {
      expect(listed(`'${written}'/*`, [entry])).toEqual([`${entry}/ *`]);
    }
    expect(listed("src/a b/*", ["src/a b", "src/'a b'"])).toEqual(["src/a b/ *"]);
    expect(listed("(a)/*", ["(a)", "'(a)'"])).toEqual([". (a)/*", "(a)/ *"]);
    expect(listed("(a)\\/*", ["(a)", "'(a)'"])).toEqual([". (a)\\/*", "(a)/ *", "'(a)'/ *"]);
  });

  test("a space at an end of the pattern may be left out, and one beside a `/` is part of its name", () => {
    expect(listed(" src/*", ["src", " src", "src "])).toEqual(["src/ *", " src/ *", "src / *"]);
    expect(listed("src/a /x/*", ["src/a", "src/a "])).toEqual(["src/a /x/ *"]);
    expect(listed("(a) /x", ["(a)", "(a) "])).toEqual([". (a) /x", "(a) /x "]);
    expect(listed("src/ a/x/*", ["src/a", "src/ a"])).toEqual(["src/ a/x/ *"]);
    // Behind an entry too, whether that name is there or not.
    expect(listed("(a)/ b/c", ["(a)"])).toEqual([". (a)/ b/c", "(a)/ b/c "]);
    expect(listed("'a'/ b/*", ["a", "a/b"])).toEqual(["a/ b/ *"]);
    expect(listed("a\\*b\\ c/*", ["a*b", "a*b/ c", "a*b/c"])).toEqual([
      ". a\\*b\\ c/*",
      "a*b/ c/ *",
    ]);
    expect(listed("src/a ", ["src/a", "src/a "])).toEqual(["src/a ", "src/a  "]);
  });

  test("what a rest with such a character lists is every path below, and an escape alone leaves it as it is", () => {
    expect(listed("a/*/'b'/x", [])).toEqual([`a/ ${BELOW}`]);
    expect(listed('a/{b,c}*"', [])).toEqual([`a/ ${BELOW}`]);
    expect(listed("a/* ", [])).toEqual([`a/ ${BELOW}`]);
    expect(listed("a/*\u200b/x", [])).toEqual([`a/ ${BELOW}`]);
    expect(listed("a/* /b", [])).toEqual(["a/ * /b"]);
    expect(listed("a/ */b", [])).toEqual(["a/  */b"]);
    expect(listed("a/\\(b\\)/\\*", [])).toEqual(["a/ \\(b\\)/\\*"]);
    // What comes before the rest is no part of it.
    expect(listed("'a'/*/x", ["a"])).toEqual(["a/ */x"]);
  });

  test("a `\\` ends a name as well, beside one that is an escape", () => {
    // fast-glob lists `c*a/b/x` for it.
    expect(listed("c\\*a\\b/x/*", ["c*a", "c*a/b"])).toEqual([". c\\*a\\b/x/*", "c*a/b/x/ *"]);
    expect(listed("a\\\\b\\(c\\)/*", ["a", "a/b", "a/b/(c)", "a/b(c)", "a\\b(c)"])).toEqual([
      ". a\\\\b\\(c\\)/*",
      "a\\b(c)/ *",
      "a/ b\\(c\\)/*",
      "a/b(c)/ *",
      "a/b/ (c\\)/*",
      "a/b/(c)/ *",
    ]);
    // In front of a name it is an escape, or a separator that `globOtherReadings` reads.
    expect(listed("\\(a)/*", ["(a)"])).toEqual([". \\(a)/*", "(a)/ *"]);
  });

  test("an escape that spells another character is matched, and may be a letter of the name", () => {
    expect(listed("\\x61b/*", ["x61b", "ab"])).toEqual([". \\x61b/*", "x61b/ *"]);
    expect(listed("a/\\w/*", ["a/w"])).toEqual(["a/ \\w/*", "a/w/ *"]);
    expect(listed("a/\\W/*", ["a/W"])).toEqual(["a/ \\W/*", "a/W/ *"]);
    expect(listed("a/\\c/*", ["a/c"])).toEqual(["a/c/ *"]);
  });

  test("beside a brace an escaped character is a `.` to one library", () => {
    const entries = ["src", "a.b", "a(b", "a/b"];
    expect(listed("a\\(b/{x,y}", entries)).toEqual([". a\\(b/{x,y}", "a(b/ {x,y}", "a.b/ {x,y}"]);
    expect(listed("a\\(b/*", entries)).toEqual([". a\\(b/*", "a(b/ *"]);
  });

  test("a name with nothing left is none: what follows starts in the same directory, or at the root", () => {
    expect(listed("src/''/x/*", ["src/x"])).toEqual(["src/x/ *"]);
    expect(listed("src/'.'/x/*", ["src/x"])).toEqual(["src/x/ *"]);
    expect(listed("src/'\u200b'/*", ["src/\u200b", "src/`"])).toEqual([
      "src/\u200b/ *",
      "src/`/ *",
      "src/ *",
    ]);
    // In front of all others it may leave an absolute path.
    expect(listed("''/etc/*", [])).toEqual(["etc/ *", "/etc/ *"]);
    expect(listed('"\\etc/*', [])).toEqual(['"\\etc/ *', "etc/ *", "/etc/ *"]);
    expect(listed("'.'/etc/*", [])).toEqual(["etc/ *"]);
    expect(listed("''", [])).toEqual([". "]);
    // Many of them in a row are one place.
    expect(listed(`src/${"''/".repeat(12)}x/*`, [])).toEqual(["src/x/ *"]);
    const quoted = listed(`src/${"'\\".repeat(12)}k/*`, ["src/k"]);
    expect(new Set(quoted)).toEqual(new Set(["src/k/ *"]));
  });

  test("a name that is not there is read on by its text, for a `..` that follows it", () => {
    expect(listed("'none'/../../*", [])).toEqual(["'none'/../../ *"]);
    expect(listed("a/'none'/no\\ne/../b", [])).toEqual(["a/'none'/no\\ne/../b "]);
    expect(listed("a\\q/../../*", ["a"])).toEqual(["a\\q/../../ *", "a/q/../../ *"]);
    expect(listed("a\\b/../../*", [])).toEqual([". a\\b/../../*", "a\\b/../../ *"]);
    // One that is there by another name is read on from that one, and one that is matched from none.
    expect(listed("'a'/../*", ["a"])).toEqual(["a/../ *"]);
    expect(listed("(a)/../*", [])).toEqual([". (a)/../*"]);
    expect(listed("'(a)'/../*", [])).toEqual([`. ${BELOW}`]);
  });

  test("an entry that a directory does not list is there by the name the system finds", () => {
    // A `..` is one of these, in quotes too.
    const unlisted = ["src/..", "src/.hidden", "src/.hidden/a"];
    const none = () => [];
    expect(listed("src/'..'/x/*", unlisted, none)).toEqual(["src/../x/ *"]);
    expect(listed("src/.\\.\\/*", unlisted, none)).toEqual(["src/../ *", "src/ *"]);
    expect(listed('src/".hidden"/*', unlisted, none)).toEqual(["src/.hidden/ *"]);
    expect(listed('src/".hidden"/*', ['src/".hidden"', ...unlisted], none)).toEqual([
      'src/".hidden"/ *',
      "src/.hidden/ *",
    ]);
    // With one that is listed, no other is asked for.
    expect(
      listed("src/'a'/*", ["src/`a`", "src/a"], (names) => names.filter((n) => n !== "a")),
    ).toEqual(["src/`a`/ *"]);
  });

  test("half a character pair is the mark the system reads it as, or nothing", () => {
    expect(listed("d/x\ud800/*", ["d/x", "d/x\ufffd", "d/y"])).toEqual(["d/x/ *", "d/x\ufffd/ *"]);
    expect(listed("d/\\y\udc00/{a,b}", ["d/y\ufffd"])).toEqual(["d/y\ufffd/ {a,b}"]);
  });

  test("where the names in a directory cannot be told, or are too many, there may be other starts", () => {
    const untold = (pattern: string) =>
      globStarts(pattern, { isThere: () => false, namesIn: () => undefined }).all;
    expect(untold("a/'b'/*")).toBe(false);
    expect(untold("a/\\b/*")).toBe(false);
    // A name that no library reads another way needs none of them.
    for (const pattern of ["a/(b)/*", "a/b/*", "*", "a b/*"]) expect(untold(pattern)).toBe(true);
    const alike = (count: number) =>
      Array.from({ length: count }, (_, i) => `${"'".repeat(i)}a`).map((name) => `d/${name}`);
    expect(listed("d/`a/*", alike(MOST_GLOB_STARTS - 1))).toHaveLength(MOST_GLOB_STARTS - 1);
    expect(listed("d/`a/*", alike(MOST_GLOB_STARTS))).toBeUndefined();
    // Nor is a name looked up that no volume holds, or that may end in too many places.
    expect(listed(`d/'${"a".repeat(4095)}/*`, [])).toHaveLength(1);
    expect(listed(`d/'${"a".repeat(4096)}/*`, [])).toBeUndefined();
    expect(listed(`d/${"a\\".repeat(64)}a/*`, [])).toHaveLength(1);
    expect(listed(`d/${"a\\".repeat(65)}a/*`, [])).toBeUndefined();
    expect(listed(`d/${"a".repeat(100_000)}/(a)/*`, [])).toHaveLength(1);
  });

  test("a directory is asked for its names by its path, and a list of them is read once", () => {
    const asked: string[] = [];
    let reads = 0;
    const names = new Proxy(["a", "b"], {
      get(list, key, self) {
        if (key === Symbol.iterator) reads++;
        return Reflect.get(list, key, self);
      },
    });
    const namesIn = (dir: string) => {
      asked.push(dir);
      return names;
    };
    globStarts("'a'/'b'/*", { isThere: () => false, namesIn });
    expect(asked).toEqual([".", "a/"]);
    for (let i = 0; i < 50; i++) globStarts(`'a'/'${i}'/*`, { isThere: () => false, namesIn });
    expect(reads).toBe(1);
  });

  test("a name may have other spellings where it holds one of these characters", () => {
    for (const pattern of ["a\\b", "'a'", '"', "a`", "\u00a0", "a\u200b/x", " a", "a ", "\ta"]) {
      expect({ pattern, others: globNamesOthers(pattern) }).toEqual({ pattern, others: true });
    }
    for (const pattern of [
      "a b",
      "a/ b /c",
      "(a)/[b]/*",
      "{a,b}",
      "é/ü",
      "",
      "a!b|c",
      "a-b_c.d+e@f",
    ]) {
      expect({ pattern, others: globNamesOthers(pattern) }).toEqual({ pattern, others: false });
    }
  });
});

describe("globOtherReadings", () => {
  test("a `\\` read as a separator, and dropped as an escape; none without one", () => {
    expect(globOtherReadings("src/a b/**")).toEqual([]);
    expect(globOtherReadings("..\\h\\angar/*")).toEqual(["../h/angar/*", "..hangar/*"]);
    // One `\` escaped by another is a `\`, too.
    expect(globOtherReadings("src/\\\\../*")).toEqual(["src//../*", "src/../*", "src/\\../*"]);
    expect(globOtherReadings("src/b\\\\q/*")).toEqual(["src/b/q/*", "src/bq/*", "src/b\\q/*"]);
  });

  test("an escape that is no name's own letter to some, and every escape beside a brace", () => {
    for (const spelled of ["\\w", "\\D", "\\b", "\\x68", "\\u0068", "\\150", "\\1"]) {
      const letters = spelled.slice(1);
      expect(globOtherReadings(`../${spelled}angar/*`)).toEqual([
        `..//${letters}angar/*`,
        `../${letters}angar/*`,
        "../?angar/*",
      ]);
    }
    expect(globOtherReadings("../\\h\\-/{a,b}")).toEqual([
      "..//h/-/{a,b}",
      "../h-/{a,b}",
      "../../{a,b}",
    ]);
  });

  test("without the spaces around it, and without quotes and characters that print nothing", () => {
    expect(globOtherReadings(" ../**")).toEqual(["../**"]);
    expect(globOtherReadings("'..'/a/{b,c}")).toEqual(["../a/{b,c}"]);
    for (const left of ['"', "'", "`", "\u00a0", "\u0000", "\u200b", "\ufeff", "\u202e"]) {
      expect({ left, reads: globOtherReadings(`se${left}crets/*`) }).toEqual({
        left,
        reads: ["secrets/*"],
      });
    }
    // A space inside a name is part of it, for every library.
    expect(globOtherReadings("' a b/*'")).toEqual([" a b/*"]);
  });
});

describe("globClimbs", () => {
  test("a range, or an escape a library drops, that spells a `..` or an absolute path", () => {
    for (const pattern of [
      "src/.{A..z..27}./x/**",
      "src/.{Z..a}./x",
      "{A..z..27}/srv/*",
      "src/{-..0}{-..0}/x",
      "src/{A..{z,b}}/x",
      "src/{.,b}\\\\./x/**",
      "src/{b,.}\\\\{a,.}/x",
      "src\\/.\\./x/*",
      "src/{,.}\\]/x",
      "src/.\\]/{a,b}",
      "src/{a,b}/\\\\.\\]/x",
      "src/*\\/\\.\\./x",
      "{\\/srv,src}/*",
      " {..,src}/x",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: true });
    }
  });

  test("a brace that has closed starts no later alternative", () => {
    for (const pattern of [
      "{src,lib}{,/**}",
      "{src,test}{.ts,/index.ts}",
      "{apps,packages}{,/*}/package.json",
      "{package.json,src{,/**}}",
      "{README.md,{src,lib}/**}",
      "{,packages/{a,b}/}**",
      "{src,v{1..3}{,/**}}",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: false });
    }
    // One whose own alternatives reach the start does.
    for (const pattern of ["{,a}{,b}/srv/*", "{a,{b,{,/srv}}}/*", "{a,{.,b}{.,c}}/x"]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: true });
    }
  });

  test("a plain range, a step, and an escaped character stay in the name they are part of", () => {
    for (const pattern of [
      "{a..c..2}/x",
      "{10..-5}/x",
      "{\u00e9..\u00fc..2}/x",
      "[x]{a..c..2}/x",
      "[x]{10..-5}/x",
      "app/\\[id\\]/{a,b}.ts",
      "{[...slug],x}/*",
      "app/{(..)photo,x}/*",
      "[x]{foo..,bar}/x",
      ".\\*",
      "app/\\[id\\]/**",
      "app/\\(group\\)/*.ts",
      "src/a\\ b/*.ts",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: false });
    }
  });

  test("brackets, groups and braces that do not pair up hide no `..`", () => {
    for (const pattern of [
      "src/{a},../..}/x/**",
      "src/{[,../..}/x/**",
      "src/{[a,../../b],c}/**",
      "src/{@(a,../..}/x/**",
      "src/{@(a|b,..}/x",
      "src/{a/[b,../..}/]/**",
      "src/{{a},..}/x",
      "src/{{a,b},../..}/x/**",
      "src/{a,b}},..}/{c,..}/x",
      "src/{x/y,..}/z",
      "a)/../x",
      "src/@(../x|a)/y",
      "{a},b/c,..}/x",
      "src/{,.}{.,}/x",
      "src/[.a][.]/x",
      "src/{.\\x,a}/y",
      "src/..{,a}/x",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: true });
    }
  });

  test("a leading brace with an absolute alternative leads out of the fixed start", () => {
    for (const pattern of [
      "{/srv,src}/**",
      "{src,/srv/x}/**",
      "{,/}srv/*",
      "{,a}/srv/*",
      "{a,{b,/srv}}/*",
      "{a},/srv}/*",
      "{\\srv,src}/**",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: true });
    }
    // An alternative that starts with a separator below a name is a path beneath it.
    for (const pattern of [
      "/srv/**",
      "{src,lib}/**",
      "src{,/**}",
      "{packages,apps}/*/src{,/**}",
      "?(src)/a/*",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: false });
    }
  });

  test("ordinary patterns stay beneath their fixed start", () => {
    for (const pattern of [
      "**/*.{test.ts,d.ts}",
      "src/{1..3}/*",
      "app/*/[...slug]/**",
      "app/[[...slug]]/page.{ts,tsx}",
      "app/[id]/(..)photo/*.tsx",
      "[.]github/**/[.]env",
      "{.github,.gitlab}/**/*.{yml,yaml}",
      "{.,src}/{.,lib}/*.ts",
      "{./src,./lib}/**",
      "**/{.git,node_modules}/**",
      "!(node_modules)/**",
      "**/.[!.]*",
      ".[^.]*",
      ".*",
      ".*/**",
      ".??*",
      "*.*.*",
      "?.?.?",
      "[0-9]*.[0-9]*.[0-9]*",
      "@types/**",
      "src/@scope/~x/$name/*",
      "src/(a|b)/*.ts",
      "app/(group)/**/*.{ts,tsx}",
      "app/(..)(..)photo/*.tsx",
      "app/{(...)photo,x}/*",
      "*.ts|*.js",
      "Max's notes/*.md",
      "src/{1..3}/{a..c}/{A..C}/x",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: false });
    }
  });

  test("only a character of a name proves that a segment is no `..`", () => {
    const patterns = [
      "a/*/..*/x",
      "a/*/..?/x",
      "a/*/..~/x",
      "a/*/~../x",
      "a/*/.;./x",
      "a/*/.. /x",
      "a/*/'..'/x",
      "a/{.,b}'.'/x",
      "a/{b,'.'`.`}/x",
      "a/*/.\u00a0./x",
      "a/*/.\u0000./x",
      "a/{b,c}/.\u200b.",
      "a/*/[.~]./x",
      "app/(..)/*.ts",
      "(a|..)/x/*",
      "a|../x/*",
      "a/..|b/*",
      "a|/srv/*",
      "{a},b|../c/*",
    ];
    expect(climbing(patterns)).toEqual(all(patterns, true));
    const names = ["a/*/..a/x", "a/*/..é/x", "a/*/..1/x", "a/*/.._/x", "a/*/..-/x"];
    expect(climbing(names)).toEqual(all(names, false));
  });

  test("a first name that begins with `..` leads out unless a character of a name follows", () => {
    const patterns = [
      "..*",
      "..*/a/*",
      "..?/a/*",
      "..{a,b}/x",
      "..(x|)/a/*",
      "..(?!x)/a/*",
      "..[/]a/*",
      ".../a/*",
      "../..(?!x)/a/*",
      "./..(?!x)/a/*",
      "a/../..(?!x)/b/*",
      "a/..//./..(?!x)/b/*",
      "..\n/a/*",
    ];
    expect(climbing(patterns)).toEqual(all(patterns, true));
    const stay = ["..a/*", "..\\a\\*.ts", "..\\*.ts", "..\\..\\a\\*.ts", "a/..(?!x)y/b/*"];
    expect(climbing(stay)).toEqual(all(stay, false));
  });

  test("a bracket hides no brace, and no alternative that stands after it", () => {
    const patterns = ["src/{a,[}]b/c,..}/x", "src/{a,[]}]b/c,..}/x", "src/{a,(})b/c,..}/x"];
    expect(climbing(patterns)).toEqual(all(patterns, true));
  });

  test("a drive's letter that starts an alternative", () => {
    const patterns = [
      "{C:/srv,src}/**",
      "{src,c:\\srv}/**",
      "{C,D}:/srv/**",
      "{A..Z}:/srv/*",
      "[C]:/srv/*",
      "{src,{a,d:x}}/*",
    ];
    expect(climbing(patterns)).toEqual(all(patterns, true));
    const stay = ["C:/srv/{a,b}/**", "src/{a:b,c}/*", "{src:a,lib}/*", "src/{A..Z}/x"];
    expect(climbing(stay)).toEqual(all(stay, false));
  });

  test("a range between a capital and a small letter, or from a brace, may be any character", () => {
    const patterns = [
      "src/.{{A,b}..z..27}./x",
      "src/{{A,b}..z}/x",
      "src/{{A,b}..{z,c}}/x",
      "src/{A..z}/x",
      "src/{+..5}/x",
      "{z{a,b}!..}srv/*",
    ];
    expect(climbing(patterns)).toEqual(all(patterns, true));
  });

  test("a `..` at or after the first wildcard, however the pattern spells it", () => {
    for (const pattern of [
      "**/..",
      "**/../x/**",
      "src/**/../../x/**",
      "{..,src}/**",
      "src/{../../,}x/**",
      "a/{b/../../../c,d}/**",
      "a/{b,{c,..}}/x",
      ".{.,x}/**",
      "a/{.,b}{.,c}/x",
      "a/[.][.]/x",
      "a/[.].",
      "a/@(..|b)/x",
      "a/.?(.)/x",
      "a/\\.\\./x/**",
      "a\\*\\..\\x",
      "a/{b,c/../x",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: true });
    }
  });

  test("not a `..` before it, nor dots that are part of a name or a range", () => {
    for (const pattern of [
      "",
      "..",
      "../x",
      "../**",
      "../../x/*.ts",
      "src/../x/{a,b}/**",
      "..\\src\\*.ts",
      "src\\..\\lib\\*.ts",
      "**/*.{ts,tsx}",
      "src/{a,b}/..x/*",
      "src/*..ts",
      "src/*/...",
      "src/{1..3}/*",
      "{a..c}/x",
      "src/[a.]/x",
      "a/[.]/b",
      "src/.{env,git}/*",
    ]) {
      expect({ pattern, climbs: globClimbs(pattern) }).toEqual({ pattern, climbs: false });
    }
  });
});

describe("globClimbs, on a long pattern", () => {
  test("reads it once, whatever it is made of", () => {
    // Read again from each of its characters, any of these would take minutes.
    for (const part of ["a", ".", "/", "../", "{a,b}", "*"]) {
      expect(globClimbs(`\u4e00${part.repeat(300_000 / part.length)}`)).toBe(false);
    }
  });
});

describe("globTellsFirstName", () => {
  test("the first characters are a name's, a `*`, a brace of names, or leave paths out", () => {
    for (const pattern of [
      "src/**",
      "./src/*",
      ".github/*",
      "_a-1/é/*",
      "éa/*",
      "**/*.ts",
      "**",
      "*.ts",
      ".//**/{src,lib}/x",
      "{src,lib}/**",
      "{.a,b/*.c}/x",
      "{src,.lib/x*}/{*,a}",
      "a/@(b|c)/*",
      "!**/x",
      "!dist",
      "../x/**",
      "/a/b/**/*.ts",
      "C:/a/{b,c}/*",
      // One with no wildcard names one place.
      "",
      "..",
      "/a/b",
      "'a'/x",
    ]) {
      expect({ pattern, tells: globTellsFirstName(pattern) }).toEqual({ pattern, tells: true });
    }
    for (const pattern of [
      "?/x",
      "??/x",
      ".?/x",
      "..x/*",
      "(*)/x",
      "@(*)/x",
      "*(*)/x",
      "!(x)/y",
      "./!x/y",
      "**/??/x",
      "**//{a,?.}/x",
      "{a,b../$}{.,b}/x",
      "{a,*}/x",
      "{,*/}x",
      "{a,.*}/x",
      "{a,{b,c}}/x",
      "[!a]?/x",
      "'a'/*",
      "a|*/x",
      "a/(b)|*/x",
      "a/../??/x",
      "*)?/x",
      "a/((b)|c)/x",
      "/a/??/x",
      "../?/x",
      "\\W\\W/x",
      "a\\..\\??/x",
    ]) {
      expect({ pattern, tells: globTellsFirstName(pattern) }).toEqual({ pattern, tells: false });
    }
  });
});
