import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCAL_CHECK_ENV_FIXED, LOCAL_CHECK_ENV_NAMES, LOCAL_CHECK_PATH_BASE, bindSubject } from '@loopwright/core';
import { TOKEN } from './config-fixtures.js';
import {
  CHECK_ID, SLOT_ID, attemptDirectory, cleanupFixture, commandHandler, exists, groupGone, initialCandidate, localCheckCycle,
  localCheckFixture, markerPrefix, overlayDigest, recordedScriptDigest, releaseCycle, waitForMarker,
  type LocalCheckFixtureOptions,
} from './local-check-fixtures.js';
import type { Authority } from '@loopwright/state';
import { ControllerFailure } from '../src/errors.js';
import { LOCAL_CHECK_OUTPUT_BYTES, LOCAL_CHECK_PRODUCER_ID, LOCAL_CHECK_STDERR_BYTES, LocalCheck, authenticatedLocalCheck, prepareLocalCheck, readLocalCheckScriptDirectory, type LocalCheckReceipt } from '../src/local-check.js';
import { parsePrivateJson } from '../src/parser.js';
import { canonical, hash, same } from '../src/schema.js';
import { inside } from '../src/files.js';
import { stateValue } from '../src/storage.js';
import type { Digest } from '@loopwright/core';
import type { Handler } from '../src/types.js';

const NONCE = 'a'.repeat(32);
const SIGNALED_EXIT = 600_000;

function failure(error: unknown): string { return error instanceof ControllerFailure ? error.diagnostic.code : 'not-a-controller-failure: ' + String(error); }
function parse(bytes: Uint8Array, maximum = LOCAL_CHECK_OUTPUT_BYTES): Record<string, unknown> { return parsePrivateJson(Buffer.from(bytes), maximum) as Record<string, unknown>; }

async function live(options: LocalCheckFixtureOptions = {}, handler: Handler = commandHandler(), runId = 'run-local-check') {
  const f = await localCheckFixture(options);
  const { context, plan, cycle } = await localCheckCycle(f, runId, handler);
  const candidate = initialCandidate(context), bound = bindSubject(context.lock, candidate.manifest);
  if (!bound.ok) throw new Error('fixture: subject');
  const recorded = { scriptDirectoryDigest: recordedScriptDigest(context.source, String(handler.parameters.script)) };
  const job = prepareLocalCheck(plan, context.lock, SLOT_ID, candidate, 0, NONCE, recorded);
  const check = new LocalCheck(context.store, context.authority, context.artifacts, plan, context.lock, () => bound.value, { runRoot: f.runRoot, cycle });
  const attemptId = 'check.' + hash(job.operationId + '\0' + NONCE).hex.slice(0, 40), attemptDir = attemptDirectory(f.runRoot, runId, attemptId);
  const operationRaw = () => context.store.getOperation(job.operationId);
  const operation = () => stateValue(operationRaw());
  return { f, runId, context, plan, cycle, candidate, bound, job, check, attemptId, attemptDir, recorded, operation, operationRaw, handler,
    release: async () => { try { await releaseCycle(cycle, context); } finally { await cleanupFixture(f); } } };
}
type Live = Awaited<ReturnType<typeof live>>;

async function assertWorkspaceDiscarded(h: Live): Promise<void> {
  assert.equal(await exists(h.attemptDir), false, 'attempt directory discarded');
  assert.deepEqual(await readdir(join(h.f.runRoot, 'workspaces', h.runId)), [], 'no workspace leftovers');
}

async function scriptBytes(h: Live, name: string): Promise<Uint8Array> {
  const entry = h.context.source.artifacts.find(item => item.name === name); if (!entry) throw new Error('fixture: ' + name);
  return entry.bytes;
}

test('a passing command.v1 script yields host_execution evidence with its metrics and a receipt naming method, script and digests', async () => {
  const h = await live({ extra: [{ path: 'scripts/helper.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] });
  try {
    const before = await overlayDigest(h.candidate, h.context.artifacts.directory);
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.equal(verified.status, 'passed'); assert.equal(verified.reason, null);
    assert.equal(verified.slotId, SLOT_ID); assert.equal(verified.checkId, CHECK_ID); assert.equal(verified.operationId, h.job.operationId); assert.equal(verified.generation, 0);
    const trusted = authenticatedLocalCheck(verified), spec = trusted.evidence.spec;
    assert.equal(spec.level, 'host_execution'); assert.equal(spec.method, 'direct_script'); assert.equal(spec.producerId, LOCAL_CHECK_PRODUCER_ID);
    assert.equal(spec.observedStatus, 'passed'); assert.equal(spec.reason, null);
    assert.deepEqual(JSON.parse(JSON.stringify(spec.metrics)), { cases: 12, failed: 0 }); assert.equal(spec.detail, undefined); assert.equal(spec.findings, undefined);
    assert.equal(same(spec.artifacts, [verified.output]), true, 'the evidence names exactly the output artifact');
    assert.deepEqual(trusted.subject, h.bound.value);
    assert.equal(trusted.header.handler, 'command.v1'); assert.deepEqual(trusted.header.handlerDigest, h.handler.digest);
    assert.deepEqual(trusted.header.candidate.ref, { digest: hash(canonical(h.candidate.manifest)), byteLength: Buffer.byteLength(canonical(h.candidate.manifest)) });
    assert.equal(trusted.planDigest, h.plan.planDigest);
    assert.equal(trusted.receipt.outcome, 'succeeded'); assert.equal(trusted.receipt.evidence.method, 'direct_script'); assert.equal(trusted.receipt.evidence.producerId, LOCAL_CHECK_PRODUCER_ID);
    assert.deepEqual(trusted.receipt.evidence.artifact, verified.output);
    const record = trusted.receiptRecord as LocalCheckReceipt;
    assert.equal(record.script, 'scripts/pass.sh');
    assert.deepEqual(record.scriptDigest, hash(await scriptBytes(h, 'scripts/pass.sh')));
    assert.deepEqual(record.scriptDirectoryDigest, h.recorded.scriptDirectoryDigest);
    assert.deepEqual(record.registryDigest, h.plan.registryDigest);
    assert.deepEqual(record.receiptId, trusted.receipt.receiptId);
    const operation = h.operation();
    assert.equal(operation.state, 'confirmed'); assert.ok(same(operation.initialReceipt, trusted.receipt), 'store receipt equals the attested receipt');
    assert.ok(same(parse(await h.context.artifacts.read(verified.receipt, 65536), 65536), record), 'receipt artifact is the extended record');
    const prefix = markerPrefix(h.context.artifacts.directory, h.job.operationId, NONCE), binding = parse(await readFile(prefix + '.binding.json'), 1048576), proof = parse(await readFile(prefix + '.proof.json'), 1048576);
    assert.equal(binding.checkId, CHECK_ID); assert.equal(binding.script, 'scripts/pass.sh'); assert.equal(binding.workspaceDir, h.attemptDir); assert.equal(typeof binding.pgid, 'number');
    assert.equal(same(binding.scriptDirectoryDigest, h.recorded.scriptDirectoryDigest) && same(binding.registryDigest, h.plan.registryDigest), true);
    assert.equal(same(proof.output, verified.output) && same(proof.receipt, verified.receipt), true);
    assert.equal(groupGone(Number(binding.pgid)), true, 'process group gone');
    const output = parse(trusted.outputBytes), observation = output.observation as Record<string, unknown>;
    assert.deepEqual(observation.exitCode, 0); assert.deepEqual(observation.exitSignal, null); assert.deepEqual(observation.timedOut, false);
    assert.deepEqual(observation.output, { metrics: { cases: 12, failed: 0 } }); assert.deepEqual(observation.outputError, null);
    assert.deepEqual(observation.stderrTail, ''); assert.deepEqual(observation.stderrTruncated, false);
    assert.deepEqual(output.disposition, { status: 'passed', reason: null, method: 'direct_script' });
    assert.equal(await overlayDigest(h.candidate, h.context.artifacts.directory), before, 'captured overlay byte-identical');
    await assertWorkspaceDiscarded(h);
    const again = await h.check.restore(h.job);
    assert.equal(same(again, verified), true, 'restore after a complete run re-attests the same evidence');
    assert.equal(h.operation().state, 'confirmed');
  } finally { await h.release(); }
});

test('a failing script settles failed/check_failed and returns its detail and stderr reason to the author', async () => {
  const h = await live({}, commandHandler({ script: 'scripts/fail.sh' }));
  try {
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.equal(verified.status, 'failed'); assert.equal(verified.reason, 'check_failed');
    const trusted = authenticatedLocalCheck(verified);
    assert.equal(trusted.evidence.spec.detail, 'case 7: expected 42, got 41');
    assert.equal(trusted.evidence.spec.observedStatus, 'failed'); assert.equal(trusted.evidence.spec.reason, 'check_failed');
    assert.equal(trusted.receipt.outcome, 'failed');
    const observation = parse(trusted.outputBytes).observation as Record<string, unknown>;
    assert.deepEqual(observation.exitCode, 1); assert.equal(String(observation.stderrTail), 'forge-evaluate: 2 of 12 cases failed\n');
    assert.equal(h.operation().state, 'confirmed');
    await assertWorkspaceDiscarded(h);
  } finally { await h.release(); }
});

test('a script that runs past timeoutMs settles failed/check_timeout with the process group gone', async () => {
  const h = await live({}, commandHandler({ script: 'scripts/sleep.sh', timeoutMs: 1500 }));
  try {
    const started = Date.now();
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.ok(Date.now() - started >= 1500, 'waited for the timeout');
    assert.equal(verified.status, 'failed'); assert.equal(verified.reason, 'check_timeout');
    const trusted = authenticatedLocalCheck(verified), observation = parse(trusted.outputBytes).observation as Record<string, unknown>;
    assert.deepEqual(observation.timedOut, true); assert.deepEqual(observation.exitCode, null); assert.equal(observation.exitSignal, 'SIGKILL');
    assert.deepEqual(observation.output, null);
    assert.ok(Number(observation.elapsedMs) >= 1500);
    const binding = parse(await readFile(markerPrefix(h.context.artifacts.directory, h.job.operationId, NONCE) + '.binding.json'), 1048576);
    assert.equal(groupGone(Number(binding.pgid)), true, 'process group gone');
    assert.equal(trusted.receipt.outcome, 'failed'); assert.equal(h.operation().state, 'confirmed');
    await assertWorkspaceDiscarded(h);
  } finally { await h.release(); }
});

test('aborting the signal kills the group, discards the workspace, settles the operation, and refuses CANCELLED or DEADLINE', async () => {
  const h = await live({}, commandHandler({ script: 'scripts/sleep.sh', timeoutMs: SIGNALED_EXIT }));
  try {
    const abort = new AbortController();
    const prefix = markerPrefix(h.context.artifacts.directory, h.job.operationId, NONCE);
    const running = h.check.run(h.job, abort.signal);
    const binding = await waitForMarker(prefix + '.binding.json', 10_000);
    abort.abort();
    await assert.rejects(() => running, error => failure(error) === 'CANCELLED');
    assert.equal(await exists(prefix + '.binding.json'), true);
    assert.equal(await exists(prefix + '.proof.json'), true);
    assert.equal(groupGone(Number(binding.pgid)), true);
    assert.equal(h.operation().state, 'confirmed');
    assert.equal(stateValue(h.context.store.inspect()).counts.unresolvedOperations, 0);
    await assertWorkspaceDiscarded(h);
    const settled = await h.check.restore(h.job);
    assert.equal(settled.status, 'blocked'); assert.equal(settled.reason, 'EVIDENCE_UNAVAILABLE');
    assert.equal(h.operation().state, 'confirmed');
  } finally { await h.release(); }

  const d = await live({}, commandHandler({ script: 'scripts/sleep.sh', timeoutMs: SIGNALED_EXIT }), 'run-local-check-deadline');
  try {
    const prefix = markerPrefix(d.context.artifacts.directory, d.job.operationId, NONCE);
    const running = d.check.run(d.job, d.cycle.deadline.abort.signal);
    const binding = await waitForMarker(prefix + '.binding.json', 10_000);
    d.cycle.deadline.stop('DEADLINE');
    await assert.rejects(() => running, error => failure(error) === 'DEADLINE');
    assert.equal(groupGone(Number(binding.pgid)), true);
    assert.equal(d.operation().state, 'confirmed');
    assert.equal(stateValue(d.context.store.inspect()).counts.unresolvedOperations, 0);
    await assertWorkspaceDiscarded(d);
  } finally { await d.release(); }
});

test('a controller killed between the binding and proof markers settles blocked/EVIDENCE_UNAVAILABLE, kills the group, discards the workspace and is never re-dispatched', async () => {
  // In-process crash injection, as benchmark-reconcile.test.ts does it: the controller's continuation is dead (its signal
  // reads aborted from then on, so every later step refuses and nothing else is killed), the child outlives it, the
  // binding is on disk, no proof exists, and the store lease has lapsed.
  const h = await live({}, commandHandler({ script: 'scripts/sleep.sh', timeoutMs: SIGNALED_EXIT }));
  let active: Authority | null = null;
  try {
    const dead = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const continuation = h.check.run(h.job, dead as unknown as AbortSignal).then(() => assert.fail('a dead controller cannot complete'), () => undefined);
    const prefix = markerPrefix(h.context.artifacts.directory, h.job.operationId, NONCE), binding = await waitForMarker(prefix + '.binding.json', 10_000);
    const pgid = Number(binding.pgid);
    assert.equal(typeof pgid, 'number'); assert.equal(groupGone(pgid), false, 'the sleeping script outlives its controller');
    assert.equal(await exists(h.attemptDir), true, 'the crash leaves the materialization behind');
    dead.aborted = true;
    stateValue(h.context.store.release(h.context.authority));
    const view = stateValue(h.context.store.inspect());
    assert.equal(h.operation().state, 'dispatch_uncertain');
    const recovery = stateValue(h.context.store.claim({ ownerId: 'controller.' + h.context.owner.nonce, expectedGeneration: view.owner.generation, expectedRevision: view.revision, mode: 'recovery' })).authority;
    const settled = await new LocalCheck(h.context.store, recovery, h.context.artifacts, h.plan, h.context.lock, () => h.bound.value, { runRoot: h.f.runRoot, cycle: null }).restore(h.job);
    assert.equal(settled.status, 'blocked'); assert.equal(settled.reason, 'EVIDENCE_UNAVAILABLE');
    const trusted = authenticatedLocalCheck(settled), spec = trusted.evidence.spec;
    assert.equal(spec.reason, 'EVIDENCE_UNAVAILABLE'); assert.equal(spec.method, 'direct_script'); assert.equal(spec.level, 'host_execution'); assert.equal(spec.observedStatus, 'blocked');
    assert.equal(trusted.receipt.outcome, 'failed'); assert.deepEqual(trusted.receiptRecord.scriptDigest, binding.scriptDigest); assert.equal(trusted.pgid, pgid);
    assert.deepEqual(parse(trusted.outputBytes).observation, { transport: 'interrupted', exitCode: null, exitSignal: null, timedOut: false, elapsedMs: 0, output: null, outputError: null, stderrTail: '', stderrTruncated: false });
    assert.equal(groupGone(pgid), true, 'recorded group killed');
    assert.equal(await exists(h.attemptDir), false, 'materialization discarded');
    await continuation;
    const confirmed = h.operation();
    assert.equal(confirmed.state, 'confirmed'); assert.ok(same(confirmed.reconciliation, trusted.receipt), 'store receipt equals the settled receipt');
    stateValue(h.context.store.release(recovery));
    const after = stateValue(h.context.store.inspect());
    active = stateValue(h.context.store.claim({ ownerId: 'controller.' + h.context.owner.nonce, expectedGeneration: after.owner.generation, expectedRevision: after.revision, mode: 'active' })).authority;
    await assert.rejects(() => new LocalCheck(h.context.store, active!, h.context.artifacts, h.plan, h.context.lock, () => h.bound.value, { runRoot: h.f.runRoot, cycle: h.cycle }).run(h.job, new AbortController().signal),
      error => failure(error) === 'RECOVERY_REQUIRED', 'the same operation is never dispatched twice');
    assert.equal(h.operation().state, 'confirmed');
    await assertWorkspaceDiscarded(h);
  } finally { await releaseCycle(h.cycle, h.context, active ?? h.context.authority).catch(() => undefined); await cleanupFixture(h.f); }
});

test('a script that tries to write under the read-only baseline is refused by file modes and the source repository stays clean', async () => {
  const h = await live({}, commandHandler({ script: 'scripts/write-outside-candidate.sh' }));
  try {
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.equal(verified.status, 'passed');
    assert.deepEqual(JSON.parse(JSON.stringify(authenticatedLocalCheck(verified).evidence.spec.metrics)), { created: 0, modified: 0, removed: 0 });
    const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: h.f.repository, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', timeout: 5000 });
    assert.equal(git(['status', '--porcelain']).trim(), '');
    await assertWorkspaceDiscarded(h);
  } finally { await h.release(); }
});

test('the child environment is exactly the F1 contract plus the configured env, with toolchain paths prepended to PATH', async () => {
  const h = await live({ extra: [{ path: 'tools/bin/tool.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] },
    commandHandler({ script: 'scripts/print-env.sh', env: { FORGEVO_KERNEL_ID: 'rmsnorm_0123456789abcdef' }, toolchainPaths: ['scripts', 'tools/bin'] }));
  process.env.LOOPWRIGHT_T3_SENTINEL = 'must-not-reach-the-child';
  try {
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.equal(verified.status, 'passed');
    const lines = (authenticatedLocalCheck(verified).evidence.spec.detail ?? '').split('\n').filter(line => line.length > 0);
    const env = new Map(lines.map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)] as const; }));
    const shellAdded = new Set(['PWD', 'SHLVL', '_']);
    assert.deepEqual([...env.keys()].filter(name => !shellAdded.has(name)).sort(), [...LOCAL_CHECK_ENV_NAMES, 'FORGEVO_KERNEL_ID'].sort());
    for (const [name, value] of Object.entries(LOCAL_CHECK_ENV_FIXED)) assert.equal(env.get(name), value, name);
    const baseDir = env.get('LOOPWRIGHT_BASE_DIR')!, candidateDir = env.get('LOOPWRIGHT_CANDIDATE_DIR')!, scratch = env.get('HOME')!;
    assert.equal(env.get('PATH'), [baseDir, 'scripts'].join('/') + ':' + [baseDir, 'tools/bin'].join('/') + ':' + LOCAL_CHECK_PATH_BASE);
    assert.equal(env.get('TMPDIR'), scratch); assert.ok(inside(scratch, h.attemptDir), 'scratch inside the attempt directory');
    assert.equal(candidateDir, join(h.attemptDir, 'candidate')); assert.ok(inside(env.get('LOOPWRIGHT_STAGED_DIR')!, h.attemptDir));
    assert.equal(env.get('LOOPWRIGHT_CHECK_OUT'), join(scratch, 'check-out.json'));
    assert.equal(env.get('LOOPWRIGHT_RUN_ID'), h.runId); assert.equal(env.get('LOOPWRIGHT_STEP_ID'), SLOT_ID); assert.equal(env.get('LOOPWRIGHT_CHECK_ID'), CHECK_ID);
    assert.equal(env.get('FORGEVO_KERNEL_ID'), 'rmsnorm_0123456789abcdef');
    assert.equal(env.has('LOOPWRIGHT_T3_SENTINEL'), false, 'process.env never reaches the child');
    assert.equal(JSON.stringify([...env]).includes(TOKEN), false);
  } finally { delete process.env.LOOPWRIGHT_T3_SENTINEL; await h.release(); }
});

test('generic tokens and vault secrets on stderr are scrubbed into the output artifact, while a vault secret in check-out is refused', async () => {
  const generic = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const echo = { path: 'scripts/echo-env.sh', content: '#!/bin/sh\nprintf \'generic=%s\\nvault=%s\\n\' "$GENERIC" "$LEAKED" >&2\nexit 0\n', executable: true } as const;
  const a = await live({ extra: [echo] }, commandHandler({ script: 'scripts/echo-env.sh', env: { GENERIC: generic, LEAKED: TOKEN } }));
  try {
    const verified = await a.check.run(a.job, new AbortController().signal);
    assert.equal(verified.status, 'passed');
    const bytes = authenticatedLocalCheck(verified).outputBytes;
    assert.ok(!Buffer.from(bytes).includes(generic), 'generic token scrubbed');
    assert.ok(!Buffer.from(bytes).includes(TOKEN), 'vault secret scrubbed from stderr');
    assert.equal((parse(bytes).observation as Record<string, unknown>).stderrTail, 'generic=[scrubbed]\nvault=[scrubbed]\n');
    await assertWorkspaceDiscarded(a);
  } finally { await a.release(); }
  const leakOut = { path: 'scripts/leak-out.sh', content: '#!/bin/sh\nprintf \'{"detail":"%s"}\\n\' "$LEAKED" > "$LOOPWRIGHT_CHECK_OUT"\nexit 0\n', executable: true } as const;
  const b = await live({ extra: [leakOut] }, commandHandler({ script: 'scripts/leak-out.sh', env: { LEAKED: TOKEN } }));
  try {
    await assert.rejects(() => b.check.run(b.job, new AbortController().signal), error => failure(error) === 'CONFIG_CREDENTIAL_INVALID');
    assert.equal(b.operation().state, 'dispatch_uncertain');
    const names = await readdir(b.context.artifacts.directory);
    assert.equal(names.some(name => /^local-check-(?:output|receipt)-/.test(name)), false, 'no evidence written');
    const settled = await b.check.restore(b.job);
    assert.equal(settled.status, 'blocked'); assert.equal(settled.reason, 'EVIDENCE_UNAVAILABLE');
    const again = await b.check.restore(b.job);
    assert.equal(same(again, settled), true, 'second restore on settled interrupted proof succeeds idempotently');
    for (const ref of [settled.output, settled.receipt]) assert.equal(Buffer.from(await b.context.artifacts.read(ref, LOCAL_CHECK_OUTPUT_BYTES)).includes(TOKEN), false);
    assert.ok(!(await readFile(markerPrefix(b.context.artifacts.directory, b.job.operationId, NONCE) + '.binding.json', 'utf8')).includes(TOKEN));
    await assertWorkspaceDiscarded(b);
  } finally { await b.release(); }
});

test('exit 0 without an output file passes with no detail, and an invalid output file settles blocked with the parser code recorded', async () => {
  const a = await live({ extra: [{ path: 'scripts/no-out.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] }, commandHandler({ script: 'scripts/no-out.sh' }));
  try {
    const verified = await a.check.run(a.job, new AbortController().signal);
    assert.equal(verified.status, 'passed');
    const spec = authenticatedLocalCheck(verified).evidence.spec;
    assert.equal(spec.detail, undefined); assert.equal(spec.metrics, undefined); assert.equal(spec.findings, undefined);
    assert.deepEqual((parse(authenticatedLocalCheck(verified).outputBytes).observation as Record<string, unknown>).output, null);
  } finally { await a.release(); }
  const b = await live({ extra: [{ path: 'scripts/bad-out.sh', content: '#!/bin/sh\nprintf \'%s\\n\' \'{"passed":true}\' > "$LOOPWRIGHT_CHECK_OUT"\nexit 0\n', executable: true }] }, commandHandler({ script: 'scripts/bad-out.sh' }));
  try {
    const verified = await b.check.run(b.job, new AbortController().signal);
    assert.equal(verified.status, 'blocked'); assert.equal(verified.reason, 'EVIDENCE_UNAVAILABLE');
    const observation = parse(authenticatedLocalCheck(verified).outputBytes).observation as Record<string, unknown>;
    assert.deepEqual(observation.exitCode, 0); assert.deepEqual(observation.output, null);
    assert.deepEqual(observation.outputError, { code: 'FIELD_UNKNOWN', path: '/passed' });
    assert.equal(authenticatedLocalCheck(verified).receipt.outcome, 'failed');
    assert.equal(b.operation().state, 'confirmed');
  } finally { await b.release(); }
});

test('refusals before the intent leave no operation and discard the workspace: non-executable script, unprotected directory, digest mismatch, missing toolchain path', async () => {
  const cases: { readonly name: string; readonly options: LocalCheckFixtureOptions; readonly handler: Handler; readonly code: string; readonly recorded?: Digest }[] = [
    { name: 'non-executable script', options: { extra: [{ path: 'scripts/noexec.sh', content: '#!/bin/sh\nexit 0\n' }] }, handler: commandHandler({ script: 'scripts/noexec.sh' }), code: 'CONFIG_REFERENCE' },
    { name: 'missing shebang script', options: { extra: [{ path: 'scripts/noshebang.sh', content: 'exit 0\n', executable: true }] }, handler: commandHandler({ script: 'scripts/noshebang.sh' }), code: 'CONFIG_REFERENCE' },
    { name: 'single-file scope protection', options: { protected: ['scripts/pass.sh'] }, handler: commandHandler(), code: 'CONFIG_SCHEMA' },
    { name: 'unprotected sibling', options: { protected: ['scripts/*.sh'], extra: [{ path: 'scripts/README.md', content: 'operator notes\n' }] }, handler: commandHandler(), code: 'CONFIG_SCHEMA' },
    { name: 'digest mismatch', options: {}, handler: commandHandler(), code: 'CONFIG_REFERENCE', recorded: hash('not-the-admitted-directory') },
    { name: 'missing toolchain path', options: {}, handler: commandHandler({ toolchainPaths: ['missing/bin'] }), code: 'CONFIG_REFERENCE' },
  ];
  for (const c of cases) {
    const h = await live(c.options, c.handler, 'run-local-check-' + c.name.replace(/[^a-z]+/g, '-'));
    try {
      const job = c.recorded ? prepareLocalCheck(h.plan, h.context.lock, SLOT_ID, h.candidate, 0, NONCE, { scriptDirectoryDigest: c.recorded }) : h.job;
      await assert.rejects(() => h.check.run(job, new AbortController().signal), error => failure(error) === c.code, c.name);
      const stored = h.operationRaw();
      assert.equal(stored.ok, false, c.name + ': no operation'); if (stored.ok) throw new Error('unreachable');
      assert.equal(stored.error.code, 'RECORD_NOT_FOUND', c.name);
      await assertWorkspaceDiscarded(h);
    } finally { await h.release(); }
  }
});

test('prepareLocalCheck refuses parameter violations before any I/O with CONFIG_SCHEMA', async () => {
  const h = await live();
  try {
    const bad = [
      commandHandler({ env: { PATH: '/x' } }), commandHandler({ env: { HOME: '/x' } }), commandHandler({ env: { LOOPWRIGHT_X: '1' } }), commandHandler({ env: { lowercase: '1' } }),
      commandHandler({ timeoutMs: 999 }), commandHandler({ timeoutMs: 3_600_001 }), commandHandler({ args: ['a\0b'] }), commandHandler({ args: Array.from({ length: 65 }, () => 'x') }),
      commandHandler({ script: '../escape.sh' }), commandHandler({ script: '/abs.sh' }), commandHandler({ toolchainPaths: ['../up'] }), commandHandler({ toolchainPaths: Array.from({ length: 33 }, () => 'scripts') }),
    ];
    for (const handler of bad) {
      const plan = { ...h.plan, verifierSlots: [...h.plan.verifierSlots.filter(slot => slot.id !== SLOT_ID), { id: SLOT_ID, checkId: CHECK_ID, implicit: null, handler }] };
      assert.throws(() => prepareLocalCheck(plan, h.context.lock, SLOT_ID, h.candidate, 0, NONCE, h.recorded), error => failure(error) === 'CONFIG_SCHEMA', JSON.stringify(handler.parameters));
    }
    assert.throws(() => prepareLocalCheck(h.plan, h.context.lock, SLOT_ID, h.candidate, 0, 'short', h.recorded), error => failure(error) === 'ARTIFACT_INVALID');
    assert.throws(() => prepareLocalCheck(h.plan, h.context.lock, 'check.tests', h.candidate, 0, NONCE, h.recorded), error => failure(error) === 'CAPABILITY_UNSUPPORTED');
    assert.throws(() => prepareLocalCheck(h.plan, h.context.lock, SLOT_ID, h.candidate, h.plan.capacity.V, NONCE, h.recorded), error => failure(error) === 'CONFIG_SCHEMA');
  } finally { await h.release(); }
});

test('localCheckScriptDirectoryDigest is order-independent over entries and bound to content', async () => {
  const { localCheckScriptDirectoryDigest } = await import('../src/local-check.js');
  const entries = [{ path: 'scripts/a.sh', mode: '100755' as const, byteLength: 3, sha256: 'a'.repeat(64) }, { path: 'scripts/b.sh', mode: '100644' as const, byteLength: 4, sha256: 'b'.repeat(64) }];
  assert.deepEqual(localCheckScriptDirectoryDigest(entries), localCheckScriptDirectoryDigest([...entries].reverse()));
  assert.equal(same(localCheckScriptDirectoryDigest(entries), localCheckScriptDirectoryDigest([{ ...entries[0]!, sha256: 'c'.repeat(64) }, entries[1]!])), false);
});

test('stderr rolling tail caps memory at 16 KiB across multi-chunk floods and readLocalCheckScriptDirectory / toolchainPaths reject symlinks', async () => {
  const floodScript = {
    path: 'scripts/stderr-flood.sh',
    content: '#!/bin/sh\ni=0\nwhile [ "$i" -lt 64 ]; do\n  printf \'%01023d\\n\' "$i" >&2\n  i=$((i + 1))\ndone\nprintf \'TAIL-MARKER-END\\n\' >&2\nexit 0\n',
    executable: true,
  } as const;
  const h = await live({ extra: [floodScript] }, commandHandler({ script: 'scripts/stderr-flood.sh' }), 'run-stderr-tail');
  try {
    const verified = await h.check.run(h.job, new AbortController().signal);
    assert.equal(verified.status, 'passed');
    const observation = parse(authenticatedLocalCheck(verified).outputBytes).observation as Record<string, unknown>;
    assert.equal(observation.stderrTruncated, true);
    const tail = String(observation.stderrTail);
    assert.equal(Buffer.byteLength(tail, 'utf8'), LOCAL_CHECK_STDERR_BYTES);
    assert.ok(tail.endsWith('TAIL-MARKER-END\n'));

    // Symlink checks on baseline tree reader: symlinked script, symlinked sibling, symlinked parent dir
    const symRoot = join(h.f.root, 'symlink-baseline');
    await mkdir(join(symRoot, 'scripts'), { recursive: true, mode: 0o700 });
    await writeFile(join(symRoot, 'real.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await symlink(join(symRoot, 'real.sh'), join(symRoot, 'scripts', 'pass.sh'));
    await assert.rejects(() => readLocalCheckScriptDirectory(symRoot, 'scripts/pass.sh'), error => failure(error) === 'ARTIFACT_INVALID');

    const sibRoot = join(h.f.root, 'sibling-link-baseline');
    await mkdir(join(sibRoot, 'scripts'), { recursive: true, mode: 0o700 });
    await writeFile(join(sibRoot, 'scripts', 'pass.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await symlink(join(symRoot, 'real.sh'), join(sibRoot, 'scripts', 'helper-link.sh'));
    await assert.rejects(() => readLocalCheckScriptDirectory(sibRoot, 'scripts/pass.sh'), error => failure(error) === 'ARTIFACT_INVALID');

    const parentLinkRoot = join(h.f.root, 'parent-link-baseline');
    await mkdir(parentLinkRoot, { recursive: true, mode: 0o700 });
    await symlink(join(symRoot, 'scripts'), join(parentLinkRoot, 'scripts'));
    await assert.rejects(() => readLocalCheckScriptDirectory(parentLinkRoot, 'scripts/pass.sh'), error => failure(error) === 'ARTIFACT_INVALID');
  } finally { await h.release(); }

  // Symlinked toolchainPaths (in a v2 git baseline carrying a 120000 symlink or a regular file in place of a toolchain directory) are refused before putIntent
  const symRun = await live({ extra: [{ path: 'tools/bin/tool.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] },
    commandHandler({ toolchainPaths: ['tools/bin'] }), 'run-symlink-toolchain');
  try {
    const fileAsToolchain = commandHandler({ toolchainPaths: ['scripts/pass.sh'] });
    const planWithFileToolchain = { ...symRun.plan, verifierSlots: [...symRun.plan.verifierSlots.filter(s => s.id !== SLOT_ID), { id: SLOT_ID, checkId: CHECK_ID, implicit: null, handler: fileAsToolchain }] };
    const badJob = prepareLocalCheck(planWithFileToolchain, symRun.context.lock, SLOT_ID, symRun.candidate, 0, NONCE, symRun.recorded);
    const badCheck = new LocalCheck(symRun.context.store, symRun.context.authority, symRun.context.artifacts, planWithFileToolchain, symRun.context.lock, () => symRun.bound.value, { runRoot: symRun.f.runRoot, cycle: symRun.cycle });
    await assert.rejects(() => badCheck.run(badJob, new AbortController().signal), error => failure(error) === 'CONFIG_REFERENCE');
    assert.equal(symRun.context.store.getOperation(badJob.operationId).ok, false);
    await assertWorkspaceDiscarded(symRun);
  } finally { await symRun.release(); }
});
