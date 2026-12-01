import { spawn, type ChildProcess } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { EXEC_LIMITS, LIMITS, LOCAL_CHECK_LIMITS, SecretScrubber, type RequestUsage } from '@loopwright/core';
import type { OperationReceipt, OperationRecord } from '@loopwright/state';
import { ControllerFailure, refuse, type ControllerDiagnostic } from './errors.js';
import { inside, readBoundedFile } from './files.js';
import { parseDocumentBytes, parsePrivateJson } from './parser.js';
import { confirmProcessGroupGone, drainStream, killProcessGroup } from './process-group.js';
import { canonical, hash, id, integer, isRecord, list, record } from './schema.js';
import type { ArtifactReader } from './storage.js';
import type { CredentialBinding, ExecProfileCommand } from './types.js';

export const EXEC_ROLE_PRODUCER_ID = 'loopwright.exec-role.v1';
export const EXEC_ROLE_METHOD = 'exec_command';
export const EXEC_OUTCOME_MAX_BYTES = 8_388_608;

const ATTEMPT_ID_RE = /^attempt\.[0-9a-f]{40}$/;
const IDENTIFIER_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

export interface ExecUsageEntry {
  readonly operationId: string;
  readonly attemptId: string;
  readonly nodeId: string;
  readonly state: OperationRecord['state'];
  readonly outcome: OperationReceipt['outcome'] | null;
  readonly usageReported: boolean;
  readonly requests: readonly RequestUsage[];
}

export interface CollectedExecUsage {
  readonly entries: readonly ExecUsageEntry[];
  readonly requests: readonly RequestUsage[];
}

export function isExecOperation(op: OperationRecord): boolean {
  return op.intent.effect === 'local_write' && op.intent.targetIdentity.startsWith('exec:');
}

/** Deterministic valid `identifier` namespaced per attempt so repeated requestIds across rework/multi-step attempts never collide. */
export function execUsageRequestId(attemptId: string, requestId: string): string {
  if (ATTEMPT_ID_RE.test(attemptId) && IDENTIFIER_RE.test(requestId)) {
    const candidate = `${attemptId}.${requestId}`;
    if (candidate.length <= LIMITS.identifier && IDENTIFIER_RE.test(candidate)) {
      return candidate;
    }
  }
  return 'exec.r.' + hash('loopwright.dev/controller/exec-usage-id/v1\0' + canonical({ attemptId, requestId })).hex.slice(0, 40);
}

/** Deterministic valid `identifier` representing unreported or unknown usage for one `exec` attempt. */
export function execUnknownUsageRequestId(operationId: string, attemptId: string): string {
  return 'exec.unknown.' + hash('loopwright.dev/controller/exec-usage-unknown/v1\0' + canonical({ operationId, attemptId })).hex.slice(0, 32);
}

function unknownExecRequest(operationId: string, attemptId: string): RequestUsage {
  return {
    requestId: execUnknownUsageRequestId(operationId, attemptId),
    inputTokens: { provenance: 'unknown' },
    outputTokens: { provenance: 'unknown' },
    costMicrousd: { provenance: 'unknown' },
  };
}

function parseExecOutcomeUsage(
  raw: unknown,
  operationId: string,
  attemptId: string,
): { readonly usageReported: boolean; readonly requests: readonly RequestUsage[] } {
  if (!isRecord(raw)) refuse('ARTIFACT_INVALID', '', 'verification');
  if (
    !Object.hasOwn(raw, 'version') || raw['version'] !== 1
    || !Object.hasOwn(raw, 'operationId') || raw['operationId'] !== operationId
    || !Object.hasOwn(raw, 'attemptId') || raw['attemptId'] !== attemptId
    || !Object.hasOwn(raw, 'usageReported') || typeof raw['usageReported'] !== 'boolean'
    || !Object.hasOwn(raw, 'usage')
  ) {
    refuse('ARTIFACT_INVALID', '', 'verification');
  }
  if (!raw['usageReported']) {
    return { usageReported: false, requests: [unknownExecRequest(operationId, attemptId)] };
  }
  const rawItems = list(raw['usage'], '', LIMITS.requests);
  const seen = new Set<string>();
  const requests: RequestUsage[] = [];
  for (let index = 0; index < rawItems.length; index++) {
    const item = rawItems[index];
    const entry = record(item, ['requestId', 'inputTokens', 'outputTokens', 'costMicrousd']);
    const rawRequestId = id(entry['requestId']);
    if (seen.has(rawRequestId)) refuse('ARTIFACT_INVALID', '', 'verification');
    seen.add(rawRequestId);
    requests.push({
      requestId: execUsageRequestId(attemptId, rawRequestId),
      inputTokens: { provenance: 'reported', value: integer(entry['inputTokens'], 0, Number.MAX_SAFE_INTEGER, `/usage/${index}/inputTokens`) },
      outputTokens: { provenance: 'reported', value: integer(entry['outputTokens'], 0, Number.MAX_SAFE_INTEGER, `/usage/${index}/outputTokens`) },
      costMicrousd: { provenance: 'reported', value: integer(entry['costMicrousd'], 0, Number.MAX_SAFE_INTEGER, `/usage/${index}/costMicrousd`) },
    });
  }
  return { usageReported: true, requests };
}

/** Collects `exec` usage records from operation receipts and `exec-outcome` artifacts without writing into frozen `LocalRunStore.requests`. */
export async function collectExecUsage(
  operations: readonly OperationRecord[],
  artifacts: ArtifactReader | undefined,
): Promise<CollectedExecUsage> {
  const sorted = [...operations].sort((a, b) => a.sequence - b.sequence);
  const entries: ExecUsageEntry[] = [];
  const allRequests: RequestUsage[] = [];
  const maxBuffered = LIMITS.requests + 1;

  for (const op of sorted) {
    if (!isExecOperation(op)) continue;
    const receipt = op.reconciliation ?? op.initialReceipt;
    if (op.state === 'confirmed' && receipt?.outcome === 'not_executed') continue;
    if (op.dispatch === null && (op.state === 'intent' || op.state === 'abandoned') && receipt === null) continue;

    let parsed: { readonly usageReported: boolean; readonly requests: readonly RequestUsage[] } | null = null;
    if (
      op.state === 'confirmed'
      && receipt !== null
      && receipt.evidence.producerId === EXEC_ROLE_PRODUCER_ID
      && receipt.evidence.method === EXEC_ROLE_METHOD
      && artifacts !== undefined
    ) {
      try {
        const bytes = await artifacts.read(receipt.evidence.artifact, EXEC_OUTCOME_MAX_BYTES);
        const doc = parsePrivateJson(bytes, EXEC_OUTCOME_MAX_BYTES, LIMITS.requests);
        parsed = parseExecOutcomeUsage(doc, op.intent.operationId, op.intent.attemptId);
      } catch {
        parsed = null;
      }
    }
    const resolved = parsed ?? {
      usageReported: false,
      requests: [unknownExecRequest(op.intent.operationId, op.intent.attemptId)],
    };
    entries.push({
      operationId: op.intent.operationId,
      attemptId: op.intent.attemptId,
      nodeId: op.intent.nodeId,
      state: op.state,
      outcome: receipt?.outcome ?? null,
      usageReported: resolved.usageReported,
      requests: resolved.requests,
    });
    for (const req of resolved.requests) {
      if (allRequests.length < maxBuffered) allRequests.push(req);
    }
  }

  return { entries, requests: allRequests };
}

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

/** One request from the usage file, wrapped by the controller as `RequestUsage` with `provenance: 'reported'`. */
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
  /** `true` iff the child exited without timing out and wrote a valid usage file (even `{ "requests": [] }`). */
  readonly usageReported: boolean;
}

const ALLOWLIST = Object.freeze({ PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb' } as const);
export const EXEC_RESERVED_ENV_NAMES: readonly string[] = Object.freeze(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_ENTRIES_MAX = 32;
/** Above the largest legitimate file (1024 requests × ≈150 bytes) and far below `DOCUMENT_BYTES`. */
const USAGE_FILE_MAX_BYTES = 262_144;
/** `reason()` in submission.ts bounds the synthesized submission's reason. */
const REASON_MAX_CHARS = 4_096;

function refusing<T>(code: ControllerDiagnostic['code'], path: string, work: () => T): T {
  try { return work(); } catch (error) { if (error instanceof ControllerFailure) refuse(code, path, 'execution'); throw error; }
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
  if (context.scopeWritable.some(entry => entry.includes(':'))) refuse('CONFIG_SCHEMA', '/scopeWritable', 'execution');
  if (context.contextFiles.some(entry => entry.includes(':'))) refuse('CONFIG_SCHEMA', '/contextFiles', 'execution');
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
  const value = record(parseDocumentBytes(bytes, 'json', LIMITS.requests), ['requests'], '/usageOut');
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
async function readUsage(path: string, secrets: SecretResolver): Promise<{ readonly usage: readonly ExecUsageRequest[]; readonly usageReported: boolean }> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { usage: [], usageReported: false };
    refuse('ARTIFACT_INVALID', '/usageOut', 'execution');
  }
  let content: Buffer;
  try {
    content = await readBoundedFile(path, USAGE_FILE_MAX_BYTES, false);
  } catch (error) {
    if (!(error instanceof ControllerFailure)) throw error;
    refuse(error.diagnostic.code === 'CONFIG_LIMIT' ? 'OUTPUT_LIMIT' : 'ARTIFACT_INVALID', '/usageOut', 'execution');
  }
  // A record that reaches the ledger verbatim is refused on a secret, not scrubbed.
  secrets.assertClean(content);
  const usage = refusing('SUBMISSION_INVALID', '/usageOut', () => parseUsage(content));
  return { usage, usageReported: true };
}

export async function runExecRole(spec: ExecRoleSpec, context: ExecRoleContext): Promise<ExecRoleOutcome> {
  if (context.signal.aborted) refuse('CANCELLED', '', 'execution');
  const promptFile = absolutePath(context.promptFile, '/promptFile'), candidateDir = absolutePath(context.candidateDir, '/candidateDir');
  const scratchDir = absolutePath(context.scratchDir, '/scratchDir'), usageOut = absolutePath(context.usageOut, '/usageOut');
  if (resolve(scratchDir) !== scratchDir) refuse('CONFIG_SCHEMA', '/scratchDir', 'execution');
  if (resolve(usageOut) !== usageOut || usageOut === scratchDir || !inside(usageOut, scratchDir)) refuse('CONFIG_SCHEMA', '/usageOut', 'execution');
  for (const file of context.contextFiles) absolutePath(file, '/contextFiles');
  const [program, ...prefix] = spec.exec.command;
  if (program === undefined || !isAbsolute(program) || /[\0\r\n]/.test(program) || program.endsWith('/')) refuse('CONFIG_SCHEMA', '/exec/command/0', 'execution');
  const argv = [...prefix, ...(spec.exec.args ?? []), promptFile, candidateDir];
  for (const entry of argv) if (/\0/.test(entry)) refuse('CONFIG_SCHEMA', '/exec/command', 'execution');
  const timeoutMs = refusing('CONFIG_SCHEMA', '/exec/timeoutMs', () => integer(spec.exec.timeoutMs, 1, LOCAL_CHECK_LIMITS.timeoutMsMax, '/exec/timeoutMs'));
  const captureBytes = spec.exec.captureBytes === undefined
    ? EXEC_LIMITS.captureBytesDefault
    : refusing('CONFIG_SCHEMA', '/exec/captureBytes', () => integer(spec.exec.captureBytes, EXEC_LIMITS.captureBytesMin, EXEC_LIMITS.captureBytesMax, '/exec/captureBytes'));
  const scrubber = new SecretScrubber();
  const env = environment(spec, context, scrubber);
  if (context.signal.aborted) refuse('CANCELLED', '', 'execution');

  let child: ChildProcess | null = null;
  let pgid = 0, timedOut = false, killed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> | null = null;
  const stdout = capture(captureBytes), stderr = capture(captureBytes);
  const stop = (): void => {
    if (killed) return;
    killed = true;
    if (pgid > 0) killProcessGroup(pgid);
  };
  context.signal.addEventListener('abort', stop, { once: true });
  try {
    // `detached: true` puts the child at the head of its own process group; stdin is `/dev/null`, so the child reads EOF.
    child = spawn(program, argv, { cwd: candidateDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    child.stdout?.on('error', () => undefined); child.stderr?.on('error', () => undefined);
    child.stdout?.on('data', (part: Buffer) => stdout.push(part)); child.stderr?.on('data', (part: Buffer) => stderr.push(part));
    pgid = child.pid ?? 0;
    exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
      child!.once('exit', (code, signal) => resolveExit({ code, signal }));
      child!.once('error', rejectExit);
    });
    if (pgid <= 0) {
      await exited;
      refuse('CONFIG_REFERENCE', '/exec/command/0', 'execution');
    }
    timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    timer.unref();
    if (context.signal.aborted) stop();
    if (context.onSpawned) await context.onSpawned(pgid);
    const exit = await exited;
    clearTimeout(timer);
    context.signal.removeEventListener('abort', stop);
    await confirmProcessGroupGone(pgid, 'execution');
    await Promise.all([drainStream(child.stdout), drainStream(child.stderr)]);
    if (context.signal.aborted) refuse('CANCELLED', '', 'execution');
    const clean = (captured: string, truncated: boolean): string => {
      const scrubbed = truncated ? scrubber.scrubTruncated(captured) : scrubber.scrub(captured);
      context.secrets.assertClean(scrubbed);
      return scrubbed;
    };
    const out = clean(stdout.text(), stdout.truncated), err = clean(stderr.text(), stderr.truncated);
    const { usage, usageReported } = timedOut ? { usage: [] as readonly ExecUsageRequest[], usageReported: false } : await readUsage(usageOut, context.secrets);
    const status = timedOut ? 'failed' : exit.code === 0 ? 'completed' : exit.code === 3 ? 'blocked' : 'failed';
    const reason = timedOut ? 'exec_timeout'
      : status === 'completed' ? null
      : status === 'blocked' ? blockedReason(err)
      : exit.code === null ? `exec_signal_${exit.signal}` : `exec_exit_${exit.code}`;
    return { status, reason, exitCode: exit.code, exitSignal: exit.signal, timedOut, pgid, stdout: out, stderr: err, stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated, usage, usageReported };
  } catch (error) {
    stop();
    if (exited) await exited.catch(() => undefined);
    if (pgid > 0 && !(error instanceof ControllerFailure && error.diagnostic.code === 'CLEANUP_FAILED')) {
      await confirmProcessGroupGone(pgid, 'execution');
    }
    if (error instanceof ControllerFailure || pgid > 0) throw error;
    return refuse('CONFIG_REFERENCE', '/exec/command/0', 'execution');
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener('abort', stop);
    child?.stdout?.destroy();
    child?.stderr?.destroy();
  }
}
