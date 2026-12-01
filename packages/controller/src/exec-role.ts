import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { EXEC_LIMITS, LIMITS, SecretScrubber } from '@loopwright/core';
import { ControllerFailure, refuse, type ControllerDiagnostic } from './errors.js';
import { inside } from './files.js';
import { parseDocumentBytes } from './parser.js';
import { id, integer, list, record } from './schema.js';
import type { CredentialBinding, ExecProfileCommand } from './types.js';

/** The two vault operations the exec runner needs. The controller's `process.env` is never read or passed. */
export interface SecretResolver {
  /** Expanded template value of the `consumer: exec` binding `ref`; refuses when `ref` names no such binding. */
  readonly resolveExecCredential: (ref: string) => string;
  /** Vault assertion over every captured byte: refuses with `CONFIG_CREDENTIAL_INVALID` when any vault secret appears. */
  readonly assertClean: (value: Uint8Array | string | object) => void;
}

/** One agent step handed to the exec runner: the validated profile `exec` block, the role's tools, and the bound credentials. */
export interface ExecRoleSpec {
  readonly exec: ExecProfileCommand;
  /** Advisory for the child (`LOOPWRIGHT_ALLOWED_TOOLS`); the controller re-validates the overlay. */
  readonly tools: readonly string[];
  /** The `credentialRefs` of `exec`, resolved to their registry bindings. */
  readonly credentials: readonly CredentialBinding[];
}

export interface ExecRoleContext {
  readonly runId: string;
  readonly stepId: string;
  readonly roleId: string;
  readonly attemptId: string;
  /** `scope.writable` globs, exported colon-separated as `LOOPWRIGHT_SCOPE_WRITABLE`. */
  readonly scopeWritable: readonly string[];
  /** Absolute paths of the attempt's read-only context files, exported colon-separated as `LOOPWRIGHT_CONTEXT_FILES`. */
  readonly contextFiles: readonly string[];
  /** The attempt scratch directory: `HOME`, `TMPDIR`, and the parent of `usageOut`. */
  readonly scratchDir: string;
  /** Absolute path of the prompt file: argv[len-2]. */
  readonly promptFile: string;
  /** Absolute path of the attempt candidate directory: `cwd` and argv[len-1]. */
  readonly candidateDir: string;
  /** Absolute path of the usage file (`LOOPWRIGHT_USAGE_OUT`); must lie inside `scratchDir`. */
  readonly usageOut: string;
  readonly secrets: SecretResolver;
  /** Abort kills the process group and refuses `CANCELLED`. */
  readonly signal: AbortSignal;
  /** Called with the child's process group right after the spawn, so the controller records it before execution proceeds; when it throws, the group is killed and the error rethrown. */
  readonly onSpawned?: ((pgid: number) => Promise<void>) | undefined;
}

/** One request from the usage file; T7 wraps it as `RequestUsage` with `provenance: 'reported'`. */
export interface ExecUsageRequest {
  readonly requestId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicrousd: number;
}

export interface ExecRoleOutcome {
  readonly status: 'completed' | 'blocked' | 'failed';
  /** `null` for `completed`; for `blocked` the last non-empty stderr line (or `exec_blocked`); otherwise `exec_exit_<code>`, `exec_signal_<signal>`, or `exec_timeout`. */
  readonly reason: string | null;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  /** The child's process group id (`detached: true`: equals the child pid). */
  readonly pgid: number;
  /** Scrubbed, then asserted clean against the vault. */
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** Empty when the child was killed: a half-written usage file is not read. */
  readonly usage: readonly ExecUsageRequest[];
}

const ALLOWLIST = Object.freeze({ PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb' } as const);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_ENTRIES_MAX = 32;
/** Above the largest legitimate file (1024 requests × ≈150 bytes) and far below `DOCUMENT_BYTES`. */
const USAGE_FILE_MAX_BYTES = 262_144;
/** `reason()` in submission.ts bounds the synthesized submission's reason. */
const REASON_MAX_CHARS = 4_096;
const GROUP_EXIT_WAIT_MS = 2_000;
const GROUP_POLL_MS = 15;

function refusing<T>(code: ControllerDiagnostic['code'], path: string, work: () => T): T {
  try { return work(); } catch (error) { if (error instanceof ControllerFailure) refuse(code, path, 'execution'); throw error; }
}
function bounded(value: unknown, min: number, max: number, path: string): number {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || (value as number) < min || (value as number) > max) refuse('CONFIG_SCHEMA', path, 'execution');
  return value as number;
}
function absolutePath(value: string, path: string): string {
  if (!isAbsolute(value) || /[\0\r\n]/.test(value)) refuse('CONFIG_SCHEMA', path, 'execution');
  return value;
}

/** The allowlisted environment: fixed entries, the scratch directory, the configured `env`, one variable per bound credential name, then the contract. */
function environment(spec: ExecRoleSpec, context: ExecRoleContext, scrubber: SecretScrubber): Record<string, string> {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  const claimed = new Set<string>();
  for (const [name, value] of Object.entries(ALLOWLIST)) { claimed.add(name); env[name] = value; }
  claimed.add('HOME'); claimed.add('TMPDIR'); env['HOME'] = context.scratchDir; env['TMPDIR'] = context.scratchDir;
  // User-supplied names never shadow an allowlisted entry, a contract entry, or each other.
  const claim = (name: string, path: string): void => {
    if (!ENV_NAME.test(name) || name.length > 64 || claimed.has(name) || name.startsWith('LOOPWRIGHT_')) refuse('CONFIG_SCHEMA', path, 'execution');
    claimed.add(name);
  };
  const configured = spec.exec.env ?? {};
  if (Object.keys(configured).length > ENV_ENTRIES_MAX) refuse('CONFIG_SCHEMA', '/exec/env', 'execution');
  for (const [name, value] of Object.entries(configured)) { claim(name, '/exec/env'); env[name] = value; }
  // Every binding and name is validated before the first secret is resolved: a refused spec never touches the vault.
  for (const binding of spec.credentials) {
    if (binding.consumer !== 'exec') refuse('CONFIG_REFERENCE', '/exec/credentialRefs', 'execution');
    for (const name of binding.environmentNames) claim(name, '/exec/credentialRefs');
  }
  for (const binding of spec.credentials) {
    const value = context.secrets.resolveExecCredential(binding.id);
    scrubber.register(value);
    for (const name of binding.environmentNames) env[name] = value;
  }
  env['LOOPWRIGHT_RUN_ID'] = context.runId; env['LOOPWRIGHT_STEP_ID'] = context.stepId; env['LOOPWRIGHT_ROLE_ID'] = context.roleId; env['LOOPWRIGHT_ATTEMPT_ID'] = context.attemptId;
  env['LOOPWRIGHT_SCOPE_WRITABLE'] = context.scopeWritable.join(':');
  env['LOOPWRIGHT_ALLOWED_TOOLS'] = spec.tools.join(',');
  env['LOOPWRIGHT_CONTEXT_FILES'] = context.contextFiles.join(':');
  env['LOOPWRIGHT_USAGE_OUT'] = context.usageOut;
  // A NUL in any value would be rejected by the spawn or silently end the variable for the child.
  for (const value of Object.values(env)) if (/\0/.test(value)) refuse('CONFIG_SCHEMA', '', 'execution');
  return env;
}

/** Bounded capture of one stream: bytes past the limit are dropped and only flagged. */
function capture(maxBytes: number): { push: (chunk: Buffer) => void; text: () => string; readonly truncated: boolean } {
  const chunks: Buffer[] = []; let bytes = 0, truncated = false;
  return {
    push: chunk => {
      if (chunk.byteLength === 0) return;
      if (bytes >= maxBytes) { truncated = true; return; }
      const keep = Math.min(chunk.byteLength, maxBytes - bytes);
      if (keep < chunk.byteLength) truncated = true;
      chunks.push(chunk.subarray(0, keep)); bytes += keep;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    get truncated() { return truncated; },
  };
}

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
function killGroup(pgid: number): void {
  try { process.kill(-pgid, 'SIGKILL'); } catch { /* already gone */ }
}
/** `ESRCH` on the group is the only proof of exit; the poll is bounded so a survivor fails closed. */
async function confirmGroupGone(pgid: number): Promise<void> {
  const deadline = performance.now() + GROUP_EXIT_WAIT_MS;
  while (groupAlive(pgid)) {
    if (performance.now() >= deadline) refuse('CLEANUP_FAILED', '', 'execution');
    killGroup(pgid);
    await new Promise<void>(resolve => { setTimeout(resolve, GROUP_POLL_MS); });
  }
}

/** The submission `reason()` printable rule: C0, DEL, and C1 controls become spaces. */
function printable(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index++) { const code = value.charCodeAt(index); result += code <= 31 || (code >= 127 && code <= 159) ? ' ' : value.charAt(index); }
  return result;
}

/** The last non-empty stderr line as a submission reason: printable and bounded, like `reason()` in submission.ts requires. */
function blockedReason(stderr: string): string {
  const lines = stderr.split('\n').map(line => printable(line).trim()).filter(line => line.length > 0);
  return lines.at(-1)?.slice(0, REASON_MAX_CHARS) ?? 'exec_blocked';
}

function parseUsage(bytes: Buffer): readonly ExecUsageRequest[] {
  const value = record(parseDocumentBytes(bytes, 'json'), ['requests'], '/usageOut');
  const requests = list(value['requests'], '/usageOut/requests', LIMITS.requests).map((item, index) => {
    const path = `/usageOut/requests/${index}`;
    const entry = record(item, ['requestId', 'inputTokens', 'outputTokens', 'costMicrousd'], path);
    return {
      requestId: id(entry['requestId'], path),
      inputTokens: integer(entry['inputTokens'], 0, Number.MAX_SAFE_INTEGER, path),
      outputTokens: integer(entry['outputTokens'], 0, Number.MAX_SAFE_INTEGER, path),
      costMicrousd: integer(entry['costMicrousd'], 0, Number.MAX_SAFE_INTEGER, path),
    };
  });
  // The ledger refuses duplicate request ids; the record is refused here rather than at booking time.
  if (new Set(requests.map(request => request.requestId)).size !== requests.length) refuse('CONFIG_SCHEMA', '/usageOut', 'execution');
  return requests;
}

/** Reads `$LOOPWRIGHT_USAGE_OUT` after the child exited on its own; a missing file is no records, anything malformed is refused. */
async function readUsage(path: string, secrets: SecretResolver): Promise<readonly ExecUsageRequest[]> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try { stats = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (!stats.isFile() || stats.nlink !== 1) refuse('ARTIFACT_INVALID', '/usageOut', 'execution');
  if (stats.size > USAGE_FILE_MAX_BYTES) refuse('OUTPUT_LIMIT', '/usageOut', 'execution');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(Math.min(stats.size, USAGE_FILE_MAX_BYTES) + 1); let size = 0;
    while (size < bytes.length) { const { bytesRead } = await file.read(bytes, size, bytes.length - size, size); if (!bytesRead) break; size += bytesRead; }
    const content = bytes.subarray(0, size);
    if (size > USAGE_FILE_MAX_BYTES) refuse('OUTPUT_LIMIT', '/usageOut', 'execution');
    // A record that reaches the ledger verbatim is refused on a secret, not scrubbed.
    secrets.assertClean(content);
    return refusing('SUBMISSION_INVALID', '/usageOut', () => parseUsage(content));
  } finally { await file.close(); }
}

export async function runExecRole(spec: ExecRoleSpec, context: ExecRoleContext): Promise<ExecRoleOutcome> {
  if (context.signal.aborted) refuse('CANCELLED', '', 'execution');
  const promptFile = absolutePath(context.promptFile, '/promptFile'), candidateDir = absolutePath(context.candidateDir, '/candidateDir');
  const scratchDir = absolutePath(context.scratchDir, '/scratchDir'), usageOut = absolutePath(context.usageOut, '/usageOut');
  if (!inside(usageOut, scratchDir)) refuse('CONFIG_SCHEMA', '/usageOut', 'execution');
  for (const file of context.contextFiles) absolutePath(file, '/contextFiles');
  const [program, ...prefix] = spec.exec.command;
  if (program === undefined || !isAbsolute(program) || /[\0\r\n]/.test(program) || program.endsWith('/')) refuse('CONFIG_SCHEMA', '/exec/command/0', 'execution');
  const argv = [...prefix, ...(spec.exec.args ?? []), promptFile, candidateDir];
  for (const entry of argv) if (/\0/.test(entry)) refuse('CONFIG_SCHEMA', '/exec/command', 'execution');
  const timeoutMs = bounded(spec.exec.timeoutMs, 1, Number.MAX_SAFE_INTEGER, '/exec/timeoutMs');
  const captureBytes = spec.exec.captureBytes === undefined ? EXEC_LIMITS.captureBytesDefault : bounded(spec.exec.captureBytes, EXEC_LIMITS.captureBytesMin, EXEC_LIMITS.captureBytesMax, '/exec/captureBytes');
  const scrubber = new SecretScrubber();
  const env = environment(spec, context, scrubber);
  if (context.signal.aborted) refuse('CANCELLED', '', 'execution');

  // `detached: true` puts the child at the head of its own process group; stdin is `/dev/null`, so the child reads EOF.
  const child = spawn(program, argv, { cwd: candidateDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const stdout = capture(captureBytes), stderr = capture(captureBytes);
  child.stdout!.on('data', (part: Buffer) => stdout.push(part)); child.stderr!.on('data', (part: Buffer) => stderr.push(part));
  child.stdout!.on('error', () => undefined); child.stderr!.on('error', () => undefined);
  const pgid = child.pid ?? 0;
  let timedOut = false, killed = false, grace: ReturnType<typeof setTimeout> | undefined;
  // Idempotent: the group is signalled once, then the pipes are dropped if a `setsid` escapee still holds them past the grace.
  const stop = (): void => {
    if (killed) return;
    killed = true;
    if (pgid <= 0) return;
    killGroup(pgid);
    grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, GROUP_EXIT_WAIT_MS);
  };
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', reject);
  });
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  context.signal.addEventListener('abort', stop, { once: true });
  if (context.signal.aborted) stop();
  try {
    if (pgid > 0 && context.onSpawned) await context.onSpawned(pgid);
    const exit = await exited;
    if (killed && pgid > 0) await confirmGroupGone(pgid);
    if (context.signal.aborted) refuse('CANCELLED', '', 'execution');
    const clean = (captured: string): string => { const scrubbed = scrubber.scrub(captured); context.secrets.assertClean(scrubbed); return scrubbed; };
    // shortcut: truncation may cut a secret longer than `captureBytes`; scrubber and assertion see only the captured bytes, as `artifacts.put` would.
    const out = clean(stdout.text()), err = clean(stderr.text());
    const usage = timedOut ? [] : await readUsage(usageOut, context.secrets);
    const status = exit.code === 0 ? 'completed' : exit.code === 3 ? 'blocked' : 'failed';
    const reason = timedOut ? 'exec_timeout'
      : status === 'completed' ? null
      : status === 'blocked' ? blockedReason(err)
      : exit.code === null ? `exec_signal_${exit.signal}` : `exec_exit_${exit.code}`;
    return { status, reason, exitCode: exit.code, exitSignal: exit.signal, timedOut, pgid, stdout: out, stderr: err, stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated, usage };
  } catch (error) {
    stop(); await exited.catch(() => undefined);
    if (pgid > 0) await confirmGroupGone(pgid);
    if (error instanceof ControllerFailure || pgid > 0) throw error;
    refuse('CONFIG_REFERENCE', '/exec/command/0', 'execution');
  } finally {
    clearTimeout(timer); clearTimeout(grace);
    context.signal.removeEventListener('abort', stop);
  }
}
