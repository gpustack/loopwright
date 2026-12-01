import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXEC_LIMITS, LOCAL_CHECK_LIMITS } from '@loopwright/core';
import { ControllerFailure } from '../src/errors.js';
import { runExecRole, type ExecRoleContext, type ExecRoleSpec, type SecretResolver } from '../src/exec-role.js';
import type { CredentialBinding } from '../src/types.js';

const STUB = fileURLToPath(new URL('./exec-role-fixtures.js', import.meta.url));
const SECRET = 'sk-exec-canary-Zx91Yy82Ww73Qq64';
const SECRET_DIGEST = createHash('sha256').update(SECRET).digest('hex');
const FLOOD = '0123456789abcdef'.repeat(256) + '\n';
const BINDING: CredentialBinding = { id: 'llm-token', consumer: 'exec', destinationRef: 'openai', environmentNames: ['LLM_TOKEN'], template: '${LLM_TOKEN}' };

interface Attempt { readonly root: string; readonly candidateDir: string; readonly scratchDir: string; readonly promptFile: string; readonly usageOut: string }
interface SpecOptions { readonly mode?: string; readonly command?: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly captureBytes?: number; readonly timeoutMs?: number; readonly credentials?: readonly CredentialBinding[] }
interface ContextOptions {
  readonly signal?: AbortSignal;
  readonly secrets?: SecretResolver;
  readonly usageOut?: string;
  readonly onSpawned?: (pgid: number) => Promise<void>;
  readonly scopeWritable?: readonly string[];
  readonly contextFiles?: readonly string[];
}

async function attempt(): Promise<Attempt> {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'lw-exec-role-')));
  const candidateDir = join(root, 'candidate'), scratchDir = join(root, 'scratch'), promptFile = join(root, 'prompt.md'), usageOut = join(scratchDir, 'usage.json');
  await mkdir(candidateDir, { mode: 0o700 }); await mkdir(scratchDir, { mode: 0o700 }); await writeFile(promptFile, 'Produce one structured submission.\n');
  return { root, candidateDir, scratchDir, promptFile, usageOut };
}

function spec(options: SpecOptions = {}): ExecRoleSpec {
  const { mode = 'print-env', command = [process.execPath, STUB], env, captureBytes, timeoutMs = 20_000, credentials = [] } = options;
  return { exec: { command, args: [mode], timeoutMs, ...(env !== undefined ? { env } : {}), ...(captureBytes !== undefined ? { captureBytes } : {}) }, tools: ['read', 'write'], credentials };
}

/** The two vault operations the runner needs; `asserted` records every value the runner asserted. */
function fakeVault(): { readonly secrets: SecretResolver; readonly asserted: string[] } {
  const asserted: string[] = [];
  return {
    asserted,
    secrets: {
      resolveExecCredential: ref => { if (ref !== BINDING.id) assert.fail(`unexpected credential ref ${ref}`); return SECRET; },
      assertClean: value => { const text = typeof value === 'string' ? value : Buffer.from(value as Uint8Array).toString('utf8'); asserted.push(text); if (text.includes(SECRET)) assert.fail('secret reached the vault assertion'); },
    },
  };
}

const forbiddenVault: SecretResolver = {
  resolveExecCredential: () => assert.fail('no secret may be resolved before the spec is validated'),
  assertClean: () => assert.fail('nothing may be asserted before the spec is validated'),
};

function context(attempt: Attempt, options: ContextOptions = {}): ExecRoleContext {
  return {
    runId: 'run-1', stepId: 'build', roleId: 'author', attemptId: 'attempt-1',
    scopeWritable: options.scopeWritable ?? ['src/**', 'tests/**'], contextFiles: options.contextFiles ?? [join(attempt.root, 'context', 'a.md')],
    scratchDir: attempt.scratchDir, promptFile: attempt.promptFile, candidateDir: attempt.candidateDir, usageOut: options.usageOut ?? attempt.usageOut,
    secrets: options.secrets ?? fakeVault().secrets, signal: options.signal ?? new AbortController().signal,
    ...(options.onSpawned !== undefined ? { onSpawned: options.onSpawned } : {}),
  };
}

function refusal(code: string): (error: unknown) => boolean {
  return error => error instanceof ControllerFailure && error.diagnostic.code === code && error.diagnostic.phase === 'execution';
}

function gone(pgid: number): void { assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' }); }

async function withAttempt(work: (attempt: Attempt) => Promise<void>): Promise<void> {
  const current = await attempt();
  try { await work(current); } finally { await rm(current.root, { recursive: true, force: true }); }
}

interface StubReport { readonly env: Record<string, string>; readonly argv: string[]; readonly cwd: string; readonly stdin: string }

test('exec role maps exit 0 to completed and hands promptFile and candidateDir over as the last argv with cwd = candidateDir and a closed stdin', () => withAttempt(async current => {
  const outcome = await runExecRole(spec(), context(current));
  assert.equal(outcome.status, 'completed'); assert.equal(outcome.reason, null); assert.equal(outcome.exitCode, 0); assert.equal(outcome.exitSignal, null); assert.equal(outcome.timedOut, false);
  assert.deepEqual(outcome.usage, []); assert.equal(outcome.usageReported, false); assert.equal(outcome.stderr, '');
  const report = JSON.parse(outcome.stdout) as StubReport;
  assert.deepEqual(report.argv.slice(-2), [current.promptFile, current.candidateDir]);
  assert.equal(report.cwd, current.candidateDir);
  assert.equal(report.stdin, '');
  assert.ok(outcome.pgid > 1);
  gone(outcome.pgid);
}));

test('exec role environment equals the allowlist plus the configured env, the bound credential, and the LOOPWRIGHT_* contract; nothing else is inherited', async () => {
  process.env['LOOPWRIGHT_T5_SENTINEL'] = 'must-not-leak';
  try {
    await withAttempt(async current => {
      const outcome = await runExecRole(spec({ env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' }, credentials: [BINDING] }), context(current));
      const { env } = JSON.parse(outcome.stdout) as StubReport;
      // Measured on darwin: a `node` process started with an empty environment still reports `__CF_USER_TEXT_ENCODING`,
      // because CoreFoundation's initializer sets it inside the observing process. The runner never passes it.
      delete env['__CF_USER_TEXT_ENCODING'];
      const expected = {
        PATH: '/usr/local/bin:/usr/bin:/bin', HOME: current.scratchDir, TMPDIR: current.scratchDir, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb',
        FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1', LLM_TOKEN: '[scrubbed]',
        LOOPWRIGHT_RUN_ID: 'run-1', LOOPWRIGHT_STEP_ID: 'build', LOOPWRIGHT_ROLE_ID: 'author', LOOPWRIGHT_ATTEMPT_ID: 'attempt-1',
        LOOPWRIGHT_SCOPE_WRITABLE: 'src/**:tests/**', LOOPWRIGHT_ALLOWED_TOOLS: 'read,write', LOOPWRIGHT_CONTEXT_FILES: join(current.root, 'context', 'a.md'), LOOPWRIGHT_USAGE_OUT: current.usageOut,
      };
      const sorted = (entries: Record<string, string>) => Object.entries(entries).sort(([left], [right]) => left.localeCompare(right));
      assert.deepEqual(sorted(env), sorted(expected));
    });
  } finally { delete process.env['LOOPWRIGHT_T5_SENTINEL']; }
});

test('exec role passes a bound credential to the child through its environmentNames and scrubs it from every captured byte', () => withAttempt(async current => {
  const { secrets, asserted } = fakeVault();
  const outcome = await runExecRole(spec({ mode: 'print-secret', credentials: [BINDING] }), context(current, { secrets }));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.stdout, `token=[scrubbed]\nsha256=${SECRET_DIGEST}\n`);
  assert.equal(outcome.stderr, 'token=[scrubbed]\n');
  assert.ok(asserted.includes(outcome.stdout) && asserted.includes(outcome.stderr));
}));

test('exec role maps exit 3 to blocked with the last non-empty stderr line as the reason and any other exit to failed', () => withAttempt(async current => {
  const blocked = await runExecRole(spec({ mode: 'exit-3' }), context(current));
  assert.equal(blocked.status, 'blocked'); assert.equal(blocked.reason, 'blocked: need a human decision'); assert.equal(blocked.exitCode, 3);
  const failed = await runExecRole(spec({ mode: 'exit-7' }), context(current));
  assert.equal(failed.status, 'failed'); assert.equal(failed.reason, 'exec_exit_7'); assert.equal(failed.exitCode, 7);
}));

test('exec role times out into failed exec_timeout and kills the whole process group, including a forked grandchild holding the pipes', { timeout: 30_000 }, () => withAttempt(async current => {
  const outcome = await runExecRole(spec({ mode: 'fork-and-sleep', timeoutMs: 1_500 }), context(current));
  assert.equal(outcome.status, 'failed'); assert.equal(outcome.reason, 'exec_timeout'); assert.equal(outcome.timedOut, true); assert.equal(outcome.exitCode, null);
  assert.deepEqual(outcome.usage, []); assert.equal(outcome.usageReported, false);
  const { child } = JSON.parse(outcome.stdout.trim()) as { readonly child: number };
  assert.ok(child > 0);
  gone(outcome.pgid);
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
}));

test('exec role cancel kills the process group and refuses CANCELLED', { timeout: 30_000 }, () => withAttempt(async current => {
  const controller = new AbortController(); let pgid = 0;
  let resolveSpawned!: () => void;
  const spawned = new Promise<void>(resolve => { resolveSpawned = resolve; });
  const running = runExecRole(spec({ mode: 'sleep' }), context(current, {
    signal: controller.signal,
    onSpawned: async id => { pgid = id; resolveSpawned(); },
  }));
  await spawned;
  controller.abort();
  await assert.rejects(running, refusal('CANCELLED'));
  assert.ok(pgid > 1);
  gone(pgid);
}));

test('exec role normal exit kills lingering background children and grandchildren holding stdout/stderr without hanging into exec_timeout, and kills pgid when onSpawned throws', { timeout: 30_000 }, () => withAttempt(async current => {
  const pipeHolder = await runExecRole(spec({ mode: 'fork-and-exit-0', timeoutMs: 3_000 }), context(current));
  assert.equal(pipeHolder.status, 'completed');
  assert.equal(pipeHolder.timedOut, false);
  assert.equal(pipeHolder.exitCode, 0);
  const { child: pipeChild } = JSON.parse(pipeHolder.stdout.trim()) as { readonly child: number };
  assert.ok(pipeChild > 0);
  gone(pipeHolder.pgid);
  assert.throws(() => process.kill(pipeChild, 0), { code: 'ESRCH' });

  const bgChild = await runExecRole(spec({ mode: 'fork-bg-exit-0', timeoutMs: 3_000 }), context(current));
  assert.equal(bgChild.status, 'completed');
  const { child: detachedInGroup } = JSON.parse(bgChild.stdout.trim()) as { readonly child: number };
  assert.ok(detachedInGroup > 0);
  gone(bgChild.pgid);
  assert.throws(() => process.kill(detachedInGroup, 0), { code: 'ESRCH' });

  let thrownPgid = 0;
  await assert.rejects(
    runExecRole(spec({ mode: 'sleep' }), context(current, {
      onSpawned: async id => {
        thrownPgid = id;
        throw new Error('spawn-record-failed');
      },
    })),
    /spawn-record-failed/,
  );
  assert.ok(thrownPgid > 1);
  gone(thrownPgid);
}));

test('exec role captures each stream up to captureBytes and reports truncation', () => withAttempt(async current => {
  const truncated = await runExecRole(spec({ mode: 'flood', captureBytes: EXEC_LIMITS.captureBytesMin }), context(current));
  assert.equal(truncated.stdout.length, EXEC_LIMITS.captureBytesMin); assert.equal(truncated.stderr.length, EXEC_LIMITS.captureBytesMin);
  assert.equal(truncated.stdoutTruncated, true); assert.equal(truncated.stderrTruncated, true);
  const full = await runExecRole(spec({ mode: 'flood' }), context(current));
  assert.equal(full.stdout, FLOOD); assert.equal(full.stderr, FLOOD); assert.equal(full.stdoutTruncated, false); assert.equal(full.stderrTruncated, false);
}));

test('exec role scrubs a registered secret cut mid-token at the captureBytes truncation boundary', () => withAttempt(async current => {
  const pad = EXEC_LIMITS.captureBytesMin - 16;
  const script = `const s = 'a'.repeat(${pad}) + process.env.LLM_TOKEN; process.stdout.write(s); process.stderr.write(s);`;
  const { secrets, asserted } = fakeVault();
  const outcome = await runExecRole(
    spec({ command: [process.execPath, '-e', script], captureBytes: EXEC_LIMITS.captureBytesMin, credentials: [BINDING] }),
    context(current, { secrets }),
  );
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.stdoutTruncated, true);
  assert.equal(outcome.stderrTruncated, true);
  assert.equal(outcome.stdout.includes(SECRET.slice(0, 8)), false);
  assert.equal(outcome.stderr.includes(SECRET.slice(0, 8)), false);
  assert.equal(outcome.stdout, 'a'.repeat(pad) + '[scrubbed]');
  assert.equal(outcome.stderr, 'a'.repeat(pad) + '[scrubbed]');
  assert.ok(asserted.includes(outcome.stdout) && asserted.includes(outcome.stderr));
}));

test('exec role reads the usage file after exit into request records (including >128 items and empty arrays) and distinguishes usageReported from absent usageOut', () => withAttempt(async current => {
  const written = await runExecRole(spec({ mode: 'write-usage' }), context(current));
  assert.deepEqual(written.usage, [{ requestId: 'req_1', inputTokens: 120, outputTokens: 45, costMicrousd: 1500 }]);
  assert.equal(written.usageReported, true);

  const empty = await runExecRole(spec({ mode: 'write-empty-usage' }), context(current, { usageOut: join(current.scratchDir, 'empty-usage.json') }));
  assert.deepEqual(empty.usage, []);
  assert.equal(empty.usageReported, true);

  const many = await runExecRole(spec({ mode: 'write-150-usage' }), context(current, { usageOut: join(current.scratchDir, 'many-usage.json') }));
  assert.equal(many.usage.length, 150);
  assert.equal(many.usageReported, true);
  assert.equal(many.usage[149]?.requestId, 'req_149');

  const missing = await runExecRole(spec(), context(current, { usageOut: join(current.scratchDir, 'absent.json') }));
  assert.deepEqual(missing.usage, []);
  assert.equal(missing.usageReported, false);
}));

test('exec role refuses symlinked or oversized usage files with ARTIFACT_INVALID / OUTPUT_LIMIT', () => withAttempt(async current => {
  await assert.rejects(runExecRole(spec({ mode: 'write-symlink-usage' }), context(current, { usageOut: join(current.scratchDir, 'link-usage.json') })), refusal('ARTIFACT_INVALID'));

  const targetDir = join(current.root, 'outside');
  await mkdir(targetDir, { mode: 0o700 });
  await writeFile(join(targetDir, 'usage.json'), JSON.stringify({ requests: [] }));
  await symlink(targetDir, join(current.scratchDir, 'dir-link'));
  await assert.rejects(runExecRole(spec(), context(current, { usageOut: join(current.scratchDir, 'dir-link', 'usage.json') })), refusal('ARTIFACT_INVALID'));

  const hugePath = join(current.scratchDir, 'huge-usage.json');
  await writeFile(hugePath, ' '.repeat(262_145));
  await assert.rejects(runExecRole(spec(), context(current, { usageOut: hugePath })), refusal('OUTPUT_LIMIT'));
}));

test('exec role refuses a malformed usage file with SUBMISSION_INVALID after the child is gone', () => withAttempt(async current => {
  let pgid = 0;
  await assert.rejects(runExecRole(spec({ mode: 'write-malformed-usage' }), context(current, { onSpawned: async id => { pgid = id; } })), refusal('SUBMISSION_INVALID'));
  assert.equal(await readFile(current.usageOut, 'utf8'), '{"requests":[{"requestId":"req 1","inputTokens":-1}]}');
  gone(pgid);
}));

test('exec role refuses an invalid command[0], colliding env names, non-exec bindings, out-of-bounds numbers, and a usage file outside the scratch directory before resolving any secret', () => withAttempt(async current => {
  const cases: readonly (readonly [ExecRoleSpec, string])[] = [
    [spec({ command: ['relative/stub'] }), 'CONFIG_SCHEMA'],
    [spec({ command: [join(current.root, 'stub\0')] }), 'CONFIG_SCHEMA'],
    [spec({ command: [join(current.root, 'stub\n')] }), 'CONFIG_SCHEMA'],
    [spec({ command: [STUB + '/'] }), 'CONFIG_SCHEMA'],
    [spec({ env: { PATH: '/tmp' } }), 'CONFIG_SCHEMA'],
    [spec({ env: { LOOPWRIGHT_RUN_ID: 'other' } }), 'CONFIG_SCHEMA'],
    [spec({ credentials: [{ ...BINDING, environmentNames: ['HOME'] }] }), 'CONFIG_SCHEMA'],
    [spec({ credentials: [{ ...BINDING, consumer: 'provider' }] }), 'CONFIG_REFERENCE'],
    [spec({ captureBytes: EXEC_LIMITS.captureBytesMin - 1 }), 'CONFIG_SCHEMA'],
    [spec({ captureBytes: EXEC_LIMITS.captureBytesMax + 1 }), 'CONFIG_SCHEMA'],
    [spec({ timeoutMs: 0 }), 'CONFIG_SCHEMA'],
    [spec({ timeoutMs: LOCAL_CHECK_LIMITS.timeoutMsMax + 1 }), 'CONFIG_SCHEMA'],
  ];
  for (const [input, code] of cases) await assert.rejects(runExecRole(input, context(current, { secrets: forbiddenVault })), refusal(code));
  await assert.rejects(runExecRole(spec(), context(current, { secrets: forbiddenVault, usageOut: join(current.root, 'usage.json') })), refusal('CONFIG_SCHEMA'));
  await assert.rejects(runExecRole(spec(), context(current, { secrets: forbiddenVault, usageOut: `${current.scratchDir}/../usage.json` })), refusal('CONFIG_SCHEMA'));
  await assert.rejects(runExecRole(spec(), context(current, { secrets: forbiddenVault, usageOut: current.scratchDir })), refusal('CONFIG_SCHEMA'));
  await assert.rejects(runExecRole(spec({ credentials: [BINDING] }), context(current, { secrets: forbiddenVault, scopeWritable: ['src:bad/**'] })), refusal('CONFIG_SCHEMA'));
  await assert.rejects(runExecRole(spec({ credentials: [BINDING] }), context(current, { secrets: forbiddenVault, contextFiles: [join(current.root, 'a:b.md')] })), refusal('CONFIG_SCHEMA'));
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(runExecRole(spec(), context(current, { secrets: forbiddenVault, signal: aborted.signal })), refusal('CANCELLED'));
}));
