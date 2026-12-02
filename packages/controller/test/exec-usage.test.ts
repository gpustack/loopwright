import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reopenLocalRun, type Authority, type OperationRecord } from '@loopwright/state';
import { aggregateUsage, LIMITS, type ArtifactRef, type UsageSummary } from '@loopwright/core';
import { inspectRun, resumeCycle, runCycleWithPorts, type CycleExecution, type RunEvalReport } from '../src/index.js';
import { createCycle, Cycle, type RunDescriptor } from '../src/controller.js';
import { ControllerFailure, type ControllerDiagnostic } from '../src/errors.js';
import { collectExecUsage, EXEC_ROLE_METHOD, EXEC_ROLE_PRODUCER_ID, execUnknownUsageRequestId, execUsageRequestId } from '../src/exec-role.js';
import { installedHandlerDigests } from '../src/handlers.js';
import { parsePrivateJson } from '../src/parser.js';
import { journal, ProgressStore } from '../src/progress.js';
import { reconcileInterruptedOperations } from '../src/recovery.js';
import { stateValue } from '../src/storage.js';
import { configurationFixture } from './config-fixtures.js';
import { setFixture } from './progress-fixtures.js';

const CANARY_SECRET = 'EXEC_USAGE_CANARY_Aa11Bb22Cc33';
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  HOME: '/nonexistent',
  GIT_TERMINAL_PROMPT: '0',
});

const STUB_SOURCE = `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const mode = process.argv[2] ?? '';
const candidateDir = process.argv.at(-1) ?? '';

function writeCandidate(relPath, content) {
  const full = join(candidateDir, relPath);
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  writeFileSync(full, content, { mode: 0o600 });
}

function recordSpawn() {
  const sentinel = process.env.SENTINEL_FILE;
  if (sentinel) appendFileSync(sentinel, (process.env.LOOPWRIGHT_STEP_ID ?? '') + '\\n', { mode: 0o600 });
}

function nextCounter() {
  const counterFile = process.env.COUNTER_FILE;
  if (!counterFile) return 1;
  let count = 0;
  try {
    count = Number.parseInt(readFileSync(counterFile, 'utf8').trim(), 10) || 0;
  } catch {
    count = 0;
  }
  const next = count + 1;
  writeFileSync(counterFile, String(next), { mode: 0o600 });
  return next;
}

recordSpawn();

if (mode === 'reported-multi') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  writeFileSync(
    process.env.LOOPWRIGHT_USAGE_OUT,
    JSON.stringify({
      requests: [
        { requestId: 'req-1', inputTokens: 120, outputTokens: 30, costMicrousd: 1500 },
        { requestId: 'req-2', inputTokens: 80, outputTokens: 20, costMicrousd: 900 },
      ],
    }),
    { mode: 0o600 },
  );
  process.exit(0);
}

if (mode === 'reported-large-stdio') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  process.stdout.write('x'.repeat(100_000));
  process.stderr.write('y'.repeat(100_000));
  writeFileSync(
    process.env.LOOPWRIGHT_USAGE_OUT,
    JSON.stringify({
      requests: [
        { requestId: 'req-large', inputTokens: 45, outputTokens: 15, costMicrousd: 300 },
      ],
    }),
    { mode: 0o600 },
  );
  process.exit(0);
}

if (mode === 'no-usage') {
  writeCandidate('packages/hello.txt', 'no-usage\\n');
  process.exit(0);
}

if (mode === 'empty-usage') {
  writeCandidate('packages/hello.txt', 'empty-usage\\n');
  writeFileSync(process.env.LOOPWRIGHT_USAGE_OUT, JSON.stringify({ requests: [] }), { mode: 0o600 });
  process.exit(0);
}

if (mode === 'rework-collide') {
  const attempt = nextCounter();
  if (attempt === 1) {
    writeCandidate('packages/result.json', JSON.stringify({ ok: false }));
    writeFileSync(
      process.env.LOOPWRIGHT_USAGE_OUT,
      JSON.stringify({
        requests: [
          { requestId: 'req-1', inputTokens: 50, outputTokens: 10, costMicrousd: 400 },
          { requestId: 'a-very-long-request-id-exceeding-fifteen-chars', inputTokens: 25, outputTokens: 5, costMicrousd: 200 },
        ],
      }),
      { mode: 0o600 },
    );
  } else {
    writeCandidate('packages/result.json', JSON.stringify({ ok: true }));
    writeFileSync(
      process.env.LOOPWRIGHT_USAGE_OUT,
      JSON.stringify({
        requests: [
          { requestId: 'req-1', inputTokens: 70, outputTokens: 15, costMicrousd: 600 },
          { requestId: 'a-very-long-request-id-exceeding-fifteen-chars', inputTokens: 35, outputTokens: 10, costMicrousd: 300 },
        ],
      }),
      { mode: 0o600 },
    );
  }
  process.exit(0);
}

if (mode === 'reported-step-one') {
  writeCandidate('packages/step1.txt', 'step1\\n');
  writeFileSync(
    process.env.LOOPWRIGHT_USAGE_OUT,
    JSON.stringify({
      requests: [{ requestId: 'req-1', inputTokens: 100, outputTokens: 40, costMicrousd: 1200 }],
    }),
    { mode: 0o600 },
  );
  process.exit(0);
}

if (mode === 'reported-step-two') {
  writeCandidate('packages/step2.txt', 'step2\\n');
  writeFileSync(
    process.env.LOOPWRIGHT_USAGE_OUT,
    JSON.stringify({
      requests: [{ requestId: 'req-1', inputTokens: 60, outputTokens: 20, costMicrousd: 800 }],
    }),
    { mode: 0o600 },
  );
  process.exit(0);
}

if (mode === 'sleep') {
  setTimeout(() => {}, 60_000);
} else {
  process.stderr.write('unknown mode: ' + mode + '\\n');
  process.exit(2);
}
`;

function assertUsageEqual(actual: UsageSummary | null, expected: UsageSummary | null): void {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));
}

function assertOk<T>(res: { readonly ok: boolean; readonly value?: T; readonly error?: ControllerDiagnostic }, msg = ''): T {
  assert.equal(res.ok, true, `${msg}: ${JSON.stringify(res.error)}`);
  if (!res.ok) throw new Error('expected ok');
  return res.value as T;
}

async function cleanupFixtureRoot(root: string): Promise<void> {
  const openUp = async (abs: string): Promise<void> => {
    const st = await lstat(abs).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    await chmod(abs, 0o700).catch(() => undefined);
    for (const entry of await readdir(abs).catch(() => [] as string[])) {
      await openUp(join(abs, entry));
    }
  };
  await openUp(root);
}

interface ExecUsageFixtureOptions {
  readonly mode: string;
  readonly secondMode?: string;
  readonly checkPath?: string;
  readonly initialResultOk?: boolean;
  readonly verifyOnRework?: number;
  readonly maxModelCalls?: number;
  readonly captureBytes?: number;
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

async function execUsageFixture(options: ExecUsageFixtureOptions) {
  const f = await configurationFixture();
  const repository = join(f.root, 'repository');
  const runRoot = join(f.root, 'runs');
  const stubPath = join(f.operator, 'exec-usage-stub.mjs');
  const sentinelPath = join(f.root, 'spawn-sentinel.log');
  const counterPath = join(f.root, 'rework-counter.txt');
  await mkdir(repository, { mode: 0o700 });
  await writeFile(stubPath, STUB_SOURCE, { mode: 0o600 });

  const checkPath = options.checkPath ?? 'result.json';
  const checkAbs = join(repository, checkPath);
  await mkdir(join(repository, 'packages'), { recursive: true, mode: 0o700 });
  await writeFile(checkAbs, JSON.stringify({ ok: options.initialResultOk ?? true }), { mode: 0o600 });
  await writeFile(join(repository, 'packages', 'seed.txt'), 'seed\n', { mode: 0o600 });

  const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env: GIT_ENV, encoding: 'utf8' });
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Controller Fixture', '-c', 'user.email=fixture@localhost.invalid', 'commit', '-qm', 'initial baseline']);
  const revision = git(['rev-parse', 'HEAD']).trim();

  f.environment['LLM_TOKEN'] = CANARY_SECRET;

  const installed = await installedHandlerDigests();
  const baseHandlers = f.registry.spec.handlers.map(handler =>
    handler.id === 'tests'
      ? {
          ...handler,
          digest: installed['json-artifact.v1'],
          parameters: { ...handler.parameters, path: checkPath },
        }
      : handler,
  );

  const envMap = {
    FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1',
    SENTINEL_FILE: sentinelPath,
    COUNTER_FILE: counterPath,
    ...(options.extraEnv ?? {}),
  };

  const secondRoleProfile = options.secondMode !== undefined
    ? [{
        id: 'finisher',
        adapter: 'exec' as const,
        runtimeRef: null,
        providerCredentialRef: null,
        selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
        tools: ['read', 'write', 'edit'],
        mcp: null,
        exec: {
          command: [process.execPath, stubPath],
          args: [options.secondMode],
          env: envMap,
          credentialRefs: ['llm-token'],
          timeoutMs: options.timeoutMs ?? 20_000,
          ...(options.captureBytes !== undefined ? { captureBytes: options.captureBytes } : {}),
        },
      }]
    : [];

  setFixture(f.registry, ['spec', 'runtimeProfiles'], []);
  setFixture(f.registry, ['spec', 'resources'], []);
  setFixture(f.registry, ['spec', 'handlers'], baseHandlers);
  setFixture(f.registry, ['spec', 'credentialBindings'], [{
    id: 'llm-token',
    consumer: 'exec',
    destinationRef: 'openai',
    environmentNames: ['LLM_TOKEN'],
    template: '${LLM_TOKEN}',
  }]);
  setFixture(f.registry, ['spec', 'environmentBindings'], [{
    name: 'LLM_TOKEN',
    classification: 'credential',
    paths: ['/spec/credentials/0/template'],
  }]);
  setFixture(f.registry, ['spec', 'roleProfiles'], [
    {
      id: 'author',
      adapter: 'exec',
      runtimeRef: null,
      providerCredentialRef: null,
      selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
      tools: ['read', 'write', 'edit'],
      mcp: null,
      exec: {
        command: [process.execPath, stubPath],
        args: [options.mode],
        env: envMap,
        credentialRefs: ['llm-token'],
        timeoutMs: options.timeoutMs ?? 20_000,
        ...(options.captureBytes !== undefined ? { captureBytes: options.captureBytes } : {}),
      },
    },
    ...secondRoleProfile,
  ]);

  setFixture(f.config, ['spec', 'credentials'], [{ ref: 'llm-token', template: '${LLM_TOKEN}' }]);
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision);
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
  if (options.maxModelCalls !== undefined) {
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxModelCalls'], options.maxModelCalls);
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxConcurrency'], Math.min(1, options.maxModelCalls));
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxFormatRepairs'], Math.min(1, options.maxModelCalls));
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxImplementationRepairs'], Math.min(1, options.maxModelCalls));
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxTransportRetries'], Math.min(1, options.maxModelCalls));
  }
  setFixture(f.config, ['spec', 'task', 'spec', 'roles'], [
    {
      id: 'author',
      adapter: 'exec',
      provider: 'openai',
      model: 'gpt-5',
      thinking: 'medium',
      tools: ['read', 'write'],
    },
    ...(options.secondMode !== undefined
      ? [{
          id: 'finisher',
          adapter: 'exec' as const,
          provider: 'openai',
          model: 'gpt-5',
          thinking: 'medium',
          tools: ['read', 'write'],
        }]
      : []),
  ]);
  setFixture(f.config, ['spec', 'profiles', 'roles'], [
    { roleId: 'author', profileRef: 'author' },
    ...(options.secondMode !== undefined ? [{ roleId: 'finisher', profileRef: 'finisher' }] : []),
  ]);

  if (options.secondMode !== undefined) {
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'author', dependsOn: [] },
      { id: 'finish', kind: 'agent', uses: 'package.patch', roleId: 'finisher', dependsOn: ['implement'] },
      { id: 'verify', kind: 'check', uses: 'tests', roleId: null, dependsOn: ['finish'] },
    ]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'implement', handlerRef: 'package.patch' },
      { stepId: 'finish', handlerRef: 'package.patch' },
      { stepId: 'verify', handlerRef: 'tests' },
    ]);
  } else {
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'author', dependsOn: [] },
      {
        id: 'verify',
        kind: 'check',
        uses: 'tests',
        roleId: null,
        dependsOn: ['implement'],
        ...(options.verifyOnRework !== undefined ? { onRework: { rejectTo: 'implement', maxReworks: options.verifyOnRework } } : {}),
      },
    ]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'implement', handlerRef: 'package.patch' },
      { stepId: 'verify', handlerRef: 'tests' },
    ]);
  }

  await f.save();
  const loaded = assertOk(await f.load(), 'load exec usage fixture');
  return {
    ...f,
    repository,
    runRoot,
    sentinelPath,
    counterPath,
    loaded,
    closeFixture: async () => {
      await cleanupFixtureRoot(f.root);
      await f.cleanup();
    },
  };
}

async function readStoreJournal(runRoot: string, runId: string) {
  const runDir = join(runRoot, runId);
  const descriptor = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8')) as RunDescriptor;
  const artifactsDir = join(runDir, 'artifacts');
  const reader = { read: async (ref: ArtifactRef) => new Uint8Array(await readFile(join(artifactsDir, ref.name))) };
  const plan = parsePrivateJson(await reader.read(descriptor.plan), 4_194_304) as unknown as import('../src/types.js').CompiledPlan;
  const store = stateValue(reopenLocalRun(descriptor.identity));
  try {
    const progress = new ProgressStore(store, null, reader, plan, descriptor.identity.lock, descriptor.plan, descriptor.source);
    const head = await progress.read();
    const records = journal(store);
    return { descriptor, artifactsDir, plan, head, records };
  } finally {
    stateValue(store.close());
  }
}

test('reported exec usage aggregates into RunResult, inspectRun, usage.json, and run-eval without writing LocalRunStore.requests', async () => {
  const f = await execUsageFixture({ mode: 'reported-multi' });
  const runId = 'exec-usage-reported-multi';
  try {
    const execution: CycleExecution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'runCycleWithPorts',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');

    const usage = execution.result.spec.usage;
    assert.equal(usage.requests.length, 2);
    assert.deepEqual(usage.inputTokens, { knownSubtotal: 200, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.outputTokens, { knownSubtotal: 50, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.totalTokens, { knownSubtotal: 250, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.costMicrousd, { knownSubtotal: 2400, unknownCount: 0, completeness: 'complete', provenance: 'reported' });

    const { records } = await readStoreJournal(f.runRoot, runId);
    assert.equal(records.requests.length, 0, 'LocalRunStore.requests stays empty for exec runs');

    const outputDir = join(f.root, 'inspect-reported');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: outputDir }), 'inspectRun');
    assertUsageEqual(inspected.usage, usage);
    assert.equal(inspected.status.currentState?.ledger.admittedCalls, 1);

    const usageDoc = JSON.parse(await readFile(join(outputDir, 'usage.json'), 'utf8')) as {
      readonly ledger: { readonly admittedCalls: number };
      readonly requests: readonly { readonly requestId: string; readonly source?: string; readonly usageReported?: boolean }[];
      readonly summary: UsageSummary | null;
    };
    assert.equal(usageDoc.ledger.admittedCalls, 1);
    assert.equal(usageDoc.requests.length, 2);
    assert.equal(usageDoc.requests.every(r => r.source === 'exec' && r.usageReported === true), true);
    assertUsageEqual(usageDoc.summary, usage);

    const runEval = JSON.parse(await readFile(join(outputDir, 'run-eval.json'), 'utf8')) as RunEvalReport;
    assert.equal(runEval.toolTelemetry, 'unavailable');
    assert.equal(runEval.toolRepeats.circuitBreaker, 'unavailable');
    assert.equal(runEval.breakdown.totals.modelCalls, 1);
    assert.equal(runEval.breakdown.totals.toolCalls, 0);
    assert.deepEqual(runEval.breakdown.totals.tokens, { input: 200, output: 50, total: 250 });
    assert.equal(runEval.breakdown.totals.costMicrousd, 2400);
    assert.equal(runEval.breakdown.totals.costCompleteness, 'complete');
    const implStep = runEval.breakdown.byStep.find(s => s.stepId === 'implement');
    assert.ok(implStep);
    assert.equal(implStep.modelCalls, 1);
    assert.equal(implStep.costMicrousd, 2400);
    assert.equal(implStep.costCompleteness, 'complete');
    assert.deepEqual(implStep.tokens, { input: 200, output: 50, total: 250 });
    const authorRole = runEval.breakdown.byRole.find(r => r.roleId === 'author');
    assert.ok(authorRole);
    assert.equal(authorRole.modelCalls, 1);
    assert.equal(authorRole.costMicrousd, 2400);
    assert.equal(authorRole.costCompleteness, 'complete');
  } finally {
    await f.closeFixture();
  }

  // Also verify large exec-outcome (> 65_536 bytes of captured stdout/stderr) parses cleanly with EXEC_OUTCOME_MAX_BYTES
  const fLarge = await execUsageFixture({ mode: 'reported-large-stdio', captureBytes: 262_144 });
  const runIdLarge = 'exec-usage-large-stdio';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: fLarge.loaded, repository: fLarge.repository, runRoot: fLarge.runRoot, runId: runIdLarge }),
      'run large stdio',
    );
    assert.equal(execution.kind, 'result');
    if (execution.kind !== 'result') return;
    assert.deepEqual(execution.result.spec.usage.costMicrousd, {
      knownSubtotal: 300,
      unknownCount: 0,
      completeness: 'complete',
      provenance: 'reported',
    });
    const inspected = assertOk(await inspectRun({ runRoot: fLarge.runRoot, runId: runIdLarge }), 'inspect large stdio');
    assert.equal(inspected.runEval?.breakdown.totals.costMicrousd, 300);
    assert.equal(inspected.runEval?.breakdown.totals.costCompleteness, 'complete');
  } finally {
    await fLarge.closeFixture();
  }
});

test('missing usage file records unknown provenance and unavailable cost rather than reported zero', async () => {
  const f = await execUsageFixture({ mode: 'no-usage' });
  const runId = 'exec-usage-missing';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'runCycleWithPorts',
    );
    assert.equal(execution.kind, 'result');
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');

    const usage = execution.result.spec.usage;
    assert.equal(usage.requests.length, 1);
    assert.deepEqual(usage.inputTokens, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(usage.outputTokens, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(usage.totalTokens, { knownSubtotal: 0, unknownCount: 2, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(usage.costMicrousd, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });

    const { records } = await readStoreJournal(f.runRoot, runId);
    assert.equal(records.requests.length, 0);

    const outputDir = join(f.root, 'inspect-missing');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: outputDir }), 'inspectRun');
    assertUsageEqual(inspected.usage, usage);
    assert.ok(inspected.runEval !== null);
    assert.equal(inspected.runEval!.toolTelemetry, 'unavailable');
    assert.equal(inspected.runEval!.toolRepeats.circuitBreaker, 'unavailable');
    assert.equal(inspected.runEval!.breakdown.totals.modelCalls, 1);
    assert.equal(inspected.runEval!.breakdown.totals.costMicrousd, null);
    assert.equal(inspected.runEval!.breakdown.totals.costCompleteness, 'unavailable');
  } finally {
    await f.closeFixture();
  }
});

test('explicit empty usage file reports complete reported zero usage', async () => {
  const f = await execUsageFixture({ mode: 'empty-usage' });
  const runId = 'exec-usage-empty';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'runCycleWithPorts',
    );
    assert.equal(execution.kind, 'result');
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');

    const usage = execution.result.spec.usage;
    assert.equal(usage.requests.length, 0);
    assert.deepEqual(usage.inputTokens, { knownSubtotal: 0, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.outputTokens, { knownSubtotal: 0, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.totalTokens, { knownSubtotal: 0, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.costMicrousd, { knownSubtotal: 0, unknownCount: 0, completeness: 'complete', provenance: 'reported' });

    const outputDir = join(f.root, 'inspect-empty');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: outputDir }), 'inspectRun');
    assertUsageEqual(inspected.usage, usage);
    assert.equal(inspected.runEval?.toolTelemetry, 'unavailable');
    assert.equal(inspected.runEval?.toolRepeats.circuitBreaker, 'unavailable');
    assert.equal(inspected.runEval?.breakdown.totals.modelCalls, 1);
    assert.equal(inspected.runEval?.breakdown.totals.costMicrousd, 0);
    assert.equal(inspected.runEval?.breakdown.totals.costCompleteness, 'complete');
  } finally {
    await f.closeFixture();
  }
});

test('rework attempts namespace colliding requestIds cleanly and mixed reported plus unknown yields partial totals', async () => {
  // Part A: check onRework triggers two attempts both emitting identical requestIds (short and long)
  const fRework = await execUsageFixture({
    mode: 'rework-collide',
    checkPath: 'packages/result.json',
    initialResultOk: false,
    verifyOnRework: 1,
  });
  try {
    const execution = assertOk(
      await runCycleWithPorts({
        configuration: fRework.loaded,
        repository: fRework.repository,
        runRoot: fRework.runRoot,
        runId: 'exec-usage-rework-collide',
      }),
      'rework run',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');

    const usage = execution.result.spec.usage;
    assert.equal(usage.requests.length, 4, 'all 4 reported requests across 2 attempts preserved');
    assert.equal(new Set(usage.requests.map(r => r.requestId)).size, 4, 'namespaced requestIds are distinct');
    assert.deepEqual(usage.inputTokens, { knownSubtotal: 180, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.outputTokens, { knownSubtotal: 40, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.totalTokens, { knownSubtotal: 220, unknownCount: 0, completeness: 'complete', provenance: 'reported' });
    assert.deepEqual(usage.costMicrousd, { knownSubtotal: 1500, unknownCount: 0, completeness: 'complete', provenance: 'reported' });

    const inspected = assertOk(
      await inspectRun({ runRoot: fRework.runRoot, runId: 'exec-usage-rework-collide' }),
      'inspect rework',
    );
    assert.equal(inspected.runEval?.breakdown.totals.modelCalls, 2);
    assert.equal(inspected.runEval?.breakdown.totals.costMicrousd, 1500);
    assert.equal(inspected.runEval?.breakdown.totals.costCompleteness, 'complete');
  } finally {
    await fRework.closeFixture();
  }

  // Part B: 2-step DAG where step 1 reports usage and step 2 omits usage -> partial totals
  const fMixed = await execUsageFixture({ mode: 'reported-step-one', secondMode: 'no-usage' });
  const runIdMixed = 'exec-usage-mixed-partial';
  try {
    const execution = assertOk(
      await runCycleWithPorts({
        configuration: fMixed.loaded,
        repository: fMixed.repository,
        runRoot: fMixed.runRoot,
        runId: runIdMixed,
      }),
      'mixed run',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');

    const usage = execution.result.spec.usage;
    assert.equal(usage.requests.length, 2);
    assert.deepEqual(usage.inputTokens, { knownSubtotal: 100, unknownCount: 1, completeness: 'partial', provenance: 'reported' });
    assert.deepEqual(usage.outputTokens, { knownSubtotal: 40, unknownCount: 1, completeness: 'partial', provenance: 'reported' });
    assert.deepEqual(usage.totalTokens, { knownSubtotal: 140, unknownCount: 2, completeness: 'partial', provenance: 'reported' });
    assert.deepEqual(usage.costMicrousd, { knownSubtotal: 1200, unknownCount: 1, completeness: 'partial', provenance: 'reported' });

    const inspected = assertOk(await inspectRun({ runRoot: fMixed.runRoot, runId: runIdMixed }), 'inspect mixed');
    assert.ok(inspected.runEval !== null);
    assert.equal(inspected.runEval!.breakdown.totals.modelCalls, 2);
    assert.equal(inspected.runEval!.breakdown.totals.costMicrousd, 1200);
    assert.equal(inspected.runEval!.breakdown.totals.costCompleteness, 'partial');
    assert.equal(inspected.runEval!.breakdown.byStep.find(s => s.stepId === 'implement')?.costCompleteness, 'complete');
    assert.equal(inspected.runEval!.breakdown.byStep.find(s => s.stepId === 'finish')?.costCompleteness, 'unavailable');
  } finally {
    await fMixed.closeFixture();
  }
});

test('maxModelCalls enforces hard admission before spawning a second exec step and settles exhausted', async () => {
  const f = await execUsageFixture({
    mode: 'reported-step-one',
    secondMode: 'reported-step-two',
    maxModelCalls: 1,
  });
  const runId = 'exec-usage-max-model-calls';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run with maxModelCalls=1',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'exhausted');

    const spawns = (await readFile(f.sentinelPath, 'utf8')).trim().split('\n').filter(Boolean);
    assert.deepEqual(spawns, ['implement'], 'second exec step never spawned');

    const { artifactsDir, records } = await readStoreJournal(f.runRoot, runId);
    const execOps = records.operations.filter(op => op.intent.effect === 'local_write' && op.intent.targetIdentity.startsWith('exec:'));
    assert.equal(execOps.length, 1, 'zero second exec operation in SQLite store');
    const bindings = (await readdir(artifactsDir)).filter(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
    assert.equal(bindings.length, 1, 'only one exec binding marker');

    const outputDir = join(f.root, 'inspect-exhausted');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: outputDir }), 'inspect exhausted');
    assert.equal(inspected.status.currentState?.ledger.admittedCalls, 1);
    assertUsageEqual(inspected.usage, execution.result.spec.usage);
    const usageDoc = JSON.parse(await readFile(join(outputDir, 'usage.json'), 'utf8')) as {
      readonly ledger: { readonly admittedCalls: number };
      readonly requests: readonly unknown[];
      readonly summary: UsageSummary | null;
    };
    assert.equal(usageDoc.ledger.admittedCalls, 1);
    assert.equal(usageDoc.requests.length, 1);
    assert.deepEqual(usageDoc.summary?.costMicrousd, {
      knownSubtotal: 1200,
      unknownCount: 0,
      completeness: 'complete',
      provenance: 'reported',
    });
  } finally {
    await f.closeFixture();
  }
});

test('fallback inspectRun without result.json reports unknown provenance for interrupted exec settled as exec_unknown', { timeout: 30_000 }, async () => {
  const f = await execUsageFixture({ mode: 'sleep', timeoutMs: 20_000 });
  const runId = 'exec-usage-crash-unknown';
  const input = { configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId };
  const context = await createCycle(input, {});
  const original = stateValue(context.store.inspect());
  let cycle: Cycle | null = null;
  let recoveryAuth: Authority | null = null;
  try {
    cycle = new Cycle(context);
    await cycle.bootstrap();
    const continuation = cycle.role('implement').then(
      () => assert.fail('interrupted exec continuation must not complete'),
      err => {
        assert.ok(err instanceof ControllerFailure);
      },
    );

    let binding: Record<string, unknown> | null = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const names = await readdir(context.artifacts.directory).catch(() => [] as string[]);
      const found = names.find(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
      if (found) {
        try {
          binding = JSON.parse(await readFile(join(context.artifacts.directory, found), 'utf8')) as Record<string, unknown>;
          break;
        } catch {
          // wait for fsync
        }
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(binding, 'binding marker written');

    await cycle.deadline.dispose();
    stateValue(context.store.release(context.authority));
    const crashedHead = await context.progress.read();
    const view = stateValue(context.store.inspect());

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

    await cycle.events.close();
    stateValue(context.store.release(recoveryAuth));
    recoveryAuth = null;
    stateValue(context.store.close());
    await context.owner.release();
    cycle = null;

    const resumed = await resumeCycle(input);
    assert.equal(resumed.ok, false);
    if (!resumed.ok) assert.equal(resumed.error.code, 'RECOVERY_REQUIRED');

    const outputDir = join(f.root, 'inspect-crashed');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: outputDir }), 'inspect crashed run');
    assert.equal(inspected.manifest?.entries.find(e => e.name === 'result.json')?.presence, 'absent');
    assert.ok(inspected.usage !== null, 'fallback usage summary is populated');
    assert.equal(inspected.usage!.requests.length, 1);
    assert.deepEqual(inspected.usage!.inputTokens, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(inspected.usage!.outputTokens, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(inspected.usage!.totalTokens, { knownSubtotal: 0, unknownCount: 2, completeness: 'partial', provenance: 'unknown' });
    assert.deepEqual(inspected.usage!.costMicrousd, { knownSubtotal: 0, unknownCount: 1, completeness: 'partial', provenance: 'unknown' });

    const usageDoc = JSON.parse(await readFile(join(outputDir, 'usage.json'), 'utf8')) as {
      readonly ledger: { readonly admittedCalls: number };
      readonly requests: readonly { readonly usageReported?: boolean }[];
      readonly summary: UsageSummary | null;
    };
    assert.equal(usageDoc.ledger.admittedCalls, 1);
    assert.equal(usageDoc.requests.length, 1);
    assert.equal(usageDoc.requests[0]!.usageReported, false);
    assertUsageEqual(usageDoc.summary, inspected.usage);

    assert.equal(inspected.runEval?.toolTelemetry, 'unavailable');
    assert.equal(inspected.runEval?.toolRepeats.circuitBreaker, 'unavailable');
    assert.equal(inspected.runEval?.breakdown.totals.modelCalls, 1);
    assert.equal(inspected.runEval?.breakdown.totals.costMicrousd, null);
    assert.equal(inspected.runEval?.breakdown.totals.costCompleteness, 'unavailable');
  } finally {
    if (cycle) {
      await cycle.deadline.dispose().catch(() => undefined);
      await cycle.events.close().catch(() => undefined);
      if (recoveryAuth) {
        try { stateValue(context.store.release(recoveryAuth)); } catch { /* ignore */ }
      }
      try { stateValue(context.store.close()); } catch { /* ignore */ }
      await context.owner.release().catch(() => undefined);
    }
    await f.closeFixture();
  }
});

test('collectExecUsage namespaces ids unambiguously, skips not_executed, handles unreadable outcomes as unknown, and bounds LIMITS.requests', async () => {
  const idPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
  const attemptA = 'attempt.' + 'a'.repeat(40);
  const attemptB = 'attempt.' + 'b'.repeat(40);
  const shortA = execUsageRequestId(attemptA, 'req-1');
  const shortB = execUsageRequestId(attemptB, 'req-1');
  const longA = execUsageRequestId(attemptA, 'request-id-exceeding-fifteen-characters');
  const ambig1 = execUsageRequestId('a.b', 'c');
  const ambig2 = execUsageRequestId('a', 'b.c');
  const unkA = execUnknownUsageRequestId('exec.' + '1'.repeat(40), attemptA);

  for (const candidate of [shortA, shortB, longA, ambig1, ambig2, unkA]) {
    assert.ok(candidate.length <= LIMITS.identifier, `id within limit: ${candidate}`);
    assert.match(candidate, idPattern, `valid identifier: ${candidate}`);
  }
  assert.notEqual(shortA, shortB);
  assert.notEqual(ambig1, ambig2);
  assert.notEqual(shortA, unkA);

  const digest = { algorithm: 'sha256' as const, hex: '0'.repeat(64) };
  const makeExecOp = (
    sequence: number,
    attemptId: string,
    state: OperationRecord['state'],
    outcome: 'succeeded' | 'failed' | 'not_executed' | null,
    artifactName = 'exec-outcome-' + sequence + '.json',
  ): OperationRecord => ({
    sequence,
    intent: {
      operationId: 'exec.' + String(sequence).padStart(40, '0'),
      nodeId: 'implement',
      attemptId,
      effect: 'local_write',
      requestDigest: digest,
      targetIdentity: 'exec:implement:' + sequence + ':' + '0'.repeat(64),
    },
    intentDigest: digest,
    intentGeneration: 1,
    state,
    dispatch: {
      generation: 1,
      dispatchId: 'dispatch.' + sequence,
      revision: sequence,
    },
    linkedRequestId: null,
    initialReceipt: outcome === null
      ? null
      : {
          receiptId: 'receipt.' + sequence,
          outcome,
          evidence: {
            evidenceId: 'ev.' + sequence,
            producerId: EXEC_ROLE_PRODUCER_ID,
            method: EXEC_ROLE_METHOD,
            subject: {
              storeId: 'store.1',
              runId: 'run-1',
              lockHash: digest,
              operationId: 'exec.' + String(sequence).padStart(40, '0'),
              requestId: null,
              intentDigest: digest,
              dispatchGeneration: 1,
              dispatchId: 'dispatch.' + sequence,
            },
            artifact: { name: artifactName, digest, byteLength: 32 },
          },
        },
    reconciliation: null,
    unresolvedReason: null,
  });

  const opNotExecuted = makeExecOp(1, attemptA, 'confirmed', 'not_executed');
  const opUnreadable = makeExecOp(2, attemptA, 'confirmed', 'succeeded', 'missing.json');
  const opUncertain = makeExecOp(3, attemptB, 'dispatch_uncertain', null);
  const opCorrupt = makeExecOp(4, 'attempt.' + 'c'.repeat(40), 'confirmed', 'succeeded', 'corrupt.json');

  const fakeArtifacts = {
    async read(ref: ArtifactRef): Promise<Uint8Array> {
      if (ref.name === 'corrupt.json') return Buffer.from('{"version":1,"usageReported":true,"usage":"not-array"}');
      throw new Error('ENOENT');
    },
  };

  const collected = await collectExecUsage([opNotExecuted, opUnreadable, opUncertain, opCorrupt], fakeArtifacts);
  assert.equal(collected.entries.length, 3, 'not_executed skipped; 3 remaining ops emitted');
  assert.equal(collected.entries.every(e => e.usageReported === false), true);
  assert.equal(collected.requests.length, 3);
  const summary = aggregateUsage(collected.requests);
  assert.equal(summary.ok, true);
  if (summary.ok) {
    assert.equal(summary.value.costMicrousd.provenance, 'unknown');
    assert.equal(summary.value.costMicrousd.unknownCount, 3);
  }

  const bigReqs = Array.from({ length: 600 }, (_, i) => ({
    requestId: 'req-' + i,
    inputTokens: 1,
    outputTokens: 1,
    costMicrousd: 1,
  }));
  const opBig1 = makeExecOp(10, 'attempt.' + '1'.repeat(40), 'confirmed', 'succeeded', 'big-1.json');
  const opBig2 = makeExecOp(11, 'attempt.' + '2'.repeat(40), 'confirmed', 'succeeded', 'big-2.json');
  const bigArtifacts = {
    async read(ref: ArtifactRef): Promise<Uint8Array> {
      const op = ref.name === 'big-1.json' ? opBig1 : opBig2;
      return Buffer.from(JSON.stringify({
        version: 1,
        operationId: op.intent.operationId,
        attemptId: op.intent.attemptId,
        usageReported: true,
        usage: bigReqs,
      }));
    },
  };
  const bigCollected = await collectExecUsage([opBig1, opBig2], bigArtifacts);
  assert.equal(bigCollected.requests.length, LIMITS.requests + 1);
  const overflow = aggregateUsage(bigCollected.requests);
  assert.equal(overflow.ok, false);
});
