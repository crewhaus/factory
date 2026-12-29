import { isRef, parseRef } from "@crewhaus/control-contract";
import { KNOWLEDGE_STORES } from "@crewhaus/control-contract/knowledge";
/**
 * What the assistant may read: a closed list, one row a tool, each an ordinary read of the
 * versioned API asked in process as the member. The model names an object and never a
 * harness: the conversation's harness is filled in here, and a ref into another one is
 * refused before anything is read.
 *
 * Not in the list, and so not readable by any wording of a question: raw records, exports,
 * spec drafts, access, Home's settings, people, connections, GitHub, notifications and
 * delegations.
 */
import { SEARCH_KINDS } from "@crewhaus/control-contract/search";
import type { Piece } from "./pieces";
import type { AssistantToolSpec } from "./port";

/** What one tool call asks Home for. */
export type ReadCall = {
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
};

/** Why a call is not made, in words for the model. */
export type NotAsked = { readonly refused: string };

type Input = Readonly<Record<string, unknown>>;

export type ReadTool = {
  readonly name: string;
  readonly operation: string;
  readonly description: string;
  /** The fields it takes, each a JSON schema. */
  readonly fields: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  /** The request, from the checked input and the conversation's harness. */
  readonly call: (input: Input, harness: string) => ReadCall | NotAsked;
  /** The pieces of its answer. */
  readonly pieces: (body: unknown, harness: string, call: ReadCall) => readonly Piece[];
  /** An answer that is about another harness, or several, is not looked at. */
  readonly admits?: (body: unknown, harness: string) => boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TEXT = { type: "string", maxLength: 200 } as const;
const LIMIT = { type: "integer", minimum: 1, maximum: 50 } as const;
const PAGE = { limit: LIMIT, cursor: { type: "string", maxLength: 1024 } } as const;

const HERE: NotAsked = { refused: "That is not in the harness this conversation is about." };

/** `<harness>/<kind>/<id>`, or the harness itself for an id no such ref can name. */
function refTo(harness: string, kind: string, id: unknown): string {
  const ref = `${harness}/${kind}/${String(id)}`;
  return typeof id === "string" && isRef(ref) ? ref : `home/harness/${harness}`;
}

/**
 * The id a model gave for an object of one kind: bare, or as its ref in this harness.
 * A ref into another harness, or of another kind, is refused.
 */
function idIn(harness: string, value: unknown, kinds: readonly string[]): string | NotAsked {
  const given = String(value ?? "");
  if (!given.includes("/")) return given;
  const parsed = parseRef(given);
  if ("error" in parsed || !kinds.includes(parsed.kind)) {
    return { refused: "That is not an id of the kind this tool reads." };
  }
  return parsed.scope === harness ? parsed.id : HERE;
}

/** A call whose one param is an object's id. */
const byId =
  (
    field: string,
    param: string,
    kinds: readonly string[],
    more: (input: Input, harness: string) => Partial<ReadCall> = () => ({}),
  ) =>
  (input: Input, harness: string): ReadCall | NotAsked => {
    const id = idIn(harness, input[field], kinds);
    if (typeof id !== "string") return id;
    const { params, ...rest } = more(input, harness);
    return { params: { ...params, [param]: id }, ...rest };
  };

/** The text fields of an input that are set, as a query. */
function queryOf(input: Input, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => (input[name] === undefined ? [] : [[name, String(input[name])]])),
  );
}

const inHarness = (_input: Input, harness: string): ReadCall => ({ params: { h: harness } });
const pageIn =
  (names: readonly string[]) =>
  (input: Input, harness: string): ReadCall => ({
    params: { h: harness },
    query: queryOf(input, names),
  });
/** A run row is told which harness to look in, and looks nowhere else. */
const lookIn = (_input: Input, harness: string): Partial<ReadCall> => ({ query: { harness } });

/** One object: one piece. */
const whole =
  (operation: string, label: string, refOf: (harness: string, call: ReadCall) => string) =>
  (body: unknown, harness: string, call: ReadCall): readonly Piece[] => [
    { ref: refOf(harness, call), operation, label, value: body },
  ];

const theHarness = (harness: string): string => `home/harness/${harness}`;
const ofParam =
  (kind: string, param: string) =>
  (harness: string, { params }: ReadCall): string =>
    refTo(harness, kind, params[param]);
const theRef = (_harness: string, { params }: ReadCall): string => String(params["ref"]);

/**
 * A list: one piece a row, under `rows`, and what the answer says beside them (how far it
 * goes, why it is empty) as one more, which is checked alike and not counted as a record.
 */
const listed =
  (
    operation: string,
    rows: string,
    label: string,
    refOf: (row: Readonly<Record<string, unknown>>, harness: string, call: ReadCall) => string,
  ) =>
  (body: unknown, harness: string, call: ReadCall): readonly Piece[] => {
    if (!isRecord(body)) return [];
    const { [rows]: list, ...beside } = body;
    const about: Piece = {
      ref: theHarness(harness),
      operation,
      label: "the list",
      value: beside,
      about: "list",
    };
    return [
      ...(Array.isArray(list) ? list : []).map((row): Piece => {
        const known = isRecord(row) ? row : {};
        return { ref: refOf(known, harness, call), operation, label, value: row };
      }),
      about,
    ];
  };

const rowId =
  (kind: string, field = "id") =>
  (row: Readonly<Record<string, unknown>>, harness: string): string =>
    refTo(harness, kind, row[field]);

/** Whether an inbox item is about this harness and no other. */
export function onlyAbout(item: unknown, harness: string): boolean {
  if (!isRecord(item)) return false;
  const several = Array.isArray(item["harnesses"]) ? item["harnesses"] : [];
  const named = new Set([...several, ...(item["harness"] === undefined ? [] : [item["harness"]])]);
  return named.size === 1 && named.has(harness);
}

const RUN = { ...TEXT, description: "A run's id (run_…)." };

const toolNameOf = (operation: string): string => operation.replaceAll(".", "_");

type Row = Omit<ReadTool, "name">;

const ROWS: readonly Row[] = [
  {
    operation: "harnesses.get",
    description: "The harness: what it is for, what it is doing now, its open decisions.",
    fields: {},
    call: inHarness,
    pieces: whole("harnesses.get", "the harness", theHarness),
  },
  {
    operation: "harnesses.health",
    description: "Whether the harness answers, its backlog and how it recovers.",
    fields: {},
    call: inHarness,
    pieces: whole("harnesses.health", "the harness's health", theHarness),
  },
  {
    operation: "harnesses.availability",
    description: "When the harness works, and what stops it.",
    fields: {},
    call: inHarness,
    pieces: whole("harnesses.availability", "when it works", theHarness),
  },
  {
    operation: "runs.list",
    description: "The harness's runs, newest first.",
    fields: PAGE,
    call: pageIn(["limit", "cursor"]),
    pieces: listed("runs.list", "items", "a run", rowId("run")),
  },
  {
    operation: "runs.get",
    description: "One run: its state, what started it, its cost.",
    fields: { run: RUN },
    required: ["run"],
    call: byId("run", "run", ["run"], lookIn),
    pieces: whole("runs.get", "a run", ofParam("run", "run")),
  },
  {
    operation: "runs.result",
    description: "How one run ended, and where its evidence is.",
    fields: { run: RUN },
    required: ["run"],
    call: byId("run", "run", ["run"], lookIn),
    pieces: whole("runs.result", "a run's result", ofParam("run", "run")),
  },
  {
    operation: "inspect.summary",
    description: "What happened in one run: its status, its cost and what its records lack.",
    fields: { run: RUN },
    required: ["run"],
    call: byId("run", "run", ["run"], lookIn),
    pieces: whole("inspect.summary", "a run's summary", ofParam("run", "run")),
  },
  {
    operation: "inspect.timeline",
    description: "One run step by step. `view: full` shows everything recorded.",
    fields: {
      run: RUN,
      view: { type: "string", enum: ["key", "full"] },
      limit: LIMIT,
      before: { type: "string", maxLength: 1024 },
      after: { type: "string", maxLength: 1024 },
    },
    required: ["run"],
    call: byId("run", "run", ["run"], (input, harness) => ({
      query: { ...queryOf(input, ["view", "limit", "before", "after"]), harness },
    })),
    pieces: listed("inspect.timeline", "entries", "a run's steps", (_row, harness, { params }) =>
      refTo(harness, "run", params["run"]),
    ),
  },
  {
    operation: "inspect.why",
    description:
      "Why one step of a run happened: what it used, the rules it met, what it did. `action` is a step's id from the timeline.",
    fields: { run: RUN, action: TEXT },
    required: ["run", "action"],
    call: byId("run", "run", ["run"], (input, harness) => ({
      params: { action: String(input["action"]) },
      query: { harness },
    })),
    pieces: whole("inspect.why", "why a step happened", ofParam("run", "run")),
  },
  {
    operation: "inspect.context",
    description: "What one model call of a run was shown. `call` is its number, or `all`.",
    fields: { run: RUN, call: TEXT },
    required: ["run", "call"],
    call: byId("run", "run", ["run"], (input, harness) => ({
      params: { call: String(input["call"]) },
      query: { harness },
    })),
    pieces: listed("inspect.context", "calls", "what a model call saw", (_row, harness, call) =>
      refTo(harness, "run", call.params["run"]),
    ),
  },
  {
    operation: "inspect.session",
    description: "One conversation: its summary and its runs.",
    fields: { session: { ...TEXT, description: "A conversation's id (sess_…)." } },
    required: ["session"],
    call: byId("session", "sess", ["session"], (_input, harness) => ({ params: { h: harness } })),
    pieces: whole("inspect.session", "a conversation", ofParam("session", "sess")),
  },
  {
    operation: "decisions.get",
    description: "One decision: what was asked for, its choices, who decided.",
    fields: { decision: { ...TEXT, description: "A decision's id or ref." } },
    required: ["decision"],
    call: (input, harness) => {
      const id = idIn(harness, input["decision"], ["decision"]);
      return typeof id === "string"
        ? { params: { ref: `${harness}/decision/${id}` }, query: { harness } }
        : id;
    },
    pieces: whole("decisions.get", "a decision", theRef),
  },
  {
    operation: "attention.get",
    description: "One inbox item: why it needs someone, and its evidence.",
    fields: { item: { ...TEXT, description: "An inbox item's id (att_…) or ref." } },
    required: ["item"],
    // An inbox item's ref is always Home's, so what it is about is read from its answer.
    call: (input) => {
      const given = String(input["item"]);
      return { params: { ref: given.includes("/") ? given : `home/attention/${given}` } };
    },
    admits: onlyAbout,
    pieces: whole("attention.get", "an inbox item", theRef),
  },
  {
    operation: "quality.overview.get",
    description: "The harness's quality: its criteria, its latest checks, its changes.",
    fields: {},
    call: inHarness,
    pieces: whole("quality.overview.get", "its quality", theHarness),
  },
  {
    operation: "quality.criteria.list",
    description: "What the harness is held to.",
    fields: {},
    call: inHarness,
    pieces: listed("quality.criteria.list", "criteria", "a criterion", (_row, harness) =>
      theHarness(harness),
    ),
  },
  {
    operation: "quality.criteria.get",
    description: "One criterion, and what was observed of it.",
    fields: { criterion: TEXT },
    required: ["criterion"],
    call: (input, harness) => ({
      params: { h: harness, criterion: String(input["criterion"]) },
    }),
    pieces: whole("quality.criteria.get", "a criterion", theHarness),
  },
  {
    operation: "quality.evalruns.list",
    description: "The harness's check runs, newest first.",
    fields: {},
    call: inHarness,
    pieces: listed("quality.evalruns.list", "runs", "a check run", rowId("evalrun", "runId")),
  },
  {
    operation: "quality.evalruns.get",
    description: "One check run: what passed and what failed.",
    fields: { run: { ...TEXT, description: "A check run's id." } },
    required: ["run"],
    call: byId("run", "run", ["evalrun"], (_input, harness) => ({ params: { h: harness } })),
    pieces: whole("quality.evalruns.get", "a check run", ofParam("evalrun", "run")),
  },
  {
    operation: "quality.changes.get",
    description: "One proposed change: what it does and how it was checked.",
    fields: { change: { ...TEXT, description: "A change's id (chg_…)." } },
    required: ["change"],
    call: byId("change", "chg", ["change"], (_input, harness) => ({ params: { h: harness } })),
    pieces: whole("quality.changes.get", "a change", ofParam("change", "chg")),
  },
  {
    operation: "work.list",
    description: "The harness's work items.",
    fields: PAGE,
    call: pageIn(["limit", "cursor"]),
    pieces: listed("work.list", "items", "a work item", rowId("work")),
  },
  {
    operation: "work.get",
    description: "One work item, with its history.",
    fields: { item: { ...TEXT, description: "A work item's id (wi_…) or ref." } },
    required: ["item"],
    call: (input, harness) => {
      const id = idIn(harness, input["item"], ["work"]);
      return typeof id === "string"
        ? { params: { ref: `${harness}/work/${id}` }, query: { harness } }
        : id;
    },
    pieces: whole("work.get", "a work item", theRef),
  },
  {
    operation: "knowledge.items.list",
    description: "What the harness knows: facts, articles, plans, goals, lessons.",
    fields: {
      type: { type: "string", enum: [...KNOWLEDGE_STORES] },
      status: TEXT,
      tag: TEXT,
      ...PAGE,
    },
    call: pageIn(["type", "status", "tag", "limit", "cursor"]),
    pieces: listed("knowledge.items.list", "items", "something it knows", rowId("knowledge")),
  },
  {
    operation: "knowledge.items.get",
    description: "One thing the harness knows, in full.",
    fields: { item: { ...TEXT, description: "An item's id, as the list gives it." } },
    required: ["item"],
    call: byId("item", "item", ["knowledge"], (_input, harness) => ({ params: { h: harness } })),
    pieces: whole("knowledge.items.get", "something it knows", ofParam("knowledge", "item")),
  },
  {
    operation: "specs.get",
    description: "The harness's spec, as Home shows it.",
    fields: {},
    call: inHarness,
    pieces: whole("specs.get", "its spec", theHarness),
  },
  {
    operation: "deployments.list",
    description: "The versions that were deployed.",
    fields: PAGE,
    call: pageIn(["limit", "cursor"]),
    pieces: listed("deployments.list", "items", "a deployment", rowId("deployment")),
  },
  {
    operation: "deployments.get",
    description: "One deployment.",
    fields: { deployment: { ...TEXT, description: "A deployment's id (dep_…)." } },
    required: ["deployment"],
    call: byId("deployment", "dep", ["deployment"], (_input, harness) => ({
      params: { h: harness },
    })),
    pieces: whole("deployments.get", "a deployment", ofParam("deployment", "dep")),
  },
  {
    operation: "budget.get",
    description: "What the harness may spend this period, and what it spent.",
    fields: {},
    call: inHarness,
    pieces: whole("budget.get", "its budget", theHarness),
  },
  {
    operation: "authority.get",
    description: "What the harness may do on its own, and what it asks for first.",
    fields: {},
    call: inHarness,
    pieces: whole("authority.get", "what it may do", theHarness),
  },
  {
    operation: "search.query",
    description: "Search this harness: its conversations, runs, decisions, work and knowledge.",
    fields: {
      words: { type: "string", minLength: 1, maxLength: 200 },
      kinds: { type: "array", items: { type: "string", enum: [...SEARCH_KINDS] }, maxItems: 10 },
      limit: LIMIT,
    },
    required: ["words"],
    call: (input, harness) => ({
      params: {},
      body: {
        q: input["words"],
        harness,
        ...(input["kinds"] !== undefined ? { kinds: input["kinds"] } : {}),
        ...(input["limit"] !== undefined ? { limit: input["limit"] } : {}),
      },
    }),
    pieces: listed("search.query", "items", "something found", (row, harness) =>
      isRef(row["ref"]) ? String(row["ref"]) : theHarness(harness),
    ),
  },
];

/** The closed list, by the name the model calls a tool by. */
export const READ_TOOLS: ReadonlyMap<string, ReadTool> = new Map(
  ROWS.map((row) => {
    const name = toolNameOf(row.operation);
    return [name, { name, ...row }];
  }),
);

/** The tool the model suggests an action with. It always answers "noted". */
export const SUGGEST_TOOL = "suggest";

const objectSchema = (
  fields: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
): Record<string, unknown> => ({
  type: "object",
  properties: fields,
  required: [...required],
  additionalProperties: false,
});

/** Every tool, as the model is told of them. `operations`: what a suggestion may name. */
export function toolSpecs(operations: readonly string[]): readonly AssistantToolSpec[] {
  return [
    ...[...READ_TOOLS.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: objectSchema(tool.fields, tool.required),
    })),
    {
      name: SUGGEST_TOOL,
      description:
        "Suggest one action the person may take, on the object they ask about or on its harness. Nothing is done: they decide, with a button. Home fills in what it acts on: leave `params` and `body` out. Only `attention.snooze` takes a value: `body: {until}`, a time within 90 days.",
      inputSchema: objectSchema(
        {
          operation: { type: "string", enum: [...operations] },
          params: { type: "object" },
          body: { type: "object" },
          reason: { type: "string", maxLength: 300 },
        },
        ["operation", "reason"],
      ),
    },
  ];
}

const matchesField = (schema: Readonly<Record<string, unknown>>, value: unknown): boolean => {
  if (schema["type"] === "integer") {
    return (
      Number.isInteger(value) &&
      (value as number) >= Number(schema["minimum"]) &&
      (value as number) <= Number(schema["maximum"])
    );
  }
  if (schema["type"] === "array") {
    const items = schema["items"] as Readonly<Record<string, unknown>>;
    return (
      Array.isArray(value) &&
      value.length <= Number(schema["maxItems"]) &&
      value.every((item) => matchesField(items, item))
    );
  }
  if (typeof value !== "string" || value === "") return false;
  if (Array.isArray(schema["enum"])) return schema["enum"].includes(value);
  return value.length <= Number(schema["maxLength"]);
};

export type CheckedInput =
  | { readonly ok: true; readonly input: Input }
  | ({ readonly ok: false } & NotAsked);

/** A model's input as the tool takes it, or why it is not asked. A null field is left out. */
export function checkedInput(tool: ReadTool, given: unknown): CheckedInput {
  const refuse = (refused: string): CheckedInput => ({ ok: false, refused });
  if (given !== undefined && given !== null && !isRecord(given)) {
    return refuse("This tool takes an object.");
  }
  const input = Object.fromEntries(
    Object.entries(given ?? {}).filter(([, value]) => value !== null && value !== undefined),
  );
  for (const [name, value] of Object.entries(input)) {
    const schema = Object.hasOwn(tool.fields, name) ? tool.fields[name] : undefined;
    if (schema === undefined) return refuse("This tool does not take one of those fields.");
    if (!matchesField(schema, value)) {
      return refuse(`This tool cannot use that value for ${name}.`);
    }
  }
  const missing = (tool.required ?? []).find((name) => input[name] === undefined);
  return missing === undefined ? { ok: true, input } : refuse(`This tool needs ${missing}.`);
}
