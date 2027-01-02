/** Every journey. A guard fails if a `*.journey.ts` on disk is not listed here. */
import { a11yFloor } from "./a11y-floor.journey";
import { a11ySelfTest } from "./a11y-self-test.journey";
import { assistantAct } from "./assistant-act.journey";
import { assistant } from "./assistant.journey";
import { axeGate } from "./axe-gate.journey";
import { axeStates } from "./axe-states.journey";
import { benchDryRun } from "./bench-dry-run.journey";
import { budgetRaise } from "./budget-raise.journey";
import { cliBoot } from "./cli-boot.journey";
import { crashAfterPrCreated } from "./crash-after-pr-created.journey";
import { crawl } from "./crawl.journey";
import { creationApproval } from "./creation-approval.journey";
import { creationGates } from "./creation-gates.journey";
import { creationRedteam } from "./creation-redteam.journey";
import { deepLinks } from "./deep-links.journey";
import { draftsByPerson } from "./drafts-by-person.journey";
import { exportJourney } from "./export.journey";
import { firstHarness } from "./first-harness.journey";
import { githubConnect } from "./github-connect.journey";
import { inspectChannelRun } from "./inspect-channel-run.journey";
import { inspectContext } from "./inspect-context.journey";
import { inspectEvalProof } from "./inspect-eval-proof.journey";
import { inspectGaps } from "./inspect-gaps.journey";
import { inspectLarge } from "./inspect-large.journey";
import { inspectReplay } from "./inspect-replay.journey";
import { inspectRoles } from "./inspect-roles.journey";
import { inspectWhy } from "./inspect-why.journey";
import { interruptedCreation } from "./interrupted-creation.journey";
import { interruptedRetry } from "./interrupted-retry.journey";
import { invite } from "./invite.journey";
import type { Journey } from "./journey";
import { keyboardTour } from "./keyboard-tour.journey";
import { knowledgeClear } from "./knowledge-clear.journey";
import { knowledgeCorrect } from "./knowledge-correct.journey";
import { knowledgeErase } from "./knowledge-erase.journey";
import { knowledgeSearchRoles } from "./knowledge-search-roles.journey";
import { knowledgeThredz } from "./knowledge-thredz.journey";
import { knowledgeWiki } from "./knowledge-wiki.journey";
import { legacyRedirects } from "./legacy-redirects.journey";
import { liveFeed } from "./live-feed.journey";
import { navigation } from "./navigation.journey";
import { operatorControls } from "./operator-controls.journey";
import { pluginGrant } from "./plugin-grant.journey";
import { pluginPane } from "./plugin-pane.journey";
import { qualityFindProblem } from "./quality-find-problem.journey";
import { qualityObserveEnforce } from "./quality-observe-enforce.journey";
import { qualityProofEvidence } from "./quality-proof-evidence.journey";
import { qualityStale } from "./quality-stale.journey";
import { researchAssistant } from "./research-assistant.journey";
import { roles } from "./roles.journey";
import { runThenConsole } from "./run-then-console.journey";
import { sessionSelfTest } from "./session-self-test.journey";
import { signIn } from "./sign-in.journey";
import { specConflict } from "./spec-conflict.journey";
import { specForm } from "./spec-form.journey";
import { specReadOnly } from "./spec-read-only.journey";
import { stewardDeliversPr } from "./steward-delivers-pr.journey";
import { stewardSourcesAndReports } from "./steward-sources-and-reports.journey";
import { thredzProxy } from "./thredz-proxy.journey";
import { untrustedMarkup } from "./untrusted-markup.journey";
import { whereItRuns } from "./where-it-runs.journey";

export const JOURNEYS: readonly Journey[] = [
  sessionSelfTest,
  signIn,
  pluginPane,
  pluginGrant,
  crawl,
  legacyRedirects,
  navigation,
  untrustedMarkup,
  thredzProxy,
  benchDryRun,
  a11ySelfTest,
  a11yFloor,
  axeGate,
  axeStates,
  keyboardTour,
  specConflict,
  specReadOnly,
  specForm,
  cliBoot,
  runThenConsole,
  deepLinks,
  liveFeed,
  exportJourney,
  stewardDeliversPr,
  crashAfterPrCreated,
  operatorControls,
  invite,
  roles,
  budgetRaise,
  inspectWhy,
  inspectContext,
  inspectGaps,
  inspectReplay,
  inspectRoles,
  inspectChannelRun,
  inspectLarge,
  inspectEvalProof,
  interruptedRetry,
  whereItRuns,
  qualityFindProblem,
  qualityObserveEnforce,
  qualityProofEvidence,
  qualityStale,
  firstHarness,
  researchAssistant,
  creationGates,
  interruptedCreation,
  creationRedteam,
  creationApproval,
  stewardSourcesAndReports,
  knowledgeCorrect,
  knowledgeWiki,
  knowledgeClear,
  knowledgeThredz,
  knowledgeSearchRoles,
  knowledgeErase,
  draftsByPerson,
  assistant,
  assistantAct,
  githubConnect,
];
