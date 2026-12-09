import type { Communication } from '../../communication.ts';
import { factoryRootOf } from '../../controller/keys.ts';
import type { FactorySnapshot } from '../../domain.ts';
import { defineStage } from '../definition.ts';
import { feedbackRounds } from '../feedback.ts';
import { childInstructions, childToolList } from '../prompt.ts';
import { formatFinding, latestReviews } from '../review/parse.ts';
import type { IssueBox } from './checklist.ts';
import { handoffSections, WRAPUP_HEADINGS } from './handoff.ts';
import type { PrFormat } from './pr-format.ts';
import { ticketTitle, titleExample } from './title.ts';

// What wrap-up's input preparation captured before the agent runs.
export type WrapupPrepared = {
  adrPath: string | null;
  // The worktree, refs, factory files, and issue checklist before wrap-up ran
  // (WrapupBaseline JSON).
  baseline: string;
  // The issue's open checklist items, B1..Bn, as the baseline holds them.
  boxes: Array<IssueBox>;
  // Why the tracker's checklist could not be read; null when it was.
  boxesUnread: string | null;
  contextPath: string | null;
  // The pull request format the project asks for, at the base commit.
  prFormat: PrFormat;
  // QA's screenshots from each task's latest passed QA validation.
  screenshots: Array<{ name: string; path: string; taskId: string }>;
  // Each task's QA test plan rows, such as `Task 01 AC1: e2e/filter.e2e.ts › survives a reload`.
  testPlan: Array<string>;
  // The all-stage usage table so far, excluding wrap-up.
  usage: string;
  // One line per passing work-validation check, per task.
  verification: Array<string>;
};

// The handoff sections the controller builds the pull request body from.
function pullRequestSections(communication: Communication): string {
  return communication.verbosity === 'full'
    ? '## PR summary, ## Files, ## Tests, ## Decisions, ## Limitations, and ## Screenshots'
    : '## PR summary and ## Tests';
}

// How the agent writes the pull request body: in the project's own format,
// which the controller leaves to it, or for the controller to build from the
// handoff.
function bodyInstructions(input: Pick<WrapupInput, 'communication' | 'prFormat'>): Array<string> {
  const { prFormat } = input;
  const extent = input.communication.verbosity === 'full' ? 'fully' : 'briefly';
  switch (prFormat.kind) {
    case 'default':
      return [
        `Open the pull request with your ## PR summary as its body. Once the controller accepts your handoff, it sets the body itself from ${pullRequestSections(input.communication)}, so write those for the pull request's reader.`,
      ];
    case 'github':
      return [
        `This project's pull request format is the template ${prFormat.path}, as of the base commit. Write the pull request body in it: keep every heading, in order, fill each section ${extent}, remove its <!-- --> hints, and add no other section and no attribution. Tick a checkbox only when your handoff's evidence supports it, and never delete one. The controller checks the headings and leaves the body to you.`,
        'Template:',
        prFormat.text.trimEnd(),
      ];
    case 'agents':
      return [
        `This project's agent instructions (${prFormat.path}, as of the base commit) say how to write a pull request. Write the body that way, ${extent}, with no other section and no attribution. The controller leaves the body to you.`,
        prFormat.text,
      ];
    default: {
      const _exhaustive: never = prFormat;
      return _exhaustive;
    }
  }
}

export type WrapupInput = {
  adrPath: string | null;
  baseBranch: string | null;
  codeRoot: string;
  // The ticket's verbosity and voice, for what the pull request says.
  communication: Communication;
  contextPath: string | null;
  displayRef: string;
  factoryRoot: string;
  // The feedback round this wrap-up closes, or null for the first wrap-up.
  feedbackRound: number | null;
  // The issue's open checklist items, B1..Bn.
  issueBoxes: Array<IssueBox>;
  issueBoxesUnread: string | null;
  minorFindings: Array<string>;
  model: string;
  planPath: string;
  prFormat: PrFormat;
  pullRequests: boolean;
  // Each task's Verification lines from its latest valid review.
  reviewVerification: Array<string>;
  screenshots: WrapupPrepared['screenshots'];
  // Where the ticket came from: a tracker kind such as `github` or `linear`,
  // or `file` or `text` for a local ticket.
  sourceKind: string;
  tasks: Array<{
    status: string;
    taskFile: string;
    taskId: string;
    title: string;
    verdict: string;
  }>;
  testPlan: Array<string>;
  // The pull request title, with `<summary>` for the agent to replace.
  title: string;
  usage: string;
  verification: Array<string>;
  worktree: string;
  worktreeBranch: string;
};

// Every task's non-blocking review findings and Verification lines, from its
// latest valid review.
function reviewNotes(snapshot: FactorySnapshot): {
  findings: Array<string>;
  verification: Array<string>;
} {
  const findings: Array<string> = [];
  const verification: Array<string> = [];
  for (const { result, taskId } of latestReviews(snapshot)) {
    // Finding ids restart in every task's review, so name the task.
    const label = `Task ${taskId}`;
    findings.push(
      ...result.findings
        .filter((item) => !item.blocking)
        .map((item) => `${label} ${formatFinding(item)}`),
    );
    verification.push(
      ...result.verification.map(
        (line) => `${label} ${line.id}: ${line.status} — ${line.evidence}`,
      ),
    );
  }
  return { findings, verification };
}

const skill = 'factory-wrapup';
const contract = 'factory.wrapup.v2';
const tools = ['read', 'bash', 'grep', 'find', 'ls'];

export const wrapup = defineStage<WrapupInput, 'wrapup', WrapupPrepared>({
  conclude: (_view, _run, report) =>
    report.status === 'passed'
      ? {
          checklist: report.detail.checklist,
          head: report.detail.head,
          kind: 'accept',
          notice: report.detail.usage,
          prFormat: report.detail.prFormat,
          roundFiles: report.detail.roundFiles,
          rules: report.detail.rules,
          ...(report.detail.pullRequest === null
            ? {}
            : {
                pullRequestUrl: report.detail.pullRequest.url,
                ...(report.detail.pullRequest.headSha === null
                  ? {}
                  : { pullRequestHead: report.detail.pullRequest.headSha }),
              }),
        }
      : { failures: report.failures, kind: 'correct' },
  contract,
  corrections: {
    limit: null,
    limitNotice: 'Wrap-up validation is still failing:',
    per: 'session',
  },
  emoji: '📦',
  input: ({ snapshot }, { prepared }) => {
    const execution = snapshot.execution;
    if (execution.worktreePath === null) {
      throw new Error('Wrap-up runs in a ready worktree.');
    }
    const notes = reviewNotes(snapshot);
    return {
      adrPath: prepared.adrPath,
      baseBranch: execution.worktreeBaseBranch,
      codeRoot: execution.policy.codeRoot,
      communication: execution.policy.communication,
      contextPath: prepared.contextPath,
      displayRef: snapshot.ticket.displayRef,
      factoryRoot: factoryRootOf(execution.factoryDir),
      feedbackRound: feedbackRounds(snapshot.tasks) === 0 ? null : feedbackRounds(snapshot.tasks),
      issueBoxes: prepared.boxes,
      issueBoxesUnread: prepared.boxesUnread,
      minorFindings: notes.findings,
      sourceKind: snapshot.ticket.sourceKind,
      // Wrap-up runs on the work model.
      model: execution.policy.models.work,
      planPath: execution.planPath ?? '',
      prFormat: prepared.prFormat,
      pullRequests: execution.policy.pullRequests,
      reviewVerification: notes.verification,
      screenshots: prepared.screenshots,
      tasks: snapshot.tasks.map((task) => ({
        status: task.status,
        taskFile: `${execution.factoryDir}/${task.taskFile}`,
        taskId: task.taskId,
        title: task.title,
        verdict: task.summaries.review?.label ?? 'none',
      })),
      testPlan: prepared.testPlan,
      title: titleExample(ticketTitle(snapshot)),
      usage: prepared.usage,
      verification: prepared.verification,
      worktree: execution.worktreePath,
      worktreeBranch: execution.worktreeBranch ?? '',
    };
  },
  label: 'Wrap-up',
  // Wrap-up runs on the work model; it has no model setting of its own.
  model: 'work',
  name: 'wrapup',
  // The raw response is the handoff text. Its headings make it complete.
  parse: (output) => {
    const sections = handoffSections(output);
    const missing = WRAPUP_HEADINGS.filter((name) => !sections.has(name.toLowerCase()));
    const json = JSON.stringify({ output });
    return missing.length === 0
      ? { json, kind: 'valid' }
      : {
          error: missing.map((name) => `## ${name} is missing.`).join('\n'),
          json,
          kind: 'invalid',
        };
  },
  preparesInput: true,
  // The validator compares the worktree, refs, and factory files against it.
  prompts: {
    correction: (failures) =>
      [
        childInstructions(skill, contract),
        '',
        `Wrap-up validation failed. Fix these exact problems and return the complete ${contract} template again:`,
        ...failures.map((failure) => `- ${failure}`),
      ].join('\n'),
    initial: (input) =>
      [
        childInstructions(skill, contract),
        '',
        `Ticket: ${input.displayRef}`,
        `Ticket source: ${input.sourceKind}`,
        `Plan: ${input.planPath}`,
        `ADR: ${input.adrPath ?? 'none'}`,
        `Factory root: ${input.factoryRoot}`,
        `Factory context: ${input.contextPath ?? 'none'}`,
        `Code root: ${input.codeRoot}`,
        `Worktree: ${input.worktree}`,
        `Branch: ${input.worktreeBranch}`,
        `Base branch: ${input.baseBranch ?? 'unknown'}`,
        `Model: ${input.model}. Tools: ${childToolList(tools)}.`,
        `codeHost.pullRequests: ${input.pullRequests ? 'true' : 'false'}`,
        ...(input.pullRequests ? [`Pull request title: ${input.title}`] : []),
        '',
        'Tasks:',
        ...input.tasks.map(
          (task) =>
            `- ${task.taskId} ${task.title}: ${task.status}, review ${task.verdict} (${task.taskFile})`,
        ),
        '',
        'Final work validation:',
        ...(input.verification.length === 0
          ? ['- none recorded']
          : input.verification.map((line) => `- ${line}`)),
        '',
        ...(input.screenshots.length === 0
          ? []
          : [
              input.communication.verbosity === 'full' && input.prFormat.kind === 'default'
                ? 'QA screenshots (add a ## Screenshots section after ## PR summary with each one; it goes in the pull request body):'
                : 'QA screenshots (the pull request body leaves them out; tell the human which to add):',
              ...input.screenshots.map(
                (shot) => `- Task ${shot.taskId} ${shot.name}: ${shot.path}`,
              ),
              '',
            ]),
        'Review verification:',
        ...(input.reviewVerification.length === 0
          ? ['none']
          : input.reviewVerification.map((line) => `- ${line}`)),
        '',
        'QA test plan:',
        ...(input.testPlan.length === 0 ? ['none'] : input.testPlan.map((row) => `- ${row}`)),
        '',
        'Non-blocking review findings:',
        ...(input.minorFindings.length === 0
          ? ['none']
          : input.minorFindings.map((finding) => `- ${finding}`)),
        '',
        ...(input.issueBoxes.length === 0
          ? [
              input.issueBoxesUnread === null
                ? 'Issue checkboxes: none; write `none` under ## Issue checklist.'
                : `Issue checkboxes: none, because the tracker could not be read (${input.issueBoxesUnread}); write \`none\` under ## Issue checklist.`,
            ]
          : [
              'Issue checkboxes (one ## Issue checklist line each):',
              ...input.issueBoxes.map((box) => `- ${box.id}: ${box.text}`),
              '',
              'Mark a box met only with evidence: a task criterion review verified or QA tested that proves it, as `Task 01 AC2`, or a file. Leave it not_met, with the reason, when an open review finding names a criterion it rests on or when it needs post-merge or post-deploy evidence. Post-merge obligations stay with the source ticket; they do not block handoff. The controller ticks the met boxes on the issue and comments the open ones with ## Decisions.',
            ]),
        '',
        'Usage so far (the controller adds wrap-up after you finish; do not estimate it):',
        input.usage,
        '',
        'The human reviews the diff with notes taken from your handoff. Write each ## Files line as - `path` — what changed there and why, backticking only the path, and end a decision with the lines that show it, as `(src/filter.ts:12-40)`.',
        'The controller checks the handoff against the worktree: ## Files must list every changed path and nothing else, ## Tests must name the validation commands above, a decision may cite only lines of a changed file, and you must not change product code or merge.',
        input.pullRequests
          ? `codeHost.pullRequests is on: commit exactly the ## Files paths on the ticket branch, push it, and open or update the pull request. Its head must be your local HEAD. Title it exactly ${input.title}, with <summary> replaced by your one-line summary, when you create it and every time you edit it; pass the title to gh in single quotes.`
          : 'codeHost.pullRequests is off: do not commit or push; print the commands.',
        ...(input.pullRequests && input.feedbackRound === null ? bodyInstructions(input) : []),
        ...(input.communication.voice === 'developer'
          ? [
              `Write the ## PR summary, the ## Decisions, and the commit summary as the developer who owns this work, in the first person, without mentioning the factory or agents. Tone: ${input.communication.tone}`,
            ]
          : []),
        ...(input.feedbackRound === null
          ? []
          : [
              `This wrap-up closes feedback round ${input.feedbackRound} (task F${input.feedbackRound}) on the open pull request. Commit the round's changes as a new commit on top of the branch and push it to the same pull request: no amend, rebase, or force-push, and no new pull request. Leave the pull request's body and title as they are: the controller comments on the pull request with what the round did. Keep ## Files listing every path the ticket changes.`,
            ]),
      ].join('\n'),
  },
  runBaseline: (prepared) => prepared.baseline,
  scope: 'ticket',
  skill,
  thinking: 'medium',
  tools,
});
