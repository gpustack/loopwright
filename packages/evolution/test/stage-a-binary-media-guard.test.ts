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

function buildMinimalPeCoffPayload(peOffset = 0x80): Buffer {
  const buf = Buffer.alloc(peOffset + 24, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(peOffset, 60); // e_lfanew
  buf[peOffset] = 0x50; // 'P'
  buf[peOffset + 1] = 0x45; // 'E'
  buf[peOffset + 2] = 0x00;
  buf[peOffset + 3] = 0x00;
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
  const writtenDigests = new Set<string>();
  for (const item of outputArtifacts) {
    const digest = sha256Digest(item.bytes);
    if (item.writeCasBlob !== false && !writtenDigests.has(digest.hex)) {
      await writeFile(join(artifactsDir, 'blobs', 'sha256', digest.hex), item.bytes, { mode: 0o400 });
      writtenDigests.add(digest.hex);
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

test('collectChildBenchmarkArtifacts rejects all 6 forbidden binary media types in host-execution BEFORE CAS read, while allowing application/octet-stream in benchmark-gate mode', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-stage-a-media-guard-')));
  try {
    const cases: readonly { readonly name: string; readonly mediaType: string }[] = [
      { name: 'kernel.cubin', mediaType: 'application/x-cubin' },
      { name: 'nv-kernel.cubin', mediaType: 'application/x-nvidia-cubin' },
      { name: 'kernel.hsaco', mediaType: 'application/x-hsaco' },
      { name: 'plugin.so', mediaType: 'application/x-sharedlib' },
      { name: 'kernel.o', mediaType: 'application/x-object' },
      { name: 'blob.bin', mediaType: 'application/octet-stream' },
      { name: 'upper_cubin.bin', mediaType: '  APPLICATION/X-CUBIN ; charset=binary ' },
      { name: 'upper_nv_cubin.bin', mediaType: '  Application/X-Nvidia-Cubin ; arch=sm_90 ' },
      { name: 'upper_hsaco.bin', mediaType: 'Application/X-Hsaco;version=5' },
      { name: 'param_so.bin', mediaType: 'APPLICATION/X-SHAREDLIB; foo=bar' },
      { name: 'param_obj.bin', mediaType: ' Application/X-Object ; abi=elf64 ' },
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
        () => collectChildBenchmarkArtifacts(artDir, true, undefined, 'host-execution'),
        (err: unknown) =>
          err instanceof EvolutionError
          && err.code === 'ARTIFACT_INVALID'
          && err.path === `/verdict/outputArtifacts/${c.name}`,
        `expected ARTIFACT_INVALID for mediaType "${c.mediaType}"`,
      );
    }

    // Generic benchmark-gate.v1 consumers emitting application/octet-stream (Loopwright's default) must work
    const bgDir = join(root, 'benchmark-gate-octet');
    const elfBytes = buildMinimalElfPayload('benchmark_gate_cubin');
    const rawBytes = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    await writeBenchProofFixture(bgDir, [
      { name: 'kernel.cubin', bytes: elfBytes, mediaType: 'application/octet-stream' },
      { name: 'telemetry.bin', bytes: rawBytes, mediaType: 'application/octet-stream' },
      { name: 'nv.cubin', bytes: elfBytes, mediaType: 'application/x-nvidia-cubin' },
      { name: 'module.o', bytes: elfBytes, mediaType: 'application/x-object' },
    ]);
    // Default (omitted evaluationMode) now resolves to host-execution and rejects binary media types
    await assert.rejects(
      () => collectChildBenchmarkArtifacts(bgDir, true, undefined, undefined),
      (err: unknown) => err instanceof EvolutionError && err.code === 'ARTIFACT_INVALID',
    );
    const bgRes = await collectChildBenchmarkArtifacts(bgDir, true, undefined, 'benchmark-gate');
    assert.equal(bgRes.stageABlobs.length, 4);
    assert.equal(bgRes.outputArtifacts.length, 4);
    assert.equal(bgRes.stageABlobs[0]!.mediaType, 'application/octet-stream');
    assert.equal(bgRes.stageABlobs[1]!.mediaType, 'application/octet-stream');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectChildBenchmarkArtifacts rejects ELF magic unconditionally in host-execution while allowing valid text/json and benchmark-gate blobs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-stage-a-elf-guard-')));
  try {
    const elfBytes = buildMinimalElfPayload('disguised_kernel');
    for (const [idx, mediaType] of [undefined, null, 'text/plain', 'application/json', 'text/plain; charset=utf-8'].entries()) {
      const artDir = join(root, `host-elf-${idx}`);
      await writeBenchProofFixture(artDir, [
        {
          name: `elf-${idx}.json`,
          bytes: elfBytes,
          ...(mediaType !== undefined ? { mediaType } : {}),
        },
      ]);
      await assert.rejects(
        () => collectChildBenchmarkArtifacts(artDir, true, undefined, 'host-execution'),
        (err: unknown) =>
          err instanceof EvolutionError
          && err.code === 'ARTIFACT_INVALID'
          && err.path === `/verdict/outputArtifacts/elf-${idx}.json`,
        `expected ARTIFACT_INVALID for ELF in host-execution with mediaType "${String(mediaType)}"`,
      );
    }

    // Valid text/JSON artifacts continue to pass into stageABlobs in host-execution mode
    const validDir = join(root, 'valid-text-json');
    const jsonBytes = Buffer.from('{"audit":"ok","registers":32}\n', 'utf8');
    const txtBytes = Buffer.from('ptxas info: 0 bytes spill\n', 'utf8');
    await writeBenchProofFixture(validDir, [
      { name: 'audit-report.json', bytes: jsonBytes, mediaType: 'application/json; charset=utf-8' },
      { name: 'compile.log', bytes: txtBytes, mediaType: 'text/plain' },
    ]);
    const validRes = await collectChildBenchmarkArtifacts(validDir, true, undefined, 'host-execution');
    assert.equal(validRes.stageABlobs.length, 2);
    assert.equal(validRes.outputArtifacts.length, 2);
    assert.equal(validRes.stageABlobs[0]!.name, 'audit-report.json');
    assert.equal(validRes.stageABlobs[1]!.name, 'compile.log');

    // Default evaluationMode is host-execution: omits 4th arg -> rejects ELF magic
    const defaultHostDir = join(root, 'default-host-execution-elf');
    await writeBenchProofFixture(defaultHostDir, [
      { name: 'kernel.cubin', bytes: elfBytes },
    ]);
    await assert.rejects(
      () => collectChildBenchmarkArtifacts(defaultHostDir, true),
      (err: unknown) =>
        err instanceof EvolutionError
        && err.code === 'ARTIFACT_INVALID'
        && err.path === '/verdict/outputArtifacts/kernel.cubin',
    );

    // Explicit benchmark-gate.v1 path: untyped and octet-stream ELF blobs remain allowed
    const untypedDir = join(root, 'untyped-benchmark-gate');
    await writeBenchProofFixture(untypedDir, [
      { name: 'kernel.cubin', bytes: elfBytes },
      { name: 'default-cubin.bin', bytes: elfBytes, mediaType: 'application/octet-stream' },
    ]);
    const untypedRes = await collectChildBenchmarkArtifacts(untypedDir, true, undefined, 'benchmark-gate');
    assert.equal(untypedRes.stageABlobs.length, 2);
    assert.equal(untypedRes.stageABlobs[0]!.name, 'kernel.cubin');
    assert.equal(untypedRes.stageABlobs[1]!.name, 'default-cubin.bin');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectChildBenchmarkArtifacts rejects Mach-O, Wasm, PE/COFF, CUDA fatbin, and Clang offload bundle magics in host-execution while allowing MZ plain text', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lw-stage-a-compiled-magic-')));
  try {
    const compiledPayloads: readonly { readonly name: string; readonly bytes: Buffer }[] = [
      { name: 'macho32-be.bin', bytes: Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00, 0x00]) },
      { name: 'macho64-be.bin', bytes: Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0x00, 0x00]) },
      { name: 'macho32-le.bin', bytes: Buffer.from([0xce, 0xfa, 0xed, 0xfe, 0x00, 0x00]) },
      { name: 'macho64-le.bin', bytes: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]) },
      { name: 'macho-fat.bin', bytes: Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00]) },
      { name: 'kernel.wasm', bytes: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]) },
      { name: 'kernel.fatbin', bytes: Buffer.from([0x50, 0xed, 0x55, 0xba, 0x01, 0x00, 0x10, 0x00]) },
      { name: 'offload.bundle', bytes: Buffer.concat([Buffer.from('__CLANG_OFFLOAD_BUNDLE__', 'ascii'), Buffer.alloc(16, 0)]) },
      { name: 'kernel.dll', bytes: buildMinimalPeCoffPayload(0x80) },
      { name: 'kernel-min.exe', bytes: buildMinimalPeCoffPayload(64) },
    ];

    for (let i = 0; i < compiledPayloads.length; i += 1) {
      const payload = compiledPayloads[i]!;
      for (const [mIdx, mediaType] of [undefined, 'text/plain'].entries()) {
        const artDir = join(root, `compiled-${i}-${mIdx}`);
        await writeBenchProofFixture(artDir, [
          {
            name: payload.name,
            bytes: payload.bytes,
            ...(mediaType !== undefined ? { mediaType } : {}),
          },
        ]);
        await assert.rejects(
          () => collectChildBenchmarkArtifacts(artDir, true, undefined, 'host-execution'),
          (err: unknown) =>
            err instanceof EvolutionError
            && err.code === 'ARTIFACT_INVALID'
            && err.path === `/verdict/outputArtifacts/${payload.name}`,
          `expected ARTIFACT_INVALID for compiled magic "${payload.name}" (mediaType=${String(mediaType)})`,
        );
      }
    }

    // Plain text starting with "MZ" must NOT false-positive as PE/COFF (short text, >=64B text, and out-of-bounds e_lfanew)
    const mzShortText = Buffer.from('MZ hello\n', 'utf8');
    const mzLongText = Buffer.from(`MZ hello ${'x'.repeat(128)}\n`, 'utf8');
    const mzOobLfanew = Buffer.alloc(64, 0x20);
    mzOobLfanew[0] = 0x4d;
    mzOobLfanew[1] = 0x5a;
    mzOobLfanew.writeUInt32LE(0x0000_1000, 60);

    const allowedDir = join(root, 'mz-plaintext-allowed');
    await writeBenchProofFixture(allowedDir, [
      { name: 'mz-short.txt', bytes: mzShortText, mediaType: 'text/plain' },
      { name: 'mz-long.txt', bytes: mzLongText, mediaType: 'text/plain' },
      { name: 'mz-oob.txt', bytes: mzOobLfanew, mediaType: 'text/plain' },
    ]);
    const allowedRes = await collectChildBenchmarkArtifacts(allowedDir, true, undefined, 'host-execution');
    assert.equal(allowedRes.stageABlobs.length, 3);
    assert.equal(allowedRes.outputArtifacts.length, 3);
    assert.deepEqual(
      allowedRes.stageABlobs.map(b => b.name),
      ['mz-short.txt', 'mz-long.txt', 'mz-oob.txt'],
    );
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

    // 1. Seed path: host-execution rejects stageABlobs carrying untyped ELF magic or any of the 6 forbidden binary mediaTypes
    for (const [idx, mediaType] of [
      undefined,
      'application/x-cubin',
      'application/x-nvidia-cubin',
      'application/x-hsaco',
      'application/x-sharedlib',
      'application/x-object',
      'application/octet-stream',
      'text/plain',
    ].entries()) {
      const badBytes = mediaType === undefined || mediaType === 'text/plain'
        ? elfBytes
        : Buffer.from('not-elf', 'utf8');
      const badEvaluator = async (proposal: CandidateEvaluationProposal): Promise<CandidateEvaluationResult> => ({
        status: 'passed',
        codeSlice: proposal.proposedCodeSlice ?? 'def op(x):\n    return x\n',
        metrics: { latency_us: 10 },
        bucketMetrics: [{ bucketId: 'b0', dimensions: {}, metrics: { latency_us: 10, parity_ok: 1 } }],
        evidenceDigest: sha256Digest(`ev-${idx}`),
        childRunRelPath: `runs/${proposal.individualId}`,
        stageABlobs: [{
          name: 'bad.cubin',
          bytes: badBytes,
          digest: sha256Digest(badBytes),
          byteLength: badBytes.byteLength,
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

    // 2. Generation path (no warmStartSeeds): host-execution rejects normalized forbidden binary mediaType and untyped ELF in stageABlobs
    const noSeedManifest = parseEvolutionCampaignDocument({
      ...manifest,
      spec: {
        ...manifest.spec,
        warmStartSeeds: [],
      },
    });
    for (const [idx, genBlob] of [
      { name: 'gen.hsaco', bytes: Buffer.from('not-elf', 'utf8'), mediaType: 'APPLICATION/X-HSACO; abi=5' },
      { name: 'gen.cubin', bytes: Buffer.from('not-elf', 'utf8'), mediaType: ' Application/X-Nvidia-Cubin ; sm=90 ' },
      { name: 'gen.o', bytes: Buffer.from('not-elf', 'utf8'), mediaType: 'APPLICATION/X-OBJECT' },
      { name: 'gen.elf', bytes: elfBytes },
    ].entries()) {
      await assert.rejects(
        () => runEvolutionCampaign({
          campaignRoot: join(root, `camp-bad-gen-${idx}`),
          campaignId: `camp-bad-gen-${idx}`,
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
              name: genBlob.name,
              bytes: genBlob.bytes,
              digest: sha256Digest(genBlob.bytes),
              byteLength: genBlob.bytes.byteLength,
              ...(genBlob.mediaType !== undefined ? { mediaType: genBlob.mediaType } : {}),
            }],
          }),
        }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'ARTIFACT_INVALID',
      );
    }

    // 3. Digest-only HostExecutionDispatchOutcome.outputArtifacts continues to work cleanly without copying binary blobs
    const cubinDigest = sha256Digest(elfBytes);
    const hsacoBytes = buildMinimalElfPayload('host_hsaco');
    const hsacoDigest = sha256Digest(hsacoBytes);
    const objBytes = buildMinimalElfPayload('host_obj');
    const objDigest = sha256Digest(objBytes);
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
          { name: 'kernel.cubin', digest: cubinDigest, byteLength: elfBytes.byteLength, mediaType: 'application/x-nvidia-cubin' },
          { name: 'kernel.hsaco', digest: hsacoDigest, byteLength: hsacoBytes.byteLength, mediaType: 'application/x-hsaco' },
          { name: 'kernel.o', digest: objDigest, byteLength: objBytes.byteLength, mediaType: 'application/x-object' },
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
        assert.equal(ind.outputArtifacts.length, 3);
        assert.equal(ind.outputArtifacts[0]!.digest.hex, cubinDigest.hex);
        assert.equal(ind.outputArtifacts[1]!.digest.hex, hsacoDigest.hex);
        assert.equal(ind.outputArtifacts[2]!.digest.hex, objDigest.hex);
      }

      // Confirm binary blobs were NOT copied into campaign CAS
      await assert.rejects(() => goodRes.store.readCasBlob(cubinDigest.hex));
      await assert.rejects(() => goodRes.store.readCasBlob(hsacoDigest.hex));
      await assert.rejects(() => goodRes.store.readCasBlob(objDigest.hex));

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
