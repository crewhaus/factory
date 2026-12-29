import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { hideTypedInput } from "./hidden-input";

const before = { ...process.env };
let bin: string | undefined;
afterEach(() => {
  for (const name of ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "FROM_THE_FOLDER"]) {
    const was = before[name];
    if (was === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = was;
  }
  if (bin !== undefined) rmSync(bin, { recursive: true, force: true });
});

// Windows has no `stty`: nothing is started there, and typing is said not to be hidden.
test.if(process.platform !== "win32")(
  "the program that hides typing is given PATH and no other variable",
  () => {
    bin = mkdtempSync(join(tmpdir(), "hidden-input-"));
    const seen = join(bin, "seen");
    writeFileSync(
      join(bin, "stty"),
      `#!/bin/sh\necho "asked $1" >> "${seen}"\n/usr/bin/env >> "${seen}"\n`,
    );
    chmodSync(join(bin, "stty"), 0o755);
    process.env["PATH"] = `${bin}${delimiter}${before["PATH"] ?? ""}`;
    for (const name of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "FROM_THE_FOLDER"]) {
      process.env[name] = join(bin, "not-there");
    }
    const show = hideTypedInput();
    if (show === undefined) throw new Error("typing was not hidden");
    show();
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    expect(lines.filter((line) => line.startsWith("asked"))).toEqual(["asked -echo", "asked echo"]);
    const names = new Set(
      lines.filter((line) => !line.startsWith("asked")).map((line) => line.split("=")[0] as string),
    );
    // What the shell that runs the stand-in sets for itself.
    for (const own of ["PWD", "OLDPWD", "SHLVL", "_"]) names.delete(own);
    expect([...names]).toEqual(["PATH"]);
  },
);
