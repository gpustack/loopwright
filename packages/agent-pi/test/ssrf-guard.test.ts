import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import type { LookupAddress, LookupOptions } from 'node:dns';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  SsrfGuardError,
  classifyIpAddress,
  fetchGuardedHttps,
  isAllowedWebDomain,
  isBlockedIpAddress,
  isIpLiteral,
  parseIpv4ToUint32,
  parseIpv6ToBigInt,
  unbracketHostname,
  validateWebDomainPattern,
  type GuardedDnsLookupFn,
  type GuardedHttpsRequestOptions,
} from '@loopwright/agent-pi/web';

type MockHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function withLocalServer(
  handler: MockHandler,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeLocalBridgeRequestImpl(
  port: number,
  onObserved?: (info: {
    readonly hostname: string;
    readonly servername: string | undefined;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    readonly pinned: readonly LookupAddress[];
    readonly path: string;
    readonly method: string;
  }) => void,
): NonNullable<GuardedHttpsRequestOptions['requestImpl']> {
  return ((options: unknown, callback?: (res: http.IncomingMessage) => void) => {
    const opts = options as {
      readonly hostname?: string;
      readonly servername?: string;
      readonly path?: string;
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
      readonly lookup?: GuardedDnsLookupFn;
      readonly signal?: AbortSignal;
    };
    const host = opts.hostname ?? '';
    const clientReq = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port,
        path: opts.path ?? '/',
        method: opts.method ?? 'GET',
        headers: opts.headers,
        agent: false,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
      callback,
    );
    // Defer sending until guardedLookup finishes, mimicking real TCP connect gating.
    const originalEnd = clientReq.end.bind(clientReq);
    const originalWrite = clientReq.write.bind(clientReq);
    let gated = false;
    let lookupError: Error | null = null;
    const pendingWrites: Array<{ chunk: unknown; encoding?: BufferEncoding }> = [];
    let endArgs: { chunk?: unknown; encoding?: BufferEncoding } | null = null;

    const flush = (): void => {
      if (lookupError !== null) {
        clientReq.destroy(lookupError);
        return;
      }
      for (const item of pendingWrites) {
        if (item.encoding !== undefined) {
          originalWrite(item.chunk, item.encoding);
        } else {
          originalWrite(item.chunk);
        }
      }
      pendingWrites.length = 0;
      if (endArgs !== null) {
        if (endArgs.chunk !== undefined && endArgs.encoding !== undefined) {
          originalEnd(endArgs.chunk, endArgs.encoding);
        } else if (endArgs.chunk !== undefined) {
          originalEnd(endArgs.chunk);
        } else {
          originalEnd();
        }
      }
    };

    if (typeof opts.lookup === 'function') {
      gated = true;
      clientReq.write = ((chunk: unknown, encoding?: unknown): boolean => {
        if (gated) {
          pendingWrites.push({
            chunk,
            ...(typeof encoding === 'string' ? { encoding: encoding as BufferEncoding } : {}),
          });
          return true;
        }
        return originalWrite(chunk, encoding as BufferEncoding);
      }) as typeof clientReq.write;
      clientReq.end = ((chunk?: unknown, encoding?: unknown): http.ClientRequest => {
        if (gated) {
          endArgs = {
            ...(chunk !== undefined ? { chunk } : {}),
            ...(typeof encoding === 'string' ? { encoding: encoding as BufferEncoding } : {}),
          };
          return clientReq;
        }
        return originalEnd(chunk, encoding as BufferEncoding);
      }) as typeof clientReq.end;

      opts.lookup(host, { all: true } as LookupOptions, (err, addressOrList, family) => {
        gated = false;
        if (err !== null) {
          lookupError = err;
          flush();
          return;
        }
        const pinned: readonly LookupAddress[] = Array.isArray(addressOrList)
          ? addressOrList
          : typeof addressOrList === 'string'
            ? [{ address: addressOrList, family: family === 6 ? 6 : 4 }]
            : [];
        onObserved?.({
          hostname: host,
          servername: opts.servername,
          headers: opts.headers ?? {},
          pinned,
          path: opts.path ?? '/',
          method: opts.method ?? 'GET',
        });
        flush();
      });
    } else {
      onObserved?.({
        hostname: host,
        servername: opts.servername,
        headers: opts.headers ?? {},
        pinned: [],
        path: opts.path ?? '/',
        method: opts.method ?? 'GET',
      });
    }
    return clientReq;
  }) as unknown as NonNullable<GuardedHttpsRequestOptions['requestImpl']>;
}

function makeStaticLookup(
  records: readonly LookupAddress[],
  counter?: { count: number },
): GuardedDnsLookupFn {
  return (_hostname, options, callback) => {
    if (counter !== undefined) counter.count += 1;
    if (options.all === true) {
      callback(null, records);
    } else {
      callback(null, records[0]?.address, records[0]?.family);
    }
  };
}

function assertSsrfError(error: unknown, expectedCode: SsrfGuardError['code']): boolean {
  assert.ok(error instanceof SsrfGuardError, `expected SsrfGuardError, got ${String(error)}`);
  assert.equal(error.code, expectedCode);
  return true;
}

test('web subpath exports stay explicit and root index remains untouched', async () => {
  const rootExports = await import('../src/index.js');
  assert.deepEqual(Object.keys(rootExports).sort(), [
    'decodePiCapture',
    'describePiAdapterFiles',
    'openPiAdapter',
    'openPiAdapterV2',
  ]);
  const webExports = await import('@loopwright/agent-pi/web');
  assert.equal(typeof webExports.fetchGuardedHttps, 'function');
  assert.equal(typeof webExports.extractDocument, 'function');
  assert.equal(typeof webExports.htmlToMarkdown, 'function');
});

test('IP parsers, unbracketing, and CIDR classification block all private/special/embedded-v4 ranges', () => {
  assert.equal(unbracketHostname('[::ffff:7f00:1]'), '::ffff:7f00:1');
  assert.equal(unbracketHostname('example.com'), 'example.com');
  assert.equal(isIpLiteral('[::ffff:7f00:1]'), true);
  assert.equal(isIpLiteral('2130706433'), true);
  assert.equal(isIpLiteral('docs.example.com'), false);

  assert.equal(parseIpv4ToUint32('93.184.216.34'), 0x5db8d822);
  assert.equal(parseIpv4ToUint32('0177.0.0.1'), null);
  assert.equal(parseIpv4ToUint32('0x7f.1'), null);
  assert.equal(parseIpv4ToUint32('256.0.0.1'), null);

  assert.equal(parseIpv6ToBigInt('::1'), 1n);
  assert.equal(parseIpv6ToBigInt('::ffff:127.0.0.1'), parseIpv6ToBigInt('::ffff:7f00:1'));
  assert.equal(parseIpv6ToBigInt('fe80::1%lo0'), null);
  assert.equal(parseIpv6ToBigInt('[::1]'), null);
  assert.equal(parseIpv6ToBigInt('::1::2'), null);
  assert.equal(parseIpv6ToBigInt(':1'), null);
  assert.equal(parseIpv6ToBigInt('1:'), null);

  // Public fixtures remain allowed.
  assert.equal(isBlockedIpAddress('93.184.216.34'), false);
  assert.equal(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946'), false);

  const blockedCases: ReadonlyArray<readonly [string, string | null]> = [
    ['0.0.0.0', null],
    ['10.0.0.1', null],
    ['100.100.100.200', null], // Alibaba Cloud metadata inside 100.64.0.0/10
    ['127.0.0.1', null],
    ['169.254.169.254', null],
    ['172.16.0.1', null],
    ['192.0.0.1', null],
    ['192.168.1.1', null],
    ['198.18.0.1', null],
    ['224.0.0.1', null],
    ['240.0.0.1', null],
    ['255.255.255.255', null],
    ['::', null],
    ['::1', null],
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['::ffff:7f00:1', '127.0.0.1'],
    ['::ffff:100.100.100.200', '100.100.100.200'],
    ['::ffff:93.184.216.34', '93.184.216.34'],
    ['::127.0.0.1', '127.0.0.1'],
    ['::ffff:0:127.0.0.1', '127.0.0.1'],
    ['64:ff9b::a9fe:a9fe', '169.254.169.254'],
    ['64:ff9b:1::1', null],
    ['2001::1', null],
    ['2002:7f00:1::1', '127.0.0.1'],
    ['fd00:ec2::254', null], // AWS IPv6 IMDS inside fc00::/7
    ['fe80::1', null],
    ['ff02::1', null],
    ['not-an-ip', null],
  ];
  for (const [ip, embedded] of blockedCases) {
    const cls = classifyIpAddress(ip);
    assert.equal(cls.blocked, true, `expected ${ip} to be blocked`);
    if (embedded !== null) {
      assert.equal(cls.embeddedIpv4, embedded, `expected embedded IPv4 ${embedded} for ${ip}`);
    }
  }
});

test('isAllowedWebDomain normalizes punycode and rejects wildcards, IP literals, apex, and homographs', () => {
  assert.equal(validateWebDomainPattern('*'), null);
  assert.equal(validateWebDomainPattern('*.com'), null);
  assert.equal(validateWebDomainPattern('*.*.example.com'), null);
  assert.equal(validateWebDomainPattern('sub.*.example.com'), null);
  assert.equal(validateWebDomainPattern('example.com..'), null);
  assert.equal(validateWebDomainPattern('93.184.216.34'), null);
  assert.equal(validateWebDomainPattern('[2606:2800:220:1:248:1893:25c8:1946]'), null);

  assert.equal(isAllowedWebDomain('DOCS.Example.COM.', ['example.com', '*.example.com']), true);
  assert.equal(isAllowedWebDomain('a.b.example.com', ['*.example.com']), true);
  assert.equal(isAllowedWebDomain('example.com', ['*.example.com']), false);
  assert.equal(isAllowedWebDomain('badexample.com', ['*.example.com']), false);
  // Cyrillic 'а' (U+0430) homograph in 'help.аliyun.com'.
  assert.equal(isAllowedWebDomain('help.\u0430liyun.com', ['*.aliyun.com', 'aliyun.com']), false);
  assert.equal(isAllowedWebDomain('93.184.216.34', ['*.com', '93.184.216.34']), false);
  assert.equal(isAllowedWebDomain('[2606:2800:220:1:248:1893:25c8:1946]', ['*']), false);
  assert.equal(isAllowedWebDomain('evil.com/allowed.com', ['allowed.com']), false);
  assert.equal(isAllowedWebDomain('example.com..', ['example.com']), false);
  assert.equal(isAllowedWebDomain('2130706433', ['2130706433']), false);
  assert.equal(isAllowedWebDomain('0x7f.1', ['0x7f.1']), false);
});

test('connection-time DNS pinning prevents rebinding and rejects split-horizon private records', async () => {
  await withLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  }, async (port) => {
    const seen: Array<{ readonly pinned: readonly string[]; readonly servername: string | undefined }> = [];
    let lookupCalls = 0;
    const rebindingLookup: GuardedDnsLookupFn = (_host, opts, cb) => {
      lookupCalls += 1;
      const addr: LookupAddress = lookupCalls === 1
        ? { address: '93.184.216.34', family: 4 }
        : { address: '127.0.0.1', family: 4 };
      if (opts.all === true) cb(null, [addr]);
      else cb(null, addr.address, addr.family);
    };

    const reqImpl = makeLocalBridgeRequestImpl(port, (info) => {
      seen.push({ pinned: info.pinned.map((r) => r.address), servername: info.servername });
    });

    const first = await fetchGuardedHttps('https://docs.example.com/ok', {
      allowedDomains: ['docs.example.com'],
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: rebindingLookup,
      requestImpl: reqImpl,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.toString('utf8'), 'ok');
    assert.equal(lookupCalls, 1);
    assert.deepEqual(first.pinnedAddresses, ['93.184.216.34']);
    assert.deepEqual(seen[0]?.pinned, ['93.184.216.34']);
    assert.equal(seen[0]?.servername, 'docs.example.com');

    // Second call hits rebound 127.0.0.1 and fails closed before TCP connect.
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/ok', {
        allowedDomains: ['docs.example.com'],
        maxBytes: 4096,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        lookupImpl: rebindingLookup,
        requestImpl: reqImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_ADDRESS_BLOCKED'),
    );
    assert.equal(lookupCalls, 2);
    assert.equal(seen.length, 1);

    // Split-horizon multi-record response containing one private IP fails closed.
    const splitLookup = makeStaticLookup([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/split', {
        allowedDomains: ['docs.example.com'],
        maxBytes: 4096,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        lookupImpl: splitLookup,
        requestImpl: reqImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_ADDRESS_BLOCKED'),
    );
    assert.equal(seen.length, 1);
  });
});

test('IP-literal URL bypasses fail closed synchronously before requestImpl is ever called', async () => {
  let requestCalled = 0;
  const neverRequest = (() => {
    requestCalled += 1;
    throw new Error('requestImpl must not be called');
  }) as unknown as NonNullable<GuardedHttpsRequestOptions['requestImpl']>;

  const urls = [
    'https://2130706433/',
    'https://0x7f.1/',
    'https://0177.0.0.1/',
    'https://0.0.0.0/',
    'https://100.100.100.200/',
    'https://169.254.169.254/',
    'https://192.0.0.1/',
    'https://198.18.0.1/',
    'https://224.0.0.1/',
    'https://240.0.0.1/',
    'https://255.255.255.255/',
    'https://[::]/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:100.100.100.200]/',
    'https://[::127.0.0.1]/',
    'https://[64:ff9b::a9fe:a9fe]/',
    'https://[64:ff9b:1::1]/',
    'https://[2001::1]/',
    'https://[2002:7f00:1::1]/',
    'https://[fd00:ec2::254]/',
    'https://[fe80::1]/',
    'https://[ff02::1]/',
  ];
  for (const url of urls) {
    await assert.rejects(
      () => fetchGuardedHttps(url, {
        maxBytes: 4096,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        requestImpl: neverRequest,
      }),
      (err) => assertSsrfError(err, 'SSRF_ADDRESS_BLOCKED'),
      `expected ${url} to fail SSRF_ADDRESS_BLOCKED`,
    );
  }
  assert.equal(requestCalled, 0);

  // Public IP literal omits TLS SNI servername (RFC 6066 §3).
  let observedServername: string | undefined = 'unset';
  await withLocalServer((_req, res) => {
    res.writeHead(200);
    res.end('public-ip');
  }, async (port) => {
    const res = await fetchGuardedHttps('https://93.184.216.34/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      requestImpl: makeLocalBridgeRequestImpl(port, (info) => {
        observedServername = info.servername;
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(observedServername, undefined);
  });
});

test('scheme, credentials, and proxy fail-closed checks run before DNS lookup', async () => {
  const counter = { count: 0 };
  const lookup = makeStaticLookup([{ address: '93.184.216.34', family: 4 }], counter);

  await assert.rejects(
    () => fetchGuardedHttps('http://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_SCHEME_FORBIDDEN'),
  );
  await assert.rejects(
    () => fetchGuardedHttps('https://user:pass@docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_CREDENTIALS_FORBIDDEN'),
  );
  await assert.rejects(
    () => fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      env: { HTTPS_PROXY: 'http://127.0.0.1:8080', NODE_USE_ENV_PROXY: '1' },
      execArgv: [],
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_PROXY_CONFIGURED'),
  );
  await assert.rejects(
    () => fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      env: { http_proxy: 'http://127.0.0.1:8080' },
      execArgv: ['--use-env-proxy'],
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_PROXY_CONFIGURED'),
  );
  await assert.rejects(
    () => fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      env: { ALL_PROXY: 'http://127.0.0.1:8080', NODE_OPTIONS: '--use-env-proxy' },
      execArgv: [],
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_PROXY_CONFIGURED'),
  );
  assert.equal(counter.count, 0);

  // Pre-aborted signal and invalid numeric bounds fail closed before DNS lookup.
  const abortedController = new AbortController();
  abortedController.abort();
  await assert.rejects(
    () => fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      signal: abortedController.signal,
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_ABORTED'),
  );
  await assert.rejects(
    () => fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      maxRedirects: 4,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
    }),
    (err) => assertSsrfError(err, 'SSRF_INVALID_URL'),
  );
  assert.equal(counter.count, 0);

  // Legacy single-address lookup callback (ignoring options.all) and ignoreEnvProxy work cleanly.
  const legacyLookup: GuardedDnsLookupFn = (_host, _opts, cb) => {
    counter.count += 1;
    cb(null, '93.184.216.34', 4);
  };
  await withLocalServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  }, async (port) => {
    const res = await fetchGuardedHttps('https://docs.example.com/', {
      maxBytes: 4096,
      timeoutMs: 2000,
      env: { HTTPS_PROXY: 'http://127.0.0.1:8080', NODE_USE_ENV_PROXY: '1' },
      ignoreEnvProxy: true,
      lookupImpl: legacyLookup,
      requestImpl: makeLocalBridgeRequestImpl(port),
    });
    assert.equal(res.status, 200);
    assert.equal(counter.count, 1);
  });
});

test('manual redirects enforce hop limit, loop, scheme, domain, SSRF, and cross-origin header stripping', async () => {
  await withLocalServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/hop0') {
      res.writeHead(302, { location: '/hop1' });
      res.end();
    } else if (url === '/hop1') {
      res.writeHead(301, { location: 'https://cdn.example.com/hop2' });
      res.end();
    } else if (url === '/hop2') {
      res.writeHead(307, { location: '/hop3' });
      res.end();
    } else if (url === '/hop3') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('arrived');
    } else if (url === '/hop-too-many') {
      res.writeHead(302, { location: '/hop0' });
      res.end();
    } else if (url === '/to-http') {
      res.writeHead(302, { location: 'http://docs.example.com/plain' });
      res.end();
    } else if (url === '/to-disallowed') {
      res.writeHead(302, { location: 'https://evil.org/steal' });
      res.end();
    } else if (url === '/to-imds') {
      res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' });
      res.end();
    } else if (url === '/loop-a') {
      res.writeHead(302, { location: '/loop-b' });
      res.end();
    } else if (url === '/loop-b') {
      res.writeHead(302, { location: '/loop-a#frag' });
      res.end();
    } else if (url === '/post-303') {
      res.writeHead(303, { location: '/after-303' });
      res.end();
    } else if (url === '/after-303') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(req.method ?? '');
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  }, async (port) => {
    const seenHeaders: Array<{
      readonly path: string;
      readonly method: string;
      readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    }> = [];
    const reqImpl = makeLocalBridgeRequestImpl(port, (info) => {
      seenHeaders.push({ path: info.path, method: info.method, headers: info.headers });
    });
    const lookup = makeStaticLookup([{ address: '93.184.216.34', family: 4 }]);

    // 3 hops succeed; same-origin keeps sensitive headers; cross-origin strips them.
    const ok = await fetchGuardedHttps('https://docs.example.com/hop0', {
      allowedDomains: ['example.com', '*.example.com'],
      headers: {
        Authorization: 'Bearer secret',
        Cookie: 'sid=123',
        'X-API-Key': 'api-key',
        'X-Custom-Secret': 'custom',
        'X-Trace': 'keep-me',
      },
      sensitiveHeaders: ['X-Custom-Secret'],
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
      requestImpl: reqImpl,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.redirectCount, 3);
    assert.equal(ok.finalUrl, 'https://cdn.example.com/hop3');
    assert.equal(ok.body.toString('utf8'), 'arrived');
    // Same-origin hop1 retains Authorization & custom secret.
    const hop1Headers = seenHeaders.find((h) => h.path === '/hop1')?.headers;
    assert.equal(hop1Headers?.['Authorization'], 'Bearer secret');
    assert.equal(hop1Headers?.['X-Custom-Secret'], 'custom');
    // Cross-origin hop2 strips all sensitive headers while keeping X-Trace.
    const hop2Headers = seenHeaders.find((h) => h.path === '/hop2')?.headers;
    assert.equal(hop2Headers?.['Authorization'], undefined);
    assert.equal(hop2Headers?.['Cookie'], undefined);
    assert.equal(hop2Headers?.['X-API-Key'], undefined);
    assert.equal(hop2Headers?.['X-Custom-Secret'], undefined);
    assert.equal(hop2Headers?.['X-Trace'], 'keep-me');

    // POST -> 303 switches method to GET and strips content-type/content-length.
    const post303 = await fetchGuardedHttps('https://docs.example.com/post-303', {
      allowedDomains: ['docs.example.com'],
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"q":"test"}',
      maxBytes: 4096,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
      requestImpl: reqImpl,
    });
    assert.equal(post303.body.toString('utf8'), 'GET');
    const after303 = seenHeaders.find((h) => h.path === '/after-303');
    assert.equal(after303?.method, 'GET');
    assert.equal(after303?.headers['Content-Type'], undefined);
    assert.equal(after303?.headers['Content-Length'], undefined);

    const failCases: ReadonlyArray<readonly [string, SsrfGuardError['code']]> = [
      ['https://docs.example.com/hop-too-many', 'SSRF_TOO_MANY_REDIRECTS'],
      ['https://docs.example.com/to-http', 'SSRF_SCHEME_FORBIDDEN'],
      ['https://docs.example.com/to-disallowed', 'SSRF_DOMAIN_NOT_ALLOWED'],
      ['https://docs.example.com/to-imds', 'SSRF_ADDRESS_BLOCKED'],
      ['https://docs.example.com/loop-a', 'SSRF_REDIRECT_LOOP'],
    ];
    for (const [url, expectedCode] of failCases) {
      await assert.rejects(
        () => fetchGuardedHttps(url, {
          allowedDomains: ['example.com', '*.example.com'],
          maxBytes: 4096,
          timeoutMs: 2000,
          ignoreEnvProxy: true,
          lookupImpl: lookup,
          requestImpl: reqImpl,
        }),
        (err) => assertSsrfError(err, expectedCode),
        `expected ${url} -> ${expectedCode}`,
      );
    }
  });
});

test('resource limits stop Brotli/Gzip bombs, forged Content-Length, stacked encodings, infinite streams, and slowloris', async () => {
  const tenMib = Buffer.alloc(10 * 1024 * 1024, 0x41);
  const brotliBomb = zlib.brotliCompressSync(tenMib);
  const gzipBomb = zlib.gzipSync(tenMib);
  const forgedBody = Buffer.alloc(65_536, 0x42);

  await withLocalServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/br-bomb') {
      res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'text/plain' });
      res.end(brotliBomb);
    } else if (url === '/gzip-bomb') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
      res.end(gzipBomb);
    } else if (url === '/stacked') {
      res.writeHead(200, { 'content-encoding': 'gzip, br', 'content-type': 'text/plain' });
      res.end(brotliBomb);
    } else if (url === '/zstd') {
      res.writeHead(200, { 'content-encoding': 'zstd', 'content-type': 'text/plain' });
      res.end('dummy');
    } else if (url === '/forged-cl') {
      res.writeHead(200, { 'content-length': '10', 'content-type': 'text/plain' });
      res.end(forgedBody);
    } else if (url === '/infinite') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(Buffer.alloc(16_384, 0x43));
      }, 2);
      res.once('close', () => clearInterval(timer));
    } else if (url === '/slowloris') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('h');
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write('a');
      }, 80);
      res.once('close', () => clearInterval(timer));
    } else if (url === '/deflate-ok') {
      res.writeHead(200, { 'content-encoding': 'deflate', 'content-type': 'text/plain' });
      res.end(zlib.deflateSync(Buffer.from('hello-deflate')));
    } else if (url === '/gzip-ok') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
      res.end(zlib.gzipSync(Buffer.from('hello-gzip')));
    } else {
      res.writeHead(404);
      res.end();
    }
  }, async (port) => {
    const reqImpl = makeLocalBridgeRequestImpl(port);
    const lookup = makeStaticLookup([{ address: '93.184.216.34', family: 4 }]);

    // Verify Brotli and Gzip bombs fail specifically on decompressed output ceiling (wire bytes < maxBytes).
    assert.ok(brotliBomb.byteLength < 65_536);
    assert.ok(gzipBomb.byteLength < 65_536);
    for (const path of ['/br-bomb', '/gzip-bomb']) {
      await assert.rejects(
        () => fetchGuardedHttps(`https://docs.example.com${path}`, {
          maxBytes: 65_536,
          timeoutMs: 2000,
          ignoreEnvProxy: true,
          lookupImpl: lookup,
          requestImpl: reqImpl,
        }),
        (err) => {
          assertSsrfError(err, 'SSRF_RESPONSE_TOO_LARGE');
          assert.match((err as Error).message, /decompressed/);
          return true;
        },
        `expected ${path} -> decompressed SSRF_RESPONSE_TOO_LARGE`,
      );
    }

    // Infinite chunked stream hits wire SSRF_RESPONSE_TOO_LARGE.
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/infinite', {
        maxBytes: 8192,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        lookupImpl: lookup,
        requestImpl: reqImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_RESPONSE_TOO_LARGE'),
    );

    // Forged Content-Length fails closed on real HTTP/1.1 parser (HPE_CLOSED_CONNECTION).
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/forged-cl', {
        maxBytes: 8192,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        lookupImpl: lookup,
        requestImpl: reqImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_NETWORK_ERROR'),
    );

    // Forged Content-Length on a raw stream exceeding wire maxBytes hits SSRF_RESPONSE_TOO_LARGE.
    const syntheticForgedRequestImpl = ((
      opts: { readonly lookup?: GuardedDnsLookupFn; readonly hostname?: string },
      cb?: (res: http.IncomingMessage) => void,
    ) => {
      const fakeReq = Object.assign(new EventEmitter(), {
        destroyed: false,
        end(): void {
          opts.lookup?.(opts.hostname ?? '', { all: true } as LookupOptions, (err) => {
            if (err !== null) {
              fakeReq.emit('error', err);
              return;
            }
            const pass = new PassThrough();
            const stream = pass as unknown as http.IncomingMessage;
            stream.statusCode = 200;
            stream.headers = { 'content-length': '10', 'content-type': 'text/plain' };
            stream.rawHeaders = ['content-length', '10', 'content-type', 'text/plain'];
            cb?.(stream);
            pass.end(Buffer.alloc(16_384, 0x44));
          });
        },
        destroy(err?: Error): void {
          fakeReq.destroyed = true;
          if (err !== undefined) fakeReq.emit('error', err);
        },
      });
      return fakeReq;
    }) as unknown as NonNullable<GuardedHttpsRequestOptions['requestImpl']>;
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/forged-stream', {
        maxBytes: 8192,
        timeoutMs: 2000,
        ignoreEnvProxy: true,
        lookupImpl: lookup,
        requestImpl: syntheticForgedRequestImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_RESPONSE_TOO_LARGE'),
    );

    for (const path of ['/stacked', '/zstd']) {
      await assert.rejects(
        () => fetchGuardedHttps(`https://docs.example.com${path}`, {
          maxBytes: 8192,
          timeoutMs: 2000,
          ignoreEnvProxy: true,
          lookupImpl: lookup,
          requestImpl: reqImpl,
        }),
        (err) => assertSsrfError(err, 'SSRF_ENCODING_UNSUPPORTED'),
        `expected ${path} -> SSRF_ENCODING_UNSUPPORTED`,
      );
    }

    const start = performance.now();
    await assert.rejects(
      () => fetchGuardedHttps('https://docs.example.com/slowloris', {
        maxBytes: 8192,
        timeoutMs: 180,
        ignoreEnvProxy: true,
        lookupImpl: lookup,
        requestImpl: reqImpl,
      }),
      (err) => assertSsrfError(err, 'SSRF_TIMEOUT'),
    );
    assert.ok(performance.now() - start < 1000, 'slowloris timeout must fire promptly');

    const okDeflate = await fetchGuardedHttps('https://docs.example.com/deflate-ok', {
      maxBytes: 8192,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
      requestImpl: reqImpl,
    });
    assert.equal(okDeflate.body.toString('utf8'), 'hello-deflate');

    const okGzip = await fetchGuardedHttps('https://docs.example.com/gzip-ok', {
      maxBytes: 8192,
      timeoutMs: 2000,
      ignoreEnvProxy: true,
      lookupImpl: lookup,
      requestImpl: reqImpl,
    });
    assert.equal(okGzip.body.toString('utf8'), 'hello-gzip');
  });
});
