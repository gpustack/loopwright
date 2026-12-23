import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HtmlExtractError,
  MAX_CANONICAL_TOKEN_BYTES,
  MAX_CANONICAL_TOKENS,
  canonicalizeExtractedTokens,
  decodeDocumentBytes,
  decodeHtmlEntities,
  extractDocument,
  htmlToMarkdown,
  runRegexAllInWorker,
  sanitizeHtml,
  validateSafeSubsetRegex,
} from '@loopwright/agent-pi/web';

function assertExtractError(error: unknown, expectedCode: HtmlExtractError['code']): boolean {
  assert.ok(error instanceof HtmlExtractError, `expected HtmlExtractError, got ${String(error)}`);
  assert.equal(error.code, expectedCode);
  return true;
}

// GBK byte encoder helper for hermetic tests using TextDecoder verification.
// "框架" in GBK: 0xBF 0xF2 0xBC 0xDC; "版本" in GBK: 0xB0 0xE6 0xB1 0xBE; "镜像" in GBK: 0xBE 0xB5 0xCF 0xF1.
const GBK_TABLE_BYTES = Buffer.concat([
  Buffer.from('<html><head><meta charset="gbk"></head><body><table><tr><td>', 'ascii'),
  Buffer.from([0xbf, 0xf2, 0xbc, 0xdc]), // 框架
  Buffer.from('</td><td>', 'ascii'),
  Buffer.from([0xb0, 0xe6, 0xb1, 0xbe]), // 版本
  Buffer.from('</td><td>', 'ascii'),
  Buffer.from([0xbe, 0xb5, 0xcf, 0xf1]), // 镜像
  Buffer.from('</td></tr><tr><td>vLLM</td><td>0.28.1</td><td>img:v1</td></tr></table></body></html>', 'ascii'),
]);

test('ReDoS defense rejects unsafe patterns statically and terminates worker within wall-clock timeout', async () => {
  const unsafePatterns: readonly string[] = [
    '(a+)+$',
    '(\\w+\\s?)+$',
    '(a|a)*$',
    '(ab|a)+',
    '((a+))+$',
    '(a)\\1',
    '(?<a>x)\\k<a>',
    '(?=a+)',
    '(?!a)',
    '(?<=a)b',
    '(?<!a)b',
    'a++',
    'a{1,100}',
  ];
  for (const pattern of unsafePatterns) {
    assert.throws(
      () => validateSafeSubsetRegex(pattern),
      (err) => assertExtractError(err, 'EXTRACT_REGEX_UNSAFE'),
      `expected unsafe regex ${pattern} to fail`,
    );
  }

  // Real-world semver regex with optional suffix is accepted.
  assert.doesNotThrow(() => validateSafeSubsetRegex('v\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.]+)?', 'gi'));

  const result = await extractDocument(
    Buffer.from('Releases: v0.5.17, v0.5.18-rc.1, and v1.2.3\n', 'utf8'),
    { mode: 'regex-all', pattern: 'v\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.]+)?', flags: 'gi' },
  );
  assert.deepEqual(result.tokens, ['v0.5.17', 'v0.5.18-rc.1', 'v1.2.3']);

  // Layer 2: direct worker isolation stops catastrophic backtracking on 256 KiB input.
  const evilInput = `${'a'.repeat(262_144)}!`;
  const startedAt = performance.now();
  await assert.rejects(
    () => runRegexAllInWorker(evilInput, '(a+)+$', 'g', { timeoutMs: 100 }),
    (err) => assertExtractError(err, 'EXTRACT_REGEX_TIMEOUT'),
  );
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 500, `expected worker termination < 500ms, got ${elapsed.toFixed(1)}ms`);
});

test('PPU-style SSR HTML strips script-embedded tables, handles td-only row-0 headers, and suppresses volatile chrome', async () => {
  const buildPpuHtml = (traceId: string, version: string, nonce: string, sep: string): string => `
    <!DOCTYPE html>
    <html>
      <head>
        <style>.x { color: ${nonce}; }</style>
        <script>
          window.__ICE_APP_DATA__ = {"trid":"${traceId}","raw":"<table><tr><td>Fake</td><td>9.9.9</td></tr></table><table><tr><td>Fake2</td></tr></table><table><tr><td>Fake3</td></tr></table><table><tr><td>Fake4</td></tr></table>"};
        </script>
      </head>
      <body>
        <!-- build-ts: ${traceId} -->
        <nav class="nav-${nonce}">Navigation ${traceId}</nav>
        <noscript><table><tr><td>NoScript</td></tr></table></noscript>
        <svg><desc><table><tr><td>SvgTable</td></tr></table></desc></svg>
        <main id="doc-${nonce}" data-spm="${traceId}">
          <h2>Images</h2>
          <table class="tbl-${nonce}" data-spm="1">
            <tr><td>Image${sep}type</td><td>Image address</td><td>SGLang version</td></tr>
            <tr><td>PPU</td><td>registry.example.com/sglang:${version}</td><td>${version}</td></tr>
            <tr><td>Scheduler</td><td>registry.example.com/scheduler:v0.1.0</td><td>Not applicable</td></tr>
          </table>
          <h2>Supported instances</h2>
          <table>
            <tr><td>Chip</td><td>Instance</td></tr>
            <tr><td>M890</td><td>efg3.GP9A</td></tr>
          </table>
          <h3>Core component versions</h3>
          <table>
            <tr><td>Component</td><td>Version</td><td>Updated at</td></tr>
            <tr><td>SGLang</td><td>${version}</td><td>${traceId}</td></tr>
            <tr><td>PyTorch</td><td>2.11.0</td><td>${traceId}</td></tr>
          </table>
          <h3>PPU</h3>
          <table>
            <tr><td>Model</td><td>Quantization</td></tr>
            <tr><td>DeepSeek</td><td>MXFP4</td></tr>
          </table>
        </main>
        <footer class="foot-${nonce}">Copyright ${traceId}</footer>
      </body>
    </html>
  `;

  const htmlA = buildPpuHtml('trid-111', 'v0.5.17', 'aaa', ' ');
  const htmlB = buildPpuHtml('trid-222', 'v0.5.17', 'bbb', '&nbsp;');
  const htmlC = buildPpuHtml('trid-222', 'v0.5.18', 'bbb', ' ');

  const spec = {
    mode: 'html-table' as const,
    afterHeading: 'Core component versions',
    headerContains: ['Component', 'Version'],
    columns: ['Component', 'Version'],
  };

  const resA = await extractDocument(Buffer.from(htmlA, 'utf8'), spec);
  const resB = await extractDocument(Buffer.from(htmlB, 'utf8'), spec);
  const resC = await extractDocument(Buffer.from(htmlC, 'utf8'), spec);

  assert.equal(resA.canonicalSha256, resB.canonicalSha256);
  assert.deepEqual(resA.tokens, resB.tokens);
  assert.deepEqual(resA.tokens, ['PyTorch | 2.11.0', 'SGLang | v0.5.17']);

  assert.notEqual(resA.canonicalSha256, resC.canonicalSha256);
  assert.deepEqual(resC.tokens, ['PyTorch | 2.11.0', 'SGLang | v0.5.18']);

  // PPU row-0 td-only header extraction selects Images table without matching fake script tables.
  const imgRes = await extractDocument(Buffer.from(htmlA, 'utf8'), {
    mode: 'html-table',
    afterHeading: 'Images',
    headerContains: ['Image type', 'Image address', 'SGLang version'],
    columns: [0, 2],
  });
  assert.deepEqual(imgRes.tokens, ['PPU | v0.5.17', 'Scheduler | Not applicable']);

  // Unmatched heading/header/column throws EXTRACT_NO_MATCH.
  await assert.rejects(
    () => extractDocument(Buffer.from(htmlA, 'utf8'), { mode: 'html-table', afterHeading: 'Missing' }),
    (err) => assertExtractError(err, 'EXTRACT_NO_MATCH'),
  );
  await assert.rejects(
    () => extractDocument(Buffer.from(htmlA, 'utf8'), {
      mode: 'html-table',
      afterHeading: 'Images',
      columns: ['NonexistentColumn'],
    }),
    (err) => assertExtractError(err, 'EXTRACT_NO_MATCH'),
  );

  // sanitizeHtml removes script-embedded tables and volatile attributes while keeping safe entities un-double-decoded.
  const sanitized = sanitizeHtml('<div class="x" data-spm="1" colspan="2">&amp;lt;script&amp;gt;</div><script><table></table></script>');
  assert.equal(sanitized.includes('<script'), false);
  assert.equal(sanitized.includes('data-spm'), false);
  assert.equal(sanitized.includes('class='), false);
  assert.equal(decodeHtmlEntities('&amp;lt;tag&amp;gt;&nbsp;ok'), '&lt;tag&gt; ok');
});

test('DTK-style Chinese markdown-table supports headingless files, headerContains, and columns projection', async () => {
  const dtkMarkdown = [
    '| 框架 | 版本号 | 适用硬件 | 网卡类型 | 推荐镜像 |',
    '| --- | --- | --- | --- | --- |',
    '| vLLM | 0.28.1 | BW1100 / BW1000 | mlx / shca | `docker pull harbor.sourcefind.cn:5443/hcu/vllm:0.28.1` |',
    '| SGLang | 0.5.18 | BW1100 | mlx | `docker pull harbor.sourcefind.cn:5443/hcu/sglang:0.5.18` |',
    '',
    '*注：sf_b075 代指 Scalafabric 软件版本 b075*',
  ].join('\n');

  const res = await extractDocument(Buffer.from(dtkMarkdown, 'utf8'), {
    mode: 'markdown-table',
    headerContains: ['框架', '版本号', '推荐镜像'],
    columns: ['框架', '版本号'],
  });
  assert.deepEqual(res.tokens, ['SGLang | 0.5.18', 'vLLM | 0.28.1']);
  assert.match(res.canonicalSha256, /^sha256:[0-9a-f]{64}$/);
});

test('deterministic charset decoding handles GBK/GB2312 and fails closed on unknown or invalid bytes', async () => {
  const decodedHeader = decodeDocumentBytes(GBK_TABLE_BYTES, 'text/html; charset=GBK');
  assert.equal(decodedHeader.charset, 'gbk');
  assert.ok(decodedHeader.text.includes('框架'));
  assert.ok(decodedHeader.text.includes('版本'));
  assert.ok(decodedHeader.text.includes('镜像'));

  const resMeta = await extractDocument(GBK_TABLE_BYTES, {
    mode: 'html-table',
    headerContains: ['框架', '版本', '镜像'],
    columns: ['框架', '版本'],
  });
  assert.equal(resMeta.charset, 'gbk');
  assert.deepEqual(resMeta.tokens, ['vLLM | 0.28.1']);

  assert.throws(
    () => decodeDocumentBytes(Buffer.from('hello'), 'text/html; charset=Shift_JIS'),
    (err) => assertExtractError(err, 'EXTRACT_CHARSET_UNSUPPORTED'),
  );
  assert.throws(
    () => decodeDocumentBytes(Buffer.from([0xff, 0xfe, 0x61, 0x00])),
    (err) => assertExtractError(err, 'EXTRACT_CHARSET_UNSUPPORTED'),
  );
  assert.throws(
    () => decodeDocumentBytes(Buffer.from([0xc3, 0x28]), 'text/plain; charset=utf-8'),
    (err) => assertExtractError(err, 'EXTRACT_CHARSET_INVALID_BYTES'),
  );
});

test('section, rss-atom, htmlToMarkdown, and canonical token bounds work deterministically', async () => {
  const md = [
    '# Top',
    '```sh',
    '## Fake Heading In Fence',
    'echo hi',
    '```',
    '## Release Notes',
    'Added v1.0',
    '### Details',
    'Fixed C#',
    '## Next',
    'Ignored',
  ].join('\n');

  const secWithSub = await extractDocument(Buffer.from(md, 'utf8'), { mode: 'section', heading: 'Release Notes' });
  // UTF-8 byte order places ' ' (0x20) in "## Release Notes" before '#' (0x23) in "### Details".
  assert.deepEqual(secWithSub.tokens, ['## Release Notes', '### Details', 'Added v1.0', 'Fixed C#']);

  const secNoSub = await extractDocument(Buffer.from(md, 'utf8'), {
    mode: 'section',
    heading: '## Release Notes',
    includeSubheadings: false,
  });
  assert.deepEqual(secNoSub.tokens, ['## Release Notes', 'Added v1.0']);

  const atomA = `<?xml version="1.0" encoding="utf-8"?>
    <feed><updated>2026-12-01T00:00:00Z</updated>
      <entry><title><![CDATA[v1.0 &amp; fixes]]></title><id>tag:1</id><link rel="alternate" href="https://example.com/1"/></entry>
    </feed>`;
  const atomB = atomA.replace('2026-12-01', '2026-12-02');
  const feedA = await extractDocument(Buffer.from(atomA, 'utf8'), { mode: 'rss-atom' });
  const feedB = await extractDocument(Buffer.from(atomB, 'utf8'), { mode: 'rss-atom' });
  assert.equal(feedA.canonicalSha256, feedB.canonicalSha256);
  assert.deepEqual(feedA.tokens, ['v1.0 & fixes | tag:1 | https://example.com/1']);

  await assert.rejects(
    () => extractDocument(Buffer.from('<html><body>not a feed</body></html>', 'utf8'), { mode: 'rss-atom' }),
    (err) => assertExtractError(err, 'EXTRACT_INVALID_FORMAT'),
  );

  // > 64 unique items clamp to 64 sorted deduplicated tokens; > 256-byte items carry digest suffix.
  const many = Array.from({ length: 80 }, (_, idx) => `item-${String(idx).padStart(3, '0')}`);
  const canonicalMany = canonicalizeExtractedTokens([...many, 'item-000']);
  assert.equal(canonicalMany.tokens.length, MAX_CANONICAL_TOKENS);
  assert.equal(canonicalMany.truncatedTokenCount, 16);

  // P2: canonicalSha256 binds to the FULL sorted token list, so modifying token #70 changes the hash.
  const seventyA = Array.from({ length: 70 }, (_, idx) => `tok-${String(idx).padStart(3, '0')}`);
  const seventyB = [...seventyA.slice(0, 69), 'tok-069-modified'];
  const res70A = canonicalizeExtractedTokens(seventyA);
  const res70B = canonicalizeExtractedTokens(seventyB);
  assert.equal(res70A.tokens.length, MAX_CANONICAL_TOKENS);
  assert.equal(res70A.truncatedTokenCount, 6);
  assert.deepEqual(res70A.tokens, res70B.tokens);
  assert.notEqual(res70A.canonicalSha256, res70B.canonicalSha256);

  const doc70A = await extractDocument(Buffer.from(seventyA.join('\n'), 'utf8'), { mode: 'raw' });
  const doc70B = await extractDocument(Buffer.from(seventyB.join('\n'), 'utf8'), { mode: 'raw' });
  assert.deepEqual(doc70A.tokens, doc70B.tokens);
  assert.notEqual(doc70A.canonicalSha256, doc70B.canonicalSha256);

  const longPrefix = 'x'.repeat(250);
  const longA = canonicalizeExtractedTokens([`${longPrefix}-tag-v1`]);
  const longB = canonicalizeExtractedTokens([`${longPrefix}-tag-v2`]);
  assert.ok(Buffer.byteLength(longA.tokens[0]!, 'utf8') <= MAX_CANONICAL_TOKEN_BYTES);
  assert.match(longA.tokens[0]!, /…#[0-9a-f]{16}$/);
  assert.notEqual(longA.canonicalSha256, longB.canonicalSha256);

  // htmlToMarkdown renders safe Markdown, GFM table separators, and strips scripts/javascript links.
  const converted = htmlToMarkdown(
    '<h1>Title</h1><script>alert(1)</script><p>Read <a href="https://example.com/doc">docs</a> and <a href="javascript:alert(1)">bad</a>.</p><ul><li>One</li><li>Two</li></ul><table><tr><td>K</td><td>V</td></tr><tr><td>SGLang</td><td>0.5.17</td></tr></table>',
  );
  assert.ok(converted.includes('# Title'));
  assert.ok(converted.includes('[docs](https://example.com/doc)'));
  assert.equal(converted.includes('javascript:'), false);
  assert.equal(converted.includes('alert(1)'), false);
  assert.ok(converted.includes('- One'));
  assert.ok(converted.includes('- Two'));
  assert.ok(converted.includes('| --- | --- |'));
});

test('S1: sanitizeHtml, htmlToMarkdown, and section extraction complete in O(N) (< 250ms) on adversarial inputs', async () => {
  const unclosedQuote = `<a"${'<a'.repeat(131_072)}`;
  const noGt = '<a'.repeat(131_072);
  const trailingQuoteAfterGt = `${'<a'.repeat(65_536)}'>`;
  const manyScripts = '<script></script>'.repeat(30_000);
  const manyHeadings = '<h1></h1>'.repeat(30_000);

  for (const [label, input] of [
    ['unclosedQuote', unclosedQuote],
    ['noGt', noGt],
    ['trailingQuoteAfterGt', trailingQuoteAfterGt],
    ['manyScripts', manyScripts],
    ['manyHeadings', manyHeadings],
  ] as const) {
    const startSan = performance.now();
    sanitizeHtml(input);
    const sanMs = performance.now() - startSan;
    assert.ok(sanMs < 250, `sanitizeHtml(${label}) took ${sanMs.toFixed(1)}ms (>= 250ms)`);

    const startMd = performance.now();
    htmlToMarkdown(input);
    const mdMs = performance.now() - startMd;
    assert.ok(mdMs < 250, `htmlToMarkdown(${label}) took ${mdMs.toFixed(1)}ms (>= 250ms)`);
  }

  const startSec = performance.now();
  await assert.rejects(
    () => extractDocument(Buffer.from(manyHeadings, 'utf8'), { mode: 'section', heading: 'Missing' }),
    (err) => assertExtractError(err, 'EXTRACT_NO_MATCH'),
  );
  const secMs = performance.now() - startSec;
  assert.ok(secMs < 250, `extractDocument(section, manyHeadings) took ${secMs.toFixed(1)}ms (>= 250ms)`);
});
