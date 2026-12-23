/**
 * The creation area through the API (#515): creation sessions (`./creation-sessions`), a
 * harness's spec and its drafts (`./spec-ops`), and `specs.schema`, the schema the structured
 * editor renders for one harness, with its effective configuration. It answers the same
 * body as `GET /api/h/:id/spec/schema`: both are `specSchemaView`. Every file is read
 * through the one containment rule the per-harness routes use, and the router masks the
 * answer at its exit.
 */
import { runsOwnCode } from "@crewhaus/harness-registry";
import { type SpecView, specSchemaView } from "../spec-edit";
import type { V1Handler } from "./context";
import { SESSION_HANDLERS } from "./creation-sessions";
import { harnessOf, liveDirOr409 } from "./resolve";
import { SPEC_HANDLERS, containIn } from "./spec-ops";

const specsSchema: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const hangarRoot = ctx.deps.hangarRoot;
  const view: SpecView = {
    entry,
    harnessDir: dir,
    // Only a harness adopted here with `crewhaus harness adopt` has its own code check its spec.
    adopted: runsOwnCode(entry),
    contain: containIn(dir, hangarRoot),
  };
  const body = await specSchemaView(view);
  return { status: 200, body: { harness: entry.id, ...body }, scrubDir: dir };
};

export const CREATION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "specs.schema": specsSchema,
  ...SPEC_HANDLERS,
  ...SESSION_HANDLERS,
};
