import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  SecretScrubber,
  type Digest,
  type Evidence,
} from '@loopwright/core';
import {
  installedHandlerDigests,
  loadTrustedConfiguration,
  runCycle,
} from '@loopwright/controller';
import {
  EvolutionCampaignStore,
  EvolutionError,
  HostExecutionEvaluator,
  checkEvolutionCampaign,
  exportCampaignSummary,
  exportEvolutionBundle,
  extractHostExecutionBucketCheck,
  importCampaignSnapshot,
  parseEvolutionCampaignDocument,
  renderCampaignSummaryMarkdown,
  resolveWarmStartSeeds,
  runEvolutionCampaign,
  sha256Digest,
  validateEvolutionCampaign,
  verifyCampaignSnapshot,
  writeCampaignSnapshot,
  type GenerationCommittedEvent,
  type HostExecutionBucketCheckInput,
} from '../src/index.js';

const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  HOME: '/nonexistent',
  GIT_TERMINAL_PROMPT: '0',
});

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDigest(seed: string): Digest {
  return Object.freeze({ algorithm: 'sha256' as const, hex: sha256Hex(seed) });
}

async function initGitRepo(root: string, files: Record<string, { readonly content: string; readonly executable?: boolean }>): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const [relPath, spec] of Object.entries(files)) {
    const abs = join(root, relPath);
    await mkdir(dirname(abs), { recursive: true, mode: 0o700 });
    const mode = spec.executable ? 0o755 : 0o644;
    await writeFile(abs, spec.content, { encoding: 'utf8', mode });
    await chmod(abs, mode);
  }
  const git = (args: readonly string[]) =>
    execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      env: GIT_ENV,
      timeout: 10_000,
      encoding: 'utf8',
    });
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Loopwright Test', '-c', 'user.email=test@localhost.invalid', 'commit', '-qm', 'init']);
  return git(['rev-parse', 'HEAD']).trim();
}

const HOST_EXEC_TASKPACK_YAML = [
  'apiVersion: loopwright.dev/v1alpha1',
  'kind: Taskpack',
  'metadata:',
  '  name: host-eval-pack',
  'spec:',
  '  goal:',
  '    candidate: Optimize kernel module under host-execution checks.',
  '    noChange: No optimization needed.',
  '  scope:',
  '    writable:',
  '      - kernels/**',
  '    protected:',
  '      - scripts/**',
  '  models:',
  '    - provider: openai',
  '      id: gpt-5.4',
  '      thinking: high',
  '  roles:',
  '    - id: author',
  '      provider: openai',
  '      model: gpt-5.4',
  '      purpose: task',
  '      tools: [read, write, edit]',
  '      prompt: Produce an optimized candidate under kernels/.',
  '  verification:',
  '    localChecks:',
  '      - id: evolve-guard',
  '        implementation: evolve-block-guard.v1',
  '        parameters:',
  '          files:',
  '            - kernels/op.py',
  '    externalGates: []',
  '  publication:',
  '    mode: disabled',
  '  triggers:',
  '    schedule: false',
  '    workflowDispatch: true',
  '    releasePublished: false',
  '    commentCommands: []',
  '',
].join('\n');

/**
 * Execute real `@loopwright/controller` `command.v1` direct checks for the given bucket IDs
 * against `repoDir`, returning authenticated `HostExecutionBucketCheckInput[]` and candidate digest.
 */
async function runRealCommandV1BucketChecks(params: {
  readonly workRoot: string;
  readonly repoDir: string;
  readonly revision: string;
  readonly storeId: string;
  readonly runId: string;
  readonly candidateId: string;
  readonly bucketIds: readonly string[];
  readonly scriptRelPath: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<{
  readonly subjectDigest: Digest;
  readonly checks: readonly HostExecutionBucketCheckInput[];
}> {
  const installed = await installedHandlerDigests();
  const operatorDir = join(params.workRoot, 'operator', params.runId);
  const taskDir = join(params.workRoot, 'task', params.runId);
  const runRoot = join(params.workRoot, 'ctrl-runs');
  await mkdir(operatorDir, { recursive: true, mode: 0o700 });
  await mkdir(taskDir, { recursive: true, mode: 0o700 });
  await mkdir(runRoot, { recursive: true, mode: 0o700 });

  const checkHandlers = params.bucketIds.map(bucketId => ({
    id: `eval-${bucketId}`,
    version: 1,
    kind: 'check',
    implementation: 'command.v1',
    digest: installed['command.v1'],
    parameters: {
      checkId: `eval-${bucketId}`,
      script: params.scriptRelPath,
      args: [bucketId],
      env: {
        BUCKET_ID: bucketId,
        ...(params.extraEnv ?? {}),
      },
      toolchainPaths: [],
      timeoutMs: 10_000,
    },
    capabilities: ['host_execution'],
  }));

  const registry = {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'TrustedRegistry',
    metadata: { name: 'host-eval-registry' },
    spec: {
      version: 1,
      resourceVersion: 'ctx-host-1',
      host: {
        localChecks: {
          backend: 'direct',
        },
      },
      handlers: [
        {
          id: 'scope',
          kind: 'check',
          implementation: 'scope.v1',
          version: 1,
          digest: installed['scope.v1'],
          parameters: { checkId: null },
          capabilities: ['inert_bytes', 'read_only'],
        },
        {
          id: 'no-change',
          kind: 'check',
          implementation: 'no-change.v1',
          version: 1,
          digest: installed['no-change.v1'],
          parameters: { checkId: null },
          capabilities: ['inert_bytes', 'read_only'],
        },
        ...checkHandlers,
      ],
      roleProfiles: [
        {
          id: 'noop-exec',
          adapter: 'exec',
          runtimeRef: null,
          providerCredentialRef: null,
          selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
          tools: ['read'],
          mcp: null,
          exec: {
            command: ['/usr/bin/true'],
            timeoutMs: 5_000,
          },
        },
      ],
      runtimeProfiles: [],
      resources: [],
      credentialBindings: [],
      environmentBindings: [],
      gateEndpoints: [],
      publicationEndpoints: [],
    },
  };

  const registryJson = JSON.stringify(registry);
  const registrySha = sha256Hex(registryJson);
  const registryPath = join(operatorDir, 'registry.json');
  await writeFile(registryPath, registryJson, { mode: 0o600 });

  const config = {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'ControllerConfig',
    spec: {
      task: {
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'TaskContract',
        spec: {
          goal: 'Verify candidate buckets with direct command.v1 host checks.',
          taskpack: 'host-eval-pack',
          target: {
            repository: 'local/host-eval',
            baseRevision: params.revision,
            sourceRevision: params.revision,
            matrix: null,
          },
          scope: {
            writable: ['kernels/**'],
            protected: ['scripts/**'],
          },
          roles: [
            {
              id: 'builder',
              adapter: 'exec',
              provider: 'openai',
              model: 'gpt-5',
              thinking: 'medium',
              tools: ['read'],
            },
          ],
          trustedContext: {
            revision: 'ctx-host-1',
            discovery: 'disabled',
            resources: [],
          },
          steps: params.bucketIds.map(bucketId => ({
            id: `verify-${bucketId}`,
            kind: 'check',
            uses: `eval-${bucketId}`,
            roleId: null,
            dependsOn: [],
          })),
          acceptance: {
            required: params.bucketIds.map(bucketId => `eval-${bucketId}`),
            checks: params.bucketIds.map(bucketId => ({
              id: `eval-${bucketId}`,
              allowedEvidenceLevels: ['host_execution'],
            })),
          },
          budgets: {
            wallTimeMs: 60_000,
            totalTokens: 10_000,
            perCallOutputTokens: 1_024,
            maxModelCalls: 1,
            maxConcurrency: 1,
            maxFormatRepairs: 0,
            maxImplementationRepairs: 0,
            maxTransportRetries: 0,
            enforcement: {
              wallTime: 'hard_admission',
              tokens: 'soft_accounting',
              modelCalls: 'hard_admission',
              concurrency: 'hard_admission',
              formatRepairs: 'hard_admission',
              implementationRepairs: 'hard_admission',
              transportRetries: 'hard_admission',
            },
          },
        },
      },
      registry: {
        name: 'host-eval-registry',
        digest: { algorithm: 'sha256', hex: registrySha },
      },
      profiles: {
        roles: [{ roleId: 'builder', profileRef: 'noop-exec' }],
        steps: params.bucketIds.map(bucketId => ({
          stepId: `verify-${bucketId}`,
          handlerRef: `eval-${bucketId}`,
        })),
      },
      credentials: [],
      controls: {
        maxAttempts: 2,
        drainReserveMs: 5_000,
        repeatFailureLimit: 2,
        submission: { mode: 'artifact_or_assistant', path: null },
      },
      publication: { mode: 'disabled' },
    },
  };

  const configPath = join(taskDir, 'config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });

  const loaded = await loadTrustedConfiguration({
    configPath,
    registryPath,
    registrySha256: registrySha,
    untrustedRoots: [taskDir],
    environment: () => undefined,
  });
  assert.equal(loaded.ok, true, `loadTrustedConfiguration failed: ${JSON.stringify(loaded)}`);
  if (!loaded.ok) throw new Error('loadTrustedConfiguration failed');

  const execRes = await runCycle({
    configuration: loaded.value,
    repository: params.repoDir,
    runRoot,
    runId: params.runId,
  });
  assert.equal(execRes.ok, true, `runCycle failed: ${JSON.stringify(execRes)}`);
  if (!execRes.ok) throw new Error('runCycle failed');
  const cycleOutcome = execRes.value;
  assert.equal(cycleOutcome.kind, 'result', `unexpected controller outcome: ${JSON.stringify(cycleOutcome)}`);
  if (cycleOutcome.kind !== 'result') throw new Error('expected result');
  const verification = cycleOutcome.result.spec.verification;

  const artifactsDir = join(runRoot, params.runId, 'artifacts');
  const proofFiles = (await readdir(artifactsDir))
    .filter(name => /^local-check-producer-[0-9a-f]{64}\.proof\.json$/.test(name))
    .sort();
  assert.equal(proofFiles.length, params.bucketIds.length, 'expected one command.v1 proof file per bucket');

  const evidenceByCheckId = new Map<string, Evidence>();
  let subjectDigest: Digest | undefined;
  for (const proofFile of proofFiles) {
    const parsed = JSON.parse(await readFile(join(artifactsDir, proofFile), 'utf8')) as { readonly evidence: Evidence };
    evidenceByCheckId.set(parsed.evidence.spec.checkId, parsed.evidence);
    subjectDigest ??= parsed.evidence.spec.subject.candidateDigest;
  }
  assert.ok(subjectDigest !== undefined, 'subjectDigest must be extracted from command.v1 proof');

  const checks: HostExecutionBucketCheckInput[] = params.bucketIds.map(bucketId => {
    const checkId = `eval-${bucketId}`;
    const evidence = evidenceByCheckId.get(checkId);
    assert.ok(evidence !== undefined, `missing proof evidence for ${checkId}`);
    assert.equal(evidence.spec.level, 'host_execution');
    assert.equal(evidence.spec.method, 'direct_script');
    assert.equal(evidence.spec.producerId, 'loopwright.local-check.v1');
    return extractHostExecutionBucketCheck({
      storeId: params.storeId,
      runId: params.runId,
      candidateId: params.candidateId,
      subjectDigest: subjectDigest!,
      bucketId,
      checkId,
      verification,
      evidence,
    });
  });

  return { subjectDigest: subjectDigest!, checks };
}

test('HostExecutionEvaluator strictly rejects duplicate bucket IDs, non-finite/out-of-range metrics, unlinked subjects, and secrets', () => {
  const scrubber = new SecretScrubber();
  const secretToken = 'sk-secret-token-value-1234567890abcdef';
  scrubber.register(secretToken);

  const evaluator = new HostExecutionEvaluator({
    metricBounds: {
      latency_us: { minExclusive: 0, max: 100_000 },
    },
    scrubber,
  });

  const subjectA = makeDigest('subject-a');
  const subjectB = makeDigest('subject-b');

  const makeCheck = (overrides: Partial<HostExecutionBucketCheckInput> = {}): HostExecutionBucketCheckInput => ({
    storeId: 'store-1',
    runId: 'run-1',
    subjectDigest: subjectA,
    candidateId: 'cand-1',
    bucketId: 'b0',
    checkId: 'eval-b0',
    status: 'passed',
    level: 'host_execution',
    method: 'direct_script',
    producerId: 'loopwright.local-check.v1',
    metrics: { latency_us: 14.5, parity_ok: 1 },
    ...overrides,
  });

  // Duplicate bucket ID within a single call
  assert.throws(
    () => evaluator.aggregate({
      storeId: 'store-1',
      runId: 'run-1',
      candidateId: 'cand-1',
      expectedSubjectDigest: subjectA,
      codeSlice: 'def k(): return 1\n',
      checks: [makeCheck({ bucketId: 'b0' }), makeCheck({ bucketId: 'b0' })],
    }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID' && /duplicate bucketId/.test(err.message),
  );

  // Unlinked subject digest
  assert.throws(
    () => evaluator.aggregate({
      storeId: 'store-1',
      runId: 'run-1',
      candidateId: 'cand-1',
      expectedSubjectDigest: subjectA,
      codeSlice: 'def k(): return 1\n',
      checks: [makeCheck({ subjectDigest: subjectB })],
    }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID' && /unlinked subject/.test(err.message),
  );

  // Non-host_execution evidence level
  assert.throws(
    () => evaluator.aggregate({
      storeId: 'store-1',
      runId: 'run-1',
      candidateId: 'cand-1',
      expectedSubjectDigest: subjectA,
      codeSlice: 'def k(): return 1\n',
      checks: [makeCheck({ level: 'local_execution' })],
    }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Non-finite, -0, out-of-range, and invalid parity_ok values
  for (const badMetrics of [
    { latency_us: Number.NaN },
    { latency_us: Number.POSITIVE_INFINITY },
    { latency_us: -0 },
    { latency_us: 0 }, // violates minExclusive: 0
    { latency_us: 200_000 }, // violates max: 100_000
    { latency_us: 10, parity_ok: 2 },
  ]) {
    assert.throws(
      () => evaluator.aggregate({
        storeId: 'store-1',
        runId: 'run-1',
        candidateId: 'cand-1',
        expectedSubjectDigest: subjectA,
        codeSlice: 'def k(): return 1\n',
        checks: [makeCheck({ metrics: badMetrics })],
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
    );
  }

  // Secret in codeSlice rejected
  assert.throws(
    () => evaluator.aggregate({
      storeId: 'store-1',
      runId: 'run-1',
      candidateId: 'cand-1',
      expectedSubjectDigest: subjectA,
      codeSlice: `# ${secretToken}\n`,
      checks: [makeCheck()],
    }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'SECRET_LEAK_DETECTED',
  );

  // Valid aggregation succeeds with verdictReceiptCasDigest: null, then re-submitting same tuple rejects duplicate
  const okRes = evaluator.aggregate({
    storeId: 'store-1',
    runId: 'run-1',
    candidateId: 'cand-1',
    expectedSubjectDigest: subjectA,
    codeSlice: 'def k(): return 1\n',
    checks: [makeCheck({ bucketId: 'b0' })],
  });
  assert.equal(okRes.status, 'passed');
  assert.equal(okRes.verdictReceiptCasDigest, null);
  assert.equal(okRes.level, 'host_execution');
  assert.equal(okRes.measuredBucketCount, 1);

  assert.throws(
    () => evaluator.aggregate({
      storeId: 'store-1',
      runId: 'run-1',
      candidateId: 'cand-1',
      expectedSubjectDigest: subjectA,
      codeSlice: 'def k(): return 1\n',
      checks: [makeCheck({ bucketId: 'b0' })],
    }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID' && /duplicate/.test(err.message),
  );
});

test('warmStartSeeds enforces <= 32 seeds, <= 32 KiB, O_NOFOLLOW, secret scrubbing, and unverified source-only shape', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-warm-seeds-')));
  try {
    const repoDir = join(root, 'repo');
    const stateDir = join(root, 'state');
    await mkdir(join(repoDir, 'seeds'), { recursive: true, mode: 0o700 });
    await writeFile(join(repoDir, 'seeds', 'good.py'), 'def kernel(x):\n    return x\n', 'utf8');
    await writeFile(join(repoDir, 'seeds', 'too-big.py'), 'a'.repeat(33_000), 'utf8');
    await writeFile(join(repoDir, 'seeds', 'secret.py'), 'TOKEN = "ghp_1234567890abcdefghij1234567890"\n', 'utf8');
    await symlink(join(repoDir, 'seeds', 'good.py'), join(repoDir, 'seeds', 'sym.py'));

    // Reject unknown fields like prior metrics or receipt in schema
    assert.throws(
      () => parseEvolutionCampaignDocument({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'EvolutionCampaign',
        metadata: { name: 'seed-schema-reject' },
        spec: {
          taskpack: '.loopwright/taskpack.yaml',
          targetCellId: 'host-0',
          evaluationMode: 'host-execution',
          warmStartSeeds: [{ id: 's0', sourcePath: 'seeds/good.py', metrics: { latency_us: 1 } }],
          population: { islands: 1, migrationIntervalGenerations: 2, maxMigrationElites: 1, nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50] }] },
          sampling: { noveltyDecayLambda: 0.5, mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 }, maxCrossoversPerPrompt: 0 },
          objectives: [{ metric: 'latency_us', direction: 'minimize' }],
          budgets: { maxGenerations: 1, maxEvaluations: 2, maxConcurrentEvaluations: 1 },
        },
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
    );

    const store = await EvolutionCampaignStore.open({ campaignRoot: stateDir, createIfMissing: true });
    try {
      const resolved = await resolveWarmStartSeeds({
        seeds: [{ id: 'seed-good', sourcePath: 'seeds/good.py', trackId: 'triton' }],
        store,
        repositoryRoot: repoDir,
      });
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0]!.receipt, null);
      assert.equal(resolved[0]!.measuredBucketCount, 0);
      assert.equal(resolved[0]!.status, 'unverified');
      assert.equal(resolved[0]!.paretoRank, null);

      // Oversized > 32 KiB rejected
      await assert.rejects(
        () => resolveWarmStartSeeds({
          seeds: [{ id: 'seed-big', sourcePath: 'seeds/too-big.py' }],
          store,
          repositoryRoot: repoDir,
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'ARTIFACT_INVALID',
      );

      // Symlink rejected (O_NOFOLLOW)
      await assert.rejects(
        () => resolveWarmStartSeeds({
          seeds: [{ id: 'seed-sym', sourcePath: 'seeds/sym.py' }],
          store,
          repositoryRoot: repoDir,
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SYMLINK_FORBIDDEN',
      );

      // Secret-containing seed rejected
      await assert.rejects(
        () => resolveWarmStartSeeds({
          seeds: [{ id: 'seed-secret', sourcePath: 'seeds/secret.py' }],
          store,
          repositoryRoot: repoDir,
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'SECRET_LEAK_DETECTED',
      );
    } finally {
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Integrated E2E: real command.v1 direct bucket checks -> HostExecutionEvaluator -> EvolutionCampaignStore -> onGenerationCommitted -> campaign-summary.md -> campaign-snapshot.v1 round-trip + negative guards', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-host-exec-e2e-')));
  try {
    const repoDir = join(root, 'repo');
    const campaignRoot = join(root, 'campaign-state');
    const snapshotDir = join(root, 'campaign-snapshot');
    const importedStateDir = join(root, 'imported-state');
    const summaryPath = join(root, 'campaign-summary.md');

    const evalScript = [
      '#!/bin/sh',
      'set -eu',
      'bucket="$BUCKET_ID"',
      'if [ "$bucket" = "b0" ]; then',
      '  lat="14.5"',
      '  stock="30.0"',
      '  speedup="2.068966"',
      'else',
      '  lat="18.0"',
      '  stock="36.0"',
      '  speedup="2.0"',
      'fi',
      'printf \'{"metrics":{"latency_us":%s,"stock_latency_us":%s,"speedup_ratio":%s,"parity_ok":1}}\n\' "$lat" "$stock" "$speedup" > "$LOOPWRIGHT_CHECK_OUT"',
      '',
    ].join('\n');

    const revision = await initGitRepo(repoDir, {
      '.loopwright/taskpack.yaml': { content: HOST_EXEC_TASKPACK_YAML },
      'scripts/eval-bucket.sh': { content: evalScript, executable: true },
      'seeds/seed-init.py': { content: 'def fast_op(x):\n    return x * 2\n' },
      'kernels/op.py': { content: 'def op(x):\n    return x\n' },
    });

    const manifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'host-exec-e2e' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        targetCellId: 'host-local-0',
        evaluationMode: 'host-execution',
        warmStartSeeds: [
          { id: 'seed-init', sourcePath: 'seeds/seed-init.py', trackId: 'triton' },
        ],
        population: {
          islands: 1,
          migrationIntervalGenerations: 2,
          maxMigrationElites: 1,
          nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 20, 50] }],
        },
        sampling: {
          noveltyDecayLambda: 0.5,
          mutationWeights: { diff_tune: 0.6, full_rewrite: 0.4, crossover: 0 },
          maxCrossoversPerPrompt: 0,
        },
        objectives: [{ metric: 'latency_us', direction: 'minimize' }],
        budgets: {
          maxGenerations: 3,
          maxEvaluations: 6,
          maxConcurrentEvaluations: 1,
          weightedBucketTarget: {
            scope: 'per_key',
            metric: 'latency_us',
            units: 'us_per_step',
            // b0 (w=1)*14.5 + b1 (w=1)*18.0 = 32.5 <= 35.0
            targetValue: 35.0,
            weights: { b0: 1, b1: 1 },
            fallbackValues: { b0: 30.0, b1: 36.0 },
            requiredBucketIds: ['b0', 'b1'],
            maxBucketValue: 25.0,
          },
        },
      },
    });

    // Validate host-execution campaign WITHOUT external benchmark-gate.v1
    const checked = await validateEvolutionCampaign({ manifest, repositoryRoot: repoDir });
    assert.equal(checked.valid, true);
    assert.equal(checked.evaluationMode, 'host-execution');
    const checkedAlias = await checkEvolutionCampaign({ manifest, repositoryRoot: repoDir });
    assert.equal(checkedAlias.evaluationMode, 'host-execution');

    const observedSeedProposals: Array<{
      readonly generation: number;
      readonly receipt: null | unknown;
      readonly measuredBucketCount: number;
    }> = [];

    const hostEvaluator = new HostExecutionEvaluator({
      metricBounds: {
        latency_us: { minExclusive: 0, max: 10_000 },
        speedup_ratio: { minExclusive: 0, max: 1_000 },
      },
      requireParityPass: true,
      dispatchBucketChecks: async proposal => {
        if (proposal.warmStartSeed !== undefined) {
          observedSeedProposals.push({
            generation: proposal.generation,
            receipt: proposal.warmStartSeed.receipt,
            measuredBucketCount: proposal.warmStartSeed.measuredBucketCount,
          });
        }
        const ctrlOut = await runRealCommandV1BucketChecks({
          workRoot: join(root, 'controller-work'),
          repoDir,
          revision,
          storeId: proposal.campaignId,
          runId: proposal.individualId,
          candidateId: proposal.individualId,
          bucketIds: ['b0', 'b1'],
          scriptRelPath: 'scripts/eval-bucket.sh',
        });
        return {
          storeId: proposal.campaignId,
          runId: proposal.individualId,
          codeSlice: proposal.proposedCodeSlice ?? 'def op(x):\n    return x\n',
          expectedSubjectDigest: ctrlOut.subjectDigest,
          checks: ctrlOut.checks,
        };
      },
    });

    const committedEvents: GenerationCommittedEvent[] = [];
    const postCommitStoreCounts: number[] = [];

    const runRes = await runEvolutionCampaign({
      campaignRoot,
      campaignId: 'camp-host-e2e',
      manifest,
      repositoryRoot: repoDir,
      baseRevision: revision,
      evaluator: hostEvaluator.asCandidateEvaluator(),
      onGenerationCommitted: async event => {
        committedEvents.push(event);
        // Verify SQLite commit already happened before the callback runs
        const reader = await EvolutionCampaignStore.open({ campaignRoot: event.campaignRoot, createIfMissing: false });
        try {
          const inds = await reader.listIndividuals(event.campaignId);
          postCommitStoreCounts.push(inds.length);
        } finally {
          await reader.close();
        }
      },
    });

    try {
      assert.equal(runRes.campaign.status, 'completed');
      assert.equal(runRes.earlyStoppedByProxyTarget, true, 'must early-stop once parity-gated weightedBucketTarget is met');
      assert.equal(runRes.campaign.evaluationsUsed, 1, 'Gen 0 live-evaluated seed met weightedBucketTarget, halting Gen 1..3');
      assert.equal(observedSeedProposals.length, 1);
      assert.equal(observedSeedProposals[0]!.generation, 0);
      assert.equal(observedSeedProposals[0]!.receipt, null);
      assert.equal(observedSeedProposals[0]!.measuredBucketCount, 0);

      assert.equal(committedEvents.length, 1);
      assert.equal(committedEvents[0]!.generation, 0);
      assert.equal(committedEvents[0]!.earlyStoppedByProxyTarget, true);
      assert.equal(postCommitStoreCounts[0], 1, 'onGenerationCommitted must observe committed SQLite rows');

      const individuals = await runRes.store.listIndividuals(runRes.campaign.campaignId);
      assert.equal(individuals.length, 1);
      const winner = individuals[0]!;
      assert.equal(winner.status, 'passed');
      assert.equal(winner.paretoRank, 1);
      assert.equal(winner.verdictReceiptCasDigest, null, 'host-execution must persist receipt: null');
      assert.equal(winner.bucketMetrics?.length, 2);
      assert.equal(winner.bucketMetrics![0]!.bucketId, 'b0');
      assert.equal(winner.bucketMetrics![0]!.metrics['latency_us'], 14.5);
      assert.equal(winner.bucketMetrics![1]!.bucketId, 'b1');
      assert.equal(winner.bucketMetrics![1]!.metrics['latency_us'], 18.0);

      // Summary rendering & export exclusively via public EvolutionCampaignStore APIs
      const exportedSummary = await exportCampaignSummary(runRes.store, runRes.campaign.campaignId, summaryPath);
      const summaryText = await readFile(summaryPath, 'utf8');
      assert.equal(exportedSummary.byteLength, Buffer.byteLength(summaryText, 'utf8'));
      assert.ok(exportedSummary.byteLength <= 65_536);
      assert.match(summaryText, /# Campaign Summary: host-exec-e2e/);
      assert.match(summaryText, /Evaluation Mode:\*\* `host-execution`/);
      assert.match(summaryText, /`b0`/);
      assert.match(summaryText, /`b1`/);

      const pureRendered = renderCampaignSummaryMarkdown({
        campaign: (await runRes.store.getCampaign(runRes.campaign.campaignId))!,
        islands: await runRes.store.listIslands(runRes.campaign.campaignId),
        individuals,
        teamConfigs: await runRes.store.listTeamConfigs(runRes.campaign.campaignId),
        lineageEdges: await runRes.store.listLineageEdges(runRes.campaign.campaignId),
        modelBanditArms: await runRes.store.listModelBanditArms(runRes.campaign.campaignId),
        scratchpadSnapshots: await runRes.store.listScratchpadSnapshots(runRes.campaign.campaignId),
        snapshotProvenance: await runRes.store.getSnapshotProvenance(runRes.campaign.campaignId),
      });
      assert.equal(summaryText, pureRendered);

      // Negative test: attested evolution-bundle.v1 export is strictly forbidden in host-execution mode
      await assert.rejects(
        () => exportEvolutionBundle({
          store: runRes.store,
          campaignId: runRes.campaign.campaignId,
          outputDir: join(root, 'forbidden-bundle'),
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_ATTESTED_BUNDLE_FORBIDDEN_IN_HOST_MODE',
      );

      // Canonical campaign-snapshot.v1 export (zero receiptSigningSecret needed!) & fresh-lease import round-trip
      const snapOut = await writeCampaignSnapshot({
        store: runRes.store,
        campaignId: runRes.campaign.campaignId,
        outDir: snapshotDir,
      });
      assert.equal(snapOut.individualCount, 1);
      assert.equal(snapOut.receiptCount, 0);

      const verifiedSnap = await verifyCampaignSnapshot({ bundleDir: snapshotDir });
      assert.equal(verifiedSnap.individualCount, 1);
      assert.equal(verifiedSnap.receiptCount, 0);

      const imported = await importCampaignSnapshot({
        bundleDir: snapshotDir,
        stateDir: importedStateDir,
      });
      assert.equal(imported.campaignId, runRes.campaign.campaignId);
      assert.equal(imported.individualCount, 1);
      assert.equal(imported.receiptCount, 0);

      const importedStore = await EvolutionCampaignStore.open({ campaignRoot: importedStateDir, createIfMissing: false });
      try {
        const meta = await importedStore.getMeta();
        assert.equal(meta.leaseId, null, 'imported snapshot must leave lease released for fresh authority');
        assert.equal(meta.fenceEpoch, 1, 'imported snapshot must carry only the single import transaction epoch');
        const freshLease = await importedStore.acquireLease('fresh-coordinator');
        assert.equal(freshLease.fenceEpoch, 2);
        await importedStore.releaseLease(freshLease);
        const restoredInds = await importedStore.listIndividuals(runRes.campaign.campaignId);
        assert.equal(restoredInds.length, 1);
        assert.equal(restoredInds[0]!.verdictReceiptCasDigest, null);
        assert.equal(restoredInds[0]!.bucketMetrics?.length, 2);
        const prov = await importedStore.getSnapshotProvenance(runRes.campaign.campaignId);
        assert.equal(prov?.snapshotDigest.hex, snapOut.manifestDigest.hex);
      } finally {
        await importedStore.close();
      }
    } finally {
      await runRes.store.close();
    }

    // Negative test 2: unmeasured-seed early-stop refusal (fallbacks alone <= targetValue, yet measuredBucketCount === 0)
    const unmeasuredRoot = join(root, 'unmeasured-state');
    const unmeasuredManifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'unmeasured-seed-refusal' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        targetCellId: 'host-local-0',
        evaluationMode: 'host-execution',
        warmStartSeeds: [
          { id: 'seed-unmeasured', sourcePath: 'seeds/seed-init.py', trackId: 'triton' },
        ],
        population: {
          islands: 1,
          migrationIntervalGenerations: 2,
          maxMigrationElites: 1,
          nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 20, 50] }],
        },
        sampling: {
          noveltyDecayLambda: 0.5,
          mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 },
          maxCrossoversPerPrompt: 0,
        },
        objectives: [{ metric: 'latency_us', direction: 'minimize' }],
        budgets: {
          maxGenerations: 1,
          maxEvaluations: 2,
          maxConcurrentEvaluations: 1,
          weightedBucketTarget: {
            scope: 'per_key',
            metric: 'latency_us',
            units: 'us_per_step',
            targetValue: 100.0, // Fallbacks (10 + 10 = 20) <= 100, yet 0 measured buckets must refuse!
            weights: { b0: 1, b1: 1 },
            fallbackValues: { b0: 10.0, b1: 10.0 },
            requiredBucketIds: ['b0'],
          },
        },
      },
    });
    const unmeasuredRun = await runEvolutionCampaign({
      campaignRoot: unmeasuredRoot,
      campaignId: 'camp-unmeasured-refusal',
      manifest: unmeasuredManifest,
      repositoryRoot: repoDir,
      baseRevision: revision,
      evaluator: async proposal => ({
        status: proposal.generation === 0 ? 'failed' : 'passed',
        failureReason: proposal.generation === 0 ? 'UNMEASURED_SEED' : null,
        codeSlice: proposal.proposedCodeSlice ?? 'def op(x): return x\n',
        metrics: proposal.generation === 0 ? {} : { latency_us: 15 },
        bucketMetrics: [], // 0 measured buckets!
        verdictReceiptCasDigest: null,
      }),
    });
    try {
      assert.equal(unmeasuredRun.earlyStoppedByProxyTarget, false, '0 measured buckets must refuse early-stop');
      const inds = await unmeasuredRun.store.listIndividuals('camp-unmeasured-refusal');
      const gen0Seed = inds.find(i => i.generation === 0)!;
      assert.equal(gen0Seed.status, 'failed');
      assert.equal(gen0Seed.paretoRank, null, 'unverified/failed seed must never receive a Pareto rank');
    } finally {
      await unmeasuredRun.store.close();
    }

    // Negative test 3: autoExport on host-execution campaign with spec.export fails with EVOLUTION_ATTESTED_BUNDLE_FORBIDDEN_IN_HOST_MODE
    const autoExportManifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'host-auto-export-forbidden' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        targetCellId: 'host-local-0',
        evaluationMode: 'host-execution',
        population: {
          islands: 1,
          migrationIntervalGenerations: 2,
          maxMigrationElites: 1,
          nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50] }],
        },
        sampling: {
          noveltyDecayLambda: 0.5,
          mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 },
          maxCrossoversPerPrompt: 0,
        },
        objectives: [{ metric: 'latency_us', direction: 'minimize' }],
        budgets: { maxGenerations: 1, maxEvaluations: 1, maxConcurrentEvaluations: 1 },
        export: { format: 'dir', outputDir: 'out-bundle' },
      },
    });
    await assert.rejects(
      () => runEvolutionCampaign({
        campaignRoot: join(root, 'auto-export-state'),
        manifest: autoExportManifest,
        repositoryRoot: repoDir,
        baseRevision: revision,
        autoExport: true,
        evaluator: async () => ({
          status: 'passed',
          codeSlice: 'def op(x): return x\n',
          metrics: { latency_us: 10 },
          verdictReceiptCasDigest: null,
        }),
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_ATTESTED_BUNDLE_FORBIDDEN_IN_HOST_MODE',
    );

    // Review fixes: completeWireRows=false refuses early-stop, budget-truncated seeds report skippedWarmStartSeedIds,
    // HostExecutionEvaluator bounds recorded tuples & validates weighted bucketWeights strictly
    const incompleteWireManifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'incomplete-wire-and-skipped-seeds' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        targetCellId: 'host-local-0',
        evaluationMode: 'host-execution',
        population: {
          islands: 1,
          migrationIntervalGenerations: 2,
          maxMigrationElites: 1,
          nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50] }],
        },
        sampling: {
          noveltyDecayLambda: 0.5,
          mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 },
          maxCrossoversPerPrompt: 0,
        },
        objectives: [{ metric: 'latency_us', direction: 'minimize' }],
        budgets: {
          maxGenerations: 1,
          maxEvaluations: 1,
          maxConcurrentEvaluations: 1,
          weightedBucketTarget: {
            scope: 'per_key',
            metric: 'latency_us',
            units: 'us',
            targetValue: 20,
            weights: { b0: 1 },
            fallbackValues: { b0: 100 },
            requiredBucketIds: ['b0'],
          },
        },
        warmStartSeeds: [
          { id: 'seed-a', sourcePath: 'seeds/seed-init.py' },
          { id: 'seed-b', sourcePath: 'seeds/seed-init.py' },
        ],
      },
    });
    const incompleteEvents: GenerationCommittedEvent[] = [];
    const incompleteRun = await runEvolutionCampaign({
      campaignRoot: join(root, 'incomplete-wire-state'),
      manifest: incompleteWireManifest,
      repositoryRoot: repoDir,
      baseRevision: revision,
      onGenerationCommitted: event => { incompleteEvents.push(event); },
      evaluator: async () => ({
        status: 'passed',
        codeSlice: 'def op(x): return x\n',
        metrics: { latency_us: 5, parity_ok: 1 },
        bucketMetrics: [{ bucketId: 'b0', metrics: { latency_us: 5, parity_ok: 1 } }],
        verdictReceiptCasDigest: null,
        completeWireRows: false,
      }),
    });
    try {
      assert.equal(incompleteRun.earlyStoppedByProxyTarget, false, 'completeWireRows=false must refuse early-stop');
      assert.deepEqual(incompleteRun.skippedWarmStartSeedIds, ['seed-b']);
      assert.deepEqual(incompleteEvents[0]?.skippedWarmStartSeedIds, ['seed-b']);
    } finally {
      await incompleteRun.store.close();
    }

    assert.throws(
      () => new HostExecutionEvaluator({ summaryMetricAggregation: 'weighted' }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
    );
    const weightedEval = new HostExecutionEvaluator({
      summaryMetricAggregation: 'weighted',
      bucketWeights: { b0: 1 },
      maxRecordedTuples: 2,
    });
    const digestA = sha256Digest('slice-a');
    assert.throws(
      () => weightedEval.aggregate({
        storeId: 's1',
        runId: 'r1',
        candidateId: 'c1',
        expectedSubjectDigest: digestA,
        codeSlice: 'def k(): return 1\n',
        checks: [{
          storeId: 's1',
          runId: 'r1',
          subjectDigest: digestA,
          candidateId: 'c1',
          bucketId: 'b_missing',
          checkId: 'chk',
          status: 'passed',
          level: 'host_execution',
          metrics: { latency_us: 10, parity_ok: 1 },
        }],
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID' && /missing bucketWeights/.test(err.message),
    );
    const mkValidCheck = (candidateId: string): HostExecutionBucketCheckInput => ({
      storeId: 's1',
      runId: 'r1',
      subjectDigest: digestA,
      candidateId,
      bucketId: 'b0',
      checkId: 'chk',
      status: 'passed',
      level: 'host_execution',
      metrics: { latency_us: 10, parity_ok: 1 },
    });
    weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c1', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c1')] });
    weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c2', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c2')] });
    weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c3', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c3')] });
    // FIFO eviction evicted c1 when cap=2 and increments evictedRecordedTuplesCount, while allowDuplicateTuple / clearRecordedTuples allow explicit retry
    assert.equal(weightedEval.evictedRecordedTuplesCount, 1);
    const evictedRes = weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c1', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c1')] });
    assert.equal(evictedRes.evictedRecordedTuplesCount, 2);
    weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c1', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c1')], allowDuplicateTuple: true });
    weightedEval.clearRecordedTuples();
    assert.equal(weightedEval.evictedRecordedTuplesCount, 0);
    weightedEval.aggregate({ storeId: 's1', runId: 'r1', candidateId: 'c1', expectedSubjectDigest: digestA, codeSlice: 'def k(): return 1\n', checks: [mkValidCheck('c1')] });
    assert.throws(
      () => weightedEval.aggregate({
        storeId: 's1',
        runId: 'r1',
        candidateId: 'c9',
        expectedSubjectDigest: digestA,
        codeSlice: 'def k(): return 1\n',
        checks: [mkValidCheck('c9')],
        completeWireRows: 'false' as unknown as boolean,
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('host-execution default: campaign passes checkEvolutionCampaign, runs, renders summary, and snapshots with evaluationMode and targetCellId omitted', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-host-default-e2e-')));
  try {
    const repoDir = join(root, 'repo');
    const campaignRoot = join(root, 'campaign-state');
    const snapshotDir = join(root, 'campaign-snapshot');
    const importedStateDir = join(root, 'imported-state');

    const revision = await initGitRepo(repoDir, {
      '.loopwright/taskpack.yaml': { content: HOST_EXEC_TASKPACK_YAML },
      'kernels/op.py': { content: 'def op(x):\n    return x\n' },
    });

    const manifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'host-default-no-cell' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        population: {
          islands: 1,
          migrationIntervalGenerations: 2,
          maxMigrationElites: 1,
          nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 20, 50] }],
        },
        sampling: {
          noveltyDecayLambda: 0.5,
          mutationWeights: { diff_tune: 1.0, full_rewrite: 0.0, crossover: 0.0 },
          maxCrossoversPerPrompt: 0,
        },
        objectives: [{ metric: 'latency_us', direction: 'minimize' }],
        budgets: {
          maxGenerations: 1,
          maxEvaluations: 1,
          maxConcurrentEvaluations: 1,
        },
      },
    });

    assert.equal(manifest.spec.evaluationMode, undefined);
    assert.equal(manifest.spec.targetCellId, undefined);

    const checked = await checkEvolutionCampaign({ manifest, repositoryRoot: repoDir });
    assert.equal(checked.valid, true);
    assert.equal(checked.evaluationMode, 'host-execution');
    assert.equal(checked.targetCellId, undefined);

    const runRes = await runEvolutionCampaign({
      campaignRoot,
      campaignId: 'camp-host-default-no-cell',
      manifest,
      repositoryRoot: repoDir,
      baseRevision: revision,
      evaluator: async proposal => ({
        status: 'passed',
        codeSlice: `def op(x):\n    return x + ${proposal.generation}\n`,
        metrics: { latency_us: 11.5 },
        evidenceDigest: makeDigest(`ev-${proposal.individualId}`),
      }),
    });
    try {
      assert.equal(runRes.campaign.status, 'completed');
      assert.equal(runRes.campaign.evaluationsUsed, 1);

      // exportEvolutionBundle rejects omitted evaluationMode as host-execution
      await assert.rejects(
        () => exportEvolutionBundle({
          store: runRes.store,
          campaignId: 'camp-host-default-no-cell',
          outputDir: join(root, 'forbidden-bundle'),
          allowUnverifiedSignature: true,
        }),
        (err: unknown) =>
          err instanceof EvolutionError
          && err.code === 'EVOLUTION_ATTESTED_BUNDLE_FORBIDDEN_IN_HOST_MODE',
      );

      // Summary renders host-execution cleanly without Target Cell line
      const summaryMd = renderCampaignSummaryMarkdown({
        campaign: (await runRes.store.getCampaign('camp-host-default-no-cell'))!,
        islands: await runRes.store.listIslands('camp-host-default-no-cell'),
        individuals: await runRes.store.listIndividuals('camp-host-default-no-cell'),
        teamConfigs: await runRes.store.listTeamConfigs('camp-host-default-no-cell'),
        lineageEdges: await runRes.store.listLineageEdges('camp-host-default-no-cell'),
        modelBanditArms: await runRes.store.listModelBanditArms('camp-host-default-no-cell'),
        scratchpadSnapshots: await runRes.store.listScratchpadSnapshots('camp-host-default-no-cell'),
        snapshotProvenance: null,
      });
      assert.match(summaryMd, /Evaluation Mode:\*\* `host-execution`/);
      assert.equal(summaryMd.includes('Target Cell:'), false);

      // campaign-snapshot.v1 export -> verify -> import round-trips cleanly without targetCellId
      await writeCampaignSnapshot({
        store: runRes.store,
        campaignId: 'camp-host-default-no-cell',
        outDir: snapshotDir,
      });
      const verified = await verifyCampaignSnapshot({ bundleDir: snapshotDir });
      assert.equal(verified.individualCount, 1);
      assert.equal(verified.receiptCount, 0);
      const imported = await importCampaignSnapshot({
        bundleDir: snapshotDir,
        stateDir: importedStateDir,
      });
      assert.equal(imported.campaignId, 'camp-host-default-no-cell');
    } finally {
      await runRes.store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
