/**
 * The masker every head runs on a view, after {@link beforeMask}: Home, `crewhaus runs inspect`,
 * and what `crewhaus approvals` and `crewhaus inbox` show of a request. What it knows a secret by,
 * and what it does with a text, the head gives it.
 */
import { defineOwn, maskedKeys } from "@crewhaus/harness-supervisor/masked-keys";
import { isSecretField, isSecretFlag, withoutUnseen } from "@crewhaus/harness-supervisor/unseen";
import type { BeforeMaskOptions } from "./before-mask";

/** How {@link maskTree} recognises a secret's key, and what it makes of a text and of a value. */
export type MaskTreeOptions = Pick<BeforeMaskOptions, "isSecretName" | "redacted" | "mask"> & {
  /**
   * Whether a number or a boolean under a secret's name stays, for a head whose own fields may have
   * such a name. Absent, it is replaced too. `null` always stays.
   */
  readonly keepsScalars?: boolean;
};

/**
 * `value` with its secrets replaced: every string under a secret's name, and in a list every string
 * in the element after a secret's flag (`--api-key`), by `redacted`; any other string, and a key, by
 * what `mask` makes of it. A key is served as it was written unless `mask` finds a secret in it, and
 * no two keys of an object become one ({@link maskedKeys}).
 */
export function maskTree(value: unknown, options: MaskTreeOptions): unknown {
  const { isSecretName, redacted, mask, keepsScalars } = options;
  const names = maskedKeys((key) => {
    const masked = mask(key);
    if (masked !== key) return masked;
    // A secret split by a character nobody sees is a secret.
    const seen = withoutUnseen(key);
    const whole = seen === key ? seen : mask(seen);
    return whole === seen ? key : whole;
  });
  const walk = (item: unknown, hidden: boolean): unknown => {
    if (typeof item === "string") return hidden ? redacted : mask(item);
    if (Array.isArray(item)) {
      return item.map((element, i) =>
        walk(element, hidden || isSecretFlag(item[i - 1], isSecretName)),
      );
    }
    if (typeof item === "object" && item !== null) {
      const out: Record<string, unknown> = {};
      const nameOf = names(item, out);
      for (const [key, under] of Object.entries(item)) {
        defineOwn(out, nameOf(key), walk(under, hidden || isSecretField(key, isSecretName)));
      }
      return out;
    }
    const stays = !hidden || keepsScalars === true || item === null || item === undefined;
    return stays ? item : redacted;
  };
  return walk(value, false);
}
