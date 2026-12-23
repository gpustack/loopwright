import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { matchesScopePattern } from '@loopwright/core';
import { computeFileDigest, readDigestLockfile, resolveDigestLockfilePath } from './digests.js';
import {
  collectManifestSecretEnvNames,
  isCredentialPreflightEnvName,
  PREFLIGHT_SAFE_DEFAULT_PATH,
} from './preflight.js';
import {
  effectiveProtectedPaths,
  normalizeRelativePath,
  parseJsonSubset,
  pathCoveredBy,
  pathCoveredByCaseInsensitive,
  WORKFLOW_FILE_PATH_PATTERN,
} from './schema.js';
import { SecretScrubber } from './scrubber.js';
import {
  MAX_SLICE_KEYS_PER_ENTRY,
  MAX_SLICE_OUTPUT_ENTRIES,
  REPOSITORY_FULL_NAME_PATTERN,
  SLICE_IDENTIFIER_PATTERN,
  SLICE_SCRIPT_DEFAULT_TIMEOUT_SECONDS,
  SLICE_SCRIPT_MAX_STDOUT_BYTES,
  SLICE_SCRIPT_MAX_TIMEOUT_SECONDS,
  TaskpackError,
  type ExecutionHostPolicy,
  type PolicyProfile,
  type TaskpackManifest,
  type TaskpackPathMapSliceOutputDeclaration,
  type TaskpackSliceRecord,
  type TaskpackV2Manifest,
} from './types.js';
import { COMMIT_SHA_PATTERN } from './upstreams.js';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_STDERR_BYTES = 16_384;
const STDIO_DRAIN_GRACE_MS = 50;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isContainedInRoot(candidate: string, realRoot: string): boolean {
  if (candidate === realRoot) return true;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Compute the deterministic 16-hex-character repair chain ID:
 * `sha256(repository + '\0' + rootMergeCommitSha + '\0' + workflowPath).slice(0, 16)`.
 */
export function computeRepairChainId(
  repository: string,
  rootMergeCommitSha: string,
  workflowPath: string,
): string {
  if (typeof repository !== 'string' || !REPOSITORY_FULL_NAME_PATTERN.test(repository)) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      `invalid repository "${String(repository)}" for repair chain id`,
      '/repairChain/repository',
    );
  }
  if (typeof rootMergeCommitSha !== 'string' || !COMMIT_SHA_PATTERN.test(rootMergeCommitSha)) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      `invalid rootMergeCommitSha "${String(rootMergeCommitSha)}" for repair chain id`,
      '/repairChain/rootMergeCommitSha',
    );
  }
  if (typeof workflowPath !== 'string' || !WORKFLOW_FILE_PATH_PATTERN.test(workflowPath)) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      `invalid workflowPath "${String(workflowPath)}" for repair chain id; expected .github/workflows/<file>.yml|yaml`,
      '/repairChain/workflowPath',
    );
  }
  normalizeRelativePath(workflowPath, '/repairChain/workflowPath');
  const normalizedSha = rootMergeCommitSha.toLowerCase();
  return createHash('sha256')
    .update(`${repository}\0${normalizedSha}\0${workflowPath}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Strictly validate a single slice record against `SLICE_IDENTIFIER_PATTERN` (`^[a-z0-9][a-z0-9._-]{0,63}$`)
 * for every key and value, rejecting shell metacharacters, newlines, control chars, and prototype keys.
 */
export function validateSliceRecord(raw: unknown, diagPath = '/spec/outputs/slices'): TaskpackSliceRecord {
  if (!isPlainRecord(raw)) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'slice entry must be a plain object', diagPath);
  }
  const keys = Object.keys(raw);
  if (keys.length < 1 || keys.length > MAX_SLICE_KEYS_PER_ENTRY) {
    throw new TaskpackError(
      'TASKPACK_MANIFEST_INVALID',
      `slice entry must contain 1..${MAX_SLICE_KEYS_PER_ENTRY} keys`,
      diagPath,
    );
  }
  const sortedKeys = [...keys].sort(compareCodePoint);
  const out: Record<string, string> = {};
  for (const key of sortedKeys) {
    const kPath = `${diagPath}/${key}`;
    if (FORBIDDEN_KEYS.has(key) || !SLICE_IDENTIFIER_PATTERN.test(key)) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `slice key "${key}" must match ${SLICE_IDENTIFIER_PATTERN.source}`,
        kPath,
      );
    }
    const val = raw[key];
    if (typeof val !== 'string' || !SLICE_IDENTIFIER_PATTERN.test(val)) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `slice value for "${key}" must match ${SLICE_IDENTIFIER_PATTERN.source}`,
        kPath,
      );
    }
    out[key] = val;
  }
  return Object.freeze(out);
}

/**
 * Validate and deterministically deduplicate an array of `<= 256` slice records.
 */
export function validateSliceRecords(
  raw: unknown,
  diagPath = '/spec/outputs/slices',
): readonly TaskpackSliceRecord[] {
  if (!Array.isArray(raw)) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'slices output must be an array of slice objects', diagPath);
  }
  if (raw.length > MAX_SLICE_OUTPUT_ENTRIES) {
    throw new TaskpackError(
      'TASKPACK_MANIFEST_INVALID',
      `slices output exceeds maximum of ${MAX_SLICE_OUTPUT_ENTRIES} entries`,
      diagPath,
    );
  }
  const seen = new Set<string>();
  const deduped: TaskpackSliceRecord[] = [];
  for (const [idx, item] of raw.entries()) {
    const validated = validateSliceRecord(item, `${diagPath}/${idx}`);
    const canonicalKey = JSON.stringify(validated);
    if (seen.has(canonicalKey)) continue;
    seen.add(canonicalKey);
    deduped.push(validated);
  }
  return Object.freeze(deduped);
}

function scopePatternMatchesFile(pattern: string, filePath: string): boolean {
  const res = matchesScopePattern(pattern, filePath);
  return res.ok && res.value === true;
}

/**
 * Pure deterministic evaluation of `spec.outputs.slices` (`kind: 'path-map'`) against changed file paths.
 */
export function evaluatePathMapSlices(
  declaration: TaskpackPathMapSliceOutputDeclaration,
  changedFiles: readonly string[],
): readonly TaskpackSliceRecord[] {
  const normalizedFiles = changedFiles.map((file, idx) => (
    normalizeRelativePath(file, `/changedFiles/${idx}`)
  ));
  if (normalizedFiles.length === 0) {
    return Object.freeze([]);
  }
  const matched: TaskpackSliceRecord[] = [];
  for (const rule of declaration.rules) {
    const hit = normalizedFiles.some(file => (
      rule.match.some(pattern => scopePatternMatchesFile(pattern, file))
    ));
    if (hit) {
      matched.push(rule.slice);
    }
  }
  return validateSliceRecords(matched, '/spec/outputs/slices');
}

function isProtectedScriptPath(
  scriptPath: string,
  protectedPaths: readonly string[],
  writablePaths: readonly string[],
): boolean {
  const coveredByProtected = protectedPaths.some(protectedPath => (
    pathCoveredBy(scriptPath, protectedPath)
    || pathCoveredByCaseInsensitive(scriptPath, protectedPath)
    || scopePatternMatchesFile(protectedPath, scriptPath)
  ));
  if (!coveredByProtected) return false;
  const coveredByWritable = writablePaths.some(writableEntry => (
    scopePatternMatchesFile(writableEntry, scriptPath)
    || (!writableEntry.includes('*') && !writableEntry.includes('?') && pathCoveredBy(scriptPath, writableEntry))
  ));
  return !coveredByWritable;
}

function resolveSliceScriptInvocation(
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

export interface EvaluateTaskpackSlicesOptions {
  readonly manifest: TaskpackManifest | TaskpackV2Manifest;
  readonly repositoryRoot: string;
  readonly changedFiles: readonly string[];
  readonly baseRevision?: string | undefined;
  readonly mergeCommitSha?: string | undefined;
  readonly repositoryFullName?: string | undefined;
  readonly controlRoot?: string | undefined;
  readonly policyProfile?: PolicyProfile | undefined;
  readonly hostPolicy?: ExecutionHostPolicy | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly scrubber?: SecretScrubber | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Require the extractor script to match a pinned file entry in `digests.lock.json` (default: `true`). */
  readonly requireDigestPin?: boolean | undefined;
}

export interface EvaluatedTaskpackSlices {
  readonly kind: 'none' | 'path-map' | 'script';
  readonly slices: readonly TaskpackSliceRecord[];
  readonly scriptPath?: string | undefined;
  readonly scriptSha256?: string | undefined;
}

/**
 * Evaluate `manifest.spec.outputs.slices` deterministically:
 * - `path-map`: pure ordered glob evaluation.
 * - `script`: verifies protected-path placement, symlink-free single-link file identity, and `digests.lock.json`
 *   SHA-256 review pinning, then executes on a POSIX host (win32 fails closed) in a stripped environment
 *   (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`) with `<= 64 KiB` stdout JSON and validates every
 *   emitted slice against `SLICE_IDENTIFIER_PATTERN` and `<= 256` deduplicated entries.
 *   Note: execution relies on stripped env + protected scope + `digests.lock.json` review pinning rather
 *   than OS-level seccomp/namespace sandboxing, and carries a pre-exec check-then-exec window.
 */
export async function evaluateTaskpackSlices(
  options: EvaluateTaskpackSlicesOptions,
): Promise<EvaluatedTaskpackSlices> {
  const decl = options.manifest.spec.outputs?.slices;
  if (decl === undefined) {
    return Object.freeze({
      kind: 'none' as const,
      slices: Object.freeze([]),
    });
  }

  if (decl.kind === 'path-map') {
    const slices = evaluatePathMapSlices(decl, options.changedFiles);
    return Object.freeze({
      kind: 'path-map' as const,
      slices,
    });
  }

  if (process.platform === 'win32') {
    throw new TaskpackError(
      'SANDBOX_BACKEND_UNAVAILABLE',
      'slice extractor script execution requires a POSIX host (win32 is unsupported)',
      '/spec/outputs/slices/script',
    );
  }

  const normalizedFiles = options.changedFiles.map((file, idx) => (
    normalizeRelativePath(file, `/changedFiles/${idx}`)
  ));
  const scriptPath = normalizeRelativePath(decl.script, '/spec/outputs/slices/script');
  const policyProfile: PolicyProfile = options.policyProfile ?? options.hostPolicy?.policyProfile ?? 'local';
  const controlRoot = normalizeRelativePath(options.controlRoot ?? options.manifest.controlRoot ?? '.loopwright', '/');
  const allowWorkflowWrites = policyProfile === 'github'
    && options.manifest.spec.execution?.capabilities.allowWorkflowWrites === true
    && options.hostPolicy?.allowWorkflowWrites === true;

  // Verify protection WITHOUT circularly auto-adding `sliceScript` itself.
  const baseProtected = effectiveProtectedPaths(options.manifest.spec.scope.protected, {
    policyProfile,
    controlRoot,
    manifestPath: options.manifest.manifestPath,
    digestsLockfile: options.manifest.spec.execution?.digests.lockfile,
    instructions: [
      ...(options.manifest.spec.instructions ?? []),
      ...(options.manifest.spec.roles ?? []).flatMap(r => r.instructions ?? []),
    ],
    skills: [
      ...(options.manifest.spec.skills ?? []),
      ...(options.manifest.spec.roles ?? []).flatMap(r => r.skills ?? []),
    ],
    allowWorkflowWrites,
  });
  if (!isProtectedScriptPath(scriptPath, baseProtected, options.manifest.spec.scope.writable)) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `slice extractor script "${scriptPath}" must reside inside a protected path outside writable scope`,
      '/spec/outputs/slices/script',
    );
  }

  const resolvedRoot = resolve(options.repositoryRoot);
  const rootStat = await lstat(resolvedRoot).catch(() => null);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'repository root must be an existing non-symlink directory', '/');
  }
  const realRoot = await realpath(resolvedRoot).catch(() => {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'repository root cannot be resolved', '/');
  });

  // Walk every segment refusing symlinks, hardlinks, and root escapes.
  let cursor = resolvedRoot;
  for (const segment of scriptPath.split('/')) {
    cursor = join(cursor, segment);
    const segStat = await lstat(cursor).catch(() => null);
    if (segStat === null) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `slice extractor script "${scriptPath}" does not exist`, '/spec/outputs/slices/script');
    }
    if (segStat.isSymbolicLink()) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `slice extractor script "${scriptPath}" must not traverse or target symbolic links`,
        '/spec/outputs/slices/script',
      );
    }
  }
  const scriptStat = await lstat(cursor);
  if (!scriptStat.isFile()) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `slice extractor script "${scriptPath}" must be a regular file`, '/spec/outputs/slices/script');
  }
  if (scriptStat.nlink !== 1) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `slice extractor script "${scriptPath}" must not be hardlinked (nlink=${scriptStat.nlink})`,
      '/spec/outputs/slices/script',
    );
  }
  const realScriptPath = await realpath(cursor).catch(() => {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `slice extractor script "${scriptPath}" cannot be resolved`, '/spec/outputs/slices/script');
  });
  if (!isContainedInRoot(realScriptPath, realRoot)) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      `slice extractor script "${scriptPath}" escapes repository root`,
      '/spec/outputs/slices/script',
    );
  }

  const scriptSha256 = await computeFileDigest(resolvedRoot, scriptPath);

  if (options.requireDigestPin !== false) {
    const lockfilePath = resolveDigestLockfilePath(options.manifest, controlRoot);
    let lockfile;
    try {
      lockfile = await readDigestLockfile(resolvedRoot, lockfilePath);
    } catch (error) {
      if (error instanceof TaskpackError && error.code === 'TASKPACK_SCOPE_VIOLATION') {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `slice extractor script "${scriptPath}" requires a verified digest pin in "${lockfilePath}": ${detail}`,
        '/spec/outputs/slices/script',
      );
    }
    if (lockfile.taskpack !== options.manifest.metadata.name) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `digest lockfile "${lockfilePath}" targets taskpack "${lockfile.taskpack}", expected "${options.manifest.metadata.name}"`,
        '/spec/outputs/slices/script',
      );
    }
    const pinnedEntry = lockfile.entries.find(e => e.kind === 'file' && e.path === scriptPath);
    if (pinnedEntry === undefined) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `slice extractor script "${scriptPath}" is not pinned in "${lockfilePath}"`,
        '/spec/outputs/slices/script',
      );
    }
    if (pinnedEntry.sha256 !== scriptSha256) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `slice extractor script "${scriptPath}" digest drifted from "${lockfilePath}" (expected ${pinnedEntry.sha256.slice(0, 12)}, actual ${scriptSha256.slice(0, 12)})`,
        '/spec/outputs/slices/script',
      );
    }
  }

  const hostEnv = options.env ?? process.env;
  const manifestSecretEnvNames = collectManifestSecretEnvNames(options.manifest);
  const localScrubber = new SecretScrubber();
  for (const [key, val] of Object.entries(hostEnv)) {
    if (typeof val === 'string' && val.length > 0 && isCredentialPreflightEnvName(key, manifestSecretEnvNames)) {
      localScrubber.register(val);
    }
  }
  const scrubText = (text: string): string => (
    options.scrubber !== undefined ? localScrubber.scrub(options.scrubber.scrub(text)) : localScrubber.scrub(text)
  );

  const declaredTimeoutSec = decl.timeoutSeconds ?? SLICE_SCRIPT_DEFAULT_TIMEOUT_SECONDS;
  const clampedTimeoutSec = Math.min(SLICE_SCRIPT_MAX_TIMEOUT_SECONDS, Math.max(1, declaredTimeoutSec));
  const timeoutMs = options.timeoutMs !== undefined
    ? Math.max(100, Math.min(SLICE_SCRIPT_MAX_TIMEOUT_SECONDS * 1_000, options.timeoutMs))
    : clampedTimeoutSec * 1_000;

  const workDir = await mkdtemp(join(tmpdir(), 'loopwright-slice-'));
  await chmod(workDir, 0o700);
  try {
    const scratchHome = join(workDir, 'home');
    const scratchTmp = join(workDir, 'tmp');
    await mkdir(scratchHome, { mode: 0o700 });
    await mkdir(scratchTmp, { mode: 0o700 });

    // Zero-token, strictly minimal child environment: NEVER inherits host secrets, tokens, or loader overrides.
    const childEnv: Record<string, string> = {
      PATH: PREFLIGHT_SAFE_DEFAULT_PATH,
      HOME: scratchHome,
      TMPDIR: scratchTmp,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TZ: 'UTC',
    };

    const stdinPayload = JSON.stringify({
      version: 1,
      changedFiles: normalizedFiles,
      ...(options.repositoryFullName !== undefined ? { repository: options.repositoryFullName } : {}),
      ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      ...(options.mergeCommitSha !== undefined ? { mergeCommitSha: options.mergeCommitSha } : {}),
    });

    const invocation = resolveSliceScriptInvocation(realScriptPath, scriptStat.mode);
    const execResult = await new Promise<{
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly timedOut: boolean;
      readonly aborted: boolean;
      readonly stdoutOverflow: boolean;
      readonly stdoutBytes: Buffer;
      readonly stderr: string;
    }>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new TaskpackError('SANDBOX_EXECUTION_FAILED', 'slice extractor aborted before start', '/spec/outputs/slices'));
        return;
      }
      const child = spawn(invocation.command, [...invocation.args], {
        cwd: realRoot,
        env: childEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutTotal = 0;
      let stdoutOverflow = false;
      const stderrChunks: Buffer[] = [];
      let stderrTotal = 0;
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
            // Fall back to direct kill.
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Child already exited.
        }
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
          stdoutOverflow,
          stdoutBytes: Buffer.concat(stdoutChunks, stdoutTotal),
          stderr: scrubText(Buffer.concat(stderrChunks, stderrTotal).toString('utf8')),
        });
      };

      const armDrainDestroy = (): void => {
        if (drainTimer !== undefined) return;
        drainTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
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

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutOverflow) return;
        if (stdoutTotal + chunk.byteLength > SLICE_SCRIPT_MAX_STDOUT_BYTES) {
          stdoutOverflow = true;
          killTree();
          armDrainDestroy();
          return;
        }
        stdoutChunks.push(chunk);
        stdoutTotal += chunk.byteLength;
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrTotal >= MAX_STDERR_BYTES) return;
        const remaining = MAX_STDERR_BYTES - stderrTotal;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrTotal += slice.byteLength;
      });

      child.stdin.on('error', () => {
        // Child may exit before consuming stdin.
      });
      child.stdin.end(stdinPayload, 'utf8');

      child.on('error', err => {
        if (settled) return;
        settled = true;
        killTree();
        cleanupListeners();
        rejectPromise(new TaskpackError(
          'SANDBOX_EXECUTION_FAILED',
          `slice extractor script failed to spawn: ${scrubText(err.message)}`,
          '/spec/outputs/slices',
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

    if (execResult.aborted) {
      throw new TaskpackError('SANDBOX_EXECUTION_FAILED', 'slice extractor script aborted', '/spec/outputs/slices');
    }
    if (execResult.stdoutOverflow) {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        `slice extractor stdout exceeded ${SLICE_SCRIPT_MAX_STDOUT_BYTES} bytes`,
        '/spec/outputs/slices',
      );
    }
    if (execResult.timedOut) {
      const detail = execResult.stderr.trim();
      throw new TaskpackError(
        'SANDBOX_EXECUTION_FAILED',
        `slice extractor script timed out after ${timeoutMs}ms${detail.length > 0 ? `: ${detail}` : ''}`,
        '/spec/outputs/slices',
      );
    }
    if (execResult.exitCode !== 0) {
      const detail = execResult.stderr.trim();
      throw new TaskpackError(
        'SANDBOX_EXECUTION_FAILED',
        `slice extractor script exited with status ${String(execResult.exitCode)}${execResult.signal ? ` (signal ${execResult.signal})` : ''}${detail.length > 0 ? `: ${detail}` : ''}`,
        '/spec/outputs/slices',
      );
    }

    if (execResult.stdoutBytes.includes(0)) {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'slice extractor stdout must not contain NUL bytes', '/spec/outputs/slices');
    }
    let stdoutText: string;
    try {
      stdoutText = new TextDecoder('utf-8', { fatal: true }).decode(execResult.stdoutBytes);
    } catch {
      throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'slice extractor stdout is not valid UTF-8', '/spec/outputs/slices');
    }

    const parsed = parseJsonSubset(stdoutText.trim(), {
      maxNodes: 8_192,
      maxDepth: 4,
      maxCollection: MAX_SLICE_OUTPUT_ENTRIES + 1,
      maxString: 256,
      diagPath: '/spec/outputs/slices',
    });

    let rawSlices: unknown;
    if (Array.isArray(parsed)) {
      rawSlices = parsed;
    } else if (isPlainRecord(parsed)) {
      const keys = Object.keys(parsed);
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key) || key !== 'slices') {
          throw new TaskpackError(
            'TASKPACK_MANIFEST_INVALID',
            `unknown slice extractor output field "${key}"`,
            '/spec/outputs/slices',
          );
        }
      }
      rawSlices = parsed['slices'];
    } else {
      throw new TaskpackError(
        'TASKPACK_MANIFEST_INVALID',
        'slice extractor stdout must be a JSON array or { "slices": [...] } object',
        '/spec/outputs/slices',
      );
    }

    const slices = validateSliceRecords(rawSlices, '/spec/outputs/slices');
    return Object.freeze({
      kind: 'script' as const,
      slices,
      scriptPath,
      scriptSha256,
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
