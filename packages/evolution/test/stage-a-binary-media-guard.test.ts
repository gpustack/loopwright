import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { ArtifactRef, Digest } from '@loopwright/core';
import {
  collectChildBenchmarkArtifacts,
  EvolutionError,
  HostExecutionEvaluator,
  parseEvolutionCampaignDocument,
  runEvolutionCampaign,
  verifyCampaignSnapshot,
  writeCampaignSnapshot,
  type CandidateEvaluationProposal,
  type CandidateEvaluationResult,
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

function sha256Digest(bytes: Uint8Array | string): Digest {
  return Object.freeze({
    algorithm: 'sha256' as const,
    hex: createHash('sha256').update(bytes).digest('hex'),
  });
}

function buildMinimalElfPayload(label = 'kernel_entry'): Buffer {
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  Buffer.from(label, 'utf8').copy(buf, 16);
  return buf;
}

async function initGitRepo(root: string, files: Record<string, string>): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    await mkdir(dirname(abs), { recursive: true, mode: 0o700 });
    await writeFile(abs, content, { encoding: 'utf8', mode: 0o644 });
    await chmod(abs, 0o644);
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

const HOST_TASKPACK_YAML = [
  'apiVersion: loopwright.dev/v1alpha1',
  'kind: Taskpack',
  'metadata:',
  '  name: binary-guard-pack',
  'spec:',
  '  goal:',
  '    candidate: Test host-execution stageABlobs guard and digest-only outputArtifacts.',
  '    noChange: No change.',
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
  '      prompt: Optimize kernels.',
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

async function writeBenchProofFixture(
  artifactsDir: string,
  outputArtifacts: readonly {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly mediaType?: string | null;
    readonly writeCasBlob?: boolean;
  }[],
): Promise<void> {
  await mkdir(join(artifactsDir, 'blobs', 'sha256'), { recursive: true, mode: 0o700 });
  const refs: ArtifactRef[] = [];
  for (const item of outputArtifacts) {
    const digest = sha256Digest(item.bytes);
    if (item.writeCasBlob !== false) {
      await writeFile(join(artifactsDir, 'blobs', 'sha256', digest.hex), item.bytes, { mode: 0o400 });
    }
    refs.push({
      name: item.name,
      digest,
      byteLength: item.bytes.byteLength,
      ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
    });
  }
  await writeFile(
    join(artifactsDir, 'bench-out.json'),
    JSON.stringify({
      verdict: {
        metrics: { latency_us_p50: 12.5 },
        outputArtifacts: refs,
      },
    }),
    'utf8',
  );
  await writeFile(
    join(artifactsDir, 'benchmark-producer-01.proof.json'),
    JSON.stringify({ output: { name: 'bench-out.json' } }),
    'utf8',
  );
}

test('collectChildBenchmarkArtifacts rejects forbidden binary media types (including normalized variants) BEFORE reading CAS blobs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-stage-a-media-guard-')));
  try {
    const cases: readonly { readonly name: string; readonly mediaType: string }[] = [
      { name: 'kernel.cubin', mediaType: 'application/x-cubin' },
      { name: 'kernel.hsaco', mediaType: 'application/x-hsaco' },
      { name: 'plugin.so', mediaType: 'application/x-sharedlib' },
      { name: 'blob.bin', mediaType: 'application/octet-stream' },
      { name: 'upper_cubin.bin', mediaType: '  APPLICATION/X-CUBIN ; charset=binary ' },
      { name: 'upper_hsaco.bin', mediaType: 'Application/X-Hsaco;version=5' },
      { name: 'param_so.bin', mediaType: 'APPLICATION/X-SHAREDLIB; foo=bar' },
      { name: 'param_octet.bin', mediaType: ' application/octet-stream;charset=utf-8' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const artDir = join(root, `case-${i}`);
      // Intentionally do NOT write the CAS blob file to prove rejection happens BEFORE CAS read.
      await writeBenchProofFixture(artDir, [
        {
          name: c.name,
          bytes: Buffer.from('placeholder-not-on-disk', 'utf8'),
          mediaType: c.mediaType,
          writeCasBlob: false,
        },
      ]);
      await assert.rejects(
        () => collectChildBenchmarkArtifacts(artDir, true),
        (err: unknown) =>
          err instanceof EvolutionError
          && err.code === 'ARTIFACT_INVALID'
          && err.path === `/verdict/outputArtifacts/${c.name}`,
        `expected ARTIFACT_INVALID for mediaType "${c.mediaType}"`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectChildBenchmarkArtifacts rejects ELF magic disguised with text/json media types while allowing valid text/json and untyped benchmark-gate blobs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-stage-a-elf-guard-')));
  try {
    const elfBytes = buildMinimalElfPayload('disguised_kernel');
    for (const [idx, disguisedType] of ['text/plain', 'application/json', 'text/plain; charset=utf-8'].entries()) {
      const artDir = join(root, `disguised-${idx}`);
      await writeBenchProofFixture(artDir, [
        {
          name: `disguised-${idx}.json`,
          bytes: elfBytes,
          mediaType: disguisedType,
        },
      ]);
      await assert.rejects(
        () => collectChildBenchmarkArtifacts(artDir, true),
        (err: unknown) =>
          err instanceof EvolutionError
          && err.code === 'ARTIFACT_INVALID'
          && err.path === `/verdict/outputArtifacts/disguised-${idx}.json`,
        `expected ARTIFACT_INVALID for ELF disguised as "${disguisedType}"`,
      );
    }

    // Valid text/JSON artifacts continue to pass into stageABlobs
    const validDir = join(root, 'valid-text-json');
    const jsonBytes = Buffer.from('{"audit":"ok","registers":32}\n', 'utf8');
    const txtBytes = Buffer.from('ptxas info: 0 bytes spill\n', 'utf8');
    await writeBenchProofFixture(validDir, [
      { name: 'audit-report.json', bytes: jsonBytes, mediaType: 'application/json; charset=utf-8' },
      { name: 'compile.log', bytes: txtBytes, mediaType: 'text/plain' },
    ]);
    const validRes = await collectChildBenchmarkArtifacts(validDir, true);
    assert.equal(validRes.stageABlobs.length, 2);
    assert.equal(validRes.outputArtifacts.length, 2);
    assert.equal(validRes.stageABlobs[0]!.name, 'audit-report.json');
    assert.equal(validRes.stageABlobs[1]!.name, 'compile.log');

    // Existing benchmark-gate.v1 path: untyped (mediaType undefined) ELF blob remains allowed
    const untypedDir = join(root, 'untyped-benchmark-gate');
    await writeBenchProofFixture(untypedDir, [
      { name: 'kernel.cubin', bytes: elfBytes },
    ]);
    const untypedRes = await collectChildBenchmarkArtifacts(untypedDir, true);
    assert.equal(untypedRes.stageABlobs.length, 1);
    assert.equal(untypedRes.stageABlobs[0]!.name, 'kernel.cubin');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('host-execution mode rejects binary or ELF stageABlobs unconditionally while preserving digest-only outputArtifacts across campaign and snapshot', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-host-exec-binary-guard-')));
  try {
    const repoDir = join(root, 'repo');
    const revision = await initGitRepo(repoDir, {
      '.loopwright/taskpack.yaml': HOST_TASKPACK_YAML,
      'seeds/seed-init.py': 'def fast_op(x):\n    return x * 2\n',
      'kernels/op.py': 'def op(x):\n    return x\n',
    });

    const manifest = parseEvolutionCampaignDocument({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'EvolutionCampaign',
      metadata: { name: 'host-binary-guard' },
      spec: {
        taskpack: '.loopwright/taskpack.yaml',
        targetCellId: 'host-local-0',
        evaluationMode: 'host-execution',
        warmStartSeeds: [{ id: 'seed-init', sourcePath: 'seeds/seed-init.py', trackId: 'triton' }],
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
          maxGenerations: 1,
          maxEvaluations: 2,
          maxConcurrentEvaluations: 1,
        },
      },
    });

    const elfBytes = buildMinimalElfPayload('host_cubin');
    const elfDigest = sha256Digest(elfBytes);

    // 1. Seed path: host-execution rejects stageABlobs carrying untyped ELF magic or forbidden binary mediaType
    for (const [idx, mediaType] of [undefined, 'application/x-cubin', 'text/plain'].entries()) {
      const badEvaluator = async (proposal: CandidateEvaluationProposal): Promise<CandidateEvaluationResult> => ({
        status: 'passed',
        codeSlice: proposal.proposedCodeSlice ?? 'def op(x):\n    return x\n',
        metrics: { latency_us: 10 },
        bucketMetrics: [{ bucketId: 'b0', dimensions: {}, metrics: { latency_us: 10, parity_ok: 1 } }],
        evidenceDigest: sha256Digest(`ev-${idx}`),
        childRunRelPath: `runs/${proposal.individualId}`,
        stageABlobs: [{
          name: 'bad.cubin',
          bytes: elfBytes,
          digest: elfDigest,
          byteLength: elfBytes.byteLength,
          ...(mediaType !== undefined ? { mediaType } : {}),
        }],
      });
      await assert.rejects(
        () => runEvolutionCampaign({
          campaignRoot: join(root, `camp-bad-seed-${idx}`),
          campaignId: `camp-bad-seed-${idx}`,
          manifest,
          repositoryRoot: repoDir,
          baseRevision: revision,
          evaluator: badEvaluator,
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'ARTIFACT_INVALID',
      );
    }

    // 2. Generation path (no warmStartSeeds): host-execution rejects untyped ELF in stageABlobs
    const noSeedManifest = parseEvolutionCampaignDocument({
      ...manifest,
      spec: {
        ...manifest.spec,
        warmStartSeeds: [],
      },
    });
    await assert.rejects(
      () => runEvolutionCampaign({
        campaignRoot: join(root, 'camp-bad-gen'),
        campaignId: 'camp-bad-gen',
        manifest: noSeedManifest,
        repositoryRoot: repoDir,
        baseRevision: revision,
        evaluator: async (proposal): Promise<CandidateEvaluationResult> => ({
          status: 'passed',
          codeSlice: 'def op(x):\n    return x + 1\n',
          metrics: { latency_us: 10 },
          bucketMetrics: [{ bucketId: 'b0', dimensions: {}, metrics: { latency_us: 10, parity_ok: 1 } }],
          evidenceDigest: sha256Digest(`ev-gen-${proposal.individualId}`),
          childRunRelPath: `runs/${proposal.individualId}`,
          stageABlobs: [{
            name: 'gen.hsaco',
            bytes: Buffer.from('not-elf', 'utf8'),
            digest: sha256Digest('not-elf'),
            byteLength: 7,
            mediaType: 'APPLICATION/X-HSACO; abi=5',
          }],
        }),
      }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'ARTIFACT_INVALID',
    );

    // 3. Digest-only HostExecutionDispatchOutcome.outputArtifacts continues to work cleanly without copying binary blobs
    const cubinDigest = sha256Digest(elfBytes);
    const hsacoBytes = buildMinimalElfPayload('host_hsaco');
    const hsacoDigest = sha256Digest(hsacoBytes);
    const hostEval = new HostExecutionEvaluator({
      metricBounds: { latency_us: { minExclusive: 0, max: 10_000 } },
      requireParityPass: true,
      dispatchBucketChecks: async proposal => ({
        storeId: proposal.campaignId,
        runId: proposal.individualId,
        expectedSubjectDigest: sha256Digest(proposal.proposedCodeSlice ?? 'seed'),
        codeSlice: proposal.proposedCodeSlice ?? 'def op(x):\n    return x\n',
        checks: [{
          storeId: proposal.campaignId,
          runId: proposal.individualId,
          subjectDigest: sha256Digest(proposal.proposedCodeSlice ?? 'seed'),
          candidateId: proposal.individualId,
          bucketId: 'b0',
          checkId: 'eval-b0',
          status: 'passed',
          level: 'host_execution',
          method: 'direct_script',
          producerId: 'loopwright.local-check.v1',
          metrics: { latency_us: 11.2, parity_ok: 1 },
        }],
        outputArtifacts: [
          { name: 'kernel.cubin', digest: cubinDigest, byteLength: elfBytes.byteLength, mediaType: 'application/x-cubin' },
          { name: 'kernel.hsaco', digest: hsacoDigest, byteLength: hsacoBytes.byteLength, mediaType: 'application/x-hsaco' },
        ],
      }),
    });

    const goodCampRoot = join(root, 'camp-good-digest-only');
    const goodRes = await runEvolutionCampaign({
      campaignRoot: goodCampRoot,
      campaignId: 'camp-good-digest-only',
      manifest,
      repositoryRoot: repoDir,
      baseRevision: revision,
      evaluator: hostEval.asCandidateEvaluator(),
    });
    try {
      const individuals = await goodRes.store.listIndividuals('camp-good-digest-only');
      assert.ok(individuals.length >= 1);
      for (const ind of individuals) {
        assert.equal(ind.outputArtifacts.length, 2);
        assert.equal(ind.outputArtifacts[0]!.digest.hex, cubinDigest.hex);
        assert.equal(ind.outputArtifacts[1]!.digest.hex, hsacoDigest.hex);
      }

      // Confirm binary blobs were NOT copied into campaign CAS
      await assert.rejects(() => goodRes.store.readCasBlob(cubinDigest.hex));
      await assert.rejects(() => goodRes.store.readCasBlob(hsacoDigest.hex));

      // Snapshot export & verification succeeds without copying binary blobs into snapshot members
      const snapDir = join(root, 'snapshot-digest-only');
      const snapOut = await writeCampaignSnapshot({
        store: goodRes.store,
        campaignId: 'camp-good-digest-only',
        outDir: snapDir,
      });
      assert.ok(snapOut.individualCount >= 1);
      const verifiedSnap = await verifyCampaignSnapshot({ bundleDir: snapDir });
      assert.equal(verifiedSnap.individualCount, snapOut.individualCount);
      const uniqueCodeSlices = new Set(individuals.map(ind => ind.codeSliceCasDigest?.hex).filter(Boolean));
      assert.equal(verifiedSnap.blobCount, uniqueCodeSlices.size, 'only codeSlice blobs should be in snapshot, zero binary blobs');
    } finally {
      await goodRes.store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
