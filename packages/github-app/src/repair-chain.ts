import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { request as nodeHttpsRequest } from 'node:https';
import { join } from 'node:path';
import { type Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { stripGuidanceSentinels } from '@loopwright/agent-pi/mcp';
import {
  assertNoEnvProxyBypass,
  createGuardedLookup,
  isIpLiteral,
  normalizeDnsHostname,
  unbracketHostname,
  type GuardedDnsLookupFn,
} from '@loopwright/agent-pi/web';
import {
  assertCleanArtifact,
  assertNoSymlinkSegments,
  boundDiagnosticLog,
  COMMIT_SHA_PATTERN,
  computeRepairChainId,
  DEFAULT_GIT_COMMIT_IDENTITY,
  DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS,
  insideRoot,
  MAX_REPAIR_CHAIN_ITERATIONS_CEILING,
  negotiateSandboxBackend,
  normalizeControllerRunId,
  prepareTaskpackIntake,
  REPOSITORY_FULL_NAME_PATTERN,
  resolveEffectiveTaskpackSandboxPolicy,
  SecretScrubber,
  WORKFLOW_FILE_PATH_PATTERN,
  WORKFLOW_RUN_DIAGNOSTIC_LOG_LIMIT,
  type ExecutionHostPolicy,
  type GitCommitIdentity,
  type PolicyProfile,
  type SandboxHostEnvironment,
  type TaskpackManifest,
  type TaskpackRepairChainDeclaration,
  type TaskpackRunDiagnostic,
  type TaskpackTriggersDeclaration,
  type TenantIdentity,
  type WorkflowRunCompletedTriggerMatcher,
  type WorkflowRunDiagnosticPromptSummary,
} from '@loopwright/taskpack';
import type { HostRepairChainPublicationContext } from './publisher.js';
import type { InstallationTokenBroker } from './token-broker.js';
import { GitHubAppError } from './types.js';
import { validateWorkflowRunCompletedPayload } from './webhook.js';

export const REPAIR_DIAGNOSTIC_LOG_LIMIT = WORKFLOW_RUN_DIAGNOSTIC_LOG_LIMIT;
export const REPAIR_LOG_RING_BUFFER_BYTES = 65_536;
export const MAX_REPAIR_LOG_STREAM_BYTES = 67_108_864;
export const DEFAULT_REPAIR_LOG_TIMEOUT_MS = 20_000;
export const MAX_REPAIR_LOG_TIMEOUT_MS = 60_000;
export const DEFAULT_REPAIR_API_TIMEOUT_MS = 15_000;
export const REPAIR_ROLLING_WINDOW_MS = 86_400_000;
export const MAX_REPAIR_PR_LIST_PAGES = 5;
export const REPAIR_PR_PAGE_SIZE = 100;
export const MAX_REPAIR_CHAIN_WALK_HOPS = 6;
export const MAX_COMMIT_ANCESTOR_LOOKBACK = 30;
export const REPAIR_DIAGNOSTIC_RESOURCE_ID = 'workflow-run-diagnostic' as const;
export const REPAIR_DIAGNOSTIC_RESOURCE_PATH = '.loopwright-preflight/workflow-run-diagnostic.txt' as const;

export const BREAKOUT_REQUEST_SCHEMA_VERSION = 'breakout-request.v1' as const;
export const BREAKOUT_REQUEST_KIND = 'BreakoutRequest' as const;

export const TRAILER_REPAIR_CHAIN = 'Loopwright-Repair-Chain' as const;
export const TRAILER_REPAIR_ATTEMPT = 'Loopwright-Repair-Attempt' as const;
export const TRAILER_FAILED_RUN_ID = 'Loopwright-Failed-Run-Id' as const;
export const TRAILER_FAILED_RUN_ATTEMPT = 'Loopwright-Failed-Run-Attempt' as const;
export const TRAILER_FAILED_HEAD_SHA = 'Loopwright-Failed-Head-Sha' as const;
export const TRAILER_ROOT_COMMIT = 'Loopwright-Root-Commit' as const;
export const TRAILER_WORKFLOW_PATH = 'Loopwright-Workflow-Path' as const;

const REPAIR_CHAIN_HEX_PATTERN = /^[0-9a-f]{16}$/;
const NONCE_HEX_PATTERN = /^[0-9a-f]{32}$/;
const TRAILER_LINE_PATTERN = /^([A-Za-z][A-Za-z0-9-]*):\s+(\S.*)$/;
const MAX_GITHUB_API_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;
const MAX_LOCATION_HEADER_CHARS = 8_192;
const DEFAULT_DEDUP_CACHE_ENTRIES = 4_096;

export type RepairChainAuth =
  | {
      readonly kind: 'broker';
      readonly broker: InstallationTokenBroker;
      readonly tenant: TenantIdentity;
    }
  | {
      readonly kind: 'token';
      readonly token: string;
    };

export interface HostRepairCommitTrailers {
  readonly chainId: string;
  readonly repairAttempt: number;
  readonly failedWorkflowRunId: number;
  readonly failedRunAttempt: number;
  readonly failedHeadSha: string | null;
  readonly rootCommitSha: string | null;
  readonly workflowPath: string | null;
}

export interface VerifiedRepairPullRequestRecord {
  readonly prNumber: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly branchName: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly parentCommitSha: string | null;
  readonly title: string;
  readonly htmlUrl: string | null;
  readonly createdAtMs: number | null;
  readonly createdAtIso: string | null;
  readonly mergedAtIso: string | null;
  readonly trailers: HostRepairCommitTrailers;
}

export type RepairChainExhaustedReason =
  | 'max_repair_iterations_exceeded'
  | 'max_repair_prs_per_24h_exceeded';

export interface BreakoutRepairAttemptSummary {
  readonly attempt: number;
  readonly prNumber: number;
  readonly branchName: string;
  readonly headSha: string;
  readonly state: 'open' | 'closed' | 'merged';
  readonly failedWorkflowRunId: number;
  readonly failedRunAttempt: number;
  readonly createdAtIso: string | null;
}

export interface BreakoutSuggestedCampaignSkeleton {
  readonly apiVersion: 'loopwright.dev/v1alpha1';
  readonly kind: 'EvolutionCampaign';
  readonly metadata: {
    readonly name: string;
    readonly description: string;
  };
  readonly spec: {
    readonly taskpack: string;
    readonly evaluationMode: 'host-execution';
    readonly budgets: {
      readonly maxGenerations: 3;
      readonly maxEvaluations: 6;
      readonly maxConcurrentEvaluations: 1;
      readonly scratchpadIntervalGenerations: 1;
    };
  };
}

export interface BreakoutRequestArtifactV1 {
  readonly schemaVersion: typeof BREAKOUT_REQUEST_SCHEMA_VERSION;
  readonly kind: typeof BREAKOUT_REQUEST_KIND;
  readonly status: 'REPAIR_CHAIN_EXHAUSTED';
  readonly exhaustedReason: RepairChainExhaustedReason;
  readonly emittedAtIso: string;
  readonly manualCommandHint: string;
  readonly repository: string;
  readonly taskpackName: string;
  readonly taskpackPath: string;
  readonly targetBranch: string;
  readonly chain: {
    readonly chainId: string;
    readonly rootCommitSha: string;
    readonly workflowPath: string;
    readonly branchPrefix: string;
    readonly priorAttemptsCount: number;
    readonly attemptedIteration: number;
    readonly maxRepairIterations: number;
    readonly repairPrsLast24h: number;
    readonly maxRepairPrsPer24h: number;
    readonly history: readonly BreakoutRepairAttemptSummary[];
  };
  readonly failedRun: {
    readonly workflowRunId: number;
    readonly runAttempt: number;
    readonly headSha: string;
    readonly headBranch: string;
    readonly event: string;
    readonly conclusion: string;
    readonly runUrl: string;
    readonly failedJobId: number | null;
    readonly failedJobName: string | null;
    readonly diagnosticTail: string | null;
    readonly diagnosticTruncated: boolean;
  };
  readonly suggestedCampaign: BreakoutSuggestedCampaignSkeleton;
  readonly artifactSha256: string;
}

export interface SupersededRepairPullRequestReceipt {
  readonly prNumber: number;
  readonly branchName: string;
  readonly status: 'superseded' | 'unknown' | 'failed';
  readonly httpStatus: number | null;
  readonly reason: string;
}

export interface StagedWorkflowRunRepairContext {
  readonly publicationContext: HostRepairChainPublicationContext;
  readonly diagnostic: TaskpackRunDiagnostic;
  readonly failedJobId: number;
  readonly failedJobName: string;
  readonly framedNonce: string;
  readonly preflightDocumentResource: {
    readonly id: typeof REPAIR_DIAGNOSTIC_RESOURCE_ID;
    readonly kind: 'document';
    readonly path: typeof REPAIR_DIAGNOSTIC_RESOURCE_PATH;
    readonly bytes: Buffer;
    readonly sha256: string;
  };
  readonly promptSummary: WorkflowRunDiagnosticPromptSummary;
  readonly history: readonly VerifiedRepairPullRequestRecord[];
  readonly repairPrsLast24h: number;
}

export type WorkflowRunRepairIntakeOutcome =
  | {
      readonly disposition: 'ready';
      readonly staged: StagedWorkflowRunRepairContext;
    }
  | {
      readonly disposition: 'exhausted';
      readonly code: 'REPAIR_CHAIN_EXHAUSTED';
      readonly exhaustedReason: RepairChainExhaustedReason;
      readonly detail: string;
      readonly chainId: string;
      readonly attemptedIteration: number;
      readonly repairPrsLast24h: number;
      readonly breakoutArtifact: BreakoutRequestArtifactV1 | null;
      readonly breakoutArtifactPath: string | null;
    }
  | {
      readonly disposition: 'deduplicated';
      readonly reason:
        | 'duplicate_workflow_run_attempt'
        | 'open_repair_pr_already_exists'
        | 'in_memory_delivery_deduplicated';
      readonly detail: string;
      readonly chainId: string;
      readonly existingPrNumber: number | null;
    }
  | {
      readonly disposition: 'superseded';
      readonly workflowRunId: number;
      readonly runAttempt: number;
      readonly headSha: string;
      readonly receipts: readonly SupersededRepairPullRequestReceipt[];
    }
  | {
      readonly disposition: 'ignored';
      readonly reason: string;
      readonly detail: string;
    }
  | {
      readonly disposition: 'blocked';
      readonly code:
        | 'SANDBOX_CAPABILITY_INSUFFICIENT'
        | 'TASKPACK_SCOPE_VIOLATION'
        | 'ACTION_INPUT_INVALID'
        | 'TOKEN_SCOPE_VIOLATION';
      readonly reason: string;
      readonly detail: string;
    };

export interface AssertWorkflowRepairSandboxPostureOptions {
  readonly manifest: TaskpackManifest;
  readonly repositoryRoot: string;
  readonly relativeTaskpackPath?: string | undefined;
  readonly policyProfile?: PolicyProfile | undefined;
  readonly hostPolicy?: ExecutionHostPolicy | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly sandboxHost?: SandboxHostEnvironment | undefined;
}

export interface DownloadWorkflowJobLogOptions {
  readonly repository: string;
  readonly workflowRunId: number;
  readonly runAttempt: number;
  readonly auth: RepairChainAuth;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest | undefined;
  readonly timeoutMs?: number | undefined;
  readonly ringBufferBytes?: number | undefined;
  readonly maxStreamBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly scrubber?: SecretScrubber | undefined;
}

export interface DownloadedWorkflowJobLog {
  readonly jobId: number;
  readonly jobName: string;
  readonly jobConclusion: string;
  readonly rawTailText: string;
  readonly totalStreamBytes: number;
  readonly ringTruncated: boolean;
  readonly redirectCount: 0 | 1;
}

export interface EvaluateWorkflowRunRepairOptions {
  readonly manifest: TaskpackManifest;
  readonly taskpackPath: string;
  readonly repositoryRoot: string;
  readonly runRoot: string;
  readonly runId: string;
  readonly repository: string;
  readonly targetBranch: string;
  readonly tenant: TenantIdentity;
  readonly eventPayload: unknown;
  readonly auth: RepairChainAuth;
  readonly trustedCommitIdentities?: readonly GitCommitIdentity[] | undefined;
  readonly trustedPublisherLogins?: readonly string[] | undefined;
  readonly appSlug?: string | undefined;
  readonly policyProfile?: PolicyProfile | undefined;
  readonly hostPolicy?: ExecutionHostPolicy | undefined;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
  readonly sandboxHost?: SandboxHostEnvironment | undefined;
  readonly dedupCache?: RepairRunDedupCache | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest | undefined;
  readonly nonceGenerator?: (() => string) | undefined;
  readonly apiTimeoutMs?: number | undefined;
  readonly logTimeoutMs?: number | undefined;
  readonly maxLogStreamBytes?: number | undefined;
  readonly scrubber?: SecretScrubber | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface SupersedeOpenRepairPullRequestsOptions {
  readonly manifest: TaskpackManifest;
  readonly repository: string;
  readonly targetBranch: string;
  readonly eventPayload: unknown;
  readonly auth: RepairChainAuth;
  readonly trustedCommitIdentities?: readonly GitCommitIdentity[] | undefined;
  readonly trustedPublisherLogins?: readonly string[] | undefined;
  readonly appSlug?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly apiTimeoutMs?: number | undefined;
  readonly scrubber?: SecretScrubber | undefined;
}

export class RepairRunDedupCache {
  readonly #maxEntries: number;
  readonly #entries = new Set<string>();

  constructor(maxEntries = DEFAULT_DEDUP_CACHE_ENTRIES) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'dedupCache maxEntries must be a positive integer');
    }
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  add(key: string): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
      this.#entries.add(key);
      return;
    }
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.values().next().value;
      if (oldest !== undefined) {
        this.#entries.delete(oldest);
      }
    }
    this.#entries.add(key);
  }

  clear(): void {
    this.#entries.clear();
  }
}

export function buildRepairRunDedupKey(
  repository: string,
  workflowRunId: number,
  runAttempt: number,
  headSha: string,
): string {
  return `${repository.toLowerCase()}:${workflowRunId}:${runAttempt}:${headSha.toLowerCase()}`;
}

export class ByteRingBuffer {
  readonly #capacity: number;
  readonly #buf: Uint8Array;
  #writePos = 0;
  #totalBytes = 0;

  constructor(capacity = REPAIR_LOG_RING_BUFFER_BYTES) {
    if (typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity < 1) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'ByteRingBuffer capacity must be a positive integer');
    }
    this.#capacity = capacity;
    this.#buf = new Uint8Array(capacity);
  }

  get capacity(): number {
    return this.#capacity;
  }

  get totalBytesWritten(): number {
    return this.#totalBytes;
  }

  get truncated(): boolean {
    return this.#totalBytes > this.#capacity;
  }

  write(chunk: Uint8Array): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    this.#totalBytes += len;
    if (len >= this.#capacity) {
      this.#buf.set(chunk.subarray(len - this.#capacity), 0);
      this.#writePos = 0;
      return;
    }
    const firstPart = Math.min(len, this.#capacity - this.#writePos);
    this.#buf.set(chunk.subarray(0, firstPart), this.#writePos);
    if (firstPart < len) {
      this.#buf.set(chunk.subarray(firstPart), 0);
    }
    this.#writePos = (this.#writePos + len) % this.#capacity;
  }

  toBytes(): Uint8Array {
    if (this.#totalBytes <= this.#capacity) {
      return this.#buf.slice(0, this.#totalBytes);
    }
    const out = new Uint8Array(this.#capacity);
    const tailLen = this.#capacity - this.#writePos;
    out.set(this.#buf.subarray(this.#writePos), 0);
    if (this.#writePos > 0) {
      out.set(this.#buf.subarray(0, this.#writePos), tailLen);
    }
    return out;
  }

  toUtf8String(): string {
    const raw = this.toBytes();
    let start = 0;
    if (this.truncated) {
      const limit = Math.min(3, raw.byteLength);
      while (start < limit && (raw[start]! & 0xc0) === 0x80) {
        start += 1;
      }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(raw.subarray(start));
  }
}

function isPlainOrNullProtoRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLoopbackHost(hostname: string): boolean {
  const unbracketed = unbracketHostname(hostname).toLowerCase();
  return unbracketed === '127.0.0.1' || unbracketed === 'localhost' || unbracketed === '::1';
}

function validateApiBaseUrl(rawBaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'apiBaseUrl must be a valid URL', '/apiBaseUrl');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'apiBaseUrl must not contain credentials', '/apiBaseUrl');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      'apiBaseUrl must use https:// (or loopback http:// for local tests)',
      '/apiBaseUrl',
    );
  }
  return rawBaseUrl.replace(/\/+$/, '');
}

function buildScrubHelper(
  auth: RepairChainAuth,
  externalScrubber?: SecretScrubber | undefined,
): { readonly scrubber: SecretScrubber; readonly scrub: (text: string) => string } {
  const localScrubber = new SecretScrubber();
  if (auth.kind === 'token') {
    localScrubber.register(auth.token);
    externalScrubber?.register(auth.token);
  }
  const scrub = (text: string): string => {
    let out = localScrubber.scrub(text);
    if (externalScrubber !== undefined) out = externalScrubber.scrub(out);
    if (auth.kind === 'broker') out = auth.broker.scrub(out);
    return out;
  };
  return { scrubber: externalScrubber ?? localScrubber, scrub };
}

function validateRepairAuth(
  auth: RepairChainAuth,
  repository: string,
): void {
  if (!isPlainOrNullProtoRecord(auth)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'auth must be provided', '/auth');
  }
  if (auth.kind === 'broker') {
    if (auth.broker === undefined || !isPlainOrNullProtoRecord(auth.tenant)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'broker auth requires broker and tenant', '/auth');
    }
    if (auth.tenant.repositoryFullName.toLowerCase() !== repository.toLowerCase()) {
      throw new GitHubAppError(
        'TOKEN_SCOPE_VIOLATION',
        `tenant repository "${auth.tenant.repositoryFullName}" does not match repository "${repository}"`,
        '/auth/tenant/repositoryFullName',
      );
    }
    return;
  }
  if (auth.kind === 'token') {
    if (typeof auth.token !== 'string' || auth.token.trim().length === 0) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'GitHub token must be a non-empty string', '/auth/token');
    }
    return;
  }
  throw new GitHubAppError('ACTION_INPUT_INVALID', `unsupported auth kind "${String((auth as Record<string, unknown>)['kind'])}"`, '/auth/kind');
}

async function acquireBearerToken(
  auth: RepairChainAuth,
  profile: 'read_only' | 'read_actions' | 'publish_pull_request',
  scrubber: SecretScrubber,
): Promise<string> {
  if (auth.kind === 'token') {
    const trimmed = auth.token.trim();
    scrubber.register(trimmed);
    return trimmed;
  }
  const grant = await auth.broker.mint(auth.tenant, profile);
  scrubber.register(grant.token);
  return grant.token;
}

function createDeadlineSignal(timeoutMs: number, externalSignal?: AbortSignal | undefined): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
  readonly remainingMs: () => number;
} {
  const controller = new AbortController();
  const startedMs = performance.now();
  const deadlineMs = startedMs + timeoutMs;
  const timer = setTimeout(() => {
    controller.abort(new GitHubAppError('ACTION_INPUT_INVALID', `operation timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  const onAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new GitHubAppError('ACTION_INPUT_INVALID', 'operation aborted'));
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      onAbort();
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
    remainingMs: () => Math.max(0, Math.ceil(deadlineMs - performance.now())),
  };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (total + chunk.byteLength > maxBytes) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', `GitHub API response exceeded ${maxBytes} bytes`);
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

interface GitHubApiJsonResult {
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
  readonly detail: string;
  readonly kind: 'ok' | 'http_4xx' | 'http_5xx' | 'redirect' | 'network';
  readonly linkHeader?: string | null | undefined;
}

const MAX_WORKFLOW_JOBS_PAGES = 10;
const MAX_WORKFLOW_JOBS_TOTAL = 1_000;
const MAX_LINK_HEADER_URL_CHARS = 2_048;
const RESERVED_REPAIR_TRAILER_LINE_PATTERN = /^\s*Loopwright-(?:Repair|Failed|Root|Workflow)[A-Za-z0-9-]*\s*:/im;

function parseNextSameOriginLinkHeader(
  linkHeader: string | null | undefined,
  expectedOrigin: string,
): { readonly ok: true; readonly nextUrl: string | null } | { readonly ok: false; readonly detail: string } {
  if (linkHeader === null || linkHeader === undefined || linkHeader.trim().length === 0) {
    return { ok: true, nextUrl: null };
  }
  for (const part of linkHeader.split(',')) {
    const match = /^\s*<([^>]+)>\s*(.*)$/.exec(part);
    if (match === null) continue;
    const rawUrl = match[1]!;
    const params = match[2]!;
    if (!/;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(params)) continue;
    if (rawUrl.length > MAX_LINK_HEADER_URL_CHARS || /[\r\n\0]/.test(rawUrl)) {
      return { ok: false, detail: 'malformed pagination Link header URL' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, expectedOrigin);
    } catch {
      return { ok: false, detail: 'malformed pagination Link header URL' };
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return { ok: false, detail: 'pagination Link header URL must not embed credentials' };
    }
    if (parsed.origin !== expectedOrigin) {
      return { ok: false, detail: 'refused cross-origin pagination Link header' };
    }
    return { ok: true, nextUrl: parsed.toString() };
  }
  return { ok: true, nextUrl: null };
}

async function fetchGitHubApiJson(options: {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PATCH' | undefined;
  readonly token: string;
  readonly body?: unknown | undefined;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly timeoutMs: number;
  readonly scrub: (text: string) => string;
  readonly maxBytes?: number | undefined;
}): Promise<GitHubApiJsonResult> {
  const deadline = createDeadlineSignal(options.timeoutMs);
  try {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${options.token}`,
      'user-agent': 'loopwright-github-app',
    };
    const init: RequestInit = {
      method: options.method ?? 'GET',
      redirect: 'manual',
      headers,
      signal: deadline.signal,
    };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await options.fetchImpl(options.url, init);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: response.status,
        data: null,
        detail: `unexpected HTTP ${response.status} redirect from GitHub API`,
        kind: 'redirect',
      };
    }
    const maxBytes = options.maxBytes ?? (response.ok ? MAX_GITHUB_API_BODY_BYTES : MAX_ERROR_BODY_BYTES);
    const text = await readBoundedResponseText(response, maxBytes);
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const apiMsg = isPlainOrNullProtoRecord(parsed) && typeof parsed['message'] === 'string'
        ? parsed['message']
        : text.slice(0, 256);
      return {
        ok: false,
        status: response.status,
        data: parsed,
        detail: options.scrub(`GitHub API HTTP ${response.status}: ${apiMsg.replace(/\s+/g, ' ').trim()}`),
        kind: response.status >= 500 ? 'http_5xx' : 'http_4xx',
      };
    }
    if (text.trim().length > 0 && parsed === null) {
      return {
        ok: false,
        status: response.status,
        data: null,
        detail: 'GitHub API returned malformed JSON',
        kind: 'network',
      };
    }
    return {
      ok: true,
      status: response.status,
      data: parsed,
      detail: '',
      kind: 'ok',
      linkHeader: response.headers.get('link'),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 0,
      data: null,
      detail: options.scrub(`GitHub API request failed: ${msg.replace(/\s+/g, ' ').trim()}`),
      kind: 'network',
    };
  } finally {
    deadline.cleanup();
  }
}

export type DisplayTitleChainExtractResult =
  | { readonly kind: 'found'; readonly chainId: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous' };

export function extractDisplayTitleChainId(displayTitle: string): DisplayTitleChainExtractResult {
  if (typeof displayTitle !== 'string' || displayTitle.trim().length === 0) {
    return { kind: 'missing' };
  }
  const kvPattern = /\bloopwright_chain\s*[:=]\s*([0-9a-f]{16})(?![0-9a-f])/gi;
  const kvMatches = new Set<string>();
  for (const match of displayTitle.matchAll(kvPattern)) {
    if (match[1]) kvMatches.add(match[1].toLowerCase());
  }
  if (kvMatches.size > 1) return { kind: 'ambiguous' };
  if (kvMatches.size === 1) return { kind: 'found', chainId: [...kvMatches][0]! };

  const hexTokenPattern = /(?<![0-9a-f])[0-9a-f]{16}(?![0-9a-f])/gi;
  const tokenMatches = new Set<string>();
  for (const match of displayTitle.matchAll(hexTokenPattern)) {
    if (match[0]) tokenMatches.add(match[0].toLowerCase());
  }
  if (tokenMatches.size === 0) return { kind: 'missing' };
  if (tokenMatches.size > 1) return { kind: 'ambiguous' };
  return { kind: 'found', chainId: [...tokenMatches][0]! };
}

export function matchWorkflowRunStructuralFilters(
  triggers: TaskpackTriggersDeclaration,
  payload: unknown,
  repositoryFullName: string,
): boolean {
  const matchers = (triggers.events ?? []).filter(
    (m): m is WorkflowRunCompletedTriggerMatcher => m.on === 'workflow_run.completed',
  );
  if (matchers.length === 0) return false;
  const wrCheck = validateWorkflowRunCompletedPayload(payload, repositoryFullName);
  if (!wrCheck.ok) return false;
  for (const matcher of matchers) {
    if (!matcher.where.workflowPaths.includes(wrCheck.workflowPath)) continue;
    const allowedEvents = matcher.where.events ?? DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS;
    if (!allowedEvents.includes(wrCheck.triggeringEvent)) continue;
    if (matcher.where.branches !== undefined) {
      if (wrCheck.headBranch === null || !matcher.where.branches.includes(wrCheck.headBranch)) continue;
    }
    if (matcher.where.headBranchPrefixes !== undefined) {
      if (wrCheck.headBranch === null || !matcher.where.headBranchPrefixes.some(p => wrCheck.headBranch!.startsWith(p))) {
        continue;
      }
    }
    return true;
  }
  return false;
}

export function assertWorkflowRepairSandboxPosture(
  options: AssertWorkflowRepairSandboxPostureOptions,
): void {
  const sandboxPolicy = resolveEffectiveTaskpackSandboxPolicy(options.manifest, {
    workspaceRoot: options.repositoryRoot,
    ...(options.relativeTaskpackPath !== undefined ? { relativeTaskpackPath: options.relativeTaskpackPath } : {}),
    ...(options.policyProfile !== undefined ? { policyProfile: options.policyProfile } : {}),
    ...(options.hostPolicy !== undefined ? { hostPolicy: options.hostPolicy } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const negotiated = negotiateSandboxBackend(sandboxPolicy, options.sandboxHost);
  const hasEffectiveNetworkIsolation =
    negotiated.capabilities.includes('networkIsolation')
    && negotiated.networkMode !== 'allow-outbound';

  if (!hasEffectiveNetworkIsolation) {
    const manifestAllowed = options.manifest.spec.execution?.capabilities.allowUnisolatedWeb === true;
    const hostAllowed =
      options.hostPolicy?.allowUnisolatedWeb === true
      && options.hostPolicy?.allowPrivileged === true;
    if (!(manifestAllowed && hostAllowed)) {
      throw new GitHubAppError(
        'SANDBOX_CAPABILITY_INSUFFICIENT',
        `workflow_run repairChain execution requires a sandbox backend enforcing networkIsolation (networkMode != "allow-outbound"); negotiated "${negotiated.backendId}" (networkMode="${negotiated.networkMode}") lacks outbound network isolation and dual-key host authorization (allowPrivileged and allowUnisolatedWeb) is not enabled`,
        '/spec/repairChain',
      );
    }
  }
}

export function parseRepairCommitTrailers(
  commitMessage: string,
  expectedBranchChainId: string,
  expectedBranchAttempt: number,
): HostRepairCommitTrailers | null {
  if (typeof commitMessage !== 'string' || commitMessage.trim().length === 0) return null;
  const normalized = commitMessage.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const paragraphs = normalized.split(/\n{2,}/);
  const lastParagraph = paragraphs[paragraphs.length - 1];
  if (lastParagraph === undefined || lastParagraph.trim().length === 0) return null;

  const lines = lastParagraph.split('\n');
  const seenLoopwrightKeys = new Set<string>();
  const trailers = new Map<string, string>();

  for (const line of lines) {
    const match = TRAILER_LINE_PATTERN.exec(line);
    if (match === null) return null;
    const key = match[1]!;
    const value = match[2]!.trim();
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('loopwright-')) {
      if (seenLoopwrightKeys.has(lowerKey)) return null;
      seenLoopwrightKeys.add(lowerKey);
      trailers.set(lowerKey, value);
    }
  }

  const chainId = trailers.get(TRAILER_REPAIR_CHAIN.toLowerCase());
  const attemptRaw = trailers.get(TRAILER_REPAIR_ATTEMPT.toLowerCase());
  const failedRunIdRaw = trailers.get(TRAILER_FAILED_RUN_ID.toLowerCase());
  if (chainId === undefined || !REPAIR_CHAIN_HEX_PATTERN.test(chainId) || chainId !== expectedBranchChainId) {
    return null;
  }
  if (attemptRaw === undefined || !/^[1-9][0-9]*$/.test(attemptRaw)) return null;
  const repairAttempt = Number(attemptRaw);
  if (
    !Number.isSafeInteger(repairAttempt)
    || repairAttempt < 1
    || repairAttempt > MAX_REPAIR_CHAIN_ITERATIONS_CEILING
    || repairAttempt !== expectedBranchAttempt
  ) {
    return null;
  }
  if (failedRunIdRaw === undefined || !/^[1-9][0-9]*$/.test(failedRunIdRaw)) return null;
  const failedWorkflowRunId = Number(failedRunIdRaw);
  if (!Number.isSafeInteger(failedWorkflowRunId) || failedWorkflowRunId <= 0) return null;

  let failedRunAttempt = 1;
  const failedRunAttemptRaw = trailers.get(TRAILER_FAILED_RUN_ATTEMPT.toLowerCase());
  if (failedRunAttemptRaw !== undefined) {
    if (!/^[1-9][0-9]*$/.test(failedRunAttemptRaw)) return null;
    failedRunAttempt = Number(failedRunAttemptRaw);
    if (!Number.isSafeInteger(failedRunAttempt) || failedRunAttempt <= 0) return null;
  }

  let failedHeadSha: string | null = null;
  const failedHeadShaRaw = trailers.get(TRAILER_FAILED_HEAD_SHA.toLowerCase());
  if (failedHeadShaRaw !== undefined) {
    if (!COMMIT_SHA_PATTERN.test(failedHeadShaRaw)) return null;
    failedHeadSha = failedHeadShaRaw.toLowerCase();
  }

  let rootCommitSha: string | null = null;
  const rootCommitRaw = trailers.get(TRAILER_ROOT_COMMIT.toLowerCase());
  if (rootCommitRaw !== undefined) {
    if (!COMMIT_SHA_PATTERN.test(rootCommitRaw)) return null;
    rootCommitSha = rootCommitRaw.toLowerCase();
  }

  let workflowPath: string | null = null;
  const workflowPathRaw = trailers.get(TRAILER_WORKFLOW_PATH.toLowerCase());
  if (workflowPathRaw !== undefined) {
    if (!WORKFLOW_FILE_PATH_PATTERN.test(workflowPathRaw)) return null;
    workflowPath = workflowPathRaw;
  }

  return Object.freeze({
    chainId,
    repairAttempt,
    failedWorkflowRunId,
    failedRunAttempt,
    failedHeadSha,
    rootCommitSha,
    workflowPath,
  });
}

interface GitHubCommitSummary {
  readonly sha: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
  readonly parentSha: string | null;
}

interface RawGitHubPullRequest {
  readonly number: number;
  readonly state: string;
  readonly mergedAt: string | null;
  readonly title: string;
  readonly htmlUrl: string | null;
  readonly createdAtIso: string | null;
  readonly createdAtMs: number | null;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly userLogin: string | null;
  readonly sameRepoHead: boolean;
}

function parseRawGitHubPullRequest(raw: unknown, repository: string): RawGitHubPullRequest | null {
  if (!isPlainOrNullProtoRecord(raw)) return null;
  const prNumber = raw['number'];
  if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  const head = isPlainOrNullProtoRecord(raw['head']) ? raw['head'] : null;
  const base = isPlainOrNullProtoRecord(raw['base']) ? raw['base'] : null;
  if (head === null || base === null) return null;
  const headRef = typeof head['ref'] === 'string' ? head['ref'] : '';
  const headSha = typeof head['sha'] === 'string' ? head['sha'].trim().toLowerCase() : '';
  const baseRef = typeof base['ref'] === 'string' ? base['ref'] : '';
  if (headRef.length === 0 || !COMMIT_SHA_PATTERN.test(headSha)) return null;

  let sameRepoHead = true;
  const headRepo = isPlainOrNullProtoRecord(head['repo']) ? head['repo'] : null;
  if (headRepo !== null) {
    if (headRepo['fork'] === true) sameRepoHead = false;
    const fullName = headRepo['full_name'];
    if (typeof fullName === 'string' && fullName.toLowerCase() !== repository.toLowerCase()) {
      sameRepoHead = false;
    }
  } else if (head['repo'] === null) {
    sameRepoHead = false;
  }

  const userObj = isPlainOrNullProtoRecord(raw['user']) ? raw['user'] : null;
  const userLogin = typeof userObj?.['login'] === 'string' && userObj['login'].trim().length > 0
    ? userObj['login'].trim()
    : null;
  const createdAtIso = typeof raw['created_at'] === 'string' && raw['created_at'].trim().length > 0
    ? raw['created_at'].trim()
    : null;
  const parsedCreatedMs = createdAtIso !== null ? Date.parse(createdAtIso) : Number.NaN;
  const createdAtMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : null;

  return {
    number: prNumber,
    state: typeof raw['state'] === 'string' ? raw['state'] : 'closed',
    mergedAt: typeof raw['merged_at'] === 'string' && raw['merged_at'].trim().length > 0 ? raw['merged_at'].trim() : null,
    title: typeof raw['title'] === 'string' ? raw['title'] : '',
    htmlUrl: typeof raw['html_url'] === 'string' && raw['html_url'].trim().length > 0 ? raw['html_url'].trim() : null,
    createdAtIso,
    createdAtMs,
    headRef,
    headSha,
    baseRef,
    userLogin,
    sameRepoHead,
  };
}

function buildAllowedAuthorityIdentities(options: {
  readonly trustedCommitIdentities?: readonly GitCommitIdentity[] | undefined;
  readonly trustedPublisherLogins?: readonly string[] | undefined;
  readonly appSlug?: string | undefined;
}): {
  readonly allowedLogins: ReadonlySet<string>;
  readonly trustedIdentities: readonly GitCommitIdentity[];
} {
  const trustedIdentities = options.trustedCommitIdentities !== undefined && options.trustedCommitIdentities.length > 0
    ? options.trustedCommitIdentities
    : [DEFAULT_GIT_COMMIT_IDENTITY];
  const allowedLogins = new Set<string>([
    DEFAULT_GIT_COMMIT_IDENTITY.name.toLowerCase(),
  ]);
  for (const id of trustedIdentities) {
    if (id.name.trim().length > 0) {
      allowedLogins.add(id.name.trim().toLowerCase());
    }
  }
  for (const login of options.trustedPublisherLogins ?? []) {
    const trimmed = login.trim().toLowerCase();
    if (trimmed.length > 0) allowedLogins.add(trimmed);
  }
  if (typeof options.appSlug === 'string' && options.appSlug.trim().length > 0) {
    const slug = options.appSlug.trim().toLowerCase();
    allowedLogins.add(slug.endsWith('[bot]') ? slug : `${slug}[bot]`);
  }
  return { allowedLogins, trustedIdentities };
}

function isTrustedCommitterIdentity(
  committerName: string,
  committerEmail: string,
  allowedLogins: ReadonlySet<string>,
  trustedIdentities: readonly GitCommitIdentity[],
): boolean {
  const lowerEmail = committerEmail.trim().toLowerCase();
  const trimmedName = committerName.trim();
  for (const trusted of trustedIdentities) {
    if (trimmedName === trusted.name && lowerEmail === trusted.email.toLowerCase()) {
      return true;
    }
  }
  const lowerName = trimmedName.toLowerCase();
  if (lowerName.endsWith('[bot]') && allowedLogins.has(lowerName)) {
    const noreplyMatch = /^[1-9][0-9]*\+([^@]+)@users\.noreply\.github\.com$/i.exec(lowerEmail);
    if (noreplyMatch?.[1]?.toLowerCase() === lowerName) {
      return true;
    }
  }
  return false;
}

function parseGitHubCommitSummaryRecord(raw: unknown, fallbackSha?: string): GitHubCommitSummary | null {
  if (!isPlainOrNullProtoRecord(raw)) return null;
  const rawSha = typeof raw['sha'] === 'string' && COMMIT_SHA_PATTERN.test(raw['sha'])
    ? raw['sha'].toLowerCase()
    : fallbackSha;
  if (rawSha === undefined || !COMMIT_SHA_PATTERN.test(rawSha)) return null;
  const commitObj = isPlainOrNullProtoRecord(raw['commit']) ? raw['commit'] : null;
  const committerObj = commitObj !== null && isPlainOrNullProtoRecord(commitObj['committer'])
    ? commitObj['committer']
    : null;
  const committerName = typeof committerObj?.['name'] === 'string' ? committerObj['name'] : '';
  const committerEmail = typeof committerObj?.['email'] === 'string' ? committerObj['email'] : '';
  const message = typeof commitObj?.['message'] === 'string' ? commitObj['message'] : '';
  let parentSha: string | null = null;
  const parents = raw['parents'];
  if (Array.isArray(parents) && parents.length > 0 && isPlainOrNullProtoRecord(parents[0])) {
    const pSha = parents[0]['sha'];
    if (typeof pSha === 'string' && COMMIT_SHA_PATTERN.test(pSha)) {
      parentSha = pSha.toLowerCase();
    }
  }
  return Object.freeze({
    sha: rawSha,
    committerName,
    committerEmail,
    message,
    parentSha,
  });
}

class GitHubRepairApiClient {
  readonly #baseUrl: string;
  readonly #owner: string;
  readonly #repo: string;
  readonly #repository: string;
  readonly #token: string;
  readonly #fetchImpl: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #scrub: (text: string) => string;
  readonly #commitCache = new Map<string, GitHubCommitSummary>();
  readonly #commitPullsCache = new Map<string, readonly RawGitHubPullRequest[]>();
  readonly #pullCommitsCache = new Map<number, readonly GitHubCommitSummary[] | null>();

  constructor(options: {
    readonly baseUrl: string;
    readonly repository: string;
    readonly token: string;
    readonly fetchImpl: typeof globalThis.fetch;
    readonly timeoutMs: number;
    readonly scrub: (text: string) => string;
  }) {
    this.#baseUrl = options.baseUrl;
    this.#repository = options.repository;
    const [owner, repo] = options.repository.split('/') as [string, string];
    this.#owner = owner;
    this.#repo = repo;
    this.#token = options.token;
    this.#fetchImpl = options.fetchImpl;
    this.#timeoutMs = options.timeoutMs;
    this.#scrub = options.scrub;
  }

  async fetchCommit(sha: string): Promise<GitHubCommitSummary> {
    const normalizedSha = sha.toLowerCase();
    const cached = this.#commitCache.get(normalizedSha);
    if (cached !== undefined) return cached;
    const res = await fetchGitHubApiJson({
      url: `${this.#baseUrl}/repos/${this.#owner}/${this.#repo}/commits/${normalizedSha}`,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      scrub: this.#scrub,
    });
    if (!res.ok || !isPlainOrNullProtoRecord(res.data)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `failed to fetch commit ${normalizedSha}: ${res.detail}`);
    }
    const summary = parseGitHubCommitSummaryRecord(res.data, normalizedSha);
    if (summary === null) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `invalid commit payload for ${normalizedSha}`);
    }
    this.#commitCache.set(normalizedSha, summary);
    return summary;
  }

  async fetchPullCommits(prNumber: number): Promise<readonly GitHubCommitSummary[] | null> {
    if (this.#pullCommitsCache.has(prNumber)) {
      return this.#pullCommitsCache.get(prNumber) ?? null;
    }
    const res = await fetchGitHubApiJson({
      url: `${this.#baseUrl}/repos/${this.#owner}/${this.#repo}/pulls/${prNumber}/commits?per_page=100`,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      scrub: this.#scrub,
    });
    if (!res.ok) {
      if (res.status === 404) {
        this.#pullCommitsCache.set(prNumber, null);
        return null;
      }
      throw new GitHubAppError('ACTION_INPUT_INVALID', `failed to list commits for pull request #${prNumber}: ${res.detail}`);
    }
    if (!Array.isArray(res.data)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `pull request #${prNumber} commits response must be an array`);
    }
    const commits: GitHubCommitSummary[] = [];
    for (const item of res.data) {
      const parsed = parseGitHubCommitSummaryRecord(item);
      if (parsed !== null) {
        this.#commitCache.set(parsed.sha, parsed);
        commits.push(parsed);
      }
    }
    const frozen = Object.freeze(commits);
    this.#pullCommitsCache.set(prNumber, frozen);
    return frozen;
  }

  async fetchCommitPulls(sha: string): Promise<readonly RawGitHubPullRequest[]> {
    const normalizedSha = sha.toLowerCase();
    const cached = this.#commitPullsCache.get(normalizedSha);
    if (cached !== undefined) return cached;
    const res = await fetchGitHubApiJson({
      url: `${this.#baseUrl}/repos/${this.#owner}/${this.#repo}/commits/${normalizedSha}/pulls?per_page=30`,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      scrub: this.#scrub,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `failed to list pull requests for commit ${normalizedSha}: ${res.detail}`,
      );
    }
    const prs: RawGitHubPullRequest[] = [];
    for (const raw of res.data) {
      const parsed = parseRawGitHubPullRequest(raw, this.#repository);
      if (parsed !== null) prs.push(parsed);
    }
    this.#commitPullsCache.set(normalizedSha, prs);
    return prs;
  }

  async fetchRecentCommitShas(headSha: string, perPage = MAX_COMMIT_ANCESTOR_LOOKBACK): Promise<readonly string[]> {
    const res = await fetchGitHubApiJson({
      url: `${this.#baseUrl}/repos/${this.#owner}/${this.#repo}/commits?sha=${headSha.toLowerCase()}&per_page=${perPage}`,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      scrub: this.#scrub,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `failed to list ancestor commits for ${headSha}: ${res.detail}`,
      );
    }
    const shas: string[] = [];
    for (const item of res.data) {
      if (isPlainOrNullProtoRecord(item) && typeof item['sha'] === 'string' && COMMIT_SHA_PATTERN.test(item['sha'])) {
        shas.push(item['sha'].toLowerCase());
      }
    }
    return shas;
  }

  async fetchPullRequestsPage(options: {
    readonly state: 'all' | 'open';
    readonly page: number;
    readonly perPage: number;
    readonly base?: string | undefined;
  }): Promise<readonly RawGitHubPullRequest[]> {
    const baseQuery = options.base !== undefined ? `&base=${encodeURIComponent(options.base)}` : '';
    const sortQuery = options.state === 'all' ? '&sort=created&direction=desc' : '';
    const url = `${this.#baseUrl}/repos/${this.#owner}/${this.#repo}/pulls?state=${options.state}${sortQuery}${baseQuery}&per_page=${options.perPage}&page=${options.page}`;
    const res = await fetchGitHubApiJson({
      url,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      scrub: this.#scrub,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `failed to list pull requests: ${res.detail}`);
    }
    const prs: RawGitHubPullRequest[] = [];
    for (const raw of res.data) {
      const parsed = parseRawGitHubPullRequest(raw, this.#repository);
      if (parsed !== null) prs.push(parsed);
    }
    return prs;
  }
}

async function verifyCandidateRepairPullRequest(
  pr: RawGitHubPullRequest,
  branchPrefix: string,
  client: GitHubRepairApiClient,
  allowedLogins: ReadonlySet<string>,
  trustedIdentities: readonly GitCommitIdentity[],
): Promise<VerifiedRepairPullRequestRecord | null> {
  if (!pr.sameRepoHead) return null;
  if (!pr.headRef.startsWith(branchPrefix)) return null;

  const suffix = pr.headRef.slice(branchPrefix.length);
  const branchMatch = /^([0-9a-f]{16})\/([1-9][0-9]*)$/.exec(suffix);
  if (branchMatch === null) return null;
  const branchChainId = branchMatch[1]!;
  const branchAttempt = Number(branchMatch[2]!);
  if (!Number.isSafeInteger(branchAttempt) || branchAttempt < 1 || branchAttempt > MAX_REPAIR_CHAIN_ITERATIONS_CEILING) {
    return null;
  }

  if (pr.userLogin === null || !allowedLogins.has(pr.userLogin.toLowerCase())) {
    return null;
  }

  let verifiedCommit: GitHubCommitSummary | null = null;
  let verifiedTrailers: HostRepairCommitTrailers | null = null;

  const prCommits = await client.fetchPullCommits(pr.number);
  if (prCommits !== null) {
    if (prCommits.length === 0) return null;
    for (const candidateCommit of prCommits) {
      const isTrusted = isTrustedCommitterIdentity(
        candidateCommit.committerName,
        candidateCommit.committerEmail,
        allowedLogins,
        trustedIdentities,
      );
      if (!isTrusted) {
        if (RESERVED_REPAIR_TRAILER_LINE_PATTERN.test(candidateCommit.message)) {
          return null;
        }
        continue;
      }
      const parsedTrailers = parseRepairCommitTrailers(candidateCommit.message, branchChainId, branchAttempt);
      if (parsedTrailers === null) continue;
      // When a human follow-up commit sits on top of the host-authored repair commit (so candidateCommit !== pr.headSha),
      // require Loopwright-Root-Commit in addition to Loopwright-Repair-Chain and Loopwright-Repair-Attempt.
      if (candidateCommit.sha !== pr.headSha && parsedTrailers.rootCommitSha === null) {
        continue;
      }
      if (verifiedTrailers !== null) {
        if (
          verifiedTrailers.chainId !== parsedTrailers.chainId
          || verifiedTrailers.repairAttempt !== parsedTrailers.repairAttempt
          || (
            verifiedTrailers.rootCommitSha !== null
            && parsedTrailers.rootCommitSha !== null
            && verifiedTrailers.rootCommitSha !== parsedTrailers.rootCommitSha
          )
        ) {
          return null;
        }
      }
      verifiedCommit = candidateCommit;
      verifiedTrailers = parsedTrailers;
    }
  } else {
    const commit = await client.fetchCommit(pr.headSha);
    if (!isTrustedCommitterIdentity(commit.committerName, commit.committerEmail, allowedLogins, trustedIdentities)) {
      return null;
    }
    const trailers = parseRepairCommitTrailers(commit.message, branchChainId, branchAttempt);
    if (trailers !== null) {
      verifiedCommit = commit;
      verifiedTrailers = trailers;
    }
  }

  if (verifiedCommit === null || verifiedTrailers === null) return null;

  const state: 'open' | 'closed' | 'merged' = pr.mergedAt !== null
    ? 'merged'
    : (pr.state === 'open' ? 'open' : 'closed');

  return Object.freeze({
    prNumber: pr.number,
    state,
    branchName: pr.headRef,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    parentCommitSha: verifiedCommit.parentSha,
    title: pr.title,
    htmlUrl: pr.htmlUrl,
    createdAtMs: pr.createdAtMs,
    createdAtIso: pr.createdAtIso,
    mergedAtIso: pr.mergedAt,
    trailers: verifiedTrailers,
  });
}

async function attributeWorkflowRunCommitSha(options: {
  readonly repository: string;
  readonly workflowPath: string;
  readonly headSha: string;
  readonly displayChainId: string | null;
  readonly branchPrefix: string;
  readonly client: GitHubRepairApiClient;
  readonly allowedLogins: ReadonlySet<string>;
  readonly trustedIdentities: readonly GitCommitIdentity[];
}): Promise<
  | { readonly ok: true; readonly attributedCommitSha: string }
  | { readonly ok: false; readonly code: 'TASKPACK_SCOPE_VIOLATION'; readonly reason: string; readonly detail: string }
> {
  const { repository, workflowPath, headSha, displayChainId, branchPrefix, client, allowedLogins, trustedIdentities } = options;
  if (displayChainId === null) {
    return { ok: true, attributedCommitSha: headSha };
  }
  if (computeRepairChainId(repository, headSha, workflowPath) === displayChainId) {
    return { ok: true, attributedCommitSha: headSha };
  }

  const headPulls = await client.fetchCommitPulls(headSha);
  for (const pr of headPulls) {
    if (!pr.headRef.startsWith(branchPrefix)) continue;
    const verified = await verifyCandidateRepairPullRequest(pr, branchPrefix, client, allowedLogins, trustedIdentities);
    if (verified === null) {
      return {
        ok: false,
        code: 'TASKPACK_SCOPE_VIOLATION',
        reason: 'repair_chain_tamper_detected',
        detail: `candidate repair PR #${pr.number} (${pr.headRef}) failed host authority verification`,
      };
    }
    if (verified.trailers.chainId === displayChainId) {
      return { ok: true, attributedCommitSha: headSha };
    }
  }

  const recentShas = await client.fetchRecentCommitShas(headSha, MAX_COMMIT_ANCESTOR_LOOKBACK);
  for (const sha of recentShas) {
    if (computeRepairChainId(repository, sha, workflowPath) === displayChainId) {
      return { ok: true, attributedCommitSha: sha };
    }
  }

  return {
    ok: false,
    code: 'TASKPACK_SCOPE_VIOLATION',
    reason: 'display_title_chain_mismatch',
    detail: `workflow_run display_title chain "${displayChainId}" did not match head commit "${headSha.slice(0, 12)}" or recent ancestors`,
  };
}

function selectPrimaryFailedJob(jobsRaw: unknown): {
  readonly jobId: number;
  readonly jobName: string;
  readonly jobConclusion: string;
} | null {
  if (!isPlainOrNullProtoRecord(jobsRaw) || !Array.isArray(jobsRaw['jobs'])) return null;
  const priorityMap: Readonly<Record<string, number>> = {
    failure: 0,
    timed_out: 1,
    cancelled: 2,
  };
  const candidates: Array<{
    readonly jobId: number;
    readonly jobName: string;
    readonly jobConclusion: string;
    readonly priority: number;
    readonly completedAtMs: number;
  }> = [];

  for (const item of jobsRaw['jobs']) {
    if (!isPlainOrNullProtoRecord(item)) continue;
    const id = item['id'];
    const conclusion = typeof item['conclusion'] === 'string' ? item['conclusion'].trim() : '';
    const priority = priorityMap[conclusion];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || priority === undefined) {
      continue;
    }
    const name = typeof item['name'] === 'string' && item['name'].trim().length > 0
      ? item['name'].trim()
      : `job-${id}`;
    const completedAtRaw = typeof item['completed_at'] === 'string' ? Date.parse(item['completed_at']) : Number.NaN;
    const completedAtMs = Number.isFinite(completedAtRaw) ? completedAtRaw : Number.POSITIVE_INFINITY;
    candidates.push({ jobId: id, jobName: name, jobConclusion: conclusion, priority, completedAtMs });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.completedAtMs !== b.completedAtMs) return a.completedAtMs - b.completedAtMs;
    return a.jobId - b.jobId;
  });
  const winner = candidates[0]!;
  return { jobId: winner.jobId, jobName: winner.jobName, jobConclusion: winner.jobConclusion };
}

function registerRedirectCredentialsInScrubber(redirectUrl: URL, scrubber: SecretScrubber): void {
  scrubber.register(redirectUrl.toString());
  if (redirectUrl.search.length > 8) {
    scrubber.register(redirectUrl.search.slice(1));
  }
}

async function streamWebResponseToRingBuffer(
  response: Response,
  ring: ByteRingBuffer,
  maxStreamBytes: number,
  remainingMs: () => number,
): Promise<number> {
  if (response.body === null) return 0;
  const reader = response.body.getReader();
  let totalWireBytes = 0;
  try {
    while (true) {
      if (remainingMs() <= 0) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflow job log stream timed out');
      }
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      totalWireBytes += chunk.byteLength;
      if (totalWireBytes > maxStreamBytes) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `workflow job log stream exceeded ${maxStreamBytes} bytes`,
        );
      }
      ring.write(chunk);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return totalWireBytes;
}

async function streamHttpsRedirectToRingBuffer(options: {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly ring: ByteRingBuffer;
  readonly maxStreamBytes: number;
  readonly signal: AbortSignal;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest | undefined;
  readonly scrub: (text: string) => string;
}): Promise<number> {
  const { url, headers, ring, maxStreamBytes, signal, lookupImpl, httpsRequestImpl, scrub } = options;
  assertNoEnvProxyBypass({ env: process.env, execArgv: process.execArgv });
  const guardedLookup = createGuardedLookup(lookupImpl, undefined, signal);
  const reqImpl = httpsRequestImpl ?? nodeHttpsRequest;

  return await new Promise<number>((resolveStream, rejectStream) => {
    let settled = false;
    const finishErr = (err: unknown): void => {
      if (settled) return;
      settled = true;
      const detail = err instanceof Error ? err.message : String(err);
      rejectStream(err instanceof GitHubAppError ? err : new GitHubAppError('ACTION_INPUT_INVALID', scrub(detail)));
    };
    const finishOk = (bytes: number): void => {
      if (settled) return;
      settled = true;
      resolveStream(bytes);
    };

    const req = reqImpl(
      url,
      {
        method: 'GET',
        headers,
        agent: false,
        lookup: guardedLookup,
        signal,
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finishErr(new GitHubAppError('ACTION_INPUT_INVALID', 'log_redirect_hop_limit_exceeded: nested redirect refused'));
          return;
        }
        if (status !== 200) {
          res.resume();
          finishErr(new GitHubAppError('ACTION_INPUT_INVALID', `blob log download returned HTTP ${status}`));
          return;
        }

        const rawEncoding = typeof res.headers['content-encoding'] === 'string'
          ? res.headers['content-encoding'].trim().toLowerCase()
          : '';
        let decodedStream: Readable = res;
        if (rawEncoding === 'gzip' || rawEncoding === 'x-gzip') {
          decodedStream = res.pipe(createGunzip());
        } else if (rawEncoding === 'deflate') {
          decodedStream = res.pipe(createInflate());
        } else if (rawEncoding === 'br') {
          decodedStream = res.pipe(createBrotliDecompress());
        } else if (rawEncoding !== '' && rawEncoding !== 'identity') {
          res.resume();
          finishErr(new GitHubAppError('ACTION_INPUT_INVALID', `unsupported log content-encoding "${rawEncoding}"`));
          return;
        }

        let rawWireBytes = 0;
        let decodedBytes = 0;
        const abortOverflow = (kind: string): void => {
          const err = new GitHubAppError('ACTION_INPUT_INVALID', `${kind} exceeded ${maxStreamBytes} bytes`);
          res.destroy(err);
          if (decodedStream !== res) decodedStream.destroy(err);
          req.destroy(err);
          finishErr(err);
        };

        res.on('data', (chunk: Buffer) => {
          rawWireBytes += chunk.byteLength;
          if (rawWireBytes > maxStreamBytes) {
            abortOverflow('workflow job log wire stream');
          }
        });
        if (decodedStream !== res) {
          res.on('error', err => finishErr(err));
        }
        decodedStream.on('data', (chunk: Buffer) => {
          decodedBytes += chunk.byteLength;
          if (decodedBytes > maxStreamBytes) {
            abortOverflow('workflow job log decompressed stream');
            return;
          }
          ring.write(chunk);
        });
        decodedStream.on('error', err => finishErr(err));
        decodedStream.on('end', () => finishOk(Math.max(rawWireBytes, decodedBytes)));
      },
    );

    req.on('error', err => finishErr(err));
    req.end();
  });
}

export async function downloadWorkflowJobLogTail(
  options: DownloadWorkflowJobLogOptions,
): Promise<DownloadedWorkflowJobLog> {
  if (typeof options.repository !== 'string' || !REPOSITORY_FULL_NAME_PATTERN.test(options.repository)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', `invalid repository "${String(options.repository)}"`);
  }
  if (!Number.isSafeInteger(options.workflowRunId) || options.workflowRunId <= 0) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflowRunId must be a positive integer');
  }
  if (!Number.isSafeInteger(options.runAttempt) || options.runAttempt <= 0) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'runAttempt must be a positive integer');
  }
  validateRepairAuth(options.auth, options.repository);

  const timeoutMs = options.timeoutMs ?? DEFAULT_REPAIR_LOG_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REPAIR_LOG_TIMEOUT_MS) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `log timeoutMs must be an integer within 1..${MAX_REPAIR_LOG_TIMEOUT_MS}`,
    );
  }
  const ringBufferBytes = options.ringBufferBytes ?? REPAIR_LOG_RING_BUFFER_BYTES;
  const maxStreamBytes = options.maxStreamBytes ?? MAX_REPAIR_LOG_STREAM_BYTES;
  if (!Number.isSafeInteger(maxStreamBytes) || maxStreamBytes < 1 || maxStreamBytes > MAX_REPAIR_LOG_STREAM_BYTES) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `maxStreamBytes must be within 1..${MAX_REPAIR_LOG_STREAM_BYTES}`,
    );
  }

  const baseUrl = validateApiBaseUrl(options.apiBaseUrl ?? 'https://api.github.com');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { scrubber, scrub } = buildScrubHelper(options.auth, options.scrubber);
  const [owner, repo] = options.repository.split('/') as [string, string];

  const token = await acquireBearerToken(options.auth, 'read_actions', scrubber);
  const deadline = createDeadlineSignal(timeoutMs, options.signal);

  try {
    const baseOrigin = new URL(baseUrl).origin;
    const attemptJobsUrl = `${baseUrl}/repos/${owner}/${repo}/actions/runs/${options.workflowRunId}/attempts/${options.runAttempt}/jobs?per_page=100`;
    let currentJobsUrl: string | null = attemptJobsUrl;
    let jobsRes = await fetchGitHubApiJson({
      url: currentJobsUrl,
      token,
      fetchImpl,
      timeoutMs: Math.max(1, deadline.remainingMs()),
      scrub,
    });
    if (!jobsRes.ok && jobsRes.status === 404) {
      currentJobsUrl = `${baseUrl}/repos/${owner}/${repo}/actions/runs/${options.workflowRunId}/jobs?filter=latest&per_page=100`;
      jobsRes = await fetchGitHubApiJson({
        url: currentJobsUrl,
        token,
        fetchImpl,
        timeoutMs: Math.max(1, deadline.remainingMs()),
        scrub,
      });
    }
    if (!jobsRes.ok) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `failed to list workflow run jobs: ${jobsRes.detail}`);
    }

    const allJobs: unknown[] = [];
    const visitedJobUrls = new Set<string>([currentJobsUrl]);
    let pageCount = 0;

    while (true) {
      pageCount += 1;
      if (isPlainOrNullProtoRecord(jobsRes.data) && Array.isArray(jobsRes.data['jobs'])) {
        for (const item of jobsRes.data['jobs']) {
          if (allJobs.length >= MAX_WORKFLOW_JOBS_TOTAL) break;
          allJobs.push(item);
        }
      }
      if (pageCount >= MAX_WORKFLOW_JOBS_PAGES || allJobs.length >= MAX_WORKFLOW_JOBS_TOTAL) {
        break;
      }
      const nextLink = parseNextSameOriginLinkHeader(jobsRes.linkHeader, baseOrigin);
      if (!nextLink.ok) {
        throw new GitHubAppError('TASKPACK_SCOPE_VIOLATION', scrub(nextLink.detail));
      }
      if (nextLink.nextUrl === null || visitedJobUrls.has(nextLink.nextUrl)) {
        break;
      }
      visitedJobUrls.add(nextLink.nextUrl);
      jobsRes = await fetchGitHubApiJson({
        url: nextLink.nextUrl,
        token,
        fetchImpl,
        timeoutMs: Math.max(1, deadline.remainingMs()),
        scrub,
      });
      if (!jobsRes.ok) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', `failed to list workflow run jobs: ${jobsRes.detail}`);
      }
    }

    const failedJob = selectPrimaryFailedJob({ jobs: allJobs });
    if (failedJob === null) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `no_failed_job_found: workflow run ${options.workflowRunId}#${options.runAttempt} has no failed/timed_out/cancelled job`,
      );
    }

    const hop0UrlString = `${baseUrl}/repos/${owner}/${repo}/actions/jobs/${failedJob.jobId}/logs`;
    const hop0Parsed = new URL(hop0UrlString);
    const hop0IsLoopbackHttp = hop0Parsed.protocol === 'http:' && isLoopbackHost(hop0Parsed.hostname);

    const hop0Response = await fetchImpl(hop0UrlString, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'loopwright-github-app',
      },
      signal: deadline.signal,
    });

    const ring = new ByteRingBuffer(ringBufferBytes);
    if (hop0Response.status === 200) {
      const totalStreamBytes = await streamWebResponseToRingBuffer(
        hop0Response,
        ring,
        maxStreamBytes,
        deadline.remainingMs,
      );
      return {
        jobId: failedJob.jobId,
        jobName: failedJob.jobName,
        jobConclusion: failedJob.jobConclusion,
        rawTailText: ring.toUtf8String(),
        totalStreamBytes,
        ringTruncated: ring.truncated,
        redirectCount: 0,
      };
    }

    if (
      hop0Response.status === 301
      || hop0Response.status === 302
      || hop0Response.status === 303
      || hop0Response.status === 307
      || hop0Response.status === 308
    ) {
      await hop0Response.body?.cancel().catch(() => undefined);
      const rawLocation = hop0Response.headers.get('location') ?? '';
      if (
        rawLocation.trim().length === 0
        || rawLocation.length > MAX_LOCATION_HEADER_CHARS
        || /[\r\n\0]/.test(rawLocation)
      ) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflow job log redirect missing valid Location header');
      }
      let redirectUrl: URL;
      try {
        redirectUrl = new URL(rawLocation, hop0Parsed);
      } catch {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflow job log redirect Location is not a valid URL');
      }
      registerRedirectCredentialsInScrubber(redirectUrl, scrubber);

      if (redirectUrl.username !== '' || redirectUrl.password !== '') {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflow job log redirect URL must not embed credentials');
      }
      const allowedScheme = redirectUrl.protocol === 'https:'
        || (hop0IsLoopbackHttp && redirectUrl.protocol === 'http:' && isLoopbackHost(redirectUrl.hostname));
      if (!allowedScheme) {
        throw new GitHubAppError(
          'TASKPACK_SCOPE_VIOLATION',
          `refused workflow job log redirect to disallowed scheme/host "${scrub(redirectUrl.origin)}"`,
        );
      }
      const unbracketedRedirectHost = unbracketHostname(redirectUrl.hostname);
      if (!hop0IsLoopbackHttp) {
        if (isIpLiteral(unbracketedRedirectHost)) {
          throw new GitHubAppError(
            'TASKPACK_SCOPE_VIOLATION',
            `refused workflow job log redirect to blocked IP host "${scrub(redirectUrl.hostname)}"`,
          );
        }
        if (normalizeDnsHostname(unbracketedRedirectHost) === null) {
          throw new GitHubAppError(
            'TASKPACK_SCOPE_VIOLATION',
            `refused workflow job log redirect to invalid hostname "${scrub(redirectUrl.hostname)}"`,
          );
        }
      }

      // Unconditional Authorization stripping on Hop 1 (even on same-host loopback test mocks).
      const blobHeaders: Record<string, string> = {
        accept: 'text/plain, */*',
        'user-agent': 'loopwright-github-app',
      };

      let totalStreamBytes: number;
      // Only loopback http:// test endpoints may use plain fetchImpl on Hop 1; non-loopback
      // redirects MUST ALWAYS go through guarded node:https (env-proxy check + DNS pinning).
      if (!hop0IsLoopbackHttp) {
        totalStreamBytes = await streamHttpsRedirectToRingBuffer({
          url: redirectUrl,
          headers: blobHeaders,
          ring,
          maxStreamBytes,
          signal: deadline.signal,
          lookupImpl: options.lookupImpl,
          httpsRequestImpl: options.httpsRequestImpl,
          scrub,
        });
      } else {
        const hop1Response = await fetchImpl(redirectUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: blobHeaders,
          signal: deadline.signal,
        });
        if (hop1Response.status >= 300 && hop1Response.status < 400) {
          await hop1Response.body?.cancel().catch(() => undefined);
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            'log_redirect_hop_limit_exceeded: workflow job log blob URL attempted a nested redirect',
          );
        }
        if (hop1Response.status !== 200) {
          await hop1Response.body?.cancel().catch(() => undefined);
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `workflow job log blob download failed with HTTP ${hop1Response.status}`,
          );
        }
        totalStreamBytes = await streamWebResponseToRingBuffer(
          hop1Response,
          ring,
          maxStreamBytes,
          deadline.remainingMs,
        );
      }

      return {
        jobId: failedJob.jobId,
        jobName: failedJob.jobName,
        jobConclusion: failedJob.jobConclusion,
        rawTailText: ring.toUtf8String(),
        totalStreamBytes,
        ringTruncated: ring.truncated,
        redirectCount: 1,
      };
    }

    await hop0Response.body?.cancel().catch(() => undefined);
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `workflow job log endpoint returned unexpected HTTP ${hop0Response.status}`,
    );
  } finally {
    deadline.cleanup();
  }
}

function escapeUntrustedWorkflowLogText(text: string): string {
  return text
    .replace(/<(\/?)\s*untrusted_workflow_log\b/gi, '&lt;$1untrusted_workflow_log')
    .replace(/<(\/?)\s*untrusted_web_content\b/gi, '&lt;$1untrusted_web_content')
    .replace(/<(\/?)\s*operator_guidance\b/gi, '&lt;$1operator_guidance');
}

export function frameUntrustedWorkflowLog(
  rawTailText: string,
  options: {
    readonly tenant: TenantIdentity;
    readonly repository: string;
    readonly workflowRunId: number;
    readonly runAttempt: number;
    readonly jobId: number;
    readonly runUrl: string;
    readonly ringTruncated: boolean;
    readonly scrubber: SecretScrubber;
    readonly nonceGenerator?: (() => string) | undefined;
  },
): {
  readonly nonce: string;
  readonly diagnostic: TaskpackRunDiagnostic;
  readonly framedBytes: Buffer;
  readonly sha256: string;
} {
  const nonce = options.nonceGenerator?.() ?? randomBytes(16).toString('hex');
  if (!NONCE_HEX_PATTERN.test(nonce)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'workflow log framing nonce must be 32 lowercase hex characters');
  }
  const normalizedRaw = rawTailText.replace(/\0/g, '').replace(/\r\n?/g, '\n');
  const scrubbedInput = options.scrubber.scrub(normalizedRaw);
  const intake = prepareTaskpackIntake(
    {
      mode: 'run-url',
      tenant: options.tenant,
      identityRepository: options.repository,
      url: options.runUrl,
      jobLogText: scrubbedInput,
    },
    { diagnosticLogLimit: WORKFLOW_RUN_DIAGNOSTIC_LOG_LIMIT },
  );
  if (intake.kind !== 'run-url' || intake.disposition !== 'ready') {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      intake.kind === 'run-url' && intake.disposition === 'blocked' ? intake.detail : 'invalid workflow run URL',
    );
  }
  const sentinelFree = stripGuidanceSentinels(intake.diagnostic.jobLogText);
  const escapedBody = escapeUntrustedWorkflowLogText(sentinelFree);
  const rebounded = boundDiagnosticLog(escapedBody, WORKFLOW_RUN_DIAGNOSTIC_LOG_LIMIT);
  const totalTruncated = options.ringTruncated || intake.diagnostic.truncated || rebounded.truncated;

  const safeRepo = escapeUntrustedWorkflowLogText(
    stripGuidanceSentinels(options.scrubber.scrub(options.repository)),
  ).replace(/["\r\n<>]/g, '');
  const framedText = options.scrubber.scrub(
    `<untrusted_workflow_log nonce="${nonce}" repository="${safeRepo}" run_id="${options.workflowRunId}" run_attempt="${options.runAttempt}" job_id="${options.jobId}" truncated="${String(totalTruncated)}">\n${rebounded.jobLogText}\n</untrusted_workflow_log>\n`,
  );
  const framedBytes = Buffer.from(framedText, 'utf8');
  assertCleanArtifact(framedBytes, options.scrubber, REPAIR_DIAGNOSTIC_RESOURCE_PATH);
  const sha256 = createHash('sha256').update(framedBytes).digest('hex');

  return {
    nonce,
    diagnostic: {
      ...intake.diagnostic,
      jobLogText: rebounded.jobLogText,
      truncated: totalTruncated,
    },
    framedBytes,
    sha256,
  };
}

function canonicalJson(value: unknown): string {
  const serialize = (node: unknown): string => {
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'number') {
        return JSON.stringify(Object.is(node, -0) ? 0 : node);
      }
      return JSON.stringify(node);
    }
    if (Array.isArray(node)) {
      return `[${node.map(serialize).join(',')}]`;
    }
    const keys = Object.keys(node as Record<string, unknown>)
      .filter(k => (node as Record<string, unknown>)[k] !== undefined)
      .sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${serialize((node as Record<string, unknown>)[key])}`).join(',')}}`;
  };
  return serialize(value);
}

function sanitizeCampaignNameSlug(raw: string): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'taskpack';
}

async function emitBreakoutRequestArtifact(options: {
  readonly repository: string;
  readonly repositoryRoot: string;
  readonly runRoot: string;
  readonly runId: string;
  readonly taskpackName: string;
  readonly taskpackPath: string;
  readonly targetBranch: string;
  readonly repairChain: TaskpackRepairChainDeclaration;
  readonly exhaustedReason: RepairChainExhaustedReason;
  readonly chainId: string;
  readonly rootCommitSha: string;
  readonly workflowPath: string;
  readonly attemptedIteration: number;
  readonly repairPrsLast24h: number;
  readonly history: readonly VerifiedRepairPullRequestRecord[];
  readonly workflowRunId: number;
  readonly runAttempt: number;
  readonly headSha: string;
  readonly headBranch: string;
  readonly triggeringEvent: string;
  readonly conclusion: string;
  readonly runUrl: string;
  readonly auth: RepairChainAuth;
  readonly apiBaseUrl: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest | undefined;
  readonly scrubber: SecretScrubber;
  readonly now: () => Date;
}): Promise<{ readonly artifact: BreakoutRequestArtifactV1; readonly artifactPath: string }> {
  const realRunRoot = await realpath(options.runRoot);
  const realRepoRoot = await realpath(options.repositoryRoot);
  const safeRunId = normalizeControllerRunId(options.runId);
  const runDir = join(realRunRoot, safeRunId);
  const artifactDir = join(runDir, 'artifacts');
  if (insideRoot(artifactDir, realRepoRoot)) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      'breakout-request artifact directory must live outside repositoryRoot',
    );
  }

  let failedJobId: number | null = null;
  let failedJobName: string | null = null;
  let diagnosticTail: string | null = null;
  let diagnosticTruncated = false;

  try {
    const logResult = await downloadWorkflowJobLogTail({
      repository: options.repository,
      workflowRunId: options.workflowRunId,
      runAttempt: options.runAttempt,
      auth: options.auth,
      apiBaseUrl: options.apiBaseUrl,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
      httpsRequestImpl: options.httpsRequestImpl,
      timeoutMs: 10_000,
      scrubber: options.scrubber,
    });
    failedJobId = logResult.jobId;
    failedJobName = options.scrubber.scrub(logResult.jobName);
    const cleaned = stripGuidanceSentinels(
      options.scrubber.scrub(logResult.rawTailText.replace(/\0/g, '').replace(/\r\n?/g, '\n')),
    );
    const bounded = boundDiagnosticLog(cleaned, WORKFLOW_RUN_DIAGNOSTIC_LOG_LIMIT);
    diagnosticTail = bounded.jobLogText;
    diagnosticTruncated = bounded.truncated || logResult.ringTruncated;
  } catch {
    // Best-effort read-only log capture; degrade gracefully without blocking breakout emission.
  }

  const emittedAtIso = options.now().toISOString();
  const payloadWithoutDigest = {
    schemaVersion: BREAKOUT_REQUEST_SCHEMA_VERSION,
    kind: BREAKOUT_REQUEST_KIND,
    status: 'REPAIR_CHAIN_EXHAUSTED' as const,
    exhaustedReason: options.exhaustedReason,
    emittedAtIso,
    manualCommandHint: options.scrubber.scrub(
      `loopwright evolve --campaign <path> --taskpack ${options.taskpackPath} --target-branch ${options.targetBranch}`,
    ),
    repository: options.repository,
    taskpackName: options.taskpackName,
    taskpackPath: options.scrubber.scrub(options.taskpackPath),
    targetBranch: options.targetBranch,
    chain: {
      chainId: options.chainId,
      rootCommitSha: options.rootCommitSha,
      workflowPath: options.workflowPath,
      branchPrefix: options.repairChain.branchPrefix,
      priorAttemptsCount: options.history.length,
      attemptedIteration: options.attemptedIteration,
      maxRepairIterations: Math.min(options.repairChain.maxRepairIterations, MAX_REPAIR_CHAIN_ITERATIONS_CEILING),
      repairPrsLast24h: options.repairPrsLast24h,
      maxRepairPrsPer24h: options.repairChain.maxRepairPrsPer24h,
      history: options.history.map((pr): BreakoutRepairAttemptSummary => ({
        attempt: pr.trailers.repairAttempt,
        prNumber: pr.prNumber,
        branchName: pr.branchName,
        headSha: pr.headSha,
        state: pr.state,
        failedWorkflowRunId: pr.trailers.failedWorkflowRunId,
        failedRunAttempt: pr.trailers.failedRunAttempt,
        createdAtIso: pr.createdAtIso,
      })),
    },
    failedRun: {
      workflowRunId: options.workflowRunId,
      runAttempt: options.runAttempt,
      headSha: options.headSha,
      headBranch: options.scrubber.scrub(options.headBranch),
      event: options.triggeringEvent,
      conclusion: options.conclusion,
      runUrl: options.scrubber.scrub(options.runUrl),
      failedJobId,
      failedJobName,
      diagnosticTail,
      diagnosticTruncated,
    },
    suggestedCampaign: {
      apiVersion: 'loopwright.dev/v1alpha1' as const,
      kind: 'EvolutionCampaign' as const,
      metadata: {
        name: `${sanitizeCampaignNameSlug(options.taskpackName)}-repair-breakout-${options.chainId}`,
        description: options.scrubber.scrub(
          `Manual evolution breakout after repairChain exhausted on ${options.workflowPath} (chain ${options.chainId})`,
        ),
      },
      spec: {
        taskpack: options.scrubber.scrub(options.taskpackPath),
        evaluationMode: 'host-execution' as const,
        budgets: {
          maxGenerations: 3 as const,
          maxEvaluations: 6 as const,
          maxConcurrentEvaluations: 1 as const,
          scratchpadIntervalGenerations: 1 as const,
        },
      },
    },
  };

  const artifactSha256 = createHash('sha256')
    .update(canonicalJson(payloadWithoutDigest), 'utf8')
    .digest('hex');
  const artifact: BreakoutRequestArtifactV1 = Object.freeze({
    ...payloadWithoutDigest,
    artifactSha256,
  });

  const serializedText = `${JSON.stringify(artifact, null, 2)}\n`;
  const serializedBytes = Buffer.from(serializedText, 'utf8');
  assertCleanArtifact(serializedBytes, options.scrubber, '/breakoutRequest');

  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await chmod(runDir, 0o700);
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  await chmod(artifactDir, 0o700);
  assertNoSymlinkSegments(realRunRoot, artifactDir);

  const finalPath = join(artifactDir, 'breakout-request.v1.json');
  const tmpPath = join(artifactDir, `breakout-request.v1.json.tmp-${randomBytes(8).toString('hex')}`);
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
  let renamed = false;
  try {
    await handle.writeFile(serializedBytes);
    await handle.sync();
    await handle.chmod(0o400);
    await handle.close();
    await rename(tmpPath, finalPath);
    renamed = true;
  } finally {
    await handle.close().catch(() => undefined);
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  return { artifact, artifactPath: finalPath };
}

interface ParsedWorkflowRunDetails {
  readonly workflowPath: string;
  readonly headSha: string;
  readonly headBranch: string;
  readonly triggeringEvent: string;
  readonly conclusion: string;
  readonly workflowRunId: number;
  readonly runAttempt: number;
  readonly displayTitle: string;
  readonly runUrl: string;
}

function parseWorkflowRunDetails(
  eventPayload: unknown,
  repository: string,
):
  | { readonly ok: true; readonly details: ParsedWorkflowRunDetails }
  | {
      readonly ok: false;
      readonly code: 'TASKPACK_SCOPE_VIOLATION' | 'ACTION_INPUT_INVALID';
      readonly reason: string;
      readonly detail: string;
    } {
  const wrCheck = validateWorkflowRunCompletedPayload(eventPayload, repository);
  if (!wrCheck.ok) {
    const code = wrCheck.kind === 'cross_fork' || wrCheck.kind === 'repository_mismatch'
      ? 'TASKPACK_SCOPE_VIOLATION'
      : 'ACTION_INPUT_INVALID';
    return { ok: false, code, reason: wrCheck.kind, detail: wrCheck.reason };
  }
  if (wrCheck.runId === null) {
    return {
      ok: false,
      code: 'ACTION_INPUT_INVALID',
      reason: 'missing_workflow_run_id',
      detail: 'workflow_run payload is missing positive integer workflow_run.id',
    };
  }
  const payload = eventPayload as Record<string, unknown>;
  const wr = payload['workflow_run'] as Record<string, unknown>;

  let runAttempt = 1;
  if (wr['run_attempt'] !== undefined) {
    if (typeof wr['run_attempt'] !== 'number' || !Number.isSafeInteger(wr['run_attempt']) || wr['run_attempt'] <= 0) {
      return {
        ok: false,
        code: 'ACTION_INPUT_INVALID',
        reason: 'invalid_run_attempt',
        detail: 'workflow_run.run_attempt must be a positive integer',
      };
    }
    runAttempt = wr['run_attempt'];
  }

  let displayTitle = '';
  if (wr['display_title'] !== undefined) {
    if (typeof wr['display_title'] !== 'string') {
      return {
        ok: false,
        code: 'ACTION_INPUT_INVALID',
        reason: 'invalid_display_title',
        detail: 'workflow_run.display_title must be a string when present',
      };
    }
    displayTitle = wr['display_title'];
  }

  const defaultRunUrl = `https://github.com/${repository}/actions/runs/${wrCheck.runId}`;
  let runUrl = defaultRunUrl;
  if (typeof wr['html_url'] === 'string' && wr['html_url'].trim().length > 0) {
    const trimmed = wr['html_url'].trim();
    if (trimmed.startsWith(`https://github.com/${repository}/actions/runs/`)) {
      runUrl = trimmed;
    }
  }

  return {
    ok: true,
    details: {
      workflowPath: wrCheck.workflowPath,
      headSha: wrCheck.headSha,
      headBranch: wrCheck.headBranch ?? '',
      triggeringEvent: wrCheck.triggeringEvent,
      conclusion: wrCheck.conclusion,
      workflowRunId: wrCheck.runId,
      runAttempt,
      displayTitle,
      runUrl,
    },
  };
}

export async function supersedeOpenRepairPullRequests(
  options: SupersedeOpenRepairPullRequestsOptions,
): Promise<WorkflowRunRepairIntakeOutcome> {
  const repairChain = options.manifest.spec.repairChain;
  if (repairChain?.enabled !== true) {
    return {
      disposition: 'ignored',
      reason: 'repair_chain_disabled',
      detail: 'spec.repairChain.enabled is not true',
    };
  }
  if (typeof options.repository !== 'string' || !REPOSITORY_FULL_NAME_PATTERN.test(options.repository)) {
    return {
      disposition: 'blocked',
      code: 'ACTION_INPUT_INVALID',
      reason: 'invalid_repository',
      detail: `invalid repository "${String(options.repository)}"`,
    };
  }

  const parsedWr = parseWorkflowRunDetails(options.eventPayload, options.repository);
  if (!parsedWr.ok) {
    return {
      disposition: 'blocked',
      code: parsedWr.code,
      reason: parsedWr.reason,
      detail: parsedWr.detail,
    };
  }
  const wr = parsedWr.details;
  if (wr.conclusion !== 'success') {
    return {
      disposition: 'ignored',
      reason: 'workflow_run_not_success',
      detail: `workflow_run conclusion "${wr.conclusion}" is not success`,
    };
  }

  const { scrubber, scrub } = buildScrubHelper(options.auth, options.scrubber);
  try {
    validateRepairAuth(options.auth, options.repository);
    const baseUrl = validateApiBaseUrl(options.apiBaseUrl ?? 'https://api.github.com');
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const apiTimeoutMs = options.apiTimeoutMs ?? DEFAULT_REPAIR_API_TIMEOUT_MS;
    const { allowedLogins, trustedIdentities } = buildAllowedAuthorityIdentities({
      trustedCommitIdentities: options.trustedCommitIdentities,
      trustedPublisherLogins: options.trustedPublisherLogins,
      appSlug: options.appSlug,
    });

    const readToken = await acquireBearerToken(options.auth, 'read_only', scrubber);
    const client = new GitHubRepairApiClient({
      baseUrl,
      repository: options.repository,
      token: readToken,
      fetchImpl,
      timeoutMs: apiTimeoutMs,
      scrub,
    });

    const openPulls = await client.fetchPullRequestsPage({
      state: 'open',
      base: options.targetBranch,
      page: 1,
      perPage: REPAIR_PR_PAGE_SIZE,
    });
    const candidateOpenRepairPrs = openPulls.filter(pr => pr.headRef.startsWith(repairChain.branchPrefix));
    if (candidateOpenRepairPrs.length === 0) {
      return {
        disposition: 'ignored',
        reason: 'no_open_repair_pr_to_supersede',
        detail: 'no open repair pull request to supersede',
      };
    }

    const matched: VerifiedRepairPullRequestRecord[] = [];
    for (const pr of candidateOpenRepairPrs) {
      const verified = await verifyCandidateRepairPullRequest(
        pr,
        repairChain.branchPrefix,
        client,
        allowedLogins,
        trustedIdentities,
      );
      if (verified === null) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'repair_chain_tamper_detected',
          detail: scrub(`open repair PR #${pr.number} (${pr.headRef}) failed host authority verification`),
        };
      }
      if (
        (verified.trailers.workflowPath === null || verified.trailers.workflowPath === wr.workflowPath)
        && (verified.trailers.failedWorkflowRunId === wr.workflowRunId || verified.trailers.failedHeadSha === wr.headSha)
      ) {
        matched.push(verified);
      }
    }

    if (matched.length === 0) {
      return {
        disposition: 'ignored',
        reason: 'no_open_repair_pr_to_supersede',
        detail: 'no open repair pull request to supersede',
      };
    }

    const writeToken = await acquireBearerToken(options.auth, 'publish_pull_request', scrubber);
    const [owner, repo] = options.repository.split('/') as [string, string];
    const commentBody = scrub(
      `Superseded automatically: workflow \`${wr.workflowPath}\` run \`${wr.workflowRunId}\` (attempt \`${wr.runAttempt}\`) succeeded on commit \`${wr.headSha.slice(0, 12)}\`.`,
    );

    const receipts: SupersededRepairPullRequestReceipt[] = [];
    for (const pr of matched) {
      const commentRes = await fetchGitHubApiJson({
        url: `${baseUrl}/repos/${owner}/${repo}/issues/${pr.prNumber}/comments`,
        method: 'POST',
        token: writeToken,
        body: { body: commentBody },
        fetchImpl,
        timeoutMs: apiTimeoutMs,
        scrub,
      });
      if (!commentRes.ok) {
        receipts.push({
          prNumber: pr.prNumber,
          branchName: pr.branchName,
          status: commentRes.kind === 'http_4xx' ? 'failed' : 'unknown',
          httpStatus: commentRes.status > 0 ? commentRes.status : null,
          reason: commentRes.detail,
        });
        continue;
      }

      const nextTitle = pr.title.startsWith('[Superseded] ')
        ? pr.title.slice(0, 240)
        : `[Superseded] ${pr.title}`.slice(0, 240);
      const closeRes = await fetchGitHubApiJson({
        url: `${baseUrl}/repos/${owner}/${repo}/pulls/${pr.prNumber}`,
        method: 'PATCH',
        token: writeToken,
        body: { state: 'closed', title: scrub(nextTitle) },
        fetchImpl,
        timeoutMs: apiTimeoutMs,
        scrub,
      });
      if (!closeRes.ok) {
        receipts.push({
          prNumber: pr.prNumber,
          branchName: pr.branchName,
          status: closeRes.kind === 'http_4xx' ? 'failed' : 'unknown',
          httpStatus: closeRes.status > 0 ? closeRes.status : null,
          reason: closeRes.detail,
        });
        continue;
      }

      receipts.push({
        prNumber: pr.prNumber,
        branchName: pr.branchName,
        status: 'superseded',
        httpStatus: closeRes.status,
        reason: 'superseded by successful workflow_run',
      });
    }

    return {
      disposition: 'superseded',
      workflowRunId: wr.workflowRunId,
      runAttempt: wr.runAttempt,
      headSha: wr.headSha,
      receipts,
    };
  } catch (error) {
    if (error instanceof GitHubAppError) {
      const code = error.code === 'TOKEN_SCOPE_VIOLATION' || error.code === 'TASKPACK_SCOPE_VIOLATION'
        ? error.code
        : 'ACTION_INPUT_INVALID';
      return {
        disposition: 'blocked',
        code,
        reason: code.toLowerCase(),
        detail: scrub(error.message),
      };
    }
    throw error;
  }
}

export async function evaluateWorkflowRunRepairIntake(
  options: EvaluateWorkflowRunRepairOptions,
): Promise<WorkflowRunRepairIntakeOutcome> {
  const repairChain = options.manifest.spec.repairChain;
  if (repairChain?.enabled !== true) {
    return {
      disposition: 'ignored',
      reason: 'repair_chain_disabled',
      detail: 'spec.repairChain.enabled is not true',
    };
  }
  if (typeof options.repository !== 'string' || !REPOSITORY_FULL_NAME_PATTERN.test(options.repository)) {
    return {
      disposition: 'blocked',
      code: 'ACTION_INPUT_INVALID',
      reason: 'invalid_repository',
      detail: `invalid repository "${String(options.repository)}"`,
    };
  }

  const parsedWr = parseWorkflowRunDetails(options.eventPayload, options.repository);
  if (!parsedWr.ok) {
    return {
      disposition: 'blocked',
      code: parsedWr.code,
      reason: parsedWr.reason,
      detail: parsedWr.detail,
    };
  }
  const wr = parsedWr.details;
  const { scrubber, scrub } = buildScrubHelper(options.auth, options.scrubber);

  if (wr.conclusion === 'success') {
    if (!matchWorkflowRunStructuralFilters(options.manifest.spec.triggers, options.eventPayload, options.repository)) {
      return {
        disposition: 'ignored',
        reason: 'trigger_filter_mismatch',
        detail: `successful workflow_run for "${wr.workflowPath}" did not match structural trigger filters`,
      };
    }
    return await supersedeOpenRepairPullRequests({
      manifest: options.manifest,
      repository: options.repository,
      targetBranch: options.targetBranch,
      eventPayload: options.eventPayload,
      auth: options.auth,
      trustedCommitIdentities: options.trustedCommitIdentities,
      trustedPublisherLogins: options.trustedPublisherLogins,
      appSlug: options.appSlug,
      apiBaseUrl: options.apiBaseUrl,
      fetchImpl: options.fetchImpl,
      apiTimeoutMs: options.apiTimeoutMs,
      scrubber,
    });
  }

  if (!matchWorkflowRunStructuralFilters(options.manifest.spec.triggers, options.eventPayload, options.repository)) {
    return {
      disposition: 'ignored',
      reason: 'trigger_filter_mismatch',
      detail: `workflow_run for "${wr.workflowPath}" did not match structural trigger filters`,
    };
  }
  const matchedConclusion = (options.manifest.spec.triggers.events ?? []).some(m => {
    if (m.on !== 'workflow_run.completed') return false;
    if (!m.where.workflowPaths.includes(wr.workflowPath)) return false;
    const allowedConclusions = m.where.conclusions ?? ['failure', 'timed_out', 'cancelled'];
    return (allowedConclusions as readonly string[]).includes(wr.conclusion);
  });
  if (!matchedConclusion) {
    return {
      disposition: 'ignored',
      reason: 'trigger_filter_mismatch',
      detail: `workflow_run conclusion "${wr.conclusion}" did not match spec.triggers.events`,
    };
  }

  // C2: Fail closed on non-network-isolated sandbox BEFORE any network or log download work.
  try {
    assertWorkflowRepairSandboxPosture({
      manifest: options.manifest,
      repositoryRoot: options.repositoryRoot,
      relativeTaskpackPath: options.taskpackPath,
      policyProfile: options.policyProfile ?? 'github',
      hostPolicy: options.hostPolicy,
      env: options.runtimeEnv,
      sandboxHost: options.sandboxHost,
    });
  } catch (error) {
    if (error instanceof GitHubAppError) {
      return {
        disposition: 'blocked',
        code: 'SANDBOX_CAPABILITY_INSUFFICIENT',
        reason: 'sandbox_capability_insufficient',
        detail: scrub(error.message),
      };
    }
    throw error;
  }

  const displayExtract = extractDisplayTitleChainId(wr.displayTitle);
  if (displayExtract.kind === 'ambiguous') {
    return {
      disposition: 'blocked',
      code: 'ACTION_INPUT_INVALID',
      reason: 'ambiguous_display_title_chain',
      detail: 'workflow_run.display_title contains multiple distinct 16-hex repair chain markers',
    };
  }
  if (repairChain.requireDisplayTitleChain && displayExtract.kind === 'missing') {
    return {
      disposition: 'blocked',
      code: 'ACTION_INPUT_INVALID',
      reason: 'missing_display_title_chain',
      detail: 'workflow_run.display_title is missing required 16-hex repair chain marker',
    };
  }
  const displayChainId = displayExtract.kind === 'found' ? displayExtract.chainId : null;

  try {
    validateRepairAuth(options.auth, options.repository);
    const baseUrl = validateApiBaseUrl(options.apiBaseUrl ?? 'https://api.github.com');
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const apiTimeoutMs = options.apiTimeoutMs ?? DEFAULT_REPAIR_API_TIMEOUT_MS;
    const nowFn = options.now ?? (() => new Date());
    const nowMs = nowFn().getTime();
    const { allowedLogins, trustedIdentities } = buildAllowedAuthorityIdentities({
      trustedCommitIdentities: options.trustedCommitIdentities,
      trustedPublisherLogins: options.trustedPublisherLogins,
      appSlug: options.appSlug,
    });

    const readToken = await acquireBearerToken(options.auth, 'read_only', scrubber);
    const client = new GitHubRepairApiClient({
      baseUrl,
      repository: options.repository,
      token: readToken,
      fetchImpl,
      timeoutMs: apiTimeoutMs,
      scrub,
    });

    const attribution = await attributeWorkflowRunCommitSha({
      repository: options.repository,
      workflowPath: wr.workflowPath,
      headSha: wr.headSha,
      displayChainId,
      branchPrefix: repairChain.branchPrefix,
      client,
      allowedLogins,
      trustedIdentities,
    });
    if (!attribution.ok) {
      return {
        disposition: 'blocked',
        code: attribution.code,
        reason: attribution.reason,
        detail: scrub(attribution.detail),
      };
    }

    // Step 1: Multi-hop commit -> PR walk back to chain root commit.
    let cursorSha = attribution.attributedCommitSha;
    let rootCommitSha = cursorSha;
    let walkChainId: string | undefined;
    let prevHopAttempt = Number.POSITIVE_INFINITY;
    let lastHopFailedHeadSha: string | null = null;
    const ancestorChainPrs: VerifiedRepairPullRequestRecord[] = [];
    const seenShas = new Set<string>();
    let reachedRoot = false;

    for (let hop = 0; hop < MAX_REPAIR_CHAIN_WALK_HOPS; hop += 1) {
      let pullsForCursor = await client.fetchCommitPulls(cursorSha);
      let candidateRepairPulls = pullsForCursor.filter(
        pr => pr.headRef.startsWith(repairChain.branchPrefix)
          && (pr.mergedAt !== null || pr.headSha === cursorSha),
      );
      if (
        candidateRepairPulls.length === 0
        && lastHopFailedHeadSha !== null
        && lastHopFailedHeadSha !== cursorSha
        && !seenShas.has(lastHopFailedHeadSha)
      ) {
        seenShas.add(cursorSha);
        cursorSha = lastHopFailedHeadSha;
        pullsForCursor = await client.fetchCommitPulls(cursorSha);
        candidateRepairPulls = pullsForCursor.filter(
          pr => pr.headRef.startsWith(repairChain.branchPrefix)
            && (pr.mergedAt !== null || pr.headSha === cursorSha),
        );
      }
      if (candidateRepairPulls.length === 0) {
        rootCommitSha = cursorSha;
        reachedRoot = true;
        break;
      }

      const verifiedForHop: VerifiedRepairPullRequestRecord[] = [];
      for (const pr of candidateRepairPulls) {
        const verified = await verifyCandidateRepairPullRequest(
          pr,
          repairChain.branchPrefix,
          client,
          allowedLogins,
          trustedIdentities,
        );
        if (verified === null) {
          return {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(`ancestor repair PR #${pr.number} (${pr.headRef}) failed host authority verification`),
          };
        }
        if (verified.trailers.workflowPath !== null && verified.trailers.workflowPath !== wr.workflowPath) {
          return {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(
              `ancestor repair PR #${pr.number} workflowPath "${verified.trailers.workflowPath}" disagrees with "${wr.workflowPath}"`,
            ),
          };
        }
        verifiedForHop.push(verified);
      }
      verifiedForHop.sort((a, b) => b.trailers.repairAttempt - a.trailers.repairAttempt);
      const hopPr = verifiedForHop[0]!;
      for (const other of verifiedForHop.slice(1)) {
        if (other.trailers.chainId !== hopPr.trailers.chainId) {
          return {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(`conflicting repair chains at commit ${cursorSha.slice(0, 12)}`),
          };
        }
      }

      if (hop > 0 && (hopPr.trailers.chainId !== walkChainId || hopPr.trailers.repairAttempt >= prevHopAttempt)) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'repair_chain_tamper_detected',
          detail: scrub(`non-monotonic or mismatched repair chain walk at PR #${hopPr.prNumber}`),
        };
      }
      walkChainId ??= hopPr.trailers.chainId;
      prevHopAttempt = hopPr.trailers.repairAttempt;
      lastHopFailedHeadSha = hopPr.trailers.failedHeadSha;
      ancestorChainPrs.push(hopPr);

      if (hopPr.parentCommitSha === null || seenShas.has(hopPr.parentCommitSha)) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'repair_chain_tamper_detected',
          detail: scrub(`missing or cyclic parent commit at repair PR #${hopPr.prNumber}`),
        };
      }
      seenShas.add(cursorSha);
      cursorSha = hopPr.parentCommitSha;
    }

    if (!reachedRoot) {
      return {
        disposition: 'blocked',
        code: 'TASKPACK_SCOPE_VIOLATION',
        reason: 'repair_chain_tamper_detected',
        detail: `repair chain ancestor walk exceeded ${MAX_REPAIR_CHAIN_WALK_HOPS} hops without reaching root commit`,
      };
    }

    // Anchor chain identity on verified host-authored Loopwright-Root-Commit trailers when present
    // so concurrent merges on main (moving parentCommitSha past workflow_run.head_sha) do not false-positive.
    const verifiedRootCommits = new Set<string>();
    for (const ancPr of ancestorChainPrs) {
      if (ancPr.trailers.rootCommitSha !== null) {
        verifiedRootCommits.add(ancPr.trailers.rootCommitSha);
      }
    }
    if (verifiedRootCommits.size > 1) {
      return {
        disposition: 'blocked',
        code: 'TASKPACK_SCOPE_VIOLATION',
        reason: 'repair_chain_tamper_detected',
        detail: scrub('ancestor repair PRs disagree on Loopwright-Root-Commit'),
      };
    }
    if (verifiedRootCommits.size === 1) {
      rootCommitSha = verifiedRootCommits.values().next().value!;
    }

    // Step 2: Cryptographically bind rootCommitSha <-> authoritativeChainId.
    const expectedRootChainId = computeRepairChainId(options.repository, rootCommitSha, wr.workflowPath);
    if (walkChainId !== undefined && walkChainId !== expectedRootChainId) {
      return {
        disposition: 'blocked',
        code: 'TASKPACK_SCOPE_VIOLATION',
        reason: 'repair_chain_tamper_detected',
        detail: scrub(
          `walked chainId "${walkChainId}" disagrees with root commit ${rootCommitSha.slice(0, 12)} chainId "${expectedRootChainId}"`,
        ),
      };
    }
    for (const ancPr of ancestorChainPrs) {
      if (ancPr.trailers.rootCommitSha !== null && ancPr.trailers.rootCommitSha !== rootCommitSha) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'repair_chain_tamper_detected',
          detail: scrub(`ancestor PR #${ancPr.prNumber} Loopwright-Root-Commit disagrees with "${rootCommitSha}"`),
        };
      }
    }
    const authoritativeChainId = expectedRootChainId;
    if (displayChainId !== null) {
      if (ancestorChainPrs.length === 0 && displayChainId !== authoritativeChainId) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'display_title_chain_mismatch',
          detail: scrub(`display_title chain "${displayChainId}" does not match authoritative chain "${authoritativeChainId}"`),
        };
      }
      if (
        ancestorChainPrs.length > 0
        && displayChainId !== authoritativeChainId
        && displayChainId !== computeRepairChainId(options.repository, attribution.attributedCommitSha, wr.workflowPath)
      ) {
        return {
          disposition: 'blocked',
          code: 'TASKPACK_SCOPE_VIOLATION',
          reason: 'display_title_chain_mismatch',
          detail: scrub(`display_title chain "${displayChainId}" does not match authoritative or attributed commit chain`),
        };
      }
    }

    // Step 3: Scan repository PRs (bounded pagination <= 5 * 100) for chain history + 24h rolling cap.
    const chainHistoryByNumber = new Map<number, VerifiedRepairPullRequestRecord>();
    for (const ancPr of ancestorChainPrs) {
      chainHistoryByNumber.set(ancPr.prNumber, ancPr);
    }
    const counted24hPrNumbers = new Set<number>();
    const windowStartMs = nowMs - REPAIR_ROLLING_WINDOW_MS;
    const chainBranchPrefix = `${repairChain.branchPrefix}${authoritativeChainId}/`;

    const verifyChainCandidatePr = async (
      pr: RawGitHubPullRequest,
    ): Promise<
      | { readonly ok: true; readonly verified: VerifiedRepairPullRequestRecord }
      | { readonly ok: false; readonly blocked: Extract<WorkflowRunRepairIntakeOutcome, { readonly disposition: 'blocked' }> }
    > => {
      const verified = await verifyCandidateRepairPullRequest(
        pr,
        repairChain.branchPrefix,
        client,
        allowedLogins,
        trustedIdentities,
      );
      if (verified === null) {
        return {
          ok: false,
          blocked: {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(`repair PR #${pr.number} (${pr.headRef}) failed host authority verification`),
          },
        };
      }
      if (verified.trailers.workflowPath !== null && verified.trailers.workflowPath !== wr.workflowPath) {
        return {
          ok: false,
          blocked: {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(
              `repair PR #${pr.number} workflowPath "${verified.trailers.workflowPath}" disagrees with "${wr.workflowPath}"`,
            ),
          },
        };
      }
      if (verified.trailers.rootCommitSha !== null && verified.trailers.rootCommitSha !== rootCommitSha) {
        return {
          ok: false,
          blocked: {
            disposition: 'blocked',
            code: 'TASKPACK_SCOPE_VIOLATION',
            reason: 'repair_chain_tamper_detected',
            detail: scrub(`repair PR #${pr.number} Loopwright-Root-Commit disagrees with "${rootCommitSha}"`),
          },
        };
      }
      return { ok: true, verified };
    };

    for (let page = 1; page <= MAX_REPAIR_PR_LIST_PAGES; page += 1) {
      const pageItems = await client.fetchPullRequestsPage({
        state: 'all',
        page,
        perPage: REPAIR_PR_PAGE_SIZE,
      });
      for (const pr of pageItems) {
        if (!pr.headRef.startsWith(repairChain.branchPrefix)) continue;

        let verified: VerifiedRepairPullRequestRecord | null | undefined;
        if (pr.headRef.startsWith(chainBranchPrefix)) {
          const checked = await verifyChainCandidatePr(pr);
          if (!checked.ok) return checked.blocked;
          verified = checked.verified;
          chainHistoryByNumber.set(verified.prNumber, verified);
        }

        if (pr.createdAtMs === null || pr.createdAtMs >= windowStartMs) {
          if (verified === undefined) {
            try {
              verified = await verifyCandidateRepairPullRequest(
                pr,
                repairChain.branchPrefix,
                client,
                allowedLogins,
                trustedIdentities,
              );
            } catch {
              verified = null;
            }
          }
          if (
            verified === null
            || verified.trailers.workflowPath === null
            || verified.trailers.workflowPath === wr.workflowPath
          ) {
            counted24hPrNumbers.add(pr.number);
          }
        }
      }

      if (page === MAX_REPAIR_PR_LIST_PAGES && pageItems.length === REPAIR_PR_PAGE_SIZE) {
        const lastPr = pageItems[pageItems.length - 1]!;
        if (lastPr.createdAtMs === null || lastPr.createdAtMs >= windowStartMs) {
          return {
            disposition: 'blocked',
            code: 'ACTION_INPUT_INVALID',
            reason: 'repair_pr_listing_truncated',
            detail: `pull request listing truncated at ${MAX_REPAIR_PR_LIST_PAGES * REPAIR_PR_PAGE_SIZE} PRs within 24h rolling window`,
          };
        }
      }
      if (pageItems.length < REPAIR_PR_PAGE_SIZE) break;
    }

    // Dedicated open-PR scan so a long-lived open repair PR pushed past the newest
    // `MAX_REPAIR_PR_LIST_PAGES * REPAIR_PR_PAGE_SIZE` PRs is still detected for deduplication.
    for (let page = 1; page <= MAX_REPAIR_PR_LIST_PAGES; page += 1) {
      const openPageItems = await client.fetchPullRequestsPage({
        state: 'open',
        page,
        perPage: REPAIR_PR_PAGE_SIZE,
      });
      for (const pr of openPageItems) {
        if (!pr.headRef.startsWith(chainBranchPrefix)) continue;
        if (chainHistoryByNumber.has(pr.number)) continue;
        const checked = await verifyChainCandidatePr(pr);
        if (!checked.ok) return checked.blocked;
        chainHistoryByNumber.set(checked.verified.prNumber, checked.verified);
      }
      if (page === MAX_REPAIR_PR_LIST_PAGES && openPageItems.length === REPAIR_PR_PAGE_SIZE) {
        return {
          disposition: 'blocked',
          code: 'ACTION_INPUT_INVALID',
          reason: 'repair_open_pr_listing_truncated',
          detail: `open pull request listing truncated at ${MAX_REPAIR_PR_LIST_PAGES * REPAIR_PR_PAGE_SIZE} open PRs`,
        };
      }
      if (openPageItems.length < REPAIR_PR_PAGE_SIZE) break;
    }

    const repairPrsLast24h = counted24hPrNumbers.size;
    const history = [...chainHistoryByNumber.values()].sort((a, b) => {
      if (a.trailers.repairAttempt !== b.trailers.repairAttempt) {
        return a.trailers.repairAttempt - b.trailers.repairAttempt;
      }
      return a.prNumber - b.prNumber;
    });

    // Step 4: Deduplication checks BEFORE circuit breakers.
    for (const pr of history) {
      if (
        pr.trailers.failedWorkflowRunId === wr.workflowRunId
        && pr.trailers.failedRunAttempt === wr.runAttempt
        && (pr.trailers.failedHeadSha === null || pr.trailers.failedHeadSha === wr.headSha)
      ) {
        return {
          disposition: 'deduplicated',
          reason: 'duplicate_workflow_run_attempt',
          detail: `workflow_run ${wr.workflowRunId}#${wr.runAttempt} already handled by repair PR #${pr.prNumber}`,
          chainId: authoritativeChainId,
          existingPrNumber: pr.prNumber,
        };
      }
    }
    const openPr = history.find(pr => pr.state === 'open');
    if (openPr !== undefined) {
      return {
        disposition: 'deduplicated',
        reason: 'open_repair_pr_already_exists',
        detail: `open repair PR #${openPr.prNumber} (${openPr.branchName}) already exists for chain ${authoritativeChainId}`,
        chainId: authoritativeChainId,
        existingPrNumber: openPr.prNumber,
      };
    }
    const dedupKey = buildRepairRunDedupKey(options.repository, wr.workflowRunId, wr.runAttempt, wr.headSha);
    if (options.dedupCache?.has(dedupKey)) {
      return {
        disposition: 'deduplicated',
        reason: 'in_memory_delivery_deduplicated',
        detail: `workflow_run ${wr.workflowRunId}#${wr.runAttempt} was already processed in this runner instance`,
        chainId: authoritativeChainId,
        existingPrNumber: null,
      };
    }

    const priorMaxAttempt = history.reduce((max, pr) => Math.max(max, pr.trailers.repairAttempt), 0);
    const nextAttempt = priorMaxAttempt + 1;
    const effectiveMaxIterations = Math.min(
      repairChain.maxRepairIterations,
      MAX_REPAIR_CHAIN_ITERATIONS_CEILING,
    );

    // Step 5: Dual Independent Circuit Breakers + breakout-request.v1 emission.
    let exhaustedReason: RepairChainExhaustedReason | null = null;
    if (nextAttempt > effectiveMaxIterations) {
      exhaustedReason = 'max_repair_iterations_exceeded';
    } else if (repairPrsLast24h >= repairChain.maxRepairPrsPer24h) {
      exhaustedReason = 'max_repair_prs_per_24h_exceeded';
    }

    if (exhaustedReason !== null) {
      let breakoutArtifact: BreakoutRequestArtifactV1 | null = null;
      let breakoutArtifactPath: string | null = null;
      if (repairChain.emitBreakoutArtifact) {
        const emitted = await emitBreakoutRequestArtifact({
          repository: options.repository,
          repositoryRoot: options.repositoryRoot,
          runRoot: options.runRoot,
          runId: options.runId,
          taskpackName: options.manifest.metadata.name,
          taskpackPath: options.taskpackPath,
          targetBranch: options.targetBranch,
          repairChain,
          exhaustedReason,
          chainId: authoritativeChainId,
          rootCommitSha,
          workflowPath: wr.workflowPath,
          attemptedIteration: nextAttempt,
          repairPrsLast24h,
          history,
          workflowRunId: wr.workflowRunId,
          runAttempt: wr.runAttempt,
          headSha: wr.headSha,
          headBranch: wr.headBranch,
          triggeringEvent: wr.triggeringEvent,
          conclusion: wr.conclusion,
          runUrl: wr.runUrl,
          auth: options.auth,
          apiBaseUrl: baseUrl,
          fetchImpl,
          lookupImpl: options.lookupImpl,
          httpsRequestImpl: options.httpsRequestImpl,
          scrubber,
          now: nowFn,
        });
        breakoutArtifact = emitted.artifact;
        breakoutArtifactPath = emitted.artifactPath;
      }

      const detail = exhaustedReason === 'max_repair_iterations_exceeded'
        ? `repairChain ${authoritativeChainId} exhausted: attempt ${nextAttempt} exceeds maxRepairIterations (${effectiveMaxIterations})`
        : `repairChain ${authoritativeChainId} exhausted: ${repairPrsLast24h} repair PRs in last 24h reached maxRepairPrsPer24h (${repairChain.maxRepairPrsPer24h})`;

      return {
        disposition: 'exhausted',
        code: 'REPAIR_CHAIN_EXHAUSTED',
        exhaustedReason,
        detail: scrub(detail),
        chainId: authoritativeChainId,
        attemptedIteration: nextAttempt,
        repairPrsLast24h,
        breakoutArtifact,
        breakoutArtifactPath,
      };
    }

    // Step 6: Download job log tail via streaming 1-hop 302 ByteRingBuffer & stage read-only resource.
    const downloadedLog = await downloadWorkflowJobLogTail({
      repository: options.repository,
      workflowRunId: wr.workflowRunId,
      runAttempt: wr.runAttempt,
      auth: options.auth,
      apiBaseUrl: baseUrl,
      fetchImpl,
      lookupImpl: options.lookupImpl,
      httpsRequestImpl: options.httpsRequestImpl,
      timeoutMs: options.logTimeoutMs,
      maxStreamBytes: options.maxLogStreamBytes,
      scrubber,
    });

    const framed = frameUntrustedWorkflowLog(downloadedLog.rawTailText, {
      tenant: options.tenant,
      repository: options.repository,
      workflowRunId: wr.workflowRunId,
      runAttempt: wr.runAttempt,
      jobId: downloadedLog.jobId,
      runUrl: wr.runUrl,
      ringTruncated: downloadedLog.ringTruncated,
      scrubber,
      nonceGenerator: options.nonceGenerator,
    });

    options.dedupCache?.add(dedupKey);

    const publicationContext: HostRepairChainPublicationContext = Object.freeze({
      chainId: authoritativeChainId,
      repairAttempt: nextAttempt,
      branchPrefix: repairChain.branchPrefix,
      failedWorkflowRunId: wr.workflowRunId,
      failedRunAttempt: wr.runAttempt,
      failedHeadSha: wr.headSha,
      rootCommitSha,
      workflowPath: wr.workflowPath,
    });

    const staged: StagedWorkflowRunRepairContext = Object.freeze({
      publicationContext,
      diagnostic: framed.diagnostic,
      failedJobId: downloadedLog.jobId,
      failedJobName: scrub(downloadedLog.jobName),
      framedNonce: framed.nonce,
      preflightDocumentResource: Object.freeze({
        id: REPAIR_DIAGNOSTIC_RESOURCE_ID,
        kind: 'document' as const,
        path: REPAIR_DIAGNOSTIC_RESOURCE_PATH,
        bytes: framed.framedBytes,
        sha256: framed.sha256,
      }),
      promptSummary: Object.freeze({
        chainId: authoritativeChainId,
        repairAttempt: nextAttempt,
        maxRepairIterations: effectiveMaxIterations,
        workflowPath: wr.workflowPath,
        workflowRunId: wr.workflowRunId,
        runAttempt: wr.runAttempt,
        failedHeadSha: wr.headSha,
        failedJobName: scrub(downloadedLog.jobName),
        runUrl: scrub(wr.runUrl),
        resourcePath: REPAIR_DIAGNOSTIC_RESOURCE_PATH,
        nonce: framed.nonce,
        truncated: framed.diagnostic.truncated,
      }),
      history,
      repairPrsLast24h,
    });

    return { disposition: 'ready', staged };
  } catch (error) {
    if (error instanceof GitHubAppError) {
      const code = error.code === 'SANDBOX_CAPABILITY_INSUFFICIENT'
        || error.code === 'TASKPACK_SCOPE_VIOLATION'
        || error.code === 'TOKEN_SCOPE_VIOLATION'
        ? error.code
        : 'ACTION_INPUT_INVALID';
      return {
        disposition: 'blocked',
        code,
        reason: code.toLowerCase(),
        detail: scrub(error.message),
      };
    }
    throw error;
  }
}
