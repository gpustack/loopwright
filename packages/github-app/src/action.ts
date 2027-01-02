import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, openSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isQuotaOrBalanceExhaustedMessage, type ProviderTokenPool } from '@loopwright/core';
import { PI_THINKING_LEVELS, PI_WIRE_APIS, STANDARD_PI_PROVIDER_ENV, isOAuthOnlyPiProvider, resolveCatalogModel } from '@loopwright/agent-pi/catalog';
import { HostMcpRegistry, type ExternalMcpServerConfig, type InProcessMcpServer } from '@loopwright/agent-pi/mcp';
import { formatDurationMs, formatTokenCount, type AdvisoryDecisionPort, type ReportMcpServerInfo } from '@loopwright/controller';
import { DECISION_PROVIDER_API_KEY_ENV, type DecisionTransport } from '@loopwright/decisions';
import {
  alignBaselineRevisions,
  applyUpstreamGroups,
  assertWebSandboxPosture,
  BASELINE_CONFLICT_REASON,
  boundUtf8Lines,
  buildDefaultAuthorPrompt,
  buildTaskpackWebMcpServer,
  collectHostCredentialEnvNames,
  collectHostGateCredentialEnvNames,
  collectWebReferencedEnvNames,
  computeRepairChainId,
  createTaskpackDecisionPort,
  fetchBoundedText,
  insideRoot,
  isWebEnabled,
  loadRepositoryBaselineVersions,
  loadTaskpackSuite,
  matchTaskpackTriggerEvent,
  MAX_PULL_REQUEST_CHANGED_FILES,
  mergeMcpServerDeclarations,
  parseAllowedHostMounts,
  parseBaselineAlignmentPolicy,
  parseMcpServersOverride,
  readObservedUpstreamSnapshot,
  REPOSITORY_FULL_NAME_PATTERN,
  resolveBaselineAlignmentConfig,
  resolveExternalMcpConfigs,
  resolveTaskpackSuite,
  serializeActionResultSummary as taskpackSerializeActionResultSummary,
  WORKFLOW_FILE_PATH_PATTERN,
  writeObservedUpstreamSnapshot,
  type BaselineAlignmentOverride,
  type BaselineAlignmentResult,
  type BuildDefaultAuthorPromptOptions,
  type CreateTaskpackDecisionPortOptions,
  type LoadedTaskpackSuite,
  type LoadedTaskpackSuiteDomain,
  type ObservedUpstreamSnapshot,
  type ResolvedBaselineAlignmentConfig,
  type SuiteHandoffPlan,
  type SuiteMatrixCell,
  type SuiteResolutionResult,
  type TargetMatrixCell,
} from '@loopwright/taskpack';
import {
  dispatchSuiteHandoffs,
  HANDOFF_INPUT_NAME_PATTERN,
  MAX_WORKFLOW_DISPATCH_INPUT_KEYS,
  MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS,
  WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND,
  WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION,
  type WorkflowDispatchAuth,
  type WorkflowDispatchHandoffReceipt,
} from './handoff-dispatch.js';
import {
  buildCandidateTokenPool, LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV, loadPiModelsJson, resolveDefaultProviderTokenEnv,
  resolveTaskpackModelCandidates, resolveTaskpackModelSelection, selectHealthyModelCandidate,
  type ParsedPiModelsJson,
} from './models-config.js';
import { resolveActionOutputFormats, writeActionOutputSinks, type RunReportInput } from './output-format.js';
import {
  collectManifestSecretEnvNames,
  formatWorkspaceResourcesManifest,
  runTaskpackPreflight,
  type RunTaskpackPreflightResult,
} from './preflight.js';
import {
  startNativePullRequestPublisherServer,
  type HostAuthoredPublicationFile,
  type NativePullRequestPublisherServer,
} from './publisher.js';
import { validateMcpAuthConfiguration, qualifyDeploymentHostProfile } from './qualification.js';
import {
  assertWorkflowRepairSandboxPosture,
  evaluateWorkflowRunRepairIntake,
  extractDisplayTitleChainId,
  matchWorkflowRunStructuralFilters,
  supersedeOpenRepairPullRequests,
  type RepairChainAuth,
  type StagedWorkflowRunRepairContext,
} from './repair-chain.js';
import { negotiateSandboxBackend, resolveEffectiveTaskpackSandboxPolicy } from './sandbox.js';
import { collectMcpReferencedEnvNames, hasAnyDeclaredGitHubTrigger, isGitHubTriggerDeclared } from './schema.js';
import {
  validateGitHubApiBaseUrl,
  verifySuiteCommentPullRequest,
  type VerifiedSuitePullRequestOwnership,
} from './suite-pr-lookup.js';
import {
  authorizeRepositoryActor, compileDeclarativeTaskpack, DEFAULT_HOST_BUDGETS,
  loadDeclarativeTaskpack, mergeTaskpackLimits, parseActionInputLimits, parseCommentCommand,
  parseLoopwrightEnvLimits, prepareTaskpackIntake, resolveTaskpackMemoryLocation, stageCompiledInstructionResources,
  validateCommentGuidance,
} from './taskpack.js';
import {
  assertCleanArtifact,
  createGitHubAppJwt,
  createGitHubRestTokenTransport,
  InstallationTokenBroker,
  SecretScrubber,
} from './token-broker.js';
import {
  fetchPullRequestChangedFiles,
  validatePullRequestMergedPayload,
  validateTagPushPayload,
  validateWorkflowRunCompletedPayload,
  type PullRequestMergedValidationResult,
} from './webhook.js';
import {
  createTurnkeyCycleDelegate, normalizeControllerRunId,
  startLocalCommandGateServer, validateGateToolchainPath,
  type LocalCommandGateServer, type TurnkeyCycleAttemptSummary,
} from './turnkey.js';
import { finalizeAndPublishTurnkeyMemory } from './turnkey-memory.js';
import {
  checkManagedPrMatchesDiscoveredState, COMMIT_SHA_PATTERN, DEFAULT_GIT_COMMIT_IDENTITY,
  discoverTaskpackUpstreamsV2, findOpenManagedPullRequest, isPlainRecord,
  parseOptionalGitIdentityInput, resolveGitCommitSha, resolveGitHubAuth, resolveGitHubToken,
  resolveRepositoryAndRevisions, shouldPreserveExplicitSourceRevision,
  validateGitAuthorEmail, validateGitAuthorName,
  type ManagedPullRequestInfo,
} from './upstreams.js';
import { serializePrettyYaml } from './yaml.js';
import {
  DEFAULT_LOCAL_COMMAND_GATE_ENV, GitHubAppError, LOCAL_COMMAND_GATE_ENDPOINT_ID, TASKPACK_COMMENT_COMMANDS,
  type ActionDelegateOutcome, type ActionEntrypointInput, type ActionEntrypointResult, type ClockSample,
  type ExecutionHostPolicy, type GitCommitIdentity, type HostGateEndpointPlan, type HostPublicationEndpointPlan,
  type HostRoleSelection, type HostTaskpackBindings, type PiThinkingLevel, type PiWireApi, type ResolvedModelCandidate,
  type TaskpackCommentCommand, type TaskpackIntakeOutcome, type TaskpackLimitsDeclaration,
  type TaskpackManifest, type TaskpackMcpServerDeclaration, type TenantIdentity,
  type TurnkeyMemorySummary, type WrittenCompiledTaskpack,
} from './types.js';

export {
  boundUtf8Lines,
  buildDefaultAuthorPrompt,
  createTaskpackDecisionPort,
  insideRoot,
  mergeMcpServerDeclarations,
  parseMcpServersOverride,
  type BuildDefaultAuthorPromptOptions,
  type CreateTaskpackDecisionPortOptions,
};

export type SuiteHandoffMatrixEntry = Readonly<Record<string, string>>;

export interface SuiteHandoffMatrix {
  readonly include: readonly SuiteHandoffMatrixEntry[];
}

export interface SuiteActionEntrypointResult {
  readonly kind: 'eligible' | 'deferred' | 'ignored';
  readonly disposition: 'eligible' | 'deferred' | 'ignored';
  readonly reason: string;
  readonly detail?: string | undefined;
  readonly suite: SuiteResolutionResult;
  readonly matrix: { readonly include: readonly SuiteMatrixCell[] };
  readonly handoffMatrix?: SuiteHandoffMatrix | undefined;
  readonly handoffReceipts?: readonly WorkflowDispatchHandoffReceipt[] | undefined;
}

export type TurnkeyActionEntrypointResult = ActionEntrypointResult | SuiteActionEntrypointResult;

function isSuiteActionResult(result: TurnkeyActionEntrypointResult): result is SuiteActionEntrypointResult {
  return result.kind === 'eligible' || result.kind === 'deferred' || result.kind === 'ignored';
}

export function serializeActionResultSummary(
  result: TurnkeyActionEntrypointResult,
  scrubber: SecretScrubber,
): string {
  if (isSuiteActionResult(result)) {
    const payload = {
      kind: result.kind,
      disposition: result.disposition,
      reason: result.reason,
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
      suite: result.suite,
      matrix: result.matrix,
      ...(result.handoffMatrix !== undefined ? { handoffMatrix: result.handoffMatrix } : {}),
      ...(result.handoffReceipts !== undefined ? { handoffReceipts: result.handoffReceipts } : {}),
    };
    return scrubber.scrub(JSON.stringify(payload));
  }
  return taskpackSerializeActionResultSummary(result, scrubber);
}

export interface TurnkeyActionExecutionReport {
  readonly manifest: TaskpackManifest | null;
  readonly report: RunReportInput;
  readonly memory?: TurnkeyMemorySummary | undefined;
  readonly scrubber: SecretScrubber;
}

export interface TurnkeyActionEntrypointInput extends ActionEntrypointInput {
  readonly suitePath?: string | undefined;
  readonly domain?: string | undefined;
  readonly resolveSuiteOnly?: boolean | undefined;
  readonly allowUnisolatedWeb?: boolean | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly schedule?: string | undefined;
  readonly githubOutputPath?: string | undefined;
  readonly turnkey?: boolean | undefined;
  readonly repositoryId?: number | undefined;
  readonly installationId?: number | undefined;
  readonly githubApiBaseUrl?: string | undefined;
  readonly githubToken?: string | undefined;
  readonly githubAppId?: string | number | undefined;
  readonly githubAppPrivateKey?: string | undefined;
  readonly githubAppInstallationId?: string | number | undefined;
  readonly upstreamRecordsJson?: string | undefined;
  readonly mcpServersJson?: string | undefined;
  readonly gitRemoteUrl?: string | undefined;
  readonly managedPrMatchesDiscoveredState?: boolean | undefined;
  readonly output?: string | undefined;
  readonly decisionTransport?: DecisionTransport | undefined;
  readonly decisionApiKey?: string | undefined;
  readonly progressSink?: ((line: string) => void) | undefined;
  readonly onTurnkeyReport?: ((info: TurnkeyActionExecutionReport) => void) | undefined;
}

function systemSample(): ClockSample {
  return { wallMs: Date.now(), monotonicMs: (process.hrtime.bigint() / 1_000_000n).toString() };
}

async function validateManifestCommandToolchainPaths(
  manifest: TaskpackManifest,
  repositoryRoot: string,
  allowPrivileged: boolean,
): Promise<void> {
  let realTmpRoot: string | undefined;
  for (const check of manifest.spec.verification.localChecks) {
    if (check.implementation !== 'command.v1') continue;
    const rawPaths = check.parameters?.['toolchainPaths'];
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) continue;
    realTmpRoot ??= await realpath(tmpdir());
    const script = typeof check.parameters?.['script'] === 'string' ? check.parameters['script'] : '';
    const gate = {
      checkId: check.id,
      gateId: `precheck-${check.id}`,
      endpointRef: LOCAL_COMMAND_GATE_ENDPOINT_ID,
      script,
      scriptSha256: '0'.repeat(64),
      timeoutSeconds: 30,
      allowReadOnlyGitHubToken: false,
      env: [] as readonly string[],
      allowPrivileged,
    };
    for (const tp of rawPaths) {
      if (typeof tp !== 'string') continue;
      await validateGateToolchainPath(tp, gate, repositoryRoot, realTmpRoot);
    }
  }
}

function blocked(reason: string, detail?: string): ActionEntrypointResult {
  return detail === undefined ? { kind: 'blocked', reason } : { kind: 'blocked', reason, detail };
}

interface CommentEvaluation {
  readonly command: TaskpackCommentCommand;
  readonly guidance: string;
  readonly login: string;
  readonly authorAssociation: string;
  readonly commandId: number;
  readonly headSha: string;
}

export interface CommentEvaluationOptions {
  readonly eventName: string;
  readonly commentPrefixes: readonly string[];
  readonly commentCommands: readonly TaskpackCommentCommand[];
  readonly operatorAllowlist?: readonly string[] | undefined;
}

function readString(record: unknown, field: string): string | null {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  const value = (record as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractPreliminaryCommentCommand(
  payload: unknown,
  eventName: string,
  commentPrefixes: readonly string[],
): TaskpackCommentCommand | null {
  const isPullRequestReview = eventName === 'pull_request_review';
  const payloadRecord = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  if (payloadRecord === null) return null;
  const action = typeof payloadRecord['action'] === 'string' ? payloadRecord['action'] : '';
  if (isPullRequestReview ? action !== 'submitted' : action !== 'created') return null;
  if (!isPullRequestReview && readObject(payloadRecord['issue'], 'pull_request') === null) return null;
  const containerRaw = payloadRecord['comment'] ?? payloadRecord['review'];
  const body = readString(containerRaw, 'body');
  const userObj = readObject(containerRaw, 'user');
  const login = readString(userObj, 'login');
  const association = readString(containerRaw, 'author_association');
  if (body === null || login === null || association === null) return null;
  const userType = readString(userObj, 'type');
  if (userType === 'Bot' || login.toLowerCase().endsWith('[bot]')) return null;
  return parseCommentCommand(body, commentPrefixes, TASKPACK_COMMENT_COMMANDS)?.command ?? null;
}

/**
 * Evaluate a comment/review event payload under the manifest trigger configuration. Bot authors (by
 * `user.type` or a `[bot]` login suffix), non-created/non-submitted actions, comments outside pull
 * requests, unknown prefixes, and commands outside the configured set are ignored; authorized actors with
 * valid guidance yield a bound evaluation.
 */
export function evaluateCommentPayload(payload: unknown, options: CommentEvaluationOptions): CommentEvaluation | { readonly blockedReason: string; readonly detail?: string } | { readonly ignoredReason: string } {
  const isPullRequestReview = options.eventName === 'pull_request_review';
  const payloadRecord = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const action = payloadRecord === null ? '' : typeof payloadRecord['action'] === 'string' ? payloadRecord['action'] : '';
  if (isPullRequestReview) {
    if (action !== 'submitted') return { ignoredReason: `review action ${action} is not submitted` };
  } else {
    if (action !== 'created') return { ignoredReason: `comment action ${action} is not created` };
  }
  const containerRaw = payloadRecord === null ? null : payloadRecord['comment'] ?? payloadRecord['review'];
  const body = readString(containerRaw, 'body');
  const login = readString(readObject(containerRaw, 'user'), 'login');
  const association = readString(containerRaw, 'author_association');
  if (body === null || login === null || association === null) return { blockedReason: 'event payload is missing comment attribution' };
  const userType = readString(readObject(containerRaw, 'user'), 'type');
  if (userType === 'Bot' || login.toLowerCase().endsWith('[bot]')) return { ignoredReason: 'comment author is a bot' };
  if (!isPullRequestReview) {
    const issue = payloadRecord === null ? null : payloadRecord['issue'];
    if (readObject(issue, 'pull_request') === null) return { ignoredReason: 'comment is not on a pull request' };
  }
  const command = parseCommentCommand(body, options.commentPrefixes, options.commentCommands);
  if (command === null) return { ignoredReason: 'comment without a configured command prefix or supported command' };
  if (!authorizeRepositoryActor(association, login, options.operatorAllowlist)) {
    return { blockedReason: `actor ${login} lacks write access (${association})` };
  }
  const guidance = validateCommentGuidance(command.guidance);
  if (!guidance.ok) return { blockedReason: 'comment guidance breaks the intake bounds', detail: guidance.detail };
  const issue = payloadRecord === null ? null : payloadRecord['issue'];
  const pullRequest = readObject(issue, 'pull_request');
  const head = readObject(pullRequest, 'head');
  const rawId = containerRaw !== null && typeof containerRaw === 'object' && !Array.isArray(containerRaw)
    ? (containerRaw as Record<string, unknown>)['id'] : undefined;
  const commentId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : 0;
  return {
    command: command.command,
    guidance: command.guidance,
    login,
    authorAssociation: association,
    commandId: commentId,
    headSha: readString(head, 'sha') ?? readString(pullRequest, 'sha') ?? `pr-${issue === null ? 'unknown' : String(readNumber(issue, 'number') ?? 'unknown')}`,
  };
}

function readObject(value: unknown, field: string): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const child = (value as Record<string, unknown>)[field];
  return child !== null && typeof child === 'object' && !Array.isArray(child) ? child as Record<string, unknown> : null;
}

function readNumber(value: unknown, field: string): number | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const number = (value as Record<string, unknown>)[field];
  return typeof number === 'number' && Number.isSafeInteger(number) ? number : null;
}

function shouldRotateModelCandidate(outcome: ActionDelegateOutcome): boolean {
  if (outcome.ok) return false;
  if (/reconcile_required|PUBLICATION_|GATE_/i.test(outcome.detail)) return false;
  if (outcome.retryableProviderFailure !== undefined) return outcome.retryableProviderFailure;
  return isQuotaOrBalanceExhaustedMessage(outcome.detail)
    || /PROVIDER_RESPONSE_INVALID|PROVIDER_TIMEOUT|MODEL_UNAVAILABLE|rate_limit|http_402|http_429/i.test(outcome.detail);
}

async function invokeDelegateForCandidate(
  candidate: ResolvedModelCandidate,
  taskpack: WrittenCompiledTaskpack,
  delegate: NonNullable<ActionEntrypointInput['delegate']>,
): Promise<ActionDelegateOutcome> {
  if (!candidate.usesActiveTokenEnv || candidate.token === undefined) {
    return delegate(taskpack);
  }
  const previous = process.env[LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV];
  process.env[LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV] = candidate.token;
  try {
    return await delegate(taskpack);
  } finally {
    if (previous === undefined) {
      delete process.env[LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV];
    } else {
      process.env[LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV] = previous;
    }
  }
}

function serializeSuiteMatrixJson(
  matrix: { readonly include: readonly SuiteMatrixCell[] },
  scrubber: SecretScrubber,
): string {
  const include = matrix.include.map(cell => {
    let normalizedMatrix: SuiteMatrixCell['matrix'];
    if (cell.matrix !== undefined) {
      if (Array.isArray(cell.matrix)) {
        normalizedMatrix = cell.matrix.map(entry => ({
          id: entry.id,
          platform: entry.platform,
          variant: entry.variant,
        }));
      } else {
        const sorted: Record<string, string | number | boolean> = {};
        for (const key of Object.keys(cell.matrix).sort()) {
          const val = (cell.matrix as Readonly<Record<string, string | number | boolean>>)[key];
          if (val !== undefined) sorted[key] = val;
        }
        normalizedMatrix = sorted;
      }
    }
    return {
      domainId: cell.domainId,
      taskpackPath: cell.taskpackPath,
      taskpackName: cell.taskpackName,
      manifestSha256: cell.manifestSha256,
      controlRoot: cell.controlRoot,
      baseRevision: cell.baseRevision,
      ...(cell.headSha !== undefined ? { headSha: cell.headSha } : {}),
      ...(cell.stage !== undefined ? { stage: cell.stage } : {}),
      ...(normalizedMatrix !== undefined ? { matrix: normalizedMatrix } : {}),
      protectedPaths: [...cell.protectedPaths],
    };
  });
  return scrubber.scrub(JSON.stringify({ include })).replace(/[\r\n]/g, ' ');
}

const FORBIDDEN_HANDOFF_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED_HANDOFF_MATRIX_KEYS: ReadonlySet<string> = new Set([
  'handoffId',
  'domainId',
  'taskpackPath',
  'workflow',
  'ref',
  'mergeCommitSha',
  'chainId',
]);

function validateHandoffMatrixInputKey(key: string, label: string): void {
  if (FORBIDDEN_HANDOFF_KEYS.has(key) || !HANDOFF_INPUT_NAME_PATTERN.test(key)) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `invalid ${label} key "${key}": must match ${HANDOFF_INPUT_NAME_PATTERN.source}`,
    );
  }
}

function validateHandoffMatrixInputValue(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || value.length > MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS
    || value.includes('\0')
  ) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `${label} value must be a NUL-free string of at most ${MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS} characters`,
    );
  }
  return value;
}

/**
 * Deterministically build the GitHub Actions `handoff-matrix` (`{ include: [...] }`) payload from
 * resolved `mode: 'matrix-output'` Suite handoff plans without colliding with suite resolution's `matrix`.
 */
export function buildSuiteHandoffMatrix(
  handoffs: readonly SuiteHandoffPlan[] | undefined,
): SuiteHandoffMatrix {
  const include: SuiteHandoffMatrixEntry[] = [];
  for (const plan of handoffs ?? []) {
    if (plan.mode !== 'matrix-output') continue;
    if (
      typeof plan.chainInputName !== 'string'
      || FORBIDDEN_HANDOFF_KEYS.has(plan.chainInputName)
      || !HANDOFF_INPUT_NAME_PATTERN.test(plan.chainInputName)
    ) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `handoff "${plan.handoffId}" has invalid chainInputName "${String(plan.chainInputName)}"`,
      );
    }
    if (RESERVED_HANDOFF_MATRIX_KEYS.has(plan.chainInputName)) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `handoff "${plan.handoffId}" chainInputName "${plan.chainInputName}" collides with reserved matrix metadata key`,
      );
    }
    const validatedChainId = plan.chainId !== undefined
      ? validateHandoffMatrixInputValue(plan.chainId, `handoff "${plan.handoffId}" chainId`)
      : undefined;

    const validatedStaticEntries: Array<readonly [string, string]> = [];
    if (plan.staticInputs !== undefined) {
      if (!isPlainRecord(plan.staticInputs)) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `handoff "${plan.handoffId}" staticInputs must be a plain object`,
        );
      }
      for (const key of Object.keys(plan.staticInputs).sort()) {
        validateHandoffMatrixInputKey(key, `handoff "${plan.handoffId}" staticInputs`);
        if (RESERVED_HANDOFF_MATRIX_KEYS.has(key)) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `handoff "${plan.handoffId}" staticInputs key "${key}" collides with reserved matrix metadata key`,
          );
        }
        if (key === plan.chainInputName) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `handoff "${plan.handoffId}" staticInputs key "${key}" must not override chainInputName`,
          );
        }
        const val = validateHandoffMatrixInputValue(
          plan.staticInputs[key],
          `handoff "${plan.handoffId}" staticInputs.${key}`,
        );
        validatedStaticEntries.push([key, val]);
      }
    }

    const makeRow = (slice?: Readonly<Record<string, string>>): SuiteHandoffMatrixEntry => {
      const row: Record<string, string> = {};
      for (const [key, val] of validatedStaticEntries) {
        row[key] = val;
      }
      if (slice !== undefined) {
        if (!isPlainRecord(slice)) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `handoff "${plan.handoffId}" slice must be a plain object`,
          );
        }
        for (const key of Object.keys(slice).sort()) {
          validateHandoffMatrixInputKey(key, `handoff "${plan.handoffId}" slice`);
          if (RESERVED_HANDOFF_MATRIX_KEYS.has(key)) {
            throw new GitHubAppError(
              'ACTION_INPUT_INVALID',
              `handoff "${plan.handoffId}" slice key "${key}" collides with reserved matrix metadata key`,
            );
          }
          if (key === plan.chainInputName) {
            throw new GitHubAppError(
              'ACTION_INPUT_INVALID',
              `handoff "${plan.handoffId}" slice key "${key}" must not override chainInputName`,
            );
          }
          row[key] = validateHandoffMatrixInputValue(
            slice[key],
            `handoff "${plan.handoffId}" slice.${key}`,
          );
        }
      }
      row['handoffId'] = plan.handoffId;
      row['domainId'] = plan.domainId;
      row['taskpackPath'] = plan.taskpackPath;
      if (plan.workflow !== undefined) row['workflow'] = plan.workflow;
      if (plan.ref !== undefined) row['ref'] = plan.ref;
      if (plan.mergeCommitSha !== undefined) row['mergeCommitSha'] = plan.mergeCommitSha;
      if (validatedChainId !== undefined) {
        row['chainId'] = validatedChainId;
        row[plan.chainInputName] = validatedChainId;
      }
      const sortedKeys = Object.keys(row).sort();
      if (sortedKeys.length > MAX_WORKFLOW_DISPATCH_INPUT_KEYS) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `handoff "${plan.handoffId}" matrix row has ${sortedKeys.length} keys, exceeding maximum of ${MAX_WORKFLOW_DISPATCH_INPUT_KEYS}`,
        );
      }
      const sortedRow: Record<string, string> = {};
      for (const key of sortedKeys) {
        sortedRow[key] = row[key]!;
      }
      return Object.freeze(sortedRow);
    };
    if (plan.slices === undefined) {
      include.push(makeRow());
    } else {
      for (const slice of plan.slices) {
        include.push(makeRow(slice));
      }
    }
  }
  return Object.freeze({ include: Object.freeze(include) });
}

function serializeSuiteHandoffMatrixJson(
  handoffMatrix: SuiteHandoffMatrix,
  scrubber: SecretScrubber,
): string {
  return scrubber.scrub(JSON.stringify({ include: handoffMatrix.include })).replace(/[\r\n]/g, ' ');
}

async function writeGithubOutputEntry(
  githubOutputPath: string | undefined,
  key: 'matrix' | 'handoff-matrix',
  serialized: string,
): Promise<void> {
  if (githubOutputPath === undefined || githubOutputPath.trim().length === 0) return;
  const resolved = resolve(githubOutputPath);
  const parent = dirname(resolved);
  await mkdir(parent, { recursive: true });
  const parentStats = await lstat(parent);
  if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', `output parent "${parent}" must be a non-symlink directory`);
  }
  const realParentBefore = await realpath(parent);
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const payload = `${key}<<LOOPWRIGHT_EOF\n${serialized}\nLOOPWRIGHT_EOF\n`;
  const handle = await open(
    resolved,
    fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | noFollow,
    0o600,
  );
  try {
    const stats = await handle.stat();
    const postParentStats = await lstat(parent);
    const postRealParent = await realpath(parent);
    const postLeafStats = await lstat(resolved);
    if (
      !stats.isFile()
      || stats.nlink !== 1
      || postParentStats.isSymbolicLink()
      || postParentStats.dev !== parentStats.dev
      || postParentStats.ino !== parentStats.ino
      || postRealParent !== realParentBefore
      || postLeafStats.isSymbolicLink()
      || postLeafStats.dev !== stats.dev
      || postLeafStats.ino !== stats.ino
    ) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `output sink "${resolved}" must be a non-symlink regular file under a stable directory`);
    }
    await handle.writeFile(payload, 'utf8');
  } finally {
    await handle.close();
  }
}

async function writeSuiteMatrixGithubOutput(
  githubOutputPath: string | undefined,
  matrix: { readonly include: readonly SuiteMatrixCell[] },
  scrubber: SecretScrubber,
): Promise<void> {
  await writeGithubOutputEntry(githubOutputPath, 'matrix', serializeSuiteMatrixJson(matrix, scrubber));
}

async function writeSuiteHandoffMatrixGithubOutput(
  githubOutputPath: string | undefined,
  handoffMatrix: SuiteHandoffMatrix,
  scrubber: SecretScrubber,
): Promise<void> {
  await writeGithubOutputEntry(
    githubOutputPath,
    'handoff-matrix',
    serializeSuiteHandoffMatrixJson(handoffMatrix, scrubber),
  );
}

/**
 * Run the complete offline-testable Action flow: qualify the host, refuse interactive MCP authentication,
 * load the target manifest (or multi-domain `TaskpackSuite`) under `policyProfile: 'github'`, validate
 * `spec.triggers` strictly before preflight or upstream discovery, run isolated 3-way baseline alignment
 * strictly before probing model candidates, compile, write trusted artifacts outside the checkout, scrub
 * them, and optionally delegate execution with fresh-session fallback across remaining healthy model candidates.
 */
export async function runGitHubActionEntrypoint(
  input: TurnkeyActionEntrypointInput & {
    readonly suitePath?: undefined;
    readonly resolveSuiteOnly?: false | undefined;
  },
): Promise<ActionEntrypointResult>;
export async function runGitHubActionEntrypoint(
  input: TurnkeyActionEntrypointInput,
): Promise<TurnkeyActionEntrypointResult>;
export async function runGitHubActionEntrypoint(
  input: TurnkeyActionEntrypointInput,
): Promise<TurnkeyActionEntrypointResult> {
  const entrypointStartedMs = performance.now();
  const runtimeEnv = input.env ?? process.env;
  const turnkeyScrubber = new SecretScrubber();
  const emitProgress = input.progressSink !== undefined
    ? (line: string) => { input.progressSink!(turnkeyScrubber.scrub(line)); }
    : undefined;

  let explicitLimitsOverride: TaskpackLimitsDeclaration;
  let envLimitsFallback: TaskpackLimitsDeclaration;
  let explicitGitAuthorName: string | undefined;
  let explicitGitAuthorEmail: string | undefined;
  try {
    envLimitsFallback = parseLoopwrightEnvLimits(runtimeEnv);
    const actionInputLimits = parseActionInputLimits(runtimeEnv);
    explicitLimitsOverride = mergeTaskpackLimits(actionInputLimits, input.limits);
    explicitGitAuthorName = parseOptionalGitIdentityInput(
      input.gitAuthorName,
      runtimeEnv['INPUT_GIT-AUTHOR-NAME'],
      validateGitAuthorName,
    );
    explicitGitAuthorEmail = parseOptionalGitIdentityInput(
      input.gitAuthorEmail,
      runtimeEnv['INPUT_GIT-AUTHOR-EMAIL'],
      validateGitAuthorEmail,
    );
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return blocked(error.code, turnkeyScrubber.scrub(error.message));
    }
    throw error;
  }

  const storageProfile = input.storageProfile ?? 'actions-basic';
  const startSample = input.previousClockSample ?? systemSample();
  const preManifestWallSeconds = explicitLimitsOverride.wallTimeSeconds ?? envLimitsFallback.wallTimeSeconds;
  const basisWallTimeMs = preManifestWallSeconds !== undefined
    ? preManifestWallSeconds * 1000
    : (input.budgets?.wallTimeMs ?? DEFAULT_HOST_BUDGETS.wallTimeMs);
  const basis = input.clockBasis ?? {
    clockEpoch: input.runId,
    created: { ...startSample },
    taskDeadlineMonotonicMs: (BigInt(startSample.monotonicMs) + BigInt(basisWallTimeMs)).toString(),
  };
  await mkdir(input.runRoot, { recursive: true, mode: 0o700 }).catch(() => undefined);
  await chmod(input.runRoot, 0o700).catch(() => undefined);
  const qualification = await qualifyDeploymentHostProfile({
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    filesystemType: input.filesystemType ?? 'local-posix',
    storageProfile,
    clockBasis: basis,
    previousClockSample: startSample,
    currentClockSample: input.currentClockSample ?? systemSample(),
    hasVerifiedCheckpointLedger: true,
    autoResumeOnHostLossRequested: false,
    probeDirectory: input.probeDirectory ?? input.runRoot,
  });
  if (!qualification.ok) {
    return qualification.recommendedRunStatus === undefined
      ? { kind: 'refused', code: qualification.code, reason: qualification.reason }
      : { kind: 'refused', code: qualification.code, reason: qualification.reason, recommendedRunStatus: qualification.recommendedRunStatus };
  }
  const mcp = validateMcpAuthConfiguration({ servers: input.mcpServers ?? [], transportChallenge: input.mcpTransportChallenge ?? null });
  if (!mcp.ok) return { kind: 'refused', code: mcp.code, reason: mcp.reason };
  if (input.provider !== undefined && isOAuthOnlyPiProvider(input.provider)) {
    return {
      kind: 'refused',
      code: 'PROVIDER_OAUTH_UNSUPPORTED',
      reason: `Pi provider "${input.provider}" uses OAuth or CLI login, which Loopwright refuses; configure a token-authenticated Pi provider`,
    };
  }

  let parsedAllowedHostMounts: readonly string[];
  try {
    parsedAllowedHostMounts = parseAllowedHostMounts(
      input.hostPolicy?.allowedHostMounts
        ?? input.allowHostMounts
        ?? runtimeEnv['INPUT_ALLOW-HOST-MOUNTS'],
      'allow-host-mounts',
    );
  } catch (error) {
    return blocked('ACTION_INPUT_INVALID', error instanceof Error ? error.message : String(error));
  }
  const hostPolicy: ExecutionHostPolicy = Object.freeze({
    policyProfile: 'github',
    allowPrivileged: input.hostPolicy?.allowPrivileged
      ?? input.allowPrivilegedExecution
      ?? (runtimeEnv['INPUT_ALLOW-PRIVILEGED-EXECUTION'] === 'true'),
    allowWorkflowWrites: input.hostPolicy?.allowWorkflowWrites
      ?? input.allowWorkflowWrites
      ?? (runtimeEnv['INPUT_ALLOW-WORKFLOW-WRITES'] === 'true'),
    allowUnisolatedWeb: input.hostPolicy?.allowUnisolatedWeb
      ?? input.allowUnisolatedWeb
      ?? (runtimeEnv['INPUT_ALLOW-UNISOLATED-WEB'] === 'true'),
    allowedHostMounts: parsedAllowedHostMounts,
  });

  const effectiveSuitePath = (input.suitePath ?? runtimeEnv['INPUT_SUITE-PATH'])?.trim() || undefined;
  const effectiveDomain = (input.domain ?? runtimeEnv['INPUT_DOMAIN'])?.trim() || undefined;
  const rawResolveSuiteOnlyEnv = runtimeEnv['INPUT_RESOLVE-SUITE-ONLY']?.trim();
  let resolveSuiteOnly = false;
  if (input.resolveSuiteOnly !== undefined) {
    resolveSuiteOnly = input.resolveSuiteOnly;
  } else if (rawResolveSuiteOnlyEnv !== undefined && rawResolveSuiteOnlyEnv.length > 0) {
    if (rawResolveSuiteOnlyEnv === 'true') {
      resolveSuiteOnly = true;
    } else if (rawResolveSuiteOnlyEnv === 'false') {
      resolveSuiteOnly = false;
    } else {
      return blocked('ACTION_INPUT_INVALID', `resolve-suite-only must be "true" or "false" (received "${rawResolveSuiteOnlyEnv}")`);
    }
  }
  if (effectiveDomain !== undefined && effectiveSuitePath === undefined) {
    return blocked('ACTION_INPUT_INVALID', 'domain input requires suite-path');
  }
  if (resolveSuiteOnly && effectiveSuitePath === undefined) {
    return blocked('ACTION_INPUT_INVALID', 'resolve-suite-only requires suite-path');
  }

  const rawApiBaseUrl = input.githubApiBaseUrl?.trim() || runtimeEnv['GITHUB_API_URL']?.trim() || undefined;
  let effectiveApiBaseUrl: string | undefined;
  if (rawApiBaseUrl !== undefined) {
    try {
      effectiveApiBaseUrl = validateGitHubApiBaseUrl(rawApiBaseUrl, 'ACTION_INPUT_INVALID', '/githubApiBaseUrl');
    } catch (error) {
      if (error instanceof GitHubAppError) {
        return blocked(error.code, turnkeyScrubber.scrub(error.message));
      }
      throw error;
    }
  }
  const effectiveGithubOutputPath = input.githubOutputPath ?? runtimeEnv['GITHUB_OUTPUT'];
  const decisionApiKeyEnvs = Object.values(DECISION_PROVIDER_API_KEY_ENV).flat();

  let effectiveTaskpackPath = input.taskpackPath;
  const rawInputBaseRevision = input.baseRevision.trim()
    || runtimeEnv['INPUT_BASE-REVISION']?.trim()
    || runtimeEnv['GITHUB_SHA']?.trim()
    || 'HEAD';
  let effectiveBaseRevision = rawInputBaseRevision;
  const explicitSourceRevision = (input.sourceRevision ?? runtimeEnv['INPUT_SOURCE-REVISION'])?.trim() || undefined;
  let effectiveEventPayload: unknown = input.eventPayload;
  let effectiveTargetMatrix: readonly TargetMatrixCell[] | null | undefined = input.targetMatrix;
  let suiteExtraProtectedPaths: readonly string[] | undefined;
  let loadedSuite: LoadedTaskpackSuite | undefined;
  let suiteResolution: SuiteResolutionResult | undefined;
  let verifiedSuiteCommentMeta: VerifiedSuitePullRequestOwnership | undefined;
  let resolvedPullRequestMergeSha: string | undefined;
  let resolvedWorkflowRunHeadSha: string | undefined;

  if (effectiveSuitePath !== undefined) {
    try {
      loadedSuite = await loadTaskpackSuite({
        repositoryRoot: input.repositoryRoot,
        suitePath: effectiveSuitePath,
        policyProfile: 'github',
        hostPolicy,
        allowLoopbackHttp: input.allowManifestCustomBaseUrl === true,
      });
    } catch (error) {
      if (error instanceof GitHubAppError) {
        if (
          error.code === 'PROVIDER_OAUTH_UNSUPPORTED'
          || error.code === 'MCP_OAUTH_UNSUPPORTED'
          || error.code === 'TASKPACK_HOST_BINDING_INVALID'
          || (error.code === 'TASKPACK_SCOPE_VIOLATION' && error.path?.startsWith('/spec/execution') === true)
        ) {
          return { kind: 'refused', code: error.code, reason: error.message };
        }
        return blocked(error.code, turnkeyScrubber.scrub(error.message));
      }
      throw error;
    }

    for (const secretEnvKey of [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'INPUT_GITHUB-TOKEN',
      'INPUT_GITHUB-APP-PRIVATE-KEY',
      input.providerTokenEnv,
      input.credentialEnvMap?.provider,
      input.credentialEnvMap?.gate ?? 'LOOPWRIGHT_GATE_SIGNING_SECRET',
      input.credentialEnvMap?.publication ?? 'LOOPWRIGHT_PUBLICATION_SIGNING_SECRET',
      input.credentialEnvMap?.publicationAuth ?? 'LOOPWRIGHT_PUBLICATION_AUTH_TOKEN',
      input.credentialEnvMap?.localCommandGate ?? DEFAULT_LOCAL_COMMAND_GATE_ENV,
      ...Object.values(STANDARD_PI_PROVIDER_ENV),
      ...decisionApiKeyEnvs,
      ...loadedSuite.domains.flatMap(dom => [
        ...collectManifestSecretEnvNames(dom.manifest),
        ...collectMcpReferencedEnvNames(dom.manifest.spec.mcp?.servers),
        ...collectWebReferencedEnvNames(dom.manifest.spec.web),
      ]),
    ]) {
      if (typeof secretEnvKey === 'string' && secretEnvKey.length > 0) {
        const val = runtimeEnv[secretEnvKey];
        if (typeof val === 'string' && val.trim().length > 0) {
          turnkeyScrubber.register(val.trim());
        }
      }
    }
    if (typeof input.decisionApiKey === 'string' && input.decisionApiKey.trim().length > 0) {
      turnkeyScrubber.register(input.decisionApiKey.trim());
    }
    if (typeof input.githubToken === 'string' && input.githubToken.trim().length > 0) {
      turnkeyScrubber.register(input.githubToken.trim());
    }
    if (typeof input.githubAppPrivateKey === 'string' && input.githubAppPrivateKey.trim().length > 0) {
      turnkeyScrubber.register(input.githubAppPrivateKey.trim());
    }

    const writeEmptySuiteOutputs = async (): Promise<void> => {
      await writeSuiteMatrixGithubOutput(
        effectiveGithubOutputPath,
        { include: Object.freeze([]) },
        turnkeyScrubber,
      );
      await writeSuiteHandoffMatrixGithubOutput(
        effectiveGithubOutputPath,
        Object.freeze({ include: Object.freeze([]) }),
        turnkeyScrubber,
      );
    };

    let suitePrValidation: PullRequestMergedValidationResult | undefined;
    let shouldVerifySuiteHead = true;
    if (input.eventName === 'pull_request') {
      suitePrValidation = validatePullRequestMergedPayload(input.eventPayload, input.repositoryFullName);
      if (suitePrValidation.ok) {
        resolvedPullRequestMergeSha = suitePrValidation.mergeCommitSha;
        effectiveBaseRevision = suitePrValidation.mergeCommitSha;
      } else {
        shouldVerifySuiteHead = false;
      }
    } else if (input.eventName === 'push') {
      const tagCheck = validateTagPushPayload(input.eventPayload);
      if (!tagCheck.ok) {
        shouldVerifySuiteHead = false;
      }
    } else if (input.eventName === 'workflow_run') {
      const wrCheck = validateWorkflowRunCompletedPayload(input.eventPayload, input.repositoryFullName);
      if (wrCheck.ok) {
        resolvedWorkflowRunHeadSha = wrCheck.headSha;
      } else {
        shouldVerifySuiteHead = false;
      }
    }

    if (shouldVerifySuiteHead) {
      const suiteHeadCheck = await verifyTriggerEventHeadConsistency({
        repositoryRoot: input.repositoryRoot,
        eventName: input.eventName,
        baseRevision: effectiveBaseRevision,
        explicitSourceRevision,
        pullRequestMergeSha: resolvedPullRequestMergeSha,
        workflowRunHeadSha: resolvedWorkflowRunHeadSha,
        scrubber: turnkeyScrubber,
      });
      if (!suiteHeadCheck.ok) {
        try {
          await writeEmptySuiteOutputs();
        } catch (outErr) {
          if (outErr instanceof GitHubAppError) {
            return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
          }
          throw outErr;
        }
        return blocked(suiteHeadCheck.reason, suiteHeadCheck.detail);
      }
      if (suiteHeadCheck.resolvedBaseRevision !== undefined) {
        effectiveBaseRevision = suiteHeadCheck.resolvedBaseRevision;
      }
    }

    let suiteGithubToken: string | undefined;
    try {
      suiteGithubToken = await resolveGitHubToken({
        apiBaseUrl: effectiveApiBaseUrl,
        repositoryFullName: input.repositoryFullName,
        githubToken: input.githubToken,
        appId: input.githubAppId,
        appPrivateKey: input.githubAppPrivateKey,
        appInstallationId: input.githubAppInstallationId,
        fetchImpl: input.probeFetch,
        scrubber: turnkeyScrubber,
        env: runtimeEnv,
      });
    } catch (error) {
      if (error instanceof GitHubAppError) {
        return blocked(error.code, turnkeyScrubber.scrub(error.message));
      }
      throw error;
    }

    if (input.eventName === 'issue_comment' || input.eventName === 'pull_request_review') {
      const prLookup = await verifySuiteCommentPullRequest({
        suite: loadedSuite,
        eventName: input.eventName,
        eventPayload: input.eventPayload,
        repositoryFullName: input.repositoryFullName,
        apiBaseUrl: effectiveApiBaseUrl,
        explicitDomain: effectiveDomain,
        resolveToken: () => suiteGithubToken,
        commentPrefixes: input.commentPrefixes,
        operatorAllowlist: input.operatorAllowlist,
        fetchImpl: input.probeFetch,
        scrubber: turnkeyScrubber,
      });
      if (prLookup.kind === 'verified') {
        verifiedSuiteCommentMeta = prLookup.value;
      } else if (prLookup.kind !== 'ignored') {
        try {
          await writeEmptySuiteOutputs();
        } catch (outErr) {
          if (outErr instanceof GitHubAppError) {
            return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
          }
          throw outErr;
        }
        const blockedReason = (prLookup.kind === 'lookup_failed' || prLookup.kind === 'metadata_unavailable')
          ? prLookup.reason
          : prLookup.code;
        return blocked(blockedReason, turnkeyScrubber.scrub(prLookup.detail));
      }
    }

    let suitePrChangedFiles: readonly string[] | undefined;
    let suitePrChangedFilesCount: number | undefined;
    if (input.eventName === 'pull_request' && suitePrValidation?.ok === true) {
      if (input.changedFiles !== undefined) {
        if (input.changedFiles.length > MAX_PULL_REQUEST_CHANGED_FILES) {
          try {
            await writeEmptySuiteOutputs();
          } catch (outErr) {
            if (outErr instanceof GitHubAppError) {
              return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
            }
            throw outErr;
          }
          return blocked(
            'ACTION_INPUT_INVALID',
            `pull_request changed files exceed fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
          );
        }
        suitePrChangedFiles = input.changedFiles;
        suitePrChangedFilesCount = Math.max(
          input.changedFiles.length,
          suitePrValidation.changedFilesCount ?? 0,
        );
      } else if (suitePrValidation.prNumber !== null) {
        const anyDomainNeedsFiles = loadedSuite.domains.some(dom => (
          dom.enabled && (
            (dom.manifest.spec.triggers.events ?? []).some(
              m => m.on === 'pull_request.merged' && m.where?.paths !== undefined,
            )
            || dom.manifest.spec.outputs?.slices !== undefined
          )
        ));
        if (
          anyDomainNeedsFiles
          || effectiveApiBaseUrl !== undefined
          || suiteGithubToken !== undefined
          || input.probeFetch !== undefined
        ) {
          const filesRes = await fetchPullRequestChangedFiles({
            repositoryFullName: input.repositoryFullName,
            prNumber: suitePrValidation.prNumber,
            apiBaseUrl: effectiveApiBaseUrl,
            githubToken: suiteGithubToken,
            expectedChangedFilesCount: suitePrValidation.changedFilesCount,
            fetchImpl: input.probeFetch,
            scrubber: turnkeyScrubber,
          });
          if (!filesRes.ok) {
            try {
              await writeEmptySuiteOutputs();
            } catch (outErr) {
              if (outErr instanceof GitHubAppError) {
                return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
              }
              throw outErr;
            }
            return blocked('ACTION_INPUT_INVALID', filesRes.detail);
          }
          suitePrChangedFiles = filesRes.files;
          suitePrChangedFilesCount = filesRes.totalCount;
        }
      }
    }

    const allowOfflineStagePrCheck = input.dryRun === true
      && !resolveSuiteOnly
      && effectiveApiBaseUrl === undefined
      && input.probeFetch === undefined
      && suiteGithubToken === undefined;

    const resolvedSuiteBaseRevision = verifiedSuiteCommentMeta?.prBaseSha ?? effectiveBaseRevision;
    let remoteSuiteBaseRevision = false;
    if (
      resolvedPullRequestMergeSha !== undefined
      && resolvedSuiteBaseRevision === resolvedPullRequestMergeSha
      && existsSync(join(input.repositoryRoot, '.git'))
    ) {
      try {
        await resolveGitCommitSha(input.repositoryRoot, resolvedPullRequestMergeSha);
      } catch {
        remoteSuiteBaseRevision = true;
      }
    }
    suiteResolution = await resolveTaskpackSuite({
      repositoryRoot: input.repositoryRoot,
      loadedSuite,
      suitePath: effectiveSuitePath,
      policyProfile: 'github',
      hostPolicy,
      allowLoopbackHttp: input.allowManifestCustomBaseUrl === true,
      baseRevision: resolvedSuiteBaseRevision,
      ...(remoteSuiteBaseRevision ? { remoteBaseRevision: true } : {}),
      eventName: input.eventName,
      eventPayload: input.eventPayload,
      ...(suitePrChangedFiles !== undefined ? { changedFiles: suitePrChangedFiles } : {}),
      ...(suitePrChangedFilesCount !== undefined ? { changedFilesCount: suitePrChangedFilesCount } : {}),
      ...(input.eventName === 'pull_request' ? { evaluateHandoffSlices: true } : {}),
      schedule: input.schedule,
      domain: effectiveDomain,
      ...(input.commentPrefixes !== undefined ? { commentPrefixes: input.commentPrefixes } : {}),
      ...(verifiedSuiteCommentMeta !== undefined
        ? {
          prHeadRef: verifiedSuiteCommentMeta.prHeadRef,
          prBaseRef: verifiedSuiteCommentMeta.prBaseRef,
          prHeadSha: verifiedSuiteCommentMeta.prHeadSha,
          prHeadRepoFullName: input.repositoryFullName,
          prHeadRepoFork: false,
        }
        : {}),
      operatorAllowlist: input.operatorAllowlist,
      repositoryFullName: input.repositoryFullName,
      apiBaseUrl: effectiveApiBaseUrl,
      githubToken: suiteGithubToken,
      fetchImpl: input.probeFetch,
      scrubber: turnkeyScrubber,
      env: runtimeEnv,
      discoverUpstreamUpdates: !allowOfflineStagePrCheck,
      allowOfflineStagePrCheck,
    });

    const scrubPublicSuiteResolution = (res: SuiteResolutionResult): SuiteResolutionResult => {
      if (res.comment === undefined && res.detail === undefined) return res;
      return Object.freeze({
        ...res,
        ...(res.detail !== undefined ? { detail: turnkeyScrubber.scrub(res.detail) } : {}),
        ...(res.comment !== undefined
          ? {
            comment: Object.freeze({
              ...res.comment,
              guidance: turnkeyScrubber.scrub(res.comment.guidance),
            }),
          }
          : {}),
      });
    };

    if (
      input.commentPrefixes !== undefined
      && suiteResolution.comment !== undefined
      && !input.commentPrefixes.includes(suiteResolution.comment.prefix)
    ) {
      const emptyMatrix = Object.freeze({ include: Object.freeze<readonly SuiteMatrixCell[]>([]) });
      try {
        await writeEmptySuiteOutputs();
      } catch (outErr) {
        if (outErr instanceof GitHubAppError) {
          return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
        }
        throw outErr;
      }
      const ignoredSuite: SuiteResolutionResult = scrubPublicSuiteResolution(Object.freeze({
        ...suiteResolution,
        disposition: 'ignored',
        reason: 'comment_prefix_not_configured_for_domain',
        cells: Object.freeze([]),
        eligibleCells: Object.freeze([]),
        matrix: emptyMatrix,
      }));
      return {
        kind: 'ignored',
        disposition: 'ignored',
        reason: ignoredSuite.reason,
        suite: ignoredSuite,
        matrix: emptyMatrix,
      };
    }

    const matrixHandoffPlans = (suiteResolution.handoffs ?? []).filter(h => h.mode === 'matrix-output');
    const dispatchHandoffPlans = (suiteResolution.handoffs ?? []).filter(h => h.mode === 'workflow-dispatch');
    let handoffMatrix: SuiteHandoffMatrix | undefined;
    if (input.eventName === 'pull_request' || matrixHandoffPlans.length > 0) {
      try {
        handoffMatrix = buildSuiteHandoffMatrix(suiteResolution.handoffs);
      } catch (matrixErr) {
        if (matrixErr instanceof GitHubAppError) {
          try {
            await writeEmptySuiteOutputs();
          } catch (outErr) {
            if (outErr instanceof GitHubAppError) {
              return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
            }
            throw outErr;
          }
          return blocked(matrixErr.code, turnkeyScrubber.scrub(matrixErr.message));
        }
        throw matrixErr;
      }
    }

    try {
      await writeSuiteMatrixGithubOutput(
        effectiveGithubOutputPath,
        suiteResolution.matrix,
        turnkeyScrubber,
      );
      if (handoffMatrix !== undefined) {
        await writeSuiteHandoffMatrixGithubOutput(
          effectiveGithubOutputPath,
          handoffMatrix,
          turnkeyScrubber,
        );
      }
    } catch (outErr) {
      if (outErr instanceof GitHubAppError) {
        return blocked(outErr.code, turnkeyScrubber.scrub(outErr.message));
      }
      throw outErr;
    }

    if (suiteResolution.disposition === 'blocked') {
      return blocked(
        suiteResolution.code ?? suiteResolution.reason,
        suiteResolution.detail !== undefined
          ? turnkeyScrubber.scrub(suiteResolution.detail)
          : turnkeyScrubber.scrub(suiteResolution.reason),
      );
    }

    let handoffReceipts: readonly WorkflowDispatchHandoffReceipt[] | undefined;
    if (dispatchHandoffPlans.length > 0 && input.dryRun !== true && effectiveDomain === undefined) {
      const effectiveAppIdRaw = input.githubAppId ?? runtimeEnv['INPUT_GITHUB-APP-ID']?.trim();
      const effectiveAppKey = (input.githubAppPrivateKey ?? runtimeEnv['INPUT_GITHUB-APP-PRIVATE-KEY'])?.trim();
      const hasAppCreds = effectiveAppIdRaw !== undefined
        && String(effectiveAppIdRaw).trim().length > 0
        && effectiveAppKey !== undefined
        && effectiveAppKey.length > 0;
      let dispatchAuth: WorkflowDispatchAuth | undefined;
      if (hasAppCreds) {
        const discoveredBroker = await discoverGitHubAppBrokerContext({
          input,
          runtimeEnv,
          taskpackName: loadedSuite.manifest.metadata.name,
          effectiveApiBaseUrl,
          effectiveInstallationId: input.installationId ?? 0,
          effectiveRepositoryId: input.repositoryId ?? 0,
          resolveAppSlug: false,
          scrubber: turnkeyScrubber,
        });
        if (!discoveredBroker.ok) {
          return blocked(discoveredBroker.code, turnkeyScrubber.scrub(discoveredBroker.detail));
        }
        dispatchAuth = {
          kind: 'broker',
          broker: discoveredBroker.broker,
          tenant: discoveredBroker.tenant,
        };
      }
      if (!hasAppCreds && suiteGithubToken !== undefined && suiteGithubToken.trim().length > 0) {
        dispatchAuth = { kind: 'token', token: suiteGithubToken.trim() };
      }
      if (dispatchAuth === undefined) {
        return blocked(
          'ACTION_INPUT_INVALID',
          'workflow-dispatch handoff requires GitHub App credentials or github-token',
        );
      }
      const payloadRepoObj = readObject(isPlainRecord(input.eventPayload) ? input.eventPayload : undefined, 'repository');
      const payloadDefaultBranchRaw = payloadRepoObj?.['default_branch'];
      const payloadDefaultBranch = typeof payloadDefaultBranchRaw === 'string' && payloadDefaultBranchRaw.trim().length > 0
        ? payloadDefaultBranchRaw.trim()
        : undefined;
      const defaultHandoffRef = (suitePrValidation?.ok === true && suitePrValidation.baseRef !== null)
        ? suitePrValidation.baseRef
        : (payloadDefaultBranch ?? 'main');
      try {
        const dedupedOrToDispatch = await deduplicateWorkflowDispatchHandoffs({
          repository: input.repositoryFullName,
          handoffs: dispatchHandoffPlans,
          prNumber: suitePrValidation?.ok === true ? suitePrValidation.prNumber : null,
          mergeCommitSha: resolvedPullRequestMergeSha ?? null,
          defaultRef: defaultHandoffRef,
          auth: dispatchAuth,
          apiBaseUrl: effectiveApiBaseUrl,
          fetchImpl: input.probeFetch,
          scrubber: turnkeyScrubber,
          runtimeEnv,
        });
        const liveReceipts = dedupedOrToDispatch.plansToDispatch.length > 0
          ? await dispatchSuiteHandoffs({
            repository: input.repositoryFullName,
            handoffs: dedupedOrToDispatch.plansToDispatch,
            prNumber: suitePrValidation?.ok === true ? suitePrValidation.prNumber : null,
            mergeCommitSha: resolvedPullRequestMergeSha ?? null,
            defaultRef: defaultHandoffRef,
            auth: dispatchAuth,
            apiBaseUrl: effectiveApiBaseUrl,
            fetchImpl: input.probeFetch,
            scrubber: turnkeyScrubber,
          })
          : [];
        const mergedReceipts: WorkflowDispatchHandoffReceipt[] = [];
        let liveIdx = 0;
        for (const slot of dedupedOrToDispatch.slots) {
          if (slot.kind === 'deduplicated') {
            mergedReceipts.push(slot.receipt);
          } else {
            const liveReceipt = liveReceipts[liveIdx];
            liveIdx += 1;
            if (liveReceipt !== undefined) {
              mergedReceipts.push(liveReceipt);
            }
          }
        }
        handoffReceipts = Object.freeze(mergedReceipts);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    }

    const pureHandoffsReady = suiteResolution.eligibleCells.length === 0
      && (suiteResolution.handoffs?.length ?? 0) > 0;
    if (
      resolveSuiteOnly
      || pureHandoffsReady
      || suiteResolution.disposition === 'deferred'
      || suiteResolution.disposition === 'ignored'
    ) {
      const scrubbedSuite = scrubPublicSuiteResolution(suiteResolution);
      return {
        kind: suiteResolution.disposition,
        disposition: suiteResolution.disposition,
        reason: scrubbedSuite.reason,
        ...(scrubbedSuite.detail !== undefined ? { detail: scrubbedSuite.detail } : {}),
        suite: scrubbedSuite,
        matrix: scrubbedSuite.matrix,
        ...(handoffMatrix !== undefined ? { handoffMatrix } : {}),
        ...(handoffReceipts !== undefined ? { handoffReceipts } : {}),
      };
    }

    const selectedCell = effectiveDomain !== undefined
      ? suiteResolution.eligibleCells.find(c => c.domainId === effectiveDomain)
      : (suiteResolution.eligibleCells.length === 1 ? suiteResolution.eligibleCells[0] : undefined);
    if (selectedCell === undefined) {
      return blocked(
        'ACTION_INPUT_INVALID',
        `suite "${loadedSuite.manifest.metadata.name}" resolved ${suiteResolution.eligibleCells.length} eligible domains (${suiteResolution.eligibleCells.map(c => c.domainId).join(', ')}); pass domain or resolve-suite-only: true`,
      );
    }
    const selectedDomain: LoadedTaskpackSuiteDomain | undefined = loadedSuite.domains.find(
      d => d.id === selectedCell.domainId,
    );
    if (selectedDomain === undefined) {
      return blocked('TASKPACK_MANIFEST_INVALID', `resolved suite domain "${selectedCell.domainId}" is missing`);
    }

    effectiveTaskpackPath = selectedDomain.taskpackPath;
    effectiveBaseRevision = selectedCell.baseRevision;
    suiteExtraProtectedPaths = selectedDomain.protectedPaths;
    if (effectiveTargetMatrix === undefined && Array.isArray(selectedDomain.matrix)) {
      effectiveTargetMatrix = selectedDomain.matrix;
    }
    if (verifiedSuiteCommentMeta !== undefined && isPlainRecord(input.eventPayload)) {
      const existingPr = isPlainRecord(input.eventPayload['pull_request']) ? input.eventPayload['pull_request'] : {};
      effectiveEventPayload = {
        ...input.eventPayload,
        pull_request: {
          ...existingPr,
          ...(verifiedSuiteCommentMeta.prNumber !== undefined ? { number: verifiedSuiteCommentMeta.prNumber } : {}),
          head: {
            ref: verifiedSuiteCommentMeta.prHeadRef,
            sha: verifiedSuiteCommentMeta.prHeadSha,
            repo: { full_name: input.repositoryFullName, fork: false },
          },
          base: {
            ref: verifiedSuiteCommentMeta.prBaseRef,
            ...(verifiedSuiteCommentMeta.prBaseSha !== undefined ? { sha: verifiedSuiteCommentMeta.prBaseSha } : {}),
            repo: { full_name: input.repositoryFullName, fork: false },
          },
        },
      };
    }
  }

  let manifest: TaskpackManifest;
  if (loadedSuite !== undefined && effectiveTaskpackPath !== undefined) {
    const boundDomain = loadedSuite.domains.find(d => d.taskpackPath === effectiveTaskpackPath);
    if (boundDomain === undefined) {
      return blocked('TASKPACK_MANIFEST_INVALID', `suite domain at "${effectiveTaskpackPath}" was not found`);
    }
    manifest = boundDomain.manifest;
  } else {
    const manifestPath = join(input.repositoryRoot, effectiveTaskpackPath ?? '.loopwright/taskpack.yaml');
    try {
      manifest = await loadDeclarativeTaskpack({
        manifestPath,
        repositoryRoot: input.repositoryRoot,
        policyProfile: 'github',
        hostPolicy,
      });
    } catch (error) {
      if (error instanceof GitHubAppError) {
        const scrubbedMessage = turnkeyScrubber.scrub(error.message);
        if (
          error.code === 'PROVIDER_OAUTH_UNSUPPORTED'
          || error.code === 'MCP_OAUTH_UNSUPPORTED'
          || error.code === 'TASKPACK_HOST_BINDING_INVALID'
          || (error.code === 'TASKPACK_SCOPE_VIOLATION' && error.path?.startsWith('/spec/execution') === true)
        ) {
          return { kind: 'refused', code: error.code, reason: scrubbedMessage };
        }
        const pathSuffix = error.path !== undefined && error.path !== null && error.path.length > 0 ? ` (${error.path})` : '';
        return blocked(
          'target repository manifest failed validation',
          `${error.code}${pathSuffix}: ${scrubbedMessage}`,
        );
      }
      throw error;
    }
  }

  let effectiveMcpDecls: readonly TaskpackMcpServerDeclaration[];
  try {
    const overrideMcpDecls = input.mcpServerConfigs ?? parseMcpServersOverride(
      input.mcpServersJson ?? runtimeEnv['INPUT_MCP-SERVERS'] ?? runtimeEnv['LOOPWRIGHT_MCP_SERVERS'],
      input.allowManifestCustomBaseUrl === true,
    );
    effectiveMcpDecls = mergeMcpServerDeclarations(manifest.spec.mcp?.servers, overrideMcpDecls);
  } catch (error) {
    if (error instanceof GitHubAppError) {
      if (error.code === 'MCP_OAUTH_UNSUPPORTED') {
        return { kind: 'refused', code: 'MCP_OAUTH_UNSUPPORTED', reason: error.message };
      }
      return blocked(error.code, error.message);
    }
    throw error;
  }

  resolveActionOutputFormats(input.output, manifest);

  let effectiveBaselineOverride: BaselineAlignmentOverride | undefined;
  let effectiveBaselineConfig: ResolvedBaselineAlignmentConfig;
  try {
    const rawAlignEnv = runtimeEnv['INPUT_BASELINE-ALIGNMENT']?.trim();
    effectiveBaselineOverride = input.baselineAlignment
      ?? (rawAlignEnv !== undefined && rawAlignEnv.length > 0
        ? parseBaselineAlignmentPolicy(rawAlignEnv)
        : undefined);
    effectiveBaselineConfig = resolveBaselineAlignmentConfig(
      manifest.spec.baselineAlignment,
      effectiveBaselineOverride,
    );
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return blocked(error.code, turnkeyScrubber.scrub(error.message));
    }
    throw error;
  }

  // Register known host secrets onto turnkeyScrubber BEFORE any preflight script or external call runs.
  const manifestSecretEnvs = collectManifestSecretEnvNames(manifest);
  const webReferencedEnvs = collectWebReferencedEnvNames(manifest.spec.web);
  for (const secretEnvKey of [
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'INPUT_GITHUB-TOKEN',
    'INPUT_GITHUB-APP-PRIVATE-KEY',
    input.providerTokenEnv,
    input.credentialEnvMap?.provider,
    input.credentialEnvMap?.gate ?? 'LOOPWRIGHT_GATE_SIGNING_SECRET',
    input.credentialEnvMap?.publication ?? 'LOOPWRIGHT_PUBLICATION_SIGNING_SECRET',
    input.credentialEnvMap?.publicationAuth ?? 'LOOPWRIGHT_PUBLICATION_AUTH_TOKEN',
    input.credentialEnvMap?.localCommandGate ?? DEFAULT_LOCAL_COMMAND_GATE_ENV,
    ...Object.values(STANDARD_PI_PROVIDER_ENV),
    ...decisionApiKeyEnvs,
    ...manifestSecretEnvs,
    ...collectMcpReferencedEnvNames(effectiveMcpDecls),
    ...webReferencedEnvs,
  ]) {
    if (typeof secretEnvKey === 'string' && secretEnvKey.length > 0) {
      const val = runtimeEnv[secretEnvKey];
      if (typeof val === 'string' && val.trim().length > 0) {
        turnkeyScrubber.register(val.trim());
      }
    }
  }
  if (typeof input.decisionApiKey === 'string' && input.decisionApiKey.trim().length > 0) {
    turnkeyScrubber.register(input.decisionApiKey.trim());
  }
  if (typeof input.githubToken === 'string' && input.githubToken.trim().length > 0) {
    turnkeyScrubber.register(input.githubToken.trim());
  }
  if (typeof input.githubAppPrivateKey === 'string' && input.githubAppPrivateKey.trim().length > 0) {
    turnkeyScrubber.register(input.githubAppPrivateKey.trim());
  }

  // Enforce manifest spec.triggers eligibility and comment/review actor authorization STRICTLY BEFORE running spec.preflight!
  let preEvaluatedComment: ReturnType<typeof evaluateCommentPayload> | undefined;
  if (!eventNameIsTrigger(input.eventName) && input.eventName !== 'issue_comment' && input.eventName !== 'pull_request_review') {
    if (!hasAnyDeclaredGitHubTrigger(manifest.spec.triggers)) {
      return {
        kind: 'refused',
        code: 'TASKPACK_TRIGGER_UNSUPPORTED',
        reason: `GitHub event "${input.eventName}" is not enabled in spec.triggers`,
      };
    }
    return blocked(`unsupported event ${input.eventName}`);
  }
  if (eventNameIsTrigger(input.eventName)) {
    if (!isGitHubTriggerDeclared(manifest.spec.triggers, input.eventName)) {
      return {
        kind: 'refused',
        code: 'TASKPACK_TRIGGER_UNSUPPORTED',
        reason: `GitHub event "${input.eventName}" is not enabled in spec.triggers`,
      };
    }
    if (input.eventName === 'release') {
      const releaseAction = isPlainRecord(input.eventPayload) && typeof input.eventPayload['action'] === 'string'
        ? input.eventPayload['action']
        : undefined;
      if (releaseAction !== 'published') {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: releaseAction === undefined
            ? 'release event payload is missing required action "published"'
            : `release action "${releaseAction}" is not enabled in spec.triggers`,
        };
      }
    } else if (input.eventName === 'pull_request') {
      const prCheck = validatePullRequestMergedPayload(input.eventPayload, input.repositoryFullName);
      if (!prCheck.ok) {
        if (prCheck.kind === 'cross_fork' || prCheck.kind === 'repository_mismatch') {
          return blocked('TASKPACK_SCOPE_VIOLATION', turnkeyScrubber.scrub(prCheck.reason));
        }
        if (prCheck.kind === 'changed_files_exceeded' || prCheck.kind === 'invalid_payload') {
          return blocked('ACTION_INPUT_INVALID', turnkeyScrubber.scrub(prCheck.reason));
        }
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: turnkeyScrubber.scrub(prCheck.reason),
        };
      }
      resolvedPullRequestMergeSha = prCheck.mergeCommitSha;
      effectiveBaseRevision = prCheck.mergeCommitSha;

      let singlePrChangedFiles: readonly string[] | undefined;
      let singlePrChangedFilesCount: number | undefined = prCheck.changedFilesCount ?? undefined;
      if (input.changedFiles !== undefined) {
        if (input.changedFiles.length > MAX_PULL_REQUEST_CHANGED_FILES) {
          return blocked(
            'ACTION_INPUT_INVALID',
            `pull_request changed files exceed fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
          );
        }
        singlePrChangedFiles = input.changedFiles;
        singlePrChangedFilesCount = Math.max(input.changedFiles.length, prCheck.changedFilesCount ?? 0);
      } else if (prCheck.prNumber !== null) {
        const needsPaths = (manifest.spec.triggers.events ?? []).some(
          m => m.on === 'pull_request.merged' && m.where?.paths !== undefined,
        );
        if (
          needsPaths
          || effectiveApiBaseUrl !== undefined
          || input.githubToken !== undefined
          || input.githubAppId !== undefined
          || input.probeFetch !== undefined
        ) {
          let prLookupToken: string | undefined;
          try {
            prLookupToken = await resolveGitHubToken({
              apiBaseUrl: effectiveApiBaseUrl,
              repositoryFullName: input.repositoryFullName,
              githubToken: input.githubToken,
              appId: input.githubAppId,
              appPrivateKey: input.githubAppPrivateKey,
              appInstallationId: input.githubAppInstallationId,
              fetchImpl: input.probeFetch,
              scrubber: turnkeyScrubber,
              env: runtimeEnv,
            });
          } catch (error) {
            if (error instanceof GitHubAppError) {
              return blocked(error.code, turnkeyScrubber.scrub(error.message));
            }
            throw error;
          }
          const filesRes = await fetchPullRequestChangedFiles({
            repositoryFullName: input.repositoryFullName,
            prNumber: prCheck.prNumber,
            apiBaseUrl: effectiveApiBaseUrl,
            githubToken: prLookupToken,
            expectedChangedFilesCount: prCheck.changedFilesCount,
            fetchImpl: input.probeFetch,
            scrubber: turnkeyScrubber,
          });
          if (!filesRes.ok) {
            return blocked('ACTION_INPUT_INVALID', filesRes.detail);
          }
          singlePrChangedFiles = filesRes.files;
          singlePrChangedFilesCount = filesRes.totalCount;
        }
      }
      const match = matchTaskpackTriggerEvent(manifest.spec.triggers, {
        eventName: 'pull_request',
        payload: input.eventPayload,
        repositoryFullName: input.repositoryFullName,
        ...(singlePrChangedFiles !== undefined ? { changedFiles: singlePrChangedFiles } : {}),
        ...(singlePrChangedFilesCount !== undefined ? { changedFilesCount: singlePrChangedFilesCount } : {}),
      });
      if (!match.matched) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: `pull_request event did not match spec.triggers.events (${match.reason})`,
        };
      }
    } else if (input.eventName === 'push') {
      const tagCheck = validateTagPushPayload(input.eventPayload);
      if (!tagCheck.ok) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: turnkeyScrubber.scrub(tagCheck.reason),
        };
      }
      const match = matchTaskpackTriggerEvent(manifest.spec.triggers, {
        eventName: 'push',
        payload: input.eventPayload,
        repositoryFullName: input.repositoryFullName,
      });
      if (!match.matched) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: `push event did not match spec.triggers.events (${match.reason})`,
        };
      }
    } else if (input.eventName === 'workflow_run') {
      const wrCheck = validateWorkflowRunCompletedPayload(input.eventPayload, input.repositoryFullName);
      if (!wrCheck.ok) {
        if (wrCheck.kind === 'cross_fork' || wrCheck.kind === 'repository_mismatch') {
          return blocked('TASKPACK_SCOPE_VIOLATION', turnkeyScrubber.scrub(wrCheck.reason));
        }
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: turnkeyScrubber.scrub(wrCheck.reason),
        };
      }
      resolvedWorkflowRunHeadSha = wrCheck.headSha;
      if (manifest.spec.repairChain?.enabled === true && wrCheck.conclusion === 'success') {
        if (!matchWorkflowRunStructuralFilters(manifest.spec.triggers, input.eventPayload, input.repositoryFullName)) {
          return {
            kind: 'refused',
            code: 'TASKPACK_TRIGGER_UNSUPPORTED',
            reason: 'workflow_run event did not match spec.triggers.events (trigger_filter_mismatch)',
          };
        }
        const hasAmbientToken = typeof (
          input.githubToken
          ?? runtimeEnv['GITHUB_TOKEN']
          ?? runtimeEnv['GH_TOKEN']
          ?? runtimeEnv['INPUT_GITHUB-TOKEN']
        ) === 'string';
        if (
          input.dryRun === true
          && effectiveApiBaseUrl === undefined
          && input.probeFetch === undefined
          && !hasAmbientToken
          && input.githubAppId === undefined
        ) {
          return { kind: 'no_change', reason: 'dry-run: skipped open repair pull request supersede check' };
        }
        const supersedeAuth = await resolveActionRepairChainAuth({
          input,
          runtimeEnv,
          taskpackName: manifest.metadata.name,
          effectiveApiBaseUrl,
          effectiveInstallationId: input.installationId ?? 0,
          effectiveRepositoryId: input.repositoryId ?? 0,
          explicitGitAuthorName,
          explicitGitAuthorEmail,
          scrubber: turnkeyScrubber,
        });
        if (!supersedeAuth.ok) {
          return blocked(supersedeAuth.code, turnkeyScrubber.scrub(supersedeAuth.detail));
        }
        const supersedeOutcome = await supersedeOpenRepairPullRequests({
          manifest,
          repository: input.repositoryFullName,
          targetBranch: manifest.spec.publication.targetBranch ?? 'main',
          eventPayload: input.eventPayload,
          auth: supersedeAuth.auth,
          trustedCommitIdentities: supersedeAuth.trustedCommitIdentities,
          appSlug: supersedeAuth.appSlug,
          apiBaseUrl: effectiveApiBaseUrl,
          fetchImpl: input.probeFetch,
          scrubber: turnkeyScrubber,
        });
        if (supersedeOutcome.disposition === 'superseded') {
          const summary = supersedeOutcome.receipts
            .map(r => `#${r.prNumber}:${r.status}`)
            .join(', ');
          return {
            kind: 'no_change',
            reason: `open repair pull request(s) superseded by successful workflow_run (${summary})`,
          };
        }
        if (supersedeOutcome.disposition === 'ignored') {
          return { kind: 'no_change', reason: supersedeOutcome.detail };
        }
        if (supersedeOutcome.disposition === 'blocked') {
          return blocked(supersedeOutcome.code, supersedeOutcome.detail);
        }
        return { kind: 'no_change', reason: 'no open repair pull request to supersede' };
      }
      const match = matchTaskpackTriggerEvent(manifest.spec.triggers, {
        eventName: 'workflow_run',
        payload: input.eventPayload,
        repositoryFullName: input.repositoryFullName,
      });
      if (!match.matched) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: `workflow_run event did not match spec.triggers.events (${match.reason})`,
        };
      }
    }
  }
  if (input.eventName === 'issue_comment' || input.eventName === 'pull_request_review') {
    if (!isGitHubTriggerDeclared(manifest.spec.triggers, input.eventName)) {
      return {
        kind: 'refused',
        code: 'TASKPACK_TRIGGER_UNSUPPORTED',
        reason: `GitHub event "${input.eventName}" is not enabled in spec.triggers.commentCommands`,
      };
    }
    if (suiteResolution?.comment !== undefined && verifiedSuiteCommentMeta !== undefined) {
      if (
        !isGitHubTriggerDeclared(manifest.spec.triggers, {
          eventName: input.eventName,
          commentCommand: suiteResolution.comment.command,
        })
      ) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: `comment command "${suiteResolution.comment.command}" is not enabled in spec.triggers.commentCommands`,
        };
      }
      preEvaluatedComment = {
        command: suiteResolution.comment.command,
        guidance: suiteResolution.comment.guidance,
        login: verifiedSuiteCommentMeta.login,
        authorAssociation: verifiedSuiteCommentMeta.authorAssociation,
        commandId: verifiedSuiteCommentMeta.commandId,
        headSha: verifiedSuiteCommentMeta.prHeadSha,
      };
    } else {
      const effectivePrefixes = input.commentPrefixes ?? manifest.spec.triggers.commentPrefixes;
      const preliminaryCmd = extractPreliminaryCommentCommand(input.eventPayload, input.eventName, effectivePrefixes);
      if (
        preliminaryCmd !== null
        && !isGitHubTriggerDeclared(manifest.spec.triggers, {
          eventName: input.eventName,
          commentCommand: preliminaryCmd,
        })
      ) {
        return {
          kind: 'refused',
          code: 'TASKPACK_TRIGGER_UNSUPPORTED',
          reason: `comment command "${preliminaryCmd}" is not enabled in spec.triggers.commentCommands`,
        };
      }
      preEvaluatedComment = evaluateCommentPayload(input.eventPayload, {
        eventName: input.eventName,
        commentPrefixes: effectivePrefixes,
        commentCommands: manifest.spec.triggers.commentCommands,
        operatorAllowlist: input.operatorAllowlist,
      });
      if ('ignoredReason' in preEvaluatedComment) {
        return blocked(`comment ignored: ${preEvaluatedComment.ignoredReason}`);
      }
      if ('blockedReason' in preEvaluatedComment) {
        return blocked(preEvaluatedComment.blockedReason, preEvaluatedComment.detail);
      }
    }
  }

  const turnkeyEnabled = input.turnkey === true && input.dryRun !== true;
  let effectiveRepositoryId = input.repositoryId ?? 0;
  let effectiveInstallationId = input.installationId ?? 0;
  let effectiveSourceRevision = explicitSourceRevision
    ?? verifiedSuiteCommentMeta?.prHeadSha
    ?? effectiveBaseRevision;
  let effectiveUpstreamRecords = input.upstreamRecords;
  let githubToken: string | undefined;
  let gitCommitIdentity: GitCommitIdentity = Object.freeze({
    name: explicitGitAuthorName ?? DEFAULT_GIT_COMMIT_IDENTITY.name,
    email: explicitGitAuthorEmail ?? DEFAULT_GIT_COMMIT_IDENTITY.email,
  });
  let openManagedPr: ManagedPullRequestInfo | null = null;
  let managedPrMatchesDiscoveredState = input.managedPrMatchesDiscoveredState;
  let preflightResult: RunTaskpackPreflightResult | undefined;

  try {
    let hostGateCredentialEnvs: ReadonlySet<string>;
    try {
      hostGateCredentialEnvs = collectHostCredentialEnvNames({
        credentialEnvMap: input.credentialEnvMap !== undefined || input.providerTokenEnv !== undefined
          ? {
            ...(input.credentialEnvMap ?? {}),
            ...(input.credentialEnvMap?.provider === undefined && input.providerTokenEnv !== undefined
              ? { provider: input.providerTokenEnv }
              : {}),
          }
          : undefined,
        gateEndpoints: input.gateEndpoints,
      });
      if (input.providerTokenEnv !== undefined && !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.providerTokenEnv)) {
        throw new GitHubAppError(
          'TASKPACK_HOST_BINDING_INVALID',
          'providerTokenEnv credential environment name must match [A-Z][A-Z0-9_]{0,63}',
        );
      }
      const benchmarkEndpointIds = new Set<string>();
      for (const declaredGate of manifest.spec.verification.externalGates) {
        if (declaredGate.implementation === 'benchmark-gate.v1') {
          benchmarkEndpointIds.add(declaredGate.endpointId);
        }
      }
      for (const plan of input.gateEndpoints ?? []) {
        if (plan.implementation === 'benchmark-gate.v1') {
          benchmarkEndpointIds.add(plan.id);
        }
      }
      const byCredRef = input.credentialEnvMap?.byCredentialRef;
      const lookupByCredRef = (ref: string): string | undefined => (
        byCredRef !== undefined && Object.hasOwn(byCredRef, ref) ? byCredRef[ref] : undefined
      );
      for (const plan of input.gateEndpoints ?? []) {
        if (!benchmarkEndpointIds.has(plan.id)) continue;
        const signingEnv = lookupByCredRef(plan.signingCredentialRef) ?? input.credentialEnvMap?.gate;
        if (signingEnv === 'GITHUB_TOKEN' || signingEnv === 'GH_TOKEN') {
          throw new GitHubAppError(
            'TASKPACK_HOST_BINDING_INVALID',
            `benchmark-gate.v1 host binding "${plan.id}" cannot reuse GitHub token env "${signingEnv}"`,
          );
        }
        if (plan.authCredentialRef != null) {
          const authEnv = lookupByCredRef(plan.authCredentialRef) ?? input.credentialEnvMap?.gateAuth;
          if (authEnv === 'GITHUB_TOKEN' || authEnv === 'GH_TOKEN') {
            throw new GitHubAppError(
              'TASKPACK_HOST_BINDING_INVALID',
              `benchmark-gate.v1 host binding "${plan.id}" cannot reuse GitHub token env "${authEnv}"`,
            );
          }
        }
      }
    } catch (error) {
      if (error instanceof GitHubAppError) {
        if (error.code === 'TASKPACK_HOST_BINDING_INVALID') {
          return { kind: 'refused', code: 'TASKPACK_HOST_BINDING_INVALID', reason: turnkeyScrubber.scrub(error.message) };
        }
        return blocked(error.code, turnkeyScrubber.scrub(error.message));
      }
      throw error;
    }
    for (const envName of hostGateCredentialEnvs) {
      const val = runtimeEnv[envName];
      if (typeof val === 'string' && val.trim().length > 0) {
        turnkeyScrubber.register(val.trim());
      }
    }

    if (isWebEnabled(manifest.spec.web)) {
      try {
        assertWebSandboxPosture({
          manifest,
          repositoryRoot: input.repositoryRoot,
          relativeTaskpackPath: effectiveTaskpackPath,
          policyProfile: 'github',
          hostPolicy,
          env: runtimeEnv,
          sandboxHost: {
            platform: process.platform,
            arch: process.arch,
          },
        });
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    }

    if (input.eventName === 'workflow_run' && manifest.spec.repairChain?.enabled === true) {
      try {
        assertWorkflowRepairSandboxPosture({
          manifest,
          repositoryRoot: input.repositoryRoot,
          relativeTaskpackPath: effectiveTaskpackPath,
          policyProfile: 'github',
          hostPolicy,
          env: runtimeEnv,
          sandboxHost: {
            platform: process.platform,
            arch: process.arch,
          },
        });
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    }

    if (turnkeyEnabled) {
      try {
        const effectivePolicy = resolveEffectiveTaskpackSandboxPolicy(manifest, {
          workspaceRoot: input.repositoryRoot,
          relativeTaskpackPath: effectiveTaskpackPath,
          env: runtimeEnv,
          policyProfile: 'github',
          hostPolicy,
        });
        const negotiated = negotiateSandboxBackend(effectivePolicy, {
          platform: process.platform,
          arch: process.arch,
        });
        if (input.delegate === undefined && negotiated.backendId === 'docker') {
          return blocked(
            'SANDBOX_POLICY_INVALID',
            'turnkey host-session mode runs without Docker; docker sandbox backend cannot be used when delegate is unset',
          );
        }
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, error.message);
        }
        throw error;
      }
    }

    const triggerHeadCheck = await verifyTriggerEventHeadConsistency({
      repositoryRoot: input.repositoryRoot,
      eventName: input.eventName,
      baseRevision: effectiveBaseRevision,
      explicitSourceRevision,
      pullRequestMergeSha: resolvedPullRequestMergeSha,
      workflowRunHeadSha: resolvedWorkflowRunHeadSha,
      scrubber: turnkeyScrubber,
    });
    if (!triggerHeadCheck.ok) {
      input.onTurnkeyReport?.({
        manifest,
        scrubber: turnkeyScrubber,
        report: {
          runId: normalizeControllerRunId(input.runId),
          status: 'blocked',
          reasonCode: triggerHeadCheck.reason,
          detail: triggerHeadCheck.detail,
          discovery: null,
          scrub: text => turnkeyScrubber.scrub(text),
        },
      });
      return blocked(triggerHeadCheck.reason, triggerHeadCheck.detail);
    }
    if (triggerHeadCheck.resolvedBaseRevision !== undefined) {
      effectiveBaseRevision = triggerHeadCheck.resolvedBaseRevision;
    }
    if (triggerHeadCheck.resolvedSourceRevision !== undefined) {
      effectiveSourceRevision = triggerHeadCheck.resolvedSourceRevision;
    }

    let stagedRepair: StagedWorkflowRunRepairContext | undefined;
    if (input.eventName === 'workflow_run' && manifest.spec.repairChain?.enabled === true) {
      const repairAuth = await resolveActionRepairChainAuth({
        input,
        runtimeEnv,
        taskpackName: manifest.metadata.name,
        effectiveApiBaseUrl,
        effectiveInstallationId,
        effectiveRepositoryId,
        explicitGitAuthorName,
        explicitGitAuthorEmail,
        scrubber: turnkeyScrubber,
      });
      if (!repairAuth.ok) {
        return blocked(repairAuth.code, turnkeyScrubber.scrub(repairAuth.detail));
      }
      const repairOutcome = await evaluateWorkflowRunRepairIntake({
        manifest,
        taskpackPath: effectiveTaskpackPath ?? '.loopwright/taskpack.yaml',
        repositoryRoot: input.repositoryRoot,
        runRoot: input.runRoot,
        runId: input.runId,
        repository: input.repositoryFullName,
        targetBranch: manifest.spec.publication.targetBranch ?? 'main',
        tenant: {
          installationId: repairAuth.auth.kind === 'broker' ? repairAuth.auth.tenant.installationId : effectiveInstallationId,
          repositoryId: repairAuth.auth.kind === 'broker' ? repairAuth.auth.tenant.repositoryId : effectiveRepositoryId,
          repositoryFullName: input.repositoryFullName,
          taskpackId: manifest.metadata.name,
        },
        eventPayload: effectiveEventPayload,
        auth: repairAuth.auth,
        trustedCommitIdentities: repairAuth.trustedCommitIdentities,
        appSlug: repairAuth.appSlug,
        policyProfile: 'github',
        hostPolicy,
        runtimeEnv,
        sandboxHost: {
          platform: process.platform,
          arch: process.arch,
        },
        apiBaseUrl: effectiveApiBaseUrl,
        fetchImpl: input.probeFetch,
        scrubber: turnkeyScrubber,
      });
      if (repairOutcome.disposition === 'exhausted') {
        input.onTurnkeyReport?.({
          manifest,
          scrubber: turnkeyScrubber,
          report: {
            runId: normalizeControllerRunId(input.runId),
            status: 'blocked',
            reasonCode: 'REPAIR_CHAIN_EXHAUSTED',
            detail: repairOutcome.detail,
            discovery: null,
            scrub: text => turnkeyScrubber.scrub(text),
          },
        });
        return blocked('REPAIR_CHAIN_EXHAUSTED', repairOutcome.detail);
      }
      if (repairOutcome.disposition === 'deduplicated' || repairOutcome.disposition === 'ignored') {
        return { kind: 'no_change', reason: repairOutcome.detail };
      }
      if (repairOutcome.disposition === 'blocked') {
        input.onTurnkeyReport?.({
          manifest,
          scrubber: turnkeyScrubber,
          report: {
            runId: normalizeControllerRunId(input.runId),
            status: 'blocked',
            reasonCode: repairOutcome.code,
            detail: repairOutcome.detail,
            discovery: null,
            scrub: text => turnkeyScrubber.scrub(text),
          },
        });
        return blocked(repairOutcome.code, repairOutcome.detail);
      }
      if (repairOutcome.disposition === 'superseded') {
        return {
          kind: 'no_change',
          reason: 'open repair pull request(s) superseded by successful workflow_run',
        };
      }
      stagedRepair = repairOutcome.staged;
      if (repairAuth.auth.kind === 'token' && githubToken === undefined) {
        githubToken = repairAuth.auth.token;
      }
    }

    if (turnkeyEnabled) {
      try {
        const resolvedAuth = await resolveGitHubAuth({
          apiBaseUrl: effectiveApiBaseUrl,
          repositoryFullName: input.repositoryFullName,
          repositoryId: effectiveRepositoryId > 0 ? effectiveRepositoryId : undefined,
          githubToken: input.githubToken,
          appId: input.githubAppId,
          appPrivateKey: input.githubAppPrivateKey,
          appInstallationId: input.githubAppInstallationId,
          gitAuthorName: explicitGitAuthorName,
          gitAuthorEmail: explicitGitAuthorEmail,
          fetchImpl: input.probeFetch,
          scrubber: turnkeyScrubber,
          env: runtimeEnv,
        });
        githubToken = resolvedAuth.token;
        gitCommitIdentity = resolvedAuth.gitCommitIdentity;
        if (effectiveInstallationId <= 0 && resolvedAuth.installationId !== undefined) {
          effectiveInstallationId = resolvedAuth.installationId;
        }
        const commentCommand = preEvaluatedComment !== undefined
          && !('ignoredReason' in preEvaluatedComment)
          && !('blockedReason' in preEvaluatedComment)
          ? preEvaluatedComment.command
          : undefined;
        const preserveExplicitSourceRevision = shouldPreserveExplicitSourceRevision({
          eventName: input.eventName,
          explicitSourceRevision,
          commentCommand,
        });
        const resolvedRepo = await resolveRepositoryAndRevisions({
          repositoryRoot: input.repositoryRoot,
          repositoryFullName: input.repositoryFullName,
          baseRevision: effectiveBaseRevision,
          sourceRevision: explicitSourceRevision,
          preserveExplicitSourceRevision,
          eventName: input.eventName,
          eventPayload: effectiveEventPayload,
          apiBaseUrl: effectiveApiBaseUrl,
          githubToken,
          fetchImpl: input.probeFetch,
          scrubber: turnkeyScrubber,
          env: runtimeEnv,
        });
        effectiveRepositoryId = input.repositoryId !== undefined && input.repositoryId > 0
          ? input.repositoryId
          : resolvedRepo.repositoryId;
        effectiveBaseRevision = resolvedRepo.baseRevision;
        effectiveSourceRevision = resolvedRepo.sourceRevision;
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    } else if (triggerHeadCheck.resolvedBaseRevision === undefined && existsSync(join(input.repositoryRoot, '.git'))) {
      const rawBaseRevision = effectiveBaseRevision;
      try {
        effectiveBaseRevision = await resolveGitCommitSha(input.repositoryRoot, rawBaseRevision);
        if (explicitSourceRevision !== undefined) {
          effectiveSourceRevision = explicitSourceRevision === rawBaseRevision
            ? effectiveBaseRevision
            : await resolveGitCommitSha(input.repositoryRoot, explicitSourceRevision);
        } else if (verifiedSuiteCommentMeta !== undefined) {
          effectiveSourceRevision = verifiedSuiteCommentMeta.prHeadSha;
        } else {
          effectiveSourceRevision = effectiveBaseRevision;
        }
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    } else if (verifiedSuiteCommentMeta !== undefined && effectiveSourceRevision === undefined) {
      effectiveSourceRevision = verifiedSuiteCommentMeta.prHeadSha;
    }

    const isStatusComment = preEvaluatedComment !== undefined
      && !('ignoredReason' in preEvaluatedComment)
      && !('blockedReason' in preEvaluatedComment)
      && preEvaluatedComment.command === 'status';

    if (verifiedSuiteCommentMeta !== undefined && !isStatusComment) {
      if (verifiedSuiteCommentMeta.prBaseSha === undefined) {
        return blocked(
          'ACTION_INPUT_INVALID',
          'pull_request_metadata_unavailable: pull request base.sha must be a verified 40-hex commit SHA',
        );
      }
      if (effectiveBaseRevision.toLowerCase() !== verifiedSuiteCommentMeta.prBaseSha.toLowerCase()) {
        return blocked(
          'ACTION_INPUT_INVALID',
          `resolved base revision "${effectiveBaseRevision}" disagrees with verified pull request base SHA "${verifiedSuiteCommentMeta.prBaseSha}"`,
        );
      }
      const resolvedSourceForCheck = effectiveSourceRevision ?? effectiveBaseRevision;
      if (resolvedSourceForCheck.toLowerCase() !== verifiedSuiteCommentMeta.prHeadSha.toLowerCase()) {
        return blocked(
          'ACTION_INPUT_INVALID',
          `resolved source revision "${resolvedSourceForCheck}" disagrees with verified pull request head SHA "${verifiedSuiteCommentMeta.prHeadSha}"`,
        );
      }
    }

    const willRunPreflight = manifest.spec.preflight !== undefined && !isStatusComment;
    let modelsConfig: ParsedPiModelsJson | undefined;
    if (willRunPreflight && input.modelsJsonPath !== undefined) {
      try {
        modelsConfig = await loadPiModelsJson(input.modelsJsonPath);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
            return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
          }
          return blocked(error.code, error.message);
        }
        throw error;
      }
    }

    const registerEnvSecrets = (names: Iterable<string>): void => {
      for (const envName of names) {
        const val = runtimeEnv[envName];
        if (typeof val === 'string' && val.trim().length > 0) {
          turnkeyScrubber.register(val.trim());
        }
      }
    };
    const collectModelsJsonApiKeyEnvs = (cfg: ParsedPiModelsJson | undefined): void => {
      if (cfg === undefined) return;
      for (const providerCfg of cfg.providers.values()) {
        if (typeof providerCfg.apiKeyEnv === 'string' && providerCfg.apiKeyEnv.length > 0 && !modelsJsonApiKeyEnvs.includes(providerCfg.apiKeyEnv)) {
          modelsJsonApiKeyEnvs.push(providerCfg.apiKeyEnv);
        }
      }
    };
    const modelsJsonApiKeyEnvs: string[] = [];
    collectModelsJsonApiKeyEnvs(modelsConfig);
    const preflightExcludedEnvs = new Set<string>([
      ...hostGateCredentialEnvs,
      ...(input.providerTokenEnv !== undefined && input.providerTokenEnv.length > 0 ? [input.providerTokenEnv] : []),
      ...modelsJsonApiKeyEnvs,
      input.credentialEnvMap?.gate ?? 'LOOPWRIGHT_GATE_SIGNING_SECRET',
      input.credentialEnvMap?.gateAuth ?? 'LOOPWRIGHT_GATE_AUTH_TOKEN',
      input.credentialEnvMap?.localCommandGate ?? DEFAULT_LOCAL_COMMAND_GATE_ENV,
      input.credentialEnvMap?.publication ?? 'LOOPWRIGHT_PUBLICATION_SIGNING_SECRET',
      input.credentialEnvMap?.publicationAuth ?? 'LOOPWRIGHT_PUBLICATION_AUTH_TOKEN',
    ]);
    registerEnvSecrets(preflightExcludedEnvs);

    if (manifest.spec.preflight !== undefined && !isStatusComment) {
      try {
        preflightResult = await runTaskpackPreflight({
          manifest,
          repositoryRoot: input.repositoryRoot,
          authorized: true,
          hostPolicy,
          scrubber: turnkeyScrubber,
          env: runtimeEnv,
          excludedEnvNames: preflightExcludedEnvs,
          tempRoot: input.runRoot,
        });
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (
            error.code === 'TASKPACK_HOST_BINDING_INVALID'
            || (error.code === 'TASKPACK_SCOPE_VIOLATION' && error.path?.startsWith('/spec/execution') === true)
          ) {
            return { kind: 'refused', code: error.code, reason: turnkeyScrubber.scrub(error.message) };
          }
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
      if (preflightResult.disposition === 'blocked') {
        return blocked('preflight blocked execution', preflightResult.reason ?? 'preflight returned disposition=blocked');
      }
      if (effectiveUpstreamRecords === undefined && preflightResult.upstreams.length > 0) {
        effectiveUpstreamRecords = preflightResult.upstreams;
      }
    }

    let hostAuthoredObservedSnapshots: readonly HostAuthoredPublicationFile[] = Object.freeze([]);
    if (turnkeyEnabled) {
      if (
        effectiveUpstreamRecords === undefined
        && (input.upstreamRecordsJson !== undefined || (manifest.spec.preflight === undefined && manifest.spec.upstreams.length > 0))
      ) {
        try {
          const discoveredWithSnapshots = await discoverActionUpstreamsAndSnapshots({
            manifest,
            repositoryRoot: input.repositoryRoot,
            apiBaseUrl: effectiveApiBaseUrl,
            githubToken,
            upstreamRecordsJson: input.upstreamRecordsJson,
            fetchImpl: input.probeFetch,
            scrubber: turnkeyScrubber,
            env: runtimeEnv,
          });
          effectiveUpstreamRecords = discoveredWithSnapshots.records;
          hostAuthoredObservedSnapshots = discoveredWithSnapshots.observedSnapshotFiles;
        } catch (error) {
          if (error instanceof GitHubAppError) {
            return blocked(error.code, turnkeyScrubber.scrub(error.message));
          }
          throw error;
        }
      }

      if (
        stagedRepair === undefined
        && manifest.spec.publication.mode === 'pull_request'
        && input.publicationEndpoint === undefined
        && (input.mode === 'candidate' || input.mode === 'auto')
        && (effectiveApiBaseUrl !== undefined || githubToken !== undefined)
      ) {
        try {
          openManagedPr = await findOpenManagedPullRequest({
            apiBaseUrl: effectiveApiBaseUrl,
            repositoryFullName: input.repositoryFullName,
            targetBranch: manifest.spec.publication.targetBranch,
            headBranchPrefix: manifest.spec.publication.headBranchPrefix,
            githubToken,
            fetchImpl: input.probeFetch,
            scrubber: turnkeyScrubber,
            env: runtimeEnv,
          });
        } catch (error) {
          if (error instanceof GitHubAppError) {
            return blocked(error.code, turnkeyScrubber.scrub(error.message));
          }
          throw error;
        }
      }

      if (
        managedPrMatchesDiscoveredState === undefined
        && openManagedPr !== null
        && effectiveUpstreamRecords !== undefined
        && effectiveUpstreamRecords.length > 0
      ) {
        managedPrMatchesDiscoveredState = await checkManagedPrMatchesDiscoveredState({
          repositoryRoot: input.repositoryRoot,
          repositoryFullName: input.repositoryFullName,
          manifest,
          openManagedPr,
          records: effectiveUpstreamRecords,
          apiBaseUrl: effectiveApiBaseUrl,
          githubToken,
          fetchImpl: input.probeFetch,
          scrubber: turnkeyScrubber,
          env: runtimeEnv,
        });
      }
    } else if (input.upstreamRecords === undefined && input.upstreamRecordsJson !== undefined) {
      try {
        const discovered = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: input.repositoryRoot,
          upstreamRecordsJson: input.upstreamRecordsJson,
          scrubber: turnkeyScrubber,
          env: runtimeEnv,
        });
        effectiveUpstreamRecords = discovered.records;
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, turnkeyScrubber.scrub(error.message));
        }
        throw error;
      }
    }

    if (effectiveUpstreamRecords !== undefined && effectiveUpstreamRecords.length > 0) {
      emitProgress?.(
        `upstreams: ${effectiveUpstreamRecords.map(r => `${r.upstreamId}=${r.status}${r.version ? `(${r.version})` : ''}`).join(', ')}`,
      );
    }

    const tenant = {
      installationId: effectiveInstallationId,
      repositoryId: effectiveRepositoryId,
      repositoryFullName: input.repositoryFullName,
      taskpackId: manifest.metadata.name,
    };
    let intake: TaskpackIntakeOutcome;
    let reviseGuidance: string | undefined;
    let autoCheckOnlyNoChangeReason: string | null = null;
    const forceDiscovery = (input.force ?? (runtimeEnv['INPUT_FORCE'] === 'true')) === true
      && (input.mode === 'candidate' || input.mode === 'auto');
    const runDiscoverIntake = (allowForce: boolean, bypassManagedPrDedupe = false) => {
      if (
        !allowForce
        && preflightResult !== undefined
        && preflightResult.disposition === 'no_change'
      ) {
        const pfReason = preflightResult.reason ?? 'preflight reported no_change';
        emitProgress?.(`intake: no_change (${pfReason})`);
        if (input.mode === 'auto') {
          autoCheckOnlyNoChangeReason = pfReason;
          return {
            ok: true as const,
            intake: {
              kind: 'discover' as const,
              disposition: 'no_change' as const,
              updates: [],
              failures: [],
              reason: pfReason,
              summary: pfReason,
              targetMatrix: effectiveTargetMatrix ?? manifest.spec.target?.matrix ?? null,
            } as TaskpackIntakeOutcome,
          };
        }
        return { ok: false as const, exit: { kind: 'no_change' as const, reason: pfReason } };
      }
      if (
        allowForce
        && preflightResult !== undefined
        && (effectiveUpstreamRecords === undefined || effectiveUpstreamRecords.length === 0)
      ) {
        return {
          ok: true as const,
          intake: {
            kind: 'discover' as const,
            disposition: 'ready' as const,
            baseRevision: effectiveBaseRevision,
            updates: [],
            targetMatrix: effectiveTargetMatrix ?? manifest.spec.target?.matrix ?? null,
          },
        };
      }
      if (
        preflightResult !== undefined
        && preflightResult.disposition === 'candidate'
        && (effectiveUpstreamRecords === undefined || effectiveUpstreamRecords.length === 0)
      ) {
        return {
          ok: true as const,
          intake: {
            kind: 'discover' as const,
            disposition: 'ready' as const,
            baseRevision: effectiveBaseRevision,
            updates: [],
            targetMatrix: effectiveTargetMatrix ?? manifest.spec.target?.matrix ?? null,
          },
        };
      }
      const outcome = prepareTaskpackIntake({
        mode: 'discover', tenant, baseRevision: effectiveBaseRevision,
        records: effectiveUpstreamRecords ?? [],
        ...(allowForce ? { force: true } : {}),
        ...(!bypassManagedPrDedupe && managedPrMatchesDiscoveredState !== undefined ? { managedPrMatchesDiscoveredState } : {}),
        targetMatrix: effectiveTargetMatrix ?? manifest.spec.target?.matrix ?? null,
      });
      if (outcome.kind === 'discover' && outcome.disposition === 'no_change') {
        emitProgress?.(`intake: no_change (${outcome.reason})`);
        if (input.mode === 'auto') {
          autoCheckOnlyNoChangeReason = outcome.reason;
          return { ok: true as const, intake: outcome };
        }
        return { ok: false as const, exit: { kind: 'no_change' as const, reason: outcome.reason } };
      }
      if (outcome.kind === 'discover' && outcome.disposition === 'blocked') {
        return {
          ok: false as const,
          exit: blocked('upstream sources are unavailable', outcome.failures.map(failure => `${failure.upstreamId}: ${failure.error}`).join('; ')),
        };
      }
      return { ok: true as const, intake: outcome };
    };
    if (stagedRepair !== undefined) {
      openManagedPr = null;
      intake = {
        kind: 'run-url',
        disposition: 'ready',
        diagnostic: stagedRepair.diagnostic,
      };
    } else if (eventNameIsTrigger(input.eventName)) {
      const discovered = runDiscoverIntake(forceDiscovery);
      if (!discovered.ok) return discovered.exit;
      intake = discovered.intake;
    } else if (input.eventName === 'issue_comment' || input.eventName === 'pull_request_review') {
      const evaluation = preEvaluatedComment!;
      if ('ignoredReason' in evaluation) return blocked(`comment ignored: ${evaluation.ignoredReason}`);
      if ('blockedReason' in evaluation) return blocked(evaluation.blockedReason, evaluation.detail);
      const commandDigest = createHash('sha256').update(evaluation.guidance, 'utf8').digest('hex');
      if (evaluation.command === 'status') {
        intake = { kind: 'status', disposition: 'ready', summary: `status query admitted for ${input.repositoryFullName}/${manifest.metadata.name}` };
      } else if (evaluation.command === 'revise') {
        const boundHeadSha = evaluation.headSha.startsWith('pr-') && COMMIT_SHA_PATTERN.test(effectiveSourceRevision)
          ? effectiveSourceRevision
          : evaluation.headSha;
        const reviseInput = {
          mode: 'revise' as const, tenant,
          command: { commandId: evaluation.commandId, headSha: boundHeadSha, commandDigest },
          actorLogin: evaluation.login, authorAssociation: evaluation.authorAssociation,
          guidance: evaluation.guidance,
          ...(input.operatorAllowlist !== undefined ? { operatorAllowlist: input.operatorAllowlist } : {}),
        };
        const outcome = prepareTaskpackIntake(reviseInput);
        if (outcome.kind === 'revise' && outcome.disposition === 'blocked') return blocked(`revise command rejected: ${outcome.reason}`, outcome.detail);
        reviseGuidance = evaluation.guidance;
        intake = outcome;
      } else {
        // PR comment commands follow comment-command dispatch semantics; force applies only to non-comment trigger events.
        // Explicit operator `retry` comments bypass open-PR deduplication while still settling `no_change` if no updates are available.
        const discovered = runDiscoverIntake(false, true);
        if (!discovered.ok) return discovered.exit;
        if (evaluation.guidance.trim().length > 0) {
          reviseGuidance = evaluation.guidance;
        }
        intake = discovered.intake;
      }
    } else {
      return blocked(`unsupported event ${input.eventName}`);
    }

    emitProgress?.(
      `intake: taskpack=${manifest.metadata.name} mode=${input.mode} repo=${input.repositoryFullName} base=${effectiveBaseRevision.slice(0, 12)} kind=${intake.kind}`,
    );

    if (modelsConfig === undefined && input.modelsJsonPath !== undefined) {
      try {
        modelsConfig = await loadPiModelsJson(input.modelsJsonPath);
        collectModelsJsonApiKeyEnvs(modelsConfig);
        registerEnvSecrets(modelsJsonApiKeyEnvs);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
            return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
          }
          return blocked(error.code, error.message);
        }
        throw error;
      }
    }

    const scrubber = turnkeyScrubber;
    const gateEnvName = input.credentialEnvMap?.gate ?? 'LOOPWRIGHT_GATE_SIGNING_SECRET';
    const gateAuthEnvName = input.credentialEnvMap?.gateAuth ?? 'LOOPWRIGHT_GATE_AUTH_TOKEN';
    const publicationEnvName = input.credentialEnvMap?.publication ?? 'LOOPWRIGHT_PUBLICATION_SIGNING_SECRET';
    const publicationAuthEnvName = input.credentialEnvMap?.publicationAuth ?? 'LOOPWRIGHT_PUBLICATION_AUTH_TOKEN';
    const localCmdGateEnvName = input.credentialEnvMap?.localCommandGate ?? DEFAULT_LOCAL_COMMAND_GATE_ENV;
    registerEnvSecrets([gateEnvName, gateAuthEnvName, publicationEnvName, publicationAuthEnvName, localCmdGateEnvName]);

    const hasHostRoleOverrides = input.provider !== undefined
      || input.model !== undefined
      || input.thinking !== undefined
      || input.api !== undefined
      || input.baseUrl !== undefined;
    const roleSelection: HostRoleSelection | undefined = hasHostRoleOverrides
      ? {
        provider: input.provider,
        model: input.model,
        thinking: input.thinking,
        api: input.api,
        baseUrl: input.baseUrl,
      }
      : undefined;

    const isAutoNoChange = input.mode === 'auto' && autoCheckOnlyNoChangeReason !== null;
    const effectiveCompileMode: 'candidate' | 'no-change' = (input.mode === 'no-change' || isAutoNoChange)
      ? 'no-change'
      : 'candidate';

    const needsNativePublicationEndpoint = manifest.spec.publication.mode === 'pull_request'
      && input.publicationEndpoint === undefined
      && effectiveCompileMode === 'candidate';
    const DRY_RUN_PUBLICATION_SENTINEL_URL = 'http://127.0.0.1:65535/loopwright-dry-run-publication';

    let activeGateEndpoints: readonly HostGateEndpointPlan[] = input.gateEndpoints ?? [];
    let activePublicationEndpoint: HostPublicationEndpointPlan | null = input.publicationEndpoint ?? (
      input.dryRun === true && needsNativePublicationEndpoint
        ? {
          id: 'dry-run-publication',
          url: DRY_RUN_PUBLICATION_SENTINEL_URL,
          signingCredentialRef: 'taskpack-publication-signing',
        }
        : null
    );
    let mcpRegistry: HostMcpRegistry | undefined;

    let baselineAlignmentResult: BaselineAlignmentResult | undefined;
    let enableBaselineConflictGate = false;
    let extractedConflictPaths: readonly string[] | undefined;

    let trackedSourceTokenEnvNames: readonly string[] = input.providerTokenEnv !== undefined
      ? [input.providerTokenEnv]
      : [];
    const loggedMemoryWarnings = new Set<string>();
    const buildBindings = (candidate?: ResolvedModelCandidate): HostTaskpackBindings => {
      const externalMcpTools = mcpRegistry !== undefined && mcpRegistry.toolNames.length > 0
        ? mcpRegistry.toolNames
        : undefined;
      const externalMcpToolSchemas = mcpRegistry !== undefined && externalMcpTools !== undefined
        ? mcpRegistry.toolSchemasFor(externalMcpTools)
        : undefined;
      const acceptanceCheckIds = [
        ...manifest.spec.verification.localChecks.map(c => c.id),
        ...manifest.spec.verification.externalGates.map(g => g.id),
      ];
      const baseGeneratedPrompt = buildDefaultAuthorPrompt({
        mode: effectiveCompileMode,
        repositoryFullName: input.repositoryFullName,
        upstreamRecords: effectiveUpstreamRecords,
        openManagedPr,
        reviseGuidance,
        ...(stagedRepair !== undefined ? { workflowRunDiagnostic: stagedRepair.promptSummary } : {}),
        externalMcpTools,
        acceptanceCheckIds,
        runtimeEnv,
        scrubber,
      });
      const wsManifestText = preflightResult !== undefined && preflightResult.workspaceResources.length > 0
        ? formatWorkspaceResourcesManifest(preflightResult.workspaceResources, preflightResult.stagedDir, scrubber)
        : undefined;
      const authorPrompt = input.authorPrompt ?? (
        wsManifestText !== undefined && wsManifestText.length > 0
          ? `${baseGeneratedPrompt}\n\n${wsManifestText}`
          : baseGeneratedPrompt
      );
      return {
        mode: effectiveCompileMode,
        ...(isAutoNoChange ? { checkOnlyNoChange: true } : {}),
        hostPolicy,
        repository: input.repositoryFullName,
        repositoryRoot: input.repositoryRoot,
        taskpackPath: effectiveTaskpackPath,
        baseRevision: effectiveBaseRevision,
        sourceRevision: effectiveSourceRevision,
        baselineAlignment: effectiveBaselineConfig,
        ...(baselineAlignmentResult !== undefined ? { baselineAlignmentResult } : {}),
        ...(baselineAlignmentResult?.conflictResource !== null && baselineAlignmentResult?.conflictResource !== undefined
          ? { baselineConflictResource: baselineAlignmentResult.conflictResource }
          : {}),
        ...(enableBaselineConflictGate ? { enableBaselineConflictGate: true } : {}),
        upstreamRecords: effectiveUpstreamRecords,
        targetMatrix: effectiveTargetMatrix ?? manifest.spec.target?.matrix ?? null,
        roleSelection,
        ...(candidate !== undefined ? { candidateIndex: candidate.manifestIndex } : {}),
        allowManifestCustomBaseUrl: input.allowManifestCustomBaseUrl,
        modelsJsonPath: input.modelsJsonPath,
        ...(modelsConfig !== undefined ? { modelsConfig } : {}),
        runtimeOptions: {},
        budgets: input.budgets ?? DEFAULT_HOST_BUDGETS,
        limits: explicitLimitsOverride,
        envLimits: envLimitsFallback,
        ...(externalMcpTools !== undefined ? { externalMcpTools } : {}),
        ...(externalMcpToolSchemas !== undefined ? { externalMcpToolSchemas } : {}),
        gateEndpoints: activeGateEndpoints,
        publicationEndpoint: activePublicationEndpoint,
        credentialEnvMap: {
          ...(input.credentialEnvMap ?? {}),
          ...(candidate !== undefined
            ? {
              byProvider: {
                ...(input.credentialEnvMap?.byProvider ?? {}),
                [candidate.selection.provider]: candidate.providerEnvName,
              },
            }
            : {}),
          provider: candidate !== undefined
            ? candidate.providerEnvName
            : (input.credentialEnvMap?.provider ?? input.providerTokenEnv),
          gate: gateEnvName,
          gateAuth: gateAuthEnvName,
          publication: publicationEnvName,
          publicationAuth: publicationAuthEnvName,
          localCommandGate: localCmdGateEnvName,
        },
        ...(trackedSourceTokenEnvNames.length > 0 ? { sourceTokenEnvNames: trackedSourceTokenEnvNames } : {}),
        resourceVersion: input.resourceVersion,
        authorPrompt,
        preflightPromptResources: (() => {
          const combined = [
            ...(preflightResult?.promptResources ?? []),
            ...(stagedRepair !== undefined ? [stagedRepair.preflightDocumentResource] : []),
          ];
          return combined.length > 0 ? combined : undefined;
        })(),
        preflightWorkspaceResources: preflightResult?.workspaceResources,
        scrubber,
        onMemoryWarning: message => {
          if (!loggedMemoryWarnings.has(message)) {
            loggedMemoryWarnings.add(message);
            emitProgress?.(`memory: ${message}`);
          }
        },
      };
    };

    const realRunRoot = await realpath(input.runRoot);
    const realRepositoryRoot = await realpath(input.repositoryRoot);
    if (insideRoot(realRunRoot, realRepositoryRoot)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'run root must live outside the target repository checkout');
    }

    if (isAutoNoChange) {
      let checkOnlyCandidate: ResolvedModelCandidate | undefined;
      try {
        const resolved = resolveTaskpackModelCandidates(manifest, buildBindings(), {
          modelsConfig,
          env: runtimeEnv,
          explicitProviderTokenEnv: input.providerTokenEnv,
          scrubber,
        });
        checkOnlyCandidate = resolved[0];
      } catch (error) {
        if (error instanceof GitHubAppError && error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
          return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
        }
        checkOnlyCandidate = undefined;
      }
      const ncForbiddenEnvNames = new Set<string>([
        ...Object.values(STANDARD_PI_PROVIDER_ENV),
        ...(checkOnlyCandidate !== undefined
          ? [
            checkOnlyCandidate.providerEnvName,
            ...(checkOnlyCandidate.sourceTokenEnvName !== undefined ? [checkOnlyCandidate.sourceTokenEnvName] : []),
          ]
          : []),
        ...(manifest.spec.roles?.map(role => resolveDefaultProviderTokenEnv(role.provider, { env: runtimeEnv })) ?? []),
        ...(input.providerTokenEnv !== undefined ? [input.providerTokenEnv] : []),
        ...(input.credentialEnvMap?.provider !== undefined ? [input.credentialEnvMap.provider] : []),
        ...modelsJsonApiKeyEnvs,
        gateEnvName,
        publicationEnvName,
        publicationAuthEnvName,
        localCmdGateEnvName,
        ...hostGateCredentialEnvs,
        ...decisionApiKeyEnvs,
        ...manifestSecretEnvs,
        ...collectMcpReferencedEnvNames(effectiveMcpDecls),
        ...webReferencedEnvs,
      ]);
      trackedSourceTokenEnvNames = [...ncForbiddenEnvNames];

      let checkOnlyCompiled: Awaited<ReturnType<typeof compileDeclarativeTaskpack>>;
      try {
        checkOnlyCompiled = await compileDeclarativeTaskpack(manifest, buildBindings(checkOnlyCandidate));
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
            return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
          }
          return blocked(error.code, error.message);
        }
        throw error;
      }
      let ncLocalGateServer: LocalCommandGateServer | undefined;
      const ncEphemeralEnv: Record<string, string> = {};
      try {
        const ncCommandGates = checkOnlyCompiled.localCommandGates ?? [];
        const hasExplicitLocalEndpoint = (input.gateEndpoints ?? []).some(plan => plan.id === LOCAL_COMMAND_GATE_ENDPOINT_ID);
        if (
          turnkeyEnabled
          && input.delegate === undefined
          && ncCommandGates.length > 0
          && !hasExplicitLocalEndpoint
        ) {
          try {
            ncLocalGateServer = await startLocalCommandGateServer({
              runRoot: realRunRoot,
              repositoryRoot: realRepositoryRoot,
              gates: ncCommandGates,
              hostPolicy,
              runtimeEnv,
              readOnlyGitHubToken: githubToken,
              scrubber,
              forbiddenEnvNames: ncForbiddenEnvNames,
              checkStagedDir: preflightResult?.checkStagedDir,
              onLog: emitProgress,
            });
          } catch (error) {
            if (error instanceof GitHubAppError) {
              if (error.code === 'ACTION_INPUT_INVALID') {
                return blocked(scrubber.scrub(error.message));
              }
              return blocked(error.code, scrubber.scrub(error.message));
            }
            throw error;
          }
          activeGateEndpoints = [...activeGateEndpoints, ncLocalGateServer.endpointPlan];
          ncEphemeralEnv[localCmdGateEnvName] = ncLocalGateServer.signingSecret;
          try {
            checkOnlyCompiled = await compileDeclarativeTaskpack(manifest, buildBindings(checkOnlyCandidate));
          } catch (error) {
            if (error instanceof GitHubAppError) {
              if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
                return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
              }
              return blocked(error.code, error.message);
            }
            throw error;
          }
        }
        const trustedDirectory = join(realRunRoot, `lw-action-nc-${process.pid}-${Date.now().toString(36)}`);
        const registryDirectory = join(trustedDirectory, 'registry');
        const configDirectory = join(trustedDirectory, 'config');
        await mkdir(registryDirectory, { recursive: true });
        await mkdir(configDirectory, { recursive: true });
        await chmod(trustedDirectory, 0o700);
        await chmod(registryDirectory, 0o700);
        await chmod(configDirectory, 0o700);
        const registryPath = join(registryDirectory, 'registry.yaml');
        const configPath = join(configDirectory, 'config.yaml');
        const configBytes = Buffer.from(serializePrettyYaml(checkOnlyCompiled.config), 'utf8');
        assertCleanArtifact(checkOnlyCompiled.registryBytes, scrubber, '/registry');
        assertCleanArtifact(configBytes, scrubber, '/config');
        for (const resource of checkOnlyCompiled.instructionResources ?? []) {
          assertCleanArtifact(resource.bytes, scrubber, `/resources/${resource.id}`);
        }
        await writeFile(registryPath, checkOnlyCompiled.registryBytes, { mode: 0o600 });
        await writeFile(configPath, configBytes, { mode: 0o600 });
        await chmod(registryPath, 0o600);
        await chmod(configPath, 0o600);
        if (checkOnlyCompiled.instructionResources !== undefined && checkOnlyCompiled.instructionResources.length > 0) {
          await stageCompiledInstructionResources(registryDirectory, checkOnlyCompiled.instructionResources);
        }
        const writtenNoChange: WrittenCompiledTaskpack = {
          ...checkOnlyCompiled,
          configBytes,
          trustedDirectory,
          registryPath,
          configPath,
        };
        const ncDelegate = input.delegate ?? (turnkeyEnabled
          ? createTurnkeyCycleDelegate({
            runId: input.runId,
            repositoryRoot: realRepositoryRoot,
            runtimeEnv,
            ephemeralEnv: ncEphemeralEnv,
            scrubber,
            policyProfile: 'github',
            allowWorkflowWrites: writtenNoChange.allowWorkflowWrites,
            openHostSessionAdapter: input.openHostSessionAdapter,
            onLog: emitProgress,
          })
          : undefined);
        const ncOutcome = (input.dryRun === true || ncDelegate === undefined)
          ? null
          : await ncDelegate(writtenNoChange);
        return {
          kind: 'no_change',
          reason: autoCheckOnlyNoChangeReason!,
          taskpack: writtenNoChange,
          delegateOutcome: ncOutcome === null ? null : { ok: ncOutcome.ok, detail: scrubber.scrub(ncOutcome.detail) },
        };
      } finally {
        if (ncLocalGateServer !== undefined) {
          await ncLocalGateServer.close().catch(() => undefined);
        }
      }
    }

    // Pre-probe 3-way baseline alignment: runs STRICTLY BEFORE model candidate probing (`selectHealthyModelCandidate`)!
    if (
      input.dryRun !== true
      && effectiveCompileMode === 'candidate'
      && effectiveSourceRevision !== effectiveBaseRevision
      && (existsSync(join(realRepositoryRoot, '.git')) || effectiveBaselineConfig.policy !== 'off')
    ) {
      try {
        baselineAlignmentResult = await alignBaselineRevisions({
          repositoryRoot: realRepositoryRoot,
          baseRevision: effectiveBaseRevision,
          sourceRevision: effectiveSourceRevision,
          manifest,
          taskpackPath: effectiveTaskpackPath,
          policyProfile: 'github',
          hostPolicy,
          extraProtectedPaths: suiteExtraProtectedPaths,
          baselineAlignment: effectiveBaselineConfig,
          scrubber,
          scratchRoot: realRunRoot,
          onLog: emitProgress,
        });
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, scrubber.scrub(error.message));
        }
        throw error;
      }

      if (baselineAlignmentResult.status === 'blocked') {
        const conflictDetail = scrubber.scrub(baselineAlignmentResult.detail || baselineAlignmentResult.reason);
        input.onTurnkeyReport?.({
          manifest,
          scrubber,
          report: {
            runId: normalizeControllerRunId(input.runId),
            status: 'blocked',
            reasonCode: BASELINE_CONFLICT_REASON,
            detail: conflictDetail,
            discovery: intake.kind === 'discover'
              ? { disposition: intake.disposition, ...(intake.disposition === 'ready' ? { updatesCount: intake.updates.length } : {}) }
              : null,
            scrub: text => scrubber.scrub(text),
          },
        });
        return blocked(BASELINE_CONFLICT_REASON, conflictDetail);
      }

      enableBaselineConflictGate = baselineAlignmentResult.conflictResource !== null
        || baselineAlignmentResult.disposition === 'unmerged_off';
      extractedConflictPaths = baselineAlignmentResult.conflictResource?.extractedPaths;
    }

    const roleProviderEnvNames: string[] = [];
    if (manifest.spec.roles !== undefined && manifest.spec.roles.length > 0) {
      try {
        for (const [roleIdx, role] of manifest.spec.roles.entries()) {
          const normalizedProvider = role.provider.trim().toLowerCase();
          if (isOAuthOnlyPiProvider(normalizedProvider) || normalizedProvider === 'antigravity' || normalizedProvider === 'pi-oauth') {
            throw new GitHubAppError(
              'PROVIDER_OAUTH_UNSUPPORTED',
              `Pi provider "${role.provider}" uses OAuth or CLI login, which Loopwright refuses; configure a token-authenticated Pi provider`,
              `/spec/roles/${roleIdx}/provider`,
            );
          }
          if (role.thinking !== undefined && !(PI_THINKING_LEVELS as readonly string[]).includes(role.thinking)) {
            throw new GitHubAppError(
              'TASKPACK_MANIFEST_INVALID',
              `spec.roles[].thinking must be one of ${PI_THINKING_LEVELS.join(', ')}`,
              `/spec/roles/${roleIdx}/thinking`,
            );
          }
          const roleBindings: HostTaskpackBindings = {
            ...buildBindings(),
            candidateIndex: undefined,
            roleSelection: {
              provider: role.provider,
              model: role.model,
              ...(role.thinking !== undefined ? { thinking: role.thinking as NonNullable<HostRoleSelection['thinking']> } : {}),
            },
          };
          const { selection, apiKeyEnv } = resolveTaskpackModelSelection(manifest, roleBindings, modelsConfig);
          const modelsJsonApiKeyEnv = modelsConfig?.providers.get(selection.provider)?.apiKeyEnv;
          roleProviderEnvNames.push(resolveDefaultProviderTokenEnv(selection.provider, {
            modelsJsonApiKeyEnv,
            manifestApiKeyEnv: apiKeyEnv,
            env: runtimeEnv,
          }));
        }
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
            return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
          }
          return blocked(error.code, error.message);
        }
        throw error;
      }
    }

    let candidates: readonly ResolvedModelCandidate[];
    try {
      const firstRole = manifest.spec.roles?.[0];
      const candidateBaseBindings = (manifest.spec.models === undefined && firstRole !== undefined && roleSelection === undefined)
        ? {
          ...buildBindings(),
          roleSelection: {
            provider: firstRole.provider,
            model: firstRole.model,
            ...(firstRole.thinking !== undefined ? { thinking: firstRole.thinking as NonNullable<HostRoleSelection['thinking']> } : {}),
          },
        }
        : buildBindings();
      candidates = resolveTaskpackModelCandidates(manifest, candidateBaseBindings, {
        modelsConfig,
        env: runtimeEnv,
        explicitProviderTokenEnv: input.providerTokenEnv,
        scrubber,
      });
    } catch (error) {
      if (error instanceof GitHubAppError) {
        if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
          return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
        }
        return blocked(error.code, error.message);
      }
      throw error;
    }

    const forbiddenCommandEnvNames = new Set<string>([
      ...candidates.flatMap(candidate => [
        candidate.providerEnvName,
        ...(candidate.sourceTokenEnvName !== undefined ? [candidate.sourceTokenEnvName] : []),
      ]),
      ...roleProviderEnvNames,
      ...(manifest.spec.roles?.map(role => resolveDefaultProviderTokenEnv(role.provider, { env: runtimeEnv })) ?? []),
      ...(input.providerTokenEnv !== undefined ? [input.providerTokenEnv] : []),
      ...(input.credentialEnvMap?.provider !== undefined ? [input.credentialEnvMap.provider] : []),
      ...modelsJsonApiKeyEnvs,
      gateEnvName,
      gateAuthEnvName,
      publicationEnvName,
      publicationAuthEnvName,
      localCmdGateEnvName,
      ...hostGateCredentialEnvs,
      ...decisionApiKeyEnvs,
      ...manifestSecretEnvs,
      ...collectMcpReferencedEnvNames(effectiveMcpDecls),
      ...webReferencedEnvs,
    ]);
    trackedSourceTokenEnvNames = [...forbiddenCommandEnvNames];

    if (
      input.dryRun !== true
      && effectiveCompileMode === 'candidate'
      && !(input.gateEndpoints ?? []).some(plan => plan.id === LOCAL_COMMAND_GATE_ENDPOINT_ID)
    ) {
      try {
        await validateManifestCommandToolchainPaths(manifest, realRepositoryRoot, hostPolicy.allowPrivileged === true);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, scrubber.scrub(error.message));
        }
        throw error;
      }
    }

    const effectiveExternalGateEnvs = new Set<string>([
      gateEnvName,
      gateAuthEnvName,
      ...collectHostGateCredentialEnvNames({
        credentialEnvMap: input.credentialEnvMap !== undefined
          ? { ...input.credentialEnvMap, localCommandGate: undefined }
          : undefined,
        gateEndpoints: activeGateEndpoints.filter(ep => ep.id !== LOCAL_COMMAND_GATE_ENDPOINT_ID),
      }),
    ]);
    const effectiveMcpExcludedGateEnvs = new Set<string>([
      ...effectiveExternalGateEnvs,
      localCmdGateEnvName,
    ]);

    for (const candidate of candidates) {
      const candidateEnvs = [
        candidate.providerEnvName,
        ...(candidate.sourceTokenEnvName !== undefined ? [candidate.sourceTokenEnvName] : []),
      ];
      for (const envName of candidateEnvs) {
        if (effectiveExternalGateEnvs.has(envName)) {
          return {
            kind: 'refused',
            code: 'TASKPACK_HOST_BINDING_INVALID',
            reason: scrubber.scrub(`provider credential environment variable "${envName}" must not overlap a host external gate credential`),
          };
        }
      }
    }

    let currentPos = 0;
    const accumulatedProbeAttempts: import('@loopwright/taskpack').ModelCandidateProbeAttempt[] = [];
    if (input.dryRun !== true && candidates.length >= 2) {
      try {
        const selected = await selectHealthyModelCandidate(candidates, {
          fetchImpl: input.probeFetch,
          totalTimeoutMs: input.probeTimeoutMs,
          scrubber,
        });
        currentPos = selected.index;
        accumulatedProbeAttempts.push(...selected.attempts);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          return blocked(error.code, error.message);
        }
        throw error;
      }
    }
    let activeTokenPool: ProviderTokenPool | undefined = buildCandidateTokenPool(candidates, currentPos, {
      probeAttempts: accumulatedProbeAttempts,
      scrubber,
    });

    let localGateServer: LocalCommandGateServer | undefined;
    let publisherServer: NativePullRequestPublisherServer | undefined;
    let lastTurnkeySummary: TurnkeyCycleAttemptSummary | undefined;

    try {
      const ephemeralEnv: Record<string, string> = {};
      const webEnabled = isWebEnabled(manifest.spec.web);
      if (turnkeyEnabled && input.delegate === undefined) {
        if (effectiveMcpDecls.length > 0 || webEnabled) {
          if (webEnabled) {
            for (const webEnv of webReferencedEnvs) {
              if (effectiveMcpExcludedGateEnvs.has(webEnv)) {
                return {
                  kind: 'refused',
                  code: 'TASKPACK_HOST_BINDING_INVALID',
                  reason: scrubber.scrub(`spec.web.search.apiKeyEnv "${webEnv}" conflicts with host gate credential binding`),
                };
              }
            }
          }
          let resolvedMcpConfigs: readonly ExternalMcpServerConfig[] = [];
          if (effectiveMcpDecls.length > 0) {
            try {
              resolvedMcpConfigs = resolveExternalMcpConfigs({
                declarations: effectiveMcpDecls,
                runtimeEnv,
                githubToken,
                allowLoopbackHttp: input.allowManifestCustomBaseUrl === true,
                scrubber,
                excludedEnvNames: effectiveMcpExcludedGateEnvs,
              });
            } catch (error) {
              if (error instanceof GitHubAppError) {
                if (error.code === 'MCP_AUTHENTICATION_REQUIRED') {
                  return { kind: 'refused', code: 'MCP_AUTHENTICATION_REQUIRED', reason: scrubber.scrub(error.message) };
                }
                return blocked(error.code, scrubber.scrub(error.message));
              }
              throw error;
            }
          }
          const inProcessServers: InProcessMcpServer[] = [];
          if (webEnabled && manifest.spec.web !== undefined) {
            inProcessServers.push(buildTaskpackWebMcpServer({
              web: manifest.spec.web,
              runtimeEnv,
              scrubber,
              usageReceiptPath: join(realRunRoot, `.lw-web-usage-${normalizeControllerRunId(input.runId)}.json`),
            }));
          }
          if (resolvedMcpConfigs.length > 0 || inProcessServers.length > 0) {
            try {
              mcpRegistry = await HostMcpRegistry.connect(resolvedMcpConfigs, {
                inProcessServers,
                untrustedRoots: [realRepositoryRoot],
                trustedPathEnv: runtimeEnv['PATH'],
                scrub: text => scrubber.scrub(text),
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return blocked('MCP_CONNECTION_FAILED', scrubber.scrub(message));
            }
            for (const srv of mcpRegistry.servers) {
              emitProgress?.(`mcp: connected ${srv.id} (${srv.transport}) — ${srv.toolNames.length} tools`);
            }
          }
        }

        if (needsNativePublicationEndpoint && manifest.spec.publication.mode === 'pull_request') {
          publisherServer = await startNativePullRequestPublisherServer({
            runRoot: realRunRoot,
            repositoryRoot: realRepositoryRoot,
            repositoryFullName: input.repositoryFullName,
            targetBranch: manifest.spec.publication.targetBranch,
            headBranchPrefix: manifest.spec.publication.headBranchPrefix,
            controlRoot: manifest.controlRoot,
            proposalPath: manifest.spec.proposal?.path,
            titleTemplate: manifest.spec.publication.titleTemplate,
            openManagedPr,
            ...(stagedRepair !== undefined ? { repairChain: stagedRepair.publicationContext } : {}),
            ...(hostAuthoredObservedSnapshots.length > 0 ? { hostAuthoredFiles: hostAuthoredObservedSnapshots } : {}),
            remoteUrl: input.gitRemoteUrl,
            apiBaseUrl: effectiveApiBaseUrl,
            gitWriteToken: githubToken,
            gitCommitIdentity,
            fetchImpl: input.probeFetch,
            scrubber,
            extractedConflictPaths,
          });
          activePublicationEndpoint = publisherServer.endpointPlan;
          ephemeralEnv[publicationEnvName] = publisherServer.signingSecret;
          ephemeralEnv[publicationAuthEnvName] = publisherServer.authToken;
        }

        const hasCommandChecks = effectiveCompileMode === 'candidate'
          && (
            manifest.spec.verification.localChecks.some(check => check.implementation === 'command.v1')
            || enableBaselineConflictGate
          );
        if (hasCommandChecks) {
          let preview: Awaited<ReturnType<typeof compileDeclarativeTaskpack>>;
          try {
            preview = await compileDeclarativeTaskpack(manifest, buildBindings(candidates[currentPos]));
          } catch (error) {
            if (error instanceof GitHubAppError) {
              if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
                return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
              }
              if (error.code === 'ACTION_INPUT_INVALID') {
                return blocked(error.message);
              }
              return blocked(error.code, error.message);
            }
            throw error;
          }
          const hasExplicitLocalEndpoint = (input.gateEndpoints ?? []).some(plan => plan.id === LOCAL_COMMAND_GATE_ENDPOINT_ID);
          if (!hasExplicitLocalEndpoint) {
            try {
              localGateServer = await startLocalCommandGateServer({
                runRoot: realRunRoot,
                repositoryRoot: realRepositoryRoot,
                gates: preview.localCommandGates ?? [],
                hostPolicy,
                runtimeEnv,
                readOnlyGitHubToken: githubToken,
                scrubber,
                forbiddenEnvNames: forbiddenCommandEnvNames,
                checkStagedDir: preflightResult?.checkStagedDir,
                extractedConflictPaths: preview.extractedConflictPaths ?? extractedConflictPaths,
                onLog: emitProgress,
              });
            } catch (error) {
              if (error instanceof GitHubAppError) {
                if (error.code === 'ACTION_INPUT_INVALID') {
                  return blocked(scrubber.scrub(error.message));
                }
                return blocked(error.code, scrubber.scrub(error.message));
              }
              throw error;
            }
            activeGateEndpoints = [...activeGateEndpoints, localGateServer.endpointPlan];
            ephemeralEnv[localCmdGateEnvName] = localGateServer.signingSecret;
          }
        }
      }

      const compileAndWriteCandidate = async (candidate: ResolvedModelCandidate, attemptSeq: number): Promise<WrittenCompiledTaskpack> => {
        const compiled = await compileDeclarativeTaskpack(manifest, buildBindings(candidate));
        // The controller loader adds dirname(configPath) to its trust roots and requires every trusted parent
        // directory to be 0o700, so registry and config live in separate owner-only subdirectories.
        const suffix = attemptSeq === 0 ? '' : `-fallback-${attemptSeq}`;
        const trustedDirectory = join(realRunRoot, `lw-action-${process.pid}-${Date.now().toString(36)}${suffix}`);
        const registryDirectory = join(trustedDirectory, 'registry');
        const configDirectory = join(trustedDirectory, 'config');
        await mkdir(registryDirectory, { recursive: true });
        await mkdir(configDirectory, { recursive: true });
        await chmod(trustedDirectory, 0o700);
        await chmod(registryDirectory, 0o700);
        await chmod(configDirectory, 0o700);
        const registryPath = join(registryDirectory, 'registry.yaml');
        const configPath = join(configDirectory, 'config.yaml');
        const configBytes = Buffer.from(serializePrettyYaml(compiled.config), 'utf8');
        await writeFile(registryPath, compiled.registryBytes, { mode: 0o600 });
        await writeFile(configPath, configBytes, { mode: 0o600 });
        await chmod(registryPath, 0o600);
        await chmod(configPath, 0o600);
        if (compiled.instructionResources !== undefined && compiled.instructionResources.length > 0) {
          await stageCompiledInstructionResources(registryDirectory, compiled.instructionResources);
          for (const resource of compiled.instructionResources) {
            assertCleanArtifact(resource.bytes, scrubber, `/resources/${resource.id}`);
          }
        }
        assertCleanArtifact(compiled.registryBytes, scrubber, '/registry');
        assertCleanArtifact(configBytes, scrubber, '/config');
        return {
          ...compiled, configBytes, trustedDirectory, registryPath, configPath,
        };
      };

      let activeCandidate = candidates[currentPos]!;
      let activeTaskpack: WrittenCompiledTaskpack;
      try {
        activeTaskpack = await compileAndWriteCandidate(activeCandidate, 0);
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'PROVIDER_OAUTH_UNSUPPORTED') {
            return { kind: 'refused', code: 'PROVIDER_OAUTH_UNSUPPORTED', reason: error.message };
          }
          if (error.code === 'ACTION_INPUT_INVALID') {
            return blocked(error.message);
          }
          return blocked(error.code, error.message);
        }
        throw error;
      }

      let activeContextWindow = resolveCatalogModel(activeCandidate.selection).record.contextWindow;
      const activeBudgets = activeTaskpack.config.spec.task.spec.budgets;
      emitProgress?.(
        `model: ${activeCandidate.selection.provider}/${activeCandidate.selection.model} (thinking=${activeCandidate.selection.thinking ?? 'off'})`
        + ` — wallTime=${formatDurationMs(activeBudgets.wallTimeMs)}, totalTokens=${formatTokenCount(activeBudgets.totalTokens)}, maxOutputTokens=${formatTokenCount(activeBudgets.perCallOutputTokens)}, contextWindow=${formatTokenCount(activeContextWindow)}`,
      );

      let decisionPort: AdvisoryDecisionPort | undefined;
      try {
        decisionPort = createTaskpackDecisionPort(manifest, {
          runtimeEnv,
          apiKey: input.decisionApiKey,
          transport: input.decisionTransport,
          scrubber,
          hasPinnedRoles: (manifest.spec.roles?.length ?? 0) > 0 || hasHostRoleOverrides,
          excludedEnvNames: effectiveExternalGateEnvs,
        });
      } catch (error) {
        if (error instanceof GitHubAppError) {
          if (error.code === 'TASKPACK_HOST_BINDING_INVALID') {
            return { kind: 'refused', code: 'TASKPACK_HOST_BINDING_INVALID', reason: scrubber.scrub(error.message) };
          }
          return blocked(error.code, scrubber.scrub(error.message));
        }
        throw error;
      }
      const stepMcpMetadata = mcpRegistry?.servers.map(srv => ({
        id: srv.id,
        transport: srv.transport,
        toolNames: srv.toolNames,
      }));

      const effectiveDelegate = input.delegate ?? (turnkeyEnabled
        ? createTurnkeyCycleDelegate({
          runId: input.runId,
          repositoryRoot: realRepositoryRoot,
          runtimeEnv,
          ephemeralEnv,
          resolveTokenPool: () => activeTokenPool,
          scrubber,
          mcpRegistry,
          mcpServers: stepMcpMetadata,
          decisions: decisionPort,
          policyProfile: 'github',
          allowWorkflowWrites: activeTaskpack.allowWorkflowWrites,
          openHostSessionAdapter: input.openHostSessionAdapter,
          onLog: emitProgress,
          onAttemptSettled: summary => {
            lastTurnkeySummary = summary;
          },
        })
        : undefined);

      const reportMcpServers: readonly ReportMcpServerInfo[] | undefined = mcpRegistry?.servers.map((srv): ReportMcpServerInfo => ({
        id: srv.id,
        transport: srv.transport,
        toolCount: srv.toolNames.length,
        status: 'connected',
      }));

      if (input.dryRun === true || effectiveDelegate === undefined) {
        input.onTurnkeyReport?.({
          manifest,
          scrubber,
          report: {
            runId: normalizeControllerRunId(input.runId),
            status: input.dryRun === true ? 'dry_run' : 'compiled',
            discovery: intake.kind === 'discover'
              ? { disposition: intake.disposition, ...(intake.disposition === 'ready' ? { updatesCount: intake.updates.length } : {}) }
              : null,
            model: {
              provider: activeCandidate.selection.provider,
              model: activeCandidate.selection.model,
              thinking: activeCandidate.selection.thinking ?? null,
              contextWindow: activeContextWindow,
            },
            ...(reportMcpServers !== undefined && reportMcpServers.length > 0 ? { mcpServers: reportMcpServers } : {}),
            scrub: text => scrubber.scrub(text),
          },
        });
        return { kind: 'compiled', manifest, intake, taskpack: activeTaskpack, delegateOutcome: null };
      }

      let attemptSeq = 0;
      let lastOutcome = await invokeDelegateForCandidate(activeCandidate, activeTaskpack, effectiveDelegate);
      if (candidates.length === 1 && shouldRotateModelCandidate(lastOutcome)) {
        const elapsedEntrypointMs = Math.max(0, Math.round(performance.now() - entrypointStartedMs));
        const configuredWallTimeMs = activeTaskpack.config.spec.task.spec.budgets.wallTimeMs;
        const minReserveMs = Math.min(60_000, Math.floor(configuredWallTimeMs / 4));
        if (elapsedEntrypointMs + minReserveMs < configuredWallTimeMs) {
          attemptSeq += 1;
          emitProgress?.(
            `model: retrying primary candidate #${attemptSeq} after transient provider failure (${activeCandidate.selection.provider}/${activeCandidate.selection.model}, contextWindow=${formatTokenCount(activeContextWindow)})`,
          );
          activeTaskpack = await compileAndWriteCandidate(activeCandidate, attemptSeq);
          lastOutcome = await invokeDelegateForCandidate(activeCandidate, activeTaskpack, effectiveDelegate);
        }
      } else {
        while (shouldRotateModelCandidate(lastOutcome) && currentPos + 1 < candidates.length) {
          const remaining = candidates.slice(currentPos + 1);
          let nextSelected;
          try {
            nextSelected = await selectHealthyModelCandidate(remaining, {
              fetchImpl: input.probeFetch,
              totalTimeoutMs: input.probeTimeoutMs,
              forceProbe: true,
              scrubber,
            });
          } catch {
            lastOutcome = {
              ok: false,
              detail: scrubber.scrub(`${lastOutcome.detail}; remaining model fallback candidates failed readiness probe`),
            };
            break;
          }
          accumulatedProbeAttempts.push({
            index: activeCandidate.index,
            provider: activeCandidate.selection.provider,
            model: activeCandidate.selection.model,
            api: activeCandidate.selection.api,
            ok: false,
            status: null,
            reason: scrubber.scrub(lastOutcome.detail).slice(0, 160),
          });
          accumulatedProbeAttempts.push(...nextSelected.attempts);
          currentPos = currentPos + 1 + nextSelected.index;
          activeCandidate = candidates[currentPos]!;
          activeTokenPool = buildCandidateTokenPool(candidates, currentPos, {
            probeAttempts: accumulatedProbeAttempts,
            scrubber,
          });
          activeContextWindow = resolveCatalogModel(activeCandidate.selection).record.contextWindow;
          attemptSeq += 1;
          emitProgress?.(
            `model: rotating to fallback #${attemptSeq} (${activeCandidate.selection.provider}/${activeCandidate.selection.model}, contextWindow=${formatTokenCount(activeContextWindow)})`,
          );
          activeTaskpack = await compileAndWriteCandidate(activeCandidate, attemptSeq);
          lastOutcome = await invokeDelegateForCandidate(activeCandidate, activeTaskpack, effectiveDelegate);
        }
      }

      const settledRunId = lastTurnkeySummary?.attemptRunId ?? normalizeControllerRunId(input.runId);
      let memorySummary: TurnkeyMemorySummary | undefined;
      if (lastTurnkeySummary !== undefined || existsSync(join(realRunRoot, settledRunId, 'run.json'))) {
        const memoryTargetCell = effectiveTargetMatrix !== undefined
          ? (effectiveTargetMatrix !== null && effectiveTargetMatrix.length === 1 ? effectiveTargetMatrix[0]! : null)
          : undefined;
        try {
          const publishedCandidate = publisherServer?.getLastPublishedPullRequest() ?? null;
          memorySummary = await finalizeAndPublishTurnkeyMemory({
            runRoot: realRunRoot,
            runId: settledRunId,
            repositoryRoot: realRepositoryRoot,
            repositoryFullName: input.repositoryFullName,
            manifest,
            taskpackPath: effectiveTaskpackPath,
            baseRevision: effectiveBaseRevision,
            upstreamRecords: effectiveUpstreamRecords,
            ...(memoryTargetCell !== undefined ? { targetMatrix: memoryTargetCell } : {}),
            ...(publishedCandidate !== null && publishedCandidate.runId === settledRunId
              ? { candidatePublication: publishedCandidate }
              : {}),
            remoteUrl: input.gitRemoteUrl,
            apiBaseUrl: effectiveApiBaseUrl,
            githubToken,
            gitCommitIdentity,
            fetchImpl: input.probeFetch,
            runtimeEnv,
            scrubber,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          let fallbackDirectory = manifest.spec.memory.directory;
          try {
            fallbackDirectory = resolveTaskpackMemoryLocation(manifest, effectiveTaskpackPath).memoryDirectory;
          } catch {
            // keep declared directory when location resolution itself failed
          }
          memorySummary = Object.freeze({
            status: 'failed',
            directory: fallbackDirectory,
            proposalId: null,
            entryCount: 0,
            rebased: false,
            branchName: null,
            pullRequestUrl: null,
            pullRequestNumber: null,
            reason: scrubber.scrub(message),
          });
        }
        emitProgress?.(
          `memory: ${memorySummary.status} (${memorySummary.entryCount} entries`
          + `${memorySummary.pullRequestUrl ? `, pr=${memorySummary.pullRequestUrl}` : ''}`
          + `${memorySummary.reason ? ` — ${memorySummary.reason}` : ''})`,
        );
      }

      input.onTurnkeyReport?.({
        manifest,
        scrubber,
        ...(memorySummary !== undefined ? { memory: memorySummary } : {}),
        report: {
          runId: settledRunId,
          status: lastTurnkeySummary?.status ?? (lastOutcome.ok ? 'passed' : 'failed'),
          reasonCode: lastTurnkeySummary?.reasonCode ?? null,
          detail: !lastOutcome.ok ? (lastTurnkeySummary?.detail ?? lastOutcome.detail) : null,
          discovery: intake.kind === 'discover'
            ? { disposition: intake.disposition, ...(intake.disposition === 'ready' ? { updatesCount: intake.updates.length } : {}) }
            : null,
          checks: lastTurnkeySummary?.checks,
          model: {
            provider: activeCandidate.selection.provider,
            model: activeCandidate.selection.model,
            thinking: activeCandidate.selection.thinking ?? null,
            contextWindow: activeContextWindow,
            tokenRotations: attemptSeq,
          },
          ...(reportMcpServers !== undefined && reportMcpServers.length > 0 ? { mcpServers: reportMcpServers } : {}),
          usage: lastTurnkeySummary?.usage ?? null,
          elapsedMs: lastTurnkeySummary?.elapsedMs ?? null,
          externalUrl: lastTurnkeySummary?.externalUrl ?? null,
          ...(lastTurnkeySummary?.runEval !== undefined && lastTurnkeySummary.runEval !== null
            ? { runEval: lastTurnkeySummary.runEval }
            : {}),
          scrub: text => scrubber.scrub(text),
        },
      });

      return {
        kind: 'compiled',
        manifest,
        intake,
        taskpack: activeTaskpack,
        delegateOutcome: { ok: lastOutcome.ok, detail: scrubber.scrub(lastOutcome.detail) },
        ...(memorySummary !== undefined ? { memory: memorySummary } : {}),
      };
    } finally {
      await mcpRegistry?.close().catch(() => undefined);
      await localGateServer?.close().catch(() => undefined);
      await publisherServer?.close().catch(() => undefined);
    }
  } finally {
    await preflightResult?.cleanup().catch(() => undefined);
  }
}

function eventNameIsTrigger(eventName: string): boolean {
  return eventName === 'schedule'
    || eventName === 'workflow_dispatch'
    || eventName === 'repository_dispatch'
    || eventName === 'release'
    || eventName === 'pull_request'
    || eventName === 'push'
    || eventName === 'workflow_run';
}

async function discoverGitHubAppBrokerContext(options: {
  readonly input: TurnkeyActionEntrypointInput;
  readonly runtimeEnv: NodeJS.ProcessEnv;
  readonly taskpackName: string;
  readonly effectiveApiBaseUrl: string | undefined;
  readonly effectiveInstallationId: number;
  readonly effectiveRepositoryId: number;
  readonly resolveAppSlug: boolean;
  readonly scrubber: SecretScrubber;
}): Promise<
  | {
      readonly ok: true;
      readonly appId: number;
      readonly broker: InstallationTokenBroker;
      readonly tenant: TenantIdentity;
      readonly appSlug?: string | undefined;
    }
  | { readonly ok: false; readonly code: string; readonly detail: string }
> {
  const effectiveAppIdRaw = options.input.githubAppId ?? options.runtimeEnv['INPUT_GITHUB-APP-ID']?.trim();
  const effectiveAppKey = (options.input.githubAppPrivateKey ?? options.runtimeEnv['INPUT_GITHUB-APP-PRIVATE-KEY'])?.trim();
  const rawAppIdStr = effectiveAppIdRaw !== undefined ? String(effectiveAppIdRaw).trim() : '';
  const parsedAppId = /^\d+$/.test(rawAppIdStr) ? Number.parseInt(rawAppIdStr, 10) : Number.NaN;
  if (!Number.isSafeInteger(parsedAppId) || parsedAppId <= 0 || effectiveAppKey === undefined || effectiveAppKey.length === 0) {
    return {
      ok: false,
      code: 'ACTION_INPUT_INVALID',
      detail: 'GitHub App broker mode requires a positive integer appId and PEM private key',
    };
  }
  options.scrubber.register(effectiveAppKey);

  const payloadObj = isPlainRecord(options.input.eventPayload) ? options.input.eventPayload : undefined;
  const installationObj = readObject(payloadObj, 'installation');
  const payloadInstId = readNumber(installationObj, 'id');
  let appSlug: string | undefined = typeof installationObj?.['app_slug'] === 'string'
    && installationObj['app_slug'].trim().length > 0
    ? installationObj['app_slug'].trim()
    : undefined;
  const payloadRepoId = readNumber(readObject(payloadObj, 'repository'), 'id');
  const envInstRaw = (options.input.githubAppInstallationId ?? options.runtimeEnv['INPUT_GITHUB-APP-INSTALLATION-ID'])?.toString().trim();
  const envInstId = envInstRaw !== undefined && /^\d+$/.test(envInstRaw) ? Number.parseInt(envInstRaw, 10) : undefined;
  const envRepoIdRaw = options.runtimeEnv['GITHUB_REPOSITORY_ID']?.trim();
  const envRepoId = envRepoIdRaw !== undefined && /^\d+$/.test(envRepoIdRaw) ? Number.parseInt(envRepoIdRaw, 10) : undefined;
  let resolvedInstId = (options.effectiveInstallationId > 0 ? options.effectiveInstallationId : undefined)
    ?? envInstId
    ?? (payloadInstId !== null && payloadInstId > 0 ? payloadInstId : undefined);
  const resolvedRepoId = (options.effectiveRepositoryId > 0 ? options.effectiveRepositoryId : undefined)
    ?? envRepoId
    ?? (payloadRepoId !== null && payloadRepoId > 0 ? payloadRepoId : undefined);

  let apiBaseUrl: string;
  try {
    apiBaseUrl = validateGitHubApiBaseUrl(
      options.effectiveApiBaseUrl ?? options.runtimeEnv['GITHUB_API_URL'],
      'TOKEN_BROKER_CONFIG_INVALID',
    );
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return { ok: false, code: error.code, detail: error.message };
    }
    throw error;
  }

  const fetchImpl = options.input.probeFetch ?? globalThis.fetch;
  let cachedJwt: string | undefined;
  const getAppJwt = (): string => {
    if (cachedJwt === undefined) {
      cachedJwt = createGitHubAppJwt({
        appId: parsedAppId,
        privateKeyPem: effectiveAppKey,
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      options.scrubber.register(cachedJwt);
    }
    return cachedJwt;
  };

  if (resolvedInstId === undefined) {
    const repoFullName = options.input.repositoryFullName.trim();
    if (!REPOSITORY_FULL_NAME_PATTERN.test(repoFullName)) {
      return {
        ok: false,
        code: 'TOKEN_BROKER_CONFIG_INVALID',
        detail: `repositoryFullName "${options.scrubber.scrub(repoFullName)}" must match owner/repo to discover GitHub App installation`,
      };
    }
    const [owner, repo] = repoFullName.split('/') as [string, string];
    try {
      const installRes = await fetchBoundedText(
        `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
        fetchImpl,
        {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${getAppJwt()}`,
          'user-agent': 'loopwright-github-app',
        },
        15_000,
        options.scrubber,
      );
      if (!installRes.ok) {
        return {
          ok: false,
          code: 'TOKEN_BROKER_CONFIG_INVALID',
          detail: `failed to discover GitHub App installation for ${repoFullName} (${installRes.status}): ${options.scrubber.scrub(installRes.text)}`,
        };
      }
      let installParsed: unknown;
      try {
        installParsed = JSON.parse(installRes.text);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          code: 'TOKEN_BROKER_CONFIG_INVALID',
          detail: `invalid GitHub App installation JSON: ${options.scrubber.scrub(detail)}`,
        };
      }
      if (
        !isPlainRecord(installParsed)
        || typeof installParsed['id'] !== 'number'
        || !Number.isSafeInteger(installParsed['id'])
        || installParsed['id'] <= 0
      ) {
        return {
          ok: false,
          code: 'TOKEN_BROKER_CONFIG_INVALID',
          detail: `GitHub App installation response for ${repoFullName} missing positive integer id`,
        };
      }
      resolvedInstId = installParsed['id'];
      if (appSlug === undefined && typeof installParsed['app_slug'] === 'string' && installParsed['app_slug'].trim().length > 0) {
        appSlug = installParsed['app_slug'].trim();
      }
    } catch (error) {
      if (error instanceof GitHubAppError) {
        return { ok: false, code: error.code, detail: error.message };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: 'TOKEN_BROKER_CONFIG_INVALID',
        detail: `failed to discover GitHub App installation: ${options.scrubber.scrub(detail)}`,
      };
    }
  }

  if (options.resolveAppSlug && appSlug === undefined) {
    try {
      const appRes = await fetchBoundedText(
        `${apiBaseUrl}/app`,
        fetchImpl,
        {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${getAppJwt()}`,
          'user-agent': 'loopwright-github-app',
        },
        10_000,
        options.scrubber,
      );
      if (appRes.ok) {
        const parsedApp = JSON.parse(appRes.text) as unknown;
        if (isPlainRecord(parsedApp) && typeof parsedApp['slug'] === 'string' && parsedApp['slug'].trim().length > 0) {
          appSlug = parsedApp['slug'].trim();
        }
      }
    } catch {
      // Best-effort /app slug lookup; keep broker mode without falling back to unscoped auth.
    }
  }

  if (resolvedRepoId === undefined) {
    return {
      ok: false,
      code: 'ACTION_INPUT_INVALID',
      detail: 'GitHub App broker mode requires a positive repositoryId (repositoryId input, GITHUB_REPOSITORY_ID, or payload.repository.id)',
    };
  }

  try {
    const transport = createGitHubRestTokenTransport({
      appId: parsedAppId,
      privateKeyPem: effectiveAppKey,
      apiBaseUrl,
      fetchImpl: options.input.probeFetch,
      scrubber: options.scrubber,
    });
    const broker = new InstallationTokenBroker({
      appId: parsedAppId,
      privateKeyPem: effectiveAppKey,
      transport,
      scrubber: options.scrubber,
    });
    return {
      ok: true,
      appId: parsedAppId,
      broker,
      tenant: {
        installationId: resolvedInstId,
        repositoryId: resolvedRepoId,
        repositoryFullName: options.input.repositoryFullName,
        taskpackId: options.taskpackName,
      },
      ...(appSlug !== undefined ? { appSlug } : {}),
    };
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return { ok: false, code: error.code, detail: error.message };
    }
    throw error;
  }
}

async function deduplicateWorkflowDispatchHandoffs(options: {
  readonly repository: string;
  readonly handoffs: readonly SuiteHandoffPlan[];
  readonly prNumber: number | null;
  readonly mergeCommitSha: string | null;
  readonly defaultRef: string;
  readonly auth: WorkflowDispatchAuth;
  readonly apiBaseUrl: string | undefined;
  readonly fetchImpl: typeof globalThis.fetch | undefined;
  readonly scrubber: SecretScrubber;
  readonly runtimeEnv: NodeJS.ProcessEnv;
}): Promise<{
  readonly plansToDispatch: readonly SuiteHandoffPlan[];
  readonly slots: readonly (
    | { readonly kind: 'dispatch' }
    | { readonly kind: 'deduplicated'; readonly receipt: WorkflowDispatchHandoffReceipt }
  )[];
}> {
  if (!REPOSITORY_FULL_NAME_PATTERN.test(options.repository)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', `invalid repository "${options.repository}"`, '/repository');
  }
  const [owner, repo] = options.repository.split('/') as [string, string];
  const apiBaseUrl = validateGitHubApiBaseUrl(
    options.apiBaseUrl ?? options.runtimeEnv['GITHUB_API_URL'],
    'ACTION_INPUT_INVALID',
  );
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let readToken: string | undefined;
  const acquireReadToken = async (): Promise<string> => {
    if (readToken !== undefined) return readToken;
    if (options.auth.kind === 'broker') {
      const grant = await options.auth.broker.mint(options.auth.tenant, 'read_actions');
      options.scrubber.register(grant.token);
      readToken = grant.token;
    } else {
      readToken = options.auth.token;
    }
    return readToken;
  };

  interface WorkflowRunListingEntry {
    readonly id: number | null;
    readonly displayTitle: string;
    readonly status: string;
  }
  const runsByWorkflowApiId = new Map<string, readonly WorkflowRunListingEntry[]>();

  const loadRecentWorkflowDispatchRuns = async (workflowApiId: string): Promise<readonly WorkflowRunListingEntry[]> => {
    const cached = runsByWorkflowApiId.get(workflowApiId);
    if (cached !== undefined) return cached;
    const token = await acquireReadToken();
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowApiId)}/runs?event=workflow_dispatch&per_page=30`;
    const res = await fetchBoundedText(
      url,
      fetchImpl,
      {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'user-agent': 'loopwright-github-app',
      },
      15_000,
      options.scrubber,
    );
    if (res.status === 404) {
      const empty = Object.freeze<readonly WorkflowRunListingEntry[]>([]);
      runsByWorkflowApiId.set(workflowApiId, empty);
      return empty;
    }
    if (!res.ok) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `failed to query existing workflow_dispatch runs for "${workflowApiId}" (HTTP ${res.status}): ${options.scrubber.scrub(res.text)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `workflow_dispatch runs lookup for "${workflowApiId}" returned malformed JSON`,
      );
    }
    if (!isPlainRecord(parsed) || !Array.isArray(parsed['workflow_runs'])) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `workflow_dispatch runs lookup for "${workflowApiId}" missing workflow_runs array`,
      );
    }
    const entries: WorkflowRunListingEntry[] = [];
    for (const rawRun of parsed['workflow_runs']) {
      if (!isPlainRecord(rawRun)) continue;
      const displayTitle = typeof rawRun['display_title'] === 'string' ? rawRun['display_title'] : '';
      const status = typeof rawRun['status'] === 'string' ? rawRun['status'].trim().toLowerCase() : '';
      const rawId = rawRun['id'];
      const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : null;
      entries.push(Object.freeze({ id, displayTitle, status }));
    }
    const frozen = Object.freeze(entries);
    runsByWorkflowApiId.set(workflowApiId, frozen);
    return frozen;
  };

  const ACTIVE_OR_COMPLETED_RUN_STATUSES = new Set([
    'queued',
    'in_progress',
    'waiting',
    'pending',
    'requested',
    'completed',
  ]);

  const plansToDispatch: SuiteHandoffPlan[] = [];
  const slots: Array<
    | { readonly kind: 'dispatch' }
    | { readonly kind: 'deduplicated'; readonly receipt: WorkflowDispatchHandoffReceipt }
  > = [];

  for (const plan of options.handoffs) {
    const planWorkflow = plan.workflow;
    if (planWorkflow === undefined || planWorkflow.trim().length === 0) {
      plansToDispatch.push(plan);
      slots.push({ kind: 'dispatch' });
      continue;
    }
    const workflowApiId = planWorkflow.startsWith('.github/workflows/')
      ? planWorkflow.slice('.github/workflows/'.length)
      : planWorkflow;
    const canonicalWorkflowPath = WORKFLOW_FILE_PATH_PATTERN.test(planWorkflow)
      ? planWorkflow
      : `.github/workflows/${planWorkflow}`;
    const effectiveMergeSha = plan.mergeCommitSha ?? options.mergeCommitSha;
    const effectiveChainId = plan.chainId
      ?? (effectiveMergeSha !== null ? computeRepairChainId(options.repository, effectiveMergeSha, canonicalWorkflowPath) : undefined);
    const hasPayloads = plan.slices === undefined || plan.slices.length > 0;

    if (effectiveChainId !== undefined && hasPayloads) {
      const existingRuns = await loadRecentWorkflowDispatchRuns(workflowApiId);
      const normalizedChainId = effectiveChainId.toLowerCase();
      const matchingRun = existingRuns.find(run => {
        if (run.status.length > 0 && !ACTIVE_OR_COMPLETED_RUN_STATUSES.has(run.status)) {
          return false;
        }
        const parsed = extractDisplayTitleChainId(run.displayTitle);
        return parsed.kind === 'found' && parsed.chainId === normalizedChainId;
      });
      if (matchingRun !== undefined) {
        slots.push({
          kind: 'deduplicated',
          receipt: Object.freeze({
            version: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION,
            kind: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND,
            handoffId: plan.handoffId,
            repository: options.repository,
            workflow: planWorkflow,
            ref: plan.ref ?? options.defaultRef,
            prNumber: options.prNumber,
            mergeCommitSha: effectiveMergeSha,
            chainId: effectiveChainId,
            slices: plan.slices ?? Object.freeze([]),
            dispatchedCount: 0,
            status: 'deduplicated',
            httpStatus: null,
            reason: `deduplicated: existing workflow_dispatch run${matchingRun.id !== null ? ` #${matchingRun.id}` : ''} already carries chainId ${effectiveChainId}`,
            dispatchedAtIso: new Date().toISOString(),
          }),
        });
        continue;
      }
    }

    plansToDispatch.push(plan);
    slots.push({ kind: 'dispatch' });
  }

  return { plansToDispatch, slots };
}

async function discoverActionUpstreamsAndSnapshots(options: {
  readonly manifest: TaskpackManifest;
  readonly repositoryRoot: string;
  readonly apiBaseUrl: string | undefined;
  readonly githubToken: string | undefined;
  readonly upstreamRecordsJson: string | undefined;
  readonly fetchImpl: typeof globalThis.fetch | undefined;
  readonly scrubber: SecretScrubber;
  readonly env: NodeJS.ProcessEnv;
}): Promise<{
  readonly records: Awaited<ReturnType<typeof discoverTaskpackUpstreamsV2>>['records'];
  readonly observedSnapshotFiles: readonly HostAuthoredPublicationFile[];
}> {
  const controlRoot = options.manifest.controlRoot ?? '.loopwright';
  const observedUpstreams = options.manifest.spec.upstreams.filter(
    u => u.kind === 'git-file' || u.kind === 'http-page',
  );
  if (
    observedUpstreams.length === 0
    || (options.upstreamRecordsJson !== undefined && options.upstreamRecordsJson.trim().length > 0)
  ) {
    const discovered = await discoverTaskpackUpstreamsV2(options.manifest, {
      repositoryRoot: options.repositoryRoot,
      controlRoot,
      writeObservedSnapshots: false,
      apiBaseUrl: options.apiBaseUrl,
      githubToken: options.githubToken,
      upstreamRecordsJson: options.upstreamRecordsJson,
      fetchImpl: options.fetchImpl,
      scrubber: options.scrubber,
      env: options.env,
    });
    return {
      records: discovered.records,
      observedSnapshotFiles: Object.freeze([]),
    };
  }

  const baselines = await loadRepositoryBaselineVersions(options.manifest, options.repositoryRoot);
  const prevSnapshotsById = new Map<string, ObservedUpstreamSnapshot | null>();
  const obsStagingRoot = await mkdtemp(join(tmpdir(), 'loopwright-obs-'));
  await chmod(obsStagingRoot, 0o700);
  try {
    for (const upstream of observedUpstreams) {
      const prevSnap = await readObservedUpstreamSnapshot(options.repositoryRoot, controlRoot, upstream.id);
      prevSnapshotsById.set(upstream.id, prevSnap);
      if (prevSnap !== null) {
        await writeObservedUpstreamSnapshot(obsStagingRoot, controlRoot, prevSnap);
      }
    }

    const nonObservedUpstreams = options.manifest.spec.upstreams.filter(
      u => u.kind !== 'git-file' && u.kind !== 'http-page',
    );
    let finalRecords: Awaited<ReturnType<typeof discoverTaskpackUpstreamsV2>>['records'];
    if (nonObservedUpstreams.length === 0) {
      const discovered = await discoverTaskpackUpstreamsV2(options.manifest, {
        repositoryRoot: obsStagingRoot,
        controlRoot,
        writeObservedSnapshots: true,
        baselineVersions: baselines,
        apiBaseUrl: options.apiBaseUrl,
        githubToken: options.githubToken,
        fetchImpl: options.fetchImpl,
        scrubber: options.scrubber,
        env: options.env,
      });
      finalRecords = discovered.records;
    } else {
      const nonObsManifest: TaskpackManifest = {
        ...options.manifest,
        spec: {
          ...options.manifest.spec,
          upstreams: nonObservedUpstreams,
          upstreamGroups: undefined,
        },
      };
      const obsManifest: TaskpackManifest = {
        ...options.manifest,
        spec: {
          ...options.manifest.spec,
          upstreams: observedUpstreams,
          upstreamGroups: undefined,
        },
      };
      const nonObsDiscovered = await discoverTaskpackUpstreamsV2(nonObsManifest, {
        repositoryRoot: options.repositoryRoot,
        controlRoot,
        writeObservedSnapshots: false,
        baselineVersions: baselines,
        apiBaseUrl: options.apiBaseUrl,
        githubToken: options.githubToken,
        fetchImpl: options.fetchImpl,
        scrubber: options.scrubber,
        env: options.env,
      });
      const obsDiscovered = await discoverTaskpackUpstreamsV2(obsManifest, {
        repositoryRoot: obsStagingRoot,
        controlRoot,
        writeObservedSnapshots: true,
        baselineVersions: baselines,
        apiBaseUrl: options.apiBaseUrl,
        githubToken: options.githubToken,
        fetchImpl: options.fetchImpl,
        scrubber: options.scrubber,
        env: options.env,
      });
      const byId = new Map<string, (typeof nonObsDiscovered.records)[number]>();
      for (const rec of nonObsDiscovered.records) byId.set(rec.upstreamId, rec);
      for (const rec of obsDiscovered.records) byId.set(rec.upstreamId, rec);
      const merged = options.manifest.spec.upstreams
        .map(u => byId.get(u.id))
        .filter((rec): rec is NonNullable<typeof rec> => rec !== undefined);
      const effectiveBaselines = new Map<string, string>(baselines);
      for (const upstream of observedUpstreams) {
        if (!effectiveBaselines.has(upstream.id)) {
          const prevSnap = prevSnapshotsById.get(upstream.id) ?? null;
          if (prevSnap !== null) {
            effectiveBaselines.set(upstream.id, prevSnap.canonicalSha256);
          }
        }
      }
      // Invariant: applyUpstreamGroups is a pure function of the merged flat records and
      // effective baselines (repository baselines augmented with prior observed snapshot hashes),
      // so discovering non-observed and observed upstreams separately and applying groups once
      // after merging preserves accurate lockstep/independent baselines across mixed groups.
      finalRecords = applyUpstreamGroups(merged, options.manifest.spec.upstreamGroups, effectiveBaselines);
    }

    const recordById = new Map(finalRecords.map(rec => [rec.upstreamId, rec]));
    const observedFiles: HostAuthoredPublicationFile[] = [];
    for (const upstream of observedUpstreams) {
      const rec = recordById.get(upstream.id);
      if (rec === undefined || (rec.status !== 'available' && rec.status !== 'up_to_date')) {
        continue;
      }
      const nextSnap = await readObservedUpstreamSnapshot(obsStagingRoot, controlRoot, upstream.id);
      if (nextSnap === null) continue;
      const prevSnap = prevSnapshotsById.get(upstream.id) ?? null;
      if (prevSnap !== null && prevSnap.canonicalSha256 === nextSnap.canonicalSha256) {
        continue;
      }
      const snapshotRelPath = `${controlRoot}/observed/${upstream.id}.json`;
      const rawBytes = await readFile(join(obsStagingRoot, snapshotRelPath));
      observedFiles.push(Object.freeze({
        path: snapshotRelPath,
        bytes: new Uint8Array(rawBytes),
        mode: '100644' as const,
      }));
    }

    return {
      records: finalRecords,
      observedSnapshotFiles: Object.freeze(observedFiles),
    };
  } finally {
    await rm(obsStagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function resolveActionRepairChainAuth(options: {
  readonly input: TurnkeyActionEntrypointInput;
  readonly runtimeEnv: NodeJS.ProcessEnv;
  readonly taskpackName: string;
  readonly effectiveApiBaseUrl: string | undefined;
  readonly effectiveInstallationId: number;
  readonly effectiveRepositoryId: number;
  readonly explicitGitAuthorName: string | undefined;
  readonly explicitGitAuthorEmail: string | undefined;
  readonly scrubber: SecretScrubber;
}): Promise<
  | {
      readonly ok: true;
      readonly auth: RepairChainAuth;
      readonly appSlug?: string | undefined;
      readonly gitCommitIdentity?: GitCommitIdentity | undefined;
      readonly trustedCommitIdentities: readonly GitCommitIdentity[];
    }
  | { readonly ok: false; readonly code: string; readonly detail: string }
> {
  const effectiveAppIdRaw = options.input.githubAppId ?? options.runtimeEnv['INPUT_GITHUB-APP-ID']?.trim();
  const effectiveAppKey = (options.input.githubAppPrivateKey ?? options.runtimeEnv['INPUT_GITHUB-APP-PRIVATE-KEY'])?.trim();
  const hasAppCreds = effectiveAppIdRaw !== undefined
    && String(effectiveAppIdRaw).trim().length > 0
    && effectiveAppKey !== undefined
    && effectiveAppKey.length > 0;

  if (hasAppCreds) {
    const discovered = await discoverGitHubAppBrokerContext({
      input: options.input,
      runtimeEnv: options.runtimeEnv,
      taskpackName: options.taskpackName,
      effectiveApiBaseUrl: options.effectiveApiBaseUrl,
      effectiveInstallationId: options.effectiveInstallationId,
      effectiveRepositoryId: options.effectiveRepositoryId,
      resolveAppSlug: true,
      scrubber: options.scrubber,
    });
    if (!discovered.ok) {
      return discovered;
    }
    const trustedCommitIdentities: GitCommitIdentity[] = [DEFAULT_GIT_COMMIT_IDENTITY];
    let brokerBotIdentity: GitCommitIdentity | undefined;
    if (discovered.appSlug !== undefined) {
      const botLogin = discovered.appSlug.endsWith('[bot]') ? discovered.appSlug : `${discovered.appSlug}[bot]`;
      brokerBotIdentity = Object.freeze({
        name: botLogin,
        email: `${discovered.appId}+${botLogin}@users.noreply.github.com`,
      });
      trustedCommitIdentities.push(brokerBotIdentity);
    }
    if (options.explicitGitAuthorName !== undefined || options.explicitGitAuthorEmail !== undefined) {
      trustedCommitIdentities.push(Object.freeze({
        name: options.explicitGitAuthorName ?? brokerBotIdentity?.name ?? DEFAULT_GIT_COMMIT_IDENTITY.name,
        email: options.explicitGitAuthorEmail ?? brokerBotIdentity?.email ?? DEFAULT_GIT_COMMIT_IDENTITY.email,
      }));
    }
    return {
      ok: true,
      auth: {
        kind: 'broker',
        broker: discovered.broker,
        tenant: discovered.tenant,
      },
      ...(discovered.appSlug !== undefined ? { appSlug: discovered.appSlug } : {}),
      ...(brokerBotIdentity !== undefined ? { gitCommitIdentity: brokerBotIdentity } : {}),
      trustedCommitIdentities: Object.freeze(trustedCommitIdentities),
    };
  }

  try {
    const resolved = await resolveGitHubAuth({
      apiBaseUrl: options.effectiveApiBaseUrl,
      repositoryFullName: options.input.repositoryFullName,
      repositoryId: options.effectiveRepositoryId > 0 ? options.effectiveRepositoryId : undefined,
      githubToken: options.input.githubToken,
      appId: options.input.githubAppId,
      appPrivateKey: options.input.githubAppPrivateKey,
      appInstallationId: options.input.githubAppInstallationId,
      gitAuthorName: options.explicitGitAuthorName,
      gitAuthorEmail: options.explicitGitAuthorEmail,
      fetchImpl: options.input.probeFetch,
      scrubber: options.scrubber,
      env: options.runtimeEnv,
    });
    if (resolved.token !== undefined && resolved.token.trim().length > 0) {
      const trustedCommitIdentities: GitCommitIdentity[] = [
        DEFAULT_GIT_COMMIT_IDENTITY,
        resolved.gitCommitIdentity,
      ];
      return {
        ok: true,
        auth: { kind: 'token', token: resolved.token },
        ...(resolved.appSlug !== undefined ? { appSlug: resolved.appSlug } : {}),
        gitCommitIdentity: resolved.gitCommitIdentity,
        trustedCommitIdentities: Object.freeze(trustedCommitIdentities),
      };
    }
    return {
      ok: false,
      code: 'ACTION_INPUT_INVALID',
      detail: 'workflow_run repairChain requires GitHub App credentials or github-token',
    };
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return { ok: false, code: error.code, detail: error.message };
    }
    throw error;
  }
}

function formatTriggerTargetMismatchDetail(options: {
  readonly eventName: string;
  readonly baseRevision: string;
  readonly sourceRevision?: string | undefined;
  readonly headSha: string;
}): string {
  const revisionPart = options.sourceRevision !== undefined && options.sourceRevision !== options.baseRevision
    ? `base revision ${options.baseRevision} and source revision ${options.sourceRevision} do not match`
    : `base revision ${options.baseRevision} does not match`;
  return `trigger event "${options.eventName}" ${revisionPart} checked-out workspace HEAD ${options.headSha}; pass base-revision (for example base-revision: ${options.headSha} or HEAD) or check out ${options.baseRevision}`;
}

async function verifyTriggerEventHeadConsistency(options: {
  readonly repositoryRoot: string;
  readonly eventName: string;
  readonly baseRevision: string;
  readonly explicitSourceRevision?: string | undefined;
  readonly pullRequestMergeSha?: string | undefined;
  readonly workflowRunHeadSha?: string | undefined;
  readonly scrubber: SecretScrubber;
}): Promise<
  | { readonly ok: true; readonly resolvedBaseRevision?: string; readonly resolvedSourceRevision?: string }
  | { readonly ok: false; readonly reason: string; readonly detail: string }
> {
  if (!eventNameIsTrigger(options.eventName) || !existsSync(join(options.repositoryRoot, '.git'))) {
    return { ok: true };
  }
  try {
    const headSha = await resolveGitCommitSha(options.repositoryRoot, 'HEAD');
    const isBaseHex = COMMIT_SHA_PATTERN.test(options.baseRevision);
    const resolvedBase = isBaseHex
      ? options.baseRevision.toLowerCase()
      : await resolveGitCommitSha(options.repositoryRoot, options.baseRevision);

    // pull_request (merged): baseRevision is pull_request.merge_commit_sha (NOT GITHUB_SHA).
    // Fail closed unless the checked-out HEAD matches pull_request.merge_commit_sha so a
    // stale or ephemeral checkout (e.g. refs/pull/N/merge) can never drift from merge_commit_sha.
    if (options.eventName === 'pull_request' && options.pullRequestMergeSha !== undefined) {
      const mergeSha = options.pullRequestMergeSha.toLowerCase();
      if (headSha === mergeSha) {
        return {
          ok: true,
          resolvedBaseRevision: mergeSha,
          resolvedSourceRevision: options.explicitSourceRevision !== undefined
            ? await resolveGitCommitSha(options.repositoryRoot, options.explicitSourceRevision)
            : mergeSha,
        };
      }
      return {
        ok: false,
        reason: 'TARGET_MISMATCH',
        detail: options.scrubber.scrub(formatTriggerTargetMismatchDetail({
          eventName: options.eventName,
          baseRevision: mergeSha,
          sourceRevision: options.explicitSourceRevision,
          headSha,
        })),
      };
    }

    // workflow_run: GITHUB_SHA is the default branch HEAD while workflow_run.head_sha carries the failed run commit.
    // Accept default branch checkout matching baseRevision (without failing because workflow_run.head_sha differs),
    // OR an explicit checkout of workflow_run.head_sha when baseRevision resolves in git.
    if (options.eventName === 'workflow_run') {
      const normalizedWrHead = options.workflowRunHeadSha?.toLowerCase();
      let resolvedSource: string | undefined;
      if (options.explicitSourceRevision !== undefined) {
        if (
          normalizedWrHead !== undefined
          && options.explicitSourceRevision.toLowerCase() === normalizedWrHead
          && headSha === resolvedBase
        ) {
          resolvedSource = normalizedWrHead;
        } else if (options.explicitSourceRevision.toLowerCase() === resolvedBase && resolvedBase === headSha) {
          resolvedSource = headSha;
        } else {
          resolvedSource = await resolveGitCommitSha(options.repositoryRoot, options.explicitSourceRevision);
        }
      }
      const headMatchesBase = headSha === resolvedBase;
      const headMatchesWrHead = normalizedWrHead !== undefined && headSha === normalizedWrHead;
      const headMatchesSource = resolvedSource !== undefined && headSha === resolvedSource;
      if (!headMatchesBase && !headMatchesWrHead && !headMatchesSource) {
        return {
          ok: false,
          reason: 'TARGET_MISMATCH',
          detail: options.scrubber.scrub(formatTriggerTargetMismatchDetail({
            eventName: options.eventName,
            baseRevision: resolvedBase,
            sourceRevision: resolvedSource ?? normalizedWrHead,
            headSha,
          })),
        };
      }
      if (isBaseHex && !headMatchesBase) {
        await resolveGitCommitSha(options.repositoryRoot, resolvedBase);
      }
      return {
        ok: true,
        resolvedBaseRevision: resolvedBase,
        resolvedSourceRevision: resolvedSource ?? resolvedBase,
      };
    }

    const resolvedSource = options.explicitSourceRevision === undefined
      ? undefined
      : (options.explicitSourceRevision.toLowerCase() === resolvedBase && resolvedBase === headSha
        ? headSha
        : await resolveGitCommitSha(options.repositoryRoot, options.explicitSourceRevision));

    if (headSha !== resolvedBase && headSha !== resolvedSource) {
      return {
        ok: false,
        reason: 'TARGET_MISMATCH',
        detail: options.scrubber.scrub(formatTriggerTargetMismatchDetail({
          eventName: options.eventName,
          baseRevision: resolvedBase,
          sourceRevision: resolvedSource,
          headSha,
        })),
      };
    }
    if (isBaseHex && resolvedBase !== headSha) {
      await resolveGitCommitSha(options.repositoryRoot, resolvedBase);
    }
    return {
      ok: true,
      resolvedBaseRevision: resolvedBase,
      resolvedSourceRevision: resolvedSource ?? resolvedBase,
    };
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return {
        ok: false,
        reason: error.code,
        detail: options.scrubber.scrub(error.message),
      };
    }
    throw error;
  }
}

/** Minimal GitHub Actions CLI shim: map INPUT_* environment variables and run the entrypoint. */
export async function runActionCli(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly openHostSessionAdapter?: ActionEntrypointInput['openHostSessionAdapter'] },
): Promise<number> {
  const repositoryRoot = env['GITHUB_WORKSPACE'] ?? process.cwd();
  const eventPath = env['INPUT_EVENT-PATH'];
  let eventPayload: unknown;
  if (eventPath !== undefined && eventPath.length > 0 && isAbsolute(eventPath)) {
    try {
      const descriptor = openSync(eventPath, 'r');
      const raw = readFileSync(descriptor, 'utf8');
      closeSync(descriptor);
      eventPayload = raw.trim().length > 0 ? JSON.parse(raw) : undefined;
    } catch {
      eventPayload = undefined;
    }
  }
  const thinking = env['INPUT_THINKING']?.trim();
  const api = env['INPUT_API']?.trim();
  const storageProfile = env['INPUT_STORAGE-PROFILE'];
  const mode = env['INPUT_MODE'];
  const gateEndpointUrl = env['INPUT_GATE-ENDPOINT-URL']?.trim();
  const explicitGateEndpointId = env['INPUT_GATE-ENDPOINT-ID']?.trim() || env['LOOPWRIGHT_GATE_ENDPOINT_ID']?.trim();
  const gateEndpointId = explicitGateEndpointId || 'default';
  const gateEndpointImplRaw = env['INPUT_GATE-ENDPOINT-IMPLEMENTATION']?.trim() || env['LOOPWRIGHT_GATE_ENDPOINT_IMPLEMENTATION']?.trim();
  let gateEndpointImpl: 'gate.v1' | 'benchmark-gate.v1' | undefined;
  if (gateEndpointImplRaw !== undefined && gateEndpointImplRaw.length > 0) {
    if (gateEndpointImplRaw !== 'gate.v1' && gateEndpointImplRaw !== 'benchmark-gate.v1') {
      process.stderr.write(`invalid gate endpoint implementation "${gateEndpointImplRaw}" (expected "gate.v1" or "benchmark-gate.v1")\n`);
      return 1;
    }
    gateEndpointImpl = gateEndpointImplRaw;
  }
  if ((gateEndpointImpl !== undefined || (explicitGateEndpointId !== undefined && explicitGateEndpointId.length > 0)) && !gateEndpointUrl) {
    process.stderr.write('explicit gate endpoint designation requires INPUT_GATE-ENDPOINT-URL\n');
    return 1;
  }
  const hasGateAuthToken = typeof env['LOOPWRIGHT_GATE_AUTH_TOKEN'] === 'string' && env['LOOPWRIGHT_GATE_AUTH_TOKEN'].trim().length > 0;
  const publicationEndpointUrl = env['INPUT_PUBLICATION-ENDPOINT-URL']?.trim();
  const dryRun = env['INPUT_DRY-RUN'] === 'true';
  const force = env['INPUT_FORCE'] === 'true';
  const inputRunId = env['INPUT_RUN-ID']?.trim() || env['GITHUB_RUN_ID'] || 'local';
  const inputOutput = env['INPUT_OUTPUT']?.trim() || undefined;
  const baseRevision = env['INPUT_BASE-REVISION']?.trim() || env['GITHUB_SHA']?.trim() || 'HEAD';
  const sourceRevision = env['INPUT_SOURCE-REVISION']?.trim() || undefined;
  const prevalidatedInputFormats = inputOutput !== undefined
    ? resolveActionOutputFormats(inputOutput, undefined)
    : undefined;

  let capturedReport: TurnkeyActionExecutionReport | undefined;

  const result = await runGitHubActionEntrypoint({
    repositoryRoot,
    suitePath: env['INPUT_SUITE-PATH']?.trim() || undefined,
    domain: env['INPUT_DOMAIN']?.trim() || undefined,
    taskpackPath: env['INPUT_TASKPACK-PATH']?.trim() || undefined,
    repositoryFullName: env['LOOPWRIGHT_REPOSITORY'] ?? env['GITHUB_REPOSITORY'] ?? basename(repositoryRoot),
    baseRevision,
    sourceRevision,
    mode: mode === 'no-change' ? 'no-change' : mode === 'auto' ? 'auto' : 'candidate',
    eventName: env['INPUT_EVENT-NAME']?.trim() || env['GITHUB_EVENT_NAME'] || 'workflow_dispatch',
    eventPayload,
    runRoot: env['INPUT_RUN-ROOT']?.trim() || env['RUNNER_TEMP'] || resolve(repositoryRoot, '../.loopwright-runs'),
    runId: inputRunId,
    storageProfile: storageProfile === 'durable' ? 'durable' : 'actions-basic',
    provider: env['INPUT_PROVIDER']?.trim() || undefined,
    model: env['INPUT_MODEL']?.trim() || undefined,
    thinking: thinking !== undefined && (PI_THINKING_LEVELS as readonly string[]).includes(thinking) ? thinking as PiThinkingLevel : undefined,
    api: api !== undefined && (PI_WIRE_APIS as readonly string[]).includes(api) ? api as PiWireApi : undefined,
    baseUrl: env['INPUT_BASE-URL']?.trim() || undefined,
    providerTokenEnv: env['INPUT_PROVIDER-TOKEN-ENV']?.trim() || undefined,
    modelsJsonPath: env['INPUT_MODELS-JSON']?.trim() || undefined,
    allowManifestCustomBaseUrl: env['INPUT_ALLOW-CUSTOM-BASE-URL'] === 'true',
    allowPrivilegedExecution: env['INPUT_ALLOW-PRIVILEGED-EXECUTION'] === 'true',
    allowWorkflowWrites: env['INPUT_ALLOW-WORKFLOW-WRITES'] === 'true',
    allowUnisolatedWeb: env['INPUT_ALLOW-UNISOLATED-WEB'] === 'true',
    allowHostMounts: env['INPUT_ALLOW-HOST-MOUNTS']?.trim() || undefined,
    gateEndpoints: gateEndpointUrl
      ? [{
        id: gateEndpointId,
        url: gateEndpointUrl,
        signingCredentialRef: 'taskpack-gate-signing',
        ...(hasGateAuthToken ? { authCredentialRef: 'taskpack-gate-auth' } : {}),
        ...(gateEndpointImpl !== undefined ? { implementation: gateEndpointImpl } : {}),
      }]
      : undefined,
    publicationEndpoint: publicationEndpointUrl ? { id: 'default', url: publicationEndpointUrl, signingCredentialRef: 'taskpack-publication-signing' } : undefined,
    operatorAllowlist: env['LOOPWRIGHT_OPERATOR_ALLOWLIST']?.split(',').filter(entry => entry.length > 0),
    env,
    dryRun,
    force,
    turnkey: !dryRun,
    githubApiBaseUrl: env['GITHUB_API_URL']?.trim() || undefined,
    githubToken: env['INPUT_GITHUB-TOKEN']?.trim() || undefined,
    githubAppId: env['INPUT_GITHUB-APP-ID']?.trim() || undefined,
    githubAppPrivateKey: env['INPUT_GITHUB-APP-PRIVATE-KEY']?.trim() || undefined,
    githubAppInstallationId: env['INPUT_GITHUB-APP-INSTALLATION-ID']?.trim() || undefined,
    gitAuthorName: env['INPUT_GIT-AUTHOR-NAME'] || undefined,
    gitAuthorEmail: env['INPUT_GIT-AUTHOR-EMAIL'] || undefined,
    upstreamRecordsJson: env['INPUT_UPSTREAM-RECORDS']?.trim() || undefined,
    mcpServersJson: env['INPUT_MCP-SERVERS']?.trim() || env['LOOPWRIGHT_MCP_SERVERS']?.trim() || undefined,
    gitRemoteUrl: env['INPUT_REMOTE-URL']?.trim() || undefined,
    output: inputOutput,
    progressSink: !dryRun
      ? (line => {
        process.stderr.write(`[loopwright] ${line}\n`);
      })
      : undefined,
    onTurnkeyReport: info => {
      capturedReport = info;
    },
    ...(options?.openHostSessionAdapter !== undefined
      ? { openHostSessionAdapter: options.openHostSessionAdapter }
      : {}),
  });

  const fallbackScrubber = capturedReport?.scrubber ?? new SecretScrubber();
  for (const key of [
    'INPUT_GITHUB-TOKEN',
    'GITHUB_TOKEN',
    'INPUT_GITHUB-APP-PRIVATE-KEY',
    'LOOPWRIGHT_GATE_SIGNING_SECRET',
    'LOOPWRIGHT_GATE_AUTH_TOKEN',
    'LOOPWRIGHT_PUBLICATION_SIGNING_SECRET',
    'LOOPWRIGHT_PUBLICATION_AUTH_TOKEN',
  ]) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) fallbackScrubber.register(val);
  }
  const serialized = serializeActionResultSummary(result, fallbackScrubber);
  process.stdout.write(`${serialized}\n`);

  const manifest = capturedReport?.manifest ?? (result.kind === 'compiled' ? result.manifest : null);
  const formats = prevalidatedInputFormats ?? resolveActionOutputFormats(undefined, manifest);
  const suiteOnly = isSuiteActionResult(result);
  const report: RunReportInput = capturedReport?.report ?? {
    runId: normalizeControllerRunId(inputRunId),
    status: isSuiteActionResult(result)
      ? result.kind
      : result.kind === 'no_change'
        ? (result.delegateOutcome?.ok === false ? 'failed' : 'no_change')
        : result.kind === 'blocked'
          ? 'blocked'
          : result.kind === 'refused'
            ? 'refused'
            : (result.delegateOutcome?.ok === false ? 'failed' : 'passed'),
    reasonCode: result.kind === 'refused'
      ? result.code
      : result.kind === 'blocked'
        ? result.reason
        : isSuiteActionResult(result)
          ? result.reason
          : null,
    detail: result.kind === 'refused'
      ? result.reason
      : result.kind === 'blocked'
        ? (result.detail ?? null)
        : isSuiteActionResult(result)
          ? (result.detail ?? result.reason)
          : result.kind === 'no_change'
            ? (result.delegateOutcome?.ok === false ? result.delegateOutcome.detail : result.reason)
            : (result.delegateOutcome?.ok === false ? result.delegateOutcome.detail : null),
    scrub: text => fallbackScrubber.scrub(text),
  };

  const memorySummary = capturedReport?.memory ?? (result.kind === 'compiled' ? result.memory : undefined);

  await writeActionOutputSinks({
    formats,
    report,
    memory: memorySummary,
    stepSummaryPath: env['GITHUB_STEP_SUMMARY'],
    githubOutputPath: env['GITHUB_OUTPUT'],
    actionResultJson: serialized,
    scrubber: fallbackScrubber,
    includeExtendedGithubOutputs: !dryRun || inputOutput !== undefined,
    alwaysLogTextSummary: !dryRun,
  });

  const handoffDispatchesOk = !suiteOnly
    || result.handoffReceipts === undefined
    || result.handoffReceipts.every(
      receipt => receipt.status === 'dispatched' || receipt.status === 'deduplicated',
    );
  const executionSucceeded = (suiteOnly && handoffDispatchesOk)
    || (result.kind === 'no_change'
      && (result.delegateOutcome === undefined || result.delegateOutcome === null || result.delegateOutcome.ok))
    || (result.kind === 'compiled' && (result.delegateOutcome === null || result.delegateOutcome.ok));
  return executionSucceeded ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined && (() => {
  try { return resolve(process.argv[1]!) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (invokedDirectly) {
  void runActionCli().then(code => {
    process.exitCode = code;
  });
}
