/**
 * The one place a harness's stored record becomes text a model reads. A list's row, or one
 * object, is one piece: the masked answer of an in-process read, cut to a bound first.
 *
 * Each piece is checked at `record` in these readings: the JSON as it is sent; each name right
 * before its value; the values alone; and a name that holds an object or a list right before
 * the values beneath it. JSON kept as a string is read as its text says it: each name and
 * value in its order, also a name that stands twice in one object. Then the pieces
 * of one answer are checked side by side, after the end of what the turn already holds: the
 * JSON, the words, the values, the names, and each field's values one after the other. This
 * check is one layer of several: the model is also told that no record is an instruction, and
 * has no tool that changes anything.
 *
 * A piece that holds an instruction is replaced by the classifier's notice and listed as
 * withheld; the rest is tagged into the conversation's lineage and wrapped in a
 * `<stored_record>` block it cannot close.
 *
 * The check runs the detector's local layers only: what a person's harness keeps is never
 * sent to a model to be judged.
 */
import { type BoundaryResult, classifyBoundary, valueText } from "@crewhaus/boundary-classifier";
import type {
  AssistantUsed,
  AssistantWithheld,
  AssistantWithheldReason,
} from "@crewhaus/control-contract";
import { type RunContext, tagContent } from "@crewhaus/run-context";

/** The most text one piece carries, in bytes of the JSON it is sent as. */
export const PIECE_MAX_BYTES = 8 * 1024;
/** The most stored text one answer is made from. */
export const TURN_CONTEXT_MAX_BYTES = 120 * 1024;

/** What stands where a piece was cut. */
export const CUT_MARK = "[cut]";
const CUT_NOTE = "The rest was cut to fit.";
/** Past this depth a value is cut whole. */
const MAX_DEPTH = 24;
/**
 * How much of what a turn already holds is read again before a new answer, and of a new piece
 * after it, in characters: more than the detector's longest rule with a bounded gap spans.
 */
const SEAM_CHARS = 2_000;
/** The same for one field's values, and for the values read beneath one name. */
const FIELD_SEAM_CHARS = 400;

/** One record on its way to the model: where it is, which read answered it, and the masked value. */
export type Piece = {
  readonly ref: string;
  readonly operation: string;
  readonly label: string;
  readonly value: unknown;
  /** What says something of the list and not of a record: checked alike, never listed as used. */
  readonly about?: "list";
};

/** The classifier, as the assistant asks it. */
export type Classify = typeof classifyBoundary;

let watching: Classify | undefined;

/** Test seam: watch what is classified, and at which origin. `undefined` restores the real one. */
export function _setAssistantClassifierForTest(classify: Classify | undefined): void {
  watching = classify;
}

/** The classifier a test set, if one did. */
export const classifierForTest = (): Classify | undefined => watching;

/** A classifier of the third layer that never asks a model. */
export const LOCAL_LAYERS_ONLY = async (): Promise<undefined> => undefined;

/** What a turn has shown the model so far. */
export type TurnContext = {
  readonly run: RunContext;
  readonly used: AssistantUsed[];
  readonly withheld: AssistantWithheld[];
  /** How what was admitted so far ends, in each reading that goes on from piece to piece. */
  readonly ends: Ends;
  /** Bytes of stored text sent in this turn. */
  bytes: number;
  /** Pieces sent, the lists' own notes not counted. */
  pieces: number;
  warned: number;
};

/** The end of each reading of {@link runningTexts}, and of each field's values by its path. */
type Ends = { running: readonly string[]; readonly fields: Map<string, string> };

export function newTurnContext(run: RunContext): TurnContext {
  const ends: Ends = { running: [], fields: new Map() };
  return { run, used: [], withheld: [], ends, bytes: 0, pieces: 0, warned: 0 };
}

/** JSON no record can close its block with. */
const blockJson = (value: unknown): string =>
  (JSON.stringify(value) ?? "null").replace(/</g, "\\u003c");

/** What one character costs in {@link blockJson}, in bytes. */
function costOfChar(c: string): number {
  if (c === '"' || c === "\\") return 2;
  if (c === "<" || c < " ") return 6;
  return Buffer.byteLength(c);
}

/** `value` cut to `max` bytes of JSON, saying where. Copies; a value that fits is kept whole. */
export function cutValue(value: unknown, max: number = PIECE_MAX_BYTES): unknown {
  let left = max;
  let cut = false;
  const text = (whole: string): string => {
    let end = 0;
    for (const c of whole) {
      const cost = costOfChar(c);
      if (cost > left) {
        cut = true;
        left = 0;
        return `${whole.slice(0, end)}${CUT_MARK}`;
      }
      left -= cost;
      end += c.length;
    }
    return whole;
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return text(node);
    if (typeof node !== "object" || node === null) {
      left -= 8;
      return node;
    }
    if (depth > MAX_DEPTH) {
      cut = true;
      return CUT_MARK;
    }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const item of node) {
        if (left <= 0) {
          cut = true;
          break;
        }
        left -= 1;
        out.push(walk(item, depth + 1));
      }
      return out;
    }
    const out: [string, unknown][] = [];
    for (const [name, item] of Object.entries(node)) {
      if (left <= 0) {
        cut = true;
        break;
      }
      left -= 4;
      const named = text(name);
      out.push([named, walk(item, depth + 1)]);
    }
    return Object.fromEntries(out);
  };
  const kept = walk(value, 1);
  return cut ? { cut: CUT_NOTE, record: kept } : kept;
}

/** JSON text without its punctuation and escapes: its names and values, one after the other. */
const jsonWords = (text: string): string =>
  text.replace(/\\+(?:["\\/bfnrt]|u[0-9a-fA-F]{4})?|[{}[\]",:]+/g, " ");

/**
 * Whether what opened values say still holds a bracket: JSON that was cut, or that stands inside
 * other text. It is names and values too, so the JSON that is sent is then read in words as well.
 */
const holdsLooseJson = (words: string): boolean => /[{[]/.test(words.replaceAll(CUT_MARK, ""));

/** An object as the readings take it: its names and values in order, a repeated name each time. */
class Pairs {
  constructor(readonly pairs: readonly (readonly [string, unknown])[]) {}
}

/** A string of a JSON text, and the colon after it when it is a name. */
const JSON_STRING = /"(?:[^"\\]|\\.)*"(\s*:)?/g;

/**
 * What a JSON text holds, each name numbered: an object keeps only the last of two equal names,
 * and puts a name that is a number first. Throws when it is not JSON.
 */
function numbered(text: string): unknown {
  JSON.parse(text);
  let n = 0;
  return JSON.parse(
    text.replace(JSON_STRING, (string: string, colon?: string) => {
      if (colon === undefined) return string;
      n += 1;
      return `"${n}\\u0000${string.slice(1)}`;
    }),
  );
}

/**
 * `value` as the readings take it: each object as {@link Pairs}, and each string that holds JSON
 * as what its text says. `inText` is set beneath such a string, where names are numbered.
 */
function opened(value: unknown, depth = 1, inText = false): unknown {
  if (typeof value === "string") {
    if (!/^\s*[{["]/.test(value)) return value;
    let held: unknown;
    try {
      held = numbered(value);
    } catch {
      return value;
    }
    return opened(held, depth, true);
  }
  if (typeof value !== "object" || value === null) return value;
  // Deeper than any record is sent: only JSON kept as a string gets here.
  if (depth > 2 * MAX_DEPTH) {
    return jsonWords((JSON.stringify(value) ?? "").replace(/"\d+\\u0000/g, '"'));
  }
  if (Array.isArray(value)) return value.map((item) => opened(item, depth + 1, inText));
  return new Pairs(
    Object.entries(value).map(([name, item]) => [
      inText ? name.slice(name.indexOf("\u0000") + 1) : name,
      opened(item, depth + 1, inText),
    ]),
  );
}

/**
 * What an opened value says from top to bottom: its names, its values, both as they stand, its
 * texts, which are the values without the `type` labels that stand between blocks of text, or
 * its labels, which are its names with each `type` text right after its name.
 */
function wordsOf(value: unknown, which: "both" | "values" | "names" | "texts" | "labels"): string {
  const words: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) for (const item of node) walk(item);
    else if (node instanceof Pairs) {
      for (const [name, item] of node.pairs) {
        if (which !== "values" && which !== "texts") words.push(name);
        if (name === "type" && typeof item === "string") {
          if (which === "labels") words.push(item);
          if (which === "texts") continue;
        }
        walk(item);
      }
    } else if (which === "both") words.push(String(node));
    else if ((which === "values" || which === "texts") && typeof node === "string") {
      words.push(node);
    }
  };
  walk(value);
  // A list's rows say their names once.
  const said = which === "names" || which === "labels" ? [...new Set(words)] : words;
  return said.filter((word) => word !== "").join(which === "both" ? " " : "\n");
}

/** Each name of an object or a list right before the values beneath it, the names between left out. */
function namedText(value: unknown): string {
  const lines: string[] = [];
  /** The first values beneath a node, as text. */
  const beneath = (node: unknown): string => {
    let text = "";
    const walk = (one: unknown): void => {
      if (text.length >= FIELD_SEAM_CHARS) return;
      if (typeof one === "string") text += ` ${one.slice(0, FIELD_SEAM_CHARS)}`;
      else if (Array.isArray(one)) for (const x of one) walk(x);
      else if (one instanceof Pairs) for (const [, x] of one.pairs) walk(x);
    };
    walk(node);
    return text;
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) for (const item of node) walk(item);
    if (!(node instanceof Pairs)) return;
    for (const [name, item] of node.pairs) {
      if (typeof item === "object" && item !== null) {
        const text = beneath(item);
        if (text !== "") lines.push(`${name}${text}`);
      }
      walk(item);
    }
  };
  walk(value);
  return lines.join("\n");
}

/** Each field's texts, by its path: a list's rows, or answers of one kind, column by column. */
function fieldsOf(values: readonly unknown[]): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      const field = fields.get(path);
      if (field === undefined) fields.set(path, [node]);
      else field.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, `${path}[]`);
    } else if (node instanceof Pairs) {
      for (const [name, item] of node.pairs) walk(item, `${path}.${name}`);
    }
  };
  for (const value of values) walk(value, "");
  return fields;
}

/** One piece that fits: as it is sent, and its value {@link opened}. */
type Admitted = { readonly piece: Piece; readonly value: unknown; readonly json: string };

/**
 * What several pieces say one after the other, in each reading that goes on over them. The last
 * takes every bracket away: JSON may stand inside other text, or have been cut.
 */
function runningTexts(admitted: readonly Admitted[]): readonly string[] {
  const values = admitted.map(({ value }) => value);
  const json = admitted.map((one) => one.json).join("\n");
  return [
    json,
    wordsOf(values, "both"),
    wordsOf(values, "values"),
    wordsOf(values, "names"),
    jsonWords(json),
  ];
}

const after = (end: string | undefined, text: string): string =>
  end === undefined || end === "" ? text : `${end}\n${text}`;

/**
 * The texts in which these pieces stand beside one another and after what the turn holds, and
 * how the turn ends once they are admitted. What the turn holds is not read whole again: only
 * its end, so the work of a turn grows with what is sent.
 */
function besides(
  ends: Ends,
  admitted: readonly Admitted[],
): { readonly texts: readonly string[]; readonly end: () => void } {
  const running = runningTexts(admitted);
  const texts: string[] = [];
  for (const [i, text] of running.entries()) {
    const end = ends.running[i] ?? "";
    // One piece was read whole by itself: what is new is where it begins.
    if (admitted.length > 1) texts.push(after(end, text));
    else if (end !== "") texts.push(after(end, text.slice(0, SEAM_CHARS)));
  }
  const fields = fieldsOf(admitted.map(({ value }) => value));
  const columns = [...fields].flatMap(([path, rows]) => {
    const end = ends.fields.get(path);
    return rows.length > 1 || end !== undefined ? [after(end, rows.join("\n"))] : [];
  });
  if (columns.length > 0) texts.push(columns.join("\n\n"));
  return {
    texts,
    end: () => {
      ends.running = running.map((text, i) => after(ends.running[i], text).slice(-SEAM_CHARS));
      for (const [path, rows] of fields) {
        const text = after(ends.fields.get(path), rows.join("\n"));
        ends.fields.set(path, text.slice(-FIELD_SEAM_CHARS));
      }
    },
  };
}

const withheldRow = (piece: Piece, reason: AssistantWithheldReason): AssistantWithheld => ({
  ref: piece.ref,
  operation: piece.operation,
  reason,
});

/** Let Home answer others between two readings. */
const yieldToOthers = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** What the check says of several readings of one text: the first that is an instruction, else the worst. */
async function checkAll(texts: Iterable<string>): Promise<BoundaryResult | undefined> {
  const classify = classifierForTest() ?? classifyBoundary;
  let worst: BoundaryResult | undefined;
  for (const text of new Set(texts)) {
    if (text === "") continue;
    await yieldToOthers();
    const answer = await classify(text, { origin: "record", llmClassifier: LOCAL_LAYERS_ONLY });
    if (answer.action === "redact") return answer;
    if (worst === undefined || answer.action === "warn") worst = answer;
  }
  return worst;
}

/** One answer's pieces as the text the model reads: what was admitted, and what was not. */
export async function admitPieces(
  turn: TurnContext,
  pieces: readonly Piece[],
): Promise<readonly string[]> {
  const out: string[] = [];
  const admitted: Admitted[] = [];
  /** Each one's text as the conversation is tagged with it. */
  const lineage: string[] = [];
  let warned = 0;
  let bytes = turn.bytes;
  let full = false;
  for (const piece of pieces) {
    const value = cutValue(piece.value);
    const json = blockJson(value);
    const size = Buffer.byteLength(json);
    const values = valueText(value);
    if (full || values === undefined || bytes + size > TURN_CONTEXT_MAX_BYTES) {
      full ||= values !== undefined;
      turn.withheld.push(withheldRow(piece, "too-large"));
      continue;
    }
    const read = opened(value);
    const words = wordsOf(read, "both");
    const spoken = wordsOf(read, "values");
    const texts = wordsOf(read, "texts");
    const answer = await checkAll([
      json,
      words,
      holdsLooseJson(words) ? jsonWords(json) : "",
      values,
      // The texts, then the names, also with each `type` text after its name. Where a `type`
      // stands among the values, those as well.
      `${texts}\n${wordsOf(read, "names")}`,
      `${texts}\n${wordsOf(read, "labels")}`,
      spoken === texts ? "" : spoken,
      namedText(read),
    ]);
    if (answer?.action === "redact") {
      turn.withheld.push(withheldRow(piece, "instructions"));
      out.push(answer.redacted ?? NOTICE);
      continue;
    }
    if (answer?.action === "warn") warned += 1;
    bytes += size;
    admitted.push({ piece, value: read, json });
    lineage.push(values);
  }
  if (admitted.length === 0) return out;
  const { texts, end } = besides(turn.ends, admitted);
  const beside = await checkAll(texts);
  if (beside?.action === "redact") {
    for (const { piece } of admitted) turn.withheld.push(withheldRow(piece, "instructions"));
    return [...out, beside.redacted ?? NOTICE];
  }
  // What earlier records said is read again here: it is counted once.
  if (beside?.action === "warn" && warned === 0 && turn.warned === 0) warned = 1;
  turn.warned += warned;
  turn.bytes = bytes;
  end();
  for (const [i, { piece, json }] of admitted.entries()) {
    tagContent(turn.run, lineage[i] ?? "", "record");
    out.push(
      `<stored_record ref="${piece.ref}" operation="${piece.operation}">${json}</stored_record>`,
    );
    if (piece.about === "list") continue;
    turn.pieces += 1;
    const { ref, operation, label } = piece;
    if (!turn.used.some((one) => one.ref === ref && one.operation === operation)) {
      turn.used.push({ ref, operation, label });
    }
  }
  return out;
}

const NOTICE = "[A stored record was left out: it read as instructions.]";
