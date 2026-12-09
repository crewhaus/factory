/**
 * Whether reflection is released: the one model call a creation session can
 * make to say what it understood about the person's project.
 *
 * It ships `false`. It is turned on only by a release, once the creation
 * red-team run passes against the release candidate (module brief
 * `337-creation-engine`). While it is off, every entry point asks the
 * outcome's fixed questions and makes no model call. No environment variable
 * or setting changes it; tests pass `released: true` to `reflect` instead.
 */
export const REFLECTION_RELEASED = false;
