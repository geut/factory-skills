import type { FactorySnapshot, RunRecord, TaskRecord } from '../../domain.ts';
import { formatFinding, runReview } from './parse.ts';

// A task's review reached `limits.reviewRounds` with blocking findings, and
// the ticket paused. A reply resumes the reviewer, which can only judge
// again; `/factory return` instead sends the open findings back to work for
// one more round. The limit stays as it is, and nothing counts as approved:
// the next review round judges the work as usual, and a finding still open
// pauses the ticket again.

export const REVIEW_ROUND_LIMIT = 'review_round_limit';

export type LimitPause = {
  // The open blocking findings, as review sends them back to work.
  findings: Array<string>;
  // The review run that paused the ticket.
  run: RunRecord;
  task: TaskRecord;
};

// The review round limit pause the ticket is in, or why there is none to
// return. The run and task are the snapshot's own.
export function reviewLimitPause(snapshot: FactorySnapshot): LimitPause | { refusal: string } {
  const { execution, ticket } = snapshot;
  if (execution.status !== 'paused' || execution.statusReasonCode !== REVIEW_ROUND_LIMIT) {
    return {
      refusal: `${ticket.displayRef} is not paused at the review round limit, the only pause /factory return answers.`,
    };
  }
  // A reply took the pause: the reviewer is already resuming.
  const attention = snapshot.attention.find((item) => item.status === 'open') ?? null;
  if (attention === null || attention.runId === null) {
    return { refusal: `A reply is already resuming the reviewer of ${ticket.displayRef}.` };
  }
  const run = snapshot.runs.find((item) => item.id === attention.runId) ?? null;
  const session =
    run === null ? null : (snapshot.sessions.find((item) => item.id === run.sessionId) ?? null);
  const task =
    session === null || session.stage !== 'review'
      ? null
      : (snapshot.tasks.find((item) => item.taskId === session.taskId) ?? null);
  if (run === null || task === null) {
    return { refusal: `The review that paused ${ticket.displayRef} is missing.` };
  }
  const parsed = runReview(run);
  const findings =
    parsed.kind === 'valid'
      ? parsed.result.findings.filter((finding) => finding.blocking).map(formatFinding)
      : [];
  if (findings.length === 0) {
    return {
      refusal: `Review round ${run.semanticRound} of task ${task.taskId} left no blocking findings to return.`,
    };
  }
  return { findings, run, task };
}

// How a review round reads against the limit: `3 of 3`, or `4 (limit 3)`
// once the owner allowed a round past it.
export function roundOfLimit(round: number, limit: number): string {
  return round > limit ? `${round} (limit ${limit})` : `${round} of ${limit}`;
}
