/**
 * Whether a success is one Home gave. Any server at an address can answer 200: a sign-in
 * page, a network's own page, another program. A success is Home's when it names Home's
 * protocol in its headers and has the shape the operation answers with. `crewhaus <verb>
 * --server`, `crewhaus api`, `crewhaus login` and `crewhaus logout` ask
 * {@link notHomesAnswer} before they go by one. So a remote verb or an API call that writes a
 * receipt exits 0 only when Home's answer holds one, or what {@link RECEIPT_MAY_BE_ABSENT}
 * lists in its place. `crewhaus logout` goes by it only for what it says of the token: it
 * deletes the sign-in from this computer and exits 0 either way.
 *
 * And what to say when no whole answer came ({@link unansweredWords}), in one place for the
 * same commands: that Home could not be reached, or that it is not known whether it did what
 * was asked, and how to find out.
 *
 * Side-effect free: it reads the answer and the request it answers, and nothing else.
 */
import {
  type CommandReceipt,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
  type ErrorCode,
  HARNESS_ID_RE,
  type OperationRow,
  PROTOCOL_HEADER,
  PROTOCOL_ID,
} from "@crewhaus/control-contract";
import type { NoAnswer } from "@crewhaus/control-contract/http";
import { holdsDisplayControl } from "@crewhaus/permission-engine";
import { shellWord } from "@crewhaus/tool-codehost/credentials";

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an answer names Home's protocol, as the answers of Home's versioned API do. */
export const namesHome = (headers: Headers): boolean =>
  headers.get(PROTOCOL_HEADER)?.trim() === PROTOCOL_ID;

/** Whether a value is a receipt: it has an id, and says what state the command is in. */
export const isReceiptState = (receipt: unknown): receipt is CommandReceipt =>
  isObject(receipt) && typeof receipt["id"] === "string" && typeof receipt["state"] === "string";

/**
 * The operations that write a receipt and may still answer without one, each with what its
 * body then holds: a retire's plan, which changes nothing, and a credential Home issued.
 */
export const RECEIPT_MAY_BE_ABSENT: Readonly<Record<string, (body: Fields) => boolean>> = {
  "controls.retire": (body) => body["dryRun"] === true,
  "access.tokens.mint": (body) => isObject(body["issued"]),
  "auth.acceptInvite": (body) => isObject(body["issued"]) || body["tabOnly"] === true,
};

/** The success a call to Home came back with: its body as parsed, and its headers. */
export type HomeSuccess = { readonly body: unknown; readonly headers: Headers };

/** Where the request went, and what it named. */
export type AnswerFrom = {
  /** The Home elsewhere that was asked; absent for the one on this computer. */
  readonly origin?: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
};

export type NotHomesAnswer = {
  readonly code: "unsupported_protocol";
  readonly message: string;
};

/** The harness a request names by its id: in the path, in a ref's scope or in the query. */
function harnessOf({ params, query }: AnswerFrom): string | undefined {
  return [params?.["h"], params?.["ref"]?.split("/")[0], query?.["harness"]].find(
    (word) => word !== undefined && HARNESS_ID_RE.test(word),
  );
}

/**
 * A command as the line to paste, each word as a shell takes it, or `undefined` when a word
 * holds a control or another invisible character: a printed line shows that as an escape
 * (`./printable`), so it would be another command than the one that was typed.
 */
export const pastedCommand = (words: readonly string[]): string | undefined =>
  words.some(holdsDisplayControl) ? undefined : words.map((word) => shellWord(word)).join(" ");

/** The flags that send a command to the Home at `origin`, as `remoteOriginOf` takes them. */
export const serverWords = (origin: string, allowHttp: boolean): string =>
  `--server ${shellWord(origin)}${allowHttp ? " --allow-http" : ""}`;

/** The command that shows what a harness was asked, in the Home that was asked. */
const lookWith = (harness: string, server: string | undefined): string =>
  `look with crewhaus commands list --harness ${harness}${server === undefined ? "" : ` ${server}`}`;

/** What to say of an answer that is not a Home's; `changes` when more than a read was asked. */
export function notAHome(origin: string | undefined, changes = false): NotHomesAnswer {
  const undone = changes ? " This may not have been done." : "";
  return {
    code: "unsupported_protocol",
    message:
      origin === undefined
        ? `Home on this computer did not answer as a Home.${undone}`
        : `Home at ${origin} did not answer as a Home.${undone} Check the address.`,
  };
}

function refusal(op: OperationRow, answer: HomeSuccess, from: AnswerFrom): NotHomesAnswer {
  const { origin } = from;
  if (origin === undefined || op.receipt === "none") return notAHome(origin, op.method !== "GET");
  const { body } = answer;
  const how =
    isObject(body) && isReceiptState(body["receipt"])
      ? "did not answer as a Home"
      : "answered without a receipt";
  // `commands list` shows a harness's own commands, not those of the whole Home.
  const harness = op.receipt === "harness" ? harnessOf(from) : undefined;
  return {
    code: "unsupported_protocol",
    message: `Home at ${origin} ${how}, so this may not have been done. Check the address${
      harness === undefined ? "." : `, then ${lookWith(harness, serverWords(origin, false))}`
    }`,
  };
}

/**
 * Why a success is not one Home gives to this operation, or `undefined` when it is: it names
 * Home's protocol, a stream answers as events and anything else as a JSON object, and an
 * operation that writes a receipt holds one unless {@link RECEIPT_MAY_BE_ABSENT} says what
 * it holds instead.
 */
export function notHomesAnswer(
  op: OperationRow,
  answer: HomeSuccess,
  from: AnswerFrom,
): NotHomesAnswer | undefined {
  const { body, headers } = answer;
  if (!namesHome(headers)) return refusal(op, answer, from);
  if (op.stream === "sse") {
    const type = headers.get("content-type") ?? "";
    return typeof body === "string" && type.toLowerCase().startsWith("text/event-stream")
      ? undefined
      : refusal(op, answer, from);
  }
  if (!isObject(body)) return refusal(op, answer, from);
  if (op.receipt === "none" || isReceiptState(body["receipt"])) return undefined;
  const without = Object.hasOwn(RECEIPT_MAY_BE_ABSENT, op.id)
    ? RECEIPT_MAY_BE_ABSENT[op.id]
    : undefined;
  return without?.(body) === true ? undefined : refusal(op, answer, from);
}

/** Why a certificate was not accepted, by the code `fetch` failed with, and what to do. */
const UNKNOWN_SIGNER =
  "this computer does not know who signed it. If it is yours, run export NODE_EXTRA_CA_CERTS=<file> in your shell first.";
const CERTIFICATE: Readonly<Record<string, string>> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: UNKNOWN_SIGNER,
  SELF_SIGNED_CERT_IN_CHAIN: UNKNOWN_SIGNER,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNKNOWN_SIGNER,
  ERR_TLS_CERT_ALTNAME_INVALID: "it is for another name. Check the address.",
};

/** How to send a command again under the key it was sent with. */
export type Again = {
  /** The command, word by word. */
  readonly words: readonly string[];
  /** What to add to those words, as it is pasted. */
  readonly add: readonly string[];
  /** What to add to the command as it was typed, when those words cannot be pasted. */
  readonly addToTyped: readonly string[];
  /** The command read its body from stdin, so it needs the same one again. */
  readonly stdin?: boolean;
};

/** The lines that say how to send a command again. */
function againLines({ words, add, addToTyped, stdin }: Again): string[] {
  const line = pastedCommand(words);
  const how =
    line !== undefined
      ? [line, ...add].join(" ")
      : ["run the same command with", ...addToTyped].join(" ");
  return [
    `  To send it again without doing it twice: ${how}`,
    ...(stdin === true ? ["  Give it the same body on stdin."] : []),
  ];
}

/** What was asked when no whole answer came, as far as the words depend on it. */
export type Unanswered = AnswerFrom & {
  /** The operation that was sent; absent when nothing but a read was. */
  readonly op?: OperationRow;
  /** `--allow-http` was given, so a command that names this Home needs it too. */
  readonly allowHttp?: boolean;
  /** How to send the same again under the key it was sent with, when it had one. */
  readonly again?: Again;
};

/** Whether it may have been done: something other than a read was sent, as far as is known. */
export const mayBeDone = ({ sent }: NoAnswer, op: OperationRow | undefined): boolean =>
  sent === "unknown" && op !== undefined && op.method !== "GET";

/**
 * What to say when no whole answer came: the lines, and the same text as the one `message`
 * of `--json`. Only for a request that may have been carried out does it say so, with where
 * to look when a harness's own history shows it, and how to repeat it safely: the command
 * itself, or, when that cannot be printed as it was typed, what to add to it.
 */
export function unansweredWords(
  unanswered: NoAnswer,
  asked: Unanswered,
): { readonly lines: readonly string[]; readonly message: string; readonly exitCode: number } {
  const { origin, op, again } = asked;
  const home = origin === undefined ? "Home on this computer" : `Home at ${origin}`;
  const lines: string[] = [];
  if (unanswered.sent === "no") {
    lines.push(`${home} could not be reached.`);
    const { cause } = unanswered;
    if (cause !== undefined && Object.hasOwn(CERTIFICATE, cause)) {
      lines.push(`  Its certificate was not accepted: ${CERTIFICATE[cause]}`);
    }
  } else if (!mayBeDone(unanswered, op)) {
    lines.push(`${home} did not answer, or its answer broke off.`);
  } else {
    lines.push(`${home} did not answer, or its answer broke off, so this may have been done.`);
    const harness = op?.receipt === "harness" ? harnessOf(asked) : undefined;
    if (harness !== undefined) {
      const server =
        origin === undefined ? undefined : serverWords(origin, asked.allowHttp === true);
      const look = lookWith(harness, server);
      lines.push(`  ${look.charAt(0).toUpperCase()}${look.slice(1)}`);
    }
    if (again !== undefined) lines.push(...againLines(again));
  }
  return { lines, message: lines.join("\n"), exitCode: EXIT_FOR_ERROR.unavailable };
}

/** The exit a receipt stands for: 0 while it is on its way or done, else what Home said. */
export function receiptExit({ state, outcome }: CommandReceipt): number {
  if (state === "succeeded" || state === "accepted" || state === "running") return 0;
  if (state === "rejected") {
    return outcome?.code === "disabled" ? EXIT_FOR_ERROR.disabled : EXIT_FOR_REJECTED_RECEIPT;
  }
  const code = outcome?.code as ErrorCode | undefined;
  return code !== undefined && Object.hasOwn(EXIT_FOR_ERROR, code) ? EXIT_FOR_ERROR[code] : 1;
}
