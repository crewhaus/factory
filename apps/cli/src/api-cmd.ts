/**
 * `crewhaus api <operation>`: call one operation of Home's versioned API by its id.
 *
 * On this computer it reaches the running Home: on macOS and Linux Home's own key goes
 * only over Home's own socket, and on Windows over loopback only to a running Home at a
 * loopback IP address. Otherwise it sends nothing and says why. With
 * `--server <url>`, or `CREWHAUS_SERVER` when no `--server` is given (refused when a
 * dotenv file in the folder defines it, and never used in a command Home runs as a job), it
 * uses the personal token `crewhaus login` kept for that Home; plain http to another computer
 * needs `--allow-http`. Paths are built from the operation table Home publishes, so the CLI keeps
 * no route map. It prints the answer as Home sent it (a masked field stays masked), with
 * every display control escaped (`./printable`), and exits 0 on success, with the receipt's
 * own exit when Home did not carry the command out, 54 when what answered is not a Home
 * (`./home-answer`), or with the control band's code for the error Home named. When no whole
 * answer came it exits 52, and for an operation that writes it says that this may have been
 * done, where to look, and how to send it again without doing it twice. When Home answers as it
 * does to a request without a sign-in, the sign-in was lost on the way: nothing more is sent,
 * and the exit is 50.
 *
 * An operation that takes an `Idempotency-Key` is always sent with one, the one given with
 * `--idempotency-key` or a fresh one; any other is sent without, and refused when one is given.
 *
 * An operation that writes (any method but GET) is refused before anything is sent, on
 * either way to Home, when an agent's tool started the command (`CREWHAUS_AGENT_TOOL`) or
 * Home runs it as a job for someone it did not decide is the owner.
 *
 * Side-effect free on import; every I/O comes through `ApiDeps`, so a test drives it.
 */
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  EXIT_FOR_ERROR,
  IDEMPOTENCY_VALUE_RE,
  OPERATIONS,
  type OperationRow,
  PROTOCOL_ID,
  mintUlid,
} from "@crewhaus/control-contract";
import { type CallAnswer, createClient } from "@crewhaus/control-contract/http";
import { parseFamilyArgs as parseArgs } from "./family-args";
import {
  type Again,
  isReceiptState,
  mayBeDone,
  notAHome,
  notHomesAnswer,
  receiptExit,
  serverWords,
  unansweredWords,
} from "./home-answer";
import { exitLines, jsonOut, jsonSafe, printable } from "./printable";
import {
  type CommandFolder,
  type SecretsStore,
  envServerOf,
  homeJobRefusalOf,
  localTransport,
  remoteFetch,
  remoteHomeOf,
  signInRootOf,
  writeMarkerRefusal,
} from "./remote-homes";
import type { CliFamily } from "./verbs";

/**
 * The `api` family: one sub-verb, run bare. The operation id is a positional, never a sub
 * key (ids hold a dot).
 */
export const CLI_FAMILY = {
  verb: "api",
  since: "0.9.0",
  bare: "call",
  sub: {
    call: {
      flags: {
        param: "values",
        "body-file": "value",
        query: "values",
        server: "value",
        "allow-http": "boolean",
        "idempotency-key": "value",
        json: "boolean",
      },
    },
  },
} as const satisfies CliFamily;

/**
 * The folder's dotenv files choose neither Home, nor its directories, nor the way there over
 * plain http; over https a proxy they name is used, and sees no token.
 */
export type ApiDeps = CommandFolder & {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly secrets?: SecretsStore;
  readonly readStdin?: () => Promise<string>;
  /** Whether the process holding Home's lock is running (default: signal 0). */
  readonly isPidAlive?: (pid: number) => boolean;
  /** The operating system, which decides whether Home has its own socket. */
  readonly platform?: NodeJS.Platform;
  /** When a process started (epoch ms), or `undefined` when that cannot be told. */
  readonly processStartMs?: (pid: number) => number | undefined;
  /** When this computer booted (epoch ms). */
  readonly bootTimeMs?: () => number;
  /** Where the line naming a Home taken from `CREWHAUS_SERVER` goes (default: stderr). */
  readonly note?: (line: string) => void;
  /** A fresh idempotency key's unique part (default: a ULID). */
  readonly mintKey?: () => string;
};

/** What to print, and the exit: lines go to stdout on success and stderr otherwise. */
export type ApiResult = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus api <operation> [--param k=v]... [--body-file <file>|-] [--query k=v]...",
  "                    [--server <url>] [--allow-http] [--idempotency-key <key>] [--json]",
  "  Calls one operation of Home's API by its id, e.g. `crewhaus api harnesses.list`.",
  "  On this computer it uses Home's own key; --server (or CREWHAUS_SERVER) uses the token",
  "  `crewhaus login` kept. --allow-http allows plain http to another computer.",
  "  --idempotency-key sends a change again without doing it twice: give it the key it had.",
];

type Parsed = {
  readonly operation?: string;
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly bodyFile?: string;
  readonly server?: string;
  readonly allowHttp: boolean;
  readonly idempotencyKey?: string;
  readonly json: boolean;
};

function pairs(values: readonly string[], flag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const value of values) {
    const at = value.indexOf("=");
    if (at < 1) throw new Error(`api: --${flag} takes name=value (got "${value}")`);
    out[value.slice(0, at)] = value.slice(at + 1);
  }
  return out;
}

function parse(argv: readonly string[]): Parsed {
  const args = parseArgs("api", argv, CLI_FAMILY.sub.call.flags);
  // `crewhaus api call <operation>` and `crewhaus api <operation>` are the same.
  const rest = args.positional[0] === "call" ? args.positional.slice(1) : args.positional;
  if (rest.length > 1) throw new Error(`api: unexpected argument "${rest[1]}"`);
  const bodyFile = args.values.get("body-file")?.[0];
  const server = args.values.get("server")?.[0];
  const idempotencyKey = args.values.get("idempotency-key")?.[0];
  return {
    ...(rest[0] !== undefined ? { operation: rest[0] } : {}),
    params: pairs(args.values.get("param") ?? [], "param"),
    query: pairs(args.values.get("query") ?? [], "query"),
    ...(bodyFile !== undefined ? { bodyFile } : {}),
    ...(server !== undefined ? { server } : {}),
    allowHttp: args.booleans.has("allow-http"),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    json: args.booleans.has("json"),
  };
}

/** The operation ids closest to a mistyped one. */
export function closestOperations(id: string, count = 3): string[] {
  const distance = (a: string, b: string): number => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0] as number;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const next = Math.min(
          (row[j] as number) + 1,
          (row[j - 1] as number) + 1,
          prev + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
        prev = row[j] as number;
        row[j] = next;
      }
    }
    return row[b.length] as number;
  };
  return OPERATIONS.map((op) => op.id)
    .sort((x, y) => distance(id, x) - distance(id, y) || (x < y ? -1 : 1))
    .slice(0, count);
}

async function stdinText(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

/** Run `crewhaus api`. Argument errors throw plain Errors the dispatcher prints. */
export async function runApiCommand(
  argv: readonly string[],
  deps: ApiDeps = {},
): Promise<ApiResult> {
  if (argv.includes("--help") || argv.includes("-h")) return { lines: USAGE, exitCode: 0 };
  if (argv.length === 0) return { lines: USAGE, exitCode: EXIT_FOR_ERROR.invalid };
  const parsed = parse(argv);
  if (parsed.operation === undefined) {
    return {
      lines: ["api: name an operation, e.g. `crewhaus api harnesses.list`"],
      exitCode: EXIT_FOR_ERROR.invalid,
    };
  }
  const op: OperationRow | undefined = OPERATIONS.find((row) => row.id === parsed.operation);
  if (op === undefined) {
    // Every operation id holds a dot: a word without one is a sub-verb this family lacks.
    if (!parsed.operation.includes(".")) {
      throw new Error(
        `unknown api verb "${parsed.operation}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
      );
    }
    return {
      lines: [
        `api: there is no operation "${parsed.operation}". Did you mean: ${closestOperations(parsed.operation).join(", ")}?`,
      ],
      exitCode: EXIT_FOR_ERROR.invalid,
    };
  }
  const given = parsed.idempotencyKey;
  if (given !== undefined) {
    const problem =
      op.idempotency === "none"
        ? `${op.id} takes no --idempotency-key`
        : IDEMPOTENCY_VALUE_RE.test(given)
          ? undefined
          : "--idempotency-key takes 1 to 128 letters, digits, dots, colons, dashes or underscores";
    if (problem !== undefined) {
      return { lines: [`api: ${problem}`], exitCode: EXIT_FOR_ERROR.invalid };
    }
  }
  let body: unknown;
  let file: { readonly name: string; readonly bytes: Uint8Array } | undefined;
  if (op.rawBody !== undefined) {
    // This operation takes a file as it is, under the file's own name.
    const path = parsed.bodyFile;
    if (path === undefined || path === "-") {
      return {
        lines: ["api: this operation takes a file: name it with --body-file <file>"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    if (statSync(path).size > op.rawBody.maxBytes) {
      return {
        lines: [`api: a file here may be at most ${op.rawBody.maxBytes} bytes`],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    file = { name: basename(path), bytes: new Uint8Array(readFileSync(path)) };
  } else if (parsed.bodyFile !== undefined) {
    const text =
      parsed.bodyFile === "-"
        ? await (deps.readStdin ?? stdinText)()
        : readFileSync(parsed.bodyFile, "utf8");
    try {
      body = JSON.parse(text);
    } catch {
      return { lines: ["api: the body is not JSON"], exitCode: EXIT_FOR_ERROR.invalid };
    }
  } else if (op.method !== "GET") {
    body = {};
  }
  const env = deps.env ?? process.env;
  if (op.method !== "GET") {
    const refused = writeMarkerRefusal(env);
    if (refused !== undefined) {
      return {
        lines: exitLines([`api ${op.id}: ${refused}`], false),
        exitCode: EXIT_FOR_ERROR.forbidden,
      };
    }
  }
  const folder: CommandFolder = {
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
  };
  // Home's own key and every kept sign-in are under one directory, on either way to Home.
  const root = signInRootOf({ env, command: "crewhaus api", ...folder });
  if ("line" in root) return { lines: exitLines([root.line], false), exitCode: root.exitCode };
  const { hangarRoot } = root;
  const job = parsed.server === undefined ? homeJobRefusalOf({ env, ...folder }) : undefined;
  if (job !== undefined) {
    return { lines: exitLines([`api: ${job.line}`], false), exitCode: job.exitCode };
  }
  const fetchImpl = deps.fetch ?? fetch;
  let transport: {
    baseUrl: string;
    token?: string;
    fetch: (input: string, init?: RequestInit) => Promise<Response>;
  };
  /** The Home elsewhere that is asked, when it is not this computer's. */
  let origin: string | undefined;
  const server = parsed.server ?? envServerOf(env);
  if (server !== undefined) {
    const remote = await remoteHomeOf({
      server: parsed.server,
      allowHttp: parsed.allowHttp,
      env,
      hangarRoot,
      ...folder,
      ...(deps.secrets !== undefined ? { secrets: deps.secrets } : {}),
    });
    if ("line" in remote) {
      return { lines: exitLines([`api: ${remote.line}`], false), exitCode: remote.exitCode };
    }
    if (remote.note !== undefined) {
      (deps.note ?? ((line) => process.stderr.write(`${line}\n`)))(printable(remote.note));
    }
    origin = remote.origin;
    transport = {
      baseUrl: origin,
      token: remote.token,
      fetch: remoteFetch(fetchImpl),
    };
  } else {
    const local = localTransport(hangarRoot, fetchImpl, {
      ...folder,
      ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
      ...(deps.processStartMs !== undefined ? { processStartMs: deps.processStartMs } : {}),
      ...(deps.bootTimeMs !== undefined ? { bootTimeMs: deps.bootTimeMs } : {}),
    });
    if ("reason" in local) {
      return {
        lines: exitLines(
          [`api: ${local.reason}`, ...(local.hint !== undefined ? [`  ${local.hint}`] : [])],
          false,
        ),
        exitCode: EXIT_FOR_ERROR[local.code],
      };
    }
    transport = local;
  }
  const client = createClient({
    baseUrl: transport.baseUrl,
    ...(transport.token !== undefined ? { token: transport.token } : {}),
    fetch: transport.fetch,
  });
  const refuse = (refusal: {
    readonly code: "unsupported_protocol" | "unauthenticated";
    readonly message: string;
  }): ApiResult => ({
    lines: parsed.json
      ? [jsonSafe(JSON.stringify({ error: refusal }))]
      : exitLines([refusal.message], false),
    exitCode: EXIT_FOR_ERROR[refusal.code],
  });
  // The table is read first. What answers it without Home's protocol gets no request.
  const table = await client.discover();
  if (table.ok && table.protocol !== PROTOCOL_ID) return refuse(notAHome(origin));
  // Home lists its operations to whoever is signed in, and none to a request without a sign-in.
  if (table.ok && table.operations.length === 0) {
    return refuse({
      code: "unauthenticated",
      message: `${origin === undefined ? "Home on this computer" : `Home at ${origin}`} did not get the sign-in: something between may have redirected the request or dropped it. Check the address.`,
    });
  }
  const key =
    op.idempotency === "none" ? undefined : (given ?? `cli:${(deps.mintKey ?? mintUlid)()}`);
  const answer: CallAnswer = table.ok
    ? await client.call(op.id, {
        params: parsed.params,
        query: parsed.query,
        ...(body !== undefined ? { body } : {}),
        ...(file !== undefined ? { file } : {}),
        ...(key !== undefined ? { idempotencyKey: key } : {}),
      })
    : table;
  // What Home sent is printed with its display controls escaped: as indented JSON, or one
  // compact line under --json; a refusal's words line by line.
  if (answer.ok) {
    const refusal = notHomesAnswer(op, answer, {
      ...(origin !== undefined ? { origin } : {}),
      params: parsed.params,
      query: parsed.query,
    });
    if (refusal !== undefined) return refuse(refusal);
    const receipt = (answer.body as { readonly receipt?: unknown }).receipt;
    return {
      lines: [parsed.json ? jsonSafe(JSON.stringify(answer.body)) : jsonOut(answer.body)],
      exitCode: op.receipt !== "none" && isReceiptState(receipt) ? receiptExit(receipt) : 0,
    };
  }
  const error = answer.error;
  if (answer.unanswered !== undefined) {
    // Without the table the operation was not sent: only the table was asked for.
    const asked = table.ok ? op : undefined;
    // What the words as they were typed left to the environment or to this command.
    const at =
      origin !== undefined && parsed.server === undefined ? [serverWords(origin, false)] : [];
    const keyed = `--idempotency-key ${key}`;
    const again: Again = {
      words: ["crewhaus", "api", ...argv],
      add: [...at, ...(given === undefined ? [keyed] : [])],
      addToTyped: [...at, keyed],
      stdin: parsed.bodyFile === "-",
    };
    const words = unansweredWords(answer.unanswered, {
      ...(asked !== undefined ? { op: asked } : {}),
      ...(key !== undefined ? { again } : {}),
      ...(origin !== undefined ? { origin } : {}),
      allowHttp: parsed.allowHttp,
      params: parsed.params,
      query: parsed.query,
    });
    const unsure = key !== undefined && mayBeDone(answer.unanswered, asked);
    const said = {
      error: { ...error, message: words.message },
      ...(unsure ? { idempotencyKey: key } : {}),
    };
    return {
      lines: parsed.json ? [jsonSafe(JSON.stringify(said))] : exitLines(words.lines, false),
      exitCode: words.exitCode,
    };
  }
  return {
    lines: parsed.json
      ? [jsonSafe(JSON.stringify({ error }))]
      : exitLines(
          [
            error.message,
            ...(error.verb !== undefined ? [`  The same from the CLI: ${error.verb}`] : []),
          ],
          false,
        ),
    exitCode: EXIT_FOR_ERROR[error.code] ?? 1,
  };
}
