# Managed Controller in Isolated Host

Run Managed Controller unattended inside an already isolated host, such as a single-accelerator restricted Pod with no Docker socket, no hardware relay, and no model calls from the Loopwright process. Protected repository scripts verify candidates via `command.v1` under `host.localChecks.backend: direct`, while local author commands execute via `adapter: exec`.

For Docker-isolated Pi roles on a workstation or shared host, follow [Managed Controller](/loopwright/latest/docs/walkthroughs/managed-controller/index.md). For interactive host coding agents over OAuth sessions, use [Coding Agents](/loopwright/latest/docs/operations/coding-agents/index.md).

## Contents

- [Overview](#overview)
- [Step 1: Pin registry](#step-1-pin-registry)
- [Step 2: Author controller](#step-2-author-controller)
- [Step 3: Check and run](#step-3-check-and-run)
- [Step 4: Inspect evidence](#step-4-inspect-evidence)
- [Direct execution limits](#direct-execution-limits)
- [Verification](#verification)

## Overview

In an isolated single-tenant container or restricted Pod (`runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ALL`, `RuntimeDefault` seccomp, no host paths, and egress restricted to the model endpoint), the host boundary provides OS and network containment. Loopwright retains SQLite lease fencing, scope enforcement, digest pinning, output scrubbing, and verifiable receipts.

| Component | Isolated-host choice | Boundary enforced |
| --- | --- | --- |
| Agent execution | `adapter: exec` with `consumer: exec` | Allowlisted env, overlay scan, unknown-outcome recovery |
| Verification check | `command.v1` under `direct` backend | Protected script dir, `host_execution` evidence, timeout kill |
| State authority | Local fenced SQLite store | Exclusive owner lease, monotonic clock, budget admission |

## Step 1: Pin registry

Keep `registry.yaml` (`0600`) outside `cwd`, outside `dirname(controller.yaml)`, and outside `--repo`. Compute the installed `pi.agent.v1` and `command.v1` handler digests first:

```sh
node --input-type=module -e "
import { installedHandlerDigests } from '@loopwright/controller';
console.log(await installedHandlerDigests());
"
```

### TrustedRegistry

Declare `host.localChecks.backend: direct`, the `command.v1` check handler with `host_execution`, the `adapter: exec` role profile, and a `consumer: exec` credential binding:

```yaml
apiVersion: loopwright.dev/v1alpha1
kind: TrustedRegistry
metadata:
  name: isolated-pod-registry
spec:
  version: 1
  resourceVersion: rev-2026-12
  host:
    localChecks:
      backend: direct
  handlers:
    - id: author-step
      version: 1
      kind: agent
      implementation: pi.agent.v1
      digest:
        algorithm: sha256
        hex: <hash>
      parameters:
        prompt: Optimize kernels/rmsnorm.py and preserve numerical accuracy.
        purpose: task
      capabilities:
        - pi
    - id: evaluate-kernel
      version: 1
      kind: check
      implementation: command.v1
      digest:
        algorithm: sha256
        hex: <hash>
      parameters:
        checkId: evaluate-kernel
        script: scripts/evaluate.sh
        args: []
        env:
          KERNEL_ID: rmsnorm
        toolchainPaths: []
        timeoutMs: 600000
      capabilities:
        - host_execution
    - id: scope
      version: 1
      kind: check
      implementation: scope.v1
      digest:
        algorithm: sha256
        hex: <hash>
      parameters:
        checkId: null
      capabilities:
        - inert_bytes
        - read_only
    - id: no-change
      version: 1
      kind: check
      implementation: no-change.v1
      digest:
        algorithm: sha256
        hex: <hash>
      parameters:
        checkId: null
      capabilities:
        - inert_bytes
        - read_only
  roleProfiles:
    - id: author-exec
      adapter: exec
      selection:
        provider: openai
        model: gpt-5
        thinking: medium
      tools:
        - read
        - write
        - edit
      runtimeRef: null
      providerCredentialRef: null
      mcp: null
      exec:
        command:
          - /usr/local/bin/local-author
        args: [] # Optional extra arguments before promptFile and candidateDir
        env: # Optional literal non-secret environment variables
          LLM_BASE_URL: "https://api.example.com/v1"
        credentialRefs: # Optional consumer exec credential IDs
          - llm-token
        timeoutMs: 600000
        captureBytes: 65536 # Optional stdout/stderr byte cap (1024..1048576)
  resources: []
  runtimeProfiles: []
  credentialBindings:
    - id: llm-token
      consumer: exec
      destinationRef: openai
      environmentNames:
        - LLM_TOKEN
      template: "${LLM_TOKEN}"
  environmentBindings:
    - name: LLM_TOKEN
      classification: credential
      paths:
        - /spec/credentials/0/template
```

- **Attestation**: Omitting `host.localChecks.backend: direct` fails `CONFIG_SCHEMA`; Loopwright never auto-detects or falls back to `direct`.
- **Protected script**: Commit `scripts/evaluate.sh` with the executable bit (`0755`) and protect its entire parent directory under `scope.protected`.
- **Exec handler binding**: An `exec` role binds to a `pi.agent.v1` handler with `purpose: task`; `purpose: review` and mixed `exec` + `pi`/`delegated` plans fail `CONFIG_SCHEMA`.

Compute the SHA-256 digest of `registry.yaml` before writing `controller.yaml`:

```sh
REGISTRY_SHA=$(sha256sum /trust/registry.yaml | awk '{print $1}')
```

## Step 2: Author controller

### ControllerConfig

Embed the `TaskContract`, list `host_execution` in `acceptance.checks[].allowedEvidenceLevels`, protect `scripts/**`, and keep `timeoutMs + drainReserveMs <= wallTimeMs`:

```yaml
apiVersion: loopwright.dev/v1alpha1
kind: ControllerConfig
spec:
  registry:
    name: isolated-pod-registry
    digest:
      algorithm: sha256
      hex: <hash>
  task:
    apiVersion: loopwright.dev/v1alpha1
    kind: TaskContract
    spec:
      goal: Optimize kernels/rmsnorm.py and pass scripts/evaluate.sh.
      taskpack: kernel-opt
      target:
        repository: acme/kernels
        baseRevision: main
        sourceRevision: HEAD
        matrix: null
      scope:
        writable:
          - "kernels/**"
        protected:
          - "scripts/**"
      roles:
        - id: author
          adapter: exec
          provider: openai
          model: gpt-5
          thinking: medium
          tools:
            - read
            - write
            - edit
      trustedContext:
        revision: rev-2026-12
        discovery: disabled
        resources: []
      budgets:
        wallTimeMs: 900000
        totalTokens: 100000
        perCallOutputTokens: 4096
        maxModelCalls: 6
        maxConcurrency: 1
        maxFormatRepairs: 0
        maxImplementationRepairs: 2
        maxTransportRetries: 0
        enforcement:
          wallTime: hard_admission
          tokens: soft_accounting
          modelCalls: hard_admission
          concurrency: hard_admission
          formatRepairs: hard_admission
          implementationRepairs: hard_admission
          transportRetries: hard_admission
      steps:
        - id: author-change
          kind: agent
          uses: author-step
          roleId: author
          dependsOn: []
        - id: run-eval
          kind: check
          uses: evaluate-kernel
          roleId: null
          dependsOn:
            - author-change
          onRework: # Optional rework loop back to author-change
            rejectTo: author-change
            maxReworks: 2
      acceptance:
        required:
          - evaluate-kernel
        checks:
          - id: evaluate-kernel
            allowedEvidenceLevels:
              - host_execution
  profiles:
    roles:
      - roleId: author
        profileRef: author-exec
    steps:
      - stepId: author-change
        handlerRef: author-step
      - stepId: run-eval
        handlerRef: evaluate-kernel
  credentials:
    - ref: llm-token
      template: "${LLM_TOKEN}"
  controls:
    drainReserveMs: 120000
    maxAttempts: 4
    repeatFailureLimit: 2
    submission:
      mode: artifact_or_assistant
      path: null
  publication:
    mode: disabled
```

## Step 3: Check and run

Validate configuration statically with `loopwright check`, then run the full DAG unattended with `loopwright run`:

```sh
export LLM_TOKEN="provider_token_value"

loopwright check \
  --config /ops/controller.yaml \
  --registry /trust/registry.yaml \
  --registry-sha256 "$REGISTRY_SHA" \
  --json

loopwright run \
  --config /ops/controller.yaml \
  --registry /trust/registry.yaml \
  --registry-sha256 "$REGISTRY_SHA" \
  --repo /workspace/repo \
  --run-root /state/runs \
  --run-id pod-run-01 \
  --json
```

- **Script contract**: `command.v1` runs with `cwd = $LOOPWRIGHT_BASE_DIR`, writes optional strict JSON `{ detail?, metrics?, findings? }` (`<= 64 KiB`) to `$LOOPWRIGHT_CHECK_OUT`, and never receives controller credentials.
- **Exec contract**: Loopwright spawns `[...command, ...args, promptFile, candidateDir]` with an allowlisted environment, sets `$LOOPWRIGHT_USAGE_OUT` for optional request usage JSON, maps exit `0` to `completed` and exit `3` to `blocked`, and scans `candidateDir` with delegated overlay checks.
- **Recovery**: Use `loopwright resume` with the exact same arguments after an interruption. Operations without a proof marker settle `blocked` (`EVIDENCE_UNAVAILABLE`) for `command.v1` or `RECOVERY_REQUIRED` for `exec`, kill the recorded process group, and never re-dispatch blindly.

## Step 4: Inspect evidence

Export the offline evidence bundle to a new output directory (`0700`):

```sh
loopwright inspect \
  --run-root /state/runs \
  --run-id pod-run-01 \
  --output /state/inspect/pod-run-01 \
  --json
```

### Evidence artifacts

| File | Contents |
| --- | --- |
| `result.json` | Terminal status (`completed`, `blocked`, `failed`), lock binding, and acceptance verdict |
| `verification.json` | Check outcomes bound to `candidateDigest` with `level: host_execution` |
| `verifier-receipts.json` | `direct_script` receipts recording script path, script directory digest, and registry digest |
| `usage.json` | Aggregated `exec` request records (`provenance: reported` or `unknown`, never fabricated zero) |
| `run-eval.json` | Run health summary classifying `exec` attempts separately from isolated Pi telemetry |

## Direct execution limits

Both `command.v1` under `direct` and `adapter: exec` execute child processes under the controller's own UID without OS containment:

- **Shared UID access**: A child process can change file modes, inspect the local run store, read `/proc/<pid>/environ`, and open any egress connection allowed by the Pod `NetworkPolicy`.
- **Process group escapes**: Loopwright runs each child in its own process group and kills the group on timeout, cancel, and recovery, but a child that calls `setsid` can escape the group; Pod exit is the final backstop.
- **Explicit evidence tier**: `command.v1` under `direct` emits only `host_execution` evidence so downstream consumers can require or refuse host-attested runs explicitly.
- **No unrelated host secrets**: Do not share the controller UID with publication tokens or unrelated credentials when an `exec` command invokes untrusted code.

## Verification

Repository unit and integration tests verify `command.v1` (`direct`), `adapter: exec`, credential vault scrubbing, overlay invariance, process-group timeout cleanup, crash recovery without re-dispatch, and `usage.json` / `verifier-receipts.json` exports locally and on CI (`ubuntu-24.04`, `ubuntu-24.04-arm`, and `macos-15`).

Local and CI suites do not substitute for target container or restricted Pod qualification. Validate Pod security context, `NetworkPolicy` egress bounds, and physical accelerator behavior in your deployment environment before accepting `host_execution` evidence in production.

---

**See also** — [Controller and Registry](/loopwright/latest/docs/configuration/controller-and-registry/index.md) (handler digests, `command.v1`, and `exec` profiles) · [Task Contract](/loopwright/latest/docs/configuration/task-contract/index.md) (scope, budgets, and `host_execution` evidence) · [CLI](/loopwright/latest/docs/operations/cli/index.md) (`check`, `run`, `resume`, and `inspect` commands)

**Next** → [Controller and Registry](/loopwright/latest/docs/configuration/controller-and-registry/index.md) — review complete registry and controller configuration fields.
