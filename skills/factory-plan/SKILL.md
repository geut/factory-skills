---
name: factory-plan
description: Research and plan one ticket, producing a local plan, dependency-ordered task files, and only the durable context or ADR updates the ticket earns. Use before implementation when a feature, bug, refactor, performance task, or investigation needs to become executable work.
---

# Factory Plan

Turn one ticket into the smallest plan that another agent can execute without rediscovering the problem. Do not implement code.

## Start

1. Find the factory root. A controller run names it in the prompt (`Factory root:`) and starts you in the ticket's worktree, a fresh checkout of the remote's default branch that has no `.factory/` of its own; read the code there. Otherwise use a `--factory-root` or `FACTORY_ROOT` override, or `<code-root>/.factory`, deriving the code root with `git rev-parse --show-toplevel`. Below, `.factory/` means the factory root.
2. Read `.factory/FACTORY.json`. Obtain the ticket ID from the source or `ticketIdPattern`; if neither determines it, ask the user before creating artifacts.
3. When the prompt has a `Linked issues` section, read it before exploring. It lists the ticket's linked issues one level deep, without descriptions; read one with the project's tools (`gh`, the tracker's CLI) when it matters:
   - A done issue the ticket calls the same fix, or the source of a follow-up: read its merged pull request (`gh pr view`, `gh pr diff`, and its review comments) and reuse its shape.
   - An open issue: check whether its pull request touches the code this ticket changes, a conflict or ordering risk.
   - A link the ticket calls out of scope: its title and state are enough.

   Add a bullet to `plan.md` under `Discoveries` for each link that changed the plan, saying what it changed.

4. Read `.factory/CONTEXT.md`, optional `.factory/PRD.md`, relevant code and tests, and project instructions. When `.factory/CONTEXT.md` does not exist, or lacks a section [references/context.md](references/context.md) requires, create it or add the section from what you learn exploring. A controller prompt names what is missing.
5. When `github.cli` is true and the ticket is a GitHub issue, do not create `.factory/tickets/<ticket-id>/` as a copy of the issue. Keep acceptance criteria on the issue. A local execution note may point at the issue URL. When GitHub is not the source, create or reuse `.factory/tickets/<ticket-id>/` and read [references/artifacts.md](references/artifacts.md).

A parent issue is coordination only. If it has related concrete issues, stop and tell the controller to register those issues as separate tickets. Do not turn them into numbered tasks under the parent. A concrete ticket gets local task files only when its own implementation needs more than one slice, and only in filesystem mode. In tracker mode, ask the user before creating local tasks (`caller_ping` in a controller session). Do not comment on the issue or edit it: only the controller writes to the tracker.

Do not create `reviews/`, `handoffs/`, `visuals/`, `decisions.md`, `wrapup.md`, or per-ticket state files.

## Resolve uncertainty economically

Answer questions from the codebase and existing documents before asking the user. When a material unknown changes scope, behavior, sequencing, or a hard-to-reverse decision, request user attention and use `grill-with-docs`. Ask one focused question at a time, include a recommended answer and its consequence, and stop as soon as the ticket is executable.

In a controller child session, call `caller_ping` with the question. The controller persists the question, sets the execution status to `waiting_for_user`, presents it, and resumes this same planning session after the answer. Do not emit a final planning contract while waiting. In a direct session, ask the user and pause normally.

When Matt Pocock's skills are installed, use their useful mechanics rather than copying their output locations:

- `grill-with-docs`: use the focused interview and domain-modeling behavior for unresolved decisions.
- `to-spec`: use its synthesis and test-seam thinking, but write `plan.md`; do not publish to a tracker.
- `to-tickets`: use tracer-bullet slicing and explicit blocking edges. In filesystem mode, write numbered task files in the ticket directory. In tracker mode, the concrete GitHub issue is the task source; do not publish a second copy. Do not use `.scratch/`.

Factory paths and the user's no-publish requirement override upstream defaults. If `grill-with-docs` is unavailable, use the same focused one-question behavior and report the missing optional skill; do not guess.

## Build the plan

Ground claims in inspected evidence. Capture the problem, desired behavior, constraints, non-goals, test seams, risks, and open questions. Prefer existing abstractions and seams. Propose a new abstraction only when it removes real duplication or hides complexity required by this task.

Separate the source ticket's definition of done from the current Factory run's scope. For each requirement, check whether the implementation and required proof can be completed before this run's changes merge (or are integrated in a workflow without PRs). Only that work and proof belong in Factory tasks. For example, a local regression test can gate handoff, but a smoke test that needs the candidate deployed after merge cannot.

Post-merge or post-deploy checks and optional supporting evidence belong in the source ticket. Do not copy them into Factory task criteria, the dependency graph, or a second tracking checklist. Do not claim they are satisfied or change the source ticket's criteria. If the ticket explicitly requires evidence before merge but that evidence needs this run's merge or deployment, ask the owner to resolve the contradiction before handing off a plan. For genuine pre-merge gates, check that the required environment and authorized operator are available; pause planning if they are not. If nothing can be done before merge, ask the operator rather than inventing a task.

Split the plan into the fewest independently verifiable tasks. Prefer vertical behavior slices. Use expand-migrate-contract only when a wide refactor cannot remain green as vertical slices. Each task must fit one fresh work session and declare its dependencies.

Record a decision in `adr.md` only when it is hard to reverse, materially constrains future work, and has real alternatives. Update `.factory/CONTEXT.md` only with durable vocabulary or facts useful beyond this ticket; add to it, do not rewrite it. Do not create or update `PRD.md` for ticket-local knowledge.

## Validate and hand off

Before finishing, verify that:

- Every in-scope pre-merge success condition maps to a task acceptance criterion. No task requires this run's own merge or deployment to pass.
- Every task has a user story or observable outcome, explicit scope, and a verification approach.
- Every task file starts with frontmatter holding `type`, `qa` and `blocked_by`. `qa` is `e2e` when a criterion can be observed in the product (a page, a component's look or state, an HTTP response, a CLI's output), `none` when every criterion is internal (data layer, documentation, ADR, skill).
- Acceptance criteria name observable outcomes and say nothing about how they will be tested: QA picks the layer.
- Dependencies form an acyclic graph and the ready frontier is clear.
- The plan does not contain speculative infrastructure or unrelated cleanup.
- No task commits, pushes, or merges, and no criterion requires a commit. Work leaves its change uncommitted in the worktree and fails validation if HEAD moves; wrap-up hands off the commit.
- Unknowns that could invalidate implementation are resolved or marked as blockers.

In a controller run, return the planning result and let the controller validate artifacts and transition state. In a direct invocation, report the result without inventing operational state edits.

Do not commit or publish anything.

## Output

Write `plan.md` and one or more numbered task files, using [references/artifacts.md](references/artifacts.md). The plan is those files: the controller accepts it when `plan.md` exists, at least one task file is present, `.factory/CONTEXT.md` has every section [references/context.md](references/context.md) names, and every task file's frontmatter is valid with dependencies that name other task files and form no cycle. It does not grade the chat text. Summarize the result in your reply using the `factory.plan.v3` template in [references/output.md](references/output.md) as a model; it is a suggestion, not a requirement. Then call `subagent_done` once and emit nothing else. If it replies that the session is shutting down, stop. Do not call it again, do not call `caller_ping`, and do not send more text. `caller_ping` is the only other terminal call, and it replaces the template when you need a decision. Do not publish a second copy of a GitHub issue into `.factory/tickets` when GitHub is the ticket source. Do not edit the controller database.
