import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { createRouter } from '../src/api/router.ts';
import { apiRoutes } from '../src/api/routes.ts';
import { StatsExportRunLine, StatsExportTicketLine } from '../src/api/stats.ts';
import { unusedCommands } from '../src/api/testing.ts';
import { DEFAULT_COMMUNICATION } from '../src/communication.ts';
import { DEFAULT_LIMITS, writeCommunication } from '../src/config.ts';
import { factoryRootOf } from '../src/controller/keys.ts';
import { createFactoryService } from '../src/controller/service.ts';
import {
  applyControllerEvent,
  loadGeneration,
  loadSnapshotByExecution,
  ticketKeyOf,
} from '../src/controller/store.ts';
import { usageRows } from '../src/controller/usage.ts';
import {
  executionId,
  randomIds,
  runId,
  ticketId,
  type Policy,
  type ResolvedTicket,
  type RunId,
  zeroUsage,
} from '../src/domain.ts';
import { sha256 } from '../src/hash.ts';
import type { CodeHost, PullRequestInfo, PullRequestOutcome } from '../src/ports/code-host.ts';
import type { GithubClient } from '../src/ports/github.ts';
import type { PullRequestFeedback, SkippedFeedback } from '../src/ports/pull-request-feedback.ts';
import { FakeRuntime, sampleUsage } from '../src/runtime/fake.ts';
import { renderMissingReport } from '../src/runtime/work-report.ts';
import { runCleanupCommand } from '../src/server/cleanup-cli.ts';
import { CONTEXT_SECTIONS } from '../src/stages/plan/context.ts';
import { openStateDatabase } from '../src/state/database.ts';
import { runFacts, ticketFacts, type TokenCategories } from '../src/stats/facts.ts';
import { stageMeasures, summarize } from '../src/stats/measures.ts';
import { ROUND_BASE_REF, TARGET_REF } from '../src/validation/bases.ts';
import { ticketToken, ticketTokenSecret } from '../src/validation/ticket-token.ts';
import { captureWrapupState } from '../src/validation/wrapup.ts';
import { git, initRepo } from './git-repo.ts';

const roots: Array<string> = [];
const scratch = path.join(process.cwd(), '.scratch');

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) {
      rmSync(root, { force: true, recursive: true });
    }
  }
});

function repo(): { codeRoot: string; factoryRoot: string } {
  mkdirSync(scratch, { recursive: true });
  const codeRoot = mkdtempSync(path.join(scratch, 'factory-slice-'));
  roots.push(codeRoot);
  initRepo(codeRoot);
  const factoryRoot = path.join(codeRoot, '.factory');
  mkdirSync(factoryRoot, { recursive: true });
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      codeHost: { kind: 'github', owner: 'geut', pullRequests: false, repo: 'factory-skills' },
      models: { review: 'review-model', work: 'work-model' },
      tracker: { kind: 'github', owner: 'geut', repo: 'factory-skills' },
    })}\n`,
  );
  return { codeRoot, factoryRoot };
}

// What a first planner leaves: the plan, one task, and the factory root's CONTEXT.md.
function writePlanFiles(factoryDir: string, taskFile: string): void {
  writeFileSync(
    path.join(factoryRootOf(factoryDir), 'CONTEXT.md'),
    CONTEXT_SECTIONS.map((section) => `## ${section}\nnone known yet\n`).join('\n'),
  );
  writeFileSync(
    path.join(factoryDir, 'plan.md'),
    '# Remember the filter\n\n## Outcome\nThe catalog keeps its filter.\n',
  );
  writeFileSync(
    path.join(factoryDir, taskFile),
    `---
type: feature
qa: e2e
blocked_by: []
---

# Store the filter

## Acceptance criteria
- [ ] The filter survives a reload.
`,
  );
}

function ticketDir(factoryRoot: string): string {
  const tickets = path.join(factoryRoot, 'tickets');
  const [dir] = readdirSync(tickets);
  if (dir === undefined) {
    throw new Error('missing ticket directory');
  }
  return path.join(tickets, dir);
}

const github: GithubClient = {
  fetchIssue: () => {
    throw new Error('github unused');
  },
  listSubIssues: () => [],
};

test('start is idempotent and invalid planning resumes the same session', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(codeRoot, 'proj-123.md'),
    '# Remember the filter\n\nKeep the catalog filter.\n',
  );
  const runtime = new FakeRuntime();
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    ids: randomIds(),
    runtime,
  });
  const started = await service.command('start proj-123.md');
  assert.match(started, /Started proj-123\./);
  assert.doesNotMatch(started, /queued/);
  assert.equal(runtime.launches.length, 1);
  assert.equal(runtime.launches[0]?.stage, 'plan');
  const repeated = await service.command('start proj-123.md');
  assert.match(repeated, /did not launch another child/);
  assert.equal(runtime.launches.length, 1);

  const runId = runtime.launches[0]?.runId;
  if (runId === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(runId, { kind: 'subagent_done', output: 'not a plan', usage: sampleUsage() });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.launches.length, 2);
  assert.match(runtime.launches[1]?.prompt ?? '', /factory.plan.v3/);
  runtime.emit(runId, {
    kind: 'subagent_done',
    output: 'not a plan again',
    usage: sampleUsage(20),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.launches.length, 2);
  const status = service.status('proj-123');
  assert.match(status, /stage: plan/);
  assert.doesNotMatch(status, /stage: work/);
});

test('a valid plan registers tasks and launches the first work agent', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  const taskFile = '01-task-store-filter.md';
  const directory = ticketDir(factoryRoot);
  writePlanFiles(directory, taskFile);
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  // The repo has no CONTEXT.md yet, so the first planner is asked for one.
  assert.match(runtime.launches[0]?.prompt ?? '', /Create .*\.factory\/CONTEXT\.md/);
  runtime.emit(planRun, {
    kind: 'subagent_done',
    output: 'Plan files are written.',
    usage: sampleUsage(),
  });
  // The launch waits for the stray-process sweep, which lists processes.
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  assert.ok(work, 'expected a work launch');
  assert.match(service.status('proj-123'), /stage: work/);
  assert.equal(work.cwd.includes(`${path.sep}worktrees${path.sep}`), true);
});

test(
  'a server left by an earlier ticket is stopped before work starts',
  { skip: process.platform !== 'linux' && 'the process lister reads /proc' },
  async () => {
    const { codeRoot, factoryRoot } = repo();
    // A Storybook an earlier ticket's agent backgrounded, still marked with
    // its worktree after the pane closed.
    const stale = path.join(factoryRoot, 'worktrees', 'proj-1');
    mkdirSync(stale, { recursive: true });
    const server = spawn('sleep', ['60'], {
      cwd: codeRoot,
      env: { ...process.env, FACTORY_WORKTREE: stale },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => server.once('exit', resolve));
    try {
      writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
      const runtime = new FakeRuntime();
      const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
      await service.command('start proj-123.md');
      writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
      const planRun = runtime.launches[0]?.runId;
      if (planRun === undefined) {
        throw new Error('missing plan run');
      }
      runtime.emit(planRun, {
        kind: 'subagent_done',
        output: 'Plan files are written.',
        usage: sampleUsage(),
      });
      await waitFor(() => launchesOf(runtime, 'work').length === 1);
      await exited;
      const db = openStateDatabase(factoryRoot);
      const events = db
        .prepare("SELECT payload_json FROM events WHERE kind = 'stray_process_stopped'")
        .all()
        .map((item) => JSON.parse(String(item['payload_json'])));
      db.close();
      assert.deepEqual(events, [
        { command: 'sleep 60', detail: 'SIGTERM', pid: server.pid, worktree: stale },
      ]);
    } finally {
      server.kill('SIGKILL');
    }
  },
);

// The dashboard API check: the planner named task 01 as `blocked_by: [1]`, the
// dependency pointed at no task, and accepting the plan failed a foreign key.
test('a dependency named without its leading zero still reaches work', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  const directory = ticketDir(factoryRoot);
  writePlanFiles(directory, '01-task-store-filter.md');
  writeFileSync(
    path.join(directory, '02-task-restore-filter.md'),
    '---\ntype: feature\nqa: e2e\nblocked_by: [1]\n---\n\n# Restore the filter\n\n## Acceptance criteria\n- [ ] It comes back.\n',
  );
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'Plan written.', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  assert.match(service.status('proj-123'), /stage: work/);
});

// A validation whose result cannot be stored fails the ticket where retry can
// pick it up, instead of leaving it active with nothing queued.
test('a plan validation that throws fails the ticket, and retry validates again', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const db = openStateDatabase(factoryRoot, { create: true });
  db.exec(
    "CREATE TRIGGER refuse_tasks BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END",
  );
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'Plan written.', usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('status: failed'));
  assert.match(service.status('proj-123'), /disk is full/);

  db.exec('DROP TRIGGER refuse_tasks');
  await service.command('retry proj-123');
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  await closeWhenIdle(db);
});

// Two parallel tickets failed the same way and waited for a retry at the
// same version: the second retry's validation action took the first one's
// key, and every retry of it failed with an internal error.
test('two tickets waiting for a retry at the same version each retry', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  writeFileSync(path.join(codeRoot, 'proj-456.md'), '# Remember the sort\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  await service.command('start proj-456.md');
  for (const dir of readdirSync(path.join(factoryRoot, 'tickets'))) {
    writePlanFiles(path.join(factoryRoot, 'tickets', dir), '01-task-store-filter.md');
  }
  const db = openStateDatabase(factoryRoot, { create: true });
  db.exec(
    "CREATE TRIGGER refuse_tasks BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END",
  );
  for (const launch of runtime.launches) {
    runtime.emit(launch.runId, {
      kind: 'subagent_done',
      output: 'Plan written.',
      usage: sampleUsage(),
    });
  }
  await waitFor(
    () =>
      service.status('proj-123').includes('status: failed') &&
      service.status('proj-456').includes('status: failed'),
  );
  // The case to cover: both at the same version.
  const versions = db
    .prepare('SELECT version FROM ticket_executions WHERE is_current = 1')
    .all()
    .map((row) => row['version']);
  assert.equal(new Set(versions).size, 1, JSON.stringify(versions));

  db.exec('DROP TRIGGER refuse_tasks');
  assert.doesNotMatch(await service.command('retry proj-123'), /error/i);
  assert.doesNotMatch(await service.command('retry proj-456'), /error/i);
  await waitFor(() => runtime.launches.filter((launch) => launch.stage === 'work').length === 2);
  await closeWhenIdle(db);
});

// The Herdr tabs check: the database was reset, but the ticket directory and
// worktree of the earlier run stayed. The new run read the old plan and found
// the old hello.md in its worktree, and spent most of its time untangling them.
test('a forgotten run’s ticket directory, worktree, and branch move to the archive', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const firstDb = openStateDatabase(factoryRoot, { create: true });
  const first = createFactoryService({
    codeRoot,
    db: firstDb,
    factoryRoot,
    github,
    runtime: new FakeRuntime(),
  });
  await first.command('start proj-123.md');
  const directory = ticketDir(factoryRoot);
  const key = path.basename(directory);
  writeFileSync(path.join(directory, 'plan.md'), '# Old plan\n');
  // The forgotten run made its worktree before planning, and worked in it.
  const oldWorktree = path.join(factoryRoot, 'worktrees', key);
  assert.equal(existsSync(path.join(oldWorktree, '.git')), true);
  writeFileSync(path.join(oldWorktree, 'hello.md'), '# HELLO\n');
  git(oldWorktree, ['add', 'hello.md']);
  git(oldWorktree, ['commit', '-m', 'old work']);
  writeFileSync(path.join(oldWorktree, 'notes.md'), 'uncommitted\n');
  firstDb.close();
  rmSync(path.join(factoryRoot, 'db'), { force: true, recursive: true });

  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  const archive = path.join(factoryRoot, 'archive');
  const [stamp] = readdirSync(archive);
  assert.ok(stamp !== undefined);
  assert.equal(
    readFileSync(path.join(archive, stamp, 'tickets', key, 'plan.md'), 'utf8'),
    '# Old plan\n',
  );
  assert.deepEqual(readdirSync(directory), []);

  writePlanFiles(directory, '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'Planned.', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  // The new worktree starts clean from HEAD on a fresh branch.
  assert.equal(runtime.launches.find((launch) => launch.stage === 'work')?.cwd, oldWorktree);
  assert.equal(existsSync(path.join(oldWorktree, 'hello.md')), false);
  assert.equal(existsSync(path.join(oldWorktree, 'notes.md')), false);
  // The old one keeps its changes in the archive, on its renamed branch.
  const [later] = readdirSync(archive).sort().reverse();
  const archived = [stamp, later].map((item) => path.join(archive, item ?? '', 'worktrees', key));
  const kept = archived.find((item) => existsSync(path.join(item, 'notes.md')));
  assert.ok(kept, 'expected the old worktree in the archive');
  assert.equal(readFileSync(path.join(kept, 'hello.md'), 'utf8'), '# HELLO\n');
  const branches = spawnSync('git', ['branch', '--list', `factory/${key}*`], {
    cwd: codeRoot,
    encoding: 'utf8',
  }).stdout;
  assert.match(branches, new RegExp(`factory/${key}-archived-`));
});

test('caller_ping is durable and reply resumes that session', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, {
    kind: 'caller_ping',
    question: 'Which API should the filter use?',
    usage: sampleUsage(),
  });
  await new Promise((resolve) => setImmediate(resolve));
  const waiting = service.status('proj-123');
  assert.match(waiting, /waiting_for_user/);
  assert.match(waiting, /Which API should the filter use\?/);
  assert.match(notified[0] ?? '', /status: waiting for you\n/);
  assert.match(notified[0] ?? '', /next: \/factory reply proj-123\.md "answer"\n/);
  assert.match(notified[0] ?? '', /Which API should the filter use\?$/);
  const illegal = await service.command('reply proj-123 "Use the existing API"');
  assert.match(illegal, /Resuming the session|stage:/);
  assert.equal(runtime.launches.at(-1)?.mode, 'resume');
  assert.match(runtime.launches.at(-1)?.prompt ?? '', /Use the existing API/);
});

test('the same answer to the next question resumes the session again', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  for (const question of ['Store it in the URL?', 'Keep it across tabs too?']) {
    const runId = runtime.launches.at(-1)?.runId;
    if (runId === undefined) {
      throw new Error('missing run');
    }
    runtime.emit(runId, { kind: 'caller_ping', question, usage: sampleUsage() });
    await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
    const launches = runtime.launches.length;
    // "yes" both times: the second is an answer to a new question.
    assert.doesNotMatch(await service.command('reply proj-123 "yes"'), /already current|ignored/);
    await waitFor(() => runtime.launches.length === launches + 1);
    assert.equal(runtime.launches.at(-1)?.mode, 'resume');
  }
});

test('three failed plan corrections pause instead of launching again', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const runId = runtime.launches.at(-1)?.runId;
    if (runId === undefined) {
      throw new Error('missing plan run');
    }
    runtime.emit(runId, { kind: 'subagent_done', output: 'not a plan', usage: sampleUsage() });
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(runtime.launches.length, 4);
  assert.match(service.status('proj-123'), /paused/);
});

test('reply is rejected while planning is still active', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  const rejected = await service.command('reply proj-123 "too soon"');
  assert.match(rejected, /not waiting for a reply/);
  assert.equal(runtime.launches.length, 1);
});

test('restart dispatches a reserved launch once and does not relaunch a running child', async () => {
  const { codeRoot, factoryRoot } = repo();
  const db = openStateDatabase(factoryRoot, { create: true });
  const canonical = ticketId(`local:slice:proj-123`);
  const factoryDir = path.join(factoryRoot, 'tickets', `proj-123-${sha256(canonical).slice(0, 8)}`);
  const ticket: ResolvedTicket = {
    body: 'Keep the filter.',
    commandRef: 'proj-123',
    contentHash: sha256('Keep the filter.'),
    displayRef: 'proj-123',
    factoryDir,
    fetchedAt: '2026-10-06T00:00:00.000Z',
    id: canonical,
    labels: [],
    sourceAuthor: null,
    sourceCreatedAt: null,
    sourceKind: 'text',
    sourceRef: 'text:proj-123',
    sourceUpdatedAt: null,
    sourceUrl: null,
    title: 'Remember the filter',
  };
  const policy: Policy = {
    codeHostRepo: null,
    codeRoot,
    communication: DEFAULT_COMMUNICATION,
    labels: { map: {} },
    limits: { ...DEFAULT_LIMITS },
    models: { plan: 'work-model', review: 'review-model', work: 'work-model' },
    pullRequests: false,
    pullRequestTitle: null,
    stages: {},
    validation: { qa: { commands: [] }, work: { commands: [] }, wrapup: { generated: [] } },
    worktreeSetup: [],
  };
  applyControllerEvent(db, {
    dedupeKey: `command:start:${canonical}`,
    event: { kind: 'start', policy, ticket },
    ids: randomIds(),
    now: '2026-10-06T00:00:00.000Z',
    source: 'command',
  });
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await service.recover();
  assert.equal(runtime.launches.length, 1);
  await service.recover();
  assert.equal(runtime.launches.length, 1);

  const other = new FakeRuntime();
  const restarted = createFactoryService({ codeRoot, db, factoryRoot, github, runtime: other });
  await restarted.recover();
  assert.equal(other.launches.length, 0);
  db.close();
});

test('launch failures stay retryable without consuming plan corrections', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  runtime.failuresRemaining = 4;
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  const text = await service.command('start proj-123.md');
  assert.match(text, /failed/);
  assert.match(text, /\/factory retry/);
  assert.equal(runtime.launches.length, 0);
});

test('github umbrella issues do not create an execution', async () => {
  const { codeRoot, factoryRoot } = repo();
  const runtime = new FakeRuntime();
  const umbrella: GithubClient = {
    fetchIssue: () => ({
      author: null,
      body: 'Coordinate the slices.',
      createdAt: null,
      host: 'github.com',
      labels: [],
      nodeId: 'I_parent',
      number: 6,
      owner: 'geut',
      repo: 'factory-skills',
      title: 'Parent',
      updatedAt: null,
      url: 'https://github.com/geut/factory-skills/issues/6',
    }),
    listSubIssues: () => [
      { body: '', number: 7, state: 'open' as const, title: 'Concrete slice', url: null },
    ],
  };
  const service = createFactoryService({ codeRoot, factoryRoot, github: umbrella, runtime });
  const text = await service.command('start #6');
  assert.match(text, /umbrella/);
  assert.equal(runtime.launches.length, 0);
});

async function waitFor(ready: () => boolean): Promise<void> {
  const started = Date.now();
  while (!ready()) {
    if (Date.now() - started > 8000) {
      throw new Error('timed out waiting for factory state');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function reachWork(): Promise<{
  factoryRoot: string;
  runtime: FakeRuntime;
  service: ReturnType<typeof createFactoryService>;
  workCwd: string;
  workRunId: RunId;
}> {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, {
    kind: 'subagent_done',
    output: 'files written',
    usage: sampleUsage(),
  });
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'work') &&
      service.status('proj-123').includes('Launched'),
  );
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  if (work === undefined) {
    throw new Error('missing work run');
  }
  return { factoryRoot, runtime, service, workCwd: work.cwd, workRunId: work.runId };
}

test('passing work validation launches one read-only reviewer', async () => {
  const { runtime, service, workCwd, workRunId } = await reachWork();
  writeFileSync(path.join(workCwd, 'change.txt'), 'changed\n');
  runtime.emit(workRunId, {
    kind: 'subagent_done',
    output: 'not a template',
    usage: sampleUsage(),
  });
  runtime.emit(workRunId, {
    kind: 'subagent_done',
    output: 'duplicate',
    usage: sampleUsage(),
  });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'review'));
  const reviews = runtime.launches.filter((launch) => launch.stage === 'review');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]?.model, 'review-model');
  assert.doesNotMatch(reviews[0]?.tools ?? '', /edit|write|bash/);
  assert.match(reviews[0]?.prompt ?? '', /changed/);
  assert.match(reviews[0]?.prompt ?? '', /not a template/);
  assert.match(service.status('proj-123'), /stage: review/);
  // Only the reviewer takes the project rules from the base commit; the
  // worker keeps Pi's discovery in its worktree, and gets its skill by path.
  assert.deepEqual(runtime.launches.find((launch) => launch.stage === 'work')?.projectConfig, {
    kind: 'worktree',
    skill: 'factory-work',
  });
  const rules = reviews[0]?.projectConfig;
  assert.equal(rules?.kind, 'base');
  assert.equal(rules?.kind === 'base' ? rules.skill : null, 'factory-review');
  const file = rules?.kind === 'base' ? rules.appendSystemPrompt.at(-1) : undefined;
  assert.match(readFileSync(file ?? '', 'utf8'), /Project rules \(from main at [0-9a-f]{7}\)/);
  assert.match(
    reviews[0]?.prompt ?? '',
    /Project rules: your system prompt holds them from main at/,
  );
});

test('failed work validation resumes the same session and the limit pauses', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      limits: { workCorrections: 1 },
      models: { review: 'review-model', work: 'work-model' },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'work') &&
      service.status('proj-123').includes('Launched'),
  );
  const first = runtime.launches.find((launch) => launch.stage === 'work');
  if (first === undefined) {
    throw new Error('missing work run');
  }
  runtime.emit(first.runId, { kind: 'subagent_done', output: 'no diff', usage: sampleUsage() });
  await waitFor(() => runtime.launches.filter((launch) => launch.stage === 'work').length === 2);
  const correction = runtime.launches.filter((launch) => launch.stage === 'work')[1];
  assert.match(correction?.prompt ?? '', /diff is empty/);
  assert.equal(correction?.cwd, first.cwd);
  runtime.emit(correction?.runId ?? first.runId, {
    kind: 'subagent_done',
    output: 'still empty',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  await waitFor(() => notified.some((message) => message.includes('status: correction · paused')));
  assert.ok(
    notified.some(
      (message) =>
        message.includes('stage: plan') &&
        message.includes('status: planned') &&
        message.includes('item: 01 '),
    ),
  );
  assert.ok(
    notified.some(
      (message) =>
        message.includes('stage: work') &&
        message.includes('\nstatus: correcting') &&
        message.includes('\ntask: 01/01 '),
    ),
  );
  assert.equal(
    notified.some((message) => message.includes('status: active')),
    false,
  );
  assert.equal(runtime.launches.filter((launch) => launch.stage === 'review').length, 0);
  assert.equal(runtime.launches.filter((launch) => launch.stage === 'work').length, 2);
});

test('a worker that ends without a report is corrected on a budget of its own, and pauses saying so', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      limits: { workCorrections: 1 },
      models: { review: 'review-model', work: 'work-model' },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  const works = () => runtime.launches.filter((launch) => launch.stage === 'work');
  const noReport = renderMissingReport('Report refused; the session goes on.');
  // Three runs in a row without a report: two corrections, then a pause,
  // with the work budget of one untouched.
  for (const [index, expected] of [2, 3].entries()) {
    runtime.emit(works()[index]?.runId ?? planRun, {
      kind: 'subagent_done',
      output: noReport,
      usage: sampleUsage(),
    });
    await waitFor(() => works().length === expected);
    assert.match(works().at(-1)?.prompt ?? '', /The run ended without a report/);
  }
  // The second correction crashes: its infrastructure retry carries on the
  // same count, so its miss still pauses.
  runtime.emit(works()[2]?.runId ?? planRun, { kind: 'crashed', message: 'exit 1' });
  await waitFor(() => works().length === 4);
  runtime.emit(works()[3]?.runId ?? planRun, {
    kind: 'subagent_done',
    output: noReport,
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  // The card shows the run that never handed in a report, the retry, as paused.
  await waitFor(() => notified.some((message) => message.includes('status: retry · paused')));
  const notice =
    notified.find((message) =>
      message.includes('without a report, so its work was never checked'),
    ) ?? '';
  assert.match(
    notice,
    /The work agent ended 3 runs in a row without a report, so its work was never checked\. This spent no correction\./,
  );
  assert.match(notice, /Reply to resume the agent with what it needs\./);
  assert.equal(works().length, 4);
  // A reply resumes the worker; its next miss is corrected again.
  await service.command('reply proj-123 "Call subagent_done with the report"');
  await waitFor(() => works().length === 5);
  runtime.emit(works()[4]?.runId ?? planRun, {
    kind: 'subagent_done',
    output: noReport,
    usage: sampleUsage(),
  });
  await waitFor(() => works().length === 6);
  // A report with a real failure still gets the one work correction.
  runtime.emit(works()[5]?.runId ?? planRun, {
    kind: 'subagent_done',
    output: '## Status\n\nready_for_review',
    usage: sampleUsage(),
  });
  await waitFor(() => works().length === 7);
  assert.match(works()[6]?.prompt ?? '', /diff is empty/);
});

test('with no corrections for a missing report, the first run without one pauses', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      limits: { missingReportCorrections: 0 },
      models: { review: 'review-model', work: 'work-model' },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  runtime.emit(work?.runId ?? planRun, {
    kind: 'subagent_done',
    output: renderMissingReport(null),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  assert.ok(
    notified.some((message) => message.includes('The work agent ended its run without a report')),
  );
  assert.equal(runtime.launches.filter((launch) => launch.stage === 'work').length, 1);
});

test('at the work correction limit a reply resumes the worker with the answer', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      limits: { workCorrections: 0 },
      models: { review: 'review-model', work: 'work-model' },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  const first = runtime.launches.find((launch) => launch.stage === 'work');
  if (first === undefined) {
    throw new Error('missing work run');
  }
  runtime.emit(first.runId, { kind: 'subagent_done', output: 'no diff', usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('paused'));
  // The notice names the worker's run, so the hint offers a reply.
  await waitFor(() => notified.some((message) => message.includes('Reply to resume the agent')));
  assert.ok(notified.some((message) => message.includes('next: /factory reply proj-123.md')));
  await service.command('reply proj-123 "Commit nothing; write the filter in src/store.ts"');
  await waitFor(
    () =>
      runtime.launches.filter((launch) => launch.stage === 'work' && launch.mode === 'resume')
        .length === 1,
  );
  const resumed = runtime.launches.filter((launch) => launch.stage === 'work').at(-1);
  assert.match(resumed?.prompt ?? '', /The user answered:\nCommit nothing/);
  assert.equal(resumed?.cwd, first.cwd);
});

test('work caller_ping resumes that work session and a failed resume keeps the answer', async () => {
  const { runtime, service, workCwd, workRunId } = await reachWork();
  runtime.emit(workRunId, {
    kind: 'caller_ping',
    question: 'Which filter store?',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
  runtime.failuresRemaining = 4;
  await service.command('reply proj-123 "Use the catalog store"');
  await waitFor(() => service.status('proj-123').includes('resume_failed'));
  runtime.failuresRemaining = 0;
  await service.command('retry proj-123');
  await waitFor(() =>
    runtime.launches.some((launch) => launch.stage === 'work' && launch.mode === 'resume'),
  );
  const resumed = runtime.launches.filter(
    (launch) => launch.stage === 'work' && launch.prompt.includes('Use the catalog store'),
  );
  assert.ok(resumed.length > 0);
  assert.equal(resumed.at(-1)?.cwd, workCwd);
  assert.match(resumed.at(-1)?.prompt ?? '', /factory-work/);
});

test('a retried resume carries the answer to the question it resumes, not an earlier one', async () => {
  const { runtime, service, workRunId } = await reachWork();
  runtime.emit(workRunId, { kind: 'caller_ping', question: 'Which store?', usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
  await service.command('reply proj-123 "Use the catalog store"');
  await waitFor(() =>
    runtime.launches.some((launch) => launch.stage === 'work' && launch.mode === 'resume'),
  );
  const resumed = runtime.launches.at(-1)?.runId;
  if (resumed === undefined) {
    throw new Error('missing resumed run');
  }
  runtime.emit(resumed, {
    kind: 'caller_ping',
    question: 'Keep it in the URL?',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('Keep it in the URL?'));
  runtime.failuresRemaining = 4;
  await service.command('reply proj-123 "Yes, as a query parameter"');
  await waitFor(() => service.status('proj-123').includes('resume_failed'));
  runtime.failuresRemaining = 0;
  const launches = runtime.launches.length;
  await service.command('retry proj-123');
  await waitFor(() => runtime.launches.length > launches);
  const retried = runtime.launches.at(-1)?.prompt ?? '';
  assert.match(retried, /Yes, as a query parameter/);
  assert.doesNotMatch(retried, /catalog store/);
});

test('sending the same reply twice resumes once and refuses nothing', async () => {
  const { runtime, service, workRunId } = await reachWork();
  runtime.emit(workRunId, { kind: 'caller_ping', question: 'Which store?', usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
  await service.command('reply proj-123 "Use the catalog store"');
  const again = await service.command('reply proj-123 "Use the catalog store"');
  assert.doesNotMatch(again, /not waiting|no open question/i);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    runtime.launches.filter((launch) => launch.stage === 'work' && launch.mode === 'resume').length,
    1,
  );
});

test('restart validates a finished worker once and reconciles one reviewer', async () => {
  const { codeRoot, factoryRoot } = repo();
  const db = openStateDatabase(factoryRoot, { create: true });
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'work') &&
      service.status('proj-123').includes('Launched'),
  );
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  if (work === undefined) {
    throw new Error('missing work run');
  }
  writeFileSync(path.join(work.cwd, 'change.txt'), 'changed\n');
  applyControllerEvent(db, {
    dedupeKey: `runtime:${work.runId}:terminal`,
    event: {
      kind: 'runtime_terminal',
      runId: work.runId,
      terminal: { kind: 'subagent_done', output: 'done', usage: sampleUsage() },
    },
    ids: randomIds(),
    now: '2026-10-07T00:00:00.000Z',
    source: 'runtime',
  });
  applyControllerEvent(db, {
    dedupeKey: `runtime:${work.runId}:terminal`,
    event: {
      kind: 'runtime_terminal',
      runId: work.runId,
      terminal: { kind: 'subagent_done', output: 'again', usage: sampleUsage() },
    },
    ids: randomIds(),
    now: '2026-10-07T00:00:01.000Z',
    source: 'runtime',
  });
  await service.recover();
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'review') &&
      service.status('proj-123').includes('Launched'),
  );
  assert.equal(runtime.launches.filter((launch) => launch.stage === 'review').length, 1);
  await service.recover();
  assert.equal(runtime.launches.filter((launch) => launch.stage === 'review').length, 1);
  db.close();
});

test('two tickets can validate at the same time', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      models: { review: 'review-model', work: 'work-model' },
      validation: {
        work: { commands: [{ argv: ['sleep', '2'], name: 'pause', timeoutMs: 10_000 }] },
      },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  writeFileSync(path.join(codeRoot, 'proj-456.md'), '# Remember the sort\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  await service.command('start proj-456.md');
  const directories = readdirSync(path.join(factoryRoot, 'tickets'));
  for (const directory of directories) {
    writePlanFiles(path.join(factoryRoot, 'tickets', directory), '01-task-store-filter.md');
  }
  for (const launch of runtime.launches.filter((item) => item.stage === 'plan')) {
    runtime.emit(launch.runId, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  }
  await waitFor(
    () =>
      runtime.launches.filter((launch) => launch.stage === 'work').length === 2 &&
      service.status('proj-123').includes('Launched') &&
      service.status('proj-456').includes('Launched'),
  );
  for (const launch of runtime.launches.filter((item) => item.stage === 'work')) {
    writeFileSync(path.join(launch.cwd, 'change.txt'), 'changed\n');
    runtime.emit(launch.runId, { kind: 'subagent_done', output: 'done', usage: sampleUsage() });
  }
  const started = Date.now();
  await waitFor(() => runtime.launches.filter((launch) => launch.stage === 'review').length === 2);
  assert.ok(Date.now() - started < 3500);
});

const blockingFinding = `### 1. [Major] Filter resets on reload

**Location:** src/filter.ts:10
**Finding:** The filter is never stored.
**Evidence:** No storage call exists on the change path.
**Suggestion:** Persist the filter before navigation.`;

const minorFinding = `### 2. [Minor] Unclear name

**Location:** src/filter.ts:4
**Finding:** The variable f hides what it holds.
**Evidence:** It is read in three places.`;

// A factory.review.v5 result. Every task file has one criterion, and every
// worker writes change.txt; a later round also verifies `earlier` findings.
function reviewOutput(
  verdict: string,
  findings = 'none',
  summary = 'Checked the diff.',
  earlier: Array<string> = [],
): string {
  const verification = ['AC1', ...earlier]
    .map((id) => `- ${id}: ${id.startsWith('AC') ? 'verified' : 'fixed'} — change.txt:1`)
    .join('\n');
  return `## Verdict\n\n${verdict}\n\n## Summary\n\n${summary}\n\n## Verification\n\n${verification}\n\n## Findings\n\n${findings}\n`;
}

type ReviewHarness = {
  db: ReturnType<typeof openStateDatabase>;
  notified: Array<string>;
  review: FakeRuntime['launches'][number];
  runtime: FakeRuntime;
  service: ReturnType<typeof createFactoryService>;
  work: FakeRuntime['launches'][number];
};

async function reachReview(
  config: Record<string, unknown> = {},
  taskCount = 1,
  codeHost?: () => CodeHost,
): Promise<ReviewHarness> {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({ models: { review: 'review-model', work: 'work-model' }, ...config })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const db = openStateDatabase(factoryRoot, { create: true });
  const runtime = new FakeRuntime();
  const notified: Array<string> = [];
  const service = createFactoryService({
    ...(codeHost === undefined ? {} : { codeHost }),
    codeRoot,
    db,
    factoryRoot,
    github,
    notify: (message) => {
      notified.push(message);
    },
    runtime,
  });
  await service.command('start proj-123.md');
  const directory = ticketDir(factoryRoot);
  writePlanFiles(directory, '01-task-store-filter.md');
  if (taskCount > 1) {
    writeFileSync(
      path.join(directory, '02-task-show-filter.md'),
      '---\ntype: feature\nqa: e2e\nblocked_by: ["01"]\n---\n\n# Show the filter\n\n## Acceptance criteria\n- [ ] The filter is visible.\n',
    );
  }
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'work') &&
      service.status('proj-123').includes('Launched'),
  );
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  if (work === undefined) {
    throw new Error('missing work run');
  }
  writeFileSync(path.join(work.cwd, 'change.txt'), 'changed\n');
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  await waitFor(
    () =>
      runtime.launches.some((launch) => launch.stage === 'review') &&
      service.status('proj-123').includes('Launched'),
  );
  const review = runtime.launches.find((launch) => launch.stage === 'review');
  if (review === undefined) {
    throw new Error('missing review run');
  }
  return { db, notified, review, runtime, service, work };
}

// The service finishes run cards in the background; close after it settles.
async function closeWhenIdle(db: ReviewHarness['db']): Promise<void> {
  await waitFor(() => {
    const open: unknown = db
      .prepare("SELECT count(*) AS n FROM actions WHERE status IN ('pending', 'leased')")
      .get();
    return typeof open === 'object' && open !== null && 'n' in open && open.n === 0;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  db.close();
}

function launchesOf(runtime: FakeRuntime, stage: string): FakeRuntime['launches'] {
  return runtime.launches.filter((launch) => launch.stage === stage);
}

function taskRow(db: ReviewHarness['db'], task = '01'): Record<string, unknown> {
  const found: unknown = db
    .prepare(
      // The task as review leaves it: where it stands, and review's summary.
      `SELECT
         CASE WHEN status = 'active' AND stage = 'review' THEN 'reviewing'
              WHEN status = 'active' THEN 'working'
              ELSE status END AS status,
         coalesce(json_extract(summaries_json, '$.review.round'), 0) AS review_round,
         json_extract(summaries_json, '$.review.label') AS review_verdict,
         json_extract(summaries_json, '$.review.counts.findings') AS finding_count,
         json_extract(summaries_json, '$.review.counts.blocking') AS blocking_count
       FROM tasks WHERE task_id = ?`,
    )
    .get(task);
  if (typeof found !== 'object' || found === null) {
    throw new Error(`missing task ${task}`);
  }
  return { ...found };
}

function semanticRounds(db: ReviewHarness['db'], sessionId: string): Array<unknown> {
  return db
    .prepare('SELECT semantic_round FROM agent_runs WHERE session_id = ? ORDER BY sequence')
    .all(sessionId)
    .map((item) => (typeof item === 'object' && item !== null ? item.semantic_round : null));
}

test('an approving review marks the task done and launches one wrap-up run', async () => {
  const { db, review, runtime, service, work } = await reachReview();
  const approval = reviewOutput('approve', minorFinding);
  runtime.emit(review.runId, { kind: 'subagent_done', output: approval, usage: sampleUsage() });
  runtime.emit(review.runId, { kind: 'subagent_done', output: approval, usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('stage: wrapup'));
  await waitFor(() => launchesOf(runtime, 'wrapup').length > 0);
  const wrapups = launchesOf(runtime, 'wrapup');
  assert.equal(wrapups.length, 1);
  assert.equal(wrapups[0]?.model, 'work-model');
  assert.equal(wrapups[0]?.cwd, work.cwd);
  assert.match(wrapups[0]?.prompt ?? '', /factory-wrapup/);
  assert.match(wrapups[0]?.prompt ?? '', /Task 01 R1-2 \[minor\] Unclear name/);
  assert.deepEqual(taskRow(db), {
    blocking_count: 0,
    finding_count: 1,
    review_round: 1,
    review_verdict: 'approve',
    status: 'done',
  });
  const validation: unknown = db
    .prepare('SELECT status, validator_version FROM validation_runs WHERE run_id = ?')
    .get(review.runId);
  assert.deepEqual({ ...(validation ?? {}) }, { status: 'passed', validator_version: 'review.v1' });
  await closeWhenIdle(db);
});

test('a wrap-up pass whose branch shares no history with the target stops before it takes a baseline', async () => {
  const { db, review, runtime, service, work } = await reachReview();
  // A person rewrote the branch's history apart from the target's.
  const orphan = git(work.cwd, ['commit-tree', 'HEAD^{tree}', '-m', 'elsewhere']);
  git(work.cwd, ['update-ref', 'refs/heads/elsewhere', orphan]);
  git(work.cwd, ['symbolic-ref', TARGET_REF, 'refs/heads/elsewhere']);
  const approval = reviewOutput('approve', minorFinding);
  runtime.emit(review.runId, { kind: 'subagent_done', output: approval, usage: sampleUsage() });
  await waitFor(() => service.status('proj-123').includes('shares no history with the target'));
  assert.equal(launchesOf(runtime, 'wrapup').length, 0);
  await closeWhenIdle(db);
});

test('a review citing a line past the end of a file is corrected without spending a round', async () => {
  const { db, review, runtime } = await reachReview();
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve').replace('change.txt:1', 'change.txt:9'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const correction = launchesOf(runtime, 'review')[1];
  assert.equal(correction?.purpose, 'validation_correction');
  assert.match(correction?.prompt ?? '', /AC1 cites change\.txt:9, but change\.txt has 1 line\./);
  await closeWhenIdle(db);
});

// Each stage once per stretch, in order.
const stagesOf = (steps: Array<string>): Array<string | undefined> =>
  steps.map((step) => step.split('/')[0]).filter((step, index, steps) => step !== steps[index - 1]);

test('changes requested resume the same worker, then round 2 resumes the same reviewer', async () => {
  const { db, review, runtime, service, work } = await reachReview();
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('changes_requested', `${blockingFinding}\n\n${minorFinding}`),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'work').length === 2);
  const fix = launchesOf(runtime, 'work')[1];
  assert.equal(fix?.sessionId, work.sessionId);
  assert.equal(fix?.mode, 'resume');
  assert.equal(fix?.purpose, 'return_to_work');
  assert.equal(fix?.cwd, work.cwd);
  assert.match(fix?.prompt ?? '', /R1-1 \[major\] Filter resets on reload/);
  assert.doesNotMatch(fix?.prompt ?? '', /R1-2/);
  assert.match(service.status('proj-123'), /stage: work/);
  assert.equal(taskRow(db)['review_verdict'], 'changes_requested');
  await waitFor(() => service.status('proj-123').includes('Launched'));

  writeFileSync(path.join(work.cwd, 'change.txt'), 'stored\n');
  runtime.emit(fix?.runId ?? work.runId, {
    kind: 'subagent_done',
    output: 'stored the filter',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const second = launchesOf(runtime, 'review')[1];
  assert.equal(second?.sessionId, review.sessionId);
  assert.equal(second?.mode, 'resume');
  assert.match(second?.prompt ?? '', /Review round: 2/);
  assert.match(second?.prompt ?? '', /\+stored/);
  assert.match(
    second?.prompt ?? '',
    /Earlier blocking findings \(one Verification line each\):\n- R1-1 \[major\] Filter resets on reload/,
  );
  assert.doesNotMatch(second?.prompt ?? '', /addressed/);
  await waitFor(() => service.status('proj-123').includes('Launched'));

  runtime.emit(second?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve', 'none', 'Checked the diff.', ['R1-1']),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  assert.equal(taskRow(db)['review_round'], 2);

  // Status history replays the path, including the return to work.
  const history = (task: string | null) =>
    db
      .prepare('SELECT stage, status, ended_at FROM status_history WHERE task_id IS ? ORDER BY id')
      .all(task)
      .map((item) => `${String(item['stage'])}/${String(item['status'])}`)
      .filter((step, index, steps) => step !== steps[index - 1]);
  assert.deepEqual(stagesOf(history(null)), ['plan', 'work', 'review', 'work', 'review', 'wrapup']);
  const task = String(db.prepare('SELECT task_id FROM tasks').get()?.['task_id']);
  assert.deepEqual(stagesOf(history(task)), ['null', 'work', 'review', 'work', 'review', 'null']);
  assert.equal(history(task).at(-1), 'null/done');
  const open = db
    .prepare('SELECT count(*) AS n FROM status_history WHERE task_id IS ? AND ended_at IS NULL')
    .get(task);
  assert.equal(open?.['n'], 1);
  assert.match(
    String(db.prepare('SELECT factory_version FROM ticket_executions').get()?.['factory_version']),
    /^\d+\.\d+\.\d+/,
  );
  await closeWhenIdle(db);
});

test('the review round limit pauses with the blockers and a reply resumes the reviewer', async () => {
  const { db, notified, review, runtime, service } = await reachReview({
    limits: { reviewRounds: 1 },
  });
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('changes_requested', blockingFinding),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  const status = service.status('proj-123');
  assert.match(status, /stage: review/);
  assert.match(status, /Review round 1 of 1/);
  assert.match(status, /R1-1 \[major\]/);
  await waitFor(() => notified.some((message) => message.includes('Review round 1 of 1')));
  assert.equal(launchesOf(runtime, 'work').length, 1);
  assert.equal(taskRow(db)['status'], 'blocked');

  await service.command('reply proj-123 "Resetting is acceptable for this ticket."');
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const resumed = launchesOf(runtime, 'review')[1];
  assert.equal(resumed?.sessionId, review.sessionId);
  assert.equal(resumed?.mode, 'resume');
  assert.match(resumed?.prompt ?? '', /Resetting is acceptable/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  assert.equal(taskRow(db)['status'], 'reviewing');
  runtime.emit(resumed?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  await closeWhenIdle(db);
});

test('/factory return gives a task capped at the review round limit one more round, once', async () => {
  const { db, review, runtime, service, work } = await reachReview(
    { limits: { reviewRounds: 1 } },
    2,
  );
  const status = () => service.status('proj-123');
  const launched = () => waitFor(() => status().includes('Launched'));
  // Task 01 is approved; task 02 reaches the limit with one blocking finding.
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'work').length === 2);
  const second = launchesOf(runtime, 'work')[1];
  await launched();
  writeFileSync(path.join(work.cwd, 'show.txt'), 'visible\n');
  runtime.emit(second?.runId ?? work.runId, {
    kind: 'subagent_done',
    output: 'shown',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const capped = launchesOf(runtime, 'review')[1];
  await launched();
  runtime.emit(capped?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('changes_requested', `${blockingFinding}\n\n${minorFinding}`),
    usage: sampleUsage(),
  });
  await waitFor(() => status().includes('paused'));
  assert.match(status(), /Review round 1 of 1 for task 02/);
  assert.match(status(), /next: .*\/factory return proj-123\.md \["note"\]/);

  const execution = String(
    db.prepare('SELECT id FROM ticket_executions WHERE is_current = 1').get()?.['id'],
  );
  const loaded = loadSnapshotByExecution(db, executionId(execution));
  const key = loaded === null ? '' : ticketKeyOf(loaded);
  const sent = service.commands.returnToWork(key, 'Store it in the URL instead.', {
    actor: { client: 'dashboard', onBehalfOf: 'diego' },
    idempotencyKey: 'return-1',
  });
  assert.equal(sent.kind, 'accepted');
  await waitFor(() => launchesOf(runtime, 'work').length === 3);
  const fix = launchesOf(runtime, 'work')[2];
  assert.equal(fix?.sessionId, second?.sessionId);
  assert.equal(fix?.mode, 'resume');
  assert.equal(fix?.purpose, 'return_to_work');
  assert.match(fix?.prompt ?? '', /Review round 1 requested changes/);
  assert.match(fix?.prompt ?? '', /R1-1 \[major\] Filter resets on reload/);
  assert.doesNotMatch(fix?.prompt ?? '', /R1-2/);
  assert.match(fix?.prompt ?? '', /reached the round limit/);
  assert.match(fix?.prompt ?? '', /The owner's note: Store it in the URL instead\./);
  await launched();

  // Delivered again, by the same request or anew: still one round.
  const repeated = service.commands.returnToWork(key, 'Store it in the URL instead.', {
    actor: { client: 'dashboard', onBehalfOf: 'diego' },
    idempotencyKey: 'return-1',
  });
  assert.equal(repeated.kind, 'accepted');
  assert.match(await service.command('return proj-123'), /not paused at the review round limit/);
  assert.equal(launchesOf(runtime, 'work').length, 3);
  assert.deepEqual(
    db
      .prepare("SELECT actor, actor_on_behalf_of FROM events WHERE kind = 'return_to_work'")
      .all()
      .map((item) => ({ ...item })),
    [{ actor: 'dashboard', actor_on_behalf_of: 'diego' }],
  );
  // The earlier approval stands, and the limit is unchanged.
  assert.equal(taskRow(db, '01')['status'], 'done');
  assert.equal(taskRow(db, '01')['review_verdict'], 'approve');

  // The fix is validated and reviewed as usual; a finding still open pauses again.
  writeFileSync(path.join(work.cwd, 'show.txt'), 'visible in the URL\n');
  runtime.emit(fix?.runId ?? work.runId, {
    kind: 'subagent_done',
    output: 'kept it in the URL',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 3);
  const extra = launchesOf(runtime, 'review')[2];
  assert.equal(extra?.sessionId, capped?.sessionId);
  assert.match(extra?.prompt ?? '', /Review round: 2/);
  assert.match(extra?.prompt ?? '', /\+visible in the URL/);
  await launched();
  runtime.emit(extra?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('changes_requested', blockingFinding, 'Checked the diff.', [
      'R1-1',
    ]).replace('R1-1: fixed', 'R1-1: still_open'),
    usage: sampleUsage(),
  });
  await waitFor(() => status().includes('paused'));
  assert.match(status(), /Review round 2 \(limit 1\) for task 02/);
  assert.equal(launchesOf(runtime, 'work').length, 3);
  assert.equal(taskRow(db, '02')['status'], 'blocked');
  assert.equal(taskRow(db, '01')['status'], 'done');
  await closeWhenIdle(db);
});

test('/factory return answers only a review round limit pause', async () => {
  const { db, review, runtime, service } = await reachReview();
  assert.match(
    await service.command('return proj-123 "try again"'),
    /not paused at the review round limit/,
  );
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('blocked', 'none', 'The task file was not readable.'),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  assert.match(await service.command('return proj-123'), /not paused at the review round limit/);
  assert.equal(launchesOf(runtime, 'work').length, 1);
  await closeWhenIdle(db);
});

test('a malformed review resumes the reviewer without spending a round', async () => {
  const { db, review, runtime, service } = await reachReview({ limits: { reviewRounds: 1 } });
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: 'Looks good to me.',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const correction = launchesOf(runtime, 'review')[1];
  assert.equal(correction?.sessionId, review.sessionId);
  assert.equal(correction?.purpose, 'validation_correction');
  assert.match(correction?.prompt ?? '', /## Verdict is missing/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(correction?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  assert.deepEqual(semanticRounds(db, review.sessionId), [1, 1]);
  assert.equal(taskRow(db)['review_round'], 1);
  await closeWhenIdle(db);
});

test('the review correction limit pauses instead of resuming the reviewer again', async () => {
  const { db, review, runtime, service } = await reachReview({
    limits: { reviewCorrections: 1 },
  });
  runtime.emit(review.runId, { kind: 'subagent_done', output: 'fine', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  const correction = launchesOf(runtime, 'review')[1];
  runtime.emit(correction?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: 'still fine',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  assert.match(service.status('proj-123'), /still malformed after the correction limit/);
  assert.equal(launchesOf(runtime, 'review').length, 2);
  assert.equal(launchesOf(runtime, 'work').length, 1);
  await closeWhenIdle(db);
});

test('a crashed reviewer relaunches without spending a round', async () => {
  const { db, review, runtime, service } = await reachReview({ limits: { reviewRounds: 1 } });
  runtime.emit(review.runId, { kind: 'crashed', message: 'pane died' });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const retry = launchesOf(runtime, 'review')[1];
  assert.equal(retry?.purpose, 'infrastructure_retry');
  assert.equal(retry?.sessionId, review.sessionId);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(retry?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('changes_requested', blockingFinding),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  assert.deepEqual(semanticRounds(db, review.sessionId), [1, 1]);
  assert.equal(taskRow(db)['review_round'], 1);
  await closeWhenIdle(db);
});

test('a blocked verdict pauses the ticket and notifies the user', async () => {
  const { db, notified, review, runtime, service } = await reachReview();
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('blocked', 'none', 'The task file was not readable.'),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  assert.match(service.status('proj-123'), /The task file was not readable/);
  await waitFor(() => notified.some((message) => message.includes('The reviewer blocked task 01')));
  assert.equal(taskRow(db)['status'], 'blocked');
  assert.equal(taskRow(db)['review_verdict'], 'blocked');
  assert.equal(launchesOf(runtime, 'work').length, 1);
  assert.equal(launchesOf(runtime, 'wrapup').length, 0);
  await closeWhenIdle(db);
});

test('a reviewer caller_ping waits for the user and reply resumes the reviewer', async () => {
  const { db, review, runtime, service } = await reachReview();
  runtime.emit(review.runId, {
    kind: 'caller_ping',
    question: 'Is a reset on logout expected?',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
  assert.match(service.status('proj-123'), /stage: review/);
  assert.equal(taskRow(db)['status'], 'blocked');
  await service.command('reply proj-123 "Yes, logout clears it."');
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const resumed = launchesOf(runtime, 'review')[1];
  assert.equal(resumed?.sessionId, review.sessionId);
  assert.match(resumed?.prompt ?? '', /logout clears it/);
  assert.match(resumed?.prompt ?? '', /factory-review/);
  await waitFor(() => taskRow(db)['status'] === 'reviewing');
  await closeWhenIdle(db);
});

test('approving the first of two tasks starts the next ready task, then wrap-up', async () => {
  const { db, review, runtime, service, work } = await reachReview({}, 2);
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'work').length === 2);
  const next = launchesOf(runtime, 'work')[1];
  assert.notEqual(next?.sessionId, work.sessionId);
  assert.equal(next?.mode, 'launch');
  assert.match(next?.prompt ?? '', /Task: 02 Show the filter/);
  assert.match(service.status('proj-123'), /stage: work/);
  assert.equal(launchesOf(runtime, 'wrapup').length, 0);
  assert.equal(taskRow(db, '01')['status'], 'done');
  await waitFor(() => service.status('proj-123').includes('Launched'));

  writeFileSync(path.join(work.cwd, 'show.txt'), 'visible\n');
  runtime.emit(next?.runId ?? work.runId, {
    kind: 'subagent_done',
    output: 'shown',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const secondReview = launchesOf(runtime, 'review')[1];
  assert.notEqual(secondReview?.sessionId, review.sessionId);
  assert.match(secondReview?.prompt ?? '', /Review round: 1/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(secondReview?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  assert.equal(taskRow(db, '02')['status'], 'done');
  await closeWhenIdle(db);
});

test('a diff change during review validates the work again before another review', async () => {
  const { db, review, runtime, service, work } = await reachReview();
  writeFileSync(path.join(work.cwd, 'late.txt'), 'late edit\n');
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const fresh = launchesOf(runtime, 'review')[1];
  assert.equal(fresh?.sessionId, review.sessionId);
  assert.match(fresh?.prompt ?? '', /Review round: 1/);
  assert.match(fresh?.prompt ?? '', /late edit/);
  assert.equal(launchesOf(runtime, 'wrapup').length, 0);
  assert.equal(taskRow(db)['review_verdict'], null);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  await closeWhenIdle(db);
});

test('a second diff change in one review round pauses until retry', async () => {
  const { db, notified, review, runtime, service, work } = await reachReview();
  writeFileSync(path.join(work.cwd, 'late.txt'), 'late edit\n');
  runtime.emit(review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  const fresh = launchesOf(runtime, 'review')[1];

  writeFileSync(path.join(work.cwd, 'late.txt'), 'later edit\n');
  runtime.emit(fresh?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));
  const status = service.status('proj-123');
  assert.match(status, /worktree changed again while review round 1 of task 01/);
  await waitFor(() => notified.some((message) => message.includes('/factory retry')));
  assert.equal(launchesOf(runtime, 'review').length, 2);
  assert.equal(taskRow(db)['status'], 'blocked');
  assert.equal(taskRow(db)['review_verdict'], null);

  const reply = await service.command('reply proj-123 "go on"');
  assert.match(reply, /Retry with \/factory retry/);
  await service.command('retry proj-123');
  await waitFor(() => launchesOf(runtime, 'review').length === 3);
  const third = launchesOf(runtime, 'review')[2];
  assert.equal(third?.sessionId, review.sessionId);
  assert.match(third?.prompt ?? '', /Review round: 1/);
  assert.match(third?.prompt ?? '', /later edit/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(third?.runId ?? review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  assert.equal(taskRow(db)['review_round'], 1);
  await closeWhenIdle(db);
});

test('restart after a finished review records one verdict and launches one wrap-up', async () => {
  const { db, review, runtime, service } = await reachReview();
  const terminal = {
    kind: 'subagent_done' as const,
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  };
  applyControllerEvent(db, {
    dedupeKey: `runtime:${review.runId}:terminal`,
    event: { kind: 'runtime_terminal', runId: review.runId, terminal },
    ids: randomIds(),
    now: '2026-10-08T00:00:00.000Z',
    source: 'runtime',
  });
  applyControllerEvent(db, {
    dedupeKey: `runtime:${review.runId}:terminal`,
    event: { kind: 'runtime_terminal', runId: review.runId, terminal },
    ids: randomIds(),
    now: '2026-10-08T00:00:01.000Z',
    source: 'runtime',
  });
  await service.recover();
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  await service.recover();
  assert.equal(launchesOf(runtime, 'wrapup').length, 1);
  assert.equal(taskRow(db)['status'], 'done');
  await closeWhenIdle(db);
});

type WrapupHarness = ReviewHarness & { branch: string; wrapup: FakeRuntime['launches'][number] };

async function reachWrapup(
  config: Record<string, unknown> = {},
  codeHost?: () => CodeHost,
): Promise<WrapupHarness> {
  const harness = await reachReview(config, 1, codeHost);
  harness.runtime.emit(harness.review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve', minorFinding),
    usage: sampleUsage(20),
  });
  await waitFor(() => launchesOf(harness.runtime, 'wrapup').length === 1);
  await waitFor(() => harness.service.status('proj-123').includes('Launched'));
  const wrapup = launchesOf(harness.runtime, 'wrapup')[0];
  const found: unknown = harness.db
    .prepare('SELECT worktree_branch FROM ticket_executions WHERE is_current = 1')
    .get();
  const branch =
    typeof found === 'object' && found !== null && 'worktree_branch' in found
      ? String(found.worktree_branch)
      : '';
  if (wrapup === undefined) {
    throw new Error('missing wrap-up run');
  }
  return { ...harness, branch, wrapup };
}

function handoff(worktree: string, branch: string, files = ['change.txt']): string {
  return `## Outcome

The catalog keeps its filter.

## PR summary

Persist the filter.

## Files

${files.map((file) => `- \`${file}\``).join('\n')}

## Tests

No validation commands are configured.

## Issue checklist

none

## Decisions

none

## Operations

none

## Limitations

none

## Merge commands

git -C "${worktree}" add -- change.txt
git -C "${worktree}" commit -m "Persist the filter"
git merge --ff-only "${branch}"
`;
}

function executionRow(db: ReviewHarness['db']): Record<string, unknown> {
  const found: unknown = db
    .prepare('SELECT stage, status, finished_at FROM ticket_executions WHERE is_current = 1')
    .get();
  return typeof found === 'object' && found !== null ? { ...found } : {};
}

test('wrap-up launches from checked input with the tasks, findings, verification, and usage', async () => {
  const { db, wrapup } = await reachWrapup();
  assert.equal(wrapup.model, 'work-model');
  assert.equal(wrapup.purpose, 'initial');
  assert.match(wrapup.prompt, /factory-wrapup/);
  assert.match(wrapup.prompt, /- 01 Store the filter: done, review approve/);
  assert.match(wrapup.prompt, /Task 01 R1-2 \[minor\] Unclear name/);
  assert.match(wrapup.prompt, /Task 01 · diff: passed/);
  assert.match(wrapup.prompt, /^Review\s+1\s+20\s/m);
  assert.match(wrapup.prompt, /Models: plan work-model · work work-model · review review-model/);
  assert.doesNotMatch(wrapup.prompt, /^Wrap-up/m);
  // No codeHost block: pull requests default to on.
  assert.match(wrapup.prompt, /codeHost\.pullRequests: true/);
  const prepared: unknown = db
    .prepare(
      "SELECT status FROM actions WHERE kind = 'prepare_input' AND json_extract(payload_json, '$.stage') = 'wrapup'",
    )
    .get();
  assert.deepEqual({ ...(prepared ?? {}) }, { status: 'succeeded' });
  await closeWhenIdle(db);
});

test('a valid handoff is ready for handoff, opens both panes, and complete finishes it once', async () => {
  const { branch, db, notified, runtime, service, wrapup } = await reachWrapup();
  const terminal = {
    kind: 'subagent_done' as const,
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(30),
  };
  runtime.emit(wrapup.runId, terminal);
  runtime.emit(wrapup.runId, terminal);
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  await waitFor(() => runtime.panes.length === 2);
  const [session, diff] = runtime.panes;
  assert.equal(session?.name, '📦 proj-123');
  assert.equal(session?.target.kind, 'session');
  assert.equal(diff?.name, '🔀 proj-123');
  assert.equal(diff?.cwd, wrapup.cwd);
  assert.equal(diff?.target.kind, 'diff');
  if (diff?.target.kind === 'diff') {
    assert.match(readFileSync(diff.target.file, 'utf8'), /change\.txt/);
  }
  await waitFor(() => notified.some((message) => /^Wrap-up\s+1\s/m.test(message)));
  const notice = notified.find((message) => /^Wrap-up\s+1\s/m.test(message)) ?? '';
  assert.match(notice, /status: ready for handoff/);
  assert.match(notice, /next: \/factory complete proj-123\.md/);
  assert.match(notice, /^Total\s+4\s/m);
  const validation: unknown = db
    .prepare('SELECT status, validator_version FROM validation_runs WHERE run_id = ?')
    .get(wrapup.runId);
  assert.deepEqual({ ...(validation ?? {}) }, { status: 'passed', validator_version: 'wrapup.v2' });
  const sessionRow: unknown = db
    .prepare("SELECT status FROM agent_sessions WHERE stage = 'wrapup'")
    .get();
  assert.deepEqual({ ...(sessionRow ?? {}) }, { status: 'open' });
  assert.equal(launchesOf(runtime, 'wrapup').length, 1);

  assert.match(await service.command('start proj-123.md'), /ready for handoff/);
  assert.equal(executionRow(db)['status'], 'ready_for_handoff');
  assert.match(await service.command('complete proj-123.md'), /stage: done\nstatus: complete/);
  assert.equal(executionRow(db)['stage'], 'done');
  assert.notEqual(executionRow(db)['finished_at'], null);
  assert.match(await service.command('complete proj-123.md'), /already complete/);
  await closeWhenIdle(db);
});

test('a completed ticket keeps a worktree with uncommitted work and says why; factory cleanup removes it once that is resolved', async () => {
  const { branch, db, notified, runtime, service, wrapup } = await reachWrapup();
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  const codeRoot = path.resolve(wrapup.cwd, '../../..');
  const out: Array<string> = [];
  const io = { err: (line: string) => out.push(line), out: (line: string) => out.push(line) };
  // Not complete yet: its worktree serves the handoff and later feedback
  // rounds, so cleanup leaves it alone.
  assert.equal(await runCleanupCommand([], codeRoot, io), 0);
  assert.deepEqual(out, ['Nothing to clean up: 0 completed tickets checked.']);
  assert.equal(existsSync(wrapup.cwd), true);
  out.length = 0;
  // Pull requests are off: the ticket's change is still uncommitted when the
  // human completes it.
  assert.match(await service.command('complete proj-123.md'), /status: complete/);
  await waitFor(() => notified.some((message) => message.includes('kept worktree')));
  const card = notified.find((message) => message.includes('kept worktree')) ?? '';
  assert.match(card, /it has changes no commit holds: change\.txt/);
  assert.match(card, /kept branch factory\/.*: its worktree is kept/);
  assert.match(card, /run `factory cleanup`/);
  assert.equal(existsSync(path.join(wrapup.cwd, 'change.txt')), true);
  // Completing again runs the same cleanup, with the same outcome: no new card.
  assert.match(await service.command('complete proj-123.md'), /already complete/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(notified.filter((message) => message.includes('kept worktree')).length, 1);

  // The human commits the change elsewhere and drops it here; the branch
  // has no commits of its own.
  rmSync(path.join(wrapup.cwd, 'change.txt'));
  assert.equal(await runCleanupCommand(['--dry-run'], codeRoot, io), 0);
  assert.match(out.join('\n'), /would remove worktree .*; would remove branch factory\//);
  assert.equal(existsSync(wrapup.cwd), true);
  out.length = 0;
  assert.equal(await runCleanupCommand([], codeRoot, io), 0);
  assert.match(out.join('\n'), /proj-123: removed worktree .*; removed branch factory\//);
  assert.equal(existsSync(wrapup.cwd), false);
  out.length = 0;
  assert.equal(await runCleanupCommand([], codeRoot, io), 0);
  assert.deepEqual(out, ['Nothing to clean up: 1 completed ticket checked.']);
  await closeWhenIdle(db);
});

test('the diff pane shows the ticket’s changes, with wrap-up’s notes, after wrap-up commits them and opens the pull request', async () => {
  const url = 'https://github.com/geut/factory-skills/pull/7';
  let opened: PullRequestInfo | null = null;
  const bodies: Array<{ body: string; url: string }> = [];
  const { branch, db, runtime, service, wrapup } = await reachWrapup({}, () => ({
    ...codeHostWith('open', []),
    pullRequest: () => opened,
    setPullRequestBody: async (target, body) => {
      bodies.push({ body, url: target });
    },
  }));
  git(wrapup.cwd, ['add', '--', 'change.txt']);
  git(wrapup.cwd, ['commit', '-m', 'Persist the filter']);
  opened = {
    ...(codeHostWith('open', []).findPullRequest(branch) as PullRequestInfo),
    headSha: git(wrapup.cwd, ['rev-parse', 'HEAD']),
  };
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch)
      .replace('- `change.txt`', '- `change.txt` — holds the persisted filter')
      .replace(
        '## Decisions\n\nnone',
        '## Decisions\n\n- Wrote the filter to a file, not the URL (change.txt:1)',
      )
      .replace(/## Merge commands[\s\S]*$/, `## Merge commands\n\n${url}\n`),
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  // The handoff keeps the pull request's head, for a later round to find a
  // rebase by.
  assert.match(
    String(
      db.prepare('SELECT lifecycle_json FROM agent_runs WHERE id = ?').get(wrapup.runId)?.[
        'lifecycle_json'
      ],
    ),
    new RegExp(`"handoffHead":"${opened.headSha ?? ''}"`),
  );
  await waitFor(() => runtime.panes.length === 2);
  const diff = runtime.panes.find((pane) => pane.target.kind === 'diff');
  assert.equal(diff?.target.kind, 'diff');
  if (diff?.target.kind === 'diff') {
    assert.match(readFileSync(diff.target.file, 'utf8'), /\+\+\+ b\/change\.txt/);
    assert.deepEqual(JSON.parse(readFileSync(diff.target.notes ?? '', 'utf8')), {
      files: [
        {
          annotations: [
            { author: 'wrap-up', summary: 'holds the persisted filter' },
            {
              author: 'wrap-up',
              newRange: [1, 1],
              summary: 'Decision: Wrote the filter to a file, not the URL',
            },
          ],
          path: 'change.txt',
        },
      ],
      version: 1,
    });
  }
  // The factory then set the pull request's body from the handoff, in its voice.
  await waitFor(() => bodies.length === 1);
  assert.equal(bodies[0]?.url, url);
  assert.equal(
    bodies[0]?.body,
    [
      '## Summary',
      '',
      'Persist the filter.',
      '',
      '## Files',
      '',
      '- `change.txt` — holds the persisted filter',
      '',
      '## Tests',
      '',
      'No validation commands are configured.',
      '',
      '## Decisions',
      '',
      '- Wrote the filter to a file, not the URL (change.txt:1)',
      '',
      '---',
      '',
      'Opened by the factory for proj-123.',
      '',
    ].join('\n'),
  );
});

test('a failed handoff resumes the same wrap-up session with no correction limit', async () => {
  const { branch, db, runtime, service, wrapup } = await reachWrapup({
    limits: { infrastructureRetries: 1, workCorrections: 1 },
  });
  let current = wrapup;
  // Each attempt fails differently: the same failure twice pauses instead.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    runtime.emit(current.runId, {
      kind: 'subagent_done',
      output: handoff(wrapup.cwd, branch, ['change.txt', `ghost${attempt}.txt`]),
      usage: sampleUsage(10 * attempt),
    });
    await waitFor(() => launchesOf(runtime, 'wrapup').length === attempt + 1);
    const next = launchesOf(runtime, 'wrapup')[attempt];
    assert.equal(next?.sessionId, wrapup.sessionId);
    assert.equal(next?.mode, 'resume');
    assert.equal(next?.purpose, 'validation_correction');
    assert.equal(next?.cwd, wrapup.cwd);
    assert.match(
      next?.prompt ?? '',
      new RegExp(`## Files lists ghost${attempt}\\.txt, which did not change`),
    );
    assert.match(service.status('proj-123'), /stage: wrapup/);
    await waitFor(() => service.status('proj-123').includes('Launched'));
    current = next ?? current;
  }
  runtime.emit(current.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(40),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  // The resumed session reported 10, 20, 30, then 40 cumulative tokens: it
  // counts once at 40, not 100.
  const wrapupUsage: unknown = db
    .prepare(
      `SELECT sum(u.delta_tokens_input) AS delta FROM usage_snapshots AS u
       JOIN agent_sessions AS s ON s.id = u.session_id WHERE s.stage = 'wrapup'`,
    )
    .get();
  assert.deepEqual({ ...(wrapupUsage ?? {}) }, { delta: 40 });
  const execution: unknown = db
    .prepare('SELECT id FROM ticket_executions WHERE is_current = 1')
    .get();
  const rows = usageRows(
    db,
    executionId(
      typeof execution === 'object' && execution !== null && 'id' in execution
        ? String(execution.id)
        : '',
    ),
    { includeWrapup: true },
  );
  assert.deepEqual(
    rows.map((row) => [row.label, row.sessions, row.input]),
    [
      ['Plan', 1, 10],
      ['Work', 1, 10],
      ['Review', 1, 20],
      ['Wrap-up', 1, 40],
      ['Total', 4, 80],
    ],
  );
  await closeWhenIdle(db);
});

test('two tickets wrap up at the same time', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({ models: { review: 'review-model', work: 'work-model' } })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  writeFileSync(path.join(codeRoot, 'proj-456.md'), '# Remember the sort\n');
  const db = openStateDatabase(factoryRoot, { create: true });
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  await service.command('start proj-456.md');
  for (const directory of readdirSync(path.join(factoryRoot, 'tickets'))) {
    writePlanFiles(path.join(factoryRoot, 'tickets', directory), '01-task-store-filter.md');
  }
  const settle = async (
    stage: string,
    count: number,
    finish: (launch: FakeRuntime['launches'][number]) => string,
  ) => {
    await waitFor(
      () =>
        launchesOf(runtime, stage).length === count &&
        service.status('proj-123').includes('Launched') &&
        service.status('proj-456').includes('Launched'),
    );
    for (const launch of launchesOf(runtime, stage)) {
      runtime.emit(launch.runId, {
        kind: 'subagent_done',
        output: finish(launch),
        usage: sampleUsage(),
      });
    }
  };
  for (const launch of launchesOf(runtime, 'plan')) {
    runtime.emit(launch.runId, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  }
  await settle('work', 2, (launch) => {
    writeFileSync(path.join(launch.cwd, 'change.txt'), 'changed\n');
    return 'done';
  });
  await settle('review', 2, () => reviewOutput('approve'));
  await settle('wrapup', 2, (launch) => {
    const found: unknown = db
      .prepare('SELECT worktree_branch FROM ticket_executions WHERE worktree_path = ?')
      .get(launch.cwd);
    const branch =
      typeof found === 'object' && found !== null && 'worktree_branch' in found
        ? String(found.worktree_branch)
        : '';
    return handoff(launch.cwd, branch);
  });
  await waitFor(
    () =>
      service.status('proj-123').includes('ready_for_handoff') &&
      service.status('proj-456').includes('ready_for_handoff'),
  );
  await waitFor(() => runtime.panes.length === 4);
  assert.deepEqual(runtime.panes.map((pane) => pane.name).sort(), [
    '📦 proj-123',
    '📦 proj-456',
    '🔀 proj-123',
    '🔀 proj-456',
  ]);
  await closeWhenIdle(db);
});

test('a wrap-up question waits; reply resumes wrap-up in the worktree and survives a failed resume', async () => {
  const { db, runtime, service, wrapup } = await reachWrapup();
  runtime.emit(wrapup.runId, {
    kind: 'caller_ping',
    question: 'Should the handoff mention the migration?',
    usage: sampleUsage(),
  });
  await waitFor(() => service.status('proj-123').includes('waiting_for_user'));
  assert.match(service.status('proj-123'), /stage: wrapup/);
  runtime.failuresRemaining = 4;
  await service.command('reply proj-123 "Yes, mention it"');
  await waitFor(() => service.status('proj-123').includes('resume_failed'));
  runtime.failuresRemaining = 0;
  await service.command('retry proj-123');
  await waitFor(() =>
    launchesOf(runtime, 'wrapup').some((launch) => launch.prompt.includes('Yes, mention it')),
  );
  const resumed = launchesOf(runtime, 'wrapup').filter((launch) =>
    launch.prompt.includes('Yes, mention it'),
  );
  assert.equal(resumed.at(-1)?.sessionId, wrapup.sessionId);
  assert.equal(resumed.at(-1)?.cwd, wrapup.cwd);
  assert.match(resumed.at(-1)?.prompt ?? '', /factory-wrapup/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  await closeWhenIdle(db);
});

test('a pane that fails to open retries, and the handoff stands either way', async () => {
  const { branch, db, runtime, service, wrapup } = await reachWrapup();
  runtime.paneFailures = 1;
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(),
  });
  await waitFor(() => runtime.panes.length === 2);
  assert.equal(executionRow(db)['status'], 'ready_for_handoff');

  const second = await reachWrapup();
  second.runtime.paneFailures = 100;
  second.runtime.emit(second.wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(second.wrapup.cwd, second.branch),
    usage: sampleUsage(),
  });
  await waitFor(() => second.service.status('proj-123').includes('ready_for_handoff'));
  await waitFor(() => {
    const failed: unknown = second.db
      .prepare(
        "SELECT count(*) AS n FROM actions WHERE kind IN ('open_pane', 'open_diff') AND status = 'failed'",
      )
      .get();
    return typeof failed === 'object' && failed !== null && 'n' in failed && failed.n === 2;
  });
  assert.equal(executionRow(second.db)['status'], 'ready_for_handoff');
  assert.equal(second.runtime.panes.length, 0);
  await closeWhenIdle(db);
  await closeWhenIdle(second.db);
  assert.ok(service);
});

test('wrap-up input that fails its checks pauses, and retry prepares it again', async () => {
  const harness = await reachReview();
  const plan = path.join(path.dirname(harness.work.cwd), '..', 'tickets');
  const [ticket] = readdirSync(plan);
  const planFile = path.join(plan, ticket ?? '', 'plan.md');
  const saved = readFileSync(planFile, 'utf8');
  rmSync(planFile);
  harness.runtime.emit(harness.review.runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });
  await waitFor(() => harness.service.status('proj-123').includes('paused'));
  assert.match(harness.service.status('proj-123'), /plan\.md is missing/);
  assert.match(harness.service.status('proj-123'), /next: \/factory retry proj-123\.md/);
  assert.equal(launchesOf(harness.runtime, 'wrapup').length, 0);
  writeFileSync(planFile, saved);
  await harness.service.command('retry proj-123');
  await waitFor(() => launchesOf(harness.runtime, 'wrapup').length === 1);
  await waitFor(() => harness.service.status('proj-123').includes('Launched'));
  await closeWhenIdle(harness.db);
});

test('restart validates a finished wrap-up once and opens its panes once', async () => {
  const { branch, db, runtime, service, wrapup } = await reachWrapup();
  const terminal = {
    kind: 'subagent_done' as const,
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(),
  };
  for (const now of ['2026-10-10T00:00:00.000Z', '2026-10-10T00:00:01.000Z']) {
    applyControllerEvent(db, {
      dedupeKey: `runtime:${wrapup.runId}:terminal`,
      event: { kind: 'runtime_terminal', runId: wrapup.runId, terminal },
      ids: randomIds(),
      now,
      source: 'runtime',
    });
  }
  await service.recover();
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  await waitFor(() => runtime.panes.length === 2);
  await service.recover();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(runtime.panes.length, 2);
  const validations: unknown = db
    .prepare('SELECT count(*) AS n FROM validation_runs WHERE run_id = ?')
    .get(wrapup.runId);
  assert.deepEqual({ ...(validations ?? {}) }, { n: 1 });
  await closeWhenIdle(db);
});

test('QA corrects its own output, returns a failing product to work, then hands review the tested diff', async () => {
  const qa = {
    commands: [
      {
        argv: [
          process.execPath,
          '-e',
          "process.exit(require('node:fs').existsSync('product-ok.txt') ? 0 : 1)",
        ],
        name: 'e2e',
      },
    ],
    enabled: true,
  };
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      models: { review: 'review-model', work: 'work-model' },
      stages: { qa },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const db = openStateDatabase(factoryRoot, { create: true });
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  const directory = ticketDir(factoryRoot);
  writePlanFiles(directory, '01-task-store-filter.md');
  const nth = (stage: string, index: number) => {
    const found = launchesOf(runtime, stage)[index];
    if (found === undefined) {
      throw new Error(`missing ${stage} run ${index + 1}`);
    }
    return found;
  };
  runtime.emit(nth('plan', 0).runId, {
    kind: 'subagent_done',
    output: 'files',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'work').length === 1);
  const work = launchesOf(runtime, 'work')[0];
  if (work === undefined) {
    throw new Error('missing work run');
  }
  writeFileSync(path.join(work.cwd, 'change.txt'), 'changed\n');
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });

  // QA is asked to prove AC1, then corrected for the files it did not write.
  await waitFor(() => launchesOf(runtime, 'qa').length === 1);
  const first = nth('qa', 0);
  assert.match(first.prompt, /AC1: The filter survives a reload\./);
  assert.equal(first.cwd, work.cwd);
  runtime.emit(first.runId, { kind: 'subagent_done', output: 'tested', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'qa').length === 2);
  const correction = launchesOf(runtime, 'qa')[1];
  assert.match(correction?.prompt ?? '', /test-plan\.md is missing/);
  assert.match(correction?.prompt ?? '', /AC1 \(The filter survives a reload\.\) has no test/);

  // Now complete: the product still fails the e2e command, so work gets it back.
  const qaDir = path.join(directory, 'qa', '01');
  mkdirSync(path.join(qaDir, 'screenshots'), { recursive: true });
  writeFileSync(
    path.join(qaDir, 'test-plan.md'),
    '| AC | Test | Screenshot |\n| --- | --- | --- |\n| AC1 | e2e › AC1: filter survives a reload | screenshots/ac1.png |\n',
  );
  writeFileSync(path.join(qaDir, 'ledger.md'), '- Mobile layouts are not covered.\n');
  writeFileSync(path.join(qaDir, 'screenshots', 'ac1.png'), 'png');
  writeFileSync(path.join(work.cwd, 'filter.e2e.txt'), 'AC1 test\n');
  runtime.emit(nth('qa', 1).runId, {
    kind: 'subagent_done',
    output: 'tested',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'work').length === 2);
  const returned = launchesOf(runtime, 'work')[1];
  assert.equal(returned?.mode, 'resume');
  assert.match(returned?.prompt ?? '', /QA round 1 requested changes/);
  assert.match(returned?.prompt ?? '', /e2e \(.*\) failed/);

  // Work fixes the product; QA runs again on the same session and passes.
  writeFileSync(path.join(work.cwd, 'product-ok.txt'), 'ok\n');
  runtime.emit(nth('work', 1).runId, {
    kind: 'subagent_done',
    output: 'fixed',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'qa').length === 3);
  const again = launchesOf(runtime, 'qa')[2];
  assert.equal(again?.mode, 'resume');
  assert.match(again?.prompt ?? '', /QA round: 2/);
  // The worker's reply from this round, not "none".
  assert.match(again?.prompt ?? '', /Worker summary:\nfixed\n/);
  runtime.emit(nth('qa', 2).runId, {
    kind: 'subagent_done',
    output: 'passed',
    usage: sampleUsage(),
  });

  // Review is given the diff QA left, tests included.
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  const review = launchesOf(runtime, 'review')[0];
  assert.match(review?.prompt ?? '', /filter\.e2e\.txt/);
  assert.match(review?.prompt ?? '', /screenshot AC1: passed/);
  assert.match(review?.prompt ?? '', /Validation:\nQA:\n- test plan: passed/);
  assert.match(review?.prompt ?? '', /Worker summary:\nfixed\n\nQA summary:\npassed/);
  runtime.emit(nth('review', 0).runId, {
    kind: 'subagent_done',
    output: reviewOutput('approve'),
    usage: sampleUsage(),
  });

  // Wrap-up is told about the screenshot for the pull request.
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 1);
  assert.match(
    launchesOf(runtime, 'wrapup')[0]?.prompt ?? '',
    /QA screenshots[\s\S]*Task 01 screenshot AC1: .*qa\/01\/screenshots\/ac1\.png/,
  );
  await closeWhenIdle(db);
});

// A code host whose pull request for the ticket's branch is in `state`, or
// that finds none when `state` is null.
function codeHostWith(
  state: PullRequestInfo['state'] | null,
  found: Array<string>,
  reviews?: PullRequestOutcome['reviews'],
): CodeHost {
  const pullRequest = (branch: string): PullRequestInfo => ({
    author: 'dpaez',
    body: '',
    closedAt: state === 'open' ? null : '2026-10-16T09:00:00Z',
    headBranch: branch,
    headSha: null,
    mergedAt: state === 'merged' ? '2026-10-16T09:00:00Z' : null,
    number: 7,
    openedAt: '2026-10-15T10:00:00Z',
    state: state ?? 'open',
    title: 'Persist the filter',
    url: 'https://github.com/geut/factory-skills/pull/7',
  });
  return {
    commentOnPullRequest: async () => undefined,
    findPullRequest: (branch) => {
      found.push(branch);
      return state === null ? null : pullRequest(branch);
    },
    kind: 'github',
    pullRequest: () => null,
    pullRequestFeedback: () => ({ items: [], skipped: [], truncated: false }),
    pullRequestOutcome: (current) => ({
      commits: [{ committedAt: '2026-10-15T12:00:00Z', sha: 'abc' }],
      pullRequest: current,
      reviews: reviews ?? [
        {
          author: 'reviewer',
          authorType: 'human',
          commitSha: 'abc',
          hasBody: true,
          id: 'R1',
          state: 'changes_requested',
          submittedAt: '2026-10-15T13:00:00Z',
        },
      ],
    }),
    setPullRequestBody: async () => undefined,
    verifyWebhook: () => false,
  };
}

async function handedOff(
  state: PullRequestInfo['state'] | null,
  reviews?: PullRequestOutcome['reviews'],
) {
  const found: Array<string> = [];
  const harness = await reachWrapup({}, () => codeHostWith(state, found, reviews));
  harness.runtime.emit(harness.wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(harness.wrapup.cwd, harness.branch),
    usage: sampleUsage(30),
  });
  await waitFor(() => harness.service.status('proj-123').includes('ready_for_handoff'));
  return { ...harness, found };
}

test('sync finds a merged pull request by branch, records it, and completes the ticket', async () => {
  const { branch, db, found, service } = await handedOff('merged');
  const result = await service.syncPullRequests();
  assert.deepEqual(result, { errors: [], synced: 1 });
  assert.deepEqual(found, [branch]);
  assert.match(service.status('proj-123'), /done\/complete|status: complete/);
  assert.deepEqual(
    { ...db.prepare('SELECT state, merged_at FROM pull_requests').get() },
    { merged_at: '2026-10-16T09:00:00Z', state: 'merged' },
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM pull_request_reviews').get()?.['n'], 1);
  assert.equal(
    db.prepare("SELECT actor FROM events WHERE kind = 'complete'").get()?.['actor'],
    'code-host',
  );
  assert.deepEqual(await service.syncPullRequests(), { errors: [], synced: 0 });
  await closeWhenIdle(db);
});

test('sync cancels a ticket whose pull request was closed without merging', async () => {
  const { db, service } = await handedOff('closed');
  await service.syncPullRequests();
  assert.deepEqual(
    { ...db.prepare('SELECT stage, status, status_reason_code FROM ticket_executions').get() },
    { stage: 'done', status: 'cancelled', status_reason_code: 'pull_request_closed' },
  );
  await closeWhenIdle(db);
});

test('sync leaves an open pull request waiting at handoff', async () => {
  const { db, service } = await handedOff('open');
  assert.deepEqual(await service.syncPullRequests(), { errors: [], synced: 1 });
  assert.match(service.status('proj-123'), /ready_for_handoff/);
  assert.notEqual(
    db.prepare('SELECT last_synced_at FROM pull_requests').get()?.['last_synced_at'],
    null,
  );
  await closeWhenIdle(db);
});

test('a webhook about a ticket pull request completes it like a sync would', async () => {
  const { branch, db, service } = await handedOff('merged');
  const ticket = await service.pullRequestChanged({
    author: 'dpaez',
    body: '',
    closedAt: '2026-10-16T09:00:00Z',
    headBranch: branch,
    headSha: null,
    mergedAt: '2026-10-16T09:00:00Z',
    number: 7,
    openedAt: null,
    state: 'merged',
    title: 'Persist the filter',
    url: 'https://github.com/geut/factory-skills/pull/7',
  });
  assert.match(ticket ?? '', /^proj-123-[0-9a-f]{8}$/);
  await waitFor(() => service.status('proj-123').includes('complete'));
  assert.equal(
    await service.pullRequestChanged({
      author: null,
      body: '',
      closedAt: null,
      headBranch: 'someone/else',
      headSha: null,
      mergedAt: null,
      number: 9,
      openedAt: null,
      state: 'open',
      title: 'Persist the filter',
      url: 'https://github.com/geut/factory-skills/pull/9',
    }),
    null,
  );
  await closeWhenIdle(db);
});

const review = (
  id: string,
  author: string,
  authorType: 'bot' | 'human',
  state: PullRequestOutcome['reviews'][number]['state'],
  commitSha: string,
  hasBody = true,
) => ({ author, authorType, commitSha, hasBody, id, state, submittedAt: '2026-10-15T13:00:00Z' });

test('external review rounds count commits that drew pushback, split human and bot', async () => {
  const { db, service } = await handedOff('merged', [
    review('R1', 'reviewer', 'human', 'changes_requested', 'c1'),
    review('R2', 'reviewer', 'human', 'commented', 'c1'),
    review('R3', 'coderabbitai[bot]', 'bot', 'commented', 'c2'),
    review('R4', 'coderabbitai[bot]', 'bot', 'commented', 'c3', false),
    review('R5', 'dpaez', 'human', 'commented', 'c4'),
    review('R6', 'reviewer', 'human', 'approved', 'c5'),
  ]);
  await service.syncPullRequests();
  const [ticket] = ticketFacts(db, { now: new Date().toISOString() });
  assert.equal(ticket?.outcome, 'merged');
  // c1 drew both a request for changes and a comment: it counts as changes requested.
  assert.deepEqual(ticket?.externalReviewRounds, {
    bot: 1,
    changesRequested: 1,
    commented: 1,
    human: 1,
    total: 2,
  });
  assert.equal(
    ticket?.configuration,
    'plan=work-model · medium review=review-model · high work=work-model · medium wrapup=work-model · medium',
  );
  const summary = summarize(ticketFacts(db, { now: new Date().toISOString() }));
  assert.equal(summary.mergeRate, 1);
  assert.equal(summary.externalReviewRounds.median, 2);
  assert.ok(ticket !== undefined && ticket.leadMs !== null && ticket.factoryMs !== null);
  await closeWhenIdle(db);
});

test('external review rounds split commits that drew changes requested from those that only drew comments', async () => {
  const { db, service } = await handedOff('merged', [
    review('R1', 'reviewer', 'human', 'changes_requested', 'c1'),
    review('R2', 'reviewer', 'human', 'commented', 'c2'),
  ]);
  await service.syncPullRequests();
  const facts = ticketFacts(db, { now: new Date().toISOString() });
  assert.deepEqual(facts[0]?.externalReviewRounds, {
    bot: 0,
    changesRequested: 1,
    commented: 1,
    human: 2,
    total: 2,
  });
  const summary = summarize(facts);
  assert.equal(summary.externalReviewRounds.changesRequested, 1);
  assert.equal(summary.externalReviewRounds.commented, 1);
  await closeWhenIdle(db);
});

// A row's token categories, in input, output, cache read, cache write order.
function categories(row: TokenCategories | undefined) {
  return [row?.tokensInput, row?.tokensOutput, row?.tokensCacheRead, row?.tokensCacheWrite];
}

test('stats facts break tokens into input, output, cache read, and cache write, and leave unknown usage null', async () => {
  const { branch, db, runtime, service, wrapup } = await reachWrapup();
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: {
      ...zeroUsage(),
      cacheReadTokens: 11,
      cacheWriteTokens: 13,
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 36,
    },
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  const [ticket] = ticketFacts(db, { now: new Date().toISOString() });
  const execution = ticket?.execution ?? '';
  const wrapupRun = () => runFacts(db, [execution]).find((run) => run.run === wrapup.runId);
  const stage = () =>
    stageMeasures(runFacts(db, [execution])).find((row) => row.stage === 'wrapup');
  // The categories are disjoint, so they add up to the run's tokens.
  assert.deepEqual(categories(wrapupRun()), [5, 7, 11, 13]);
  assert.equal(wrapupRun()?.tokens, 36);
  assert.deepEqual(categories(stage()), [5, 7, 11, 13]);
  assert.equal(stage()?.tokens, 36);
  assert.equal(
    categories(ticket).reduce((sum: number, value) => sum + (value ?? 0), 0),
    ticket?.tokens,
  );

  // A run whose usage was never recorded has no categories, not zeros.
  db.prepare('DELETE FROM usage_snapshots WHERE run_id = ?').run(wrapup.runId);
  assert.deepEqual(categories(wrapupRun()), [null, null, null, null]);
  assert.deepEqual(categories(stage()), [null, null, null, null]);
  await closeWhenIdle(db);
});

test('a ticket finished without a known pull request is unknown: no merge rate, but its cost counts', async () => {
  const { db, service } = await handedOff(null);
  assert.deepEqual(await service.syncPullRequests(), { errors: [], synced: 0 });
  await service.command('complete proj-123');
  const facts = ticketFacts(db, { now: new Date().toISOString() });
  assert.equal(facts[0]?.outcome, 'unknown');
  assert.equal(facts[0]?.interventions.manualCompletes, 1);
  const summary = summarize(facts);
  assert.equal(summary.mergeRate, null);
  assert.equal(summary.outcomes.unknown, 1);
  // The fake runtime reports tokens and no cost; both are totalled.
  assert.equal(summary.tokens, facts[0]?.tokens);
  assert.ok(summary.tokens > 0);

  const stages = stageMeasures(
    runFacts(
      db,
      facts.map((item) => item.execution),
    ),
  );
  const review = stages.find((row) => row.stage === 'review');
  assert.equal(review?.model, 'review-model');
  assert.equal(review?.firstPassAcceptance, 1);
  assert.equal(review?.reviewRoundsPerTask, 1);
  await closeWhenIdle(db);
});

test('the stats routes answer for the factory, and the export is NDJSON', async () => {
  const { db, service } = await handedOff('merged');
  await service.syncPullRequests();
  const server = createServer(
    createRouter({
      context: {
        backlog: null,
        commandProgress: null,
        commands: unusedCommands,
        db,
        events: null,
        factoryConfig: null,
        instanceId: 'test',
        openapi: () => ({ openapi: '3.1.0' }),
        pullRequestFormat: null,
        saveCommunication: null,
        trackerInventory: null,
        updater: null,
        updates: null,
        webhooks: null,
      },
      routes: apiRoutes,
      validateResponses: true,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
  const summary = (await (await fetch(`${base}/v1/stats/summary`)).json()) as {
    definitions: string;
    factoryId: string;
    factoryVersions: Array<string>;
    outcomes: { merged: number };
  };
  assert.equal(summary.definitions, 'stats.v1');
  assert.match(summary.factoryId, /^[0-9a-f-]{36}$/);
  assert.equal(summary.outcomes.merged, 1);
  assert.equal(summary.factoryVersions.length, 1);
  for (const route of ['stages', 'configurations', 'tickets']) {
    assert.equal((await fetch(`${base}/v1/stats/${route}`)).status, 200, route);
  }
  const later = await (await fetch(`${base}/v1/stats/summary?from=2999-01-01T00:00:00Z`)).json();
  assert.equal((later as { started: number }).started, 0);
  const exported = await fetch(`${base}/v1/stats/export`);
  assert.equal(exported.headers.get('content-type'), 'application/x-ndjson');
  const lines = (await exported.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { factoryId: string; type: string });
  // Each line is exactly the schema the OpenAPI document publishes for it.
  for (const line of lines) {
    (line.type === 'ticket' ? StatsExportTicketLine : StatsExportRunLine).strict().parse(line);
  }
  assert.equal(lines.filter((line) => line.type === 'ticket').length, 1);
  assert.ok(lines.filter((line) => line.type === 'run').length > 1);
  assert.ok(lines.every((line) => line.factoryId === summary.factoryId));
  server.close();
  await closeWhenIdle(db);
});

test('each ticket runs in its own tab, which closes when the ticket finishes', async () => {
  const { db, runtime, service } = await handedOff('merged');
  const tabs = new Set(runtime.launches.map((launch) => launch.tab?.key));
  assert.equal(tabs.size, 1);
  assert.match([...tabs][0] ?? '', /^proj-123-[0-9a-f]{8}$/);
  assert.ok(runtime.panes.every((pane) => pane.tab?.key === [...tabs][0]));
  assert.deepEqual(runtime.closedTabs, []);
  await service.syncPullRequests();
  assert.deepEqual(runtime.closedTabs, [...tabs]);
  await closeWhenIdle(db);
});

test('stopping a work agent pauses the ticket, and a reply resumes the same session with the answer', async () => {
  const { runtime, service, workRunId } = await reachWork();
  const work = runtime.launches.find((launch) => launch.runId === workRunId);
  const stopped = service.commands.stopRun(workRunId, {
    actor: { client: 'dashboard', onBehalfOf: 'diego' },
    idempotencyKey: null,
  });
  assert.equal(stopped.kind, 'accepted');
  assert.match(service.status('proj-123'), /paused/);
  assert.match(service.status('proj-123'), /stopped by a person/);
  await waitFor(() => runtime.interrupted.includes(workRunId));
  // The closed pane's exit arrives later and is ignored.
  runtime.emit(workRunId, { kind: 'pane_killed', message: 'pane closed' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(service.status('proj-123'), /paused/);
  // Repeating the stop returns its first result; stopping a finished run is refused.
  const again = service.commands.stopRun(workRunId, { actor: null, idempotencyKey: null });
  assert.equal(
    again.kind === 'accepted' ? again.revision : null,
    stopped.kind === 'accepted' ? stopped.revision : undefined,
  );
  const planRun = runtime.launches.find((launch) => launch.stage === 'plan')?.runId ?? workRunId;
  const finished = service.commands.stopRun(planRun, { actor: null, idempotencyKey: null });
  assert.equal(finished.kind === 'refused' ? finished.reason : 'accepted', 'invalid_state');

  const before = runtime.launches.length;
  await service.command('reply proj-123 "Keep the filter in the URL instead"');
  await waitFor(() => runtime.launches.length === before + 1);
  const resumed = runtime.launches.at(-1);
  assert.equal(resumed?.sessionId, work?.sessionId);
  assert.equal(resumed?.mode, 'resume');
  assert.match(resumed?.prompt ?? '', /Keep the filter in the URL instead/);
  assert.match(await service.command('stop nope'), /No factory execution matches nope/);
});

test('a reply whose input fails pauses with one open question, and a retry carries the answer', async () => {
  const { factoryRoot, runtime, service, workRunId } = await reachWork();
  service.commands.stopRun(workRunId, { actor: null, idempotencyKey: null });
  // Make the reply's input check fail: the task is no longer the paused one.
  const db = openStateDatabase(factoryRoot);
  db.prepare("UPDATE tasks SET status = 'active'").run();
  await service.command('reply proj-123 "Keep the filter in the URL instead"');
  await waitFor(() =>
    service.status('proj-123').includes('not the selected dependency-ready task'),
  );
  assert.match(service.status('proj-123'), /status: paused/);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM attention_requests WHERE status IN ('open', 'answered', 'resuming')",
      )
      .get()?.['n'],
    1,
  );
  db.prepare("UPDATE tasks SET status = 'blocked'").run();
  db.close();
  const before = runtime.launches.length;
  await service.command('retry proj-123');
  await waitFor(() => runtime.launches.length === before + 1);
  assert.match(runtime.launches.at(-1)?.prompt ?? '', /Keep the filter in the URL instead/);
});

test('cancelling a running ticket closes its panes and tab and leaves its worktree and branch', async () => {
  const { factoryRoot, runtime, service, workCwd, workRunId } = await reachWork();
  const answer = await service.command('cancel proj-123 "Not needed anymore"');
  assert.match(answer, /cancelled/);
  await waitFor(() => runtime.interrupted.includes(workRunId));
  assert.equal(runtime.closedTabs.length, 1);
  assert.ok(existsSync(workCwd));
  const branch = spawnSync('git', ['-C', workCwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  }).stdout.trim();
  assert.match(branch, /proj-123/);

  // The closed pane's exit arrives later and is ignored.
  runtime.emit(workRunId, { kind: 'pane_killed', message: 'pane closed' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const db = openStateDatabase(factoryRoot);
  assert.deepEqual(
    {
      ...db
        .prepare('SELECT stage, status, status_reason_code, status_reason FROM ticket_executions')
        .get(),
    },
    {
      stage: 'done',
      status: 'cancelled',
      status_reason: 'Not needed anymore',
      status_reason_code: 'cancelled_by_actor',
    },
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM actions WHERE status IN ('pending', 'leased')").get()?.[
      'n'
    ],
    0,
  );
  assert.equal(ticketFacts(db, { now: new Date().toISOString() })[0]?.outcome, 'cancelled');
  db.close();
  assert.match(await service.command('reply proj-123 "too late"'), /not waiting for a reply/);
  assert.match(await service.command('cancel proj-123'), /is cancelled/);
});

test('rerunning a cancelled ticket starts generation 2 on a new branch, and generation 1 stays readable', async () => {
  const { factoryRoot, runtime, service } = await reachWork();
  await service.command('cancel proj-123');
  const before = runtime.launches.length;
  const answer = await service.command('rerun proj-123');
  assert.match(answer, /Planning queued|stage: plan/);
  await waitFor(() => runtime.launches.length === before + 1);
  const plan = runtime.launches.at(-1);
  assert.equal(plan?.stage, 'plan');
  assert.equal(plan?.mode, 'launch');

  const db = openStateDatabase(factoryRoot);
  const generations = db
    .prepare(
      'SELECT generation, status, is_current, factory_dir FROM ticket_executions ORDER BY generation',
    )
    .all()
    .map((item) => [
      item['generation'],
      item['status'],
      item['is_current'],
      String(item['factory_dir']),
    ]);
  assert.equal(generations.length, 2);
  assert.deepEqual(generations[0]?.slice(0, 3), [1, 'cancelled', 0]);
  assert.deepEqual(generations[1]?.slice(0, 3), [2, 'active', 1]);
  assert.match(String(generations[1]?.[3]), /\/r2$/);
  const ticket = String(db.prepare('SELECT id FROM tickets').get()?.['id']);
  assert.equal(loadGeneration(db, ticketId(ticket), 1)?.execution.status, 'cancelled');

  // Plan generation 2 so it prepares its own worktree and branch.
  const directory = String(generations[1]?.[3]);
  writePlanFiles(directory, '01-task-store-filter.md');
  runtime.emit(plan?.runId ?? runId('none'), {
    kind: 'subagent_done',
    output: 'files',
    usage: sampleUsage(),
  });
  await waitFor(() => runtime.launches.filter((launch) => launch.stage === 'work').length === 2);
  const branches = db
    .prepare('SELECT worktree_branch FROM ticket_executions ORDER BY generation')
    .all()
    .map((item) => String(item['worktree_branch']));
  assert.match(branches[0] ?? '', /^factory\/proj-123-[0-9a-f]{8}$/);
  assert.match(branches[1] ?? '', /^factory\/proj-123-[0-9a-f]{8}-r2$/);
  const worktrees = db
    .prepare('SELECT worktree_path FROM ticket_executions ORDER BY generation')
    .all()
    .map((item) => String(item['worktree_path']));
  // Every generation's worktree sits in the factory root's worktrees directory.
  assert.equal(path.dirname(worktrees[1] ?? ''), path.dirname(worktrees[0] ?? ''));
  assert.equal(path.basename(path.dirname(worktrees[1] ?? '')), 'worktrees');
  db.close();

  assert.match(
    await service.command('rerun proj-123'),
    /only a complete, cancelled, or failed ticket can be rerun/,
  );
});

test('the work prompt lists every check work validation runs', async () => {
  const { runtime } = await reachWork();
  const prompt = runtime.launches.find((launch) => launch.stage === 'work')?.prompt ?? '';
  assert.match(prompt, /Work validation checks that:/);
  assert.match(prompt, /- the worktree has a change/);
  assert.match(prompt, /- nothing is committed: HEAD stays at the base commit/);
  assert.doesNotMatch(prompt, /git diff --check/);
});

// A code root whose origin is one commit ahead of its local main.
function behindOrigin(): { codeRoot: string; factoryRoot: string; tip: string } {
  const { codeRoot, factoryRoot } = repo();
  const remote = path.join(codeRoot, '..', `${path.basename(codeRoot)}-origin.git`);
  roots.push(remote);
  git(codeRoot, ['clone', '--bare', '--quiet', codeRoot, remote]);
  git(codeRoot, ['remote', 'add', 'origin', remote]);
  const other = path.join(codeRoot, '..', `${path.basename(codeRoot)}-other`);
  roots.push(other);
  git(codeRoot, ['clone', '--quiet', remote, other]);
  writeFileSync(path.join(other, 'merged.md'), '# merged elsewhere\n');
  git(other, ['add', 'merged.md']);
  git(other, ['commit', '-m', 'merged elsewhere']);
  git(other, ['push', '--quiet', 'origin', 'main']);
  const tip = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).stdout;
  return { codeRoot, factoryRoot, tip: tip.trim() };
}

function headOf(cwd: string, ref = 'HEAD'): string {
  return spawnSync('git', ['rev-parse', ref], { cwd, encoding: 'utf8' }).stdout.trim();
}

test('a ticket plans and works from the remote tip, and the code root stays where it was', async () => {
  const { codeRoot, factoryRoot, tip } = behindOrigin();
  const localMain = headOf(codeRoot);
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  assert.match(await service.command('start proj-123.md'), /Started proj-123\./);
  const plan = runtime.launches.find((launch) => launch.stage === 'plan');
  assert.ok(plan, 'expected a plan launch');
  assert.equal(plan.cwd.includes(`${path.sep}worktrees${path.sep}`), true);
  assert.equal(headOf(plan.cwd), tip);
  assert.equal(existsSync(path.join(plan.cwd, 'merged.md')), true);
  assert.match(plan.prompt, new RegExp(`Factory root: ${factoryRoot}`));
  // The person's checkout did not move.
  assert.equal(headOf(codeRoot), localMain);
  assert.equal(existsSync(path.join(codeRoot, 'merged.md')), false);

  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  runtime.emit(plan.runId, { kind: 'subagent_done', output: 'Planned.', usage: sampleUsage() });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  const work = runtime.launches.find((launch) => launch.stage === 'work');
  assert.equal(work?.cwd, plan.cwd);
  // Work validation holds HEAD at the base it started from: the remote tip.
  assert.match(work?.prompt ?? '', /HEAD stays at the base commit/);
  assert.equal(headOf(work?.cwd ?? ''), tip);
});

test('an unreachable remote stops the ticket before planning, and retry tries again', async () => {
  const { codeRoot, factoryRoot } = repo();
  const missing = path.join(codeRoot, '..', `${path.basename(codeRoot)}-gone.git`);
  git(codeRoot, ['remote', 'add', 'origin', missing]);
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  await waitFor(() => service.status('proj-123').includes('next: /factory retry'));
  assert.match(service.status('proj-123'), /Cannot read the default branch of origin/);
  assert.equal(runtime.launches.length, 0);

  roots.push(missing);
  git(codeRoot, ['clone', '--bare', '--quiet', codeRoot, missing]);
  await service.command('retry proj-123');
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'plan'));
});

// A started ticket whose FACTORY.json sets up each worktree.
async function startedWithSetup(setup: Array<{ argv: Array<string>; name: string }>) {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({ models: { review: 'review-model', work: 'work-model' }, worktree: { setup } })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  return { codeRoot, factoryRoot, runtime, service };
}

test('worktree setup runs in the new worktree before its first agent', async () => {
  const { factoryRoot, runtime } = await startedWithSetup([
    { argv: ['sh', '-c', 'echo installed > .setup-done'], name: 'install' },
  ]);
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'plan'));
  const plan = runtime.launches.find((launch) => launch.stage === 'plan');
  assert.equal(readFileSync(path.join(plan?.cwd ?? '', '.setup-done'), 'utf8'), 'installed\n');

  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  runtime.emit(plan?.runId ?? runId('missing'), {
    kind: 'subagent_done',
    output: 'files written',
    usage: sampleUsage(),
  });
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'work'));
  assert.equal(runtime.launches.find((launch) => launch.stage === 'work')?.cwd, plan?.cwd);
});

test('a failing worktree setup stops the ticket with its output, and retry reuses the worktree', async () => {
  const flag = path.join(mkdtempSync(path.join(tmpdir(), 'factory-setup-')), 'ok');
  const { runtime, service } = await startedWithSetup([
    {
      argv: ['sh', '-c', `test -f '${flag}' || { echo registry unreachable; exit 3; }`],
      name: 'install',
    },
  ]);
  // A failed setup fails the worktree step, which takes a retry.
  await waitFor(() => service.status('proj-123').includes('next: /factory retry'));
  const paused = service.status('proj-123');
  assert.match(paused, /Worktree setup install .* exited with code 3/);
  assert.match(paused, /registry unreachable/);
  assert.equal(runtime.launches.length, 0);

  writeFileSync(flag, '');
  await service.command('retry proj-123');
  await waitFor(() => runtime.launches.some((launch) => launch.stage === 'plan'));
});

test('a ticket keeps the communication settings it started with; a later ticket takes the new ones', async () => {
  const { codeRoot, factoryRoot } = repo();
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  writeFileSync(path.join(codeRoot, 'proj-124.md'), '# Sort the list\n');
  const service = createFactoryService({
    codeRoot,
    factoryRoot,
    github,
    runtime: new FakeRuntime(),
  });
  await service.command('start proj-123.md');
  const saved = writeCommunication(factoryRoot, {
    tone: 'terse',
    verbosity: 'minimal',
    voice: 'developer',
  });
  assert.equal(saved.kind, 'ok');
  await service.command('start proj-124.md');
  const db = openStateDatabase(factoryRoot);
  const communication = (title: string) =>
    JSON.parse(
      String(
        db
          .prepare(
            `SELECT e.policy_json FROM ticket_executions e JOIN tickets t ON t.id = e.ticket_id WHERE t.title = ?`,
          )
          .get(title)?.['policy_json'],
      ),
    ).communication;
  assert.deepEqual(communication('Remember the filter'), {
    tone: 'succinct, technical, to the point',
    verbosity: 'full',
    voice: 'factory',
  });
  assert.deepEqual(communication('Sort the list'), {
    tone: 'terse',
    verbosity: 'minimal',
    voice: 'developer',
  });
  db.close();
});

// A code host whose open pull request has one review thread to address.
test('a wrap-up pass paused on the target’s files after an authorized rebase carries over with retry --rebased, and the next round starts', async () => {
  const harness = await reachWrapup({ limits: { feedbackRounds: 1 } }, () =>
    codeHostWithFeedback([]),
  );
  const { branch, db, runtime, service, work, wrapup } = harness;
  // Only a paused or failed pass is carried over, and a dry run is of one.
  assert.match(
    await service.command('retry proj-123 --rebased'),
    /proj-123 is wrapup\/active; --rebased carries over a wrap-up pass that is paused, failed, or waiting for you\./,
  );
  assert.match(
    await service.command('retry proj-123 --dry-run'),
    /^Usage: \/factory retry <ticket> \[--rebased \[--dry-run\]\]$/,
  );
  const codeRoot = path.resolve(wrapup.cwd, '../../..');
  const branched = String(
    db.prepare('SELECT worktree_base_sha FROM ticket_executions WHERE is_current = 1').get()?.[
      'worktree_base_sha'
    ],
  );
  // The target moves on by 40 files, and a person rebases the ticket onto it.
  mkdirSync(path.join(codeRoot, 'upstream'));
  for (let index = 0; index < 40; index += 1) {
    writeFileSync(path.join(codeRoot, `upstream/file${index}.ts`), `${index}\n`);
  }
  git(codeRoot, ['add', 'upstream']);
  git(codeRoot, ['commit', '-qm', 'upstream']);
  git(work.cwd, ['stash', '-q', '-u']);
  git(work.cwd, ['rebase', '-q', 'main']);
  git(work.cwd, ['stash', 'pop', '-q']);
  // The pass started before passes kept their compare base: its baseline was
  // taken against where the ticket branched.
  const legacy = {
    ...captureWrapupState({
      baseBranch: 'main',
      baseSha: branched,
      branch,
      codeRoot,
      factoryRoot: path.resolve(wrapup.cwd, '../..'),
      ticketDir: String(
        db.prepare('SELECT factory_dir FROM ticket_executions WHERE is_current = 1').get()?.[
          'factory_dir'
        ],
      ),
      worktree: work.cwd,
    }),
    boxes: [],
  };
  const { compareBase: _dropped, ...withoutBase } = legacy;
  db.prepare(
    "UPDATE agent_runs SET lifecycle_json = json_set(lifecycle_json, '$.baseline', ?) WHERE id = ?",
  ).run(JSON.stringify(withoutBase), wrapup.runId);
  // Its validation demands every upstream file, and the agent cannot list
  // them as its own: the pass pauses.
  const output = handoff(wrapup.cwd, branch);
  runtime.emit(wrapup.runId, { kind: 'subagent_done', output, usage: sampleUsage(30) });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 2);
  assert.match(
    launchesOf(runtime, 'wrapup')[1]?.prompt ?? '',
    /## Files does not list changed path upstream\/file0\.ts/,
  );
  runtime.emit(launchesOf(runtime, 'wrapup')[1]?.runId ?? wrapup.runId, {
    kind: 'subagent_done',
    output,
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('paused'));

  // A dry run says what would change, and changes nothing.
  const preview = await service.command('retry proj-123 --rebased --dry-run');
  assert.match(preview, /dropped as the target's own \(40\): upstream\/file0\.ts/);
  assert.match(preview, /kept \(1\): change\.txt/);
  assert.match(preview, /Nothing changed\./);
  assert.match(service.status('proj-123'), /paused/);

  // Carried over, the pass validates with the ticket's own path only.
  assert.match(await service.command('retry proj-123 --rebased'), /status: ready_for_handoff/);
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  // The ticket's events keep the pass as it was, for the record, with what
  // carrying it over changed.
  const recorded: unknown = JSON.parse(
    String(
      db.prepare("SELECT payload_json FROM events WHERE kind = 'wrapup_pass_carried'").get()?.[
        'payload_json'
      ],
    ),
  );
  assert.ok(typeof recorded === 'object' && recorded !== null);
  assert.ok('previousBaseline' in recorded && 'carried' in recorded);
  assert.equal(JSON.parse(String(recorded.previousBaseline)).compareBase, undefined);
  assert.deepEqual(
    { ...(recorded.carried as object) },
    {
      compareBase: git(codeRoot, ['rev-parse', 'main']),
      dropped: 40,
      head: legacy.head,
      kept: 1,
      previousCompareBase: null,
      previousHead: legacy.head,
      previousRoundStart: null,
      roundStart: null,
    },
  );
  // The pass's first run keeps the baseline it started with.
  assert.match(
    String(
      db.prepare('SELECT lifecycle_json FROM agent_runs WHERE id = ?').get(wrapup.runId)?.[
        'lifecycle_json'
      ],
    ),
    /upstream\/file0\.ts/,
  );
  // And the pull request's feedback starts the next round.
  await service.syncPullRequests();
  git(work.cwd, ['add', '-A']);
  git(work.cwd, ['commit', '-q', '-m', 'Persist the filter']);
  assert.match(await service.command('feedback proj-123'), /stage: work/);
  await closeWhenIdle(db);
});

function codeHostWithFeedback(sinces: Array<string>): CodeHost {
  const found: Array<string> = [];
  const host = codeHostWith('open', found);
  return {
    ...host,
    pullRequest: (url) => ({
      ...(host.findPullRequest('factory/proj-123') ?? noPullRequest()),
      url,
    }),
    pullRequestFeedback: (pullRequest, seen) => {
      sinces.push(pullRequest.url);
      const items: PullRequestFeedback['items'] = [
        {
          commentIds: ['501'],
          comments: [
            {
              author: 'reviewer',
              body: 'Name the flag after what it keeps.',
              createdAt: '2026-10-16T11:00:00Z',
              id: '501',
              url: 'https://github.com/geut/factory-skills/pull/7#discussion_r1',
            },
          ],
          kind: 'thread',
          line: 1,
          path: 'change.txt',
          ref: 'r501',
          threadId: 'PRRT_1',
        },
      ];
      return {
        items: items.filter((item) => item.commentIds.some((id) => !seen.has(id))),
        skipped: skippedByFake.filter((item) => !seen.has(item.id)),
        truncated: false,
      };
    },
  };
}

const skippedByFake: Array<SkippedFeedback> = [
  { author: 'coderabbitai', id: '502', kind: 'review', url: null },
];

function noPullRequest(): never {
  throw new Error('the fake code host has no pull request');
}

// A ticket handed off as wrap-up hands one off with pull requests on: its
// work committed and pushed, the pull request's head the worktree's. Then the
// code root's main gains `upstream`.
async function handedOffThenUpstream(upstream: string) {
  let worktree = '';
  const harness = await reachWrapup({}, () => {
    const host = codeHostWithFeedback([]);
    // The pull request follows the branch, as a push makes it.
    return {
      ...host,
      pullRequest: async (url: string) => {
        const found = await host.pullRequest(url);
        return found === null || worktree === ''
          ? found
          : {
              ...found,
              headBranch: git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']),
              headSha: git(worktree, ['rev-parse', 'HEAD']),
            };
      },
    };
  });
  const { branch, runtime, service, work, wrapup } = harness;
  worktree = work.cwd;
  git(work.cwd, ['add', '-A']);
  git(work.cwd, ['commit', '-q', '-m', 'Persist the filter']);
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch).replace(
      /## Merge commands[\s\S]*$/,
      '## Merge commands\n\nhttps://github.com/geut/factory-skills/pull/7\n',
    ),
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));

  const codeRoot = path.resolve(wrapup.cwd, '../../..');
  writeFileSync(path.join(codeRoot, upstream), 'upstream\n');
  git(codeRoot, ['add', upstream]);
  git(codeRoot, ['commit', '-qm', 'upstream']);
  return harness;
}

function roundTask(factoryRoot: string): string {
  return readFileSync(path.join(ticketDir(factoryRoot), 'feedback', '1', 'task.md'), 'utf8');
}

test('a rebase that resolved a conflict after the handoff becomes an item of the next round, with what it changed', async () => {
  const harness = await handedOffThenUpstream('change.txt');
  const { db, service, work } = harness;
  // The pull request conflicts; a person rebases and resolves it.
  spawnSync('git', ['-c', 'commit.gpgsign=false', 'rebase', '-q', 'main'], { cwd: work.cwd });
  writeFileSync(path.join(work.cwd, 'change.txt'), 'changed and upstream\n');
  git(work.cwd, ['add', 'change.txt']);
  git(work.cwd, ['-c', 'core.editor=true', 'rebase', '--continue']);
  assert.match(await service.command('feedback proj-123'), /stage: work/);
  const factoryRoot = path.resolve(work.cwd, '../..');
  const task = roundTask(factoryRoot);
  assert.match(
    task,
    /^- \[ \] F2: the branch's history changed since the handoff: Since the handoff at [0-9a-f]{12}, the branch was rebased, and the rebase changed a commit: "Persist the filter"\.$/m,
  );
  assert.match(task, /```diff\n[\s\S]*changed and upstream[\s\S]*```/);
  // The round's card names it beside the reviewer's comment.
  assert.ok(
    harness.notified.some((card) => /item: F2 factory · note: Since the handoff at/.test(card)),
  );
  await closeWhenIdle(db);
});

test('a clean rebase after the handoff adds nothing to the next round', async () => {
  const harness = await handedOffThenUpstream('other.txt');
  const { db, service, work } = harness;
  git(work.cwd, ['-c', 'commit.gpgsign=false', 'rebase', '-q', 'main']);
  assert.match(await service.command('feedback proj-123'), /stage: work/);
  const task = roundTask(path.resolve(work.cwd, '../..'));
  assert.doesNotMatch(task, /history changed since the handoff/);
  assert.doesNotMatch(task, /^- \[ \] F2/m);
  await closeWhenIdle(db);
});

test('a feedback round takes the pull request feedback back through work, review, and wrap-up', async () => {
  const sinces: Array<string> = [];
  const harness = await reachWrapup({ limits: { feedbackRounds: 1 } }, () =>
    codeHostWithFeedback(sinces),
  );
  const { branch, db, runtime, service, work, wrapup } = harness;
  // Not at handoff yet: no round.
  assert.match(
    await service.command('feedback proj-123'),
    /proj-123 is wrapup\/active, not ready for handoff/,
  );
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  await service.syncPullRequests();
  // The first handoff opened the session and diff panes. Say the person closed
  // the diff pane and Herdr gave its id to a pane of their own.
  await waitFor(() => runtime.panes.length === 2);
  const [sessionPane, diffPane] = ['pane-1', 'pane-2'];
  runtime.paneProcesses.set(diffPane, [{ marker: 'their own shell', pid: 1 }]);
  // Wrap-up committed and pushed the first pass; the round starts on top.
  git(work.cwd, ['add', '-A']);
  git(work.cwd, ['commit', '-q', '-m', 'Persist the filter']);

  const started = await service.command('feedback proj-123 "Also mention the flag in the README."');
  assert.match(started, /stage: work/);
  await waitFor(() => launchesOf(runtime, 'work').length === 2);
  const roundWork = launchesOf(runtime, 'work')[1];
  // The round's card lists its items, for every Pi session.
  const roundCard =
    harness.notified.find((card) => card.includes('feedback round 1 · 2 items')) ?? '';
  assert.match(roundCard, /item: F1 reviewer · change\.txt:1: Name the flag after what it keeps\./);
  assert.match(roundCard, /item: F2 operator · note: Also mention the flag in the README\./);
  assert.match(roundCard, /Full text: .*feedback\/1\/task\.md/);
  assert.equal(roundWork?.cwd, work.cwd);
  // Its report answers the round's items, and the planned task's answered none.
  assert.deepEqual(roundWork?.report, { feedbackItems: ['F1', 'F2'] });
  assert.deepEqual(work.report, { feedbackItems: [] });
  // The round's agent finds its round's start, the pull request's head, in
  // the worktree's own ref, and the target beside it.
  assert.equal(git(work.cwd, ['rev-parse', ROUND_BASE_REF]), git(work.cwd, ['rev-parse', 'HEAD']));
  // The round closes the earlier handoff's own pane, and only that one.
  await waitFor(() => runtime.closedPanes.length > 0);
  assert.deepEqual(runtime.closedPanes, [sessionPane]);
  assert.match(roundWork?.prompt ?? '', /Task: F1 Feedback round 1/);
  assert.match(
    roundWork?.prompt ?? '',
    /This task is feedback round 1 on the ticket's pull request/,
  );
  assert.match(
    roundWork?.prompt ?? '',
    /edit factory state\.\nIn this feedback round, the report's feedback_responses answer each item of the task file once/,
  );
  // Deduped per execution, so a rerun's round 1 is a new round.
  const execution = String(
    db.prepare('SELECT id FROM ticket_executions WHERE is_current = 1').get()?.['id'],
  );
  assert.equal(
    String(
      db.prepare("SELECT dedupe_key FROM events WHERE kind = 'feedback'").get()?.['dedupe_key'],
    ),
    `feedback:${execution}:1`,
  );
  // The feedback of the ticket's own pull request.
  assert.deepEqual(sinces, ['https://github.com/geut/factory-skills/pull/7']);
  const factoryDir = String(
    db.prepare('SELECT factory_dir FROM ticket_executions WHERE is_current = 1').get()?.[
      'factory_dir'
    ],
  );
  const taskFile = path.join(factoryDir, 'feedback', '1', 'task.md');
  const task = readFileSync(taskFile, 'utf8');
  assert.match(task, /^qa: none$/m);
  assert.match(task, /^- \[ \] F1: review thread on `change.txt:1` \(reviewer\): Name the flag/m);
  assert.match(task, /^- \[ \] F2: the operator's note: Also mention the flag in the README\.$/m);
  assert.match(task, /- 1 from coderabbitai: not a collaborator/);
  // The controller keeps each item's place and first line on task F1.
  const stored: unknown = JSON.parse(
    String(
      db.prepare("SELECT feedback_json FROM tasks WHERE task_id = 'F1'").get()?.['feedback_json'],
    ),
  );
  assert.deepEqual(stored, {
    dismissed: [],
    items: [
      {
        author: 'reviewer',
        id: 'F1',
        kind: 'thread',
        location: 'change.txt:1',
        ref: 'r501',
        summary: 'Name the flag after what it keeps.',
        url: 'https://github.com/geut/factory-skills/pull/7#discussion_r1',
      },
      {
        author: 'operator',
        id: 'F2',
        kind: 'note',
        location: null,
        ref: null,
        summary: 'Also mention the flag in the README.',
        url: null,
      },
    ],
    pullRequestUrl: 'https://github.com/geut/factory-skills/pull/7',
    round: 1,
    skipped: [{ author: 'coderabbitai', kind: 'review', url: null }],
    taken: ['501', '502'],
  });

  // The worker's answers are asked for, not checked: a reply that answers one
  // item, or none, goes on to review, which judges every item.
  await waitFor(() => service.status('proj-123').includes('Launched'));
  writeFileSync(path.join(work.cwd, 'flag.txt'), 'keepFilter\n');
  runtime.emit(roundWork?.runId ?? runId('missing'), {
    kind: 'subagent_done',
    output:
      '## Status\n\nready_for_review\n\n## Feedback responses\n\n- F1: addressed — renamed the flag\n',
    usage: sampleUsage(40),
  });

  // Review sees the round, then wrap-up starts again in its own session.
  await waitFor(() => launchesOf(runtime, 'review').length === 2);
  const roundReview = launchesOf(runtime, 'review')[1];
  assert.match(roundReview?.prompt ?? '', /This task is feedback round 1/);
  assert.match(roundReview?.prompt ?? '', /AC1: F1: review thread on `change.txt:1`/);
  assert.match(roundReview?.prompt ?? '', /Give each item its Verification line/);
  assert.equal(launchesOf(runtime, 'work').length, 2);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(roundReview?.runId ?? runId('missing'), {
    kind: 'subagent_done',
    output: reviewOutput('approve', 'none', 'Checked the round.', ['AC2']),
    usage: sampleUsage(20),
  });
  await waitFor(() => launchesOf(runtime, 'wrapup').length === 2);
  const roundWrapup = launchesOf(runtime, 'wrapup')[1];
  assert.equal(roundWrapup?.sessionId, wrapup.sessionId);
  assert.equal(roundWrapup?.mode, 'resume');
  assert.match(roundWrapup?.prompt ?? '', /This wrap-up closes feedback round 1 \(task F1\)/);
  await waitFor(() => service.status('proj-123').includes('Launched'));
  runtime.emit(roundWrapup?.runId ?? runId('missing'), {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch, ['change.txt', 'flag.txt']),
    usage: sampleUsage(40),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  // The round's handoff opens a fresh session and diff pane, on the session's model.
  await waitFor(() => runtime.panes.length === 4);
  const reopened = runtime.panes[2]?.target;
  assert.equal(reopened?.kind === 'session' ? reopened.model : null, 'work-model');
  // The round's diff pane shows only what the round changed.
  const roundDiff = runtime.panes[3]?.target;
  const roundPatch = roundDiff?.kind === 'diff' ? readFileSync(roundDiff.file, 'utf8') : '';
  assert.match(roundPatch, /\+\+\+ b\/flag\.txt/);
  assert.doesNotMatch(roundPatch, /change\.txt/);
  assert.match(runtime.panes[2]?.marker ?? '', /^handoff:/);
  assert.equal(
    String(db.prepare("SELECT status FROM tasks WHERE task_id = 'F1'").get()?.['status']),
    'done',
  );
  // The limit is one round here.
  assert.match(
    await service.command('feedback proj-123 "more"'),
    /proj-123 has had 1 feedback round, the limit \(limits\.feedbackRounds\)/,
  );
  // Round 1 took the thread and saw the skipped comment: nothing is pending.
  assert.match(await service.command('feedback proj-123 --list'), /Nothing pending on .*pull\/7/);
  await closeWhenIdle(db);
});

test('a retried feedback round with the same Idempotency-Key gets the round it started', async () => {
  const harness = await reachWrapup({}, () => codeHostWithFeedback([]));
  const { branch, db, runtime, service, wrapup } = harness;
  runtime.emit(wrapup.runId, {
    kind: 'subagent_done',
    output: handoff(wrapup.cwd, branch),
    usage: sampleUsage(30),
  });
  await waitFor(() => service.status('proj-123').includes('ready_for_handoff'));
  await service.syncPullRequests();
  const key = String(
    db.prepare('SELECT factory_dir FROM ticket_executions WHERE is_current = 1').get()?.[
      'factory_dir'
    ],
  )
    .split('/')
    .at(-1);
  const options = { actor: null, idempotencyKey: 'retry-me' };
  const request = { note: null, only: null, skip: [] };
  const first = await service.commands.feedback(key ?? '', request, options);
  assert.equal(first.kind, 'accepted');
  // The response was lost; the client sends the same request again.
  const again = await service.commands.feedback(key ?? '', request, options);
  assert.equal(again.kind, 'accepted', again.kind === 'refused' ? again.message : '');
  assert.equal(
    again.kind === 'accepted' && first.kind === 'accepted' ? again.revision : null,
    first.kind === 'accepted' ? first.revision : null,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM tasks WHERE task_id LIKE 'F%'").get()?.['n'],
    1,
  );
  // Another key is a new request, refused while the round runs.
  const other = await service.commands.feedback(key ?? '', request, {
    ...options,
    idempotencyKey: 'other',
  });
  assert.match(other.kind === 'refused' ? other.message : '', /not ready for handoff/);
  await closeWhenIdle(db);
});

// A selection that proposes no focused tests.
const defaultSelection = { mode: 'default' as const, reason: 'no focused tests' };

// A ticket whose worker is at work, with one validation command that counts
// its runs in `counter`, and does `extra` too.
async function workWithCountedValidation(extra = '', stages?: Record<string, unknown>) {
  const { codeRoot, factoryRoot } = repo();
  const counter = path.join(codeRoot, '..', `${path.basename(codeRoot)}-runs.txt`);
  roots.push(counter);
  writeFileSync(
    path.join(factoryRoot, 'FACTORY.json'),
    `${JSON.stringify({
      models: { review: 'review-model', work: 'work-model' },
      ...(stages === undefined ? {} : { stages }),
      validation: {
        work: {
          commands: [
            { argv: ['sh', '-c', `echo run >> ${JSON.stringify(counter)}${extra}`], name: 'tests' },
          ],
        },
      },
    })}\n`,
  );
  writeFileSync(path.join(codeRoot, 'proj-123.md'), '# Remember the filter\n');
  const db = openStateDatabase(factoryRoot, { create: true });
  const runtime = new FakeRuntime();
  const service = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await service.command('start proj-123.md');
  writePlanFiles(ticketDir(factoryRoot), '01-task-store-filter.md');
  const planRun = runtime.launches[0]?.runId;
  if (planRun === undefined) {
    throw new Error('missing plan run');
  }
  runtime.emit(planRun, { kind: 'subagent_done', output: 'files', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'work').length === 1);
  const work = launchesOf(runtime, 'work')[0];
  if (work === undefined) {
    throw new Error('missing work run');
  }
  await waitFor(() => service.status('proj-123').includes('Launched'));
  writeFileSync(path.join(work.cwd, 'change.txt'), 'changed\n');
  const execution = String(
    db.prepare('SELECT id FROM ticket_executions WHERE is_current = 1').get()?.['id'],
  );
  const loaded = loadSnapshotByExecution(db, executionId(execution));
  const key = loaded === null ? '' : ticketKeyOf(loaded);
  const token = ticketToken(ticketTokenSecret(factoryRoot), execution);
  const runs = () =>
    existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0;
  return { codeRoot, db, factoryRoot, key, runs, runtime, service, token, work };
}

test('a pass the worker asked for is reused by its submission when nothing changed', async () => {
  const { db, key, runs, runtime, service, token, work } = await workWithCountedValidation();
  const asked = await service.commands.requestWorkValidation(key, token, defaultSelection);
  assert.equal(asked.kind, 'validated');
  assert.ok(
    asked.kind === 'validated' &&
      asked.evidence.passed &&
      asked.evidence.reusable &&
      asked.attached,
  );
  assert.equal(runs(), 1);
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  // The commands did not run again; the check says it is reused, and how.
  assert.equal(runs(), 1);
  const check: unknown = db
    .prepare(
      "SELECT json_extract(details_json, '$.details') AS details FROM validation_checks WHERE name = 'tests' ORDER BY rowid DESC LIMIT 1",
    )
    .get();
  assert.match(
    String((check as { details?: unknown } | undefined)?.details),
    /^reused: ran at .* in this run, on the same inputs \(fingerprint [0-9a-f]{12}\); /,
  );
  // Stats: the commands ran once, at the request, and the submission reused it.
  const took = asked.kind === 'validated' ? (asked.evidence.checks[0]?.durationMs ?? 0) : -1;
  const [ticket] = ticketFacts(db, { now: new Date().toISOString() });
  assert.deepEqual(ticket?.workValidation, {
    ranMs: took,
    requested: 1,
    reused: 1,
    reusedMs: took,
    submissions: 1,
  });
  await closeWhenIdle(db);
});

test('any change after the requested pass, or a failed one, runs the commands again at submission', async () => {
  const changed = await workWithCountedValidation();
  await changed.service.commands.requestWorkValidation(
    changed.key,
    changed.token,
    defaultSelection,
  );
  writeFileSync(path.join(changed.work.cwd, 'another.txt'), 'new\n');
  changed.runtime.emit(changed.work.runId, {
    kind: 'subagent_done',
    output: 'stored it',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(changed.runtime, 'review').length === 1);
  assert.equal(changed.runs(), 2);
  const [ticket] = ticketFacts(changed.db, { now: new Date().toISOString() });
  assert.deepEqual(
    { ...ticket?.workValidation, ranMs: 0 },
    { ranMs: 0, requested: 1, reused: 0, reusedMs: 0, submissions: 1 },
  );
  await closeWhenIdle(changed.db);

  const failing = await workWithCountedValidation('; exit 1');
  const asked = await failing.service.commands.requestWorkValidation(
    failing.key,
    failing.token,
    defaultSelection,
  );
  assert.ok(asked.kind === 'validated' && !asked.evidence.passed);
  failing.runtime.emit(failing.work.runId, {
    kind: 'subagent_done',
    output: 'stored it',
    usage: sampleUsage(),
  });
  // Never reused as a pass: it runs again, fails again, and the worker is corrected.
  await waitFor(() => launchesOf(failing.runtime, 'work').length === 2);
  assert.equal(failing.runs(), 2);
  await closeWhenIdle(failing.db);
});

test('a command that changes files leaves nothing to reuse', async () => {
  const { db, key, runs, runtime, service, token, work } = await workWithCountedValidation(
    `; echo formatted >> ${JSON.stringify('formatted.txt')}`,
  );
  const asked = await service.commands.requestWorkValidation(key, token, defaultSelection);
  assert.ok(asked.kind === 'validated' && asked.evidence.passed && !asked.evidence.reusable);
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  await waitFor(() => runs() === 2);
  await closeWhenIdle(db);
});

test('only the ticket’s token, while its worker runs, and one request at a time', async () => {
  const { db, key, runtime, service, token, work } = await workWithCountedValidation('; sleep 1');
  const wrong = await service.commands.requestWorkValidation(key, 'f'.repeat(64), defaultSelection);
  assert.deepEqual(wrong.kind === 'refused' ? wrong.reason : null, 'unauthorized');
  // Two at once: the second is refused while the first runs.
  const [first, second] = await Promise.all([
    service.commands.requestWorkValidation(key, token, defaultSelection),
    service.commands.requestWorkValidation(key, token, defaultSelection),
  ]);
  assert.equal(first.kind, 'validated');
  assert.match(second.kind === 'refused' ? second.message : '', /already running/);
  // The result is kept on the run, for a restart to find.
  assert.match(
    String(
      db.prepare('SELECT lifecycle_json FROM agent_runs WHERE id = ?').get(work.runId)?.[
        'lifecycle_json'
      ],
    ),
    /"requestedValidation":\{.*"passed":true,"reusable":true/,
  );
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  // No worker runs now: nothing to validate for.
  const late = await service.commands.requestWorkValidation(key, token, defaultSelection);
  assert.match(late.kind === 'refused' ? late.message : '', /has no work run running/);
  await closeWhenIdle(db);
});

test('a requested pass survives a restart: the new server reuses it at submission', async () => {
  const { codeRoot, db, factoryRoot, key, runs, service, token, work } =
    await workWithCountedValidation();
  const asked = await service.commands.requestWorkValidation(key, token, defaultSelection);
  assert.ok(asked.kind === 'validated' && asked.evidence.passed && asked.attached);
  // The worker finishes while the server is down; the next one validates it.
  applyControllerEvent(db, {
    dedupeKey: `runtime:${work.runId}:terminal`,
    event: {
      kind: 'runtime_terminal',
      runId: work.runId,
      terminal: { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() },
    },
    ids: randomIds(),
    now: '2026-11-26T00:00:00.000Z',
    source: 'runtime',
  });
  const runtime = new FakeRuntime();
  const restarted = createFactoryService({ codeRoot, db, factoryRoot, github, runtime });
  await restarted.recover();
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  assert.equal(runs(), 1);
  await closeWhenIdle(db);
});

test('QA’s files are always validated: a reused work pass never stands for them', async () => {
  const { db, factoryRoot, key, runs, runtime, service, token, work } =
    await workWithCountedValidation('', {
      qa: { commands: [{ argv: ['true'], name: 'e2e' }], enabled: true },
    });
  await service.commands.requestWorkValidation(key, token, defaultSelection);
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'qa').length === 1);
  // The submission reused the requested pass.
  assert.equal(runs(), 1);
  // QA writes its test and output; its validation runs the work commands again.
  const qaDir = path.join(ticketDir(factoryRoot), 'qa', '01');
  mkdirSync(path.join(qaDir, 'screenshots'), { recursive: true });
  writeFileSync(
    path.join(qaDir, 'test-plan.md'),
    '| AC | Test | Screenshot |\n| --- | --- | --- |\n| AC1 | e2e › AC1: filter survives a reload | screenshots/ac1.png |\n',
  );
  writeFileSync(path.join(qaDir, 'ledger.md'), '- Nothing left out.\n');
  writeFileSync(path.join(qaDir, 'screenshots', 'ac1.png'), 'png');
  writeFileSync(path.join(work.cwd, 'filter.e2e.txt'), 'AC1 test\n');
  const qaRun = launchesOf(runtime, 'qa')[0];
  if (qaRun === undefined) {
    throw new Error('missing QA run');
  }
  // QA's agent has the ticket's token too, but no work run runs: refused.
  const fromQa = await service.commands.requestWorkValidation(key, token, defaultSelection);
  assert.match(fromQa.kind === 'refused' ? fromQa.message : '', /has no work run running/);
  runtime.emit(qaRun.runId, { kind: 'subagent_done', output: 'tested', usage: sampleUsage() });
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  assert.equal(runs(), 2);
  const details = db
    .prepare(
      "SELECT json_extract(c.details_json, '$.details') AS details FROM validation_checks AS c JOIN validation_runs AS v ON v.id = c.validation_id WHERE c.name = 'tests' ORDER BY v.created_at, c.rowid",
    )
    .all()
    .map((row) => String(row['details']));
  assert.equal(details.length, 2);
  assert.match(details[0] ?? '', /^reused: /);
  assert.doesNotMatch(details[1] ?? '', /^reused: /);
  // Stats count work submissions only; QA's run of the commands is QA's.
  const [ticket] = ticketFacts(db, { now: new Date().toISOString() });
  assert.equal(ticket?.workValidation.submissions, 1);
  assert.equal(ticket?.workValidation.reused, 1);
  await closeWhenIdle(db);
});

test('a selection is read as the submission reads it, so a pass is reused despite its spelling', async () => {
  const { db, key, runs, runtime, service, token, work } = await workWithCountedValidation();
  // `./`, a newline, and a trailing space, which the report normalizes.
  const asked = await service.commands.requestWorkValidation(key, token, {
    mode: 'focused',
    tests: [{ path: './change.txt', reason: 'covers\n the change ' }],
  });
  assert.ok(asked.kind === 'validated' && asked.evidence.reusable && asked.attached);
  runtime.emit(work.runId, {
    kind: 'subagent_done',
    output: '## Validation selection\n- `change.txt`: covers the change\n',
    usage: sampleUsage(),
  });
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  assert.equal(runs(), 1);
  await closeWhenIdle(db);
});

test('a submission while its requested validation runs waits for it and reuses it, never running beside it', async () => {
  const { db, key, runs, runtime, service, token, work } =
    await workWithCountedValidation('; sleep 1');
  // The agent stops waiting and submits while the commands still run.
  const pending = service.commands.requestWorkValidation(key, token, defaultSelection);
  runtime.emit(work.runId, { kind: 'subagent_done', output: 'stored it', usage: sampleUsage() });
  const asked = await pending;
  assert.ok(asked.kind === 'validated' && asked.evidence.passed && asked.attached);
  await waitFor(() => launchesOf(runtime, 'review').length === 1);
  // One run of the commands: the submission took the requested pass.
  assert.equal(runs(), 1);
  const [ticket] = ticketFacts(db, { now: new Date().toISOString() });
  assert.equal(ticket?.workValidation.reused, 1);
  await closeWhenIdle(db);
});
