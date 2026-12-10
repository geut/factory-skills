import type {
  FactorySnapshot,
  ReviewVerdict,
  RunRecord,
  Stage,
  StageName,
  TaskRecord,
} from '../domain.ts';
import { stages } from '../stages/index.ts';
import { REVIEW_ROUND_LIMIT } from '../stages/review/extra-round.ts';

// Read-only views of a snapshot for cards, the widget, and the gallery.

export { runOutput } from '../stages/output.ts';

export function runVerdict(run: RunRecord): ReviewVerdict | null {
  if (run.resultStatus !== 'valid' || run.resultJson === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(run.resultJson);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'review' in parsed &&
      typeof parsed.review === 'object' &&
      parsed.review !== null &&
      'verdict' in parsed.review
    ) {
      const verdict = parsed.review.verdict;
      return verdict === 'approve' || verdict === 'changes_requested' || verdict === 'blocked'
        ? verdict
        : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function runTask(snapshot: FactorySnapshot, run: RunRecord): TaskRecord | null {
  const session = snapshot.sessions.find((item) => item.id === run.sessionId) ?? null;
  if (session === null || session.taskId === null) {
    return null;
  }
  return snapshot.tasks.find((task) => task.taskId === session.taskId) ?? null;
}

function pad(value: number, total: number): string {
  return String(value).padStart(Math.max(2, String(total).length), '0');
}

// `03`, padded to the width of the task count.
// `03`, or `F1` for a feedback round, which is not one of the plan's tasks.
export function taskNumber(snapshot: FactorySnapshot, task: TaskRecord): string {
  return task.feedback === null ? pad(task.ordinal, snapshot.tasks.length) : task.taskId;
}

// `03/06 Overview page`, or `F1 Feedback round 1`.
export function taskLabel(snapshot: FactorySnapshot, task: TaskRecord): string {
  if (task.feedback !== null) {
    return `${task.taskId} ${task.title.trim()}`;
  }
  const total = snapshot.tasks.length;
  const title = task.title.trim().length > 0 ? ` ${task.title.trim()}` : '';
  return `${pad(task.ordinal, total)}/${pad(total, total)}${title}`;
}

export function tasksDone(snapshot: FactorySnapshot): number {
  return snapshot.tasks.filter((task) => task.status === 'done').length;
}

// `2/6 done`, or null before the plan registers tasks.
export function progressText(snapshot: FactorySnapshot): string | null {
  const total = snapshot.tasks.length;
  return total === 0 ? null : `${tasksDone(snapshot)}/${total} done`;
}

// One line per task for the plan card: `01 Store the filter · after 02, 03`.
export function planItems(snapshot: FactorySnapshot): Array<string> {
  const total = snapshot.tasks.length;
  return [...snapshot.tasks]
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((task) => {
      const after = task.blockedBy.length === 0 ? '' : ` · after ${task.blockedBy.join(', ')}`;
      return `${pad(task.ordinal, total)} ${task.title.trim()}${after}`;
    });
}

export function readyTasks(snapshot: FactorySnapshot): Array<TaskRecord> {
  const done = new Set(
    snapshot.tasks.filter((task) => task.status === 'done').map((task) => task.taskId),
  );
  return snapshot.tasks
    .filter((task) => task.status === 'pending' && task.blockedBy.every((item) => done.has(item)))
    .sort((left, right) => left.ordinal - right.ordinal);
}

// The task being worked on or reviewed, else the next ready one.
export function currentTask(snapshot: FactorySnapshot): TaskRecord | null {
  const active = snapshot.tasks
    .filter((task) => task.status === 'active' || task.status === 'blocked')
    .sort((left, right) => left.ordinal - right.ordinal);
  return active[0] ?? readyTasks(snapshot)[0] ?? null;
}

// The command the user is expected to run, if the ticket is waiting on them.
export function nextAction(snapshot: FactorySnapshot): string | null {
  const ref = snapshot.ticket.commandRef;
  const execution = snapshot.execution;
  if (execution.status === 'waiting_for_user') {
    return `/factory reply ${ref} "answer"`;
  }
  if (execution.status === 'ready_for_handoff') {
    return `/factory complete ${ref}`;
  }
  if (execution.status === 'resume_failed') {
    return `/factory retry ${ref}`;
  }
  if (execution.status === 'failed') {
    return execution.retry !== null ? `/factory retry ${ref}` : null;
  }
  if (execution.status !== 'paused') {
    return null;
  }
  if (execution.retry !== null) {
    return `/factory retry ${ref}`;
  }
  if (execution.statusReasonCode === 'review_isolation') {
    return 'Fix models.review in FACTORY.json, then start the ticket again';
  }
  // Only a notice that names the run that paused can take a reply.
  const asked = snapshot.attention.some((item) => item.status === 'open' && item.runId !== null);
  if (!asked) {
    return null;
  }
  // At the review round limit, the findings can also go back to work.
  return execution.statusReasonCode === REVIEW_ROUND_LIMIT
    ? `/factory reply ${ref} "answer" or /factory return ${ref} ["note"]`
    : `/factory reply ${ref} "answer"`;
}

export function needsUser(snapshot: FactorySnapshot): boolean {
  const status = snapshot.execution.status;
  return (
    status === 'waiting_for_user' ||
    status === 'ready_for_handoff' ||
    status === 'paused' ||
    status === 'resume_failed' ||
    status === 'failed'
  );
}

// The round of the task's latest run of `stage`, or null before its first.
function latestRound(snapshot: FactorySnapshot, task: TaskRecord, stage: StageName): number | null {
  const session =
    snapshot.sessions.find((item) => item.stage === stage && item.taskId === task.taskId) ?? null;
  if (session === null) {
    return null;
  }
  const runs = snapshot.runs
    .filter((run) => run.sessionId === session.id)
    .sort((left, right) => right.sequence - left.sequence);
  return runs[0]?.semanticRound ?? null;
}

// `review r2`, `work`, or `fixing r1` after a later stage returned the task.
export function stepLabel(snapshot: FactorySnapshot, task: TaskRecord): string {
  const stage = snapshot.execution.stage;
  if (stage !== 'done' && stage !== 'work' && stages[stage].rounds) {
    const round = latestRound(snapshot, task, stage);
    return round === null ? stage : `${stage} r${round}`;
  }
  // Work fixing what a later stage found: its return run, or the input queued for it.
  const work = snapshot.sessions.find(
    (item) => item.stage === 'work' && item.taskId === task.taskId,
  );
  const returnRun = [...snapshot.runs]
    .reverse()
    .find((run) => run.sessionId === work?.id && run.purpose === 'return_to_work');
  const returnInput = [...snapshot.actions]
    .reverse()
    .find(
      (action) =>
        action.kind === 'prepare_input' &&
        action.taskId === task.taskId &&
        action.purpose === 'return_to_work',
    );
  const queued =
    returnInput?.kind === 'prepare_input' && returnInput.origin !== null
      ? (task.summaries[returnInput.origin]?.round ?? 0)
      : 0;
  const round = Math.max(returnRun?.semanticRound ?? 0, queued);
  if (stage === 'work' && round > 0) {
    return `fixing r${round}`;
  }
  return stage === 'done' || stages[stage].scope !== 'task' ? 'work' : stage;
}

export type TicketProgress = {
  // The task in work or review; `detail` adds what a feedback round is about:
  // `2 items · dpaez: When a feedback round starts…`.
  current: { detail: string | null; label: string; step: string } | null;
  displayRef: string;
  done: number;
  needsUser: boolean;
  next: string | null;
  stage: Stage;
  status: string;
  total: number;
};

// What a feedback round is about, in one line: its item count and the first
// item's author and summary. The widget cuts it to the terminal's width.
export function feedbackDetail(task: TaskRecord): string | null {
  if (task.feedback === null) {
    return null;
  }
  const { items } = task.feedback;
  const first = items[0];
  const count = `${items.length} item${items.length === 1 ? '' : 's'}`;
  return first === undefined ? count : `${count} · ${first.author}: ${first.summary}`;
}

export function ticketProgress(snapshot: FactorySnapshot): TicketProgress {
  const task = currentTask(snapshot);
  const stage = snapshot.execution.stage;
  return {
    current:
      task === null || (stage !== 'work' && stage !== 'review')
        ? null
        : {
            detail: feedbackDetail(task),
            label: taskLabel(snapshot, task),
            step: stepLabel(snapshot, task),
          },
    displayRef: snapshot.ticket.displayRef,
    done: tasksDone(snapshot),
    needsUser: needsUser(snapshot),
    next: nextAction(snapshot),
    stage,
    status:
      snapshot.execution.status === 'waiting_for_user'
        ? 'waiting for you'
        : snapshot.execution.status.replaceAll('_', ' '),
    total: snapshot.tasks.length,
  };
}

// `03/06 Overview page · review r1` while a task is in work or review.
export function currentStep(snapshot: FactorySnapshot): string | null {
  const current = ticketProgress(snapshot).current;
  return current === null ? null : `${current.label} · ${current.step}`;
}
