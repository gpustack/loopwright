# Spec: Unified Multi-Token Pool with Startup Probe and Mid-Run Hot Failover

Status: Building
Type: Feature

## Summary

Loopwright will introduce a unified, reusable multi-token credential pool in `@loopwright/core` (re-exported via the published `@gpustack/loopwright/core` SDK subpath) and integrate it across `@loopwright/agent-pi`, `@loopwright/taskpack`, `@loopwright/github-app`, and `@loopwright/cli`. The pool unifies startup readiness probing with mid-run hot failover and sticky slot rotation so long-running taskpack, turnkey, GitHub Action, evolutionary campaign, and downstream SDK runs (such as `@gpustack/forgevo`) seamlessly switch to the next healthy provider token on quota/balance exhaustion, auth failure, or rate limiting without aborting active sessions or leaking credential material.

## Motivation

### Goals

- **Eliminate split startup vs. mid-run token failover logic**: Today `packages/taskpack/src/models-config.ts` expands comma-separated token pools (`splitProviderTokens`) and probes candidates at startup (`probeModelCandidate`, `selectHealthyModelCandidate`), while `packages/github-app/src/action.ts` can only rotate candidates by tearing down and restarting an entire Pi run. Local CLI runs (`packages/cli/src/main.ts`), turnkey cycles (`packages/taskpack/src/turnkey.ts`), and evolutionary campaigns (`packages/cli/src/evolve.ts`) lack mid-run hot failover altogether.
- **Provide a single canonical SDK contract for downstream consumers**: Downstream consumers such as `@gpustack/forgevo` currently duplicate token-list parsing, provider quota error classification, sticky slot rotation, and wall-budget-guarded failover loops locally. Exporting a zero-dependency, strongly typed `ProviderTokenPool`, `ProviderTokenPoolRegistry`, error classifier, startup prober, and `executeWithTokenFailover` helper from `@gpustack/loopwright/core` lets downstream consumers replace local implementations with zero friction.
- **Preserve Loopwright security and authority invariants across every slot**: Every token parsed into a pool must register immediately into `SecretScrubber`, never appear in logs, receipts, or pool status snapshots, never silently retry responses with `termination === 'unknown'`, and remain bounded by SQLite lease fencing, `maxTransportRetries`, and wall-clock budgets.

### Non-Goals

- **No OAuth or interactive login flows**: Token pools accept static or brokered bearer/API tokens only; OAuth-only Pi providers and shell-command resolvers (`!command`) remain refused.
- **No breaking changes to existing public exports**: Existing `splitProviderTokens`, `resolveTaskpackModelCandidates`, `probeModelCandidate`, `selectHealthyModelCandidate`, `PiHost`, and the 6 published `@gpustack/loopwright` SDK subpaths remain backwards-compatible.
- **No automatic cross-provider prompt egress**: Token failover rotates credentials within the same configured provider/endpoint pool only. Cross-model or cross-provider fallback stays governed by outer candidate selection and egress policies.
- **No silent retry of uncertain external effects**: In `@loopwright/agent-pi`, mid-run token rotation occurs strictly on confirmed non-200 provider responses (`termination === 'confirmed'`), never on network drops, timeouts, or `termination === 'unknown'`.

## Proposal

Loopwright exposes one unified token-pool engine in `@loopwright/core` and wires it through the Pi runtime and orchestration layers:

1. **Core Unified Token Pool SDK (`@loopwright/core` -> `@gpustack/loopwright/core`)**:
   - Bounded token-list parsing (`parseTokenPoolInput`) supporting comma and newline delimiters, deduplication preserving priority order, optional vault-character validation, and immediate `SecretScrubber` registration across all slots.
   - Structured provider failure classification (`classifyTokenFailoverResponse`, `classifyTokenFailoverError`, `isQuotaOrBalanceExhaustedMessage`, `shouldSkipRateLimitRetry`) that distinguishes HTTP `402` (quota exhausted), HTTP `429` quota exhaustion vs. transient `429` rate limit, HTTP `401`/`403` (short cooldown), and HTTP `400`/stream structured JSON error codes (including Z.AI `1113`, `1308`, `1309`, `1310`, `insufficient_quota`, `insufficient_balance`, `quota_exceeded`, `billing_hard_limit_reached`, and multilingual balance-exhausted error messages) while refusing to false-match non-error completion payloads or echoed prompt text.
   - Sticky cooldown state machine (`ProviderTokenPool`) with injectable clock, configurable cooldown tiers (default 30 min quota exhausted, 60 s rate-limited, 60 s auth-failed), sticky active slot, automatic cooldown expiry recovery, earliest-expiry fallback when all slots cool down, unknown failed-token guard (zero mutation on unrecognized tokens), secret-free status snapshots, and integrated startup readiness probing (`probeStartup`) that seeds unhealthy startup slots onto cooldown immediately.
   - Multi-provider pool manager (`ProviderTokenPoolRegistry`) that synchronizes dynamic token refreshes per provider while preserving active slot and cooldown state for retained tokens.
   - Generic mid-run execution wrapper (`executeWithTokenFailover`) with per-call tried-token deduplication, wall-budget margin awareness, partial-usage error hook, and secret-free failover telemetry callbacks.
2. **Pi Adapter Hot Failover (`@loopwright/agent-pi`)**:
   - Recognize HTTP `402` structured error responses as `termination: 'confirmed'` in `inspectRawResponse`.
   - Add optional `reportCredentialFailure` callback on `PiHost` (strictly whitelisted in `adapter.ts` and `adapter-v2.ts` alongside `createCandidateStreamChecker`).
   - In `Sender.send()`, when a confirmed non-200 response classifies as rotatable and `host.reportCredentialFailure` confirms rotation to a fresh untried token within `maxTransportRetries` and `remainingTaskMs`, commit the confirmed failed attempt in SQLite `StateStore`, re-resolve the sticky active credential via `host.resolveCredential`, and continue the turn seamlessly.
3. **Taskpack, Action, CLI, and Evolution Integration (`@loopwright/taskpack`, `@loopwright/github-app`, `@loopwright/cli`)**:
   - Unify `splitProviderTokens` in `packages/taskpack/src/models-config.ts` on top of `@loopwright/core`'s `parseTokenPoolInput` while preserving exact `TaskpackError` semantics.
   - Provide `buildCandidateTokenPool` to turn resolved same-model token candidates and startup probe attempts from `selectHealthyModelCandidate` directly into a pre-seeded `ProviderTokenPool` with the healthy slot pinned sticky and failed startup slots placed on cooldown.
   - Wire `ProviderTokenPool` into `executeTurnkeyCycle`, `runTurnkeyTaskpack`, `packages/github-app/src/action.ts`, `packages/cli/src/main.ts`, and a campaign-persistent `ProviderTokenPoolRegistry` in `packages/cli/src/evolve.ts` so mid-run failures hot-rotate in-session and stick across subsequent turns and evolution generations.

### User Stories

#### Story 1 — Long-running Loopwright taskpack and evolution runs survive mid-run quota exhaustion

As a Loopwright operator running multi-turn taskpacks or multi-generation evolution campaigns with a comma-separated provider token pool, I want Loopwright to probe healthy slots at startup and hot-failover mid-session when a token hits HTTP 402, 429, 401/403, or Z.AI 1113/1308/1309/1310 errors, so that active agent context and campaign progress are preserved without manual restarts.

#### Story 2 — Downstream SDK consumers reuse one canonical token pool without local forks

As a maintainer of a downstream SDK consumer (such as `@gpustack/forgevo`), I want to import `ProviderTokenPool`, `ProviderTokenPoolRegistry`, `classifyTokenFailoverError`, and `executeWithTokenFailover` from `@gpustack/loopwright/core`, so that I get deterministic sticky rotation, structured quota detection, wall-budget guards, and secret scrubbing from one tested upstream contract.

#### Story 3 — Operators audit failover activity with zero secret leakage

As a security reviewer, I want every token in a pool registered into `SecretScrubber` immediately, omitted from snapshots/events/errors, and guarded against credential echo and unknown-effect retries, so that multi-token pools uphold Loopwright's least-privilege and audit guarantees.

### Core Features & Acceptance Criteria

#### Feature 1 — Core Unified Token Pool & Classifier (`@loopwright/core`)

- `parseTokenPoolInput` parses comma- and/or newline-separated strings or string arrays, trims whitespace, ignores empty entries, deduplicates in priority order, enforces bounded pool size (`<= 64`) and token byte length (`<= 4096`), and registers every token into `scrubber` before returning or throwing.
- `isQuotaOrBalanceExhaustedMessage` parses structured JSON error objects (including bounded JSON embedded inside error strings and null-prototype objects) and checks `error.code`, `error.type`, `error.message`, and top-level `code`/`type`/`message`:
  - Matches Z.AI/provider numeric and string error codes (`1113`, `1308`, `1309`, `1310`, `insufficient_quota`, `insufficient_balance`, `quota_exceeded`, `billing_hard_limit_reached`, `credit_balance_too_low`, `resource_package_exhausted`) and multilingual quota/balance phrases.
  - Returns `false` for non-error completion JSON payloads (`choices`, `content`, `output` with no non-null `error` field) even when echoed assistant or prompt text contains `"1113"`, `"1308"`, or `"insufficient_quota"`.
  - For non-JSON truncated error text, matches explicit `"code": "1113"` (or `1308`/`1309`/`1310`) structured fragments or explicit quota/balance phrases, never bare numeric substrings in ordinary prose.
- `classifyTokenFailoverResponse` and `classifyTokenFailoverError` classify:
  - `LLM_WALL_BUDGET_EXHAUSTED`, `DEADLINE`, `CANCELLED`, `CONTEXT_LIMIT`, `OUTPUT_LIMIT` -> `shouldRotate: false`.
  - HTTP `402` -> `shouldRotate: true`, `exhausted: true`, `severity: 'quota_exhausted'`.
  - HTTP `401` / `403` -> `shouldRotate: true`, `exhausted: false`, `severity: 'auth_failed'` (short cooldown).
  - HTTP `429` with quota/balance signal -> `shouldRotate: true`, `exhausted: true`, `severity: 'quota_exhausted'`; transient HTTP `429` -> `shouldRotate: true`, `exhausted: false`, `severity: 'rate_limited'` (parses bounded numeric `Retry-After`).
  - HTTP `400` or stream error (`LLM_STREAM_ERROR` / `STREAM_ERROR`) with structured quota/balance error -> `shouldRotate: true`, `exhausted: true`, `severity: 'quota_exhausted'`; plain HTTP `400` validation errors -> `shouldRotate: false`.
  - HTTP `5xx` and unknown transport errors -> `shouldRotate: false`.
- `ProviderTokenPool` state machine:
  - Sticky selection returns the active healthy slot across consecutive `getActiveToken()` calls without round-robin churn.
  - `rotate(failedToken, opts)` rejects unrecognized `failedToken` without mutating `activeSlot` or cooldowns (`rotated: false`, `fromSlot: -1`, `toSlot: -1`).
  - Cooldown expiry automatically restores eligibility when `clock() >= cooldownUntilMs`.
  - Earliest-expiry fallback returns the slot with the smallest `cooldownUntilMs` (and sets `allCoolingDown: true`) when every slot is cooling down.
  - `probeStartup(probeFn, opts)` skips probing on a 1-slot pool unless `forceProbe: true`, probes in priority order within total/per-slot budgets, places failed slots onto cooldown according to failure classification, pins the first healthy slot sticky, and scrubs all diagnostic reasons.
  - `getSnapshot()` exposes slot indices, health, cooldown timestamps, failure counts, and scrubbed reason codes only — zero token strings.
- `ProviderTokenPoolRegistry` manages pools by provider key and preserves `activeSlot` + `cooldownUntilByToken` across dynamic token-list refreshes.
- `executeWithTokenFailover` retries untried healthy tokens on classified failures, tracks `triedTokens` to prevent loops, aborts failover when remaining wall budget minus safety margin is below minimum usable call time (`100ms`), invokes `onAttemptError` and secret-free `onFailover` callbacks, and marks the winning slot healthy.

#### Feature 2 — Pi Adapter Mid-Run Hot Failover (`@loopwright/agent-pi`)

- `inspectRawResponse` marks HTTP `402` structured JSON error bodies as `termination: 'confirmed'` across `openai-completions`, `openai-responses`, and `anthropic-messages`.
- `PiHost` accepts optional `reportCredentialFailure` and both `constructAdapter` and `constructAdapterV2` strictly whitelist and bind it.
- Top-level runtime exports of `@loopwright/agent-pi` remain unchanged (`['decodePiCapture', 'describePiAdapterFiles', 'openPiAdapter', 'openPiAdapterV2']`).
- `Sender.send()` triggers hot token rotation strictly when `attempt.raw.termination === 'confirmed'`, `response.status !== 200`, `host.reportCredentialFailure` is present, `classifyTokenFailoverResponse` returns `shouldRotate: true`, and state budgets (`maxTransportRetries`, `remainingTaskMs`, `limits.requests`) allow another attempt.
- Each failed attempt is persisted and observed in SQLite `StateStore` with distinct `requestId`, `operationId`, `attemptId`, and `transportRetryOf`; `Sender.send()` never rotates twice onto the same credential within one send call, and skips pointless same-token 429 backoff when `classification.exhausted === true`.
- Rotated bearer credentials resolved via `host.resolveCredential` are automatically captured by `adapter.ts` and `adapter-v2.ts` `resolvedSecrets` for candidate stream leak checking.

#### Feature 3 — Taskpack, Action, CLI, and Evolution Wiring

- `splitProviderTokens` in `packages/taskpack/src/models-config.ts` delegates deduplication/parsing to `@loopwright/core` while preserving `TaskpackError('TASKPACK_HOST_BINDING_INVALID', ...)` validation and `SecretScrubber` registration.
- `buildCandidateTokenPool` constructs a pre-seeded `ProviderTokenPool` for the selected model candidate from expanded candidates + startup `ModelCandidateProbeAttempt[]`, seeding cooldowns for failed startup probe attempts and pinning the selected token slot sticky.
- `executeTurnkeyCycle`, `runTurnkeyTaskpack`, `packages/github-app/src/action.ts`, `packages/cli/src/main.ts`, and `packages/cli/src/evolve.ts` wire `ProviderTokenPool` / `ProviderTokenPoolRegistry` into `wrappedHost.resolveCredential` and `wrappedHost.reportCredentialFailure` while registering all pool tokens into `SecretScrubber`.
- `packages/cli/test/npm-pack.test.ts` verifies that an isolated consumer installing `@gpustack/loopwright` resolves and typechecks the new `@gpustack/loopwright/core` token-pool exports under Node 26.x ESM and TypeScript `NodeNext`.

### Notes / Constraints / Caveats

- Strict ESM NodeNext (`tsc --noEmit`), `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `any`.
- Validate untrusted JSON and objects including null-prototype records (`Object.getPrototypeOf(v) === null`).
- Keep `@loopwright/core` dependency-free (Node 26 built-ins only).
- Preserve all 25 rows of `CLOSURE_CAPABILITY_LEDGER` in `packages/cli/src/closure.ts` and keep `loopwright closure --verify-failures` green.
- Never log, return in snapshots, or include in error messages any raw token values.

### Boundaries

- **Always:** Register every parsed pool token into `SecretScrubber` immediately; persist every confirmed failed Pi attempt in SQLite `StateStore` before retrying; keep existing exports backwards-compatible.
- **Ask first:** Any breaking public API change, adding a new published `@gpustack/loopwright/*` subpath export beyond the 6 existing shims, or altering closure ledger dispositions.
- **Never:** Silently retry `termination === 'unknown'` responses; mutate pool state on unrecognized failed tokens; match echoed non-error prompt text as quota exhaustion; edit files outside this repository worktree.

### Risks and Mitigations

- **False-positive quota classification on echoed prompt text ->** Parse structured JSON error fields (`error.code`, `error.type`, `error.message`) strictly, explicitly reject completion payloads (`choices`/`content`/`output` without `error`), and require `"code":` framing for numeric Z.AI codes in non-JSON text.
- **Secret leakage across rotated slots ->** Register all pool tokens into `SecretScrubber` on pool construction, auto-register every resolved `bearerToken` into `adapter-v2` `resolvedSecrets` for candidate stream checking, scrub all probe/failover telemetry, and omit raw tokens from `getSnapshot()`.
- **Infinite rotation loops or budget bypass ->** Track per-call `triedTokens` in both `executeWithTokenFailover` and `Sender.send()`, enforce `maxTransportRetries` and wall-budget margin checks before every rotation, and cap pool size at 64.
- **Regression in `@loopwright/agent-pi` export surface ->** Keep `@loopwright/agent-pi` top-level runtime exports strictly unchanged (type-only additions on `PiHost` and `index.ts`).

## Design Details

### Commands

```bash
npm run build
npm run typecheck
npm run lint
npm run lint:docs
npm run site
npx tsc -p tsconfig.test.json
node scripts/run-tests.mjs --pkg core
node scripts/run-tests.mjs --pkg agent-pi --concurrency 1
node scripts/run-tests.mjs --pkg taskpack
node scripts/run-tests.mjs --pkg github-app
node scripts/run-tests.mjs --pkg cli
npm test
```

### Project Structure

- `packages/core/src/token-pool.ts`: Unified token parsing, provider error classification, `ProviderTokenPool`, `ProviderTokenPoolRegistry`, startup readiness probing, and `executeWithTokenFailover`.
- `packages/core/src/index.ts`: Public exports surfaced through `@gpustack/loopwright/core`.
- `packages/agent-pi/src/{types,usage,adapter,adapter-v2,sender}.ts`: Confirmed HTTP `402` inspection and optional `PiHost.reportCredentialFailure` hot-rotation seam inside `Sender.send()`.
- `packages/taskpack/src/{models-config,turnkey,index}.ts`: Unified `splitProviderTokens`, `buildCandidateTokenPool`, and turnkey host-adapter token-pool wiring.
- `packages/github-app/src/action.ts`: Action entrypoint startup-to-runtime pool handoff and unified quota-exhaustion detection.
- `packages/cli/src/{main,evolve}.ts`: Local taskpack and campaign-persistent evolution `ProviderTokenPoolRegistry` wiring.
- `packages/cli/test/npm-pack.test.ts`: Isolated `@gpustack/loopwright/core` consumer ESM + TypeScript `NodeNext` export verification.

### Code Style

Strict ESM NodeNext with explicit `.js` import extensions, `readonly` interfaces, `Object.freeze` on returned value objects, `exactOptionalPropertyTypes: true`, zero `any`, and null-prototype-safe plain-object checks:

```ts
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
```

### Implementation Plan

Environment: local macOS arm64 host (`node v26.15.1`, `npm 11.21.3`).

- [x] **T1 - Core unified token pool, classifier, startup prober, and failover executor**
      Blocked by: None
      Owns: `packages/core/src/token-pool.ts`, `packages/core/src/index.ts`, `packages/core/test/token-pool.test.ts`
      Gate: review
      Acceptance: `@loopwright/core` exports `parseTokenPoolInput`, `isQuotaOrBalanceExhaustedMessage`, `classifyTokenFailoverResponse`, `classifyTokenFailoverError`, `shouldSkipRateLimitRetry`, `ProviderTokenPool`, `ProviderTokenPoolRegistry`, `executeWithTokenFailover`, and typed constants/interfaces with zero external dependencies, null-prototype validation, immediate `SecretScrubber` registration across all slots, and full unit test coverage for parsing, error classification, non-error echoed-text rejection, sticky rotation, cooldown expiry, earliest-expiry fallback, unknown failed-token guard, startup probing, registry refresh preservation, and wall-budget awareness.
      Verify: `npm run build && npx tsc -p tsconfig.test.json && node scripts/run-tests.mjs --pkg core`

- [x] **T2 - Pi adapter confirmed HTTP 402 inspection and Sender mid-run hot failover**
      Blocked by: T1
      Owns: `packages/agent-pi/src/types.ts`, `packages/agent-pi/src/usage.ts`, `packages/agent-pi/src/adapter.ts`, `packages/agent-pi/src/adapter-v2.ts`, `packages/agent-pi/src/sender.ts`, `packages/agent-pi/src/index.ts`, `packages/agent-pi/test/request-sender.test.ts`, `packages/agent-pi/test/request-usage.test.ts`
      Gate: review
      Acceptance: `inspectRawResponse` confirms HTTP `402` structured error JSON across all 3 wire APIs; `PiHost` exposes optional `reportCredentialFailure` whitelisted in `adapter.ts` and `adapter-v2.ts`; `@loopwright/agent-pi` runtime export keys remain unchanged; `Sender.send()` performs mid-run hot rotation strictly on confirmed non-200 classified failures within `maxTransportRetries` and `remainingTaskMs`, commits every failed attempt in SQLite `StateStore`, prevents same-token loops, skips pointless 429 retry sleeps on quota exhaustion, and keeps all rotated tokens scrubbed.
      Verify: `npm run build && npx tsc -p tsconfig.test.json && node scripts/run-tests.mjs --pkg agent-pi --concurrency 1`

- [x] **T3 - Taskpack startup-to-runtime token pool unification and turnkey integration**
      Blocked by: T1, T2
      Owns: `packages/taskpack/src/models-config.ts`, `packages/taskpack/src/turnkey.ts`, `packages/taskpack/src/index.ts`, `packages/taskpack/test/models-config.test.ts`, `packages/taskpack/test/turnkey-token-pool.test.ts`
      Acceptance: `splitProviderTokens` delegates parsing to `parseTokenPoolInput` while preserving `TaskpackError` validation; `buildCandidateTokenPool` seeds a `ProviderTokenPool` from expanded candidates and startup probe attempts; `executeTurnkeyCycle` and `runTurnkeyTaskpack` wire `tokenPool` into `wrappedHost.resolveCredential` and `wrappedHost.reportCredentialFailure` with full `SecretScrubber` registration and secret-free rotation logs.
      Verify: `npm run build && npx tsc -p tsconfig.test.json && node scripts/run-tests.mjs --pkg taskpack`

- [ ] **T4 - GitHub Action, CLI, Evolution wiring, and isolated SDK pack verification**
      Blocked by: T3
      Owns: `packages/github-app/src/action.ts`, `packages/github-app/src/models-config.ts`, `packages/cli/src/main.ts`, `packages/cli/src/evolve.ts`, `packages/github-app/test/control-plane-action.test.ts`, `packages/cli/test/npm-pack.test.ts`, `packages/cli/test/evolve-token-pool.test.ts`
      Acceptance: `action.ts` wires pre-seeded `ProviderTokenPool` into turnkey cycles and aligns `shouldRotateModelCandidate` with `isQuotaOrBalanceExhaustedMessage`; `cli/src/main.ts` wires `ProviderTokenPool` into local taskpack runs; `cli/src/evolve.ts` shares a campaign-persistent `ProviderTokenPoolRegistry` across generations/islands; `npm-pack.test.ts` validates isolated Node 26.x ESM and `NodeNext` `tsc --noEmit` imports of `@gpustack/loopwright/core` token-pool exports.
      Verify: `npm run build && npx tsc -p tsconfig.test.json && node scripts/run-tests.mjs --pkg github-app && node scripts/run-tests.mjs --pkg cli`

- [ ] **T5 - Documentation index sync and full repository validation**
      Blocked by: T4
      Owns: `docs/README.md`, `specs/2027-01-02-unified-multi-token-pool-hot-failover.md`
      Acceptance: `docs/README.md` indexes the new spec in `## Specs`; `npm run build`, `npm run typecheck`, `npm run lint`, `npm run lint:docs`, `npm run site`, and `npm test` all pass with zero errors.
      Verify: `npm run build && npm run typecheck && npm run lint && npm run lint:docs && npm run site && npm test`

### Test Plan

[x] I/we understand the owners of the involved components may require updates to existing tests to make this
code solid enough prior to committing the changes necessary to implement this enhancement.

#### Prerequisite testing updates

None. Existing suites in `core`, `agent-pi`, `taskpack`, `github-app`, and `cli` run out of the box after `npm run build && npx tsc -p tsconfig.test.json`.

#### Unit tests

Every new module and state transition is covered by deterministic unit tests with injectable clocks and zero network dependencies:

- `@loopwright/core` (`packages/core/test/token-pool.test.ts`): `2027-01-02` - target 100% branch coverage of `token-pool.ts`:
  - Token parsing (`parseTokenPoolInput`): comma/newline delimiters, deduplication, trimming, empty items, bounded size/length caps, vault-char validation, immediate `SecretScrubber` registration (even on rejected invalid tokens).
  - Error classification (`isQuotaOrBalanceExhaustedMessage`, `classifyTokenFailoverResponse`, `classifyTokenFailoverError`, `shouldSkipRateLimitRetry`): HTTP `402`, `429` quota vs transient `429` with `Retry-After`, `401`/`403` short cooldown, HTTP `400` and stream structured JSON codes (`1113`, `1308`, `1309`, `1310`, `insufficient_quota`, `insufficient_balance`, `quota_exceeded`, `billing_hard_limit_reached`, Chinese balance phrases), null-prototype JSON safety, negative tests proving echoed non-error completion text containing `1113`/`insufficient_quota` or plain `400`/`500`/`LLM_WALL_BUDGET_EXHAUSTED` NEVER triggers rotation.
  - `ProviderTokenPool`: sticky slot retention, rotation with exhausted (30m) vs rate-limited/auth (60s) cooldowns, cooldown expiry recovery, earliest-expiry fallback when all slots cool down, unknown failed-token non-mutation guard, secret-free `getSnapshot()`, `probeStartup` single-slot fast path and multi-slot failure cooldown seeding.
  - `ProviderTokenPoolRegistry`: multi-provider isolation and dynamic token refresh preserving active slot and cooldown timestamps.
  - `executeWithTokenFailover`: multi-slot failover, per-call tried-token dedup, wall-budget exhaustion fail-fast guard, `onAttemptError`, secret-free `onFailover` telemetry, and `markHealthy` on success.
- `@loopwright/agent-pi` (`packages/agent-pi/test/request-usage.test.ts`, `packages/agent-pi/test/request-sender.test.ts`): `2027-01-02`:
  - Confirmed HTTP `402` inspection across `openai-completions`, `openai-responses`, and `anthropic-messages`.
  - `Sender.send()` mid-run hot failover on HTTP `402`, `429`, `401`, and `400` Z.AI `1113`: distinct persistent `StateStore` request records, sticky slot preservation on subsequent turns, no retry on `termination === 'unknown'`, no retry when `maxTransportRetries` exhausted, skip same-token 429 retry when quota exhausted, and zero token echo/leakage into receipts.

#### Integration tests

- `@loopwright/taskpack` (`packages/taskpack/test/models-config.test.ts`, `packages/taskpack/test/turnkey-token-pool.test.ts`):
  - Startup readiness probe failure seeding into `buildCandidateTokenPool` + live `executeTurnkeyCycle` mid-run rotation across `resolveCredential` / `reportCredentialFailure` with `SecretScrubber` verification.
- `@loopwright/github-app` (`packages/github-app/test/control-plane-action.test.ts`):
  - Action entrypoint startup probe + mid-run hot token failover before outer cross-model fallback, plus `shouldRotateModelCandidate` structured quota handling.
- `@loopwright/cli` (`packages/cli/test/evolve-token-pool.test.ts`, `packages/cli/test/npm-pack.test.ts`):
  - Campaign-persistent `ProviderTokenPoolRegistry` sticky rotation across evolution runs.
  - Isolated `@gpustack/loopwright` tarball install resolving and typechecking `@gpustack/loopwright/core` token-pool exports on Node 26.x ESM + TypeScript `NodeNext`.

#### e2e tests

Live provider billing/quota exhaustion against external production LLM endpoints requires real provisioned multi-account provider keys and stays outside CI; deterministic local HTTP fixture servers in `agent-pi`, `taskpack`, `github-app`, and `cli` integration tests verify the full end-to-end wire protocol, SQLite persistence, and isolated npm consumer packaging.

## Alternatives

- **Place `ProviderTokenPool` in `@loopwright/taskpack` and add a new `@gpustack/loopwright/taskpack` SDK subpath**: Rejected because `@loopwright/agent-pi` and `@loopwright/controller` cannot depend on `@loopwright/taskpack` without introducing circular dependencies, and downstream consumers would pull YAML/sandbox/preflight transitives just to manage token pools. Placing the zero-dependency pool in `@loopwright/core` serves every workspace package and reuses the existing `@gpustack/loopwright/core` SDK boundary cleanly.
- **Rotate tokens only at the outer `action.ts` / `runTurnkeyTaskpack` layer by restarting sessions**: Rejected because restarting a Pi session mid-task discards all prior turns, tool results, and context window state, and fails to protect local CLI or multi-generation evolution runs. Wiring optional `reportCredentialFailure` into `Sender.send()` keeps active sessions alive while still falling back to outer cross-model rotation once a provider's entire token pool is exhausted.

## Open Questions

None. All boundaries align with existing Loopwright invariants and backwards-compatible additive SDK exports.
