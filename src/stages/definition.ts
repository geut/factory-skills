import type { Limits } from '../config.ts';
import type {
  ExtraRound,
  FactorySnapshot,
  PlannedTask,
  Policy,
  RunRecord,
  StageName,
  TaskRecord,
  TaskSummary,
} from '../domain.ts';
import type { StageValidationReport, ValidationCheck } from '../validation/report.ts';
import { childInstructions } from './prompt.ts';
import type { Criterion } from './qa/criteria.ts';
import type { IssueChecklist } from './wrapup/checklist.ts';
import type { PrFormatInUse } from './wrapup/pr-format.ts';

// What the driver shows a stage about the execution it runs in. Stages read
// it and never change it.
export type StageView = {
  snapshot: FactorySnapshot;
  // The task a per-task stage runs for.
  task: TaskRecord | null;
};

// A check a stage hands on, with the label of the stage whose validation it
// belongs to, such as "Work".
export type StageCheck = ValidationCheck & { stage: string };

// What a per-task stage passes to the next one when it accepts: the diff it
// leaves in the worktree, the checks the code stands on, its agent's
// response, and the task's acceptance criteria as its validator read them.
export type Handoff = {
  checks: Array<StageCheck>;
  criteria: Array<Criterion>;
  diff: string;
  output: string;
};

// What a stage concludes from its validator's report on a finished run. The
// driver carries it out: budgets, sessions, runs, and the order of stages
// stay with the driver.
export type Outcome =
  | {
      // For the closing stage: the issue's boxes it met or left open, and its decisions.
      checklist?: IssueChecklist;
      // For a per-task stage, what the next per-task stage is given.
      handoff?: Handoff;
      // For the closing stage: the worktree's HEAD it checked, the head the
      // ticket is handed off at when the pull request gives none.
      head?: string;
      kind: 'accept';
      // For the closing stage: what the person reads at handoff.
      notice?: string;
      // For the stage that plans: the tasks to register, from its plan.
      plan?: { path: string; tasks: Array<PlannedTask> };
      // For the closing stage: the format the pull request's body follows.
      // The project's own is the agent's to write; the factory sets only its
      // default.
      prFormat?: PrFormatInUse;
      // For the closing stage: the pull request it checked, if any, and its head.
      pullRequestHead?: string;
      pullRequestUrl?: string;
      // For a feedback round's closing stage: the paths the round changed.
      roundFiles?: Array<string>;
      // For the closing stage: the project rule files the ticket changes.
      rules?: Array<string>;
      summary?: TaskSummary;
    }
  | { failures: Array<string>; kind: 'correct' }
  // The product does not do what the task asks; work fixes these problems.
  | { kind: 'return_to_work'; problems: Array<string>; summary: TaskSummary }
  // The worktree changed after this stage was given its diff.
  | { kind: 'revalidate_previous' }
  | {
      code: string;
      failures: Array<string>;
      kind: 'pause';
      // The driver's reply to the event, for the log.
      message: string;
      question: string;
      // Whether a reply resumes this stage's agent.
      reply: boolean;
      summary?: TaskSummary;
    };

export type Concluded<Name extends StageName> = Exclude<
  StageValidationReport<Name>,
  { status: 'error' }
>;

// Why a run of a stage exists, and what its prompt must carry.
export type Ask<Input> =
  | { input: Input; kind: 'initial' }
  | { failures: Array<string>; kind: 'correction' }
  | { answer: string; kind: 'reply' }
  // A later stage, named by its label, sent the task back with problems to fix.
  | ({ kind: 'return' } & Return);

// A return to work: the stage that sent the task back, by its label, its
// round, and the problems to fix. `extraRound` is set when the owner sent it
// back past the review round limit.
export type Return = {
  extraRound?: ExtraRound | null;
  origin: string;
  problems: Array<string>;
  round: number;
};

// What a finished run's raw output means, before any validator runs.
// `unchecked` output has no contract of its own and is left to the validator.
export type ParsedOutput =
  | { json: string; kind: 'valid' }
  | { error: string; json: string; kind: 'invalid' }
  | { json: string; kind: 'unchecked' };

// An optional stage's FACTORY.json settings, under `stages.<name>`.
export type StageSettings = { enabled: boolean } & Record<string, unknown>;

export type SettingsResult =
  | { kind: 'ok'; settings: StageSettings }
  | { kind: 'error'; message: string };

// One FACTORY.json limit a stage declares: its default and its least value.
export type LimitSpec = { default: number; min: number };

// How a stage's agent corrects output its validator failed.
export type CorrectionPolicy = {
  // The limit in the execution policy, or null for corrections without limit.
  limit: keyof Limits | null;
  // The notice's first line when the limit is reached.
  limitNotice: string;
  // `round` budgets corrections per round of the stage, `session` across it.
  per: 'round' | 'session';
};

export type StageDefinition<
  Input = unknown,
  Name extends StageName = StageName,
  Prepared = null,
> = {
  autoExit: true;
  // Pure: what the stage concludes from a report that passed or failed.
  conclude: (view: StageView, run: RunRecord, report: Concluded<Name>) => Outcome;
  contract: string;
  corrections: CorrectionPolicy;
  emoji: string;
  // How the agent hands off, when it is not "return only the template".
  handoff?: string;
  // The input for a stage's first run of a task (or ticket): what its input
  // preparation found, what the previous per-task stage handed on, and the
  // round the run starts. The stage that plans starts from the ticket instead.
  input?: (
    view: StageView,
    from: { handoff: Handoff | null; prepared: Prepared; round: number },
  ) => Input;
  // The stage's name in prose, such as "Wrap-up".
  label: string;
  // The policy model this stage's agent runs on.
  model: keyof Policy['models'];
  name: Name;
  // An optional stage runs only when the project's configuration enables it.
  optional: boolean;
  // Pure: the run's output read against the stage's contract.
  parse: (output: string, round: number) => ParsedOutput;
  // Whether runs wait for the stage's input preparation (its effects).
  preparesInput: boolean;
  // Where the agent's project rules (AGENTS.md, CLAUDE.md) come from: its
  // worktree, as Pi discovers them, or the ticket's base commit, so the work
  // under review cannot change the rules it is judged by.
  projectRules: 'base' | 'worktree';
  // Whether each first run or reentry of a task starts a new numbered round.
  rounds: boolean;
  // The state before the stage's first run, kept on that run for the
  // validator to compare against.
  runBaseline?: (prepared: Prepared) => string | null;
  // `task` stages run once per task and need a task id on their session.
  scope: 'ticket' | 'task';
  // An optional stage's reading of its FACTORY.json settings; undefined
  // (no settings) must read as disabled.
  settings?: (raw: unknown) => SettingsResult;
  skill: string;
  spawning: false;
  thinking: string;
  tools: ReadonlyArray<string>;
  // The prompt for one run. Throws for an ask the stage cannot take.
  turn: (ask: Ask<Input>) => string;
};

type StageSpec<Input, Name extends StageName, Prepared> = Omit<
  StageDefinition<Input, Name, Prepared>,
  'autoExit' | 'optional' | 'parse' | 'projectRules' | 'rounds' | 'spawning' | 'turn'
> & {
  optional?: boolean;
  parse?: (output: string, round: number) => ParsedOutput;
  projectRules?: 'base' | 'worktree';
  prompts: {
    correction: (failures: Array<string>) => string;
    initial: (input: Input) => string;
    reply?: (answer: string) => string;
    returned?: (ask: Return) => string;
  };
  rounds?: boolean;
};

// A stage from its spec. A reply prompt defaults to passing the answer on, and
// output defaults to unchecked.
export function defineStage<Input, const Name extends StageName, Prepared = null>(
  spec: StageSpec<Input, Name, Prepared>,
): StageDefinition<Input, Name, Prepared> {
  const { prompts, ...rest } = spec;
  return {
    ...rest,
    autoExit: true,
    optional: spec.optional ?? false,
    parse: spec.parse ?? ((output) => ({ json: JSON.stringify({ output }), kind: 'unchecked' })),
    projectRules: spec.projectRules ?? 'worktree',
    rounds: spec.rounds ?? false,
    spawning: false,
    turn: (ask) => {
      switch (ask.kind) {
        case 'initial':
          return prompts.initial(ask.input);
        case 'correction':
          return prompts.correction(ask.failures);
        case 'reply':
          return (prompts.reply ?? defaultReply(spec))(ask.answer);
        case 'return':
          if (prompts.returned === undefined) {
            throw new Error(`The ${spec.name} stage cannot take a return to work.`);
          }
          return prompts.returned(ask);
        default: {
          const _exhaustive: never = ask;
          return _exhaustive;
        }
      }
    },
  };
}

function defaultReply(spec: { contract: string; handoff?: string; skill: string }) {
  return (answer: string) =>
    [
      childInstructions(spec.skill, spec.contract, spec.handoff),
      '',
      'The user answered:',
      answer,
    ].join('\n');
}
