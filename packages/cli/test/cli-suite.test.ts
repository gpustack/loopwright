import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { serializePrettyYaml } from '@loopwright/taskpack';
import { parseArguments } from '../src/arguments.js';
import { main as cliMain } from '../src/main.js';

const REPO_FULL_NAME = 'octocat/cli-suite-events';

function initGitRepo(repoDir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Author'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function runCliCapture(argv: readonly string[]): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    outChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (callback) callback(null);
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    errChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (callback) callback(null);
    return true;
  }) as typeof process.stderr.write;

  try {
    const code = await cliMain(argv);
    return { code, stdout: outChunks.join(''), stderr: errChunks.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('T8a CLI: --allow-unisolated-web, suite resolve event flags, and slice script digest sync', () => {
  it('parses --allow-unisolated-web on run/step and --event-path/--changed-files on suite resolve', () => {
    const runTaskpack = parseArguments([
      'run', '--dry-run', '--taskpack', '.loopwright/taskpack.yaml', '--repo', '/repo',
      '--allow-privileged', '--allow-unisolated-web', '--json',
    ]);
    assert.equal(runTaskpack.command, 'run');
    assert.equal(runTaskpack.flags.has('allow-unisolated-web'), true);

    const stepNext = parseArguments([
      'step', 'next', '--run-root', '/runs', '--run-id', 'r1',
      '--taskpack', '.loopwright/taskpack.yaml', '--repo', '/repo',
      '--allow-privileged', '--allow-unisolated-web', '--json',
    ]);
    assert.equal(stepNext.command, 'step');
    assert.equal(stepNext.stepAction, 'next');
    assert.equal(stepNext.flags.has('allow-unisolated-web'), true);

    const stepSubmit = parseArguments([
      'step', 'submit', '--run-root', '/runs', '--run-id', 'r1', '--lease', 'tok',
      '--allow-privileged', '--allow-unisolated-web',
    ]);
    assert.equal(stepSubmit.stepAction, 'submit');
    assert.equal(stepSubmit.flags.has('allow-unisolated-web'), true);

    // Config-mode dry-run refuses --allow-unisolated-web
    assert.throws(() => parseArguments([
      'run', '--dry-run', '--config', '/c', '--registry', '/r', '--registry-sha256', 'a'.repeat(64),
      '--allow-unisolated-web',
    ]));

    // suite resolve accepts --event pull_request|push|workflow_run with --event-path and --changed-files
    for (const ev of ['pull_request', 'push', 'workflow_run']) {
      const parsed = parseArguments([
        'suite', 'resolve', '--suite', '.loopwright/suite.yaml', '--repo', '/repo',
        '--event', ev, '--event-path', '/tmp/event.json', '--changed-files', 'docker/vllm/Dockerfile,README.md',
        '--json',
      ]);
      assert.equal(parsed.command, 'suite');
      assert.equal(parsed.suiteAction, 'resolve');
      assert.equal(parsed.values.get('event'), ev);
      assert.equal(parsed.values.get('event-path'), '/tmp/event.json');
      assert.equal(parsed.values.get('changed-files'), 'docker/vllm/Dockerfile,README.md');
    }

    // Empty --event-path rejected
    assert.throws(() => parseArguments([
      'suite', 'resolve', '--suite', '.loopwright/suite.yaml', '--event', 'push', '--event-path', '   ',
    ]));
  });

  it('resolves pull_request, push, and workflow_run via suite resolve --event-path and pins slice script via digest sync', async () => {
    const base = await realpath(tmpdir());
    const holder = await mkdtemp(join(base, 'lw-cli-suite-t8a-'));
    const repoRoot = join(holder, 'repo');
    await mkdir(join(repoRoot, '.loopwright', 'scripts'), { recursive: true });
    await mkdir(join(repoRoot, 'docker', 'vllm'), { recursive: true });
    await writeFile(join(repoRoot, 'docker', 'vllm', 'Dockerfile'), 'FROM scratch\n', 'utf8');

    const sliceScriptRel = '.loopwright/scripts/slices.mjs';
    await writeFile(
      join(repoRoot, sliceScriptRel),
      `import { readFileSync } from 'node:fs';
const data = JSON.parse(readFileSync(0, 'utf8'));
const slices = (data.changedFiles ?? [])
  .filter(f => f.startsWith('docker/vllm/'))
  .map(() => ({ backend: 'vllm', arch: 'amd64' }));
process.stdout.write(JSON.stringify({ slices }));
`,
      { mode: 0o755 },
    );

    const taskpackRel = '.loopwright/taskpack.yaml';
    const suiteRel = '.loopwright/suite.yaml';

    await writeFile(
      join(repoRoot, taskpackRel),
      serializePrettyYaml({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'cli-runner' },
        spec: {
          goal: { candidate: 'Sync runner.', noChange: 'Confirm no change.' },
          scope: { writable: ['docker/**'], protected: ['.loopwright/**'] },
          outputs: {
            slices: { kind: 'script', script: sliceScriptRel, timeoutSeconds: 10 },
          },
          triggers: {
            schedule: false,
            workflowDispatch: true,
            releasePublished: false,
            commentCommands: [],
            events: [
              {
                on: 'pull_request.merged',
                where: { baseBranches: ['main'], headBranchPrefixes: ['auto-sync/'], paths: ['docker/**'] },
              },
              {
                on: 'tag.pushed',
                where: { tagPrefixes: ['v'] },
              },
              {
                on: 'workflow_run.completed',
                where: { workflowPaths: ['.github/workflows/pack.yml'], conclusions: ['failure'] },
              },
            ],
          },
          verification: { localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }], externalGates: [] },
          publication: { mode: 'disabled' },
          models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
        },
      }),
      'utf8',
    );

    await writeFile(
      join(repoRoot, suiteRel),
      serializePrettyYaml({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'TaskpackSuite',
        metadata: { name: 'cli-runner-suite' },
        spec: {
          domains: [{ id: 'runner', taskpack: taskpackRel }],
          handoffs: [
            {
              id: 'pack-matrix',
              on: 'pull_request.merged',
              domain: 'runner',
              mode: 'matrix-output',
              workflow: '.github/workflows/pack.yml',
              ref: 'main',
            },
          ],
        },
      }),
      'utf8',
    );

    const prevLoopwrightRepo = process.env['LOOPWRIGHT_REPOSITORY'];
    process.env['LOOPWRIGHT_REPOSITORY'] = REPO_FULL_NAME;

    try {
      // 1. digest sync automatically pins spec.outputs.slices.script in digests.lock.json!
      const syncRes = await runCliCapture(['digest', 'sync', '--taskpack', taskpackRel, '--repo', repoRoot, '--json']);
      assert.equal(syncRes.code, 0, syncRes.stderr);
      const lockRaw = JSON.parse(await readFile(join(repoRoot, '.loopwright', 'digests.lock.json'), 'utf8')) as {
        entries: Array<{ path: string; kind: string }>;
      };
      assert.ok(lockRaw.entries.some(e => e.kind === 'file' && e.path === sliceScriptRel));

      const checkRes = await runCliCapture(['digest', 'sync', '--taskpack', taskpackRel, '--repo', repoRoot, '--check', '--json']);
      assert.equal(checkRes.code, 0, checkRes.stderr);

      const headSha = initGitRepo(repoRoot);

      // 2. suite resolve --event pull_request --event-path <merged.json> --changed-files docker/vllm/Dockerfile
      const prEventFile = join(holder, 'pr-merged.json');
      await writeFile(prEventFile, JSON.stringify({
        action: 'closed',
        repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
        pull_request: {
          number: 12,
          merged: true,
          merge_commit_sha: headSha,
          changed_files: 1,
          head: { ref: 'auto-sync/vllm', sha: headSha, repo: { id: 2002, full_name: REPO_FULL_NAME, fork: false } },
          base: { ref: 'main', sha: headSha, repo: { id: 2002, full_name: REPO_FULL_NAME, fork: false } },
        },
      }), 'utf8');

      const prRes = await runCliCapture([
        'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
        '--event', 'pull_request', '--event-path', prEventFile,
        '--changed-files', 'docker/vllm/Dockerfile', '--json',
      ]);
      assert.equal(prRes.code, 0, prRes.stderr);
      const prEnv = JSON.parse(prRes.stdout.trim()) as {
        kind: string;
        data: { disposition: string; handoffs?: Array<{ handoffId: string; slices?: Array<Record<string, string>> }> };
      };
      assert.equal(prEnv.kind, 'suite');
      assert.equal(prEnv.data.disposition, 'eligible');
      assert.equal(prEnv.data.handoffs?.length, 1);
      assert.deepEqual(prEnv.data.handoffs?.[0]?.slices, [{ arch: 'amd64', backend: 'vllm' }]);

      // 2b. Empty comma-split segments in --changed-files fail closed (CLI_USAGE for empty arg, ACTION_INPUT_INVALID for empty CSV segment)
      for (const [badChangedFiles, expectedCode] of [
        ['', 'CLI_USAGE'],
        ['docker/vllm/Dockerfile,,README.md', 'ACTION_INPUT_INVALID'],
        ['docker/vllm/Dockerfile,', 'ACTION_INPUT_INVALID'],
        [',README.md', 'ACTION_INPUT_INVALID'],
      ] as const) {
        const badChangedRes = await runCliCapture([
          'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
          '--event', 'pull_request', '--event-path', prEventFile,
          '--changed-files', badChangedFiles, '--json',
        ]);
        assert.equal(badChangedRes.code, 2, `expected exit 2 for --changed-files=${JSON.stringify(badChangedFiles)}, got ${badChangedRes.stdout}`);
        const badChangedEnv = JSON.parse(badChangedRes.stdout.trim()) as { kind: string; data: { code: string } };
        assert.equal(badChangedEnv.kind, 'diagnostic');
        assert.equal(badChangedEnv.data.code, expectedCode);
      }

      // 3. suite resolve --event push --event-path <tag.json> (valid tag vs deleted tag)
      const tagEventFile = join(holder, 'tag-push.json');
      await writeFile(tagEventFile, JSON.stringify({
        ref: 'refs/tags/v1.0.0',
        deleted: false,
        repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
      }), 'utf8');
      const tagRes = await runCliCapture([
        'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
        '--event', 'push', '--event-path', tagEventFile, '--json',
      ]);
      assert.equal(tagRes.code, 0, tagRes.stderr);
      assert.equal((JSON.parse(tagRes.stdout.trim()) as { data: { disposition: string } }).data.disposition, 'eligible');

      const delTagFile = join(holder, 'tag-deleted.json');
      await writeFile(delTagFile, JSON.stringify({
        ref: 'refs/tags/v1.0.0',
        deleted: true,
        repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
      }), 'utf8');
      const delTagRes = await runCliCapture([
        'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
        '--event', 'push', '--event-path', delTagFile, '--json',
      ]);
      assert.equal(delTagRes.code, 0, delTagRes.stderr);
      assert.equal((JSON.parse(delTagRes.stdout.trim()) as { data: { disposition: string } }).data.disposition, 'ignored');

      // 4. suite resolve --event workflow_run --event-path <wr.json> (valid vs fork blocked)
      const wrEventFile = join(holder, 'wr-completed.json');
      await writeFile(wrEventFile, JSON.stringify({
        action: 'completed',
        repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
        workflow: { name: 'Pack', path: '.github/workflows/pack.yml' },
        workflow_run: {
          id: 901,
          name: 'Pack',
          path: '.github/workflows/pack.yml',
          event: 'workflow_dispatch',
          conclusion: 'failure',
          head_branch: 'main',
          head_sha: 'a'.repeat(40),
          head_repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
        },
      }), 'utf8');
      const wrRes = await runCliCapture([
        'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
        '--event', 'workflow_run', '--event-path', wrEventFile, '--json',
      ]);
      assert.equal(wrRes.code, 0, wrRes.stderr);
      const wrParsed = JSON.parse(wrRes.stdout.trim()) as {
        data: { disposition: string; matrix: { include: Array<{ headSha?: string }> } };
      };
      assert.equal(wrParsed.data.disposition, 'eligible');
      assert.equal(wrParsed.data.matrix.include[0]?.headSha, 'a'.repeat(40));

      const wrForkFile = join(holder, 'wr-fork.json');
      await writeFile(wrForkFile, JSON.stringify({
        action: 'completed',
        repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
        workflow: { name: 'Pack', path: '.github/workflows/pack.yml' },
        workflow_run: {
          id: 902,
          name: 'Pack',
          path: '.github/workflows/pack.yml',
          event: 'workflow_dispatch',
          conclusion: 'failure',
          head_branch: 'main',
          head_sha: 'a'.repeat(40),
          head_repository: { id: 9999, full_name: 'attacker/cli-suite-events', fork: true },
        },
      }), 'utf8');
      const wrForkRes = await runCliCapture([
        'suite', 'resolve', '--suite', suiteRel, '--repo', repoRoot,
        '--event', 'workflow_run', '--event-path', wrForkFile, '--json',
      ]);
      assert.equal(wrForkRes.code, 3);
      assert.equal((JSON.parse(wrForkRes.stdout.trim()) as { data: { disposition: string } }).data.disposition, 'blocked');
    } finally {
      if (prevLoopwrightRepo === undefined) delete process.env['LOOPWRIGHT_REPOSITORY'];
      else process.env['LOOPWRIGHT_REPOSITORY'] = prevLoopwrightRepo;
      await rm(holder, { recursive: true, force: true });
    }
  });

  it('enforces --allow-unisolated-web dual-key handshake in CLI run --dry-run --taskpack', async () => {
    const base = await realpath(tmpdir());
    const holder = await mkdtemp(join(base, 'lw-cli-web-unlock-'));
    const repoRoot = join(holder, 'repo');
    await mkdir(join(repoRoot, '.loopwright'), { recursive: true });
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    await writeFile(join(repoRoot, 'src', 'a.txt'), 'v1\n', 'utf8');
    const taskpackRel = '.loopwright/taskpack.yaml';
    await writeFile(
      join(repoRoot, taskpackRel),
      serializePrettyYaml({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'cli-web-dual-key' },
        spec: {
          goal: { candidate: 'Update a.txt.', noChange: 'Confirm no change.' },
          execution: { mode: 'privileged', capabilities: { allowUnisolatedWeb: true } },
          scope: { writable: ['src/**'], protected: [] },
          web: { fetch: { enabled: true, allowedDomains: ['docs.example.com'] } },
          verification: { localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }], externalGates: [] },
          publication: { mode: 'disabled' },
          memory: { directory: '.loopwright/memory', apply: 'disabled', onNoModelBudget: 'skip' },
          models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
        },
      }),
      'utf8',
    );
    initGitRepo(repoRoot);

    const prevKey = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'sk-test-cli-fake';
    try {
      // Without --allow-unisolated-web -> rejected!
      const missingFlag = await runCliCapture([
        'run', '--dry-run', '--taskpack', taskpackRel, '--repo', repoRoot,
        '--allow-privileged', '--json',
      ]);
      assert.notEqual(missingFlag.code, 0);
      assert.match(missingFlag.stdout, /TASKPACK_HOST_BINDING_INVALID/);

      // With BOTH --allow-privileged AND --allow-unisolated-web -> succeeds!
      const dualKey = await runCliCapture([
        'run', '--dry-run', '--taskpack', taskpackRel, '--repo', repoRoot,
        '--allow-privileged', '--allow-unisolated-web', '--json',
      ]);
      assert.equal(dualKey.code, 0, dualKey.stdout + dualKey.stderr);
    } finally {
      if (prevKey === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevKey;
      await rm(holder, { recursive: true, force: true });
    }
  });
});
