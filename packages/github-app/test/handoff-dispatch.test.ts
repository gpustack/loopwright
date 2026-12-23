import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  computeRepairChainId,
  type SuiteHandoffPlan,
  type TaskpackSliceRecord,
  type TaskpackSuiteHandoffDeclaration,
} from '@loopwright/taskpack';
import {
  dispatchSuiteHandoffs,
  WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND,
  WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION,
} from '../src/handoff-dispatch.js';
import { assertCleanArtifact, InstallationTokenBroker, SecretScrubber } from '../src/token-broker.js';
import { GitHubAppError, type InstallationTokenRequest, type TenantIdentity } from '../src/types.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const NOW = 1_700_000_000;
const FIXED_ISO = '2026-12-23T12:00:00.000Z';
const MERGE_SHA = 'a'.repeat(40);
const REPO = 'octocat/runner';
const TENANT: TenantIdentity = {
  installationId: 99,
  repositoryId: 505,
  repositoryFullName: REPO,
  taskpackId: 'auto-sync',
};

interface RecordedDispatchRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>(resolve => {
    server.close(() => resolve());
  });
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', reject);
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function makePlan(overrides: Partial<SuiteHandoffPlan> = {}): SuiteHandoffPlan {
  const workflow = overrides.workflow ?? '.github/workflows/pack.yml';
  const chainId = overrides.chainId ?? computeRepairChainId(
    REPO,
    MERGE_SHA,
    workflow.startsWith('.github/workflows/') ? workflow : `.github/workflows/${workflow}`,
  );
  return {
    handoffId: 'pack-dispatch',
    on: 'pull_request.merged',
    domainId: 'backends',
    taskpackPath: '.auto-sync/taskpack.yaml',
    mode: 'workflow-dispatch',
    workflow,
    ref: 'main',
    staticInputs: { trigger_source: 'loopwright' },
    chainInputName: 'loopwright_chain',
    chainId,
    mergeCommitSha: MERGE_SHA,
    slices: [
      { arch: 'amd64', backend: 'cuda' },
      { arch: 'arm64', backend: 'cann' },
    ],
    ...overrides,
  };
}

describe('dispatchSuiteHandoffs (T8b)', () => {
  it('mints a dispatch_workflow token, dispatches 204 with loopwright_chain + slice inputs, and returns a clean receipt', async () => {
    const mintedToken = `ghs_${'z'.repeat(28)}`;
    const tokenRequests: InstallationTokenRequest[] = [];
    const broker = new InstallationTokenBroker({
      appId: 777,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async request => {
          tokenRequests.push(request);
          return { token: mintedToken, expiresAtMs: (NOW + 3_600) * 1000 };
        },
      },
    });

    const recorded: RecordedDispatchRequest[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readJsonBody(req).then(body => {
        recorded.push({
          method: req.method ?? '',
          path: req.url ?? '',
          authorization: req.headers.authorization,
          body,
        });
        res.writeHead(204);
        res.end();
      });
    });

    try {
      const plan = makePlan();
      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [plan],
        prNumber: 42,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'broker', broker, tenant: TENANT },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(tokenRequests.length, 1);
      assert.deepEqual(tokenRequests[0]!.permissions, { actions: 'write', metadata: 'read' });
      assert.deepEqual(tokenRequests[0]!.repositoryIds, [TENANT.repositoryId]);

      assert.equal(recorded.length, 2);
      for (const req of recorded) {
        assert.equal(req.method, 'POST');
        assert.equal(req.path, '/repos/octocat/runner/actions/workflows/pack.yml/dispatches');
        assert.equal(req.authorization, `Bearer ${mintedToken}`);
        assert.equal(req.body['ref'], 'main');
      }
      assert.deepEqual(recorded[0]!.body['inputs'], {
        trigger_source: 'loopwright',
        arch: 'amd64',
        backend: 'cuda',
        loopwright_chain: plan.chainId,
      });
      assert.deepEqual(recorded[1]!.body['inputs'], {
        trigger_source: 'loopwright',
        arch: 'arm64',
        backend: 'cann',
        loopwright_chain: plan.chainId,
      });

      assert.equal(receipts.length, 1);
      const receipt = receipts[0]!;
      assert.equal(receipt.version, WORKFLOW_DISPATCH_HANDOFF_RECEIPT_VERSION);
      assert.equal(receipt.kind, WORKFLOW_DISPATCH_HANDOFF_RECEIPT_KIND);
      assert.equal(receipt.handoffId, 'pack-dispatch');
      assert.equal(receipt.repository, REPO);
      assert.equal(receipt.workflow, '.github/workflows/pack.yml');
      assert.equal(receipt.ref, 'main');
      assert.equal(receipt.prNumber, 42);
      assert.equal(receipt.mergeCommitSha, MERGE_SHA);
      assert.equal(receipt.chainId, plan.chainId);
      assert.deepEqual(receipt.slices, [
        { arch: 'amd64', backend: 'cuda' },
        { arch: 'arm64', backend: 'cann' },
      ]);
      assert.equal(receipt.dispatchedCount, 2);
      assert.equal(receipt.status, 'dispatched');
      assert.equal(receipt.httpStatus, 204);
      assert.equal(receipt.dispatchedAtIso, FIXED_ISO);

      assert.equal(JSON.stringify(receipt).includes(mintedToken), false);
      assert.doesNotThrow(() => broker.assertCleanArtifact(receipt));
      assert.doesNotThrow(() => assertCleanArtifact(receipt));
    } finally {
      await closeServer(server);
    }
  });

  it('supports TaskpackSuiteHandoffDeclaration with explicit operator token, auto-computed chainId, and skips matrix-output', async () => {
    const operatorToken = `github_pat_${'q'.repeat(24)}`;
    const recorded: RecordedDispatchRequest[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readJsonBody(req).then(body => {
        recorded.push({
          method: req.method ?? '',
          path: req.url ?? '',
          authorization: req.headers.authorization,
          body,
        });
        res.writeHead(200);
        res.end();
      });
    });

    try {
      const dispatchDecl: TaskpackSuiteHandoffDeclaration = {
        id: 'pack-decl',
        on: 'pull_request.merged',
        domain: 'backends',
        mode: 'workflow-dispatch',
        workflow: 'pack.yml',
        chainInputName: 'custom_chain',
      };
      const matrixDecl: TaskpackSuiteHandoffDeclaration = {
        id: 'matrix-only',
        on: 'pull_request.merged',
        domain: 'backends',
        mode: 'matrix-output',
        chainInputName: 'loopwright_chain',
      };

      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [matrixDecl, dispatchDecl],
        prNumber: 7,
        mergeCommitSha: MERGE_SHA,
        defaultRef: 'release/v1',
        auth: { kind: 'token', token: operatorToken },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(receipts.length, 1);
      assert.equal(recorded.length, 1);
      const expectedChainId = computeRepairChainId(REPO, MERGE_SHA, '.github/workflows/pack.yml');
      assert.equal(receipts[0]!.chainId, expectedChainId);
      assert.equal(receipts[0]!.dispatchedCount, 1);
      assert.equal(receipts[0]!.status, 'dispatched');
      assert.equal(receipts[0]!.httpStatus, 200);
      assert.deepEqual(recorded[0]!.body, {
        ref: 'release/v1',
        inputs: { custom_chain: expectedChainId },
      });
      assert.equal(JSON.stringify(receipts[0]).includes(operatorToken), false);
    } finally {
      await closeServer(server);
    }
  });

  it('returns status unknown with exact request count === 1 on HTTP 500 and 502 (ZERO silent retries)', async () => {
    for (const statusCode of [500, 502] as const) {
      let requestCount = 0;
      const operatorToken = `ghs_${'m'.repeat(28)}`;
      const { server, baseUrl } = await startServer((req, res) => {
        requestCount += 1;
        req.resume();
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: `upstream failure echoing ${operatorToken}` }));
      });

      try {
        const plan = makePlan({ slices: [{ backend: 'cuda' }] });
        const receipts = await dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [plan],
          prNumber: 11,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'token', token: operatorToken },
          apiBaseUrl: baseUrl,
          now: () => new Date(FIXED_ISO),
        });

        assert.equal(requestCount, 1, `HTTP ${statusCode} must never retry`);
        assert.equal(receipts.length, 1);
        const receipt = receipts[0]!;
        assert.equal(receipt.status, 'unknown');
        assert.equal(receipt.httpStatus, statusCode);
        assert.equal(receipt.dispatchedCount, 0);
        assert.equal(JSON.stringify(receipt).includes(operatorToken), false);
      } finally {
        await closeServer(server);
      }
    }
  });

  it('returns status unknown with exact request count === 1 on socket timeout (ZERO silent retries)', async () => {
    let requestCount = 0;
    const { server, baseUrl } = await startServer(req => {
      requestCount += 1;
      req.resume();
      // Intentionally never respond so client hits timeoutMs.
    });

    try {
      const plan = makePlan({ slices: [{ backend: 'cuda' }] });
      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [plan],
        prNumber: 12,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'t'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        timeoutMs: 120,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(requestCount, 1, 'timed-out dispatch must never retry');
      assert.equal(receipts.length, 1);
      const receipt = receipts[0]!;
      assert.equal(receipt.status, 'unknown');
      assert.equal(receipt.httpStatus, null);
      assert.equal(receipt.dispatchedCount, 0);
    } finally {
      await closeServer(server);
    }
  });

  it('stops immediately on partial multi-slice 503 with exact dispatchedCount and zero retry', async () => {
    let requestCount = 0;
    const { server, baseUrl } = await startServer((req, res) => {
      requestCount += 1;
      req.resume();
      if (requestCount === 1) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Service Unavailable' }));
    });

    try {
      const plan = makePlan({
        slices: [{ backend: 'cuda' }, { backend: 'rocm' }, { backend: 'cann' }],
      });
      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [plan],
        prNumber: 13,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'p'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(requestCount, 2);
      assert.equal(receipts[0]!.status, 'unknown');
      assert.equal(receipts[0]!.httpStatus, 503);
      assert.equal(receipts[0]!.dispatchedCount, 1);
    } finally {
      await closeServer(server);
    }
  });

  it('returns status failed with scrubbed error detail on HTTP 403 and 422 without leaking tokens', async () => {
    for (const statusCode of [403, 422] as const) {
      let requestCount = 0;
      const mintedToken = `ghs_${'k'.repeat(28)}`;
      const broker = new InstallationTokenBroker({
        appId: 888,
        privateKeyPem: PRIVATE_KEY_PEM,
        nowSeconds: () => NOW,
        transport: {
          createInstallationToken: async () => ({
            token: mintedToken,
            expiresAtMs: (NOW + 3_600) * 1000,
          }),
        },
      });

      const { server, baseUrl } = await startServer((req, res) => {
        requestCount += 1;
        req.resume();
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: `Denied for token ${mintedToken} and encoded ${encodeURIComponent(mintedToken)}`,
        }));
      });

      try {
        const plan = makePlan({ slices: [{ backend: 'cuda' }] });
        const receipts = await dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [plan],
          prNumber: 14,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
          now: () => new Date(FIXED_ISO),
        });

        assert.equal(requestCount, 1);
        const receipt = receipts[0]!;
        assert.equal(receipt.status, 'failed');
        assert.equal(receipt.httpStatus, statusCode);
        assert.equal(receipt.dispatchedCount, 0);
        assert.equal(receipt.reason.includes(mintedToken), false);
        assert.equal(receipt.reason.includes(encodeURIComponent(mintedToken)), false);
        assert.doesNotThrow(() => broker.assertCleanArtifact(receipt));
      } finally {
        await closeServer(server);
      }
    }
  });

  it('scrubs registered secrets in staticInputs before sending and never follows redirects', async () => {
    const secretVal = 'super-secret-value-987654321';
    const scrubber = new SecretScrubber();
    scrubber.register(secretVal);

    const recorded: RecordedDispatchRequest[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readJsonBody(req).then(body => {
        recorded.push({
          method: req.method ?? '',
          path: req.url ?? '',
          authorization: req.headers.authorization,
          body,
        });
        if (recorded.length === 1) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(302, { Location: 'https://evil.example.test/steal' });
        res.end();
      });
    });

    try {
      const plan1 = makePlan({
        handoffId: 'scrub-check',
        staticInputs: { note: `prefix-${secretVal}-suffix` },
        slices: [{ backend: 'cuda' }],
      });
      const plan2 = makePlan({
        handoffId: 'redirect-check',
        slices: [{ backend: 'rocm' }],
      });

      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [plan1, plan2],
        prNumber: 15,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'r'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        scrubber,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(recorded.length, 2);
      const sentInputs = recorded[0]!.body['inputs'] as Record<string, string>;
      assert.equal(sentInputs['note']!.includes(secretVal), false);
      assert.equal(receipts[0]!.status, 'dispatched');
      assert.equal(receipts[1]!.status, 'unknown');
      assert.equal(receipts[1]!.httpStatus, 302);
    } finally {
      await closeServer(server);
    }
  });

  it('rejects > 256 slices, oversized input values, and invalid slices BEFORE any HTTP call or token mint', async () => {
    let httpCalls = 0;
    let mintCalls = 0;
    const broker = new InstallationTokenBroker({
      appId: 999,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async () => {
          mintCalls += 1;
          return { token: `ghs_${'n'.repeat(28)}`, expiresAtMs: (NOW + 3_600) * 1000 };
        },
      },
    });

    const { server, baseUrl } = await startServer((req, res) => {
      httpCalls += 1;
      req.resume();
      res.writeHead(204);
      res.end();
    });

    try {
      const tooManySlices: TaskpackSliceRecord[] = Array.from({ length: 257 }, (_, i) => ({
        backend: `b${i}`,
      }));

      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: tooManySlices })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
        }),
        (error: GitHubAppError) => error.code === 'ACTION_INPUT_INVALID' || error.code === 'TASKPACK_MANIFEST_INVALID',
      );

      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ staticInputs: { long_val: 'a'.repeat(257) }, slices: [{ backend: 'cuda' }] })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
        }),
        (error: GitHubAppError) => error.code === 'ACTION_INPUT_INVALID',
      );

      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: [{ backend: 'cuda; curl evil' }] })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
        }),
        (error: GitHubAppError) => error.code === 'TASKPACK_MANIFEST_INVALID',
      );

      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: [{ loopwright_chain: 'spoofed' }] })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
        }),
        (error: GitHubAppError) => error.code === 'ACTION_INPUT_INVALID',
      );

      // Tenant repository boundary mismatch fails before any mint or HTTP call
      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: [{ backend: 'cuda' }] })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: {
            kind: 'broker',
            broker,
            tenant: { ...TENANT, repositoryFullName: 'other/repo' },
          },
          apiBaseUrl: baseUrl,
        }),
        (error: GitHubAppError) => error.code === 'TENANT_BOUNDARY_VIOLATION',
      );

      // Non-loopback plain HTTP apiBaseUrl fails before any mint or HTTP call
      await assert.rejects(
        dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: [{ backend: 'cuda' }] })],
          prNumber: 20,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: 'http://api.github.com',
        }),
        (error: GitHubAppError) => error.code === 'ACTION_INPUT_INVALID',
      );

      assert.equal(httpCalls, 0, 'failed validation must never issue HTTP requests');
      assert.equal(mintCalls, 0, 'failed validation must never mint tokens');
    } finally {
      await closeServer(server);
    }
  });

  it('handles empty slice arrays with zero HTTP calls and accepts null-prototype input records', async () => {
    let httpCalls = 0;
    const { server, baseUrl } = await startServer((req, res) => {
      httpCalls += 1;
      req.resume();
      res.writeHead(204);
      res.end();
    });

    try {
      const emptySlicePlan = makePlan({ slices: [] });
      const emptyReceipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [emptySlicePlan],
        prNumber: 21,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'e'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });
      assert.equal(httpCalls, 0);
      assert.equal(emptyReceipts.length, 1);
      assert.equal(emptyReceipts[0]!.dispatchedCount, 0);
      assert.equal(emptyReceipts[0]!.status, 'dispatched');
      assert.equal(emptyReceipts[0]!.httpStatus, null);

      const nullProtoStatic = Object.assign(Object.create(null) as Record<string, string>, { source: 'ci' });
      const nullProtoSlice = Object.assign(Object.create(null) as Record<string, string>, { backend: 'cuda' });
      const nullProtoPlan = Object.assign(
        Object.create(null) as Record<string, unknown>,
        makePlan({ staticInputs: nullProtoStatic, slices: [nullProtoSlice] }),
      ) as unknown as SuiteHandoffPlan;

      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [nullProtoPlan],
        prNumber: 22,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'f'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });
      assert.equal(httpCalls, 1);
      assert.equal(receipts[0]!.status, 'dispatched');
      assert.equal(receipts[0]!.dispatchedCount, 1);
    } finally {
      await closeServer(server);
    }
  });

  it('supports explicit { handoff, slices } dispatch entries and maps pre-aborted signals to unknown without retry', async () => {
    const recorded: RecordedDispatchRequest[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readJsonBody(req).then(body => {
        recorded.push({
          method: req.method ?? '',
          path: req.url ?? '',
          authorization: req.headers.authorization,
          body,
        });
        res.writeHead(201);
        res.end();
      });
    });

    try {
      const decl: TaskpackSuiteHandoffDeclaration = {
        id: 'pack-entry',
        on: 'pull_request.merged',
        domain: 'backends',
        mode: 'workflow-dispatch',
        workflow: '.github/workflows/pack.yml',
        ref: 'main',
        staticInputs: { origin: 'suite' },
        chainInputName: 'loopwright_chain',
      };

      const receipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [{ handoff: decl, slices: [{ backend: 'musa' }] }],
        prNumber: 30,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'w'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(recorded.length, 1);
      assert.equal(receipts[0]!.status, 'dispatched');
      assert.equal(receipts[0]!.httpStatus, 201);
      assert.equal(receipts[0]!.dispatchedCount, 1);
      assert.equal((recorded[0]!.body['inputs'] as Record<string, string>)['backend'], 'musa');

      const controller = new AbortController();
      controller.abort(new Error('operator cancelled'));
      const abortedReceipts = await dispatchSuiteHandoffs({
        repository: REPO,
        handoffs: [{ handoff: decl, slices: [{ backend: 'cuda' }] }],
        prNumber: 31,
        mergeCommitSha: MERGE_SHA,
        auth: { kind: 'token', token: `ghs_${'w'.repeat(28)}` },
        apiBaseUrl: baseUrl,
        signal: controller.signal,
        now: () => new Date(FIXED_ISO),
      });

      assert.equal(recorded.length, 1, 'pre-aborted signal must not dispatch or retry');
      assert.equal(abortedReceipts[0]!.status, 'unknown');
      assert.equal(abortedReceipts[0]!.httpStatus, null);
      assert.equal(abortedReceipts[0]!.dispatchedCount, 0);
    } finally {
      await closeServer(server);
    }
  });

  it('S6: pre-validates post-scrub input lengths BEFORE minting tokens or dispatching any HTTP call', async () => {
    let httpCalls = 0;
    let mintCalls = 0;
    const broker = new InstallationTokenBroker({
      appId: 999,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async () => {
          mintCalls += 1;
          return { token: `ghs_${'s'.repeat(28)}`, expiresAtMs: (NOW + 3_600) * 1000 };
        },
      },
    });
    const { server, baseUrl } = await startServer((_req, res) => {
      httpCalls += 1;
      res.writeHead(204);
      res.end();
    });

    try {
      const scrubber = new SecretScrubber();
      // Register a short secret (6 chars) so replacing it with "[REDACTED]" (10 chars) expands
      // a 255-char value to 259 chars (> 256 limit) on slice #2 while slice #1 is short and valid.
      const shortSecret = 'sec123';
      scrubber.register(shortSecret);
      const nearLimitWithSecret = `${'a'.repeat(249)}${shortSecret}`; // raw length 255 <= 256; scrubbed length 259 > 256

      await assert.rejects(
        () => dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [
            makePlan({
              handoffId: 'pack-ok-first',
              slices: [{ backend: 'vllm', arch: 'amd64' }],
            }),
            makePlan({
              handoffId: 'pack-oversized-after-scrub',
              staticInputs: { note: nearLimitWithSecret },
              slices: [{ backend: 'sglang', arch: 'arm64' }],
            }),
          ],
          prNumber: 32,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: baseUrl,
          scrubber,
          now: () => new Date(FIXED_ISO),
        }),
        (err: unknown) => {
          assert.ok(err instanceof GitHubAppError);
          assert.equal(err.code, 'ACTION_INPUT_INVALID');
          assert.match(err.message, /exceeds 256 characters/);
          return true;
        },
      );

      assert.equal(mintCalls, 0, 'must not mint broker token when post-scrub input length exceeds 256');
      assert.equal(httpCalls, 0, 'must not dispatch target #1 before validating target #2 post-scrub length');
    } finally {
      await closeServer(server);
    }
  });

  it('Sum-8: rejects apiBaseUrl containing embedded credentials before token mint or HTTP call', async () => {
    let mintCalls = 0;
    let fetchCalls = 0;
    const broker = new InstallationTokenBroker({
      appId: 999,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async () => {
          mintCalls += 1;
          return { token: `ghs_${'c'.repeat(28)}`, expiresAtMs: (NOW + 3_600) * 1000 };
        },
      },
    });

    for (const badUrl of [
      'https://alice:super_secret_pw@api.github.com',
      'https://user_only@api.github.com',
      'http://bob:pass123@127.0.0.1:8080',
    ]) {
      await assert.rejects(
        () => dispatchSuiteHandoffs({
          repository: REPO,
          handoffs: [makePlan({ slices: [{ backend: 'vllm' }] })],
          prNumber: 40,
          mergeCommitSha: MERGE_SHA,
          auth: { kind: 'broker', broker, tenant: TENANT },
          apiBaseUrl: badUrl,
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response(null, { status: 204 });
          },
          now: () => new Date(FIXED_ISO),
        }),
        (err: unknown) => {
          assert.ok(err instanceof GitHubAppError);
          assert.equal(err.code, 'ACTION_INPUT_INVALID');
          assert.match(err.message, /must not contain credentials/);
          assert.equal(err.message.includes('super_secret_pw'), false);
          assert.equal(err.message.includes('pass123'), false);
          return true;
        },
      );
    }

    assert.equal(mintCalls, 0);
    assert.equal(fetchCalls, 0);
  });
});
