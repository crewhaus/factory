/**
 * The registry credentials a Bun configuration (`bunfig.toml`) holds. Bun reads them from its
 * `[install]` table: `install.registry`, and each of `install.scopes`, as an address or as a
 * table of `url`, `token`, `username` and `password`.
 */

/** The names a registry's table gives a credential under. */
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set(["token", "username", "password"]);

/** An address with a login in it. */
const LOGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

/** A value Bun takes from the environment (`$NPM_TOKEN`) is a name, not a secret. */
const isName = (value: string): boolean => /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value.trim());

type Setting = { readonly key: string; readonly value: string };

function settingsUnder(node: unknown, key: string, out: Setting[]): void {
  if (typeof node === "string") {
    if (node !== "" && !isName(node)) out.push({ key, value: node });
  } else if (typeof node === "object" && node !== null) {
    for (const [name, inner] of Object.entries(node)) {
      settingsUnder(inner, Array.isArray(node) ? key : name, out);
    }
  }
}

/** Every text under `[install]`, by its key; `[]` for a text that is not TOML. */
export function bunInstallSettings(text: string): readonly Setting[] {
  let config: unknown;
  try {
    config = Bun.TOML.parse(text);
  } catch {
    return [];
  }
  const out: Setting[] = [];
  settingsUnder((config as { readonly install?: unknown } | null)?.install, "install", out);
  return out;
}

/**
 * The credentials among them.
 *
 * First consumer: a build that is kept, which holds none.
 */
export const bunConfigSecrets = (text: string): readonly string[] =>
  bunInstallSettings(text)
    .filter(({ key, value }) => CREDENTIAL_KEYS.has(key.toLowerCase()) || LOGIN_RE.test(value))
    .map(({ value }) => value);
