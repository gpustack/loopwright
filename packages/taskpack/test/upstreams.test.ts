import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type * as https from 'node:https';
import { mkdtemp, rm, stat, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { GuardedDnsLookupFn } from '@loopwright/agent-pi/web';
import { SecretScrubber } from '../src/scrubber.js';
import { TaskpackError } from '../src/types.js';
import { validateTaskpackV2Manifest, type Json } from '../src/schema.js';
import {
  applyUpstreamGroups,
  checkManagedPrMatchesDiscoveredState,
  compareStrictSemver,
  compareVersionTags,
  discoverTaskpackUpstreams,
  discoverTaskpackUpstreamsV2,
  extractJsonVersionPath,
  fetchBoundedText,
  findOpenManagedPullRequest,
  formatUpstreamSummary,
  readObservedUpstreamSnapshot,
  writeObservedUpstreamSnapshot,
} from '../src/upstreams.js';

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

describe('upstreams.ts: injectable auth, SemVer tuple sorting, and lockstep groups', () => {
  it('supports injectable async githubToken / authHeaders and numeric SemVer tuple sorting on github-release', async () => {
    assert.ok(compareVersionTags('v10.0.0', 'v9.0.0') > 0);
    assert.ok(compareVersionTags('v1.2.0', 'v1.2.0-rc.1') > 0);
    assert.equal(compareStrictSemver('2.0.0', '10.0.0'), -1);

    const seenAuthHeaders: string[] = [];
    const seenCustomHeaders: string[] = [];
    const server = await startServer((req, res) => {
      if (typeof req.headers['authorization'] === 'string') {
        seenAuthHeaders.push(req.headers['authorization']);
      }
      if (typeof req.headers['x-custom-auth'] === 'string') {
        seenCustomHeaders.push(req.headers['x-custom-auth']);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/repos/octo/tool/releases/latest') {
        // Latest release is a prerelease tag, forcing fallback to /releases?per_page=30 SemVer selection
        res.end(JSON.stringify({ tag_name: 'v11.0.0-rc.1', prerelease: false }));
        return;
      }
      if (req.url === '/repos/octo/tool/releases?per_page=30') {
        res.end(JSON.stringify([
          { tag_name: 'v9.0.0', prerelease: false, draft: false },
          { tag_name: 'v10.0.0', prerelease: false, draft: false },
          { tag_name: 'v11.0.0-rc.1', prerelease: false, draft: false },
        ]));
        return;
      }
      res.end('{}');
    });

    try {
      const manifest = validateTaskpackV2Manifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'upstream-semver' },
        spec: {
          goal: { candidate: 'Sync', noChange: 'Verify' },
          scope: { writable: ['docs/**'], protected: [] },
          upstreams: [
            {
              id: 'tool',
              kind: 'github-release',
              source: 'octo/tool',
              watchedPaths: ['docs/tool.md'],
              allowPrerelease: false,
            },
          ],
          verification: { localChecks: [], externalGates: [] },
        },
      } as Json);

      const result = await discoverTaskpackUpstreamsV2(manifest, {
        apiBaseUrl: server.url,
        githubToken: async () => 'tok_injected_1234567890',
        authHeaders: async () => ({ 'x-custom-auth': 'custom-val' }),
        baselineVersions: { tool: 'v9.0.0' },
      });

      assert.equal(result.disposition, 'candidate');
      assert.equal(result.records[0]?.version, 'v10.0.0');
      assert.equal(result.records[0]?.status, 'available');
      assert.ok(seenAuthHeaders.includes('Bearer tok_injected_1234567890'));
      assert.ok(seenCustomHeaders.includes('custom-val'));
    } finally {
      await server.close();
    }
  });

  it('traverses versionPath safely, holds back lockstep mismatches, and refuses prototype keys', async () => {
    assert.equal(extractJsonVersionPath({ a: { b: ['1.2.3'] } }, '$.a.b[0]'), '1.2.3');
    assert.throws(
      () => extractJsonVersionPath({ a: 1 }, '__proto__.polluted'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
    );

    const grouped = applyUpstreamGroups(
      [
        { upstreamId: 'a', status: 'available', version: '2.0.0', currentVersion: '1.0.0' },
        { upstreamId: 'b', status: 'up_to_date', version: '1.0.0', currentVersion: '1.0.0' },
      ],
      [{ id: 'pair', members: ['a', 'b'], policy: 'lockstep' }],
    );
    assert.equal(grouped[0]?.status, 'held_back');
    assert.equal(grouped[0]?.version, '1.0.0');
    assert.equal(grouped[0]?.targetVersion, '2.0.0');
    assert.equal(grouped[1]?.status, 'held_back');

    const emptyManifest = validateTaskpackV2Manifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'empty-upstreams' },
      spec: {
        goal: { candidate: 'Sync', noChange: 'Verify' },
        scope: { writable: ['docs/**'], protected: [] },
        verification: { localChecks: [], externalGates: [] },
      },
    } as Json);
    assert.deepEqual(await discoverTaskpackUpstreams(emptyManifest), []);

    await assert.rejects(
      findOpenManagedPullRequest({
        apiBaseUrl: 'https://api.example.test',
        repositoryFullName: 'octo/tool',
        targetBranch: 'main',
        headBranchPrefix: 'lw/',
        fetchImpl: async () => new Response(
          JSON.stringify(Array.from({ length: 100 }, (_, idx) => ({
            number: idx + 1,
            html_url: `https://example.test/pull/${idx + 1}`,
            head: { ref: `feature/${idx}`, sha: 'a'.repeat(40), repo: { full_name: 'octo/tool', fork: false } },
            base: { ref: 'main', sha: 'b'.repeat(40) },
            title: 'other',
          }))),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
    );

    let bodyReadCalled = false;
    await assert.rejects(
      fetchBoundedText(
        'https://api.example.test/oversized',
        (async () => ({
          status: 200,
          ok: true,
          headers: new Headers({ 'content-length': '2097152' }),
          body: null,
          arrayBuffer: async () => {
            bodyReadCalled = true;
            return new ArrayBuffer(0);
          },
          text: async () => {
            bodyReadCalled = true;
            return '';
          },
        })) as unknown as typeof globalThis.fetch,
        {},
        5_000,
        new SecretScrubber(),
      ),
      (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
    );
    assert.equal(bodyReadCalled, false, 'oversized Content-Length must reject before reading body');

    for (const badProposalPath of ['/etc/passwd', 'docs\\proposal.json', 'a:b/proposal.json']) {
      const matched = await checkManagedPrMatchesDiscoveredState({
        openManagedPr: {
          number: 1,
          htmlUrl: 'https://example.test/pull/1',
          headRef: 'lw/main',
          headSha: 'a'.repeat(40),
          baseRef: 'main',
          baseSha: 'b'.repeat(40),
          title: 'sync',
          body: null,
        },
        manifest: {
          ...emptyManifest,
          spec: {
            ...emptyManifest.spec,
            proposal: { path: badProposalPath, requiredFields: ['version'], schemaVersion: 1 },
          },
        },
        records: [{ upstreamId: 'u1', status: 'available', version: '1.0.0' }],
        repositoryRoot: '/nonexistent',
        repositoryFullName: 'octo/tool',
      });
      assert.equal(matched, false, `unnormalized proposal path "${badProposalPath}" must return false`);
    }
  });
});

function createLoopbackHttpsProxyRequestImpl(localPort: number): typeof https.request {
  return ((options: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
    const lookupFn = options.lookup;
    if (typeof lookupFn === 'function') {
      const host = String(options.hostname ?? '');
      return httpRequest({
        protocol: 'http:',
        hostname: host,
        port: localPort,
        path: options.path,
        method: options.method,
        headers: options.headers,
        agent: false,
        lookup: (
          _h: string,
          opts: unknown,
          done: (err: NodeJS.ErrnoException | null, addressOrList: unknown, family?: number) => void,
        ) => {
          lookupFn(host, { all: true }, (err) => {
            if (err) {
              done(err, '');
              return;
            }
            const wantsAll = typeof opts === 'object' && opts !== null && (opts as { all?: unknown }).all === true;
            if (wantsAll) {
              done(null, [{ address: '127.0.0.1', family: 4 }]);
            } else {
              done(null, '127.0.0.1', 4);
            }
          });
        },
      } as https.RequestOptions, cb);
    }
    throw new Error('expected guarded lookup function');
  }) as unknown as typeof https.request;
}

describe('upstreams.ts: T5 git-file and http-page discovery with observed snapshots', () => {
  it('discovers DTK-style git-file Markdown table, records commit+blob SHA, stages diff, and refuses symlink/submodule/dir', async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), 'lw-t5-gitfile-'));
    try {
      const blobSha1 = '1'.repeat(40);
      const blobSha2 = '2'.repeat(40);
      const commitSha1 = 'a'.repeat(40);
      const commitSha2 = 'b'.repeat(40);
      const mdV1 = [
        '| 框架 | 版本号 | 适用硬件 | 网卡类型 | 推荐镜像 |',
        '| --- | --- | --- | --- | --- |',
        '| vLLM | 0.28.1 | BW1000 | mlx | `harbor.example/vllm:0.28.1-dtk2610` |',
        '| SGLang | 0.5.18 | BW1000 | mlx | `harbor.example/sglang:0.5.18-dtk26041` |',
      ].join('\n');
      const mdV2 = [
        '| 框架 | 版本号 | 适用硬件 | 网卡类型 | 推荐镜像 |',
        '| --- | --- | --- | --- | --- |',
        '| vLLM | 0.29.0 | BW1000 | mlx | `harbor.example/vllm:0.29.0-dtk2610` |',
        '| SGLang | 0.5.18 | BW1000 | mlx | `harbor.example/sglang:0.5.18-dtk26041` |',
      ].join('\n');

      let activeContent = mdV1;
      let activeBlob = blobSha1;
      let activeCommit = commitSha1;
      let activeType = 'file';
      let directoryMode = false;

      const server = await startServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url?.startsWith('/repos/HYGON-AI/inference-cookbook-das/contents/docs/model-deployment/docker_images.md')) {
          if (directoryMode) {
            res.end(JSON.stringify([{ name: 'a.md', type: 'file' }]));
            return;
          }
          const buf = Buffer.from(activeContent, 'utf8');
          res.end(JSON.stringify({
            type: activeType,
            size: buf.byteLength,
            sha: activeBlob,
            encoding: 'base64',
            content: buf.toString('base64'),
          }));
          return;
        }
        if (req.url?.startsWith('/repos/HYGON-AI/inference-cookbook-das/commits?')) {
          res.end(JSON.stringify([{ sha: activeCommit }]));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });

      try {
        const manifest = validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'dtk-sync' },
          spec: {
            goal: { candidate: 'Sync DTK images.', noChange: 'Up to date.' },
            scope: { writable: ['docs/**'], protected: [] },
            upstreams: [{
              id: 'hygon-dtk-images',
              kind: 'git-file',
              source: 'HYGON-AI/inference-cookbook-das',
              ref: 'main',
              filePath: 'docs/model-deployment/docker_images.md',
              extract: {
                mode: 'markdown-table',
                headerContains: ['框架', '版本号', '推荐镜像'],
                columns: ['框架', '版本号', '推荐镜像'],
              },
              watchedPaths: ['docs'],
            }],
            verification: { localChecks: [], externalGates: [] },
          },
        }, { controlRoot: '.ops' });
        // Initial fetch persists snapshot
        const run1 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          writeObservedSnapshots: true,
          apiBaseUrl: server.url,
        });
        assert.equal(run1.disposition, 'candidate');
        const r1 = run1.records[0]!;
        assert.equal(r1.status, 'available');
        assert.match(r1.version ?? '', /^sha256:[0-9a-f]{64}$/);
        assert.equal(r1.metadata?.['commitSha'], commitSha1);
        assert.equal(r1.metadata?.['blobSha'], blobSha1);
        assert.equal(r1.metadata?.['canonicalHash'], r1.version);

        const snapPath = join(repoRoot, '.ops', 'observed', 'hygon-dtk-images.json');
        const snapStat = await stat(snapPath);
        assert.equal(snapStat.mode & 0o777, 0o600);
        const saved = await readObservedUpstreamSnapshot(repoRoot, '.ops', 'hygon-dtk-images');
        assert.equal(saved?.canonicalSha256, r1.version);

        // Identical content -> no_change
        const run2 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          writeObservedSnapshots: true,
          apiBaseUrl: server.url,
        });
        assert.equal(run2.disposition, 'no_change');
        assert.equal(run2.records[0]!.status, 'up_to_date');

        // Updated vLLM version -> available with bounded old-vs-new diff
        activeContent = mdV2;
        activeBlob = blobSha2;
        activeCommit = commitSha2;
        const run3 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          writeObservedSnapshots: true,
          apiBaseUrl: server.url,
        });
        assert.equal(run3.disposition, 'candidate');
        const r3 = run3.records[0]!;
        assert.equal(r3.status, 'available');
        assert.notEqual(r3.version, r1.version);
        assert.equal(r3.metadata?.['commitSha'], commitSha2);
        assert.equal(r3.metadata?.['blobSha'], blobSha2);
        const diff = r3.metadata?.['diff'] as { added: string[]; removed: string[]; addedCount: number; removedCount: number };
        assert.equal(diff.addedCount, 1);
        assert.equal(diff.removedCount, 1);
        assert.ok(diff.removed[0]!.includes('0.28.1'));
        assert.ok(diff.added[0]!.includes('0.29.0'));
        const summary = formatUpstreamSummary(run3.records, manifest.spec.upstreams);
        assert.ok(summary.includes('diff=+1/-1'));
        assert.ok(summary.includes('0.28.1'));
        assert.ok(summary.includes('0.29.0'));

        // Refuses symlink, submodule, and directory listing
        for (const badType of ['symlink', 'submodule'] as const) {
          activeType = badType;
          const badRun = await discoverTaskpackUpstreams(manifest, {
            repositoryRoot: repoRoot,
            controlRoot: '.ops',
            apiBaseUrl: server.url,
          });
          assert.equal(badRun[0]!.status, 'failed');
          assert.ok((badRun[0]!.reason ?? '').includes(badType));
        }
        activeType = 'file';
        directoryMode = true;
        const dirRun = await discoverTaskpackUpstreams(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          apiBaseUrl: server.url,
        });
        assert.equal(dirRun[0]!.status, 'failed');
        assert.ok((dirRun[0]!.reason ?? '').includes('directory'));
      } finally {
        await server.close();
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('discovers PPU-style http-page HTML ignoring volatile chrome, stages diffs, blocks SSRF, and rejects tampered snapshot symlinks', async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), 'lw-t5-httppage-'));
    try {
      const renderPpuHtml = (opts: { trid: string; nonce: string; sglangVersion: string; imageTag: string }): string => `
<!doctype html>
<html>
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head>
<body>
  <nav class="nav-${opts.trid}">Header Nav</nav>
  <script nonce="${opts.nonce}">
    window.exparams = "trid=${opts.trid}";
    window.__SSR__ = "<table><tr><td>escaped1</td></tr></table><table><tr><td>escaped2</td></tr></table>";
  </script>
  <h2>Images</h2>
  <table class="tbl-${opts.trid}" data-spm="123">
    <tbody>
      <tr><td>Image type</td><td>Image&nbsp;address</td><td>SGLang version</td></tr>
      <tr><td>PPU</td><td>egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun/inference-xpu-pytorch-opt:${opts.imageTag}</td><td>${opts.sglangVersion}</td></tr>
      <tr><td>Scheduler</td><td>egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun/scheduler:v0.1.0-6f41c2e-20260917</td><td>Not applicable</td></tr>
    </tbody>
  </table>
  <h2>Supported instances</h2>
  <table><tr><td>Zhenwu PPU chip</td><td>Instance name</td><td>Support status</td></tr><tr><td>M890</td><td>efg3.GP9A</td><td>Supported</td></tr></table>
  <footer id="foot-${opts.trid}">Footer</footer>
</body>
</html>`;

      let currentHtml = renderPpuHtml({
        trid: 'aaa111',
        nonce: 'n1',
        sglangVersion: 'v0.5.17',
        imageTag: 'v0.5.17_8ee0e46bd4_20261019_195235',
      });
      const server = await startServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
        res.end(currentHtml);
      });
      try {
        const port = Number(new URL(server.url).port);

        const publicLookup: GuardedDnsLookupFn = (_host, _opts, cb) => {
          cb(null, [{ address: '93.184.216.34', family: 4 }]);
        };
        const privateLookup: GuardedDnsLookupFn = (_host, _opts, cb) => {
          cb(null, [{ address: '100.100.100.200', family: 4 }]);
        };
        const requestImpl = createLoopbackHttpsProxyRequestImpl(port);

        const manifest = validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'ppu-sync' },
          spec: {
            goal: { candidate: 'Sync PPU images.', noChange: 'Up to date.' },
            scope: { writable: ['docs/**'], protected: [] },
            upstreams: [{
              id: 'alibaba-ppu-sglang-images',
              kind: 'http-page',
              source: 'https://help.aliyun.com/en/document_detail/3172891.html',
              extract: {
                mode: 'html-table',
                afterHeading: 'Images',
                headerContains: ['Image type', 'Image address', 'SGLang version'],
                columns: ['Image type', 'Image address', 'SGLang version'],
              },
              watchedPaths: ['docs'],
            }],
            verification: { localChecks: [], externalGates: [] },
          },
        }, { controlRoot: '.ops' });
        const run1 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          writeObservedSnapshots: true,
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run1.disposition, 'candidate');
        const v1 = run1.records[0]!.version!;
        assert.match(v1, /^sha256:[0-9a-f]{64}$/);

        // Volatile script trace ID, nonce, class, nav, footer, and &nbsp; -> no_change
        currentHtml = renderPpuHtml({
          trid: 'zzz999',
          nonce: 'n2',
          sglangVersion: 'v0.5.17',
          imageTag: 'v0.5.17_8ee0e46bd4_20261019_195235',
        });
        const run2 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run2.disposition, 'no_change');
        assert.equal(run2.records[0]!.status, 'up_to_date');
        assert.equal(run2.records[0]!.version, v1);

        // Actual table cell change -> available with old-vs-new diff
        currentHtml = renderPpuHtml({
          trid: 'mmm555',
          nonce: 'n3',
          sglangVersion: 'v0.5.18',
          imageTag: 'v0.5.18_9ff0e46bd4_20261101_120000',
        });
        const run3 = await discoverTaskpackUpstreamsV2(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run3.disposition, 'candidate');
        const r3 = run3.records[0]!;
        assert.match(r3.version ?? '', /^sha256:[0-9a-f]{64}$/);
        assert.notEqual(r3.version, v1);
        const diff = r3.metadata?.['diff'] as { added: string[]; removed: string[]; addedCount: number; removedCount: number };
        assert.equal(diff.addedCount, 1);
        assert.equal(diff.removedCount, 1);
        assert.ok(diff.removed[0]!.includes('v0.5.17'));
        assert.ok(diff.added[0]!.includes('v0.5.18'));

        // SSRF blocked for private/metadata DNS IP (100.100.100.200)
        const ssrfRun = await discoverTaskpackUpstreams(manifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          ignoreEnvProxy: true,
          lookupImpl: privateLookup,
          requestImpl,
        });
        assert.equal(ssrfRun[0]!.status, 'failed');
        assert.ok((ssrfRun[0]!.reason ?? '').includes('SSRF_ADDRESS_BLOCKED'));

        // SSRF blocked for IP-literal URL without opening socket
        let socketOpened = false;
        const ipLiteralManifest = validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'ssrf-ip' },
          spec: {
            goal: { candidate: 'Check.', noChange: 'Check.' },
            scope: { writable: ['docs/**'], protected: [] },
            upstreams: [{
              id: 'ip-up',
              kind: 'http-page',
              source: 'https://169.254.169.254/latest/meta-data/',
              extract: { mode: 'raw' },
              watchedPaths: ['docs'],
            }],
            verification: { localChecks: [], externalGates: [] },
          },
        });
        const ipRun = await discoverTaskpackUpstreams(ipLiteralManifest, {
          ignoreEnvProxy: true,
          requestImpl: (() => {
            socketOpened = true;
            throw new Error('must not open socket');
          }) as unknown as typeof https.request,
        });
        assert.equal(ipRun[0]!.status, 'failed');
        assert.equal(socketOpened, false);
        assert.ok((ipRun[0]!.reason ?? '').includes('SSRF_ADDRESS_BLOCKED'));

        // Symlink at observed/<id>.json fails closed
        const symRepo = await mkdtemp(join(tmpdir(), 'lw-t5-sym-'));
        try {
          await mkdir(join(symRepo, '.ops', 'observed'), { recursive: true });
          await symlink('/etc/hosts', join(symRepo, '.ops', 'observed', 'alibaba-ppu-sglang-images.json'));
          const symRun = await discoverTaskpackUpstreams(manifest, {
            repositoryRoot: symRepo,
            controlRoot: '.ops',
            ignoreEnvProxy: true,
            lookupImpl: publicLookup,
            requestImpl,
          });
          assert.equal(symRun[0]!.status, 'failed');
          assert.ok((symRun[0]!.reason ?? '').includes('symlink'));
        } finally {
          await rm(symRepo, { recursive: true, force: true });
        }
      } finally {
        await server.close();
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('P2 & P9-upstreams: computes full canonicalSha256 across 70 tokens with maxTokens/maxTokenBytes, round-trips >600-char sourceUrl snapshots, and pins git-file contents to resolved commitSha', async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), 'lw-p2-p9-'));
    try {
      // 1) P2: 70 extracted tokens with maxTokens: 16 and maxTokenBytes: 64 -> modifying token #70 changes canonicalSha256
      const tokens70 = Array.from({ length: 70 }, (_, idx) => `tok-${String(idx).padStart(3, '0')}`);
      let bodyText = tokens70.join('\n');
      const shortSourceUrl = 'https://docs.example.com/releases';
      const longSourceUrl = `https://docs.example.com/releases?${'segment=value&'.repeat(45)}end=1`;
      assert.ok(longSourceUrl.length > 600);

      // P9-upstreams: >600-char http-page sourceUrl round-trips through observed snapshot write/read
      await writeObservedUpstreamSnapshot(repoRoot, '.ops', {
        version: 1,
        upstreamId: 'long-url-snap',
        kind: 'http-page',
        canonicalSha256: `sha256:${'a'.repeat(64)}`,
        tokens: ['v1.0.0'],
        sourceUrl: longSourceUrl,
      });
      const roundTrippedSnap = await readObservedUpstreamSnapshot(repoRoot, '.ops', 'long-url-snap');
      assert.equal(roundTrippedSnap?.sourceUrl, longSourceUrl);

      const pageServer = await startServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(bodyText);
      });
      try {
        const port = Number(new URL(pageServer.url).port);
        const publicLookup: GuardedDnsLookupFn = (_host, _opts, cb) => {
          cb(null, [{ address: '93.184.216.34', family: 4 }]);
        };
        const requestImpl = createLoopbackHttpsProxyRequestImpl(port);
        const httpManifest = validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'p2-p9-http' },
          spec: {
            goal: { candidate: 'Sync.', noChange: 'Up to date.' },
            scope: { writable: ['docs/**'], protected: [] },
            upstreams: [{
              id: 'p2-page',
              kind: 'http-page',
              source: shortSourceUrl,
              extract: { mode: 'raw', maxTokens: 16, maxTokenBytes: 64 },
              watchedPaths: ['docs'],
            }],
            verification: { localChecks: [], externalGates: [] },
          },
        }, { controlRoot: '.ops' });

        const run1 = await discoverTaskpackUpstreamsV2(httpManifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          writeObservedSnapshots: true,
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run1.disposition, 'candidate');
        const snap = await readObservedUpstreamSnapshot(repoRoot, '.ops', 'p2-page');
        assert.equal(snap?.tokens.length, 16);

        // Unchanged -> no_change
        const run2 = await discoverTaskpackUpstreamsV2(httpManifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run2.disposition, 'no_change');

        // Modify token #70 (outside the 16-token and 64-token display slices) -> must change canonicalSha256
        bodyText = [...tokens70.slice(0, 69), 'tok-069-modified'].join('\n');
        const run3 = await discoverTaskpackUpstreamsV2(httpManifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          ignoreEnvProxy: true,
          lookupImpl: publicLookup,
          requestImpl,
        });
        assert.equal(run3.disposition, 'candidate');
        assert.equal(run3.records[0]!.status, 'available');
        assert.notEqual(run3.records[0]!.version, run1.records[0]!.version);
      } finally {
        await pageServer.close();
      }

      // 2) P9-upstreams: git-file resolves ref -> commitSha first, then fetches /contents/{path}?ref={commitSha}
      const commitSha1 = 'c'.repeat(40);
      const blobSha1 = 'd'.repeat(40);
      const observedUrls: string[] = [];
      const gitServer = await startServer((req, res) => {
        observedUrls.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/repos/org/repo/commits?path=docs%2Fversions.md&per_page=1&sha=main') {
          res.end(JSON.stringify([{ sha: commitSha1 }]));
          return;
        }
        if (req.url === `/repos/org/repo/contents/docs/versions.md?ref=${commitSha1}`) {
          const buf = Buffer.from('v1.2.3\n', 'utf8');
          res.end(JSON.stringify({
            type: 'file',
            size: buf.byteLength,
            sha: blobSha1,
            encoding: 'base64',
            content: buf.toString('base64'),
          }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
      try {
        const gitManifest = validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'p9-gitfile-pin' },
          spec: {
            goal: { candidate: 'Sync.', noChange: 'Up to date.' },
            scope: { writable: ['docs/**'], protected: [] },
            upstreams: [{
              id: 'pinned-file',
              kind: 'git-file',
              source: 'org/repo',
              ref: 'main',
              filePath: 'docs/versions.md',
              watchedPaths: ['docs'],
            }],
            verification: { localChecks: [], externalGates: [] },
          },
        }, { controlRoot: '.ops' });

        const gitRun = await discoverTaskpackUpstreamsV2(gitManifest, {
          repositoryRoot: repoRoot,
          controlRoot: '.ops',
          apiBaseUrl: gitServer.url,
        });
        assert.equal(gitRun.disposition, 'candidate');
        assert.equal(gitRun.records[0]!.metadata?.['commitSha'], commitSha1);
        assert.equal(gitRun.records[0]!.metadata?.['blobSha'], blobSha1);
        assert.deepEqual(observedUrls, [
          '/repos/org/repo/commits?path=docs%2Fversions.md&per_page=1&sha=main',
          `/repos/org/repo/contents/docs/versions.md?ref=${commitSha1}`,
        ]);
      } finally {
        await gitServer.close();
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('#28, #29, Sum-14, Sum-15, Sum-21: preserves reason with diff, preserves snapshot baseline on held_back lockstep, blocks pre-mkdir symlinks, and rejects/scrubs URL credentials', async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), 'lw-upstreams-fixc-'));
    const outsideTarget = await mkdtemp(join(tmpdir(), 'lw-upstreams-outside-'));
    try {
      // #28: formatUpstreamSummary includes reason even when diffLines are present
      const summaryWithDiffAndReason = formatUpstreamSummary([{
        upstreamId: 'obs-held',
        status: 'held_back',
        currentVersion: 'sha256:old',
        targetVersion: 'sha256:new',
        reason: 'lockstep group "g1" held back: peer failed',
        metadata: {
          diff: {
            addedCount: 1,
            removedCount: 1,
            added: ['v2.0.0'],
            removed: ['v1.0.0'],
          },
        },
      }]);
      assert.match(summaryWithDiffAndReason, /reason=lockstep group "g1" held back: peer failed/);
      assert.match(summaryWithDiffAndReason, /\+ v2\.0\.0/);
      assert.match(summaryWithDiffAndReason, /- v1\.0\.0/);

      // Sum-15: writeObservedUpstreamSnapshot rejects credential-bearing sourceUrl
      await assert.rejects(
        () => writeObservedUpstreamSnapshot(repoRoot, '.ops', {
          version: 1,
          upstreamId: 'cred-snap',
          kind: 'http-page',
          canonicalSha256: `sha256:${'b'.repeat(64)}`,
          tokens: ['v1.0.0'],
          sourceUrl: 'https://user:secret@docs.example.com/page',
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
      );

      // Sum-14 & Sum-21: pre-mkdir symlink rejection on observed directory
      await mkdir(join(repoRoot, '.symops'), { recursive: true });
      await symlink(outsideTarget, join(repoRoot, '.symops', 'observed'));
      await assert.rejects(
        () => writeObservedUpstreamSnapshot(repoRoot, '.symops', {
          version: 1,
          upstreamId: 'sym-snap',
          kind: 'http-page',
          canonicalSha256: `sha256:${'c'.repeat(64)}`,
          tokens: ['v1.0.0'],
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
      );
      await assert.rejects(
        () => readObservedUpstreamSnapshot(repoRoot, '.symops', 'sym-snap'),
        (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
      );

      // #29 & Sum-15 scrub: discoverTaskpackUpstreams preserves snapshot baseline as currentVersion on held_back lockstep member
      const pageServer = await startServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('v2.0.0\n');
      });
      try {
        const failServer = await startServer((_req, res) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{}');
        });
        try {
          const port = Number(new URL(pageServer.url).port);
          const publicLookup: GuardedDnsLookupFn = (_host, _opts, cb) => {
            cb(null, [{ address: '93.184.216.34', family: 4 }]);
          };
          const requestImpl: NonNullable<Parameters<typeof discoverTaskpackUpstreams>[1]>['requestImpl'] = ((options: unknown, cb?: (res: IncomingMessage) => void) => {
            const opts = options as { path?: string; method?: string; headers?: Record<string, string | string[] | undefined>; lookup?: GuardedDnsLookupFn; hostname?: string };
            return httpRequest({
              protocol: 'http:',
              hostname: '127.0.0.1',
              port,
              path: opts.path ?? '/',
              method: opts.method ?? 'GET',
              headers: opts.headers,
              agent: false,
              lookup: (
                _h: string,
                _lOpts: unknown,
                done: (err: NodeJS.ErrnoException | null, addressOrList: unknown, family?: number) => void,
              ) => opts.lookup!(String(opts.hostname ?? ''), { all: true }, (e) => {
                if (e) done(e, '');
                else done(null, [{ address: '127.0.0.1', family: 4 }]);
              }),
            } as unknown as Parameters<typeof httpRequest>[0], cb);
          }) as NonNullable<Parameters<typeof discoverTaskpackUpstreams>[1]>['requestImpl'];

          const priorHash = `sha256:${'d'.repeat(64)}` as const;
          await writeObservedUpstreamSnapshot(repoRoot, '.ops', {
            version: 1,
            upstreamId: 'obs-page',
            kind: 'http-page',
            canonicalSha256: priorHash,
            tokens: ['v1.0.0'],
            sourceUrl: 'https://docs.example.com/releases?token=topsecret-query',
          });

          const scrubber = new SecretScrubber();
          scrubber.register('topsecret-query');
          const lockstepManifest = validateTaskpackV2Manifest({
            apiVersion: 'loopwright.dev/v1alpha1',
            kind: 'Taskpack',
            metadata: { name: 'fixc-lockstep-obs' },
            spec: {
              goal: { candidate: 'Sync.', noChange: 'Up to date.' },
              scope: { writable: ['docs/**'], protected: [] },
              upstreams: [
                {
                  id: 'obs-page',
                  kind: 'http-page',
                  source: 'https://docs.example.com/releases?token=topsecret-query',
                  extract: { mode: 'raw' },
                  watchedPaths: ['docs'],
                },
                {
                  id: 'peer-release',
                  kind: 'github-release',
                  source: 'org/peer',
                  watchedPaths: ['docs'],
                },
              ],
              upstreamGroups: [{ id: 'g1', policy: 'lockstep', members: ['obs-page', 'peer-release'] }],
              verification: { localChecks: [], externalGates: [] },
            },
          }, { controlRoot: '.ops' });

          const records = await discoverTaskpackUpstreams(lockstepManifest, {
            repositoryRoot: repoRoot,
            controlRoot: '.ops',
            apiBaseUrl: failServer.url,
            ignoreEnvProxy: true,
            lookupImpl: publicLookup,
            requestImpl,
            scrubber,
          });
          const obsRec = records.find(r => r.upstreamId === 'obs-page');
          assert.equal(obsRec?.status, 'held_back');
          assert.equal(obsRec?.currentVersion, priorHash);
          assert.equal(obsRec?.version, priorHash);
          assert.equal(obsRec?.metadata?.['sourceUrl'], 'https://docs.example.com/releases?token=[scrubbed]');
        } finally {
          await failServer.close();
        }
      } finally {
        await pageServer.close();
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(outsideTarget, { recursive: true, force: true });
    }
  });
});
