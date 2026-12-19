/** The clock moved forward: the preload that moves it. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);
const PRELOAD = join(ROOT, "scripts", "shifted-clock-preload.ts");
const DAY_MS = 86_400_000;

const scratch = mkdtempSync(join(tmpdir(), "shifted-clock-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function script(name: string, text: string): string {
  const file = join(scratch, name);
  writeFileSync(file, text);
  return file;
}

/** This environment without a clock of its own, so a test says exactly what it passes. */
function plainEnv(): Record<string, string | undefined> {
  const { SHIFT_DAYS: _shift, BUN_OPTIONS: _options, ...rest } = process.env;
  return rest;
}

// `performance` stays on the real clock, so the difference is the shift. Whole days, so the
// time a process takes to start never shows.
const SHIFT_OF = `Math.round((Date.now() - performance.timeOrigin - performance.now()) / ${DAY_MS})`;

describe("the preload", () => {
  const run = (file: string, env: Record<string, string>, args: string[] = []) => {
    // An outer preload adds itself to this environment too; the same file loads once.
    const out = Bun.spawnSync([process.execPath, ...args, file], {
      cwd: scratch,
      env: { ...plainEnv(), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: out.exitCode, out: out.stdout.toString(), err: out.stderr.toString() };
  };
  const options = `--preload=${PRELOAD}`;

  test("moves now and nothing else", () => {
    const file = script(
      "now.ts",
      `class Later extends Date {}
       const at = (ms: number) => Math.round((ms - performance.timeOrigin - performance.now()) / ${DAY_MS});
       console.log(JSON.stringify({
         now: at(Date.now()), made: at(new Date().getTime()), text: at(Date.parse(Date())),
         sub: at(new Later().getTime()), isSub: new Later() instanceof Later,
         epoch: new Date(0).toISOString(), parsed: Date.parse("2020-01-01T00:00:00Z"),
         utc: Date.UTC(2020, 0, 1), isDate: new Date() instanceof Date,
         same: new Date().constructor === Date, name: Date.name, length: Date.length,
       }));`,
    );
    const got = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options });
    expect(got.err).toBe("");
    expect(JSON.parse(got.out)).toEqual({
      now: 45,
      made: 45,
      text: 45,
      sub: 45,
      isSub: true,
      epoch: "1970-01-01T00:00:00.000Z",
      parsed: 1_577_836_800_000,
      utc: 1_577_836_800_000,
      isDate: true,
      same: true,
      name: "Date",
      length: 7,
    });
  });

  // Starts a dozen Bun processes, one after another.
  test("every child runs at the same shift, whatever environment it is given", () => {
    const child = script("child.ts", `console.log(${SHIFT_OF});`);
    const file = script(
      "parent.ts",
      `import cp, { execFile, execFileSync, execSync, fork, spawnSync } from "node:child_process";
       import { promisify } from "node:util";
       const bun = process.execPath;
       const child = ${JSON.stringify(child)};
       const own = { PATH: process.env["PATH"] };
       const read = async (p: { stdout: ReadableStream }) => (await new Response(p.stdout).text()).trim();
       const text = (b: unknown) => String(b).trim();
       const viaCallback = (...options: object[]) => new Promise((done) =>
         (execFile as Function)(bun, [child], ...options, (_e: unknown, out: string) => done(text(out))));
       const viaFork = (o: object) => new Promise((done) => {
         const p = fork(child, [], { ...o, silent: true });
         let out = "";
         p.stdout?.on("data", (d) => { out += d; });
         p.on("close", () => done(out.trim()));
       });
       console.log(JSON.stringify({
         spawn: await read(Bun.spawn([bun, child])),
         spawnOwn: await read(Bun.spawn([bun, child], { env: own })),
         spawnObject: await read(Bun.spawn({ cmd: [bun, child], env: own })),
         spawnSync: text(Bun.spawnSync([bun, child], { env: own }).stdout),
         shell: text(await Bun.$\`\${bun} \${child}\`.text()),
         node: text(spawnSync(bun, [child]).stdout),
         nodeOwn: text(spawnSync(bun, [child], { env: own }).stdout),
         nodeDefault: text(cp.spawnSync(bun, [child], { env: own }).stdout),
         execSync: text(execSync(bun + " " + child, { env: own })),
         execFileSync: text(execFileSync(bun, [child], { env: own })),
         callback: await viaCallback(),
         callbackOwn: await viaCallback({ env: own }),
         promised: text((await promisify(execFile)(bun, [child], { env: own })).stdout),
         fork: await viaFork({ env: own }),
         decided: text(Bun.spawnSync([bun, child], { env: { ...own, SHIFT_DAYS: "3" } }).stdout),
       }));`,
    );
    const everyWay = {
      spawn: "45",
      spawnOwn: "45",
      spawnObject: "45",
      spawnSync: "45",
      shell: "45",
      node: "45",
      nodeOwn: "45",
      nodeDefault: "45",
      execSync: "45",
      execFileSync: "45",
      callback: "45",
      callbackOwn: "45",
      promised: "45",
      fork: "45",
      decided: "3",
    };
    const viaEnvironment = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options });
    expect(viaEnvironment.err).toBe("");
    expect(JSON.parse(viaEnvironment.out)).toEqual(everyWay);
  }, 20_000);

  test("loaded from the command line alone, it still reaches the children", () => {
    const child = script("only-child.ts", `console.log(${SHIFT_OF});`);
    const file = script(
      "only-parent.ts",
      `console.log(Bun.spawnSync([process.execPath, ${JSON.stringify(child)}]).stdout.toString().trim());`,
    );
    const got = run(file, { SHIFT_DAYS: "45" }, [options]);
    expect(got.err).toBe("");
    expect(got.out.trim()).toBe("45");
  }, 20_000); // two Bun processes, one inside the other

  test("loaded twice it moves the clock once, and keeps the other words of BUN_OPTIONS", () => {
    const file = script(
      "twice.ts",
      `console.log(${SHIFT_OF}); console.log(Bun.spawnSync([process.execPath, "-e", "console.log(process.env.BUN_OPTIONS)"], { env: { BUN_OPTIONS: "--smol" } }).stdout.toString().trim());`,
    );
    const got = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options }, [options]);
    expect(got.err).toBe("");
    expect(got.out.trim().split("\n")).toEqual(["45", `--smol ${options}`]);
  }, 20_000); // two Bun processes, one inside the other

  test.each(["abc", "", " ", "Infinity", "1e99"])("refuses SHIFT_DAYS=%p", (shift) => {
    const got = run(script("refused.ts", `console.log("ran");`), {
      SHIFT_DAYS: shift,
      BUN_OPTIONS: options,
    });
    expect(got.err).toContain(`SHIFT_DAYS must be a number of days, not ${JSON.stringify(shift)}`);
    expect(got.out).toBe("");
    expect(got.code).not.toBe(0);
  });
});
