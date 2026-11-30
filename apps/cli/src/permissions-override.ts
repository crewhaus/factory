/**
 * `crewhaus permissions suggest` writes its proposals to
 * `.crewhaus/settings.json`, and a settings-layer allow decides every call it covers before
 * the spec's own deny and ask rules are read. The comparison that finds which guards a
 * proposed allow would decide ahead of lives in `@crewhaus/permission-engine/authority`,
 * where the agreement's preview reads it too.
 */
export {
  type ProposedAllow,
  guardsOverridden,
  overrideNote,
} from "@crewhaus/permission-engine/authority";
