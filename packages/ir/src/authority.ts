/**
 * The agreement's decision policy (#514, #517), lowered from `permissions.authority` and
 * `permissions.decisions`. Carried on `IrPermissions` only when the spec declares either
 * key, so it moves the policy revision, and an emitter prints it only then (through
 * `renderDecisionPolicyField` in `@crewhaus/permission-engine/authority`). The rules the
 * classes allow and ask for are ordinary `IrPermissions.rules`; this is what the park reads.
 */

/** The five classes, from reading to deciding how a harness is run. */
export type IrActionClass = "research" | "draft" | "publish" | "ship" | "govern";

/** What a class does on its own: runs (`auto`), asks first, or is the owner's alone. */
export type IrClassPolicy = "auto" | "ask" | "owner";

/** What a decision nobody answered in time becomes. */
export type IrDecisionFallback = "continue-independent" | "defer" | "pause-lane" | "deny";

/** A deadline, its fallback and its escalation, at one level. */
export type IrDecisionLevel = {
  readonly deadlineMs?: number;
  readonly ifUnanswered?: IrDecisionFallback;
  readonly escalate?: { readonly afterMs: number; readonly toClass: "maintainer" | "owner" };
};

export type IrDecisionPolicy = IrDecisionLevel & {
  readonly preset?: "observe" | "prepare" | "operate";
  /** Each tool the spec carries, or MCP server pattern, whose class is explicit or placed. */
  readonly classOf: Readonly<Record<string, IrActionClass>>;
  /** Who decides each class's asks at least: `ship` a maintainer unless named, `govern` the owner. */
  readonly raises: Readonly<Partial<Record<IrActionClass, "maintainer" | "owner">>>;
  /** Each class's policy after the preset is applied. */
  readonly classPolicy: Readonly<Partial<Record<IrActionClass, IrClassPolicy>>>;
  /** The `alwaysAllow` patterns the classes generated: what the agreement alone allows. */
  readonly allow: readonly string[];
  /**
   * The `alwaysAsk` patterns the classes generated: what a settings-layer allow that
   * outranks one of them would decide against the agreement.
   */
  readonly ask: readonly string[];
  /** The limits the agreement names, as a person reads them back. */
  readonly limits?: {
    readonly sources?: readonly string[];
    readonly commands?: readonly string[];
    readonly destinations?: readonly string[];
  };
  readonly perClass?: Readonly<Partial<Record<IrActionClass, IrDecisionLevel>>>;
  readonly questions?: {
    readonly deadlineMs?: number;
    readonly ifUnanswered?: "continue-with-suggestion" | "stop";
  };
  /** The owner confirmed "Runs your project's checks on this computer". */
  readonly localChecks?: true;
  /**
   * The files the spec names for itself that are the owner's to change, as permission globs
   * relative to the spec's directory, sorted: those its stdio MCP servers start from, its
   * `learning.exam` files and the spec's own file under a name other than `crewhaus.yaml`.
   * A park of a call that writes one, or of a command line that names one, is the owner's.
   * Present only when there is at least one.
   */
  readonly setupFiles?: readonly string[];
};
