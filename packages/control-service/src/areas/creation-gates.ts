/**
 * What the five creation gates are judged by (`../gates.ts`), collected
 * from what is on disk: the build's own spec text, the harness's records and settings, and
 * Home's connections. Reads only, and calls no service: a key that is set is said to be set,
 * and that it works is what the rehearsal showed.
 *
 * Every activation through the activate command runs them. The facts are collected once per
 * activation; a fact that cannot be read is a finding, so nothing passes for want of it.
 */
import { REHEARSABLE_SHAPES, classAllows, memberMayDecide } from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  agreementApprovalState,
  createApproverReader,
  foldConnections,
  readAgreementApprovals,
  readConnectionBindings,
  readHarnessIdentity,
  readHomeInstallationBindings,
  readRehearsals,
  readStandingRules,
  readSubjects,
  ruleIsLive,
  standingRehearsal,
} from "@crewhaus/control-records";
import { DEFAULT_PRICING, declaredPricingKey, resolvePricing } from "@crewhaus/cost-tracker";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  activeDeployment,
  artifactOf,
  findSpecPath,
  keptSpecText,
  mergedSpawnEnv,
  readSpecText,
} from "@crewhaus/harness-supervisor";
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { loadSettingsRules } from "@crewhaus/permission-engine";
import {
  channelItems,
  collectSpecModels,
  isEnvSet,
  lowerSpecChannels,
  modelCredentialItems,
} from "@crewhaus/preflight";
import { isBoundedTree } from "@crewhaus/spec-patch";
import { otherServerOf } from "@crewhaus/tool-codehost/credentials";
import {
  compilePattern,
  globsMeet,
  matchesToolName,
  specPermissionRuleLists,
} from "@crewhaus/tool-permission-matcher";
import { REGISTRY_VERSION } from "@crewhaus/tool-registry-manifest";
import {
  type GrantedTool,
  type ToolReach,
  changesOutside,
  ownersChanges,
  ownersSettings,
  specDocOf,
  toolReach,
} from "../agreement-view";
import { isScopedAllow, whatIsOpen } from "../allow-scope";
import type { ActivationGate, ActivationGateContext } from "../executor";
import {
  CREATION_GATES,
  type GateFacts,
  type GateFinding,
  type GateResult,
  UNREAD_SETTINGS,
  evaluateGates,
} from "../gates";

type Doc = Readonly<Record<string, unknown>>;
type Rule = { readonly type: string; readonly pattern: string };

const isDoc = (value: unknown): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const docAt = (value: unknown, key: string): Doc | undefined => {
  const inner = isDoc(value) ? value[key] : undefined;
  return isDoc(inner) ? inner : undefined;
};
const patternsAt = (value: unknown, key: string): readonly string[] => {
  const inner = isDoc(value) ? value[key] : undefined;
  return Array.isArray(inner) ? inner.filter((p): p is string => typeof p === "string") : [];
};

/** The spec text a build was made from: its kept one, else the saved one when it is that. */
function specTextOf(harnessDir: string, artifact: Doc): string | undefined {
  const { digest, specHash } = artifact as { digest?: unknown; specHash?: unknown };
  if (typeof digest !== "string" || typeof specHash !== "string") return undefined;
  const kept = keptSpecText(harnessDir, { digest, specHash });
  if (kept !== undefined) return kept;
  const path = findSpecPath(harnessDir);
  const saved = path === undefined ? undefined : readSpecText(path);
  return saved !== undefined && sameRevision(specRevision(saved), specHash) ? saved : undefined;
}

/** A spec's text as a document, read as the compiler reads it; `undefined` for one that is none. */
function docOf(text: string | undefined): Doc | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: Doc = specDocOf(text);
    return Object.keys(parsed).length > 0 && isBoundedTree(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

const BUILD_AGAIN = "crewhaus compile crewhaus.yaml --stage";

/** A connection's state in words, for one that is not `connected`. */
const STANDS: Readonly<Record<string, string>> = {
  pending: "is not checked yet",
  creating: "is still being set up",
  waiting: "waits for its approval on GitHub",
  unreachable: "could not be reached",
  "needs-permissions": "needs more permission on GitHub",
  suspended: "is suspended",
  failed: "was not set up",
  removed: "was removed",
};

/** The connection Home holds to a repository on GitHub's own server, whoever wrote its name. */
function connectionHeld(hangarRoot: string, repo: string): string | undefined {
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    kinds: ["repository"],
  });
  const read = readSubjects(hangarRoot);
  if (!fold.ok || read.state !== "present") return undefined;
  return fold.connections.find(({ id }) => {
    const subject = read.subjects[id];
    const isIt = subject?.repo?.toLowerCase() === repo.toLowerCase();
    return isIt && otherServerOf(subject) === undefined;
  })?.id;
}

function repositoryFinding(
  name: string,
  repo: string,
  binding: ConnectionBinding | undefined,
  publishes: boolean,
  ctx: ActivationGateContext,
  hangarRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  tokenEnv: string | undefined,
): GateFinding | undefined {
  if (binding === undefined) {
    // No connection: the harness's own variable is what reaches the host.
    if (!publishes || (tokenEnv !== undefined && isEnvSet(env, tokenEnv))) return undefined;
    // Home may hold the connection already: what is missing is this harness's part of it.
    const held = connectionHeld(hangarRoot, repo);
    return {
      code: "repository-not-connected",
      say:
        held === undefined
          ? `The repository ${name} is not connected.`
          : `Home is connected to ${repo}, and this harness may not use it yet.`,
      verb:
        held === undefined
          ? "crewhaus repo list"
          : `crewhaus repo bind ${name} ${held} --scope propose`,
    };
  }
  const bind = `crewhaus repo bind ${name} ${binding.connection} --scope propose`;
  if (binding.scope !== "propose") {
    return publishes
      ? {
          code: "repository-read-only",
          say: `The repository ${name} is connected to read only, and this harness opens pull requests.`,
          verb: bind,
        }
      : undefined;
  }
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    withRemoved: true,
    kinds: ["repository"],
  });
  if (!fold.ok) {
    return { code: "unreadable", say: `Home's connections can't be read: ${fold.reason}.` };
  }
  const connection = fold.connections.find((c) => c.id === binding.connection);
  if (connection?.state !== "connected") {
    const stands = connection === undefined ? "is not on record in Home" : STANDS[connection.state];
    return {
      code: "repository-not-connected",
      say: `The connection of ${name} ${stands ?? "does not work now"}.`,
      verb: `crewhaus repo sync ${name}`,
    };
  }
  const ref = binding.credentialRef;
  if (ref?.kind === "env" && !isEnvSet(env, ref.name)) {
    return {
      code: "repository-key-missing",
      say: `${ref.name}, which reaches ${name}, is not set.`,
    };
  }
  if (ref?.kind !== "installation") return undefined;
  // Access through a GitHub App is Home's to give: the folder's own word is not enough.
  const homes = readHomeInstallationBindings(hangarRoot);
  const identity = readHarnessIdentity(ctx.harnessDir);
  const harness =
    ctx.deployment["harness"] ?? (identity.state === "present" ? identity.identity.id : "");
  const recorded = homes.state === "present" ? homes.bindings[String(harness)]?.[name] : undefined;
  return recorded?.connection === binding.connection && recorded.scope === "propose"
    ? undefined
    : {
        code: "repository-not-on-record",
        say: `Home has no record that this harness may propose changes to ${name}.`,
        verb: bind,
      };
}

function connectionFindings(
  spec: Doc,
  ctx: ActivationGateContext,
  hangarRoot: string,
  shape: string,
): readonly GateFinding[] {
  const { env } = mergedSpawnEnv(process.env, ctx.harnessDir, shape);
  const items = [
    ...modelCredentialItems(collectSpecModels(spec), env),
    ...(isDoc(spec["channels"]) ? channelItems(lowerSpecChannels(spec["channels"]), env) : []),
  ];
  const findings: GateFinding[] = items
    .filter((item) => item.level === "blocking")
    .map((item) => ({
      code: item.area === "channels" ? "channel-key-missing" : "model-key-missing",
      say: `${item.message}.${item.remediation !== undefined ? ` ${item.remediation}.` : ""}`,
    }));
  const repositories = Object.entries(docAt(spec, "repositories") ?? {});
  if (repositories.length === 0) return findings;
  const read = readConnectionBindings(ctx.harnessDir);
  if (read.state === "unreadable") {
    return [
      ...findings,
      { code: "unreadable", say: `Its repository connections can't be read: ${read.reason}.` },
    ];
  }
  const bindings = read.state === "present" ? read.file.bindings : {};
  const publishes = toolReach(spec).tools.some((tool) => tool.key === "workspacePublish");
  const codehost = [spec, spec["agent"]]
    .map((block) => docAt(docAt(block, "tool_config"), "codehost")?.["token_env"])
    .find((name): name is string => typeof name === "string");
  for (const [name, declared] of repositories) {
    const own = Object.hasOwn(bindings, name) ? bindings[name] : undefined;
    const repo = String((isDoc(declared) ? declared["repo"] : undefined) ?? "");
    const found = repositoryFinding(name, repo, own, publishes, ctx, hangarRoot, env, codehost);
    if (found !== undefined) findings.push(found);
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Authority
// ---------------------------------------------------------------------------

/** Any tool of an MCP server nobody named, in both spellings. */
const NOBODYS = "zq7kx3vw9";
const ANY_SERVERS_TOOLS: readonly string[] = [`mcp__${NOBODYS}__**`, `${NOBODYS}__**`];

/** The blocks of a spec that bring tools of a server or a plugin with them. */
const BRINGS_SERVERS: ReadonlySet<string> = new Set(["mcp_servers", "thredz", "plugins"]);

/** Whether the spec names such a block, wherever a shape places one, with anything in it. */
function bringsServers(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(bringsServers);
  if (!isDoc(node)) return false;
  return Object.entries(node).some(([key, value]) => {
    if (!BRINGS_SERVERS.has(key)) return bringsServers(value);
    if (typeof value !== "object") return value !== undefined && value !== false;
    return value !== null && Object.keys(value).length > 0;
  });
}

/** The tools of a build that change something outside the harness, and its MCP servers. */
type Reach = { readonly tools: readonly GrantedTool[]; readonly mcp: boolean };

const reachesOut = (spec: Doc, granted: ToolReach): Reach => ({
  tools: granted.tools.filter((tool) => tool.reachesOut),
  mcp: bringsServers(spec),
});

/** Each allow that lets a tool which changes something outside run on any input. */
function unscopedAllows(
  rules: readonly Rule[],
  where: string,
  reach: Reach,
  harnessDir: string,
): GateFinding[] {
  return rules
    .filter((rule) => rule.type === "alwaysAllow")
    .flatMap((rule) => {
      const compiled = compilePattern(rule.pattern);
      const isScoped = (kinds: readonly string[]) =>
        isScopedAllow(compiled.argGlob, kinds, harnessDir);
      const hit = reach.tools.find(
        (tool) => matchesToolName(compiled, tool.name) && !isScoped(tool.kinds),
      );
      // One server's tools are named by the server; a rule that reaches any server's is not,
      // and nobody here knows what decides where one of them acts.
      const anyServer = ANY_SERVERS_TOOLS.some((tools) => globsMeet(compiled.toolGlob, tools));
      const named =
        hit?.name ?? (anyServer && reach.mcp ? "every tool of its MCP servers" : undefined);
      if (named === undefined) return [];
      const { on, fix } = whatIsOpen(compiled.argGlob, hit?.kinds ?? []);
      return [
        {
          code: "unscoped-allow",
          say: `${where} allows ${named} ${on} ("${rule.pattern}"). ${fix}, or let it ask.`,
        },
      ];
    });
}

/** Whether some call is matched by both patterns. */
function meet(a: string, b: string): boolean {
  const [x, y] = [compilePattern(a), compilePattern(b)];
  if (!globsMeet(x.toolGlob, y.toolGlob)) return false;
  return x.argGlob === null || y.argGlob === null || globsMeet(x.argGlob, y.argGlob);
}

/**
 * Each settings allow that overrides what the build asks about or denies. A standing rule an
 * owner made of a decision of theirs is narrower than what was asked and ends by itself, so
 * it stands beside an ask; nothing stands beside a deny.
 */
function widens(
  settings: readonly Rule[],
  agreed: readonly Rule[],
  standing: ReadonlySet<string>,
): GateFinding[] {
  return settings
    .filter((rule) => rule.type === "alwaysAllow")
    .flatMap((rule) => {
      const against = agreed.find(
        (own) =>
          (own.type === "alwaysDeny" ||
            (own.type === "alwaysAsk" && !standing.has(rule.pattern))) &&
          meet(rule.pattern, own.pattern),
      );
      if (against === undefined) return [];
      const word = against.type === "alwaysDeny" ? "denies" : "asks about";
      return [
        {
          code: "settings-widen",
          say: `.crewhaus/settings.json allows "${rule.pattern}", which this build ${word} ("${against.pattern}"). Take that line out.`,
        },
      ];
    });
}

/**
 * What only the owner may change, against the active build, or against the safest start, less
 * what they approved. When the active build's settings are not known, or cannot be read, that
 * is one difference nobody but the owner can settle. Throws for this build's own text.
 */
function changesSince(
  harnessDir: string,
  active: ReturnType<typeof activeDeployment>,
  text: string,
  approved: Parameters<typeof changesOutside>[2],
): readonly string[] {
  const asked = ownersSettings(text);
  if (active === undefined) return changesOutside(asked, text, approved);
  const before = specTextOf(harnessDir, active.record["artifact"] as Doc);
  if (before === undefined) return [UNREAD_SETTINGS];
  let changed: readonly string[];
  try {
    changed = ownersChanges(before, text);
  } catch {
    return [UNREAD_SETTINGS];
  }
  return changesOutside(changed, text, approved);
}

function authorityFacts(
  ctx: ActivationGateContext,
  text: string | undefined,
  spec: Doc | undefined,
): GateFacts["authority"] {
  const { harnessDir, deployment } = ctx;
  const artifact = isDoc(deployment["artifact"]) ? deployment["artifact"] : {};
  if (artifact["compiledWith"] !== (ctx.version ?? REGISTRY_VERSION)) {
    return {
      findings: [
        {
          code: "built-elsewhere",
          say: "This build was not made by this CrewHaus. Build it again.",
          verb: BUILD_AGAIN,
        },
      ],
      changes: [],
    };
  }
  if (text === undefined || spec === undefined) {
    return {
      findings: [
        {
          code: "spec-unknown",
          say: "The settings this build was made from are not known. Build it again.",
          verb: BUILD_AGAIN,
        },
      ],
      changes: [],
    };
  }
  const granted = toolReach(spec);
  const findings: GateFinding[] = granted.unknown.map((why) => ({
    code: "tools-unknown",
    say: `Which tools it has can't be told: ${why}.`,
    verb: BUILD_AGAIN,
  }));
  const reach = reachesOut(spec, granted);
  const agreed: Rule[] = specPermissionRuleLists(spec).flatMap((list) => [...list.rules]);
  findings.push(...unscopedAllows(agreed, "The spec", reach, harnessDir));
  let settings: readonly Rule[] = [];
  try {
    settings = loadSettingsRules(harnessDir, { now: () => ctx.now });
  } catch (err) {
    findings.push({
      code: "settings-unreadable",
      say: `.crewhaus/settings.json can't be read: ${err instanceof Error ? err.message : String(err)}.`,
    });
  }
  findings.push(...unscopedAllows(settings, ".crewhaus/settings.json", reach, harnessDir));
  const rules = readStandingRules(harnessDir);
  const standing = new Set(
    rules.state === "present"
      ? rules.rows.filter((row) => ruleIsLive(row, ctx.now)).map((row) => row.pattern)
      : [],
  );
  const asks = patternsAt(deployment["decisionPolicy"], "ask").map((pattern) => ({
    type: "alwaysAsk",
    pattern,
  }));
  findings.push(...widens(settings, [...agreed, ...asks], standing));

  const approvals = readAgreementApprovals(harnessDir);
  if (approvals.state === "unreadable") {
    findings.push({
      code: "decisions-unreadable",
      say: `The owner's decisions can't be read: ${approvals.reason}.`,
    });
  }
  const asked = approvals.state === "present" ? approvals.rows : [];
  const waiting = asked.find((row) => {
    const state = agreementApprovalState(row, ctx.now);
    return state === "pending" || state === "granted";
  });
  const active = activeDeployment(harnessDir);
  let changes: readonly string[] = [];
  try {
    const since = String(active?.record["activatedAt"] ?? "");
    const approved = asked
      .filter((row) => row.state === "consumed" && String(row.consumedAt ?? "") > since)
      .map((row) => row.subject);
    changes = changesSince(harnessDir, active, text, approved);
  } catch (err) {
    findings.push({
      code: "changes-unknown",
      say: `What this build changes can't be told: ${err instanceof Error ? err.message : String(err)}. Build it again.`,
      verb: BUILD_AGAIN,
    });
  }
  return {
    findings,
    changes,
    first: active === undefined,
    ...(waiting !== undefined ? { pending: waiting.id } : {}),
  };
}

// ---------------------------------------------------------------------------
// Who decides, and what it may spend
// ---------------------------------------------------------------------------

function decisionFindings(ctx: ActivationGateContext): readonly GateFinding[] {
  const read = createApproverReader({ now: () => ctx.now })(ctx.harnessDir);
  // One owner, and no list of others: the owner decides.
  if (read.state === "absent") return [];
  if (read.state === "unreadable") {
    return [
      {
        code: "approvers-unreadable",
        say: `The list of who may decide can't be read: ${read.reason}.`,
        verb: "crewhaus access sync",
      },
    ];
  }
  const policy = ctx.deployment["decisionPolicy"];
  const raises = Object.values(docAt(policy, "raises") ?? {});
  const needed = ["operator", ...["maintainer", "owner"].filter((c) => raises.includes(c))];
  const { projection } = read;
  const people = [projection.owner, ...projection.members.map((m) => m.principal)];
  return needed
    .filter(
      (required) =>
        classAllows(required, "operator") &&
        !people.some((person) => memberMayDecide(projection, person, required, ctx.now)),
    )
    .map((required) => ({
      code: "nobody-decides",
      say: `Nobody can make the decisions that need ${required === "operator" ? "an operator" : `a ${required}`}.`,
      verb: "crewhaus access members",
    }));
}

/** A budget above this many dollars stops nothing a person would want stopped. */
const MAX_BUDGET_USD = 1_000_000;

function spendFacts(spec: Doc | undefined): GateFacts["spend"] {
  if (spec === undefined) return { unreadable: "the build's spec is not known" };
  const usd = docAt(spec, "budget")?.["usd"];
  const declared = new Set(
    Object.values(docAt(spec, "models") ?? {})
      .filter((profile) => isDoc(profile) && isDoc(profile["price"]))
      .map((profile) => (profile as Doc)["model"]),
  );
  const unpriced = collectSpecModels(spec)
    .map((ref) => ref.model)
    .filter((model) => {
      if (declared.has(model)) return false;
      const key = declaredPricingKey(model);
      if (key === undefined) return true;
      return resolvePricing(DEFAULT_PRICING, key.provider, key.modelId) === undefined;
    });
  // A limit that is no number, or that nothing would ever reach, is none.
  const bounded = typeof usd === "number" && usd > 0 && usd <= MAX_BUDGET_USD;
  return { bounded, unpriced };
}

/**
 * Everything the five gates are judged by, for one deployment. Reads only.
 *
 * First consumers: the gates below, and `crewhaus deploy gates` through them.
 */
export async function collectGateFacts(ctx: ActivationGateContext): Promise<GateFacts> {
  const artifact = isDoc(ctx.deployment["artifact"]) ? ctx.deployment["artifact"] : {};
  const text = specTextOf(ctx.harnessDir, artifact);
  const spec = docOf(text);
  const shape = String(artifact["shape"] ?? spec?.["target"] ?? "");
  const rehearsals = readRehearsals(ctx.harnessDir);
  const hangarRoot = ctx.hangarRoot ?? resolveHangarRoot(process.env);
  return {
    deployment: String(ctx.deployment["id"]),
    digest: artifactOf(ctx.deployment)?.digest ?? "",
    shape: {
      name: shape,
      rehearsable: (REHEARSABLE_SHAPES as readonly string[]).includes(shape),
    },
    rehearsals:
      rehearsals.state === "unreadable"
        ? { unreadable: rehearsals.reason }
        : rehearsals.state === "present"
          ? rehearsals.rows.map((row) => standingRehearsal(row))
          : [],
    connections:
      spec === undefined
        ? [
            {
              code: "spec-unknown",
              say: "Which keys it needs is not known. Build it again.",
              verb: BUILD_AGAIN,
            },
          ]
        : connectionFindings(spec, ctx, hangarRoot, shape),
    authority: authorityFacts(ctx, text, spec),
    decisions: decisionFindings(ctx),
    spend: spendFacts(spec),
    actorIsOwner: ctx.actorIsOwner === true,
    acknowledge: ctx.acknowledge ?? [],
  };
}

/** The five answers for one activation, however many gates ask. */
const answersFor = (ctx: ActivationGateContext): Promise<readonly GateResult[]> => {
  const collect = async () => evaluateGates(await collectGateFacts(ctx));
  return ctx.facts === undefined ? collect() : ctx.facts("creation-gates", collect);
};

/** The creation area's activation gates, in the order a person reads them. */
export const CREATION_ACTIVATION_GATES: readonly ActivationGate[] = CREATION_GATES.map((name) => ({
  name,
  check: async (ctx) => {
    const answers = await answersFor(ctx);
    const answer = answers.find((a) => a.gate === name) as GateResult;
    const { result, code, say, verb, ack, findings } = answer;
    if (result === "passed") return { ok: true };
    if (result === "acknowledged") return { ok: true, acknowledged: true, code };
    return {
      ok: false,
      reason: say,
      result,
      code,
      ...(verb !== undefined ? { verb } : {}),
      ...(ack !== undefined ? { ack } : {}),
      ...(findings !== undefined ? { findings } : {}),
    };
  },
}));
