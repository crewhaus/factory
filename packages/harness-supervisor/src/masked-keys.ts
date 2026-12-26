/**
 * What an object's keys are written as when its strings are masked.
 *
 * A record may count by value (`{"<secret>": 3}`), so a key is read like any other string. Two
 * things are its own: no two keys of an object may become one, and the name of a field has to
 * stay, or whoever reads that field finds nothing.
 *
 * This module imports only what the name of a variable says about its value, so any walker can carry it.
 */
import { isCredentialShapedName } from "@crewhaus/tool-safety/env";

/** A word a field may be named by: letters and underscores. */
const FIELD_NAME_RE = /^[A-Za-z_]+$/;
/** The longest word that is a field's name whatever variable holds it too, unless a secret's does. */
const SHORT_NAME_MAX = 16;
/**
 * What more than {@link isCredentialShapedName} counts for a secret here: a word it knows, run together
 * with another (`PGPASS`, `SSHKEY`), and words that name a secret only now and then (`SERVICE_LOGIN`,
 * `SIGNING_SEED`). In doubt a word is here: a name too many costs a field no more than its name in a view.
 */
const MAYBE_SECRET_RE =
  /PASS|PWD|PHRASE|KEY|AUTH|LOGIN|CRED|SALT|SEED|COOKIE|SIGN|HMAC|JWT|BEARER|CERT|(?:^|_)(?:PIN|PW|SIG|CODE)(?:_|$)/i;
/** The variables that hold a plain word, by the last word of their names: `DB_NAME`, `NODE_ENV`. */
const PLAIN_VARIABLE_RE =
  /(?:^|_)(?:NAME|ENV|ENVIRONMENT|STAGE|MODE|LEVEL|REGION|ZONE|TYPE|KIND|FORMAT|LANG|LOCALE|TARGET|PROVIDER|MODEL|DATABASE|DB|SCHEMA|TABLE)$/i;
/** What a scrubber puts in the place of a variable's value: its name, in group 1. */
const VARIABLE_RE = /\u00ab([A-Za-z_][A-Za-z0-9_]*)\u00bb/;

/** Whether a variable's name says that it holds a secret: `DB_PASS`, `GH_PAT`, `SERVICE_LOGIN`. */
const isSecretVariable = (name: string): boolean =>
  isCredentialShapedName(name) || MAYBE_SECRET_RE.test(name);

/**
 * Whether `masked` is the field's name `key` with nothing replaced in it but the values of variables
 * that hold a plain word: by their names (`DB_NAME=database`), or, in a short name, any but a secret's
 * (`QUEUE=sessions`). Such a word is a field's name like any other.
 */
function isFieldName(key: string, masked: string): boolean {
  if (!FIELD_NAME_RE.test(key)) return false;
  const isShort = key.length <= SHORT_NAME_MAX;
  // Every second piece is a variable's name, and the others are what is left of the key.
  let from = 0;
  for (const [i, piece] of masked.split(VARIABLE_RE).entries()) {
    if (i % 2 === 1) {
      if (PLAIN_VARIABLE_RE.test(piece) || (isShort && !isSecretVariable(piece))) continue;
      return false;
    }
    const at = key.indexOf(piece, from);
    if (at === -1) return false;
    from = at + piece.length;
  }
  return true;
}

/**
 * Names the keys of a value's objects. `say` masks one key, and is asked once for each however many
 * objects have it. For an object `from` that is copied to `out` key by key, in order, the answer is
 * the key each is written under: what `say` makes of it, with a number behind it when the object
 * has that name already (`***`, then `*** 2`). A key that `say` leaves alone keeps its name, and so
 * does a word of letters that a variable holds too, when that is no secret's ({@link isFieldName}).
 */
export function maskedKeys(
  say: (key: string) => string,
): (from: object, out: object) => (key: string) => string {
  const said = new Map<string, string>();
  const read = (key: string): string => {
    const known = said.get(key);
    if (known !== undefined) return known;
    const masked = say(key);
    const name = isFieldName(key, masked) ? key : masked;
    said.set(key, name);
    return name;
  };
  return (from, out) => {
    // How many keys of this object each name was given to, so a run of them is counted once.
    const given = new Map<string, number>();
    return (key) => {
      const name = read(key);
      if (name === key) return key;
      for (let n = (given.get(name) ?? 0) + 1; ; n += 1) {
        const numbered = n === 1 ? name : `${name} ${n}`;
        if (Object.hasOwn(from, numbered) || Object.hasOwn(out, numbered)) continue;
        given.set(name, n);
        return numbered;
      }
    };
  };
}

/** Define `key` on `out` as its own property: a key named `__proto__` stays a field. */
export function defineOwn(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}
