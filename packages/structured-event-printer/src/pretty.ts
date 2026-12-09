/**
 * Pretty formatter for TraceEvent. One line per event with the kind in
 * fixed-width brackets followed by event-specific summary fields.
 * (`run_failed` is the one deliberate exception: a terminal failure
 * renders as the canonical multi-line report block.)
 */
import { formatRunFailure } from "@crewhaus/errors";
import type { TraceEvent } from "@crewhaus/trace-event-bus";

const KIND_WIDTH = 22;

/**
 * 0.6.0 (design §8.1) — the optional attribution suffix shared by the model
 * and cost lines: ` role=… stage=… profile=… params=…`, each part present
 * only when the event carries it, so unattributed events render exactly as
 * they did before the fields existed.
 */
function attribution(ev: {
  role?: string;
  stage?: string;
  profile?: string;
  paramsFingerprint?: string;
  effectiveParams?: { dropped: ReadonlyArray<string> };
}): string {
  const dropped = ev.effectiveParams?.dropped ?? [];
  return `${ev.role !== undefined ? ` role=${ev.role}` : ""}${
    ev.stage !== undefined ? ` stage=${ev.stage}` : ""
  }${ev.profile !== undefined ? ` profile=${ev.profile}` : ""}${
    ev.paramsFingerprint !== undefined ? ` params=${ev.paramsFingerprint}` : ""
  }${dropped.length > 0 ? ` dropped=${dropped.join(",")}` : ""}`;
}

/** 0.6.0 (design §7.7) — ` model=… profile=…` for the sub-agent and crew-role lifecycle lines. */
function modelSuffix(ev: { model?: string; profile?: string }): string {
  return `${ev.model !== undefined ? ` model=${ev.model}` : ""}${
    ev.profile !== undefined ? ` profile=${ev.profile}` : ""
  }`;
}

export function formatLine(ev: TraceEvent): string {
  const time = ev.timestamp;
  const kind = `[${ev.kind}]`.padEnd(KIND_WIDTH);
  const head = `${time} ${kind}`;
  return `${head} ${formatBody(ev)}`;
}

function formatBody(ev: TraceEvent): string {
  switch (ev.kind) {
    case "turn_start":
      return `turn=${ev.turn} messages=${ev.messageCount}`;
    case "turn_end":
      return `turn=${ev.turn} duration=${ev.durationMs.toFixed(0)}ms${
        ev.stopReason ? ` stop=${ev.stopReason}` : ""
      }`;
    case "model_request":
      return `model=${ev.model}${ev.specModel !== undefined ? ` spec=${ev.specModel}` : ""} messages=${ev.messageCount} tools=${ev.toolCount}${
        ev.streaming ? " streaming" : ""
      }${attribution(ev)}`;
    case "model_response": {
      const usage = `in=${ev.usage.input} out=${ev.usage.output}`;
      return `model=${ev.model}${ev.specModel !== undefined ? ` spec=${ev.specModel}` : ""} stop=${ev.stopReason} ${usage} duration=${ev.durationMs.toFixed(0)}ms${attribution(ev)}`;
    }
    case "model_stream_token":
      return `chunk=${ev.chunkIndex} chars=${ev.deltaChars}`;
    case "tool_call_start":
      return `tool=${ev.toolName} id=${ev.toolUseId} input=${ev.inputBytes}B`;
    case "tool_call_end":
      return `tool=${ev.toolName} id=${ev.toolUseId} ${ev.isError ? "ERROR " : ""}output=${ev.outputBytes}B duration=${ev.durationMs.toFixed(0)}ms`;
    case "tool_stream_chunk":
      return `tool=${ev.toolName} id=${ev.toolUseId} ${ev.stream}=${ev.bytes}B`;
    case "mcp_call_start":
      return `server=${ev.server} tool=${ev.toolName}`;
    case "mcp_call_end":
      return `server=${ev.server} tool=${ev.toolName} ${ev.isError ? "ERROR " : ""}duration=${ev.durationMs.toFixed(0)}ms`;
    case "hook_fired":
      return `event=${ev.event}${ev.matcher ? ` matcher=${ev.matcher}` : ""} allowed=${ev.allowed} duration=${ev.durationMs.toFixed(0)}ms${
        ev.reason ? ` reason=${ev.reason}` : ""
      }`;
    case "compaction_fired":
      return `kind=${ev.subKind} phase=${ev.phase} before=${ev.before} after=${ev.after}`;
    case "curate":
      return `before=${ev.before} after=${ev.after} dropped=${ev.dropped} bytesSaved=${ev.bytesSaved} ${
        ev.embedded ? "embedded" : "bm25"
      }`;
    case "people_context":
      return `slot=${ev.slot} grant=${ev.grant} rev=${ev.rev} items=${ev.items} withheld=${ev.withheld}`;
    case "cache_rotation":
      return `rotatedAt=${new Date(ev.rotatedAt).toISOString()}`;
    case "permission_decision":
      // `askOutcome` and `outcome` are DIFFERENT fields and both belong on
      // the line: `askOutcome` is the resolution of a `decision: "ask"`
      // (runtime-core publishes the ask twice — once before the prompt, once
      // after it resolves), while `outcome` is the injection/egress
      // classifier verdict. Rendering only `outcome` made the two ask
      // publishes byte-identical, so CREWHAUS_TRACE=pretty never showed
      // whether an ask was approved or denied.
      return `tool=${ev.toolName} decision=${ev.decision} mode=${ev.mode}${
        ev.askOutcome ? ` askOutcome=${ev.askOutcome}` : ""
      }${ev.outcome ? ` outcome=${ev.outcome}` : ""}${ev.reason ? ` reason=${ev.reason}` : ""}`;
    case "error_recovered":
      return `action=${ev.action} error=${ev.errorName} depth=${ev.depth}`;
    case "run_failed":
      // v0.3.0 Goal 6 — the terminal failure is the one event worth more
      // than a single line: render the same canonical block every other
      // surface (die(), the bundle catch-wrappers) prints, so the trace
      // feed and the process stderr tell an identical story. The event's
      // `message` is "<title>: <detail>" — it rides in the report's title
      // slot with an empty detail, which formatRunFailure omits.
      return formatRunFailure({
        class: ev.class,
        title: ev.message,
        detail: "",
        ...(ev.remediation !== undefined ? { remediation: ev.remediation } : {}),
        exitCode: ev.exitCode,
      });
    case "sub_agent_start":
      return `name=${ev.name} childRun=${ev.childRunId} tools=${ev.toolCount} prompt=${ev.promptBytes}B${modelSuffix(ev)}`;
    case "sub_agent_end":
      return `name=${ev.name} childRun=${ev.childRunId} ${ev.isError ? "ERROR " : ""}toolCalls=${ev.toolCallCount} finalMsg=${ev.finalMessageBytes}B duration=${ev.durationMs.toFixed(0)}ms${modelSuffix(ev)}`;
    case "role_start":
      return `role=${ev.role} activation=${ev.activation}${modelSuffix(ev)}`;
    case "role_end":
      return `role=${ev.role} activation=${ev.activation} finalMsg=${ev.finalMessageBytes}B duration=${ev.durationMs.toFixed(0)}ms${modelSuffix(ev)}`;
    case "handoff":
      return `from=${ev.from} to=${ev.to} depth=${ev.depth}${
        ev.reason ? ` reason=${ev.reason}` : ""
      }`;
    case "a2a_message":
      return `from=${ev.from} to=${ev.to} kind=${ev.messageKind} payload=${ev.payloadBytes}B`;
    case "crew_done":
      return `finalRole=${ev.finalRole} activations=${ev.totalActivations} duration=${ev.durationMs.toFixed(0)}ms`;
    case "cost_accrual": {
      const t = ev.tenantId !== undefined ? ` tenant=${ev.tenantId}` : "";
      return `provider=${ev.provider} model=${ev.modelId}${t} in=${ev.inputTokens} out=${ev.outputTokens} cached=${ev.cachedReadTokens} micros=${ev.costUsdMicros}${attribution(ev)}`;
    }
    case "circuit_state_changed":
      return `adapter=${ev.adapter} ${ev.fromState}→${ev.toState}${
        ev.reason ? ` reason=${ev.reason}` : ""
      }`;
    case "model_failover":
      return `from=${ev.from} to=${ev.to} reason=${ev.reason}`;
    case "model_tier_route":
      return `tier=${ev.tier} model=${ev.model}${ev.escalated ? " escalated" : ""} reason=${ev.reason}`;
    case "model_route":
      // 0.6.0 (design §8.1) — the additive routing attribution renders as
      // optional suffixes AFTER the 0.5.x fields, so an unenriched decision
      // prints exactly as before.
      return `routeKey=${ev.routeKey} model=${ev.model} policy=${ev.policy}${ev.explored ? " explored" : ""}${
        ev.specModel !== undefined ? ` spec=${ev.specModel}` : ""
      }${ev.profile !== undefined ? ` profile=${ev.profile}` : ""}${
        ev.stage !== undefined ? ` stage=${ev.stage}` : ""
      }${ev.strategy !== undefined ? ` strategy=${ev.strategy}` : ""}${
        ev.scope !== undefined ? ` scope=${ev.scope}` : ""
      }${ev.ruleId !== undefined ? ` rule=${ev.ruleId}` : ""}${
        ev.hint !== undefined ? ` hint=${ev.hint.source}` : ""
      }${ev.eligible !== undefined ? ` eligible=${ev.eligible.join(",")}` : ""}${
        ev.classifierVerdict !== undefined ? ` label=${ev.classifierVerdict.label}` : ""
      } reason=${ev.reason}`;
    case "model_stage":
      return `stage=${ev.stage} strategy=${ev.strategy} role=${ev.role} model=${ev.model}${
        ev.profile !== undefined ? ` profile=${ev.profile}` : ""
      } outcome=${ev.outcome}${ev.cause !== undefined ? ` cause=${ev.cause}` : ""}${
        ev.costUsdMicros !== undefined ? ` micros=${ev.costUsdMicros}` : ""
      }`;
    case "model_directive":
      return `source=${ev.source} requested=${ev.requested}${
        ev.resolved !== undefined ? ` resolved=${ev.resolved}` : ""
      } accepted=${ev.accepted}${ev.reason !== undefined ? ` reason=${ev.reason}` : ""}`;
    case "janitor_action":
      return `step=${ev.step} status=${ev.status}${ev.count !== undefined ? ` count=${ev.count}` : ""}${
        ev.detail ? ` detail=${ev.detail}` : ""
      }`;
    case "response_rated": {
      const rating = typeof ev.rating === "number" ? ev.rating.toFixed(2) : ev.rating;
      return `rating=${rating}${ev.source ? ` source=${ev.source}` : ""}${
        ev.targetSpanId ? ` span=${ev.targetSpanId}` : ""
      }${ev.comment ? ` comment=${ev.comment}` : ""}`;
    }
    case "approval_requested":
      return `tool=${ev.toolName} approval=${ev.approvalId} surface=${ev.surface}`;
    case "approval_resolved":
      return `approval=${ev.approvalId} decision=${ev.decision} by=${ev.by}`;
    case "test_verdict":
      return `test=${ev.testId} verdict=${ev.verdict} duration=${ev.durationMs.toFixed(0)}ms${
        ev.reason ? ` reason=${ev.reason}` : ""
      }`;
    case "program_output":
      return `program=${ev.programId} exit=${ev.exitCode} stdout=${ev.stdoutBytes}B stderr=${ev.stderrBytes}B duration=${ev.durationMs.toFixed(0)}ms`;
    case "coverage_report":
      return `program=${ev.programId} lines=${ev.linesCovered}/${ev.linesTotal} branches=${ev.branchesCovered}/${ev.branchesTotal}`;
    case "sanitizer_report":
      return `program=${ev.programId} sanitizer=${ev.sanitizer} ${ev.isError ? "ERROR " : ""}${ev.summary}`;
    case "alert_raised":
      return `metric=${ev.metric} observed=${ev.observed} threshold=${ev.threshold} baseline=${ev.baselineSessions}sess — ${ev.detail}`;
    case "eval_graded":
      return `grader=${ev.graderType} score=${ev.score.toFixed(2)} threshold=${ev.threshold.toFixed(2)} verdict=${ev.verdict} retry=${ev.retryIndex}${
        ev.model !== undefined ? ` model=${ev.model}` : ""
      }${ev.profile !== undefined ? ` profile=${ev.profile}` : ""}${
        ev.judgeModel !== undefined ? ` judge=${ev.judgeModel}` : ""
      }${ev.judgeCostUsdMicros !== undefined ? ` judgeMicros=${ev.judgeCostUsdMicros}` : ""}${
        ev.escalatedTo !== undefined ? ` escalatedTo=${ev.escalatedTo}` : ""
      }`;
    case "eval_unmeasured":
      return `gate=${ev.gate} grader=${ev.graderType} reason=${ev.reason} error=${ev.errorName}${
        ev.judgeModel !== undefined ? ` judge=${ev.judgeModel}` : ""
      }${ev.stage !== undefined ? ` stage=${ev.stage}` : ""}`;
    case "judge_verdict":
      return `at=${ev.stepOrNode} verdict=${ev.verdict} score=${ev.score.toFixed(2)}${
        ev.judgeModel !== undefined ? ` judge=${ev.judgeModel}` : ""
      }${ev.panel !== undefined ? ` panel=${ev.panel.join(",")}` : ""}${
        ev.costUsdMicros !== undefined ? ` micros=${ev.costUsdMicros}` : ""
      }${ev.rationale ? ` rationale=${ev.rationale}` : ""}`;
    case "provability_graded":
      return `level=${ev.level} verdict=${ev.verdict} score=${ev.score.toFixed(2)} achieved=${ev.achieved} claims=${ev.met}/${ev.claims - ev.assumptions} assumptions=${ev.assumptions} retry=${ev.retryIndex}${
        ev.judgeModel !== undefined ? ` judge=${ev.judgeModel}` : ""
      }${ev.escalatedTo !== undefined ? ` escalatedTo=${ev.escalatedTo}` : ""}`;
    case "proof_checked":
      return `checker=${ev.checker} ok=${ev.ok} artifact=${ev.artifactId} duration=${ev.durationMs.toFixed(0)}ms${
        ev.axioms.length > 0 ? ` axioms=${ev.axioms.join(",")}` : ""
      }`;
    case "context_assembled":
      return `blocks=${ev.blocks} recalled=${ev.recalled.included} redacted=${ev.recalled.redacted} warned=${ev.recalled.warned} tools=${ev.tools.advertised}/${ev.tools.inSpec} messages=${ev.messages}`;
    case "budget_unpriced":
      return `provider=${ev.provider} model=${ev.modelId}${ev.role !== undefined ? ` role=${ev.role}` : ""} cost=unknown`;
  }
}
