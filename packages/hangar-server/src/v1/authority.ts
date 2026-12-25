/**
 * Setup › Authority over the versioned API (#517): `authority.get` answers the harness's
 * ACTIVE agreement (what it does on its own, what it asks first, each class's deadline,
 * whether the project's checks may run on this computer, and the settings that outrank the
 * agreement); `authority.preview` computes every permission the saved spec's agreement
 * creates (with another preset, when one is asked for) and writes nothing. Edits go
 * through the spec write path: `permissions` is a security surface, so the person sees the
 * redacted diff and types the harness name, and the change is saved, not active, until a
 * person activates it. Each answer says `{present, note, verb}`.
 */
import { join } from "node:path";
import { previewAgreement } from "@crewhaus/compile-service";
import { AUTHORITY_PRESET_IDS } from "@crewhaus/control-contract";
import { readAuthority } from "@crewhaus/control-service";
import { type PermissionRule, loadSettingsRules } from "@crewhaus/permission-engine";
import { readSpecText } from "./budget";
import type { V1Handler } from "./context";
import { V1Error } from "./errors";
import { harnessOf, liveDirOr409 } from "./resolve";

const get: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const read = readAuthority(dir, `crewhaus permissions classes --harness ${entry.id}`);
  // Whether the reader may change it: the agreement is a security surface of the spec.
  const edit = ctx.access.authorize("h.spec.edit.security", { harness: entry.id }).allow;
  return { status: 200, body: { ...read, you: { edit } }, scrubDir: dir };
};

const preview: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const asked = ctx.body["preset"];
  if (asked !== undefined && !(AUTHORITY_PRESET_IDS as readonly unknown[]).includes(asked)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "preset",
      message: 'A preset is "observe", "prepare" or "operate".',
    });
  }
  const verb =
    typeof asked === "string"
      ? `crewhaus permissions preview --harness ${entry.id} --preset ${asked}`
      : `crewhaus permissions preview --harness ${entry.id}`;
  const text = readSpecText(dir);
  if (text === undefined) {
    return {
      status: 200,
      body: {
        present: false,
        note: "This harness's crewhaus.yaml cannot be read, so there is nothing to preview.",
        verb,
        rows: [],
        conflicts: [],
        notes: [],
      },
      scrubDir: dir,
    };
  }
  let settings: readonly PermissionRule[] = [];
  try {
    settings = loadSettingsRules(dir);
  } catch {
    settings = [];
  }
  try {
    const answer = previewAgreement(text, {
      ...(typeof asked === "string"
        ? { preset: asked as (typeof AUTHORITY_PRESET_IDS)[number] }
        : {}),
      existing: settings,
      specFile: join(dir, "crewhaus.yaml"),
    });
    return {
      status: 200,
      body: {
        present: answer.rows.length > 0,
        note:
          answer.rows.length > 0
            ? "Every permission the agreement creates, read before anything is saved."
            : "The agreement creates no permission for the tools this spec carries.",
        verb,
        ...(answer.preset !== undefined ? { preset: answer.preset } : {}),
        rows: answer.rows,
        conflicts: answer.conflicts,
        notes: answer.notes,
      },
      scrubDir: dir,
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        present: false,
        note: `The spec does not compile, so there is nothing to preview (${
          err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err)
        }).`,
        verb,
        rows: [],
        conflicts: [],
        notes: [],
      },
      scrubDir: dir,
    };
  }
};

export const AUTHORITY_HANDLERS = {
  "authority.get": get,
  "authority.preview": preview,
} as const satisfies Readonly<Record<string, V1Handler>>;
