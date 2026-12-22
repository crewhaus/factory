/**
 * Retire one lesson: take its line out of LESSONS.md, and keep a record that it was retired, so
 * `crewhaus lessons update` does not add it again. What a person wrote above the marker, and
 * every other lesson, is left as it is.
 */
import {
  appendContained,
  ensureDirContained,
  openForReadSync,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { LESSONS_DIR, LESSONS_FILE, LESSONS_MARKER, lessonIdOf } from "./adapters/sources";
import { relOf } from "./context";

const MAX_BYTES = 8 * 1024 * 1024;

export type RetireAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "not-found" | "unreadable" | "refused" };

/** LESSONS.md without one lesson, and without a heading left with none; `undefined` when it has no such lesson. */
export function withoutLesson(content: string, lesson: string): string | undefined {
  const at = content.indexOf(LESSONS_MARKER);
  if (at === -1) return undefined;
  const head = content.slice(0, at + LESSONS_MARKER.length);
  const lines = content.slice(head.length).split("\n");
  const kept = lines.filter((raw) => {
    const line = raw.trim();
    return !line.startsWith("- ") || lessonIdOf(line.slice(2).trim()) !== lesson;
  });
  if (kept.length === lines.length) return undefined;
  const out: string[] = [];
  for (let i = 0; i < kept.length; i += 1) {
    const line = kept[i] as string;
    if (line.startsWith("## ")) {
      let next = i + 1;
      while (next < kept.length && (kept[next] as string).trim() === "") next += 1;
      // A heading whose last lesson went goes too, with the blank lines under it.
      if (next === kept.length || (kept[next] as string).startsWith("## ")) {
        i = next - 1;
        continue;
      }
    }
    out.push(line);
  }
  return `${head}${out.join("\n")}`;
}

export function retireLesson(
  harnessDir: string,
  lesson: string,
  by: {
    readonly at: string;
    readonly reason?: string;
    readonly by?: string;
    readonly cmd?: string;
  },
): RetireAnswer {
  const read = openForReadSync(harnessDir, LESSONS_FILE, {
    maxBytes: MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) return { ok: false, code: read.code === "not-found" ? "not-found" : "unreadable" };
  if (read.truncated) return { ok: false, code: "unreadable" };
  const next = withoutLesson(read.text, lesson);
  if (next === undefined) return { ok: false, code: "not-found" };
  const dir = ensureDirContained(harnessDir, LESSONS_DIR, { mode: 0o700 });
  if (!dir.ok) return { ok: false, code: "refused" };
  const written = writeFileSafe(harnessDir, LESSONS_FILE, next, { overwrite: true, mode: 0o600 });
  if (!written.ok) return { ok: false, code: "refused" };
  const { at, reason, by: who, cmd } = by;
  const line = {
    v: 1,
    at,
    lesson,
    ...(reason !== undefined && reason !== "" ? { reason } : {}),
    ...(who !== undefined ? { by: who } : {}),
    ...(cmd !== undefined ? { cmd } : {}),
  };
  const appended = appendContained(
    harnessDir,
    relOf(LESSONS_DIR, "retired.jsonl"),
    `${JSON.stringify(line)}\n`,
    { mode: 0o600 },
  );
  return appended.ok ? { ok: true } : { ok: false, code: "refused" };
}
