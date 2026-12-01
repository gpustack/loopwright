# Spec: Managed Controller in-process execution: `command.v1` checks, exec roles, and portable campaign state

Status: Building
Type: Feature

## Summary

Let a Managed Controller run execute entirely on an already isolated host: a restricted Pod that
owns exactly one accelerator, has no Docker socket, no relay, and makes no model call itself.
Add `command.v1` to the Managed Controller handler table so a protected script in the task
repository becomes the verifier, executed in the controller's own environment under a `direct`
backend that the TrustedRegistry attests. Its evidence is a new level, `host_execution`, which
no other handler produces, so a consumer can tell it apart from sandboxed local execution. Add
an `exec` role adapter so `loopwright run` hands each agent step to a local command and captures
the overlay with the same scope and overlay checks as a delegated submit, with the same
unknown-outcome discipline as the other adapters. Keep the fencing authority, the `pi` adapter,
and Taskpack mode unchanged. In a second phase, make evolution campaigns portable (`evolve
export --snapshot`, `evolve import`) and run `benchmark-gate.v1` in-process on a host that
already owns the device. The first consumer is the gpustack-operator `ModelDeploymentForger`
sandbox runner (gpustack/forgevo).

## Motivation

### Goals

1. **G1 · Unattended Managed Controller runs in an isolated container.** A run whose checks are
   protected scripts and whose roles are local commands completes with `loopwright run` in a
   `restricted` Pod: no Docker, no relay, and no model call from the Loopwright process. The
   only credential Loopwright handles is the exec child's, resolved in memory for that child.
2. **G2 · Evidence stays honest.** A `command.v1` check under `direct` yields `host_execution`
   evidence, bound to the candidate digest and to the registry that attested the host. An
   `exec` step's overlay passes `scope.v1`, overlay limits, and the symlink, hard-link, and
   protected-path invariants that a delegated submit passes. A crashed or unknown outcome is
   never retried silently.
3. **G3 · No regression.** `pi` and `delegated` roles, Taskpack `command.v1`, lease fencing,
   and the closure matrix keep their current behavior. New capability rows record only what
   tests prove.
4. **G4 · Portable campaign state (phase 2).** A campaign archive exports to a verified,
   self-contained snapshot and imports into a fresh `campaign.sqlite` with a fresh authority,
   so a campaign can continue across hosts without a remote database.
5. **G5 · In-process hardware gate (phase 2).** `benchmark-gate.v1` runs without a relay and a
   Docker worker when the host already dedicates the device to the run, and its receipts say
   that the isolation was attested by the host, not enforced by a container.

### Non-Goals

- A remote state store (PostgreSQL, Redis, object storage) for run or campaign authority. The
  local fenced SQLite store stays the authority ([ADR 0001](../docs/contribute/adr/0001-local-state-authority.md)).
- Shipping SQLite write-ahead logs or pages to object storage.
- Changing Taskpack mode's `command.v1`, its sandbox backends, its host policy, or its script
  contract. Managed Controller `command.v1` is a sibling contract defined here, not a shared
  implementation.
- Enforcing isolation that the host does not provide under `direct`: no mount namespaces, no
  network policy, no process-tree containment.
- Running the `pi` adapter without Docker, or on a profile other than `linux/arm64`.
- Mixing `exec` with `pi` or `delegated` roles in one plan.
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

`TrustedRegistry.spec.handlers[]` accepts `implementation: command.v1` with `kind: check` and
`capabilities: ['host_execution']`. `host_execution` is a new capability and a new evidence
level in [contracts.ts](../packages/core/src/contracts.ts): repository code ran in the
controller's own environment on a host whose isolation the registry attests.

- **Attestation lives in the registry.** `TrustedRegistry.spec.host.localChecks: { backend:
  direct }` is required when the registry holds a `command.v1` handler. The registry is
  digest-pinned and outside every untrusted root
  ([config.ts](../packages/controller/src/config.ts)), so the attestation enters `planDigest`
  and the run lock. `ControllerConfig` carries nothing about execution backends. `check`
  refuses the registry without it (`CONFIG_SCHEMA`) and refuses any other backend value.
- **What `direct` means, stated honestly.** The controller's own environment is the sandbox.
  Loopwright enforces scope on the overlay, bounds time and output, and records what ran. It
  does not enforce read-only paths, network isolation, or secrecy of the run store against a
  script that runs under the same user ID: such a script can change file modes, open network
  connections the host allows, read the store, and read the controller's `/proc/<pid>/environ`.
  The walkthrough states these limits. An operator who needs them enforced does not attest
  `direct`.
- **Parameters.** `checkId` (identifier), `script` (repository-relative path), `args` (0..64
  strings), `env` (0..32 entries, names `^[A-Z][A-Z0-9_]{0,63}$`, `LOOPWRIGHT_*` names
  refused), `toolchainPaths` (0..32 repository-relative paths), `timeoutMs` (1000..3600000).
  Unknown keys fail `CONFIG_SCHEMA`, as for every handler.
- **Where the script comes from.** The script's parent directory is materialized from the
  baseline tree at `target.sourceRevision`, never from the candidate, and that whole directory
  must lie under `scope.protected` (a glob such as `scripts/**`). Sibling files in it are
  trusted operator code by this rule. The script must carry the executable bit in the committed
  tree.
- **Validation split.** `loopwright check` validates the schema, the protected-scope rule, and
  the budget fit; it has no repository and does not resolve files. Admission (`run`, `resume`,
  `step next`, which take `--repo`) resolves the script and `toolchainPaths` at
  `sourceRevision`, checks the executable bit, and records the directory digest in the compiled
  slot, which `planDigest` covers. `TaskLock` does not change. A missing or non-executable
  script at admission fails `CONFIG_REFERENCE`. On `resume` and reconcile the retained plan
  artifact carries the digest, and `LocalCheck` re-verifies digest, executable bit, protection, and
  toolchain before dispatch. `check` refuses a plan whose `allowedEvidenceLevels` for a
  `command.v1` slot lacks `host_execution`.
- **Script contract.** Managed Controller defines its own contract; it does not reuse the
  Taskpack one. Environment: `PATH` is `/usr/local/bin:/usr/bin:/bin` with `toolchainPaths`
  prepended; `HOME` and `TMPDIR` point at a disposable scratch directory; `LANG=C.UTF-8`;
  `TERM=dumb`; `LC_ALL=C.UTF-8`; `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=/usr/bin/false`; `LOOPWRIGHT_CANDIDATE_DIR` is a
  disposable materialization of the captured candidate, writable during the check and discarded
  after it; `LOOPWRIGHT_BASE_DIR` is the read-only baseline tree; `LOOPWRIGHT_STAGED_DIR` is the
  read-only staged context; `LOOPWRIGHT_CHECK_OUT` is the only output file the controller reads;
  `LOOPWRIGHT_RUN_ID`, `LOOPWRIGHT_STEP_ID`, `LOOPWRIGHT_CHECK_ID` identify the slot. The child's
  working directory is `LOOPWRIGHT_BASE_DIR`; its stdout is not part of the contract and is
  discarded. No
  controller credential reaches the environment. `$LOOPWRIGHT_CHECK_OUT` is strict JSON
  `{ detail?, metrics?, findings? }` with at most 64 KiB; `passed` and `summary` keys are
  refused; `metrics` and `findings` pass the bounds in [gate.ts](../packages/controller/src/gate.ts).
- **Authority path.** `LocalCheck.run(job, signal)` mirrors `Gate.run`: intent, dispatch
  permit, binding marker, execution, proof marker, receipt, `VerifiedCheck`. The child runs in
  its own process group; the group ID is written into the binding marker before the proof
  marker exists. Exit `0` is `passed`; any other exit is `failed` with reason `check_failed`;
  a run past `timeoutMs` is `failed` with reason `check_timeout` and the process group is
  killed. A child that called `setsid` can escape the group; recovery and Pod exit are the
  backstops, and the test asserts only the group. An operation that the controller finds
  without a proof marker after a crash, with or without a binding marker, settles `blocked` with `EVIDENCE_UNAVAILABLE` after the
  recorded group is killed; it is never re-dispatched under the same operation.
- **Evidence.** The output artifact and a bounded, scrubbed stderr tail are bound to
  `candidateDigest`. The receipt carries `method: 'direct_script'`, the script path, the script
  directory digest, and the registry digest. `inspect` exports them in the inspect bundle's
  `verifier-receipts.json` (core's `verification.json` rows keep their own shape).
  `onRework` returns `detail` to the author: the controller's rework summary must extract
  `detail` for `command.v1` slots as it does for gate slots today
  ([controller.ts](../packages/controller/src/controller.ts)). A run accepts `host_execution`
  evidence only when `acceptance.checks[].allowedEvidenceLevels` lists it.
- **Budgets.** The check consumes wall time. `check` refuses a `timeoutMs` that cannot fit
  between `controls.drainReserveMs` and `budgets.wallTimeMs`.
- Acceptance:
  - `loopwright check` accepts a registry with a `command.v1` handler and
    `host.localChecks.backend: direct`, and refuses the same registry without the attestation
    (`CONFIG_SCHEMA`), with an unknown parameter (`CONFIG_SCHEMA`), with a reserved `env` name
    (`CONFIG_SCHEMA`), and with capabilities other than `['host_execution']`
    (`CAPABILITY_UNSUPPORTED`).
  - Admission refuses a script outside `scope.protected` (`CONFIG_SCHEMA`), a script whose
    directory is not fully protected (`CONFIG_SCHEMA`), and a missing or non-executable script
    (`CONFIG_REFERENCE`).
  - A controller test runs a plan whose `command.v1` script writes metrics and exits `0`; the
    check passes with `host_execution` evidence, the output artifact carries the metrics, and
    the receipt names the method and the script digest. A second script exits non-zero and the
    author receives `detail` through `onRework`. A third sleeps past `timeoutMs` and the check
    settles `check_timeout` with the process group gone.
  - A test proves the candidate materialization is discarded and the captured overlay is
    byte-identical before and after the check.
  - A test kills the controller between the binding and proof markers; on recovery the operation
    settles `blocked` with `EVIDENCE_UNAVAILABLE` and is not re-dispatched.

#### F2. `exec` adapter for agent roles (phase 1)

`roleProfiles[]` accepts `adapter: exec`. `RoleAdapterKind` gains `'exec'`
([types.ts](../packages/controller/src/types.ts)).

- **Profile keys.** `id`, `adapter: exec`, `selection` (routing metadata), `tools`, an optional
  `limits` block, `runtimeRef: null`, `providerCredentialRef: null`, `mcp: null`, and `exec:
  { command, args?, env?, credentialRefs?, timeoutMs, captureBytes? }`. `context` is not
  required and not read for `exec` roles. `command` is 1..64 entries; `command[0]` is an absolute
  path without NUL, newline, or a trailing slash, and no entry starts with `-` unless it is an
  argument after `command[0]`. `env` holds literal non-secret string values (the digest-pinned
  `TrustedRegistry` is never template-interpolated; dynamic or secret values flow through
  `credentialRefs` with `consumer: exec`). `timeoutMs` is bounded `1..3600000` so every dispatch
  fits inside the `3_700_000 ms` state dispatch permit ceiling and 32-bit timer limit.
- **Credentials.** `credentialBindings[]` gains `consumer: exec`. For a bound credential, the
  child receives one variable per name in `environmentNames`, each set to the resolved template
  value; the names in the template and in the child are the same. Values resolve in memory
  through the vault; `vault.assertClean` runs on every captured byte.
- **Dispatch contract per agent step:**
  - Before the spawn, the controller records an intent and takes a dispatch permit, as a gate
    does, and writes a binding marker with the attempt, step, role, prompt digest, and the
    child's process group.
  - argv = `[...command, ...args, promptFile, candidateDir]`. The prompt file holds the
    task prompt of the step's bound `pi.agent.v1` handler (`purpose: task`) plus any rework
    appendix. An `exec` role binds to that handler exactly as a `delegated` role does; dispatch is
    decided by the role profile's `adapter: exec`, never by the handler implementation.
    `candidateDir` is a fresh attempt directory
    with its read-only context files.
  - Environment is an allowlist: `PATH` fixed to `/usr/local/bin:/usr/bin:/bin`, `HOME` and
    `TMPDIR` (the attempt scratch directory), `LANG`, `TERM`, the configured `env`, the bound
    credentials, and `LOOPWRIGHT_RUN_ID`, `LOOPWRIGHT_STEP_ID`, `LOOPWRIGHT_ROLE_ID`,
    `LOOPWRIGHT_ATTEMPT_ID`, `LOOPWRIGHT_SCOPE_WRITABLE` (colon-separated globs),
    `LOOPWRIGHT_ALLOWED_TOOLS` (comma-separated tool names), `LOOPWRIGHT_CONTEXT_FILES` (colon-separated paths), and `LOOPWRIGHT_USAGE_OUT` (a file
    path inside the attempt scratch directory; the controller sets it because the command cannot
    know that path, reads the file after exit, and scrubs it). The controller never passes its
    own `process.env`.
  - `cwd` is `candidateDir`. `stdin` is closed. `stdout` and `stderr` are captured up to
    `captureBytes` (default 65536, 1024..1048576), scrubbed, and attached to the attempt record.
  - The submission is synthesized exactly as `step submit --status completed|blocked|failed`
    synthesizes it today ([step.ts](../packages/controller/src/step.ts)); `completeCapture`
    never parses the child's free text, and no `exec` step enters format repair.
  - Exit `0` is `completed`. Exit `3` is `blocked` with the last non-empty stderr line as the
    reason (halting the DAG so downstream required checks, `onRework`, and implementation repair
    do not run or overwrite `blocked` into `failed`). Any other exit is `failed` (pruning
    downstream agent steps). A run past `timeoutMs` is `failed` with reason
    `exec_timeout` and the process group killed. On normal exit, the controller still kills and
    confirms the process group gone before overlay capture so no background grandchild mutates
    `candidateDir`.
  - After the exit, the controller writes the proof marker and captures the overlay through the
    same `scanCandidateDirectory` -> `captureDelegatedRole` -> `completeCapture` path that
    `step submit` uses: `scope.v1`, overlay limits, symlink and hard-link refusal, protected-path
    invariance.
- **Same-UID trust boundary.** Like `command.v1` under `direct`, an `exec` command runs under the
  controller's own user ID inside an already isolated host (a restricted Pod with network policy,
  such as `forgevo`). Do not pair an `exec` command that executes untrusted model-generated shell
  commands with unrelated host secrets or publication tokens in the same UID.
- **Unknown outcomes.** The child's model calls are invisible to the store, so a re-dispatch
  would repeat an uncertain external effect. On recovery, an `exec` operation without a proof
  marker is settled as unknown: the run requires recovery (`RECOVERY_REQUIRED`), the recorded
  process group is killed, and the attempt directory is discarded so that a lingering child
  cannot write into the next attempt. `resumeAttempt` never re-runs `role()` for such an attempt.
- **Compilation.** [compile.ts](../packages/controller/src/compile.ts) branches on `exec`: no
  runtime profile, no provider credential, no `context` guard; `PlannedRole.policy` for an
  `exec` role is `{ tools: the declared tools, mcp: empty, limits: profile.limits or the role
  defaults }`; the credential set must equal the vault references named by `credentialRefs`;
  steps with `purpose: 'review'` are refused (`CONFIG_SCHEMA`).
  [budget-observations.ts](../packages/controller/src/budget-observations.ts) counts an `exec`
  dispatch as one model call; [recovery.ts](../packages/controller/src/recovery.ts) handles
  `exec` nodes as this section says.
- **Admission.** `run` and `resume` admit plans whose agent roles are all `exec`. A plan that
  mixes `exec` with `pi` or `delegated` roles fails admission (`CONFIG_SCHEMA`), and `step next`
  refuses `exec` plans (`CAPABILITY_UNSUPPORTED`). Consequence: in a Pod without Docker, no
  reviewer step exists in this version; the measured check is the reviewer.
- **Budgets and usage.** `wallTime`, `modelCalls` (one per dispatch), and `concurrency` enforce
  as hard admission; admission is per dispatch and happens before the spawn. `check` refuses an
  `exec` `timeoutMs` that cannot fit between `controls.drainReserveMs` and `budgets.wallTimeMs`,
  the same rule as `command.v1` `timeoutMs`. Provider calls made inside one dispatch are the
  command's responsibility. Optional usage file: the controller sets `LOOPWRIGHT_USAGE_OUT` to a
  path inside the attempt scratch directory; if the command wrote that file (`usageReported: true`),
  the controller reads `{ requests: [{ requestId, inputTokens, outputTokens, costMicrousd }] }`
  (bounded up to `LIMITS.requests`, scrubbed, namespaced per attempt as `<attemptId>:<requestId>`
  to prevent cross-rework collisions) into settled `exec-outcome` artifacts with
  `provenance: 'reported'`; without the file (`usageReported: false`), usage records
  `provenance: 'unknown'`, never zero ([usage.ts](../packages/core/src/usage.ts)). Because
  `@loopwright/state` is frozen and treats any `provenance: 'unknown'` entry in
  `LocalRunStore.requests` as `unresolvedRequests` (`reconcile_required`), `exec` usage records
  are aggregated from settled `exec-outcome` artifacts in `acceptance.ts` and `inspect.ts` rather
  than inserted into `LocalRunStore.requests`.
- Acceptance:
  - `loopwright check` accepts an `exec` profile and refuses a missing `exec` block, a
    non-null `runtimeRef`, a relative `command[0]`, a `credentialRefs` entry whose binding is
    not `consumer: exec`, and a mixed plan (`CONFIG_SCHEMA` or `CONFIG_REFERENCE` as today).
  - A controller test runs a plan whose `exec` command writes a file inside `scope.writable` and
    exits `0`; the run settles `completed` and `inspect` exports the file. A second writes
    outside the scope; the run fails `scope.v1`. A third exits `3`; the run settles `blocked`
    with the stderr reason. A fourth prints free text only; the run settles `completed` and
    never enters `repairFormat`.
  - A test kills the controller mid-exec; on resume the run reports `RECOVERY_REQUIRED`, the
    recorded process group is gone, and the attempt is not re-dispatched.
  - A test proves the child environment equals the allowlist plus the configured values, and
    that a bound credential appears in no `inspect` output.
  - A test kills a sleeping `exec` child at `timeoutMs` and asserts the process group is gone.

#### F3. Closure matrix and documentation (phase 1)

- [closure-matrix.md](../docs/contribute/closure-matrix.md) grows from 23 to 26 rows: Managed
  Controller `command.v1` under `direct` and the `exec` role adapter as `closed_local` with the
  tests above as evidence, and the in-process benchmark gate as `blocked_external` until its
  physical qualification exists. The ledger in [closure.ts](../packages/cli/src/closure.ts) and
  its tests change together. `closure --verify-failures` checks the integrated failure matrix,
  not the row count; the acceptance is that `closure` reports the new split and
  `--verify-failures` still passes.
- [controller-and-registry.md](../docs/configuration/controller-and-registry.md): `command.v1`
  in the handler table with the `host_execution` capability, `host.localChecks` beside the
  registry fields, `exec` in the role profiles, `consumer: exec` in the credential bindings, and
  the `host_execution` evidence level.
- New walkthrough `docs/walkthroughs/managed-controller-in-isolated-host.md`: a registry and
  controller for a single-accelerator Pod, the limits of `direct`, the inspection of the
  evidence bundle. It is added to `docs/README.md` (All pages and Specs sections), to
  `site/data/navigation.yaml`, and to the public site paths in
  [check-docs.mjs](../scripts/check-docs.mjs). This spec is listed in the Specs section.
- [cli.md](../docs/operations/cli.md): `run` and `resume` accept `exec` roles; `step` does not.
- [coding-agents.md](../docs/operations/coding-agents.md) and
  [task-contract.md](../docs/configuration/task-contract.md): cross-reference the new adapter
  and the new evidence level.
- Acceptance: `npm run lint:docs` and `npm run site` pass; `docs/README.md` routes correctly.

#### F4. Portable campaign state (phase 2)

- `loopwright evolve export --campaign <state> --snapshot --out <dir>` writes
  `campaign-snapshot.v1`: `manifest.json` (`campaignId`, generation range, `parentDigest` when
  the campaign was imported, member digests and lengths), `individuals.jsonl` (one record per
  evaluated candidate, passed or not, with CAS digests for code and evidence and the receipt
  digest when one exists), `campaign.json` (the campaign row without its civil timestamps),
  `lineage.jsonl`, `islands.json`, `bandit.json`, `scratchpad.jsonl` (the scratchpad index), `scratchpad/`,
  `team_configs.jsonl`, `blobs/sha256/<hex>`, and `receipts/<id>.verdict.json` for every
  individual that has an approved receipt. A receipt is verified fail-closed as
  [bundle.ts](../packages/evolution/src/bundle.ts) verifies it; `synthetic_fixture` receipts are
  refused without `--allow-synthetic-probe`.
- `loopwright evolve check --bundle <dir>` validates a snapshot offline with
  `--receipt-secret-env NAME` for receipts.
- `loopwright evolve import --bundle <dir> --state <dir> --receipt-secret-env NAME` verifies
  every digest and every receipt, refuses a state directory that already holds a campaign, and
  creates a fresh `campaign.sqlite` through the existing store
  ([store.ts](../packages/evolution/src/store.ts)) with a **fresh authority**: a new
  `campaign_meta` (new lease, new fence epoch, new clock basis, new store identity), the
  individuals, lineage, islands, bandit arms, scratchpad, and team configs copied verbatim, and
  the snapshot digest recorded in a new `snapshot_provenance` table. Clock and fence columns are
  never copied. A tampered member or receipt fails the import.
- Acceptance: export, import, and `evolve resume` continue the campaign on a host whose monotonic
  clock is lower than the exporter's, with the Pareto archive, lineage, and bandit state intact
  and no `EVOLUTION_CLOCK_DRIFT`; a snapshot with failed or preempted individuals imports with
  their status and `receipt: null`; a tampered receipt or tampered `individuals.jsonl` metric
  fails. Note: `loopwright evolve` CLI currently drives Taskpack + Pi; consumers running Managed
  Controller `exec` + `command.v1` invoke `loopwright run` or the `@loopwright/controller` +
  `@loopwright/evolution` library APIs directly.

#### F5. In-process `benchmark-gate.v1` (phase 2, feasibility first)

- A worker configuration may declare `deviceOwnership: host`. With it, `sandboxBackend:
  native_os` is allowed together with `probeMode: physical` in
  [config.ts](../packages/hardware-runner/src/config.ts), [worker.ts](../packages/hardware-runner/src/worker.ts),
  and [evaluator.ts](../packages/hardware-runner/src/evaluator.ts). `native_os` isolation uses
  bubblewrap and user namespaces on Linux
  ([evaluator.ts](../packages/hardware-runner/src/evaluator.ts)); a restricted Pod with
  RuntimeDefault seccomp usually cannot create them, so the first task is a feasibility probe
  in the target Pod profile, and the feature stays behind it.
- `hardwareProvenance` gains an optional `isolation: 'docker' | 'host_attested'`. Every receipt
  a worker running under `deviceOwnership: host` signs carries it; no worker sets it in this
  version, because F5 is blocked (see T11). An absent `isolation` marks a receipt that predates the field; only
  the docker backend could produce such a receipt, because `native_os` refuses `probeMode: physical`
  today. The type and schema live in [evidence.ts](../packages/core/src/evidence.ts) and the parser
  in [schema.ts](../packages/evolution/src/schema.ts); T9 owns both. `evolve export` refuses
  `host_attested` receipts unless `--allow-host-attested` is passed, so a host declaration never
  passes for enforced isolation.
- `loopwright runner inline --config worker.yaml` serves the relay and one worker in one process
  on loopback, for a controller whose `gateEndpoints` entry points at it. The two-stage
  isolation (Stage A without held-out workloads, Stage B read-only with them) is unchanged.
  The relay keeps its HMAC and bearer authentication unchanged; the worker configuration gains an
  optional `relay:` block and the inline runner prints the bound loopback URL. No in-process
  identity shortcut exists (Open Question 3, resolved). When the bwrap probe fails, sandbox
  negotiation falls back to `linux-landlock` today; this version does not route `deviceOwnership:
  host` through that fallback, so a negative probe stops the feature.
- Acceptance: a loopback end-to-end test runs `benchmark-gate.v1` through the inline runner on
  `synthetic_fixture`; the receipt records `isolation`; `evolve export` refuses a
  `host_attested` receipt without the flag; the closure row stays `blocked_external` until a
  CUDA qualification exists.

### Notes / Constraints / Caveats

- Host profile: the controller runs as a non-root user with all capabilities dropped,
  `allowPrivilegeEscalation: false`, RuntimeDefault seccomp, no service account token, no host
  paths. It needs egress only to the model provider, and only the `exec` child makes that call.
- Limits of `direct`: the check script runs under the controller's user ID. Loopwright records
  what ran and bounds time and output; it does not contain the script. The evidence level
  `host_execution` exists so that consumers can refuse it.
- SQLite profile: [state.md](../docs/contribute/state.md) already declares Linux arm64 and x64
  qualified, and `test.yml` shards every suite on `ubuntu-24.04` and `ubuntu-24.04-arm`. ADR
  0001 still names only darwin/arm64. ADR 0003 supersedes that sentence with the CI evidence and
  records the `fullfsync` semantics on Linux; ADRs are superseded, never edited.
- Handler digests: `installedHandlerDigests()` keeps hashing the installed tree
  ([handlers.ts](../packages/controller/src/handlers.ts)); the new evidence vocabulary lives in
  `@loopwright/core`, which that digest already covers.
- Limits reuse [limits.ts](../packages/core/src/limits.ts): `detail` 16384 chars, 64 metrics,
  64 findings. New limits: `captureBytes` 1024..1048576, `exec.command` entries 1..64,
  `localChecks.timeoutMs` 1000..3600000, `LOOPWRIGHT_CHECK_OUT` 65536 bytes.
- `repeatFailureLimit` is 2. The failure signature is the slot, handler digest, reason,
  method, parameters, and candidate digest ([repair.ts](../packages/controller/src/repair.ts));
  the check's `detail` is not part of it. A candidate that fails the same check with the same
  reason twice is halted whatever the stderr says, and the author sees `detail` on the first
  rework only.

### Boundaries

- **Always:** fail closed when `host.localChecks.backend: direct` is absent; record the method,
  script digest, and registry digest in every `command.v1` receipt; scrub every captured byte
  with `SecretScrubber`; pass an allowlisted environment only; apply the delegated overlay
  checks to `exec`; kill the child's process group on timeout and cancel; settle an operation
  without a proof marker as unknown and never re-dispatch it.
- **Ask first:** new environment variable names; any change to Taskpack `command.v1`; any
  change to the closure split beyond the three new rows; a `docker` backend for Managed
  Controller checks; accepting `host_execution` evidence in any consumer by default.
- **Never:** auto-detect or fall back to `direct`; claim isolation that `direct` does not
  provide; let an `exec` role write outside `scope.writable`; serialize a credential; weaken
  owner, generation, or nonce fencing; retry an `exec` or `command.v1` operation whose outcome
  is unknown.

### Risks and Mitigations

- `direct` is used on a shared host → the attestation is in the digest-pinned registry, the
  walkthrough states the limits, and the evidence level lets consumers refuse the result.
- A check or exec child reads the controller's environment or store under the same user ID →
  documented limit of `direct`; credentials reach only the exec child and only through the
  allowlist; consumers who cannot accept it do not attest `direct`.
- Child environment leaks a controller secret → allowlisted environment, vault assertion on
  captured output, and a test that diffs the child environment against the allowlist.
- Long checks starve `drainReserveMs` → admission refuses a `timeoutMs` that cannot fit; the
  deadline check runs before launch and during execution.
- A controller crash leaves an orphan child → the process group is recorded before execution and
  killed on recovery; `setsid` escapes are documented; the attempt directory is discarded so a
  survivor cannot touch the next attempt; the Pod exit is the final backstop.
- An `exec` child ignores `allowedTools` → the overlay is re-validated by the controller; tools
  are advisory for `exec`, as for any external agent.
- `node:sqlite` on Linux differs from darwin → CI already runs every suite on both Linux
  profiles; ADR 0003 records the qualified profiles and the `fullfsync` semantics.
- `native_os` isolation is unavailable in a restricted Pod → F5 starts with a feasibility probe
  and stays behind it; `host_attested` receipts never pass for enforced isolation. Measured
  2026-12-01: `namespaces_blocked` (see T11); F5 stays closed in this version.

## Design Details

### Commands

Environment: phase 1 runs on the developer machine (macOS arm64, Node 26) and in GitHub Actions
on `ubuntu-24.04` and `ubuntu-24.04-arm`, where `test.yml` already shards every package suite. No
remote host is needed for phase 1. F5's physical qualification needs a CUDA host through
`LOOPWRIGHT_CUDA_SSH_HOST`; without one, that evidence row stays `blocked_external`.

```sh
npm ci
npm run build
npx tsc -p tsconfig.test.json
npm run typecheck
npm run lint
npm run lint:docs
npm run site
node scripts/run-tests.mjs --pkg core
node scripts/run-tests.mjs --pkg controller
node scripts/run-tests.mjs --pkg state --concurrency 1
node scripts/run-tests.mjs --pkg taskpack
node scripts/run-tests.mjs --pkg evolution --concurrency 1
node scripts/run-tests.mjs --pkg hardware-runner
node scripts/run-tests.mjs --pkg cli
node packages/cli/dist/main.js closure --verify-failures
```

### Project Structure

```text
packages/core/src/contracts.ts            # evidence level and capability host_execution
packages/core/src/limits.ts               # captureBytes, exec command entries, localChecks timeout, CHECK_OUT bytes
packages/core/src/local-check-contract.ts # Managed Controller command.v1 contract: env names, CHECK_OUT parser, env name rule
packages/core/src/usage.ts                # provenance reported | unknown for exec request records
packages/core/src/evidence.ts             # phase 2: optional isolation on hardwareProvenance
packages/controller/src/types.ts          # RoleAdapterKind gains exec; exec profile and exec PlannedRole types
packages/controller/src/registry.ts       # command.v1 handler, host.localChecks, exec profile, consumer: exec
packages/controller/src/config.ts         # host.localChecks consistency, timeout fit
packages/controller/src/candidate-workspace.ts # moved from step.ts: materialize and scan a candidate directory
packages/controller/src/local-check.ts    # LocalCheck executor and authority (modeled on gate.ts)
packages/controller/src/exec-role.ts     # exec runner: spawn, environment allowlist, exit mapping, usage file
packages/controller/src/compile.ts       # command.v1 slot preparation at admission, exec branches, mixed-plan refusal
packages/controller/src/controller.ts    # slot routing to LocalCheck, exec branch in role(), rework detail for command.v1
packages/controller/src/step.ts         # imports candidate-workspace.ts; refuses exec plans
packages/controller/src/credentials.ts  # consumer: exec bindings
packages/controller/src/budget-observations.ts # counts exec dispatches as model calls
packages/controller/src/recovery.ts     # exec and command.v1 operations without proof settle unknown
packages/controller/src/capture.ts      # adopt path shared with step submit
packages/cli/src/closure.ts             # 23 to 26 rows
packages/cli/src/failure-matrix.ts
packages/cli/src/evolve.ts              # phase 2: export --snapshot, check --bundle, import
packages/cli/src/main.ts                # phase 2: runner inline; evolve subcommands
packages/cli/src/arguments.ts           # phase 2: new flags
packages/evolution/src/snapshot.ts      # phase 2: campaign-snapshot.v1 writer, verifier, reader
packages/evolution/src/store.ts         # phase 2: snapshot_provenance table
packages/evolution/src/bundle.ts        # phase 2: refuses host_attested receipts without the flag
packages/evolution/src/schema.ts       # phase 2: optional isolation in the provenance parser
packages/hardware-runner/src/config.ts  # phase 2: deviceOwnership
packages/hardware-runner/src/worker.ts  # phase 2: native_os with physical under deviceOwnership
packages/hardware-runner/src/evaluator.ts
packages/hardware-runner/src/provenance.ts # phase 2: isolation field
docs/configuration/controller-and-registry.md
docs/contribute/closure-matrix.md
docs/contribute/adr/0003-linux-sqlite-profiles.md
docs/walkthroughs/managed-controller-in-isolated-host.md
docs/operations/cli.md
docs/README.md
site/data/navigation.yaml
scripts/check-docs.mjs
```

### Code Style

Strict ESM NodeNext, no `any`, untrusted records validated with the existing `record`/`list`
helpers. The registry entry and the role profile a sandbox runner writes:

```yaml
spec:
  host:
    localChecks: { backend: direct }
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
        timeoutMs: 600000
      capabilities: [host_execution]
  roleProfiles:
    - id: author
      adapter: exec
      selection: { provider: openai, model: gpt-5, thinking: medium }
      tools: [read, write, edit]
      runtimeRef: null
      providerCredentialRef: null
      mcp: null
      exec:
        command: [/usr/local/bin/forgevo-author]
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

Phase 1 is T1 to T8 and ships what the first consumer needs. Phase 2 is T9 to T12. T1, T2, T9,
and T11 have disjoint `Owns:` and start together; T5 follows T2.

- [x] **T1 · Prefactor: shared candidate workspace helpers**
      Blocked by: None
      Owns: `packages/controller/src/candidate-workspace.ts`, `packages/controller/src/step.ts`, `packages/controller/test/step-engine.test.ts`
      Gate: review
      Acceptance: `materializeAttemptWorkspace` and `scanCandidateDirectory` move verbatim into `candidate-workspace.ts` with exported signatures; `step.ts` imports them; the step tests change only their imports.
      Verify: `node scripts/run-tests.mjs --pkg controller`
- [x] **T2 · Schema tracer: `command.v1`, `host.localChecks`, `exec` profiles, `consumer: exec`, `host_execution`**
      Blocked by: None
      Owns: `packages/core/src/contracts.ts`, `packages/core/src/limits.ts`, `packages/controller/src/types.ts`, `packages/controller/src/registry.ts`, `packages/controller/src/config.ts`, `packages/controller/test/registry-command-v1.test.ts`, `packages/controller/test/exec-profile.test.ts`, `packages/controller/test/config-local-checks.test.ts`, `packages/core/test/contracts.test.ts`
      Acceptance: `validateRegistry` accepts a `command.v1` handler with the F1 parameters and `host.localChecks.backend: direct`, and an `exec` profile with the F2 keys beside a `pi.agent.v1` agent handler; it refuses the F1 and F2 refusal cases with the codes named there. `loadConfiguration` refuses a registry with a `command.v1` handler but no `host.localChecks`, any backend other than `direct`, and a `command.v1` or `exec` `timeoutMs` that cannot fit between `drainReserveMs` and `wallTimeMs`. `host_execution` is accepted as an evidence level and a capability, and `RoleAdapterKind` includes `'exec'`.
      Verify: `node scripts/run-tests.mjs --pkg controller && node scripts/run-tests.mjs --pkg core`
- [x] **T3 · `LocalCheck` module: contract, executor, and authority**
      Blocked by: T1, T2
      Owns: `packages/core/src/local-check-contract.ts`, `packages/core/src/index.ts`, `packages/core/test/local-check-contract.test.ts`, `packages/controller/src/local-check.ts`, `packages/controller/src/candidate-workspace.ts`, `packages/controller/test/local-check.test.ts`, `packages/controller/test/local-check-fixtures.ts`, `packages/controller/test/fixtures/scripts/`
      Gate: review
      Acceptance: the contract module exports the environment names, the env name rule, and the `$LOOPWRIGHT_CHECK_OUT` parser (64 KiB, `passed` and `summary` refused, metric and finding bounds); `packages/core/src/index.ts` also exports the T2 limits (`LOCAL_CHECK_LIMITS`, `EXEC_LIMITS`) and `handlerCapability`. `LocalCheck.run(job, signal)` follows `Gate.run` and executes the script in its own process group with the binding marker written first: candidate materialized through the T1 helpers into a disposable directory, the F1 environment, `timeoutMs` with process-group kill, exit-code mapping, output artifact bound to `candidateDigest`, scrubbed stderr tail, receipt with `method: 'direct_script'` and the script and registry digests. The captured overlay is byte-identical before and after; an operation without a proof marker settles `blocked` with `EVIDENCE_UNAVAILABLE` and is not re-dispatched.
      Verify: `node scripts/run-tests.mjs --pkg core && node scripts/run-tests.mjs --pkg controller`
- [x] **T4 · `command.v1` controller integration**
      Blocked by: T3
      Owns: `packages/controller/src/compile.ts`, `packages/controller/src/controller.ts`, `packages/controller/src/recovery.ts`, `packages/controller/src/handlers.ts`, `packages/controller/src/errors.ts`, `packages/controller/src/retained.ts`, `packages/controller/src/acceptance.ts`, `packages/controller/src/types.ts`, `packages/controller/src/reconcile.ts`, `packages/controller/src/inspect.ts`, `packages/controller/src/run-eval.ts`, `packages/controller/test/compile.test.ts`, `packages/controller/test/rework.test.ts`, `packages/controller/test/local-check-integration.test.ts`, `packages/controller/test/recovery-cycle.test.ts`
      Gate: review
      Acceptance: admission resolves the script and `toolchainPaths` at `target.sourceRevision` from the baseline tree, requires the executable bit and a fully protected script directory, and records the directory digest in the compiled slot; `check` validates schema and budget only; the controller dispatches `command.v1` slots to `LocalCheck`, extracts `detail` for them in the rework summary, and exports the receipt through `inspect`; recovery settles a `command.v1` operation without a proof marker as `blocked`. A controller cycle test with the deterministic fake adapter as author and the T3 stub scripts settles `completed` for a passing script and reworks with `detail` for a failing one. `installedHandlerDigests()` in `handlers.ts` lists `command.v1`, and the `safePath` segment whitelist in `errors.ts` covers the new refusal paths (`host`, `localChecks`, `backend`, `command`, `script`, `env`, `toolchainPaths`, `exec`, `captureBytes`, `credentialRefs`).
      Verify: `node scripts/run-tests.mjs --pkg controller`
- [x] **T5 · `exec` runner module**
      Blocked by: T2
      Owns: `packages/controller/src/exec-role.ts`, `packages/controller/test/exec-role.test.ts`, `packages/controller/test/exec-role-fixtures.ts`
      Gate: review
      Acceptance: `runExecRole(spec, context)` validates an absolute `command[0]`, spawns `[...command, ...args, promptFile, candidateDir]` in its own process group with `cwd = candidateDir` and closed stdin, builds the F2 environment from an allowlist plus the configured `env` and the credentials supplied through a `SecretResolver` interface, captures stdout and stderr up to `captureBytes` and scrubs them, maps exit `0`, `3`, other, and timeout as F2 says, kills the group on timeout, exports the usage-file path from its context as `LOOPWRIGHT_USAGE_OUT`, and reads that file after exit into scrubbed request records. Tests cover each mapping, an environment diff against the allowlist, scrubbing, and process-group cleanup.
      Verify: `node scripts/run-tests.mjs --pkg controller`
- [ ] **T6 · `exec` controller integration**
      Blocked by: T4, T5
      Owns: `packages/controller/src/controller.ts`, `packages/controller/src/compile.ts`, `packages/controller/src/step.ts`, `packages/controller/src/credentials.ts`, `packages/controller/src/budget-observations.ts`, `packages/controller/src/recovery.ts`, `packages/controller/src/capture.ts`, `packages/controller/src/retained.ts`, `packages/controller/test/delegated-compile.test.ts`, `packages/controller/test/exec-role-integration.test.ts`, `packages/controller/test/recovery-owner.test.ts`
      Gate: review
      Acceptance: compile branches on `exec` (no runtime profile, provider credential, or context guard; the F2 `policy`; credentials equal the named refs; refuses `purpose: 'review'`); `role()` records the intent (`effect: 'local_write'`) and binding marker, takes the task prompt from the bound `pi.agent.v1` handler, sets `LOOPWRIGHT_USAGE_OUT` to a path inside the attempt scratch directory, runs the T5 runner, synthesizes the submission as `step submit` does, captures through `scanCandidateDirectory -> captureDelegatedRole -> completeCapture`, and never enters format repair; exit `3` halts the DAG (no downstream checks or rework) and settles `blocked`; `CLEANUP_FAILED` leaves the operation `dispatch_uncertain` without releasing `holdLocalActivity()` or deleting `attemptDir`; `DEADLINE` aborts settle receipt after `store.renew` and rethrow `DEADLINE`; recovery settles an `exec` operation without a proof marker as `RECOVERY_REQUIRED`, kills the recorded group, verifies `binding.workspaceDir`, and discards the attempt directory; `run` and `resume` admit all-`exec` plans and refuse mixes with `pi` or `delegated` (`CONFIG_SCHEMA`); `step next` refuses `exec` plans (`CAPABILITY_UNSUPPORTED`); `consumer: exec` bindings resolve through the vault. Tests: in-scope write settles `completed` with the file exported; out-of-scope write fails `scope.v1`; exit `3` settles `blocked` even when a required check would fail; free-text stdout never repairs; a mid-exec kill resumes as `RECOVERY_REQUIRED` without re-dispatch; a bound credential appears in no `inspect` output.
      Verify: `node scripts/run-tests.mjs --pkg controller`
- [ ] **T7 · `exec` budgets and usage ledger**
      Blocked by: T6
      Owns: `packages/controller/src/budget-observations.ts`, `packages/controller/src/controller.ts`, `packages/controller/src/acceptance.ts`, `packages/controller/src/inspect.ts`, `packages/controller/src/run-eval.ts`, `packages/controller/src/exec-role.ts`, `packages/core/src/usage.ts`, `packages/core/test/usage.test.ts`, `packages/controller/test/exec-usage.test.ts`
      Acceptance: each `exec` dispatch charges one model call under `maxModelCalls` hard admission before the spawn; settled `exec-outcome` artifacts carry reported request records (namespaced per attempt as `<attemptId>:<requestId>`, `provenance: 'reported'`) or `usageReported: false` (`provenance: 'unknown'`) without inserting `unknown` entries into frozen `LocalRunStore.requests`; `acceptance.ts` and `inspect.ts` aggregate them into `RunResult` and `usage.json`; `run-eval.ts` classifies `exec` honestly instead of counting it as `piAttempts` with `toolTelemetry: 'available'`.
      Verify: `node scripts/run-tests.mjs --pkg controller && node scripts/run-tests.mjs --pkg core`
- [ ] **T8 · Closure matrix, ADR, and documentation**
      Blocked by: T4, T6, T7
      Owns: `packages/cli/src/closure.ts`, `packages/cli/src/failure-matrix.ts`, `packages/cli/test/closure-and-failure-matrix.test.ts`, `docs/contribute/closure-matrix.md`, `docs/configuration/controller-and-registry.md`, `docs/operations/cli.md`, `docs/operations/coding-agents.md`, `docs/configuration/task-contract.md`, `docs/walkthroughs/managed-controller-in-isolated-host.md`, `docs/contribute/adr/0003-linux-sqlite-profiles.md`, `docs/README.md`, `site/data/navigation.yaml`, `scripts/check-docs.mjs`
      Acceptance: the ledger has 26 rows (two `closed_local`, one `blocked_external`) with the tests named; `closure` reports the split and `--verify-failures` passes; ADR 0003 supersedes the profile sentence of ADR 0001 with the CI evidence and the Linux `fullfsync` semantics; the handler table, the registry fields, the role profiles, the credential consumers, the evidence level, the CLI pages, the ADR table, the new walkthrough, and this spec are linked from `docs/README.md`; the walkthrough is in the site navigation and the public site paths.
      Verify: `npm run lint:docs && npm run site && node packages/cli/dist/main.js closure --verify-failures`
- [x] **T9 · Campaign snapshot module (phase 2)**
      Blocked by: None
      Owns: `packages/evolution/src/snapshot.ts`, `packages/evolution/src/index.ts`, `packages/evolution/src/store.ts`, `packages/evolution/src/bundle.ts`, `packages/evolution/src/schema.ts`, `packages/evolution/src/bundle-fs.ts`, `packages/core/src/evidence.ts`, `packages/evolution/test/snapshot.test.ts`
      Gate: review
      Acceptance: `writeCampaignSnapshot(store, outDir, { parentDigest })` writes the F4 members, includes every individual with its status and `receipt: null` when no approved receipt exists, verifies receipts fail-closed, and refuses `synthetic_fixture` without the flag; `verifyCampaignSnapshot(bundleDir, { receiptSecret })` validates offline; `importCampaignSnapshot(bundleDir, stateDir, { receiptSecret })` refuses a non-empty state directory, creates a fresh `campaign_meta` and a `snapshot_provenance` row, copies the search tables verbatim, and never copies clock or fence columns. `HardwareProvenance` gains the optional `isolation` field in core and in the evolution parser; `exportEvolutionBundle` refuses `host_attested` receipts without the flag and accepts them with it. Land that field edit first: T11 produces it.
      Verify: `node scripts/run-tests.mjs --pkg evolution --concurrency 1`
- [ ] **T10 · Snapshot CLI and documentation (phase 2)**
      Blocked by: T8, T9
      Owns: `packages/cli/src/evolve.ts`, `packages/cli/src/main.ts`, `packages/cli/src/arguments.ts`, `packages/cli/test/evolve-snapshot.test.ts`, `docs/configuration/campaign-snapshots.md`, `docs/contribute/internals.md`, `docs/operations/cli.md`, `docs/README.md`, `site/data/navigation.yaml`
      Acceptance: `evolve export --snapshot`, `evolve check --bundle`, and `evolve import` exist with `--receipt-secret-env` (optional when the snapshot contains no signed receipts, required fail-closed when any individual has a non-null receipt), `--allow-synthetic-probe`, and `--allow-host-attested`, and exit codes consistent with the other `evolve` commands; `evolve-snapshot.test.ts` asserts the real `evolve resume` continuation on a host with a lower monotonic clock; `docs/contribute/internals.md` lists the `snapshot_provenance` table; `docs/README.md` and the site navigation index the new page; `lint:docs` and `site` pass.
      Verify: `node scripts/run-tests.mjs --pkg cli && npm run lint:docs && npm run site`
- [ ] **T11 · In-process benchmark gate, feasibility first (phase 2)**
      Blocked by: None
      Owns: `packages/hardware-runner/src/config.ts`, `packages/hardware-runner/src/worker.ts`, `packages/hardware-runner/src/evaluator.ts`, `packages/hardware-runner/src/provenance.ts`, `packages/hardware-runner/src/relay-server.ts`, `packages/hardware-runner/src/index.ts`, `packages/hardware-runner/test/**`, `packages/cli/src/main.ts`, `packages/cli/src/arguments.ts`, `packages/cli/test/runner-inline.test.ts`
      Gate: review
      Status: blocked_external (2026-12-01). The probe ran under PSA `restricted` on kind v0.33 (Kubernetes 1.37, containerd 2.3.4, kernel 6.17) and settled `namespaces_blocked`: RuntimeDefault seccomp denies namespace creation (`clone(CLONE_NEWUSER)` -> `EPERM`), and even with seccomp relaxed (which PSA `restricted` forbids) the host's Ubuntu `kernel.apparmor_restrict_unprivileged_userns=1` transition kept `unconfined` processes from setting up userns uid mapping/loopback; Landlock ABI was not probed via syscall. Stage 1 is delivered (`packages/hardware-runner/test/bwrap-namespace-probe.test.ts` holds `RECORDED_PROBE_OUTCOME`); no feature code was written and the stage-2 `Owns:` widenings are void.
      Acceptance: first, a recorded probe decides whether `native_os` can create its namespaces under the target Pod profile (RuntimeDefault seccomp, all capabilities dropped); if it cannot, the task reports that and stops before any feature code. Then `deviceOwnership: host` permits `sandboxBackend: native_os` with `probeMode: physical`, `hardwareProvenance.isolation` (the optional T9 field) records `docker` or `host_attested`, and `loopwright runner inline --config worker.yaml` serves relay and worker in one process on loopback; a loopback end-to-end test runs `benchmark-gate.v1` through the inline runner on `synthetic_fixture`; the physical evidence row stays `blocked_external`.
      Verify: `node scripts/run-tests.mjs --pkg hardware-runner && node scripts/run-tests.mjs --pkg cli`
- [ ] **T12 · In-process gate documentation (phase 2)**
      Blocked by: T8, T10, T11
      Owns: `docs/operations/cli.md`, `docs/configuration/task-contract.md`, `docs/contribute/closure-matrix.md`, `docs/README.md`
      Acceptance: the feasibility probe, its recorded `namespaces_blocked` verdict, the `isolation` field, and the `blocked_external` row are documented and indexed; `runner inline` and `deviceOwnership` are documented as not implemented in this version because the probe blocked them.
      Verify: `npm run lint:docs && npm run site`

### Test Plan

- [x] The owners of the involved components may require updates to existing tests to make this code
solid enough prior to committing the changes necessary to implement this enhancement.

#### Prerequisite testing updates

- Controller fixtures (`config-fixtures.ts`, `scheduling-fixtures.ts`) gain a registry with a
  `command.v1` handler and `host.localChecks: { backend: direct }`, and a stub script directory
  under `test/fixtures/scripts/` with five scripts: pass (writes metrics), fail (exits `1` with a
  stderr reason), sleep (runs past `timeoutMs`), write-outside-candidate (attempts a write
  under the baseline), and print-env (prints its environment for the contract diff).
- A stub `exec` command under `packages/controller/test/exec-role-fixtures.ts`: writes one file
  inside `scope.writable`, one outside it, exits `3`, sleeps past `timeoutMs`, calls `setsid`
  and forks a child, and prints a provided secret to stdout.
- CI: `test.yml` already shards every package on `ubuntu-24.04` and `ubuntu-24.04-arm`; T8
  records that evidence in ADR 0003. No workflow change is expected.

#### Unit tests

The repository runs `node:test` without coverage measurement, so no coverage percentage is
tracked. Every new module has a named test file; every changed validation path has a refusal case
with the exact error code asserted.

- `packages/core`: phase 1 - `local-check-contract.test.ts` (parser bounds, reserved keys, env
  name rule), `contracts.test.ts` additions (`host_execution` level and capability),
  `usage.test.ts` additions (`provenance: 'reported' | 'unknown'`).
- `packages/controller`: phase 1 - `registry-command-v1.test.ts`, `exec-profile.test.ts`,
  `config-local-checks.test.ts`, `local-check.test.ts`, `local-check-integration.test.ts`,
  `exec-role.test.ts`, `exec-role-integration.test.ts`, `exec-usage.test.ts`,
  `step-engine.test.ts` (imports only), `compile.test.ts`, `rework.test.ts`,
  `delegated-compile.test.ts`, `recovery-cycle.test.ts`, `recovery-owner.test.ts` additions.
- `packages/taskpack`: phase 1 - unchanged and green (no Taskpack change in this spec).
- `packages/cli`: phase 1 - `closure-and-failure-matrix.test.ts` rows; phase 2 - `evolve-snapshot.test.ts`,
  `runner-inline.test.ts`.
- `packages/evolution`: phase 2 - `snapshot.test.ts` (write, verify, import on a host with a
  lower monotonic clock, failed individuals without receipts, tamper, synthetic refusal,
  non-empty state refusal, `host_attested` refusal in export).
- `packages/hardware-runner`: phase 2 - `deviceOwnership` validation, the namespace feasibility
  probe, `isolation` in provenance, inline relay and worker loopback on `synthetic_fixture`.

#### Integration tests

- `local-check-integration.test.ts`: a full controller cycle with the deterministic fake adapter
  as author and a `command.v1` script; passing script settles `completed` with `host_execution`
  evidence, failing script reworks with `detail`, `verification.json` carries the receipt with
  method and digests, and the overlay digest is invariant across the check.
- `exec-role-integration.test.ts`: the stub outcomes through `run` (`completed`, `scope.v1`
  failure, `blocked`, `failed`), free-text stdout without `repairFormat`, and `inspect` output
  scrubbing.
- Recovery suites: a controller killed between the binding and proof markers of a `LocalCheck`
  or an `exec` operation settles `blocked` or `RECOVERY_REQUIRED`, kills the recorded group,
  discards the attempt directory, and never re-dispatches the same operation.
- Admission: `check`, `run`, and `step next` refuse `pi` + `exec` and `delegated` + `exec` plans
  at admission with the same code.
- Repeated failure: a `command.v1` check that fails twice with the same reason on an unchanged
  candidate halts with `REPEAT_FAILURE` whatever the stderr says.
- `evolve-snapshot.test.ts` (phase 2): export, check, import, resume on `synthetic_fixture`
  verdicts, including failed and preempted individuals.

#### e2e tests

- The first end-to-end consumer is the forgevo runner, whose own e2e drives `loopwright run`
  with a real `exec` author and a real `command.v1` harness inside a restricted container; that
  test owns the cross-repository e2e, including the `direct` probe: a script that tries to read
  the store, the registry, and the controller's `/proc/<ppid>/environ`, asserting that the
  receipt and lock mark the `direct` attestation even where the reads succeed.
- This repository adds one manual walkthrough run of
  `docs/walkthroughs/managed-controller-in-isolated-host.md` in a `node:26` container on
  linux/amd64 before T8 ships, recorded in the walkthrough's verification notes.
- `closure --verify-failures` remains the e2e gate for the failure matrix; the physical CUDA
  qualification for T11 is an external qualification and stays `blocked_external` until it runs.

## Alternatives

- **Loopback `gate.v1` service in the sandbox.** Works today; needs an HMAC secret, a listener,
  and a second protocol inside an already isolated Pod. Rejected once `command.v1` runs in-process.
- **Driving `loopwright step next` / `step submit` from the runner** (delegated roles). Works
  today; keeps an orchestration loop inside every runner and leaves `run` unusable unattended.
  Rejected in favor of the `exec` adapter.
- **Taskpack mode for sandbox runs.** It already has `command.v1`; it also brings triggers,
  upstreams, publication, and a different trust model. The requirement is Managed Controller.
- **Sharing the Taskpack `command.v1` implementation.** Taskpack depends on the controller, not
  the reverse; its contract differs in environment names, detail limits, and scrub-versus-refuse
  semantics. Unifying them would change Taskpack behavior, a Non-Goal. Managed Controller
  defines its own contract in `@loopwright/core`.
- **The `direct` attestation in `ControllerConfig`.** `ControllerConfig` lives in an untrusted
  root; a run author could turn on unsandboxed execution. Rejected; the attestation lives in the
  digest-pinned registry.
- **Docker-in-Pod for the `pi` adapter.** Needs a socket or a sidecar daemon, which a `restricted`
  Pod forbids. Delegated and `exec` roles need no container runtime.
- **Re-dispatching an `exec` attempt after a crash.** Repeats an uncertain paid call and can leave
  two writers in one directory. Rejected; unknown outcomes settle as unknown.
- **Copying a campaign store verbatim across hosts.** Copies clock and fence state and fails the
  store's clock guard. Rejected; import creates a fresh authority.
- **Remote state store or WAL shipping.** Rejected for run and campaign authority: the store is
  the fence (ADR 0001). Portable snapshots give cross-host continuity without a service.
- **A `docker` backend for Managed Controller checks.** Useful on shared hosts; not needed by the
  first consumer. Deferred; the `runtimeProfiles` docker settings are the natural home.
- **Binding controller and worker identities in-process for the inline runner, without HMAC.**
  Rejected: a second trust path that exists in one mode only. The relay's HMAC and bearer
  authentication stay unchanged.
- **Coupling `campaign-snapshot.v1` (`manifest.json`) to `gpustack-forge-snapshot/v1` (`snapshot-manifest.json`), or adding a single-file archive mode inside Loopwright.**
  Rejected: Loopwright stays agnostic to Kubernetes CRDs and `gpustack-operator` ingest rules, and
  `gpustack-operator` stays agnostic to Loopwright's internal schema. The thin `forgevo` adapter
  packs Loopwright's `campaign-snapshot.v1` directory into a single deterministic archive
  (`campaign-snapshot.tar` / `.tar.zst`) alongside a 1-entry `snapshot-manifest.json` inside
  `GPUSTACK_FORGE_STATE_DIR` (keeping well below the operator's `MaxFiles = 1024` limit and
  avoiding small-file Peer Sync amplification), and unpacks to `/tmp` on the next Pod before
  `evolve import`.
- **Running F5 (`benchmark-gate.v1` + `sandboxBackend: native_os` / `bubblewrap` + `runner inline`) inside a PSA `restricted` Pod.**
  Deferred / `blocked_external`: the recorded feasibility probe (`bwrap-namespace-probe.test.ts`)
  proved `RuntimeDefault` seccomp blocks `clone(CLONE_NEWUSER)` (`EPERM`). In a `restricted` Pod
  (`gpustack-operator` `ForgeSandbox`), `forgevo` closes the online forge loop through F1
  (`command.v1` under `host.localChecks.backend: direct`) and F2 (`adapter: exec`) without
  `bubblewrap`, user namespaces, or a loopback relay.
- **Requiring a shared HMAC receipt secret for direct-mode campaign snapshot import.**
  Rejected: when a campaign evaluates candidates via `command.v1 (direct)` rather than signed
  `benchmark-gate.v1` receipts, individuals carry `receipt: null`; cross-Pod tamper resistance is
  provided by the host's content-addressed read-only volume (`manifestDigest`), and `evolve
  import` / `check` do not require `--receipt-secret-env` when no individual carries a non-null
  receipt.
- **Driving Managed Controller `exec` + `command.v1` directly from `loopwright evolve` CLI in this spec.**
  Deferred: `loopwright evolve` CLI currently drives Taskpack + Pi. In the three-layer split
  (`gpustack-operator` = Pod/GPU/PSA/NetworkPolicy/independent `forge-verifier`/state persistence;
  `loopwright` = Managed Controller `command.v1` + `exec` + `@loopwright/evolution` store and
  `campaign-snapshot.v1`; `forgevo` = thin domain orchestrator inside the runner container),
  `forgevo` composes `loopwright run` (or `@loopwright/controller`) with `@loopwright/evolution`
  directly. Bridging `loopwright evolve` CLI to Managed Controller is left for a dedicated follow-up
  spec if needed.
- **Writing `exec` usage records into frozen `LocalRunStore.requests`.**
  Rejected: `@loopwright/state` is frozen and treats any `provenance: 'unknown'` request in
  `LocalRunStore.requests` as `unresolvedRequests` (`reconcile_required`), and counts
  `maxModelCalls` as `requests.length`. `exec` usage is instead aggregated from settled
  `exec-outcome` artifacts in `acceptance.ts` and `inspect.ts` (T7).

## Open Questions

1. Should `direct` be a registry-level attestation (this spec) or also allow a per-handler
   opt-out when one registry mixes sandboxed and host-attested checks?
2. Is the usage file the right shape for `exec` token accounting, or should `exec` report usage
   on stdout as a trailing JSON line?
3. Does the inline runner (F5) need its own relay authentication, or may it bind the controller
   and worker identities in-process without HMAC? Resolved: unchanged HMAC and bearer, see F5.
4. Can `native_os` create its namespaces under the target Pod profile at all? Resolved (2026-12-01):
   `namespaces_blocked` under PSA `restricted` (`RuntimeDefault` seccomp denies `clone(CLONE_NEWUSER)`);
   F5 stays `blocked_external` in this version (see T11 and Alternatives).
5. Which analytics export format (Parquet or JSONL) would operators read, and is it worth a
   dependency on a Parquet writer?
6. Should the Taskpack reference page's `command.v1` parameter table gain the `networkMode`
   row it accepts today? Out of this spec's scope; noted for the docs owner.
