import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRepositoryRoot(startDir = dirname(fileURLToPath(import.meta.url))): string {
  let curr = resolve(startDir);
  while (curr !== dirname(curr)) {
    const pkg = join(curr, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string };
        if (parsed.name === 'loopwright') return curr;
      } catch {
        // ignore
      }
    }
    curr = dirname(curr);
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
}

const REPO_ROOT = findRepositoryRoot();

interface PackNpmResult {
  readonly version: string;
  readonly tarballPath: string;
  readonly sha256Path: string;
  readonly sha256: string;
}

test('pack-npm: builds single @gpustack/loopwright tarball, keeps workspace packages private, and installs functional global CLI', async () => {
  const packMod = (await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'pack-npm.mjs')).href)) as {
    packNpmPackage: (options: { repoRoot: string; version: string; outDir: string }) => PackNpmResult;
  };

  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'loopwright-npm-pack-test-')));
  try {
    const outDir = join(sandbox, 'out');
    const packed = packMod.packNpmPackage({ repoRoot: REPO_ROOT, version: '0.1.0-rc1', outDir });
    assert.equal(packed.version, '0.1.0-rc1');
    assert.ok(existsSync(packed.tarballPath), 'tarball must exist');
    assert.ok(existsSync(packed.sha256Path), 'sha256 file must exist');
    assert.equal(
      createHash('sha256').update(readFileSync(packed.tarballPath)).digest('hex'),
      packed.sha256,
      'sha256 must match packed tarball bytes'
    );

    const prefixDir = join(sandbox, 'global-prefix');
    const useOfflineFirst = Boolean(process.env['SELF_UPGRADE_STAGE_DIR']) || process.env['npm_config_offline'] === 'true';
    if (useOfflineFirst) {
      try {
        execFileSync('npm', ['install', '-g', '--prefix', prefixDir, packed.tarballPath, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
          stdio: 'pipe',
          timeout: 60000
        });
      } catch (error) {
        const stderr = error !== null && typeof error === 'object' && 'stderr' in error && Buffer.isBuffer(error.stderr)
          ? error.stderr.toString('utf8')
          : String(error);
        if (!stderr.includes('ENOTCACHED')) throw error;
        execFileSync('npm', ['install', '-g', '--prefix', prefixDir, packed.tarballPath, '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
          stdio: 'pipe',
          timeout: 60000
        });
      }
    } else {
      execFileSync('npm', ['install', '-g', '--prefix', prefixDir, packed.tarballPath, '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
        stdio: 'pipe',
        timeout: 60000
      });
    }

    const installedPkgRoot = join(prefixDir, 'lib', 'node_modules', '@gpustack', 'loopwright');
    const installedManifest = JSON.parse(readFileSync(join(installedPkgRoot, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      exports: Record<string, string | { types: string; import: string }>;
      bundledDependencies: string[];
      dependencies: Record<string, string>;
    };
    assert.equal(installedManifest.name, '@gpustack/loopwright');
    assert.equal(installedManifest.version, '0.1.0-rc1');
    assert.equal(installedManifest.bundledDependencies.length, 12);
    assert.deepEqual(Object.keys(installedManifest.exports).sort(), [
      '.',
      './controller',
      './core',
      './decisions',
      './evolution',
      './memory',
      './package.json',
    ]);
    assert.equal(installedManifest.exports['./package.json'], './package.json');
    for (const [subpath, target] of Object.entries(installedManifest.exports)) {
      if (subpath === './package.json') continue;
      assert.equal(typeof target, 'object');
      const entry = target as { types: string; import: string };
      assert.ok(entry.import.startsWith('./sdk/'), `${subpath} import must target ./sdk/* (got ${entry.import})`);
      assert.ok(entry.types.startsWith('./sdk/'), `${subpath} types must target ./sdk/* (got ${entry.types})`);
      assert.equal(entry.import.includes('node_modules'), false, `${subpath} import must not reference node_modules`);
      assert.equal(entry.types.includes('node_modules'), false, `${subpath} types must not reference node_modules`);
    }
    assert.ok(installedManifest.bundledDependencies.includes('@loopwright/taskpack'));
    assert.ok(installedManifest.bundledDependencies.includes('@loopwright/github-app'));
    assert.ok(installedManifest.bundledDependencies.includes('@loopwright/hardware-runner'));
    assert.ok(installedManifest.bundledDependencies.includes('@loopwright/evolution'));
    assert.equal(installedManifest.dependencies['minimatch'], '11.0.1');

    const resolveCheck = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const tp = await import('@loopwright/taskpack'); const gh = await import('@loopwright/github-app'); const hr = await import('@loopwright/hardware-runner'); const ev = await import('@loopwright/evolution'); if (tp.TaskpackError !== gh.GitHubAppError) throw new Error('error identity mismatch'); if (hr.HARDWARE_RUNNER_PACKAGE_NAME !== '@loopwright/hardware-runner') throw new Error('hardware-runner export mismatch'); if (ev.EVOLUTION_PACKAGE_NAME !== '@loopwright/evolution') throw new Error('evolution export mismatch');",
      ],
      { cwd: installedPkgRoot, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(resolveCheck.status, 0, `bundled module resolution failed: ${resolveCheck.stderr}`);

    const binPath = join(prefixDir, 'bin', 'loopwright');
    assert.ok(existsSync(binPath), 'installed global loopwright binary must exist');

    const versionRun = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(versionRun.status, 0, `loopwright --version failed: ${versionRun.stderr}`);
    assert.equal(versionRun.stdout.trim(), '0.1.0-rc1');

    const helpRun = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(helpRun.status, 0, `loopwright --help failed: ${helpRun.stderr}`);
    assert.match(helpRun.stdout, /^loopwright 0\.1\.0-rc1\n/);
    assert.match(helpRun.stdout, /run --taskpack FILE/);
    assert.match(helpRun.stdout, /suite check --suite FILE/);
    assert.match(helpRun.stdout, /suite resolve --suite FILE/);
    assert.match(helpRun.stdout, /app-serve --config FILE/);
    assert.match(helpRun.stdout, /runner relay --config FILE/);
    assert.match(helpRun.stdout, /runner worker --config FILE/);

    const runnerHelpRun = spawnSync(process.execPath, [binPath, 'runner', '--help'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(runnerHelpRun.status, 0, `loopwright runner --help failed: ${runnerHelpRun.stderr}`);
    assert.match(runnerHelpRun.stdout, /^loopwright 0\.1\.0-rc1 runner\n/);
    assert.match(runnerHelpRun.stdout, /runner relay --config FILE/);
    assert.match(runnerHelpRun.stdout, /runner worker --config FILE/);

    const evolveHelpRun = spawnSync(process.execPath, [binPath, 'evolve', '--help'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(evolveHelpRun.status, 0, `loopwright evolve --help failed: ${evolveHelpRun.stderr}`);
    assert.match(evolveHelpRun.stdout, /evolve summary --campaign DIR --out FILE/);

    const draftDir = join(sandbox, 'drafts');
    const initRun = spawnSync(process.execPath, [binPath, 'init', '--directory', draftDir, '--json'], {
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(initRun.status, 0, `loopwright init failed: ${initRun.stderr}`);
    assert.ok(existsSync(join(draftDir, 'controller.draft.yaml')), 'controller.draft.yaml must be generated');
    assert.ok(existsSync(join(draftDir, 'registry.draft.yaml')), 'registry.draft.yaml must be generated');

    const registrySha = createHash('sha256').update(readFileSync(join(draftDir, 'registry.draft.yaml'))).digest('hex');
    const checkRun = spawnSync(
      process.execPath,
      [
        binPath,
        'check',
        '--config',
        join(draftDir, 'controller.draft.yaml'),
        '--registry',
        join(draftDir, 'registry.draft.yaml'),
        '--registry-sha256',
        registrySha,
        '--json'
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    // Draft contains REVIEW_REQUIRED profileRef placeholder -> exits 2 at compile phase after loading YAML & handler digests cleanly
    assert.equal(checkRun.status, 2, `expected draft placeholder refusal exit 2, got ${checkRun.status}: ${checkRun.stderr}`);
    assert.match(checkRun.stdout, /"kind":"diagnostic"/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('pack-npm: isolated consumer npm install resolves all 6 ./sdk/* ESM subpaths on Node 26.x and passes NodeNext tsc --noEmit', async () => {
  const packMod = (await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'pack-npm.mjs')).href)) as {
    packNpmPackage: (options: { repoRoot: string; version: string; outDir: string }) => PackNpmResult;
  };

  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'loopwright-npm-consumer-test-')));
  try {
    const outDir = join(sandbox, 'out');
    const packed = packMod.packNpmPackage({ repoRoot: REPO_ROOT, version: '0.1.0-rc2', outDir });

    const consumerDir = join(sandbox, 'consumer');
    mkdirSync(consumerDir, { recursive: true });
    writeFileSync(
      join(consumerDir, 'package.json'),
      `${JSON.stringify({ name: 'isolated-consumer', version: '0.0.0', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    );

    const installArgs = ['install', packed.tarballPath, '--ignore-scripts', '--no-audit', '--no-fund'];
    const useOfflineFirst = Boolean(process.env['SELF_UPGRADE_STAGE_DIR']) || process.env['npm_config_offline'] === 'true';
    if (useOfflineFirst) {
      try {
        execFileSync('npm', [...installArgs, '--offline'], { cwd: consumerDir, stdio: 'pipe', timeout: 60000 });
      } catch (error) {
        const stderr = error !== null && typeof error === 'object' && 'stderr' in error && Buffer.isBuffer(error.stderr)
          ? error.stderr.toString('utf8')
          : String(error);
        if (!stderr.includes('ENOTCACHED')) throw error;
        execFileSync('npm', [...installArgs, '--prefer-offline'], { cwd: consumerDir, stdio: 'pipe', timeout: 60000 });
      }
    } else {
      execFileSync('npm', [...installArgs, '--prefer-offline'], { cwd: consumerDir, stdio: 'pipe', timeout: 60000 });
    }

    // 1. Live Node 26.x dynamic ESM import of all 6 entrypoints with zero monorepo hoisting
    const consumerScript = [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const root = await import('@gpustack/loopwright');",
      "const core = await import('@gpustack/loopwright/core');",
      "const controller = await import('@gpustack/loopwright/controller');",
      "const evolution = await import('@gpustack/loopwright/evolution');",
      "const memory = await import('@gpustack/loopwright/memory');",
      "const decisions = await import('@gpustack/loopwright/decisions');",
      "const pkgMeta = (await import('@gpustack/loopwright/package.json', { with: { type: 'json' } })).default;",
      "assert.equal(pkgMeta.name, '@gpustack/loopwright');",
      "assert.equal(typeof root.main, 'function');",
      "assert.equal(typeof root.parseArguments, 'function');",
      "assert.equal(typeof core.SecretScrubber, 'function');",
      "assert.equal(typeof core.parseLocalCheckOut, 'function');",
      "assert.equal(typeof controller.runCycle, 'function');",
      "assert.equal(typeof controller.inspectRun, 'function');",
      "const sqliteProbe = evolution.probeNodeSqliteSupport();",
      "assert.equal(sqliteProbe.strictTablesSupported, true);",
      "assert.equal(typeof evolution.EvolutionCampaignStore, 'function');",
      "assert.equal(typeof evolution.HostExecutionEvaluator, 'function');",
      "assert.equal(typeof evolution.evaluateWeightedBucketTarget, 'function');",
      "assert.equal(typeof evolution.renderCampaignSummaryMarkdown, 'function');",
      "assert.equal(typeof evolution.exportCampaignSummary, 'function');",
      "assert.ok(Array.isArray(memory.MEMORY_INJECTION_PATTERNS) && memory.MEMORY_INJECTION_PATTERNS.length >= 7);",
      "assert.ok(Array.isArray(memory.MEMORY_CREDENTIAL_PATTERNS) && memory.MEMORY_CREDENTIAL_PATTERNS.length >= 7);",
      "assert.equal(typeof decisions.DecisionBudgetTracker, 'function');",
      "assert.equal(typeof decisions.evaluateMutationNovelty, 'function');",
      "const stateDir = join(process.cwd(), 'camp-state');",
      "const store = await evolution.EvolutionCampaignStore.open({ campaignRoot: stateDir, createIfMissing: true });",
      "try {",
      "  const lease = await store.acquireLease('consumer-check');",
      "  const manifest = evolution.parseEvolutionCampaignDocument({",
      "    apiVersion: 'loopwright.dev/v1alpha1', kind: 'EvolutionCampaign',",
      "    metadata: { name: 'consumer-summary' },",
      "    spec: {",
      "      taskpack: '.loopwright/taskpack.yaml', targetCellId: 'host-0', evaluationMode: 'host-execution',",
      "      population: { islands: 1, migrationIntervalGenerations: 2, maxMigrationElites: 1, nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50] }] },",
      "      sampling: { noveltyDecayLambda: 0.5, mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 }, maxCrossoversPerPrompt: 0 },",
      "      objectives: [{ metric: 'latency_us', direction: 'minimize' }],",
      "      budgets: { maxGenerations: 1, maxEvaluations: 1, maxConcurrentEvaluations: 1 },",
      "    },",
      "  });",
      "  await store.createCampaign(lease, { campaignId: 'camp-consumer', manifest, manifestDigest: evolution.sha256Digest(evolution.canonicalizeJson(manifest)), baseRevision: '0'.repeat(40), lockHash: evolution.sha256Digest('lock'), stagePhase: 'single-target', modelIds: ['m0'] });",
      "  await store.releaseLease(lease);",
      "} finally { await store.close(); }",
      "const summaryOut = join(process.cwd(), 'campaign-summary.md');",
      "const exitCode = await root.main(['evolve', 'summary', '--campaign', stateDir, '--out', summaryOut, '--json']);",
      "assert.equal(exitCode, 0);",
      "assert.match(readFileSync(summaryOut, 'utf8'), /# Campaign Summary: consumer-summary/);",
      "console.log('ALL_6_SUBPATHS_OK');",
      '',
    ].join('\n');
    writeFileSync(join(consumerDir, 'check-esm.mjs'), consumerScript, 'utf8');

    const esmRun = spawnSync(process.execPath, [join(consumerDir, 'check-esm.mjs')], {
      cwd: consumerDir,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(esmRun.status, 0, `isolated Node ESM import failed:\nstdout: ${esmRun.stdout}\nstderr: ${esmRun.stderr}`);
    assert.match(esmRun.stdout, /ALL_6_SUBPATHS_OK/);

    // 2. TypeScript NodeNext consumer type-check importing types and values from all 6 subpaths
    const consumerTs = [
      "import { main, parseArguments, type Arguments } from '@gpustack/loopwright';",
      "import { SecretScrubber, parseLocalCheckOut, type BucketMetricEntry, type Digest } from '@gpustack/loopwright/core';",
      "import { runCycle, inspectRun, type RunCycleInput } from '@gpustack/loopwright/controller';",
      "import {",
      "  EvolutionCampaignStore,",
      "  HostExecutionEvaluator,",
      "  evaluateWeightedBucketTarget,",
      "  exportCampaignSummary,",
      "  probeNodeSqliteSupport,",
      "  renderCampaignSummaryMarkdown,",
      "  type EvolutionEvaluationMode,",
      "  type GenerationCommittedEvent,",
      "  type WeightedBucketTargetSpec,",
      "} from '@gpustack/loopwright/evolution';",
      "import { MEMORY_CREDENTIAL_PATTERNS, MEMORY_INJECTION_PATTERNS, type MemoryEntry } from '@gpustack/loopwright/memory';",
      "import { DecisionBudgetTracker, type DecisionPolicyConfig } from '@gpustack/loopwright/decisions';",
      '',
      'export function verifyTypedContracts(',
      '  args: Arguments,',
      '  bucket: BucketMetricEntry,',
      '  digest: Digest,',
      '  cycle: RunCycleInput,',
      '  mode: EvolutionEvaluationMode,',
      '  target: WeightedBucketTargetSpec,',
      '  event: GenerationCommittedEvent,',
      '  mem: MemoryEntry,',
      '  policy: DecisionPolicyConfig,',
      '): string {',
      '  const probe = probeNodeSqliteSupport();',
      '  const evalResult = evaluateWeightedBucketTarget([bucket], target);',
      '  const evaluator = new HostExecutionEvaluator();',
      '  void evaluator;',
      '  return [',
      '    args.command,',
      '    bucket.bucketId,',
      '    digest.hex,',
      '    cycle.runId,',
      '    mode,',
      '    String(evalResult.earlyStoppedByProxyTarget),',
      '    event.campaignId,',
      '    mem.id,',
      '    policy.provider,',
      '    String(probe.strictTablesSupported),',
      '  ].join(":");',
      '}',
      '',
      'export const runtimeRefs = {',
      '  main,',
      '  parseArguments,',
      '  SecretScrubber,',
      '  parseLocalCheckOut,',
      '  runCycle,',
      '  inspectRun,',
      '  EvolutionCampaignStore,',
      '  HostExecutionEvaluator,',
      '  evaluateWeightedBucketTarget,',
      '  exportCampaignSummary,',
      '  probeNodeSqliteSupport,',
      '  renderCampaignSummaryMarkdown,',
      '  MEMORY_CREDENTIAL_PATTERNS,',
      '  MEMORY_INJECTION_PATTERNS,',
      '  DecisionBudgetTracker,',
      '};',
      '',
    ].join('\n');
    writeFileSync(join(consumerDir, 'consumer.ts'), consumerTs, 'utf8');

    const tscPath = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    const typesRoot = join(REPO_ROOT, 'node_modules', '@types');
    const tscRun = spawnSync(
      process.execPath,
      [
        tscPath,
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--target',
        'ES2023',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--typeRoots',
        typesRoot,
        '--types',
        'node',
        join(consumerDir, 'consumer.ts'),
      ],
      { cwd: consumerDir, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(tscRun.status, 0, `consumer tsc --noEmit failed:\nstdout: ${tscRun.stdout}\nstderr: ${tscRun.stderr}`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
