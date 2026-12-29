/**
 * `crewhaus compile --stage`: a build for an activation. The bundle is written to a folder of
 * its own under `.crewhaus/run/`, kept under its digest as if it lay in the harness's bundle
 * directory, and recorded `prepared`. The bundle directory is never written, and the folder
 * is removed whichever way this ends.
 *
 * A README or a `package.json` a person wrote in the bundle directory is part of a compile
 * into it, so it is part of a staged build too.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CheckStepRunner } from "@crewhaus/compile-service/check-build";
import { lower } from "@crewhaus/compiler";
import { isId } from "@crewhaus/control-contract";
import { compileOutDir } from "@crewhaus/harness-supervisor";
import { HOME_JOB_COMMAND_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { type Bundle, GENERATED_README_MARKER } from "@crewhaus/ir";
import { parseSpec } from "@crewhaus/spec";
import { ensureDirContained } from "@crewhaus/tool-safety/fs";
import { BUNDLE_MANIFEST_NAME, ensureBundleManifest, hashSpecSource } from "./bundle-manifest";
import { BundleWriteError, probeBundleFile, writeBundleFile } from "./bundle-writer";
import { recordCompiledBundle } from "./compile-record";
import { fromHere } from "./from-here";
import { cliVersion } from "./version";

const STAGE_DIR = join(".crewhaus", "run", "stage");

/** A folder this old was left by a compile that was stopped. */
const LEFT_BEHIND_MS = 60 * 60 * 1000;

export type StageInput = {
  /** The spec's absolute path. */
  readonly specPath: string;
  readonly yamlText: string;
  readonly bundle: Bundle;
  /** Also install and start the build once, without credentials. */
  readonly check: boolean;
  /** Runs the check's commands (default: the CLI's own). */
  readonly runner?: CheckStepRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
};

export type StageOutput = {
  readonly lines: readonly string[];
  readonly errors: readonly string[];
  readonly exitCode: number;
};

/** What a person wrote in the bundle directory that a compile into it keeps. */
function theirs(bundleDir: string, name: string): string | undefined {
  const found = probeBundleFile(bundleDir, name);
  if (found.kind !== "file") return undefined;
  if (name === "README.md") {
    return found.text.includes(GENERATED_README_MARKER) ? undefined : found.text;
  }
  try {
    const manifest = JSON.parse(found.text) as { readonly name?: unknown } | null;
    return manifest?.name === BUNDLE_MANIFEST_NAME ? undefined : found.text;
  } catch {
    return found.text;
  }
}

/** A fresh folder below the harness's run files, through real folders only. */
function stageFolder(harnessDir: string, now: number): string {
  const made = ensureDirContained(harnessDir, STAGE_DIR, { mode: 0o700, symlinks: "refuse" });
  if (!made.ok) throw new BundleWriteError(made.reason);
  for (const name of readdirSync(made.real)) {
    const path = join(made.real, name);
    const left = lstatSync(path, { throwIfNoEntry: false });
    if (left !== undefined && now - left.mtimeMs > LEFT_BEHIND_MS) {
      rmSync(path, { recursive: true, force: true });
    }
  }
  return mkdtempSync(join(made.real, "build-"));
}

/**
 * Build, keep and record, and with `check` start it once. A check that fails exits 1; the
 * build stays kept and prepared, and its record says so.
 */
export async function runStage(input: StageInput): Promise<StageOutput> {
  const { specPath, yamlText, bundle } = input;
  const env = input.env ?? process.env;
  const now = input.now ?? Date.now;
  const harnessDir = realpathSync(dirname(specPath));
  const { target } = lower(parseSpec(yamlText), { specFile: specPath });
  const bundleRel = compileOutDir(harnessDir, target);
  const bundleDir = join(harnessDir, bundleRel);
  const errors: string[] = [];
  let folder: string | undefined;
  try {
    folder = stageFolder(harnessDir, now());
    const out = join(folder, "bundle");
    mkdirSync(out);
    const written: string[] = [];
    for (const name of ["README.md", "package.json"]) {
      const text = theirs(bundleDir, name);
      if (text !== undefined) writeBundleFile(out, name, text);
    }
    for (const file of bundle.files) {
      if (file.path === "README.md" && theirs(out, "README.md") !== undefined) continue;
      writeBundleFile(out, file.path, file.content);
      written.push(file.path);
    }
    const manifest = ensureBundleManifest(bundle.files, out, { specYaml: yamlText });
    if (manifest.action === "wrote") written.push("package.json");
    const compiledWith = cliVersion();
    const startCheck = async (): Promise<"passed" | "failed"> => {
      const { checkBuild, defaultCheckRunner } = await import(
        "@crewhaus/compile-service/check-build"
      );
      const own = readFileSync(join(out, "package.json"), "utf8");
      const files = [
        ...bundle.files.filter((file) => file.path !== "package.json"),
        { path: "package.json", content: own },
      ];
      const result = await checkBuild(files, {
        target,
        runner: input.runner ?? defaultCheckRunner,
        tmpRoot: realpathSync(tmpdir()),
        env: { ...env },
        ...(compiledWith !== undefined ? { compiledWith } : {}),
        stamp: { specHash: hashSpecSource(yamlText) },
      });
      for (const step of result.steps) {
        if (step.status === "failed") errors.push(`[check] ${step.step}: ${step.detail ?? ""}`);
      }
      errors.push(result.line);
      return result.green ? "passed" : "failed";
    };
    const cmd = env[HOME_JOB_COMMAND_ENV];
    const record = await recordCompiledBundle({
      specPath,
      outDir: out,
      stagedFor: bundleDir,
      yamlText,
      written,
      now,
      ...(compiledWith !== undefined ? { compiledWith } : {}),
      ...(input.check ? { startCheck } : {}),
      ...(isId("cmd", cmd) ? { preparedCmd: cmd as string } : {}),
    });
    if (!record.recorded) {
      return { lines: [], errors: [`this build was not kept: ${record.reason}`], exitCode: 1 };
    }
    const here = fromHere(harnessDir, harnessDir);
    const place = bundleRel === "." ? "the harness's bundle" : `${bundleRel}/`;
    return {
      lines: [
        `built ${written.length} file(s) and kept them; ${place} is as it was`,
        `prepared ${record.id} (next: ${here(`crewhaus rehearse run --deployment ${record.id}`)})`,
      ],
      errors,
      exitCode: record.startCheck === "failed" ? 1 : 0,
    };
  } catch (err) {
    if (!(err instanceof BundleWriteError)) throw err;
    return { lines: [], errors: [err.message], exitCode: 1 };
  } finally {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
}
