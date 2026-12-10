import { randomUUID } from 'node:crypto';
import type { Communication } from './communication.ts';
import type { InternalLabel, Limits, Validation, WorkCommand } from './config.ts';
import type { PullRequestInfo } from './ports/code-host.ts';
import type { StageSettings } from './stages/definition.ts';
import type { InputStage, PreparedInput, StageReports } from './stages/index.ts';
import type { ContextGaps } from './stages/plan/context.ts';
import type { PlanLinks } from './stages/plan/links.ts';
import type { Criterion } from './stages/qa/criteria.ts';
import type { IssueBox, IssueChecklist } from './stages/wrapup/checklist.ts';
import type { PrFormatInUse } from './stages/wrapup/pr-format.ts';
import type { TitleTemplate } from './stages/wrapup/title.ts';
import type { ValidationCheck, ValidationReport } from './validation/report.ts';

export type TicketId = string & { readonly __brand: 'TicketId' };
export type ExecutionId = string & { readonly __brand: 'ExecutionId' };
export type SessionId = string & { readonly __brand: 'SessionId' };
export type RunId = string & { readonly __brand: 'RunId' };
export type ActionId = string & { readonly __brand: 'ActionId' };
export type AttentionId = string & { readonly __brand: 'AttentionId' };
export type ReplyId = string & { readonly __brand: 'ReplyId' };
export type TaskId = string & { readonly __brand: 'TaskId' };

function brand<B extends string>(value: string): string & { readonly __brand: B } {
  return value as string & { readonly __brand: B };
}

function nonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} is empty`);
  }
  return trimmed;
}

export function ticketId(value: string): TicketId {
  return brand(nonEmpty(value, 'ticket id'));
}

export function executionId(value: string): ExecutionId {
  return brand(nonEmpty(value, 'execution id'));
}

export function sessionId(value: string): SessionId {
  return brand(nonEmpty(value, 'session id'));
}

export function runId(value: string): RunId {
  return brand(nonEmpty(value, 'run id'));
}

export function actionId(value: string): ActionId {
  return brand(nonEmpty(value, 'action id'));
}

export function attentionId(value: string): AttentionId {
  return brand(nonEmpty(value, 'attention id'));
}

export function replyId(value: string): ReplyId {
  return brand(nonEmpty(value, 'reply id'));
}

export function taskId(value: string): TaskId {
  return brand(nonEmpty(value, 'task id'));
}

export type IdSource = {
  action: () => ActionId;
  attention: () => AttentionId;
  event: () => string;
  execution: () => ExecutionId;
  reply: () => ReplyId;
  run: () => RunId;
  session: () => SessionId;
};

export function randomIds(): IdSource {
  return {
    action: () => actionId(randomUUID()),
    attention: () => attentionId(randomUUID()),
    event: () => randomUUID(),
    execution: () => executionId(randomUUID()),
    reply: () => replyId(randomUUID()),
    run: () => runId(randomUUID()),
    session: () => sessionId(randomUUID()),
  };
}

export function sequentialIds(prefix: string): IdSource {
  const counters = new Map<string, number>();
  const next = (label: string): string => {
    const value = (counters.get(label) ?? 0) + 1;
    counters.set(label, value);
    return `${prefix}-${label}-${value}`;
  };
  return {
    action: () => actionId(next('action')),
    attention: () => attentionId(next('attention')),
    event: () => next('event'),
    execution: () => executionId(next('execution')),
    reply: () => replyId(next('reply')),
    run: () => runId(next('run')),
    session: () => sessionId(next('session')),
  };
}

// A validator's report on a run, typed by the stage whose validator wrote it.
export type ValidationFinished = {
  [S in StageName]: {
    actionId: ActionId;
    kind: 'validation_finished';
    report: StageReports[S];
    runId: RunId;
    stage: S;
  };
}[StageName];

// One check of a passed validation, as a later stage reads it back.
export type PassedCheck = {
  command: string | null;
  evidencePath: string | null;
  kind: string;
  name: string;
  status: string;
  taskId: TaskId | null;
};

// A prepared input, typed by the stage that asked for it.
export type InputReady = {
  [S in InputStage]: { actionId: ActionId; input: PreparedInput[S]; kind: 'input_ready'; stage: S };
}[InputStage];

export type Stage = StageName | 'done';
// A stage an agent runs; `done` is only an execution's position after the last one.
export type StageName = 'plan' | 'work' | 'qa' | 'review' | 'wrapup';
export type ExecutionStatus =
  | 'queued'
  | 'active'
  | 'waiting_for_user'
  | 'paused'
  | 'resuming'
  | 'resume_failed'
  | 'failed'
  | 'ready_for_handoff'
  | 'complete'
  | 'cancelled';
export type TaskStatus = 'pending' | 'active' | 'done' | 'blocked' | 'cancelled';
export type SessionStatus = 'prepared' | 'open' | 'completed' | 'abandoned';
export type RunStatus = 'prepared' | 'starting' | 'running' | 'terminal';
export const RUN_PURPOSES = [
  'initial',
  'validation_correction',
  'human_reply',
  // Work fixing what a later stage found; `origin` names that stage.
  'return_to_work',
  // A later stage running again on a task whose work was returned.
  'reentry',
  'manual_continue',
  'infrastructure_retry',
] as const;
export type RunPurpose = (typeof RUN_PURPOSES)[number];
export type TerminalKind =
  | 'subagent_done'
  | 'caller_ping'
  | 'launch_failed'
  | 'crashed'
  | 'completed_user_exit'
  | 'pane_killed'
  | 'gap_exit'
  | 'cancelled';
export type ActionStatus = 'pending' | 'leased' | 'succeeded' | 'failed' | 'cancelled';
export type AttentionKind = 'agent_question' | 'policy_limit' | 'manual_approval';
export type AttentionStatus = 'open' | 'answered' | 'resuming' | 'resolved' | 'cancelled';
export type WorktreeStatus = 'preparing' | 'ready' | 'removed' | 'failed';

// Why a stage's input is being prepared: the run it is for.
// The owner let a task paused at the review round limit go back to work for
// one more round, with an optional note for the worker. It neither raises the
// limit nor approves anything: the next review judges the work as usual.
export type ExtraRound = { note: string | null };

export type InputPurpose = 'initial' | 'validation_correction' | 'human_reply' | 'return_to_work';
export type ReviewVerdict = 'approve' | 'changes_requested' | 'blocked';
export type ReviewSeverity = 'critical' | 'major' | 'minor';

export type Policy = {
  // `codeHost` as `owner/repo`: a GitHub issue there is `#42` in a title.
  codeHostRepo: string | null;
  codeRoot: string;
  // `communication`: how much the ticket writes outside, and in whose voice.
  communication: Communication;
  labels: { map: Record<string, InternalLabel> };
  limits: Limits;
  models: { plan: string; review: string; work: string };
  // `codeHost.pullRequests`: wrap-up may push the branch and open a pull request.
  pullRequests: boolean;
  // `codeHost.pullRequestTitle`; null titles the pull request the default way.
  pullRequestTitle: TitleTemplate | null;
  // Optional stages' settings, by stage name; a stage absent here is off.
  stages: Record<string, StageSettings>;
  validation: Validation;
  // Commands run once in each new worktree; `worktree.setup` in FACTORY.json.
  worktreeSetup: Array<WorkCommand>;
};

export type UsageTotals = {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number | null;
  contextWindow: number | null;
  costUsdMicros: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type TerminalOutcome =
  | { kind: 'subagent_done'; output: string; usage: UsageTotals }
  | { kind: 'caller_ping'; question: string; usage: UsageTotals }
  | { kind: 'launch_failed'; message: string }
  | { kind: 'crashed'; message: string }
  | { kind: 'completed_user_exit'; message: string }
  | { kind: 'pane_killed'; message: string }
  | { kind: 'gap_exit'; message: string }
  | { kind: 'cancelled'; message: string };

export type StartEvent = {
  factoryVersion?: string;
  // 1 for a first start; a rerun passes N+1.
  generation?: number;
  kind: 'start';
  policy: Policy;
  ticket: ResolvedTicket;
};

export type ResolvedTicket = {
  body: string;
  commandRef: string;
  contentHash: string;
  displayRef: string;
  factoryDir: string;
  fetchedAt: string;
  id: TicketId;
  labels: Array<string>;
  // The tracker's author and times for the issue; null for a written brief.
  sourceAuthor: string | null;
  sourceCreatedAt: string | null;
  // `file`, `text`, or the tracker's kind, such as `github`.
  sourceKind: string;
  sourceRef: string;
  sourceUpdatedAt: string | null;
  // The issue's web page; null for a written brief.
  sourceUrl: string | null;
  title: string;
};

export type PlannedTask = {
  blockedBy: Array<TaskId>;
  ordinal: number;
  // Optional per-task stages the task file turns off, such as `qa: none`.
  skips: Array<StageName>;
  specHash: string;
  taskFile: string;
  taskId: TaskId;
  title: string;
};

export type PlanValidationReport = ValidationReport<{
  planPath: string;
  tasks: Array<PlannedTask>;
}>;

// The diff is the worktree after the validation commands ran.
// A passed work run leaves its diff and the task's acceptance criteria for review.
export type WorkValidationReport = ValidationReport<{ criteria: Array<Criterion>; diff: string }>;

export type ReviewFinding = {
  blocking: boolean;
  evidence: string;
  finding: string;
  id: string;
  location: string | null;
  number: number;
  severity: ReviewSeverity;
  suggestion: string | null;
  title: string;
};

// A reviewer's line on one acceptance criterion (`AC<n>`: verified or
// not_verified), one earlier blocking finding (`R<round>-<n>`: fixed or
// still_open), or one project rule file the diff changes (its path: in_scope
// or out_of_scope), with the locations or reason behind it.
export type VerificationStatus =
  | 'verified'
  | 'not_verified'
  | 'fixed'
  | 'still_open'
  | 'in_scope'
  | 'out_of_scope';

export type ReviewVerification = { evidence: string; id: string; status: VerificationStatus };

export type ReviewResult = {
  findings: Array<ReviewFinding>;
  round: number;
  summary: string;
  verdict: ReviewVerdict;
  verification: Array<ReviewVerification>;
};

// `malformed` resumes the reviewer, `stale` re-validates the worker's diff,
// and `unsafe` pauses: the reviewer was not isolated from the worker.
// A passed review carries the diff hash of each rule file the reviewed diff
// changes, which an approval records.
export type ReviewValidationReport = ValidationReport<
  { rules: Record<string, string> },
  { reason: 'malformed' | 'stale' | 'unsafe' }
>;

// The all-stage usage table, including the finished wrap-up run.
// A passing wrap-up carries the pull request it checked, which the controller
// records as the ticket's pull request.
export type WrapupValidationDetail = {
  // The issue's boxes wrap-up met or left open, and its decisions.
  checklist: IssueChecklist;
  // The worktree's HEAD as validation found it: where the ticket is handed
  // off when the pull request gives no head of its own.
  head: string;
  // The format the pull request's body follows: the project's own (`agents`
  // or `github`), or the factory's `default`, and the file it came from.
  prFormat: PrFormatInUse;
  pullRequest: PullRequestInfo | null;
  // The paths a feedback round's commits changed; empty for the first wrap-up.
  roundFiles: Array<string>;
  // The project rule files the ticket changes, from its worktree's changes.
  rules: Array<string>;
  usage: string;
};

export type WrapupValidationReport = ValidationReport<
  WrapupValidationDetail,
  WrapupValidationDetail
>;

// What wrap-up validation compares against: taken when the first wrap-up
// input is prepared, before the agent runs.
export type WrapupBaseline = {
  baseHead: string | null;
  // The issue's open checklist items when wrap-up first prepared its input;
  // its prompt, corrections, and validation all use these.
  boxes: Array<IssueBox>;
  branch: string;
  // The commit the pass compares the worktree against: the merge-base of
  // HEAD with the target when the pass started, which follows a rebase onto
  // a newer target. Null in a baseline stored before it was kept, which
  // compares against where the ticket branched.
  compareBase: string | null;
  factory: Record<string, string>;
  head: string;
  remotes: Record<string, string>;
  worktree: Record<string, string>;
};

export type ReconcileObservation =
  | {
      kind: 'still_running';
      paneId: string;
      piSessionId: string | null;
      sessionFile: string | null;
    }
  | { kind: 'missing' }
  | { kind: 'terminal'; terminal: TerminalOutcome };

export type ControllerEvent =
  | StartEvent
  // A new generation of a finished ticket: the current one is retired, then
  // `start` creates generation N+1.
  | { kind: 'rerun'; previous: ExecutionId; start: StartEvent }
  | { kind: 'runtime_terminal'; runId: RunId; terminal: TerminalOutcome }
  | ValidationFinished
  | InputReady
  | { actionId: ActionId; kind: 'input_failed'; message: string }
  | { idempotencyKey: string; kind: 'complete'; ticketId: TicketId }
  // A person asked for a feedback round on the open pull request: task
  // `F<round>`, with the round's items, starts from `startHead`.
  | {
      feedback: FeedbackRound;
      idempotencyKey: string;
      kind: 'feedback';
      round: number;
      startHead: string;
      taskFile: string;
      ticketId: TicketId;
      title: string;
    }
  // A person cancelled the ticket for good. `by` names them for the tracker.
  | {
      by: string | null;
      idempotencyKey: string;
      kind: 'cancel';
      reason: string | null;
      ticketId: TicketId;
    }
  // A person stopped a running agent; the ticket pauses.
  | { idempotencyKey: string; kind: 'stop'; runId: RunId }
  // The code host closed the ticket's pull request without merging it.
  | { idempotencyKey: string; kind: 'pull_request_closed'; ticketId: TicketId; url: string }
  | {
      actionId: ActionId;
      baseBranch: string;
      baseSha: string;
      branch: string;
      // What the factory root's CONTEXT.md lacks; the plan launched here fills it in.
      context: ContextGaps;
      kind: 'worktree_ready';
      // The ticket's linked issues, for the plan launched here.
      links: PlanLinks;
      worktreePath: string;
    }
  | { actionId: ActionId; kind: 'worktree_failed'; message: string }
  | {
      actionId: ActionId;
      kind: 'run_started';
      paneId: string;
      paneName: string;
      piSessionId: string;
      runId: RunId;
      sessionFile: string;
    }
  | {
      actionId: ActionId;
      // `project_rules`: the stage's project rules could not be read, which a
      // retry of the same launch would not change, so the ticket pauses.
      code?: 'project_rules';
      kind: 'launch_failed';
      message: string;
      runId: RunId;
    }
  | {
      actor?: Actor;
      answer: string;
      idempotencyKey: string;
      kind: 'reply';
      ticketId: TicketId;
    }
  | { idempotencyKey: string; kind: 'retry'; ticketId: TicketId }
  // The owner sent a task paused at the review round limit back to work for
  // one more round (`/factory return`): the review run that paused it, as the
  // command read it (null when it found no such pause), and the owner's note
  // for the worker, if any.
  | {
      actor?: Actor;
      idempotencyKey: string;
      kind: 'return_to_work';
      note: string | null;
      runId: RunId | null;
      ticketId: TicketId;
    }
  // A person rebased the ticket's branch and carries the paused wrap-up pass
  // over to it (`/factory retry --rebased`): the run's new baseline, and the
  // one it replaces, kept here for the record.
  | {
      actor?: Actor;
      baseline: string;
      carried: CarriedRecord;
      idempotencyKey: string;
      kind: 'retry_rebased';
      previousBaseline: string;
      runId: RunId;
      ticketId: TicketId;
    }
  // A work run's requested validation finished: kept on the run for its
  // submission, if the run still runs.
  | { evidence: RequestedValidation; kind: 'work_validation_requested'; runId: RunId }
  | { kind: 'reconciled'; observation: ReconcileObservation; runId: RunId };

// A validation a work run asked the controller for while it iterated: the
// commands' checks, and the fingerprint of what they depended on, before and
// after them. It is reusable only when nothing changed while they ran.
export type RequestedValidation = {
  checks: Array<ValidationCheck>;
  fingerprint: string;
  finishedAt: string;
  passed: boolean;
  reusable: boolean;
  startedAt: string;
};

// What carrying a wrap-up pass over to a rebased branch changed.
export type CarriedRecord = {
  compareBase: string;
  // How many of the pass's paths were the target's own, and how many stay.
  dropped: number;
  head: string;
  kept: number;
  previousCompareBase: string | null;
  previousHead: string;
  // The feedback round's start, before and after; null before a round.
  previousRoundStart: string | null;
  roundStart: string | null;
};

export type ControllerResponse =
  | {
      displayRef: string;
      kind: 'status';
      message: string;
      // The command the user is expected to run next, if any.
      next: string | null;
      progress: string | null;
      question: string | null;
      retryHint: string | null;
      stage: Stage;
      status: ExecutionStatus;
      // The current task, as `03/06 Title` plus its step (`review r1`).
      task: string | null;
    }
  | { kind: 'rejected'; message: string };

export type TicketRecord = {
  body: string;
  commandRef: string;
  displayRef: string;
  id: TicketId;
  labels: Array<string>;
  sourceHash: string;
  sourceKind: string;
  sourceRef: string;
  title: string;
};

// What `/factory retry` redoes for a paused or failed execution. An
// execution with no retry target cannot be retried.
export type Retry =
  // The failed input preparation, with the same stage, task, and purpose.
  | { kind: 'input' }
  // The latest validation of `stage` for the task, then the stages after it.
  | { kind: 'revalidate'; stage: StageName; taskId: TaskId }
  // The latest finished run's validation.
  | { kind: 'validate' }
  // The failed worktree preparation.
  | { kind: 'worktree' }
  // A new launch of the latest run's session.
  | { kind: 'relaunch' }
  // A new resume carrying the stored reply.
  | { kind: 'resume_reply' };

export type ExecutionRecord = {
  factoryDir: string;
  // The factory package version and commit that ran it, for stats.
  factoryVersion: string | null;
  generation: number;
  id: ExecutionId;
  inputFetchedAt: string;
  inputHash: string;
  inputJson: string;
  message: string | null;
  planPath: string | null;
  policy: Policy;
  retry: Retry | null;
  // The commit the current feedback round started from, which its work
  // leaves uncommitted on top of; null before the first round.
  roundBaseSha: string | null;
  stage: Stage;
  status: ExecutionStatus;
  statusReason: string | null;
  statusReasonCode: string | null;
  ticketId: TicketId;
  version: number;
  worktreeBaseBranch: string | null;
  worktreeBaseSha: string | null;
  worktreeBranch: string | null;
  worktreePath: string | null;
  worktreeStatus: WorktreeStatus | null;
};

// What one per-task stage last concluded about a task, for display and for
// later stages: the round it reached, a short label, and counts behind it.
export type TaskSummary = {
  counts: Record<string, number>;
  label: string;
  round: number;
  // An approving review's rule files, each with its diff hash: the rule
  // changes later tasks' reviews take as accepted while they stay unchanged.
  rules?: Record<string, string>;
};

// One item of a feedback round, as the factory shows it: the full text stays
// in the round's task file, and `url` points at it on the code host.
export type FeedbackRoundItem = {
  author: string;
  // `F1`..`Fn`.
  id: string;
  kind: 'comment' | 'note' | 'review' | 'thread';
  // `path:line` for a review thread; null otherwise.
  location: string | null;
  // How the operator names the comment: `r<id>` for a review thread, `p<id>`
  // for a review, `c<id>` for a conversation comment; null for the note.
  ref: string | null;
  // The first line of the comment, at most 160 characters.
  summary: string;
  url: string | null;
};

// What a feedback round took from the pull request, and what it left out.
export type FeedbackRound = {
  // GitHub ids of the comments the operator dismissed with this round: no
  // later round offers them again.
  dismissed: Array<string>;
  items: Array<FeedbackRoundItem>;
  pullRequestUrl: string;
  round: number;
  skipped: Array<{ author: string; kind: 'comment' | 'review' | 'thread'; url: string | null }>;
  // GitHub ids of the comments this round took, its items' and the skipped
  // ones: a later round offers only comments it has not seen.
  taken: Array<string>;
};

export type TaskRecord = {
  blockedBy: Array<TaskId>;
  // A feedback round's items; null for a planned task.
  feedback: FeedbackRound | null;
  ordinal: number;
  specHash: string | null;
  // The per-task stage the task is at; set exactly while active or blocked.
  stage: StageName | null;
  status: TaskStatus;
  summaries: Partial<Record<StageName, TaskSummary>>;
  taskFile: string;
  taskId: TaskId;
  title: string;
};

export type SessionRecord = {
  id: SessionId;
  logicalKey: string;
  model: string;
  piSessionId: string | null;
  sessionFile: string | null;
  stage: StageName;
  status: SessionStatus;
  taskId: TaskId | null;
  thinking: string;
};

export type RunRecord = {
  // Wrap-up runs: the state before wrap-up started (WrapupBaseline JSON).
  baseline: string | null;
  description: string | null;
  diffHash: string | null;
  endedAt: string | null;
  // A wrap-up run that handed the ticket off: the pull request's head then.
  // The next feedback round compares it with the head it starts from, to
  // find a rebase that changed what was handed off.
  handoffHead: string | null;
  id: RunId;
  inputHash: string | null;
  // For a return_to_work run: the per-task stage that sent the task back.
  origin: StageName | null;
  paneId: string | null;
  paneName: string | null;
  parentRunId: RunId | null;
  purpose: RunPurpose;
  // A work run's latest validation it asked the controller for while it
  // iterated: its submission reuses it when nothing it depends on changed.
  requestedValidation: RequestedValidation | null;
  resultContract: string | null;
  resultError: string | null;
  resultHash: string | null;
  resultJson: string | null;
  resultStatus: 'pending' | 'valid' | 'invalid';
  semanticRound: number;
  sequence: number;
  sessionId: SessionId;
  startedAt: string | null;
  status: RunStatus;
  subagentId: string | null;
  terminalKind: TerminalKind | null;
};

export type AttentionRecord = {
  id: AttentionId;
  kind: AttentionKind;
  question: string;
  runId: RunId | null;
  status: AttentionStatus;
};

// The API client that sent a command, and who it said it acted for. The second
// is the client's own claim: shown, never trusted for access.
export type Actor = { client: string; onBehalfOf: string | null };

export type ReplyRecord = {
  actor: Actor | null;
  answer: string;
  answerHash: string;
  id: ReplyId;
  idempotencyKey: string;
  isCurrent: boolean;
  requestId: AttentionId;
  version: number;
};

type ActionBase = {
  attempts: number;
  id: ActionId;
  idempotencyKey: string;
  lastError: string | null;
  maxAttempts: number;
  retryOfActionId: ActionId | null;
  status: ActionStatus;
};

export type ActionRecord =
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      cwd: string;
      kind: 'launch_run';
      mode: 'launch' | 'resume';
      prompt: string;
      runId: RunId;
    })
  | (ActionBase & {
      attentionReplyId: ReplyId;
      attentionRequestId: AttentionId;
      cwd: string;
      kind: 'resume_run';
      prompt: string;
      runId: RunId;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      kind: 'validate_run';
      runId: RunId;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      // For a return to work the owner allowed past the review round limit.
      extraRound: ExtraRound | null;
      // What the run this input is for must fix, when it is a correction.
      failures: Array<string>;
      kind: 'prepare_input';
      // For a return to work: the per-task stage that sent the task back.
      origin: StageName | null;
      purpose: InputPurpose;
      runId: null;
      stage: InputStage;
      // Set exactly when the stage runs per task.
      taskId: TaskId | null;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      // Reopens the finished wrap-up session for the human, without a model turn.
      kind: 'open_pane';
      name: string;
      runId: RunId;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      cwd: string;
      kind: 'open_diff';
      name: string;
      runId: RunId;
    })
  // A write to the ticket's pull request after wrap-up passes: its body, or a
  // comment kept under a key, as the factory assembled them. Best effort, like
  // a tracker update.
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      change: PullRequestChange;
      kind: 'update_pull_request';
      pullRequestUrl: string;
      runId: RunId;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      kind: 'prepare_worktree';
      runId: null;
      slug: string;
    })
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: AttentionId;
      kind: 'notify_attention';
      message: string;
      runId: null;
    })
  // A tracker update: a comment on the ticket's issue and, when mapped, a
  // status label. It is best effort: a failure is a warning, never a pause.
  | (ActionBase & {
      attentionReplyId: null;
      attentionRequestId: null;
      // The issue's checklist items to tick; empty for most updates.
      checklist: Array<{ key: string; text: string }>;
      // Markdown for the comment; null posts none, when the ticket's
      // verbosity leaves it out.
      comment: string | null;
      // A key the comment keeps across executions: a rerun's comment replaces
      // the one of that key. Null posts one comment per update.
      commentKey: string | null;
      // The status to show on the issue; null leaves it, `clear` removes it.
      issueStatus: 'clear' | 'in_progress' | 'in_review' | null;
      kind: 'update_ticket_source';
      runId: null;
      update: 'cancelled' | 'handoff' | 'paused' | 'started';
    });

// What an update_pull_request action writes. A comment's key finds it again,
// so a retry replaces it instead of posting a second one.
export type PullRequestChange =
  | { body: string; kind: 'body' }
  | { key: string; kind: 'comment'; markdown: string };

export type FactorySnapshot = {
  actions: Array<ActionRecord>;
  attention: Array<AttentionRecord>;
  execution: ExecutionRecord;
  replies: Array<ReplyRecord>;
  runs: Array<RunRecord>;
  sessions: Array<SessionRecord>;
  tasks: Array<TaskRecord>;
  ticket: TicketRecord;
};

export type UsageWrite = {
  cumulative: UsageTotals;
  runId: RunId;
  sessionId: SessionId;
};

export type Reduction = {
  armRunId: RunId | null;
  changed: boolean;
  response: ControllerResponse;
  snapshot: FactorySnapshot | null;
  usage: UsageWrite | null;
};

export function zeroUsage(): UsageTotals {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextTokens: null,
    contextWindow: null,
    costUsdMicros: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}
