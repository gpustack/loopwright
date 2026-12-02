import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reopenLocalRun } from '@loopwright/state';
import type { ArtifactRef } from '@loopwright/core';
import { inspectRun, runCycleWithPorts, stepCancel, stepNext, stepSubmit, type CycleExecution } from '../src/index.js';
import type { RunDescriptor } from '../src/controller.js';
import { ControllerFailure, type ControllerDiagnostic } from '../src/errors.js';
import { installedHandlerDigests } from '../src/handlers.js';
import { ControllerOwner } from '../src/ownership.js';
import { parsePrivateJson } from '../src/parser.js';
import { journal, phaseCheckpointId, ProgressStore } from '../src/progress.js';
import { hash } from '../src/schema.js';
import { stateValue } from '../src/storage.js';
import { normalizeSubmission } from '../src/submission.js';
import { configurationFixture } from './config-fixtures.js';
import { setFixture } from './progress-fixtures.js';

const CANARY_SECRET = 'EXEC_INTEGRATION_CANARY_Zz99Yy88Xx77';
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  HOME: '/nonexistent',
  GIT_TERMINAL_PROMPT: '0',
});

const STUB_SOURCE = `import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const mode = process.argv[2] ?? '';
const promptFile = process.argv.at(-2) ?? '';
const candidateDir = process.argv.at(-1) ?? '';

function writeCandidate(relPath, content) {
  const full = join(candidateDir, relPath);
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  writeFileSync(full, content, { mode: 0o600 });
}

if (mode === 'write-inside') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  process.stdout.write('Plain free-text commentary, not JSON at all!\\n');
  process.exit(0);
}
if (mode === 'write-inside-with-usage') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  writeFileSync(
    process.env.LOOPWRIGHT_USAGE_OUT,
    JSON.stringify({ requests: [{ requestId: 'req_1', inputTokens: 80, outputTokens: 20, costMicrousd: 900 }] }),
    { mode: 0o600 },
  );
  process.exit(0);
}
if (mode === 'write-outside') {
  writeCandidate('docs/outside.txt', 'outside\\n');
  process.exit(0);
}
if (mode === 'exit-3') {
  process.stderr.write('diagnostic context\\nneed a human decision\\n');
  process.exit(3);
}
if (mode === 'exit-7') {
  process.stderr.write('step failed hard\\n');
  process.exit(7);
}
if (mode === 'print-env') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  const prompt = readFileSync(promptFile, 'utf8');
  process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv, cwd: process.cwd(), prompt }));
  process.exit(0);
}
if (mode === 'print-secret') {
  writeCandidate('packages/hello.txt', 'hello\\n');
  const secret = process.env.LLM_TOKEN ?? '';
  process.stdout.write('out=' + secret + '\\n');
  process.stderr.write('err=' + secret + '\\n');
  process.exit(0);
}
if (mode === 'fork-bg-exit-0') {
  const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  bg.unref();
  process.exit(0);
}
if (mode === 'sleep') {
  setTimeout(() => {}, 60_000);
} else {
  process.stderr.write('unknown mode: ' + mode + '\\n');
  process.exit(2);
}
`;

function assertOk<T>(res: { readonly ok: boolean; readonly value?: T; readonly error?: ControllerDiagnostic }, msg = ''): T {
  assert.equal(res.ok, true, `${msg}: ${JSON.stringify(res.error)}`);
  if (!res.ok) throw new Error('expected ok');
  return res.value as T;
}

function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitForJsonFile(path: string, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    } catch {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + path);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

async function findBindingMarker(artifactsDir: string, timeoutMs = 10_000): Promise<{ readonly path: string; readonly data: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const names = await readdir(artifactsDir).catch(() => [] as string[]);
    const found = names.find(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
    if (found) {
      const full = join(artifactsDir, found);
      const data = await waitForJsonFile(full, 5_000);
      return { path: full, data };
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for exec binding marker in ' + artifactsDir);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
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

interface ExecFixtureOptions {
  readonly mode?: string;
  readonly timeoutMs?: number;
  readonly resultOk?: boolean;
  readonly verifyOnRework?: number;
  readonly maxImplementationRepairs?: number;
  readonly withResource?: boolean;
  readonly wallTimeMs?: number;
  readonly drainReserveMs?: number;
  readonly multiAgentSecondMode?: string;
  readonly parallelFailingCheck?: boolean;
}

async function execIntegrationFixture(options: ExecFixtureOptions = {}) {
  const f = await configurationFixture();
  const repository = join(f.root, 'repository');
  const runRoot = join(f.root, 'runs');
  const stubPath = join(f.operator, 'exec-stub.mjs');
  await mkdir(repository, { mode: 0o700 });
  await writeFile(stubPath, STUB_SOURCE, { mode: 0o600 });

  const resultOk = options.resultOk ?? true;
  await writeFile(join(repository, 'result.json'), JSON.stringify({ ok: resultOk }), { mode: 0o600 });
  await mkdir(join(repository, 'packages'), { mode: 0o700 });
  await writeFile(join(repository, 'packages', 'seed.txt'), 'seed\n', { mode: 0o600 });

  const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env: GIT_ENV, encoding: 'utf8' });
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Controller Fixture', '-c', 'user.email=fixture@localhost.invalid', 'commit', '-qm', 'initial baseline']);
  const revision = git(['rev-parse', 'HEAD']).trim();

  f.environment['LLM_TOKEN'] = CANARY_SECRET;

  const resources: { id: string; kind: 'instruction'; path: string; digest: ReturnType<typeof hash> }[] = [];
  if (options.withResource) {
    const docBytes = Buffer.from('# Author Context\nFollow scope rules.\n', 'utf8');
    await writeFile(join(f.operator, 'guide.md'), docBytes, { mode: 0o600 });
    resources.push({ id: 'author-guide', kind: 'instruction', path: 'guide.md', digest: hash(docBytes) });
  }

  const installed = await installedHandlerDigests();
  const extraHandlers = options.parallelFailingCheck
    ? [{
        id: 'early-check',
        kind: 'check' as const,
        implementation: 'json-artifact.v1' as const,
        version: 1 as const,
        digest: installed['json-artifact.v1'],
        parameters: { checkId: 'early', path: 'result.json', required: ['ok'], equals: { ok: true } },
        capabilities: ['inert_bytes', 'read_only'],
      }]
    : [];

  const secondRoleProfile = options.multiAgentSecondMode !== undefined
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
          args: [options.multiAgentSecondMode],
          env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
          credentialRefs: ['llm-token'],
          timeoutMs: options.timeoutMs ?? 20_000,
        },
      }]
    : [];

  setFixture(f.registry, ['spec', 'runtimeProfiles'], []);
  setFixture(f.registry, ['spec', 'resources'], resources);
  setFixture(f.registry, ['spec', 'handlers'], [...f.registry.spec.handlers, ...extraHandlers]);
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
        args: [options.mode ?? 'write-inside'],
        env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
        credentialRefs: ['llm-token'],
        timeoutMs: options.timeoutMs ?? 20_000,
      },
    },
    ...secondRoleProfile,
  ]);

  setFixture(f.config, ['spec', 'credentials'], [{ ref: 'llm-token', template: '${LLM_TOKEN}' }]);
  if (options.drainReserveMs !== undefined) {
    setFixture(f.config, ['spec', 'controls', 'drainReserveMs'], options.drainReserveMs);
  }
  if (options.wallTimeMs !== undefined) {
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'wallTimeMs'], options.wallTimeMs);
  }
  if (options.maxImplementationRepairs !== undefined) {
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxImplementationRepairs'], options.maxImplementationRepairs);
  }
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision);
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
  if (resources.length > 0) {
    setFixture(f.config, ['spec', 'task', 'spec', 'trustedContext', 'resources'], resources);
  }
  setFixture(f.config, ['spec', 'task', 'spec', 'roles'], [
    {
      id: 'author',
      adapter: 'exec',
      provider: 'openai',
      model: 'gpt-5',
      thinking: 'medium',
      tools: ['read', 'write'],
      ...(resources.length > 0 ? { resourceIds: resources.map(r => r.id) } : {}),
    },
    ...(options.multiAgentSecondMode !== undefined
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
    ...(options.multiAgentSecondMode !== undefined ? [{ roleId: 'finisher', profileRef: 'finisher' }] : []),
  ]);

  if (options.parallelFailingCheck) {
    setFixture(f.config, ['spec', 'task', 'spec', 'acceptance'], {
      required: ['early', 'tests'],
      checks: [
        { id: 'early', allowedEvidenceLevels: ['local_execution'] },
        { id: 'tests', allowedEvidenceLevels: ['local_execution'] },
      ],
    });
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'a-early', kind: 'check', uses: 'early-check', roleId: null, dependsOn: [] },
      { id: 'implement', kind: 'agent', uses: 'package.patch', roleId: 'author', dependsOn: [] },
      { id: 'verify', kind: 'check', uses: 'tests', roleId: null, dependsOn: ['implement'] },
    ]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [
      { stepId: 'a-early', handlerRef: 'early-check' },
      { stepId: 'implement', handlerRef: 'package.patch' },
      { stepId: 'verify', handlerRef: 'tests' },
    ]);
  } else if (options.multiAgentSecondMode !== undefined) {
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
  const loaded = assertOk(await f.load(), 'load exec fixture');
  return {
    ...f,
    repository,
    runRoot,
    stubPath,
    loaded,
    closeFixture: async () => {
      await cleanupFixtureRoot(f.root);
      await f.cleanup();
    },
  };
}

async function readHeadAndStore(runRoot: string, runId: string) {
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

test('in-scope write with free-text stdout settles completed without format repair, exports overlay via inspect, records local_write operation and markers, preserves usageReported, and refuses step reopen', async () => {
  const f = await execIntegrationFixture({ mode: 'write-inside' });
  const runId = 'run-exec-write-inside';
  try {
    const execution: CycleExecution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'runCycleWithPorts',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed');
    assert.deepEqual(execution.secondary, []);

    const { artifactsDir, head, records } = await readHeadAndStore(f.runRoot, runId);
    assert.ok(head);
    assert.equal(head.progress.attempts.length, 1, 'free-text stdout never triggers format repair');
    assert.equal(head.progress.attempts.every(a => a.repair !== 'format'), true);
    assert.equal(
      head.progress.failures.every(failure => failure.evidence?.name.startsWith('verifier-output-') === true),
      true,
      'only implicit controller.no-change verifier failure, zero submission format failures',
    );

    const artifactNames = await readdir(artifactsDir);
    assert.equal(artifactNames.some(name => name.startsWith('format-intent-')), false, 'no format-intent artifact');
    const bindings = artifactNames.filter(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
    const proofs = artifactNames.filter(name => /^exec-role-producer-[0-9a-f]{64}\.proof\.json$/.test(name));
    assert.equal(bindings.length, 1);
    assert.equal(proofs.length, 1);

    const proof = JSON.parse(await readFile(join(artifactsDir, proofs[0]!), 'utf8')) as {
      readonly settled: string;
      readonly outcome: ArtifactRef;
    };
    assert.equal(proof.settled, 'observed');
    const execOutcome = parsePrivateJson(await readFile(join(artifactsDir, proof.outcome.name)), 1_048_576) as {
      readonly status: string;
      readonly usageReported: boolean;
      readonly usage: readonly unknown[];
    };
    assert.equal(execOutcome.status, 'completed');
    assert.equal(execOutcome.usageReported, false);
    assert.deepEqual(execOutcome.usage, []);

    const execOps = records.operations.filter(op => op.intent.targetIdentity.startsWith('exec:'));
    assert.equal(execOps.length, 1);
    assert.equal(execOps[0]!.state, 'confirmed');
    assert.equal(execOps[0]!.intent.effect, 'local_write');
    assert.equal(execOps[0]!.initialReceipt?.outcome, 'succeeded');

    const nativeId = phaseCheckpointId(runId, 'role.1.native');
    assert.ok(records.checkpoints.some(cp => cp.checkpointId === nativeId), 'native checkpoint recorded');

    const inspectDir = join(f.root, 'inspected');
    const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: inspectDir }), 'inspectRun');
    assert.ok(inspected.manifest);
    assert.equal(inspected.status.currentState?.ledger.admittedCalls, 1, 'exec dispatch counted as one model call');
    const exported = JSON.parse(await readFile(join(inspectDir, 'candidate.files.json'), 'utf8')) as {
      readonly files: readonly ({ readonly name: string; readonly sha256: string } | { readonly name: string; readonly body: string })[];
    };
    const byName = new Map(
      exported.files.map(entry => [
        entry.name,
        'sha256' in entry ? entry.sha256 : hash(Buffer.from(entry.body, 'base64')).hex,
      ]),
    );
    assert.equal(byName.get('packages/hello.txt'), hash('hello\n').hex);
    assert.equal(byName.get('result.json'), hash(JSON.stringify({ ok: true })).hex);
    assert.deepEqual(await readdir(join(f.runRoot, 'workspaces', runId)), [], 'attempt workspace cleaned up');

    // Reopening a retained exec run via step APIs refuses CAPABILITY_UNSUPPORTED
    const envLookup = (name: string) => f.environment[name];
    for (const reopen of [
      () => stepNext({ runRoot: f.runRoot, runId, environment: envLookup }),
      () => stepSubmit({ runRoot: f.runRoot, runId, leaseToken: 'a'.repeat(64), environment: envLookup }),
      () => stepCancel({ runRoot: f.runRoot, runId, environment: envLookup }),
    ]) {
      const res = await reopen();
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.code, 'CAPABILITY_UNSUPPORTED');
        assert.equal(res.error.path, '/spec/profiles/roles');
      }
    }
  } finally {
    await f.closeFixture();
  }

  // Verify usageReported: true is preserved in exec-outcome when child writes LOOPWRIGHT_USAGE_OUT
  const fUsage = await execIntegrationFixture({ mode: 'write-inside-with-usage' });
  const runIdUsage = 'run-exec-usage-reported';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: fUsage.loaded, repository: fUsage.repository, runRoot: fUsage.runRoot, runId: runIdUsage }),
      'run with usage',
    );
    assert.equal(execution.kind, 'result');
    const { artifactsDir } = await readHeadAndStore(fUsage.runRoot, runIdUsage);
    const proofName = (await readdir(artifactsDir)).find(name => name.endsWith('.proof.json'))!;
    const proof = JSON.parse(await readFile(join(artifactsDir, proofName), 'utf8')) as { readonly outcome: ArtifactRef };
    const execOutcome = parsePrivateJson(await readFile(join(artifactsDir, proof.outcome.name)), 1_048_576) as {
      readonly usageReported: boolean;
      readonly usage: readonly { readonly requestId: string; readonly inputTokens: number; readonly outputTokens: number; readonly costMicrousd: number }[];
    };
    assert.equal(execOutcome.usageReported, true);
    assert.deepEqual(execOutcome.usage, [{ requestId: 'req_1', inputTokens: 80, outputTokens: 20, costMicrousd: 900 }]);
  } finally {
    await fUsage.closeFixture();
  }
});

test('out-of-scope write fails implicit scope.v1 check with outside_scope', async () => {
  const f = await execIntegrationFixture({ mode: 'write-outside' });
  const runId = 'run-exec-write-outside';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run outside scope',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'failed');
    const observed = JSON.parse(
      await readFile(join(f.runRoot, runId, 'artifacts', execution.observations!.name), 'utf8'),
    ) as { readonly verifierMatrix: readonly { readonly slotId: string; readonly status: string; readonly reason: string | null }[] };
    const scopeRow = observed.verifierMatrix.find(row => row.slotId === 'controller.scope');
    assert.deepEqual(scopeRow, {
      slotId: 'controller.scope',
      checkId: 'controller.scope',
      status: 'failed',
      reason: 'outside_scope',
      implicit: 'scope',
    });
  } finally {
    await f.closeFixture();
  }
});

test('exit 3 halts the DAG as blocked with exact stderr reason, skips downstream checks, onRework, and implementation repair, and never overwrites blocked into failed even when a required check fails', async () => {
  // 1. Downstream failing check + onRework + maxImplementationRepairs: verify is pruned to not_run
  const f = await execIntegrationFixture({
    mode: 'exit-3',
    resultOk: false,
    verifyOnRework: 2,
    maxImplementationRepairs: 2,
  });
  const runId = 'run-exec-exit-3-downstream';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run exit-3',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'blocked');

    const { artifactsDir, plan, head } = await readHeadAndStore(f.runRoot, runId);
    assert.ok(head);
    assert.equal(head.progress.attempts.length, 1, 'no rework or implementation repair dispatched');
    assert.equal(head.progress.reworkEpoch ?? 0, 0);
    assert.equal(head.progress.nodes.find(n => n.id === 'implement')?.state, 'blocked');
    assert.equal(head.progress.nodes.find(n => n.id === 'verify')?.state, 'not_run');
    assert.ok(head.progress.submission);
    const sub = normalizeSubmission(await readFile(join(artifactsDir, head.progress.submission.name)), plan.task);
    assert.equal(sub.status, 'blocked');
    assert.equal(sub.reason, 'need a human decision');
  } finally {
    await f.closeFixture();
  }

  // 2. Parallel upstream required check already ran and failed before exec step exited 3 -> still settles blocked!
  const fParallel = await execIntegrationFixture({
    mode: 'exit-3',
    resultOk: false,
    parallelFailingCheck: true,
    maxImplementationRepairs: 2,
  });
  const runIdParallel = 'run-exec-exit-3-forced-blocked';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: fParallel.loaded, repository: fParallel.repository, runRoot: fParallel.runRoot, runId: runIdParallel }),
      'run exit-3 with failed check',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    const earlyRow = execution.result.spec.verification.spec.required.find(r => r.checkId === 'early');
    assert.equal(earlyRow?.status, 'failed', 'parallel required check did run and fail');
    assert.equal(execution.result.spec.status, 'blocked', 'forced blocked prevents failed check from overwriting blocked');
  } finally {
    await fParallel.closeFixture();
  }
});

test('multi-step DAG prunes downstream agent steps when an upstream exec step fails', async () => {
  const f = await execIntegrationFixture({
    mode: 'exit-7',
    multiAgentSecondMode: 'write-inside',
    maxImplementationRepairs: 2,
  });
  const runId = 'run-exec-multistep-prune';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run multi-step failure',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'failed');

    const { artifactsDir, plan, head } = await readHeadAndStore(f.runRoot, runId);
    assert.ok(head);
    assert.equal(head.progress.attempts.length, 1, 'downstream agent step was pruned and never dispatched');
    assert.equal(head.progress.nodes.find(n => n.id === 'implement')?.state, 'failed');
    assert.equal(head.progress.nodes.find(n => n.id === 'finish')?.state, 'not_run');
    assert.equal(head.progress.nodes.find(n => n.id === 'verify')?.state, 'not_run');
    const sub = normalizeSubmission(await readFile(join(artifactsDir, head.progress.submission!.name)), plan.task);
    assert.equal(sub.status, 'failed');
    assert.equal(sub.reason, 'exec_exit_7');
  } finally {
    await f.closeFixture();
  }
});

test('child environment equals the exact allowlist plus configured env, scrubbed exec credential, and contract variables without inheriting process.env', async () => {
  const f = await execIntegrationFixture({ mode: 'print-env', withResource: true });
  const runId = 'run-exec-print-env';
  process.env['LOOPWRIGHT_HOST_SENTINEL'] = 'must-not-leak';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run print-env',
    );
    assert.equal(execution.kind, 'result');
    const { artifactsDir, head } = await readHeadAndStore(f.runRoot, runId);
    assert.ok(head);
    const attempt = head.progress.attempts[0]!;
    const expectedAttemptDir = join(f.runRoot, 'workspaces', runId, attempt.id);
    const expectedScratchDir = join(expectedAttemptDir, 'scratch');

    const proofName = (await readdir(artifactsDir)).find(name => /^exec-role-producer-[0-9a-f]{64}\.proof\.json$/.test(name))!;
    const proof = JSON.parse(await readFile(join(artifactsDir, proofName), 'utf8')) as { readonly outcome: ArtifactRef };
    const execOutcome = parsePrivateJson(await readFile(join(artifactsDir, proof.outcome.name)), 1_048_576) as {
      readonly stdout: string;
    };
    const report = JSON.parse(execOutcome.stdout) as {
      readonly env: Record<string, string>;
      readonly argv: readonly string[];
      readonly cwd: string;
      readonly prompt: string;
    };
    // Measured on darwin: CoreFoundation sets __CF_USER_TEXT_ENCODING inside every newly started node process.
    delete report.env['__CF_USER_TEXT_ENCODING'];

    assert.equal(report.cwd, join(expectedAttemptDir, 'candidate'));
    assert.deepEqual(report.argv.slice(-2), [join(expectedScratchDir, 'prompt.md'), join(expectedAttemptDir, 'candidate')]);
    assert.equal(report.prompt, 'Produce one structured submission for the frozen candidate.');
    assert.equal(report.env['LOOPWRIGHT_CONTEXT_FILES']?.startsWith(join(expectedAttemptDir, 'context') + '/'), true);

    const expectedEnv: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: expectedScratchDir,
      TMPDIR: expectedScratchDir,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TERM: 'dumb',
      FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1',
      LLM_TOKEN: '[scrubbed]',
      LOOPWRIGHT_RUN_ID: runId,
      LOOPWRIGHT_STEP_ID: 'implement',
      LOOPWRIGHT_ROLE_ID: 'author',
      LOOPWRIGHT_ATTEMPT_ID: attempt.id,
      LOOPWRIGHT_SCOPE_WRITABLE: 'packages/**',
      LOOPWRIGHT_ALLOWED_TOOLS: 'read,write',
      LOOPWRIGHT_CONTEXT_FILES: report.env['LOOPWRIGHT_CONTEXT_FILES']!,
      LOOPWRIGHT_USAGE_OUT: join(expectedScratchDir, 'usage.json'),
    };
    const sorted = (rec: Record<string, string>) => Object.entries(rec).sort(([a], [b]) => a.localeCompare(b));
    assert.deepEqual(sorted(report.env), sorted(expectedEnv));
  } finally {
    delete process.env['LOOPWRIGHT_HOST_SENTINEL'];
    await f.closeFixture();
  }
});

test('bound exec credential is scrubbed from exec-outcome and absent from every inspect output and retained run file', async () => {
  const f = await execIntegrationFixture({ mode: 'print-secret' });
  const runId = 'run-exec-scrub-secret';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run print-secret',
    );
    assert.equal(execution.kind, 'result');

    const { artifactsDir } = await readHeadAndStore(f.runRoot, runId);
    const proofName = (await readdir(artifactsDir)).find(name => /^exec-role-producer-[0-9a-f]{64}\.proof\.json$/.test(name))!;
    const proof = JSON.parse(await readFile(join(artifactsDir, proofName), 'utf8')) as { readonly outcome: ArtifactRef };
    const execOutcome = parsePrivateJson(await readFile(join(artifactsDir, proof.outcome.name)), 1_048_576) as {
      readonly stdout: string;
      readonly stderr: string;
    };
    assert.equal(execOutcome.stdout, 'out=[scrubbed]\n');
    assert.equal(execOutcome.stderr, 'err=[scrubbed]\n');

    const inspectDir = join(f.root, 'inspect-clean');
    assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: inspectDir }), 'inspectRun');

    const assertTreeClean = async (dir: string): Promise<void> => {
      for (const name of await readdir(dir)) {
        const full = join(dir, name);
        const st = await lstat(full);
        if (st.isDirectory()) {
          await assertTreeClean(full);
        } else if (st.isFile()) {
          const text = (await readFile(full)).toString('utf8');
          assert.equal(text.includes(CANARY_SECRET), false, `${name} must not contain secret`);
        }
      }
    };
    await assertTreeClean(inspectDir);
    await assertTreeClean(join(f.runRoot, runId));
  } finally {
    await f.closeFixture();
  }
});

test('sleeping exec child killed at timeoutMs settles failed with exec_timeout and leaves the process group gone', { timeout: 30_000 }, async () => {
  const f = await execIntegrationFixture({ mode: 'sleep', timeoutMs: 1_200, maxImplementationRepairs: 2 });
  const runId = 'run-exec-timeout';
  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'run timeout',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'failed');

    const { artifactsDir, plan, head } = await readHeadAndStore(f.runRoot, runId);
    assert.ok(head);
    assert.equal(head.progress.attempts.length, 1);
    const sub = normalizeSubmission(await readFile(join(artifactsDir, head.progress.submission!.name)), plan.task);
    assert.equal(sub.status, 'failed');
    assert.equal(sub.reason, 'exec_timeout');

    const bindingName = (await readdir(artifactsDir)).find(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name))!;
    const binding = JSON.parse(await readFile(join(artifactsDir, bindingName), 'utf8')) as { readonly pgid: number };
    assert.ok(binding.pgid > 1);
    assert.equal(groupGone(binding.pgid), true);
  } finally {
    await f.closeFixture();
  }
});

test('cancelling or hitting the work deadline mid-exec kills the process group, renews and settles the operation receipt, and finalizes cancelled or expired instead of reconcile_required', { timeout: 30_000 }, async () => {
  // 1. Operator abort -> cancelled
  const fCancel = await execIntegrationFixture({ mode: 'sleep', timeoutMs: 60_000 });
  const runIdCancel = 'run-exec-cancel';
  try {
    const abort = new AbortController();
    const running = runCycleWithPorts({
      configuration: fCancel.loaded,
      repository: fCancel.repository,
      runRoot: fCancel.runRoot,
      runId: runIdCancel,
      signal: abort.signal,
    });
    const { data: binding } = await findBindingMarker(join(fCancel.runRoot, runIdCancel, 'artifacts'));
    const pgid = Number(binding.pgid);
    assert.ok(pgid > 1);
    abort.abort();

    const execution = assertOk(await running, 'cancelled exec run');
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind === 'result') {
      assert.equal(execution.result.spec.status, 'cancelled');
    }
    assert.equal(groupGone(pgid), true);
    const { records } = await readHeadAndStore(fCancel.runRoot, runIdCancel);
    assert.equal(records.view.counts.unresolvedOperations, 0);
    assert.deepEqual(await readdir(join(fCancel.runRoot, 'workspaces', runIdCancel)), []);
  } finally {
    await fCancel.closeFixture();
  }

  // 2. Work deadline firing mid-exec -> expired (mapped from CANCELLED when deadline.reason === 'DEADLINE')
  const fExpire = await execIntegrationFixture({
    mode: 'sleep',
    timeoutMs: 5_500,
    drainReserveMs: 120_000,
    wallTimeMs: 126_000,
  });
  const runIdExpire = 'run-exec-expire';
  try {
    // With wallTimeMs=126000 and drainReserveMs=120000, work cutoff is 6000ms from Cycle creation while timeoutMs=5500 fits budget;
    // pausing 2000ms at bootstrap leaves ~4000ms to materialize and spawn so cutoff fires mid-exec (~1500ms before exec timeoutMs).
    const execution = assertOk(
      await runCycleWithPorts(
        { configuration: fExpire.loaded, repository: fExpire.repository, runRoot: fExpire.runRoot, runId: runIdExpire },
        {
          afterCheckpoint: async phase => {
            if (phase === 'bootstrap') await new Promise(resolve => setTimeout(resolve, 2_000));
          },
        },
      ),
      'expired exec run',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind === 'result') {
      assert.equal(execution.result.spec.status, 'expired');
    }
    const { artifactsDir, records } = await readHeadAndStore(fExpire.runRoot, runIdExpire);
    assert.equal(records.view.counts.unresolvedOperations, 0);
    const bindingName = (await readdir(artifactsDir)).find(name => /^exec-role-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
    assert.ok(bindingName, 'exec child must have spawned before work deadline fired');
    const binding = JSON.parse(await readFile(join(artifactsDir, bindingName), 'utf8')) as { readonly pgid: number };
    assert.equal(groupGone(binding.pgid), true);
    assert.deepEqual(await readdir(join(fExpire.runRoot, 'workspaces', runIdExpire)), []);
  } finally {
    await fExpire.closeFixture();
  }
});

test('CLEANUP_FAILED when process group survives SIGKILL leaves operation dispatch_uncertain, writes no proof marker, keeps holdLocalActivity held, and preserves attemptDir', { timeout: 30_000 }, async () => {
  const f = await execIntegrationFixture({ mode: 'fork-bg-exit-0', timeoutMs: 20_000 });
  const runId = 'run-exec-cleanup-failed';
  const realKill = process.kill.bind(process);
  let targetPgid = 0;
  (process as { kill: typeof process.kill }).kill = ((pid: number, signal?: string | number) => {
    if (pid < 0 && (signal === 'SIGKILL' || signal === 9)) {
      targetPgid = -pid;
      return true;
    }
    return realKill(pid, signal as NodeJS.Signals | number | undefined);
  }) as typeof process.kill;

  try {
    const execution = assertOk(
      await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }),
      'cleanup failed run',
    );
    assert.equal(execution.kind, 'incident', JSON.stringify(execution));
    if (execution.kind === 'incident') {
      assert.equal(execution.incident.code, 'CLEANUP_FAILED');
      assert.equal(execution.incident.cleanup, 'pending');
    }
    assert.ok(targetPgid > 1, 'attempted SIGKILL on process group');
    assert.equal(groupGone(targetPgid), false, 'child group still alive');

    const runDir = join(f.runRoot, runId);
    const artifactsDir = join(runDir, 'artifacts');
    const artifactNames = await readdir(artifactsDir);
    assert.equal(artifactNames.some(name => name.endsWith('.proof.json')), false, 'no proof marker written on CLEANUP_FAILED');

    const descriptor = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8')) as RunDescriptor;
    const store = stateValue(reopenLocalRun(descriptor.identity));
    try {
      const ops = stateValue(store.listOperations({ limit: 100, cursor: null })).items;
      const execOp = ops.find(op => op.intent.targetIdentity.startsWith('exec:'))!;
      assert.equal(execOp.state, 'dispatch_uncertain', 'operation must remain dispatch_uncertain for recovery');
      const attemptDir = join(f.runRoot, 'workspaces', runId, execOp.intent.attemptId);
      assert.equal(await lstat(attemptDir).then(() => true, () => false), true, 'attemptDir preserved while writer is alive');
    } finally {
      stateValue(store.close());
    }

    // Owner lock was NOT released because holdLocalActivity remained held
    const plan = parsePrivateJson(await readFile(join(artifactsDir, descriptor.plan.name)), 4_194_304) as { readonly planDigest: import('@loopwright/core').Digest };
    await assert.rejects(
      ControllerOwner.acquire(runDir, runId, plan.planDigest),
      (err: unknown) => err instanceof ControllerFailure && err.diagnostic.code === 'OWNER_BUSY',
    );
  } finally {
    (process as { kill: typeof process.kill }).kill = realKill;
    if (targetPgid > 1) {
      try {
        realKill(-targetPgid, 'SIGKILL');
      } catch {
        // ignore if already exited
      }
      const waitEnd = Date.now() + 3_000;
      while (!groupGone(targetPgid) && Date.now() < waitEnd) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    await f.closeFixture();
  }
});
