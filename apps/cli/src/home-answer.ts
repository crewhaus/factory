/**
 * Whether a success is one Home gave. Any server at an address can answer 200: a sign-in
 * page, a network's own page, another program. `crewhaus <verb> --server` and `crewhaus api`
 * ask {@link notHomesAnswer} before they print a success, so a command that changes
 * something exits 0 only when Home answered with a receipt for it.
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
} from "@crewhaus/control-contract";

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

function refusal(op: OperationRow, from: AnswerFrom): NotHomesAnswer {
  const { origin } = from;
  const write = op.receipt !== "none";
  const say = (message: string): NotHomesAnswer => ({ code: "unsupported_protocol", message });
  if (origin === undefined) {
    return say(
      `Home on this computer did not answer as a Home.${write ? " This may not have been done." : ""}`,
    );
  }
  if (!write) return say(`Home at ${origin} did not answer as a Home. Check the address.`);
  // `commands list` shows a harness's own commands, not those of the whole Home.
  const harness = op.receipt === "harness" ? harnessOf(from) : undefined;
  return say(
    `Home at ${origin} answered without a receipt, so this may not have been done. Check the address${
      harness === undefined
        ? "."
        : `, then look with crewhaus commands list --harness ${harness} --server ${origin}`
    }`,
  );
}

/**
 * Why a success is not one Home gives to this operation, or `undefined` when it is: a
 * stream answers as events, anything else as a JSON object, and an operation that writes a
 * receipt holds one unless {@link RECEIPT_MAY_BE_ABSENT} says what it holds instead.
 */
export function notHomesAnswer(
  op: OperationRow,
  answer: HomeSuccess,
  from: AnswerFrom,
): NotHomesAnswer | undefined {
  if (op.stream === "sse") {
    const type = answer.headers.get("content-type") ?? "";
    return type.toLowerCase().startsWith("text/event-stream") ? undefined : refusal(op, from);
  }
  const { body } = answer;
  if (!isObject(body)) return refusal(op, from);
  if (op.receipt === "none" || isReceiptState(body["receipt"])) return undefined;
  const without = Object.hasOwn(RECEIPT_MAY_BE_ABSENT, op.id)
    ? RECEIPT_MAY_BE_ABSENT[op.id]
    : undefined;
  return without?.(body) === true ? undefined : refusal(op, from);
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
