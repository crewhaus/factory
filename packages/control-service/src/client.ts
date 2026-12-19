/**
 * `wireClientControl(remote)`: the control plane of a CLI that acts through a remote
 * Home's API (`--server`). Every command goes to that Home, once, with the caller's own
 * credential, and Home's own checks decide it. This head holds no executor, no reconciler,
 * no recovery, no job adapter, no ledger and no Hangar root, so it carries out nothing on
 * the computer it runs on, whatever the command's kind: a local effect handed to `submit`
 * is never called.
 */
import type { InlineEffect, SubmitAnswer, SubmitRequest } from "./commands";

/** Sends one command to the remote Home and answers what it answered. */
export type RemoteSubmit = (request: SubmitRequest) => Promise<SubmitAnswer<unknown>>;

export type ClientControl = {
  readonly mode: "client";
  readonly commands: {
    /** Send the command to the remote Home. `effect` is never called: Home carries it out. */
    submit(request: SubmitRequest, effect?: InlineEffect<unknown>): Promise<SubmitAnswer<unknown>>;
  };
};

export function wireClientControl(remote: RemoteSubmit): ClientControl {
  return {
    mode: "client",
    commands: {
      submit: (request) => remote(request),
    },
  };
}
