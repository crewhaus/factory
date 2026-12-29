/**
 * What a rehearsal showed, as it is kept beside the live harness: `effects.jsonl`,
 * `asks.jsonl`, `diff.patch` and the conversation in `session/`, all of it its owner's alone.
 *
 * Its process leaves it in the scratch copy as it was. Here every secret of the harness is
 * taken out, those the process was never given included, and only then is anything cut or
 * written.
 */
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NON_SECRET_ENV_KEYS,
  bunInstallSettings,
  createEnvScrubber,
  mergedSpawnEnv,
  parseEnvText,
} from "@crewhaus/harness-supervisor";
import { readLease } from "@crewhaus/tool-codehost/credentials";
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";
import {
  ASKS_FILE,
  DIFFS_FILE,
  EFFECTS_FILE,
  type RehearsalOutcome,
  SESSION_DIR,
} from "./rehearse-child";
import { LINE_END, expanderOf, readingsOf, settingsIn, valuesFrom } from "./rehearse-env";
import { envTextsOf } from "./rehearse-scratch";
import { maskedValue } from "./runs-inspect";

export type Scrub = (text: string) => string;

/** The longest of each thing that is kept, in characters. */
export const PREVIEW_MAX = 4 * 1024;
export const ANSWER_MAX = 16 * 1024;
export const DIFF_MAX = 512 * 1024;
const SOURCE_MAX = 300;

const CONFIG_MAX_BYTES = 1024 * 1024;
const RAW_MAX_BYTES = 256 * 1024 * 1024;
const SESSION_MAX_BYTES = 32 * 1024 * 1024;

type Named = readonly [name: string, value: string];

/** Said in a secret's place when what stands before it is no setting's name. */
const NO_NAME = "a setting";

/** The settings npm gives a credential under, without the registry before them. */
const NPM_KEYS: ReadonlySet<string> = new Set(["_auth", "_authToken", "_password", "username"]);

/**
 * The name a secret is replaced by: an environment variable's as people write them, or one of
 * npm's own. Anything else that stands before a `=` may be a piece of a secret itself.
 */
function wordFor(name: string): string {
  const own = name.slice(name.lastIndexOf(":") + 1);
  if (NPM_KEYS.has(own)) return own;
  const isVariable =
    /^[A-Z_][A-Z0-9_]*$/.test(name) &&
    name.length <= 64 &&
    (name.length <= 12 || name.includes("_"));
  return isVariable ? name : NO_NAME;
}

const decoded = (word: string): string => {
  try {
    return decodeURIComponent(word);
  } catch {
    return word;
  }
};

/** Both sides of `user:password`, and the whole. */
function sidesOf(login: string): readonly string[] {
  const at = login.indexOf(":");
  return at === -1 ? [login] : [login, login.slice(0, at), login.slice(at + 1)];
}

/** Both sides of the login in each address of a text, as written and as they decode. */
function addressLogins(value: string): readonly string[] {
  const logins = [...value.matchAll(/:\/\/([^/?#\s]*)@/g)].map((m) => m[1] as string);
  // A password with a sign in it that ends an address's host, not written as one should be.
  const odd = /:\/\/([^/?#\s:]+:\S*)@/.exec(value)?.[1];
  return [...logins, ...(odd !== undefined ? [odd] : [])]
    .flatMap(sidesOf)
    .flatMap((word) => [word, decoded(word)]);
}

/** Whether a setting of this name holds a login in base64. */
const isEncoded = (name: string): boolean => /_(?:auth|password)$/i.test(name);

/** Where a value goes on in another line: a line's end, or one written as `\\n`. */
const LINES = /\r\n|\r|\n|\\r|\\n/;

/**
 * Every text one setting's value may stand in a text as: in each of its readings
 * ({@link readingsOf}), each of its lines, and the logins in it, decoded. One of these may be
 * a piece of another: of two that a text holds in one place, the longer is taken out.
 */
function formsOf(name: string, value: string): readonly string[] {
  const texts = [value, ...readingsOf(value)];
  const forms = texts.flatMap((text) => [text, ...text.split(LINES)]).flatMap(readingsOf);
  const logins = forms.flatMap((form) => [
    ...(isEncoded(name) ? sidesOf(Buffer.from(form, "base64").toString("utf8")) : []),
    ...addressLogins(form),
  ]);
  return [...new Set([value, ...forms, ...logins])].filter((form) => form.trim() !== "");
}

const named = (name: string, value: string): Named[] =>
  formsOf(name, value).map((form) => [wordFor(name), form] as const);

/** Every text that stands between two quotes of one kind in a line, a name before a `:` aside. */
function quotedTexts(line: string): readonly string[] {
  const between = ['"', "'", "`"].flatMap((quote) => {
    const parts = line.split(quote);
    return parts
      .slice(1)
      .filter((part, i) => !(/^[\w.-]+$/.test(part) && /^\s*:/.test(parts[i + 2] ?? "")));
  });
  // As JSON writes one, a quote within it included.
  const written = line.includes("\\") ? (line.match(/"(?:[^"\\]|\\.)*"/g) ?? []) : [];
  const read = written.flatMap((text) => {
    try {
      return [String(JSON.parse(text))];
    } catch {
      return [];
    }
  });
  return [...between, ...read].filter((text) => text.trim() !== "");
}

/**
 * Every value a file of settings may hold a secret in, wider than any program would read it:
 * each line with a `=` gives its value in every form ({@link formsOf}), a repeated name
 * included, and one that names no setting before its `=` is a value as a whole. So is a line
 * with no `=`, which may be one of a key's, unless it is a comment or a section's name. Each
 * quoted text of a line is one too, but for a name with a `:` behind it.
 */
export function valuesIn(text: string): readonly Named[] {
  const lines = text.split(LINE_END).flatMap((line): Named[] => {
    const at = line.indexOf("=");
    if (at === -1) {
      const isNote = /^\s*(?:[#;]|\[[^\]]*\]\s*$|$)/.test(line);
      return isNote ? [] : [...quotedTexts(line), line].flatMap((text) => named("", text));
    }
    const quoted = quotedTexts(line).flatMap((text) => named("", text));
    const name = line
      .slice(0, at)
      .replace(/^\s*export\s/, "")
      .trim();
    const value = line.slice(at + 1).trim();
    if (value === "") return quoted;
    // Small letters only: a piece of a key mixes them.
    const isSetting = wordFor(name) !== NO_NAME || /^[a-z][a-z0-9_.-]{0,40}$/.test(name);
    const others = isSetting ? [] : [...named("", line), ...named("", name)];
    return [...named(name, value), ...others, ...quoted];
  });
  // As Bun reads them, with a quoted text over all its lines, and as CrewHaus does.
  const read = [
    ...settingsIn(text).map(({ name, value }) => [name, value] as const),
    ...Object.entries(parseEnvText(text)),
  ].flatMap(([name, value]) => named(name, value));
  // A setting's own name first: a line of its text may stand for it too.
  return [...read, ...lines];
}

/**
 * Takes every secret of a harness out of a text: the values of the environment it is started
 * with, before anything of it is left out for a rehearsal, those of each of its environment
 * files, of its registry file and of its Bun configuration, each in every form it may stand
 * as ({@link valuesIn}), and the leases of its repositories. Each value counts, however many
 * share a name.
 */
export function harnessSecrets(
  harnessDir: string,
  shape: string,
  env: Readonly<Record<string, string | undefined>>,
  repositories: readonly string[],
): Scrub {
  const merged = Object.entries(mergedSpawnEnv(env, harnessDir, shape).env);
  const found: Named[] = merged.flatMap(([name, value]) =>
    value === undefined || NON_SECRET_ENV_KEYS.has(name) ? [] : named(name, value),
  );
  const texts = envTextsOf(harnessDir).map(({ text }) => text);
  found.push(...texts.flatMap(valuesIn));
  const settings = texts.flatMap(settingsIn);
  // One that a program does not read, or reads later, is nothing in the value.
  const valuesOf = valuesFrom(settings, env);
  const expand = expanderOf(
    (name) => [...valuesOf(name), ""],
    (name) => env[name],
  );
  for (const { name, value } of settings) {
    if (!value.includes("$")) continue;
    const given = readingsOf(value).flatMap((form) => expand(form).texts);
    found.push(...given.flatMap((form) => named(name, form)));
  }
  for (const rel of ["bunfig.toml", join("dist", "bunfig.toml"), join("build", "bunfig.toml")]) {
    const file = readRegularFile(join(harnessDir, rel), CONFIG_MAX_BYTES);
    if (file.kind !== "read") continue;
    for (const { key, value } of bunInstallSettings(file.text)) {
      found.push(...named(`_${key}`, value).map(([, form]) => [NO_NAME, form] as const));
    }
  }
  for (const name of repositories) {
    const read = readLease(harnessDir, name);
    if (read.state === "present") found.push([`access to ${name}`, read.lease.token]);
  }
  const names = new Map<string, string>();
  for (const [name, value] of found) {
    if (!NON_SECRET_ENV_KEYS.has(name) && !names.has(value)) names.set(value, name);
  }
  // Each value has a key of its own, so no name takes another's place.
  const keyed = [...names].map(([value, name], i) => [`${i} ${name}`, value] as const);
  return createEnvScrubber(Object.fromEntries(keyed), {
    placeholder: (key) => `«${key.slice(key.indexOf(" ") + 1)}»`,
  });
}

/** A value as it is kept: masked whole, then cut. */
export function previewOf(value: unknown, scrub: Scrub, max: number): string {
  const masked = maskedValue(value, { scrub });
  const text = typeof masked === "string" ? masked : (JSON.stringify(masked) ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more)`;
}

/** The lines of a file of the copy, as values; one a stop cut short is its text. */
function linesOf(path: string, maxBytes: number): unknown[] {
  const file = readRegularFile(path, maxBytes, { followLinks: false });
  if (file.kind !== "read") return [];
  return file.text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return line;
      }
    });
}

const keep = (path: string, text: string): void => writeFileSync(path, text, { mode: 0o600 });
const rowsText = (rows: readonly unknown[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** Keep what a rehearsal recorded, from its scratch copy, in its own folder. */
export function keepEvidence(scratch: string, evidence: string, scrub: Scrub): void {
  type Row = { readonly at?: unknown; readonly tool?: unknown; readonly why?: unknown };
  for (const [from, to] of [
    [EFFECTS_FILE, "effects.jsonl"],
    [ASKS_FILE, "asks.jsonl"],
  ] as const) {
    const rows = linesOf(join(scratch, from), RAW_MAX_BYTES).flatMap((row) => {
      if (typeof row !== "object" || row === null) return [];
      const { at, tool, why } = row as Row;
      const input = (row as { readonly input?: unknown }).input;
      return [
        {
          at,
          tool: scrub(String(tool)),
          ...(why !== undefined ? { why: scrub(String(why)) } : {}),
          ...(input !== undefined ? { preview: previewOf(input, scrub, PREVIEW_MAX) } : {}),
        },
      ];
    });
    if (rows.length > 0) keep(join(evidence, to), rowsText(rows));
  }
  const diffs = linesOf(join(scratch, DIFFS_FILE), RAW_MAX_BYTES)
    .map((row) => (row as { readonly diff?: unknown } | null)?.diff)
    .filter((diff): diff is string => typeof diff === "string");
  if (diffs.length > 0) {
    const whole = String(maskedValue(diffs.join("\n"), { scrub }));
    const said = whole.length > DIFF_MAX ? "\n# The rest of the change is not kept.\n" : "";
    keep(join(evidence, "diff.patch"), `${whole.slice(0, DIFF_MAX)}${said}`);
  }
  let names: string[] = [];
  try {
    names = readdirSync(join(scratch, SESSION_DIR)).filter((name) => name.endsWith(".jsonl"));
  } catch {
    // It never began.
  }
  for (const name of names) {
    const rows = linesOf(join(scratch, SESSION_DIR, name), SESSION_MAX_BYTES);
    const masked = rows.map((row) => maskedValue(row, { scrub }));
    keep(join(evidence, "session", name), rowsText(masked));
  }
}

/** An outcome as it is kept: its answer and what it read, masked, then cut. */
export function keptOutcome(outcome: RehearsalOutcome, scrub: Scrub): RehearsalOutcome {
  return {
    ...outcome,
    answer: previewOf(outcome.answer, scrub, ANSWER_MAX),
    sources: outcome.sources.map(({ tool, what }) => ({
      tool: scrub(tool),
      what: previewOf(what, scrub, SOURCE_MAX),
    })),
  };
}
