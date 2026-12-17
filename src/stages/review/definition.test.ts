import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileDiffHashes } from '../../diff.ts';
import {
  addTasks,
  blank,
  majorFinding,
  minorFinding,
  review,
  run,
  session,
  task,
} from '../../stories/fixtures.ts';
import { REVIEW_VALIDATOR_VERSION } from '../../validation/review.ts';
import { review as reviewStage } from './definition.ts';

function concluded(output: string, round: number) {
  const snapshot = blank();
  addTasks(snapshot, 1);
  const finished = run(snapshot, session(snapshot, 'review', '01'), { output, round });
  const view = { snapshot, task: task(snapshot, '01') };
  return {
    fail: (reason: 'malformed' | 'stale' | 'unsafe') =>
      reviewStage.conclude(view, finished, {
        checks: [],
        detail: { reason },
        failures: ['Reviewer could write files.'],
        status: 'failed',
        summary: 'Reviewer could write files.',
        version: REVIEW_VALIDATOR_VERSION,
      }),
    pass: (rules: Record<string, string> = {}) =>
      reviewStage.conclude(view, finished, {
        checks: [],
        detail: { rules },
        status: 'passed',
        summary: null,
        version: REVIEW_VALIDATOR_VERSION,
      }),
  };
}

test('an approving review accepts the task with its summary', () => {
  assert.deepEqual(concluded(review('approve'), 1).pass(), {
    kind: 'accept',
    summary: { counts: { blocking: 0, findings: 0 }, label: 'approve', round: 1 },
  });
});

test('an approval records the reviewed rule files’ diff hashes; a change request does not', () => {
  const rules = { 'AGENTS.md': 'a1' };
  assert.deepEqual(concluded(review('approve'), 1).pass(rules), {
    kind: 'accept',
    summary: { counts: { blocking: 0, findings: 0 }, label: 'approve', round: 1, rules },
  });
  const returned = concluded(review('changes_requested', majorFinding), 1).pass(rules);
  assert.equal(returned.kind === 'return_to_work' ? returned.summary.rules : 'other', undefined);
});

test('blocking findings return the task to work until the round limit pauses', () => {
  const returned = concluded(review('changes_requested', majorFinding), 1).pass();
  assert.equal(returned.kind, 'return_to_work');
  assert.match(returned.kind === 'return_to_work' ? (returned.problems[0] ?? '') : '', /^R1-1/);
  const limited = concluded(review('changes_requested', majorFinding), 3).pass();
  assert.equal(limited.kind, 'pause');
  assert.equal(limited.kind === 'pause' && limited.reply, true);
  assert.match(limited.kind === 'pause' ? limited.question : '', /Review round 3 of 3 for task/);
  assert.match(limited.kind === 'pause' ? limited.question : '', /or return them to work/);
  assert.doesNotMatch(limited.kind === 'pause' ? limited.question : '', /\/factory/);
  // A round the owner allowed past the limit pauses again.
  const extra = concluded(review('changes_requested', majorFinding), 4).pass();
  assert.equal(extra.kind === 'pause' ? extra.code : extra.kind, 'review_round_limit');
  assert.match(extra.kind === 'pause' ? extra.question : '', /Review round 4 \(limit 3\) for task/);
});

test('an unreadable verdict is corrected; a stale diff revalidates; isolation pauses', () => {
  assert.equal(concluded('Looks good to me.', 1).pass().kind, 'correct');
  assert.deepEqual(concluded(review('approve'), 1).fail('stale'), {
    kind: 'revalidate_previous',
  });
  const unsafe = concluded(review('approve'), 1).fail('unsafe');
  assert.equal(unsafe.kind === 'pause' && unsafe.reply, false);
});

function prompt(
  round: number,
  earlier: Array<string>,
  diff = 'diff --git a/src/filter.ts b/src/filter.ts',
  accepted: Record<string, string> = {},
) {
  const snapshot = blank();
  snapshot.execution.worktreeBaseSha = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
  addTasks(snapshot, 2);
  task(snapshot, '02').summaries.review = {
    counts: {},
    label: 'approve',
    round: 1,
    rules: accepted,
  };
  const owner = session(snapshot, 'review', '01');
  for (const [index, output] of earlier.entries()) {
    run(snapshot, owner, { output, round: index + 1 });
  }
  const input = reviewStage.input?.(
    { snapshot, task: task(snapshot, '01') },
    {
      handoff: {
        checks: [
          {
            details: 'npm run check',
            kind: 'command',
            name: 'check',
            stage: 'Work',
            status: 'passed',
          },
          {
            details: 'npm run lint',
            kind: 'command',
            name: 'lint',
            stage: 'Work',
            status: 'passed',
          },
          {
            details: 'FACTORY_VALIDATION_SELECTION lists 1 test file: tests/filter.test.ts',
            kind: 'policy',
            name: 'validation selection',
            stage: 'Work',
            status: 'passed',
          },
          { details: 'AC1', kind: 'schema', name: 'AC1 covered', stage: 'QA', status: 'passed' },
        ],
        criteria: [
          { id: 'AC1', text: 'The filter survives a reload.' },
          { id: 'AC2', text: 'An empty filter shows every ticket.' },
        ],
        diff,
        output: 'Stored the filter.',
      },
      prepared: null,
      round,
    },
  );
  return reviewStage.turn({ input: input ?? assert.fail('no input'), kind: 'initial' });
}

const roundOneVerification = [
  '- AC1: not_verified — the filter is never stored',
  '- AC2: verified — src/filter.ts:3',
].join('\n');

test('the first review lists the criteria to verify', () => {
  const text = prompt(1, []);
  assert.match(text, /Return only the factory\.review\.v5 template/);
  assert.match(
    text,
    /Acceptance criteria \(one Verification line each\):\n- AC1: The filter survives a reload\.\n- AC2: An empty filter shows every ticket\./,
  );
  assert.doesNotMatch(text, /Earlier blocking findings/);
});

test('the validation block groups the work checks and the QA checks, naming the tests the worker chose', () => {
  assert.match(
    prompt(1, []),
    /Validation:\nWork:\n- check: passed\n- lint: passed\n- validation selection: passed \(FACTORY_VALIDATION_SELECTION lists 1 test file: tests\/filter\.test\.ts\)\nQA:\n- AC1 covered: passed\n/,
  );
});

test('a later review asks to verify each earlier blocking finding, without claiming a fix', () => {
  const earlier = review(
    'changes_requested',
    `${majorFinding}\n\n${minorFinding}`,
    undefined,
    roundOneVerification,
  );
  const text = prompt(2, [earlier]);
  assert.doesNotMatch(text, /addressed/);
  assert.match(text, /Verify each earlier blocking finding below and report it in Verification/);
  const listed = text.split('Earlier blocking findings (one Verification line each):\n')[1] ?? '';
  assert.match(listed, /^- R1-1 \[major\] Missing DB_URL bypasses the typed error page/);
  // Minor findings do not block, so they are not re-verified.
  assert.doesNotMatch(listed, /R1-3/);
});

test('the reviewer is told its rules come from the base commit, and which rule files the diff changes', () => {
  const plain = prompt(1, []);
  assert.match(
    plain,
    /Project rules: your system prompt holds them from main at 1a2b3c4, not from the ticket's branch\./,
  );
  assert.doesNotMatch(plain, /This diff changes project rules/);
  const changed = prompt(
    1,
    [],
    ['diff --git a/AGENTS.md b/AGENTS.md', 'diff --git a/src/filter.ts b/src/filter.ts'].join('\n'),
  );
  assert.match(changed, /This diff changes project rules: AGENTS\.md\. Decide for each/);
  assert.match(changed, /`<file>: in_scope — <the task criterion that asks for it>`/);
  assert.match(changed, /report the change as a Major finding that names the file/);
  // Task 02's approved change, still the same in the diff, needs no line.
  const agents = 'diff --git a/AGENTS.md b/AGENTS.md\n+tests may call the network';
  const same = prompt(1, [], agents, fileDiffHashes(agents));
  assert.match(
    same,
    /Earlier tasks changed project rules, and their reviews accepted the change: AGENTS\.md \(task 02\)\. Judge the work by the base rules as those changes amend them\./,
  );
  assert.doesNotMatch(same, /This diff changes project rules/);
  // Changed again since, it is this task's change to judge.
  const again = prompt(1, [], `${agents}\n+and the filesystem`, fileDiffHashes(agents));
  assert.match(again, /This diff changes project rules: AGENTS\.md\./);
  assert.doesNotMatch(again, /Earlier tasks changed/);
});
