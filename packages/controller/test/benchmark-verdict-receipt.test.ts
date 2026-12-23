import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BENCHMARK_RESPONSE_BYTES,
  MAX_RECEIPT_FILE_BYTES,
  installedHandlerDigests,
  runCycleWithPorts,
  signBenchmarkVerdict,
  signPayload,
  verifyBenchmarkVerdictSignature,
  type BenchmarkOutputArtifact,
  type BenchmarkRequest,
  type CredentialBinding,
  type SignedBenchmarkVerdictReceipt,
} from '../src/index.js';
import {
  MAX_RECEIPT_FILE_BYTES as DIRECT_MAX_RECEIPT_FILE_BYTES,
  verifyBenchmarkVerdictSignature as directVerifyBenchmarkVerdictSignature,
  checkedBenchmarkVerdict,
} from '../src/benchmark-gate.js';
import { canonical } from '../src/schema.js';
import { configurationFixture } from './config-fixtures.js';
import { setFixture } from './progress-fixtures.js';
import { startFakeBenchmarkGate } from './fake-benchmark-gate.js';

const GOLDEN_SECRET = 'lw-golden-vector-secret-2026-12-23-0123456789abcdef';
const WRONG_SECRET = 'lw-golden-vector-wrong-secret-0123456789abcdef';

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('MAX_RECEIPT_FILE_BYTES and receipt contract exports match benchmark-gate.v1 wire bounds', () => {
  assert.equal(MAX_RECEIPT_FILE_BYTES, 65_792);
  assert.equal(MAX_RECEIPT_FILE_BYTES, BENCHMARK_RESPONSE_BYTES + 256);
  assert.equal(DIRECT_MAX_RECEIPT_FILE_BYTES, MAX_RECEIPT_FILE_BYTES);
  assert.equal(directVerifyBenchmarkVerdictSignature, verifyBenchmarkVerdictSignature);
});

test('golden vectors: verifyBenchmarkVerdictSignature matches pre-removal hardware-runner HMAC byte-identically', () => {
  // Golden signatures captured directly from @loopwright/hardware-runner signBenchmarkVerdict/verifyBenchmarkVerdictSignature.
  const minimalApproved = {
    version: 1 as const,
    kind: 'benchmark_verdict' as const,
    storeId: 'store-golden-1',
    runId: 'run-golden-1',
    lockHash: { algorithm: 'sha256' as const, hex: '1'.repeat(64) },
    operationId: 'verify.0.check.gemm',
    dispatchId: 'disp-golden-1',
    dispatchGeneration: 0,
    gateId: 'cuda-gate',
    checkId: 'gemm',
    candidateDigest: '2'.repeat(64),
    status: 'approved' as const,
    reason: null,
    expiresAtMs: '1900000000000',
    preemptionCount: 0,
  };
  const minimalGoldenSig = 'c936646badde75173e04614e435f0fde639e5faf3ce5224812e0544e1631ac22';

  const outputArtifacts: readonly BenchmarkOutputArtifact[] = [
    {
      name: 'build/kernel.cubin',
      digest: { algorithm: 'sha256', hex: 'd'.repeat(64) },
      byteLength: 4096,
      mediaType: 'application/octet-stream',
    },
    {
      name: 'reports/trace.json',
      digest: { algorithm: 'sha256', hex: 'e'.repeat(64) },
      byteLength: 128,
      mediaType: null,
    },
  ];

  const richApproved: Omit<SignedBenchmarkVerdictReceipt, 'signature'> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-evo-01',
    runId: 'run-evo-01',
    lockHash: { algorithm: 'sha256', hex: 'a'.repeat(64) },
    operationId: 'verify.1.check.hw-bench',
    dispatchId: 'disp-evo-01',
    dispatchGeneration: 2,
    gateId: 'benchmark-gate',
    checkId: 'hw-bench',
    candidateDigest: 'b'.repeat(64),
    status: 'approved',
    reason: null,
    expiresAtMs: '1900000123456',
    preemptionCount: 1,
    detail: 'Kernel verified: café 🚀',
    metrics: {
      latency_us_p50: 42.5,
      goodput_rps: 2400,
      zero_delta: -0,
      passed_exact: true,
      kernel_tag: 'sm90a_v2',
    },
    findings: [
      {
        title: 'Register pressure nominal',
        severity: 'low',
        evidence: 'max_regs=96 <= 128',
        path: 'src/kernels/flash_decode.cu',
        line: 42,
      },
    ],
    hardwareProvenance: {
      targetCellId: 'cuda-h100-whole',
      probeKind: 'physical',
      vendor: 'nvidia',
      deviceModel: 'NVIDIA H100 80GB HBM3',
      accelerator: 'sm_90a',
      isolationMode: 'whole_device',
      deviceCount: 1,
      driverVersion: '560.35.03',
      runtimeVersion: 'cuda-12.6',
      topology: 'single_gpu',
      workloadDigest: { algorithm: 'sha256', hex: 'c'.repeat(64) },
      clockLockMode: 'locked',
      isolation: 'host_attested',
    },
    bucketMetrics: [
      {
        bucketId: 'bs1-isl4k',
        metrics: { latency_us_p50: 14.2, tflops: 412.75 },
      },
      {
        bucketId: 'bs16-isl8k',
        metrics: { latency_us_p50: 88.0, tflops: 690.5 },
      },
    ],
    hardwareDiagnostics: {
      boundPipeline: 'tensor_cube',
      rooflineHeadroom: 1.12,
    },
    outputArtifacts,
  };
  const richGoldenSig = 'add6c9d6b8d239e349f7998cd111ab6bc258684163a00c85766c5c5ab36d2379';

  const deniedPreempted: Omit<SignedBenchmarkVerdictReceipt, 'signature'> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-preempt',
    runId: 'run-preempt',
    lockHash: { algorithm: 'sha256', hex: '3'.repeat(64) },
    operationId: 'verify.2.check.bench',
    dispatchId: 'disp-preempt',
    dispatchGeneration: 3,
    gateId: 'gpu-gate',
    checkId: 'bench',
    candidateDigest: '4'.repeat(64),
    status: 'denied',
    reason: 'BENCHMARK_PREEMPTED',
    expiresAtMs: '1900000999999',
    preemptionCount: 3,
    retryablePreemption: true,
    detail: null,
  };
  const deniedGoldenSig = '122f53ffda98bca924b664a9f532db253890004a58385beef81d995e4b1c502b';

  // Top-level AND nested `undefined` stripping parity: hardware-runner's canonicalJson skips
  // `undefined` keys recursively inside objects, matching controller's stripVerdictSignature.
  const withUndefinedFields: Record<string, unknown> = {
    ...minimalApproved,
    detail: undefined,
    metrics: { latency_us: 12.5, ignoredNested: undefined },
    findings: [
      { title: 'Note', severity: 'low', evidence: 'ok', path: undefined, line: undefined },
    ],
    hardwareProvenance: {
      targetCellId: 'cuda-h100-whole',
      probeKind: 'synthetic_fixture',
      vendor: 'nvidia',
      deviceModel: 'H100',
      accelerator: 'sm_90a',
      isolationMode: 'whole_device',
      deviceCount: 1,
      driverVersion: '560.35.03',
      runtimeVersion: 'cuda-12.6',
      topology: undefined,
      workloadDigest: { algorithm: 'sha256', hex: 'f'.repeat(64) },
      clockLockMode: 'locked',
    },
  };
  const undefinedGoldenSig = 'dc41a1dcc719d5f59cb6939f5661680570577cce9600457765be30bde7b53976';

  // Only top-level `signature` is stripped; nested `signature` fields remain part of the HMAC input.
  const withNestedSignatureKey: Record<string, unknown> = {
    ...minimalApproved,
    extraMeta: { signature: 'nested-not-stripped', count: 1 },
  };
  const nestedSigGoldenSig = '49b8579df892ae69a5a8dc05e0fa9a10d4759a3f185163e3d40c114cc18f3aeb';

  // Reversed key order, -0, scientific notation, escapes, emoji, null-prototype, sha256= prefix.
  const edgeCase: Record<string, unknown> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 's',
    runId: 'r',
    lockHash: { hex: '0'.repeat(64), algorithm: 'sha256' },
    operationId: 'op.1',
    dispatchId: 'd.1',
    dispatchGeneration: 0,
    gateId: 'g',
    checkId: 'c',
    candidateDigest: '9'.repeat(64),
    status: 'approved',
    reason: null,
    expiresAtMs: '0',
    preemptionCount: 0,
    detail: 'quotes "here", backslash \\, newline \n, tab \t, emoji 🧪',
    metrics: { a: 0, b: -0, c: 1e-7, d: 1e21, empty: '' },
    findings: [],
    outputArtifacts: [],
  };
  const edgeCaseGoldenSig = '2fe895222ea407e9db02f40039fc499d8fda7ceacb52726e2cf6f36114863111';

  const vectors: readonly {
    readonly name: string;
    readonly body: Record<string, unknown> | Omit<SignedBenchmarkVerdictReceipt, 'signature'>;
    readonly expectedSig: string;
  }[] = [
    { name: 'minimalApproved', body: minimalApproved, expectedSig: minimalGoldenSig },
    { name: 'richApproved', body: richApproved, expectedSig: richGoldenSig },
    { name: 'deniedPreempted', body: deniedPreempted, expectedSig: deniedGoldenSig },
    { name: 'withUndefinedFields', body: withUndefinedFields, expectedSig: undefinedGoldenSig },
    { name: 'withNestedSignatureKey', body: withNestedSignatureKey, expectedSig: nestedSigGoldenSig },
    { name: 'edgeCase', body: edgeCase, expectedSig: edgeCaseGoldenSig },
  ];

  for (const vector of vectors) {
    const signedHex = signBenchmarkVerdict(GOLDEN_SECRET, vector.body as Readonly<Record<string, unknown>>);
    assert.equal(signedHex, vector.expectedSig, `signBenchmarkVerdict mismatch on ${vector.name}`);

    const receipt: SignedBenchmarkVerdictReceipt = {
      ...(vector.body as Omit<SignedBenchmarkVerdictReceipt, 'signature'>),
      signature: vector.expectedSig,
    };
    assert.equal(
      verifyBenchmarkVerdictSignature(GOLDEN_SECRET, receipt, receipt.signature),
      true,
      `verifyBenchmarkVerdictSignature failed on ${vector.name}`,
    );
    assert.equal(
      verifyBenchmarkVerdictSignature(GOLDEN_SECRET, receipt, `sha256=${receipt.signature}`),
      true,
      `verifyBenchmarkVerdictSignature sha256= prefix failed on ${vector.name}`,
    );

    const nullProtoReceipt = Object.assign(Object.create(null) as Record<string, unknown>, receipt);
    assert.equal(
      verifyBenchmarkVerdictSignature(GOLDEN_SECRET, nullProtoReceipt, vector.expectedSig),
      true,
      `verifyBenchmarkVerdictSignature null-proto failed on ${vector.name}`,
    );
  }
});

test('verifyBenchmarkVerdictSignature fails closed on tampering, wrong secrets, malformed inputs, and oversized receipts', () => {
  const base: Omit<SignedBenchmarkVerdictReceipt, 'signature'> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-sec-1',
    runId: 'run-sec-1',
    lockHash: { algorithm: 'sha256', hex: '5'.repeat(64) },
    operationId: 'verify.0.check.sec',
    dispatchId: 'disp-sec-1',
    dispatchGeneration: 0,
    gateId: 'sec-gate',
    checkId: 'sec',
    candidateDigest: '6'.repeat(64),
    status: 'approved',
    reason: null,
    expiresAtMs: '1900000000000',
    preemptionCount: 0,
    metrics: { latency_us: 10 },
  };
  const validSig = signBenchmarkVerdict(GOLDEN_SECRET, base);
  const signedReceipt: SignedBenchmarkVerdictReceipt = { ...base, signature: validSig };

  // Baseline valid
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, validSig), true);

  // Wrong / empty secret
  assert.equal(verifyBenchmarkVerdictSignature(WRONG_SECRET, signedReceipt, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature('', signedReceipt, validSig), false);

  // Tampered fields
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...signedReceipt, status: 'denied' }, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...signedReceipt, metrics: { latency_us: 10.1 } }, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...signedReceipt, extra: true } as unknown as Record<string, unknown>, validSig), false);

  // Malformed signature strings
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, validSig.toUpperCase()), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, validSig.slice(0, 63)), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, `${validSig}00`), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, `sha512=${validSig}`), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, signedReceipt, 'z'.repeat(64)), false);

  // Non-finite numbers and unsupported object shapes
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...base, metrics: { latency_us: Number.NaN } }, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...base, metrics: { latency_us: Number.POSITIVE_INFINITY } }, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, null as unknown as Record<string, unknown>, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, [] as unknown as Record<string, unknown>, validSig), false);
  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, new Date() as unknown as Record<string, unknown>, validSig), false);
  assert.equal(
    verifyBenchmarkVerdictSignature(GOLDEN_SECRET, new Proxy(signedReceipt, {}), validSig),
    false,
  );

  // Exact size boundary: receipt right at MAX_RECEIPT_FILE_BYTES passes; MAX_RECEIPT_FILE_BYTES + 1 fails closed.
  const emptyDetailBody = { ...base, detail: '' };
  const overheadBytes = Buffer.byteLength(canonical(emptyDetailBody), 'utf8');
  const maxDetailLen = MAX_RECEIPT_FILE_BYTES - overheadBytes;
  const exactMaxBody = { ...base, detail: 'x'.repeat(maxDetailLen) };
  assert.equal(Buffer.byteLength(canonical(exactMaxBody), 'utf8'), MAX_RECEIPT_FILE_BYTES);
  const exactMaxSig = signBenchmarkVerdict(GOLDEN_SECRET, exactMaxBody);
  assert.equal(
    verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...exactMaxBody, signature: exactMaxSig }, exactMaxSig),
    true,
  );

  const oversizedBody = { ...base, detail: 'x'.repeat(maxDetailLen + 1) };
  assert.equal(Buffer.byteLength(canonical(oversizedBody), 'utf8'), MAX_RECEIPT_FILE_BYTES + 1);
  const oversizedSig = signBenchmarkVerdict(GOLDEN_SECRET, oversizedBody);
  assert.equal(
    verifyBenchmarkVerdictSignature(GOLDEN_SECRET, { ...oversizedBody, signature: oversizedSig }, oversizedSig),
    false,
  );
});

test('startFakeBenchmarkGate supports PUT blobs, pending->approved polling, output GET blobs, and HMAC-verified receipts', async () => {
  const secret = 'fake-gate-test-secret-0123456789abcdef';
  const bearer = 'fake-gate-bearer-token-0123456789abcdef';
  const candidateSrc = Buffer.from('// kernel candidate v2\nint mode() { return 2; }\n', 'utf8');
  const candidateSha = sha256Hex(candidateSrc);

  const gate = await startFakeBenchmarkGate({
    signingSecret: secret,
    bearerToken: bearer,
    evaluate(ctx) {
      const uploaded = ctx.getCandidateFile('src/kernel.cu');
      assert.ok(uploaded !== undefined, 'expected candidate file to be readable from staged PUT blobs');
      assert.equal(uploaded.toString('utf8'), candidateSrc.toString('utf8'));

      if (ctx.pollAttempt === 1) {
        return { status: 'pending' };
      }

      const outArtifact = ctx.registerOutputBlob('build/kernel.cubin', Buffer.from('FAKE_CUBIN_V2', 'utf8'), 'application/octet-stream');
      return {
        status: 'approved',
        metrics: { latency_us_p50: 19.5, goodput_rps: 4200 },
        outputArtifacts: [outArtifact],
      };
    },
  });

  try {
    const operationId = 'verify.0.check.kernel-bench';
    const request: BenchmarkRequest = {
      version: 1,
      kind: 'benchmark_request',
      storeId: 'store-fake-1',
      runId: 'run-fake-1',
      lockHash: { algorithm: 'sha256', hex: 'a'.repeat(64) },
      operationId,
      dispatchId: 'disp-fake-1',
      dispatchGeneration: 0,
      requestDigest: 'b'.repeat(64),
      gateId: 'fake-gpu-gate',
      checkId: 'kernel-bench',
      candidateDigest: 'c'.repeat(64),
      subject: {
        lockHash: { algorithm: 'sha256', hex: 'a'.repeat(64) },
        contractHash: { algorithm: 'sha256', hex: 'd'.repeat(64) },
        repository: 'org/repo',
        baseRevision: '1'.repeat(40),
        sourceRevision: '2'.repeat(40),
        candidateDigest: { algorithm: 'sha256', hex: 'c'.repeat(64) },
        targetMatrixDigest: null,
      },
      targetCellId: 'cuda-sm90',
      targetHardware: {
        accelerator: 'sm_90a',
        isolationMode: 'whole_device',
        deviceCount: 1,
      },
      heldOutWorkloadId: 'decode-bs1-4k',
      metricThresholds: [{ kind: 'bounds', metric: 'latency_us_p50', max: 50 }],
      maxPreemptions: 3,
      candidateArtifacts: {
        entries: [
          {
            name: 'src/kernel.cu',
            digest: { algorithm: 'sha256', hex: candidateSha },
            byteLength: candidateSrc.byteLength,
          },
        ],
        deleted: [],
      },
    };

    // Unauthorized request fails closed with 401
    const unauthRes = await fetch(gate.jobsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loopwright-signature': '0'.repeat(64) },
      body: '{}',
    });
    assert.equal(unauthRes.status, 401);

    // Tampered signature fails closed with 403
    const badSigRes = await fetch(gate.jobsUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        'x-loopwright-signature': '0'.repeat(64),
      },
      body: '{}',
    });
    assert.equal(badSigRes.status, 403);

    // 1. PUT candidate blob
    const putUrl = `${gate.jobsUrl}/${encodeURIComponent(operationId)}/blobs/${candidateSha}`;
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${bearer}`,
        'x-loopwright-blob-sha256': candidateSha,
        'x-loopwright-blob-length': String(candidateSrc.byteLength),
        'x-loopwright-signature': signPayload(secret, `PUT\n${operationId}\n${candidateSha}\n${String(candidateSrc.byteLength)}`),
      },
      body: candidateSrc,
    });
    assert.equal(putRes.status, 201);
    assert.equal(gate.putRequests.length, 1);

    // 2. First POST returns pending
    const reqBytes = Buffer.from(canonical(request), 'utf8');
    const reqSig = signPayload(secret, reqBytes);
    const poll1 = await fetch(gate.jobsUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        'x-loopwright-signature': reqSig,
      },
      body: reqBytes,
    });
    assert.equal(poll1.status, 200);
    const poll1Text = await poll1.text();
    const poll1Sig = poll1.headers.get('x-loopwright-signature') ?? '';
    const poll1Obj = JSON.parse(poll1Text) as Record<string, unknown>;
    assert.equal(poll1Obj.status, 'pending');
    assert.equal(verifyBenchmarkVerdictSignature(secret, poll1Obj, poll1Sig), true);

    // 3. Second POST returns approved with canonical HMAC-verified receipt & output artifact
    const poll2 = await fetch(gate.jobsUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        'x-loopwright-signature': reqSig,
      },
      body: reqBytes,
    });
    assert.equal(poll2.status, 200);
    const poll2Text = await poll2.text();
    const poll2Sig = poll2.headers.get('x-loopwright-signature') ?? '';
    const poll2Obj = JSON.parse(poll2Text) as Record<string, unknown>;
    assert.equal(poll2Obj.status, 'approved');
    assert.equal(verifyBenchmarkVerdictSignature(secret, poll2Obj, poll2Sig), true);

    // Validate through controller's strict checkedBenchmarkVerdict
    const parsedVerdict = checkedBenchmarkVerdict(poll2Obj, {
      storeId: request.storeId,
      runId: request.runId,
      lockHash: request.lockHash,
      operationId: request.operationId,
      dispatchId: request.dispatchId,
      dispatchGeneration: request.dispatchGeneration,
      gateId: request.gateId,
      checkId: request.checkId,
      candidateDigest: request.candidateDigest,
      slotId: 'check.kernel-bench',
    });
    assert.equal(parsedVerdict.status, 'approved');
    assert.equal(parsedVerdict.outputArtifacts?.length, 1);

    // 4. GET registered output blob and verify header signature + bytes
    const outArt = parsedVerdict.outputArtifacts![0]!;
    const getUrl = `${gate.jobsUrl}/${encodeURIComponent(operationId)}/blobs/${outArt.digest.hex}`;
    const getRes = await fetch(getUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${bearer}`,
        'x-loopwright-signature': signPayload(secret, `GET\n${operationId}\n${outArt.digest.hex}`),
      },
    });
    assert.equal(getRes.status, 200);
    const outBytes = Buffer.from(await getRes.arrayBuffer());
    assert.equal(outBytes.toString('utf8'), 'FAKE_CUBIN_V2');
    assert.equal(getRes.headers.get('x-loopwright-blob-sha256'), outArt.digest.hex);
    assert.equal(getRes.headers.get('x-loopwright-blob-length'), String(outBytes.byteLength));
    assert.equal(
      getRes.headers.get('x-loopwright-signature'),
      signPayload(secret, `BLOB\n${operationId}\n${outArt.digest.hex}\n${String(outBytes.byteLength)}`),
    );

    // Recorded receipts on handle verify cleanly
    assert.equal(gate.receipts.length, 2);
    const finalReceipt = gate.receipts[1]!;
    assert.equal(finalReceipt.kind, 'benchmark_verdict');
    assert.equal(finalReceipt.status, 'approved');
    assert.equal(verifyBenchmarkVerdictSignature(secret, finalReceipt, finalReceipt.signature), true);
  } finally {
    await gate.close();
  }
});

test('runCycleWithPorts integrates end-to-end with startFakeBenchmarkGate and persists HMAC-verifiable receipt bytes', async () => {
  const benchSecret = 'FAKE_GATE_E2E_SECRET_Aa11Bb22Cc33Dd44';
  const gate = await startFakeBenchmarkGate({
    signingSecret: benchSecret,
    defaultProbeKind: 'synthetic_fixture',
    evaluate(ctx) {
      const baseKernel = ctx.getCandidateFile('packages/kernel.cu');
      assert.ok(baseKernel !== undefined, 'expected base tree kernel.cu via baseTreeBundle');
      assert.match(baseKernel.toString('utf8'), /gemm/);
      if (ctx.pollAttempt === 1) {
        return { status: 'pending' };
      }
      const artifact = ctx.registerOutputBlob('build/gemm.cubin', Buffer.from('CUBIN_E2E', 'utf8'), 'application/octet-stream');
      return {
        status: 'approved',
        metrics: { latency_us_p50: 24.5 },
        outputArtifacts: [artifact],
      };
    },
  });

  const f = await configurationFixture();
  try {
    const installed = await installedHandlerDigests();
    f.environment.BENCH_SECRET = benchSecret;
    const credBindings: CredentialBinding[] = [
      ...f.registry.spec.credentialBindings,
      { id: 'bench-signer', consumer: 'gate', destinationRef: 'gpu-relay', environmentNames: ['BENCH_SECRET'], template: '${BENCH_SECRET}' },
    ];
    setFixture(f.registry, ['spec', 'credentialBindings'], credBindings);
    setFixture(f.registry, ['spec', 'environmentBindings'], [
      { name: 'PROVIDER_TOKEN', classification: 'credential', paths: [] },
      { name: 'BENCH_SECRET', classification: 'credential', paths: ['/spec/credentials/0/template'] },
    ]);
    setFixture(f.config, ['spec', 'credentials'], [{ ref: 'bench-signer', template: '${BENCH_SECRET}' }]);
    setFixture(f.registry, ['spec', 'gateEndpoints'], [
      {
        id: 'gpu-relay',
        url: gate.jobsUrl,
        signingCredentialRef: 'bench-signer',
        authCredentialRef: null,
        timeoutMs: 2000,
        maxPollMs: 8000,
        pollInitialMs: 100,
        pollMaxMs: 200,
        jitter: 0,
      },
    ]);
    setFixture(f.registry, ['spec', 'handlers'], [
      f.registry.spec.handlers[0]!,
      {
        id: 'kernel-bench',
        kind: 'check',
        implementation: 'benchmark-gate.v1',
        version: 1,
        digest: installed['benchmark-gate.v1'],
        parameters: {
          checkId: 'kernel-bench',
          endpointRef: 'gpu-relay',
          gateId: 'sm90-gemm-gate',
          heldOutWorkloadId: 'gemm-fp16-4096',
        },
        capabilities: ['hardware_execution', 'read_only'],
      },
      f.registry.spec.handlers[2]!,
      f.registry.spec.handlers[3]!,
    ]);
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [
      { id: 'bench-step', kind: 'check', uses: 'kernel-bench', roleId: null, dependsOn: [] },
    ]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [{ stepId: 'bench-step', handlerRef: 'kernel-bench' }]);
    setFixture(f.config, ['spec', 'task', 'spec', 'budgets', 'maxImplementationRepairs'], 0);
    setFixture(f.config, ['spec', 'task', 'spec', 'scope', 'writable'], ['packages/**']);
    setFixture(f.config, ['spec', 'task', 'spec', 'target', 'matrix'], [
      {
        id: 'cuda-sm90',
        platform: 'linux-x64',
        variant: 'sm90',
        hardware: {
          accelerator: 'sm_90a',
          isolationMode: 'whole_device',
          deviceCount: 1,
          driverConstraint: '>=550.54',
          topology: 'nvlink-single',
        },
      },
    ]);
    setFixture(f.config, ['spec', 'task', 'spec', 'acceptance'], {
      required: ['kernel-bench'],
      checks: [
        {
          id: 'kernel-bench',
          allowedEvidenceLevels: ['hardware_execution'],
          targetCellId: 'cuda-sm90',
          allowSyntheticHardwareProbe: true,
          metricThresholds: [{ kind: 'bounds', metric: 'latency_us_p50', max: 50 }],
        },
      ],
    });

    const repoDir = join(f.root, 'repo');
    await mkdir(join(repoDir, 'packages'), { recursive: true, mode: 0o700 });
    await writeFile(join(repoDir, 'packages', 'kernel.cu'), '__global__ void gemm() {}\n', { mode: 0o600 });
    const gitEnv = {
      PATH: '/usr/bin:/bin',
      LANG: 'C',
      LC_ALL: 'C',
      HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], { cwd: repoDir, env: gitEnv });
    execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'add', '.'], { cwd: repoDir, env: gitEnv });
    execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@localhost.invalid', 'commit', '-qm', 'init'], { cwd: repoDir, env: gitEnv });
    const revision = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).trim();

    setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision);
    setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
    await f.save();
    const loadedRes = await f.load();
    assert.equal(loadedRes.ok, true, loadedRes.ok ? '' : JSON.stringify(loadedRes.error));
    if (!loadedRes.ok) throw new Error('expected loaded config');

    const runRoot = join(f.root, 'runs');
    const cycleRes = await runCycleWithPorts(
      {
        configuration: loadedRes.value,
        repository: repoDir,
        runRoot,
        runId: 'fake-gate-e2e-run',
      },
      {},
    );
    assert.equal(cycleRes.ok, true, cycleRes.ok ? '' : JSON.stringify(cycleRes.error));
    if (!cycleRes.ok) throw new Error('expected ok cycle');
    assert.equal(cycleRes.value.kind, 'result');
    if (cycleRes.value.kind !== 'result') throw new Error('expected result');
    assert.equal(cycleRes.value.result.spec.status, 'completed');
    assert.equal(gate.requests.length, 2);
    assert.equal(gate.getRequests.length, 1);

    // Verify persisted benchmark proof output matches evolution's responseBytes + responseSignature flow
    const artifactsDir = join(runRoot, 'fake-gate-e2e-run', 'artifacts');
    const names = await readdir(artifactsDir);
    const proofName = names.find(name => name.startsWith('benchmark-producer-') && name.endsWith('.proof.json'));
    assert.ok(proofName !== undefined, 'expected benchmark producer proof JSON');
    const proof = JSON.parse(await readFile(join(artifactsDir, proofName), 'utf8')) as {
      readonly output: { readonly name: string };
    };
    const benchOut = JSON.parse(await readFile(join(artifactsDir, proof.output.name), 'utf8')) as {
      readonly responseBytes: string;
      readonly responseSignature: string;
    };
    const decodedResp = JSON.parse(Buffer.from(benchOut.responseBytes, 'base64').toString('utf8')) as Record<string, unknown>;
    assert.equal(decodedResp.kind, 'benchmark_verdict');
    assert.equal(verifyBenchmarkVerdictSignature(benchSecret, decodedResp, benchOut.responseSignature), true);
  } finally {
    await gate.close();
    await f.cleanup();
  }
});
