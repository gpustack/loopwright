import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import {
  LOCAL_CHECK_ENV_FIXED, LOCAL_CHECK_ENV_NAMES, LOCAL_CHECK_LIMITS, LOCAL_CHECK_PATH_BASE, bindSubject, digestArtifact,
  isLocalCheckEnvName, parseLocalCheckOut, validateDocument,
  type ArtifactRef, type Digest, type Evidence, type LocalCheckOutput, type LocalCheckSpec, type Subject, type TaskLock,
} from '@loopwright/core';
import type { Authority, DispatchPermit, LocalRunStore, OperationReceipt, OperationRecord, RunView } from '@loopwright/state';
import { materializeAttemptWorkspace } from './candidate-workspace.js';
import type { Cycle } from './controller.js';
import { approvedState } from './config.js';
import { ControllerFailure, refuse, type ControllerDiagnostic } from './errors.js';
import { readBoundedFile } from './files.js';
import { parsePrivateJson } from './parser.js';
import { confirmProcessGroupGone, drainStream, killProcessGroup } from './process-group.js';
import { verifierOperationId } from './progress.js';
import { effectiveRunHostPolicy, hostProtectionFromPolicy } from './retained.js';
import { canonical, checkedRef, freeze, hash, id, integer, isRecord, list, record, same, text } from './schema.js';
import { materializeBaseline, matchesScopePattern } from './source.js';
import { ArtifactStore, stateValue } from './storage.js';
import type { CompiledPlan, VerifierSlot } from './types.js';
import type { ByteInventory, VerifiedCheck } from './verification.js';

/**
 * Managed Controller `command.v1` executor and authority path, modeled on `Gate.run`: intent, dispatch permit, binding
 * marker, execution, proof marker, receipt, `VerifiedCheck`. The controller's own environment is the sandbox (`direct`);
 * this module records what ran, bounds time and output, and never reads or passes `process.env` or a credential.
 */
export const LOCAL_CHECK_PRODUCER_ID = 'loopwright.local-check.v1';
export const LOCAL_CHECK_METHOD = 'direct_script';
/** Output artifact cap: a 64 KiB check-out plus a 16 KiB stderr tail that JSON escaping may grow sixfold. */
export const LOCAL_CHECK_OUTPUT_BYTES = 262_144;
export const LOCAL_CHECK_STDERR_BYTES = 16_384;
const MARKER_BYTES = 1_048_576;
const FILE_BYTES = 67_108_864;
const SHEBANG = Buffer.from('#!');
const PARAMETER_KEYS = ['checkId', 'script', 'args', 'env', 'toolchainPaths', 'timeoutMs'] as const;
const HANDLERS_PATH = '/registry/spec/handlers';

export interface PreparedLocalCheck { readonly version: 1; readonly slotId: string; readonly generation: number; readonly operationId: string; readonly producerNonce: string; readonly requestDigest: Digest }
/** What admission recorded in the compiled slot for the script's directory; `planDigest` covers it. */
export interface LocalCheckRecorded { readonly scriptDirectoryDigest: Digest }
export interface LocalCheckScriptEntry { readonly path: string; readonly mode: '100644' | '100755'; readonly byteLength: number; readonly sha256: string }
interface Preparation { readonly slot: VerifierSlot; readonly spec: LocalCheckSpec; readonly recorded: LocalCheckRecorded; readonly subject: Subject; readonly candidateDigest: Digest; readonly candidateBytes: number }
const preparations = new WeakMap<PreparedLocalCheck, Preparation>();

/** The receipt artifact: the store's `OperationReceipt` plus the script and digest fields every `command.v1` receipt carries. */
export interface LocalCheckReceipt extends OperationReceipt {
  readonly script: string;
  /** `null` only when the operation settled without a binding marker, that is, when the script never provably ran. */
  readonly scriptDigest: Digest | null;
  readonly scriptDirectoryDigest: Digest;
  readonly registryDigest: Digest;
}
interface OutputError { readonly code: string; readonly path: string }
interface Observation {
  readonly transport: 'completed' | 'timeout' | 'interrupted';
  readonly exitCode: number | null; readonly exitSignal: string | null; readonly timedOut: boolean; readonly elapsedMs: number;
  readonly output: LocalCheckOutput | null; readonly outputError: OutputError | null;
  readonly stderrTail: string; readonly stderrTruncated: boolean;
}
interface DispatchReceipt { readonly generation: number; readonly dispatchId: string; readonly revision: number; readonly clockEpoch: string }
interface Binding {
  readonly version: 1; readonly planDigest: Digest; readonly operationId: string; readonly producerNonce: string; readonly requestDigest: Digest; readonly intentDigest: Digest;
  readonly subject: Subject; readonly generation: number; readonly checkId: string; readonly script: string; readonly scriptDigest: Digest;
  readonly scriptDirectoryDigest: Digest; readonly registryDigest: Digest;
  /** `null` when the child could not be spawned; no group exists then. */
  readonly pgid: number | null;
  readonly workspaceDir: string;
  readonly dispatchReceipt: DispatchReceipt;
}
type Disposition = { readonly status: VerifiedCheck['status']; readonly reason: string | null; readonly method: typeof LOCAL_CHECK_METHOD };
interface Workspace { readonly attemptDir: string; readonly candidateDir: string; readonly stagedDir: string; readonly baselineDir: string; readonly scratchDir: string; readonly checkOut: string }
interface Execution {
  readonly intentDigest: Digest; readonly permit: DispatchPermit; readonly binding: Binding; readonly observation: Observation; readonly scriptDigest: Digest;
}
export interface LocalCheckObservation {
  readonly evidence: Evidence; readonly subject: Subject; readonly outputBytes: Uint8Array; readonly receipt: OperationReceipt; readonly receiptRecord: LocalCheckReceipt;
  readonly planDigest: Digest; readonly requestDigest: Digest; readonly pgid: number | null;
  readonly header: { readonly handlerDigest: Digest; readonly handler: 'command.v1'; readonly candidate: { readonly ref: { readonly digest: Digest; readonly byteLength: number } } };
}
const observations = new WeakMap<VerifiedCheck, LocalCheckObservation>();
/** Original private producer proof only; nothing else may speak for a `command.v1` check. */
export function authenticatedLocalCheck(value: VerifiedCheck): LocalCheckObservation {
  const trusted = observations.get(value); if (!trusted) refuse('EVIDENCE_UNAVAILABLE', '', 'verification'); return trusted;
}

/** Where attempt workspaces live; the live cycle is required to execute a check and is absent on recovery, which only settles. */
export interface LocalCheckWorkspace { readonly runRoot: string; readonly cycle: Cycle | null }

/** True iff some recursive pattern in `scope.protected` covers every possible path inside `script`'s parent directory. */
export function isScriptDirectoryProtected(protectedPatterns: readonly string[], script: string): boolean {
  const dir = dirname(script);
  const dirSegments = dir === '.' ? [] : dir.split('/');
  return protectedPatterns.some(pattern => {
    if (pattern === '**') return true;
    if (!pattern.endsWith('/**')) return false;
    const prefixSegments = pattern.slice(0, -3).split('/');
    for (let index = 0; index < prefixSegments.length; index++) {
      const seg = prefixSegments[index]!;
      if (index < dirSegments.length) {
        if (!matchesScopePattern(seg, dirSegments[index]!)) return false;
      } else if (!/^\*+$/.test(seg)) {
        return false;
      }
    }
    return true;
  });
}

/** Pure digest over a script directory's entries; baseline admission and run-time re-verification call the same function. */
export function localCheckScriptDirectoryDigest(entries: readonly LocalCheckScriptEntry[]): Digest {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(entry => ({ path: entry.path, mode: entry.mode, byteLength: entry.byteLength, sha256: entry.sha256 }));
  return hash('loopwright.dev/controller/local-check-script-directory/v1\0' + canonical(sorted));
}

async function readRegularFileNoFollow(absPath: string, maxBytes: number): Promise<{ readonly bytes: Buffer; readonly mode: '100644' | '100755' }> {
  const before = await lstat(absPath);
  if (before.isSymbolicLink() || !before.isFile()) refuse('ARTIFACT_INVALID', '', 'verification');
  if (before.size > maxBytes) refuse('OUTPUT_LIMIT', '', 'verification');
  let file: Awaited<ReturnType<typeof open>>;
  try { file = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { refuse('ARTIFACT_INVALID', '', 'verification'); }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) refuse('ARTIFACT_INVALID', '', 'verification');
    if (info.size > maxBytes) refuse('OUTPUT_LIMIT', '', 'verification');
    const buf = Buffer.allocUnsafe(info.size + 1);
    let size = 0;
    while (size < buf.byteLength) {
      const { bytesRead } = await file.read(buf, size, buf.byteLength - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== info.size) refuse('ARTIFACT_INVALID', '', 'verification');
    return { bytes: buf.subarray(0, size), mode: (info.mode & 0o111) !== 0 ? '100755' : '100644' };
  } finally {
    await file.close();
  }
}

/** Reads the script directory (the whole tree under the script's parent) from a materialized baseline. */
export async function readLocalCheckScriptDirectory(baselineDir: string, script: string): Promise<readonly LocalCheckScriptEntry[]> {
  const dir = dirname(script) === '.' ? '' : dirname(script), entries: LocalCheckScriptEntry[] = [];
  let root = baselineDir;
  if (dir) {
    for (const seg of dir.split('/')) {
      root = join(root, seg);
      const stat = await lstat(root).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
        throw error;
      });
      if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('ARTIFACT_INVALID', '', 'verification');
    }
  }
  const visit = async (abs: string, rel: string): Promise<void> => {
    for (const item of (await readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const absPath = join(abs, item.name), relPath = rel ? rel + '/' + item.name : item.name, info = await lstat(absPath);
      if (info.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'verification');
      if (info.isDirectory()) { await visit(absPath, relPath); continue; }
      if (!info.isFile()) refuse('ARTIFACT_INVALID', '', 'verification');
      const { bytes, mode } = await readRegularFileNoFollow(absPath, FILE_BYTES);
      entries.push({ path: relPath, mode, byteLength: bytes.byteLength, sha256: hash(bytes).hex });
    }
  };
  await visit(root, dir);
  return entries;
}

function checkedSpec(parameters: Record<string, unknown>, slot: VerifierSlot, scope: CompiledPlan['scope']): LocalCheckSpec {
  const values = record(parameters, [...PARAMETER_KEYS], HANDLERS_PATH);
  if (id(values.checkId, HANDLERS_PATH) !== slot.checkId) refuse('ARTIFACT_INVALID', '', 'verification');
  const script = text(values.script, HANDLERS_PATH, 1024);
  if (!digestArtifact(script, new Uint8Array()).ok || !scope.protected.some(pattern => matchesScopePattern(pattern, script))) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
  const args = list(values.args, HANDLERS_PATH, 64).map(item => { const arg = text(item, HANDLERS_PATH); if (arg.includes('\0')) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification'); return arg; });
  if (!isRecord(values.env)) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, raw] of Object.entries(values.env)) {
    if (!isLocalCheckEnvName(name) || LOCAL_CHECK_ENV_NAMES.includes(name) || typeof raw !== 'string' || raw.length > 16_384 || raw.includes('\0')) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
    env[name] = raw;
  }
  if (Object.keys(env).length > 32) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
  const toolchainPaths = list(values.toolchainPaths, HANDLERS_PATH, 32).map(item => {
    const path = text(item, HANDLERS_PATH, 1024); if (!digestArtifact(path, new Uint8Array()).ok) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification'); return path;
  });
  const timeoutMs = integer(values.timeoutMs, LOCAL_CHECK_LIMITS.timeoutMsMin, LOCAL_CHECK_LIMITS.timeoutMsMax, HANDLERS_PATH);
  return freeze({ script, args, env: freeze(env), toolchainPaths, timeoutMs });
}

/** Pure preparation: no intent, permit, timer, process, or filesystem operation. */
export function prepareLocalCheck(plan: CompiledPlan, lock: TaskLock, slotId: string, candidate: ByteInventory, generation: number, producerNonce: string, recorded: LocalCheckRecorded): PreparedLocalCheck {
  if (!same(plan.task, lock.spec.contract) || !/^[a-f0-9]{32}$/.test(producerNonce)) refuse('ARTIFACT_INVALID', '', 'verification'); integer(generation, 0, plan.capacity.V - 1);
  const slot = plan.verifierSlots.find(item => item.id === slotId);
  if (!slot || slot.handler.implementation !== 'command.v1' || slot.handler.kind !== 'check') refuse('CAPABILITY_UNSUPPORTED', '', 'verification');
  const overlayOpts = lock.spec.contract.spec.budgets.overlay ? { overlay: lock.spec.contract.spec.budgets.overlay } : undefined;
  const subject = bindSubject(lock, candidate.manifest, overlayOpts); if (!subject.ok) refuse('ARTIFACT_INVALID', '', 'verification');
  const spec = checkedSpec(slot.handler.parameters, slot, plan.scope), scriptDirectoryDigest = recorded.scriptDirectoryDigest;
  if (scriptDirectoryDigest.algorithm !== 'sha256' || !/^[0-9a-f]{64}$/.test(scriptDirectoryDigest.hex)) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
  const requestDigest = hash('loopwright.dev/controller/local-check-request/v1\0' + canonical({ planDigest: plan.planDigest, slotId, generation, checkId: slot.checkId, script: spec.script, scriptDirectoryDigest, registryDigest: plan.registryDigest, subject: subject.value, producerNonce }));
  const value: PreparedLocalCheck = freeze({ version: 1, slotId, generation, operationId: verifierOperationId(lock.spec.runId, slotId, generation), producerNonce, requestDigest });
  preparations.set(value, { slot, spec, recorded: { scriptDirectoryDigest }, subject: subject.value, candidateDigest: hash(canonical(candidate.manifest)), candidateBytes: Buffer.byteLength(canonical(candidate.manifest)) }); return value;
}

interface RollingTail {
  readonly push: (part: Buffer) => void;
  readonly text: () => string;
  readonly truncated: boolean;
}
function createRollingTail(maxBytes: number): RollingTail {
  let buf: Buffer | null = null, start = 0, len = 0, truncated = false;
  return {
    push: (part: Buffer): void => {
      if (part.byteLength === 0) return;
      buf ??= Buffer.allocUnsafe(maxBytes);
      if (part.byteLength >= maxBytes) {
        if (len > 0 || part.byteLength > maxBytes) truncated = true;
        part.copy(buf, 0, part.byteLength - maxBytes, part.byteLength);
        start = 0;
        len = maxBytes;
        return;
      }
      if (len + part.byteLength > maxBytes) {
        truncated = true;
        const drop = len + part.byteLength - maxBytes;
        start = (start + drop) % maxBytes;
        len -= drop;
      }
      const writePos = (start + len) % maxBytes;
      const first = Math.min(part.byteLength, maxBytes - writePos);
      part.copy(buf, writePos, 0, first);
      if (first < part.byteLength) part.copy(buf, 0, first, part.byteLength);
      len += part.byteLength;
    },
    text: (): string => {
      if (!buf || len === 0) return '';
      if (start + len <= maxBytes) return buf.subarray(start, start + len).toString('utf8');
      const out = Buffer.allocUnsafe(len), first = maxBytes - start;
      buf.copy(out, 0, start, maxBytes);
      buf.copy(out, first, 0, len - first);
      return out.toString('utf8');
    },
    get truncated(): boolean { return truncated; },
  };
}

/** Directories of a read-only tree refuse `rm`; restore owner write on every directory, never following links. A tree that vanishes mid-walk was discarded by someone else. */
async function removeTree(root: string, phase: ControllerDiagnostic['phase']): Promise<void> {
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
  try {
    const openUp = async (abs: string): Promise<void> => {
      const info = await lstat(abs).catch(error => { if (missing(error)) return null; throw error; }); if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
      await chmod(abs, 0o700).catch(error => { if (!missing(error)) throw error; });
      for (const name of await readdir(abs).catch(error => { if (missing(error)) return []; throw error; })) await openUp(join(abs, name));
    };
    await openUp(root);
    await rm(root, { recursive: true, force: true });
  } catch { refuse('CLEANUP_FAILED', '', phase); }
}
async function makeReadOnlyTree(root: string): Promise<void> {
  const visit = async (abs: string): Promise<void> => {
    const info = await lstat(abs);
    if (info.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'verification');
    if (info.isDirectory()) { await chmod(abs, 0o500); for (const name of await readdir(abs)) await visit(join(abs, name)); return; }
    await chmod(abs, (info.mode & 0o111) !== 0 ? 0o500 : 0o400);
  };
  await visit(root);
}

/** Local command check: the Verifier intent/permit/receipt discipline with a child process group instead of a Worker. */
export class LocalCheck {
  constructor(readonly store: LocalRunStore, readonly authority: Authority, readonly artifacts: ArtifactStore, readonly plan: CompiledPlan, readonly lock: TaskLock,
    readonly currentSubject: () => Subject, readonly workspace: LocalCheckWorkspace) {}

  #stopCode(): 'DEADLINE' | 'CANCELLED' {
    return this.workspace.cycle?.deadline.reason === 'DEADLINE' ? 'DEADLINE' : 'CANCELLED';
  }
  #identity(): RunView {
    const view = stateValue(this.store.inspect());
    if (view.storeId !== this.authority.storeId || view.runId !== this.lock.spec.runId || !same(view.lockHash, this.lock.spec.lockHash)
      || this.artifacts.owner.runId !== view.runId || !same(this.artifacts.owner.planDigest, this.plan.planDigest)) refuse('AUTHORITY_REFUSED', '', 'verification'); return view;
  }
  #permit(permit: DispatchPermit, expected: Subject, target: string): void {
    stateValue(this.store.renew(this.authority)); const view = stateValue(this.store.inspect()), operation = stateValue(this.store.getOperation(permit.operationId));
    if (!same(this.currentSubject(), expected) || permit.generation !== this.authority.generation || permit.clockEpoch !== view.clock.basis.clockEpoch
      || view.storeId !== permit.storeId || view.runId !== permit.runId || !same(view.lockHash, permit.lockHash)
      || BigInt(view.clock.sampledNow.monotonicMs) >= BigInt(permit.notAfterMonotonicMs) || BigInt(view.clock.sampledNow.monotonicMs) >= BigInt(view.clock.basis.taskDeadlineMonotonicMs)
      || operation.state !== 'dispatch_uncertain' || operation.dispatch?.dispatchId !== permit.dispatchId || operation.intent.targetIdentity !== target) refuse('AUTHORITY_REFUSED', '', 'verification');
  }
  async #marker(operationId: string, nonce: string, kind: 'binding' | 'proof', value: unknown): Promise<void> {
    await this.artifacts.owner.assertCurrent(); const name = 'local-check-producer-' + hash(operationId + '\0' + nonce).hex + '.' + kind + '.json', path = join(this.artifacts.directory, name), bytes = Buffer.from(canonical(value));
    if (bytes.byteLength > MARKER_BYTES) refuse('OUTPUT_LIMIT', '', 'verification'); this.artifacts.vault.assertClean(bytes);
    let file: Awaited<ReturnType<typeof open>>;
    try { file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !Buffer.from(await readBoundedFile(path, MARKER_BYTES, true)).equals(bytes)) refuse('RECOVERY_REQUIRED', '', 'verification'); return; }
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  }
  #attemptId(job: PreparedLocalCheck): string { return 'check.' + hash(job.operationId + '\0' + job.producerNonce).hex.slice(0, 40); }
  #attemptDir(job: PreparedLocalCheck): string { return join(this.workspace.runRoot, 'workspaces', this.lock.spec.runId, this.#attemptId(job)); }
  #target(job: PreparedLocalCheck, subject: Subject): string { return 'command:' + job.slotId + ':' + job.generation + ':' + subject.candidateDigest.hex; }
  #suffix(job: PreparedLocalCheck): string { return hash(job.operationId + '\0' + job.producerNonce).hex.slice(0, 40); }

  /** Candidate through the shared workspace helper (writable, every trusted resource staged), a read-only baseline, and a scratch directory. */
  async #materialize(cycle: Cycle, job: PreparedLocalCheck, signal: AbortSignal): Promise<Workspace> {
    const { context } = cycle, attemptDir = this.#attemptDir(job), source = context.source;
    if (signal.aborted) refuse(this.#stopCode(), '', 'verification');
    try {
      const { candidateDir } = await materializeAttemptWorkspace(cycle, this.workspace.runRoot, this.#attemptId(job), null, 'none',
        hostProtectionFromPolicy(effectiveRunHostPolicy(context.descriptor)), approvedState(context.loaded).resources, [], 'verification');
      const stagedDir = join(attemptDir, 'context'), baselineDir = join(attemptDir, 'baseline'), scratchDir = join(attemptDir, 'scratch');
      await mkdir(scratchDir, { mode: 0o700 });
      if (signal.aborted) refuse(this.#stopCode(), '', 'verification');
      if (source.version === 2) {
        try { await materializeBaseline(source, baselineDir, this.artifacts.owner, signal); }
        catch (error) {
          if (error instanceof ControllerFailure && error.diagnostic.code === 'CANCELLED' && this.#stopCode() === 'DEADLINE') refuse('DEADLINE', '', 'verification');
          throw error;
        }
      } else {
        await mkdir(baselineDir, { mode: 0o700 });
        for (const item of source.artifacts) {
          const target = join(baselineDir, item.name), perm = (item.mode ?? '100644') === '100755' ? 0o500 : 0o400;
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          const file = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, perm);
          try { await file.writeFile(item.bytes); await file.chmod(perm); await file.sync(); } finally { await file.close(); }
        }
      }
      // shortcut: a version 2 source materializes the baseline twice per check (candidate copy and BASE_DIR); revisit if large trees make it slow.
      await makeReadOnlyTree(baselineDir);
      return { attemptDir, candidateDir, stagedDir, baselineDir, scratchDir, checkOut: join(scratchDir, 'check-out.json') };
    } catch (error) {
      await removeTree(attemptDir, 'verification');
      throw error;
    }
  }

  /** Everything the baseline must satisfy, checked on the tree the child will see, before any intent is recorded. */
  async #verifyBaseline(data: Preparation, baselineDir: string): Promise<{ readonly scriptAbs: string; readonly scriptDigest: Digest }> {
    const spec = data.spec, scriptAbs = join(baselineDir, spec.script);
    const dir = dirname(spec.script) === '.' ? '' : dirname(spec.script);
    if (dir) {
      let cur = baselineDir;
      for (const seg of dir.split('/')) {
        cur = join(cur, seg);
        const st = await lstat(cur).catch(() => null);
        if (!st) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
        if (st.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'verification');
        if (!st.isDirectory()) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
      }
    }
    const info = await lstat(scriptAbs).catch(() => null);
    if (!info) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    if (info.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'verification');
    if (!info.isFile() || (info.mode & 0o111) === 0) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    if (info.size > FILE_BYTES) refuse('OUTPUT_LIMIT', '', 'verification');
    // A script without a shebang cannot be exec'd by the spawner (ENOEXEC), so it is refused like a missing executable.
    let scriptHandle: Awaited<ReturnType<typeof open>>;
    try { scriptHandle = await open(scriptAbs, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch { refuse('ARTIFACT_INVALID', '', 'verification'); }
    try {
      const fstat = await scriptHandle.stat();
      if (!fstat.isFile() || fstat.dev !== info.dev || fstat.ino !== info.ino || fstat.size !== info.size) refuse('ARTIFACT_INVALID', '', 'verification');
      const head = Buffer.allocUnsafe(2);
      const { bytesRead } = await scriptHandle.read(head, 0, 2, 0);
      if (bytesRead < 2 || !head.equals(SHEBANG)) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    } finally {
      await scriptHandle.close();
    }
    const entries = await readLocalCheckScriptDirectory(baselineDir, spec.script);
    const scriptEntry = entries.find(entry => entry.path === spec.script);
    if (!scriptEntry || scriptEntry.mode !== '100755') refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    if (!same(localCheckScriptDirectoryDigest(entries), data.recorded.scriptDirectoryDigest)) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    if (!isScriptDirectoryProtected(this.plan.scope.protected, spec.script)) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
    for (const entry of entries) if (!this.plan.scope.protected.some(pattern => matchesScopePattern(pattern, entry.path))) refuse('CONFIG_SCHEMA', HANDLERS_PATH, 'verification');
    for (const path of spec.toolchainPaths) {
      let cur = baselineDir;
      for (const seg of path.split('/')) {
        cur = join(cur, seg);
        const stat = await lstat(cur).catch(() => null);
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
      }
    }
    return { scriptAbs, scriptDigest: { algorithm: 'sha256', hex: scriptEntry.sha256 } };
  }

  /** Allowlisted environment only: the controller never reads or passes its own `process.env`. */
  #environment(data: Preparation, workspace: Workspace): Record<string, string> {
    const spec = data.spec, slot = data.slot;
    const step = this.plan.orderedDAG.find(node => node.kind === 'check' && node.handler.id === slot.handler.id);
    return {
      PATH: [...spec.toolchainPaths.map(path => join(workspace.baselineDir, path)), LOCAL_CHECK_PATH_BASE].join(':'),
      HOME: workspace.scratchDir, TMPDIR: workspace.scratchDir, ...LOCAL_CHECK_ENV_FIXED,
      LOOPWRIGHT_CANDIDATE_DIR: workspace.candidateDir, LOOPWRIGHT_BASE_DIR: workspace.baselineDir, LOOPWRIGHT_STAGED_DIR: workspace.stagedDir, LOOPWRIGHT_CHECK_OUT: workspace.checkOut,
      LOOPWRIGHT_RUN_ID: this.lock.spec.runId, LOOPWRIGHT_STEP_ID: step?.id ?? slot.id, LOOPWRIGHT_CHECK_ID: slot.checkId,
      ...spec.env,
    };
  }

  async #runChild(
    child: ChildProcess,
    pgid: number,
    exited: Promise<{ readonly code: number | null; readonly signal: string | null }>,
    stderr: RollingTail,
    timeoutMs: number,
    signal: AbortSignal,
    onGroupCleaned: () => void,
  ): Promise<{ readonly exitCode: number | null; readonly exitSignal: string | null; readonly timedOut: boolean; readonly elapsedMs: number; readonly stderrTail: string; readonly stderrTruncated: boolean }> {
    const stop = () => killProcessGroup(pgid), started = performance.now();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs); timer.unref();
    signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop();
    try {
      // The script's own exit decides the verdict; whatever it left behind in the group is killed before the capture.
      const exit = await exited;
      clearTimeout(timer);
      await confirmProcessGroupGone(pgid, 'verification');
      onGroupCleaned();
      await drainStream(child.stderr);
      return { exitCode: exit.code, exitSignal: exit.signal, timedOut, elapsedMs: Math.ceil(performance.now() - started), stderrTail: stderr.text(), stderrTruncated: stderr.truncated };
    } finally {
      // Release the pipe even when refusing: an escaped process that still holds it must not keep the controller alive.
      clearTimeout(timer); signal.removeEventListener('abort', stop); child.stderr?.destroy();
    }
  }

  /** `$LOOPWRIGHT_CHECK_OUT` is the only output file read: bounded, vault-checked, strictly parsed. */
  async #readOutput(path: string): Promise<{ readonly output: LocalCheckOutput | null; readonly outputError: OutputError | null }> {
    try { await lstat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { output: null, outputError: null };
      throw error;
    }
    let bytes: Buffer;
    try { bytes = await readBoundedFile(path, LOCAL_CHECK_LIMITS.checkOutBytes, false); }
    catch (error) {
      if (!(error instanceof ControllerFailure)) throw error;
      return { output: null, outputError: { code: error.diagnostic.code === 'CONFIG_LIMIT' ? 'OUTPUT_LIMIT' : 'ARTIFACT_INVALID', path: '' } };
    }
    this.artifacts.vault.assertClean(bytes);
    const parsed = parseLocalCheckOut(bytes);
    if (!parsed.ok) return { output: null, outputError: { code: parsed.errors[0]!.code, path: parsed.errors[0]!.path } };
    return { output: parsed.value, outputError: null };
  }

  #disposition(observation: Pick<Observation, 'transport' | 'timedOut' | 'outputError' | 'exitCode'>): Disposition {
    if (observation.transport === 'interrupted') return { status: 'blocked', reason: 'EVIDENCE_UNAVAILABLE', method: LOCAL_CHECK_METHOD };
    if (observation.timedOut) return { status: 'failed', reason: 'check_timeout', method: LOCAL_CHECK_METHOD };
    // An unusable check-out is the script's contract violation, not the candidate's: block for the operator instead of reworking the author.
    if (observation.outputError !== null) return { status: 'blocked', reason: 'EVIDENCE_UNAVAILABLE', method: LOCAL_CHECK_METHOD };
    if (observation.exitCode === 0) return { status: 'passed', reason: null, method: LOCAL_CHECK_METHOD };
    return { status: 'failed', reason: 'check_failed', method: LOCAL_CHECK_METHOD };
  }
  #evidenceSpec(data: Preparation, disposition: Disposition, observation: Pick<Observation, 'output'>, output: ArtifactRef) {
    return {
      checkId: data.slot.checkId, observedStatus: disposition.status, producerId: LOCAL_CHECK_PRODUCER_ID, method: disposition.method, level: 'host_execution' as const,
      subject: data.subject, artifacts: [output], reason: disposition.reason,
      ...(observation.output?.detail !== undefined ? { detail: observation.output.detail } : {}),
      ...(observation.output?.metrics !== undefined ? { metrics: observation.output.metrics } : {}),
      ...(observation.output?.findings !== undefined ? { findings: observation.output.findings } : {}),
    };
  }
  #evidence(job: PreparedLocalCheck, data: Preparation, disposition: Disposition, observation: Pick<Observation, 'output'>, output: ArtifactRef, phase: ControllerDiagnostic['phase']): Evidence {
    const result = validateDocument({ apiVersion: 'loopwright.dev/v1alpha1', kind: 'Evidence', metadata: { id: 'evidence.' + this.#suffix(job) }, spec: this.#evidenceSpec(data, disposition, observation, output) }, 'Evidence');
    if (!result.ok) refuse('RECOVERY_REQUIRED', '', phase); return result.value;
  }
  #receipt(job: PreparedLocalCheck, data: Preparation, disposition: Disposition, view: RunView, intentDigest: Digest, permit: DispatchReceipt, output: ArtifactRef, scriptDigest: Digest | null): { readonly receipt: OperationReceipt; readonly record: LocalCheckReceipt } {
    const suffix = this.#suffix(job);
    const receipt: OperationReceipt = { receiptId: 'receipt.' + suffix, outcome: disposition.status === 'passed' ? 'succeeded' : 'failed',
      evidence: { evidenceId: 'receipt-evidence.' + suffix, producerId: LOCAL_CHECK_PRODUCER_ID, method: disposition.method,
        subject: { storeId: view.storeId, runId: view.runId, lockHash: view.lockHash, operationId: job.operationId, requestId: null, intentDigest, dispatchGeneration: permit.generation, dispatchId: permit.dispatchId }, artifact: output } };
    const record: LocalCheckReceipt = { ...receipt, script: data.spec.script, scriptDigest, scriptDirectoryDigest: data.recorded.scriptDirectoryDigest, registryDigest: this.plan.registryDigest };
    return { receipt, record };
  }
  async #attest(job: PreparedLocalCheck, data: Preparation, disposition: Disposition, output: ArtifactRef, receiptRef: ArtifactRef, evidence: Evidence, receipt: OperationReceipt, record: LocalCheckReceipt, pgid: number | null): Promise<VerifiedCheck> {
    const value: VerifiedCheck = freeze({ slotId: job.slotId, checkId: data.slot.checkId, generation: job.generation, operationId: job.operationId, producerNonce: job.producerNonce, status: disposition.status, reason: disposition.reason, output, receipt: receiptRef });
    observations.set(value, { evidence: freeze(evidence), subject: data.subject, outputBytes: await this.artifacts.read(output, LOCAL_CHECK_OUTPUT_BYTES), receipt: freeze(receipt), receiptRecord: freeze(record), planDigest: this.plan.planDigest, requestDigest: job.requestDigest, pgid,
      header: { handlerDigest: data.slot.handler.digest, handler: 'command.v1', candidate: { ref: { digest: data.candidateDigest, byteLength: data.candidateBytes } } } });
    return value;
  }

  async run(job: PreparedLocalCheck, signal: AbortSignal): Promise<VerifiedCheck> {
    const data = preparations.get(job); if (!data || this.plan.verifierSlots.find(slot => slot.id === job.slotId) !== data.slot) refuse('EVIDENCE_UNAVAILABLE', '', 'verification');
    const cycle = this.workspace.cycle; if (!cycle) refuse('CAPABILITY_UNSUPPORTED', '', 'verification');
    if (signal.aborted) refuse(this.#stopCode(), '', 'verification');
    await this.artifacts.owner.assertCurrent(); if (!same(this.currentSubject(), data.subject)) refuse('ARTIFACT_INVALID', '', 'verification');
    const done = await this.artifacts.owner.holdLocalActivity();
    let groupClean = true, workspacePresent = false;
    try {
      const target = this.#target(job, data.subject), before = this.#identity(); if (before.owner.mode !== 'active') refuse('AUTHORITY_REFUSED', '', 'verification');
      if (before.counts.dispatchedRequests || before.counts.unresolvedRequests || before.counts.unresolvedOperations || before.ledger.violations.length) refuse('RECOVERY_REQUIRED', '', 'verification');
      workspacePresent = true;
      let workspace: Workspace;
      try {
        workspace = await this.#materialize(cycle, job, signal);
      } catch (error) {
        if (!(error instanceof ControllerFailure && error.diagnostic.code === 'CLEANUP_FAILED')) workspacePresent = false;
        throw error;
      }
      let executed: Execution;
      try {
        executed = await this.#execute(job, data, workspace, target, signal, () => { groupClean = false; }, () => { groupClean = true; });
      } finally {
        if (groupClean) {
          await removeTree(workspace.attemptDir, 'verification');
          workspacePresent = false;
        }
      }
      const { intentDigest, permit, binding, observation, scriptDigest } = executed, view = stateValue(this.store.inspect()), disposition = this.#disposition(observation);
      const output = await this.artifacts.json('local-check-output', { version: 1, binding, observation, disposition }, LOCAL_CHECK_OUTPUT_BYTES);
      const evidence = this.#evidence(job, data, disposition, observation, output, 'verification');
      const { receipt, record } = this.#receipt(job, data, disposition, view, intentDigest, binding.dispatchReceipt, output, scriptDigest);
      const receiptRef = await this.artifacts.json('local-check-receipt', record, 65536);
      await this.#marker(job.operationId, job.producerNonce, 'proof', { version: 1, output, receipt: receiptRef, evidence });
      this.#permit(permit, data.subject, target); stateValue(this.store.recordOperationReceipt(this.authority, job.operationId, receipt));
      return await this.#attest(job, data, disposition, output, receiptRef, evidence, receipt, record, binding.pgid);
    } finally {
      if (groupClean && !workspacePresent) done();
    }
  }

  async #settleAbortedDispatch(job: PreparedLocalCheck, data: Preparation, binding: Binding, intentDigest: Digest): Promise<void> {
    const inspected = this.store.inspect();
    if (
      !inspected.ok
      || inspected.value.clockStatus !== 'trusted'
      || inspected.value.owner.mode !== 'active'
      || inspected.value.owner.ownerId !== this.authority.ownerId
      || inspected.value.owner.generation !== this.authority.generation
    ) {
      refuse('AUTHORITY_REFUSED', '', 'verification');
    }
    await this.artifacts.owner.assertCurrent();
    if (!same(this.currentSubject(), data.subject)) refuse('AUTHORITY_REFUSED', '', 'verification');
    stateValue(this.store.renew(this.authority));
    const view = stateValue(this.store.inspect());
    const disposition: Disposition = { status: 'blocked', reason: 'EVIDENCE_UNAVAILABLE', method: LOCAL_CHECK_METHOD };
    const observation: Observation = { transport: 'interrupted', exitCode: null, exitSignal: null, timedOut: false, elapsedMs: 0, output: null, outputError: null, stderrTail: '', stderrTruncated: false };
    const output = await this.artifacts.json('local-check-output', { version: 1, binding, observation, disposition }, LOCAL_CHECK_OUTPUT_BYTES);
    const evidence = this.#evidence(job, data, disposition, observation, output, 'verification');
    const { receipt, record } = this.#receipt(job, data, disposition, view, intentDigest, binding.dispatchReceipt, output, binding.scriptDigest);
    const receiptRef = await this.artifacts.json('local-check-receipt', record, 65536);
    await this.#marker(job.operationId, job.producerNonce, 'proof', { version: 1, output, receipt: receiptRef, evidence });
    stateValue(this.store.recordOperationReceipt(this.authority, job.operationId, receipt));
  }

  /** Intent, permit, binding marker with the process group, execution, capture. Refusals here leave no proof; recovery settles them. */
  async #execute(
    job: PreparedLocalCheck,
    data: Preparation,
    workspace: Workspace,
    target: string,
    signal: AbortSignal,
    onGroupSpawned: () => void,
    onGroupCleaned: () => void,
  ): Promise<Execution> {
    const { scriptAbs, scriptDigest } = await this.#verifyBaseline(data, workspace.baselineDir);
    if (signal.aborted) refuse(this.#stopCode(), '', 'verification');
    this.#identity(); const attemptId = this.#attemptId(job);
    stateValue(this.store.putIntent(this.authority, { operationId: job.operationId, nodeId: this.plan.orderedDAG[0]!.id, attemptId, effect: 'read_only', requestDigest: job.requestDigest, targetIdentity: target }));
    const dispatched = stateValue(this.store.authorizeOperationDispatch(this.authority, job.operationId)); if (dispatched.kind !== 'new_dispatch') refuse('RECOVERY_REQUIRED', '', 'verification');
    const permit = dispatched.permit, intentDigest = stateValue(this.store.getOperation(job.operationId)).intentDigest;
    const binding: Binding = { version: 1, planDigest: this.plan.planDigest, operationId: job.operationId, producerNonce: job.producerNonce, requestDigest: job.requestDigest, intentDigest, subject: data.subject, generation: job.generation,
      checkId: data.slot.checkId, script: data.spec.script, scriptDigest, scriptDirectoryDigest: data.recorded.scriptDirectoryDigest, registryDigest: this.plan.registryDigest, pgid: null, workspaceDir: workspace.attemptDir,
      dispatchReceipt: { generation: permit.generation, dispatchId: permit.dispatchId, revision: permit.authorizedRevision, clockEpoch: permit.clockEpoch } };
    if (signal.aborted) {
      await this.#marker(job.operationId, job.producerNonce, 'binding', binding);
      await this.#settleAbortedDispatch(job, data, binding, intentDigest);
      refuse(this.#stopCode(), '', 'verification');
    }
    let child: ChildProcess | null = null;
    try { child = spawn(scriptAbs, [...data.spec.args], { cwd: workspace.baselineDir, env: this.#environment(data, workspace), stdio: ['ignore', 'ignore', 'pipe'], detached: true }); }
    catch { /* refused below with the binding written first */ }
    const stderr = createRollingTail(LOCAL_CHECK_STDERR_BYTES);
    let exited: Promise<{ readonly code: number | null; readonly signal: string | null }> | null = null;
    if (child) {
      child.stderr?.on('error', () => undefined);
      child.stderr?.on('data', (part: Buffer) => stderr.push(part));
      exited = new Promise(resolve => {
        child!.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal }));
        child!.once('error', () => resolve({ code: null, signal: null }));
      });
    }
    if (!child || child.pid === undefined) {
      // No process group exists; bind first so recovery settles the dispatched operation instead of re-dispatching it.
      await this.#marker(job.operationId, job.producerNonce, 'binding', binding);
      if (exited) await exited;
      child?.stderr?.destroy();
      refuse('CONFIG_REFERENCE', HANDLERS_PATH, 'verification');
    }
    const pgid = child.pid, bound: Binding = { ...binding, pgid };
    onGroupSpawned();
    // The group id is bound before any proof can exist, so recovery always knows what to kill.
    // shortcut: a crash between spawn and this fsync (milliseconds) leaves an unrecorded group; Pod exit is the backstop.
    try {
      await this.#marker(job.operationId, job.producerNonce, 'binding', bound);
    } catch (error) {
      try {
        await confirmProcessGroupGone(pgid, 'verification');
        onGroupCleaned();
      } finally {
        child.stderr?.destroy();
      }
      throw error;
    }
    const exit = await this.#runChild(child, pgid, exited!, stderr, data.spec.timeoutMs, signal, onGroupCleaned);
    if (signal.aborted) {
      await this.#settleAbortedDispatch(job, data, bound, intentDigest);
      refuse(this.#stopCode(), '', 'verification');
    }
    const stderrTail = this.artifacts.vault.scrub(exit.stderrTail);
    this.artifacts.vault.assertClean(stderrTail);
    const { output, outputError } = exit.timedOut ? { output: null, outputError: null } : await this.#readOutput(workspace.checkOut);
    const observation: Observation = { transport: exit.timedOut ? 'timeout' : 'completed', exitCode: exit.exitCode, exitSignal: exit.exitSignal, timedOut: exit.timedOut, elapsedMs: exit.elapsedMs, output, outputError, stderrTail, stderrTruncated: exit.stderrTruncated };
    return { intentDigest, permit, binding: bound, observation, scriptDigest };
  }

  /** Marker file prefix shared by binding and proof; recovery locates a crashed operation's records through it. */
  #prefix(job: PreparedLocalCheck): string { return join(this.artifacts.directory, 'local-check-producer-' + hash(job.operationId + '\0' + job.producerNonce).hex); }
  #binding(bytes: Buffer, job: PreparedLocalCheck, data: Preparation, view: RunView, dispatch: NonNullable<OperationRecord['dispatch']>, intentDigest: Digest): Binding {
    const value = record(parsePrivateJson(bytes, MARKER_BYTES), ['version', 'planDigest', 'operationId', 'producerNonce', 'requestDigest', 'intentDigest', 'subject', 'generation', 'checkId', 'script', 'scriptDigest', 'scriptDirectoryDigest', 'registryDigest', 'pgid', 'workspaceDir', 'dispatchReceipt']);
    const receipt = record(value.dispatchReceipt, ['generation', 'dispatchId', 'revision', 'clockEpoch']), scriptDigest = record(value.scriptDigest, ['algorithm', 'hex']);
    if (value.version !== 1 || !same(value.planDigest, this.plan.planDigest) || value.operationId !== job.operationId || value.producerNonce !== job.producerNonce || value.generation !== job.generation
      || !same(value.subject, data.subject) || !same(value.requestDigest, job.requestDigest) || !same(value.intentDigest, intentDigest) || value.checkId !== data.slot.checkId || value.script !== data.spec.script
      || scriptDigest.algorithm !== 'sha256' || !/^[0-9a-f]{64}$/.test(text(scriptDigest.hex)) || !same(value.scriptDirectoryDigest, data.recorded.scriptDirectoryDigest) || !same(value.registryDigest, this.plan.registryDigest)
      || !(value.pgid === null || typeof value.pgid === 'number' && Number.isSafeInteger(value.pgid) && value.pgid > 0) || value.workspaceDir !== this.#attemptDir(job)
      || !same(receipt, { generation: dispatch.generation, dispatchId: dispatch.dispatchId, revision: dispatch.revision, clockEpoch: view.clock.basis.clockEpoch })) refuse('RECOVERY_REQUIRED', '', 'recovery');
    return value as unknown as Binding;
  }
  #observation(value: unknown): Observation {
    const saved = record(value, ['transport', 'exitCode', 'exitSignal', 'timedOut', 'elapsedMs', 'output', 'outputError', 'stderrTail', 'stderrTruncated']);
    if (!['completed', 'timeout', 'interrupted'].includes(text(saved.transport, '', 16)) || !(saved.exitCode === null || Number.isSafeInteger(saved.exitCode)) || !(saved.exitSignal === null || typeof saved.exitSignal === 'string')
      || typeof saved.timedOut !== 'boolean' || typeof saved.stderrTail !== 'string' || typeof saved.stderrTruncated !== 'boolean') refuse('RECOVERY_REQUIRED', '', 'recovery');
    integer(saved.elapsedMs, 0, Number.MAX_SAFE_INTEGER);
    const outputError = saved.outputError === null ? null : record(saved.outputError, ['code', 'path']);
    if (outputError !== null && (typeof outputError.code !== 'string' || typeof outputError.path !== 'string')) refuse('RECOVERY_REQUIRED', '', 'recovery');
    if (saved.transport === 'interrupted') return { transport: 'interrupted', exitCode: null, exitSignal: null, timedOut: false, elapsedMs: 0, output: null, outputError: null, stderrTail: '', stderrTruncated: false };
    const parsed = saved.output === null ? { ok: true as const, value: null } : parseLocalCheckOut(Buffer.from(canonical(saved.output)));
    if (!parsed.ok) refuse('RECOVERY_REQUIRED', '', 'recovery');
    if (saved.timedOut !== (saved.transport === 'timeout')) refuse('RECOVERY_REQUIRED', '', 'recovery');
    return { transport: saved.transport as Observation['transport'], exitCode: saved.exitCode as number | null, exitSignal: saved.exitSignal as string | null, timedOut: saved.timedOut, elapsedMs: saved.elapsedMs as number,
      output: parsed.value, outputError: outputError as unknown as OutputError | null, stderrTail: saved.stderrTail, stderrTruncated: saved.stderrTruncated };
  }

  /**
   * Recovery: a proof marker is re-attested and reconciled; an operation without one (controller killed between the
   * markers, a refused capture, a child that could not be spawned) settles `blocked`/`EVIDENCE_UNAVAILABLE` after the
   * recorded group is killed and the workspace discarded. The dispatch is already recorded, so it is never repeated.
   */
  async restore(job: PreparedLocalCheck): Promise<VerifiedCheck> {
    const data = preparations.get(job); if (!data || this.plan.verifierSlots.find(slot => slot.id === job.slotId) !== data.slot) refuse('EVIDENCE_UNAVAILABLE', '', 'recovery');
    await this.artifacts.owner.assertCurrent(); if (!same(this.currentSubject(), data.subject)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const operation = stateValue(this.store.getOperation(job.operationId)), view = this.#identity(), dispatch = operation.dispatch;
    if (!dispatch || view.clockStatus !== 'trusted' || operation.intent.effect !== 'read_only' || operation.linkedRequestId !== null || !same(operation.intent.requestDigest, job.requestDigest)
      || operation.intent.attemptId !== this.#attemptId(job) || operation.intent.nodeId !== this.plan.orderedDAG[0]!.id
      || operation.intent.targetIdentity !== this.#target(job, data.subject)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const prefix = this.#prefix(job);
    const bindingPath = prefix + '.binding.json';
    const hasBinding = await lstat(bindingPath).then(
      () => true,
      error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      },
    );
    let binding: Binding | null = null;
    if (hasBinding) {
      let bindingBytes: Buffer;
      try { bindingBytes = await readBoundedFile(bindingPath, MARKER_BYTES, true); }
      catch (error) {
        if (error instanceof ControllerFailure && (error.diagnostic.code === 'REGISTRY_UNTRUSTED' || error.diagnostic.code === 'CONFIG_LIMIT')) refuse('RECOVERY_REQUIRED', '', 'recovery');
        throw error;
      }
      binding = this.#binding(bindingBytes, job, data, view, dispatch, operation.intentDigest);
    } else if (operation.state !== 'dispatch_uncertain' && operation.state !== 'confirmed') {
      refuse('RECOVERY_REQUIRED', '', 'recovery');
    }
    let proofBytes: Buffer;
    try { proofBytes = await readBoundedFile(prefix + '.proof.json', MARKER_BYTES, true); }
    catch (error) {
      if (error instanceof ControllerFailure && error.diagnostic.code === 'REGISTRY_UNTRUSTED' && operation.state === 'dispatch_uncertain') return await this.#settle(job, data, binding, view, dispatch, operation.intentDigest);
      if (error instanceof ControllerFailure && (error.diagnostic.code === 'REGISTRY_UNTRUSTED' || error.diagnostic.code === 'CONFIG_LIMIT')) refuse('RECOVERY_REQUIRED', '', 'recovery');
      throw error;
    }
    const proof = record(parsePrivateJson(proofBytes, MARKER_BYTES), ['version', 'output', 'receipt', 'evidence']);
    if (proof.version !== 1) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const output = checkedRef(proof.output), receiptRef = checkedRef(proof.receipt), outputBytes = await this.artifacts.read(output, LOCAL_CHECK_OUTPUT_BYTES);
    const saved = record(parsePrivateJson(Buffer.from(outputBytes), LOCAL_CHECK_OUTPUT_BYTES), ['version', 'binding', 'observation', 'disposition']);
    if (saved.version !== 1 || !same(saved.binding, binding)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const observation = this.#observation(saved.observation), disposition = this.#disposition(observation);
    if ((binding === null && observation.transport !== 'interrupted') || !same(saved.disposition, disposition)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const evidence = this.#evidence(job, data, disposition, observation, output, 'recovery');
    if (!same(evidence, proof.evidence)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    const dispatchReceipt: DispatchReceipt = binding?.dispatchReceipt ?? { generation: dispatch.generation, dispatchId: dispatch.dispatchId, revision: dispatch.revision, clockEpoch: view.clock.basis.clockEpoch };
    const { receipt, record: receiptRecord } = this.#receipt(job, data, disposition, view, operation.intentDigest, dispatchReceipt, output, binding?.scriptDigest ?? null);
    if (!same(parsePrivateJson(await this.artifacts.read(receiptRef, 65536), 65536), receiptRecord)) refuse('RECOVERY_REQUIRED', '', 'recovery');
    await this.artifacts.owner.assertCurrent(); if (!same(this.currentSubject(), data.subject)) refuse('RECOVERY_REQUIRED', '', 'recovery'); stateValue(this.store.renew(this.authority));
    if (operation.state === 'confirmed') { if (!same(operation.reconciliation ?? operation.initialReceipt, receipt)) refuse('RECOVERY_REQUIRED', '', 'recovery'); }
    else stateValue(this.store.reconcileOperation(this.authority, job.operationId, receipt));
    return await this.#attest(job, data, disposition, output, receiptRef, evidence, receipt, receiptRecord, binding?.pgid ?? null);
  }

  /** An operation without a proof settles fail-closed; a replacement dispatch is never made. */
  async #settle(job: PreparedLocalCheck, data: Preparation, binding: Binding | null, view: RunView, dispatch: NonNullable<OperationRecord['dispatch']>, intentDigest: Digest): Promise<VerifiedCheck> {
    await this.artifacts.owner.assertCurrent(); if (!same(this.currentSubject(), data.subject)) refuse('RECOVERY_REQUIRED', '', 'recovery'); stateValue(this.store.renew(this.authority));
    if (binding?.pgid !== null && binding?.pgid !== undefined) await confirmProcessGroupGone(binding.pgid, 'recovery');
    await removeTree(binding?.workspaceDir ?? this.#attemptDir(job), 'recovery');
    const disposition: Disposition = { status: 'blocked', reason: 'EVIDENCE_UNAVAILABLE', method: LOCAL_CHECK_METHOD };
    const observation: Observation = { transport: 'interrupted', exitCode: null, exitSignal: null, timedOut: false, elapsedMs: 0, output: null, outputError: null, stderrTail: '', stderrTruncated: false };
    const output = await this.artifacts.json('local-check-output', { version: 1, binding, observation, disposition }, LOCAL_CHECK_OUTPUT_BYTES);
    const evidence = this.#evidence(job, data, disposition, observation, output, 'recovery');
    const { receipt, record } = this.#receipt(job, data, disposition, view, intentDigest, binding?.dispatchReceipt ?? { generation: dispatch.generation, dispatchId: dispatch.dispatchId, revision: dispatch.revision, clockEpoch: view.clock.basis.clockEpoch }, output, binding?.scriptDigest ?? null);
    const receiptRef = await this.artifacts.json('local-check-receipt', record, 65536);
    await this.#marker(job.operationId, job.producerNonce, 'proof', { version: 1, output, receipt: receiptRef, evidence });
    stateValue(this.store.reconcileOperation(this.authority, job.operationId, receipt));
    return await this.#attest(job, data, disposition, output, receiptRef, evidence, receipt, record, binding?.pgid ?? null);
  }
}
