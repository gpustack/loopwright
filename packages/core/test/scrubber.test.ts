import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SecretScrubber, type HandlerCapability } from '../src/index.js';

describe('SecretScrubber', () => {
  it('re-exports HandlerCapability from @loopwright/core root', () => {
    const cap: HandlerCapability = 'host_execution';
    assert.equal(cap, 'host_execution');
  });

  it('scrubs registered secrets in raw, JSON-escaped, slash-escaped, URL-encoded, and base64 forms', () => {
    const scrubber = new SecretScrubber();
    scrubber.register('hunter2/secret"value');
    scrubber.register('\ud800-lone-surrogate-secret');
    const raw = 'token=hunter2/secret"value';
    const escaped = 'token=hunter2/secret\\"value';
    const slashEscaped = 'token=hunter2\\/secret\\"value';
    const encoded = `token=${encodeURIComponent('hunter2/secret"value')}`;
    const base64 = `token=${Buffer.from('hunter2/secret"value', 'utf8').toString('base64')}`;
    for (const text of [raw, escaped, slashEscaped, encoded, base64]) {
      assert.equal(scrubber.containsSecret(text), true);
      assert.equal(scrubber.scrub(text).includes('hunter2'), false);
      assert.equal(scrubber.scrub(text).includes('[scrubbed]'), true);
    }
  });

  it('ignores short or empty secrets that would over-match', () => {
    const scrubber = new SecretScrubber();
    scrubber.register('ab');
    scrubber.register('');
    assert.equal(scrubber.containsSecret('ab'), false);
    assert.equal(scrubber.scrub('abc'), 'abc');
  });

  it('detects generic token patterns without registration', () => {
    const scrubber = new SecretScrubber();
    assert.equal(scrubber.containsSecret('found ghs_AAAABBBBCCCCDDDDEEEE token'), true);
    assert.equal(scrubber.containsSecret('found ghp_AAAABBBBCCCCDDDDEEEE token'), true);
    assert.equal(scrubber.containsSecret('found gho_AAAABBBBCCCCDDDDEEEE token'), true);
    assert.equal(scrubber.containsSecret('found ghr_AAAABBBBCCCCDDDDEEEE token'), true);
    assert.equal(scrubber.containsSecret('found github_pat_AAAA_BBBBCCCCDDDDEEEE token'), true);
    assert.equal(scrubber.containsSecret('-----BEGIN RSA PRIVATE KEY-----'), true);
    assert.equal(scrubber.containsSecret('-----BEGIN DSA PRIVATE KEY-----'), true);
    assert.equal(scrubber.containsSecret('-----BEGIN ENCRYPTED PRIVATE KEY-----'), true);
    assert.equal(scrubber.containsSecret('sk-ant-api03-AAAABBBBCCCCDDDDEEEE'), true);
    assert.equal(scrubber.containsSecret('sk-proj-AAAABBBBCCCCDDDDEEEE_1234'), true);
    assert.equal(scrubber.containsSecret('aws=AKIA0123456789ABCDEF!'), true);
    assert.equal(scrubber.containsSecret('XAKIA0123456789ABCDEF'), false);
    assert.equal(scrubber.containsSecret('AKIA0123456789ABCDEFX'), false);
    assert.equal(scrubber.containsSecret('nothing secret here'), false);
    assert.equal(scrubber.scrub('keep ghs_AAAABBBBCCCCDDDDEEEE out'), 'keep [scrubbed] out');
    assert.equal(scrubber.scrub('keep gho_AAAABBBBCCCCDDDDEEEE out'), 'keep [scrubbed] out');
    assert.equal(scrubber.scrub('keep sk-ant-AAAABBBBCCCCDDDDEEEE out'), 'keep [scrubbed] out');
    assert.equal(scrubber.scrub('aws=AKIA0123456789ABCDEF!'), 'aws=[scrubbed]!');
  });

  it('scrubs every occurrence and leaves clean text untouched', () => {
    const scrubber = new SecretScrubber();
    scrubber.register('hunter2-secret-value');
    const text = 'a hunter2-secret-value b hunter2-secret-value c';
    assert.equal(scrubber.scrub(text), 'a [scrubbed] b [scrubbed] c');
    assert.equal(scrubber.scrub('clean text'), 'clean text');
  });

  it('scrubTruncated strips trailing >= 8-char prefixes of registered secrets at truncation boundaries', () => {
    const scrubber = new SecretScrubber();
    assert.equal(scrubber.scrubTruncated('plain output without secrets'), 'plain output without secrets');
    scrubber.register('sk-exec-canary-Zx91Yy82Ww73Qq64');
    assert.equal(scrubber.scrubTruncated('prefix sk-exec-canary-Z'), 'prefix [scrubbed]');
    assert.equal(scrubber.scrubTruncated('prefix sk-exec-'), 'prefix [scrubbed]');
    assert.equal(scrubber.scrubTruncated('prefix sk-exec'), 'prefix sk-exec');
    assert.equal(
      scrubber.scrubTruncated('a sk-exec-canary-Zx91Yy82Ww73Qq64 b sk-exec-canary-'),
      'a [scrubbed] b [scrubbed]',
    );
    scrubber.register('12345678');
    assert.equal(scrubber.scrubTruncated('x 12345678'), 'x [scrubbed]');
    assert.equal(scrubber.scrubTruncated('x 1234567'), 'x 1234567');
  });

  it('scrubTruncated redacts trailing partial generic token formats without registration', () => {
    const scrubber = new SecretScrubber();
    assert.equal(scrubber.scrubTruncated('token ghp_Ab3dEf6Hi'), 'token [scrubbed]');
    assert.equal(scrubber.scrubTruncated('token ghp_Ab'), 'token [scrubbed]');
    assert.equal(scrubber.scrubTruncated('token github_pat_12'), 'token [scrubbed]');
    assert.equal(scrubber.scrubTruncated('token sk-ant-api03-Ab'), 'token [scrubbed]');
    assert.equal(scrubber.scrubTruncated('token sk-proj-Ab12'), 'token [scrubbed]');
    assert.equal(scrubber.scrubTruncated('aws=AKIA0123'), 'aws=[scrubbed]');
    assert.equal(scrubber.scrubTruncated('XAKIA0123'), 'XAKIA0123');
    assert.equal(scrubber.scrubTruncated('-----BEGIN RSA PRIVATE KEY---'), '[scrubbed]');
  });
});
