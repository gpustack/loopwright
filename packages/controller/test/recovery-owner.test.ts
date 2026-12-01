import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, open, readFile, readdir, writeFile, lstat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reopenLocalRun, type Authority, type RunView } from '@loopwright/state';
import { configurationFixture } from './config-fixtures.js';
import { retainedFixture, setFixture } from './progress-fixtures.js';
import { createCycle, Cycle } from '../src/controller.js';
import { ControllerOwner, processBirth, bootIdentity } from '../src/ownership.js';
import { ProgressStore } from '../src/progress.js';
import { reconcileInterruptedOperations, resumeCycle } from '../src/recovery.js';
import { stateValue } from '../src/storage.js';
import { GIT_ENVIRONMENT } from '../src/git-reader.js';
import { canonical, hash } from '../src/schema.js';
import { ControllerFailure } from '../src/errors.js';

function message(child: ChildProcess, expected: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('fixture timeout')); }, 5000);
    const received = (raw: Record<string, unknown>) => { if (raw.type === expected) { cleanup(); resolve(raw); } else { cleanup(); reject(new Error('unexpected fixture message')); } };
    const ended = () => { cleanup(); reject(new Error('fixture exited')); };
    function cleanup() { clearTimeout(timer); child.off('message', received); child.off('exit', ended); }
    child.once('message', received); child.once('exit', ended);
  });
}
test('a real live owner blocks past S02 lease expiry, then proven child death permits serialized same-boot recovery', async () => {
  const f = await retainedFixture(1, 3, 2, 1000), nonce = randomBytes(16).toString('hex'); let child: ChildProcess | null = null, recovered: ControllerOwner | null = null;
  try {
    const first = await f.progress.publish(f.draft, 'bootstrap'), original = stateValue(f.store.inspect());
    await writeFile(join(f.directory, 'setup-parent-owner.ndjson'), await readFile(f.owner.path), { mode: 0o600 });
    stateValue(f.store.release(f.authority)); stateValue(f.store.close()); await f.owner.release();
    const setup = join(f.directory, 'crash-fixture-intent.json'); await writeFile(setup, canonical({ version: 1, nonce, parentPid: process.pid, parentBirth: await processBirth(process.pid), boot: await bootIdentity(), module: 'fixtures/controller-process.js', directory: f.directory }), { mode: 0o600 });
    const setupFile = await open(setup, 'r'); try { await setupFile.sync(); } finally { await setupFile.close(); }
    child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/controller-process.js', import.meta.url))], { env: GIT_ENVIRONMENT, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child!.once('exit', (code, signal) => resolve({ code, signal })));
    const ready = await message(child, 'ready'); assert.equal(ready.pid, child.pid); const birth = await processBirth(child.pid!); assert.ok(birth);
    await writeFile(join(f.directory, 'crash-fixture-started.json'), canonical({ version: 1, nonce, pid: child.pid, birth, boot: await bootIdentity() }), { mode: 0o600 });
    const startedFile = await open(join(f.directory, 'crash-fixture-started.json'), 'r'); try { await startedFile.sync(); } finally { await startedFile.close(); }
    const owned = message(child, 'owned'); child.send({ nonce, directory: f.directory, planDigest: f.plan.planDigest, identity: f.identity });
    const live = await owned; assert.equal(live.nonce, nonce); assert.equal(live.pid, child.pid); assert.equal(live.birth, birth);
    await writeFile(join(f.directory, 'crash-fixture-owned.json'), canonical(live), { mode: 0o600 });
    await delay(1150);
    const observer = stateValue(reopenLocalRun(f.identity));
    try { const view = stateValue(observer.inspect()); assert.ok(BigInt(view.clock.sampledNow.monotonicMs) >= BigInt(view.owner.leaseUntilMonotonicMs!)); assert.deepEqual(view.clock.basis, original.clock.basis); }
    finally { stateValue(observer.close()); }
    assert.equal(await processBirth(child.pid!), birth);
    await assert.rejects(ControllerOwner.acquire(f.directory, 'run-1', f.plan.planDigest), (error: unknown) => error instanceof ControllerFailure && error.diagnostic.code === 'OWNER_BUSY');
    await writeFile(join(f.directory, 'dead-owner-prior.ndjson'), await readFile(join(f.directory, 'controller.owner.ndjson')), { mode: 0o600 });
    assert.equal(child.kill('SIGKILL'), true); const exit = await exited; assert.deepEqual(exit, { code: null, signal: 'SIGKILL' });
    assert.equal(await processBirth(child.pid!), null); assert.throws(() => process.kill(child!.pid!, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
    await writeFile(join(f.directory, 'crash-fixture-exit.json'), canonical({ version: 1, nonce, pid: child.pid, birth, ...exit, absenceConfirmed: true }), { mode: 0o600 });
    recovered = await ControllerOwner.acquire(f.directory, 'run-1', f.plan.planDigest);
    const store = stateValue(reopenLocalRun(f.identity));
    try {
      const view = stateValue(store.inspect()), claimed = stateValue(store.claim({ ownerId: 'recovery-parent', expectedGeneration: view.owner.generation, expectedRevision: view.revision, mode: 'recovery' }));
      const retained = new ProgressStore(store, claimed.authority, f.artifacts, f.plan, f.lock, f.progress.planRef, f.progress.sourceRef), head = await retained.read();
      assert.ok(head); assert.equal(canonical(head), canonical(first)); assert.equal(retained.decision(head), 'safe');
      const after: RunView = stateValue(store.inspect()); assert.deepEqual(after.clock.basis, original.clock.basis); assert.equal(after.counts.checkpoints, 1); assert.deepEqual(after.ledger, original.ledger);
      await writeFile(join(f.directory, 'dead-owner-recovery-result.json'), canonical({ version: 1, status: 'passed', leaseExpiredWhileLive: true, liveGuardRefused: true, actualExit: exit, sameBootDeathConfirmed: true, originalClock: after.clock.basis, checkpoints: after.counts.checkpoints, recoveryAuthorityOnly: claimed.mode === 'recovery', auditPath: 'controller.recovered.' + live.ownerNonce + '.json', priorJournalDigest: hash(await readFile(join(f.directory, 'dead-owner-prior.ndjson'))) }), { mode: 0o600 });
    } finally { stateValue(store.close()); }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { const exit = new Promise<void>(resolve => child!.once('exit', () => resolve())); child.kill('SIGKILL'); await exit; }
    if (recovered) { await writeFile(join(f.directory, 'recovery-owner-closed.ndjson'), await readFile(recovered.path), { mode: 0o600 }); await recovered.release(); assert.equal(await lstat(recovered.path).then(() => true, error => error.code !== 'ENOENT'), false); }
    await f.close(false);
  }
});

test('crash fixture boundaries cover concurrent_resume_probe refusal, pre_intent safe recovery, and post_dispatch_pre_receipt reconciliation refusal', async () => {
  const script = fileURLToPath(new URL('./fixtures/controller-process.js', import.meta.url));
  for (const boundary of ['pre_intent', 'post_dispatch_pre_receipt'] as const) {
    const f = await retainedFixture(1, 3, 2, 1000), nonce = randomBytes(16).toString('hex');
    let child: ChildProcess | null = null, probe: ChildProcess | null = null;
    try {
      await f.progress.publish(f.draft, 'bootstrap'); stateValue(f.store.release(f.authority)); stateValue(f.store.close()); await f.owner.release();
      child = spawn(process.execPath, [script], { env: GIT_ENVIRONMENT, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child!.once('exit', (code, signal) => resolve({ code, signal })));
      await message(child, 'ready');
      const owned = message(child, 'owned'); child.send({ nonce, directory: f.directory, planDigest: f.plan.planDigest, identity: f.identity, crashBoundary: boundary });
      await owned;
      probe = spawn(process.execPath, [script], { env: GIT_ENVIRONMENT, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const probeExited = new Promise<void>(resolve => probe!.once('exit', () => resolve()));
      await message(probe, 'ready');
      const refused = message(probe, 'refused'); probe.send({ nonce: 'probe', directory: f.directory, planDigest: f.plan.planDigest, identity: f.identity, crashBoundary: 'concurrent_resume_probe' });
      assert.equal((await refused).code, 'OWNER_BUSY');
      probe.kill('SIGKILL'); await probeExited; probe = null;
      child.kill('SIGKILL'); await exited; child = null;
      if (boundary === 'post_dispatch_pre_receipt') await delay(1100);
      const store = stateValue(reopenLocalRun(f.identity));
      try {
        const view = stateValue(store.inspect()), claimed = stateValue(store.claim({ ownerId: 'recovery-parent', expectedGeneration: view.owner.generation, expectedRevision: view.revision, mode: 'recovery' }));
        const retained = new ProgressStore(store, claimed.authority, f.artifacts, f.plan, f.lock, f.progress.planRef, f.progress.sourceRef), head = await retained.read();
        if (boundary === 'pre_intent') assert.equal(retained.decision(head), 'safe');
        else assert.throws(() => retained.decision(head), (err: unknown) => err instanceof ControllerFailure && err.diagnostic.code === 'RECOVERY_REQUIRED');
      } finally { stateValue(store.close()); }
    } finally {
      if (probe && probe.exitCode === null && probe.signalCode === null) probe.kill('SIGKILL');
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      try { await f.close(false); } catch { /* Fixture cleanup may fail after crash-recovery. */ }
    }
  }
});

test('mid-exec controller crash settles exec_unknown on recovery, kills the recorded process group, validates workspaceDir, discards expectedAttemptDir even without binding, and refuses resumeCycle with RECOVERY_REQUIRED without re-dispatch', { timeout: 30_000 }, async () => {
  const execStub = fileURLToPath(new URL('./exec-role-fixtures.js', import.meta.url));
  const makeExecCrashFixture = async (mode: string) => {
    const f = await configurationFixture();
    const repository = join(f.root, 'repository');
    const runRoot = join(f.root, 'runs');
    await mkdir(repository, { mode: 0o700 });
    await writeFile(join(repository, 'result.json'), JSON.stringify({ ok: true }), { mode: 0o600 });
    const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repository,
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
    });
    git(['init', '-q']);
    git(['add', 'result.json']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost.invalid', 'commit', '-qm', 'init']);
    const revision = git(['rev-parse', 'HEAD']).trim();

    setFixture(f.registry, ['spec', 'runtimeProfiles'], []);
    setFixture(f.registry, ['spec', 'credentialBindings'], []);
    setFixture(f.registry, ['spec', 'environmentBindings'], []);
    setFixture(f.registry, ['spec', 'roleProfiles'], [{
      id: 'author',
      adapter: 'exec',
      runtimeRef: null,
      providerCredentialRef: null,
      selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
      tools: ['read', 'write'],
      mcp: null,
      exec: {
        command: [process.execPath, execStub],
        args: [mode],
        timeoutMs: 60_000,
      },
    }]);
    setFixture(f.config, ['spec', 'credentials'], []);
    setFixture(f.config, ['spec', 'profiles', 'roles'], [{ roleId: 'author', profileRef: 'author' }]);
    setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision);
    setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
    setFixture(f.config, ['spec', 'task', 'spec', 'roles'], [{
      id: 'author',
      adapter: 'exec',
      provider: 'openai',
      model: 'gpt-5',
      thinking: 'medium',
      tools: ['read', 'write'],
    }]);
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'author', dependsOn: [] },
    ]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'implement', handlerRef: 'package.patch' },
    ]);
    await f.save();
    const loaded = await f.load();
    assert.equal(loaded.ok, true);
    if (!loaded.ok) throw new Error('fixture');
    return { ...f, repository, runRoot, loaded: loaded.value };
  };

  const exists = (p: string) => lstat(p).then(() => true, () => false);
  const groupGone = (pgid: number) => {
    try {
      process.kill(-pgid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  };

  // Part 1: Live sleeping exec child crashed between .binding.json and .proof.json
  {
    const f = await makeExecCrashFixture('sleep');
    const input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'exec-crash-live' };
    const context = await createCycle(input, {});
    const original = stateValue(context.store.inspect());
    let cycle: Cycle | null = null;
    let recoveryAuth: Authority | null = null;
    try {
      cycle = new Cycle(context);
      await cycle.bootstrap();
      const continuation = cycle.role('implement').then(
        () => assert.fail('dead controller continuation must not complete'),
        err => {
          assert.ok(err instanceof ControllerFailure);
        },
      );

      let bindingPath = '';
      let binding: Record<string, unknown> | null = null;
      const waitDeadline = Date.now() + 10_000;
      while (Date.now() < waitDeadline) {
        const names = await readdir(context.artifacts.directory).catch(() => [] as string[]);
        const found = names.find(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
        if (found) {
          bindingPath = join(context.artifacts.directory, found);
          try {
            binding = JSON.parse(await readFile(bindingPath, 'utf8')) as Record<string, unknown>;
            break;
          } catch {
            // retry until fsync completes
          }
        }
        await delay(20);
      }
      assert.ok(binding, 'binding marker written');
      const pgid = Number(binding.pgid);
      const attemptDir = String(binding.workspaceDir);
      const proofPath = bindingPath.replace(/\.binding\.json$/, '.proof.json');
      const operationId = String(binding.operationId);

      assert.equal(groupGone(pgid), false, 'exec child group alive');
      assert.equal(await exists(proofPath), false, 'no proof marker yet');
      assert.equal(await exists(attemptDir), true, 'attemptDir materialized');

      await cycle.deadline.dispose();
      stateValue(context.store.release(context.authority));
      const crashedHead = await context.progress.read();
      const view = stateValue(context.store.inspect());
      assert.equal(stateValue(context.store.getOperation(operationId)).state, 'dispatch_uncertain');

      recoveryAuth = stateValue(
        context.store.claim({
          ownerId: 'controller.' + context.owner.nonce,
          expectedGeneration: view.owner.generation,
          expectedRevision: view.revision,
          mode: 'recovery',
        }),
      ).authority;
      await reconcileInterruptedOperations({ ...context, authority: recoveryAuth }, crashedHead, cycle.candidate, original.storeId);
      await continuation;

      const settled = stateValue(context.store.getOperation(operationId));
      assert.equal(settled.state, 'confirmed');
      assert.equal(settled.reconciliation?.outcome, 'failed');
      assert.equal(settled.reconciliation?.evidence.method, 'exec_unknown');
      assert.equal(settled.reconciliation?.evidence.producerId, 'loopwright.exec-role.v1');
      assert.equal(groupGone(pgid), true, 'process group killed on recovery');
      assert.equal(await exists(attemptDir), false, 'expectedAttemptDir removed');
      assert.equal(await exists(proofPath), true, 'unknown proof marker written');
      const proof = JSON.parse(await readFile(proofPath, 'utf8')) as { readonly settled: string };
      assert.equal(proof.settled, 'unknown');
      assert.equal(stateValue(context.store.inspect()).counts.operations, 1);

      await cycle.events.close();
      stateValue(context.store.release(recoveryAuth));
      recoveryAuth = null;
      stateValue(context.store.close());
      await context.owner.release();
      cycle = null;

      const resumed = await resumeCycle(input);
      assert.equal(resumed.ok, false, JSON.stringify(resumed));
      if (!resumed.ok) {
        assert.equal(resumed.error.code, 'RECOVERY_REQUIRED');
      }

      const reopened = stateValue(reopenLocalRun(context.descriptor.identity));
      try {
        const ops = stateValue(reopened.listOperations({ limit: 100, cursor: null })).items;
        const execOps = ops.filter(op => op.intent.targetIdentity.startsWith('exec:'));
        assert.equal(execOps.length, 1, 'never re-dispatched');
        assert.equal(execOps[0]!.state, 'confirmed');
        const retained = new ProgressStore(reopened, null, context.artifacts, context.plan, context.lock, context.descriptor.plan, context.descriptor.source);
        const finalHead = await retained.read();
        assert.equal(finalHead?.progress.attempts.length, 1);
      } finally {
        stateValue(reopened.close());
      }
    } finally {
      if (cycle) {
        await cycle.deadline.dispose().catch(() => {});
        await cycle.events.close().catch(() => {});
        if (recoveryAuth) stateValue(context.store.release(recoveryAuth));
        try { stateValue(context.store.close()); } catch { /* already closed */ }
        await context.owner.release().catch(() => {});
      }
      await f.cleanup();
    }
  }

  // Part 2: Mismatched binding.workspaceDir refuses RECOVERY_REQUIRED without deleting tampered target;
  // absent binding still idempotently removes expectedAttemptDir (including read-only 0o500 context dir)
  {
    const f = await makeExecCrashFixture('print-env');
    const input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'exec-crash-validation' };
    const context = await createCycle(input, {});
    const decoyDir = join(f.root, 'do-not-delete');
    await mkdir(decoyDir, { mode: 0o700 });
    try {
      const cycle = new Cycle(context);
      await cycle.bootstrap();
      const attemptId = 'attempt.' + hash('loopwright.dev/controller/attempt/v1\0' + canonical({ runId: input.runId, nodeId: 'implement', purpose: 'task', repair: 'none', ordinal: 1 })).hex.slice(0, 40);
      const operationId = 'exec.' + hash('loopwright.dev/controller/exec/v1\0' + canonical({ runId: input.runId, attemptId })).hex.slice(0, 40);
      const expectedAttemptDir = join(f.runRoot, 'workspaces', input.runId, attemptId);
      await mkdir(join(expectedAttemptDir, 'context'), { recursive: true, mode: 0o700 });
      await writeFile(join(expectedAttemptDir, 'context', 'doc.md'), 'readonly\n', { mode: 0o400 });
      await chmod(join(expectedAttemptDir, 'context'), 0o500);

      const cmdRef = await context.artifacts.put('command', Buffer.from('prompt', 'utf8'), 65_536);
      await cycle.publish(
        {
          ...cycle.draft,
          stage: { ...cycle.draft.stage, kind: 'role_pre' },
          attempts: [{
            ordinal: 1,
            id: attemptId,
            nodeId: 'implement',
            nativeStepId: 'implement',
            sessionId: 'session.' + 'a'.repeat(40),
            purpose: 'task',
            repair: 'none',
            command: cmdRef,
            before: { requests: 0, operations: 0 },
            finished: null,
          }],
          nodes: [{ id: 'implement', state: 'running' }],
        },
        'role.1.pre',
      );
      stateValue(context.store.putIntent(context.authority, {
        operationId,
        nodeId: 'implement',
        attemptId,
        effect: 'local_write',
        requestDigest: hash('req'),
        targetIdentity: 'exec:implement:1:' + cycle.draft.candidate.digest.hex,
      }));
      const dispatched = stateValue(context.store.authorizeOperationDispatch(context.authority, operationId));
      assert.equal(dispatched.kind, 'new_dispatch');
      if (dispatched.kind !== 'new_dispatch') throw new Error('expected new_dispatch');
      const opRecord = stateValue(context.store.getOperation(operationId));
      const view = stateValue(context.store.inspect());

      // Write tampered binding pointing at decoyDir
      const bindingPath = join(context.artifacts.directory, 'exec-role-producer-' + hash(operationId).hex + '.binding.json');
      await writeFile(
        bindingPath,
        canonical({
          version: 1,
          planDigest: context.plan.planDigest,
          operationId,
          attemptId,
          nodeId: 'implement',
          roleId: 'author',
          promptDigest: cmdRef.digest,
          intentDigest: opRecord.intentDigest,
          dispatchReceipt: {
            generation: dispatched.permit.generation,
            dispatchId: dispatched.permit.dispatchId,
            revision: dispatched.permit.authorizedRevision,
            clockEpoch: view.clock.basis.clockEpoch,
          },
          pgid: null,
          workspaceDir: decoyDir,
        }),
        { mode: 0o600 },
      );

      await cycle.deadline.dispose();
      await cycle.events.close();
      stateValue(context.store.release(context.authority));
      stateValue(context.store.close());
      await context.owner.release();

      const badResume = await resumeCycle(input);
      assert.equal(badResume.ok, false);
      if (!badResume.ok) assert.equal(badResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(await exists(decoyDir), true, 'tampered workspaceDir never deleted');
      assert.equal(await exists(expectedAttemptDir), true, 'refused before settlement');

      // Remove binding marker -> absent-binding recovery removes read-only expectedAttemptDir and settles operation
      const { unlink } = await import('node:fs/promises');
      await unlink(bindingPath);
      const absentBindingResume = await resumeCycle(input);
      assert.equal(absentBindingResume.ok, false);
      if (!absentBindingResume.ok) assert.equal(absentBindingResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(await exists(expectedAttemptDir), false, 'expectedAttemptDir removed even without binding marker');
    } finally {
      await chmod(join(f.runRoot, 'workspaces', input.runId), 0o700).catch(() => {});
      await f.cleanup();
    }
  }

  // Part 3: Crash in native checkpoint -> role_post window refuses RECOVERY_REQUIRED and removes expectedAttemptDir
  {
    const f = await makeExecCrashFixture('print-env');
    const input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'exec-crash-adopt-window' };
    const context = await createCycle(input, {});
    try {
      const cycle = new Cycle(context);
      await cycle.bootstrap();
      const attemptId = 'attempt.' + hash('loopwright.dev/controller/attempt/v1\0' + canonical({ runId: input.runId, nodeId: 'implement', purpose: 'task', repair: 'none', ordinal: 1 })).hex.slice(0, 40);
      const expectedAttemptDir = join(f.runRoot, 'workspaces', input.runId, attemptId);
      await mkdir(join(expectedAttemptDir, 'context'), { recursive: true, mode: 0o700 });
      await chmod(join(expectedAttemptDir, 'context'), 0o500);

      const cmdRef = await context.artifacts.put('command', Buffer.from('prompt', 'utf8'), 65_536);
      await cycle.publish(
        {
          ...cycle.draft,
          stage: { ...cycle.draft.stage, kind: 'role_pre' },
          attempts: [{
            ordinal: 1,
            id: attemptId,
            nodeId: 'implement',
            nativeStepId: 'implement',
            sessionId: 'session.' + 'a'.repeat(40),
            purpose: 'task',
            repair: 'none',
            command: cmdRef,
            before: { requests: 0, operations: 0 },
            finished: null,
          }],
          nodes: [{ id: 'implement', state: 'running' }],
        },
        'role.1.pre',
      );
      const nativeId = 'pi.' + hash('loopwright.dev/controller/checkpoint/v1\0' + canonical({ runId: input.runId, phase: 'role.1.native' })).hex.slice(0, 40);
      stateValue(context.store.writeCheckpoint(context.authority, {
        checkpointId: nativeId,
        expectedRevision: stateValue(context.store.inspect()).revision,
        candidateManifest: context.source.manifest,
        workspace: context.source.workspace,
        privateSession: null,
        additionalArtifacts: [],
      }));

      await assert.rejects(
        cycle.resumeAttempt(true),
        (err: unknown) => err instanceof ControllerFailure && err.diagnostic.code === 'RECOVERY_REQUIRED',
      );
      await assert.rejects(
        cycle.resumeAttempt(false),
        (err: unknown) => err instanceof ControllerFailure && err.diagnostic.code === 'RECOVERY_REQUIRED',
      );

      await cycle.deadline.dispose();
      await cycle.events.close();
      stateValue(context.store.release(context.authority));
      stateValue(context.store.close());
      await context.owner.release();

      const adoptResume = await resumeCycle(input);
      assert.equal(adoptResume.ok, false);
      if (!adoptResume.ok) assert.equal(adoptResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(await exists(expectedAttemptDir), false, 'expectedAttemptDir removed in adopt window');
    } finally {
      await chmod(join(f.runRoot, 'workspaces', input.runId), 0o700).catch(() => {});
      await f.cleanup();
    }
  }

  // Part 4: Proof marker pgid validation — mismatched or non-integer pgid refuses RECOVERY_REQUIRED without reconciling;
  // absent binding with a valid proof pgid confirms the group gone and reconciles.
  {
    const f = await makeExecCrashFixture('print-env');
    const input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId: 'exec-crash-proof-pgid' };
    const context = await createCycle(input, {});
    try {
      const deadChild = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
      const deadPgid = deadChild.pid!;
      await new Promise<void>(resolveExit => deadChild.once('exit', () => resolveExit()));

      const cycle = new Cycle(context);
      await cycle.bootstrap();
      const attemptId = 'attempt.' + hash('loopwright.dev/controller/attempt/v1\0' + canonical({ runId: input.runId, nodeId: 'implement', purpose: 'task', repair: 'none', ordinal: 1 })).hex.slice(0, 40);
      const operationId = 'exec.' + hash('loopwright.dev/controller/exec/v1\0' + canonical({ runId: input.runId, attemptId })).hex.slice(0, 40);
      const expectedAttemptDir = join(f.runRoot, 'workspaces', input.runId, attemptId);
      const cmdRef = await context.artifacts.put('command', Buffer.from('prompt', 'utf8'), 65_536);
      await cycle.publish(
        {
          ...cycle.draft,
          stage: { ...cycle.draft.stage, kind: 'role_pre' },
          attempts: [{
            ordinal: 1,
            id: attemptId,
            nodeId: 'implement',
            nativeStepId: 'implement',
            sessionId: 'session.' + 'b'.repeat(40),
            purpose: 'task',
            repair: 'none',
            command: cmdRef,
            before: { requests: 0, operations: 0 },
            finished: null,
          }],
          nodes: [{ id: 'implement', state: 'running' }],
        },
        'role.1.pre',
      );
      stateValue(context.store.putIntent(context.authority, {
        operationId,
        nodeId: 'implement',
        attemptId,
        effect: 'local_write',
        requestDigest: hash('req-proof'),
        targetIdentity: 'exec:implement:1:' + cycle.draft.candidate.digest.hex,
      }));
      const dispatched = stateValue(context.store.authorizeOperationDispatch(context.authority, operationId));
      assert.equal(dispatched.kind, 'new_dispatch');
      if (dispatched.kind !== 'new_dispatch') throw new Error('expected new_dispatch');
      const opRecord = stateValue(context.store.getOperation(operationId));
      const view = stateValue(context.store.inspect());

      const bindingPath = join(context.artifacts.directory, 'exec-role-producer-' + hash(operationId).hex + '.binding.json');
      const proofPath = join(context.artifacts.directory, 'exec-role-producer-' + hash(operationId).hex + '.proof.json');
      await writeFile(
        bindingPath,
        canonical({
          version: 1,
          planDigest: context.plan.planDigest,
          operationId,
          attemptId,
          nodeId: 'implement',
          roleId: 'author',
          promptDigest: cmdRef.digest,
          intentDigest: opRecord.intentDigest,
          dispatchReceipt: {
            generation: dispatched.permit.generation,
            dispatchId: dispatched.permit.dispatchId,
            revision: dispatched.permit.authorizedRevision,
            clockEpoch: view.clock.basis.clockEpoch,
          },
          pgid: deadPgid,
          workspaceDir: expectedAttemptDir,
        }),
        { mode: 0o600 },
      );
      await writeFile(
        proofPath,
        canonical({ version: 1, operationId, attemptId, pgid: deadPgid + 1, outcome: null, capture: null, settled: 'unknown' }),
        { mode: 0o600 },
      );

      await cycle.deadline.dispose();
      await cycle.events.close();
      stateValue(context.store.release(context.authority));
      stateValue(context.store.close());
      await context.owner.release();

      const checkOpState = () => {
        const reopened = stateValue(reopenLocalRun(context.descriptor.identity));
        try { return stateValue(reopened.getOperation(operationId)).state; }
        finally { stateValue(reopened.close()); }
      };

      const mismatchResume = await resumeCycle(input);
      assert.equal(mismatchResume.ok, false);
      if (!mismatchResume.ok) assert.equal(mismatchResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(checkOpState(), 'dispatch_uncertain', 'mismatched proof pgid refuses before reconciliation');

      await writeFile(
        proofPath,
        canonical({ version: 1, operationId, attemptId, pgid: 'bad', outcome: null, capture: null, settled: 'unknown' }),
        { mode: 0o600 },
      );
      const invalidPgidResume = await resumeCycle(input);
      assert.equal(invalidPgidResume.ok, false);
      if (!invalidPgidResume.ok) assert.equal(invalidPgidResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(checkOpState(), 'dispatch_uncertain', 'non-integer proof pgid refuses before reconciliation');

      const { unlink } = await import('node:fs/promises');
      await unlink(bindingPath);
      await writeFile(
        proofPath,
        canonical({ version: 1, operationId, attemptId, pgid: deadPgid, outcome: null, capture: null, settled: 'unknown' }),
        { mode: 0o600 },
      );
      const adoptedResume = await resumeCycle(input);
      assert.equal(adoptedResume.ok, false);
      if (!adoptedResume.ok) assert.equal(adoptedResume.error.code, 'RECOVERY_REQUIRED');
      assert.equal(checkOpState(), 'confirmed', 'valid proof pgid with absent binding adopts pgid and reconciles');
    } finally {
      await f.cleanup();
    }
  }
});

