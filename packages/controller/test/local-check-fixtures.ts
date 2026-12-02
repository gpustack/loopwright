import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Digest } from '@loopwright/core';
import { configurationFixture } from './config-fixtures.js';
import { setFixture } from './progress-fixtures.js';
import { createCycle, Cycle, type CycleContext } from '../src/controller.js';
import type { Authority } from '@loopwright/state';
import { localCheckScriptDirectoryDigest, type LocalCheckScriptEntry } from '../src/local-check.js';
import { hash } from '../src/schema.js';
import { resolveCanonicalCasBlobPath, stateValue } from '../src/storage.js';
import type { FrozenSource } from '../src/source.js';
import type { CompiledPlan, Handler } from '../src/types.js';
import type { ByteInventory } from '../src/verification.js';

/** The five deterministic scripts under test/fixtures/scripts; the test copies them into a throwaway git repository. */
export const SCRIPTS = ['pass.sh', 'fail.sh', 'sleep.sh', 'write-outside-candidate.sh', 'print-env.sh'] as const;
export function fixtureScriptsDir(): string { return join(process.cwd(), 'packages/controller/test/fixtures/scripts'); }

export const COMMAND_DIGEST = hash('loopwright.dev/controller/handler/v1\0command.v1-local-check-fixture');
export const CHECK_ID = 'forge-evaluate';
export const SLOT_ID = 'check.' + CHECK_ID;

export function commandHandler(parameters: Record<string, unknown> = {}): Handler {
  return {
    id: 'forge-evaluate', version: 1, kind: 'check', implementation: 'command.v1', digest: COMMAND_DIGEST,
    parameters: { checkId: CHECK_ID, script: 'scripts/pass.sh', args: [], env: {}, toolchainPaths: [], timeoutMs: 3000, ...parameters },
    capabilities: ['host_execution'],
  };
}

/**
 * `compilePlan` refuses a `command.v1` handler until `installedHandlerDigests()` lists `command.v1` (T4), so the
 * module tests compile the fixture plan and then append the slot exactly as admission will.
 */
export function injectCommandSlot(plan: CompiledPlan, handler: Handler): CompiledPlan {
  const checkId = String(handler.parameters.checkId);
  return { ...plan, verifierSlots: [...plan.verifierSlots, { id: 'check.' + checkId, checkId, implicit: null, handler }] };
}

export interface FixtureExtra { readonly path: string; readonly content: string; readonly executable?: boolean }
export interface LocalCheckFixtureOptions {
  readonly protected?: readonly string[];
  readonly extra?: readonly FixtureExtra[];
}

const GIT_FIXTURE_ENV = Object.freeze({
  PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0',
});

/** Registry attesting `direct`, a task whose scope protects `scripts/**`, and a git repository holding the five scripts. */
export async function localCheckFixture(options: LocalCheckFixtureOptions = {}) {
  const f = await configurationFixture();
  setFixture(f.registry, ['spec', 'host'], { localChecks: { backend: 'direct' } });
  setFixture(f.config, ['spec', 'task', 'spec', 'scope', 'protected'], [...(options.protected ?? ['scripts/**'])]);
  const repository = join(f.root, 'repository'), runRoot = join(f.root, 'runs');
  await mkdir(repository, { mode: 0o700 }); await mkdir(join(repository, 'scripts'), { mode: 0o700 });
  for (const name of SCRIPTS) { const target = join(repository, 'scripts', name); await copyFile(join(fixtureScriptsDir(), name), target); await chmod(target, 0o755); }
  for (const extra of options.extra ?? []) {
    const target = join(repository, extra.path), mode = extra.executable ? 0o755 : 0o644;
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, extra.content, { mode }); await chmod(target, mode);
  }
  const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env: GIT_FIXTURE_ENV, timeout: 5000, encoding: 'utf8' });
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=Controller Fixture', '-c', 'user.email=fixture@localhost.invalid', 'commit', '-qm', 'freeze check scripts']);
  const revision = git(['rev-parse', 'HEAD']).trim();
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision);
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
  await f.save(); const loaded = await f.load(); assert.equal(loaded.ok, true); if (!loaded.ok) throw new Error('fixture');
  return { ...f, repository, runRoot, loaded: loaded.value, revision, git };
}
export type LocalCheckFixture = Awaited<ReturnType<typeof localCheckFixture>>;

/** A live cycle (store claimed `active`, owner held) plus the `command.v1` slot appended to the compiled plan. */
export async function localCheckCycle(f: LocalCheckFixture, runId: string, handler: Handler = commandHandler()) {
  const context = await createCycle({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }, {});
  const plan = injectCommandSlot(context.plan, handler);
  return { context, plan, cycle: new Cycle(context) };
}

/** Releases every guard even when an earlier one fails, so a failing assertion never leaves the owner file handle open. */
export async function releaseCycle(cycle: Cycle, context: CycleContext, authority: Authority = context.authority): Promise<void> {
  try { await cycle.deadline.dispose(); }
  finally { try { await cycle.events.close(); }
    finally { try { stateValue(context.store.release(authority)); }
      finally { try { stateValue(context.store.close()); } finally { await context.owner.release(); } } } }
}

/** Fixture cleanup that first restores owner write on every directory, so a read-only baseline left by a failing path cannot mask the real error. */
export async function cleanupFixture(f: LocalCheckFixture): Promise<void> {
  const openUp = async (abs: string): Promise<void> => {
    const info = await lstat(abs).catch(() => null); if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    await chmod(abs, 0o700).catch(() => undefined);
    for (const name of await readdir(abs).catch(() => [])) await openUp(join(abs, name));
  };
  await openUp(f.root);
  await f.cleanup();
}

export function initialCandidate(context: CycleContext): ByteInventory {
  return { manifest: context.source.manifest, ref: { name: '', digest: hash(''), byteLength: 0 }, files: context.source.artifacts, baselineProofs: context.source.baselineProofs };
}

/** What admission (T4) records for a classic (version 1) source: the script directory's entries, digested by the pure function. */
export function recordedScriptDigest(source: FrozenSource, script: string): Digest {
  assert.equal(source.version, 1);
  const dir = dirname(script), prefix = dir === '.' ? '' : dir + '/';
  const entries: LocalCheckScriptEntry[] = source.artifacts
    .filter(item => item.name.startsWith(prefix))
    .map(item => ({ path: item.name, mode: item.mode ?? '100644', byteLength: item.bytes.byteLength, sha256: hash(item.bytes).hex }));
  return localCheckScriptDirectoryDigest(entries);
}

/** sha256 over every captured overlay byte read from the store; the test proves it is identical before and after a check. */
export async function overlayDigest(candidate: ByteInventory, artifactsDirectory: string): Promise<string> {
  const digest = createHash('sha256');
  for (const item of candidate.files) {
    const bytes = 'bytes' in item ? Buffer.from(item.bytes) : await readFile(await resolveCanonicalCasBlobPath(artifactsDirectory, item.digest.hex, item.blobPath, 'execution'));
    digest.update(item.name); digest.update('\0'); digest.update(bytes); digest.update('\0');
  }
  return digest.digest('hex');
}

export function attemptDirectory(runRoot: string, runId: string, attemptId: string): string { return join(runRoot, 'workspaces', runId, attemptId); }

export function groupGone(pgid: number): boolean {
  try { process.kill(-pgid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Marker names follow the private producer discipline of gate.ts; recovery tests locate them the same way. */
export function markerPrefix(artifactsDirectory: string, operationId: string, producerNonce: string): string {
  return join(artifactsDirectory, 'local-check-producer-' + hash(operationId + '\0' + producerNonce).hex);
}

export async function exists(path: string): Promise<boolean> { return lstat(path).then(() => true, () => false); }

/** Polls for a marker file until it parses; a producer writes it with O_EXCL and fsync, so a partial read simply retries. */
export async function waitForMarker(path: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>; } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + path);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
