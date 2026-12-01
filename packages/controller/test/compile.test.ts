import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { admitTask } from '@loopwright/core';
import { compilePlan, checkpointCapacity } from '../src/compile.js';
import { createCycle, resolveStoreLeaseMs, type CycleContext } from '../src/controller.js';
import { installedHandlerDigests } from '../src/handlers.js';
import { ControllerFailure, type ControllerResult } from '../src/errors.js';
import { localCheckScriptDirectoryDigest, readLocalCheckScriptDirectory } from '../src/local-check.js';
import { canonical, hash } from '../src/schema.js';
import { stateValue } from '../src/storage.js';
import { materializeBaseline } from '../src/source.js';
import { configurationFixture } from './config-fixtures.js';
import { cleanupFixture, recordedScriptDigest, type FixtureExtra } from './local-check-fixtures.js';
import { COMMAND_CHECK_ID, commandCheckFixture, type CommandCheckFixtureOptions } from './scheduling-fixtures.js';

function assertOk<T>(result: ControllerResult<T>, msg = ''): T {
  assert.equal(result.ok, true, `${msg}: ${result.ok ? '' : JSON.stringify(result.error)}`);
  if (!result.ok) throw new Error('expected ok');
  return result.value;
}

function set(value: unknown, path: readonly (string | number)[], replacement: unknown): void {
  let parent = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  parent[path.at(-1)!] = replacement;
}

test('compilePlan allows non-null target.matrix when no check requires hardware_execution and binds targetMatrixDigest', async () => {
  const f = await configurationFixture();
  try {
    set(f.config, ['spec', 'task', 'spec', 'target', 'matrix'], [
      { id: 'cuda-sm90', platform: 'linux-x64', variant: 'sm90' },
      { id: 'rocm-gfx942', platform: 'linux-x64', variant: 'gfx942' },
    ]);
    await f.save();
    const loaded = assertOk(await f.load(), 'load target.matrix config');
    const plan = assertOk(await compilePlan(loaded), 'compile target.matrix plan');
    assert.equal(plan.task.spec.target.matrix?.length, 2);
    assert.equal(plan.task.spec.target.matrix?.[0]?.id, 'cuda-sm90');

    const lockRes = admitTask(plan.task, { admissionId: 'adm-matrix', runId: 'run-matrix' });
    assert.equal(lockRes.ok, true);
  } finally {
    await f.cleanup();
  }
});

test('hardware_execution checks enforce TaskContract targetCellId schema and bidirectional benchmark-gate.v1 compilePlan gates', async () => {
  // 1. TaskContract / loadConfiguration rejects missing targetCellId (CONFIG_SCHEMA) and non-hardware cell (CONFIG_REFERENCE)
  for (const [label, matrix, check, expectedCode] of [
    [
      'missing-targetCellId',
      [{ id: 'cuda-sm90', platform: 'linux-x64', variant: 'sm90', hardware: { accelerator: 'sm_90a', isolationMode: 'whole_device' } }],
      { id: 'tests', allowedEvidenceLevels: ['hardware_execution'] },
      'CONFIG_SCHEMA',
    ],
    [
      'cell-without-hardware',
      [{ id: 'cuda-sm90', platform: 'linux-x64', variant: 'sm90' }],
      { id: 'tests', allowedEvidenceLevels: ['hardware_execution'], targetCellId: 'cuda-sm90' },
      'CONFIG_REFERENCE',
    ],
  ] as const) {
    const f = await configurationFixture();
    try {
      set(f.config, ['spec', 'task', 'spec', 'target', 'matrix'], matrix);
      set(f.config, ['spec', 'task', 'spec', 'acceptance'], { required: ['tests'], checks: [check] });
      await f.save();
      const loaded = await f.load();
      assert.equal(loaded.ok, false, label);
      if (!loaded.ok) {
        assert.equal(loaded.error.code, expectedCode, label);
      }
    } finally {
      await f.cleanup();
    }
  }

  // 2. compilePlan rejects hardware_execution check bound to json-artifact.v1 or gate.v1 with CAPABILITY_UNSUPPORTED
  for (const impl of ['json-artifact.v1', 'gate.v1'] as const) {
    const f = await configurationFixture();
    try {
      const installed = await installedHandlerDigests();
      if (impl === 'gate.v1') {
        f.environment.GATE_SECRET = 'GATE_COMPILE_SECRET_Aa11Bb22Cc33';
        set(f.registry, ['spec', 'credentialBindings'], [
          ...f.registry.spec.credentialBindings,
          { id: 'gate-signer', consumer: 'gate', destinationRef: 'gate-svc', environmentNames: ['GATE_SECRET'], template: '${GATE_SECRET}' },
        ]);
        set(f.registry, ['spec', 'environmentBindings'], [
          ...f.registry.spec.environmentBindings,
          { name: 'GATE_SECRET', classification: 'credential', paths: ['/spec/credentials/1/template'] },
        ]);
        set(f.config, ['spec', 'credentials'], [
          ...f.config.spec.credentials,
          { ref: 'gate-signer', template: '${GATE_SECRET}' },
        ]);
        set(f.registry, ['spec', 'gateEndpoints'], [
          {
            id: 'bench-ep',
            url: 'https://relay.example.com/v1/benchmark/jobs',
            signingCredentialRef: 'gate-signer',
            authCredentialRef: null,
            timeoutMs: 5000,
            maxPollMs: 10000,
            pollInitialMs: 200,
            pollMaxMs: 1000,
            jitter: 50,
          },
        ]);
        set(f.registry, ['spec', 'handlers'], [
          f.registry.spec.handlers[0]!,
          {
            id: 'tests',
            kind: 'check',
            implementation: 'gate.v1',
            version: 1,
            digest: installed['gate.v1'],
            parameters: { checkId: 'tests', endpointRef: 'bench-ep', gateId: 'hw-gate' },
            capabilities: ['external_service', 'read_only'],
          },
          f.registry.spec.handlers[2]!,
          f.registry.spec.handlers[3]!,
        ]);
      }
      set(f.config, ['spec', 'task', 'spec', 'target', 'matrix'], [
        { id: 'cuda-sm90', platform: 'linux-x64', variant: 'sm90', hardware: { accelerator: 'sm_90a', isolationMode: 'whole_device' } },
      ]);
      set(f.config, ['spec', 'task', 'spec', 'acceptance'], {
        required: ['tests'],
        checks: [{ id: 'tests', allowedEvidenceLevels: ['hardware_execution'], targetCellId: 'cuda-sm90' }],
      });
      await f.save();
      const loaded = assertOk(await f.load(), `load hardware check bound to ${impl}`);
      const compiled = await compilePlan(loaded);
      assert.equal(compiled.ok, false, impl);
      if (!compiled.ok) {
        assert.equal(compiled.error.code, 'CAPABILITY_UNSUPPORTED', impl);
        assert.equal(compiled.error.phase, 'compile', impl);
      }
    } finally {
      await f.cleanup();
    }
  }

  // 3. compilePlan rejects benchmark-gate.v1 bound to a non-hardware check AND succeeds on a host-bound hardware check
  const f = await configurationFixture();
  try {
    const installed = await installedHandlerDigests();
    f.environment.BENCH_SECRET = 'BENCH_COMPILE_SECRET_Dd44Ee55Ff66';
    set(f.registry, ['spec', 'credentialBindings'], [
      ...f.registry.spec.credentialBindings,
      { id: 'bench-signer', consumer: 'gate', destinationRef: 'bench-relay', environmentNames: ['BENCH_SECRET'], template: '${BENCH_SECRET}' },
    ]);
    set(f.registry, ['spec', 'environmentBindings'], [
      ...f.registry.spec.environmentBindings,
      { name: 'BENCH_SECRET', classification: 'credential', paths: ['/spec/credentials/1/template'] },
    ]);
    set(f.config, ['spec', 'credentials'], [
      ...f.config.spec.credentials,
      { ref: 'bench-signer', template: '${BENCH_SECRET}' },
    ]);
    set(f.registry, ['spec', 'gateEndpoints'], [
      {
        id: 'bench-relay',
        url: 'https://relay.example.com/v1/benchmark/jobs',
        signingCredentialRef: 'bench-signer',
        authCredentialRef: null,
        timeoutMs: 10000,
        maxPollMs: 60000,
        pollInitialMs: 250,
        pollMaxMs: 2000,
        jitter: 50,
      },
    ]);
    set(f.registry, ['spec', 'handlers'], [
      f.registry.spec.handlers[0]!,
      {
        id: 'tests',
        kind: 'check',
        implementation: 'benchmark-gate.v1',
        version: 1,
        digest: installed['benchmark-gate.v1'],
        parameters: { checkId: 'tests', endpointRef: 'bench-relay', gateId: 'gemm-gate', heldOutWorkloadId: 'gemm-fp16-v1', maxPreemptions: 3 },
        capabilities: ['hardware_execution', 'read_only'],
      },
      f.registry.spec.handlers[2]!,
      f.registry.spec.handlers[3]!,
    ]);
    set(f.config, ['spec', 'task', 'spec', 'target', 'matrix'], [
      {
        id: 'cuda-sm90',
        platform: 'linux-x64',
        variant: 'sm90',
        hardware: { accelerator: 'sm_90a', isolationMode: 'whole_device', deviceCount: 1, driverConstraint: '>=550.54' },
      },
    ]);

    // Non-hardware check bound to benchmark-gate.v1 -> CAPABILITY_UNSUPPORTED
    set(f.config, ['spec', 'task', 'spec', 'acceptance'], {
      required: ['tests'],
      checks: [{ id: 'tests', allowedEvidenceLevels: ['external_service'], targetCellId: 'cuda-sm90' }],
    });
    await f.save();
    const nonHwLoaded = assertOk(await f.load(), 'load non-hardware benchmark-gate.v1');
    const nonHwCompiled = await compilePlan(nonHwLoaded);
    assert.equal(nonHwCompiled.ok, false);
    if (!nonHwCompiled.ok) {
      assert.equal(nonHwCompiled.error.code, 'CAPABILITY_UNSUPPORTED');
      assert.equal(nonHwCompiled.error.phase, 'compile');
    }

    // Valid host-bound benchmark-gate.v1 hardware check -> compiles cleanly
    set(f.config, ['spec', 'task', 'spec', 'acceptance'], {
      required: ['tests'],
      checks: [
        {
          id: 'tests',
          allowedEvidenceLevels: ['hardware_execution'],
          targetCellId: 'cuda-sm90',
          metricThresholds: [{ kind: 'bounds', metric: 'latency_us', max: 100 }],
        },
      ],
    });
    await f.save();
    const okLoaded = assertOk(await f.load(), 'load valid benchmark-gate.v1');
    const plan = assertOk(await compilePlan(okLoaded), 'compile valid benchmark-gate.v1');
    const slot = plan.verifierSlots.find(item => item.checkId === 'tests');
    assert.equal(slot?.handler.implementation, 'benchmark-gate.v1');
    assert.deepEqual(plan.evidenceNeeds, [{ checkId: 'tests', levels: ['hardware_execution'] }]);

    // P7: gateId must be trimmed printable ASCII (1..128) at registry load
    for (const badGateId of ['GPU-測試', ' bench ', 'bench ', ' bench', 'bench\t1', 'bench\n1', '', 'g'.repeat(129)]) {
      set(f.registry, ['spec', 'handlers', 1, 'parameters', 'gateId'], badGateId);
      await f.save();
      const badGateLoaded = await f.load();
      assert.equal(badGateLoaded.ok, false, `expected CONFIG_SCHEMA for gateId=${JSON.stringify(badGateId)}`);
      if (!badGateLoaded.ok) {
        assert.equal(badGateLoaded.error.code, 'CONFIG_SCHEMA');
      }
    }
    set(f.registry, ['spec', 'handlers', 1, 'parameters', 'gateId'], 'sm90 gemm-gate.v1');
    await f.save();
    assertOk(await f.load(), 'load printable ASCII gateId');
  } finally {
    await f.cleanup();
  }
});

test('compilePlan validates steps[].onRework strict-ancestor edges, maxReworks 1..8, and compact prohibition', async () => {
  const f = await configurationFixture();
  try {
    const installed = await installedHandlerDigests();
    set(f.registry, ['spec', 'handlers'], [
      ...f.registry.spec.handlers,
      {
        id: 'review.handler',
        kind: 'agent',
        implementation: 'pi.agent.v1',
        version: 1,
        digest: installed['pi.agent.v1'],
        parameters: { prompt: 'Review candidate.', purpose: 'review' },
        capabilities: ['pi'],
      },
      {
        id: 'compact.handler',
        kind: 'agent',
        implementation: 'pi.compact.v1',
        version: 1,
        digest: installed['pi.compact.v1'],
        parameters: {},
        capabilities: ['pi', 'compaction'],
      },
    ]);
    set(f.config, ['spec', 'controls', 'maxAttempts'], 10);
    set(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'plan', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: ['plan'] },
      { id: 'fast-check', kind: 'check', uses: 'tests', roleId: null, dependsOn: ['implement'] },
      {
        id: 'review',
        kind: 'agent',
        uses: 'review.handler',
        roleId: 'builder',
        dependsOn: ['fast-check'],
        onRework: { rejectTo: 'implement', maxReworks: 8 },
      },
    ]);
    set(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'plan', handlerRef: 'package.patch' },
      { stepId: 'implement', handlerRef: 'package.patch' },
      { stepId: 'fast-check', handlerRef: 'tests' },
      { stepId: 'review', handlerRef: 'review.handler' },
    ]);
    await f.save();

    const loaded = assertOk(await f.load(), 'load valid rework DAG');
    const plan = assertOk(await compilePlan(loaded), 'compile valid rework DAG');
    const reviewNode = plan.orderedDAG.find(node => node.id === 'review');
    assert.deepEqual(reviewNode?.onRework, { rejectTo: 'implement', maxReworks: 8 });
    assert.equal(plan.orderedDAG.find(node => node.id === 'plan')?.onRework, undefined);

    // Non-ancestor rejectTo mutated on loaded configuration refuses at compilePlan
    const siblingLoaded = structuredClone(loaded);
    // Re-load cleanly then test compilePlan refusal when compact step declares onRework
    set(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
      {
        id: 'compact',
        kind: 'agent',
        uses: 'compact.handler',
        roleId: 'builder',
        dependsOn: ['implement'],
        onRework: { rejectTo: 'implement', maxReworks: 1 },
      },
    ]);
    set(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'implement', handlerRef: 'package.patch' },
      { stepId: 'compact', handlerRef: 'compact.handler' },
    ]);
    await f.save();
    const compactLoaded = assertOk(await f.load(), 'load compact rework');
    const compactCompiled = await compilePlan(compactLoaded);
    assert.equal(compactCompiled.ok, false);
    if (!compactCompiled.ok) assert.equal(compactCompiled.error.code, 'CAPABILITY_UNSUPPORTED');
    void siblingLoaded;

    // Non-ancestor / cycle / maxReworks out-of-range rejected by config/compile
    for (const badSteps of [
      // rejectTo self
      [
        { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [], onRework: { rejectTo: 'implement', maxReworks: 1 } },
      ],
      // rejectTo sibling (not a strict ancestor)
      [
        { id: 'branch-a', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
        { id: 'branch-b', kind: 'agent', uses: 'review.handler', roleId: 'builder', dependsOn: [], onRework: { rejectTo: 'branch-a', maxReworks: 1 } },
      ],
      // rejectTo descendant
      [
        { id: 'plan', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [], onRework: { rejectTo: 'review', maxReworks: 1 } },
        { id: 'review', kind: 'agent', uses: 'review.handler', roleId: 'builder', dependsOn: ['plan'] },
      ],
      // maxReworks: 0
      [
        { id: 'plan', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
        { id: 'review', kind: 'agent', uses: 'review.handler', roleId: 'builder', dependsOn: ['plan'], onRework: { rejectTo: 'plan', maxReworks: 0 } },
      ],
      // maxReworks: 9 (> 8)
      [
        { id: 'plan', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
        { id: 'review', kind: 'agent', uses: 'review.handler', roleId: 'builder', dependsOn: ['plan'], onRework: { rejectTo: 'plan', maxReworks: 9 } },
      ],
    ]) {
      set(f.config, ['spec', 'task', 'spec', 'steps'], badSteps);
      set(
        f.config,
        ['spec', 'profiles', 'steps'],
        badSteps.map(s => ({ stepId: s.id, handlerRef: s.uses })),
      );
      await f.save();
      const loadedBad = await f.load();
      const outcome = loadedBad.ok ? await compilePlan(loadedBad.value) : loadedBad;
      assert.equal(outcome.ok, false, `expected failure for ${JSON.stringify(badSteps)}`);
    }
  } finally {
    await f.cleanup();
  }
});

test('compilePlan scales 16-step DAG + rework checkpoint and attempt budgets up to 256 checkpoints', async () => {
  // Worked 256 exact fit: A=40, N=16, I=2, C=3, pub=false => V=19, J=57, D = 4 + 120 + 114 = 238 <= 256
  const cap238 = checkpointCapacity(40, 16, 2, 3, false);
  assert.equal(cap238.D, 238);
  // Exact 256: A=46, N=16, I=2, C=3, pub=false => V=19, J=57, D = 4 + 138 + 114 = 256
  const cap256 = checkpointCapacity(46, 16, 2, 3, false);
  assert.equal(cap256.D, 256);
  // 257+ refuses CONFIG_LIMIT
  assert.throws(() => checkpointCapacity(46, 16, 2, 3, true));
  assert.throws(() => checkpointCapacity(47, 16, 2, 3, false));

  const f = await configurationFixture();
  try {
    const installed = await installedHandlerDigests();
    set(f.registry, ['spec', 'handlers'], [
      ...f.registry.spec.handlers,
      {
        id: 'review.handler',
        kind: 'agent',
        implementation: 'pi.agent.v1',
        version: 1,
        digest: installed['pi.agent.v1'],
        parameters: { prompt: 'Review 16-step pipeline.', purpose: 'review' },
        capabilities: ['pi'],
      },
    ]);
    const steps: Record<string, unknown>[] = [];
    const profileSteps: Record<string, unknown>[] = [];
    for (let i = 1; i <= 14; i++) {
      const id = `step-${i}`;
      steps.push({
        id,
        kind: 'agent',
        uses: 'package.patch',
        roleId: 'builder',
        dependsOn: i === 1 ? [] : [`step-${i - 1}`],
      });
      profileSteps.push({ stepId: id, handlerRef: 'package.patch' });
    }
    steps.push({
      id: 'fast-check',
      kind: 'check',
      uses: 'tests',
      roleId: null,
      dependsOn: ['step-14'],
    });
    profileSteps.push({ stepId: 'fast-check', handlerRef: 'tests' });
    steps.push({
      id: 'review',
      kind: 'agent',
      uses: 'review.handler',
      roleId: 'builder',
      dependsOn: ['fast-check'],
      onRework: { rejectTo: 'step-12', maxReworks: 3 },
    });
    profileSteps.push({ stepId: 'review', handlerRef: 'review.handler' });

    set(f.config, ['spec', 'task', 'spec', 'steps'], steps);
    set(f.config, ['spec', 'profiles', 'steps'], profileSteps);
    set(f.config, ['spec', 'controls', 'maxAttempts'], 28);
    set(f.config, ['spec', 'task', 'spec', 'budgets', 'maxModelCalls'], 64);
    await f.save();

    const loaded = assertOk(await f.load(), 'load 16-step rework config');
    const plan = assertOk(await compilePlan(loaded), 'compile 16-step rework plan');
    assert.equal(plan.orderedDAG.length, 16);
    assert.ok(plan.capacity.D > 64 && plan.capacity.D <= 256, `expected 64 < D <= 256, got ${plan.capacity.D}`);
    assert.equal(plan.capacity.A, 28);
  } finally {
    await f.cleanup();
  }
});

test('compilePlan filters PlannedRole.policy.resources per role.resourceIds', async () => {
  const f = await configurationFixture();
  try {
    const resABytes = Buffer.from('Role A guide\n');
    const resBBytes = Buffer.from('Role B guide\n');
    const resA = { id: 'guide-a', kind: 'instruction' as const, path: 'guide-a.md', digest: hash(resABytes) };
    const resB = { id: 'guide-b', kind: 'skill' as const, path: 'guide-b.md', digest: hash(resBBytes) };
    await writeFile(join(f.operator, resA.path), resABytes, { mode: 0o600 });
    await writeFile(join(f.operator, resB.path), resBBytes, { mode: 0o600 });

    set(f.registry, ['spec', 'resources'], [resA, resB]);
    set(f.config, ['spec', 'task', 'spec', 'trustedContext', 'resources'], [resA, resB]);
    const baseRoleProfile = f.registry.spec.roleProfiles[0]!;
    set(f.registry, ['spec', 'roleProfiles'], [
      baseRoleProfile,
      {
        id: 'reviewer',
        adapter: 'delegated',
        runtimeRef: null,
        providerCredentialRef: null,
        selection: { provider: 'antigravity', model: 'gemini-4-argon', thinking: 'low' },
        tools: ['read'],
        mcp: null,
      },
      {
        id: 'auditor',
        adapter: 'delegated',
        runtimeRef: null,
        providerCredentialRef: null,
        selection: { provider: 'antigravity', model: 'gemini-4-argon', thinking: 'low' },
        tools: ['read'],
        mcp: null,
      },
    ]);
    set(f.config, ['spec', 'task', 'spec', 'roles'], [
      { ...f.config.spec.task.spec.roles[0]!, resourceIds: ['guide-a'] },
      { id: 'reviewer', adapter: 'delegated', provider: 'antigravity', model: 'gemini-4-argon', thinking: 'low', tools: ['read'], resourceIds: [] },
      { id: 'auditor', adapter: 'delegated', provider: 'antigravity', model: 'gemini-4-argon', thinking: 'low', tools: ['read'] },
    ]);
    set(f.config, ['spec', 'profiles', 'roles'], [
      { roleId: 'builder', profileRef: 'builder' },
      { roleId: 'reviewer', profileRef: 'reviewer' },
      { roleId: 'auditor', profileRef: 'auditor' },
    ]);
    await f.save();

    const loaded = assertOk(await f.load(), 'load resourceIds config');
    const plan = assertOk(await compilePlan(loaded), 'compile resourceIds plan');

    const builderRole = plan.roles.find(r => r.roleId === 'builder')!;
    const reviewerRole = plan.roles.find(r => r.roleId === 'reviewer')!;
    const auditorRole = plan.roles.find(r => r.roleId === 'auditor')!;

    assert.deepEqual(builderRole.policy.resources.map(r => r.id), ['loopwright-preamble', 'guide-a']);
    assert.deepEqual(reviewerRole.policy.resources.map(r => r.id), ['loopwright-preamble']);
    assert.deepEqual(auditorRole.policy.resources.map(r => r.id), ['loopwright-preamble', 'guide-a', 'guide-b']);
  } finally {
    await f.cleanup();
  }
});

test('compilePlan refuses onRework.rejectTo targeting pi.compact.v1 and sizes check-step onRework generations', async () => {
  const f = await configurationFixture();
  try {
    const installed = await installedHandlerDigests();
    set(f.registry, ['spec', 'handlers'], [
      ...f.registry.spec.handlers,
      { id: 'compact.h', kind: 'agent', implementation: 'pi.compact.v1', version: 1, digest: installed['pi.compact.v1'], parameters: {}, capabilities: ['pi', 'compaction'] },
      { id: 'review.h', kind: 'agent', implementation: 'pi.agent.v1', version: 1, digest: installed['pi.agent.v1'], parameters: { prompt: 'Review.', purpose: 'review' }, capabilities: ['pi'] },
    ]);
    set(f.config, ['spec', 'controls', 'maxAttempts'], 6);
    set(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'build', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
      { id: 'compact', kind: 'agent', uses: 'compact.h', roleId: 'builder', dependsOn: ['build'] },
      { id: 'review', kind: 'agent', uses: 'review.h', roleId: 'builder', dependsOn: ['compact'], onRework: { rejectTo: 'compact', maxReworks: 1 } },
    ]);
    set(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'build', handlerRef: 'package.patch' },
      { stepId: 'compact', handlerRef: 'compact.h' },
      { stepId: 'review', handlerRef: 'review.h' },
    ]);
    await f.save();
    const badLoaded = assertOk(await f.load(), 'load rejectTo compact config');
    const badCompiled = await compilePlan(badLoaded);
    assert.equal(badCompiled.ok, false);
    if (!badCompiled.ok) {
      assert.equal(badCompiled.error.code, 'CAPABILITY_UNSUPPORTED');
      assert.equal(badCompiled.error.path, '/spec/profiles/steps');
    }

    // Valid kind: 'check' step with onRework allocates generation headroom beyond A alone
    set(f.registry, ['spec', 'roleProfiles', 0, 'tools'], ['read', 'write']);
    set(f.config, ['spec', 'task', 'spec', 'roles', 0, 'tools'], ['read', 'write']);
    set(f.config, ['spec', 'controls', 'maxAttempts'], 3);
    set(f.config, ['spec', 'task', 'spec', 'budgets', 'maxImplementationRepairs'], 0);
    set(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'build', kind: 'agent', uses: 'package.patch', roleId: 'builder', dependsOn: [] },
      { id: 'verify', kind: 'check', uses: 'tests', roleId: null, dependsOn: ['build'], onRework: { rejectTo: 'build', maxReworks: 2 } },
    ]);
    set(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'build', handlerRef: 'package.patch' },
      { stepId: 'verify', handlerRef: 'tests' },
    ]);
    await f.save();
    const okLoaded = assertOk(await f.load(), 'load check-rework config');
    const okCompiled = assertOk(await compilePlan(okLoaded), 'compile check-rework plan');
    // 1 initial + 3 build mutations + 2 check reworks -> V = 6 (would have been capped at 4 without K!)
    assert.equal(okCompiled.capacity.V, 6);
  } finally {
    await f.cleanup();
  }
});

function failureCode(error: unknown): string { return error instanceof ControllerFailure ? error.diagnostic.code : 'not-a-controller-failure: ' + String(error); }
async function releaseContext(context: CycleContext): Promise<void> { stateValue(context.store.release(context.authority)); stateValue(context.store.close()); await context.owner.release(); }

test('compilePlan: a command.v1 handler compiles in check mode without resolving files; a script outside scope.protected or a check that cannot accept host_execution is CONFIG_SCHEMA', async () => {
  const f = await commandCheckFixture();
  try {
    const plan = assertOk(await compilePlan(f.loaded), 'check-mode compile with a command.v1 handler');
    const slot = plan.verifierSlots.find(item => item.handler.implementation === 'command.v1')!;
    assert.equal(slot.checkId, COMMAND_CHECK_ID); assert.equal(slot.implicit, null);
    assert.equal(slot.scriptDirectoryDigest, undefined, 'check mode has no repository and records nothing');
    assert.deepEqual(plan.evidenceNeeds, [{ checkId: COMMAND_CHECK_ID, levels: ['host_execution'] }]);
  } finally { await cleanupFixture(f); }
  const outside = await commandCheckFixture({ script: 'tools/x.sh', extra: [{ path: 'tools/x.sh', content: '#!/bin/sh\n', executable: true }] });
  try {
    const compiled = await compilePlan(outside.loaded); assert.equal(compiled.ok, false, 'script outside scope.protected'); if (!compiled.ok) assert.equal(compiled.error.code, 'CONFIG_SCHEMA');
  } finally { await cleanupFixture(outside); }
  const singleFileOnly = await commandCheckFixture({ protected: ['scripts/pass.sh'] });
  try {
    const compiled = await compilePlan(singleFileOnly.loaded);
    assert.equal(compiled.ok, false, 'single-file scope.protected does not protect parent directory');
    if (!compiled.ok) assert.equal(compiled.error.code, 'CONFIG_SCHEMA');
  } finally { await cleanupFixture(singleFileOnly); }
  const allProtected = await commandCheckFixture({ protected: ['**'] });
  try {
    const plan = assertOk(await compilePlan(allProtected.loaded), 'wildcard ** protects script directory');
    assert.equal(resolveStoreLeaseMs(allProtected.loaded, plan), 60_000);
  } finally { await cleanupFixture(allProtected); }
  const midTimeout = await commandCheckFixture({ parameters: { timeoutMs: 45_000 } });
  try {
    const plan = assertOk(await compilePlan(midTimeout.loaded), '45s command timeout');
    assert.equal(resolveStoreLeaseMs(midTimeout.loaded, plan), 75_000, 'at least 30s lease headroom above command.v1 timeoutMs');
  } finally { await cleanupFixture(midTimeout); }
  const disallowed = await commandCheckFixture({ allowed: ['local_execution'] });
  try {
    const compiled = await compilePlan(disallowed.loaded); assert.equal(compiled.ok, false, 'host_execution not an allowed level'); if (!compiled.ok) assert.equal(compiled.error.code, 'CONFIG_SCHEMA');
  } finally { await cleanupFixture(disallowed); }
});

test('admission resolves command.v1 scripts at sourceRevision through createCycle and refuses unprotected siblings, non-executable or missing scripts, and missing toolchain paths with exact codes', async () => {
  const cases: { readonly name: string; readonly options: CommandCheckFixtureOptions; readonly code: string }[] = [
    { name: 'unprotected-sibling', options: { protected: ['scripts/*.sh'], extra: [{ path: 'scripts/README.md', content: 'operator notes\n' }] }, code: 'CONFIG_SCHEMA' },
    { name: 'single-script-protected', options: { protected: ['scripts/pass.sh'] }, code: 'CONFIG_SCHEMA' },
    { name: 'non-executable-script', options: { script: 'scripts/noexec.sh', extra: [{ path: 'scripts/noexec.sh', content: '#!/bin/sh\n' }] }, code: 'CONFIG_REFERENCE' },
    { name: 'missing-shebang-script', options: { script: 'scripts/noshebang.sh', extra: [{ path: 'scripts/noshebang.sh', content: 'exit 0\n', executable: true }] }, code: 'CONFIG_REFERENCE' },
    { name: 'missing-script', options: { script: 'scripts/missing.sh' }, code: 'CONFIG_REFERENCE' },
    { name: 'missing-toolchain-path', options: { parameters: { toolchainPaths: ['missing/bin'] } }, code: 'CONFIG_REFERENCE' },
  ];
  for (const c of cases) {
    const f = await commandCheckFixture(c.options), runId = 'run-admission-' + c.name;
    try {
      await assert.rejects(createCycle({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }, {}), error => failureCode(error) === c.code, c.name);
      assert.equal(await lstat(join(f.runRoot, runId, 'run.json')).then(() => true, () => false), false, c.name + ': no run admitted');
    } finally { await cleanupFixture(f); }
  }

  // Unreferenced command.v1 handler in the registry (even root-level) does not trigger scanning or admission failure for its unreferenced script
  const fUnused = await commandCheckFixture();
  try {
    const installed = await installedHandlerDigests();
    set(fUnused.registry, ['spec', 'handlers'], [
      ...fUnused.registry.spec.handlers,
      {
        id: 'unused-root-command',
        version: 1,
        kind: 'check',
        implementation: 'command.v1',
        digest: installed['command.v1'],
        parameters: { checkId: 'unused-check', script: 'nonexistent-root.sh', args: [], env: {}, toolchainPaths: [], timeoutMs: 3000 },
        capabilities: ['host_execution'],
      },
    ]);
    await fUnused.save();
    const reloaded = assertOk(await fUnused.load(), 'load registry with unreferenced command.v1 handler');
    const context = await createCycle({ configuration: reloaded, repository: fUnused.repository, runRoot: fUnused.runRoot, runId: 'run-unused-cmd' }, {});
    await releaseContext(context);
  } finally {
    await cleanupFixture(fUnused);
  }
});

test('admission records the script directory digest in the command.v1 slot, planDigest covers it, and the digest equals what readLocalCheckScriptDirectory yields on the materialized baseline for version 1 and version 2 sources', async () => {
  const helper: FixtureExtra = { path: 'scripts/helper.sh', content: '#!/bin/sh\nexit 0\n', executable: true };
  const generated: FixtureExtra[] = Array.from({ length: 130 }, (_, index) => ({ path: `scripts/gen/${index}.sh`, content: '#!/bin/sh\n', executable: true }));
  for (const [label, extra] of [['v1', [helper]], ['v2', [helper, ...generated]]] as const) {
    const f = await commandCheckFixture({ extra }), runId = 'run-digest-' + label;
    try {
      const context = await createCycle({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }, {});
      try {
        assert.equal(context.source.version, label === 'v1' ? 1 : 2);
        const slot = context.plan.verifierSlots.find(item => item.handler.implementation === 'command.v1')!;
        const recorded = slot.scriptDirectoryDigest; assert.ok(recorded, label + ': digest recorded');
        const baselineDir = join(f.root, 'reader-baseline');
        if (context.source.version === 2) await materializeBaseline(context.source, baselineDir, context.owner, new AbortController().signal);
        else {
          await mkdir(baselineDir, { recursive: true });
          for (const item of context.source.artifacts) {
            const target = join(baselineDir, item.name); await mkdir(dirname(target), { recursive: true });
            await writeFile(target, item.bytes, { mode: item.mode === '100755' ? 0o755 : 0o644 });
          }
        }
        const entries = await readLocalCheckScriptDirectory(baselineDir, 'scripts/pass.sh');
        assert.deepEqual(recorded, localCheckScriptDirectoryDigest(entries), label + ': admission digest equals the reader digest');
        if (context.source.version === 1) assert.deepEqual(recorded, recordedScriptDigest(context.source, 'scripts/pass.sh'));
        assert.ok(entries.some(entry => entry.path === 'scripts/helper.sh'), 'siblings are part of the directory');
        const { planDigest, ...rest } = context.plan;
        assert.deepEqual(hash('loopwright.dev/controller/plan/v1\0' + canonical(rest)), planDigest, label + ': planDigest is the hash of the plan including the slot record');
        assert.ok(canonical(context.plan).includes(recorded!.hex), label + ': the slot digest is inside the digested canonical form');
        assert.deepEqual(context.owner.planDigest, planDigest, 'the run owner is bound to the final plan digest');
      } finally { await releaseContext(context); }
    } finally { await cleanupFixture(f); }
  }
});
