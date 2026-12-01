import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  SecretScrubber,
  type Digest,
  type HardwareDiagnostics,
  type HardwareProvenance,
} from '@loopwright/core';
import {
  CAMPAIGN_SQLITE_FILENAME,
  DEFAULT_CAMPAIGN_CLOCK,
  EvolutionCampaignStore,
  parseEvolutionCampaignDocument,
  runEvolutionCampaign,
  writeCampaignSnapshot,
  type CampaignClockSource,
} from '@loopwright/evolution';
import {
  runHardwareWorker,
  signBenchmarkVerdict,
  startRelayServer,
  type BenchmarkOutputArtifact,
  type BenchmarkVerdict,
  type SignedBenchmarkVerdictReceipt,
  type WorkerConfig,
} from '@loopwright/hardware-runner';
import { SecretScrubber as TaskpackSecretScrubber } from '@loopwright/taskpack';
import { parseArguments, UsageError } from '../src/arguments.js';
import { createCliEvolutionEvaluator } from '../src/evolve.js';
import { main as cliMain } from '../src/main.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const TEST_RECEIPT_SECRET = 'snapshot-cli-receipt-hmac-secret-9f8e7d6c5b4a3210';
const WRONG_RECEIPT_SECRET = 'wrong-snapshot-cli-hmac-secret-0000000000000000';
const WORKER_BEARER_TOKEN = 'snapshot-cli-worker-token-0123456789abcdef';
const LOCAL_OAI_KEY = 'sk-snapshot-cli-test-key-0123456789abcdef';

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeDigest(seed: string): Digest {
  return { algorithm: 'sha256', hex: sha256Hex(seed) };
}

function makeSteppingClock(monoMs: number, wallMs: number): CampaignClockSource {
  let mono = monoMs;
  let wall = wallMs;
  return {
    nowMonotonicMs: (): number => ++mono,
    nowWallMs: (): number => ++wall,
  };
}

function buildElf64Cubin(symbols: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from([0])];
  const offsets: number[] = [];
  let cursor = 1;
  for (const sym of symbols) {
    offsets.push(cursor);
    const b = Buffer.from(`${sym}\0`, 'utf8');
    parts.push(b);
    cursor += b.byteLength;
  }
  const strTab = Buffer.concat(parts);
  const symTab = Buffer.alloc((1 + offsets.length) * 24, 0);
  for (let i = 0; i < offsets.length; i += 1) {
    const off = (i + 1) * 24;
    symTab.writeUInt32LE(offsets[i]!, off);
    symTab.writeUInt8(0x12, off + 4);
    symTab.writeUInt16LE(0, off + 6);
  }
  const shStrParts = [Buffer.from([0]), Buffer.from('.strtab\0'), Buffer.from('.symtab\0'), Buffer.from('.shstrtab\0')];
  const shStrOffsets = [1, 9, 17];
  const shStrTab = Buffer.concat(shStrParts);

  const sections = [
    { shType: 3, shLink: 0, shEntSize: 0, data: strTab },
    { shType: 2, shLink: 1, shEntSize: 24, data: symTab },
    { shType: 3, shLink: 0, shEntSize: 0, data: shStrTab },
  ];

  const ehdr = Buffer.alloc(64, 0);
  ehdr[0] = 0x7f;
  ehdr[1] = 0x45;
  ehdr[2] = 0x4c;
  ehdr[3] = 0x46;
  ehdr[4] = 2;
  ehdr[5] = 1;
  ehdr[6] = 1;
  ehdr.writeUInt16LE(2, 16);
  ehdr.writeUInt16LE(190, 18);
  ehdr.writeUInt32LE(1, 20);
  ehdr.writeUInt16LE(64, 52);
  ehdr.writeUInt16LE(64, 58);
  ehdr.writeUInt16LE(1 + sections.length, 60);
  ehdr.writeUInt16LE(3, 62);

  const chunks: Buffer[] = [ehdr];
  const secOffsets: number[] = [];
  let offset = 64;
  for (const sec of sections) {
    const pad = (8 - (offset % 8)) % 8;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0));
      offset += pad;
    }
    secOffsets.push(offset);
    chunks.push(sec.data);
    offset += sec.data.byteLength;
  }
  const shPad = (8 - (offset % 8)) % 8;
  if (shPad > 0) {
    chunks.push(Buffer.alloc(shPad, 0));
    offset += shPad;
  }
  ehdr.writeBigUInt64LE(BigInt(offset), 40);
  chunks.push(Buffer.alloc(64, 0));
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i]!;
    const shdr = Buffer.alloc(64, 0);
    shdr.writeUInt32LE(shStrOffsets[i]!, 0);
    shdr.writeUInt32LE(sec.shType, 4);
    shdr.writeBigUInt64LE(BigInt(secOffsets[i]!), 24);
    shdr.writeBigUInt64LE(BigInt(sec.data.byteLength), 32);
    shdr.writeUInt32LE(sec.shLink, 40);
    shdr.writeBigUInt64LE(1n, 48);
    shdr.writeBigUInt64LE(BigInt(sec.shEntSize), 56);
    chunks.push(shdr);
  }
  return Buffer.concat(chunks);
}

async function initGitRepo(
  repoDir: string,
  files: Readonly<Record<string, { readonly content: string | Buffer; readonly executable?: boolean }>>,
): Promise<string> {
  await mkdir(repoDir, { recursive: true, mode: 0o700 });
  for (const [relPath, entry] of Object.entries(files)) {
    const absPath = join(repoDir, relPath);
    await mkdir(join(absPath, '..'), { recursive: true, mode: 0o700 });
    await writeFile(absPath, entry.content, { mode: entry.executable ? 0o755 : 0o644 });
    if (entry.executable) await chmod(absPath, 0o755);
  }
  const gitEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    HOME: '/nonexistent',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Loopwright Test',
    GIT_AUTHOR_EMAIL: 'test@loopwright.dev',
    GIT_COMMITTER_NAME: 'Loopwright Test',
    GIT_COMMITTER_EMAIL: 'test@loopwright.dev',
  };
  execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'init', '-b', 'main'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Initial baseline'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).trim();
}

async function runCliInProcess(
  argv: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  let stdout = '';
  let stderr = '';
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (callback) callback(null);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (callback) callback(null);
    return true;
  }) as typeof process.stderr.write;

  try {
    const status = await cliMain(argv);
    return { status, stdout, stderr };
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function collectFilesRecursive(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFilesRecursive(abs));
    } else {
      files.push(abs);
    }
  }
  return files;
}

const SINGLE_TARGET_CAMPAIGN_YAML = `apiVersion: loopwright.dev/v1alpha1
kind: EvolutionCampaign
metadata:
  name: snap-cli-campaign
spec:
  taskpack: .loopwright/taskpack.yaml
  targetCellId: cuda-h100-whole
  stages:
    mode: single-target
    heldOutWorkloadId: decode-h100-holdout
  population:
    islands: 2
    migrationIntervalGenerations: 4
    maxMigrationElites: 1
    nicheAxes:
      - id: bound_pipeline
        kind: enum
        values: [hbm, l2, smem_lds_ub, tensor_cube]
  sampling:
    noveltyDecayLambda: 1.0
    mutationWeights:
      diff_tune: 0.5
      full_rewrite: 0.3
      crossover: 0.2
    maxCrossoversPerPrompt: 2
  objectives:
    - metric: latency_us_p50
      direction: minimize
    - metric: goodput_rps
      direction: maximize
  budgets:
    maxGenerations: 10
    maxEvaluations: 40
    maxConcurrentEvaluations: 2
    scratchpadIntervalGenerations: 5
`;

const BASELINE_KERNEL_SOURCE = [
  '#include <stdint.h>',
  'static constexpr int LOCKED_ABI_VERSION = 1;',
  '// EVOLVE-BLOCK-START: flash_decode',
  'int flash_decode_mode() {',
  '  return 0; // baseline',
  '}',
  '// EVOLVE-BLOCK-END: flash_decode',
  '',
].join('\n');

const KERNEL_CUBIN_BYTES = buildElf64Cubin(['flash_decode_snap_sm90a']);

function makeSignedReceipt(opts: {
  readonly lockHash: Digest;
  readonly operationId: string;
  readonly probeKind: 'physical' | 'synthetic_fixture';
  readonly isolation?: 'docker' | 'host_attested';
  readonly outputArtifacts: readonly BenchmarkOutputArtifact[];
  readonly metrics: Readonly<Record<string, number>>;
  readonly secret?: string;
}): { readonly rawBytes: Buffer; readonly provenance: HardwareProvenance } {
  const provenance: HardwareProvenance = {
    targetCellId: 'cuda-h100-whole',
    probeKind: opts.probeKind,
    ...(opts.isolation !== undefined ? { isolation: opts.isolation } : {}),
    vendor: 'nvidia',
    deviceModel: 'NVIDIA H100 80GB HBM3',
    accelerator: 'sm_90a',
    isolationMode: 'whole_device',
    deviceCount: 1,
    driverVersion: '560.35.03',
    runtimeVersion: 'cuda-12.6',
    topology: 'single_gpu',
    workloadDigest: makeDigest('workload-snap-cli'),
    clockLockMode: 'locked',
  };
  const verdictBase: Record<string, unknown> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-snap-cli',
    runId: 'run-snap-cli',
    lockHash: opts.lockHash,
    operationId: opts.operationId,
    dispatchId: `disp-${opts.operationId}`,
    dispatchGeneration: 1,
    gateId: 'benchmark-gate',
    checkId: 'hw-bench',
    candidateDigest: sha256Hex(`cand-${opts.operationId}`),
    status: 'approved',
    reason: null,
    expiresAtMs: '1900000000000',
    preemptionCount: 0,
    metrics: opts.metrics,
    hardwareProvenance: provenance,
    outputArtifacts: opts.outputArtifacts,
  };
  const signature = signBenchmarkVerdict(opts.secret ?? TEST_RECEIPT_SECRET, verdictBase as unknown as BenchmarkVerdict);
  const receipt = { ...verdictBase, signature } as unknown as SignedBenchmarkVerdictReceipt;
  return { rawBytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8'), provenance };
}

async function seedCampaignStore(
  campaignRoot: string,
  options: {
    readonly mode: 'signed_synthetic' | 'direct_null_receipt' | 'host_attested';
    readonly clock?: CampaignClockSource;
  },
): Promise<{ readonly campaignId: string }> {
  const store = await EvolutionCampaignStore.open({
    campaignRoot,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  try {
    const lease = await store.acquireLease('seed-owner');
    const manifest = parseEvolutionCampaignDocument(SINGLE_TARGET_CAMPAIGN_YAML);
    const lockHash = makeDigest('lock-snap-cli');
    const campaignId = 'camp-snap-cli';
    await store.createCampaign(lease, {
      campaignId,
      manifest,
      manifestDigest: makeDigest(SINGLE_TARGET_CAMPAIGN_YAML),
      baseRevision: 'a'.repeat(40),
      lockHash,
      modelIds: ['model-a', 'model-b'],
    });
    const islands = await store.listIslands(campaignId);
    const teamOf = (islandId: number): string => islands.find(i => i.islandId === islandId)!.activeTeamConfigId;

    const cubinCas = await store.writeCasBlob(KERNEL_CUBIN_BYTES);
    const code1 = await store.writeCasBlob('// ind-win-1 baseline\n');
    const code2 = await store.writeCasBlob('// ind-win-2 diff_tune\n');
    const codeFail = await store.writeCasBlob('// ind-fail-1 rewrite\n');
    const codePreempt = await store.writeCasBlob('// ind-pre-1 diff_tune\n');

    const benchArtifacts: readonly BenchmarkOutputArtifact[] = [{
      name: 'flash_decode_snap.cubin',
      digest: cubinCas.digest,
      byteLength: cubinCas.byteLength,
      mediaType: 'application/x-nvidia-cubin',
    }];
    const diagnostics: HardwareDiagnostics = {
      boundPipeline: 'tensor_cube',
      rooflineHeadroom: 1.12,
      achievedSolPct: 84.5,
      occupancyPct: 75,
      localSpillBytes: 0,
    };

    const recordPassed = async (
      individualId: 'ind-win-1' | 'ind-win-2',
      generation: number,
      metrics: Readonly<Record<string, number>>,
      codeDigest: Digest,
      parentId?: string,
    ): Promise<void> => {
      if (options.mode === 'direct_null_receipt') {
        await store.recordIndividual(lease, {
          individualId,
          campaignId,
          islandId: 0,
          generation,
          bucketId: null,
          teamConfigId: teamOf(0),
          modelId: generation === 0 ? 'model-a' : 'model-b',
          trackId: 'cute',
          mutationKind: generation === 0 ? 'baseline' : 'diff_tune',
          status: 'passed',
          failureReason: null,
          nicheKey: generation === 0 ? 'bound_pipeline=tensor_cube' : 'bound_pipeline=hbm',
          paretoRank: 1,
          crowdingDistance: generation === 0 ? Number.POSITIVE_INFINITY : 0.75,
          scalarFitness: generation === 0 ? 0.9 : 0.85,
          codeSliceCasDigest: codeDigest,
          evidenceDigest: makeDigest(`direct-ev-${individualId}`),
          verdictReceiptCasDigest: null,
          outputArtifacts: [],
          metrics,
          ...(parentId !== undefined
            ? {
                lineageEdges: [{
                  campaignId,
                  childIndividualId: individualId,
                  parentIndividualId: parentId,
                  role: 'primary' as const,
                  sourceIslandId: 0,
                  createdGeneration: generation,
                }],
              }
            : {}),
        });
        return;
      }

      const receipt = makeSignedReceipt({
        lockHash,
        operationId: `op-${individualId}`,
        probeKind: options.mode === 'host_attested' ? 'physical' : 'synthetic_fixture',
        ...(options.mode === 'host_attested' ? { isolation: 'host_attested' as const } : {}),
        outputArtifacts: benchArtifacts,
        metrics,
      });
      const receiptCas = await store.writeCasBlob(receipt.rawBytes);
      await store.recordIndividual(lease, {
        individualId,
        campaignId,
        islandId: 0,
        generation,
        bucketId: null,
        teamConfigId: teamOf(0),
        modelId: generation === 0 ? 'model-a' : 'model-b',
        trackId: 'cute',
        mutationKind: generation === 0 ? 'baseline' : 'diff_tune',
        status: 'passed',
        failureReason: null,
        nicheKey: generation === 0 ? 'bound_pipeline=tensor_cube' : 'bound_pipeline=hbm',
        paretoRank: 1,
        crowdingDistance: generation === 0 ? Number.POSITIVE_INFINITY : 0.75,
        scalarFitness: generation === 0 ? 0.9 : 0.85,
        codeSliceCasDigest: codeDigest,
        evidenceDigest: makeDigest(`ev-${individualId}`),
        verdictReceiptCasDigest: receiptCas.digest,
        outputArtifacts: benchArtifacts.map(a => ({
          name: `.loopwright-verifier/check.hw-bench/${a.name}`,
          digest: a.digest,
          byteLength: a.byteLength,
          uri: `cas://sha256/${a.digest.hex}`,
          mediaType: a.mediaType ?? null,
        })),
        metrics,
        hardwareDiagnostics: diagnostics,
        hardwareProvenance: receipt.provenance,
        ...(parentId !== undefined
          ? {
              lineageEdges: [{
                campaignId,
                childIndividualId: individualId,
                parentIndividualId: parentId,
                role: 'primary' as const,
                sourceIslandId: 0,
                createdGeneration: generation,
              }],
            }
          : {}),
      });
    };

    await recordPassed('ind-win-1', 0, { latency_us_p50: 50, goodput_rps: 2000 }, code1.digest);
    await recordPassed('ind-win-2', 1, { latency_us_p50: 42.5, goodput_rps: 2400 }, code2.digest, 'ind-win-1');

    await store.recordIndividual(lease, {
      individualId: 'ind-fail-1',
      campaignId,
      islandId: 1,
      generation: 1,
      bucketId: null,
      teamConfigId: teamOf(1),
      modelId: 'model-a',
      trackId: 'cute',
      mutationKind: 'full_rewrite',
      status: 'failed',
      failureReason: 'COMPILE_ERROR',
      nicheKey: null,
      paretoRank: null,
      crowdingDistance: null,
      scalarFitness: null,
      codeSliceCasDigest: codeFail.digest,
      evidenceDigest: null,
      verdictReceiptCasDigest: null,
      outputArtifacts: [],
      metrics: {},
    });
    await store.recordIndividual(lease, {
      individualId: 'ind-pre-1',
      campaignId,
      islandId: 1,
      generation: 1,
      bucketId: null,
      teamConfigId: teamOf(1),
      modelId: 'model-b',
      trackId: 'cute',
      mutationKind: 'diff_tune',
      status: 'preempted',
      failureReason: 'BENCHMARK_PREEMPTED',
      nicheKey: null,
      paretoRank: null,
      crowdingDistance: null,
      scalarFitness: null,
      codeSliceCasDigest: codePreempt.digest,
      evidenceDigest: null,
      verdictReceiptCasDigest: null,
      outputArtifacts: [],
      metrics: {},
    });

    await store.recordModelBanditReward(lease, { campaignId, modelId: 'model-a', reward: 0.7, generation: 0 });
    await store.recordModelBanditReward(lease, { campaignId, modelId: 'model-b', reward: 0.9, generation: 1 });
    await store.updateCampaignProgress(lease, {
      campaignId,
      status: 'paused',
      currentGeneration: 1,
    });
    await store.releaseLease(lease);
    return { campaignId };
  } finally {
    await store.close();
  }
}

test('evolve-snapshot: CLI argument grammar and help output cover snapshot export, check --bundle, and import', () => {
  const checkBundle = parseArguments([
    'evolve', 'check', '--bundle', '/snap', '--receipt-secret-env', 'MY_SECRET_1', '--allow-synthetic-probe', '--allow-host-attested', '--json',
  ]);
  assert.equal(checkBundle.evolveAction, 'check');
  assert.equal(checkBundle.values.get('bundle'), '/snap');
  assert.equal(checkBundle.values.get('receipt-secret-env'), 'MY_SECRET_1');
  assert.equal(checkBundle.flags.has('allow-synthetic-probe'), true);
  assert.equal(checkBundle.flags.has('allow-host-attested'), true);

  const exportSnap = parseArguments([
    'evolve', 'export', '--campaign', '/state', '--snapshot', '--out', '/snap', '--receipt-secret-env', 'MY_SECRET', '--allow-host-attested', '--overwrite', '--json',
  ]);
  assert.equal(exportSnap.evolveAction, 'export');
  assert.equal(exportSnap.flags.has('snapshot'), true);
  assert.equal(exportSnap.flags.has('allow-host-attested'), true);

  const importSnap = parseArguments([
    'evolve', 'import', '--bundle', '/snap', '--state', '/fresh', '--receipt-secret-env', 'MY_SECRET', '--allow-synthetic-probe', '--allow-host-attested', '--json',
  ]);
  assert.equal(importSnap.evolveAction, 'import');
  assert.equal(importSnap.values.get('bundle'), '/snap');
  assert.equal(importSnap.values.get('state'), '/fresh');

  for (const bad of [
    ['evolve', 'check', '--campaign', 'c.yaml', '--bundle', '/snap'],
    ['evolve', 'check', '--bundle', '/snap', '--repo', '/repo'],
    ['evolve', 'check', '--campaign', 'c.yaml', '--receipt-secret-env', 'MY_SECRET'],
    ['evolve', 'check', '--campaign', 'c.yaml', '--allow-synthetic-probe'],
    ['evolve', 'check', '--campaign', 'c.yaml', '--allow-host-attested'],
    ['evolve', 'export', '--campaign', '/state', '--snapshot', '--out', '/snap', '--format', 'dir'],
    ['evolve', 'export', '--campaign', '/state', '--snapshot', '--out', '/snap', '--receipt-secret-env', '123INVALID'],
    ['evolve', 'check', '--bundle', '/snap', '--receipt-secret-env', 'BAD-NAME'],
    ['evolve', 'import', '--bundle', '/snap'],
    ['evolve', 'import', '--state', '/fresh'],
    ['evolve', 'import', '--bundle', '/snap', '--state', '/fresh', '--receipt-secret-env', 'bad name'],
  ]) {
    assert.throws(() => parseArguments(bad), UsageError, `expected UsageError for ${JSON.stringify(bad)}`);
  }

  for (const helpArgv of [['--help'], ['evolve', '--help'], ['evolve', 'import', '--help']]) {
    const res = spawnSync(process.execPath, [MAIN, ...helpArgv], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /evolve check --bundle DIR/);
    assert.match(res.stdout, /evolve export --campaign DIR --snapshot --out DIR/);
    assert.match(res.stdout, /evolve import --bundle DIR --state DIR/);
    assert.match(res.stdout, /--receipt-secret-env NAME/);
    assert.match(res.stdout, /--allow-host-attested/);
  }
});

test('evolve-snapshot: signed synthetic_fixture export -> check -> import round-trip, refusals, tamper detection, and secret hygiene', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lw-evo-snap-signed-'));
  try {
    const srcState = join(root, 'src-state');
    const snapDir = join(root, 'snapshot');
    const importedState = join(root, 'imported-state');
    await seedCampaignStore(srcState, { mode: 'signed_synthetic' });

    const secretEnv = {
      TEST_RECEIPT_SECRET,
      LOOPWRIGHT_GATE_SIGNING_SECRET: TEST_RECEIPT_SECRET,
      BENCH_SIGNING_SECRET: undefined,
    };

    // Export refuses without --allow-synthetic-probe
    const noSynthExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(noSynthExport.status, 3, noSynthExport.stdout + noSynthExport.stderr);
    assert.equal(JSON.parse(noSynthExport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');
    assert.equal(noSynthExport.stdout.includes(TEST_RECEIPT_SECRET), false);
    assert.equal(noSynthExport.stderr.includes(TEST_RECEIPT_SECRET), false);

    // Export refuses without --receipt-secret-env even when LOOPWRIGHT_GATE_SIGNING_SECRET is present
    const noSecretFlagExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--allow-synthetic-probe', '--json',
    ], secretEnv);
    assert.equal(noSecretFlagExport.status, 3, noSecretFlagExport.stdout + noSecretFlagExport.stderr);
    assert.equal(JSON.parse(noSecretFlagExport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    // Export refuses unset explicit --receipt-secret-env
    const unsetSecretExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--allow-synthetic-probe', '--receipt-secret-env', 'UNSET_RECEIPT_VAR', '--json',
    ], { ...secretEnv, UNSET_RECEIPT_VAR: undefined });
    assert.equal(unsetSecretExport.status, 3, unsetSecretExport.stdout + unsetSecretExport.stderr);
    assert.equal(JSON.parse(unsetSecretExport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    // Export refuses wrong secret
    const wrongSecretExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--allow-synthetic-probe', '--receipt-secret-env', 'WRONG_SECRET_VAR', '--json',
    ], { ...secretEnv, WRONG_SECRET_VAR: WRONG_RECEIPT_SECRET });
    assert.equal(wrongSecretExport.status, 3, wrongSecretExport.stdout + wrongSecretExport.stderr);
    assert.equal(JSON.parse(wrongSecretExport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');
    assert.equal(wrongSecretExport.stdout.includes(WRONG_RECEIPT_SECRET), false);

    // Export succeeds with explicit --receipt-secret-env and --allow-synthetic-probe
    const okExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(okExport.status, 0, okExport.stdout + okExport.stderr);
    assert.equal(okExport.stdout.includes(TEST_RECEIPT_SECRET), false);
    assert.equal(okExport.stderr.includes(TEST_RECEIPT_SECRET), false);
    const exportEnv = JSON.parse(okExport.stdout.trim()) as {
      kind: string;
      data: { manifestDigest: Digest; individualCount: number; receiptCount: number; blobCount: number };
    };
    assert.equal(exportEnv.kind, 'result');
    assert.equal(exportEnv.data.individualCount, 4);
    assert.equal(exportEnv.data.receiptCount, 2);
    assert.ok(exportEnv.data.blobCount >= 5);

    // Secret hygiene: secret must not appear anywhere in exported snapshot files
    for (const filePath of await collectFilesRecursive(snapDir)) {
      const bytes = await readFile(filePath);
      assert.equal(bytes.includes(TEST_RECEIPT_SECRET), false, `secret leaked into ${filePath}`);
    }

    // Check refuses without --allow-synthetic-probe, without --receipt-secret-env, with unset var, or wrong secret
    const noSynthCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(noSynthCheck.status, 3);
    assert.equal(JSON.parse(noSynthCheck.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const noSecretCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--allow-synthetic-probe', '--json',
    ], secretEnv);
    assert.equal(noSecretCheck.status, 3);
    assert.equal(JSON.parse(noSecretCheck.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const unsetSecretCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--allow-synthetic-probe', '--receipt-secret-env', 'UNSET_RECEIPT_VAR', '--json',
    ], { ...secretEnv, UNSET_RECEIPT_VAR: undefined });
    assert.equal(unsetSecretCheck.status, 3);
    assert.equal(JSON.parse(unsetSecretCheck.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const wrongSecretCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--allow-synthetic-probe', '--receipt-secret-env', 'WRONG_SECRET_VAR', '--json',
    ], { ...secretEnv, WRONG_SECRET_VAR: WRONG_RECEIPT_SECRET });
    assert.equal(wrongSecretCheck.status, 3);
    assert.equal(JSON.parse(wrongSecretCheck.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    // Check succeeds
    const okCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);
    assert.equal(okCheck.stdout.includes(TEST_RECEIPT_SECRET), false);
    const checkEnv = JSON.parse(okCheck.stdout.trim()) as {
      kind: string;
      data: { valid: boolean; campaignId: string; manifestDigest: Digest; individualCount: number; receiptCount: number };
    };
    assert.equal(checkEnv.kind, 'plan');
    assert.equal(checkEnv.data.valid, true);
    assert.equal(checkEnv.data.campaignId, 'camp-snap-cli');
    assert.equal(checkEnv.data.manifestDigest.hex, exportEnv.data.manifestDigest.hex);
    assert.equal(checkEnv.data.individualCount, 4);
    assert.equal(checkEnv.data.receiptCount, 2);

    // Import refuses without --allow-synthetic-probe or without --receipt-secret-env
    const noSynthImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState, '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(noSynthImport.status, 3);
    assert.equal(JSON.parse(noSynthImport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const noSecretImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState, '--allow-synthetic-probe', '--json',
    ], secretEnv);
    assert.equal(noSecretImport.status, 3);
    assert.equal(JSON.parse(noSecretImport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    // Import into fresh state dir succeeds
    const okImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState,
      '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(okImport.status, 0, okImport.stdout + okImport.stderr);
    assert.equal(okImport.stdout.includes(TEST_RECEIPT_SECRET), false);
    const importEnv = JSON.parse(okImport.stdout.trim()) as {
      kind: string;
      data: { campaignId: string; snapshotDigest: Digest; individualCount: number; receiptCount: number };
    };
    assert.equal(importEnv.kind, 'result');
    assert.equal(importEnv.data.campaignId, 'camp-snap-cli');
    assert.equal(importEnv.data.snapshotDigest.hex, exportEnv.data.manifestDigest.hex);
    assert.equal(importEnv.data.individualCount, 4);
    assert.equal(importEnv.data.receiptCount, 2);

    // Re-importing into non-empty --state fails closed with EVOLUTION_CONFLICT (exit 7)
    const nonEmptyImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState,
      '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(nonEmptyImport.status, 7, nonEmptyImport.stdout + nonEmptyImport.stderr);
    assert.equal(JSON.parse(nonEmptyImport.stdout.trim()).data.code, 'EVOLUTION_CONFLICT');

    // Tampered individuals.jsonl metric fails both check and import
    const tamperedIndDir = join(root, 'snap-tampered-ind');
    await cp(snapDir, tamperedIndDir, { recursive: true });
    const indPath = join(tamperedIndDir, 'individuals.jsonl');
    const rawInd = await readFile(indPath, 'utf8');
    await writeFile(indPath, rawInd.replace('42.5', '12.5'));

    const tamperedIndCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', tamperedIndDir, '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(tamperedIndCheck.status, 4);
    assert.equal(JSON.parse(tamperedIndCheck.stdout.trim()).data.code, 'ARTIFACT_INVALID');

    const tamperedIndImport = await runCliInProcess([
      'evolve', 'import', '--bundle', tamperedIndDir, '--state', join(root, 'tampered-ind-state'),
      '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(tamperedIndImport.status, 4);
    assert.equal(JSON.parse(tamperedIndImport.stdout.trim()).data.code, 'ARTIFACT_INVALID');

    // Tampered manifest.json fails check
    const tamperedManifestDir = join(root, 'snap-tampered-manifest');
    await cp(snapDir, tamperedManifestDir, { recursive: true });
    await writeFile(join(tamperedManifestDir, 'manifest.json'), '{"kind":"CampaignSnapshot","version":99}\n');
    const tamperedManifestCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', tamperedManifestDir, '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(tamperedManifestCheck.status, 4);
    assert.equal(JSON.parse(tamperedManifestCheck.stdout.trim()).data.code, 'ARTIFACT_INVALID');

    // Tampered receipt bytes fail check (ARTIFACT_INVALID on digest mismatch)
    const tamperedReceiptDir = join(root, 'snap-tampered-receipt');
    await cp(snapDir, tamperedReceiptDir, { recursive: true });
    const recPath = join(tamperedReceiptDir, 'receipts', 'ind-win-1.verdict.json');
    const recRaw = await readFile(recPath, 'utf8');
    await writeFile(recPath, recRaw.replace('"goodput_rps": 2000', '"goodput_rps": 9999'));
    const tamperedReceiptCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', tamperedReceiptDir, '--allow-synthetic-probe', '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], secretEnv);
    assert.equal(tamperedReceiptCheck.status, 4);
    assert.equal(JSON.parse(tamperedReceiptCheck.stdout.trim()).data.code, 'ARTIFACT_INVALID');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('evolve-snapshot: direct-mode (receipt: null) snapshot exports, checks, and imports without --receipt-secret-env', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lw-evo-snap-direct-'));
  try {
    const srcState = join(root, 'src-state');
    const snapDir = join(root, 'snapshot');
    const importedState = join(root, 'imported-state');
    await seedCampaignStore(srcState, { mode: 'direct_null_receipt' });

    const cleanEnv = {
      LOOPWRIGHT_GATE_SIGNING_SECRET: undefined,
      BENCH_SIGNING_SECRET: undefined,
    };

    const exported = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir, '--json',
    ], cleanEnv);
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    const expData = JSON.parse(exported.stdout.trim()).data as {
      individualCount: number;
      receiptCount: number;
      manifestDigest: Digest;
    };
    assert.equal(expData.individualCount, 4);
    assert.equal(expData.receiptCount, 0);

    const checked = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--json',
    ], cleanEnv);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    const chkData = JSON.parse(checked.stdout.trim()).data as {
      valid: boolean;
      individualCount: number;
      receiptCount: number;
    };
    assert.equal(chkData.valid, true);
    assert.equal(chkData.individualCount, 4);
    assert.equal(chkData.receiptCount, 0);

    // Explicit --receipt-secret-env pointing to an unset var still fails closed even on zero-receipt snapshots
    const explicitMissing = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--receipt-secret-env', 'EXPLICIT_MISSING_SECRET', '--json',
    ], { ...cleanEnv, EXPLICIT_MISSING_SECRET: undefined });
    assert.equal(explicitMissing.status, 3);
    assert.equal(JSON.parse(explicitMissing.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const imported = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState, '--json',
    ], cleanEnv);
    assert.equal(imported.status, 0, imported.stdout + imported.stderr);
    const impData = JSON.parse(imported.stdout.trim()).data as {
      individualCount: number;
      receiptCount: number;
      snapshotDigest: Digest;
    };
    assert.equal(impData.individualCount, 4);
    assert.equal(impData.receiptCount, 0);
    assert.equal(impData.snapshotDigest.hex, expData.manifestDigest.hex);

    const inspected = await runCliInProcess(['evolve', 'inspect', '--campaign', importedState, '--json'], cleanEnv);
    assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr);
    const insData = JSON.parse(inspected.stdout.trim()).data as {
      individuals: readonly { individualId: string; status: string; verdictReceiptCasDigest: Digest | null }[];
    };
    assert.equal(insData.individuals.length, 4);
    assert.equal(insData.individuals.every(i => i.verdictReceiptCasDigest === null), true);
    assert.equal(insData.individuals.filter(i => i.status === 'passed').length, 2);
    assert.equal(insData.individuals.filter(i => i.status === 'failed').length, 1);
    assert.equal(insData.individuals.filter(i => i.status === 'preempted').length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('evolve-snapshot: host_attested receipts are refused without --allow-host-attested and accepted with it', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lw-evo-snap-host-'));
  try {
    const srcState = join(root, 'src-state');
    const bundleDir = join(root, 'bundle-dir');
    const snapDir = join(root, 'snapshot');
    const importedState = join(root, 'imported-state');
    await seedCampaignStore(srcState, { mode: 'host_attested' });

    const env = { TEST_RECEIPT_SECRET };

    // Non-snapshot evolve export refuses without --allow-host-attested and accepts with it
    const refusedBundle = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--out', bundleDir, '--format', 'dir',
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], env);
    assert.equal(refusedBundle.status, 3, refusedBundle.stdout + refusedBundle.stderr);
    assert.equal(JSON.parse(refusedBundle.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const okBundle = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--out', bundleDir, '--format', 'dir',
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--allow-host-attested', '--json',
    ], env);
    assert.equal(okBundle.status, 0, okBundle.stdout + okBundle.stderr);

    // Snapshot export refuses without --allow-host-attested and accepts with it
    const refusedSnapExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], env);
    assert.equal(refusedSnapExport.status, 3);
    assert.equal(JSON.parse(refusedSnapExport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const okSnapExport = await runCliInProcess([
      'evolve', 'export', '--campaign', srcState, '--snapshot', '--out', snapDir,
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--allow-host-attested', '--json',
    ], env);
    assert.equal(okSnapExport.status, 0, okSnapExport.stdout + okSnapExport.stderr);

    // Snapshot check refuses without --allow-host-attested and accepts with it
    const refusedCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], env);
    assert.equal(refusedCheck.status, 3);
    assert.equal(JSON.parse(refusedCheck.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const okCheck = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir, '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--allow-host-attested', '--json',
    ], env);
    assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);

    // Snapshot import refuses without --allow-host-attested and accepts with it
    const refusedImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState, '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--json',
    ], env);
    assert.equal(refusedImport.status, 3);
    assert.equal(JSON.parse(refusedImport.stdout.trim()).data.code, 'EXPORT_UNVERIFIED_FORBIDDEN');

    const okImport = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir, '--state', importedState,
      '--receipt-secret-env', 'TEST_RECEIPT_SECRET', '--allow-host-attested', '--json',
    ], env);
    assert.equal(okImport.status, 0, okImport.stdout + okImport.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('evolve-snapshot: real evolve resume continues on a host with a lower monotonic clock without EVOLUTION_CLOCK_DRIFT', { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lw-evo-snap-resume-'));
  const relayCasDir = join(root, 'relay-cas');
  const workerWorkDir = join(root, 'worker-work');
  const workloadsDir = join(root, 'workloads');
  await mkdir(workerWorkDir, { recursive: true, mode: 0o700 });
  await mkdir(join(workloadsDir, 'decode-h100-holdout'), { recursive: true, mode: 0o700 });

  const evalScript = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const stageADir = process.env.LOOPWRIGHT_STAGE_A_OUT;',
    'const files = fs.readdirSync(stageADir);',
    'const lat = files.some(f => f.includes("gen2")) ? 32.0 : 48.0;',
    'const rps = files.some(f => f.includes("gen2")) ? 2900 : 2100;',
    'const payload = {',
    '  status: "approved",',
    '  metrics: { latency_us_p50: lat, goodput_rps: rps, max_ulp: 1 },',
    '  bucketMetrics: [{ bucketId: "decode-h100-holdout", dimensions: { bs: 1 }, metrics: { latency_us_p50: lat, goodput_rps: rps, max_ulp: 1 } }],',
    '  hardwareDiagnostics: { boundPipeline: "tensor_cube", occupancyPct: 80, rooflineHeadroom: 1.15 }',
    '};',
    'process.stdout.write("LOOPWRIGHT_STAGE_B_RESULT:" + JSON.stringify(payload) + "\\n");',
    '',
  ].join('\n');
  const evalPath = join(workloadsDir, 'decode-h100-holdout', 'evaluate.sh');
  await writeFile(evalPath, evalScript, { mode: 0o755 });
  await chmod(evalPath, 0o755);

  const cubinHex = KERNEL_CUBIN_BYTES.toString('hex');
  const buildScript = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const src = fs.readFileSync(path.join(process.cwd(), "src/kernels/flash_decode.cu"), "utf8");',
    'const tag = src.includes("GEN2_VARIANT") ? "gen2" : "gen1";',
    `fs.writeFileSync(path.join(process.env.LOOPWRIGHT_STAGE_A_OUT, "flash_decode_" + tag + ".cubin"), Buffer.from(${JSON.stringify(cubinHex)}, "hex"));`,
    '',
  ].join('\n');

  const relay = await startRelayServer({
    port: 0,
    casDir: relayCasDir,
    controllerSigningSecret: TEST_RECEIPT_SECRET,
    workerTokens: [WORKER_BEARER_TOKEN],
    leaseTtlMs: 30_000,
    sweepIntervalMs: 150,
  });

  const workerAbort = new AbortController();
  let workerFatalError: unknown = null;
  const workerPromise = runHardwareWorker({
    config: {
      workerId: 'snap-resume-worker',
      relayUrl: relay.url,
      workerToken: WORKER_BEARER_TOKEN,
      workDir: workerWorkDir,
      heldOutWorkloadsDir: workloadsDir,
      sandboxBackend: 'native_os',
      capabilities: {
        accelerator: 'sm_90a',
        isolationModes: ['whole_device'],
        deviceCount: 1,
        driverVersion: '550.90.07',
        workloadIds: ['decode-h100-holdout'],
      },
      pollWaitMs: 40,
      heartbeatIntervalMs: 50,
      requestTimeoutMs: 15_000,
      stageATimeoutMs: 45_000,
      stageBTimeoutMs: 45_000,
      toolchainPaths: [join(process.execPath, '..')],
      probeMode: 'synthetic_fixture',
    } satisfies WorkerConfig,
    once: false,
    signal: workerAbort.signal,
    registerProcessSignalHandlers: false,
  }).catch((err: unknown) => {
    if (!workerAbort.signal.aborted) workerFatalError = err;
  });

  const hostAAbort = new AbortController();
  let pauseOnSecondVariant = true;
  let sseTurn = 0;
  const sseServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        readonly messages?: readonly { readonly role?: string }[];
      };
      const isSecondMessage = parsedBody.messages?.some(m => m.role === 'tool') ?? false;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!isSecondMessage) {
        sseTurn += 1;
        if (pauseOnSecondVariant && sseTurn === 2) {
          pauseOnSecondVariant = false;
          setTimeout(() => hostAAbort.abort(), 20);
        }
        const marker = sseTurn === 1 ? 'GEN1_VARIANT' : `GEN2_VARIANT_${sseTurn}`;
        const nextKernel = BASELINE_KERNEL_SOURCE.replace('return 0; // baseline', `return ${sseTurn}; // ${marker}`);
        const toolChunk = {
          id: `chatcmpl-snap-tool-${sseTurn}`,
          object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: `call_snap_write_${sseTurn}`,
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({ path: 'src/kernels/flash_decode.cu', content: nextKernel }),
                },
              }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        };
        res.end(`data: ${JSON.stringify(toolChunk)}\n\ndata: [DONE]\n\n`);
        return;
      }

      const doneChunk = {
        id: `chatcmpl-snap-done-${sseTurn}`,
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content: '{"version":1,"status":"completed","checks":[],"reason":"updated flash_decode.cu"}',
          },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      };
      res.end(`data: ${JSON.stringify(doneChunk)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>(resolveListen => sseServer.listen(0, '127.0.0.1', () => resolveListen()));
  const ssePort = (sseServer.address() as { port: number }).port;

  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (overrides: Readonly<Record<string, string | undefined>>): void => {
    for (const [k, v] of Object.entries(overrides)) {
      if (!Object.hasOwn(savedEnv, k)) savedEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    const modelsJsonPath = join(root, 'models.json');
    await writeFile(
      modelsJsonPath,
      JSON.stringify({
        providers: {
          'local-oai': {
            baseUrl: `http://127.0.0.1:${ssePort}/v1`,
            api: 'openai-completions',
            apiKey: 'LOCAL_OAI_KEY',
            models: [{ id: 'mock-model', contextWindow: 128_000, maxTokens: 4_096 }],
          },
        },
      }),
      { mode: 0o600 },
    );

    const repoDir = join(root, 'repo');
    await initGitRepo(repoDir, {
      '.loopwright/taskpack.yaml': {
        content: [
          'apiVersion: loopwright.dev/v1alpha1',
          'kind: Taskpack',
          'metadata:',
          '  name: snap-resume-tp',
          'spec:',
          '  goal:',
          '    candidate: Evolve flash decode kernel inside EVOLVE-BLOCK markers.',
          '    noChange: No kernel change needed.',
          '  target:',
          '    matrix:',
          '      - id: cuda-sm90',
          '        platform: linux/amd64',
          '        variant: cuda12',
          '        hardware:',
          '          accelerator: sm_90a',
          '          isolationMode: whole_device',
          '          deviceCount: 1',
          '          driverConstraint: ">=550.0"',
          '  scope:',
          '    writable: [src/kernels/**]',
          '    protected: [scripts/**]',
          '  models:',
          '    - provider: local-oai',
          '      id: mock-model',
          '      apiKeyEnv: LOCAL_OAI_KEY',
          '  roles:',
          '    - id: mutator',
          '      provider: local-oai',
          '      model: mock-model',
          '      purpose: task',
          '      tools: [read, write, edit]',
          '      prompt: Mutate src/kernels/flash_decode.cu inside EVOLVE-BLOCK markers.',
          '  verification:',
          '    localChecks:',
          '      - id: evolve-guard',
          '        implementation: evolve-block-guard.v1',
          '        parameters:',
          '          files: [src/kernels/flash_decode.cu]',
          '    externalGates:',
          '      - id: gpu-bench',
          '        implementation: benchmark-gate.v1',
          '        endpointId: hw-relay',
          '        gateId: flash-decode-bench',
          '        required: true',
          '        targetCellId: cuda-sm90',
          '        heldOutWorkloadId: decode-h100-holdout',
          '        allowSyntheticHardwareProbe: true',
          '        metricThresholds:',
          '          - kind: bounds',
          '            metric: max_ulp',
          '            max: 2',
          '            bucketScope: all_buckets',
          '  publication:',
          '    mode: disabled',
        ].join('\n'),
      },
      '.loopwright/campaign.yaml': {
        content: [
          'apiVersion: loopwright.dev/v1alpha1',
          'kind: EvolutionCampaign',
          'metadata:',
          '  name: snap-resume-camp',
          'spec:',
          '  taskpack: .loopwright/taskpack.yaml',
          '  targetCellId: cuda-sm90',
          '  stages:',
          '    mode: single-target',
          '    heldOutWorkloadId: decode-h100-holdout',
          '  population:',
          '    islands: 1',
          '    migrationIntervalGenerations: 4',
          '    maxMigrationElites: 1',
          '    nicheAxes:',
          '      - id: bound_pipeline',
          '        kind: enum',
          '        values: [hbm, tensor_cube]',
          '  sampling:',
          '    noveltyDecayLambda: 1.0',
          '    mutationWeights:',
          '      diff_tune: 0.5',
          '      full_rewrite: 0.5',
          '      crossover: 0.0',
          '    modelBandit: ucb1',
          '    maxCrossoversPerPrompt: 1',
          '  objectives:',
          '    - metric: latency_us_p50',
          '      direction: minimize',
          '    - metric: goodput_rps',
          '      direction: maximize',
          '  budgets:',
          '    maxGenerations: 2',
          '    maxEvaluations: 2',
          '    maxConcurrentEvaluations: 1',
          '    scratchpadIntervalGenerations: 5',
        ].join('\n'),
      },
      'src/kernels/flash_decode.cu': { content: BASELINE_KERNEL_SOURCE },
      'scripts/build.sh': { content: buildScript, executable: true },
    });

    const hostAState = join(root, 'host-a-state');
    const snapDir1 = join(root, 'snapshot-1');
    const hostBState = join(root, 'host-b-state');
    const snapDir2 = join(root, 'snapshot-2');

    const cliEnv = {
      PATH: '/usr/bin:/bin',
      LOOPWRIGHT_MODELS_JSON: modelsJsonPath,
      LOOPWRIGHT_ALLOW_MANIFEST_CUSTOM_BASE_URL: 'true',
      LOOPWRIGHT_BENCHMARK_GATE_URL: `${relay.url}/v1/benchmark/jobs`,
      LOOPWRIGHT_GATE_SIGNING_SECRET: TEST_RECEIPT_SECRET,
      SNAP_RECEIPT_SECRET: TEST_RECEIPT_SECRET,
      LOCAL_OAI_KEY,
    };
    setEnv(cliEnv);

    // 1. Run generation 1 on Host A with a monotonic clock strictly higher than this host's current clock
    const hostBMonoBaseline = DEFAULT_CAMPAIGN_CLOCK.nowMonotonicMs();
    const highMonoStart = hostBMonoBaseline + 10_000_000_000;
    const hostAClock = makeSteppingClock(highMonoStart, Date.now() - 60_000);
    const coreScrubber = new SecretScrubber();
    const taskpackScrubber = new TaskpackSecretScrubber();
    coreScrubber.register(TEST_RECEIPT_SECRET);
    coreScrubber.register(LOCAL_OAI_KEY);
    taskpackScrubber.register(TEST_RECEIPT_SECRET);
    taskpackScrubber.register(LOCAL_OAI_KEY);

    const hostARun = await runEvolutionCampaign({
      campaignRoot: hostAState,
      manifestPath: join(repoDir, '.loopwright', 'campaign.yaml'),
      repositoryRoot: repoDir,
      clock: hostAClock,
      evaluator: createCliEvolutionEvaluator({ repositoryRoot: repoDir, coreScrubber, taskpackScrubber }),
      signal: hostAAbort.signal,
      autoExport: false,
      allowSyntheticProbe: true,
      receiptSigningSecret: TEST_RECEIPT_SECRET,
      scrubber: coreScrubber,
    });
    assert.equal(hostARun.campaign.status, 'paused');
    assert.equal(hostARun.campaign.evaluationsUsed, 1);

    const hostAExport = await writeCampaignSnapshot({
      store: hostARun.store,
      campaignId: hostARun.campaign.campaignId,
      outDir: snapDir1,
      allowSyntheticProbe: true,
      receiptSigningSecret: TEST_RECEIPT_SECRET,
      scrubber: coreScrubber,
    });
    await hostARun.store.close();

    // Verify Host A's persisted monotonic clock is strictly higher than Host B's current monotonic clock
    const readMetaMono = (dir: string): number => {
      const db = new DatabaseSync(join(dir, CAMPAIGN_SQLITE_FILENAME), { readOnly: true });
      try {
        const row = db.prepare('SELECT last_monotonic_ms FROM campaign_meta WHERE singleton = 1;').get() as {
          readonly last_monotonic_ms: number;
        };
        return Number(row.last_monotonic_ms);
      } finally {
        db.close();
      }
    };
    const hostAMono = readMetaMono(hostAState);
    assert.ok(hostAMono > DEFAULT_CAMPAIGN_CLOCK.nowMonotonicMs(), 'Host A monotonic clock must exceed Host B clock');

    // Opening Host A's raw SQLite directly on Host B fails closed with EVOLUTION_CLOCK_DRIFT (exit 7)
    const directOpenOnHostB = await runCliInProcess(['evolve', 'status', '--campaign', hostAState, '--json'], cliEnv);
    assert.equal(directOpenOnHostB.status, 7, directOpenOnHostB.stdout + directOpenOnHostB.stderr);
    assert.equal(JSON.parse(directOpenOnHostB.stdout.trim()).data.code, 'EVOLUTION_CLOCK_DRIFT');

    // 2. Host B verifies and imports the snapshot via real CLI (creating fresh authority with Host B's lower monotonic clock)
    const checkRes = await runCliInProcess([
      'evolve', 'check', '--bundle', snapDir1, '--allow-synthetic-probe', '--receipt-secret-env', 'SNAP_RECEIPT_SECRET', '--json',
    ], cliEnv);
    assert.equal(checkRes.status, 0, checkRes.stdout + checkRes.stderr);

    const importRes = await runCliInProcess([
      'evolve', 'import', '--bundle', snapDir1, '--state', hostBState,
      '--allow-synthetic-probe', '--receipt-secret-env', 'SNAP_RECEIPT_SECRET', '--json',
    ], cliEnv);
    assert.equal(importRes.status, 0, importRes.stdout + importRes.stderr);
    const hostBMonoAfterImport = readMetaMono(hostBState);
    assert.ok(hostBMonoAfterImport < hostAMono, 'imported store must use Host B lower monotonic clock basis');

    // 3. Real CLI `evolve resume` continues the imported campaign cleanly on Host B (zero EVOLUTION_CLOCK_DRIFT!)
    const resumeRes = await runCliInProcess([
      'evolve', 'resume', '--campaign', hostBState, '--repo', repoDir, '--allow-synthetic-probe', '--json',
    ], cliEnv);
    assert.equal(resumeRes.status, 0, resumeRes.stdout + resumeRes.stderr);
    assert.equal(resumeRes.stdout.includes(TEST_RECEIPT_SECRET), false);
    assert.equal(resumeRes.stdout.includes(LOCAL_OAI_KEY), false);

    const resumedEnv = JSON.parse(resumeRes.stdout.trim()) as {
      kind: string;
      data: {
        campaign: { campaignId: string; status: string; currentGeneration: number; evaluationsUsed: number };
        paretoFrontier: readonly { individualId: string }[];
      };
    };
    assert.equal(resumedEnv.kind, 'result');
    assert.equal(resumedEnv.data.campaign.status, 'completed');
    assert.equal(resumedEnv.data.campaign.evaluationsUsed, 2);
    assert.ok(resumedEnv.data.campaign.currentGeneration >= 2);
    assert.ok(resumedEnv.data.paretoFrontier.length >= 1);

    // Inspect Host B state: Pareto archive, lineage, islands, bandit state, and snapshot_provenance remain intact
    const inspectRes = await runCliInProcess(['evolve', 'inspect', '--campaign', hostBState, '--json'], cliEnv);
    assert.equal(inspectRes.status, 0, inspectRes.stdout + inspectRes.stderr);
    const inspectData = JSON.parse(inspectRes.stdout.trim()).data as {
      islands: readonly { islandId: number; currentGeneration: number }[];
      individuals: readonly { individualId: string; status: string; generation: number }[];
      lineageEdges: readonly { childIndividualId: string; parentIndividualId: string }[];
      modelBanditArms: readonly { modelId: string; pullCount: number }[];
    };
    assert.equal(inspectData.islands.length, 1);
    assert.equal(inspectData.individuals.filter(i => i.status === 'passed').length, 2);
    assert.ok(inspectData.lineageEdges.length >= 1, 'resumed generation must record lineage from imported parent');
    assert.ok(inspectData.modelBanditArms.some(arm => arm.pullCount >= 2), 'bandit arm pull counts must continue');

    const hostBStore = await EvolutionCampaignStore.open({ campaignRoot: hostBState, createIfMissing: false });
    try {
      const prov = await hostBStore.getSnapshotProvenance(resumedEnv.data.campaign.campaignId);
      assert.ok(prov !== null, 'snapshot_provenance row must persist across resume');
      assert.equal(prov.snapshotDigest.hex, hostAExport.manifestDigest.hex);
    } finally {
      await hostBStore.close();
    }

    // 4. Re-exporting a snapshot from Host B via CLI chains parentDigest from snapshot_provenance
    const export2Res = await runCliInProcess([
      'evolve', 'export', '--campaign', hostBState, '--snapshot', '--out', snapDir2,
      '--allow-synthetic-probe', '--receipt-secret-env', 'SNAP_RECEIPT_SECRET', '--json',
    ], cliEnv);
    assert.equal(export2Res.status, 0, export2Res.stdout + export2Res.stderr);
    const export2Data = JSON.parse(export2Res.stdout.trim()).data as {
      parentDigest?: Digest;
      receiptCount: number;
    };
    assert.equal(export2Data.parentDigest?.hex, hostAExport.manifestDigest.hex);
    assert.equal(export2Data.receiptCount, 2);
  } finally {
    workerAbort.abort();
    await workerPromise;
    await relay.close();
    await new Promise<void>(resolveClose => sseServer.close(() => resolveClose()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(workerFatalError, null);
});
