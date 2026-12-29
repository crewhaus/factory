import { CrewhausError } from "@crewhaus/errors";
import type { RunContext } from "@crewhaus/run-context";
import type { ZodType } from "zod";

/**
 * Per-call context passed as the second argument to `execute`. Tools that
 * support cooperative cancellation (e.g. tool-bash forwarding to Bun.spawn)
 * read `signal` from here; tools that don't care can ignore it entirely.
 *
 * `bridge` (Section 13) is an opaque payload runtime-core stuffs in once per
 * run. Framework-aware tools — today only the `Task` tool — cast it back to
 * the typed `RuntimeBridge` from `@crewhaus/agent-context-isolation`.
 * Ordinary tools ignore it.
 *
 * Pillar 3 sink-side fabric (#160 follow-up) — `runContext` is the run's
 * `RunContext`, supplied so boundary-site tools (tool-mcp, skills-registry)
 * can `tagContent` their external content's provenance into `dataLineage`
 * on EVERY run. It carries the same `RunContext` instance the runtime would
 * otherwise expose only via `bridge.runContext` (which is built lazily). It
 * is optional and additive: tools that don't tag provenance ignore it, and
 * tagging tools read it first but fall back to `bridge.runContext` for
 * back-compat. The runtime always makes the run context reachable through at
 * least one of the two; tagging tools must tolerate both being absent.
 *
 * Section 18 — `onStreamChunk` is invoked by streaming tools (e.g.
 * tool-code-execution piping container stdout/stderr) so runtime-core can
 * publish `tool_stream_chunk` trace events. The callback is fire-and-forget
 * — tools must not block on it. Optional; tools that don't stream skip it.
 */
export interface ToolExecuteContext {
  readonly signal?: AbortSignal;
  readonly bridge?: unknown;
  readonly runContext?: RunContext;
  readonly onStreamChunk?: (stream: "stdout" | "stderr", chunk: string) => void;
  /**
   * 0.6.0 §4.4 — the model whose turn issued this call, when the run routes a
   * `model_pool`: the scoreboard arm id (the `models:` profile name, else the
   * spec model string), the wire model id and the spec string, plus the
   * profile name when the candidate was declared under one. Absent on a
   * single-model run and on bare unit calls, so a tool that reads it must
   * treat "no model" as "the run's primary".
   */
  readonly model?: ToolExecuteModel;
  /**
   * 0.6.0 §4.4 — the serving candidate's `tool_config.<tool>` block for THIS
   * tool, when its profile declares one. It REPLACES the process-global
   * `register*Config(...)` block for the duration of the call (the same
   * replace semantics the boot-time registration has); absent ⇒ the tool
   * reads its registered config exactly as before. Opaque here — each tool
   * package validates the shape it accepts, and the spec's `toolConfigBlock`
   * superRefine already rejected sandbox-override keys per profile.
   */
  readonly toolConfig?: unknown;
  /**
   * Report the knowledge items this call returned to the model: fact ids,
   * wiki slugs and versions, document fingerprints. The runtime records them
   * (a `knowledge_read` line on the call, and a content-free usage line per
   * item) after the call's output passed its post-tool check. Fire-and-forget:
   * a tool calls it once or more and never waits on it. Ids only, never text:
   * a ref whose id does not fit the run-record grammar is dropped by the
   * runtime. Handed only to the built-in knowledge tools
   * ({@link markReportsKnowledge}); absent for every other tool, on bare unit
   * calls and wherever nothing records, so a tool that reads it calls it only
   * when present.
   */
  readonly recordReads?: (refs: ReadonlyArray<ToolReadRef>) => void;
}

/**
 * One knowledge item a tool returned to the model, by reference: the store it
 * lives in, the backend that served it, the spec and partition it belongs to,
 * its id there and the version that was read. `withheld` marks an item the
 * tool itself redacted before the model saw it. Structurally the run record's
 * knowledge ref (`@crewhaus/event-log`), plus `withheld`.
 */
export type ToolReadRef = {
  readonly store: "fact" | "wiki" | "session" | "plan" | "goal" | "focus" | "document";
  readonly backend: "local" | "thredz";
  readonly spec?: string;
  readonly partition?: string;
  readonly localId: string;
  readonly version?: number | string;
  readonly withheld?: true;
};

/** 0.6.0 §4.4 — see `ToolExecuteContext.model`. */
export type ToolExecuteModel = {
  readonly armId: string;
  readonly wireModelId: string;
  readonly specModel: string;
  readonly profile?: string;
};

/**
 * Section 14 — non-string tool result content. Mirrors the subset of
 * Anthropic's `ToolResultBlockParam.content` we use today: text + base64
 * image blocks. `runtime-core` forwards arrays of these verbatim into the
 * API's `tool_result.content` field, so the model sees them as image
 * inputs rather than as base64 text.
 *
 * Tools that don't return rich content (the majority — fs, bash, todo,
 * mcp, channel, task) keep returning `string` and never construct these.
 */
export interface ToolResultTextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface ToolResultImageBlock {
  readonly type: "image";
  readonly source: {
    readonly type: "base64";
    readonly media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    readonly data: string;
  };
}

export type ToolResultContentBlock = ToolResultTextBlock | ToolResultImageBlock;
export type ToolResultContent = ReadonlyArray<ToolResultContentBlock>;
export type ToolExecuteResult = string | ToolResultContent;

/**
 * Pillar 3 sink-side fabric — where a tool's effect lands.
 *
 * - `"internal"`: the tool reads/writes process-local state only
 *   (filesystem, sandboxed code execution, memory, todo, code-graph
 *   index). Egress classifier skips internal tools.
 * - `"external"`: the tool transmits data to a sink the runtime cannot
 *   re-classify after the fact — a URL fetched, a channel message sent,
 *   a federation outbound payload, an MCP tool invocation, an EVM tx
 *   broadcast, an image upload. Every such call routes through
 *   `egress-classifier` first.
 *
 * Default at normalization is `"internal"` (fails closed). Tools that
 * cross a process or network boundary MUST set `"external"` explicitly
 * in their `ToolDefinition`.
 */
export type ToolScope = "internal" | "external";

/**
 * FR-002 — Pillar 3 sink-side io-capability signal.
 *
 * `scope` declares the *policy* (does the egress classifier run); this
 * declares the *fact* (does the tool actually cross a boundary). The two are
 * separable on purpose: the compile-time gate uses the fact to require the
 * policy. A tool that opens a socket or spawns a process is io-capable
 * regardless of what `scope` it was given, so the `crewhaus compile --strict`
 * / `crewhaus doctor --philosophy-alignment` audit can flag an io-capable
 * tool left at a non-`"external"` scope *by name-independent capability*,
 * closing the custom-`buildTool`-tool residual the FR's mechanism 2 targets
 * ("custom buildTool tools that open sockets, spawn processes, touch the
 * network").
 *
 * - `"network"`: the tool issues outbound network requests (HTTP, websocket,
 *   raw socket, RPC, an SDK that does so under the hood).
 * - `"process"`: the tool spawns a child process / shell whose effects the
 *   runtime cannot re-classify after the fact.
 *
 * Author-supplied custom tools that touch the network or spawn processes
 * SHOULD declare this; the six built-in outward tools also declare it so the
 * audit no longer depends solely on their hardcoded names. Omitted ⇒ no
 * declared io-capability (the prior behavior — the audit then falls back to
 * the name heuristic only). This is additive and fail-open *for omission*
 * but fail-closed *for declaration*: declaring io-capability and forgetting
 * `scope: "external"` is exactly what `--strict` refuses.
 */
export type ToolIoCapability = "network" | "process";

/**
 * 0.6.0 §5.1 — the model features a tool needs from the model that calls
 * it. Structurally the `Partial<ProviderFeatures>` of
 * `@crewhaus/adapter-anthropic` (kept as a local twin so the tool contract
 * does not pull a provider SDK); `@crewhaus/cost-tracker`'s
 * `CapabilityRequirement` is the same shape, so one declaration serves
 * both the runtime gate (`adapter.features`) and the offline
 * `compile --strict` twin (`satisfiesCapabilities`). Semantics per key: a
 * `true` boolean requires the feature; `caching: "explicit"` requires
 * explicit caching, `"automatic"` accepts either kind; `false` / absent is a
 * don't-care.
 */
export type ModelFeatureRequirement = {
  readonly caching?: "explicit" | "automatic" | false;
  readonly tool_use?: boolean;
  readonly vision?: boolean;
  readonly thinking?: boolean;
  readonly web_search?: boolean;
};

/**
 * The version of the tool contract this package defines: the
 * `ToolDefinition` an author writes, and the `RegisteredTool` the runtime
 * holds. A tool package published outside this repo can compare it against
 * the version it was written for before it relies on a field.
 *
 * Semver: a new OPTIONAL field is a minor bump, a field that changes meaning
 * or becomes required is a major one.
 *
 * - `1.0.0` — the contract as released in crewhaus 0.7.0.
 * - `1.1.0` — adds `operativeArgs` and `serviceDefaults` (crewhaus 0.7.1).
 */
export const TOOL_CONTRACT_VERSION = "1.1.0";

/**
 * What an operative argument holds, which decides how a permission rule's
 * argument glob is compared with it:
 *
 * - `"path"` — a filesystem path. It is resolved against the workspace root
 *   before matching: `..` collapsed and symlinked directories followed, so a
 *   rule is checked against the file the tool will actually touch. One with a
 *   `..` after a name is also read where each link followed before that `..`
 *   lands it, and where the two differ an allow has to cover both. A path
 *   that lands outside the workspace, or whose place cannot be told (a loop of
 *   links, a text far longer than the system takes), never satisfies an allow
 *   rule and always satisfies a deny or ask rule. (The edge worker has no
 *   filesystem to ask: there `..` is collapsed as text and a path that climbs
 *   above its start counts as outside.) A deny or ask rule also compares it in
 *   Unicode normal form C, and ignoring letter case where the filesystem does.
 * - `"url"` — a URL, compared in its parsed (WHATWG `href`) form, so
 *   `HTTP://Example.COM` and `http://example.com/` are one value. A deny or
 *   ask rule also compares it as the request really made — without
 *   userinfo, a root dot, a fragment or percent-escapes, in lower case — and,
 *   when the rule names a host, on any port and over http and https.
 * - `"command"` — a command line. An array (an argv) is joined with single
 *   spaces, so `Tool(git status)` matches `["git", "status"]`.
 *   An allow rule must match the whole command; a deny or ask rule also fires
 *   on any single word of an argv, so `RunCommand(rm)` catches
 *   `["rm", "-rf", "src"]`, and compares it ignoring letter case (a program
 *   named `RM` runs `rm` on a filesystem that ignores case).
 * - `"recipient"` — who or where the tool delivers to, when that is not
 *   written as a URL: an email address, a phone number, a host name, a
 *   repository. An allow rule compares it as written. A deny or ask rule
 *   also compares it in lower case, without a root dot on a host or domain,
 *   without a `+tag` on an address, without a display name around one, and
 *   as a phone number's digits alone.
 * - `"id"` — an identifier: an owner, a chain, an address, a hash. An allow
 *   rule compares it as written; a deny or ask rule also ignores letter case.
 *   An `"id"` field may also hold a number, which is compared as its decimal
 *   string.
 * - `"text"` — compared as written, except that a `0x` hex value (in any
 *   kind but a path or URL) is compared by a deny or ask rule ignoring
 *   letter case, which is at most an EIP-55 checksum.
 *
 * `"url"` and `"recipient"` are the destination kinds: an external tool that
 * declares one sends to a place the model chooses (see
 * {@link hasModelChosenDestination}).
 */
export type OperativeArgKind = "path" | "url" | "command" | "recipient" | "text" | "id";

/**
 * One input field a permission rule's argument glob constrains — the rule
 * `Write(src/**)` is about Write's `path`, not its `content`.
 *
 * `field` names the field in the tool's input schema. Use dots for a nested
 * field (`target.path`). An array anywhere on the way is walked element by
 * element, so `requests.url` covers the `url` of every request.
 *
 * `default` is the value the tool uses when the field is omitted, for a tool
 * that fills the default in `execute` rather than in its schema. Without it,
 * a call that leaves the field out would carry no value for a deny rule to
 * catch, while the tool still acts on the default. A default of `*` means
 * "every value" (EvmGetLogs without an `address` reads every contract's
 * logs), whatever the kind: a deny or ask naming any one value there fires,
 * and an allow grants it only when its pattern matches EVERY value there
 * (`EvmGetLogs(1/*)` does; `EvmGetLogs(1/0x…)` and `EvmGetLogs(1/?)` do not).
 * A path left out this way is every path under its `within` directory, or
 * under the workspace root; a URL or a command is any at all.
 *
 * `within` names a second, top-level field that qualifies this one. Its value
 * is written in front, with a `/` between: `{ field: "repo", kind:
 * "recipient", within: "owner" }` is matched as `crewhaus/factory`, so one rule
 * can say `IssueCreate(crewhaus/*)`. An allow must match that qualified
 * form; a deny or ask also fires on the value alone and on the qualifier
 * alone, so `alwaysDeny IssueCreate(factory)` or `IssueCreate(*)`, written
 * the way 0.7.0 matched every string in a call, is not silently dead.
 *
 * For a `path`, `within` names the
 * directory the path is relative to (`{ field: "paths", kind: "path", within:
 * "cwd" }`), and the joined path is what gets resolved. When the call leaves
 * the qualifying field out, the value is matched on its own — or, with
 * `withinDefault`, joined to the directory the tool uses then: TempDir's
 * `{ field: "name", kind: "path", within: "base", withinDefault: ".tmp" }`
 * is `.tmp/scratch` for `{ name: "scratch" }`, the directory it makes. A
 * `withinDefault` is relative and stays in the workspace. The directory is a
 * path of its own: resolve it against the workspace root (an empty one is the
 * root), then the path against it. Either way, a
 * path that is absolute or has a `..` segment is read as outside the
 * workspace — no allow grants it, every deny or ask fires: such a tool hands
 * the path on as written to a program running in the directory, which follows
 * a link before the `..` after it, so where it lands cannot be read off the
 * directory. The runtime-state floor and the credential check read it where it
 * lands. A `url` cannot be qualified.
 *
 * For a `command`, `within` names the directory it runs in (`{ field: "argv",
 * kind: "command", within: "cwd" }`), because the same words are another
 * program elsewhere: `./build.sh` in `src/` runs `src/build.sh`. A command
 * that runs in the workspace root — the field left out, or naming the root —
 * is matched as usual. One that runs anywhere else is not covered by a
 * scoped allow (`RunCommand(./build.sh)` asks) unless it names every command
 * (`RunCommand(**)`), while a deny or ask reads
 * the command as written and each word that may name a file as that file
 * from the workspace root, so `alwaysDeny RunCommand(*src/build.sh*)` fires
 * on `./build.sh` run in `src/`. A bare program name (`git`) is not joined:
 * PATH finds it, not the directory. A command inside an array of objects
 * (`steps.argv`) runs in its own object's field of that name when it has
 * one, else the top-level one. A command tool whose input has a working
 * directory declares it this way; without it, the directory is invisible to
 * every rule.
 *
 * `service`, for an `id` or `recipient`, names a top-level field holding the
 * root URL of the API the tool sends the call to, for a tool that reaches
 * the service it is set up for unless the call names another (codehost's
 * `baseUrl`, a Chat tool's `apiBaseUrl`). The value is matched with the
 * origin of the API the call goes to in front: `{ field: "repo", kind:
 * "recipient", within: "owner", service: "baseUrl" }` is matched as
 * `https://ghe.example.com/acme/app` for a call to
 * `https://ghe.example.com/api/v3`. A call that leaves the field out goes
 * where the tool's `serviceDefaults` says, and is read the same way. An
 * allow names the origin (`IssueCreate(https://ghe.example.com/acme/*)`, or
 * `IssueCreate(https://*` + `/acme/app)` for any https host); one that names
 * none (`IssueCreate(acme/app)`) covers only a call to the API the tool is
 * set up for (`serviceDefaults`' `home`), whether or not the call names it.
 * A deny or ask also reads the URL as a URL (`alwaysDeny
 * IssueCreate(https://ghe.example.com/**)`), and the value without the
 * origin, so `alwaysDeny IssueCreate(acme/app)` fires on every service, and
 * after the host alone (`IssueCreate(ghe.example.com/**)`), the origin
 * without a root dot, without its port and over the other of http and
 * https. A URL that names no http or https origin, or carries a user name or
 * password, cannot be placed: no allow grants the call, and every deny or
 * ask fires.
 *
 * A top-level `url` field may name ITSELF as its `service`, for a tool that
 * acts on the API as a whole rather than on something there (RateLimitStatus
 * reads the quota at its `baseUrl`): `{ field: "baseUrl", kind: "url",
 * service: "baseUrl" }`. The value is the API the call goes to, matched as
 * any URL is (`alwaysAllow RateLimitStatus(https://ghe.example.com/**)`): the
 * one the call names, else the one the tool's `serviceDefaults` says
 * (`unnamed`), so a deny on a host fires whichever field picked it. It is an
 * API ROOT the tool appends its request paths to as text, after dropping one
 * trailing slash (tool-codehost's `normalizeBaseUrl`), and is read that way:
 * `…/api/v3`, `…/api/v3/` and `…/api/v3/.` are one API, matched with or
 * without a slash at the end. A deny or ask also reads it after the origin's
 * other spellings and the host alone, as for a value on a service
 * (`RateLimitStatus(*://ghe.example.com/**)`, `RateLimitStatus(ghe.example.com/**)`).
 * It names no destination the model picks: like the `service` of a
 * repository, it is one of the APIs the tool is set up for (see
 * {@link hasModelChosenDestination}). See {@link isApiRootArg}.
 *
 * `overlay`, for an `id` or `recipient`, names a top-level field holding
 * whose own copy of the value a call acts on, when it names one: a deploy
 * tenant's overlay of a pin. The value is then matched with it in front:
 * `{ field: "env", kind: "id", within: "name", overlay: "tenant" }` is
 * `acme/billing/staging` for tenant acme's overlay of billing's staging pin.
 * So `alwaysAllow DeployRollback(acme/billing/staging)` grants that overlay
 * alone, and `DeployRollback(billing/staging)`, written for the shared pin,
 * grants none. A deny or ask also reads the value without it, and the
 * field's value alone: `alwaysDeny DeployRollback(acme)` fires on each of
 * acme's overlays, and `alwaysDeny DeployRollback(billing/staging)` on every
 * tenant's overlay of that pin as well as on the pin.
 *
 * `ignoredWhen` names another operative field of the tool which, when the
 * call names it, makes the tool ignore this one: ChatPost's `channel`
 * through an incoming webhook (`webhookUrlEnv`), which posts to the channel
 * it is bound to. Such a call is read by a deny or ask on this field too,
 * but an allow need not name it: `alwaysAllow ChatPost(OPS_HOOK)` covers a
 * webhook post that also carries a `channel`, and `alwaysDeny
 * ChatPost(C0123)` still fires on it.
 *
 * `relocates: true` marks a `path` field that only moves the tool off its
 * usual place: the store its other operative fields name a record in
 * (`stateDir`, `registryDir`, `evalsDir`), or the repository a branch
 * operation runs in (`cwd`) — or a `url` field that only moves it off the
 * fixed service it is built to use (DependencyAudit's `endpoint`, the
 * public OSV database). It needs a `default`. A deny or ask rule sees
 * that default when the call leaves the field out, so
 * `alwaysDeny KvDelete(.crewhaus/state/**)` fires on the ordinary call. An
 * allow rule is about the record: when the call leaves the field out AND
 * carries another operative value, the default does not have to match as
 * well, so `alwaysAllow KvSet(scratch/*)` still covers the ordinary call.
 * A call that names the field is matched like any other: an allow must cover
 * the place it names too. Without `relocates`, a default is one more value
 * every rule reads — right for a field that IS where the tool acts
 * (`EnvFileUpsert`'s `.env`, a harness directory it deletes). A tool whose
 * only operative fields relocate names no record, so `buildTool` refuses
 * it: its store is where it acts, declared without `relocates` — and with
 * `beneath` when it reads or writes what is inside (StateExport, which
 * dumps every file under its `stateDir`). The runtime-state floor reads a
 * relocating path as any path it writes, unless it lies in the run's record or
 * in the gate record that is the field's own store (`DatasetPut`'s registry,
 * `EvalBaselinePin`'s evals), or the tool reads it whole. Its name check for a
 * git directory leaves a relocating path out, as the tool adds its own
 * subdirectories and suffixes there.
 *
 * `env`, for a `command` only, names a top-level field holding the
 * variables the call sets in the child's environment, a map of names to
 * values (`{ field: "argv", kind: "command", within: "cwd", env: "envSet"
 * }`). The environment can run another program than the command's words
 * say — PATH decides what a bare program name is, and BASH_ENV,
 * NODE_OPTIONS, LD_PRELOAD and the like load code of their own — so a call
 * that sets any variable is not covered by a scoped allow that names a
 * command (it asks, as a command run outside the root does; `RunCommand(**)`
 * still covers it), and a deny or ask also reads a bare
 * program as it is found on each PATH entry the call sets, and every value
 * the call sets, each word that may name a file also as that file:
 * `alwaysDeny RunCommand(*scripts/release.sh*)` fires on `[release.sh]`
 * with `PATH: scripts`, and on `[bash, -c, true]` with `BASH_ENV:
 * scripts/release.sh`. A command inside an array of objects reads its own
 * object's field of that name when it has one, else the top-level one. A
 * command tool that lets the call set its child's environment declares it
 * this way; without it, the environment is invisible to every rule.
 *
 * `stdin`, for a `command` only, names the field holding the text the call
 * hands its program on standard input (`{ field: "argv", kind: "command",
 * stdin: "stdin" }`). A shell given no `-c` and no script (`["sh"]`,
 * `["bash", "-s"]`, after any wrappers) runs that text as its line, so a
 * deny or ask reads each command in it as it does the line of `["sh",
 * "-c", text]`: `alwaysDeny RunCommand(rm *)` fires on `["sh"]` handed `rm
 * -f x`, and `alwaysDeny RunCommand(secrets/**)` on one handed
 * `./secrets/run.sh`. Text handed to any other program is data, and no rule
 * reads it. A command inside an array of objects reads its own object's
 * field of that name when it has one, else the top-level one. A command
 * tool that hands its program text on its input declares it this way;
 * without it, a shell's whole line is invisible to every rule.
 *
 * `prefix: true`, for an `id`, `recipient` or `text` field, says its value
 * is a prefix: the tool acts on every value that starts with it (KvList's
 * `prefix` lists every key that begins with it). It needs `default: "*"` —
 * a prefix left out filters nothing. The value stands for every value that
 * begins with it, and what follows may hold `/`: a deny or ask naming any
 * one of them fires (`alwaysDeny KvGet(secrets/apikey)` fires on a listing
 * of `secrets` with prefix `""`, `api` or `apikey`, not `b`), and an allow
 * must cover every one (`KvList(secrets/**)` grants prefix `api`;
 * `KvList(secrets/*)` does not, since a key may hold `/`, and nor does
 * `KvList(secrets/api)`). A deny written without the qualifier still fires
 * on the value alone, as for any `within` field.
 *
 * `beneath`, for a `path`, says the tool also acts on what lies beneath the
 * path when it names a directory: it walks it, and reads, lists, writes,
 * moves or deletes what is inside (RemovePath, CopyPath, Grep, a git
 * pathspec). A deny or ask naming anything there then fires on the
 * directory: `alwaysDeny RemovePath(src/prod/**)` on `RemovePath src`, and
 * `alwaysDeny Grep(secrets/**)` on a Grep of the whole workspace. An allow
 * still reads the path alone (`RemovePath(build/**)` covers `RemovePath
 * build`). `"all"` is everything beneath; `"visible"` everything whose names
 * below the directory do not start with `.`, for a walk that skips hidden
 * entries (Grep's), so `alwaysDeny Grep(.env)` does not fire on a search
 * that never opens it. The runtime asks the filesystem: a path that names
 * an existing file, or a link to one, stands for itself alone; one it
 * cannot ask about (the edge worker) stands for what could be beneath it.
 * `hiddenWhen`, beside `beneath: "visible"`, names a top-level boolean
 * field that makes the walk open hidden names too when the call sets it
 * `true` (Tree's and FindFiles' `includeHidden`): such a call stands for
 * everything beneath the directory, as `"all"` does, so `alwaysDeny
 * Tree(.env)` fires on `Tree . includeHidden` and not on a plain `Tree .`.
 * A `relocates` field may declare it too, for a store the tool reads whole
 * whatever record the call names (DatasetMine reads every session log in
 * its `sessionsDir`): a deny or ask naming anything in the store fires,
 * on its default as well, and an allow still skips the default beside a
 * record.
 * `beneathWhen`, beside `beneath`, names a top-level boolean field without
 * which the tool acts on the path alone: a call that sets it `true` stands
 * for what lies beneath too, and one that does not for the path itself.
 * TempDir makes a directory, and empties it first only when `clear` is
 * true, so `alwaysDeny *(**` + `/.env)` fires on `TempDir work clear` and
 * not on a plain `TempDir work`. A `relocates` field cannot declare it.
 *
 * `opens`, for a `path` naming a directory, lists the fixed places inside it
 * the tool opens, relative to it: a file (`{ path:
 * ".crewhaus/sessions/approvals.jsonl" }`), or a store it reads whole, with
 * its own `beneath` (`{ path: ".crewhaus/sessions", beneath: "all" }`). A
 * deny or ask reads each one where it lands below the directory the call
 * names, so `alwaysDeny ApprovalStatus(.crewhaus/sessions/**)` fires on the
 * ordinary call; an allow reads the directory alone. A tool that opens
 * named files in a directory, rather than walking it, declares them this
 * way: without it, a deny naming one of them never fires. One declared
 * `selfChecked` is a file the tool itself holds against the runtime-state
 * floor's roots on every call that writes it (RouteControl's freeze marker):
 * the floor leaves it out of what the call writes, so a call that only
 * reads it, or writes the store's other files, is not refused for it, and
 * every deny or ask still reads it.
 *
 * `glob: true`, for a `path`, says the value is a pattern the tool lists
 * the paths of (the Glob tool's `pattern`, whose wildcards never list a
 * name that starts with `.`, though a name it writes literally is listed):
 * it stands for every path it can list. A deny or ask
 * fires when it can list a path the rule names — `alwaysDeny
 * Glob(secrets/**)` on the pattern `**` + `/*`, not on `src/**` + `/*.ts` —
 * and an allow grants it only when every path it can list is one the allow
 * names (`Glob(src/**)` grants `src/**` + `/*.ts`; `Glob(src/*)` does not
 * grant `src/**`). The runtime-state floor reads it as a walk of its fixed
 * start, the directory written before its first wildcard, bracket or group,
 * where that lands. Where an entry has the very name the pattern writes there
 * (`app/(shop)/*` beside a directory `(shop)`), the pattern is read on from
 * that entry too. A pattern with a `..` at or after its fixed start, or with an
 * absolute alternative in a leading brace, may lead anywhere, so no allow
 * scoped to a path grants it. Only a letter, a digit, `_` or `-` tells a
 * segment from a `..`: `..*` and `'..'` count as one. A group of names
 * (`@(a|b)`) is read as a list. A deny, an ask and the floor also read a
 * pattern in the other ways libraries do: a `\` as a separator and as an
 * escape, quotes and outer spaces as no part of it. Declare the patterns the
 * tool lists in one call as one field that holds a list: when one of them
 * starts outside the workspace, another whose first name is a wildcard other
 * than `*` may lead there too.
 *
 * `defaultAtRoot: true`, for a `path` declared `within` another field with
 * a `default`, says the default is read from the workspace root rather
 * than joined to the `within` directory. A git command given no path acts
 * on the whole repository wherever it runs: `GitDiff` with `cwd: "src"` and
 * no `paths` diffs secrets/ too, so its left-out paths are the root.
 *
 * `shell: true`, for a `command` held as a string, says a shell parses it
 * (`sh -c`, as the Bash tool runs its `command`). A shell line runs one
 * program per simple command, joined by `&&`, `||`, `;`, `|`, `&`, newlines
 * and parentheses, so an allow must match every simple command in it —
 * `alwaysAllow Bash(git *)` does not grant `git status && rm -rf build` —
 * or be the exact line (a pattern with no wildcard). A line whose commands
 * cannot be read out of its text (a `$(…)`, backticks, a here-document, an
 * unterminated quote, …) is granted by no scoped allow; `Bash(**)` grants it,
 * and so does `Bash(*)` where no `/` is in it, unless the gate could not
 * follow the line to its end, as with one that nests deeper than is read. A
 * deny or ask fires on the whole line
 * and on any simple command in it, as each shell `sh` may be reads the line:
 * also without the variables it sets, unquoted (a redirection's target too),
 * through wrappers such as `env`, `sudo` and `xargs`, and inside an `eval`, a
 * `sh -c` or a substitution; every deny or ask fires on a command
 * whose program its text does not name (`$(…) -rf x`, `read x; $x`, `curl
 * … | sh`), which no scoped allow grants. A program or script a command
 * names by its path is read where it lands, from wherever the `cd`s before
 * it leave the command, and an allow must also name each command whose
 * program lands elsewhere than it reads with that place put in:
 * `Bash(./scripts/**)` does not grant `./scripts/../evil.sh`, nor `cd
 * scripts/lnk && ./x.sh` with `lnk` a link out of scripts/. A command held
 * as an argv array runs without a shell and is never split; a deny or ask
 * still reads the line an argv hands to a shell (`["sh", "-c", "a && b"]`).
 *
 * `secretRef: true`, for an `id`, says the value is a secret reference in
 * the grammar `@crewhaus/tool-secrets` reads (`env:NAME`, `file:<path>`,
 * `envfile:<path>#KEY`, `keychain:…`, `op://…`, a bare NAME). It is read as
 * that package reads it, with the whitespace around it trimmed, and its
 * `file:` and `envfile:` forms name a workspace file the tool opens: the
 * reference is matched with that file's canonical path in it, so
 * `alwaysDeny SecretLookup(file:secrets/**)` fires on `file:./secrets/token`,
 * `file:pub/../secrets/token` and `file:pub/lnk/token` (`pub/lnk` a link to
 * `../secrets`), and `alwaysAllow SecretLookup(file:pub/**)` grants none of
 * them. A deny or ask also reads the file as a path (`alwaysDeny
 * *(secrets/**)`). Other forms are ids, as written but trimmed; a bare NAME
 * is also looked up in the local chain's files (`.env.local`, `.env`,
 * `.crewhaus/secrets/NAME`), which a deny or ask reads too, so
 * `alwaysDeny *(.env)` fires on `API_KEY` while `alwaysAllow
 * SecretLookup(API_KEY)` still grants it. An `env:NAME` reads the process
 * environment, which in a harness holds `.env.local` and `.env` (the
 * supervisor merges them in, and Bun loads them on start), so a deny or ask
 * reads those two for it as well: `alwaysDeny *(.env)` fires on
 * `env:API_KEY`.
 *
 * `source: true` marks a field holding where the tool takes a value from,
 * not where it acts: the reference EnvFileUpsert copies a secret from
 * (`entries.valueFrom`). A deny or ask reads it like any value, so
 * `alwaysDeny EnvFileUpsert(file:secrets/**)` stops a copy out of secrets/;
 * an allow is about where the tool acts, and does not have to name it
 * (`alwaysAllow EnvFileUpsert(.env)` still covers `valueFrom: env:TOKEN`).
 * A tool needs one operative field that is not a source.
 *
 * `reads: true`, for a `path`, says the tool only reads what the field names
 * — CopyPath's and ArchiveCreate's `source`, ArchiveExtract's `archive`,
 * ConcatFiles' `paths`, an importer's `file` — and writes somewhere another
 * field names. Every rule reads it as it reads any operative value (an
 * allow must still cover it: unlike `source`, it widens nothing), and the
 * runtime-state floor, which reads only where a call WRITES, leaves it out:
 * copying, archiving or importing a session log or a spilled result forges
 * nothing. `readsWhen` names a top-level input field instead, for a field
 * the tool only reads when the call names that one: SplitFile's `path`,
 * whose parts go beside it unless `outputDir` is given.
 *
 * A boolean switch (`dryRun`, `force`, `recursive`, …) cannot be operative:
 * a rule's argument pattern never sees one. So `RemovePath(build/**)` allows
 * a recursive, non-dry-run delete under build/ as well as a dry run. A tool
 * whose dangerous mode hangs on a flag should gate that mode itself — for
 * example with `requireJustification` — rather than rely on a scoped rule.
 * (`hiddenWhen` and `beneathWhen` are the switches a rule reads: they widen
 * what a path stands for, never what an allow grants.)
 */
export type OperativeArg = {
  readonly field: string;
  readonly kind: OperativeArgKind;
  readonly default?: string;
  readonly within?: string;
  readonly withinDefault?: string;
  readonly service?: string;
  readonly overlay?: string;
  readonly ignoredWhen?: string;
  readonly relocates?: true;
  readonly env?: string;
  readonly stdin?: string;
  readonly prefix?: true;
  readonly beneath?: "all" | "visible";
  readonly hiddenWhen?: string;
  readonly beneathWhen?: string;
  readonly opens?: ReadonlyArray<OperativeOpening>;
  readonly defaultAtRoot?: true;
  readonly glob?: true;
  readonly shell?: true;
  readonly secretRef?: true;
  readonly source?: true;
  readonly reads?: true;
  readonly readsWhen?: string;
};

/** Each key of {@link OperativeArg}, and whether its value names a field of the tool's input. */
const NAMES_AN_INPUT_FIELD = {
  field: true,
  within: true,
  service: true,
  overlay: true,
  env: true,
  stdin: true,
  ignoredWhen: true,
  hiddenWhen: true,
  beneathWhen: true,
  readsWhen: true,
  kind: false,
  default: false,
  withinDefault: false,
  relocates: false,
  prefix: false,
  beneath: false,
  opens: false,
  defaultAtRoot: false,
  glob: false,
  shell: false,
  secretRef: false,
  source: false,
  reads: false,
  // A key added to the type does not compile until it is listed here.
} as const satisfies Record<keyof OperativeArg, boolean>;

type InputFieldKey = {
  [K in keyof typeof NAMES_AN_INPUT_FIELD]: (typeof NAMES_AN_INPUT_FIELD)[K] extends true
    ? K
    : never;
}[keyof typeof NAMES_AN_INPUT_FIELD];

const INPUT_FIELD_KEYS = (
  Object.keys(NAMES_AN_INPUT_FIELD) as Array<keyof typeof NAMES_AN_INPUT_FIELD>
).filter((key): key is InputFieldKey => NAMES_AN_INPUT_FIELD[key]);

/**
 * Every field of the tool's input `arg` names: the operative field itself, then the
 * fields that say where, for whom, over which API and with what it acts, and the
 * switches that change how a rule reads it. All but the first are top-level fields.
 */
export function inputFieldsOf(arg: OperativeArg): string[] {
  return INPUT_FIELD_KEYS.flatMap((key) => arg[key] ?? []);
}

/**
 * One fixed place inside a directory a `path` operative field names, which
 * the tool opens (`opens` on {@link OperativeArg}): `path` is relative to the
 * directory, and `beneath` says the tool reads what is inside it too.
 */
export type OperativeOpening = {
  readonly path: string;
  readonly beneath?: "all" | "visible";
  /** The tool checks this place against the runtime-state floor itself: the floor leaves it out. */
  readonly selfChecked?: true;
};

/**
 * `arg` as the runtime-state floor reads it: without the openings the tool
 * checks against the floor's roots itself (`selfChecked`), which every deny
 * or ask still reads. The same object when it declares none. Taken
 * structurally, so the builtin manifest's declarations read the same way.
 */
export function withoutSelfCheckedOpenings<
  A extends { readonly opens?: ReadonlyArray<{ readonly selfChecked?: true }> },
>(arg: A): A {
  const { opens } = arg;
  if (opens === undefined || !opens.some((o) => o.selfChecked === true)) return arg;
  return { ...arg, opens: opens.filter((o) => o.selfChecked !== true) };
}

/** True when `arg` declares an opening the tool checks against the floor itself. */
export function hasSelfCheckedOpening(arg: {
  readonly opens?: ReadonlyArray<{ readonly selfChecked?: true }>;
}): boolean {
  return (arg.opens ?? []).some((o) => o.selfChecked === true);
}

/**
 * A `url` declared as its own `service`: the API a call goes to, itself
 * (RateLimitStatus's `baseUrl`; see {@link OperativeArg}). Its value depends
 * on the tool's config when a call leaves it out, and a deny or ask on it
 * also reads its host alone. Taken structurally, so the builtin manifest
 * answers the same way as the live tool.
 */
export function isApiRootArg(arg: {
  readonly field: string;
  readonly kind: string;
  readonly service?: string;
}): boolean {
  return arg.kind === "url" && arg.service !== undefined && arg.service === arg.field;
}

/** The kinds that name where a tool sends: see {@link OperativeArgKind}. */
export const DESTINATION_ARG_KINDS: ReadonlySet<OperativeArgKind> = new Set(["url", "recipient"]);

/**
 * True when the tool sends to a destination the model picks: it is
 * `scope: "external"` and one of its `operativeArgs` is a URL or a
 * recipient. Such a tool can carry whatever the model puts in the call to
 * wherever the model points it, so the egress fabric treats it as a dynamic
 * sink. A URL declared as its own `service` does not count: it names which
 * of the APIs the tool is set up for a call goes to, as a repository's
 * `service` does (RateLimitStatus's `baseUrl`).
 *
 * Taken structurally, so a data-only description of a tool (the builtin
 * manifest) answers the same way as the live one.
 */
export function hasModelChosenDestination(tool: {
  readonly scope: string;
  readonly operativeArgs?: ReadonlyArray<{ readonly kind: string; readonly service?: string }>;
}): boolean {
  return (
    tool.scope === "external" &&
    (tool.operativeArgs ?? []).some(
      (a) =>
        DESTINATION_ARG_KINDS.has(a.kind as OperativeArgKind) &&
        !(a.kind === "url" && a.service !== undefined),
    )
  );
}

/**
 * Where a call goes when it names no API, for a tool whose `operativeArgs`
 * declare a `service`: see {@link ToolDefinition.serviceDefaults}.
 */
export type ServiceDefaults = {
  /** The root URL of the API THIS call is sent to when it leaves the `service` field out. */
  readonly unnamed: string;
  /** The root URL of the API the tool is set up for. */
  readonly home: string;
};

export interface ToolDefinition<TInput = unknown> {
  name: string;
  description: string;
  inputSchema: ZodType<TInput>;
  execute: (input: TInput, ctx?: ToolExecuteContext) => Promise<ToolExecuteResult>;
  concurrencySafe?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  /**
   * Section 18 — declares that the tool MUST run inside a sandbox. The
   * permission engine refuses to grant `allow` in default mode unless an
   * `alwaysAllow` rule matches AND a real sandbox backend is available
   * (see `permission-engine.evaluate`). Tool implementations are
   * responsible for actually using the sandbox; the flag is the policy
   * declaration that the floor enforces.
   */
  requiresSandbox?: boolean;
  /**
   * Section 18 — when explicitly false, the post-tool prompt-injection
   * classifier in runtime-core is skipped for this tool. Default is true
   * (run the classifier on every output). Set to false ONLY for tools whose
   * output is structurally guaranteed not to be attacker-controlled (e.g.
   * the in-process `Task` sub-agent tool wrapper).
   */
  classifyOutput?: boolean;
  /**
   * Pillar 3 sink-side — see `ToolScope`. Default `"internal"` at
   * normalization. Set `"external"` for any tool whose effect leaves the
   * process boundary unmonitored.
   */
  scope?: ToolScope;
  /**
   * Pillar 3 sink-side — see `ToolIoCapability`. Declares that this tool
   * actually crosses a network or process boundary, independent of `scope`.
   * Custom tools that open sockets / spawn processes SHOULD set this so the
   * `compile --strict` / `doctor --philosophy-alignment` audit can require
   * `scope: "external"` on them by capability rather than by name. Omitted ⇒
   * no declared io-capability (prior behavior).
   */
  ioCapability?: ToolIoCapability;
  /**
   * Pillar 3 intent gate — when true, runtime-core demands the model
   * supply a `justification` string in the tool's input alongside the
   * declared schema, and `permission-engine` evaluates the justification
   * against the session's stated goal via an LLM-as-judge. Every evaluation
   * (allow OR deny) publishes a `permission_decision` trace event and, when a
   * durable `justificationAuditSink` is wired into `runChatLoop`, appends a
   * `permission_justification_evaluated` record to `@crewhaus/audit-log`; a
   * deny additionally blocks the call.
   *
   * The contract is advertised, not just enforced (#386): at request-build
   * time the runtime augments the tool's MODEL-FACING input schema with a
   * required `justification` string property (via
   * `withJustificationField`) unless the tool's own schema already declares
   * one — models conform tightly to advertised schemas and never invent
   * undeclared fields, so an unadvertised requirement would deny every
   * call. When the field was runtime-injected it is stripped from the input
   * again (via `stripJustificationField`) before the input reaches the
   * tool's validator/executor, so remote MCP servers and strict zod schemas
   * never see a field their own schema doesn't allow. A tool that declares
   * the field itself keeps receiving it verbatim.
   *
   * Default at normalization is `false`.
   *
   * THE RULE (0.7.1): a `destructive` tool that goes to a place the model
   * chose — `scope: "external"` with a `url` or `recipient` operative
   * argument ({@link hasModelChosenDestination}) — MUST set this: it changes
   * or delivers something where the model pointed it (a message, a post, an
   * HTTP call, a download). Other tools MAY set it when their effect deserves
   * an intent check (a fleet mutation, a secret rotation). A destructive tool
   * that acts only inside the workspace (Write, RemovePath, Bash) is not
   * required to: the permission gate already asks, and without an LLM judge
   * a justification fails closed in production, so gating every write would
   * stop every write. That includes workspace loss that cannot be undone
   * (RemovePath with `recursive`, GitWorktreeRemove and GitBranchDelete with
   * `force`) and standing automation (HooksManage): reviewed and left ungated
   * in 0.7.x, and an 0.8 decision. apps/cli/src/flag-rules.test.ts holds the
   * rule over every builtin and lists the gated set and those four, so a
   * change either way is deliberate.
   */
  requireJustification?: boolean;
  /**
   * 0.6.0 §5.1 — tools declare REQUIREMENTS, not model maps. When set, a
   * model whose `features` do not satisfy this requirement never has the
   * tool advertised to it (`@crewhaus/model-plan`'s `buildAdvertisement`
   * derives `toolsFor(candidate) = profile.tools ∩ tools.filter(t ⊨
   * candidate.features)`), and `compile --strict` checks the same
   * requirement offline against the capability table. A tool that returns
   * image blocks declares `{ vision: true }`; a tool that only makes sense
   * with function calling declares `{ tool_use: true }`. Omitted ⇒ no
   * requirement (advertised to every candidate, the prior behavior).
   */
  requiresModelFeatures?: ModelFeatureRequirement;
  /**
   * The tool checks every place it writes beneath a directory it names
   * against the roots the runtime hands it on the bridge
   * (`RuntimeBridge.protectedRoots`), so the runtime-state floor reads a
   * store's own files (`EvaluateOptions.protectedFiles`) for its call only
   * the `inside` way: a call that acts beneath the directory holding them is
   * left to the tool's own check (StateImport over the whole of
   * `.crewhaus/state`). Set it only on a tool that does check. Omitted ⇒ the
   * floor reads those files as it reads a root.
   */
  checksOwnTargets?: boolean;
  /**
   * Authoritative JSON Schema for the tool's input. When set, runtime-core
   * forwards this verbatim to the model instead of running
   * `zodToJsonSchema(inputSchema)`. Used by tools whose canonical schema is
   * already JSON Schema (e.g. MCP tools), where the Zod round-trip would be
   * lossy. The `inputSchema` slot is still required for the validator path
   * (typically `z.unknown()` for MCP).
   */
  jsonSchema?: unknown;
  /**
   * Optional per-invocation concurrency classifier. When present, the
   * orchestrator calls it with the parsed tool input and the sibling
   * catalog to decide whether THIS specific call may run in parallel with
   * its siblings, overriding the static `concurrencySafe`/`readOnly`/
   * `destructive` flags for partitioning only.
   *
   * `Task` uses it: a static flag can't express that a dispatch's safety
   * depends on WHICH sub-agent it spawns, so Task stays statically
   * `readOnly: false` (never eligible by flags) and opts specific calls
   * back in here iff the resolved sub-agent's entire effective tool set is
   * itself read-only + concurrency-safe + non-destructive.
   *
   * Must be a pure, synchronous check. It is treated fail-closed: throwing
   * or returning `false` routes the call serial.
   */
  concurrencyClassifier?: (input: unknown, catalog: ReadonlyArray<RegisteredTool>) => boolean;
  /**
   * The input field(s) a permission rule's argument glob is checked against —
   * see {@link OperativeArg}. `buildTool` refuses a declaration that names a
   * field the input schema does not have.
   *
   * How a rule reads them:
   *
   * - an `alwaysAllow` rule matches only when EVERY operative value in the
   *   call matches its glob, so one in-scope value cannot carry an
   *   out-of-scope one;
   * - an `alwaysDeny` or `alwaysAsk` rule matches when ANY operative value
   *   does.
   *
   * Values are read from the input AFTER the tool's schema has parsed it: the
   * same object `execute` receives, with unknown keys stripped.
   *
   * Omitted ⇒ the rule falls back to the tool's string values: an allow needs
   * every one of them to match, a deny or ask fires on any. That is safe but
   * blunt: a tool with a message or a note field can rarely be given a scoped
   * allow. Declaring the operative field is what makes a scoped allow usable.
   *
   * `[]` says, deliberately, that no argument decides where the tool acts —
   * it writes to the clipboard, or stops a process by a handle only this
   * session has. A rule with an argument pattern is then matched against the
   * call's string values, exactly as for a tool that declares nothing, and
   * `crewhaus lint` points out that such a rule scopes nothing. The runtime-state
   * floor reads those strings as paths for a tool that declares nothing, and
   * reads none of them for one that declares `[]`.
   *
   * Every builtin that is not read-only, or is `scope: "external"`, declares
   * this (an empty array included); `apps/cli/src/operative-args.test.ts`
   * holds that.
   */
  operativeArgs?: ReadonlyArray<OperativeArg>;
  /**
   * For a tool whose `operativeArgs` declare a `service`: which API a call
   * goes to when it names none, read from the tool's config the way
   * `execute` reads it. `toolConfig` is the serving candidate's `tool_config`
   * block for the tool, or `undefined` for the config the tool was
   * registered with at boot. `unnamed` is the API root THIS call is sent to
   * when it leaves the service field out (another field of the call may pick
   * it, as a code host's `host` does); `home` is the one the tool is set up
   * for.
   *
   * The permission gate reads both. A call that names no API is matched with
   * `unnamed`'s origin in front, so `alwaysDeny IssueCreate(https://api.github.com/**)`
   * fires on it. A call to `home`, whether or not it names it, is also
   * matched without an origin, so `alwaysAllow IssueCreate(acme/app)` covers
   * it and nothing on another host. A URL declared as its own `service`
   * (RateLimitStatus's `baseUrl`) left out is read as `unnamed`, which is
   * then given as the config writes it: the gate drops one trailing slash
   * as the tool does. Without
   * this, a call that names no API carries no origin, and no rule written
   * on a host meets it.
   *
   * Must be pure and synchronous. A throw is read as an API that cannot be
   * placed: no allow grants the call, and every deny or ask fires.
   */
  serviceDefaults?: (input: unknown, toolConfig: unknown) => ServiceDefaults | undefined;
}

/** Normalized form stored in the catalog. All flags are required booleans and
 *  execute is type-erased so the registry can hold a homogeneous map. */
export interface RegisteredTool {
  name: string;
  description: string;
  inputSchema: ZodType<unknown>;
  execute: (input: unknown, ctx?: ToolExecuteContext) => Promise<ToolExecuteResult>;
  concurrencySafe: boolean;
  readOnly: boolean;
  destructive: boolean;
  /** Section 18 — fails closed (false) when omitted by `buildTool`. */
  requiresSandbox: boolean;
  /** Section 18 — defaults to true so post-tool classification runs. */
  classifyOutput: boolean;
  /**
   * Pillar 3 sink-side — fails closed (`"internal"`) when omitted. Tools
   * that cross a process or network boundary MUST set `"external"`
   * explicitly in their `ToolDefinition`.
   */
  scope: ToolScope;
  /**
   * Pillar 3 sink-side io-capability fact. Optional: absent ⇒ the tool did
   * not declare crossing a boundary (the audit then relies on the outward-
   * name heuristic only). See `ToolDefinition.ioCapability`.
   */
  ioCapability?: ToolIoCapability;
  /**
   * Pillar 3 intent gate — fails closed (false) when omitted. See
   * `ToolDefinition.requireJustification`.
   */
  requireJustification: boolean;
  /**
   * 0.6.0 §5.1 — see `ToolDefinition.requiresModelFeatures`. Optional and
   * passed through verbatim by `buildTool` (like `ioCapability`); absent ⇒
   * the tool is advertised to every candidate.
   */
  requiresModelFeatures?: ModelFeatureRequirement;
  /** See ToolDefinition.checksOwnTargets. Present only as `true`, passed through by `buildTool`. */
  checksOwnTargets?: true;
  /** See ToolDefinition.jsonSchema. Optional; runtime-core falls back to
   *  zodToJsonSchema(inputSchema) when absent. */
  jsonSchema?: unknown;
  /** See ToolDefinition.concurrencyClassifier. Optional; when absent the
   *  orchestrator partitions on the static concurrency flags alone. */
  concurrencyClassifier?: (input: unknown, catalog: ReadonlyArray<RegisteredTool>) => boolean;
  /** See ToolDefinition.operativeArgs. Optional and passed through verbatim
   *  by `buildTool` after it has checked every field against the schema. */
  operativeArgs?: ReadonlyArray<OperativeArg>;
  /** See ToolDefinition.serviceDefaults. Optional; `buildTool` passes it
   *  through for a tool that declares a `service`, and refuses it otherwise. */
  serviceDefaults?: (input: unknown, toolConfig: unknown) => ServiceDefaults | undefined;
  /**
   * A version of the resource the call acts on (a pull request's head commit, a
   * recipient set's digest); a grant covers the call only while it is unchanged.
   * The runtime asks it when a call is parked for approval and again just before
   * the approved call runs; a different answer asks again. Optional: a tool that
   * declares none is approved for its input and places alone, and its approvals
   * say the resource version is not bound.
   *
   * It runs on the model's input before any person has approved the call and
   * before the egress check has seen it, so it must be a read with no side
   * effects, and it may reach only what the tool's declared `scope` and
   * `ioCapability` already cover: never a host, path or command taken from the
   * input. It must stop when `signal` aborts. The runtime gives up after a few
   * seconds, or when the run is cancelled. An answer of 1-256 characters of
   * `[0-9A-Za-z:._/-]` is a version; any other answer, a throw or giving up
   * reports none.
   */
  revisionOf?: (
    input: unknown,
    opts: { readonly signal: AbortSignal },
  ) => string | undefined | Promise<string | undefined>;
}

/**
 * The mark of a tool whose `recordReads` reports the runtime records. A
 * module-local `Symbol()`, never `Symbol.for`: only this module's own mark
 * counts, and nothing a tool is named or described can stand in for it.
 */
const REPORTS_KNOWLEDGE: unique symbol = Symbol("reports-knowledge");

/**
 * Mark `tool` as one of the built-in knowledge tools (Recall, the wiki read
 * tools, Retrieve): the runtime hands `recordReads` to a marked tool and to no
 * other, so what a run's usage log holds is what those tools returned. Called
 * by those tools' own factories, on the object `buildTool` returned; the same
 * object is returned. The mark is an own enumerable property, so a copy made
 * by spread keeps it.
 */
export function markReportsKnowledge(tool: RegisteredTool): RegisteredTool {
  (tool as RegisteredTool & { [REPORTS_KNOWLEDGE]?: true })[REPORTS_KNOWLEDGE] = true;
  return tool;
}

/** True when `tool` carries {@link markReportsKnowledge}'s mark. Never read from its name. */
export function reportsKnowledge(tool: RegisteredTool): boolean {
  return (tool as RegisteredTool & { [REPORTS_KNOWLEDGE]?: true })[REPORTS_KNOWLEDGE] === true;
}

export class ToolCatalogError extends CrewhausError {
  override readonly name = "ToolCatalogError";
  constructor(message: string, cause?: unknown) {
    super("tool", message, cause);
  }
}

/** Ops item 38 — a tool that has been temporarily withdrawn from the active
 *  catalog (its server is chronically failing). `restore()` returns it. */
export type QuarantinedTool = {
  readonly tool: RegisteredTool;
  readonly reason: string;
  readonly quarantinedAt: number;
};

export class ToolCatalog {
  // Initialized in the constructor body rather than as a field initializer so
  // that Bun's coverage instrumentation can mark it executed. A
  // `= new Map(...)` field initializer is counted in the function denominator
  // but its hit-count is never incremented by Bun, which would otherwise pin
  // function coverage below 100% even though the line runs on every `new`.
  private readonly _tools: Map<string, RegisteredTool>;
  // Ops item 38 — tools withdrawn by `quarantine()`. Kept out of `_tools` (so
  // `has`/`get`/`list` — the model-facing surface — no longer see them) but
  // stashed here so `restore()` can re-admit the exact definition without the
  // caller re-building it. `register()` still throws on a name that is live OR
  // quarantined, so a quarantined name is never silently shadowed.
  private readonly _quarantined: Map<string, QuarantinedTool>;

  constructor() {
    this._tools = new Map<string, RegisteredTool>();
    this._quarantined = new Map<string, QuarantinedTool>();
  }

  register(tool: RegisteredTool): void {
    if (this._tools.has(tool.name)) {
      throw new ToolCatalogError(`tool "${tool.name}" is already registered`);
    }
    if (this._quarantined.has(tool.name)) {
      throw new ToolCatalogError(
        `tool "${tool.name}" is quarantined — restore() it rather than re-registering`,
      );
    }
    this._tools.set(tool.name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this._tools.get(name);
  }

  has(name: string): boolean {
    return this._tools.has(name);
  }

  list(): ReadonlyArray<RegisteredTool> {
    return [...this._tools.values()];
  }

  /**
   * Ops item 38 — remove a live tool from the active catalog entirely. Returns
   * the removed definition (so a caller can re-`register()` it later) or
   * undefined when the name is not live. Unlike `quarantine()` this keeps no
   * stash — it is the plain inverse of `register()` (the `circuit-breaker`
   * wraps ProviderAdapters, never the catalog, so this is a new seam, not a
   * reuse). `register()` throws on re-register today, so a runtime that needs
   * to swap a tool must `unregister()` first.
   */
  unregister(name: string): RegisteredTool | undefined {
    const tool = this._tools.get(name);
    if (tool === undefined) return undefined;
    this._tools.delete(name);
    return tool;
  }

  /**
   * Ops item 38 — temporarily withdraw a live tool (its MCP server is
   * chronically failing) so the model routes around it. The tool leaves the
   * active catalog (`has`/`get`/`list` no longer see it) but its definition is
   * stashed for `restore()`. Idempotent: quarantining an already-quarantined
   * tool is a no-op; quarantining a name that is neither live nor quarantined
   * returns false. This catalog only owns the registration state; producing
   * any "tool unavailable" notice for the model is the caller's job.
   *
   * NOTE: as of v0.2.0 this API has no production caller — the shipped
   * `crewhaus run` quarantine path (apps/cli `runRunCli`) does NOT use it. It
   * reads the failing-server set from `.crewhaus/mcp/quarantine.json` (written
   * by `crewhaus mcp doctor`), filters the plain tools array by the
   * `mcp__<server>__` name prefix, and appends a notice built by `mcp-doctor.ts`'s
   * `quarantineNotice()` to the agent instructions. This method + `restore()`
   * + `quarantinedNames()` are a catalog-level API awaiting a caller.
   */
  quarantine(name: string, reason: string, now: number = Date.now()): boolean {
    if (this._quarantined.has(name)) return true;
    const tool = this._tools.get(name);
    if (tool === undefined) return false;
    this._tools.delete(name);
    this._quarantined.set(name, { tool, reason, quarantinedAt: now });
    return true;
  }

  /**
   * Ops item 38 — re-admit a quarantined tool to the active catalog (its server
   * passed a background probe). Returns true when a tool was restored, false
   * when the name was not quarantined. A restore never collides with a live
   * name because a live name can never have been quarantined (quarantine
   * removed it from `_tools`, and `register()` refuses a quarantined name).
   */
  restore(name: string): boolean {
    const entry = this._quarantined.get(name);
    if (entry === undefined) return false;
    this._quarantined.delete(name);
    this._tools.set(name, entry.tool);
    return true;
  }

  /** Ops item 38 — names of every currently-quarantined tool. (Catalog-level
   *  API; the shipped `crewhaus mcp doctor` / `run` path tracks quarantine via
   *  `.crewhaus/mcp/quarantine.json` rather than this method — see `quarantine()`.) */
  quarantinedNames(): ReadonlyArray<string> {
    return [...this._quarantined.keys()];
  }

  /** Ops item 38 — is this tool currently quarantined? */
  isQuarantined(name: string): boolean {
    return this._quarantined.has(name);
  }

  /** Ops item 38 — the full quarantine record for a name (reason + timestamp),
   *  or undefined when not quarantined. */
  quarantineInfo(name: string): QuarantinedTool | undefined {
    return this._quarantined.get(name);
  }
}

// ---------------------------------------------------------------------------
// Pillar 3 intent gate — justification schema advertisement (#386)
// ---------------------------------------------------------------------------

/**
 * The reserved input field the intent gate reads the model's justification
 * from. Runtime loops read `input[JUSTIFICATION_INPUT_FIELD]` on every
 * `requireJustification` tool call and hand it to `permission-engine`'s
 * `evaluateJustification`.
 */
export const JUSTIFICATION_INPUT_FIELD = "justification";

/**
 * Model-facing description attached to a runtime-injected `justification`
 * property. This is the only place the model learns the contract, so it
 * states all three facts: what to write, who evaluates it, and that it is
 * recorded.
 */
export const JUSTIFICATION_FIELD_DESCRIPTION =
  "Required by the runtime's intent gate: one or two sentences explaining how this " +
  "specific call serves the session's stated goal. A justification judge evaluates it " +
  "before the tool runs and it is recorded verbatim in the audit log; calls whose " +
  "justification is missing, too brief, or unrelated to the goal are denied.";

/** Result of {@link withJustificationField}: the schema to advertise, and
 *  whether the `justification` property was injected by the runtime (true) or
 *  was already declared by the tool's own schema (false — schema returned
 *  untouched, by reference). */
export type JustificationSchemaResult = {
  readonly schema: Record<string, unknown>;
  readonly injected: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Does this JSON schema itself declare a top-level `justification` property?
 * When it does, the tool (or the remote MCP server behind it) owns the
 * contract: the runtime must neither re-inject the property nor strip the
 * field from the input it forwards.
 */
export function schemaDeclaresJustification(schema: unknown): boolean {
  if (!isPlainObject(schema)) return false;
  const properties = schema["properties"];
  return isPlainObject(properties) && properties[JUSTIFICATION_INPUT_FIELD] !== undefined;
}

/**
 * Augment a model-facing JSON schema with the required `justification`
 * string property the intent gate reads (#386). Pure and non-mutating: the
 * input schema object is never modified — collections are shallow-copied on
 * the injected path, and the untouched path returns the input by reference.
 *
 * - Top-level object schema without a declared `justification` → returns a
 *   copy with the property added and `"justification"` appended to
 *   `required` (`injected: true`).
 * - Schema that already declares the property → returned untouched
 *   (`injected: false`); the tool owns the contract.
 * - Non-object schema (no `type: "object"`) → returned untouched
 *   (`injected: false`). Model providers require an object root for tool
 *   input schemas, and runtime loops coerce degenerate schemas to an object
 *   BEFORE calling this, so this arm only skips schemas the provider would
 *   reject anyway.
 */
export function withJustificationField(schema: Record<string, unknown>): JustificationSchemaResult {
  if (schema["type"] !== "object" || schemaDeclaresJustification(schema)) {
    return { schema, injected: false };
  }
  const baseProperties = isPlainObject(schema["properties"]) ? schema["properties"] : {};
  const properties: Record<string, unknown> = {
    ...baseProperties,
    [JUSTIFICATION_INPUT_FIELD]: {
      type: "string",
      description: JUSTIFICATION_FIELD_DESCRIPTION,
    },
  };
  const baseRequired = Array.isArray(schema["required"])
    ? (schema["required"] as unknown[]).filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const required = baseRequired.includes(JUSTIFICATION_INPUT_FIELD)
    ? baseRequired
    : [...baseRequired, JUSTIFICATION_INPUT_FIELD];
  return { schema: { ...schema, properties, required }, injected: true };
}

/**
 * Remove a runtime-injected `justification` field from a tool input before
 * it is forwarded to the tool's validator/executor. Callers apply this ONLY
 * when {@link withJustificationField} reported `injected: true` for the
 * tool — a tool whose own schema declares the field keeps receiving it.
 * Non-mutating: returns a shallow copy without the key, or the input
 * unchanged (by reference) when there is nothing to strip.
 */
export function stripJustificationField(input: unknown): unknown {
  if (!isPlainObject(input) || !(JUSTIFICATION_INPUT_FIELD in input)) return input;
  const { [JUSTIFICATION_INPUT_FIELD]: _stripped, ...rest } = input;
  return rest;
}

// ---------------------------------------------------------------------------
// MCP tool names
// ---------------------------------------------------------------------------

/**
 * The prefix every tool from an MCP server carries: a remote tool `echo` on
 * the server `everything` is registered as `mcp__everything__echo`. This is
 * the spelling the docs, the spec's model-profile `tools:` selectors, the
 * egress fabric and the scope audit all key on.
 */
export const MCP_TOOL_NAME_PREFIX = "mcp__";

/** The registered name of the remote tool `tool` on the MCP server `server`. */
export function mcpToolName(server: string, tool: string): string {
  return `${MCP_TOOL_NAME_PREFIX}${server}__${tool}`;
}

/**
 * The spelling an MCP tool name had before crewhaus 0.7.1, `<server>__<tool>`,
 * or `undefined` when `name` is not an MCP tool name. Rules, allow-lists and
 * rate limits written against the old spelling keep matching through it.
 */
export function legacyMcpToolName(name: string): string | undefined {
  if (!name.startsWith(MCP_TOOL_NAME_PREFIX)) return undefined;
  const rest = name.slice(MCP_TOOL_NAME_PREFIX.length);
  // The separator after a server of at least one character. An
  // `mcp_servers` key may itself contain `__` or start with `_` (0.7.0 ran
  // such keys), and the old spelling is still everything after `mcp__`.
  const sep = rest.indexOf("__", 1);
  if (sep < 1 || sep + 2 >= rest.length) return undefined;
  return rest;
}

/**
 * Does a name written in a tool list (a skill's or sub-agent's `tools`, a
 * rate-limit key) refer to the registered tool `name`? Exact match, or the
 * pre-0.7.1 spelling of an MCP tool name.
 */
export function toolListEntryNames(entry: string, name: string): boolean {
  return entry === name || (entry.length > 0 && legacyMcpToolName(name) === entry);
}

export const defaultCatalog = new ToolCatalog();
