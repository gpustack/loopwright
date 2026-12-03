# Documentation

Loopwright supports two operating modes sharing one verification kernel: **Declarative Taskpack** (single-file automated repository sync via GitHub Action or App) and **Managed Controller** (fine-grained out-of-repo `TrustedRegistry` and `TaskContract` governance via the CLI).

## Getting Started

- [Architecture](/loopwright/0.0/docs/getting-started/architecture/index.md) explains the four-stage execution chain, the two operating modes, and the runtime baseline.
- [Installation](/loopwright/0.0/docs/getting-started/installation/index.md) installs `@gpustack/loopwright`, wires GitHub Actions, and provides `llms.txt` bootstrap prompts.

## Operations

- [GitHub Action](/loopwright/0.0/docs/operations/github-action/index.md) configures the reusable Action and secret bindings in workflows.
- [GitHub App](/loopwright/0.0/docs/operations/github-app/index.md) deploys the webhook and token-brokering control plane.
- [CLI](/loopwright/0.0/docs/operations/cli/index.md) runs local compilation, execution, inspection, reconciliation, and closure audits.
- [Coding Agents](/loopwright/0.0/docs/operations/coding-agents/index.md) drives zero-secret delegated `loopwright step` loops from OAuth coding agents.

## Walkthroughs

- [Declarative Taskpack](/loopwright/0.0/docs/walkthroughs/declarative-taskpack/index.md) walks through simple single-file repository automation and automatic synchronized workflow migration.
- [Managed Controller](/loopwright/0.0/docs/walkthroughs/managed-controller/index.md) walks through fine-grained out-of-repo `TrustedRegistry`, `ControllerConfig`, and CLI execution.
- [Managed Controller in Isolated Host](/loopwright/0.0/docs/walkthroughs/managed-controller-in-isolated-host/index.md) runs `command.v1` checks under `direct` and `exec` roles unattended inside an isolated host.
- [Evolutionary Campaign](/loopwright/0.0/docs/walkthroughs/evolutionary-campaign/index.md) coordinates multi-island evolutionary search, hardware benchmark relays, and reproducible bundle export.

## Configuration

- [Taskpack](/loopwright/0.0/docs/configuration/taskpack/index.md) documents every field and enum in `.loopwright/taskpack.yaml` (`Taskpack`) and `.loopwright/suite.yaml` (`TaskpackSuite`).
- [Task Contract](/loopwright/0.0/docs/configuration/task-contract/index.md) documents every field, budget, step, and evidence tier in `TaskContract`.
- [Controller and Registry](/loopwright/0.0/docs/configuration/controller-and-registry/index.md) documents every handler, profile, credential, endpoint, and control in `TrustedRegistry` and `ControllerConfig`.
- [Sandbox Backends](/loopwright/0.0/docs/configuration/sandbox-backends/index.md) covers native OS and container sandbox policies and capabilities.
- [Decision Routing](/loopwright/0.0/docs/configuration/decision-routing/index.md) details System-One advisory confidence zones, providers, and disclosure policies.
- [Evolution Campaign](/loopwright/0.0/docs/configuration/evolution-campaign/index.md) configures islands, specialist-to-portfolio stages, team evolution, and bundle export in `campaign.yaml` (`EvolutionCampaign`).
- [Campaign Snapshots](/loopwright/0.0/docs/configuration/campaign-snapshots/index.md) defines the portable `campaign-snapshot.v1` layout, fail-closed receipt gates, and fresh-authority import across hosts.
