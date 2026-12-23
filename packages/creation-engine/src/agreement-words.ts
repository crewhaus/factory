/**
 * What a setting of the agreement means, in plain words: a schedule, a list of tools and the
 * places it may publish. The setting itself (the cron line, the tool's name) goes beside the
 * words as a detail, never in them.
 *
 * Pure. A value these tables do not know is said to be one, and never guessed at.
 */
import { destinationOf } from "@crewhaus/permission-engine/authority";
import { builtinKeyForName, expandToolSelectors } from "@crewhaus/tool-categories";

const SEE_DETAILS = "; see the details";

/** `a`, `a and b`, `a, b, and c`. Parts that hold an "and" of their own keep a comma before it. */
export function joined(parts: readonly string[]): string {
  if (parts.length < 2) return parts[0] ?? "";
  const last = parts.at(-1) as string;
  const before = parts.slice(0, -1).join(", ");
  const comma = parts.length > 2 || parts.some((p) => p.includes(" and "));
  return `${before}${comma ? "," : ""} and ${last}`;
}

const upper = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const wholeNumber = (field: string | undefined, max: number): number | undefined =>
  field !== undefined && /^\d{1,2}$/.test(field) && Number(field) <= max
    ? Number(field)
    : undefined;

/** When a cron line comes round, or `undefined` for one this does not put in words. */
function cronWords(cron: string, zone: string, about: string): string | undefined {
  const fields = cron.trim().split(/\s+/);
  const [minuteField, hourField, day, month, weekdayField] = fields;
  if (fields.length !== 5 || day !== "*" || month !== "*") return undefined;
  const minute = wholeNumber(minuteField, 59);
  if (minute === undefined) return undefined;
  if (hourField === "*") return minute === 0 && weekdayField === "*" ? "every hour" : undefined;
  const hour = wholeNumber(hourField, 23);
  if (hour === undefined) return undefined;
  const two = (n: number) => String(n).padStart(2, "0");
  const at = `at ${about}${two(hour)}:${two(minute)} ${zone}`;
  if (weekdayField === "*") return `every day ${at}`;
  const weekday = wholeNumber(weekdayField, 7);
  return weekday === undefined ? undefined : `every ${DAYS[weekday % 7]} ${at}`;
}

const UNITS: Readonly<Record<string, string>> = { d: "day", h: "hour", m: "minute", s: "second" };

/** How often an interval comes round, or `undefined` for one this does not put in words. */
function everyWords(every: string): string | undefined {
  const [, count, unit] = /^(\d{1,6})([dhms])$/.exec(every) ?? [];
  const word = UNITS[unit ?? ""];
  if (word === undefined || Number(count) === 0) return undefined;
  return Number(count) === 1 ? `every ${word}` : `every ${Number(count)} ${word}s`;
}

/** What the lanes a generated harness starts with do. Any other lane just runs. */
const LANE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  discover: "reads the project",
  report: "writes a report",
});

type Lane = Readonly<Record<string, unknown>>;

/** The lanes of a `schedule:` block: its list, or its one object. */
export function lanesOf(schedule: unknown): readonly Lane[] {
  const list = Array.isArray(schedule) ? schedule : [schedule];
  return list.filter((l): l is Lane => l !== null && typeof l === "object" && !Array.isArray(l));
}

/** The zone a lane's cron line is read in: its own, or UTC when it names none. */
const zoneOf = (lane: Lane): string =>
  typeof lane["timezone"] === "string" ? lane["timezone"] : "UTC";

/** When a harness runs on its own, in one sentence. */
export function scheduleWords(schedule: unknown): string {
  const lanes = lanesOf(schedule);
  if (lanes.length === 0) return "Runs only when someone asks it to";
  const said: string[] = [];
  let unsaid = false;
  for (const lane of lanes) {
    const about = lane["jitter"] === undefined ? "" : "about ";
    const when =
      typeof lane["cron"] === "string"
        ? cronWords(lane["cron"], zoneOf(lane), about)
        : typeof lane["every"] === "string"
          ? everyWords(lane["every"])
          : undefined;
    if (when === undefined) {
      unsaid = true;
      continue;
    }
    const name = String(lane["name"]);
    const does = Object.hasOwn(LANE_WORDS, name) ? LANE_WORDS[name] : "runs";
    said.push(`${does} ${when}`);
  }
  if (unsaid) said.push("runs on a schedule of its own");
  return `${upper(joined(said))}${unsaid ? SEE_DETAILS : ""}`;
}

/** Each lane as the spec has it: its name, when it runs, and what it is told. */
export function scheduleDetails(schedule: unknown): string[] {
  return lanesOf(schedule).map((lane) => {
    const when =
      typeof lane["cron"] === "string"
        ? `${lane["cron"]} (${zoneOf(lane)})`
        : `every ${String(lane["every"])}`;
    const jitter = lane["jitter"] === undefined ? "" : `, jitter ${String(lane["jitter"])}`;
    const told = typeof lane["instructions"] === "string" ? `: ${lane["instructions"].trim()}` : "";
    return `${String(lane["name"] ?? "schedule")}, ${when}${jitter}${told}`;
  });
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** The tools that open a pull request. Only the first waits for a repository's checks. */
export const PULL_REQUEST_OPENERS: readonly string[] = Object.freeze([
  "workspacePublish",
  "prCreate",
]);

/** What each tool does, by what it does it to. Verbs on one thing are said together. */
const TOOL_WORDS: readonly {
  readonly to: string;
  readonly does: readonly (readonly [verb: string, tools: readonly string[]])[];
}[] = Object.freeze([
  {
    to: "files",
    does: [
      ["read", ["read", "readLines", "glob", "grep"]],
      ["change", ["write", "edit"]],
    ],
  },
  { to: "commands", does: [["run", ["bash"]]] },
  {
    to: "pull requests",
    does: [
      ["read", ["prGet", "prList", "prFiles", "prComments", "prReviews"]],
      ["open", PULL_REQUEST_OPENERS],
      ["update", ["prUpdate"]],
      ["review", ["prReviewSubmit"]],
      ["comment on", ["prComment"]],
    ],
  },
  { to: "a copy of the project", does: [["open", ["workspaceOpen"]]] },
  { to: "the project's checks", does: [["run", ["workspaceCheck"]]] },
  {
    to: "work items",
    does: [
      ["read", ["workList", "workGet"]],
      ["suggest", ["workPropose"]],
      ["update", ["workUpdate"]],
    ],
  },
  {
    to: "issues",
    does: [
      ["read", ["issueGet", "issueList"]],
      ["open", ["issueCreate"]],
      ["update", ["issueUpdate"]],
      ["comment on", ["issueComment"]],
    ],
  },
  { to: "the web", does: [["search", ["webSearch"]]] },
  { to: "web pages", does: [["read", ["webFetch", "fetch"]]] },
  { to: "chat messages", does: [["send", ["chatPost"]]] },
  { to: "email", does: [["send", ["emailSend"]]] },
]);

/** The tools a list grants, by their spec keys: a category spelled out, an exclusion applied. */
export function toolsGranted(list: readonly string[]): string[] {
  let tools: readonly string[];
  try {
    tools = expandToolSelectors(list).tools;
  } catch {
    // A selector nothing knows: the list as it stands, less what it takes away.
    tools = list.filter((t) => !t.startsWith("-"));
  }
  return [...new Set(tools.map((t) => builtinKeyForName(t) ?? t))];
}

/** What a list of tools lets a harness do, in one sentence. */
export function toolWords(list: readonly string[]): string {
  const granted = toolsGranted(list);
  if (granted.length === 0) return "Uses no tools";
  const known = new Set<string>();
  const phrases = TOOL_WORDS.flatMap(({ to, does }) => {
    const verbs = does.flatMap(([verb, tools]) => {
      const held = tools.filter((t) => granted.includes(t));
      for (const t of held) known.add(t);
      return held.length > 0 ? [verb] : [];
    });
    return verbs.length > 0 ? [`${joined(verbs)} ${to}`] : [];
  });
  const others = granted.length - known.size;
  const counted = `${others} ${phrases.length > 0 ? "other " : ""}${others === 1 ? "tool" : "tools"}`;
  if (phrases.length === 0) return `Can use ${counted}${SEE_DETAILS}`;
  if (others === 0) return `Can ${joined(phrases)}`;
  return `Can ${phrases.join(", ")}, and ${counted}${SEE_DETAILS}`;
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

/** A place a harness may publish to, as a person would name it. */
export function destinationWords(destination: string): string {
  const parsed = destinationOf(destination);
  switch (parsed?.kind) {
    case "github":
      return `${parsed.place} on GitHub`;
    case "slack":
      return `${parsed.place} in Slack`;
    case "email":
      return `email addresses at ${parsed.place.replace(/^@/, "")}`;
    case "url":
      return `the web address ${parsed.place}`;
    case undefined:
      return "a place named in the details";
  }
}
