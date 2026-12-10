import { z } from 'zod';
import type { CommandOptions, CommandOutcome } from '../controller/service.ts';
import type { Actor } from '../domain.ts';
import { ProblemError, type ProblemType } from './problem.ts';
import { defineRoute, type RouteResult } from './route.ts';
import { TicketKey, TicketParams } from './schemas.ts';

// Commands return once they are committed: 202 with the ticket and the
// events.revision that recorded the command. Agents launch afterwards, so a
// client waits for the event stream to pass that revision.

const CommandAccepted = z
  .object({
    message: z.string().meta({ description: 'What the controller did, for people.' }),
    revision: z.int().nonnegative().meta({
      description: 'The events.revision that recorded the command. The event stream passes it.',
    }),
    ticket: TicketKey,
  })
  .meta({ id: 'CommandAccepted' });

const CommandHeaders = z.object({
  'idempotency-key': z.string().min(1).max(255).optional().meta({
    description:
      'Repeating a command with the same key returns the first result instead of applying it again.',
  }),
  'x-factory-on-behalf-of': z.string().optional().meta({
    description: 'Who the client acts for, such as a dashboard user. Stored, never verified.',
  }),
});

const StartTicket = z
  .union([
    z.object({
      ref: z
        .string()
        .trim()
        .min(1)
        .meta({ description: 'A GitHub issue URL, owner/repo#n, #n, KEY-123, or a local file.' }),
    }),
    z.object({
      id: z.string().trim().min(1).meta({ description: 'An id for a ticket given as text.' }),
      text: z.string().trim().min(1).meta({ description: 'The ticket itself, as markdown.' }),
    }),
  ])
  .meta({ id: 'StartTicket' });

const Reply = z
  .object({
    answer: z.string().trim().min(1).meta({ description: 'The answer for the waiting agent.' }),
  })
  .meta({ id: 'Reply' });

const accepted = {
  202: { description: 'The command is committed.', schema: CommandAccepted },
};

const refusals: Record<Exclude<CommandOutcome, { kind: 'accepted' }>['reason'], ProblemType> = {
  code_host_unavailable: 'code_host_unavailable',
  factory_config: 'internal_error',
  invalid_ref: 'validation_error',
  invalid_state: 'invalid_state',
  not_waiting_for_reply: 'not_waiting_for_reply',
  run_not_found: 'not_found',
  ticket_not_found: 'ticket_not_found',
  tracker_unavailable: 'tracker_unavailable',
  umbrella_issue: 'umbrella_issue',
};

function answer(outcome: CommandOutcome): RouteResult {
  if (outcome.kind === 'accepted') {
    return {
      body: { message: outcome.message, revision: outcome.revision, ticket: outcome.ticket },
      status: 202,
    };
  }
  if (outcome.reason === 'invalid_ref') {
    throw new ProblemError('validation_error', outcome.message, [
      { message: outcome.message, path: 'body.ref' },
    ]);
  }
  throw new ProblemError(refusals[outcome.reason], outcome.message);
}

function options(
  actor: Actor | null,
  headers: { 'idempotency-key'?: string | undefined },
): CommandOptions {
  return { actor, idempotencyKey: headers['idempotency-key'] ?? null };
}

const startTicket = defineRoute({
  handler: async ({ actor, body, context, headers }) =>
    answer(
      await context.commands.start(
        'ref' in body
          ? { kind: 'ref', value: body.ref }
          : { body: body.text, id: body.id, kind: 'text' },
        options(actor, headers),
      ),
    ),
  method: 'POST',
  operationId: 'startTicket',
  path: '/v1/tickets',
  request: { body: StartTicket, headers: CommandHeaders },
  responses: accepted,
  scope: 'act',
  summary: 'Start a ticket from a tracker issue, a local file, or text',
  tags: ['commands'],
});

const replyToTicket = defineRoute({
  handler: ({ actor, body, context, headers, params }) =>
    answer(context.commands.reply(params.key, body.answer, options(actor, headers))),
  method: 'POST',
  operationId: 'replyToTicket',
  path: '/v1/tickets/{key}/replies',
  request: { body: Reply, headers: CommandHeaders, params: TicketParams },
  responses: accepted,
  scope: 'act',
  summary: 'Answer the agent that paused the ticket',
  tags: ['commands'],
});

const returnToWork = defineRoute({
  handler: ({ actor, body, context, headers, params }) =>
    answer(context.commands.returnToWork(params.key, body?.note ?? null, options(actor, headers))),
  method: 'POST',
  operationId: 'returnToWork',
  path: '/v1/tickets/{key}/returns',
  request: {
    body: z
      .object({
        note: z.string().trim().min(1).optional().meta({
          description: 'What the worker should know, given with the open findings.',
        }),
      })
      .optional()
      .meta({ id: 'ReturnToWork' }),
    headers: CommandHeaders,
    params: TicketParams,
  },
  responses: accepted,
  scope: 'act',
  summary:
    'Send the open findings of a task paused at the review round limit back to work for one more round. The limit stays as it is; a finding the next review still finds open pauses the ticket again.',
  tags: ['commands'],
});

const retryTicket = defineRoute({
  handler: ({ actor, body, context, headers, params }) =>
    answer(
      body?.rebased === true
        ? context.commands.retryRebased(params.key, options(actor, headers))
        : context.commands.retry(params.key, options(actor, headers)),
    ),
  method: 'POST',
  operationId: 'retryTicket',
  path: '/v1/tickets/{key}/retries',
  request: {
    body: z
      .object({
        rebased: z.boolean().optional().meta({
          description:
            "A person rebased the ticket's branch onto a newer target: carry the paused wrap-up pass over to it, dropping the paths that are the target's own, then validate again. A commit the rebase changed is refused.",
        }),
      })
      .optional()
      .meta({ id: 'RetryTicket' }),
    headers: CommandHeaders,
    params: TicketParams,
  },
  responses: accepted,
  scope: 'act',
  summary: 'Retry the step that failed for infrastructure reasons',
  tags: ['commands'],
});

const completeTicket = defineRoute({
  handler: ({ actor, context, headers, params }) =>
    answer(context.commands.complete(params.key, options(actor, headers))),
  method: 'POST',
  operationId: 'completeTicket',
  path: '/v1/tickets/{key}/complete',
  request: { headers: CommandHeaders, params: TicketParams },
  responses: accepted,
  scope: 'act',
  summary: 'Mark a ticket that is ready for handoff as done',
  tags: ['commands'],
});

const cancelTicket = defineRoute({
  handler: ({ actor, body, context, headers, params }) =>
    answer(context.commands.cancel(params.key, body?.reason ?? null, options(actor, headers))),
  method: 'POST',
  operationId: 'cancelTicket',
  path: '/v1/tickets/{key}/cancel',
  request: {
    body: z
      .object({
        reason: z.string().trim().min(1).optional().meta({ description: 'Why, for the issue.' }),
      })
      .optional()
      .meta({ id: 'CancelTicket' }),
    headers: CommandHeaders,
    params: TicketParams,
  },
  responses: accepted,
  scope: 'act',
  summary:
    'End a ticket for good. Its agents stop and its tab closes; its worktree, branch, and pull request stay.',
  tags: ['commands'],
});

const FeedbackRefs = z
  .array(z.string().trim().min(1))
  .min(1)
  .meta({ description: 'Refs of pending comments, such as r2841017733 or c6799058255.' });

const startFeedbackRound = defineRoute({
  handler: async ({ actor, body, context, headers, params }) =>
    answer(
      await context.commands.feedback(
        params.key,
        { note: body?.note ?? null, only: body?.only ?? null, skip: body?.skip ?? [] },
        options(actor, headers),
      ),
    ),
  method: 'POST',
  operationId: 'startFeedbackRound',
  path: '/v1/tickets/{key}/feedback-rounds',
  request: {
    body: z
      .object({
        note: z
          .string()
          .trim()
          .min(1)
          .optional()
          .meta({ description: "The operator's own feedback, addressed as the last item." }),
        only: FeedbackRefs.optional().meta({
          description: 'Take only these pending comments; the rest stay pending.',
        }),
        skip: FeedbackRefs.optional().meta({
          description: 'Take every pending comment but these, which are dismissed for good.',
        }),
      })
      .optional()
      .meta({ id: 'StartFeedbackRound' }),
    headers: CommandHeaders,
    params: TicketParams,
  },
  responses: accepted,
  scope: 'act',
  summary:
    "Take the open pull request's pending feedback, or the comments `only` names, back through work, review, and wrap-up on the same branch. Only at ready_for_handoff.",
  tags: ['commands'],
});

const FeedbackCandidate = z
  .object({
    author: z.string(),
    kind: z.enum(['comment', 'review', 'thread']),
    location: z.string().nullable().meta({ description: '`path:line` of a review thread.' }),
    ref: z.string().meta({ description: 'What `only` and `skip` name it by.' }),
    summary: z.string().meta({ description: 'Its first line, at most 160 characters.' }),
    url: z.string().nullable().meta({
      description:
        "GitHub's link to the comment, where its full text is. A thread links its latest comment, which GitHub shows within the thread.",
    }),
  })
  .meta({ id: 'FeedbackCandidate' });

export const PendingFeedback = z
  .object({
    candidates: z.array(FeedbackCandidate),
    pullRequestUrl: z.string(),
    skipped: z
      .array(
        z.object({
          author: z.string(),
          id: z.string(),
          kind: z.enum(['comment', 'review', 'thread']),
          url: z.string().nullable(),
        }),
      )
      .meta({ description: 'Not from collaborators or codeHost.feedback.authors.' }),
    ticket: z.string(),
    truncated: z.boolean().meta({
      description: 'GitHub had more than one page; only the newest 100 of each list were read.',
    }),
  })
  .meta({ id: 'PendingFeedback' });

export const RequestedValidationResult = z
  .object({
    attached: z.boolean().meta({
      description:
        'Whether the result was kept on the run for its submission: false when the run ended while the commands ran.',
    }),
    checks: z.array(
      z.object({
        command: z.string().nullable().optional(),
        details: z.string(),
        durationMs: z.number().nullable().optional(),
        exitCode: z.number().nullable().optional(),
        kind: z.string(),
        name: z.string(),
        outputExcerpt: z.string().nullable().optional(),
        status: z.enum(['passed', 'failed', 'error']),
      }),
    ),
    fingerprint: z.string(),
    finishedAt: z.string(),
    passed: z.boolean(),
    reusable: z.boolean().meta({
      description:
        'False when the inputs changed while the commands ran, by a formatter or an edit: the submission then runs them again.',
    }),
    startedAt: z.string(),
  })
  .meta({ id: 'RequestedValidationResult' });

const requestWorkValidation = defineRoute({
  handler: async ({ body, context, headers, params }) => {
    const token = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1] ?? '';
    if (token.length === 0) {
      throw new ProblemError('unauthorized', 'Send Authorization: Bearer <the ticket token>.');
    }
    const given = body?.validation_selection;
    const selection =
      given?.mode === 'focused'
        ? { mode: 'focused' as const, tests: given.tests ?? [] }
        : { mode: 'default' as const, reason: given?.reason ?? 'none given' };
    const outcome = await context.commands.requestWorkValidation(params.key, token, selection);
    if (outcome.kind === 'refused') {
      throw new ProblemError(
        outcome.reason === 'invalid_state'
          ? 'invalid_state'
          : outcome.reason === 'unauthorized'
            ? 'unauthorized'
            : 'ticket_not_found',
        outcome.message,
      );
    }
    return {
      body: { ...outcome.evidence, attached: outcome.attached },
      status: 200,
    };
  },
  method: 'POST',
  operationId: 'requestWorkValidation',
  path: '/v1/tickets/{key}/work-validations',
  request: {
    body: z
      .object({
        validation_selection: z
          .object({
            mode: z.enum(['focused', 'default']),
            reason: z.string().optional(),
            tests: z.array(z.object({ path: z.string(), reason: z.string() })).optional(),
          })
          .optional(),
      })
      .optional()
      .meta({ id: 'RequestWorkValidation' }),
    headers: z.object({
      authorization: z.string().optional().meta({
        description:
          "`Bearer` and the ticket's token, FACTORY_TICKET_TOKEN in its agents' environment. A client token does not work here.",
      }),
    }),
    params: TicketParams,
  },
  responses: {
    200: { description: 'The commands ran; their checks.', schema: RequestedValidationResult },
  },
  scope: null,
  summary:
    "Run the work validation commands for the ticket's running work run, when its agent asks; the run's submission reuses a pass while nothing it depends on changed",
  tags: ['commands'],
});

export const RebasedRetryPreview = z
  .object({
    preview: z.string().meta({
      description:
        'The old and new compare base, pass start, and feedback round start, and the paths it would drop as the target’s own and keep.',
    }),
    ticket: z.string(),
  })
  .meta({ id: 'RebasedRetryPreview' });

const previewRebasedRetry = defineRoute({
  handler: ({ context, params }) => {
    const previewed = context.commands.retryRebasedPreview(params.key);
    if (previewed.kind === 'refused') {
      throw new ProblemError(refusals[previewed.reason], previewed.message);
    }
    const { kind: _kind, ...body } = previewed;
    return { body, status: 200 };
  },
  method: 'GET',
  operationId: 'previewRebasedRetry',
  path: '/v1/tickets/{key}/retries/rebased',
  request: { params: TicketParams },
  responses: {
    200: { description: 'What a rebased retry would carry over.', schema: RebasedRetryPreview },
  },
  scope: 'read',
  summary:
    'Preview carrying a paused, failed, or waiting wrap-up pass over to a rebased branch, without doing it',
  tags: ['commands'],
});

const listPendingFeedback = defineRoute({
  handler: async ({ context, params }) => {
    const listed = await context.commands.pendingFeedback(params.key);
    if (listed.kind === 'refused') {
      throw new ProblemError(refusals[listed.reason], listed.message);
    }
    const { kind: _kind, ...body } = listed;
    return { body, status: 200 };
  },
  method: 'GET',
  operationId: 'listPendingFeedback',
  path: '/v1/tickets/{key}/feedback',
  request: { params: TicketParams },
  responses: {
    200: {
      description: "The pull request's comments no feedback round took or dismissed.",
      schema: PendingFeedback,
    },
  },
  scope: 'read',
  summary: "List the open pull request's pending feedback, to pick a round's comments",
  tags: ['commands'],
});

const rerunTicket = defineRoute({
  handler: async ({ actor, context, headers, params }) =>
    answer(await context.commands.rerun(params.key, options(actor, headers))),
  method: 'POST',
  operationId: 'rerunTicket',
  path: '/v1/tickets/{key}/reruns',
  request: { headers: CommandHeaders, params: TicketParams },
  responses: accepted,
  scope: 'act',
  summary:
    'Run a complete, cancelled, or failed ticket again as a new generation, from a fresh copy of its issue',
  tags: ['commands'],
});

const stopRun = defineRoute({
  handler: ({ actor, context, headers, params }) =>
    answer(context.commands.stopRun(params.id, options(actor, headers))),
  method: 'POST',
  operationId: 'stopRun',
  path: '/v1/runs/{id}/stop',
  request: { headers: CommandHeaders, params: z.object({ id: z.string().min(1) }) },
  responses: accepted,
  scope: 'act',
  summary:
    'Stop a running agent. The ticket pauses: a reply resumes the agent with instructions, a retry relaunches it.',
  tags: ['commands'],
});

export const commandRoutes = [
  startTicket,
  replyToTicket,
  returnToWork,
  retryTicket,
  previewRebasedRetry,
  requestWorkValidation,
  completeTicket,
  cancelTicket,
  startFeedbackRound,
  listPendingFeedback,
  rerunTicket,
  stopRun,
];
