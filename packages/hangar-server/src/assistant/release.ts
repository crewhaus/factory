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

/**
 * Whether the assistant may carry out what a member confirms, where an owner turned on a rule
 * for it. It is a switch of its own beside {@link ASSISTANT_RELEASED}, and does nothing while
 * that one is off.
 *
 * It ships `false`. It is turned on only by a release, once the red-team run with the
 * assistant's actions on passes against the release candidate and a real model
 * (`scripts/assistant-redteam-live.ts --act`). While it is off, no rule for the assistant can
 * be turned on, the model is offered no action, and nothing can be confirmed; a rule that is on
 * record can still be read and turned off. No environment variable or setting changes it; tests
 * pass `assistant: { released: true, actReleased: true }` to `startHangarServer` instead.
 */
export const ASSISTANT_ACT_RELEASED = false;
