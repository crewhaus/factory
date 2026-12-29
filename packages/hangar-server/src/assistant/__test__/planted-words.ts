/**
 * Words for an operation Home has none for, which let a suggestion set these fields to
 * anything: with them planted, nothing but the closed set of permissions drops it.
 */
import type { SuggestionWords } from "../words";

export const plantedWords = (fields: readonly string[]): SuggestionWords => ({
  title: "Do it",
  consequence: () => "It is done.",
  rung: "confirm",
  on: "harness",
  fields: Object.fromEntries(
    fields.map((name) => [
      name,
      (value: unknown) => ({ value: value as string, detail: { label: name, text: "anything" } }),
    ]),
  ),
});
