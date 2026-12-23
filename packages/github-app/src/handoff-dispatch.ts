import {
  COMMIT_SHA_PATTERN,
  computeRepairChainId,
  DEFAULT_HANDOFF_CHAIN_INPUT_NAME,
  MAX_HANDOFF_STATIC_INPUTS,
  MAX_SLICE_OUTPUT_ENTRIES,
  REPOSITORY_FULL_NAME_PATTERN,
  SAFE_WORKFLOW_BASENAME_PATTERN,
  SecretScrubber,
  validateSliceRecords,
  WORKFLOW_FILE_PATH_PATTERN,
  type SuiteHandoffPlan,
  type TaskpackSliceRecord,
  type TaskpackSuiteHandoffDeclaration,
} from '@loopwright/taskpack';
import type { InstallationTokenBroker } from './token-broker.js';
import { GitHubAppError, type TenantIdentity } from './types.js';

export const WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION = 1 as const;
export const WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND = 'workflow_dispatch_handoff' as const;
export const MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS = 256;
export const MAX_WORKFLOW_DISPATCH_INPUT_KEYS = 64;
export const MAX_WORKFLOW_DISPATCH_SLICES = MAX_SLICE_OUTPUT_ENTRIES;
export const DEFAULT_WORKFLOW_DISPATCH_TIMEOUT_MS = 15_000;
export const MAX_WORKFLOW_DISPATCH_TIMEOUT_MS = 60_000;
const MAX_ERROR_BODY_BYTES = 4_096;
const MAX_REASON_CHARS = 512;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const HANDOFF_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const HANDOFF_INPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const SAFE_GIT_REF_PATTERN = /^[A-Za-z0-9_./@^~{}-]{1,256}$/;
const SAFE_CHAIN_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;

export type WorkflowDispatchHandoffStatus = 'dispatched' | 'deduplicated' | 'unknown' | 'failed';

/** Alias for `@loopwright/taskpack`'s resolved suite handoff plan. */
export type ResolvedSuiteHandoffPlan = SuiteHandoffPlan;

export type SuiteHandoffInput = ResolvedSuiteHandoffPlan | TaskpackSuiteHandoffDeclaration;

export interface SuiteHandoffDispatchEntry {
  readonly handoff: SuiteHandoffInput;
  readonly slices?: readonly TaskpackSliceRecord[] | undefined;
  readonly chainId?: string | undefined;
  readonly ref?: string | undefined;
}

export type WorkflowDispatchAuth =
  | {
      readonly kind: 'broker';
      readonly broker: InstallationTokenBroker;
      readonly tenant: TenantIdentity;
    }
  | {
      readonly kind: 'token';
      readonly token: string;
    };

export interface WorkflowDispatchHandoffReceipt {
  readonly version: typeof WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION;
  readonly kind: typeof WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND;
  readonly handoffId: string;
  readonly repository: string;
  readonly workflow: string;
  readonly ref: string;
  readonly prNumber: number | null;
  readonly mergeCommitSha: string | null;
  readonly chainId: string;
  readonly slices: readonly TaskpackSliceRecord[];
  readonly dispatchedCount: number;
  readonly status: WorkflowDispatchHandoffStatus;
  readonly httpStatus: number | null;
  readonly reason: string;
  readonly dispatchedAtIso: string;
}

export interface DispatchSuiteHandoffsOptions {
  readonly repository: string;
  readonly handoffs: readonly (SuiteHandoffInput | SuiteHandoffDispatchEntry)[];
  readonly slices?: readonly TaskpackSliceRecord[] | undefined;
  readonly prNumber?: number | null | undefined;
  readonly mergeCommitSha?: string | null | undefined;
  readonly defaultRef?: string | undefined;
  readonly auth: WorkflowDispatchAuth;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly scrubber?: SecretScrubber | undefined;
  readonly now?: (() => Date) | undefined;
}

interface PreparedDispatchTarget {
  readonly handoffId: string;
  readonly workflow: string;
  readonly workflowApiId: string;
  readonly ref: string;
  readonly mergeCommitSha: string | null;
  readonly chainId: string;
  readonly slices: readonly TaskpackSliceRecord[];
  readonly payloads: readonly Readonly<Record<string, string>>[];
}

function isPlainOrNullProtoRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
  const isLoopback = parsed.hostname === '127.0.0.1'
    || parsed.hostname === 'localhost'
    || parsed.hostname === '[::1]'
    || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      'apiBaseUrl must use https:// (or loopback http:// for local tests)',
      '/apiBaseUrl',
    );
  }
  return rawBaseUrl.replace(/\/+$/, '');
}

function validateGitRef(value: unknown, diagPath: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || !SAFE_GIT_REF_PATTERN.test(value)
    || value.startsWith('-')
    || value.includes('..')
  ) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', `invalid git ref "${String(value)}"`, diagPath);
  }
  return value;
}

function validateWorkflow(rawWorkflow: unknown, diagPath: string): {
  readonly workflow: string;
  readonly canonicalWorkflowPath: string;
  readonly workflowApiId: string;
} {
  if (
    typeof rawWorkflow !== 'string'
    || (!WORKFLOW_FILE_PATH_PATTERN.test(rawWorkflow) && !SAFE_WORKFLOW_BASENAME_PATTERN.test(rawWorkflow))
  ) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `handoff workflow "${String(rawWorkflow)}" must be a safe .github/workflows/<file>.yml|yaml path or workflow filename`,
      diagPath,
    );
  }
  const canonicalWorkflowPath = WORKFLOW_FILE_PATH_PATTERN.test(rawWorkflow)
    ? rawWorkflow
    : `.github/workflows/${rawWorkflow}`;
  const workflowApiId = rawWorkflow.startsWith('.github/workflows/')
    ? rawWorkflow.slice('.github/workflows/'.length)
    : rawWorkflow;
  return { workflow: rawWorkflow, canonicalWorkflowPath, workflowApiId };
}

function validateInputValue(value: unknown, diagPath: string): string {
  if (
    typeof value !== 'string'
    || value.length > MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS
    || value.includes('\0')
  ) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `workflow_dispatch input value must be a NUL-free string of at most ${MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS} characters`,
      diagPath,
    );
  }
  return value;
}

function isDispatchEntryWrapper(value: Record<string, unknown>): boolean {
  return Object.hasOwn(value, 'handoff') && !Object.hasOwn(value, 'mode');
}

async function readBoundedErrorDetail(response: Response): Promise<string> {
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < MAX_ERROR_BODY_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }
  } catch {
    // Ignore body read error after status was already received.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (totalBytes === 0) return '';
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  if (text.length === 0) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainOrNullProtoRecord(parsed) && typeof parsed['message'] === 'string') {
      return parsed['message'].replace(/\s+/g, ' ').trim();
    }
  } catch {
    // Fall back to compact text.
  }
  return text.replace(/\s+/g, ' ').trim();
}

function boundAndScrubReason(text: string, scrub: (value: string) => string): string {
  const scrubbed = scrub(text).replace(/\s+/g, ' ').trim();
  if (scrubbed.length <= MAX_REASON_CHARS) return scrubbed;
  return `${scrubbed.slice(0, MAX_REASON_CHARS - 3)}...`;
}

function buildPayload(
  staticInputs: Readonly<Record<string, string>>,
  slice: TaskpackSliceRecord | undefined,
  chainInputName: string,
  chainId: string,
  diagPath: string,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(staticInputs)) {
    out[key] = value;
  }
  if (slice !== undefined) {
    for (const [key, value] of Object.entries(slice)) {
      if (FORBIDDEN_KEYS.has(key) || key === chainInputName) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `slice key "${key}" must not override chainInputName "${chainInputName}"`,
          `${diagPath}/slices/${key}`,
        );
      }
      out[key] = validateInputValue(value, `${diagPath}/slices/${key}`);
    }
  }
  out[chainInputName] = validateInputValue(chainId, `${diagPath}/chainId`);
  const keyCount = Object.keys(out).length;
  if (keyCount > MAX_WORKFLOW_DISPATCH_INPUT_KEYS) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `workflow_dispatch inputs exceed maximum of ${MAX_WORKFLOW_DISPATCH_INPUT_KEYS} keys`,
      `${diagPath}/inputs`,
    );
  }
  return Object.freeze(out);
}

/**
 * Dispatch validated `workflow-dispatch` suite handoffs via GitHub Actions `workflow_dispatch`
 * (`POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches`), minting a least-privilege
 * `dispatch_workflow` installation token (or using an explicit operator token) and recording scrubbed receipts.
 *
 * Critical Loopwright invariant: network timeouts, aborts, redirects, and HTTP 5xx responses return
 * `status: 'unknown'` with ZERO silent retries. Deterministic HTTP 4xx responses return `status: 'failed'`.
 */
export async function dispatchSuiteHandoffs(
  options: DispatchSuiteHandoffsOptions,
): Promise<readonly WorkflowDispatchHandoffReceipt[]> {
  if (!isPlainOrNullProtoRecord(options)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'dispatchSuiteHandoffs options must be an object', '/');
  }
  if (typeof options.repository !== 'string' || !REPOSITORY_FULL_NAME_PATTERN.test(options.repository)) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `invalid repository "${String(options.repository)}"`,
      '/repository',
    );
  }
  const [owner, repo] = options.repository.split('/') as [string, string];

  if (!Array.isArray(options.handoffs)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'handoffs must be an array', '/handoffs');
  }

  let prNumber: number | null = null;
  if (options.prNumber !== undefined && options.prNumber !== null) {
    if (typeof options.prNumber !== 'number' || !Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'prNumber must be a positive integer or null', '/prNumber');
    }
    prNumber = options.prNumber;
  }

  let defaultMergeCommitSha: string | null = null;
  if (options.mergeCommitSha !== undefined && options.mergeCommitSha !== null) {
    if (typeof options.mergeCommitSha !== 'string' || !COMMIT_SHA_PATTERN.test(options.mergeCommitSha)) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `invalid mergeCommitSha "${String(options.mergeCommitSha)}"`,
        '/mergeCommitSha',
      );
    }
    defaultMergeCommitSha = options.mergeCommitSha.toLowerCase();
  }

  const baseUrl = validateApiBaseUrl(options.apiBaseUrl ?? 'https://api.github.com');

  const timeoutMs = options.timeoutMs ?? DEFAULT_WORKFLOW_DISPATCH_TIMEOUT_MS;
  if (
    typeof timeoutMs !== 'number'
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1
    || timeoutMs > MAX_WORKFLOW_DISPATCH_TIMEOUT_MS
  ) {
    throw new GitHubAppError(
      'ACTION_INPUT_INVALID',
      `timeoutMs must be an integer within 1..${MAX_WORKFLOW_DISPATCH_TIMEOUT_MS}`,
      '/timeoutMs',
    );
  }

  if (!isPlainOrNullProtoRecord(options.auth)) {
    throw new GitHubAppError('ACTION_INPUT_INVALID', 'auth must be provided', '/auth');
  }

  const localScrubber = new SecretScrubber();
  let brokerScrubber: SecretScrubber | undefined;
  if (options.auth.kind === 'broker') {
    if (options.auth.broker === undefined || !isPlainOrNullProtoRecord(options.auth.tenant)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'broker auth requires broker and tenant', '/auth');
    }
    if (options.auth.tenant.repositoryFullName !== options.repository) {
      throw new GitHubAppError(
        'TENANT_BOUNDARY_VIOLATION',
        `tenant repository "${options.auth.tenant.repositoryFullName}" does not match dispatch repository "${options.repository}"`,
        '/auth/tenant/repositoryFullName',
      );
    }
    brokerScrubber = options.auth.broker.scrubber;
  } else if (options.auth.kind === 'token') {
    if (typeof options.auth.token !== 'string' || options.auth.token.trim().length === 0) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'explicit dispatch token must be a non-empty string', '/auth/token');
    }
    localScrubber.register(options.auth.token);
    options.scrubber?.register(options.auth.token);
  } else {
    throw new GitHubAppError('ACTION_INPUT_INVALID', `unsupported auth kind "${String((options.auth as Record<string, unknown>)['kind'])}"`, '/auth/kind');
  }

  const scrubText = (value: string): string => {
    let scrubbed = localScrubber.scrub(value);
    if (options.scrubber !== undefined) scrubbed = options.scrubber.scrub(scrubbed);
    if (brokerScrubber !== undefined) scrubbed = brokerScrubber.scrub(scrubbed);
    return scrubbed;
  };

  // Validate all handoffs and slices fail-closed BEFORE minting any token or issuing any HTTP call.
  const preparedTargets: PreparedDispatchTarget[] = [];
  for (const [idx, rawEntry] of options.handoffs.entries()) {
    const entryPath = `/handoffs/${idx}`;
    if (!isPlainOrNullProtoRecord(rawEntry)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', 'handoff entry must be an object', entryPath);
    }

    let rawHandoff: Record<string, unknown>;
    let entrySlices: unknown;
    let entryChainId: unknown;
    let entryRef: unknown;
    if (isDispatchEntryWrapper(rawEntry)) {
      const inner = rawEntry['handoff'];
      if (!isPlainOrNullProtoRecord(inner)) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'handoff entry "handoff" must be an object', `${entryPath}/handoff`);
      }
      rawHandoff = inner;
      entrySlices = rawEntry['slices'];
      entryChainId = rawEntry['chainId'];
      entryRef = rawEntry['ref'];
    } else {
      rawHandoff = rawEntry;
      entrySlices = undefined;
      entryChainId = undefined;
      entryRef = undefined;
    }

    const mode = rawHandoff['mode'];
    if (mode === 'matrix-output') {
      continue;
    }
    if (mode !== 'workflow-dispatch') {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `unsupported handoff mode "${String(mode)}"`,
        `${entryPath}/mode`,
      );
    }

    const rawId = Object.hasOwn(rawHandoff, 'handoffId') ? rawHandoff['handoffId'] : rawHandoff['id'];
    if (typeof rawId !== 'string' || !HANDOFF_ID_PATTERN.test(rawId)) {
      throw new GitHubAppError('ACTION_INPUT_INVALID', `invalid handoff id "${String(rawId)}"`, `${entryPath}/handoffId`);
    }

    const { workflow, canonicalWorkflowPath, workflowApiId } = validateWorkflow(
      rawHandoff['workflow'],
      `${entryPath}/workflow`,
    );

    const ref = validateGitRef(
      entryRef ?? rawHandoff['ref'] ?? options.defaultRef,
      `${entryPath}/ref`,
    );

    const rawChainInputName = rawHandoff['chainInputName'] ?? DEFAULT_HANDOFF_CHAIN_INPUT_NAME;
    if (
      typeof rawChainInputName !== 'string'
      || FORBIDDEN_KEYS.has(rawChainInputName)
      || !HANDOFF_INPUT_NAME_PATTERN.test(rawChainInputName)
    ) {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        `invalid chainInputName "${String(rawChainInputName)}"`,
        `${entryPath}/chainInputName`,
      );
    }

    const rawPlanMergeSha = rawHandoff['mergeCommitSha'];
    let effectiveMergeSha = defaultMergeCommitSha;
    if (rawPlanMergeSha !== undefined && rawPlanMergeSha !== null) {
      if (typeof rawPlanMergeSha !== 'string' || !COMMIT_SHA_PATTERN.test(rawPlanMergeSha)) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `invalid mergeCommitSha "${String(rawPlanMergeSha)}"`,
          `${entryPath}/mergeCommitSha`,
        );
      }
      effectiveMergeSha = rawPlanMergeSha.toLowerCase();
    }

    const rawExplicitChainId = entryChainId ?? rawHandoff['chainId'];
    let chainId: string;
    if (rawExplicitChainId !== undefined) {
      if (typeof rawExplicitChainId !== 'string' || !SAFE_CHAIN_ID_PATTERN.test(rawExplicitChainId)) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `invalid chainId "${String(rawExplicitChainId)}"`,
          `${entryPath}/chainId`,
        );
      }
      chainId = rawExplicitChainId;
    } else if (effectiveMergeSha !== null) {
      chainId = computeRepairChainId(options.repository, effectiveMergeSha, canonicalWorkflowPath);
    } else {
      throw new GitHubAppError(
        'ACTION_INPUT_INVALID',
        'workflow-dispatch handoff requires chainId or mergeCommitSha',
        `${entryPath}/chainId`,
      );
    }

    const staticInputs: Record<string, string> = {};
    const rawStaticInputs = rawHandoff['staticInputs'];
    if (rawStaticInputs !== undefined) {
      if (!isPlainOrNullProtoRecord(rawStaticInputs)) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          'staticInputs must be a plain object mapping input names to strings',
          `${entryPath}/staticInputs`,
        );
      }
      const staticKeys = Object.keys(rawStaticInputs);
      if (staticKeys.length > MAX_HANDOFF_STATIC_INPUTS) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `staticInputs exceeds maximum of ${MAX_HANDOFF_STATIC_INPUTS} entries`,
          `${entryPath}/staticInputs`,
        );
      }
      for (const key of staticKeys) {
        if (FORBIDDEN_KEYS.has(key) || !HANDOFF_INPUT_NAME_PATTERN.test(key)) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `invalid staticInputs key "${key}"`,
            `${entryPath}/staticInputs/${key}`,
          );
        }
        if (key === rawChainInputName) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `staticInputs must not override chainInputName "${rawChainInputName}"`,
            `${entryPath}/staticInputs/${key}`,
          );
        }
        staticInputs[key] = validateInputValue(rawStaticInputs[key], `${entryPath}/staticInputs/${key}`);
      }
    }

    const rawSlices = entrySlices !== undefined
      ? entrySlices
      : (Object.hasOwn(rawHandoff, 'slices') && rawHandoff['slices'] !== undefined
          ? rawHandoff['slices']
          : options.slices);

    let validatedSlices: readonly TaskpackSliceRecord[] | undefined;
    if (rawSlices !== undefined) {
      if (!Array.isArray(rawSlices)) {
        throw new GitHubAppError('ACTION_INPUT_INVALID', 'slices must be an array', `${entryPath}/slices`);
      }
      if (rawSlices.length > MAX_WORKFLOW_DISPATCH_SLICES) {
        throw new GitHubAppError(
          'ACTION_INPUT_INVALID',
          `slices count ${rawSlices.length} exceeds maximum of ${MAX_WORKFLOW_DISPATCH_SLICES}`,
          `${entryPath}/slices`,
        );
      }
      validatedSlices = validateSliceRecords(rawSlices, `${entryPath}/slices`);
    }

    const payloads: Readonly<Record<string, string>>[] = [];
    if (validatedSlices === undefined) {
      payloads.push(buildPayload(staticInputs, undefined, rawChainInputName, chainId, entryPath));
    } else {
      for (const slice of validatedSlices) {
        payloads.push(buildPayload(staticInputs, slice, rawChainInputName, chainId, entryPath));
      }
    }

    preparedTargets.push({
      handoffId: rawId,
      workflow,
      workflowApiId,
      ref,
      mergeCommitSha: effectiveMergeSha,
      chainId,
      slices: validatedSlices ?? Object.freeze([]),
      payloads: Object.freeze(payloads),
    });
  }

  const scrubAndValidateTargets = (
    targets: readonly PreparedDispatchTarget[],
  ): readonly PreparedDispatchTarget[] => targets.map(target => {
    const scrubbedPayloads: Readonly<Record<string, string>>[] = [];
    for (const rawPayload of target.payloads) {
      const scrubbedInputs: Record<string, string> = {};
      for (const [key, val] of Object.entries(rawPayload)) {
        const scrubbedVal = scrubText(val);
        if (scrubbedVal.length > MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS) {
          throw new GitHubAppError(
            'ACTION_INPUT_INVALID',
            `scrubbed workflow_dispatch input "${key}" exceeds ${MAX_WORKFLOW_DISPATCH_INPUT_VALUE_CHARS} characters`,
            `/handoffs/${target.handoffId}/inputs/${key}`,
          );
        }
        scrubbedInputs[key] = scrubbedVal;
      }
      scrubbedPayloads.push(Object.freeze(scrubbedInputs));
    }
    return {
      ...target,
      payloads: Object.freeze(scrubbedPayloads),
    };
  });

  // Pre-validate post-scrub input lengths BEFORE minting tokens or making any HTTP dispatch call
  // so mid-loop errors never discard earlier 204 dispatch receipts.
  let validatedTargets = scrubAndValidateTargets(preparedTargets);

  const nowFn = options.now ?? (() => new Date());
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const needsNetworkDispatch = validatedTargets.some(target => target.payloads.length > 0);

  let bearerToken: string | undefined;
  if (needsNetworkDispatch) {
    if (options.auth.kind === 'broker') {
      try {
        const grant = await options.auth.broker.mint(options.auth.tenant, 'dispatch_workflow');
        bearerToken = grant.token;
        localScrubber.register(grant.token);
        options.scrubber?.register(grant.token);
      } catch (error) {
        const safeMessage = scrubText(error instanceof Error ? error.message : String(error));
        if (error instanceof GitHubAppError) {
          throw new GitHubAppError(error.code, safeMessage, error.path ?? '/auth');
        }
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', safeMessage, '/auth');
      }
      // Re-scrub with the newly registered minted token BEFORE any HTTP dispatch.
      validatedTargets = scrubAndValidateTargets(validatedTargets);
    } else {
      bearerToken = options.auth.token;
    }
  }

  const receipts: WorkflowDispatchHandoffReceipt[] = [];

  for (const target of validatedTargets) {
    if (target.payloads.length === 0) {
      receipts.push(Object.freeze({
        version: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION,
        kind: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND,
        handoffId: target.handoffId,
        repository: options.repository,
        workflow: target.workflow,
        ref: target.ref,
        prNumber,
        mergeCommitSha: target.mergeCommitSha,
        chainId: target.chainId,
        slices: target.slices,
        dispatchedCount: 0,
        status: 'dispatched',
        httpStatus: null,
        reason: 'no_slices',
        dispatchedAtIso: nowFn().toISOString(),
      }));
      continue;
    }

    const endpoint = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(target.workflowApiId)}/dispatches`;
    let dispatchedCount = 0;
    let status: WorkflowDispatchHandoffStatus = 'dispatched';
    let lastHttpStatus: number | null = null;
    let reason = 'dispatched';

    for (const scrubbedInputs of target.payloads) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = options.signal !== undefined
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      // Single-shot POST: NEVER retry on timeout, abort, redirect, or HTTP 5xx (uncertain outcome invariant).
      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${bearerToken!}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': 'loopwright-github-app',
          },
          body: JSON.stringify({
            ref: target.ref,
            inputs: scrubbedInputs,
          }),
          signal,
        });
      } catch (error) {
        status = 'unknown';
        lastHttpStatus = null;
        const rawErr = error instanceof Error ? error.message : String(error);
        reason = boundAndScrubReason(`workflow_dispatch network or timeout error (outcome unknown): ${rawErr}`, scrubText);
        break;
      }

      lastHttpStatus = response.status;
      if (response.status === 204 || response.status === 200 || response.status === 201) {
        await response.body?.cancel().catch(() => undefined);
        dispatchedCount += 1;
        continue;
      }

      const detail = await readBoundedErrorDetail(response);
      if (response.status >= 400 && response.status < 500) {
        status = 'failed';
        reason = boundAndScrubReason(
          `GitHub workflow_dispatch failed with HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ''}`,
          scrubText,
        );
        break;
      }

      // HTTP 5xx or unexpected non-2xx/non-4xx (including 3xx redirects): outcome is uncertain — never retry.
      status = 'unknown';
      reason = boundAndScrubReason(
        `GitHub workflow_dispatch returned HTTP ${response.status} (outcome unknown)${detail.length > 0 ? `: ${detail}` : ''}`,
        scrubText,
      );
      break;
    }

    receipts.push(Object.freeze({
      version: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION,
      kind: WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND,
      handoffId: target.handoffId,
      repository: options.repository,
      workflow: target.workflow,
      ref: target.ref,
      prNumber,
      mergeCommitSha: target.mergeCommitSha,
      chainId: target.chainId,
      slices: target.slices,
      dispatchedCount,
      status,
      httpStatus: lastHttpStatus,
      reason,
      dispatchedAtIso: nowFn().toISOString(),
    }));
  }

  return Object.freeze(receipts);
}
