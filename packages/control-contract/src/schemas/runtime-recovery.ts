/**
 * The recovery half of the runtime area's zod schemas: where a harness runs, as
 * `harnesses.availability` and `host.get` answer it. Responses pass unknown fields through.
 */
import { z } from "zod";

const timestamp = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "expected a timestamp");

const hostFacts = z
  .object({
    platform: z.string(),
    sleeps: z.boolean().optional(),
    suspendEnabled: z.boolean().optional(),
    lingering: z.boolean().optional(),
    resumeGaps: z.number().int().nonnegative(),
    checkedAt: timestamp,
  })
  .passthrough();

const statement = z
  .object({
    id: z.string(),
    text: z.string(),
    verb: z.string().nullable(),
    tone: z.enum(["ok", "warn", "unsupported"]),
  })
  .passthrough();

export const harnessAvailability = z
  .object({
    present: z.boolean(),
    note: z.string(),
    verb: z.string(),
    statements: z.array(statement),
    host: hostFacts.optional(),
  })
  .passthrough();

export const hostRead = z
  .object({
    present: z.boolean(),
    note: z.string(),
    verb: z.string(),
    host: hostFacts.optional(),
  })
  .passthrough();

export const RECOVERY_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  harnessAvailability,
  hostRead,
};
