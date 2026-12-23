import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  COMMIT_SHA_PATTERN,
  MAX_PULL_REQUEST_CHANGED_FILES,
  REPOSITORY_FULL_NAME_PATTERN,
  SecretScrubber,
  tryNormalizeRelativePath,
  WORKFLOW_FILE_PATH_PATTERN,
} from '@loopwright/taskpack';
import { validateGitHubApiBaseUrl } from './suite-pr-lookup.js';
import { authorizeRepositoryActor, parseCommentCommand, validateCommentGuidance } from './taskpack.js';
import {
  DEFAULT_COMMENT_PREFIXES, GitHubAppError, MAX_WEBHOOK_BODY_BYTES, TASKPACK_COMMENT_COMMANDS, WEBHOOK_DELIVERY_ID_PATTERN,
  type ParsedCommentCommand, type TenantIdentity, type TaskpackCommentCommand, type WebhookDeliveryOutcome,
  type WebhookDeliveryRecord, type WebhookDeliveryState, type WebhookIntakeInput, type WebhookIntakeOutcome,
  type WebhookSignatureVerification,
} from './types.js';

/** Constant-time HMAC-SHA256 verification over the exact raw request bytes, before any JSON parsing. */
export function verifyWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  secret: string,
): WebhookSignatureVerification {
  if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, code: 'WEBHOOK_PAYLOAD_TOO_LARGE', detail: `webhook body exceeds ${MAX_WEBHOOK_BODY_BYTES} bytes` };
  }
  if (!secret || typeof signatureHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signatureHeader)) {
    return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', detail: 'missing or malformed X-Hub-Signature-256 header' };
  }
  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(`sha256=${expectedHex}`, 'utf8');
  const actualBuf = Buffer.from(signatureHeader, 'utf8');
  if (expectedBuf.byteLength !== actualBuf.byteLength || !timingSafeEqual(expectedBuf, actualBuf)) {
    return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', detail: 'webhook HMAC-SHA256 signature mismatch' };
  }
  return { ok: true, payloadDigest: expectedHex };
}

interface DeliveryInput {
  readonly deliveryId: string;
  readonly eventName: string;
  readonly payloadDigest: string;
  readonly installationId: number;
  readonly repositoryFullName: string | null;
  readonly receivedAtMs: number;
}

/**
 * Delivery deduplication store keyed by `X-GitHub-Delivery`. Replays of in-flight or succeeded deliveries are
 * idempotent duplicates; payload mismatches fail closed; failed deliveries are re-admitted for GitHub redelivery.
 */
export class WebhookDeliveryStore {
  readonly #entries = new Map<string, WebhookDeliveryRecord>();

  recordDelivery(input: DeliveryInput): WebhookDeliveryOutcome {
    if (!WEBHOOK_DELIVERY_ID_PATTERN.test(input.deliveryId)) {
      throw new GitHubAppError('WEBHOOK_DELIVERY_INVALID', `delivery id "${input.deliveryId}" must match ^[A-Za-z0-9-]{8,128}$`);
    }
    const existing = this.#entries.get(input.deliveryId);
    if (existing !== undefined) {
      if (existing.payloadDigest !== input.payloadDigest) {
        throw new GitHubAppError('WEBHOOK_DELIVERY_CONFLICT', `delivery ${input.deliveryId} already exists with a different payload digest`, '/payloadDigest');
      }
      if (existing.state === 'failed') {
        existing.state = 'accepted';
        existing.failureReason = null;
        existing.attemptCount += 1;
        existing.updatedAtMs = input.receivedAtMs;
        return { kind: 'retry_failed', entry: { ...existing } };
      }
      return { kind: 'duplicate', state: existing.state, entry: { ...existing } };
    }
    const entry: WebhookDeliveryRecord = {
      deliveryId: input.deliveryId, eventName: input.eventName, payloadDigest: input.payloadDigest,
      installationId: input.installationId, repositoryFullName: input.repositoryFullName,
      receivedAtMs: input.receivedAtMs, updatedAtMs: input.receivedAtMs, state: 'accepted',
      failureReason: null, attemptCount: 1,
    };
    this.#entries.set(input.deliveryId, entry);
    return { kind: 'accepted', entry: { ...entry } };
  }

  markDeliveryState(deliveryId: string, state: Exclude<WebhookDeliveryState, 'accepted'>, failureReason: string | null = null, nowMs: number = Date.now()): WebhookDeliveryRecord {
    const entry = this.#entries.get(deliveryId);
    if (entry === undefined) throw new GitHubAppError('WEBHOOK_DELIVERY_INVALID', `delivery ${deliveryId} is not recorded`);
    entry.state = state;
    entry.failureReason = state === 'failed' ? failureReason : null;
    entry.updatedAtMs = nowMs;
    return { ...entry };
  }

  getDelivery(deliveryId: string): WebhookDeliveryRecord | undefined {
    const entry = this.#entries.get(deliveryId);
    return entry === undefined ? undefined : { ...entry };
  }

  counts(): { accepted: number; processing: number; succeeded: number; failed: number } {
    const counts = { accepted: 0, processing: 0, succeeded: 0, failed: 0 };
    for (const entry of this.#entries.values()) counts[entry.state] += 1;
    return counts;
  }
}

const SUPPORTED_EVENTS = new Set([
  'issue_comment', 'pull_request_review', 'release', 'schedule', 'workflow_dispatch',
  'repository_dispatch', 'installation', 'installation_repositories',
  'pull_request', 'push', 'workflow_run',
]);

const MAX_PR_FILES_PAGE_BYTES = 4_194_304;
const MAX_PR_FILES_PAGES = 31;
const DEFAULT_PR_FILES_TIMEOUT_MS = 15_000;

function readObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  return value as Record<string, unknown>;
}

function isSameRepository(
  headRepoRaw: unknown,
  expectedFullName: string,
  baseRepoRaw: Record<string, unknown> | null,
): boolean {
  const headRepo = readObject(headRepoRaw);
  if (headRepo === null) return false;
  const headFullName = typeof headRepo['full_name'] === 'string' ? headRepo['full_name'].trim() : '';
  if (headFullName.length === 0 || headFullName.toLowerCase() !== expectedFullName.toLowerCase()) {
    return false;
  }
  if (headRepo['fork'] === true) {
    const sameForkRepo = baseRepoRaw !== null
      && baseRepoRaw['fork'] === true
      && typeof headRepo['id'] === 'number'
      && headRepo['id'] === baseRepoRaw['id'];
    if (!sameForkRepo) return false;
  }
  return true;
}

export type PullRequestMergedValidationResult =
  | {
    readonly ok: true;
    readonly prNumber: number | null;
    readonly mergeCommitSha: string;
    readonly baseRef: string | null;
    readonly headRef: string | null;
    readonly changedFilesCount: number | null;
    readonly repositoryFullName: string;
  }
  | {
    readonly ok: false;
    readonly kind: 'invalid_payload' | 'not_merged' | 'cross_fork' | 'changed_files_exceeded' | 'repository_mismatch';
    readonly reason: string;
  };

/** Fail-closed structural and security admission check for `pull_request` merged events. */
export function validatePullRequestMergedPayload(
  payloadRaw: unknown,
  expectedRepositoryFullName?: string | undefined,
): PullRequestMergedValidationResult {
  const payload = readObject(payloadRaw);
  if (payload === null) {
    return { ok: false, kind: 'invalid_payload', reason: 'pull_request payload must be a JSON object' };
  }
  const action = typeof payload['action'] === 'string' ? payload['action'] : '';
  const pr = readObject(payload['pull_request']);
  if (pr === null) {
    return { ok: false, kind: 'invalid_payload', reason: 'pull_request payload is missing pull_request object' };
  }
  if (action !== 'closed') {
    return { ok: false, kind: 'not_merged', reason: `pull_request action ${action || 'missing'} is not closed` };
  }
  if (pr['merged'] !== true) {
    return { ok: false, kind: 'not_merged', reason: 'pull_request is closed but not merged' };
  }

  const payloadRepo = readObject(payload['repository']);
  const payloadRepoName = typeof payloadRepo?.['full_name'] === 'string' && payloadRepo['full_name'].trim().length > 0
    ? payloadRepo['full_name'].trim()
    : undefined;
  const expectedRepo = expectedRepositoryFullName?.trim() || undefined;
  if (
    expectedRepo !== undefined
    && payloadRepoName !== undefined
    && expectedRepo.toLowerCase() !== payloadRepoName.toLowerCase()
  ) {
    return {
      ok: false,
      kind: 'repository_mismatch',
      reason: `pull_request payload repository "${payloadRepoName}" does not match "${expectedRepo}"`,
    };
  }
  const repositoryFullName = expectedRepo ?? payloadRepoName;
  if (repositoryFullName === undefined || !REPOSITORY_FULL_NAME_PATTERN.test(repositoryFullName)) {
    return { ok: false, kind: 'invalid_payload', reason: 'pull_request payload is missing valid repository full_name' };
  }

  const head = readObject(pr['head']);
  const base = readObject(pr['base']);
  const baseRepo = readObject(base?.['repo']) ?? payloadRepo;
  if (head === null || !isSameRepository(head['repo'], repositoryFullName, baseRepo)) {
    return { ok: false, kind: 'cross_fork', reason: 'cross-fork or untrusted pull_request head repository is refused' };
  }

  let changedFilesCount: number | null = null;
  if (pr['changed_files'] !== undefined) {
    const rawCount = pr['changed_files'];
    if (
      typeof rawCount !== 'number'
      || !Number.isSafeInteger(rawCount)
      || rawCount < 0
      || rawCount > MAX_PULL_REQUEST_CHANGED_FILES
    ) {
      return {
        ok: false,
        kind: 'changed_files_exceeded',
        reason: `pull_request changed_files exceeds fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
      };
    }
    changedFilesCount = rawCount;
  }

  const rawMergeSha = typeof pr['merge_commit_sha'] === 'string' ? pr['merge_commit_sha'].trim() : '';
  if (!COMMIT_SHA_PATTERN.test(rawMergeSha)) {
    return {
      ok: false,
      kind: 'invalid_payload',
      reason: 'pull_request payload is missing valid 40-hex merge_commit_sha',
    };
  }

  const rawPrNum = pr['number'] ?? payload['number'];
  const prNumber = typeof rawPrNum === 'number' && Number.isSafeInteger(rawPrNum) && rawPrNum > 0
    ? rawPrNum
    : null;
  const baseRef = typeof base?.['ref'] === 'string' && base['ref'].length > 0 ? base['ref'] : null;
  const headRef = typeof head['ref'] === 'string' && head['ref'].length > 0 ? head['ref'] : null;

  return {
    ok: true,
    prNumber,
    mergeCommitSha: rawMergeSha.toLowerCase(),
    baseRef,
    headRef,
    changedFilesCount,
    repositoryFullName,
  };
}

export type TagPushValidationResult =
  | {
    readonly ok: true;
    readonly ref: string;
    readonly tagName: string;
    readonly afterSha: string | null;
  }
  | {
    readonly ok: false;
    readonly kind: 'invalid_payload' | 'deleted' | 'not_a_tag_ref';
    readonly reason: string;
  };

/** Fail-closed admission check for `push` tag creation events (`refs/tags/*`, ignoring `deleted: true`). */
export function validateTagPushPayload(payloadRaw: unknown): TagPushValidationResult {
  const payload = readObject(payloadRaw);
  if (payload === null) {
    return { ok: false, kind: 'invalid_payload', reason: 'push payload must be a JSON object' };
  }
  if (payload['deleted'] === true) {
    return { ok: false, kind: 'deleted', reason: 'deleted tag push is ignored' };
  }
  const ref = payload['ref'];
  if (typeof ref !== 'string' || !ref.startsWith('refs/tags/') || /[\0\r\n]/.test(ref)) {
    return { ok: false, kind: 'not_a_tag_ref', reason: 'push ref is not a tag' };
  }
  const tagName = ref.slice('refs/tags/'.length);
  if (tagName.length === 0) {
    return { ok: false, kind: 'not_a_tag_ref', reason: 'push tag name is empty' };
  }
  const rawAfter = typeof payload['after'] === 'string' ? payload['after'].trim() : '';
  const afterSha = COMMIT_SHA_PATTERN.test(rawAfter) && rawAfter !== '0'.repeat(40)
    ? rawAfter.toLowerCase()
    : null;
  return { ok: true, ref, tagName, afterSha };
}

export type WorkflowRunCompletedValidationResult =
  | {
    readonly ok: true;
    readonly workflowPath: string;
    readonly headSha: string;
    readonly headBranch: string | null;
    readonly triggeringEvent: string;
    readonly conclusion: string;
    readonly runId: number | null;
    readonly repositoryFullName: string;
  }
  | {
    readonly ok: false;
    readonly kind: 'invalid_payload' | 'not_completed' | 'cross_fork' | 'invalid_workflow_path' | 'repository_mismatch';
    readonly reason: string;
  };

/** Fail-closed admission check for `workflow_run` completed events with exact `.github/workflows/<file>` path and same-repo head. */
export function validateWorkflowRunCompletedPayload(
  payloadRaw: unknown,
  expectedRepositoryFullName?: string | undefined,
): WorkflowRunCompletedValidationResult {
  const payload = readObject(payloadRaw);
  if (payload === null) {
    return { ok: false, kind: 'invalid_payload', reason: 'workflow_run payload must be a JSON object' };
  }
  const action = typeof payload['action'] === 'string' ? payload['action'] : '';
  if (action !== 'completed') {
    return { ok: false, kind: 'not_completed', reason: `workflow_run action ${action || 'missing'} is not completed` };
  }
  const wr = readObject(payload['workflow_run']);
  if (wr === null) {
    return { ok: false, kind: 'invalid_payload', reason: 'workflow_run payload is missing workflow_run object' };
  }

  const workflowObj = readObject(payload['workflow']);
  const wfObjPath = typeof workflowObj?.['path'] === 'string' ? workflowObj['path'].trim() : undefined;
  const wrPath = typeof wr['path'] === 'string' ? wr['path'].trim() : undefined;
  if (wfObjPath !== undefined && wrPath !== undefined && wfObjPath !== wrPath) {
    return {
      ok: false,
      kind: 'invalid_workflow_path',
      reason: 'workflow_run path disagrees between workflow.path and workflow_run.path',
    };
  }
  const workflowPath = wfObjPath ?? wrPath;
  if (workflowPath === undefined || !WORKFLOW_FILE_PATH_PATTERN.test(workflowPath)) {
    return {
      ok: false,
      kind: 'invalid_workflow_path',
      reason: 'workflow_run path must be an exact .github/workflows/<file>.yml|yaml path',
    };
  }

  const payloadRepo = readObject(payload['repository']);
  const payloadRepoName = typeof payloadRepo?.['full_name'] === 'string' && payloadRepo['full_name'].trim().length > 0
    ? payloadRepo['full_name'].trim()
    : undefined;
  const expectedRepo = expectedRepositoryFullName?.trim() || undefined;
  if (
    expectedRepo !== undefined
    && payloadRepoName !== undefined
    && expectedRepo.toLowerCase() !== payloadRepoName.toLowerCase()
  ) {
    return {
      ok: false,
      kind: 'repository_mismatch',
      reason: `workflow_run payload repository "${payloadRepoName}" does not match "${expectedRepo}"`,
    };
  }
  const repositoryFullName = expectedRepo ?? payloadRepoName;
  if (repositoryFullName === undefined || !REPOSITORY_FULL_NAME_PATTERN.test(repositoryFullName)) {
    return { ok: false, kind: 'invalid_payload', reason: 'workflow_run payload is missing valid repository full_name' };
  }

  if (!isSameRepository(wr['head_repository'], repositoryFullName, payloadRepo)) {
    return { ok: false, kind: 'cross_fork', reason: 'cross-fork or untrusted workflow_run head_repository is refused' };
  }

  const rawHeadSha = typeof wr['head_sha'] === 'string' ? wr['head_sha'].trim() : '';
  if (!COMMIT_SHA_PATTERN.test(rawHeadSha)) {
    return { ok: false, kind: 'invalid_payload', reason: 'workflow_run payload is missing valid 40-hex head_sha' };
  }
  const triggeringEvent = typeof wr['event'] === 'string' ? wr['event'].trim() : '';
  const conclusion = typeof wr['conclusion'] === 'string' ? wr['conclusion'].trim() : '';
  if (triggeringEvent.length === 0 || conclusion.length === 0) {
    return { ok: false, kind: 'invalid_payload', reason: 'workflow_run payload is missing event or conclusion' };
  }
  const headBranch = typeof wr['head_branch'] === 'string' && wr['head_branch'].length > 0
    ? wr['head_branch']
    : null;
  const rawRunId = wr['id'];
  const runId = typeof rawRunId === 'number' && Number.isSafeInteger(rawRunId) && rawRunId > 0
    ? rawRunId
    : null;

  return {
    ok: true,
    workflowPath,
    headSha: rawHeadSha.toLowerCase(),
    headBranch,
    triggeringEvent,
    conclusion,
    runId,
    repositoryFullName,
  };
}

export interface FetchPullRequestChangedFilesOptions {
  readonly repositoryFullName: string;
  readonly prNumber: number;
  readonly apiBaseUrl?: string | undefined;
  readonly githubToken?: string | undefined;
  readonly expectedChangedFilesCount?: number | null | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly scrubber?: SecretScrubber | undefined;
}

export type FetchPullRequestChangedFilesResult =
  | {
    readonly ok: true;
    readonly files: readonly string[];
    readonly totalCount: number;
  }
  | {
    readonly ok: false;
    readonly kind: 'changed_files_exceeded' | 'lookup_failed' | 'invalid_response';
    readonly reason: string;
    readonly detail: string;
  };

function parseNextLinkHeader(linkHeader: string | null, baseOrigin: string): { readonly ok: true; readonly nextUrl: string | null } | { readonly ok: false; readonly detail: string } {
  if (linkHeader === null || linkHeader.trim().length === 0) {
    return { ok: true, nextUrl: null };
  }
  for (const part of linkHeader.split(',')) {
    const match = /^\s*<([^>]+)>\s*(.*)$/.exec(part);
    if (match === null) continue;
    const rawUrl = match[1]!;
    const params = match[2]!;
    if (!/;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(params)) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, baseOrigin);
    } catch {
      return { ok: false, detail: 'malformed pagination Link header URL' };
    }
    if (parsed.origin !== baseOrigin) {
      return { ok: false, detail: 'refused cross-origin pagination Link header' };
    }
    return { ok: true, nextUrl: parsed.toString() };
  }
  return { ok: true, nextUrl: null };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (total + next.value.byteLength > maxBytes) {
        return null;
      }
      chunks.push(next.value);
      total += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Fetch changed files for a pull request via paginated `GET /repos/{owner}/{repo}/pulls/{n}/files?per_page=100`.
 * Fails closed when total changed files exceed `MAX_PULL_REQUEST_CHANGED_FILES` (3000), pagination crosses
 * origins, or the GitHub API fails.
 */
export async function fetchPullRequestChangedFiles(
  options: FetchPullRequestChangedFilesOptions,
): Promise<FetchPullRequestChangedFilesResult> {
  const scrubber = options.scrubber ?? new SecretScrubber();
  if (typeof options.githubToken === 'string' && options.githubToken.trim().length > 0) {
    scrubber.register(options.githubToken.trim());
  }
  if (!REPOSITORY_FULL_NAME_PATTERN.test(options.repositoryFullName)) {
    return {
      ok: false,
      kind: 'invalid_response',
      reason: 'invalid_repository',
      detail: scrubber.scrub(`invalid repositoryFullName "${options.repositoryFullName}"`),
    };
  }
  if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
    return {
      ok: false,
      kind: 'invalid_response',
      reason: 'invalid_pull_request_number',
      detail: `invalid pull request number ${String(options.prNumber)}`,
    };
  }
  if (
    options.expectedChangedFilesCount !== undefined
    && options.expectedChangedFilesCount !== null
    && (
      !Number.isSafeInteger(options.expectedChangedFilesCount)
      || options.expectedChangedFilesCount < 0
      || options.expectedChangedFilesCount > MAX_PULL_REQUEST_CHANGED_FILES
    )
  ) {
    return {
      ok: false,
      kind: 'changed_files_exceeded',
      reason: 'pull_request_changed_files_exceeded',
      detail: `pull request #${options.prNumber} changed_files (${String(options.expectedChangedFilesCount)}) exceeds fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
    };
  }

  let baseUrl: string;
  try {
    baseUrl = validateGitHubApiBaseUrl(options.apiBaseUrl, 'ACTION_INPUT_INVALID', '/apiBaseUrl');
  } catch (error) {
    return {
      ok: false,
      kind: 'invalid_response',
      reason: 'invalid_api_base_url',
      detail: scrubber.scrub(error instanceof Error ? error.message : String(error)),
    };
  }
  const baseOrigin = new URL(baseUrl).origin;
  const [owner, repo] = options.repositoryFullName.split('/') as [string, string];
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PR_FILES_TIMEOUT_MS;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'loopwright-github-app',
  };
  if (typeof options.githubToken === 'string' && options.githubToken.trim().length > 0) {
    headers['Authorization'] = `Bearer ${options.githubToken.trim()}`;
  }

  const collected: string[] = [];
  const seenFiles = new Set<string>();
  const seenUrls = new Set<string>();
  let nextUrl: string | null = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${options.prNumber}/files?per_page=100`;

  for (let page = 0; page < MAX_PR_FILES_PAGES && nextUrl !== null; page += 1) {
    if (seenUrls.has(nextUrl)) {
      return {
        ok: false,
        kind: 'invalid_response',
        reason: 'pull_request_files_pagination_loop',
        detail: 'GitHub pull request files pagination looped on repeated URL',
      };
    }
    seenUrls.add(nextUrl);

    let response: Response;
    try {
      response = await fetchFn(nextUrl, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        kind: 'lookup_failed',
        reason: 'pull_request_files_lookup_failed',
        detail: scrubber.scrub(`pull request #${options.prNumber} files lookup failed: ${msg}`),
      };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        kind: 'lookup_failed',
        reason: 'pull_request_files_redirect_refused',
        detail: `pull request #${options.prNumber} files endpoint returned unexpected redirect HTTP ${response.status}`,
      };
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        kind: 'lookup_failed',
        reason: 'pull_request_files_lookup_failed',
        detail: `pull request #${options.prNumber} files lookup failed with HTTP ${response.status}`,
      };
    }

    const text = await readBoundedResponseText(response, MAX_PR_FILES_PAGE_BYTES);
    if (text === null) {
      return {
        ok: false,
        kind: 'invalid_response',
        reason: 'pull_request_files_response_too_large',
        detail: `pull request #${options.prNumber} files page exceeded ${MAX_PR_FILES_PAGE_BYTES} bytes`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        kind: 'invalid_response',
        reason: 'pull_request_files_invalid_json',
        detail: `pull request #${options.prNumber} files response is not valid JSON`,
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        kind: 'invalid_response',
        reason: 'pull_request_files_invalid_json',
        detail: `pull request #${options.prNumber} files response must be a JSON array`,
      };
    }

    for (const item of parsed) {
      const rec = readObject(item);
      const rawFilename = rec?.['filename'];
      if (typeof rawFilename !== 'string' || rawFilename.length === 0) {
        return {
          ok: false,
          kind: 'invalid_response',
          reason: 'pull_request_files_invalid_entry',
          detail: `pull request #${options.prNumber} files response contains entry without valid filename`,
        };
      }
      const normalized = tryNormalizeRelativePath(rawFilename);
      if (normalized === undefined) {
        return {
          ok: false,
          kind: 'invalid_response',
          reason: 'pull_request_files_invalid_path',
          detail: scrubber.scrub(`pull request #${options.prNumber} contains unsafe filename "${rawFilename}"`),
        };
      }
      if (!seenFiles.has(normalized)) {
        seenFiles.add(normalized);
        collected.push(normalized);
        if (collected.length > MAX_PULL_REQUEST_CHANGED_FILES) {
          return {
            ok: false,
            kind: 'changed_files_exceeded',
            reason: 'pull_request_changed_files_exceeded',
            detail: `pull request #${options.prNumber} changed files exceed fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
          };
        }
      }
    }

    const linkResult = parseNextLinkHeader(response.headers.get('link'), baseOrigin);
    if (!linkResult.ok) {
      return {
        ok: false,
        kind: 'invalid_response',
        reason: 'pull_request_files_invalid_link',
        detail: scrubber.scrub(linkResult.detail),
      };
    }
    nextUrl = linkResult.nextUrl;
    if (nextUrl !== null && collected.length >= MAX_PULL_REQUEST_CHANGED_FILES) {
      return {
        ok: false,
        kind: 'changed_files_exceeded',
        reason: 'pull_request_changed_files_exceeded',
        detail: `pull request #${options.prNumber} changed files exceed fail-closed ceiling of ${MAX_PULL_REQUEST_CHANGED_FILES}`,
      };
    }
  }

  if (nextUrl !== null) {
    return {
      ok: false,
      kind: 'changed_files_exceeded',
      reason: 'pull_request_changed_files_exceeded',
      detail: `pull request #${options.prNumber} changed files pagination exceeded ${MAX_PULL_REQUEST_CHANGED_FILES} ceiling`,
    };
  }
  if (
    options.expectedChangedFilesCount !== undefined
    && options.expectedChangedFilesCount !== null
    && options.expectedChangedFilesCount > collected.length
  ) {
    return {
      ok: false,
      kind: 'changed_files_exceeded',
      reason: 'pull_request_changed_files_incomplete',
      detail: `pull request #${options.prNumber} reports ${options.expectedChangedFilesCount} changed files but paginated API returned ${collected.length}`,
    };
  }

  return {
    ok: true,
    files: Object.freeze(collected),
    totalCount: collected.length,
  };
}

function readInstallationId(payload: Record<string, unknown>): number | null {
  const installation = readObject(payload['installation']);
  const id = installation?.['id'];
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function readRepository(payload: Record<string, unknown>): { readonly id: number; readonly fullName: string } | null {
  const repository = readObject(payload['repository']);
  const id = repository?.['id'];
  const fullName = repository?.['full_name'];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof fullName !== 'string' || fullName.length === 0) return null;
  return { id, fullName };
}

interface CommentAttribution {
  readonly body: string;
  readonly login: string;
  readonly authorAssociation: string;
  readonly botAuthored: boolean;
}

function readCommentAttribution(container: unknown): CommentAttribution | null {
  const record = readObject(container);
  if (record === null) return null;
  const user = readObject(record['user']);
  const body = record['body'];
  const login = user?.['login'];
  const type = user?.['type'];
  const association = record['author_association'];
  if (typeof body !== 'string' || typeof login !== 'string' || typeof association !== 'string') return null;
  return { body, login, authorAssociation: association, botAuthored: type === 'Bot' || login.toLowerCase().endsWith('[bot]') };
}

function commandAction(command: TaskpackCommentCommand): 'discover' | 'revise' | 'status' {
  return command === 'retry' ? 'discover' : command === 'revise' ? 'revise' : 'status';
}

/**
 * Verify a webhook delivery end-to-end: constant-time signature verification first, delivery deduplication
 * second, then structured event intake with authorized comment-command parsing. Plain issues, bot authors,
 * edited comments, and unprefixed text are ignored without error or queue admission.
 */
export function intakeWebhookDelivery(input: WebhookIntakeInput, deliveryStore: WebhookDeliveryStore): WebhookIntakeOutcome {
  const verification = verifyWebhookSignature(input.rawBody, input.signatureHeader, input.secret);
  if (!verification.ok) return { kind: 'signature_rejected', code: verification.code, detail: verification.detail };
  if (!WEBHOOK_DELIVERY_ID_PATTERN.test(input.deliveryId)) {
    throw new GitHubAppError('WEBHOOK_DELIVERY_INVALID', `delivery id "${input.deliveryId}" must match ^[A-Za-z0-9-]{8,128}$`);
  }
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(input.rawBody).toString('utf8'));
    const object = readObject(parsed);
    if (object === null) return { kind: 'ignored', reason: 'payload is not a JSON object' };
    payload = object;
  } catch {
    return { kind: 'ignored', reason: 'payload is not valid JSON' };
  }
  if (!SUPPORTED_EVENTS.has(input.eventName)) return { kind: 'ignored', reason: `unsupported event ${input.eventName}` };
  const installationId = readInstallationId(payload);
  const repository = readRepository(payload);

  if (input.eventName === 'installation' || input.eventName === 'installation_repositories') {
    const action = typeof payload['action'] === 'string' ? payload['action'] : '';
    if (installationId === null) return { kind: 'ignored', reason: 'revocation event without installation attribution' };
    if (input.eventName === 'installation') {
      if (action !== 'suspend' && action !== 'deleted') return { kind: 'ignored', reason: `installation action ${action} is not a revocation` };
    } else if (action !== 'removed') {
      return { kind: 'ignored', reason: `installation_repositories action ${action} is not a revocation` };
    }
    // Revocation deliveries are recorded like any other admission so replays deduplicate and conflicts fail closed.
    let delivery: WebhookDeliveryOutcome;
    try {
      delivery = deliveryStore.recordDelivery({
        deliveryId: input.deliveryId, eventName: input.eventName, payloadDigest: verification.payloadDigest,
        installationId, repositoryFullName: repository?.fullName ?? null, receivedAtMs: input.receivedAtMs,
      });
    } catch (error) {
      if (error instanceof GitHubAppError && error.code === 'WEBHOOK_DELIVERY_CONFLICT') {
        return { kind: 'delivery_conflict', detail: error.message };
      }
      throw error;
    }
    if (delivery.kind === 'duplicate') return { kind: 'duplicate', state: delivery.state, entry: delivery.entry };
    if (input.eventName === 'installation') {
      return { kind: 'revoked', installationId, repositoryIds: [], reason: `installation ${action}` };
    }
    const removed = Array.isArray(payload['repositories_removed']) ? payload['repositories_removed'] : [];
    const repositoryIds = removed
      .map(entry => readObject(entry)?.['id'])
      .filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
    return { kind: 'revoked', installationId, repositoryIds, reason: 'repositories removed from the installation' };
  }

  if (installationId === null) return { kind: 'ignored', reason: 'missing installation attribution' };
  if (repository === null) return { kind: 'ignored', reason: 'missing repository attribution' };

  let delivery: WebhookDeliveryOutcome;
  try {
    delivery = deliveryStore.recordDelivery({
      deliveryId: input.deliveryId, eventName: input.eventName, payloadDigest: verification.payloadDigest,
      installationId, repositoryFullName: repository.fullName, receivedAtMs: input.receivedAtMs,
    });
  } catch (error) {
    if (error instanceof GitHubAppError && error.code === 'WEBHOOK_DELIVERY_CONFLICT') {
      return { kind: 'delivery_conflict', detail: error.message };
    }
    throw error;
  }
  if (delivery.kind === 'duplicate') return { kind: 'duplicate', state: delivery.state, entry: delivery.entry };

  const prefixes = input.commentPrefixes ?? DEFAULT_COMMENT_PREFIXES;
  const commands = input.commentCommands ?? TASKPACK_COMMENT_COMMANDS;
  const operatorAllowlist = input.operatorAllowlist;
  const handleComment = (container: unknown, action: string, actionLabel: string): WebhookIntakeOutcome => {
    if (action !== 'created' && action !== 'submitted') return { kind: 'ignored', reason: `${actionLabel} action ${action} is not ${input.eventName === 'issue_comment' ? 'created' : 'submitted'}` };
    const attribution = readCommentAttribution(container);
    if (attribution === null) return { kind: 'ignored', reason: `${actionLabel} payload is unreadable` };
    if (attribution.botAuthored) return { kind: 'ignored', reason: `${actionLabel} author is a bot` };
    const command = parseCommentCommand(attribution.body, prefixes, commands);
    if (command === null) return { kind: 'ignored', reason: `comment without a configured command prefix` };
    if (!authorizeRepositoryActor(attribution.authorAssociation, attribution.login, operatorAllowlist)) {
      return { kind: 'rejected', code: 'WEBHOOK_ACTOR_UNAUTHORIZED', detail: `actor ${attribution.login} lacks write access (${attribution.authorAssociation})` };
    }
    const guidance = validateCommentGuidance(command.guidance);
    if (!guidance.ok) return { kind: 'rejected', code: 'WEBHOOK_GUIDANCE_INVALID', detail: guidance.detail };
    const tenant: TenantIdentity = {
      installationId, repositoryId: repository.id, repositoryFullName: repository.fullName,
      taskpackId: input.taskpackId ?? 'default',
    };
    return {
      kind: 'accepted', eventName: input.eventName, action: commandAction(command.command),
      command: command satisfies ParsedCommentCommand, entry: delivery.entry, tenant,
    };
  };

  if (input.eventName === 'issue_comment') {
    const action = typeof payload['action'] === 'string' ? payload['action'] : '';
    const issue = readObject(payload['issue']);
    if (issue === null || readObject(issue['pull_request']) === null) return { kind: 'ignored', reason: 'comment is not on a pull request' };
    return handleComment(payload['comment'], action, 'comment');
  }
  if (input.eventName === 'pull_request_review') {
    const action = typeof payload['action'] === 'string' ? payload['action'] : '';
    return handleComment(payload['review'], action, 'review');
  }
  if (input.eventName === 'release') {
    const action = typeof payload['action'] === 'string' ? payload['action'] : '';
    if (action !== 'published') return { kind: 'ignored', reason: `release action ${action} is not published` };
  }
  if (input.eventName === 'pull_request') {
    const check = validatePullRequestMergedPayload(payload, repository.fullName);
    if (!check.ok) return { kind: 'ignored', reason: check.reason };
  }
  if (input.eventName === 'push') {
    const check = validateTagPushPayload(payload);
    if (!check.ok) return { kind: 'ignored', reason: check.reason };
  }
  if (input.eventName === 'workflow_run') {
    const check = validateWorkflowRunCompletedPayload(payload, repository.fullName);
    if (!check.ok) return { kind: 'ignored', reason: check.reason };
  }
  const tenant: TenantIdentity = {
    installationId, repositoryId: repository.id, repositoryFullName: repository.fullName,
    taskpackId: input.taskpackId ?? 'default',
  };
  return { kind: 'accepted', eventName: input.eventName, action: 'discover', command: null, entry: delivery.entry, tenant };
}
