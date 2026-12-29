/**
 * What `crewhaus dataset mine --review` asks about one candidate. A session wrote the input
 * and the reason, so each value stands on one line, its line breaks and other controls as
 * escapes: only this module starts a line or names a key.
 */
import type { MineCandidate } from "@crewhaus/dataset-ops/dataset-mine";
import { escapeControls, printableLines } from "./printable";

export function candidateQuestion(
  c: Pick<MineCandidate, "signal" | "sessionId" | "turnNumber" | "input" | "reason">,
): string {
  return printableLines(
    `\n[${escapeControls(c.signal)}] ${escapeControls(c.sessionId)} turn ${c.turnNumber}\n  ${escapeControls(c.input)}\n  (${escapeControls(c.reason)})\n  [a]ccept / [r]eject / [s]kip? `,
  );
}
