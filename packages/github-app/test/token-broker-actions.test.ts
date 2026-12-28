import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  assertTokenScope,
  createGitHubRestTokenTransport,
  INSTALLATION_TOKEN_PROFILES,
  InstallationTokenBroker,
  SecretScrubber,
} from '../src/token-broker.js';
import {
  GitHubAppError,
  type InstallationTokenPermissions,
  type InstallationTokenProfile,
  type InstallationTokenRequest,
  type TenantIdentity,
} from '../src/types.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const NOW = 1_700_000_000;
const TENANT: TenantIdentity = {
  installationId: 42,
  repositoryId: 7,
  repositoryFullName: 'octocat/target',
  taskpackId: 'docs-sync',
};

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

describe('INSTALLATION_TOKEN_PROFILES actions profiles (T8b)', () => {
  it('defines frozen read_actions and dispatch_workflow profiles while preserving existing profiles', () => {
    assert.deepEqual(INSTALLATION_TOKEN_PROFILES.read_only, { contents: 'read', metadata: 'read' });
    assert.deepEqual(INSTALLATION_TOKEN_PROFILES.publish_pull_request, {
      contents: 'write',
      pull_requests: 'write',
      metadata: 'read',
    });
    assert.deepEqual(INSTALLATION_TOKEN_PROFILES.read_actions, { actions: 'read', metadata: 'read' });
    assert.deepEqual(INSTALLATION_TOKEN_PROFILES.dispatch_workflow, { actions: 'write', metadata: 'read' });
    assert.equal(Object.isFrozen(INSTALLATION_TOKEN_PROFILES), true);
    assert.equal(Object.isFrozen(INSTALLATION_TOKEN_PROFILES.read_actions), true);
    assert.equal(Object.isFrozen(INSTALLATION_TOKEN_PROFILES.dispatch_workflow), true);
  });

  it('mints read_actions and dispatch_workflow single-repo tokens via InstallationTokenBroker', async () => {
    const requests: InstallationTokenRequest[] = [];
    let counter = 0;
    const broker = new InstallationTokenBroker({
      appId: 1234,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async request => {
          requests.push(request);
          counter += 1;
          return {
            token: `ghs_${String(counter).padStart(2, '0')}${'a'.repeat(22)}`,
            expiresAtMs: (NOW + 3_600) * 1000,
          };
        },
      },
    });

    const readGrant = await broker.mint(TENANT, 'read_actions');
    assert.equal(readGrant.profile, 'read_actions');
    assert.equal(readGrant.repositoryId, TENANT.repositoryId);
    assert.deepEqual(requests[0]!.repositoryIds, [TENANT.repositoryId]);
    assert.deepEqual(requests[0]!.permissions, { actions: 'read', metadata: 'read' });
    assert.equal(Object.hasOwn(requests[0]!.permissions, 'contents'), false);
    assert.equal(Object.hasOwn(requests[0]!.permissions, 'pull_requests'), false);

    // Cached hit for read_actions
    const readGrantCached = await broker.mint(TENANT, 'read_actions');
    assert.equal(readGrantCached.token, readGrant.token);
    assert.equal(requests.length, 1);

    // Distinct cache slot for dispatch_workflow
    const dispatchGrant = await broker.mint(TENANT, 'dispatch_workflow');
    assert.equal(dispatchGrant.profile, 'dispatch_workflow');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]!.repositoryIds, [TENANT.repositoryId]);
    assert.deepEqual(requests[1]!.permissions, { actions: 'write', metadata: 'read' });
    assert.equal(Object.hasOwn(requests[1]!.permissions, 'contents'), false);
    assert.equal(Object.hasOwn(requests[1]!.permissions, 'pull_requests'), false);

    // Both minted tokens are registered in the broker scrubber
    assert.throws(
      () => broker.assertCleanArtifact({ leak: readGrant.token }),
      (error: GitHubAppError) => error.code === 'TOKEN_SECRET_LEAK_DETECTED',
    );
    assert.throws(
      () => broker.assertCleanArtifact({ leak: dispatchGrant.token }),
      (error: GitHubAppError) => error.code === 'TOKEN_SECRET_LEAK_DETECTED',
    );
  });

  it('mints dispatch_workflow over GitHub REST transport with exact least-privilege payload', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    let capturedPath: string | undefined;
    const mintedToken = `ghs_${'x'.repeat(28)}`;

    const { server, baseUrl } = await startServer((req, res) => {
      capturedPath = req.url ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          token: mintedToken,
          expires_at: new Date((NOW + 1800) * 1000).toISOString(),
        }));
      });
    });

    try {
      const transport = createGitHubRestTokenTransport({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        apiBaseUrl: baseUrl,
        nowSeconds: () => NOW,
      });
      const broker = new InstallationTokenBroker({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        transport,
        nowSeconds: () => NOW,
      });

      const grant = await broker.mint(TENANT, 'dispatch_workflow');
      assert.equal(grant.token, mintedToken);
      assert.equal(capturedPath, `/app/installations/${TENANT.installationId}/access_tokens`);
      assert.deepEqual(capturedBody, {
        repository_ids: [TENANT.repositoryId],
        permissions: { actions: 'write', metadata: 'read' },
      });
    } finally {
      await closeServer(server);
    }
  });

  it('surfaces scrubbed HTTP 422 detail and requested permissions without leaking JWTs or tokens', async () => {
    let capturedAuthHeader = '';
    const leakedToken = `ghs_${'z'.repeat(28)}`;

    const { server, baseUrl } = await startServer((req, res) => {
      capturedAuthHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const jwtValue = capturedAuthHeader.replace(/^Bearer\s+/i, '');
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: `The permissions requested are not granted to this installation. echo=${jwtValue} tok=${leakedToken}`,
      }));
    });

    try {
      const scrubber = new SecretScrubber();
      scrubber.register(leakedToken);
      const transport = createGitHubRestTokenTransport({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        apiBaseUrl: baseUrl,
        nowSeconds: () => NOW,
        scrubber,
      });
      const broker = new InstallationTokenBroker({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        transport,
        nowSeconds: () => NOW,
        scrubber,
      });
      const registeredBefore = [...scrubber.secretValues];

      await assert.rejects(
        broker.mint(TENANT, 'dispatch_workflow'),
        (error: GitHubAppError) => {
          assert.equal(error.code, 'TOKEN_BROKER_CONFIG_INVALID');
          assert.match(error.message, /HTTP 422 for installation 42/);
          assert.match(error.message, /permissions: actions=write, metadata=read/);
          assert.match(error.message, /The permissions requested are not granted to this installation\./);
          const jwtValue = capturedAuthHeader.replace(/^Bearer\s+/i, '');
          assert.ok(jwtValue.length > 20, 'expected captured App JWT');
          assert.equal(error.message.includes(jwtValue), false, 'must scrub App JWT from error message');
          assert.equal(error.message.includes(leakedToken), false, 'must scrub registered token from error message');
          return true;
        },
      );
      assert.deepEqual(
        [...scrubber.secretValues],
        registeredBefore,
        'must not accumulate per-request App JWTs in caller scrubber',
      );
    } finally {
      await closeServer(server);
    }
  });

  it('bounds oversized non-JSON HTTP error bodies when token minting fails', async () => {
    const oversizedBody = 'E'.repeat(10_000);
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(oversizedBody);
    });

    try {
      const transport = createGitHubRestTokenTransport({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        apiBaseUrl: baseUrl,
        nowSeconds: () => NOW,
      });
      const broker = new InstallationTokenBroker({
        appId: 1234,
        privateKeyPem: PRIVATE_KEY_PEM,
        transport,
        nowSeconds: () => NOW,
      });

      await assert.rejects(
        broker.mint(TENANT, 'read_actions'),
        (error: GitHubAppError) => {
          assert.equal(error.code, 'TOKEN_BROKER_CONFIG_INVALID');
          assert.match(error.message, /HTTP 502 for installation 42 \(permissions: actions=read, metadata=read\): E+\.\.\.$/);
          assert.ok(error.message.length < 700, `expected bounded error message, got ${error.message.length} chars`);
          return true;
        },
      );
    } finally {
      await closeServer(server);
    }
  });
});

describe('assertTokenScope least-privilege actions invariants (T8b)', () => {
  it('accepts all four fixed profiles including null-prototype permission objects', () => {
    for (const permissions of Object.values(INSTALLATION_TOKEN_PROFILES)) {
      assert.doesNotThrow(() => assertTokenScope({
        installationId: 1,
        repositoryIds: [7],
        permissions,
      }));
      const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, permissions) as InstallationTokenPermissions;
      assert.doesNotThrow(() => assertTokenScope({
        installationId: 1,
        repositoryIds: [7],
        permissions: nullProto,
      }));
    }
  });

  it('strictly rejects combining actions: write with contents: write or pull_requests: write', () => {
    const forbiddenCombos: InstallationTokenPermissions[] = [
      { actions: 'write', contents: 'write', metadata: 'read' },
      { actions: 'write', pull_requests: 'write', metadata: 'read' },
      { actions: 'write', contents: 'write', pull_requests: 'write', metadata: 'read' },
      { actions: 'write', contents: 'read', metadata: 'read' },
      { actions: 'write', pull_requests: 'read', metadata: 'read' },
      { actions: 'read', contents: 'read', metadata: 'read' },
      { actions: 'read', contents: 'write', pull_requests: 'write', metadata: 'read' },
      Object.assign(Object.create(null) as Record<string, unknown>, {
        actions: 'write',
        contents: 'write',
        metadata: 'read',
      }) as InstallationTokenPermissions,
    ];

    for (const permissions of forbiddenCombos) {
      assert.throws(
        () => assertTokenScope({ installationId: 1, repositoryIds: [7], permissions }),
        (error: GitHubAppError) => error.code === 'TOKEN_SCOPE_VIOLATION',
        `must reject ${JSON.stringify(permissions)}`,
      );
    }
  });

  it('rejects unknown actions values, metadata write, missing scope, and multi-repo/wildcard requests', () => {
    const invalidRequests: InstallationTokenRequest[] = [
      {
        installationId: 1,
        repositoryIds: [7],
        permissions: { actions: 'admin', metadata: 'read' } as unknown as InstallationTokenPermissions,
      },
      {
        installationId: 1,
        repositoryIds: [7],
        permissions: { actions: 'delete', metadata: 'read' } as unknown as InstallationTokenPermissions,
      },
      {
        installationId: 1,
        repositoryIds: [7],
        permissions: { actions: 'write', metadata: 'write' },
      },
      {
        installationId: 1,
        repositoryIds: [7],
        permissions: { metadata: 'read' },
      },
      {
        installationId: 1,
        repositoryIds: [7, 8],
        permissions: { actions: 'write', metadata: 'read' },
      },
      {
        installationId: 1,
        repositoryIds: [],
        permissions: { actions: 'read', metadata: 'read' },
      },
      {
        installationId: 1,
        repositoryIds: [0],
        permissions: { actions: 'write', metadata: 'read' },
      },
      {
        installationId: 1,
        repositoryIds: [-1],
        permissions: { actions: 'read', metadata: 'read' },
      },
    ];

    for (const req of invalidRequests) {
      assert.throws(
        () => assertTokenScope(req),
        (error: GitHubAppError) => error.code === 'TOKEN_SCOPE_VIOLATION',
        `must reject ${JSON.stringify(req)}`,
      );
    }
  });

  it('rejects unknown or prototype-chain profiles in InstallationTokenBroker.mint', async () => {
    const broker = new InstallationTokenBroker({
      appId: 1234,
      privateKeyPem: PRIVATE_KEY_PEM,
      nowSeconds: () => NOW,
      transport: {
        createInstallationToken: async () => {
          throw new Error('transport must not be called for invalid profile');
        },
      },
    });

    for (const badProfile of ['admin', 'toString', 'constructor', '__proto__', '']) {
      await assert.rejects(
        broker.mint(TENANT, badProfile as unknown as InstallationTokenProfile),
        (error: GitHubAppError) => error.code === 'TOKEN_SCOPE_VIOLATION',
      );
    }
  });
});
