# Spec: General-Purpose Pipeline Factory, Web Upstreams, and Decoupled Evolution

Status: Building
Type: Feature

## Summary

Loopwright will evolve into a general-purpose, YAML-driven automation pipeline factory while preserving strict bounded execution and verification authority. This change delivers three coordinated upgrades: (1) remove `@loopwright/hardware-runner` (~1.27 MB tracked, ~625 KB `src/`) while keeping and generalizing `@loopwright/evolution` as a domain-agnostic breakout and multi-candidate evolution engine backed by `@loopwright/controller`, (2) add deterministic document/web upstream kinds (`git-file`, `http-page`) with a reusable `extract` block plus opt-in host-brokered read-only `mcp__web__fetch` and `mcp__web__search` tools delivered through a reserved in-process MCP server, and (3) add composable GitHub event triggers (`spec.triggers.events`), Suite-level post-merge downstream handoff (`spec.handoffs`), and host-derived bounded `workflow_run` failure self-healing (`spec.repairChain`).

## Motivation

### Goals

- **Remove hardware-runner maintenance burden without losing evolutionary breakout**: `@loopwright/hardware-runner` implements a specialized NAT pull-lease relay server, GPU worker, and hardware benchmark queue that downstream evolutionary runtimes do not import. `@loopwright/evolution` uses `MAX_RECEIPT_FILE_BYTES`, `BenchmarkOutputArtifact`, `SignedBenchmarkVerdictReceipt`, and `verifyBenchmarkVerdictSignature` — all belonging to the `benchmark-gate.v1` protocol already owned by `@loopwright/controller` — while already providing `host-evaluator.ts` and `team-supervisor.ts` for general stall-breaking and Pareto search.
- **Support real-world web and repository-document upstreams**: Downstream repositories (such as [gpustack/gpustack#6666](https://github.com/gpustack/gpustack/issues/6666)) track vendor inference backend releases published in HTML help pages (e.g., Alibaba Cloud PPU documentation) and repository Markdown tables (e.g., Hygon DTK `docker_images.md`). A read-only probe of the Alibaba Cloud PPU documentation page (`https://help.aliyun.com/en/document_detail/3172891.html`) confirmed it serves ~75 KB SSR HTML containing 8 `<table>` blocks whose full-page SHA-256 changes on every fetch while its table-only SHA-256 stays stable across fetches. Today `custom-table` hashes raw HTTP responses on non-JSON content, causing continuous false-positive churn.
- **Give isolated Pi roles safe, opt-in web verification**: `@earendil-works/pi-coding-agent` ships only local file and shell tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`). Adding an opt-in, host-brokered reserved in-process MCP server (`web` exposing `mcp__web__fetch` and `mcp__web__search`) reuses existing `ExternalMcpExecutorPort`, per-role `allowedMcpServers`, `clampToolResultBytes`, and `SecretScrubber` infrastructure without duplicating tool allowlists across five runtime files.
- **Close the post-merge pipeline and failure-repair loop**: In repositories like `gpustack/runner`, humans merge an `auto-sync` PR, manually trigger `pack.yml` with matrix inputs, and manually paste failed run URLs back into `auto-sync.yml` when builds fail. Unified declarative event matchers (`spec.triggers.events`), Taskpack slice outputs (`spec.outputs.slices`) paired with Suite-level post-merge dispatch (`spec.handoffs`), and host-derived bounded failure self-healing (`spec.repairChain`) turn Loopwright YAML manifests into a composable, human-in-the-loop pipeline factory.

### Non-Goals

- **No autonomous PR auto-merge**: Loopwright never auto-merges candidate or repair PRs. Human review and merge remain mandatory authority gates.
- **No autonomous evolutionary campaign launch**: When `REPAIR_CHAIN_EXHAUSTED` trips, Loopwright emits a read-only `breakout-request.v1` artifact rather than automatically spawning an `EvolutionCampaign`. Humans explicitly invoke `loopwright evolve run --seed-from <artifact>`.
- **No headless browser or Playwright runtime in core Loopwright**: Core `http-page` and `mcp__web__fetch` stay lightweight, deterministic, and dependency-free. JavaScript-only SPAs use `spec.preflight` as an explicit host escape hatch.
- **No vendor-locked search enums in wire schemas**: V1 `mcp__web__search` implements a generic `custom-http` contract with documentation presets (Tavily, Brave, Exa) instead of baking third-party vendor names into the Taskpack schema.
- **No weakening of `.github/workflows/` protection**: Untrusted taskpack candidates remain blocked from modifying `.github/workflows/**` unless dual-key operator unlock is explicitly enabled.
- **No changes to external repositories in this implementation**: External repository rollouts (`gpustack/runner`, `gpustack/gpustack`) happen after Loopwright ships these primitives.

## Proposal

Loopwright exposes three cohesive capabilities through its existing `Taskpack`, `TaskpackSuite`, `EvolutionCampaign`, CLI, GitHub Action, and GitHub App surfaces:

1. **Decoupled General-Purpose Evolution**: Move `MAX_RECEIPT_FILE_BYTES`, `BenchmarkOutputArtifact`, `SignedBenchmarkVerdictReceipt`, and golden-vector-verified `verifyBenchmarkVerdictSignature` into `@loopwright/controller` (leaving `@loopwright/core` untouched). Delete `packages/hardware-runner` and `loopwright runner relay|worker`. Add a test-only minimal fake `benchmark-gate.v1` server fixture for e2e tests, and generalize `EvolutionCampaign` so `host-execution` campaigns work without requiring a hardware `targetCellId`.
2. **Deterministic Web/Doc Upstreams + Host-Brokered `mcp__web__*` Tools**: Convert `spec.upstreams[]` to a discriminated union adding `git-file` and `http-page` with a shared `extract` block, backed by a connection-level DNS-pinning SSRF guard (`node:https.request({ lookup })`) placed in `@loopwright/agent-pi` (avoiding circular dependencies because `@loopwright/taskpack` depends on `@loopwright/agent-pi`). Add an opt-in reserved in-process MCP server `web` (`mcp__web__fetch`, `mcp__web__search`) enforcing domain allowlists, SSRF blocking, per-call nonce untrusted framing, and secret scrubbing.
3. **Composable Event-Driven Pipeline Factory**: Add unified `spec.triggers.events` matchers (`pull_request.merged`, `tag.pushed`, `workflow_run.completed`), Taskpack deterministic slice outputs (`spec.outputs.slices`), Suite-level post-merge handoffs (`spec.handoffs` with `matrix-output` and `workflow-dispatch` backed by new least-privilege `token-broker.ts` `actions` profiles), and host-derived tamper-proof `spec.repairChain` (using host-generated branch names, verified commit trailers, GitHub PR/commit chain traversal, rolling-window caps, and reused `run-url` diagnostic log staging).

### User Stories

#### Story 1 — Maintain a lean, general-purpose Loopwright with evolutionary breakout

As a Loopwright operator, I want `@loopwright/hardware-runner` removed while `@loopwright/evolution` stays available with `host-execution` and `team-supervisor` stall-breaking, so that Loopwright drops unused GPU-relay maintenance overhead while retaining multi-candidate evolutionary breakout for hard tasks.

#### Story 2 — Subscribe to vendor web pages and repository Markdown tables without false positives

As a repository maintainer syncing heterogeneous vendor backends (such as Alibaba PPU docs and Hygon DTK Markdown tables), I want `git-file` and `http-page` upstreams with deterministic table/section extraction and canonical fingerprinting, so that Loopwright triggers model runs only when real backend versions change.

#### Story 3 — Verify secondary vendor documentation safely during agent execution

As a taskpack author, I want opt-in host-brokered `mcp__web__fetch` (with domain allowlists) and `mcp__web__search` tools exposed per role, so that authoring roles can verify linked release notes while review/verifier roles remain offline and credentials stay inside the host process.

#### Story 4 — Automate post-merge downstream workflows and bounded failure self-healing

As a maintainer of a build-matrix repository like `gpustack/runner`, I want merged `auto-sync` PRs to automatically dispatch only affected downstream `pack.yml` slices and automatically open a bounded repair PR if `pack.yml` fails, so that humans only review and merge PRs instead of manually triggering builds and copying failure URLs.

### Core Features & Acceptance Criteria

#### Feature 1 — Remove `@loopwright/hardware-runner` and Decouple `@loopwright/evolution`

- `MAX_RECEIPT_FILE_BYTES`, `BenchmarkOutputArtifact`, `SignedBenchmarkVerdictReceipt`, and `verifyBenchmarkVerdictSignature` move into `@loopwright/controller` (preserving exact wire literals `kind: 'benchmark_verdict'` and `/benchmarkOutput/responseBytes`, and passing HMAC golden-vector parity tests against receipts signed by the pre-removal implementation).
- `packages/hardware-runner/` is deleted and removed from `package.json`, `package-lock.json`, `tsconfig.test.json`, `scripts/{build,pack-npm,run-tests,prepare-self-upgrade}.mjs`, `.opencodereview/rule.json`, `.auto-sync/**`, `packages/github-app/test/self-upgrade-fixtures.ts`, `AGENTS.md`, `README.md`, `.agents/skills/**`, and `docs/**`.
- `loopwright runner relay|worker` CLI commands, `hardwareRunnerExitCode` (documented as a pre-1.0 breaking SDK removal), and `@loopwright/hardware-runner` rows in `packages/cli/src/closure.ts` are removed (`external-build-and-accelerator-matrix` is either re-owned by `@loopwright/controller` with non-hardware-runner evidence or removed cleanly); `loopwright closure --verify-failures` passes.
- `packages/evolution` has zero references to `@loopwright/hardware-runner`. Existing relay/worker tests (`campaign-e2e.test.ts`, `campaign-hardening.test.ts`, `evolve-cli.test.ts`, `evolve-snapshot.test.ts`) migrate to a minimal test-only fake `benchmark-gate.v1` server fixture or `host-execution` mode; `live-gpu-smoke.test.ts` is removed.
- `EvolutionCampaign` generalizes `host-execution`: default `evaluationMode` switches from `'benchmark-gate'` to `'host-execution'`, and `targetCellId` becomes optional under `evaluationMode: 'host-execution'` (remaining required when `evaluationMode: 'benchmark-gate'` is explicitly opted in). Existing `campaign-snapshot.v1` and `evolution-bundle.v1` golden fixtures verify cleanly.
- `npm run build`, `npm run typecheck`, `npm run lint`, `npm run lint:docs`, `npm run site`, and `packages/cli/test/npm-pack.test.ts` pass across all 11 workspace packages (with all 6 `./sdk/*` subpaths intact).

#### Feature 2 — Shared SSRF Guard, `git-file`, and `http-page` Upstream Discovery

- **Shared SSRF guard & extractor in `@loopwright/agent-pi`** (`packages/agent-pi/src/ssrf-guard.ts`, `packages/agent-pi/src/html-extract.ts`, exported for `@loopwright/taskpack` reuse):
  - Uses `node:https.request({ hostname, servername, lookup: guardedLookup })` for connection-time DNS pinning (eliminating resolve-then-fetch TOCTOU rebinding).
  - Blocks all non-public IPv4 and IPv6 ranges: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT including Alibaba Cloud metadata `100.100.100.200`), `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255/32`, `::/128`, `::1/128`, `::ffff:0:0/96` (IPv4-mapped), `64:ff9b::/96`, `64:ff9b:1::/48`, `2001::/32`, `2002::/16`, `fc00::/7` (including AWS IPv6 IMDS `fd00:ec2::254`), `fe80::/10`, and `ff00::/8`.
  - Fails closed when `HTTP(S)_PROXY` + `NODE_USE_ENV_PROXY` would bypass local DNS validation unless explicitly bypassed by ignoring env proxies.
  - Handles redirects manually (`<= 3` hops), re-validating HTTPS scheme, `allowedDomains` (when set), and SSRF IP rules on every hop, and stripping `Authorization` headers on cross-origin redirects.
  - Enforces total wall timeout, decompressed byte caps (`zlib` `maxOutputLength` against decompression bombs), and deterministic charset decoding via `TextDecoder` (UTF-8 / GBK / GB2312; unknown charsets fail closed).
  - Test-fixture loopback override is injectable solely via code (`lookupImpl` / `requestImpl`), never via YAML or environment variables.
- **Reusable `extract` contract**:
  - Supports `mode: 'raw' | 'section' | 'markdown-table' | 'html-text' | 'html-table' | 'regex-all' | 'rss-atom'`.
  - For `html-table`: strips `<script>`, `<style>`, `<noscript>`, `<svg>`, `<nav>`, `<footer>`, comments, and volatile attributes **before** extracting `<table>` blocks (preventing JSON-escaped SSR script hydration strings from matching); treats row-0 `<td>` cells as headers when `<thead>`/`<th>` are absent (required for Alibaba Cloud PPU); supports selecting tables by `headerContains` or `afterHeading` plus optional `columns` projection to exclude volatile columns (such as "Updated at").
  - For `regex-all`: rejects nested quantifiers, backreferences, and lookarounds via a safe-subset parser AND executes matching inside a bounded `worker_threads` worker with hard timeout + `terminate()` (preventing single-match ReDoS).
  - Produces a bounded, sorted, deduplicated token set (`<= 64` items, `<= 256` bytes/item) and a full `sha256:<64hex>` canonical fingerprint.
- **`spec.upstreams[]` discriminated union**:
  - Adds `'git-file'` (`source: "<owner>/<repo>"`, optional `ref`, `filePath`, optional `extract`, rejects `symlink`/`submodule` API entries, records resolved commit SHA + blob SHA; cross-repo private reads fail closed as documented since `token-broker` binds single repo).
  - Adds `'http-page'` (`source: "https://..."`, mandatory `extract`, `monotonicSemver` forbidden).
  - Stores host-owned observed token snapshots under a protected host-managed path (e.g., `.auto-sync/observed/<upstreamId>.json` or PR metadata, never agent-writable) so `http-page` and `git-file` can stage accurate old-vs-new diffs without trusting agent-writable files.

#### Feature 3 — Opt-In Host-Brokered `mcp__web__fetch` and `mcp__web__search`

- `Taskpack` `spec.web` (optional, default disabled):
  - `fetch`: `{ enabled: boolean, allowedDomains: string[], maxBytes?: number, maxCallsPerRun?: number, timeoutSeconds?: number }`.
  - `search`: `{ enabled: boolean, provider: 'custom-http', endpointUrl: string, method?: 'GET' | 'POST', queryParam?: string, bodyTemplate?: Record<string, Json>, resultPointer: string, apiKeyEnv?: string, authHeader?: string, allowedDomains?: string[], maxResults?: number, maxCallsPerRun?: number }`.
  - `allowedDomains` rejects single-label wildcards (`*`, `*.com`), IP literals, and unparsed hostnames; normalizes via `new URL()` punycode; `*.example.com` matches subdomains only (never apex).
- Implemented as a reserved in-process `ExternalMcpExecutorPort` with server ID `'web'` (rejected if declared by users in `spec.mcp`, matching reserved `'workspace'`), exposing `mcp__web__fetch` and `mcp__web__search`.
- Wired consistently across all execution entrypoints (`taskpack/src/turnkey.ts`, `controller/src/{controller,step}.ts`, `cli/src/main.ts`, `github-app/src/action.ts`, and `evolution/src/{campaign,team-supervisor}.ts`).
- Reviewer/verifier roles (`purpose: 'review'`) do not receive `web` tools by default unless explicitly listed in `role.mcpServers`.
- When `spec.web` is omitted or disabled, forged calls to `mcp__web__fetch` or `mcp__web__search` fail closed with `TOOL_DENIED` at the policy layer.
- `maxCallsPerRun` persists across session recovery/resume receipts.
- Every tool response scrubs secrets via `SecretScrubber`, strips `GUIDANCE_SENTINEL` markers, and wraps untrusted text in per-call random-nonce delimiters (`<untrusted_web_content nonce="...">...</untrusted_web_content>`), escaping any closing delimiter inside the body.
- **Honest sandbox posture enforcement (C2)**: Enabling `spec.web` requires a sandbox backend declaring `networkIsolation` (such as `linux-landlock` with `blockIpSockets`, `linux-bwrap`, `macos-seatbelt`, or container). Under `direct-dedicated` (which provides `processTreeCleanup` only, with no filesystem/network masks), enabling `spec.web` fails closed unless an explicit dual-key operator unlock (`allow-unisolated-web: 'true'`) is set.

#### Feature 4 — Composable Event Triggers, Suite Handoffs, and Host-Derived Bounded `repairChain`

- **Unified declarative triggers (`spec.triggers.events`)**:
  - Preserves existing boolean flags (`schedule`, `workflowDispatch`, `releasePublished`) and `commentCommands` for backward compatibility, and adds `events?: TaskpackTriggerEventMatcher[]`:
    - `on: 'pull_request.merged'` — requires `pull_request.merged === true` and same-repository head (`head.repo.full_name === repository.full_name`), matches `where`: `baseBranches`, `headBranchPrefixes`, `titlePrefixes`, `labels`, `paths` (using paginated `GET /pulls/{n}/files`; fails closed if changed files `> 3000`). Uses `pull_request.merge_commit_sha` (not `GITHUB_SHA`), and never falls into comment/revise parsing.
    - `on: 'tag.pushed'` — matches `push` on `refs/tags/*`, ignores `deleted === true`, matches `where.tagPrefixes`.
    - `on: 'workflow_run.completed'` — requires `action === 'completed'`, mandatory `where.workflowPaths` (exact `.github/workflows/<file>`, never spoofable display names), default `where.events: ['push', 'workflow_dispatch', 'schedule']` (rejecting fork `pull_request` runs), mandatory same-repo `head_repository.full_name === repository.full_name`, plus `where.conclusions` (`failure` | `timed_out` | `cancelled`), `where.branches`, and `where.headBranchPrefixes`.
  - Extends `isGitHubTriggerDeclared` to evaluate `(triggers, eventName, payload, changedFiles)` and adds explicit base-revision consistency rules for `workflow_run` (where `GITHUB_SHA` is the default branch HEAD while the failed run carries `workflow_run.head_sha`).
- **Clean separation between Taskpack slices and Suite handoffs (Q1)**:
  - **Taskpack** declares deterministic `spec.outputs.slices`: path-mapping rules or a protected extractor script (`scope.protected` + pinned in `digests.lock.json`, executed with zero tokens in env, bounded stdout JSON validated against strict identifier regex `^[a-z0-9][a-z0-9._-]{0,63}$` and `<= 256` entries).
  - **TaskpackSuite** declares `spec.handoffs[]` (`on: 'pull_request.merged'`, `domain`, `mode: 'matrix-output' | 'workflow-dispatch'`, `workflow`, `ref`, `staticInputs`, `chainInputName`).
  - `matrix-output` emits a dedicated `handoff-matrix` Action output (never colliding with suite resolution's `matrix` output).
  - `workflow-dispatch` mints a dedicated least-privilege GitHub App installation token (`dispatch_workflow: { actions: 'write', metadata: 'read' }`, strictly forbidden from combining with `contents: 'write'`) or uses an explicit operator token, passes `loopwright_chain` in dispatch `inputs` (paired with downstream `run-name` / `display_title` contract for reliable run correlation), records a dispatch receipt, and preserves `unknown` status on timeout/5xx without silent retry.
- **Host-derived tamper-proof `spec.repairChain` (C1 + C2)**:
  - Reuses existing `run-url` diagnostic intake (`prepareTaskpackIntake`, `boundDiagnosticLog`, `GUIDANCE_SENTINEL`) with a unified log ceiling constant (`16 KiB` or `32 KiB`, synchronized with `taskpack-runner` parity) and streaming ring-buffer log download across `GET /actions/jobs/{id}/logs` 302 redirects (stripping `Authorization` on redirect to blob storage).
  - **Tamper-proof chain authority**:
    - Chain root is `chainId = sha256(repository + '\0' + rootMergeCommitSha + '\0' + workflowPath).slice(0, 16)`.
    - Host deterministically names repair branches `loopwright/repair/<chainId>/<attempt>` and writes host-owned commit trailers (`Loopwright-Repair-Chain`, `Loopwright-Repair-Attempt`, `Loopwright-Failed-Run-Id`), verifying committer identity (`app[bot]` or configured identity) and walking `GET /repos/{o}/{r}/commits/{sha}/pulls` to compute authoritative `repairAttempt`.
    - Any chain/attempt fields placed inside agent-writable files (including `.auto-sync/proposal.json`) are rejected fail-closed.
    - Enforces two independent caps: per-chain `maxRepairIterations` (default `3`, hard ceiling `5`) AND a rolling-window repository/workflow cap (default `maxRepairPrsPer24h: 6`) computed via GitHub PR listing.
    - Deduplicates by `(workflowRunId, runAttempt, headSha)`. If a human re-runs a failed workflow and it succeeds, any open repair PR for that run is marked superseded.
    - On `REPAIR_CHAIN_EXHAUSTED`, stops with zero model calls and zero GitHub write calls, and emits a read-only `breakout-request.v1` artifact for optional manual `loopwright evolve run --seed-from <artifact>`.
  - **Sandbox requirement**: `workflow_run` repair execution requires a backend with `networkIsolation` (or explicit dual-key override on `direct-dedicated`) so untrusted CI log tails cannot drive outbound exfiltration via `bash`.

### Notes / Constraints / Caveats

- **Dependency Graph Direction (H2)**: `@loopwright/taskpack` depends on `@loopwright/agent-pi`, and `@loopwright/evolution` depends on `@loopwright/controller`. Therefore: (1) `ssrf-guard.ts` and `html-extract.ts` live in `@loopwright/agent-pi` (imported by `taskpack`), and (2) `BenchmarkOutputArtifact`, `SignedBenchmarkVerdictReceipt`, `MAX_RECEIPT_FILE_BYTES`, and `verifyBenchmarkVerdictSignature` live in `@loopwright/controller` (imported by `evolution`).
- **GitHub Token & App Permission Semantics (H4)**: Default `GITHUB_TOKEN` with `actions: write` can invoke `workflow_dispatch` (GitHub exempts `workflow_dispatch` and `repository_dispatch` from cascade suppression; `workflow_run` chains cap at 3 hops). A GitHub App installation token is primarily required so that candidate and repair PRs trigger `pull_request` CI checks on the PR itself (avoiding blind human merges). Adding `actions: read` / `actions: write` to an existing GitHub App requires an organization admin to approve the permission update; document this migration step explicitly.
- **Token Broker Least Privilege**: Extend `packages/github-app/src/token-broker.ts` `INSTALLATION_TOKEN_PROFILES` and `assertTokenScope` with two minimal profiles: `read_actions` (`{ actions: 'read', metadata: 'read' }`) and `dispatch_workflow` (`{ actions: 'write', metadata: 'read' }`). Never allow `actions: write` and `contents: write` in the same installation token.
- **TypeScript & Runtime**: Strict ESM NodeNext on Node 26.x, zero `any`, null-prototype validation on all untrusted records, deterministic JCS canonicalization, bounded parsing (`LIMITS`), and zero new npm runtime dependencies.
- **Breaking Change Boundary**: Removing `@loopwright/hardware-runner`, `loopwright runner relay|worker`, and the `hardwareRunnerExitCode` CLI/SDK export, and switching `EvolutionCampaign`'s default `evaluationMode` from `'benchmark-gate'` to `'host-execution'` (keeping `'benchmark-gate'` as an explicit opt-in mode), are pre-1.0 breaking changes documented in release notes. All 6 `./sdk/*` subpaths in `scripts/pack-npm.mjs` stay intact.

### Boundaries

- **Always:** Enforce backend-accurate sandbox declarations (fail closed when `spec.web` or `workflow_run` repair runs under `direct-dedicated` without explicit dual-key unlock), keep host credentials inside the host process, use connection-time DNS pinning (`https.request` `lookup`) for all web fetches, wrap untrusted web/log content in per-call random-nonce delimiters, scrub secrets with `SecretScrubber`, compute `repairChain` state strictly from host-owned Git/GitHub authority, require human merge for all PRs, and keep `.github/workflows/**` protected.
- **Ask first:** Before changing any existing `campaign-snapshot.v1` / `evolution-bundle.v1` wire field names, before adding any new npm runtime dependency, or before modifying workflows in external repositories (`gpustack/runner`, `gpustack/gpustack`).
- **Never:** Never trust agent-writable files (including `.auto-sync/proposal.json`) for `repairChain` counters, never allow `actions: write` + `contents: write` on the same App token, never auto-merge PRs or auto-launch `EvolutionCampaign`, never allow `http-page` or `mcp__web__fetch` to reach loopback/private/CGNAT/metadata IPs, never forward `Authorization` across cross-origin redirects, and never silently retry uncertain `workflow_dispatch` calls.

### Risks and Mitigations

- **HMAC verification drift when moving `verifyBenchmarkVerdictSignature` from `hardware-runner` to `controller`** → Capture golden-vector signed receipts and `evolution-bundle.v1` fixtures generated by the current `hardware-runner` implementation before deletion and assert byte-identical verification under `@loopwright/controller`.
- **Prompt injection from failed CI logs or fetched web pages running under `direct-dedicated` in GitHub Actions** → Require a `networkIsolation`-capable backend (e.g. `linux-landlock` with `blockIpSockets`) whenever `spec.web` or `workflow_run` repair is enabled, require `workflow_run` same-repo + exact `workflowPaths` + non-fork event filters, strip `GUIDANCE_SENTINEL`, and wrap untrusted text with per-call random-nonce delimiters.
- **Tampering or state loss on ephemeral `actions-basic` runners breaking `repairChain` termination** → Derive chain identity and attempt count strictly from host-owned branch names, verified commit trailers, and GitHub PR/commit history, backed by a second independent 24h rolling-window cap on repair PRs per repo/workflow.
- **SSRF / DNS rebinding / Alibaba metadata (`100.100.100.200`) / decompression bombs / open redirects** → Enforce `https.request({ lookup })` connection-time pinning across the full IPv4/IPv6 blocklist including `100.64.0.0/10` and `::ffff:0:0/96`, manual redirects (`<= 3` hops) re-checking scheme + `allowedDomains` + SSRF + stripping `Authorization`, and `zlib` `maxOutputLength`.
- **Single-match ReDoS via user-supplied extraction regexes** → Validate `pattern` with a safe-subset parser (no nested quantifiers, backreferences, or lookarounds) AND run regex extraction inside a `worker_threads` worker with a hard wall-clock timeout and `terminate()`.
- **Upstream `git-file` hosted outside GitHub (e.g., Hygon DTK forge check)** → Confirm hosting forge in T0; if non-GitHub, route via `http-page` against the raw HTTPS document URL.
- **Ambiguous `workflow_run` attribution when concurrent merges occur between dispatch and run start** → Require `workflow-dispatch` handoffs to pass `loopwright_chain` and require downstream workflows to surface it in `run-name` / `display_title`; fail closed when the marker is absent or mismatched.

## Design Details

### Commands

**Execution environment:** Local macOS/Linux developer host (Node.js 26.x, npm 11.x, Hugo 0.170.1 extended for site checks) and GitHub Actions (`ubuntu-24.04` / `ubuntu-24.04-arm` / `macos-15`). No remote GPU host is required once `@loopwright/hardware-runner` is removed.

```bash
# Build all 11 workspace packages
npm run build

# Typecheck sources and tests
npm run typecheck

# Lint TypeScript and documentation
npm run lint
npm run lint:docs

# Build and verify Hugo documentation site
npm run site

# Compile tests and run per-package test suites
npx tsc -p tsconfig.test.json
node scripts/run-tests.mjs --pkg core
node scripts/run-tests.mjs --pkg state --concurrency 1
node scripts/run-tests.mjs --pkg agent-pi --concurrency 1
node scripts/run-tests.mjs --pkg controller
node scripts/run-tests.mjs --pkg taskpack-runner
node scripts/run-tests.mjs --pkg taskpack
node scripts/run-tests.mjs --pkg github-app
node scripts/run-tests.mjs --pkg evolution --concurrency 1
node scripts/run-tests.mjs --pkg cli

# Verify closure ledger and digest lockfile parity
node packages/cli/dist/main.js closure --verify-failures
node packages/cli/dist/main.js digest sync --taskpack .auto-sync/taskpack.yaml --check

# Full test suite
npm test
```

### Project Structure

```text
packages/
  core/src/                # Shared contracts, identity, evidence (unchanged by hardware-runner removal)
  state/src/               # Fenced SQLite state store (optional local cache for repairChain when durable)
  agent-pi/src/            # Isolated Pi adapter + shared ssrf-guard.ts, html-extract.ts, and reserved in-process MCP server web-tools.ts (mcp__web__fetch, mcp__web__search)
  controller/src/          # Bounded orchestration, benchmark-gate.v1 verdict/receipt types & verifier (lifted from hardware-runner), step & controller MCP wiring
  taskpack-runner/src/     # Offline runner parity (synchronized diagnostic log ceiling)
  memory/src/              # Reviewed memory and CAS compaction
  decisions/src/           # Advisory routing
  taskpack/src/            # Discriminated upstream union (git-file, http-page, extract), spec.web schema, spec.triggers.events, outputs.slices, Suite spec.handoffs, spec.repairChain
  github-app/src/          # Event intake (pull_request.merged, tag.pushed, workflow_run.completed), token-broker actions profiles, dispatch receipts, host-derived repairChain & log staging
  evolution/src/           # General-purpose evolutionary campaigns, Pareto archive, team-supervisor breakout, host-evaluator (zero hardware-runner dep; optional targetCellId under host-execution)
  cli/src/                 # Local CLI (runner relay|worker & hardwareRunnerExitCode removed; suite resolve & evolve * retained)
  [REMOVED] hardware-runner/
action.yml                 # Updated event-name handling, handoff-matrix output, allow-unisolated-web unlock
scripts/                   # build.mjs, pack-npm.mjs, run-tests.mjs, prepare-self-upgrade.mjs (11 packages)
.auto-sync/                # taskpack.yaml, instructions.md, checks/verify.sh, digests.lock.json (11 packages)
docs/                      # Updated guides, module map, closure matrix, flat references, and skills
```

### Code Style

Follow strict ESM NodeNext TypeScript with explicit return types, `readonly` records, null-prototype input checks, bounded parsing, and zero `any`. Example connection-time SSRF guard and strict domain matcher (`packages/agent-pi/src/ssrf-guard.ts`):

```ts
export interface WebFetchPolicy {
  readonly enabled: boolean;
  readonly allowedDomains: readonly string[];
  readonly maxBytes: number;
  readonly maxCallsPerRun: number;
  readonly timeoutSeconds: number;
}

export function isAllowedWebDomain(rawHostname: string, allowedDomains: readonly string[]): boolean {
  let normalized: string;
  try {
    const parsed = new URL(`https://${rawHostname}`);
    if (parsed.hostname.length === 0 || isIpLiteral(parsed.hostname)) return false;
    normalized = parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  for (const rawPattern of allowedDomains) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      if (!base.includes('.')) continue; // Reject single-label wildcards such as *.com
      const suffix = `.${base}`;
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) return true;
    } else if (pattern.includes('.') && normalized === pattern) {
      return true;
    }
  }
  return false;
}
```

### Implementation Plan

> Dependency-aware DAG with strictly disjoint `Owns:` across every parallelizable pair. Serialization edges are labeled explicitly.

#### Phase 0 — Feasibility PoC (Complete remaining `#6666` forge check)

- [x] **T0 · Verify Hygon DTK hosting forge and re-verify PPU table structure (read-only PoC)**
      Blocked by: None
      Owns: `specs/2026-12-23-general-purpose-pipeline-factory-and-evolution.md` (notes update only if PoC overturns an assumption)
      Gate: review
      Acceptance: Confirm the exact hosting forge and raw structure of Hygon DTK `docker_images.md` and re-confirm Alibaba Cloud PPU SSR table headers/columns so T4/T5 `extract` defaults match real targets.
      Verify: Read-only probe results recorded; zero repository code changes.

#### Phase 1 — Decouple `@loopwright/evolution` and Remove `@loopwright/hardware-runner` (Expand → Migrate → Contract)

- [x] **T1 · Move benchmark-gate receipt types, constant, and verifier into `@loopwright/controller` with golden vectors & fake gate fixture (Expand)**
      Blocked by: None
      Owns: `packages/controller/src/benchmark-gate.ts`, `packages/controller/src/index.ts`, `packages/controller/test/**`
      Gate: review
      Acceptance: `@loopwright/controller` exports `MAX_RECEIPT_FILE_BYTES`, `BenchmarkOutputArtifact`, `SignedBenchmarkVerdictReceipt`, and `verifyBenchmarkVerdictSignature`; golden-vector tests verify byte-identical HMAC verification against receipts generated by pre-removal `hardware-runner`; a minimal test-only fake `benchmark-gate.v1` HTTP server fixture is available for downstream tests.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg controller`

- [x] **T2 · Decouple `@loopwright/evolution` from `@loopwright/hardware-runner` and generalize `host-execution` (Migrate)**
      Blocked by: T1
      Owns: `packages/evolution/**`
      Gate: review
      Acceptance: `packages/evolution/package.json`, `tsconfig.json`, and `src/{campaign,snapshot,bundle,bundle-fs}.ts` import verdict/receipt symbols solely from `@loopwright/controller`; zero references to `@loopwright/hardware-runner` remain; `campaign-e2e.test.ts` and `campaign-hardening.test.ts` use the fake gate server or `host-execution`; `live-gpu-smoke.test.ts` is removed; default `evaluationMode` switches to `'host-execution'` with optional `targetCellId` (keeping `'benchmark-gate'` as explicit opt-in requiring hardware `targetCellId`); snapshot/bundle golden fixtures pass.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg evolution --concurrency 1`

- [x] **T3 · Remove `packages/hardware-runner`, `runner relay|worker` CLI, and all workspace/lockfile/doc link references (Contract)**
      Blocked by: T2
      Owns: `packages/hardware-runner/**`, `packages/cli/**`, `packages/github-app/test/self-upgrade-fixtures.ts`, `package.json`, `package-lock.json`, `tsconfig.test.json`, `scripts/**`, `.opencodereview/rule.json`, `.auto-sync/**`, `AGENTS.md`, `README.md`, `.agents/skills/**`, `docs/**`
      Gate: review
      Acceptance: `packages/hardware-runner/` is deleted; `runner relay|worker`, `hardwareRunnerExitCode`, `runner-cli.test.ts`, and hardware-runner closure entries are removed cleanly; `evolve-cli.test.ts` and `evolve-snapshot.test.ts` pass via fake gate server / `host-execution`; `package-lock.json` drops the hardware-runner workspace link; `.auto-sync/digests.lock.json` is re-synced; `closure --verify-failures`, `digest sync --check`, `lint:docs`, `npm run site`, `npm-pack.test.ts`, and `github-app` self-upgrade tests all pass with 11 packages.
      Verify: `npm run build && npm run typecheck && npm run lint && npm run lint:docs && npm run site && node scripts/run-tests.mjs --pkg cli && node --test .test-build/packages/github-app/test/self-upgrade-taskpack.test.js`

#### Phase 2 — Shared SSRF Guard, Deterministic Web/Doc Upstreams, and Reserved `mcp__web__*` Tools

- [x] **T4 · Implement connection-time SSRF guard and deterministic HTML/Markdown extractor in `@loopwright/agent-pi`**
      Blocked by: None *(review input from T0 before locking table-extraction defaults)*
      Owns: `packages/agent-pi/src/ssrf-guard.ts`, `packages/agent-pi/src/html-extract.ts`, `packages/agent-pi/src/web-api.ts`, `packages/agent-pi/package.json` (`./web` subpath), `packages/agent-pi/test/ssrf-guard.test.ts`, `packages/agent-pi/test/html-extract.test.ts`
      Gate: review
      Acceptance: `ssrf-guard.ts` implements `https.request({ lookup })` DNS pinning blocking all private/loopback/CGNAT (`100.64.0.0/10`)/link-local/IPv4-mapped/ULA/multicast CIDRs, manual redirects (`<= 3` hops, re-checking scheme + `allowedDomains` + SSRF + stripping `Authorization` cross-origin), `zlib` decompression-bomb limits, proxy fail-closed check, and strict `isAllowedWebDomain`. `html-extract.ts` implements deterministic HTML noise stripping, `headerContains`/`afterHeading`/`columns` table extraction, GBK/UTF-8 `TextDecoder`, worker-isolated safe-subset regex extraction, and `sha256:<64hex>` canonical fingerprinting.
      Verify: `npm run build && npm run typecheck && node --test .test-build/packages/agent-pi/test/ssrf-guard.test.js .test-build/packages/agent-pi/test/html-extract.test.js`

- [x] **T5 · Add discriminated `git-file` & `http-page` upstreams, reusable `extract`, and `spec.web` schema in `@loopwright/taskpack`**
      Blocked by: T4
      Owns: `packages/taskpack/src/types.ts`, `packages/taskpack/src/schema.ts`, `packages/taskpack/src/upstreams.ts`, `packages/taskpack/src/taskpack.ts`, `packages/taskpack/src/preflight.ts`, `packages/taskpack/src/index.ts`, `packages/taskpack/test/upstreams.test.ts`, `packages/taskpack/test/schema.test.ts`
      Gate: review
      Acceptance: `spec.upstreams[]` validates as a discriminated union supporting `git-file` (rejecting symlink/submodule, recording commit+blob SHA) and `http-page` (forbidding `monotonicSemver`, storing protected host-owned observed token sets for accurate old-vs-new diff staging); `spec.web` schema validates `fetch` (`allowedDomains`, caps) and `search` (`custom-http` contract) and rejects reserved `spec.mcp` server id `'web'`.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg taskpack`

- [x] **T6 · Implement reserved in-process MCP server `web` (`mcp__web__fetch`, `mcp__web__search`) and wire across all execution entrypoints**
      Blocked by: T2, T3, T4, T5 *(T3 serialization edge on `packages/cli/src/main.ts`; T2 serialization edge on `packages/evolution/src/`)*
      Owns: `packages/agent-pi/src/web-tools.ts`, `packages/agent-pi/src/external-mcp.ts`, `packages/agent-pi/test/web-tools.test.ts`, `packages/taskpack/src/turnkey.ts`, `packages/taskpack/test/turnkey.test.ts`, `packages/controller/src/controller.ts`, `packages/controller/src/step.ts`, `packages/cli/src/main.ts`, `packages/evolution/src/campaign.ts`, `packages/evolution/src/team-supervisor.ts`
      Gate: review
      Acceptance: Reserved in-process `ExternalMcpExecutorPort` (`web`) exposes `mcp__web__fetch` and `mcp__web__search` across turnkey, `loopwright step`, managed controller, and evolution runs; reviewer roles exclude `web` by default; disabled/omitted `spec.web` fails closed with `TOOL_DENIED`; `maxCallsPerRun` persists across recovery; responses use random-nonce untrusted framing, strip `GUIDANCE_SENTINEL`, and scrub secrets; `direct-dedicated` fails closed when `spec.web` is enabled without explicit dual-key unlock.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg agent-pi --concurrency 1 && node scripts/run-tests.mjs --pkg controller && node scripts/run-tests.mjs --pkg taskpack`

#### Phase 3 — Composable Event Triggers, Suite Handoffs, and Host-Derived Bounded `repairChain`

- [x] **T7 · Add `spec.triggers.events`, Taskpack `spec.outputs.slices`, Suite `spec.handoffs`, and `spec.repairChain` schemas + resolution**
      Blocked by: T5 *(serialization edge on `packages/taskpack/src/{types,schema}.ts`)*
      Owns: `packages/taskpack/src/types.ts`, `packages/taskpack/src/schema.ts`, `packages/taskpack/src/suite.ts`, `packages/taskpack/src/handoff.ts`, `packages/taskpack/test/suite.test.ts`, `packages/taskpack/test/handoff.test.ts`
      Gate: review
      Acceptance: Schema validates `spec.triggers.events` (`pull_request.merged`, `tag.pushed`, `workflow_run.completed`), `spec.outputs.slices` (strict identifier regex, `<= 256` entries, protected extractor script with stripped env), Suite `spec.handoffs[]`, and `spec.repairChain` (`maxRepairIterations` default `3`, hard max `5`, `maxRepairPrsPer24h` default `6`). `isGitHubTriggerDeclared` and `resolveTaskpackSuite` deterministically evaluate full event payloads without misrouting `pull_request` into comment/revise paths.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg taskpack`

- [x] **T8a · Wire event intake (`pull_request`, `push`, `workflow_run`), base-revision rules, and `handoff-matrix` output in `@loopwright/github-app` and `action.yml`**
      Blocked by: T3, T6, T7 *(T6 serialization edge on `packages/cli/src/main.ts`)*
      Owns: `packages/github-app/src/action.ts`, `packages/github-app/src/webhook.ts`, `packages/github-app/src/service.ts`, `packages/github-app/src/index.ts`, `packages/github-app/test/webhook-and-events.test.ts`, `packages/github-app/test/taskpack-v2-runtime.test.ts`, `packages/taskpack/src/digests.ts`, `packages/taskpack/src/index.ts`, `packages/taskpack/src/taskpack.ts`, `packages/cli/src/arguments.ts`, `packages/cli/src/main.ts`, `packages/cli/test/cli-suite.test.ts`, `action.yml`
      Gate: review
      Acceptance: `action.ts`, `webhook.ts`, `service.ts`, and `action.yml` admit `pull_request` (merged, same-repo, `merge_commit_sha`, `<= 3000` files), `push` (`refs/tags/*`, ignoring `deleted: true`), and `workflow_run` (`action: completed`, exact `workflowPaths`, non-fork events, explicit `head_sha` vs `GITHUB_SHA` base-revision rule). Emits `handoff-matrix` output cleanly without colliding with suite `matrix`; adds `allow-unisolated-web` dual-key unlock input.
      Verify: `npm run build && npm run typecheck && node --test .test-build/packages/github-app/test/webhook-and-events.test.js && node scripts/run-tests.mjs --pkg cli`

- [x] **T8b · Add least-privilege `actions` profiles in `token-broker.ts` and `workflow-dispatch` handoff receipts**
      Blocked by: T7
      Owns: `packages/github-app/src/types.ts`, `packages/github-app/src/token-broker.ts`, `packages/github-app/src/handoff-dispatch.ts`, `packages/github-app/test/token-broker-actions.test.ts`, `packages/github-app/test/handoff-dispatch.test.ts`
      Gate: review
      Acceptance: `INSTALLATION_TOKEN_PROFILES` and `assertTokenScope` add `read_actions` (`actions: read`, `metadata: read`) and `dispatch_workflow` (`actions: write`, `metadata: read`), strictly rejecting `actions: write` combined with `contents: write`. `handoff-dispatch.ts` dispatches target workflows with `loopwright_chain` input, records dispatch receipts, and preserves `unknown` status on timeout/5xx with zero silent retries.
      Verify: `npm run build && npm run typecheck && node --test .test-build/packages/github-app/test/token-broker-actions.test.js .test-build/packages/github-app/test/handoff-dispatch.test.js`

- [x] **T8c · Implement host-derived `repairChain`, streaming log staging, and `breakout-request.v1` emission**
      Blocked by: T8a, T8b
      Owns: `packages/github-app/src/repair-chain.ts`, `packages/github-app/src/publisher.ts`, `packages/github-app/src/action.ts`, `packages/github-app/src/index.ts`, `packages/github-app/test/repair-chain.test.ts`, `packages/taskpack/src/taskpack.ts`, `packages/taskpack/src/index.ts`, `packages/taskpack-runner/src/intake.ts`, `packages/taskpack-runner/src/index.ts`, `packages/taskpack-runner/test/parity.test.ts`
      Gate: review
      Acceptance: Failed `workflow_run` intake downloads job logs via manual-redirect streaming ring buffer (stripping `Authorization` on blob redirects), reuses `boundDiagnosticLog` + nonce framing + `SecretScrubber`, and aligns log cap parity with `taskpack-runner`. Host derives `chainId` and `repairAttempt` strictly from host-generated branch names, verified commit trailers, and GitHub PR/commit history (rejecting any agent-written chain fields in `proposal.json`); enforces `(workflowRunId, runAttempt, headSha)` dedup, `display_title` chain verification, `maxRepairIterations`, and 24h rolling-window cap; requires `networkIsolation` backend (or explicit dual-key override); marks open repair PR superseded when rerun succeeds; emits `breakout-request.v1` with zero model/write calls on `REPAIR_CHAIN_EXHAUSTED`.
      Verify: `npm run build && npm run typecheck && node scripts/run-tests.mjs --pkg taskpack-runner && node scripts/run-tests.mjs --pkg github-app`

#### Phase 4 — Documentation, Site Sync, and Full Regression Gate

- [ ] **T9 · Update guides, flat references, skills, and Hugo site for all three pillars**
      Blocked by: T3, T6, T8c
      Owns: `docs/**`, `site/**`, `.agents/skills/**`, `README.md`
      Acceptance: Configuration guides, GitHub Action/App guides (including App `actions` permission approval migration step, backend-specific sandbox posture, and downstream `run-name` chain contract), CLI reference, evolutionary campaign docs, and `docs/references/` accurately reflect all three pillars with zero broken links or lint errors.
      Verify: `npm run lint:docs && npm run site && npm run lint && npm test`

### Test Plan

[x] I/we understand the owners of the involved components may require updates to existing tests to make this code solid enough prior to committing the changes necessary to implement this enhancement.

#### Prerequisite testing updates

- Capture golden-vector signed receipts and `evolution-bundle.v1` / `campaign-snapshot.v1` fixtures generated by pre-removal `@loopwright/hardware-runner` before deleting `packages/hardware-runner/`.
- Remove `@loopwright/hardware-runner` references from `packages/cli/test/{runner-cli,arguments,closure-and-failure-matrix,npm-pack,build-incremental,check-docs-rules,evolve-cli,evolve-snapshot}.test.ts`, `packages/evolution/test/{campaign-e2e,campaign-hardening,bundle,snapshot,live-gpu-smoke}.test.ts`, and `packages/github-app/test/self-upgrade-fixtures.ts` as part of T2–T3.
- Keep all unit and integration tests hermetic using injected DNS/HTTP/GitHub API mocks and fixture payloads; distinguish fixture coverage from live external qualification.

#### Unit tests

Every added module must carry deterministic unit tests covering valid inputs, malformed/null-prototype records, caps, and negative security paths:

- `packages/controller`: `2026-12-23` - golden-vector HMAC parity for `verifyBenchmarkVerdictSignature`, receipt size ceiling, and fake gate fixture (`>= 90%` branch coverage on added exports)
- `packages/evolution`: `2026-12-23` - full campaign, Pareto, snapshot, bundle, host-evaluator, and team-supervisor suites passing without `@loopwright/hardware-runner`, including optional `targetCellId` under `host-execution`
- `packages/agent-pi`: `2026-12-23` - `ssrf-guard.test.ts` (connection-time DNS rebinding pinning; IP encoding bypasses `2130706433`, `0x7f.1`, `[::ffff:127.0.0.1]`, `[64:ff9b::a9fe:a9fe]`, `100.100.100.200`, `0.0.0.0`, `fd00:ec2::254`, trailing dot, uppercase, IDN homograph; redirect to disallowed domain / `http:` / loop / 4th hop / cross-origin `Authorization` strip; gzip/br decompression bomb, forged `Content-Length`, infinite chunked stream, slowloris total timeout; `HTTPS_PROXY` + `NODE_USE_ENV_PROXY` fail-closed), `html-extract.test.ts` (ReDoS `(a+)+$` on 256 KiB wall-clock termination; volatile chrome/attribute/comment `no_change`; `headerContains` + `columns` projection; GBK deterministic decoding), `web-tools.test.ts` (`</untrusted_web_content>` and `=== SYSTEM ===` escape/strip; secret scrubbing; policy-layer `TOOL_DENIED` on forged calls when disabled; reviewer role isolation; `maxCallsPerRun` persistence across recovery; `web_search` key isolation & 401/429 soft errors)
- `packages/taskpack`: `2026-12-23` - `upstreams.test.ts` (`git-file` symlink/submodule rejection, commit+blob SHA recording; `http-page` protected observed snapshot diffing & `monotonicSemver` refusal), `suite.test.ts` & `handoff.test.ts` (PR/tag/workflow_run matching; slice injection `"x; curl ..."` and `> 256` rejection; protected `sliceExtractor` stripped env)
- `packages/github-app` & `packages/taskpack-runner`: `2026-12-23` - `token-broker-actions.test.ts` (`dispatch_workflow` forbids `contents: write`, unknown `actions` values rejected), `webhook-and-events.test.ts` (fork `workflow_run` ignored, same display name with different `path` ignored, `requested`/`in_progress` ignored, closed-unmerged PR ignored, `> 3000` files fail-closed, `tagPushed` `deleted: true` ignored, `pull_request` never misrouted to comment/revise), `handoff-dispatch.test.ts` (timeout/5xx records `unknown` receipt without retry), `repair-chain.test.ts` (agent tampering `proposal.json` `repairAttempt: 1` rejected; manual PR body edit ignored; concurrent failure race yields single PR; `run_attempt` rerun dedup & supersede on success; missing `display_title` chain fails closed; `REPAIR_CHAIN_EXHAUSTED` executes zero model and zero GitHub write calls and emits `breakout-request.v1`; `direct-dedicated` without dual-key unlock fails closed)

#### Integration tests

- `evolve-cli` + `evolve-snapshot`: full end-to-end `evolve run` → `resume` → `export` → `import` using both `host-execution` and the fake `benchmark-gate.v1` server fixture with zero `@loopwright/hardware-runner` installed.
- `turnkey-web-upstreams`: `http-page` volatile-HTML `no_change` suppression vs real table update triggering candidate run with staged diff and host-brokered `mcp__web__fetch` under `networkIsolation` sandbox while direct socket calls inside the sandbox fail.
- `post-merge-and-repair-loop`: local mock GitHub API end-to-end simulation of (1) merged `auto-sync/*` PR → deterministic `handoff-matrix` output and `workflow_dispatch` with `loopwright_chain`, (2) failed `workflow_run` → 302-redirected streaming log ring buffer → repair PR on `loopwright/repair/<chainId>/1` with verified commit trailer, (3) agent-tampered `proposal.json` rejected fail-closed, (4) duplicate webhook redelivery deduplicated, and (5) `repairAttempt > maxRepairIterations` and 24h cap failing closed as `REPAIR_CHAIN_EXHAUSTED` with `breakout-request.v1`.

#### e2e tests

- Local `npm-pack.test.ts` isolated consumer install verifying `@gpustack/loopwright` packs cleanly with 11 packages, resolves all 6 `./sdk/*` ESM subpaths, returns documented usage error on removed `loopwright runner relay`, and runs `evolve check` / `suite resolve`.
- Self-upgrade verification (`prepare-self-upgrade.mjs`, `.auto-sync/checks/verify.sh`, `self-upgrade-fixtures.ts`) passing across 11 workspaces with zero `hardware-runner` link in `package-lock.json`.
- Live GitHub Actions qualification (`auto-sync.yml` + `docs.yml` + `test.yml` matrix) runs after PR merge; external repository rollouts (`gpustack/runner`, `gpustack/gpustack`) are qualified separately in those repositories.

## Alternatives

- **Lift receipt types into `@loopwright/core` and rename with aliases**: Rejected because `@loopwright/controller` already owns `benchmark-gate.v1`, its byte limits, and signing helpers, and wire literals (`kind: 'benchmark_verdict'`, `/benchmarkOutput/`) stay unchanged until a future `evaluation-gate.v2` protocol. Keeping them in `@loopwright/controller` leaves `@loopwright/core` untouched and avoids pre-1.0 alias sprawl.
- **Place SSRF guard in `@loopwright/taskpack` and add top-level `web_fetch`/`web_search` local tools**: Rejected because `@loopwright/taskpack` depends on `@loopwright/agent-pi` (creating a circular dependency for `web_fetch`), and top-level local tool names require editing five allowlists (`tools.ts`, `policy.ts`, `sdk-worker.ts`, `execution.ts`, `host-session.ts`). Placing `ssrf-guard.ts` in `@loopwright/agent-pi` and exposing a reserved in-process MCP server `web` reuses existing routing, role isolation, clamping, and scrubbing cleanly.
- **Store `repairChain` counters in `.auto-sync/proposal.json` or ephemeral `StateStore`**: Rejected because `.auto-sync/proposal.json` is agent-writable (allowing prompt-injected resets) and `actions-basic` runners have no durable SQLite. Deriving chain authority from host-owned branch names, verified commit trailers, and GitHub PR/commit history plus a 24h rolling-window cap holds on ephemeral runners without trusting agent output.
- **Hardcode third-party search providers (`tavily`, `brave`, `exa`) into `spec.web.search.provider` enum**: Rejected to prevent vendor lock-in in the wire schema; `custom-http` with documented presets covers all providers uniformly.

## Open Questions

- **Q1 (Resolved by T0)**: Hygon DTK (`HYGON-AI/inference-cookbook-das/docs/model-deployment/docker_images.md`) is hosted on public GitHub (`main`, 1,812 bytes, UTF-8, Chinese headers `框架`/`版本号`/`适用硬件`/`网卡类型`/`推荐镜像`, no headings, no volatile fields) → fits `git-file` + `markdown-table`. Alibaba Cloud PPU (`help.aliyun.com/en/document_detail/3172891.html`) serves 74,949-byte UTF-8 SSR HTML whose only per-fetch drift is an inline `<script>` trace ID; stripping `<script>` yields 4 stable DOM tables (`Images`, `Supported instances`, `Core component versions`, `PPU`) with row-0 `<td>` headers and zero `<thead>`/`<th>` → fits `http-page` + `html-table` once script stripping precedes table matching and row-0 `<td>` headers are supported.
- **Q2 (Runner kernel probe before T8c)**: Confirm whether GitHub-hosted `ubuntu-24.04` runners support `linux-landlock` `blockIpSockets` cleanly under default `auto-sync.yml` permissions or require `linux-bwrap` as the default `networkIsolation` backend for `workflow_run` repair jobs.
