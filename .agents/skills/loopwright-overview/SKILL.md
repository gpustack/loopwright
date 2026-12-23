---
name: loopwright-overview
description: >-
  Route Loopwright architecture, YAML-first configuration surfaces, workspace
  package boundaries, and repository skill workflows to their owning docs/, specs/,
  and packages/ entry points.
---

# Loopwright Overview

Loopwright is a TypeScript harness and GitHub Action/App control plane for bounded, independently verified repository automation.

## Architecture in Brief

1. **1. Admit**: Local CLI, Action, or webhook intake validates authority, parses `Taskpack` or `TaskContract`, and acquires a monotonic SQLite lease fence (`@loopwright/core`, `@loopwright/state`, `@loopwright/taskpack`, `@loopwright/github-app`).
2. **2. Execute**: An isolated Pi session executes inside a native OS or container sandbox (`macos-seatbelt`, `linux-bwrap`, `linux-landlock`, `docker`, or `direct-dedicated`) with physical send admission, CAS blob pointers, and optional System-One decision routing (`@loopwright/agent-pi`, `@loopwright/decisions`, `@loopwright/taskpack`), or external OAuth coding agents pull leased `adapter: delegated` role assignments via `loopwright step` (`next|submit|cancel`) with optional `--role-model` overrides (`@loopwright/controller`, `@loopwright/cli`).
3. **3. Verify**: Independent verification hooks run against a clean base checkout and mint cryptographic HMAC `gate.v1` or `benchmark-gate.v1` receipts (`@loopwright/controller`, `@loopwright/taskpack`, `@loopwright/taskpack-runner`).
4. **4. Publish & Remember**: Head-pinned pull requests (or local / `no_change` outcomes) settle safely, reviewed proposals compact into CAS memory (`@loopwright/memory`), and `loopwright closure` audits capability evidence (`@loopwright/cli`).

Read [Architecture](../../../docs/getting-started/architecture.md) for the four-stage execution flow and [the shared module map](../../../docs/README.md#module-map) for source routing.

## Workspace Packages

| Package | Directory | Responsibility |
| --- | --- | --- |
| `@loopwright/core` | [packages/core](../../../packages/core/) | Schemas (`TaskContract` with `steps[].handoffs` and conditional `when` rules, `VerificationProfile`, `AttemptReceipt`), RFC 8785 JCS canonical digests, and verified CAS descriptor acceptance |
| `@loopwright/state` | [packages/state](../../../packages/state/) | SQLite persistence, monotonic lease fencing, clock skew guards, and `unknown` effect accounting |
| `@loopwright/agent-pi` | [packages/agent-pi](../../../packages/agent-pi/) | Isolated Pi subprocess adapter, physical send admission, connection-time SSRF guard, HTML/Markdown extractor, reserved `web` MCP server (`mcp__web__fetch`, `mcp__web__search`), CAS checkpoint blobs, secret scrubbing, and container isolation |
| `@loopwright/controller` | [packages/controller](../../../packages/controller/) | Trusted configuration (`loadTrustedConfiguration`), CAS blob store, compact handoffs, conditional rule filtering, `RunEval` health diagnostics (`run-eval.json`, `Run Health`), delegated stepping (`stepNext`, `stepSubmit`, `stepCancel`), `--role-model` overrides, independent verification, and HMAC `gate.v1` / `benchmark-gate.v1` receipts |
| `@loopwright/taskpack-runner` | [packages/taskpack-runner](../../../packages/taskpack-runner/) | Frozen taskpack corpus execution and offline runner parity |
| `@loopwright/memory` | [packages/memory](../../../packages/memory/) | Reviewed memory proposals, LF-terminated JSON and EOF-accurate unified diffs, compare-and-swap (CAS) compaction, and retention limits |
| `@loopwright/decisions` | [packages/decisions](../../../packages/decisions/) | System-One 3-zone decision routing (`act`, `confirm`, `escalate`), 6 non-delegable intents, and `decisions.yaml` policy loader |
| `@loopwright/taskpack` | [packages/taskpack](../../../packages/taskpack/) | Generic declarative `Taskpack` and `TaskpackSuite` parser/router, `git-file`/`http-page` extracted upstreams, `spec.web`, composable `triggers.events`, `outputs.slices`, Suite `handoffs`, `repairChain`, compiler, isolated 3-way `baselineAlignment`, OS sandbox backends, preflight/upstream staging, local `command.v1` gate, and turnkey execution |
| `@loopwright/github-app` | [packages/github-app](../../../packages/github-app/) | GitHub webhook and event intake (`pull_request.merged`, `tag.pushed`, `workflow_run.completed`), suite PR ownership lookup, `read_actions`/`dispatch_workflow` token profiles, `workflow-dispatch` handoffs, host-derived bounded `repairChain`, streamed 3-way CAS PR publisher, `github-app.yaml` loader, and Action entrypoint |
| `@loopwright/evolution` | [packages/evolution](../../../packages/evolution/) | Isolated `campaign.sqlite` island/MAP-Elites archive (`host-execution` default, `benchmark-gate` opt-in), NSGA-II Pareto ranking, UCB1 model bandit, plateau `team-patch.v1` supervisor, CAS scratchpads, and deterministic `evolution-bundle.v1` export |
| `@loopwright/cli` | [packages/cli](../../../packages/cli/) | Local operator CLI (`init`, `check`, `digest sync`, `suite check|resolve`, `run --taskpack`, `run`, `resume`, `step`, `status`, `inspect`, `reconcile`, `closure`, `app-serve`, `evolve check\|run\|resume\|status\|inspect\|summary\|export\|import`), `--baseline-alignment`, `--role-model` routing, and YAML draft generator |

## YAML-First Configuration Surfaces

Loopwright uses deterministic two-space Pretty YAML (YAML 1.2 core schema, rejecting anchors, aliases, merge keys, and duplicate keys) across all human configuration surfaces while retaining backward-compatible `.json` loading:

| Configuration File | Kind / Envelope | Owning Package & Guide |
| --- | --- | --- |
| `controller.draft.yaml` | `kind: ControllerConfig` (`apiVersion`, `kind`, `spec`; generated by `loopwright init`) | `@loopwright/cli`, `@loopwright/controller` — [Controller and Registry](../../../docs/configuration/controller-and-registry.md), [CLI](../../../docs/operations/cli.md), [Coding Agents](../../../docs/operations/coding-agents.md) |
| `registry.draft.yaml` | `kind: TrustedRegistry` (`metadata.name` + SHA-256 pinned in `controller.draft.yaml` `spec.registry`) | `@loopwright/cli`, `@loopwright/controller` — [Controller and Registry](../../../docs/configuration/controller-and-registry.md) |
| `.loopwright/taskpack.yaml` | `kind: Taskpack` (`metadata.name` + `spec.goal`, `spec.verification`, `spec.upstreams`, `spec.web?`, `spec.triggers.events?`, `spec.outputs?`, `spec.repairChain?`, `spec.roles[].handoffs`, `spec.baselineAlignment`) | `@loopwright/taskpack`, `@loopwright/github-app`, `@loopwright/taskpack-runner` — [Declarative Taskpack](../../../docs/walkthroughs/declarative-taskpack.md), [Taskpack](../../../docs/configuration/taskpack.md), [Coding Agents](../../../docs/operations/coding-agents.md) |
| `.loopwright/suite.yaml` | `kind: TaskpackSuite` (`metadata.name` + `spec.domains[]`, `spec.stages[]` readiness probes, `spec.handoffs[]`) | `@loopwright/taskpack`, `@loopwright/github-app`, `@loopwright/cli` — [Taskpack](../../../docs/configuration/taskpack.md#taskpacksuite), [GitHub Action](../../../docs/operations/github-action.md), [CLI](../../../docs/operations/cli.md#suite-commands) |
| `github-app.yaml` | `kind: GitHubAppConfig` (`apiVersion`, `kind`, `spec`; `loadGitHubAppConfig`) | `@loopwright/github-app` — [GitHub App](../../../docs/operations/github-app.md) |
| `decisions.yaml` | `kind: DecisionPolicy` (`apiVersion`, `kind`, `spec`; `loadDecisionPolicyFile`) | `@loopwright/decisions` — [Decision Routing](../../../docs/configuration/decision-routing.md) |
| `campaign.yaml` | `kind: EvolutionCampaign` (`metadata.name` + `spec.taskpack`, `spec.evaluationMode?`, `spec.targetCellId?`, `spec.stages`, `spec.population`, `spec.sampling`, `spec.teamEvolution?`, `spec.objectives`, `spec.budgets`, `spec.export?`) | `@loopwright/evolution`, `@loopwright/cli` — [Evolutionary Campaign](../../../docs/walkthroughs/evolutionary-campaign.md), [Evolution Campaign](../../../docs/configuration/evolution-campaign.md), [CLI](../../../docs/operations/cli.md#evolution-campaigns) |
| `examples/task.yaml` | `kind: TaskContract` (`apiVersion`, `kind`, `spec`; `loopwright check` / `loopwright run`) | `@loopwright/core`, `@loopwright/cli` — [Task Contract](../../../docs/configuration/task-contract.md) |

## Module Map & Skill Routing

Use the [module map](../../../docs/README.md#module-map) to jump to any domain:
[contracts](../../../docs/README.md#contracts-and-evidence),
[state](../../../docs/README.md#persistent-state-store),
[pi-adapter](../../../docs/README.md#isolated-pi-adapter),
[controller](../../../docs/README.md#bounded-controller-and-cli),
[taskpacks](../../../docs/README.md#declarative-taskpacks-and-runner-parity),
[memory](../../../docs/README.md#reviewed-memory-and-compaction),
[github-app](../../../docs/README.md#github-app-and-action-control-plane),
[decisions](../../../docs/README.md#system-one-decision-routing), and
[development](../../../docs/README.md#development-and-release).

| Task | Repository Skill |
| --- | --- |
| Route architecture, packages, and YAML configuration surfaces | [loopwright-overview](SKILL.md) |
| Drive `adapter: delegated` runs via `loopwright step` or multi-model `--role-model` routing | [loopwright-step](../loopwright-step/SKILL.md) |
| Author or review `docs/`, `README.md`, `examples/*.md`, or `site/` navigation | [loopwright-docs](../loopwright-docs/SKILL.md) ([conventions](../loopwright-docs/references/conventions.md), [page-map](../loopwright-docs/references/page-map.md)) |
| Review a branch or pull-request diff (`Standards` + `Spec`) | [loopwright-code-review](../loopwright-code-review/SKILL.md) |
| File a GitHub issue or open a pull request | [loopwright-issue-pr](../loopwright-issue-pr/SKILL.md) |
| Run explicit-only SemVer2 release preflight, tagging, or publication | [loopwright-release](../loopwright-release/SKILL.md) |

## Contributor Invariants

- Use strict ESM NodeNext (`tsc --noEmit`) with explicit public types and zero `any`; validate null-prototype records at every boundary.
- Preserve SQLite lease fencing, monotonic clock skew guards, `O_NOFOLLOW` non-symlink file checks, and `unknown` external outcome accounting (never silently retry uncertain external mutations).
- Preserve System-One's three decision zones (`act`, `confirm`, `escalate`) and six non-delegable safety intents.
- Scrub secrets across logs, state, and evidence; ensure `.github/workflows/` maintains least-privilege `permissions` and remains strictly protected against untrusted taskpack and sandbox writes.
