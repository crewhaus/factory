/**
 * Whether Home's assistant is released: a member asks about the object they are viewing,
 * and a model answers from the records that member may read there.
 *
 * It ships `false`. It is turned on only by a release, once the assistant's red-team run
 * passes against the release candidate and a real model
 * (`scripts/assistant-redteam-live.ts`; module brief `301-hangar-server`). While it is off, Home
 * says the assistant is not available in this release, takes no question and no setting for
 * it, and makes no model call. No environment variable or setting changes it; tests pass
 * `assistant: { released: true }` to `startHangarServer` instead.
 */
export const ASSISTANT_RELEASED = false;
