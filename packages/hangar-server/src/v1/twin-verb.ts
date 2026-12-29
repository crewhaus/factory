/** An operation's command line, rendered with a request's own params. */
import { type OperationRow, renderTwin } from "@crewhaus/control-contract";
import { parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { HARNESS_ID_RE } from "@crewhaus/harness-registry";

const BINARY = "crewhaus";

/** The operation's twin with the request's own params, when every placeholder is known. */
export function twinVerb(
  op: OperationRow,
  params: Readonly<Record<string, string>>,
): string | undefined {
  if (op.cliTwin === null) return undefined;
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    if (name === "h" && HARNESS_ID_RE.test(value)) values["hrn"] = value;
    else values[name] = value;
    // A verb that takes a fact or a lesson takes its own id, from the item the path names.
    const item = name === "item" ? parseKnowledgeId(value) : undefined;
    if (item?.store === "facts" && item.partition === undefined) values["fact"] = item.localId;
    if (item?.store === "lessons") values["lesson"] = item.localId;
  }
  const rendered = renderTwin(op.cliTwin, values);
  // The binary's name and the rendered words: a twin is never a template of its own.
  return "argv" in rendered ? [BINARY, ...rendered.argv].join(" ") : undefined;
}
