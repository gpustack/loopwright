import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Deterministic POSIX stub for the exec runner tests: `node exec-role-fixtures.js <mode> <promptFile> <candidateDir>`.
// The environment arrives only through the runner's allowlist, so the stub prints what it was given and nothing else.
const [mode, promptFile, candidateDir] = process.argv.slice(2);
if (mode === undefined || promptFile === undefined || candidateDir === undefined || process.argv.length !== 5) {
  process.stderr.write('usage: exec-role-fixtures.js <mode> <promptFile> <candidateDir>\n');
  process.exit(64);
}
const env = process.env as Record<string, string | undefined>;
switch (mode) {
  case 'print-env':
    process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(2), cwd: process.cwd(), stdin: readFileSync(0).toString() }) + '\n');
    break;
  case 'print-secret':
    // The digest proves which value reached the child without putting the value itself on a pipe.
    process.stdout.write(`token=${env['LLM_TOKEN']}\nsha256=${createHash('sha256').update(env['LLM_TOKEN'] ?? '').digest('hex')}\n`);
    process.stderr.write(`token=${env['LLM_TOKEN']}\n`);
    break;
  case 'sleep':
    setInterval(() => {}, 1000);
    break;
  case 'fork-and-sleep': {
    // The grandchild inherits both pipes and stays in the process group: only a group kill closes them.
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    grandchild.once('spawn', () => { process.stdout.write(JSON.stringify({ child: grandchild.pid }) + '\n'); });
    setInterval(() => {}, 1000);
    break;
  }
  case 'fork-and-exit-0': {
    // Leader exits 0 immediately while the grandchild inherits stdout/stderr and tries to sleep 60s.
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    grandchild.once('spawn', () => {
      process.stdout.write(JSON.stringify({ child: grandchild.pid }) + '\n', () => {
        process.exit(0);
      });
    });
    break;
  }
  case 'fork-bg-exit-0': {
    // Leader exits 0 while a background process in the group has closed stdio and lingers.
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    grandchild.unref();
    grandchild.once('spawn', () => {
      process.stdout.write(JSON.stringify({ child: grandchild.pid }) + '\n', () => {
        process.exit(0);
      });
    });
    break;
  }
  case 'flood':
    process.stdout.write('0123456789abcdef'.repeat(256) + '\n');
    process.stderr.write('0123456789abcdef'.repeat(256) + '\n');
    break;
  case 'write-usage':
    writeFileSync(env['LOOPWRIGHT_USAGE_OUT']!, JSON.stringify({ requests: [{ requestId: 'req_1', inputTokens: 120, outputTokens: 45, costMicrousd: 1500 }] }));
    break;
  case 'write-empty-usage':
    writeFileSync(env['LOOPWRIGHT_USAGE_OUT']!, JSON.stringify({ requests: [] }));
    break;
  case 'write-150-usage':
    writeFileSync(
      env['LOOPWRIGHT_USAGE_OUT']!,
      JSON.stringify({
        requests: Array.from({ length: 150 }, (_, index) => ({
          requestId: `req_${index}`,
          inputTokens: 10 + index,
          outputTokens: 5,
          costMicrousd: 100,
        })),
      }),
    );
    break;
  case 'write-symlink-usage': {
    const target = `${env['TMPDIR']!}/real-usage.json`;
    writeFileSync(target, JSON.stringify({ requests: [] }));
    const { symlinkSync } = await import('node:fs');
    symlinkSync(target, env['LOOPWRIGHT_USAGE_OUT']!);
    break;
  }
  case 'write-malformed-usage':
    writeFileSync(env['LOOPWRIGHT_USAGE_OUT']!, '{"requests":[{"requestId":"req 1","inputTokens":-1}]}');
    break;
  default:
    if (mode.startsWith('exit-')) {
      process.stderr.write('first line\n\n  blocked: need a human decision  \n\n');
      process.exitCode = Number(mode.slice('exit-'.length));
      break;
    }
    process.stderr.write(`unknown mode: ${mode}\n`);
    process.exitCode = 65;
}
