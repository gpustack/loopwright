import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, lstat, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { bindSubject } from '@loopwright/core';
import { reopenLocalRun, type Authority } from '@loopwright/state';
import { cycleFixture, commandCheckFixture, COMMAND_CHECK_ID } from './scheduling-fixtures.js';
import { attemptDirectory, cleanupFixture, exists, groupGone, markerPrefix, releaseCycle, waitForMarker } from './local-check-fixtures.js';
import { createCycle, Cycle, type CycleContext, type RunDescriptor } from '../src/controller.js';
import { recordedLocalCheck } from '../src/compile.js';
import { ControllerFailure } from '../src/errors.js';
import { inspectRun, resumeCycle, runCycle } from '../src/index.js';
import { prepareLocalCheck } from '../src/local-check.js';
import { reconcileInterruptedOperations } from '../src/recovery.js';
import { setFixture } from './progress-fixtures.js';
import { hash } from '../src/schema.js';
import { canonical } from '../src/schema.js';
import { stateValue } from '../src/storage.js';
import { prepareVerification, Verifier } from '../src/verification.js';
import type { ControllerProgress } from '../src/types.js';
const COMMAND_SLOT_ID = 'check.' + COMMAND_CHECK_ID;
async function setup(valid = true) {
  const f = await cycleFixture(valid), input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'resume-cycle' };
  const context = await createCycle(input, {}), original = stateValue(context.store.inspect());
  return { f, input, context, original };
}
async function release(context: CycleContext) {
  stateValue(context.store.release(context.authority)); stateValue(context.store.close()); await context.owner.release();
}
async function bootstrap(context: CycleContext) {
  const manifest = await context.artifacts.json('manifest', context.source.manifest, 32768), subject = bindSubject(context.lock, context.source.manifest); assert.ok(subject.ok); if (!subject.ok) throw new Error('fixture');
  const draft: Omit<ControllerProgress, 'sequence' | 'previous' | 'stage'> & { stage: Omit<ControllerProgress['stage'], 'consumed' | 'watermarks'> } = {
    version: 2, runId: context.lock.spec.runId, lockHash: context.lock.spec.lockHash, stage: { kind: 'bootstrap', phase: 'bootstrap', capacity: context.plan.capacity },
    nodes: context.plan.orderedDAG.map(node => ({ id: node.id, state: 'pending' })), attempts: [], nativeCheckpoints: [], submission: null, publication: { status: 'idle', operationId: null, receipt: null },
    candidate: { manifest, digest: subject.value.candidateDigest, generation: 0, workspace: context.source.workspace, privateSession: null }, failures: [], verifierReceipts: [], verifierRefusals: [], eventSequence: 0, terminalIntent: null,
  };
  return context.progress.publish(draft, 'bootstrap');
}
for (const valid of [true, false]) for (const boundary of ['not_started', 'bootstrap', 'verifier_pre', 'verifier_receipt'] as const) test('recovery: public resume continues original ' + boundary + ' valid=' + valid + ' without replacement state or replay', async () => {
  const { input, context, original } = await setup(valid); let head = boundary === 'not_started' ? null : await bootstrap(context);
  if (boundary.startsWith('verifier_')) {
    const slot = context.plan.verifierSlots[0]!, nonce = randomBytes(16).toString('hex');
    const candidate = { manifest: context.source.manifest, ref: head!.progress.candidate.manifest, files: context.source.artifacts };
    const job = prepareVerification(context.plan, context.lock, slot.id, candidate, candidate, 0, nonce);
    head = await context.progress.publish({ ...head!.progress, stage: { ...head!.progress.stage, kind: 'verifier_pre' }, verifierReceipts: [{ slot: slot.id, generation: 0, operationId: job.operationId, producerNonce: nonce, output: null, receipt: null }] }, 'verify.0.0.pre');
    if (boundary === 'verifier_receipt') await new Verifier(context.store, context.authority, context.artifacts, context.plan, context.lock, () => head!.checkpoint.subject).run(job, new AbortController().signal);
  }
  await release(context);
  const result = await resumeCycle(input); assert.ok(result.ok, JSON.stringify(result)); if (!result.ok) return;
  assert.equal(result.value.kind, 'result', JSON.stringify(result)); if (result.value.kind !== 'result') return;
  assert.equal(result.value.result.spec.status, valid ? 'completed' : 'failed'); assert.deepEqual(result.value.secondary, []);
  const store = stateValue(reopenLocalRun(context.descriptor.identity));
  try { const view = stateValue(store.inspect()); assert.deepEqual(view.clock.basis, original.clock.basis); assert.equal(view.counts.requests, 0); assert.equal(view.counts.operations, 3); assert.equal(view.counts.checkpoints, 10); assert.equal(view.owner.mode, null); }
  finally { stateValue(store.close()); }
});
test('recovery: live controller refuses public resume before any state mutation', async () => {
  const { input, context, original } = await setup();
  try { const result = await resumeCycle(input); assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, 'OWNER_BUSY'); assert.deepEqual(stateValue(context.store.inspect()).ledger, original.ledger); }
  finally { await release(context); }
});
test('recovery: completed terminal resume retains result and every checkpoint without another verifier or event', async () => {
  const f = await cycleFixture(true), input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'terminal-run' };
  const first = await runCycle(input); assert.ok(first.ok); if (!first.ok) return;
  const result = await resumeCycle(input); assert.ok(result.ok, JSON.stringify(result)); if (!result.ok) return; assert.equal(canonical(result.value), canonical(first.value));
  const descriptor = JSON.parse(await readFile(join(f.runRoot, 'terminal-run', 'run.json'), 'utf8'));
  const store = stateValue(reopenLocalRun(descriptor.identity)); try { const view = stateValue(store.inspect()); assert.equal(view.counts.checkpoints, 10); assert.equal(view.counts.operations, 3); assert.equal(view.counts.requests, 0); } finally { stateValue(store.close()); }
});
for (const damage of ['source', 'missing_state', 'descriptor'] as const) test('recovery: ' + damage + ' refuses retained execution without creating a replacement', async () => {
  const { input, context } = await setup(); await bootstrap(context); await release(context);
  if (damage === 'source') await writeFile(join(context.artifacts.directory, context.source.inventory.name), '{}', { mode: 0o600 });
  if (damage === 'missing_state') await rename(join(context.directory, 'state'), join(context.directory, 'state.retained'));
  if (damage === 'descriptor') await writeFile(join(context.directory, 'run.json'), JSON.stringify({ ...context.descriptor, repository: join(context.directory, 'different') }), { mode: 0o600 });
  const result = await resumeCycle(input); assert.equal(result.ok, false, JSON.stringify(result));
  if (damage === 'missing_state') assert.equal(await lstat(join(context.directory, 'state')).then(() => true, () => false), false);
});

test('recovery: unresolved original operation blocks public resume without an effect replay or allowance reset', async () => {
  const { input, context } = await setup(); await bootstrap(context);
  stateValue(context.store.putIntent(context.authority, { operationId: 'original-uncertain', nodeId: 'verify', attemptId: 'original-attempt', effect: 'read_only', requestDigest: hash('no physical worker in this journal window test'), targetIdentity: 'synthetic-dispatch-window' }));
  stateValue(context.store.authorizeOperationDispatch(context.authority, 'original-uncertain')); const before = stateValue(context.store.inspect()); await release(context);
  const result = await resumeCycle(input); assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, 'RECOVERY_REQUIRED');
  const store = stateValue(reopenLocalRun(context.descriptor.identity)); try { const after = stateValue(store.inspect()); assert.deepEqual(after.clock.basis, before.clock.basis); assert.deepEqual(after.ledger, before.ledger); assert.deepEqual(after.counts, before.counts); } finally { stateValue(store.close()); }
});
test('recovery: original work cutoff finalizes expired within its retained drain reserve', async () => {
  const f = await cycleFixture(true); setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'wallTimeMs'], 120001); await f.save(); const loaded = await f.load(); assert.ok(loaded.ok); if (!loaded.ok) return;
  const input = { configuration: loaded.value, repository: f.repository, runRoot: f.runRoot, runId: 'cutoff-run' }, context = await createCycle(input, {}); await bootstrap(context); const original = stateValue(context.store.inspect()); await release(context);
  const result = await resumeCycle(input); assert.ok(result.ok, JSON.stringify(result)); if (!result.ok || result.value.kind !== 'result') return; assert.equal(result.value.result.spec.status, 'expired');
  const store = stateValue(reopenLocalRun(context.descriptor.identity)); try { const after = stateValue(store.inspect()); assert.equal(after.counts.operations, 0); assert.deepEqual(after.clock.basis, original.clock.basis); } finally { stateValue(store.close()); }
});
test('recovery: operator cancellation revokes new verifier dispatch then returns accounted cancellation', async () => {
  const f = await cycleFixture(true), abort = new AbortController(); const result = await runCycle({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'cancel-run', signal: abort.signal, onEvent: async event => { if (event.stage === 'verification') abort.abort(); } });
  assert.ok(result.ok, JSON.stringify(result)); if (!result.ok) return; assert.equal(result.value.kind, 'result', JSON.stringify(result)); if (result.value.kind === 'result') assert.equal(result.value.result.spec.status, 'cancelled');
});

test('recovery: a command.v1 operation left with a binding marker and no proof marker settles blocked/EVIDENCE_UNAVAILABLE through the controller, kills the group, discards the workspace, and is never re-dispatched', async () => {
  const SIGNALED_EXIT = 400_000; // above any test wait, below the budget fit (drainReserveMs 120000 + timeoutMs <= wallTimeMs 600000)
  // Part 1: the controller's recovery wiring (reconcileInterruptedOperations) against a live child, as the module test does it in-process.
  {
    const f = await commandCheckFixture({ script: 'scripts/sleep.sh', parameters: { timeoutMs: SIGNALED_EXIT } }), input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'resume-command-live' };
    const context = await createCycle(input, {}), original = stateValue(context.store.inspect());
    let recovery: Authority | null = null;
    try {
      const head = await bootstrap(context), cycle = new Cycle(context, head);
      const slot = context.plan.verifierSlots.find(item => item.handler.implementation === 'command.v1')!, ordinal = context.plan.verifierSlots.indexOf(slot), nonce = randomBytes(16).toString('hex');
      const candidate = { manifest: context.source.manifest, ref: head.progress.candidate.manifest, files: context.source.artifacts, baselineProofs: context.source.baselineProofs };
      const job = prepareLocalCheck(context.plan, context.lock, slot.id, candidate, 0, nonce, recordedLocalCheck(slot));
      const crashed = await context.progress.publish({ ...head.progress, stage: { ...head.progress.stage, kind: 'verifier_pre' }, verifierReceipts: [{ slot: slot.id, generation: 0, operationId: job.operationId, producerNonce: nonce, output: null, receipt: null }] }, `verify.0.${ordinal}.pre`);
      const dead = { aborted: false, addEventListener() {}, removeEventListener() {} };
      const continuation = cycle.localCheck.run(job, dead as unknown as AbortSignal).then(() => assert.fail('a dead controller cannot complete'), () => undefined);
      const prefix = markerPrefix(context.artifacts.directory, job.operationId, nonce), binding = await waitForMarker(prefix + '.binding.json', 10_000), pgid = Number(binding.pgid);
      assert.equal(groupGone(pgid), false, 'the sleeping script outlives its controller'); assert.equal(await exists(prefix + '.proof.json'), false);
      const attemptDir = String(binding.workspaceDir); assert.equal(await exists(attemptDir), true, 'the crash leaves the materialization behind');
      dead.aborted = true;
      stateValue(context.store.release(context.authority));
      const view = stateValue(context.store.inspect()); assert.equal(stateValue(context.store.getOperation(job.operationId)).state, 'dispatch_uncertain');
      recovery = stateValue(context.store.claim({ ownerId: 'controller.' + context.owner.nonce, expectedGeneration: view.owner.generation, expectedRevision: view.revision, mode: 'recovery' })).authority;
      await reconcileInterruptedOperations({ ...context, authority: recovery }, crashed, candidate, original.storeId);
      await continuation;
      const settled = stateValue(context.store.getOperation(job.operationId));
      assert.equal(settled.state, 'confirmed'); assert.equal(settled.reconciliation?.outcome, 'failed'); assert.equal(settled.reconciliation?.evidence.producerId, 'loopwright.local-check.v1');
      assert.equal(groupGone(pgid), true, 'recorded group killed'); assert.equal(await exists(attemptDir), false, 'materialization discarded');
      assert.equal(await exists(prefix + '.proof.json'), true, 'the settlement wrote its proof');
      assert.equal(stateValue(context.store.inspect()).counts.operations, 1, 'the dispatched operation is settled, never re-dispatched');
      const receiptRow = [...(await context.progress.read())!.progress.verifierReceipts].find(row => row.slot === slot.id)!;
      assert.equal(receiptRow.receipt, null, 'settlement records the store receipt; the progress row is closed when the cycle resumes');
    } finally {
      await releaseCycle(new Cycle(context), context, recovery ?? context.authority).catch(() => undefined); await cleanupFixture(f);
    }
  }
  // Part 2: the public resume after the controller died between the markers; the crashed continuation has let go of the owner.
  {
    const later = { path: 'scripts/exit-later.sh', content: '#!/bin/sh\nsleep 0.3\nexit 0\n', executable: true } as const;
    const f = await commandCheckFixture({ script: 'scripts/exit-later.sh', extra: [later] }), input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'resume-command-crash' };
    const context = await createCycle(input, {});
    let released = false;
    try {
      const head = await bootstrap(context), cycle = new Cycle(context, head);
      const slot = context.plan.verifierSlots.find(item => item.handler.implementation === 'command.v1')!, ordinal = context.plan.verifierSlots.indexOf(slot), nonce = randomBytes(16).toString('hex');
      const candidate = { manifest: context.source.manifest, ref: head.progress.candidate.manifest, files: context.source.artifacts, baselineProofs: context.source.baselineProofs };
      const job = prepareLocalCheck(context.plan, context.lock, slot.id, candidate, 0, nonce, recordedLocalCheck(slot));
      await context.progress.publish({ ...head.progress, stage: { ...head.progress.stage, kind: 'verifier_pre' }, verifierReceipts: [{ slot: slot.id, generation: 0, operationId: job.operationId, producerNonce: nonce, output: null, receipt: null }] }, `verify.0.${ordinal}.pre`);
      const dead = { aborted: false, addEventListener() {}, removeEventListener() {} };
      const continuation = cycle.localCheck.run(job, dead as unknown as AbortSignal).then(() => assert.fail('a dead controller cannot complete'), error => { assert.equal(error instanceof ControllerFailure ? error.diagnostic.code : String(error), 'AUTHORITY_REFUSED'); });
      const prefix = markerPrefix(context.artifacts.directory, job.operationId, nonce); await waitForMarker(prefix + '.binding.json', 10_000);
      dead.aborted = true;
      stateValue(context.store.release(context.authority));
      released = true;
      await continuation; assert.equal(await exists(prefix + '.proof.json'), false, 'no proof without a live controller');
      assert.equal(stateValue(context.store.getOperation(job.operationId)).state, 'dispatch_uncertain');
      await cycle.deadline.dispose(); await cycle.events.close();
    } finally { if (!released) stateValue(context.store.release(context.authority)); stateValue(context.store.close()); await context.owner.release(); }
    try {
      const result = await resumeCycle(input);
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(result.value.kind, 'result', JSON.stringify(result));
      if (result.value.kind !== 'result') assert.fail(JSON.stringify(result));
      assert.equal(result.value.result.spec.status, 'blocked');
      const row = result.value.result.spec.verification.spec.required.find(item => item.checkId === COMMAND_CHECK_ID)!;
      assert.equal(row.status, 'blocked'); assert.equal(row.detail, 'EVIDENCE_UNAVAILABLE');
      const observations = JSON.parse(await readFile(join(f.runRoot, input.runId, 'artifacts', result.value.observations!.name), 'utf8')) as { readonly verifierMatrix: readonly { readonly slotId: string; readonly status: string; readonly reason: string | null }[] };
      assert.deepEqual(observations.verifierMatrix.find(item => item.slotId === COMMAND_SLOT_ID), { slotId: COMMAND_SLOT_ID, checkId: COMMAND_CHECK_ID, status: 'blocked', reason: 'EVIDENCE_UNAVAILABLE', implicit: null });
      const descriptor = JSON.parse(await readFile(join(f.runRoot, input.runId, 'run.json'), 'utf8')) as RunDescriptor, store = stateValue(reopenLocalRun(descriptor.identity));
      try {
        const operations = stateValue(store.listOperations({ limit: 100, cursor: null })).items;
        const dispatched = operations.filter(operation => operation.intent.targetIdentity.startsWith('command:'));
        assert.equal(dispatched.length, 1, 'one command.v1 operation ever'); assert.equal(dispatched[0]!.state, 'confirmed');
        assert.ok(operations.every(operation => operation.state === 'confirmed' && operation.intent.effect === 'read_only'));
      } finally { stateValue(store.close()); }
      const inspected = await inspectRun({ runRoot: f.runRoot, runId: input.runId });
      assert.ok(inspected.ok);
      assert.deepEqual(await readdir(join(f.runRoot, 'workspaces', input.runId)), [], 'no workspace leftovers');
    } finally { await cleanupFixture(f); }
  }
  // Part 3: crash after authorizeOperationDispatch and workspace materialization, BEFORE .binding.json is written.
  {
    const f = await commandCheckFixture({ script: 'scripts/pass.sh' }), input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'resume-command-no-binding' };
    const context = await createCycle(input, {});
    try {
      const head = await bootstrap(context);
      const slot = context.plan.verifierSlots.find(item => item.handler.implementation === 'command.v1')!, ordinal = context.plan.verifierSlots.indexOf(slot), nonce = randomBytes(16).toString('hex');
      const candidate = { manifest: context.source.manifest, ref: head.progress.candidate.manifest, files: context.source.artifacts, baselineProofs: context.source.baselineProofs };
      const job = prepareLocalCheck(context.plan, context.lock, slot.id, candidate, 0, nonce, recordedLocalCheck(slot));
      await context.progress.publish({ ...head.progress, stage: { ...head.progress.stage, kind: 'verifier_pre' }, verifierReceipts: [{ slot: slot.id, generation: 0, operationId: job.operationId, producerNonce: nonce, output: null, receipt: null }] }, `verify.0.${ordinal}.pre`);
      const attemptId = 'check.' + hash(job.operationId + '\0' + nonce).hex.slice(0, 40);
      const workspaceDir = attemptDirectory(f.runRoot, input.runId, attemptId);
      await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
      await mkdir(join(workspaceDir, 'baseline'), { mode: 0o500 });
      const target = 'command:' + slot.id + ':0:' + head.checkpoint.subject.candidateDigest.hex;
      stateValue(context.store.putIntent(context.authority, { operationId: job.operationId, nodeId: context.plan.orderedDAG[0]!.id, attemptId, effect: 'read_only', requestDigest: job.requestDigest, targetIdentity: target }));
      stateValue(context.store.authorizeOperationDispatch(context.authority, job.operationId));
      const prefix = markerPrefix(context.artifacts.directory, job.operationId, nonce);
      assert.equal(await exists(prefix + '.binding.json'), false);
      assert.equal(await exists(prefix + '.proof.json'), false);
    } finally {
      await release(context);
    }
    try {
      const result = await resumeCycle(input);
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(result.value.kind, 'result', JSON.stringify(result));
      if (result.value.kind !== 'result') assert.fail(JSON.stringify(result));
      assert.equal(result.value.result.spec.status, 'blocked');
      const row = result.value.result.spec.verification.spec.required.find(item => item.checkId === COMMAND_CHECK_ID)!;
      assert.equal(row.status, 'blocked'); assert.equal(row.detail, 'EVIDENCE_UNAVAILABLE');
      const inspectOut = join(f.root, 'inspect-no-binding');
      const inspected = await inspectRun({ runRoot: f.runRoot, runId: input.runId, output: inspectOut });
      assert.ok(inspected.ok);
      const receipts = JSON.parse(await readFile(join(inspectOut, 'verifier-receipts.json'), 'utf8')) as { readonly entries: readonly { readonly slot: string; readonly receipt: { readonly scriptDigest: unknown } | null }[] };
      const cmdReceipt = receipts.entries.find(item => item.slot === COMMAND_SLOT_ID);
      assert.equal(cmdReceipt?.receipt?.scriptDigest, null, 'missing binding settles with scriptDigest: null');
      assert.deepEqual(await readdir(join(f.runRoot, 'workspaces', input.runId)), [], 'no workspace leftovers');
    } finally { await cleanupFixture(f); }
  }
});
