/**
 * What an environment file may give a variable: Bun's own reading is among the ones listed,
 * and what cannot be told says so and ends.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expanderOf, foldersNamed, readingsOf, settingsIn, valuesFrom } from "./rehearse-env";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "rehearse-env-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Every reading of `A` in a file. */
function readings(text: string): readonly string[] {
  const settings = settingsIn(text);
  const expand = expanderOf(valuesFrom(settings, {}));
  const own = settings.filter(({ name }) => name === "A");
  return own.flatMap(({ value }) => readingsOf(value)).flatMap((form) => expand(form).texts);
}

/** What `A` names as a folder, or what of it cannot be told: a variable, or a line. */
function folders(text: string, env: Readonly<Record<string, string>> = {}) {
  const found = foldersNamed([{ path: ".env", text }], ["A"], env);
  const [open] = found.flatMap((one) =>
    "open" in one ? [one.open] : "line" in one ? [one.line] : [],
  );
  return open ?? [...new Set(found.flatMap((one) => ("value" in one ? [one.value] : [])))];
}

const FILES: readonly string[] = [
  "A=plain",
  "A = spaced ",
  "export A=x",
  "A: colon",
  'A="q" # note',
  "A='q' # it's",
  "A=`q` # note",
  "A=a#b",
  "A=a #b",
  'A="a # b" # c',
  'A="one\ntwo=x\nthree" # c',
  "A='one\r\ntwo'",
  'A="one\\ntwo"',
  'A="open\nB=1',
  "A:\n next",
  "A=$B/x\nB=late",
  "A='${B}/x'\nB=late",
  "A=${NO:-other}/x",
  "A=${NO-other}/x",
  "A=\\$B\nB=late",
  'A="$B$B"\nB="$C"\nC=end',
  "A=a$1x",
  "A=a${9}b",
  "A=a${}b",
  "A=a${b",
  "A=a${b:-c",
  "A=a${b!c}d",
  "A=a$-b",
  "A=a$",
  "A=a$B$1\nB=q",
  "A='x'\"y\"",
  'A="x" ; n',
  'A="C:\\new"',
  "A=x B=2",
  "A=${A:-talks}",
  "A=$A/x",
];

describe("every form of a value", () => {
  test("holds the one Bun reads", async () => {
    writeFileSync(join(dir, "say.ts"), "console.log(JSON.stringify(process.env.A ?? null));");
    for (const text of FILES) {
      writeFileSync(join(dir, ".env"), `${text}\n`);
      const child = Bun.spawn([process.execPath, "--no-install", "say.ts"], {
        cwd: dir,
        env: { PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
      });
      const said = JSON.parse(await new Response(child.stdout).text()) as string | null;
      expect([text, typeof said]).toEqual([text, "string"]);
      const own = readings(`${text}\n`).map((form) => form.trim());
      expect({ text, own }).toEqual({ text, own: expect.arrayContaining([said?.trim()]) } as never);
    }
  }, 60_000);

  test("a text is read once, however many of its lines open a quote that none of them closes", () => {
    const asked = (lines: readonly string[]): number => {
      const real = RegExp.prototype.exec;
      let count = 0;
      RegExp.prototype.exec = function (this: RegExp, text: string) {
        count += 1;
        return real.call(this, text);
      };
      try {
        settingsIn(lines.join("\n"));
      } finally {
        RegExp.prototype.exec = real;
      }
      return count;
    };
    for (const line of ['  key: "value",', "A='it", "A=`x", 'A="x', "it's: 'a', // it's"]) {
      const few = asked(new Array(200).fill(line));
      expect(few).toBeGreaterThan(200);
      expect([line, asked(new Array(800).fill(line)) < 5 * few]).toEqual([line, true]);
    }
    // Nor does what is joined grow with every line that might begin it.
    const joined = settingsIn(`${'A="x\n'.repeat(4_000)}"`);
    const length = joined.reduce((sum, { value }) => sum + value.length, 0);
    expect(length).toBeLessThan(2 * 1024 * 1024);
  });

  test("what cannot be told is said: not set, a command, one that leads back to itself", () => {
    expect(folders("A=$B/x\nB=late\n")).toEqual(["$B/x", "late/x", "/x"]);
    expect(folders("B=soon\nA=$B/x\n")).toEqual(["$B/x", "soon/x"]);
    expect(folders("A=$B/x\n", { B: "outside" })).toEqual(["$B/x", "outside/x"]);
    expect(folders("A=${A:-x}\n")).toContain("x");
    expect(folders("A=${A:-x}\n", { A: "outside" })).toEqual(
      expect.arrayContaining(["x", "outside"]),
    );
    for (const [text, open] of [
      ["A=$B/x", "$B"],
      ["A=${B}/x", "${B}"],
      ['A="$(pwd)/x"', "$"],
      ["A=$(pwd)/x", 1],
      ["A=$B\nB=words-of-its-own$", "$"],
      ["A=$A/x", "$A"],
      ["A=$B\nB=$A", "$B"],
      ["A=a$1", "$1"],
      ["A=${1:-x}", "${1:-x}"],
      ['A="a${}"', "$"],
      ['A="${B:=x}"', "$B"],
      ['A="${B:-$C}"', "${B:-$C}"],
      ["B=1\nA='x'y", 2],
    ] as const) {
      expect([text, folders(text)]).toEqual([text, open]);
    }
  });

  test("values that name each other many times end, however many", () => {
    const chain = Array.from({ length: 40 }, (_, i) => `V${i}="$V${i + 1}$V${i + 1}$V${i}"`);
    expect(folders(["A=$V0", ...chain, "V40=x"].join("\n"))).toBeString();
    expect(folders(`A=${"$B".repeat(50_000)}\nB=x`)).toBe("$");
  }, 5_000);
});
