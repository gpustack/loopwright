import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  BucketMetricEntry,
  HardwareDiagnostics,
  HardwareProvenance,
  MetricsMap,
  StructuredFinding,
} from '@loopwright/core';
import {
  decodeBenchmarkBaseTreeBundle,
  signPayload,
  verifySignedPayload,
  type BenchmarkOutputArtifact,
  type BenchmarkRequest,
  type SignedBenchmarkVerdictReceipt,
} from '../src/index.js';
import { canonical } from '../src/schema.js';

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readAllBytes(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function makeDefaultHardwareProvenance(
  request: Pick<BenchmarkRequest, 'targetCellId' | 'targetHardware' | 'heldOutWorkloadId'>,
  overrides: Partial<HardwareProvenance> = {},
): HardwareProvenance {
  const workloadHex = sha256Hex(`fake-benchmark-gate:${request.heldOutWorkloadId}`);
  const topology = overrides.topology ?? request.targetHardware.topology;
  return {
    targetCellId: request.targetCellId,
    probeKind: 'synthetic_fixture',
    vendor: 'nvidia',
    deviceModel: 'Synthetic Fake Gate Device',
    accelerator: request.targetHardware.accelerator,
    isolationMode: request.targetHardware.isolationMode,
    deviceCount: request.targetHardware.deviceCount ?? 1,
    driverVersion: '560.35.03',
    runtimeVersion: 'cuda-12.6',
    ...(topology !== undefined ? { topology } : {}),
    workloadDigest: { algorithm: 'sha256', hex: workloadHex },
    clockLockMode: 'locked',
    ...overrides,
  };
}

export interface FakeBenchmarkGateContext {
  readonly request: BenchmarkRequest;
  /** 1-indexed POST poll count for this `request.operationId`. */
  readonly pollAttempt: number;
  /** 1-indexed total POST count across all operations handled by this server. */
  readonly totalPosts: number;
  /** All candidate/base-tree blobs staged via PUT keyed by lowercase SHA-256 hex. */
  readonly stagedBlobs: ReadonlyMap<string, Buffer>;
  /** Resolve a candidate file from staged PUT entries or the uploaded base-tree bundle. */
  getCandidateFile(name: string): Buffer | undefined;
  /** Register an output blob downloadable via GET `/v1/benchmark/jobs/:operationId/blobs/:sha256`. */
  registerOutputBlob(
    name: string,
    bytes: Uint8Array | string,
    mediaType?: string | null,
  ): BenchmarkOutputArtifact;
}

export interface FakeBenchmarkGateDecision {
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly reason?: string | null;
  readonly expiresAtMs?: string;
  readonly preemptionCount?: number;
  readonly retryablePreemption?: boolean;
  readonly detail?: string | null;
  readonly metrics?: MetricsMap;
  readonly findings?: readonly StructuredFinding[];
  readonly hardwareProvenance?: HardwareProvenance;
  readonly bucketMetrics?: readonly BucketMetricEntry[];
  readonly hardwareDiagnostics?: HardwareDiagnostics;
  readonly outputArtifacts?: readonly BenchmarkOutputArtifact[];
  readonly signingSecretOverride?: string;
  readonly httpStatusOverride?: number;
  readonly delayMs?: number;
}

export interface FakeBenchmarkGateOptions {
  readonly signingSecret: string;
  readonly bearerToken?: string | null;
  readonly host?: string;
  readonly port?: number;
  readonly defaultProbeKind?: 'physical' | 'synthetic_fixture';
  readonly outputBlobs?: ReadonlyMap<string, Uint8Array>;
  readonly evaluate?: (
    ctx: FakeBenchmarkGateContext,
  ) => FakeBenchmarkGateDecision | Promise<FakeBenchmarkGateDecision>;
}

export interface FakeBenchmarkGatePutRecord {
  readonly operationId: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface FakeBenchmarkGateGetRecord {
  readonly operationId: string;
  readonly sha256: string;
}

export interface FakeBenchmarkGateHandle {
  /** Base origin URL, e.g. `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** Full `benchmark-gate.v1` job endpoint URL (`${url}/v1/benchmark/jobs`). */
  readonly jobsUrl: string;
  readonly host: string;
  readonly port: number;
  readonly requests: readonly BenchmarkRequest[];
  readonly receipts: readonly SignedBenchmarkVerdictReceipt[];
  readonly stagedBlobs: ReadonlyMap<string, Buffer>;
  readonly putRequests: readonly FakeBenchmarkGatePutRecord[];
  readonly getRequests: readonly FakeBenchmarkGateGetRecord[];
  close(): Promise<void>;
}

const BLOB_PATH_RE = /^\/v1\/benchmark\/jobs\/([^/]+)\/blobs\/([0-9a-f]{64})$/;

/**
 * Minimal loopback-only `benchmark-gate.v1` HTTP test fixture.
 * Signs canonical `benchmark_verdict` JSON responses so both `@loopwright/controller`
 * (`BenchmarkGate`) and `@loopwright/evolution` (`verifyBenchmarkVerdictSignature`) verify
 * receipts without requiring a relay server or hardware worker.
 */
export async function startFakeBenchmarkGate(
  options: FakeBenchmarkGateOptions,
): Promise<FakeBenchmarkGateHandle> {
  const host = options.host ?? '127.0.0.1';
  const expectedBearer = options.bearerToken ?? null;
  const stagedBlobs = new Map<string, Buffer>();
  const opOutputBlobs = new Map<string, Map<string, Buffer>>();
  const pollCounts = new Map<string, number>();
  const requests: BenchmarkRequest[] = [];
  const receipts: SignedBenchmarkVerdictReceipt[] = [];
  const putRequests: FakeBenchmarkGatePutRecord[] = [];
  const getRequests: FakeBenchmarkGateGetRecord[] = [];
  let totalPosts = 0;

  const isAuthorized = (req: IncomingMessage): boolean => {
    if (expectedBearer === null) return true;
    return req.headers.authorization === `Bearer ${expectedBearer}`;
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const parsedUrl = new URL(req.url ?? '/', `http://${host}`);
      if (!isAuthorized(req)) {
        req.resume();
        res.writeHead(401, { 'content-type': 'text/plain', connection: 'close' }).end('unauthorized');
        return;
      }

      const blobMatch = BLOB_PATH_RE.exec(parsedUrl.pathname);
      if (blobMatch !== null) {
        const operationId = decodeURIComponent(blobMatch[1]!);
        const sha = blobMatch[2]!;
        const sigHeader = req.headers['x-loopwright-signature'];

        if (req.method === 'PUT') {
          const headerSha = req.headers['x-loopwright-blob-sha256'];
          const headerLen = req.headers['x-loopwright-blob-length'];
          if (
            typeof headerSha !== 'string'
            || headerSha !== sha
            || typeof headerLen !== 'string'
            || !/^(?:0|[1-9][0-9]*)$/.test(headerLen)
            || typeof sigHeader !== 'string'
            || !verifySignedPayload(options.signingSecret, `PUT\n${operationId}\n${sha}\n${headerLen}`, sigHeader)
          ) {
            req.resume();
            res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end('invalid put signature');
            return;
          }
          const body = await readAllBytes(req);
          if (String(body.byteLength) !== headerLen || sha256Hex(body) !== sha) {
            res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' }).end('blob digest mismatch');
            return;
          }
          stagedBlobs.set(sha, body);
          putRequests.push({ operationId, sha256: sha, byteLength: body.byteLength });
          res.writeHead(201, { connection: 'close' }).end();
          return;
        }

        if (req.method === 'GET') {
          if (
            typeof sigHeader !== 'string'
            || !verifySignedPayload(options.signingSecret, `GET\n${operationId}\n${sha}`, sigHeader)
          ) {
            res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end('invalid get signature');
            return;
          }
          getRequests.push({ operationId, sha256: sha });
          const opBlob = opOutputBlobs.get(operationId)?.get(sha);
          const sharedBlob = options.outputBlobs?.get(sha);
          const payload = opBlob ?? (sharedBlob !== undefined ? Buffer.from(sharedBlob) : undefined);
          if (payload === undefined) {
            res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' }).end('blob not found');
            return;
          }
          const blobSig = signPayload(
            options.signingSecret,
            `BLOB\n${operationId}\n${sha}\n${String(payload.byteLength)}`,
          );
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.byteLength),
            'x-loopwright-blob-sha256': sha,
            'x-loopwright-blob-length': String(payload.byteLength),
            'x-loopwright-signature': blobSig,
            connection: 'close',
          });
          res.end(payload);
          return;
        }

        res.writeHead(405, { 'content-type': 'text/plain', connection: 'close' }).end('method not allowed');
        return;
      }

      if (req.method === 'POST' && parsedUrl.pathname === '/v1/benchmark/jobs') {
        const body = await readAllBytes(req);
        const sigHeader = req.headers['x-loopwright-signature'];
        if (
          typeof sigHeader !== 'string'
          || !verifySignedPayload(options.signingSecret, body, sigHeader)
        ) {
          res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end('invalid post signature');
          return;
        }

        const request = JSON.parse(body.toString('utf8')) as BenchmarkRequest;
        requests.push(request);
        totalPosts += 1;
        const pollAttempt = (pollCounts.get(request.operationId) ?? 0) + 1;
        pollCounts.set(request.operationId, pollAttempt);

        let decodedBaseTree: Map<string, Buffer> | null = null;
        const ctx: FakeBenchmarkGateContext = {
          request,
          pollAttempt,
          totalPosts,
          stagedBlobs,
          getCandidateFile(name: string): Buffer | undefined {
            const direct = request.candidateArtifacts.entries.find(item => item.name === name);
            if (direct !== undefined) {
              return stagedBlobs.get(direct.digest.hex);
            }
            if (request.candidateArtifacts.deleted.includes(name)) {
              return undefined;
            }
            const bundle = request.candidateArtifacts.baseTreeBundle;
            if (bundle === undefined) return undefined;
            if (decodedBaseTree === null) {
              decodedBaseTree = new Map<string, Buffer>();
              const bundleBytes = stagedBlobs.get(bundle.digest.hex);
              if (bundleBytes !== undefined) {
                for (const entry of decodeBenchmarkBaseTreeBundle(bundleBytes)) {
                  decodedBaseTree.set(entry.name, Buffer.from(entry.bytes));
                }
              }
            }
            return decodedBaseTree.get(name);
          },
          registerOutputBlob(
            name: string,
            bytes: Uint8Array | string,
            mediaType?: string | null,
          ): BenchmarkOutputArtifact {
            const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
            const hex = sha256Hex(buf);
            let opMap = opOutputBlobs.get(request.operationId);
            if (opMap === undefined) {
              opMap = new Map<string, Buffer>();
              opOutputBlobs.set(request.operationId, opMap);
            }
            opMap.set(hex, buf);
            return {
              name,
              digest: { algorithm: 'sha256', hex },
              byteLength: buf.byteLength,
              ...(mediaType !== undefined ? { mediaType } : {}),
            };
          },
        };

        const decision: FakeBenchmarkGateDecision = options.evaluate !== undefined
          ? await options.evaluate(ctx)
          : { status: 'approved', metrics: { latency_us_p50: 42.5 } };

        if (decision.delayMs !== undefined && decision.delayMs > 0) {
          await new Promise<void>(resolve => setTimeout(resolve, decision.delayMs));
        }
        if (decision.httpStatusOverride !== undefined && decision.httpStatusOverride !== 200) {
          res.writeHead(decision.httpStatusOverride, { 'content-type': 'text/plain', connection: 'close' }).end('override');
          return;
        }

        const hardwareProvenance = decision.hardwareProvenance
          ?? (decision.status === 'approved'
            ? makeDefaultHardwareProvenance(request, {
                probeKind: options.defaultProbeKind ?? 'synthetic_fixture',
              })
            : undefined);

        const verdictBody: Record<string, unknown> = {
          version: 1,
          kind: 'benchmark_verdict',
          storeId: request.storeId,
          runId: request.runId,
          lockHash: request.lockHash,
          operationId: request.operationId,
          dispatchId: request.dispatchId,
          dispatchGeneration: request.dispatchGeneration,
          gateId: request.gateId,
          checkId: request.checkId,
          candidateDigest: request.candidateDigest,
          status: decision.status,
          reason: decision.reason !== undefined
            ? decision.reason
            : decision.status === 'pending' || decision.status === 'approved'
              ? null
              : 'benchmark_denied',
          expiresAtMs: decision.expiresAtMs ?? String(Date.now() + 600_000),
          preemptionCount: decision.preemptionCount ?? 0,
          ...(decision.retryablePreemption !== undefined ? { retryablePreemption: decision.retryablePreemption } : {}),
          ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
          ...(decision.metrics !== undefined ? { metrics: decision.metrics } : {}),
          ...(decision.findings !== undefined ? { findings: decision.findings } : {}),
          ...(hardwareProvenance !== undefined ? { hardwareProvenance } : {}),
          ...(decision.bucketMetrics !== undefined ? { bucketMetrics: decision.bucketMetrics } : {}),
          ...(decision.hardwareDiagnostics !== undefined ? { hardwareDiagnostics: decision.hardwareDiagnostics } : {}),
          ...(decision.outputArtifacts !== undefined ? { outputArtifacts: decision.outputArtifacts } : {}),
        };

        const canonicalBody = canonical(verdictBody);
        const responseBytes = Buffer.from(canonicalBody, 'utf8');
        const signingSecret = decision.signingSecretOverride ?? options.signingSecret;
        const signature = signPayload(signingSecret, responseBytes);

        receipts.push({
          ...verdictBody,
          signature,
        } as unknown as SignedBenchmarkVerdictReceipt);

        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(responseBytes.byteLength),
          'x-loopwright-signature': signature,
          connection: 'close',
        });
        res.end(responseBytes);
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' }).end('not found');
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'content-type': 'text/plain', connection: 'close' }).end(message);
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const url = `http://${host}:${String(addr.port)}`;

  return {
    url,
    jobsUrl: `${url}/v1/benchmark/jobs`,
    host,
    port: addr.port,
    requests,
    receipts,
    stagedBlobs,
    putRequests,
    getRequests,
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close(err => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
