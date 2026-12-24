import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { STANDARD_PI_PROVIDER_ENV } from '@loopwright/agent-pi/catalog';
import { OVERLAY_LIMITS } from '@loopwright/core';
import { assertDigestLockfileVerified, computeFileDigest } from './digests.js';
import {
  collectMcpReferencedEnvNames,
  IDENTIFIER_PATTERN,
  normalizeRelativePath,
  parseJsonSubset,
  validateExecutionAuthority,
  type Json,
} from './schema.js';
import { createStreamScrubber, SecretScrubber } from './scrubber.js';
import {
  TaskpackError,
  type ExecutionHostPolicy,
  type TaskpackManifest,
  type TaskpackV2Manifest,
  type UpstreamAcquisitionStatus,
} from './types.js';
import {
  applyUpstreamGroups,
  attachUpstreamContext,
  evaluateUpstreamIntakeDisposition,
  isPlainRecord,
  loadRepositoryBaselineVersions,
  normalizeHeldBackVersions,
  type UpstreamAcquisitionRecord,
} from './upstreams.js';

export const STREAM_CHUNK_BYTES = 1_048_576;
export const PREFLIGHT_DEFAULT_TIMEOUT_SECONDS = 60;
export const PREFLIGHT_MAX_TIMEOUT_SECONDS = 3_600;
export const PREFLIGHT_MAX_OUTPUT_JSON_BYTES = 512 * 1024;
export const PREFLIGHT_OUTPUT_MAX_DEPTH = 12;
export const PREFLIGHT_MAX_STDIO_BYTES = 65_536;
export const PREFLIGHT_MAX_PROMPT_RESOURCE_BYTES = 64 * 1024;
export const PREFLIGHT_MAX_PROMPT_RESOURCES_TOTAL_BYTES = 256 * 1024;
export const PREFLIGHT_MAX_WORKSPACE_RESOURCE_BYTES = 128 * 1024 * 1024;
export const PREFLIGHT_MAX_WORKSPACE_RESOURCES_TOTAL_BYTES = 256 * 1024 * 1024;
export const PREFLIGHT_MAX_STAGED_RESOURCES = 64;
export const PREFLIGHT_MAX_UPSTREAMS = 64;
export const PREFLIGHT_MAX_METADATA_KEYS = 32;
export const PREFLIGHT_MAX_METADATA_BYTES = 8_192;
export const PREFLIGHT_SAFE_DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';

const STDIO_DRAIN_GRACE_MS = 50;
const UPPERCASE_ENV_REF_PATTERN = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$/;
const UPPERCASE_ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export type PreflightDisposition = 'candidate' | 'no_change' | 'blocked';
export type PreflightStagedResourceKind = 'instruction' | 'skill' | 'document';
export type PreflightStagedResourceMount = 'prompt' | 'workspace';

export interface PreflightPromptResource {
  readonly id: string;
  readonly kind: PreflightStagedResourceKind;
  readonly path: string;
  readonly content: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly byteLength: number;
  readonly exposeToChecks: boolean;
}

export interface PreflightWorkspaceResource {
  readonly id: string;
  readonly kind: PreflightStagedResourceKind;
  readonly relativePath: string;
  readonly stagedPath: string;
  readonly checkStagedPath: string | null;
  readonly sha256: string;
  readonly byteLength: number;
  readonly uri: string;
  readonly exposeToChecks: boolean;
}

export interface RunTaskpackPreflightOptions {
  readonly manifest: TaskpackManifest | TaskpackV2Manifest;
  readonly repositoryRoot: string;
  /** Caller must explicitly assert actor authorization and SecretScrubber setup already completed. */
  readonly authorized: boolean;
  readonly hostPolicy?: ExecutionHostPolicy | undefined;
  readonly scrubber: SecretScrubber;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Additional host-bound credential environment variable names to strip and scrub from preflight subprocesses. */
  readonly excludedEnvNames?: ReadonlySet<string> | readonly string[] | undefined;
  /** Explicit operator-brokered env map permitted past credential stripping (cannot override Loopwright preflight paths). */
  readonly brokeredEnv?: Readonly<Record<string, string>> | undefined;
  readonly tempRoot?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Disable CoW reflink (`COPYFILE_FICLONE`) to exercise deterministic `1 MiB` streaming fallback. */
  readonly disableReflink?: boolean | undefined;
}

export interface RunTaskpackPreflightResult {
  readonly script: string;
  readonly scriptSha256: string;
  readonly disposition: PreflightDisposition;
  readonly reason: string | null;
  readonly upstreams: readonly UpstreamAcquisitionRecord[];
  readonly promptResources: readonly PreflightPromptResource[];
  readonly workspaceResources: readonly PreflightWorkspaceResource[];
  /** Read-only (`0o555`/`0o444`) directory containing all `mount: 'workspace'` resources, or `null` if none. */
  readonly stagedDir: string | null;
  /** Read-only (`0o555`/`0o444`) directory containing ONLY `exposeToChecks: true` workspace resources for `LOOPWRIGHT_STAGED_DIR`, or `null` if none. */
  readonly checkStagedDir: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly cleanup: () => Promise<void>;
}

const RESERVED_PREFLIGHT_INJECTED_VARS: ReadonlySet<string> = new Set([
  'LOOPWRIGHT_PREFLIGHT_OUT',
  'LOOPWRIGHT_REPO_ROOT',
  'LOOPWRIGHT_STAGING_DIR',
]);

const CREDENTIAL_VALUE_ENV_NAMES: ReadonlySet<string> = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'INPUT_GITHUB-TOKEN',
  'INPUT_GITHUB-APP-PRIVATE-KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'TYPESAFE_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
  'GROQ_API_KEY',
  'LLM_TOKEN',
  ...Object.values(STANDARD_PI_PROVIDER_ENV),
]);

const FORBIDDEN_CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  ...CREDENTIAL_VALUE_ENV_NAMES,
  'GITHUB_APP_ID',
  'GITHUB_APP_INSTALLATION_ID',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
]);

const FORBIDDEN_CREDENTIAL_ENV_PREFIXES: readonly string[] = Object.freeze([
  'LOOPWRIGHT_',
  'GITHUB_APP_',
  'INPUT_',
  'ACTIONS_',
  'RUNNER_',
  'GIT_',
  'LD_',
  'DYLD_',
]);

const CREDENTIAL_VALUE_ENV_PATTERN = /(?:^|[_-])(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|AUTH[_-]?KEY|CREDENTIAL|BEARER|COOKIE|SESSION[_-]?KEY|SIGNING[_-]?KEY|GH[_-]?PAT)(?:$|[_-])/;
const NON_SECRET_METADATA_ENV_SUFFIX = /(?:[_-])(?:ENV(?:[_-]NAME)?|PATH|FILE|URL|URI|COUNT|LIMIT|BUDGET|SECONDS|MS)$/;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_DISPOSITIONS: ReadonlySet<string> = new Set<PreflightDisposition>(['candidate', 'no_change', 'blocked']);
const ALLOWED_UPSTREAM_STATUSES: ReadonlySet<string> = new Set<UpstreamAcquisitionStatus>([
  'available',
  'up_to_date',
  'held_back',
  'blocked',
  'failed',
]);
const ALLOWED_STAGED_KINDS: ReadonlySet<string> = new Set<PreflightStagedResourceKind>(['instruction', 'skill', 'document']);
const ALLOWED_STAGED_MOUNTS: ReadonlySet<string> = new Set<PreflightStagedResourceMount>(['prompt', 'workspace']);

function extractEnvRefName(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const wrapped = UPPERCASE_ENV_REF_PATTERN.exec(trimmed);
  if (wrapped !== null) return wrapped[1]!;
  if (UPPERCASE_ENV_NAME_PATTERN.test(trimmed)) return trimmed;
  return undefined;
}

/** Collect every uppercase env-shaped secret/credential binding referenced by a Taskpack manifest. */
export function collectManifestSecretEnvNames(
  manifest: TaskpackManifest | TaskpackV2Manifest,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const model of manifest.spec.models ?? []) {
    const envName = extractEnvRefName(model.apiKeyEnv);
    if (envName !== undefined) names.add(envName.toUpperCase());
  }
  for (const mcpEnv of collectMcpReferencedEnvNames(manifest.spec.mcp?.servers)) {
    names.add(mcpEnv.toUpperCase());
  }
  const webSearchApiKeyEnv = extractEnvRefName(manifest.spec.web?.search?.apiKeyEnv);
  if (webSearchApiKeyEnv !== undefined) {
    names.add(webSearchApiKeyEnv.toUpperCase());
  }
  for (const gate of manifest.spec.verification.externalGates) {
    const signingEnv = extractEnvRefName(gate.signingCredentialRef);
    if (signingEnv !== undefined) names.add(signingEnv.toUpperCase());
    const authEnv = extractEnvRefName(gate.authCredentialRef);
    if (authEnv !== undefined) names.add(authEnv.toUpperCase());
  }
  return names;
}

/**
 * True when an environment variable name holds Loopwright control-plane, GitHub App, CI/loader
 * runtime injection, manifest-declared credential, or provider secret material that MUST always be
 * stripped from preflight subprocesses unless explicitly passed via an operator-brokered map.
 */
const ALLOWED_PREFLIGHT_RUNNER_ENV_NAMES: ReadonlySet<string> = new Set(['RUNNER_ENVIRONMENT']);

export function isForbiddenPreflightEnvName(
  name: string,
  extraForbidden?: ReadonlySet<string>,
): boolean {
  const upper = name.toUpperCase();
  if (extraForbidden?.has(upper) === true) return true;
  if (FORBIDDEN_CREDENTIAL_ENV_NAMES.has(upper)) return true;
  if (ALLOWED_PREFLIGHT_RUNNER_ENV_NAMES.has(upper)) return false;
  if (FORBIDDEN_CREDENTIAL_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) return true;
  if (CREDENTIAL_VALUE_ENV_PATTERN.test(upper)) return true;
  return false;
}

/**
 * True when an environment variable holds credential/secret material whose VALUE should be
 * registered in preflight leak-detection scrubbers. Excludes non-secret runner/input flags
 * (for example `INPUT_DRY-RUN="false"`, `INPUT_MODE="auto"`, `RUNNER_OS="Linux"`, or
 * `INPUT_PROVIDER-TOKEN-ENV`) that are stripped from child env for hygiene but must not mark
 * ordinary words or booleans as leaked credentials.
 */
export function isCredentialPreflightEnvName(
  name: string,
  extraForbidden?: ReadonlySet<string>,
): boolean {
  const upper = name.toUpperCase();
  if (extraForbidden?.has(upper) === true) return true;
  if (CREDENTIAL_VALUE_ENV_NAMES.has(upper)) return true;
  if (NON_SECRET_METADATA_ENV_SUFFIX.test(upper)) return false;
  return CREDENTIAL_VALUE_ENV_PATTERN.test(upper);
}

function isContainedInRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

class BoundedStreamBuffer {
  readonly #maxBytes: number;
  readonly #chunks: Buffer[] = [];
  #totalBytes = 0;
  truncated = false;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  append(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    if (this.#totalBytes >= this.#maxBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.#maxBytes - this.#totalBytes;
    if (chunk.byteLength > remaining) {
      this.#chunks.push(chunk.subarray(0, remaining));
      this.#totalBytes += remaining;
      this.truncated = true;
      return;
    }
    this.#chunks.push(chunk);
    this.#totalBytes += chunk.byteLength;
  }

  toString(): string {
    if (this.#chunks.length === 0) return '';
    const text = Buffer.concat(this.#chunks).toString('utf8');
    return this.truncated ? `${text}\n[output truncated]` : text;
  }
}

async function resolveSafeDirectory(
  dirPath: string,
  label: string,
  errorCode: 'TASKPACK_MANIFEST_INVALID' | 'ACTION_INPUT_INVALID' = 'TASKPACK_MANIFEST_INVALID',
): Promise<{ readonly resolved: string; readonly real: string }> {
  const resolved = resolve(dirPath);
  const st = await lstat(resolved).catch(() => null);
  if (st === null || st.isSymbolicLink() || !st.isDirectory()) {
    throw new TaskpackError(errorCode, `${label} must be an existing non-symlink directory`, '/spec/preflight');
  }
  const real = await realpath(resolved).catch(() => {
    throw new TaskpackError(errorCode, `${label} cannot be resolved`, '/spec/preflight');
  });
  return { resolved, real };
}

async function openAndReadNoFollowBoundedFile(
  fullPath: string,
  maxBytes: number,
  diagPath: string,
  options?: { readonly requireSingleLink?: boolean | undefined },
): Promise<Buffer> {
  const requireSingleLink = options?.requireSingleLink === true;
  let before;
  try {
    before = await lstat(fullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP') {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic link traversal is forbidden`, diagPath);
    }
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file does not exist or cannot be inspected`, diagPath);
  }
  if (before.isSymbolicLink()) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic links are forbidden`, diagPath);
  }
  if (!before.isFile()) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: path must be a regular file`, diagPath);
  }
  if (requireSingleLink && before.nlink !== 1) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `${diagPath}: hardlinked file (nlink=${before.nlink}) is forbidden`,
      diagPath,
    );
  }
  if (before.size > maxBytes) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file exceeds maximum ${maxBytes} bytes`, diagPath);
  }

  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  let handle;
  try {
    handle = await open(fullPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP') {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic link detected while opening file`, diagPath);
    }
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file could not be opened`, diagPath);
  }

  try {
    const info = await handle.stat();
    if (requireSingleLink && info.nlink !== 1) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `${diagPath}: hardlinked file (nlink=${info.nlink}) detected while reading`,
        diagPath,
      );
    }
    if (!info.isFile() || info.size !== before.size || info.size > maxBytes) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file changed while reading or exceeds ${maxBytes} bytes`, diagPath);
    }
    const buf = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (requireSingleLink && after.nlink !== 1) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `${diagPath}: hardlinked file (nlink=${after.nlink}) detected after reading`,
        diagPath,
      );
    }
    if (
      offset !== info.size
      || after.dev !== info.dev
      || after.ino !== info.ino
      || after.size !== info.size
      || after.mtimeMs !== info.mtimeMs
      || after.ctimeMs !== info.ctimeMs
    ) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file changed size while reading`, diagPath);
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function resolveNoSymlinkFileInRoot(
  rootResolved: string,
  rootReal: string,
  relPath: string,
  diagPath: string,
): Promise<{ readonly exists: true; readonly fullPath: string; readonly normalizedRel: string } | { readonly exists: false }> {
  const normalizedRel = normalizeRelativePath(relPath, diagPath);
  const segments = normalizedRel.split('/');
  let cursor = rootResolved;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    let st;
    try {
      st = await lstat(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { exists: false };
      }
      if (code === 'ELOOP') {
        throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: path "${normalizedRel}" traverses a symbolic link`, diagPath);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: failed to inspect path "${normalizedRel}": ${detail}`, diagPath);
    }
    if (st.isSymbolicLink()) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: path "${normalizedRel}" traverses or targets a symbolic link`, diagPath);
    }
  }
  const realFull = await realpath(cursor).catch(() => {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: path "${normalizedRel}" cannot be resolved`, diagPath);
  });
  if (!isContainedInRoot(realFull, rootReal)) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: path "${normalizedRel}" escapes root`, diagPath);
  }
  return { exists: true, fullPath: cursor, normalizedRel };
}

async function resolveStagedResourceSource(
  rawPath: string,
  repoRoot: { readonly resolved: string; readonly real: string },
  stagingRoot: { readonly resolved: string; readonly real: string },
  diagPath: string,
): Promise<{ readonly fullPath: string; readonly relativePath: string; readonly sourceRoot: 'staging' | 'repo' }> {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 1024 || /[\0\r\n\\]/.test(rawPath)) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: staged resource path is invalid`, diagPath);
  }
  if (rawPath.split('/').some(seg => seg === '..')) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged resource path "${rawPath}" must not traverse parent directories`, diagPath);
  }

  if (isAbsolute(rawPath)) {
    const candidateResolved = resolve(rawPath);
    const tryRoot = async (
      root: { readonly resolved: string; readonly real: string },
      sourceRoot: 'staging' | 'repo',
    ): Promise<{ readonly fullPath: string; readonly relativePath: string; readonly sourceRoot: 'staging' | 'repo' } | null> => {
      const base = isContainedInRoot(candidateResolved, root.real)
        ? root.real
        : isContainedInRoot(candidateResolved, root.resolved)
          ? root.resolved
          : null;
      if (base === null) return null;
      const rel = relative(base, candidateResolved);
      if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return null;
      const posixRel = rel.split(sep).join('/');
      const found = await resolveNoSymlinkFileInRoot(root.resolved, root.real, posixRel, diagPath);
      if (!found.exists) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: staged resource "${rawPath}" does not exist`, diagPath);
      }
      return { fullPath: found.fullPath, relativePath: found.normalizedRel, sourceRoot };
    };

    const inStaging = await tryRoot(stagingRoot, 'staging');
    if (inStaging !== null) return inStaging;
    const inRepo = await tryRoot(repoRoot, 'repo');
    if (inRepo !== null) return inRepo;
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: absolute staged resource path "${rawPath}" escapes allowed roots`, diagPath);
  }

  const normalizedRel = normalizeRelativePath(rawPath, diagPath);
  const inStaging = await resolveNoSymlinkFileInRoot(stagingRoot.resolved, stagingRoot.real, normalizedRel, diagPath);
  if (inStaging.exists) {
    return { fullPath: inStaging.fullPath, relativePath: inStaging.normalizedRel, sourceRoot: 'staging' };
  }
  const inRepo = await resolveNoSymlinkFileInRoot(repoRoot.resolved, repoRoot.real, normalizedRel, diagPath);
  if (inRepo.exists) {
    return { fullPath: inRepo.fullPath, relativePath: inRepo.normalizedRel, sourceRoot: 'repo' };
  }
  throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: staged resource "${normalizedRel}" not found in staging directory or repository root`, diagPath);
}

function hasWorkspacePathPrefixCollision(
  candidateRel: string,
  existingRelPaths: ReadonlySet<string>,
): string | null {
  for (const existing of existingRelPaths) {
    if (
      existing === candidateRel
      || candidateRel.startsWith(`${existing}/`)
      || existing.startsWith(`${candidateRel}/`)
    ) {
      return existing;
    }
  }
  return null;
}

export async function projectVerifiedWorkspaceSource(options: {
  readonly srcFullPath: string;
  readonly stagedRootDir: string;
  readonly relativePath: string;
  readonly maxFileBytes: number;
  readonly maxRemainingTotalBytes: number;
  readonly requireSingleLink: boolean;
  readonly disableReflink: boolean;
  readonly scrubber: SecretScrubber;
  readonly strippedScrubber: SecretScrubber;
  readonly diagPath: string;
}): Promise<{ readonly destPath: string; readonly sha256: string; readonly byteLength: number }> {
  const {
    srcFullPath,
    stagedRootDir,
    relativePath,
    maxFileBytes,
    maxRemainingTotalBytes,
    requireSingleLink,
    scrubber,
    strippedScrubber,
    diagPath,
  } = options;

  let lstatBefore;
  try {
    lstatBefore = await lstat(srcFullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP') {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic link traversal is forbidden`, diagPath);
    }
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file does not exist or cannot be inspected`, diagPath);
  }
  if (lstatBefore.isSymbolicLink()) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic links are forbidden`, diagPath);
  }
  if (!lstatBefore.isFile()) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: path must be a regular file`, diagPath);
  }
  if (requireSingleLink && lstatBefore.nlink !== 1) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `${diagPath}: hardlinked file (nlink=${lstatBefore.nlink}) is forbidden`,
      diagPath,
    );
  }
  if (lstatBefore.size > maxFileBytes) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file exceeds maximum ${maxFileBytes} bytes`, diagPath);
  }
  if (lstatBefore.size > maxRemainingTotalBytes) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: aggregate workspace-mounted staged resources exceed maximum bytes`, diagPath);
  }

  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  let srcHandle;
  try {
    srcHandle = await open(srcFullPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic link detected while opening file`, diagPath);
    }
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file could not be opened`, diagPath);
  }

  const destPath = join(stagedRootDir, ...relativePath.split('/'));
  const destParentDir = dirname(destPath);
  let tmpDestPath: string | null = null;
  let createdTmp = false;
  let parentFh;
  let tmpHandle;
  let finalHandle;
  try {
    const srcBefore = await srcHandle.stat();
    if (srcBefore.isSymbolicLink()) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: symbolic links are forbidden`, diagPath);
    }
    if (!srcBefore.isFile()) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: path must be a regular file`, diagPath);
    }
    if (requireSingleLink && srcBefore.nlink !== 1) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `${diagPath}: hardlinked file (nlink=${srcBefore.nlink}) is forbidden`,
        diagPath,
      );
    }
    if (srcBefore.size > maxFileBytes) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file exceeds maximum ${maxFileBytes} bytes`, diagPath);
    }
    if (srcBefore.size > maxRemainingTotalBytes) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: aggregate workspace-mounted staged resources exceed maximum bytes`, diagPath);
    }
    if (
      srcBefore.dev !== lstatBefore.dev
      || srcBefore.ino !== lstatBefore.ino
      || srcBefore.size !== lstatBefore.size
    ) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: workspace resource changed before pinning`, diagPath);
    }

    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    await mkdir(destParentDir, { recursive: true, mode: 0o700 });
    parentFh = await open(destParentDir, fsConstants.O_RDONLY | noFollow);
    const parentSt = await parentFh.stat();
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory() || (currentUid !== undefined && parentSt.uid !== currentUid)) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged destination parent failed O_NOFOLLOW ownership check`, diagPath);
    }

    let existingDest: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingDest = await lstat(destPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        throw err;
      }
    }
    if (existingDest !== null) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: staged destination "${relativePath}" already exists`, diagPath);
    }

    const streamTmpPath = join(destParentDir, `.lw-stage-${randomBytes(12).toString('hex')}`);
    tmpHandle = await open(
      streamTmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | noFollow,
      0o600,
    );
    tmpDestPath = streamTmpPath;
    createdTmp = true;

    const createdStat = await tmpHandle.stat();
    if (
      !createdStat.isFile()
      || createdStat.isSymbolicLink()
      || createdStat.nlink !== 1
      || (currentUid !== undefined && createdStat.uid !== currentUid)
      || (createdStat.dev === srcBefore.dev && createdStat.ino === srcBefore.ino)
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged temp destination failed initial identity/nlink check`, diagPath);
    }

    const streamSrcHash = createHash('sha256');
    const userStream = createStreamScrubber(scrubber);
    const strippedStream = createStreamScrubber(strippedScrubber);
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, srcBefore.size)));
    const probe = Buffer.allocUnsafe(1);
    let offset = 0;
    while (offset < srcBefore.size) {
      const toRead = Math.min(chunk.byteLength, srcBefore.size - offset);
      const { bytesRead } = await srcHandle.read(chunk, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = chunk.subarray(0, bytesRead);
      streamSrcHash.update(slice);
      userStream.assertChunkClean(slice, diagPath);
      strippedStream.assertChunkClean(slice, diagPath);
      let written = 0;
      while (written < slice.byteLength) {
        const { bytesWritten } = await tmpHandle.write(slice, written, slice.byteLength - written, offset + written);
        if (bytesWritten <= 0) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: short write staging "${relativePath}"`, diagPath);
        }
        written += bytesWritten;
      }
      offset += bytesRead;
    }
    const { bytesRead: extraRead } = await srcHandle.read(probe, 0, 1, offset);
    userStream.flushClean(diagPath);
    strippedStream.flushClean(diagPath);
    const srcAfter = await srcHandle.stat();
    if (requireSingleLink && srcAfter.nlink !== 1) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `${diagPath}: hardlinked file (nlink=${srcAfter.nlink}) detected after streaming`,
        diagPath,
      );
    }
    if (
      offset !== srcBefore.size
      || extraRead !== 0
      || srcAfter.dev !== srcBefore.dev
      || srcAfter.ino !== srcBefore.ino
      || srcAfter.size !== srcBefore.size
      || srcAfter.mtimeMs !== srcBefore.mtimeMs
      || srcAfter.ctimeMs !== srcBefore.ctimeMs
    ) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: file changed while streaming`, diagPath);
    }
    const srcSha256 = streamSrcHash.digest('hex');

    await tmpHandle.sync();
    const verifyHash = createHash('sha256');
    let verifyOffset = 0;
    while (verifyOffset < srcBefore.size) {
      const toRead = Math.min(chunk.byteLength, srcBefore.size - verifyOffset);
      const { bytesRead } = await tmpHandle.read(chunk, 0, toRead, verifyOffset);
      if (bytesRead <= 0) break;
      verifyHash.update(chunk.subarray(0, bytesRead));
      verifyOffset += bytesRead;
    }
    const { bytesRead: verifyExtra } = await tmpHandle.read(probe, 0, 1, verifyOffset);
    const verifiedTmpStat = await tmpHandle.stat();
    const srcAfterVerify = await srcHandle.stat();
    const destSha256 = verifyHash.digest('hex');
    if (requireSingleLink && srcAfterVerify.nlink !== 1) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `${diagPath}: hardlinked file (nlink=${srcAfterVerify.nlink}) detected during verification`,
        diagPath,
      );
    }
    if (
      verifyOffset !== srcBefore.size
      || verifyExtra !== 0
      || verifiedTmpStat.dev !== createdStat.dev
      || verifiedTmpStat.ino !== createdStat.ino
      || verifiedTmpStat.nlink !== 1
      || (currentUid !== undefined && verifiedTmpStat.uid !== currentUid)
      || verifiedTmpStat.size !== srcBefore.size
      || srcAfterVerify.dev !== srcBefore.dev
      || srcAfterVerify.ino !== srcBefore.ino
      || srcAfterVerify.size !== srcBefore.size
      || srcAfterVerify.mtimeMs !== srcBefore.mtimeMs
      || srcAfterVerify.ctimeMs !== srcBefore.ctimeMs
      || destSha256 !== srcSha256
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged destination failed post-stream sha256/stability verification`, diagPath);
    }

    await tmpHandle.chmod(0o444);
    await tmpHandle.sync();
    const sealedStat = await tmpHandle.stat();
    if (
      !sealedStat.isFile()
      || sealedStat.isSymbolicLink()
      || sealedStat.nlink !== 1
      || (currentUid !== undefined && sealedStat.uid !== currentUid)
      || sealedStat.dev !== createdStat.dev
      || sealedStat.ino !== createdStat.ino
      || sealedStat.size !== srcBefore.size
      || (sealedStat.mode & 0o777) !== 0o444
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged destination failed post-fchmod verification`, diagPath);
    }

    await link(streamTmpPath, destPath);
    await unlink(streamTmpPath);
    createdTmp = false;
    tmpDestPath = null;

    const afterParentStat = await lstat(destParentDir);
    if (
      afterParentStat.isSymbolicLink()
      || !afterParentStat.isDirectory()
      || afterParentStat.dev !== parentSt.dev
      || afterParentStat.ino !== parentSt.ino
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged destination parent changed during publish`, diagPath);
    }

    finalHandle = await open(destPath, fsConstants.O_RDONLY | noFollow);
    const finalStat = await finalHandle.stat();
    const tmpAfterPublishStat = await tmpHandle.stat();
    await finalHandle.close();
    finalHandle = undefined;
    await tmpHandle.close();
    tmpHandle = undefined;
    if (
      finalStat.isSymbolicLink()
      || !finalStat.isFile()
      || finalStat.nlink !== 1
      || tmpAfterPublishStat.nlink !== 1
      || tmpAfterPublishStat.dev !== createdStat.dev
      || tmpAfterPublishStat.ino !== createdStat.ino
      || (currentUid !== undefined && finalStat.uid !== currentUid)
      || finalStat.dev !== createdStat.dev
      || finalStat.ino !== createdStat.ino
      || finalStat.size !== srcBefore.size
      || (finalStat.mode & 0o777) !== 0o444
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: staged destination failed post-publish verification`, diagPath);
    }
    return { destPath, sha256: srcSha256, byteLength: offset };
  } catch (error) {
    if (finalHandle !== undefined) {
      await finalHandle.close().catch(() => undefined);
    }
    if (tmpHandle !== undefined) {
      await tmpHandle.close().catch(() => undefined);
    }
    if (createdTmp && tmpDestPath !== null) {
      await unlink(tmpDestPath).catch(() => undefined);
    }
    if (error instanceof TaskpackError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new TaskpackError(
      'TASKPACK_MANIFEST_INVALID',
      `${diagPath}: failed to stage workspace resource "${relativePath}": ${detail}`,
      diagPath,
    );
  } finally {
    if (parentFh !== undefined) {
      await parentFh.close().catch(() => undefined);
    }
    await srcHandle.close().catch(() => undefined);
  }
}

export async function cloneVerifiedStagedFileForChecks(options: {
  readonly verifiedSrcPath: string;
  readonly checkStagedRootDir: string;
  readonly relativePath: string;
  readonly expectedByteLength: number;
  readonly expectedSha256: string;
  readonly disableReflink: boolean;
  readonly diagPath: string;
}): Promise<string> {
  const {
    verifiedSrcPath,
    checkStagedRootDir,
    relativePath,
    expectedByteLength,
    expectedSha256,
    diagPath,
  } = options;
  const checkDestPath = join(checkStagedRootDir, ...relativePath.split('/'));
  const checkParentDir = dirname(checkDestPath);
  await mkdir(checkParentDir, { recursive: true, mode: 0o700 });
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;

  const srcStat = await lstat(verifiedSrcPath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.nlink !== 1 || srcStat.size !== expectedByteLength) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `${diagPath}: verified staged file invalid before check projection`,
      diagPath,
    );
  }

  const srcHandle = await open(verifiedSrcPath, fsConstants.O_RDONLY | noFollow);
  const streamTmpPath = join(checkParentDir, `.lw-stage-${randomBytes(12).toString('hex')}`);
  let createdStreamTmp = false;
  let parentFh;
  let tmpHandle;
  let finalHandle;
  try {
    parentFh = await open(checkParentDir, fsConstants.O_RDONLY | noFollow);
    const parentSt = await parentFh.stat();
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory() || (currentUid !== undefined && parentSt.uid !== currentUid)) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check projection parent failed O_NOFOLLOW ownership check`, diagPath);
    }

    let existingCheckDest: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingCheckDest = await lstat(checkDestPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        throw err;
      }
    }
    if (existingCheckDest !== null) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: check projection destination "${relativePath}" already exists`, diagPath);
    }

    const srcBefore = await srcHandle.stat();
    if (
      !srcBefore.isFile()
      || srcBefore.isSymbolicLink()
      || srcBefore.nlink !== 1
      || srcBefore.dev !== srcStat.dev
      || srcBefore.ino !== srcStat.ino
      || srcBefore.size !== expectedByteLength
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: verified staged file invalid before clone`, diagPath);
    }
    tmpHandle = await open(
      streamTmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | noFollow,
      0o600,
    );
    createdStreamTmp = true;
    const createdStat = await tmpHandle.stat();
    if (
      !createdStat.isFile()
      || createdStat.isSymbolicLink()
      || createdStat.nlink !== 1
      || (currentUid !== undefined && createdStat.uid !== currentUid)
      || (createdStat.dev === srcBefore.dev && createdStat.ino === srcBefore.ino)
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check resource failed temp identity/nlink check`, diagPath);
    }

    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, expectedByteLength)));
    const probe = Buffer.allocUnsafe(1);
    let offset = 0;
    while (offset < expectedByteLength) {
      const toRead = Math.min(chunk.byteLength, expectedByteLength - offset);
      const { bytesRead } = await srcHandle.read(chunk, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = chunk.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < slice.byteLength) {
        const { bytesWritten } = await tmpHandle.write(slice, written, slice.byteLength - written, offset + written);
        if (bytesWritten <= 0) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `${diagPath}: short write cloning check resource`, diagPath);
        }
        written += bytesWritten;
      }
      offset += bytesRead;
    }
    const { bytesRead: extraRead } = await srcHandle.read(probe, 0, 1, offset);
    const srcAfter = await srcHandle.stat();
    if (
      offset !== expectedByteLength
      || extraRead !== 0
      || srcAfter.dev !== srcBefore.dev
      || srcAfter.ino !== srcBefore.ino
      || srcAfter.nlink !== 1
      || srcAfter.size !== expectedByteLength
      || srcAfter.mtimeMs !== srcBefore.mtimeMs
      || srcAfter.ctimeMs !== srcBefore.ctimeMs
      || hash.digest('hex') !== expectedSha256
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check resource digest or stability mismatch during clone`, diagPath);
    }

    await tmpHandle.sync();
    const verifyHash = createHash('sha256');
    let verifyOffset = 0;
    while (verifyOffset < expectedByteLength) {
      const toRead = Math.min(chunk.byteLength, expectedByteLength - verifyOffset);
      const { bytesRead } = await tmpHandle.read(chunk, 0, toRead, verifyOffset);
      if (bytesRead <= 0) break;
      verifyHash.update(chunk.subarray(0, bytesRead));
      verifyOffset += bytesRead;
    }
    const { bytesRead: verifyExtra } = await tmpHandle.read(probe, 0, 1, verifyOffset);
    const verifiedTmpStat = await tmpHandle.stat();
    const srcAfterVerify = await srcHandle.stat();
    if (
      verifyOffset !== expectedByteLength
      || verifyExtra !== 0
      || verifiedTmpStat.dev !== createdStat.dev
      || verifiedTmpStat.ino !== createdStat.ino
      || verifiedTmpStat.nlink !== 1
      || (currentUid !== undefined && verifiedTmpStat.uid !== currentUid)
      || verifiedTmpStat.size !== expectedByteLength
      || srcAfterVerify.dev !== srcBefore.dev
      || srcAfterVerify.ino !== srcBefore.ino
      || srcAfterVerify.nlink !== 1
      || verifyHash.digest('hex') !== expectedSha256
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check resource failed post-clone sha256 verification`, diagPath);
    }

    await tmpHandle.chmod(0o444);
    await tmpHandle.sync();
    const sealed = await tmpHandle.stat();
    if (
      !sealed.isFile()
      || sealed.isSymbolicLink()
      || sealed.nlink !== 1
      || (currentUid !== undefined && sealed.uid !== currentUid)
      || sealed.dev !== createdStat.dev
      || sealed.ino !== createdStat.ino
      || sealed.size !== expectedByteLength
      || (sealed.mode & 0o777) !== 0o444
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check resource failed post-fchmod verification`, diagPath);
    }

    await link(streamTmpPath, checkDestPath);
    await unlink(streamTmpPath);
    createdStreamTmp = false;

    const afterParentStat = await lstat(checkParentDir);
    if (
      afterParentStat.isSymbolicLink()
      || !afterParentStat.isDirectory()
      || afterParentStat.dev !== parentSt.dev
      || afterParentStat.ino !== parentSt.ino
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check projection parent changed during publish`, diagPath);
    }

    finalHandle = await open(checkDestPath, fsConstants.O_RDONLY | noFollow);
    const finalStat = await finalHandle.stat();
    const tmpAfterPublishStat = await tmpHandle.stat();
    await finalHandle.close();
    finalHandle = undefined;
    await tmpHandle.close();
    tmpHandle = undefined;
    if (
      finalStat.isSymbolicLink()
      || !finalStat.isFile()
      || finalStat.nlink !== 1
      || tmpAfterPublishStat.nlink !== 1
      || tmpAfterPublishStat.dev !== createdStat.dev
      || tmpAfterPublishStat.ino !== createdStat.ino
      || (currentUid !== undefined && finalStat.uid !== currentUid)
      || finalStat.dev !== createdStat.dev
      || finalStat.ino !== createdStat.ino
      || finalStat.size !== expectedByteLength
      || (finalStat.mode & 0o777) !== 0o444
    ) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `${diagPath}: check resource failed post-publish verification`, diagPath);
    }
    return checkDestPath;
  } catch (error) {
    if (finalHandle !== undefined) {
      await finalHandle.close().catch(() => undefined);
    }
    if (tmpHandle !== undefined) {
      await tmpHandle.close().catch(() => undefined);
    }
    if (createdStreamTmp) {
      await unlink(streamTmpPath).catch(() => undefined);
    }
    throw error;
  } finally {
    if (parentFh !== undefined) {
      await parentFh.close().catch(() => undefined);
    }
    await srcHandle.close().catch(() => undefined);
  }
}

async function chmodTreeReadOnly(dirPath: string): Promise<void> {
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await chmodTreeReadOnly(child);
    }
  }
  const fh = await open(dirPath, fsConstants.O_RDONLY | noFollow);
  try {
    const st = await fh.stat();
    if (st.isSymbolicLink() || !st.isDirectory() || (currentUid !== undefined && st.uid !== currentUid)) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `staged directory "${dirPath}" failed O_NOFOLLOW directory/ownership check`, '/preflight');
    }
    await fh.chmod(0o555);
  } finally {
    await fh.close();
  }
}

/**
 * Restore directory write/execute bits (`0o700`) prior to recursive removal without ever
 * calling `chmod` on regular files (preventing permission mutation of hardlinked inodes).
 */
async function makeWritableAndRemoveTree(dirPath: string): Promise<void> {
  const restoreDirs = async (target: string): Promise<void> => {
    const st = await lstat(target).catch(() => null);
    if (st === null || !st.isDirectory()) return;
    await chmod(target, 0o700).catch(() => undefined);
    const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      await restoreDirs(join(target, entry.name));
    }
  };
  await restoreDirs(dirPath);
  await rm(dirPath, { recursive: true, force: true });
}

interface ParsedStagedResourceDecl {
  readonly id: string;
  readonly kind: PreflightStagedResourceKind;
  readonly path: string;
  readonly mount: PreflightStagedResourceMount;
  readonly exposeToChecks: boolean;
}

interface ParsedPreflightOutput {
  readonly disposition: PreflightDisposition;
  readonly reason: string | null;
  readonly upstreams: readonly UpstreamAcquisitionRecord[];
  readonly stagedResources: readonly ParsedStagedResourceDecl[];
}

function scrubJsonValue(value: Json, scrub: (text: string) => string, depth = 0): Json {
  if (depth > PREFLIGHT_OUTPUT_MAX_DEPTH) return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(item => scrubJsonValue(item, scrub, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, Json> = Object.create(null) as Record<string, Json>;
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const scrubbedKey = scrub(k);
      if (FORBIDDEN_OBJECT_KEYS.has(scrubbedKey)) continue;
      out[scrubbedKey] = scrubJsonValue(v, scrub, depth + 1);
    }
    return Object.freeze(out);
  }
  return value;
}

function parsePreflightOutputDocument(
  rawJson: Json,
  scrub: (text: string) => string,
): ParsedPreflightOutput {
  if (!isPlainRecord(rawJson)) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight output must be a JSON object', '/preflight');
  }
  const allowedTopKeys = new Set(['disposition', 'reason', 'upstreams', 'stagedResources']);
  for (const key of Object.keys(rawJson)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !allowedTopKeys.has(key)) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `unknown preflight output field "${key}"`, `/preflight/${key}`);
    }
  }

  const rawDisp = rawJson['disposition'];
  if (typeof rawDisp !== 'string' || !ALLOWED_DISPOSITIONS.has(rawDisp)) {
    throw new TaskpackError(
      'TASKPACK_MANIFEST_INVALID',
      'preflight output disposition must be "candidate", "no_change", or "blocked"',
      '/preflight/disposition',
    );
  }
  const disposition = rawDisp as PreflightDisposition;

  let reason: string | null = null;
  if (rawJson['reason'] !== undefined && rawJson['reason'] !== null) {
    if (typeof rawJson['reason'] !== 'string' || rawJson['reason'].length > 4096) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight output reason must be a string of at most 4096 characters', '/preflight/reason');
    }
    reason = scrub(rawJson['reason']);
  }

  const upstreams: UpstreamAcquisitionRecord[] = [];
  if (rawJson['upstreams'] !== undefined) {
    const rawUpstreams = rawJson['upstreams'];
    if (!Array.isArray(rawUpstreams) || rawUpstreams.length > PREFLIGHT_MAX_UPSTREAMS) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `preflight output upstreams must be an array of 0..${PREFLIGHT_MAX_UPSTREAMS} items`,
        '/preflight/upstreams',
      );
    }
    const seenIds = new Set<string>();
    const allowedUpstreamKeys = new Set(['id', 'status', 'version', 'currentVersion', 'reason', 'metadata']);
    for (const [idx, item] of rawUpstreams.entries()) {
      const itemPath = `/preflight/upstreams/${idx}`;
      if (!isPlainRecord(item)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream entry must be an object', itemPath);
      }
      for (const key of Object.keys(item)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key) || !allowedUpstreamKeys.has(key)) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `unknown preflight upstream field "${key}"`, `${itemPath}/${key}`);
        }
      }
      const id = item['id'];
      if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128 || /[\0\r\n]/.test(id)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream id must be a non-empty string (1..128 chars)', `${itemPath}/id`);
      }
      if (seenIds.has(id)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `duplicate preflight upstream id "${id}"`, `${itemPath}/id`);
      }
      seenIds.add(id);

      const status = item['status'];
      if (typeof status !== 'string' || !ALLOWED_UPSTREAM_STATUSES.has(status)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream status is invalid', `${itemPath}/status`);
      }

      const rawVersion = item['version'];
      if (rawVersion !== undefined && (typeof rawVersion !== 'string' || rawVersion.trim().length === 0 || rawVersion.length > 256 || /[\0\r\n]/.test(rawVersion))) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream version must be a non-empty string (1..256 chars)', `${itemPath}/version`);
      }

      const rawCurrent = item['currentVersion'];
      if (rawCurrent !== undefined && (typeof rawCurrent !== 'string' || rawCurrent.trim().length === 0 || rawCurrent.length > 256 || /[\0\r\n]/.test(rawCurrent))) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream currentVersion must be a non-empty string (1..256 chars)', `${itemPath}/currentVersion`);
      }

      const rawReason = item['reason'];
      if (rawReason !== undefined && (typeof rawReason !== 'string' || rawReason.length > 2048)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream reason must be a string (<= 2048 chars)', `${itemPath}/reason`);
      }

      let metadata: Readonly<Record<string, Json>> | undefined;
      if (item['metadata'] !== undefined) {
        if (!isPlainRecord(item['metadata'])) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight upstream metadata must be a plain object', `${itemPath}/metadata`);
        }
        const entries = Object.entries(item['metadata']);
        if (entries.length > PREFLIGHT_MAX_METADATA_KEYS) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `preflight upstream metadata exceeds ${PREFLIGHT_MAX_METADATA_KEYS} entries`, `${itemPath}/metadata`);
        }
        const cleaned = scrubJsonValue(item['metadata'] as Json, scrub, 0) as Record<string, Json>;
        if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > PREFLIGHT_MAX_METADATA_BYTES) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `preflight upstream metadata exceeds ${PREFLIGHT_MAX_METADATA_BYTES} bytes`, `${itemPath}/metadata`);
        }
        metadata = cleaned;
      }

      const typedStatus = status as UpstreamAcquisitionStatus;
      const normalizedVersions = normalizeHeldBackVersions(typedStatus, rawVersion, rawCurrent, undefined);

      upstreams.push(Object.freeze({
        upstreamId: id,
        status: typedStatus,
        ...(normalizedVersions.version !== undefined ? { version: normalizedVersions.version } : {}),
        ...(rawCurrent !== undefined ? { currentVersion: rawCurrent } : {}),
        ...(normalizedVersions.targetVersion !== undefined ? { targetVersion: normalizedVersions.targetVersion } : {}),
        ...(rawReason !== undefined ? { reason: scrub(rawReason) } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      }));
    }
  }

  const stagedResources: ParsedStagedResourceDecl[] = [];
  if (rawJson['stagedResources'] !== undefined) {
    const rawStaged = rawJson['stagedResources'];
    if (!Array.isArray(rawStaged) || rawStaged.length > PREFLIGHT_MAX_STAGED_RESOURCES) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `preflight output stagedResources must be an array of 0..${PREFLIGHT_MAX_STAGED_RESOURCES} items`,
        '/preflight/stagedResources',
      );
    }
    const seenIds = new Set<string>();
    const allowedStagedKeys = new Set(['id', 'kind', 'path', 'mount', 'exposeToChecks']);
    for (const [idx, item] of rawStaged.entries()) {
      const itemPath = `/preflight/stagedResources/${idx}`;
      if (!isPlainRecord(item)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight stagedResource entry must be an object', itemPath);
      }
      for (const key of Object.keys(item)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key) || !allowedStagedKeys.has(key)) {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `unknown stagedResource field "${key}"`, `${itemPath}/${key}`);
        }
      }
      const id = item['id'];
      if (typeof id !== 'string' || !IDENTIFIER_PATTERN.test(id)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'stagedResource id must be a valid identifier', `${itemPath}/id`);
      }
      if (seenIds.has(id)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `duplicate stagedResource id "${id}"`, `${itemPath}/id`);
      }
      seenIds.add(id);

      const kindRaw = item['kind'];
      if (typeof kindRaw !== 'string' || !ALLOWED_STAGED_KINDS.has(kindRaw)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'stagedResource kind must be "instruction", "skill", or "document"', `${itemPath}/kind`);
      }
      const kind = kindRaw as PreflightStagedResourceKind;

      const pathVal = item['path'];
      if (typeof pathVal !== 'string' || pathVal.length === 0 || pathVal.length > 1024 || /[\0\r\n]/.test(pathVal)) {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'stagedResource path must be a non-empty string (1..1024 chars)', `${itemPath}/path`);
      }

      let mount: PreflightStagedResourceMount;
      if (item['mount'] === undefined) {
        mount = kind === 'document' ? 'workspace' : 'prompt';
      } else if (typeof item['mount'] === 'string' && ALLOWED_STAGED_MOUNTS.has(item['mount'])) {
        mount = item['mount'] as PreflightStagedResourceMount;
      } else {
        throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'stagedResource mount must be "prompt" or "workspace"', `${itemPath}/mount`);
      }

      let exposeToChecks = false;
      if (item['exposeToChecks'] !== undefined) {
        if (typeof item['exposeToChecks'] !== 'boolean') {
          throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'stagedResource exposeToChecks must be a boolean', `${itemPath}/exposeToChecks`);
        }
        exposeToChecks = item['exposeToChecks'];
      }

      stagedResources.push(Object.freeze({
        id,
        kind,
        path: pathVal,
        mount,
        exposeToChecks,
      }));
    }
  }

  return {
    disposition,
    reason,
    upstreams: Object.freeze(upstreams),
    stagedResources: Object.freeze(stagedResources),
  };
}

function resolveScriptInvocation(
  scriptFullPath: string,
  fileMode: number,
): { readonly command: string; readonly args: readonly string[] } {
  const lower = scriptFullPath.toLowerCase();
  if (lower.endsWith('.mjs') || lower.endsWith('.js') || lower.endsWith('.cjs')) {
    return { command: process.execPath, args: [scriptFullPath] };
  }
  if ((fileMode & 0o111) !== 0) {
    return { command: scriptFullPath, args: [] };
  }
  return { command: '/bin/sh', args: [scriptFullPath] };
}

/**
 * Format a compact path, CAS URI, and SHA-256 manifest summary of workspace-mounted staged resources
 * suitable for agent prompts without ever reading or concatenating file contents.
 */
export function formatWorkspaceResourcesManifest(
  resources: readonly PreflightWorkspaceResource[],
  stagedRootDir?: string | null,
  scrubber?: SecretScrubber,
): string {
  if (resources.length === 0) return 'workspaceResources: none';
  const normalizedRoot = typeof stagedRootDir === 'string' && stagedRootDir.trim().length > 0
    ? resolve(stagedRootDir)
    : null;
  const scrub = scrubber !== undefined ? (text: string) => scrubber.scrub(text) : (text: string) => text;
  const header = normalizedRoot !== null
    ? 'Staged read-only host workspace resources (inspect via `bash` using `readOnlyPath`, not the repo-relative `read` tool; extract temporary files under `$TMPDIR` or `$PWD`, not `/tmp` or read-only `./candidate`):\n'
    : '';
  const body = resources
    .map(res => {
      const readOnlyPointer = normalizedRoot !== null
        ? ` readOnlyPath=${scrub(join(normalizedRoot, ...res.relativePath.split('/')))}`
        : '';
      const uriVal = typeof res.uri === 'string' && res.uri.length > 0 ? res.uri : `cas://sha256/${res.sha256}`;
      return `- ${res.id} (${res.kind}): path=${scrub(res.relativePath)}${readOnlyPointer} uri=${uriVal} bytes=${res.byteLength} sha256=${res.sha256} exposeToChecks=${String(res.exposeToChecks)}`;
    })
    .join('\n');
  return `${header}${body}`;
}

/**
 * Execute a manifest-declared `spec.preflight` script on the host with fail-closed preconditions:
 * - Requires explicit `authorized: true` and `SecretScrubber` setup before touching files or spawning.
 * - Enforces dual-key execution authority via `validateExecutionAuthority` and `pinDigests` lockfile verification.
 * - Resolves `spec.preflight.script` strictly inside `repositoryRoot` (no symlinks) and records its SHA-256 digest.
 * - Strips all forbidden GitHub, Loopwright, CI/loader, manifest-declared, and provider credentials regardless of
 *   `allowHostEnv` or `spec.preflight.env`.
 * - Enforces `nlink === 1` on `LOOPWRIGHT_PREFLIGHT_OUT` and `LOOPWRIGHT_STAGING_DIR` resources, parses output
 *   strictly, and partitions `stagedResources` into UTF-8 `promptResources` (64 KiB / 256 KiB) versus CoW/streamed
 *   read-only disk `workspaceResources` (`stagedDir` and `checkStagedDir`, preserving `nlink === 1`).
 */
export async function runTaskpackPreflight(
  options: RunTaskpackPreflightOptions,
): Promise<RunTaskpackPreflightResult> {
  if (options.authorized !== true) {
    throw new TaskpackError(
      'WEBHOOK_ACTOR_UNAUTHORIZED',
      'spec.preflight refuses to execute without prior actor authorization (authorized: true)',
      '/spec/preflight',
    );
  }
  if (!(options.scrubber instanceof SecretScrubber)) {
    throw new TaskpackError(
      'TASKPACK_HOST_BINDING_INVALID',
      'spec.preflight requires an initialized SecretScrubber instance',
      '/spec/preflight',
    );
  }

  validateExecutionAuthority(options.manifest.spec.execution, options.hostPolicy);

  const preflightDecl = options.manifest.spec.preflight;
  if (preflightDecl === undefined) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'manifest does not declare spec.preflight', '/spec/preflight');
  }

  if (preflightDecl.timeoutSeconds !== undefined) {
    if (
      typeof preflightDecl.timeoutSeconds !== 'number'
      || !Number.isSafeInteger(preflightDecl.timeoutSeconds)
      || preflightDecl.timeoutSeconds < 1
      || preflightDecl.timeoutSeconds > PREFLIGHT_MAX_TIMEOUT_SECONDS
    ) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `spec.preflight.timeoutSeconds must be an integer within 1..${PREFLIGHT_MAX_TIMEOUT_SECONDS}`,
        '/spec/preflight/timeoutSeconds',
      );
    }
  }
  const declaredTimeoutSec = preflightDecl.timeoutSeconds ?? PREFLIGHT_DEFAULT_TIMEOUT_SECONDS;
  const timeoutMs = options.timeoutMs !== undefined
    ? options.timeoutMs
    : declaredTimeoutSec * 1000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > PREFLIGHT_MAX_TIMEOUT_SECONDS * 1000) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      `preflight timeoutMs must be within 1..${PREFLIGHT_MAX_TIMEOUT_SECONDS * 1000}`,
      '/spec/preflight/timeoutSeconds',
    );
  }

  const scriptRelPath = normalizeRelativePath(preflightDecl.script, '/spec/preflight/script');
  const repoRoot = await resolveSafeDirectory(options.repositoryRoot, 'repositoryRoot');

  if (options.manifest.spec.execution?.digests.pinDigests === true) {
    await assertDigestLockfileVerified(options.repositoryRoot, options.manifest);
  }

  const scriptLookup = await resolveNoSymlinkFileInRoot(
    repoRoot.resolved,
    repoRoot.real,
    scriptRelPath,
    '/spec/preflight/script',
  );
  if (!scriptLookup.exists) {
    throw new TaskpackError(
      'TASKPACK_MANIFEST_INVALID',
      `preflight script "${scriptRelPath}" does not exist inside repository root`,
      '/spec/preflight/script',
    );
  }
  const scriptStat = await lstat(scriptLookup.fullPath);
  if (scriptStat.isSymbolicLink()) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `preflight script "${scriptRelPath}" must not be a symbolic link`, '/spec/preflight/script');
  }
  if (!scriptStat.isFile()) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `preflight script "${scriptRelPath}" must be a regular file`, '/spec/preflight/script');
  }
  const scriptSha256 = await computeFileDigest(options.repositoryRoot, scriptRelPath);

  let baseTemp: string;
  if (options.tempRoot !== undefined) {
    const resolvedTemp = await resolveSafeDirectory(options.tempRoot, 'tempRoot', 'ACTION_INPUT_INVALID');
    baseTemp = resolvedTemp.real;
  } else {
    baseTemp = tmpdir();
  }

  let workDir: string;
  try {
    workDir = await mkdtemp(join(baseTemp, 'loopwright-preflight-'));
    await chmod(workDir, 0o700);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TaskpackError('ACTION_INPUT_INVALID', `failed to create preflight work directory: ${detail}`, '/spec/preflight');
  }

  let stagedDir: string | null = null;
  let checkStagedDir: string | null = null;
  let keepStagedDirs = false;

  try {
    const scratchHome = join(workDir, 'home');
    const scratchTmp = join(workDir, 'tmp');
    const stagingInputDir = join(workDir, 'staging-input');
    const outputJsonPath = join(workDir, 'preflight-out.json');
    await mkdir(scratchHome, { mode: 0o700 });
    await mkdir(scratchTmp, { mode: 0o700 });
    await mkdir(stagingInputDir, { mode: 0o700 });
    const stagingRoot = await resolveSafeDirectory(stagingInputDir, 'preflight staging directory');

    const manifestSecretEnvNames = new Set<string>(collectManifestSecretEnvNames(options.manifest));
    if (options.excludedEnvNames !== undefined) {
      for (const envName of options.excludedEnvNames) {
        if (typeof envName === 'string' && envName.length > 0) {
          manifestSecretEnvNames.add(envName);
        }
      }
    }
    const hostEnv = options.env ?? process.env;
    const strippedScrubber = new SecretScrubber();
    for (const [key, val] of Object.entries(hostEnv)) {
      if (typeof val === 'string' && val.length > 0 && isCredentialPreflightEnvName(key, manifestSecretEnvNames)) {
        strippedScrubber.register(val);
      }
    }
    for (const val of Object.values(options.brokeredEnv ?? {})) {
      if (typeof val === 'string' && val.length > 0) {
        strippedScrubber.register(val);
      }
    }
    const scrubText = (text: string): string => strippedScrubber.scrub(options.scrubber.scrub(text));

    const caps = options.manifest.spec.execution?.capabilities;
    const allowHostEnv = caps?.allowHostEnv === true;
    const allowHostPath = caps?.allowHostPath === true;

    const childEnv: Record<string, string> = {};
    if (allowHostEnv) {
      for (const [key, val] of Object.entries(hostEnv)) {
        if (typeof val !== 'string') continue;
        if (isForbiddenPreflightEnvName(key, manifestSecretEnvNames)) continue;
        childEnv[key] = val;
      }
      if (!allowHostPath) {
        childEnv['PATH'] = PREFLIGHT_SAFE_DEFAULT_PATH;
      } else if (typeof childEnv['PATH'] !== 'string') {
        childEnv['PATH'] = PREFLIGHT_SAFE_DEFAULT_PATH;
      }
      if (typeof childEnv['HOME'] !== 'string') childEnv['HOME'] = scratchHome;
      if (typeof childEnv['TMPDIR'] !== 'string') childEnv['TMPDIR'] = scratchTmp;
    } else {
      childEnv['PATH'] = allowHostPath && typeof hostEnv['PATH'] === 'string'
        ? hostEnv['PATH']
        : PREFLIGHT_SAFE_DEFAULT_PATH;
      childEnv['HOME'] = scratchHome;
      childEnv['TMPDIR'] = scratchTmp;
      childEnv['LANG'] = 'C.UTF-8';
      childEnv['LC_ALL'] = 'C.UTF-8';
      for (const envName of preflightDecl.env ?? []) {
        if (isForbiddenPreflightEnvName(envName, manifestSecretEnvNames)) {
          continue;
        }
        const val = hostEnv[envName];
        if (typeof val === 'string') {
          childEnv[envName] = val;
        }
      }
    }

    if (options.brokeredEnv !== undefined) {
      for (const [key, val] of Object.entries(options.brokeredEnv)) {
        if (RESERVED_PREFLIGHT_INJECTED_VARS.has(key.toUpperCase())) continue;
        childEnv[key] = val;
      }
    }

    childEnv['LOOPWRIGHT_PREFLIGHT_OUT'] = outputJsonPath;
    childEnv['LOOPWRIGHT_REPO_ROOT'] = repoRoot.real;
    childEnv['LOOPWRIGHT_STAGING_DIR'] = stagingRoot.real;

    const invocation = resolveScriptInvocation(scriptLookup.fullPath, scriptStat.mode);
    const startMs = Date.now();

    const execResult = await new Promise<{
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly timedOut: boolean;
      readonly aborted: boolean;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new TaskpackError('SANDBOX_EXECUTION_FAILED', 'preflight execution aborted before start', '/spec/preflight'));
        return;
      }
      const child = spawn(invocation.command, [...invocation.args], {
        cwd: repoRoot.real,
        env: childEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutBuf = new BoundedStreamBuffer(PREFLIGHT_MAX_STDIO_BYTES);
      const stderrBuf = new BoundedStreamBuffer(PREFLIGHT_MAX_STDIO_BYTES);
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      const killTree = (): void => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL');
            return;
          } catch {
            // Fall through to direct kill.
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Child already exited.
        }
      };

      const destroyStreams = (): void => {
        child.stdout.destroy();
        child.stderr.destroy();
      };

      const cleanupListeners = (): void => {
        clearTimeout(timer);
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        options.signal?.removeEventListener('abort', onAbort);
      };

      const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        killTree();
        cleanupListeners();
        resolvePromise({
          exitCode: code,
          signal: sig,
          timedOut,
          aborted,
          stdout: scrubText(stdoutBuf.toString()),
          stderr: scrubText(stderrBuf.toString()),
        });
      };

      const armDrainDestroy = (): void => {
        if (drainTimer !== undefined) return;
        drainTimer = setTimeout(() => {
          destroyStreams();
          finish(exitCode, exitSignal);
        }, STDIO_DRAIN_GRACE_MS);
        drainTimer.unref?.();
      };

      const onAbort = (): void => {
        aborted = true;
        killTree();
        armDrainDestroy();
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        armDrainDestroy();
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => stdoutBuf.append(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrBuf.append(chunk));

      child.on('error', err => {
        if (settled) return;
        settled = true;
        killTree();
        cleanupListeners();
        rejectPromise(new TaskpackError(
          'SANDBOX_EXECUTION_FAILED',
          `preflight script failed to spawn: ${scrubText(err.message)}`,
          '/spec/preflight',
        ));
      });

      child.on('exit', (code, sig) => {
        exitCode = code;
        exitSignal = sig;
        killTree();
        armDrainDestroy();
      });

      child.on('close', (code, sig) => finish(code, sig));
    });

    const durationMs = Math.max(0, Date.now() - startMs);

    if (execResult.aborted || options.signal?.aborted) {
      throw new TaskpackError('SANDBOX_EXECUTION_FAILED', 'preflight script execution aborted', '/spec/preflight');
    }

    if (execResult.timedOut) {
      const detail = execResult.stderr.trim() || execResult.stdout.trim();
      throw new TaskpackError(
        'SANDBOX_EXECUTION_FAILED',
        `preflight script timed out after ${timeoutMs}ms${detail.length > 0 ? `: ${detail}` : ''}`,
        '/spec/preflight',
      );
    }

    if (execResult.exitCode !== 0) {
      const detail = execResult.stderr.trim() || execResult.stdout.trim();
      throw new TaskpackError(
        'SANDBOX_EXECUTION_FAILED',
        `preflight script exited with status ${String(execResult.exitCode)}${execResult.signal ? ` (signal ${execResult.signal})` : ''}${detail.length > 0 ? `: ${detail}` : ''}`,
        '/spec/preflight',
      );
    }

    const outBytes = await openAndReadNoFollowBoundedFile(
      outputJsonPath,
      PREFLIGHT_MAX_OUTPUT_JSON_BYTES,
      '/preflight/output',
      { requireSingleLink: true },
    );
    if (outBytes.includes(0)) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight output JSON must not contain NUL bytes', '/preflight/output');
    }
    let outText: string;
    try {
      outText = new TextDecoder('utf-8', { fatal: true }).decode(outBytes);
    } catch {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'preflight output JSON is not valid UTF-8', '/preflight/output');
    }
    const parsedJson = parseJsonSubset(outText, {
      maxNodes: 8_192,
      maxDepth: PREFLIGHT_OUTPUT_MAX_DEPTH,
      maxCollection: 256,
      maxString: 32_768,
      diagPath: '/preflight',
    });
    const parsedOutput = parsePreflightOutputDocument(parsedJson, scrubText);

    const enrichedUpstreams = attachUpstreamContext(parsedOutput.upstreams, options.manifest.spec.upstreams);
    const repoBaselines = options.manifest.spec.upstreamGroups !== undefined && options.manifest.spec.upstreamGroups.length > 0
      ? await loadRepositoryBaselineVersions(options.manifest, options.repositoryRoot)
      : undefined;
    const hadAvailableBeforeGroups = enrichedUpstreams.some(record => record.status === 'available');
    const groupedUpstreams = applyUpstreamGroups(enrichedUpstreams, options.manifest.spec.upstreamGroups, repoBaselines);
    const hasAvailableAfterGroups = groupedUpstreams.some(record => record.status === 'available');

    let effectiveDisposition: PreflightDisposition = parsedOutput.disposition;
    let effectiveReason: string | null = parsedOutput.reason;
    if (effectiveDisposition === 'candidate' && hadAvailableBeforeGroups && !hasAvailableAfterGroups) {
      const reevaluated = evaluateUpstreamIntakeDisposition(groupedUpstreams);
      effectiveDisposition = reevaluated.disposition;
      effectiveReason = reevaluated.reason;
    }

    const overlayMaxBytes = options.manifest.spec.limits?.overlay?.maxBytes ?? 0;
    const maxWorkspaceFileBytes = Math.min(
      OVERLAY_LIMITS.maxMaxBytes,
      Math.max(PREFLIGHT_MAX_WORKSPACE_RESOURCE_BYTES, overlayMaxBytes),
    );
    const maxWorkspaceTotalBytes = Math.min(
      OVERLAY_LIMITS.maxMaxBytes,
      Math.max(PREFLIGHT_MAX_WORKSPACE_RESOURCES_TOTAL_BYTES, overlayMaxBytes),
    );

    const promptResources: PreflightPromptResource[] = [];
    const workspaceResources: PreflightWorkspaceResource[] = [];
    let promptTotalBytes = 0;
    let workspaceTotalBytes = 0;
    const seenWorkspaceRelPaths = new Set<string>();
    const disableReflink = options.disableReflink === true;

    for (const [idx, decl] of parsedOutput.stagedResources.entries()) {
      if (options.signal?.aborted) {
        throw new TaskpackError('SANDBOX_EXECUTION_FAILED', 'preflight script execution aborted during resource staging', '/spec/preflight');
      }
      const diagPath = `/preflight/stagedResources/${idx}`;
      const resolvedSrc = await resolveStagedResourceSource(decl.path, repoRoot, stagingRoot, diagPath);
      const requireSingleLink = true;

      if (decl.mount === 'prompt') {
        const bytes = await openAndReadNoFollowBoundedFile(
          resolvedSrc.fullPath,
          PREFLIGHT_MAX_PROMPT_RESOURCE_BYTES,
          diagPath,
          { requireSingleLink },
        );
        promptTotalBytes += bytes.byteLength;
        if (promptTotalBytes > PREFLIGHT_MAX_PROMPT_RESOURCES_TOTAL_BYTES) {
          throw new TaskpackError(
            'TASKPACK_MANIFEST_INVALID',
            `${diagPath}: aggregate prompt-mounted staged resources exceed ${PREFLIGHT_MAX_PROMPT_RESOURCES_TOTAL_BYTES} bytes`,
            diagPath,
          );
        }
        if (bytes.includes(0)) {
          throw new TaskpackError(
            'TASKPACK_MANIFEST_INVALID',
            `${diagPath}: prompt-mounted staged resource "${decl.id}" must not contain NUL bytes`,
            diagPath,
          );
        }
        let content: string;
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new TaskpackError(
            'TASKPACK_MANIFEST_INVALID',
            `${diagPath}: prompt-mounted staged resource "${decl.id}" is not valid UTF-8`,
            diagPath,
          );
        }
        options.scrubber.assertClean(content, diagPath);
        strippedScrubber.assertClean(content, diagPath);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        promptResources.push(Object.freeze({
          id: decl.id,
          kind: decl.kind,
          path: resolvedSrc.relativePath,
          content,
          bytes,
          sha256,
          byteLength: bytes.byteLength,
          exposeToChecks: decl.exposeToChecks,
        }));
      } else {
        const collision = hasWorkspacePathPrefixCollision(resolvedSrc.relativePath, seenWorkspaceRelPaths);
        if (collision !== null) {
          throw new TaskpackError(
            'TASKPACK_MANIFEST_INVALID',
            `${diagPath}: workspace staged resource path "${resolvedSrc.relativePath}" collides with "${collision}"`,
            diagPath,
          );
        }
        seenWorkspaceRelPaths.add(resolvedSrc.relativePath);

        if (stagedDir === null) {
          stagedDir = await mkdtemp(join(baseTemp, 'loopwright-staged-'));
          await chmod(stagedDir, 0o700);
        }

        const projected = await projectVerifiedWorkspaceSource({
          srcFullPath: resolvedSrc.fullPath,
          stagedRootDir: stagedDir,
          relativePath: resolvedSrc.relativePath,
          maxFileBytes: maxWorkspaceFileBytes,
          maxRemainingTotalBytes: maxWorkspaceTotalBytes - workspaceTotalBytes,
          requireSingleLink,
          disableReflink,
          scrubber: options.scrubber,
          strippedScrubber,
          diagPath,
        });
        workspaceTotalBytes += projected.byteLength;

        let checkDestPath: string | null = null;
        if (decl.exposeToChecks) {
          if (checkStagedDir === null) {
            checkStagedDir = await mkdtemp(join(baseTemp, 'loopwright-check-staged-'));
            await chmod(checkStagedDir, 0o700);
          }
          checkDestPath = await cloneVerifiedStagedFileForChecks({
            verifiedSrcPath: projected.destPath,
            checkStagedRootDir: checkStagedDir,
            relativePath: resolvedSrc.relativePath,
            expectedByteLength: projected.byteLength,
            expectedSha256: projected.sha256,
            disableReflink,
            diagPath,
          });
        }

        workspaceResources.push(Object.freeze({
          id: decl.id,
          kind: decl.kind,
          relativePath: resolvedSrc.relativePath,
          stagedPath: projected.destPath,
          checkStagedPath: checkDestPath,
          sha256: projected.sha256,
          byteLength: projected.byteLength,
          uri: `cas://sha256/${projected.sha256}`,
          exposeToChecks: decl.exposeToChecks,
        }));
      }
    }

    if (options.signal?.aborted) {
      throw new TaskpackError('SANDBOX_EXECUTION_FAILED', 'preflight script execution aborted before completion', '/spec/preflight');
    }

    if (stagedDir !== null) {
      await chmodTreeReadOnly(stagedDir);
    }
    if (checkStagedDir !== null) {
      await chmodTreeReadOnly(checkStagedDir);
    }
    keepStagedDirs = true;

    const finalStagedDir = stagedDir;
    const finalCheckStagedDir = checkStagedDir;
    const cleanup = async (): Promise<void> => {
      if (finalStagedDir !== null) {
        await makeWritableAndRemoveTree(finalStagedDir);
      }
      if (finalCheckStagedDir !== null) {
        await makeWritableAndRemoveTree(finalCheckStagedDir);
      }
    };

    return Object.freeze({
      script: scriptRelPath,
      scriptSha256,
      disposition: effectiveDisposition,
      reason: effectiveReason,
      upstreams: groupedUpstreams,
      promptResources: Object.freeze(promptResources),
      workspaceResources: Object.freeze(workspaceResources),
      stagedDir: finalStagedDir,
      checkStagedDir: finalCheckStagedDir,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      durationMs,
      cleanup,
    });
  } finally {
    await makeWritableAndRemoveTree(workDir).catch(() => undefined);
    if (!keepStagedDirs) {
      if (stagedDir !== null) {
        await makeWritableAndRemoveTree(stagedDir).catch(() => undefined);
      }
      if (checkStagedDir !== null) {
        await makeWritableAndRemoveTree(checkStagedDir).catch(() => undefined);
      }
    }
  }
}
