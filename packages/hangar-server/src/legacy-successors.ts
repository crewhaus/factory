/**
 * Where the versioned API answers what an earlier memory, wiki or Thredz route does: each
 * answer of such a route names it, as `Link: <path>; rel="successor-version"` (RFC 5829).
 *
 * The path is the operation's own, or for a route about one item the list that names each
 * item by the id its operations take. A route whose work the versioned API does not do has no
 * successor here, with the reason. Data and one function; it reads nothing.
 */
const K = "knowledge";

/** The path below `/api/v1/harnesses/<id>/`, by the route's key. */
const IN_HARNESS: Readonly<Record<string, string>> = {
  memory: K,
  knowledge: K,
  memoryFacts: `${K}/items?type=facts`,
  memoryForget: `${K}/items?type=facts`,
  continuity: K,
  continuityTrash: `${K}/items?status=cleared`,
  continuityRestore: `${K}/working/restore`,
  wikiArticle: `${K}/items?type=wiki`,
  wikiWrite: `${K}/items?type=wiki`,
  wikiVersions: `${K}/items?type=wiki`,
  wikiVersion: `${K}/items?type=wiki`,
  wikiLinks: `${K}/items?type=wiki`,
  wikiSignals: `${K}/items?type=wiki`,
  wikiArchive: `${K}/items?type=wiki`,
  thredzStatus: `${K}/thredz`,
  thredzWiki: `${K}/items?type=wiki`,
  thredzWikiArticle: `${K}/items?type=wiki`,
  thredzWikiWrite: `${K}/items?type=wiki`,
  thredzWikiVersions: `${K}/items?type=wiki`,
  thredzWikiRollback: `${K}/items?type=wiki`,
  thredzRecords: `${K}/items?type=records`,
  thredzRecord: `${K}/items?type=records`,
  thredzRecordDelete: `${K}/items?type=records`,
  thredzRecordRestore: `${K}/items?type=records`,
  thredzGoals: `${K}/items?type=goals`,
  thredzTasks: `${K}/items?type=tasks`,
};

/** The path of the whole Home, by the route's key. */
const IN_HOME: Readonly<Record<string, string>> = {
  search: "/api/v1/search",
  memoryRecall: "/api/v1/search",
};

/** The memory, wiki and Thredz routes the versioned API has nothing for, each with why. */
export const NO_SUCCESSOR: Readonly<Record<string, string>> = {
  memorySweep: "it expires every fact past its time at once",
  memoryMigrate: "it starts a migration job",
  wikiReflect: "it reports on the articles together",
  thredzRecordCreate: "a record is not created there",
  thredzSchemas: "it describes the workspace's record types",
  thredzTaskUpdate: "a task is not changed there",
  thredzViews: "it is the workspace's own view",
  thredzViewExecute: "it is the workspace's own view",
  thredzDashboards: "it is the workspace's own dashboard",
  thredzDashboard: "it is the workspace's own dashboard",
  thredzCardCreate: "it is the workspace's own dashboard",
  thredzListeners: "it is the workspace's own listener",
  thredzListenerCreate: "it is the workspace's own listener",
  thredzWebhooks: "it is the workspace's own webhook",
  thredzConnectors: "it is the workspace's own connector",
  thredzActivity: "it is the workspace's own activity",
  thredzTraverse: "it follows the workspace's own links",
  thredzKeys: "it is the workspace's own key",
  thredzKeyCreate: "it is the workspace's own key",
  thredzKeyRotate: "it is the workspace's own key",
  thredzGlobal: "it covers every harness at once",
};

/** The path that answers for this route in the versioned API, or `undefined`. */
export function successorOf(
  key: string,
  params: Readonly<Record<string, string>>,
): string | undefined {
  if (Object.hasOwn(IN_HOME, key)) return IN_HOME[key];
  const rel = Object.hasOwn(IN_HARNESS, key) ? IN_HARNESS[key] : undefined;
  const id = params["id"];
  return rel === undefined || id === undefined
    ? undefined
    : `/api/v1/harnesses/${encodeURIComponent(id)}/${rel}`;
}

/** The same answer, naming its successor when its route has one. */
export function withSuccessor(
  response: Response,
  row: { readonly key: string },
  params: Readonly<Record<string, string>>,
): Response {
  const successor = successorOf(row.key, params);
  if (successor !== undefined) {
    response.headers.append("link", `<${successor}>; rel="successor-version"`);
  }
  return response;
}
