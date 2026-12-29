/**
 * The question an interactive run asks before a tool call: what is printed, what is
 * asked, and which answer approves. Pure text in, text out; `runChatLoop` prints it.
 *
 * The person sees the whole call, or is told how much of it is not shown. Every part of
 * it is something the model wrote, so each prints as JSON with its control, bidirectional
 * and other invisible characters as escapes (`escapeDisplayControls`).
 *
 * - A short call is one line, the question itself.
 * - A longer one is a header and one line per field, the fields a permission rule reads
 *   first and then the shortest, before a short question.
 * - One longer than {@link QUESTION_ROWS} rows says how much is not shown and where all of
 *   it is, and only the whole word `yes` approves it. The fields a tool declares for
 *   permission rules (a command, a path) are shown whole, however long they are. A tool that
 *   declares none is matched on all its text, and a long value of it is cut like any other.
 * - A field the tool never receives stands last, on a line that says so.
 * - Every call shown field by field ends with its length and says that its start may be
 *   further up. That line comes after everything the model wrote. Whether the call fits the
 *   screen is not worked out: a window can be narrow, or made smaller later.
 */
import { escapeDisplayControls } from "@crewhaus/permission-engine";
import type { OperativeArg } from "@crewhaus/tool-catalog";
import { fieldsARuleReads, readOperativeField } from "@crewhaus/tool-executor";

/**
 * How many rows of {@link COLUMNS} columns a call may take and still be approved with `y`.
 * Common terminals keep about a thousand rows or more, so the start of a call this long is
 * still there to scroll back to. Rows are counted in characters: a wide one takes two
 * columns, so on screen a call can take twice as many.
 */
export const QUESTION_ROWS = 100;
const COLUMNS = 80;
/** The longest call, in characters as shown, that is asked for on one line. */
const ONE_LINE = 200;
/** How much of a name that no rule reads is shown once a call is longer than the rows. */
const NAME_CHARS = 60;
/** How many fields past the rows are named one by one. */
const NAMED_FIELDS = 20;
/** What stands before a field the tool never receives. No field's own line starts like it. */
const NOT_USED = "(not used by the tool) ";

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type ApprovalQuestion = {
  /** Lines to print before the prompt, each with its line break; empty for a short call. */
  readonly shown: string;
  /** The prompt, on one line. */
  readonly prompt: string;
  /** Whether only the whole word `yes` approves. */
  readonly needsWholeWord: boolean;
};

export type ApprovalRequest = {
  readonly toolName: string;
  /** The call as the model asked for it. */
  readonly input: unknown;
  /** What a permission rule reads of the call, as its tool declares it. */
  readonly operativeArgs?: ReadonlyArray<OperativeArg> | undefined;
  /** The call's top-level fields the tool never receives ({@link fieldsNotTaken}). */
  readonly notTaken?: ReadonlyArray<string> | undefined;
  /** The run's session log and the call's id there, when the run keeps one. */
  readonly keptAt?: { readonly file: string; readonly callId: string } | undefined;
};

/** A top-level field of the call, its value as JSON. A call that is no object is one without a name. */
type Field = {
  readonly name: string | undefined;
  readonly json: string;
  /** Whether the tool receives it. */
  readonly taken: boolean;
};

export function approvalQuestion(asked: ApprovalRequest): ApprovalQuestion {
  const name = escapeDisplayControls(asked.toolName);
  // Escaped text is never shorter than the JSON it came from, so the JSON's own length
  // rules a form out before a long value is escaped.
  const json = jsonOf(asked.input);
  const fields = fieldsOf(asked.input, json, new Set(asked.notTaken));
  // One line has no room to say that the tool does not use a field.
  if (json.length <= ONE_LINE && fields.every((field) => field.taken)) {
    const text = escapeDisplayControls(json);
    if (text.length <= ONE_LINE) {
      return { shown: "", prompt: `approve ${name} ${text} [y/N] > `, needsWholeWord: false };
    }
  }

  // The name never stands before a space in this line, and the longest form's prompt has no
  // `approve <name>`: a program that looks for that and the next `[y/N]` in a run's output
  // finds each question by its own tool's name, also one that ends in `approve`.
  const header = `${name}: asks to run with`;
  const read = fieldsARuleReads(asked.toolName, asked.operativeArgs);
  const lines = wholeLines(fields, read);
  if (lines !== undefined) {
    return {
      shown: textOf([header, ...lines, lengthLine(fields)]),
      prompt: `approve ${name} [y/N] > `,
      needsWholeWord: false,
    };
  }

  const part = partOf(asked.input, fields, read, asked.operativeArgs ?? []);
  const said: string[] = [];
  if (part.missing > 0) {
    said.push(`This is not all of it: ${part.missing} characters are not shown.`);
  }
  said.push(lengthLine(fields));
  if (asked.keptAt !== undefined) {
    const file = escapeDisplayControls(asked.keptAt.file);
    const callId = escapeDisplayControls(asked.keptAt.callId);
    said.push(`All of it is in ${file}, in the call ${callId}: open it in an editor.`);
  }
  const notAll = part.missing > 0 ? " You have not seen all of it." : "";
  return {
    shown: textOf([header, ...part.lines, ...said]),
    prompt: `Run ${name}?${notAll} Type yes in full [yes/N] > `,
    needsWholeWord: true,
  };
}

/** Whether `answer` approves the call `question` asks about. */
export function approves(question: ApprovalQuestion, answer: string): boolean {
  const said = answer.trim().toLowerCase();
  return said === "yes" || (said === "y" && !question.needsWholeWord);
}

/**
 * The top-level fields of a call that its tool never receives: `parsed`, what its schema
 * made of the call, does not hold them. None where the schema may write one field from
 * another (a transform), since a field that is gone there can still count.
 */
export function fieldsNotTaken(schema: unknown, input: unknown, parsed: unknown): string[] {
  if (!isObject(input) || !isObject(parsed) || !keepsNames(schema)) return [];
  return Object.keys(input).filter((name) => !Object.hasOwn(parsed, name));
}

/** Whether a schema hands every field it keeps on under its own name. Read structurally. */
function keepsNames(schema: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  const def = (schema as { _def?: Record<string, unknown> } | undefined)?._def ?? {};
  const all = (inner: unknown): boolean => keepsNames(inner, depth + 1);
  switch (def["typeName"]) {
    case "ZodObject":
      return true;
    case "ZodEffects":
      return (def["effect"] as { type?: unknown }).type === "refinement" && all(def["schema"]);
    case "ZodUnion":
    case "ZodDiscriminatedUnion":
      return (def["options"] as ReadonlyArray<unknown>).every(all);
    case "ZodIntersection":
      return all(def["left"]) && all(def["right"]);
    case "ZodReadonly":
      return all(def["innerType"]);
    case "ZodBranded":
      return all(def["type"]);
    default:
      return false;
  }
}

/** The line that ends a call shown by field: how long it is, and that its start may be off the screen. */
function lengthLine(fields: ReadonlyArray<Field>): string {
  const named = fields.filter((field) => field.name !== undefined).length;
  const inFields = named === 0 ? "" : `, in ${named} ${named === 1 ? "field" : "fields"}`;
  const length = sum(fields.map(lengthOf));
  return `The call is ${length} characters long${inFields}. Its start may be further up.`;
}

/** Every field on a line of its own, or undefined when they take more than {@link QUESTION_ROWS}. */
function wholeLines(
  fields: ReadonlyArray<Field>,
  read: ReadonlyArray<string>,
): string[] | undefined {
  if (sum(fields.map((f) => rowsOf(prefixOf(f) + f.json))) > QUESTION_ROWS) return undefined;
  const { first, others } = inOrder(fields, new Set(read.map(topLevelOf)));
  const lines = [...first, ...others].map(wholeLine);
  return sum(lines.map(rowsOf)) > QUESTION_ROWS ? undefined : lines;
}

/**
 * A call longer than the rows: the fields a rule reads, whole, and of the rest what the
 * rows left over hold. `missing` is how many characters of the fields' names and values no
 * line shows; the numbers the lines give add up to it.
 */
function partOf(
  input: unknown,
  fields: ReadonlyArray<Field>,
  read: ReadonlyArray<string>,
  args: ReadonlyArray<OperativeArg>,
): { readonly lines: string[]; readonly missing: number } {
  // A dotted field's values are printed by themselves, and the field that holds them is
  // then one of the others.
  const { first, others } = inOrder(fields, new Set(read.filter((name) => !name.includes("."))));
  const lines = [...first.map(wholeLine), ...args.flatMap((arg) => valueLines(input, arg))];

  let left = QUESTION_ROWS - sum(lines.map(rowsOf));
  let missing = 0;
  // Whether one field has been cut: each after it gets one line.
  let cut = false;
  let named = 0;
  const unnamed = { fields: 0, characters: 0 };
  for (const field of others) {
    const pastRows = cut || left <= 0;
    if (pastRows && named === NAMED_FIELDS) {
      unnamed.fields++;
      unnamed.characters += lengthOf(field);
      continue;
    }
    if (pastRows) named++;
    const name = shortName(field);
    missing += name.missing;
    const room = (pastRows ? 1 : left) * COLUMNS;
    const whole = lineWithin(name.prefix, field.json, room);
    if (whole !== undefined) {
      lines.push(whole);
      if (!pastRows) left -= rowsOf(whole);
    } else if (!cut) {
      cut = true;
      // A name that fills its row still leaves one for the value.
      const start = beginning(
        field.json,
        room > name.prefix.length ? room - name.prefix.length : COLUMNS,
      );
      missing += start.missing;
      lines.push(`${name.prefix}${start.text} (${start.missing} more characters not shown)`);
    } else {
      missing += field.json.length;
      lines.push(`${name.prefix}${field.json.length} characters not shown`);
    }
  }
  if (unnamed.fields > 0) {
    missing += unnamed.characters;
    const more = unnamed.fields === 1 ? "1 more field" : `${unnamed.fields} more fields`;
    lines.push(`  ${more}: ${unnamed.characters} characters not shown`);
  }
  return { lines, missing };
}

/**
 * The fields a rule reads, in the order the tool declares them, then the others, shortest
 * first, and after them all the ones the tool never receives.
 */
function inOrder(
  fields: ReadonlyArray<Field>,
  read: ReadonlySet<string>,
): { readonly first: Field[]; readonly others: Field[] } {
  const isRead = (field: Field): boolean =>
    field.taken && field.name !== undefined && read.has(field.name);
  const byName = new Map(fields.filter(isRead).map((field) => [field.name, field]));
  const first = [...read].flatMap((name) => byName.get(name) ?? []);
  const others = fields
    .filter((field) => !isRead(field))
    .sort((a, b) => Number(b.taken) - Number(a.taken) || lengthOf(a) - lengthOf(b));
  return { first, others };
}

/** A dotted field's values, one line each; for a command also what it runs in and with. */
function valueLines(input: unknown, arg: OperativeArg): string[] {
  if (!arg.field.includes(".")) return [];
  const lines = readOperativeField(input, arg).map(
    (value) => `  ${arg.field}: ${escapeDisplayControls(jsonOf(value))}`,
  );
  if (arg.kind !== "command") return lines;
  // A command's own object may say where it runs, with what environment and input.
  const owner = arg.field.split(".").slice(0, -1);
  for (const name of [arg.within, arg.env, arg.stdin]) {
    if (name === undefined) continue;
    for (const { at, value } of valuesAt(input, [...owner, name], "")) {
      lines.push(`  ${at}: ${escapeDisplayControls(jsonOf(value))}`);
    }
  }
  return lines;
}

/** What stands at a path, through every array on the way, each with its place (`steps[1].cwd`). */
function valuesAt(
  from: unknown,
  path: ReadonlyArray<string>,
  at: string,
  depth = 0,
): Array<{ readonly at: string; readonly value: unknown }> {
  const [name, ...rest] = path;
  if (name === undefined) return [{ at, value: from }];
  // As deep as a rule reads (`readOperativeField`).
  if (from === null || typeof from !== "object" || depth > 64) return [];
  if (Array.isArray(from)) {
    return from.flatMap((element, i) => valuesAt(element, path, `${at}[${i}]`, depth + 1));
  }
  if (!Object.hasOwn(from, name)) return [];
  const value = (from as Record<string, unknown>)[name];
  return valuesAt(value, rest, at === "" ? name : `${at}.${name}`, depth + 1);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fieldsOf(input: unknown, json: string, notTaken: ReadonlySet<string>): Field[] {
  if (!isObject(input)) return [{ name: undefined, json, taken: true }];
  return Object.entries(input).flatMap(([name, value]) => {
    const text: string | undefined = JSON.stringify(value);
    return text === undefined ? [] : [{ name, json: text, taken: !notTaken.has(name) }];
  });
}

function jsonOf(value: unknown): string {
  return JSON.stringify(value ?? null) ?? "null";
}

/** A field on its line, whole and escaped. */
function wholeLine(field: Field): string {
  return prefixOf(field) + escapeDisplayControls(field.json);
}

/** {@link wholeLine} when it is at most `room` characters long. */
function lineWithin(prefix: string, json: string, room: number): string | undefined {
  if (prefix.length + json.length > room) return undefined;
  const line = prefix + escapeDisplayControls(json);
  return line.length > room ? undefined : line;
}

/** A line up to its value: the indent and the name, one that is no plain word as escaped JSON. */
function prefixOf(field: Field): string {
  if (field.name === undefined) return "  ";
  return `${indentOf(field)}${displayName(field.name)}: `;
}

function indentOf(field: Field): string {
  return field.taken ? "  " : `  ${NOT_USED}`;
}

function displayName(name: string): string {
  return PLAIN_NAME.test(name) ? name : escapeDisplayControls(JSON.stringify(name));
}

/** {@link prefixOf}, with a long name cut between characters and its missing part counted. */
function shortName(field: Field): { readonly prefix: string; readonly missing: number } {
  const { name } = field;
  if (name === undefined || name.length <= NAME_CHARS)
    return { prefix: prefixOf(field), missing: 0 };
  const start = name.slice(0, isPairAt(name, NAME_CHARS - 1) ? NAME_CHARS - 1 : NAME_CHARS);
  const missing = name.length - start.length;
  const cut = `${displayName(start)} (${missing} more characters in its name)`;
  return { prefix: `${indentOf(field)}${cut}: `, missing };
}

/**
 * As much of the start of `json` as takes at most `room` characters once escaped. It ends
 * between characters, and before a backslash sequence rather than inside one.
 */
function beginning(
  json: string,
  room: number,
): { readonly text: string; readonly missing: number } {
  let text = "";
  let end = 0;
  while (end < json.length) {
    const next = escapeDisplayControls(json.slice(end, end + unitAt(json, end)));
    if (text.length + next.length > room) break;
    text += next;
    end += unitAt(json, end);
  }
  return { text, missing: json.length - end };
}

/** The length of what stands at `i` and is never split: an escape, a surrogate pair, or one character. */
function unitAt(json: string, i: number): number {
  if (json[i] === "\\") return json[i + 1] === "u" ? 6 : 2;
  return isPairAt(json, i) ? 2 : 1;
}

function isPairAt(text: string, i: number): boolean {
  return (text.codePointAt(i) ?? 0) > 0xffff;
}

function topLevelOf(field: string): string {
  return field.split(".")[0] ?? field;
}

/** A field's own length: its name and its value as JSON. */
function lengthOf(field: Field): number {
  return (field.name ?? "").length + field.json.length;
}

function rowsOf(line: string): number {
  return Math.max(1, Math.ceil(line.length / COLUMNS));
}

function textOf(lines: ReadonlyArray<string>): string {
  return lines.map((line) => `${line}\n`).join("");
}

function sum(counts: ReadonlyArray<number>): number {
  return counts.reduce((total, count) => total + count, 0);
}
