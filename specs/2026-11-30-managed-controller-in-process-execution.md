# Spec: Managed Controller in-process execution: `command.v1` checks, exec roles, and portable campaign state

Status: Specified
Type: Feature

## Summary

Let a Managed Controller run execute entirely on an already isolated host: a restricted Pod that
owns exactly one accelerator, has no Docker socket, no relay, and no provider credentials.
Add `command.v1` to the Managed Controller handler table so a protected script in the task
repository becomes the verifier, executed in the controller's own environment under an explicit
`direct` backend. Add an `exec` role adapter so `loopwright run` hands each agent step to a
local command and captures the overlay with the same scope and overlay checks as a delegated
submit. Keep the fencing authority, the `pi` adapter, and Taskpack mode unchanged. In a second
phase, make evolution campaigns portable (`evolve export --snapshot`, `evolve import`) and allow
`benchmark-gate.v1` to run in-process on a host that already owns the device. The first consumer
is the gpustack-operator `ModelDeploymentForger` sandbox runner (gpustack/forgevo).

## Motivation

### Goals

1. **G1 · Unattended Managed Controller runs in an isolated container.** A run whose checks are
   protected scripts and whose roles are local commands completes with `loopwright run` in a
   `restricted` Pod: no Docker, no relay, no provider token in the Loopwright process.
2. **G2 · Evidence stays honest.** A `command.v1` check is `local_execution` evidence bound to
   the candidate digest. An `exec` step's overlay passes `scope.v1`, overlay limits, and the
   symlink, hard-link, and protected-path invariants that a delegated submit passes.
3. **G3 · No regression.** `pi` and `delegated` roles, Taskpack `command.v1`, lease fencing,
   and the closure matrix keep their current behavior. New capability rows record only what
   tests prove.
4. **G4 · Portable campaign state (phase 2).** A campaign archive exports to a verified,
   self-contained snapshot and imports into a fresh `campaign.sqlite`, so a campaign can
   continue across hosts without a remote database.
5. **G5 · In-process hardware gate (phase 2).** `benchmark-gate.v1` runs without a relay and a
   Docker worker when the host already dedicates the device to the run.

### Non-Goals

- A remote state store (PostgreSQL, Redis, object storage) for run or campaign authority. The
  local fenced SQLite store stays the authority ([ADR 0001](../docs/contribute/adr/0001-local-state-authority.md)).
- Shipping SQLite write-ahead logs or pages to object storage.
- Changing Taskpack mode's `command.v1`, its sandbox backends, or its host policy.
- Running the `pi` adapter without Docker, or on a profile other than `linux/arm64`.
- Mixing `delegated` and `exec` roles in one plan.
- Multi-host concurrent mutation of one campaign.
- Analytics exports (Parquet, JSONL) of run or campaign metrics.

## Proposal

### User Stories

#### Story 1

As a sandbox runner author, I want the verifier to be a script committed under a protected path
of my task repository, so that compile, correctness, and timing run in the Pod's own toolchain
without an HTTP gate, a secret, or a listener.

#### Story 2

As a sandbox runner author, I want Loopwright to start my author command for each agent step,
so that `loopwright run` completes the whole DAG unattended and my runner only renders
configuration and assembles outputs.

#### Story 3

As a Loopwright operator on a laptop, I want the existing `pi`, `delegated`, and Taskpack paths
to behave exactly as before, so that this change costs me nothing until I opt in.

#### Story 4

As a kernel engineer, I want a campaign to continue on the next host from a verified snapshot,
so that a bounded Pod lifetime does not reset the search.

### Core Features & Acceptance Criteria

#### F1. `command.v1` as a Managed Controller check handler (phase 1)

`TrustedRegistry.spec.handlers[]` accepts `implementation: command.v1` with
`kind: check` and `capabilities: ['local_execution', 'read_only']`.

- Parameters: `checkId` (identifier), `script` (repository-relative path), `args` (0..64
  strings), `env` (0..32 entries, names `^[A-Z][A-Z0-9_]{0,63}$`, `LOOPWRIGHT_*` names refused),
  `toolchainPaths` (0..32 repository-relative paths), `networkMode` (`none` | `loopback-only`,
  default `none`), `timeoutMs` (1000..3600000).
- `script` and every `toolchainPaths` entry must resolve inside `scope.protected` and must exist
  in the repository at `target.sourceRevision`. The script file must carry the executable bit in
  the committed tree. Unknown keys fail `CONFIG_SCHEMA`, as for every handler.
- Execution requires an explicit host-owned declaration: `spec.controls.localChecks:
  { backend: direct }`. Without it, a registry that contains a `command.v1` handler fails
  `check` with `CONFIG_SCHEMA`. Loopwright never detects or falls back to `direct`.
- `direct` means: the controller's own environment is the sandbox. The controller documents the
  required host properties (single-tenant container or VM, no Docker socket, no shared writable
  paths with untrusted processes) and refuses nothing else; the operator attests.
- Script contract (same names and semantics as Taskpack `command.v1`, see
  [taskpack-and-contract-schema.md](../docs/references/taskpack-and-contract-schema.md)):
  - The script's parent directory is available read-only with its whole-tree digest recorded in
    the run lock.
  - Environment: `PATH` defaults to `/usr/local/bin:/usr/bin:/bin` plus `toolchainPaths`;
    `HOME` and `TMPDIR` point at a disposable scratch directory; `LANG=C.UTF-8`; `TERM=dumb`;
    `LOOPWRIGHT_CANDIDATE_DIR` is a disposable materialization of the captured candidate,
    writable during the check and discarded after it; `LOOPWRIGHT_BASE_DIR` is the read-only
    baseline tree; `LOOPWRIGHT_STAGED_DIR` is the read-only staged context; `LOOPWRIGHT_CHECK_OUT`
    is the only output file; `LOOPWRIGHT_RUN_ID`, `LOOPWRIGHT_STEP_ID`, `LOOPWRIGHT_CHECK_ID`
    identify the slot. No controller credential reaches the environment.
  - `$LOOPWRIGHT_CHECK_OUT` is strict JSON `{ detail?, metrics?, findings? }` with at most 64 KiB;
  `passed` and `summary` keys are refused. `metrics` and `findings` pass the same bounds as gate
    verdicts ([gate.ts](../packages/controller/src/gate.ts)).
  - Exit `0` is `passed`. Any other exit is `failed` with reason `check_failed`. A run past
    `timeoutMs` is `failed` with reason `check_timeout`; the process group is killed.
  - The check output and a bounded stderr tail are stored as the verifier output artifact bound to
    `candidateDigest`, exported by `inspect` in `verification.json`, and `detail` reaches the
    author through `onRework` exactly as a gate denial does today
    ([controller.ts](../packages/controller/src/controller.ts)).
- Budgets: the check consumes wall time. `check` refuses a `timeoutMs` that cannot fit between
  `controls.drainReserveMs` and `budgets.wallTimeMs` at admission.
- One implementation of the script contract: the shared pieces (environment names, output
  parsing, path rules) move to a module both Taskpack mode and the controller import. The
  Taskpack sandbox backends stay where they are
  ([sandbox.ts](../packages/taskpack/src/sandbox.ts)).
- Acceptance:
  - `loopwright check` accepts a registry with a `command.v1` handler plus
    `controls.localChecks.backend: direct`, and refuses the same registry without the control
    (`CONFIG_SCHEMA`), with a script outside `scope.protected` (`TASKPACK_SCOPE_VIOLATION`
    equivalent), and with a reserved `env` name.
  - A controller test runs a two-step plan (agent via `exec`, check via `command.v1`) where the
    script writes `$LOOPWRIGHT_CHECK_OUT` with metrics; the run settles `completed`, the output
    artifact carries the metrics, and `onRework` returns `detail` to the author when the script
    exits non-zero.
  - A test proves the candidate materialization is discarded and the captured overlay is
    byte-identical before and after the check.
  - `closure --verify-failures` keeps its counts with one new `closed_local` row for the
    feature and no falsified promotion.

#### F2. `exec` adapter for agent roles (phase 1)

`roleProfiles[]` accepts `adapter: exec`.

- Required keys: `id`, `adapter: exec`, `selection` (routing metadata), `tools`, `runtimeRef:
  null`, `providerCredentialRef: null`, `mcp: null`, and `exec: { command, args?, env?,
  credentialRefs?, timeoutMs, captureBytes? }`.
- `command` is 1..64 argv entries without NUL, newline, or a leading `-`. `env` holds non-secret
  values; `${NAME}` templates resolve through `environmentBindings` as today. `credentialRefs`
  names `credentialBindings` with the new `consumer: exec`; their `environmentNames` are placed
  in the child environment from the in-memory vault.
- Dispatch contract per agent step:
  - argv = `[...command, ...args, <promptFile>, <candidateDir>]`. The prompt file holds the
    effective prompt including any rework appendix. `candidateDir` is the attempt's writable
    staging directory with its read-only context files.
  - Environment is an allowlist: `PATH`, `HOME` and `TMPDIR` (the attempt scratch directory),
    `LANG`, `TERM`, the configured `env`, the bound credentials, and `LOOPWRIGHT_RUN_ID`,
    `LOOPWRIGHT_STEP_ID`, `LOOPWRIGHT_ROLE_ID`, `LOOPWRIGHT_ATTEMPT_ID`,
    `LOOPWRIGHT_SCOPE_WRITABLE` (colon-separated globs), `LOOPWRIGHT_ALLOWED_TOOLS`,
    `LOOPWRIGHT_CONTEXT_FILES`. The controller never passes its own `process.env`.
  - `cwd` is `candidateDir`. `stdin` is closed. `stdout` and `stderr` are captured up to
    `captureBytes` (default 65536) and scrubbed by `SecretScrubber`.
  - Exit `0` is `completed`. Exit `3` is `blocked` with the last non-empty stderr line as the
    reason. Any other exit is `failed`. A run past `timeoutMs` is `failed` with reason
    `exec_timeout`; the process group is killed.
  - After the exit, the controller captures the overlay through the code path `step submit`
    uses: `scope.v1`, overlay limits, symlink and hard-link refusal, protected-path invariance.
    The captured stdout is the attempt's assistant record.
  - Optional usage file: if `LOOPWRIGHT_USAGE_OUT` names a file the command wrote, the controller
    reads `{ inputTokens, outputTokens, requests, costMicrousd }` (bounded, scrubbed) into the
    usage ledger with `source: external`. Without it, token usage records zero and
    `budgets.tokens` has nothing to account; `wallTime`, `modelCalls` (one per dispatch), and
    `concurrency` enforce as hard admission.
- Lease and authority: an `exec` step runs under the same attempt, owner nonce, generation, and
  deadline as any agent step. A controller crash mid-exec leaves the attempt in the existing
  recovery path; `maxAttempts` bounds re-dispatch.
- `loopwright run` and `resume` accept plans whose roles are all `exec`. `step next` is refused
  for such plans with `CONFIG_SCHEMA` (`step` is for `delegated` roles). A plan that mixes
  `delegated` and `exec` roles fails admission.
- The format-repair policy does not apply to `exec` steps: the overlay is the artifact. If the
  DAG adds a reviewer step with a verdict schema, the reviewer must be `pi` or `delegated`.
- Acceptance:
  - `loopwright check` accepts an `exec` profile and refuses a missing `exec` block, a non-null
    `runtimeRef`, a `credentialRefs` entry without `consumer: exec`, and a mixed plan.
  - A controller test runs a plan whose `exec` command writes a file inside `scope.writable` and
    exits `0`; the run settles `completed` and `inspect` exports the file. A second test writes
    outside the scope; the run fails `scope.v1`. A third test exits `3` and the run settles
    `blocked` with the stderr reason.
  - A test proves the child environment contains no variable from the controller process beyond
    the allowlist, and that a bound credential never appears in `inspect` output.
  - A test kills a sleeping `exec` child at `timeoutMs` and asserts the process group is gone.

#### F3. Closure matrix and documentation (phase 1)

- [closure-matrix.md](../docs/contribute/closure-matrix.md) gains two rows: Managed Controller
  `command.v1` under `direct`, and the `exec` role adapter. Each row's evidence names the tests
  above. The split counts change from 23 to 25 rows; no row is promoted without evidence.
- [controller-and-registry.md](../docs/configuration/controller-and-registry.md): add
  `command.v1` to the handler table, `exec` to the role profiles, `controls.localChecks` to the
  controls table, and `consumer: exec` to credential bindings.
- New walkthrough `docs/walkthroughs/managed-controller-in-isolated-host.md`: a registry
  and controller for a single-accelerator Pod, the host properties `direct` requires, and the
  inspection of the evidence bundle.
- [cli.md](../docs/operations/cli.md): `run` and `resume` accept `exec` roles; `step` does not.
- [coding-agents.md](../docs/operations/coding-agents.md) and
  [task-contract.md](../docs/configuration/task-contract.md): cross-reference the new adapter.
- Acceptance: `npm run lint:docs` and `npm run site` pass; `docs/README.md` module map still
  routes correctly.

#### F4. Portable campaign state (phase 2)

- `loopwright evolve export --campaign <state> --snapshot --out <dir>` writes
  `campaign-snapshot.v1`: `manifest.json` (`campaignId`, generation range, `parentDigest` when
  the campaign was imported, member digests and lengths), `individuals.jsonl` (one record per
  evaluated candidate with CAS digests for code, evidence, and verdict receipt), `lineage.jsonl`,
  `islands.json`, `bandit.json`, `scratchpad/`, `team_configs.jsonl`, `blobs/sha256/<hex>`, and
  `receipts/<id>.verdict.json`. Receipts are verified fail-closed as in
  [bundle.ts](../packages/evolution/src/bundle.ts); `synthetic_fixture` receipts are refused
  without `--allow-synthetic-probe`.
- `loopwright evolve import --bundle <dir> --state <dir>` verifies every digest and receipt,
  creates a fresh `campaign.sqlite` through the existing store
  ([store.ts](../packages/evolution/src/store.ts)), restores every table verbatim, records
  `parentDigest`, and refuses a state directory that already holds a campaign.
- `loopwright evolve check --bundle <dir>` validates a snapshot offline.
- Acceptance: export → import → `evolve run` continues the campaign with the Pareto archive,
  lineage, and bandit state intact; a tampered member or receipt fails the import; a synthetic
  receipt fails without the flag.

#### F5. In-process `benchmark-gate.v1` (phase 2)

- A worker configuration may declare `deviceOwnership: host`. With it, `sandboxBackend:
  native_os` is allowed together with `probeMode: physical`, because the host already dedicates
  the device to the worker ([config.ts](../packages/hardware-runner/src/config.ts),
  [evaluator.ts](../packages/hardware-runner/src/evaluator.ts)).
- `loopwright runner inline --config worker.yaml` serves the relay and one worker in one process
  on loopback, for a controller whose `gateEndpoints` entry points at it. The two-stage
  isolation (Stage A without held-out workloads, Stage B read-only with them) is unchanged.
- Acceptance: a loopback end-to-end test runs `benchmark-gate.v1` through the inline runner on
  `synthetic_fixture`; a physical run is qualified on a CUDA host with `deviceOwnership: host`.
  `closure --verify-failures` reports the physical row as `blocked_external` until that
  qualification exists.

### Notes / Constraints / Caveats

- Host profile: the controller runs as a non-root user with all capabilities dropped,
  `allowPrivilegeEscalation: false`, RuntimeDefault seccomp, no service account token, no host
  paths. It needs egress only to the model provider, and only the `exec` child makes that call.
- SQLite profile: ADR 0001 accepts only the measured darwin/arm64 Node SQLite profile. Managed
  Controller runs in Pods execute on linux/amd64 and linux/arm64. The state package tests must
  pass on those profiles in CI before F1 and F2 ship.
- Handler digests: `installedHandlerDigests()` keeps hashing the installed tree
  ([handlers.ts](../packages/controller/src/handlers.ts)); adding `command.v1` to the controller
  changes the digests of existing installations once, as any controller change does.
- Limits reuse [limits.ts](../packages/core/src/limits.ts): `detail` 16384 chars, 64 metrics,
  64 findings. New limits: `captureBytes` 1024..1048576, `exec.command` entries 1..64,
  `localChecks.timeoutMs` 1000..3600000.
- Evidence levels: `command.v1` is `local_execution`; the Taskpack vocabulary in
  [contracts.ts](../packages/core/src/contracts.ts) already names it.

### Boundaries

- **Always:** fail closed when `controls.localChecks.backend: direct` is absent; scrub every
  captured byte with `SecretScrubber`; pass an allowlisted environment only; apply the delegated
  overlay checks to `exec`; kill the child's process group on timeout and cancel; record
  `local_execution` evidence bound to the candidate digest.
- **Ask first:** new environment variable names; any change to Taskpack `command.v1` parameters
  or host policy; any change to the closure split beyond the two new rows; a `docker` backend
  for Managed Controller checks.
- **Never:** auto-detect or fall back to `direct`; let an `exec` role write outside
  `scope.writable`; serialize a credential; weaken owner, generation, or nonce fencing; let a
  `command.v1` script read the run store, the registry, or other runs' artifacts.

### Risks and Mitigations

- `direct` is used on a shared host → the control is explicit and documented; the walkthrough
  states the required host properties; `check` prints the attestation in its summary.
- Child environment leaks a controller secret → allowlisted environment, vault assertion on
  captured output, and a test that diffs the child environment against the allowlist.
- Long checks starve `drainReserveMs` → admission refuses a `timeoutMs` that cannot fit; the
  deadline check runs before launch and during execution.
- `node:sqlite` behaves differently on linux/amd64 → CI runs the state and controller suites on
  both linux profiles; the state package keeps `--concurrency 1`.
- An `exec` child ignores `allowedTools` → the overlay is re-validated by the controller; tools
  are advisory for `exec`, as for any external agent.
- Identical failures halt a lineage early → intended; `detail` is part of the evidence digest,
  so a different stderr tail is a different signature.

## Design Details

### Commands

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm run lint:docs
npm run site
node scripts/run-tests.mjs --pkg controller
node scripts/run-tests.mjs --pkg state --concurrency 1
node scripts/run-tests.mjs --pkg taskpack
node scripts/run-tests.mjs --pkg evolution --concurrency 1
node packages/cli/dist/main.js closure --verify-failures
```

### Project Structure

```text
packages/core/src/contracts.ts          # evidence vocabulary, new limits
packages/core/src/limits.ts             # captureBytes, command entries, localChecks timeout
packages/controller/src/registry.ts    # command.v1 handler parameters, exec role profile, consumer: exec
packages/controller/src/config.ts      # controls.localChecks, admission consistency
packages/controller/src/verification.ts # command.v1 slot execution under direct
packages/controller/src/verifier-worker.ts
packages/controller/src/controller.ts  # exec dispatch instead of awaiting_role; refusal of mixed plans
packages/controller/src/step.ts        # exec roles never yield; capture path shared with submit
packages/controller/src/credentials.ts # consumer: exec bindings, scrubbing of captured output
packages/taskpack/src/sandbox.ts       # imports the shared script-contract module (no behavior change)
packages/cli/src/closure.ts            # two new rows
packages/cli/src/evolve.ts             # phase 2: export --snapshot, import, check --bundle
packages/evolution/src/bundle.ts       # phase 2: campaign-snapshot.v1 writer and reader
packages/hardware-runner/src/config.ts # phase 2: deviceOwnership
docs/configuration/controller-and-registry.md
docs/contribute/closure-matrix.md
docs/walkthroughs/managed-controller-in-isolated-host.md
docs/operations/cli.md
```

### Code Style

Strict ESM NodeNext, no `any`, untrusted records validated with the existing `record`/`list`
helpers. The registry entry and the role profile a sandbox runner writes:

```yaml
handlers:
  - id: forge-evaluate
    version: 1
    kind: check
    implementation: command.v1
    digest: { algorithm: sha256, hex: <installedHandlerDigests()> }
    parameters:
      checkId: forge-evaluate
      script: scripts/forge-evaluate.sh
      args: []
      env: { FORGEVO_KERNEL_ID: rmsnorm_0123456789abcdef }
      toolchainPaths: []
      networkMode: none
      timeoutMs: 600000
    capabilities: [local_execution, read_only]
roleProfiles:
  - id: author
    adapter: exec
    selection: { provider: openai, model: gpt-5, thinking: medium }
    tools: [read, write, edit]
    runtimeRef: null
    providerCredentialRef: null
    mcp: null
    exec:
      command: [forgevo-author]
      env: { FORGEVO_LLM_BASE_URL: "https://api.example.com/v1" }
      credentialRefs: [llm-token]
      timeoutMs: 600000
```

```ts
/** What the controller hands a `command.v1` script and what it reads back. */
export interface LocalCheckSpec {
  readonly script: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly toolchainPaths: readonly string[];
  readonly networkMode: 'none' | 'loopback-only';
  readonly timeoutMs: number;
}

export interface LocalCheckOutcome {
  readonly status: 'passed' | 'failed';
  readonly reason: 'check_passed' | 'check_failed' | 'check_timeout';
  readonly output: { readonly detail?: string; readonly metrics?: MetricsMap; readonly findings?: readonly StructuredFinding[] };
  readonly stderrTail: string;
}
```

### Implementation Plan

> TODO — completed by `my-plan`.

### Test Plan

> TODO — completed by `my-plan`.

## Alternatives

- **Loopback `gate.v1` service in the sandbox.** Works today; needs an HMAC secret, a listener,
  and a second protocol inside an already isolated Pod. Rejected once `command.v1` runs in-process.
- **Driving `loopwright step next` / `step submit` from the runner** (delegated roles). Works
  today; keeps an orchestration loop inside every runner and leaves `run` unusable unattended.
  Rejected in favor of the `exec` adapter.
- **Taskpack mode for sandbox runs.** It already has `command.v1`; it also brings triggers,
  upstreams, publication, and a different trust model. The requirement is Managed Controller.
- **Docker-in-Pod for the `pi` adapter.** Needs a socket or a sidecar daemon, which a `restricted`
  Pod forbids. Delegated and `exec` roles need no container runtime.
- **Remote state store or WAL shipping.** Rejected for run and campaign authority: the store is
  the fence (ADR 0001). Portable snapshots give cross-host continuity without a service.
- **A `docker` backend for Managed Controller checks.** Useful on shared hosts; not needed by the
  first consumer. Deferred; the `runtimeProfiles` docker settings are the natural home.

## Open Questions

1. Which CI runners qualify `node:sqlite` for the state package on linux/amd64 and linux/arm64,
   and does the frozen profile (`synchronous EXTRA`, `fullfsync`) hold there?
2. Should `direct` be a controller-level control (this spec) or a per-handler parameter when a
   plan mixes local and remote checks?
3. Is the optional usage file the right shape for `exec` token accounting, or should `exec`
   report usage on stdout as a trailing JSON line?
4. Should phase 2 allow `exec` and `delegated` roles in one plan by running `exec` inline during
   `step submit`?
5. Does the inline runner (F5) need its own relay authentication, or may it bind the controller
   and worker identities in-process without HMAC?
6. Which analytics export format (Parquet or JSONL) would operators read, and is it worth a
   dependency on a Parquet writer?
