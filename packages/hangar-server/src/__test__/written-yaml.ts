/**
 * Made-up trees, and every way YAML and JSON let one be written: a reader of the text has to find in
 * each what a reader of the tree finds.
 */
import type { seeded } from "../../../spec-patch/src/__test__/written-json";

export type Tree = string | number | boolean | null | Tree[] | { [key: string]: Tree };

/** Names of credentials and ordinary ones. */
export const SECRET_NAMES = [
  "apiKey",
  "botToken",
  "password",
  "env",
  "headers",
  "auth",
  "API_KEY",
  "key",
];
const NAMES = ["name", "model", "port", "args", "tools", "note", "url", "x-id", "list", "a"];
export const SECRET_FLAGS = ["--api-key", "--token", "-password"];
const FLAGS = ["--port", "-v", "--name"];

export type Choices = ReturnType<typeof seeded>;

/** A tree, its string values all different and nothing in them that says what they are. */
export function madeUpTree({ below, chars }: Choices): { [key: string]: Tree } {
  let made = 0;
  const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
  const word = (): string => {
    made += 1;
    const say = `q${made}${chars(6, "abcdefghijklmnopqrstuvwxyz0123456789")}z`;
    return below(4) === 0 ? `${say} and w${made}${chars(4, "abcdefgh")}` : say;
  };
  const leaf = (): Tree =>
    below(8) === 0
      ? pick<Tree>([below(9_000) + 1_000, true, null, "", "$NAME", "${NAME}"])
      : word();
  const node = (depth: number): Tree => {
    const kind = below(depth > 3 ? 4 : 9);
    if (kind < 4) return leaf();
    if (kind < 6) {
      const items: Tree[] = [];
      for (let left = below(4); left >= 0; left -= 1) {
        const at = below(6);
        items.push(at === 0 ? pick(SECRET_FLAGS) : at === 1 ? pick(FLAGS) : node(depth + 1));
      }
      return items;
    }
    return map(depth + 1);
  };
  const map = (depth: number): { [key: string]: Tree } => {
    const out: { [key: string]: Tree } = {};
    for (let left = below(3); left >= 0; left -= 1) {
      const name = below(3) === 0 ? pick(SECRET_NAMES) : pick(NAMES);
      if (!Object.hasOwn(out, name)) out[name] = node(depth);
    }
    return out;
  };
  return { ...map(0), z: map(1) };
}

const isPlain = (text: string): boolean => /^[a-z][a-z0-9 ]*$/.test(text) && text !== "null";

/**
 * A tree as text. Each value and each list or map is written in a style of its own. With `shared`,
 * some strings are written once, under an anchor at the top, and stand elsewhere as an alias. With
 * `indented`, no brackets go over several lines and no flag is a block of text, so each line says
 * where it belongs.
 */
export function writtenYaml(
  tree: { [key: string]: Tree },
  { below }: Choices,
  { shared = new Map<string, string>(), comments = true, indented = false } = {},
): string {
  const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
  const flowText = (value: string): string => {
    if (shared.has(value)) return `*${shared.get(value)} `;
    const styles = [JSON.stringify(value), `'${value.replaceAll("'", "''")}'`];
    if (isPlain(value) || /^(?:--?[a-z]|\$)/.test(value)) styles.push(value, value);
    return pick(styles.filter((style) => !(style === value && /[{},]/.test(value))));
  };
  const scalar = (value: Exclude<Tree, object>): string =>
    typeof value === "string" ? flowText(value) : String(value);
  /** Between brackets: on one line, each element on its own, or lines filled with several. */
  const flow = (value: Tree, pad: string, how: "line" | "lines" | "filled"): string => {
    if (value === null || typeof value !== "object") return scalar(value);
    const deeper = `${pad}  `;
    const brk = `\n${deeper}`;
    const [open, close] =
      how === "line"
        ? pick([
            ["", ""],
            [" ", " "],
          ])
        : [brk, `\n${pad}`];
    const between = (): string =>
      how === "line" || (how === "filled" && below(3) > 0) ? ", " : `,${brk}`;
    const behindName = (): string => (how === "filled" && below(4) === 0 ? `${brk}  ` : " ");
    const items = Array.isArray(value)
      ? value.map((item) => flow(item, deeper, how))
      : Object.entries(value).map(
          ([k, v]) => `${pick([JSON.stringify(k), k])}:${behindName()}${flow(v, deeper, how)}`,
        );
    if (items.length === 0) return Array.isArray(value) ? "[]" : "{}";
    const joined = items.reduce((said, item) => `${said}${between()}${item}`);
    return Array.isArray(value) ? `[${open}${joined}${close}]` : `{${open}${joined}${close}}`;
  };
  const comment = (): string => (comments && below(8) === 0 ? " # a word" : "");
  /** A value behind its name or dash: on the same line, or on the lines after it. */
  const behind = (value: Tree, pad: string, inMap: boolean): string => {
    if (value === null || typeof value !== "object") {
      const isFlag = typeof value === "string" && value.startsWith("-");
      const ownLines = !isFlag || !indented;
      if (
        typeof value === "string" &&
        value !== "" &&
        !shared.has(value) &&
        ownLines &&
        below(4) === 0
      ) {
        const words = value.split(" ");
        const style = pick(["|", "|-", ">", ">-", "next", "quoted", "folded"]);
        if (style === "next") return `\n${pad}  ${flowText(value)}`;
        if (style === "quoted" && words.length > 1) return ` "${words.join(`\n${pad}    `)}"`;
        if (style === "folded" && isPlain(value)) return ` ${words.join(`\n${pad}    `)}`;
        if (/^[|>]-$/.test(style))
          return ` ${style}\n${pad}  ${style === ">-" ? words.join(`\n${pad}  `) : value}`;
      }
      const tag = typeof value === "string" && !shared.has(value) && below(9) === 0 ? "!!str " : "";
      return ` ${tag}${scalar(value)}${comment()}`;
    }
    const empty = Object.keys(value).length === 0;
    const how = empty ? 0 : below(5);
    if (how === 0) return ` ${flow(value, pad, "line")}${comment()}`;
    if (how === 1 && !indented) return ` ${flow(value, pad, pick(["lines", "filled"] as const))}`;
    // A list may stand at the column of its name.
    const at = Array.isArray(value) && inMap && below(2) === 0 ? pad : `${pad}  `;
    return `${comment()}\n${block(value, at)}`;
  };
  const block = (value: Tree[] | { [key: string]: Tree }, pad: string): string =>
    Array.isArray(value)
      ? value.map((item) => `${pad}-${behind(item, `${pad}  `, false)}`).join("\n")
      : Object.entries(value)
          .map(([name, item]) => {
            const key = pick([name, name, name, JSON.stringify(name), `'${name}'`]);
            if (below(12) !== 0) return `${pad}${key}:${behind(item, pad, true)}`;
            return `${pad}? ${key}\n${pad}:${behind(item, `${pad}  `, false)}`;
          })
          .join("\n");
  const anchors = [...shared].map(([value, name]) => `  - &${name} ${JSON.stringify(value)}`);
  const top = anchors.length === 0 ? "" : `shared:\n${anchors.join("\n")}\n`;
  const style = shared.size > 0 || indented ? 9 : below(8);
  if (style === 0) return JSON.stringify(tree);
  if (style === 1) return `${JSON.stringify(tree, null, 2)}\n`;
  if (style === 2) return `${flow(tree, "", pick(["lines", "filled"] as const))}\n`;
  const text = `${top}${block(tree, "")}\n`;
  return style === 3 ? text.replaceAll("\n", "\r\n") : text;
}
