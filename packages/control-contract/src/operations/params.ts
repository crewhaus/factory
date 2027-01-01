/** What each `{param}` in an operation's path accepts. Closed. */
import {
  CONNECTION_BINDING_RE,
  CREATION_QUESTION_RE,
  ISO_WEEK_RE,
  SPEC_DRAFT_ID_RE,
} from "../areas/creation.js";
import { CONTEXT_CALL_RE, WHY_ACTION_RE } from "../areas/inspection.js";
import { PLUGIN_NAME_RE } from "../areas/integrations.js";
import { CRITERION_ID_RE, DATASET_NAME_RE, GRADER_NAME_RE } from "../areas/quality.js";
import {
  CANONICAL_RUN_ID_RE,
  EXECUTION_RUN_ID_RE,
  HARNESS_ID_RE,
  SESSION_ID_RE,
  isId,
  parseId,
} from "../ids.js";
import { parseKnowledgeId } from "../knowledge.js";
import { isRef } from "../refs.js";
import { deepFreeze } from "../util.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function prefixed(prefix: string) {
  return (segments: readonly string[]): boolean =>
    segments.length === 1 && isId(prefix, segments[0]);
}

/**
 * `{ref}` spans three path segments because proxies may refuse `%2F`. It may also
 * be one segment, a bare id, so a bare legacy id reaches the resolver that asks
 * for a harness.
 */
function refParam(segments: readonly string[]): boolean {
  if (segments.length === 3) return isRef(segments.join("/"));
  return segments.length === 1 && parseId(segments[0]) !== null;
}

export const PATH_PARAMS = deepFreeze({
  h: (segments: readonly string[]): boolean => {
    const value = segments[0] ?? "";
    return segments.length === 1 && (HARNESS_ID_RE.test(value) || SLUG_RE.test(value));
  },
  dep: prefixed("dep"),
  cmd: prefixed("cmd"),
  rule: prefixed("rule"),
  inv: prefixed("inv"),
  grt: prefixed("grt"),
  crd: prefixed("crd"),
  lnk: prefixed("lnk"),
  dev: prefixed("dev"),
  prn: prefixed("prn"),
  // A canonical run, or a supervisor's execution (`run_<16 hex>`): a run stream follows
  // either. Every other `{run}` operation reads the canonical ledger, so an execution is
  // a run it does not know.
  run: (segments: readonly string[]): boolean =>
    segments.length === 1 &&
    (CANONICAL_RUN_ID_RE.test(segments[0] ?? "") || EXECUTION_RUN_ID_RE.test(segments[0] ?? "")),
  ref: refParam,
  psn: prefixed("psn"),
  pcl: prefixed("pcl"),
  pgr: prefixed("pgr"),
  plugin: (segments: readonly string[]): boolean =>
    segments.length === 1 && PLUGIN_NAME_RE.test(segments[0] ?? ""),
  // A step to explain (`tool:` and its span id), a model call's number or `all`, and a
  // session: what the inspector reads one of.
  action: (segments: readonly string[]): boolean =>
    segments.length === 1 && WHY_ACTION_RE.test(segments[0] ?? ""),
  call: (segments: readonly string[]): boolean =>
    segments.length === 1 && CONTEXT_CALL_RE.test(segments[0] ?? ""),
  sess: (segments: readonly string[]): boolean =>
    segments.length === 1 && SESSION_ID_RE.test(segments[0] ?? ""),
  // A repository connection, a project source, a harness's binding name and a weekly
  // report's ISO week.
  con: prefixed("con"),
  src: prefixed("src"),
  name: (segments: readonly string[]): boolean =>
    segments.length === 1 && CONNECTION_BINDING_RE.test(segments[0] ?? ""),
  week: (segments: readonly string[]): boolean =>
    segments.length === 1 && ISO_WEEK_RE.test(segments[0] ?? ""),
  // A change record, a criterion, a dataset and a grader: what the Quality section reads
  // one of. Each a closed grammar, never a path.
  chg: prefixed("chg"),
  criterion: (segments: readonly string[]): boolean =>
    segments.length === 1 && CRITERION_ID_RE.test(segments[0] ?? ""),
  dataset: (segments: readonly string[]): boolean =>
    segments.length === 1 && DATASET_NAME_RE.test(segments[0] ?? "") && segments[0] !== "..",
  grader: (segments: readonly string[]): boolean =>
    segments.length === 1 && GRADER_NAME_RE.test(segments[0] ?? ""),
  // A creation session, one source in its tray (an id, never a path or a link), one of its
  // questions, and a kept spec draft.
  crs: prefixed("crs"),
  csrc: prefixed("csrc"),
  // One rehearsal of a build.
  rh: prefixed("rh"),
  q: (segments: readonly string[]): boolean =>
    segments.length === 1 && CREATION_QUESTION_RE.test(segments[0] ?? ""),
  draft: (segments: readonly string[]): boolean =>
    segments.length === 1 && SPEC_DRAFT_ID_RE.test(segments[0] ?? ""),
  // A conversation with Home's assistant.
  cnv: prefixed("cnv"),
  // Something a harness knows, by its item id.
  item: (segments: readonly string[]): boolean =>
    segments.length === 1 && parseKnowledgeId(segments[0]) !== undefined,
});

export type PathParam = keyof typeof PATH_PARAMS;

/** How many path segments a param may span. */
export function pathParamSpans(param: string): readonly number[] {
  return param === "ref" ? [1, 3] : [1];
}

/** Whether these path segments fit the param. An unknown param answers `false`. */
export function isPathParam(param: string, segments: readonly string[]): boolean {
  return Object.hasOwn(PATH_PARAMS, param) ? PATH_PARAMS[param as PathParam](segments) : false;
}
