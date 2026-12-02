import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIMITS, LOCAL_CHECK_LIMITS, LOCAL_CHECK_ENV_FIXED, LOCAL_CHECK_ENV_NAMES, LOCAL_CHECK_PATH_BASE,
  isLocalCheckEnvName, parseLocalCheckOut,
} from '../src/index.js';
import { value } from './fixtures.js';

const encode = (text: string) => new TextEncoder().encode(text);
const out = (document: unknown) => encode(JSON.stringify(document));
function refusal(bytes: Uint8Array): { readonly code: string; readonly path: string } {
  const result = parseLocalCheckOut(bytes);
  assert.equal(result.ok, false, 'expected a refusal');
  if (result.ok) throw new Error('expected a refusal');
  assert.equal(result.errors.length, 1);
  return { code: result.errors[0]!.code, path: result.errors[0]!.path };
}

test('the command.v1 contract names every variable the controller sets and pins the fixed values', () => {
  const expected = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS',
    'LOOPWRIGHT_CANDIDATE_DIR', 'LOOPWRIGHT_BASE_DIR', 'LOOPWRIGHT_STAGED_DIR', 'LOOPWRIGHT_CHECK_OUT', 'LOOPWRIGHT_RUN_ID', 'LOOPWRIGHT_STEP_ID', 'LOOPWRIGHT_CHECK_ID'];
  assert.deepEqual([...LOCAL_CHECK_ENV_NAMES].sort(), expected.sort());
  assert.equal(new Set(LOCAL_CHECK_ENV_NAMES).size, expected.length);
  for (const name of Object.keys(LOCAL_CHECK_ENV_FIXED)) assert.ok(expected.includes(name), name);
  assert.deepEqual(LOCAL_CHECK_ENV_FIXED, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false' });
  assert.equal(LOCAL_CHECK_PATH_BASE, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(Object.isFrozen(LOCAL_CHECK_ENV_NAMES), true);
  assert.equal(Object.isFrozen(LOCAL_CHECK_ENV_FIXED), true);
  assert.equal(LOCAL_CHECK_LIMITS.checkOutBytes, 65536);
});

test('env names are uppercase identifiers of at most 64 characters and never take the LOOPWRIGHT_ prefix', () => {
  for (const name of ['FORGEVO_KERNEL_ID', 'A', 'X1_2', 'Z'.repeat(64), 'A_1_b'.toUpperCase()]) assert.equal(isLocalCheckEnvName(name), true, name);
  for (const name of ['', 'forgevo', '1X', 'A-B', 'A.B', 'A B', 'Z'.repeat(65), 'LOOPWRIGHT_X', 'LOOPWRIGHT_', 'Loopwright_X']) assert.equal(isLocalCheckEnvName(name), false, name);
});

test('CHECK_OUT accepts an empty object and the optional keys at their exact bounds', () => {
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  assert.deepEqual(plain(value(parseLocalCheckOut(out({})))), {});
  const metrics = Object.fromEntries(Array.from({ length: LIMITS.metricEntries }, (_, i) => ['m' + i, i === 0 ? -0 : i % 2 ? 'v' : true]));
  const finding = { title: 't', severity: 'high', evidence: 'e', path: 'src/x.ts', line: 1 };
  const findings = Array.from({ length: LIMITS.findings }, () => finding);
  const parsed = value(parseLocalCheckOut(out({ detail: 'd'.repeat(LIMITS.string), metrics, findings })));
  assert.equal(parsed.detail, 'd'.repeat(LIMITS.string));
  assert.equal(Object.keys(parsed.metrics!).length, LIMITS.metricEntries);
  assert.equal(parsed.metrics!['m0'], 0, '-0 normalizes to 0');
  assert.equal(parsed.findings!.length, LIMITS.findings);
  assert.deepEqual(plain(parsed.findings![0]), finding);
  assert.equal(Object.isFrozen(parsed.findings), true);
  const optional = value(parseLocalCheckOut(out({ detail: 'ok' })));
  assert.deepEqual(Object.keys(optional), ['detail']);
  assert.equal(Object.hasOwn(optional, 'metrics'), false);
  assert.equal(Object.isFrozen(optional), true);
});

test('CHECK_OUT refuses passed, summary and every unknown key with the key path', () => {
  assert.deepEqual(refusal(out({ passed: true })), { code: 'FIELD_UNKNOWN', path: '/passed' });
  assert.deepEqual(refusal(out({ summary: 'ok' })), { code: 'FIELD_UNKNOWN', path: '/summary' });
  assert.deepEqual(refusal(out({ detail: 'x', status: 'failed' })), { code: 'FIELD_UNKNOWN', path: '/status' });
  assert.deepEqual(refusal(out({ metrics: { a: 1 }, note: null })), { code: 'FIELD_UNKNOWN', path: '/note' });
  assert.deepEqual(refusal(out({ findings: [{ title: 't', severity: 'low', evidence: 'e', note: 1 }] })), { code: 'FIELD_UNKNOWN', path: '/findings/0' });
});

test('CHECK_OUT refuses non-objects, mistyped optionals, and detail outside the existing detail limit', () => {
  assert.deepEqual(refusal(encode('[]')), { code: 'VALUE_TYPE', path: '' });
  assert.deepEqual(refusal(encode('"x"')), { code: 'VALUE_TYPE', path: '' });
  assert.deepEqual(refusal(encode('3')), { code: 'VALUE_TYPE', path: '' });
  assert.deepEqual(refusal(encode('null')), { code: 'VALUE_TYPE', path: '' });
  assert.deepEqual(refusal(out({ detail: null })), { code: 'VALUE_TYPE', path: '/detail' });
  assert.deepEqual(refusal(out({ detail: 1 })), { code: 'VALUE_TYPE', path: '/detail' });
  assert.deepEqual(refusal(out({ detail: '' })), { code: 'VALUE_RANGE', path: '/detail' });
  assert.deepEqual(refusal(out({ detail: 'd'.repeat(LIMITS.string + 1) })), { code: 'LIMIT_STRING', path: '' });
  assert.deepEqual(refusal(out({ metrics: [] })), { code: 'VALUE_TYPE', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { a: null } })), { code: 'VALUE_TYPE', path: '/metrics/a' });
});

test('metrics and findings carry exactly the gate bounds', () => {
  const entries = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => ['m' + i, i]));
  assert.deepEqual(refusal(out({ metrics: entries(LIMITS.metricEntries + 1) })), { code: 'VALUE_RANGE', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { constructor: 1 } })), { code: 'IDENTIFIER_INVALID', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { '1x': 1 } })), { code: 'IDENTIFIER_INVALID', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { '': 1 } })), { code: 'IDENTIFIER_INVALID', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { ['k'.repeat(LIMITS.metricKey + 1)]: 1 } })), { code: 'IDENTIFIER_INVALID', path: '/metrics' });
  assert.deepEqual(refusal(out({ metrics: { ok: 'v'.repeat(LIMITS.metricStringValue + 1) } })), { code: 'VALUE_RANGE', path: '/metrics/ok' });
  assert.deepEqual(refusal(encode('{"metrics":{"ok":1e400}}')), { code: 'VALUE_RANGE', path: '' });
  const finding = { title: 't', severity: 'high', evidence: 'e' };
  assert.deepEqual(refusal(out({ findings: Array.from({ length: LIMITS.findings + 1 }, () => finding) })), { code: 'VALUE_RANGE', path: '/findings' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, severity: 'fatal' }] })), { code: 'VALUE_ENUM', path: '/findings/0/severity' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, title: '' }] })), { code: 'VALUE_RANGE', path: '/findings/0/title' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, title: 't'.repeat(LIMITS.findingTitle + 1) }] })), { code: 'VALUE_RANGE', path: '/findings/0/title' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, evidence: '' }] })), { code: 'VALUE_RANGE', path: '/findings/0/evidence' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, line: 0 }] })), { code: 'VALUE_RANGE', path: '/findings/0/line' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, line: 1.5 }] })), { code: 'VALUE_RANGE', path: '/findings/0/line' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, path: '../escape' }] })), { code: 'PATH_INVALID', path: '/findings/0/path' });
  assert.deepEqual(refusal(out({ findings: [{ ...finding, path: '/absolute' }] })), { code: 'PATH_INVALID', path: '/findings/0/path' });
  assert.deepEqual(JSON.parse(JSON.stringify(value(parseLocalCheckOut(out({ findings: [{ ...finding, path: null, line: null }] }))).findings)), [{ title: 't', severity: 'high', path: null, line: null, evidence: 'e' }]);
});

test('CHECK_OUT refuses malformed, duplicated, non-UTF-8, BOM-prefixed, and oversized input with exact codes', () => {
  assert.equal(refusal(encode('{')).code, 'JSON_SYNTAX');
  assert.equal(refusal(encode('')).code, 'JSON_SYNTAX');
  assert.equal(refusal(encode('{"detail":"a","detail":"b"}')).code, 'JSON_DUPLICATE_MEMBER');
  assert.equal(refusal(encode('{"detail":"bad \\ud800 surrogate"}')).code, 'INPUT_UNSUPPORTED');
  assert.equal(refusal(new Uint8Array([0x7b, 0x7d, 0xff])).code, 'INPUT_UNSUPPORTED');
  assert.equal(refusal(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])).code, 'JSON_SYNTAX');
  assert.deepEqual(refusal(out({ detail: 'd'.repeat(LOCAL_CHECK_LIMITS.checkOutBytes) })), { code: 'LIMIT_BYTES', path: '' });
  // A document of exactly checkOutBytes bytes is accepted; one more byte is refused before any parsing.
  const build = (evidenceLength: number, lastPad: number) => {
    const findings = Array.from({ length: LIMITS.findings }, (_, i) => ({ title: 't', severity: 'high', evidence: 'e'.repeat(i === LIMITS.findings - 1 ? evidenceLength + lastPad : evidenceLength) }));
    return encode(JSON.stringify({ findings }));
  };
  let evidenceLength = 950, measured = build(evidenceLength, 0).byteLength, pad = LOCAL_CHECK_LIMITS.checkOutBytes - measured;
  while (pad > LIMITS.findingEvidence - evidenceLength) { measured = build(++evidenceLength, 0).byteLength; pad = LOCAL_CHECK_LIMITS.checkOutBytes - measured; }
  assert.ok(pad > 0, 'the largest accepted document fits the evidence bound');
  const largest = build(evidenceLength, pad);
  assert.equal(largest.byteLength, LOCAL_CHECK_LIMITS.checkOutBytes);
  assert.equal(value(parseLocalCheckOut(largest)).findings!.length, LIMITS.findings);
  assert.equal(refusal(new Uint8Array(largest.byteLength + 1)).code, 'LIMIT_BYTES');
});
