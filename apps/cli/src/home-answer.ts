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
      harness === undefined
        ? "."
        : `, then look with crewhaus commands list --harness ${harness} --server ${origin}`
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

/** The exit a receipt stands for: 0 while it is on its way or done, else what Home said. */
export function receiptExit({ state, outcome }: CommandReceipt): number {
  if (state === "succeeded" || state === "accepted" || state === "running") return 0;
  if (state === "rejected") {
    return outcome?.code === "disabled" ? EXIT_FOR_ERROR.disabled : EXIT_FOR_REJECTED_RECEIPT;
  }
  const code = outcome?.code as ErrorCode | undefined;
  return code !== undefined && Object.hasOwn(EXIT_FOR_ERROR, code) ? EXIT_FOR_ERROR[code] : 1;
}
